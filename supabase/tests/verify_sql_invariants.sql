-- ============================================================================
-- SQL Invariant & Immutability Verification (executes inside rolled-back TX)
-- Run against local Postgres:
--   docker exec -i supabase_db_Egg_Sales_Software psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/verify_sql_invariants.sql
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_user_id UUID := gen_random_uuid();
  v_biz_id UUID := gen_random_uuid();
  v_dev_id UUID := gen_random_uuid();
  v_cust_id UUID := gen_random_uuid();
  v_trader_id UUID := gen_random_uuid();
  v_sale1_id UUID := gen_random_uuid();
  v_sale2_id UUID := gen_random_uuid();
  v_pay1_id UUID := gen_random_uuid();
  v_pay2_id UUID := gen_random_uuid();
  v_rem_eggs BIGINT;
  v_cust_rec RECORD;
  v_trader_rec RECORD;
BEGIN
  -- Seed minimal auth user + business + member + device
  INSERT INTO auth.users (id, email) VALUES (v_user_id, 'sqltest@example.com');
  INSERT INTO public.businesses (id, name) VALUES (v_biz_id, 'SQL Test Eggs');
  INSERT INTO public.business_sync_counters (business_id, last_seq) VALUES (v_biz_id, 0);
  INSERT INTO public.business_members (business_id, user_id, role, display_name)
    VALUES (v_biz_id, v_user_id, 'owner', 'Tester');
  INSERT INTO public.devices (id, business_id, user_id, device_name, platform)
    VALUES (v_dev_id, v_biz_id, v_user_id, 'Test Device', 'ios');

  -- Customer + Trader
  INSERT INTO public.customers (id, business_id, name, idempotency_key, created_by, device_id, server_seq)
    VALUES (v_cust_id, v_biz_id, 'Fanout Shop', gen_random_uuid(), v_user_id, v_dev_id, 1);
  INSERT INTO public.traders (id, business_id, name, idempotency_key, created_by, device_id, server_seq)
    VALUES (v_trader_id, v_biz_id, 'Namakkal Trader', gen_random_uuid(), v_user_id, v_dev_id, 2);

  -- Opening Balances (+5000 INR customer, -2000 INR trader advance)
  INSERT INTO public.customer_opening_balances (id, business_id, customer_id, opening_date, amount_paise, idempotency_key, created_by, device_id, server_seq)
    VALUES (gen_random_uuid(), v_biz_id, v_cust_id, '2026-12-01', 500000, gen_random_uuid(), v_user_id, v_dev_id, 3);
  INSERT INTO public.trader_opening_balances (id, business_id, trader_id, opening_date, amount_paise, idempotency_key, created_by, device_id, server_seq)
    VALUES (gen_random_uuid(), v_biz_id, v_trader_id, '2026-12-01', -200000, gen_random_uuid(), v_user_id, v_dev_id, 4);

  -- Stock Opening (10 plates = 300 eggs) + Purchase (10 plates = 300 eggs, ₹1,500 credit)
  INSERT INTO public.stock_openings (id, business_id, plates_count, loose_eggs_count, opening_eggs, opening_date, idempotency_key, created_by, device_id, server_seq)
    VALUES (gen_random_uuid(), v_biz_id, 10, 0, 300, '2026-12-01', gen_random_uuid(), v_user_id, v_dev_id, 5);
  INSERT INTO public.purchases (id, business_id, trader_id, purchase_date, occurred_at, plates_count, loose_eggs_count, total_eggs, total_amount_paise, payment_made_paise, outstanding_amount_paise, payment_method, idempotency_key, created_by, device_id, server_seq)
    VALUES (gen_random_uuid(), v_biz_id, v_trader_id, '2026-12-23', now(), 10, 0, 300, 150000, 0, 150000, 'none', gen_random_uuid(), v_user_id, v_dev_id, 6);

  -- Multiple Sales (2 sales) + Multiple Payments (2 payments) to prove NO SQL join fan-out
  INSERT INTO public.sales (id, business_id, customer_id, sale_date, occurred_at, plates_count, loose_eggs_count, total_eggs, unit_price_paise, total_amount_paise, payment_received_paise, outstanding_amount_paise, payment_method, idempotency_key, created_by, device_id, server_seq)
    VALUES
      (v_sale1_id, v_biz_id, v_cust_id, '2026-12-23', now(), 1, 0, 30, 600, 18000, 0, 18000, 'none', gen_random_uuid(), v_user_id, v_dev_id, 7),
      (v_sale2_id, v_biz_id, v_cust_id, '2026-12-23', now(), 2, 0, 60, 600, 36000, 10000, 26000, 'cash', gen_random_uuid(), v_user_id, v_dev_id, 8);

  INSERT INTO public.customer_payments (id, business_id, customer_id, payment_date, occurred_at, amount_paise, payment_method, idempotency_key, created_by, device_id, server_seq)
    VALUES
      (v_pay1_id, v_biz_id, v_cust_id, '2026-12-23', now(), 100000, 'cash', gen_random_uuid(), v_user_id, v_dev_id, 9),
      (v_pay2_id, v_biz_id, v_cust_id, '2026-12-23', now(), 50000, 'upi', gen_random_uuid(), v_user_id, v_dev_id, 10);

  -- Expected customer net = 500000 (open) + (18000 + 26000) - (100000 + 50000) = 394000 paise
  SELECT * INTO v_cust_rec FROM public.v_customer_balances WHERE customer_id = v_cust_id;
  IF v_cust_rec.net_balance_paise <> 394000 OR v_cust_rec.pending_amount_paise <> 394000 OR v_cust_rec.advance_credit_paise <> 0 THEN
    RAISE EXCEPTION 'Customer balance mismatch (fan-out or math error): got %', v_cust_rec.net_balance_paise;
  END IF;

  -- Expected trader net = -200000 (advance) + 150000 (purchase credit) = -50000 => ADVANCE_PAID 50000
  SELECT * INTO v_trader_rec FROM public.v_trader_balances WHERE trader_id = v_trader_id;
  IF v_trader_rec.net_balance_paise <> -50000 OR v_trader_rec.pending_payable_paise <> 0 OR v_trader_rec.advance_paid_paise <> 50000 OR v_trader_rec.balance_status <> 'ADVANCE_PAID' THEN
    RAISE EXCEPTION 'Trader balance mismatch: got net=%, adv=%', v_trader_rec.net_balance_paise, v_trader_rec.advance_paid_paise;
  END IF;

  -- Expected remaining stock = 300 + 300 - (30 + 60) = 510 eggs
  SELECT remaining_eggs INTO v_rem_eggs FROM public.v_current_stock WHERE business_id = v_biz_id;
  IF v_rem_eggs <> 510 THEN
    RAISE EXCEPTION 'Stock mismatch: expected 510, got %', v_rem_eggs;
  END IF;

  -- Verify immutability trigger rejects direct financial edit
  BEGIN
    UPDATE public.sales SET total_amount_paise = 999999 WHERE id = v_sale1_id;
    RAISE EXCEPTION 'Expected immutability trigger to block direct sale edit!';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%cannot be edited%' THEN
      RAISE;
    END IF;
  END;

  -- Verify DELETE trigger rejects deletion
  BEGIN
    DELETE FROM public.sales WHERE id = v_sale1_id;
    RAISE EXCEPTION 'Expected delete trigger to block sale deletion!';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%Deletion is prohibited%' THEN
      RAISE;
    END IF;
  END;

  -- Verify valid void updates derived stock & balance
  UPDATE public.sales
  SET is_voided = true, voided_at = now(), voided_by = v_user_id, voided_device_id = v_dev_id, void_reason = 'Test void', server_seq = 11
  WHERE id = v_sale1_id;

  SELECT remaining_eggs INTO v_rem_eggs FROM public.v_current_stock WHERE business_id = v_biz_id;
  IF v_rem_eggs <> 540 THEN
    RAISE EXCEPTION 'Post-void stock mismatch: expected 540, got %', v_rem_eggs;
  END IF;

  SELECT net_balance_paise INTO v_cust_rec FROM public.v_customer_balances WHERE customer_id = v_cust_id;
  IF v_cust_rec.net_balance_paise <> 376000 THEN
    RAISE EXCEPTION 'Post-void customer balance mismatch: expected 376000, got %', v_cust_rec.net_balance_paise;
  END IF;

  -- Verify un-voiding is blocked
  BEGIN
    UPDATE public.sales SET is_voided = false WHERE id = v_sale1_id;
    RAISE EXCEPTION 'Expected immutability trigger to block un-voiding!';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%cannot be modified or un-voided%' THEN
      RAISE;
    END IF;
  END;

  RAISE NOTICE 'ALL SQL INVARIANTS, FAN-OUT CHECKS, OPENING BALANCES, STOCK & TRIGGERS PASSED';
END $$;

ROLLBACK;
