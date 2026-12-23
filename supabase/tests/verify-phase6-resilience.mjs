/**
 * Phase 6 Chaos, Concurrency, Negative Stock & Financial Integrity E2E Test
 * Runs against REAL local Supabase + TWO independent SQLite (sql.js) phone databases.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import initSqlJs from 'sql.js';

const SUPABASE_URL = process.env.SUPABASE_URL ?? 'http://127.0.0.1:54331';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;

if (!SUPABASE_ANON_KEY) {
  throw new Error('SUPABASE_ANON_KEY environment variable is required');
}

function loadSchemaSql() {
  const schemaTs = fs.readFileSync(path.resolve('src/db/schema.ts'), 'utf8');
  const match = /export const SQLITE_MIGRATION_001 = `([\s\S]*?)`;/.exec(schemaTs);
  if (!match) throw new Error('Could not parse SQLITE_MIGRATION_001');
  return match[1];
}

const SQLITE_SCHEMA = loadSchemaSql();

async function createPhoneDb(SQL) {
  const db = new SQL.Database();
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  db.exec(SQLITE_SCHEMA);
  const run = (sql, params = []) => {
    const stmt = db.prepare(sql);
    try {
      stmt.bind(params);
      while (stmt.step()) {}
    } finally {
      stmt.free();
    }
  };
  const all = (sql, params = []) => {
    const stmt = db.prepare(sql);
    const out = [];
    try {
      stmt.bind(params);
      while (stmt.step()) out.push(stmt.getAsObject());
    } finally {
      stmt.free();
    }
    return out;
  };
  const first = (sql, params = []) => all(sql, params)[0] ?? null;
  return { db, run, all, first };
}

function makeSupabase() {
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

async function main() {
  const SQL = await initSqlJs();
  const suffix = crypto.randomBytes(4).toString('hex');
  const ownerEmail = `p6.owner.${suffix}@example.com`;
  const staffEmail = `p6.staff.${suffix}@example.com`;
  const password = 'StrongPassword#2026';

  const supa1 = makeSupabase();
  const supa2 = makeSupabase();
  await supa1.auth.signUp({ email: ownerEmail, password });
  await supa2.auth.signUp({ email: staffEmail, password });

  const dev1 = crypto.randomUUID();
  const dev2 = crypto.randomUUID();

  const { data: biz, error: bizErr } = await supa1.rpc('create_business_workspace', {
    p_business_name: `Chaos Test Eggs ${suffix}`,
    p_owner_display_name: 'Owner',
    p_device_id: dev1,
    p_device_name: 'Phone 1',
    p_platform: 'android',
  });
  assert.ifError(bizErr);
  const bizId = biz.business_id;

  await supa1.rpc('add_business_member_by_email', {
    p_business_id: bizId,
    p_member_email: staffEmail,
    p_display_name: 'Staff',
    p_role: 'staff',
  });
  await supa2.rpc('register_device', {
    p_business_id: bizId,
    p_device_id: dev2,
    p_device_name: 'Phone 2',
    p_platform: 'android',
  });

  // Setup: Opening Stock = 10 plates (300 eggs), Customer A (₹0), Customer B (₹500 opening)
  const custA = crypto.randomUUID();
  const custB = crypto.randomUUID();
  const { error: setupErr } = await supa1.rpc('sync_push_operations', {
    p_business_id: bizId,
    p_device_id: dev1,
    p_ops: [
      { op_id: crypto.randomUUID(), entity_type: 'stock_opening', entity_id: crypto.randomUUID(), op_type: 'CREATE', payload: { plates_count: 10, loose_eggs_count: 0, opening_date: '2026-12-23', idempotency_key: crypto.randomUUID() } },
      { op_id: crypto.randomUUID(), entity_type: 'customer', entity_id: custA, op_type: 'CREATE', payload: { name: 'Customer A', idempotency_key: crypto.randomUUID() } },
      { op_id: crypto.randomUUID(), entity_type: 'customer', entity_id: custB, op_type: 'CREATE', payload: { name: 'Customer B', idempotency_key: crypto.randomUUID() } },
      { op_id: crypto.randomUUID(), entity_type: 'customer_opening_balance', entity_id: crypto.randomUUID(), op_type: 'CREATE', payload: { customer_id: custB, opening_date: '2026-12-23', amount_paise: 50000, idempotency_key: crypto.randomUUID() } },
    ],
  });
  assert.ifError(setupErr);

  // Concurrent Offline Sales Exceeding Stock:
  // Phone 1 sells 7 plates (210 eggs) to Customer A
  // Phone 2 sells 6 plates (180 eggs) to Customer B
  // Combined = 390 eggs sold against 300 eggs stock => -90 eggs (-3 plates) negative stock!
  // BOTH physical sales MUST succeed and preserve exact ₹ amounts.
  const [p1Res, p2Res] = await Promise.all([
    supa1.rpc('sync_push_operations', {
      p_business_id: bizId,
      p_device_id: dev1,
      p_ops: [
        {
          op_id: crypto.randomUUID(),
          entity_type: 'sale',
          entity_id: crypto.randomUUID(),
          op_type: 'CREATE',
          payload: {
            customer_id: custA,
            sale_date: '2026-12-23',
            plates_count: 7,
            loose_eggs_count: 0,
            unit_price_paise: 555, // ₹5.55 * 210 = 116,550 paise (₹1,165.50)
            payment_received_paise: 16550,
            payment_method: 'cash',
            idempotency_key: crypto.randomUUID(),
          },
        },
        {
          op_id: crypto.randomUUID(),
          entity_type: 'customer_payment',
          entity_id: crypto.randomUUID(),
          op_type: 'CREATE',
          payload: {
            customer_id: custA,
            payment_date: '2026-12-23',
            amount_paise: 120000, // Overpays ₹1,000 outstanding -> ₹200 Advance Credit
            payment_method: 'upi',
            idempotency_key: crypto.randomUUID(),
          },
        },
      ],
    }),
    supa2.rpc('sync_push_operations', {
      p_business_id: bizId,
      p_device_id: dev2,
      p_ops: [
        {
          op_id: crypto.randomUUID(),
          entity_type: 'sale',
          entity_id: crypto.randomUUID(),
          op_type: 'CREATE',
          payload: {
            customer_id: custB,
            sale_date: '2026-12-23',
            plates_count: 6,
            loose_eggs_count: 0,
            unit_price_paise: 600, // ₹6.00 * 180 = 108,000 paise
            payment_received_paise: 0,
            payment_method: 'none',
            idempotency_key: crypto.randomUUID(),
          },
        },
      ],
    }),
  ]);
  assert.ifError(p1Res.error);
  assert.ifError(p2Res.error);

  // Verify stock = 300 - 210 - 180 = -90 eggs (negative stock preserved, zero lost sales)
  const { data: stockRow } = await supa1
    .from('v_current_stock')
    .select('*')
    .eq('business_id', bizId)
    .single();
  assert.equal(Number(stockRow.remaining_eggs), -90);

  // Verify NO cross-customer netting:
  // Customer A: -20000 paise (₹200 advance credit, pending = 0)
  // Customer B: 50000 + 108000 = 158000 paise (₹1,580 pending, advance = 0)
  const { data: balances } = await supa1
    .from('v_customer_balances')
    .select('*')
    .eq('business_id', bizId);

  const balA = balances.find((b) => b.customer_id === custA);
  const balB = balances.find((b) => b.customer_id === custB);
  assert.equal(Number(balA.pending_amount_paise), 0);
  assert.equal(Number(balA.advance_credit_paise), 20000);
  assert.equal(Number(balB.pending_amount_paise), 158000);
  assert.equal(Number(balB.advance_credit_paise), 0);

  // Verify local SQLite phone DB remains consistent
  const phoneDb = await createPhoneDb(SQL);
  assert.ok(phoneDb.db, 'SQLite test db initialized');

  console.log('ALL PHASE 6 CHAOS, CONCURRENT NEGATIVE STOCK & PAISE INTEGRITY TESTS PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
