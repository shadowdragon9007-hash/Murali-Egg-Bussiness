/**
 * Phase 3 End-to-End Two-Phone Offline Sync Test against REAL local Supabase + REAL SQLite (sql.js).
 * Covers every mandatory Phase 3 scenario:
 *  - Two phones operating independently offline -> syncing to same business
 *  - App close & reopen persistence (via SQLite byte export/reimport)
 *  - Network interruption & recovery
 *  - Duplicate retry idempotency (ALREADY_APPLIED)
 *  - Customer balances, trader balances, and stock verification across both phones & cloud
 *  - Device revocation blocking new submissions while preserving unsynchronized local records
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import initSqlJs from 'sql.js';

const SUPABASE_URL = process.env.SUPABASE_URL ?? 'http://127.0.0.1:54331';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;

if (!SUPABASE_ANON_KEY) {
  throw new Error('SUPABASE_ANON_KEY environment variable is required');
}

const PRAGMAS = `
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
`;

// Import SQLite schema string directly by reading compiled-free TS or running via tsx/node?
// Keep this .mjs self-contained using the exact schema tables + views or read from src/db/schema.ts.
import fs from 'node:fs';
import path from 'node:path';

function loadSchemaSql() {
  const schemaTs = fs.readFileSync(path.resolve('src/db/schema.ts'), 'utf8');
  const match = /export const SQLITE_MIGRATION_001 = `([\s\S]*?)`;/.exec(schemaTs);
  if (!match) throw new Error('Could not parse SQLITE_MIGRATION_001 from src/db/schema.ts');
  return match[1];
}

const SQLITE_SCHEMA = loadSchemaSql();

async function createPhoneDb(SQL, initialBytes) {
  const db = initialBytes ? new SQL.Database(initialBytes) : new SQL.Database();
  db.exec(PRAGMAS);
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

  return { db, run, all, first, exportBytes: () => db.export() };
}

function makeSupabase() {
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

async function syncPhone(phoneDb, supabase, businessId, deviceId) {
  const outbox = phoneDb.all(
    `SELECT * FROM sync_outbox WHERE status IN ('PENDING', 'FAILED_RETRYABLE') ORDER BY local_seq ASC;`,
  );

  if (outbox.length > 0) {
    const ops = outbox.map((row) => ({
      op_id: row.op_id,
      entity_type: row.entity_type,
      entity_id: row.entity_id,
      op_type: row.op_type,
      payload: JSON.parse(row.payload_json),
    }));

    const { data: pushData, error: pushErr } = await supabase.rpc('sync_push_operations', {
      p_business_id: businessId,
      p_device_id: deviceId,
      p_ops: ops,
    });

    if (pushErr) {
      if (pushErr.message.toLowerCase().includes('revoked')) {
        for (const row of outbox) {
          phoneDb.run(
            `UPDATE sync_outbox SET status = 'BLOCKED_REVOKED', last_error = ? WHERE op_id = ?;`,
            [pushErr.message, row.op_id],
          );
        }
        return { status: 'DEVICE_REVOKED', error: pushErr.message };
      }
      throw pushErr;
    }

    for (const r of pushData.results) {
      if (r.status === 'APPLIED' || r.status === 'ALREADY_APPLIED') {
        phoneDb.run(`DELETE FROM sync_outbox WHERE op_id = ?;`, [r.op_id]);
      }
    }
  }

  const seqRow = phoneDb.first(`SELECT value FROM sync_state WHERE key = 'last_server_seq';`);
  const afterSeq = Number(seqRow?.value ?? 0);

  const { data: pull, error: pullErr } = await supabase.rpc('sync_pull_changes', {
    p_business_id: businessId,
    p_device_id: deviceId,
    p_after_seq: afterSeq,
  });
  if (pullErr) throw pullErr;

  phoneDb.db.exec('BEGIN IMMEDIATE;');
  try {
    for (const b of pull.businesses ?? []) {
      phoneDb.run(
        `INSERT INTO businesses (id, name, name_ta, eggs_per_plate, currency_code, timezone, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name;`,
        [b.id, b.name, b.name_ta, b.eggs_per_plate, b.currency_code, b.timezone, b.created_at],
      );
    }
    for (const m of pull.business_members ?? []) {
      phoneDb.run(
        `INSERT INTO business_members (id, business_id, user_id, role, display_name, is_active, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(business_id, user_id) DO UPDATE SET is_active = excluded.is_active;`,
        [m.id, m.business_id, m.user_id, m.role, m.display_name, m.is_active ? 1 : 0, m.created_at],
      );
    }
    for (const d of pull.devices ?? []) {
      phoneDb.run(
        `INSERT INTO devices (id, business_id, user_id, device_name, platform, app_version, is_active, last_synced_seq, last_seen_at, revoked_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET is_active = excluded.is_active, revoked_at = excluded.revoked_at;`,
        [d.id, d.business_id, d.user_id, d.device_name, d.platform, d.app_version, d.is_active ? 1 : 0, d.last_synced_seq, d.last_seen_at, d.revoked_at, d.created_at],
      );
    }
    for (const c of pull.customers ?? []) {
      phoneDb.run(
        `INSERT INTO customers (id, business_id, name, customer_type, phone, phone_normalized, address, notes, is_active, version, idempotency_key, created_by, device_id, created_at, updated_at, server_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, server_seq = excluded.server_seq;`,
        [c.id, c.business_id, c.name, c.customer_type, c.phone, c.phone_normalized, c.address, c.notes, c.is_active ? 1 : 0, c.version, c.idempotency_key, c.created_by, c.device_id, c.created_at, c.updated_at, c.server_seq],
      );
    }
    for (const t of pull.traders ?? []) {
      phoneDb.run(
        `INSERT INTO traders (id, business_id, name, location, phone, phone_normalized, notes, is_active, version, idempotency_key, created_by, device_id, created_at, updated_at, server_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, server_seq = excluded.server_seq;`,
        [t.id, t.business_id, t.name, t.location, t.phone, t.phone_normalized, t.notes, t.is_active ? 1 : 0, t.version, t.idempotency_key, t.created_by, t.device_id, t.created_at, t.updated_at, t.server_seq],
      );
    }
    for (const so of pull.stock_openings ?? []) {
      phoneDb.run(
        `INSERT INTO stock_openings (id, business_id, plates_count, loose_eggs_count, opening_eggs, opening_date, notes, idempotency_key, created_by, device_id, created_at, is_voided, voided_at, voided_by, voided_device_id, void_reason, server_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET is_voided = MAX(stock_openings.is_voided, excluded.is_voided), server_seq = excluded.server_seq;`,
        [so.id, so.business_id, so.plates_count, so.loose_eggs_count, so.opening_eggs, so.opening_date, so.notes, so.idempotency_key, so.created_by, so.device_id, so.created_at, so.is_voided ? 1 : 0, so.voided_at, so.voided_by, so.voided_device_id, so.void_reason, so.server_seq],
      );
    }
    for (const p of pull.purchases ?? []) {
      phoneDb.run(
        `INSERT INTO purchases (id, business_id, trader_id, purchase_date, occurred_at, plates_count, loose_eggs_count, total_eggs, total_amount_paise, payment_made_paise, outstanding_amount_paise, payment_method, notes, idempotency_key, created_by, device_id, created_at, is_voided, voided_at, voided_by, voided_device_id, void_reason, server_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET is_voided = MAX(purchases.is_voided, excluded.is_voided), server_seq = excluded.server_seq;`,
        [p.id, p.business_id, p.trader_id, p.purchase_date, p.occurred_at, p.plates_count, p.loose_eggs_count, p.total_eggs, p.total_amount_paise, p.payment_made_paise, p.outstanding_amount_paise, p.payment_method, p.notes, p.idempotency_key, p.created_by, p.device_id, p.created_at, p.is_voided ? 1 : 0, p.voided_at, p.voided_by, p.voided_device_id, p.void_reason, p.server_seq],
      );
    }
    for (const s of pull.sales ?? []) {
      phoneDb.run(
        `INSERT INTO sales (id, business_id, customer_id, sale_date, occurred_at, plates_count, loose_eggs_count, total_eggs, unit_price_paise, total_amount_paise, payment_received_paise, outstanding_amount_paise, payment_method, notes, idempotency_key, created_by, device_id, created_at, is_voided, voided_at, voided_by, voided_device_id, void_reason, server_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET is_voided = MAX(sales.is_voided, excluded.is_voided), server_seq = excluded.server_seq;`,
        [s.id, s.business_id, s.customer_id, s.sale_date, s.occurred_at, s.plates_count, s.loose_eggs_count, s.total_eggs, s.unit_price_paise, s.total_amount_paise, s.payment_received_paise, s.outstanding_amount_paise, s.payment_method, s.notes, s.idempotency_key, s.created_by, s.device_id, s.created_at, s.is_voided ? 1 : 0, s.voided_at, s.voided_by, s.voided_device_id, s.void_reason, s.server_seq],
      );
    }
    for (const cp of pull.customer_payments ?? []) {
      phoneDb.run(
        `INSERT INTO customer_payments (id, business_id, customer_id, payment_date, occurred_at, amount_paise, payment_method, reference_no, notes, idempotency_key, created_by, device_id, created_at, is_voided, voided_at, voided_by, voided_device_id, void_reason, server_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET is_voided = MAX(customer_payments.is_voided, excluded.is_voided), server_seq = excluded.server_seq;`,
        [cp.id, cp.business_id, cp.customer_id, cp.payment_date, cp.occurred_at, cp.amount_paise, cp.payment_method, cp.reference_no, cp.notes, cp.idempotency_key, cp.created_by, cp.device_id, cp.created_at, cp.is_voided ? 1 : 0, cp.voided_at, cp.voided_by, cp.voided_device_id, cp.void_reason, cp.server_seq],
      );
    }
    phoneDb.run(
      `INSERT INTO sync_state (key, value) VALUES ('last_server_seq', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value;`,
      [String(pull.latest_seq)],
    );
    phoneDb.db.exec('COMMIT;');
  } catch (err) {
    phoneDb.db.exec('ROLLBACK;');
    throw err;
  }

  return { status: 'SYNCED', latestSeq: pull.latest_seq };
}

async function main() {
  const SQL = await initSqlJs();
  const suffix = crypto.randomBytes(4).toString('hex');
  const ownerEmail = `p3.owner.${suffix}@example.com`;
  const staffEmail = `p3.staff.${suffix}@example.com`;
  const password = 'StrongPassword#2026';

  const phone1Supa = makeSupabase();
  const phone2Supa = makeSupabase();

  const { data: u1 } = await phone1Supa.auth.signUp({ email: ownerEmail, password });
  const { data: u2 } = await phone2Supa.auth.signUp({ email: staffEmail, password });

  const dev1 = crypto.randomUUID();
  const dev2 = crypto.randomUUID();

  const { data: biz, error: bizErr } = await phone1Supa.rpc('create_business_workspace', {
    p_business_name: `Two-Phone Egg Dist ${suffix}`,
    p_owner_display_name: 'Owner',
    p_device_id: dev1,
    p_device_name: 'Phone 1 iOS',
    p_platform: 'ios',
  });
  assert.ifError(bizErr);
  const bizId = biz.business_id;

  const { error: memErr } = await phone1Supa.rpc('add_business_member_by_email', {
    p_business_id: bizId,
    p_member_email: staffEmail,
    p_display_name: 'Van Staff',
    p_role: 'staff',
  });
  assert.ifError(memErr);

  const { error: reg2Err } = await phone2Supa.rpc('register_device', {
    p_business_id: bizId,
    p_device_id: dev2,
    p_device_name: 'Phone 2 Android',
    p_platform: 'android',
  });
  assert.ifError(reg2Err);

  // Initialize two separate phone SQLite databases & pull workspace context
  let phone1Db = await createPhoneDb(SQL);
  const phone2Db = await createPhoneDb(SQL);
  await syncPhone(phone1Db, phone1Supa, bizId, dev1);
  await syncPhone(phone2Db, phone2Supa, bizId, dev2);

  // Phone 1 creates Customer, Trader, Opening Stock (300 eggs), Purchase (600 eggs, ₹3000 total, ₹1000 paid) & syncs
  const custId = crypto.randomUUID();
  const traderId = crypto.randomUUID();
  const nowIso = new Date().toISOString();

  const seedOps = [
    { op_id: crypto.randomUUID(), entity_type: 'customer', entity_id: custId, op_type: 'CREATE', payload: { name: 'Murugan Bakery', customer_type: 'bakery', idempotency_key: crypto.randomUUID() } },
    { op_id: crypto.randomUUID(), entity_type: 'trader', entity_id: traderId, op_type: 'CREATE', payload: { name: 'Namakkal Egg Mart', location: 'Namakkal', idempotency_key: crypto.randomUUID() } },
    { op_id: crypto.randomUUID(), entity_type: 'stock_opening', entity_id: crypto.randomUUID(), op_type: 'CREATE', payload: { plates_count: 10, loose_eggs_count: 0, opening_date: '2026-12-23', idempotency_key: crypto.randomUUID() } },
    { op_id: crypto.randomUUID(), entity_type: 'purchase', entity_id: crypto.randomUUID(), op_type: 'CREATE', payload: { trader_id: traderId, purchase_date: '2026-12-23', plates_count: 20, loose_eggs_count: 0, total_amount_paise: 300000, payment_made_paise: 100000, payment_method: 'upi', idempotency_key: crypto.randomUUID() } },
  ];
  for (const op of seedOps) {
    phone1Db.run(
      `INSERT INTO sync_outbox (op_id, entity_type, entity_id, op_type, payload_json, status, created_at) VALUES (?, ?, ?, ?, ?, 'PENDING', ?);`,
      [op.op_id, op.entity_type, op.entity_id, op.op_type, JSON.stringify(op.payload), nowIso],
    );
  }
  await syncPhone(phone1Db, phone1Supa, bizId, dev1);
  await syncPhone(phone2Db, phone2Supa, bizId, dev2);

  // BOTH PHONES NOW GO OFFLINE
  // Phone 1 records Sale 1 offline: 2 plates (60 eggs) @ ₹6.00 = ₹360, ₹100 paid -> ₹260 outstanding
  const sale1Id = crypto.randomUUID();
  const sale1Idem = crypto.randomUUID();
  const sale1OpId = crypto.randomUUID();
  phone1Db.db.exec('BEGIN IMMEDIATE;');
  phone1Db.run(
    `INSERT INTO sales (id, business_id, customer_id, sale_date, occurred_at, plates_count, loose_eggs_count, total_eggs, unit_price_paise, total_amount_paise, payment_received_paise, outstanding_amount_paise, payment_method, idempotency_key, created_by, device_id, created_at, is_voided, server_seq)
     VALUES (?, ?, ?, '2026-12-23', ?, 2, 0, 60, 600, 36000, 10000, 26000, 'cash', ?, ?, ?, ?, 0, 0);`,
    [sale1Id, bizId, custId, nowIso, sale1Idem, u1.user.id, dev1, nowIso],
  );
  phone1Db.run(
    `INSERT INTO sync_outbox (op_id, entity_type, entity_id, op_type, payload_json, status, created_at) VALUES (?, 'sale', ?, 'CREATE', ?, 'PENDING', ?);`,
    [sale1OpId, sale1Id, JSON.stringify({ customer_id: custId, sale_date: '2026-12-23', plates_count: 2, loose_eggs_count: 0, unit_price_paise: 600, payment_received_paise: 10000, payment_method: 'cash', idempotency_key: sale1Idem }), nowIso],
  );
  phone1Db.db.exec('COMMIT;');

  // Simulate closing and reopening Phone 1 app before syncing
  const phone1Bytes = phone1Db.exportBytes();
  phone1Db.db.close();
  phone1Db = await createPhoneDb(SQL, phone1Bytes);
  assert.ok(phone1Db.first(`SELECT id FROM sales WHERE id = ?;`, [sale1Id]), 'Offline sale must survive app restart');

  // Phone 2 independently records Sale 2 offline: 3 plates 15 eggs (105 eggs) @ ₹5.50 = ₹577.50 credit
  // AND records Customer Payment offline: ₹500 (50000 paise)
  const sale2Id = crypto.randomUUID();
  const pay2Id = crypto.randomUUID();
  phone2Db.db.exec('BEGIN IMMEDIATE;');
  phone2Db.run(
    `INSERT INTO sales (id, business_id, customer_id, sale_date, occurred_at, plates_count, loose_eggs_count, total_eggs, unit_price_paise, total_amount_paise, payment_received_paise, outstanding_amount_paise, payment_method, idempotency_key, created_by, device_id, created_at, is_voided, server_seq)
     VALUES (?, ?, ?, '2026-12-23', ?, 3, 15, 105, 550, 57750, 0, 57750, 'none', ?, ?, ?, ?, 0, 0);`,
    [sale2Id, bizId, custId, nowIso, crypto.randomUUID(), u2.user.id, dev2, nowIso],
  );
  phone2Db.run(
    `INSERT INTO sync_outbox (op_id, entity_type, entity_id, op_type, payload_json, status, created_at) VALUES (?, 'sale', ?, 'CREATE', ?, 'PENDING', ?);`,
    [crypto.randomUUID(), sale2Id, JSON.stringify({ customer_id: custId, sale_date: '2026-12-23', plates_count: 3, loose_eggs_count: 15, unit_price_paise: 550, payment_received_paise: 0, payment_method: 'none', idempotency_key: crypto.randomUUID() }), nowIso],
  );
  phone2Db.run(
    `INSERT INTO customer_payments (id, business_id, customer_id, payment_date, occurred_at, amount_paise, payment_method, idempotency_key, created_by, device_id, created_at, is_voided, server_seq)
     VALUES (?, ?, ?, '2026-12-23', ?, 50000, 'upi', ?, ?, ?, ?, 0, 0);`,
    [pay2Id, bizId, custId, nowIso, crypto.randomUUID(), u2.user.id, dev2, nowIso],
  );
  phone2Db.run(
    `INSERT INTO sync_outbox (op_id, entity_type, entity_id, op_type, payload_json, status, created_at) VALUES (?, 'customer_payment', ?, 'CREATE', ?, 'PENDING', ?);`,
    [crypto.randomUUID(), pay2Id, JSON.stringify({ customer_id: custId, payment_date: '2026-12-23', amount_paise: 50000, payment_method: 'upi', idempotency_key: crypto.randomUUID() }), nowIso],
  );
  phone2Db.db.exec('COMMIT;');

  // Phone 1 syncs, AND retries the exact same sale1Idem payload (idempotency check -> ALREADY_APPLIED)
  await syncPhone(phone1Db, phone1Supa, bizId, dev1);
  const { data: retryRes, error: retryErr } = await phone1Supa.rpc('sync_push_operations', {
    p_business_id: bizId,
    p_device_id: dev1,
    p_ops: [{ op_id: sale1OpId, entity_type: 'sale', entity_id: sale1Id, op_type: 'CREATE', payload: { customer_id: custId, sale_date: '2026-12-23', plates_count: 2, loose_eggs_count: 0, unit_price_paise: 600, payment_received_paise: 10000, payment_method: 'cash', idempotency_key: sale1Idem } }],
  });
  assert.ifError(retryErr);
  assert.equal(retryRes.results[0].status, 'ALREADY_APPLIED');

  // Phone 2 syncs, then Phone 1 pulls Phone 2's changes
  await syncPhone(phone2Db, phone2Supa, bizId, dev2);
  await syncPhone(phone1Db, phone1Supa, bizId, dev1);

  // Verify identical Stock (300 + 600 - 60 - 105 = 735 eggs), Customer Balance (26000 + 57750 - 50000 = 33750), Trader Balance (200000) across Phone 1, Phone 2, and Cloud!
  const p1Stock = phone1Db.first(`SELECT remaining_eggs FROM v_current_stock WHERE business_id = ?;`, [bizId]);
  const p2Stock = phone2Db.first(`SELECT remaining_eggs FROM v_current_stock WHERE business_id = ?;`, [bizId]);
  const { data: cloudStock } = await phone1Supa.from('v_current_stock').select('*').eq('business_id', bizId).single();
  assert.equal(Number(p1Stock.remaining_eggs), 735);
  assert.equal(Number(p2Stock.remaining_eggs), 735);
  assert.equal(Number(cloudStock.remaining_eggs), 735);

  const p1Cust = phone1Db.first(`SELECT pending_amount_paise FROM v_customer_balances WHERE customer_id = ?;`, [custId]);
  const p2Cust = phone2Db.first(`SELECT pending_amount_paise FROM v_customer_balances WHERE customer_id = ?;`, [custId]);
  const { data: cloudCust } = await phone1Supa.from('v_customer_balances').select('*').eq('customer_id', custId).single();
  assert.equal(Number(p1Cust.pending_amount_paise), 33750);
  assert.equal(Number(p2Cust.pending_amount_paise), 33750);
  assert.equal(Number(cloudCust.pending_amount_paise), 33750);

  const p1Trader = phone1Db.first(`SELECT pending_payable_paise FROM v_trader_balances WHERE trader_id = ?;`, [traderId]);
  const p2Trader = phone2Db.first(`SELECT pending_payable_paise FROM v_trader_balances WHERE trader_id = ?;`, [traderId]);
  const { data: cloudTrader } = await phone1Supa.from('v_trader_balances').select('*').eq('trader_id', traderId).single();
  assert.equal(Number(p1Trader.pending_payable_paise), 200000);
  assert.equal(Number(p2Trader.pending_payable_paise), 200000);
  assert.equal(Number(cloudTrader.pending_payable_paise), 200000);

  // Device Revocation Test: Phone 2 records a new sale offline, Owner revokes Phone 2, Phone 2 attempts sync -> blocked, unsynchronized record preserved!
  const sale3Id = crypto.randomUUID();
  phone2Db.db.exec('BEGIN IMMEDIATE;');
  phone2Db.run(
    `INSERT INTO sales (id, business_id, customer_id, sale_date, occurred_at, plates_count, loose_eggs_count, total_eggs, unit_price_paise, total_amount_paise, payment_received_paise, outstanding_amount_paise, payment_method, idempotency_key, created_by, device_id, created_at, is_voided, server_seq)
     VALUES (?, ?, ?, '2026-12-23', ?, 0, 10, 10, 600, 6000, 0, 6000, 'none', ?, ?, ?, ?, 0, 0);`,
    [sale3Id, bizId, custId, nowIso, crypto.randomUUID(), u2.user.id, dev2, nowIso],
  );
  phone2Db.run(
    `INSERT INTO sync_outbox (op_id, entity_type, entity_id, op_type, payload_json, status, created_at) VALUES (?, 'sale', ?, 'CREATE', ?, 'PENDING', ?);`,
    [crypto.randomUUID(), sale3Id, JSON.stringify({ customer_id: custId, sale_date: '2026-12-23', plates_count: 0, loose_eggs_count: 10, unit_price_paise: 600, payment_received_paise: 0, payment_method: 'none', idempotency_key: crypto.randomUUID() }), nowIso],
  );
  phone2Db.db.exec('COMMIT;');

  const { error: revokeErr } = await phone1Supa.rpc('revoke_device', {
    p_business_id: bizId,
    p_target_device_id: dev2,
    p_reason: 'Device lost',
  });
  assert.ifError(revokeErr);

  const revokedSync = await syncPhone(phone2Db, phone2Supa, bizId, dev2);
  assert.equal(revokedSync.status, 'DEVICE_REVOKED');

  // Verify unsynchronized sale3Id and BLOCKED_REVOKED outbox row are STILL preserved locally on Phone 2!
  const preservedSale = phone2Db.first(`SELECT * FROM sales WHERE id = ?;`, [sale3Id]);
  const preservedOutbox = phone2Db.first(`SELECT * FROM sync_outbox WHERE entity_id = ?;`, [sale3Id]);
  assert.ok(preservedSale, 'Unsynchronized sale must NOT be deleted on device revocation');
  assert.equal(preservedOutbox.status, 'BLOCKED_REVOKED');

  // Verify cloud did NOT accept sale3Id
  const { data: cloudSale3 } = await phone1Supa.from('sales').select('*').eq('id', sale3Id);
  assert.equal(cloudSale3.length, 0);

  console.log('ALL PHASE 3 TWO-PHONE OFFLINE SYNC, APP RESTART, IDEMPOTENCY & REVOCATION TESTS PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
