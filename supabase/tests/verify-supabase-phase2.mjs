/**
 * End-to-End Integration Test against local Supabase (Auth + PostgREST + RLS + RPCs).
 * Reads SUPABASE_URL, SUPABASE_ANON_KEY, and optional MAILPIT_URL from env (never hardcoded).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';

const SUPABASE_URL = process.env.SUPABASE_URL ?? 'http://127.0.0.1:54331';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const MAILPIT_URL = process.env.MAILPIT_URL ?? 'http://127.0.0.1:54334';

if (!SUPABASE_ANON_KEY) {
  throw new Error('SUPABASE_ANON_KEY environment variable is required');
}

function makeClient() {
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

async function main() {
  const suffix = crypto.randomBytes(4).toString('hex');
  const ownerAEmail = `owner.a.${suffix}@example.com`;
  const staffAEmail = `staff.a.${suffix}@example.com`;
  const ownerBEmail = `owner.b.${suffix}@example.com`;
  const password = 'StrongPassword#2026';

  const ownerAClient = makeClient();
  const staffAClient = makeClient();
  const ownerBClient = makeClient();

  // 1. Sign up 3 separate Email/Password users
  for (const [client, email] of [
    [ownerAClient, ownerAEmail],
    [staffAClient, staffAEmail],
    [ownerBClient, ownerBEmail],
  ]) {
    const { data, error } = await client.auth.signUp({ email, password });
    assert.ifError(error);
    assert.ok(data.session, `Expected active session for ${email}`);
  }

  // 2. Owner A creates Business A with Device A1
  const devA1 = crypto.randomUUID();
  const { data: bizA, error: bizAErr } = await ownerAClient.rpc('create_business_workspace', {
    p_business_name: `Namakkal Egg Traders A ${suffix}`,
    p_business_name_ta: 'நாமக்கல் முட்டை விற்பனை',
    p_owner_display_name: 'Owner A',
    p_device_id: devA1,
    p_device_name: 'Owner iPhone',
    p_platform: 'ios',
  });
  assert.ifError(bizAErr);
  const bizAId = bizA.business_id;

  // Owner A invites/links Staff A and Staff A registers Device A2
  const { error: addMemberErr } = await ownerAClient.rpc('add_business_member_by_email', {
    p_business_id: bizAId,
    p_member_email: staffAEmail,
    p_display_name: 'Van Staff A',
    p_role: 'staff',
  });
  assert.ifError(addMemberErr);

  const devA2 = crypto.randomUUID();
  const { data: regA2, error: regA2Err } = await staffAClient.rpc('register_device', {
    p_business_id: bizAId,
    p_device_id: devA2,
    p_device_name: 'Delivery Van Android',
    p_platform: 'android',
    p_app_version: '1.0.0',
  });
  assert.ifError(regA2Err);
  assert.equal(regA2.status, 'DEVICE_REGISTERED');

  // Owner B creates separate Business B with Device B1
  const devB1 = crypto.randomUUID();
  const { data: bizB, error: bizBErr } = await ownerBClient.rpc('create_business_workspace', {
    p_business_name: `Competitor Eggs B ${suffix}`,
    p_owner_display_name: 'Owner B',
    p_device_id: devB1,
    p_device_name: 'Owner B Phone',
    p_platform: 'android',
  });
  assert.ifError(bizBErr);
  const bizBId = bizB.business_id;

  // 3. Device A1 pushes initial master data, opening stock, opening balances, and purchase
  const cust1Id = crypto.randomUUID();
  const cust2Id = crypto.randomUUID();
  const trader1Id = crypto.randomUUID();
  const stockOpenId = crypto.randomUUID();
  const purchase1Id = crypto.randomUUID();

  const push1Ops = [
    {
      op_id: crypto.randomUUID(),
      entity_type: 'customer',
      entity_id: cust1Id,
      op_type: 'CREATE',
      payload: { name: 'Murugan Bakery', customer_type: 'bakery', phone: '9876543210', phone_normalized: '9876543210', idempotency_key: crypto.randomUUID() },
    },
    {
      op_id: crypto.randomUUID(),
      entity_type: 'customer_opening_balance',
      entity_id: crypto.randomUUID(),
      op_type: 'CREATE',
      payload: { customer_id: cust1Id, opening_date: '2026-12-01', amount_paise: 500000, notes: 'Previous ledger', idempotency_key: crypto.randomUUID() },
    },
    {
      op_id: crypto.randomUUID(),
      entity_type: 'customer',
      entity_id: cust2Id,
      op_type: 'CREATE',
      payload: { name: 'Hotel Annapoorna', customer_type: 'hotel', idempotency_key: crypto.randomUUID() },
    },
    {
      op_id: crypto.randomUUID(),
      entity_type: 'customer_opening_balance',
      entity_id: crypto.randomUUID(),
      op_type: 'CREATE',
      payload: { customer_id: cust2Id, opening_date: '2026-12-01', amount_paise: -50000, notes: 'Customer advance', idempotency_key: crypto.randomUUID() },
    },
    {
      op_id: crypto.randomUUID(),
      entity_type: 'trader',
      entity_id: trader1Id,
      op_type: 'CREATE',
      payload: { name: 'Namakkal Egg Mart', location: 'Namakkal', idempotency_key: crypto.randomUUID() },
    },
    {
      op_id: crypto.randomUUID(),
      entity_type: 'trader_opening_balance',
      entity_id: crypto.randomUUID(),
      op_type: 'CREATE',
      payload: { trader_id: trader1Id, opening_date: '2026-12-01', amount_paise: 1000000, notes: 'Previous payable', idempotency_key: crypto.randomUUID() },
    },
    {
      op_id: crypto.randomUUID(),
      entity_type: 'stock_opening',
      entity_id: stockOpenId,
      op_type: 'CREATE',
      payload: { plates_count: 10, loose_eggs_count: 0, opening_date: '2026-12-01', idempotency_key: crypto.randomUUID() },
    },
    {
      op_id: crypto.randomUUID(),
      entity_type: 'purchase',
      entity_id: purchase1Id,
      op_type: 'CREATE',
      payload: {
        trader_id: trader1Id,
        purchase_date: '2026-12-23',
        plates_count: 20,
        loose_eggs_count: 0,
        total_amount_paise: 300000,
        payment_made_paise: 100000,
        payment_method: 'upi',
        idempotency_key: crypto.randomUUID(),
      },
    },
  ];

  const { data: push1Res, error: push1Err } = await ownerAClient.rpc('sync_push_operations', {
    p_business_id: bizAId,
    p_device_id: devA1,
    p_ops: push1Ops,
  });
  assert.ifError(push1Err);
  assert.equal(push1Res.results.length, 8);

  // 4. Device A2 (Staff A) pulls data and verifies shared multi-device state
  const { data: pullA2, error: pullA2Err } = await staffAClient.rpc('sync_pull_changes', {
    p_business_id: bizAId,
    p_device_id: devA2,
    p_after_seq: 0,
  });
  assert.ifError(pullA2Err);
  assert.equal(pullA2.customers.length, 2);
  assert.equal(pullA2.traders.length, 1);
  assert.equal(pullA2.purchases.length, 1);

  // 5. Device A2 pushes a Sale, multiple Option-2 Customer Payments (creating Advance Credit),
  //    Trader Payment (creating Advance Paid), and a Manual Stock Adjustment (breakage)
  const sale1Id = crypto.randomUUID();
  const sale1Idem = crypto.randomUUID();
  const push2Ops = [
    {
      op_id: crypto.randomUUID(),
      entity_type: 'sale',
      entity_id: sale1Id,
      op_type: 'CREATE',
      payload: {
        customer_id: cust1Id,
        sale_date: '2026-12-23',
        plates_count: 2,
        loose_eggs_count: 15, // 75 eggs
        unit_price_paise: 600, // ₹6.00 => total 45,000 paise (₹450)
        payment_received_paise: 15000, // ₹150 => outstanding 30,000 paise (₹300)
        payment_method: 'cash',
        idempotency_key: sale1Idem,
      },
    },
    {
      op_id: crypto.randomUUID(),
      entity_type: 'customer_payment',
      entity_id: crypto.randomUUID(),
      op_type: 'CREATE',
      payload: { customer_id: cust1Id, payment_date: '2026-12-23', amount_paise: 200000, payment_method: 'cash', idempotency_key: crypto.randomUUID() },
    },
    {
      op_id: crypto.randomUUID(),
      entity_type: 'customer_payment',
      entity_id: crypto.randomUUID(),
      op_type: 'CREATE',
      payload: { customer_id: cust1Id, payment_date: '2026-12-23', amount_paise: 400000, payment_method: 'upi', idempotency_key: crypto.randomUUID() },
    },
    {
      op_id: crypto.randomUUID(),
      entity_type: 'trader_payment',
      entity_id: crypto.randomUUID(),
      op_type: 'CREATE',
      payload: { trader_id: trader1Id, payment_date: '2026-12-23', amount_paise: 1300000, payment_method: 'bank_transfer', idempotency_key: crypto.randomUUID() },
    },
    {
      op_id: crypto.randomUUID(),
      entity_type: 'stock_adjustment',
      entity_id: crypto.randomUUID(),
      op_type: 'CREATE',
      payload: {
        adjustment_date: '2026-12-23',
        adjustment_type: 'decrease',
        plates_count: 1,
        loose_eggs_count: 5, // -35 eggs
        reason_category: 'breakage',
        reason_notes: 'Cracked tray during unloading',
        idempotency_key: crypto.randomUUID(),
      },
    },
  ];

  const { data: push2Res, error: push2Err } = await staffAClient.rpc('sync_push_operations', {
    p_business_id: bizAId,
    p_device_id: devA2,
    p_ops: push2Ops,
  });
  assert.ifError(push2Err);
  assert.equal(push2Res.results[0].status, 'APPLIED');

  // Retry exact same push2Ops -> must deduplicate via idempotency_key
  const { data: retryRes, error: retryErr } = await staffAClient.rpc('sync_push_operations', {
    p_business_id: bizAId,
    p_device_id: devA2,
    p_ops: push2Ops,
  });
  assert.ifError(retryErr);
  for (const r of retryRes.results) {
    assert.equal(r.status, 'ALREADY_APPLIED');
  }

  // 6. Verify derived stock & Option 2 customer/trader balances via RLS-enforced views
  const { data: stockRows, error: stockErr } = await ownerAClient
    .from('v_current_stock')
    .select('*')
    .eq('business_id', bizAId);
  assert.ifError(stockErr);
  // 300 (opening) + 600 (purchase) - 75 (sale) - 35 (breakage) = 790 eggs
  assert.equal(Number(stockRows[0].remaining_eggs), 790);

  const { data: custBalances, error: custBalErr } = await ownerAClient
    .from('v_customer_balances')
    .select('*')
    .eq('business_id', bizAId);
  assert.ifError(custBalErr);
  const cust1Bal = custBalances.find((c) => c.customer_id === cust1Id);
  const cust2Bal = custBalances.find((c) => c.customer_id === cust2Id);
  // Cust1: 500000 + 30000 - 600000 = -70000 => pending 0, advance_credit 70000
  assert.equal(Number(cust1Bal.net_balance_paise), -70000);
  assert.equal(Number(cust1Bal.pending_amount_paise), 0);
  assert.equal(Number(cust1Bal.advance_credit_paise), 70000);
  assert.equal(cust1Bal.balance_status, 'ADVANCE_CREDIT');
  // Cust2: -50000 opening => advance_credit 50000
  assert.equal(Number(cust2Bal.advance_credit_paise), 50000);

  const { data: traderBalances, error: traderBalErr } = await ownerAClient
    .from('v_trader_balances')
    .select('*')
    .eq('business_id', bizAId);
  assert.ifError(traderBalErr);
  // Trader1: 1000000 + 200000 - 1300000 = -100000 => pending 0, advance_paid 100000
  assert.equal(Number(traderBalances[0].net_balance_paise), -100000);
  assert.equal(Number(traderBalances[0].pending_payable_paise), 0);
  assert.equal(Number(traderBalances[0].advance_paid_paise), 100000);
  assert.equal(traderBalances[0].balance_status, 'ADVANCE_PAID');

  // 7. Void the sale with mandatory reason and verify recalculation + preservation of original record
  const { error: voidErr } = await ownerAClient.rpc('sync_push_operations', {
    p_business_id: bizAId,
    p_device_id: devA1,
    p_ops: [
      {
        op_id: crypto.randomUUID(),
        entity_type: 'sale',
        entity_id: sale1Id,
        op_type: 'VOID',
        payload: { void_reason: 'Duplicate customer entry' },
      },
    ],
  });
  assert.ifError(voidErr);

  const { data: stockAfterVoid } = await ownerAClient.from('v_current_stock').select('*').eq('business_id', bizAId);
  assert.equal(Number(stockAfterVoid[0].remaining_eggs), 865); // 790 + 75 restored

  const { data: cust1AfterVoid } = await ownerAClient
    .from('v_customer_balances')
    .select('*')
    .eq('customer_id', cust1Id)
    .single();
  assert.equal(Number(cust1AfterVoid.net_balance_paise), -100000); // 500000 - 600000

  const { data: voidedSaleRow } = await ownerAClient.from('sales').select('*').eq('id', sale1Id).single();
  assert.equal(voidedSaleRow.is_voided, true);
  assert.equal(voidedSaleRow.void_reason, 'Duplicate customer entry');
  assert.equal(Number(voidedSaleRow.total_amount_paise), 45000);

  // 8. Verify direct DELETE / UPDATE via PostgREST is denied
  const { error: directDelErr } = await ownerAClient.from('sales').delete().eq('id', sale1Id);
  assert.ok(directDelErr, 'Direct PostgREST DELETE on sales must be rejected');

  // 9. Verify strict Tenant Isolation (Owner B cannot read or sync Business A)
  const { data: bSeesCustomers, error: bCustErr } = await ownerBClient
    .from('customers')
    .select('*')
    .eq('business_id', bizAId);
  assert.ifError(bCustErr);
  assert.equal(bSeesCustomers.length, 0);

  const { data: bSeesBalances } = await ownerBClient
    .from('v_customer_balances')
    .select('*')
    .eq('business_id', bizAId);
  assert.equal(bSeesBalances.length, 0);

  const { data: bSeesStock } = await ownerBClient
    .from('v_current_stock')
    .select('*')
    .eq('business_id', bizAId);
  assert.equal(bSeesStock.length, 0);

  const { error: bPullErr } = await ownerBClient.rpc('sync_pull_changes', {
    p_business_id: bizAId,
    p_device_id: devB1,
    p_after_seq: 0,
  });
  assert.ok(bPullErr, 'Owner B must be blocked from pulling Business A');

  // 10. Verify device revocation blocks revoked device from syncing
  const { error: revokeErr } = await ownerAClient.rpc('revoke_device', {
    p_business_id: bizAId,
    p_target_device_id: devA2,
    p_reason: 'Phone replaced',
  });
  assert.ifError(revokeErr);

  const { error: revokedPushErr } = await staffAClient.rpc('sync_push_operations', {
    p_business_id: bizAId,
    p_device_id: devA2,
    p_ops: [],
  });
  assert.ok(revokedPushErr, 'Revoked device must not be allowed to push');

  // 11. Verify Email Password Recovery triggers email to local Mailpit
  const { error: resetErr } = await staffAClient.auth.resetPasswordForEmail(staffAEmail, {
    redirectTo: 'eggmanager://auth/reset-password',
  });
  assert.ifError(resetErr);

  const mailRes = await fetch(`${MAILPIT_URL}/api/v1/messages`);
  assert.equal(mailRes.status, 200);
  const mailBody = await mailRes.json();
  const hasRecoveryMail = (mailBody.messages ?? []).some((m) =>
    (m.To ?? []).some((to) => to.Address === staffAEmail),
  );
  assert.ok(hasRecoveryMail, 'Expected password recovery email in local Mailpit');

  // 12. Verify audit_logs captured creations, voids, sync, and device events
  const { data: auditRows, error: auditErr } = await ownerAClient
    .from('audit_logs')
    .select('category, action')
    .eq('business_id', bizAId);
  assert.ifError(auditErr);
  const actions = new Set(auditRows.map((r) => r.action));
  for (const expected of [
    'BUSINESS_CREATED',
    'MEMBER_ADDED',
    'DEVICE_REGISTERED',
    'SALE_CREATED',
    'SALE_VOIDED',
    'CUSTOMER_PAYMENT_CREATED',
    'TRADER_PAYMENT_CREATED',
    'STOCK_ADJUSTMENT_CREATED',
    'SYNC_PUSH_COMPLETED',
    'DEVICE_REVOKED',
  ]) {
    assert.ok(actions.has(expected), `Missing audit action: ${expected}`);
  }

  console.log('ALL SUPABASE AUTH, MULTI-DEVICE, BALANCE, STOCK, IDEMPOTENCY, AUDIT & RLS TESTS PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
