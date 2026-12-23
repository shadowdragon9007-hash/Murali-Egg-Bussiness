-- ============================================================================
-- Migration 0006: Customer Archive/Delete Protection & Test Data Reset RPC
-- 1. Adds reset_epoch tracking on businesses to protect against stale offline
--    outbox pushes after a test data reset.
-- 2. Guards reject_row_deletion() with transaction-local
--    app.allow_protected_delete so direct DELETE remains forbidden while
--    authorized SECURITY DEFINER RPCs can delete unused customers or reset
--    test data atomically.
-- 3. Updates sync_push_operations to:
--    - Enforce reset_epoch / last_reset_at against stale offline outboxes
--    - Reject new sales to archived (is_active = false) customers
--    - Support DELETE_MASTER for customers with zero financial references
-- 4. Updates sync_pull_changes to return reset_epoch and last_reset_at.
-- 5. Adds owner-only reset_business_test_data RPC.
-- ============================================================================

ALTER TABLE public.businesses
  ADD COLUMN IF NOT EXISTS reset_epoch INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_reset_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS last_reset_by UUID NULL REFERENCES auth.users(id);

CREATE OR REPLACE FUNCTION public.reject_row_deletion()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_setting('app.allow_protected_delete', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Deletion is prohibited on financial/audit table % (id: %)', TG_TABLE_NAME, OLD.id;
END;
$$;

DROP FUNCTION IF EXISTS public.sync_push_operations(UUID, UUID, JSONB);

CREATE OR REPLACE FUNCTION public.sync_push_operations(
  p_business_id UUID,
  p_device_id UUID,
  p_ops JSONB,
  p_reset_epoch INTEGER DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_device_active BOOLEAN;
  v_reset_epoch INTEGER := 0;
  v_last_reset_at TIMESTAMPTZ;
  v_op JSONB;
  v_op_id TEXT;
  v_entity_type TEXT;
  v_entity_id UUID;
  v_op_type TEXT;
  v_payload JSONB;
  v_idem_key UUID;
  v_existing_seq BIGINT;
  v_existing_voided BOOLEAN;
  v_cust_active BOOLEAN;
  v_has_refs BOOLEAN;
  v_seq BIGINT;
  v_results JSONB := '[]'::jsonb;
  v_applied_count INTEGER := 0;
  v_latest_seq BIGINT := 0;
  v_plates INTEGER;
  v_loose SMALLINT;
  v_total_eggs INTEGER;
  v_total_amount BIGINT;
  v_paid BIGINT;
  v_outstanding BIGINT;
  v_void_reason TEXT;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_business_member(p_business_id) THEN
    RAISE EXCEPTION 'Unauthorized business access';
  END IF;

  SELECT is_active INTO v_device_active
  FROM public.devices
  WHERE id = p_device_id AND business_id = p_business_id;

  IF v_device_active IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Device is unregistered or revoked';
  END IF;

  IF jsonb_typeof(p_ops) <> 'array' THEN
    RAISE EXCEPTION 'p_ops must be a JSON array';
  END IF;

  -- Serialize writes per business so server_seq is monotonic and gap-free per commit
  PERFORM pg_advisory_xact_lock(hashtextextended(p_business_id::text, 0));

  SELECT reset_epoch, last_reset_at
  INTO v_reset_epoch, v_last_reset_at
  FROM public.businesses
  WHERE id = p_business_id;

  IF coalesce(v_reset_epoch, 0) > 0 AND (p_reset_epoch IS NULL OR p_reset_epoch < v_reset_epoch) THEN
    RAISE EXCEPTION 'RESET_EPOCH_MISMATCH: Business test data was reset on server (epoch %). Sync pull required.', v_reset_epoch;
  END IF;

  FOR v_op IN SELECT * FROM jsonb_array_elements(p_ops)
  LOOP
    v_op_id := v_op->>'op_id';
    v_entity_type := v_op->>'entity_type';
    v_entity_id := (v_op->>'entity_id')::UUID;
    v_op_type := v_op->>'op_type';
    v_payload := v_op->'payload';
    v_idem_key := coalesce((v_payload->>'idempotency_key')::UUID, v_entity_id);
    v_existing_seq := NULL;

    IF v_last_reset_at IS NOT NULL THEN
      IF coalesce((v_payload->>'occurred_at')::TIMESTAMPTZ, (v_payload->>'created_at')::TIMESTAMPTZ) < v_last_reset_at THEN
        RAISE EXCEPTION 'RESET_EPOCH_MISMATCH: Stale pre-reset operation % rejected.', v_op_id;
      END IF;
    END IF;

    -- ======================== CREATE OPERATIONS ========================
    IF v_op_type = 'CREATE' THEN
      IF v_entity_type = 'customer' THEN
        SELECT server_seq INTO v_existing_seq FROM public.customers
        WHERE business_id = p_business_id AND (id = v_entity_id OR idempotency_key = v_idem_key) LIMIT 1;

        IF v_existing_seq IS NOT NULL THEN
          v_results := v_results || jsonb_build_object('op_id', v_op_id, 'status', 'ALREADY_APPLIED', 'server_seq', v_existing_seq);
          CONTINUE;
        END IF;

        v_seq := public.next_business_seq(p_business_id);
        INSERT INTO public.customers (
          id, business_id, name, customer_type, phone, phone_normalized,
          address, notes, is_active, version, idempotency_key, created_by, device_id, created_at, updated_at, server_seq
        ) VALUES (
          v_entity_id, p_business_id, trim(v_payload->>'name'),
          coalesce(v_payload->>'customer_type', 'retail_shop'),
          v_payload->>'phone', v_payload->>'phone_normalized',
          v_payload->>'address', v_payload->>'notes', true, 1,
          v_idem_key, v_user_id, p_device_id,
          coalesce((v_payload->>'created_at')::TIMESTAMPTZ, now()), now(), v_seq
        );

        INSERT INTO public.audit_logs (business_id, actor_user_id, device_id, category, action, entity_type, entity_id, details, occurred_at, server_seq)
        VALUES (p_business_id, v_user_id, p_device_id, 'master_data', 'CUSTOMER_CREATED', 'customers', v_entity_id,
                jsonb_build_object('name', trim(v_payload->>'name')), now(), v_seq);

      ELSIF v_entity_type = 'customer_opening_balance' THEN
        SELECT server_seq INTO v_existing_seq FROM public.customer_opening_balances
        WHERE business_id = p_business_id AND (id = v_entity_id OR idempotency_key = v_idem_key) LIMIT 1;

        IF v_existing_seq IS NOT NULL THEN
          v_results := v_results || jsonb_build_object('op_id', v_op_id, 'status', 'ALREADY_APPLIED', 'server_seq', v_existing_seq);
          CONTINUE;
        END IF;

        v_seq := public.next_business_seq(p_business_id);
        INSERT INTO public.customer_opening_balances (
          id, business_id, customer_id, opening_date, amount_paise, notes,
          idempotency_key, created_by, device_id, created_at, server_seq
        ) VALUES (
          v_entity_id, p_business_id, (v_payload->>'customer_id')::UUID,
          (v_payload->>'opening_date')::DATE, (v_payload->>'amount_paise')::BIGINT,
          v_payload->>'notes', v_idem_key, v_user_id, p_device_id,
          coalesce((v_payload->>'created_at')::TIMESTAMPTZ, now()), v_seq
        );

        INSERT INTO public.audit_logs (business_id, actor_user_id, device_id, category, action, entity_type, entity_id, details, occurred_at, server_seq)
        VALUES (p_business_id, v_user_id, p_device_id, 'transaction', 'CUSTOMER_OPENING_CREATED', 'customer_opening_balances', v_entity_id,
                jsonb_build_object('customer_id', v_payload->>'customer_id', 'amount_paise', (v_payload->>'amount_paise')::BIGINT, 'opening_date', v_payload->>'opening_date'),
                now(), v_seq);

      ELSIF v_entity_type = 'trader' THEN
        SELECT server_seq INTO v_existing_seq FROM public.traders
        WHERE business_id = p_business_id AND (id = v_entity_id OR idempotency_key = v_idem_key) LIMIT 1;

        IF v_existing_seq IS NOT NULL THEN
          v_results := v_results || jsonb_build_object('op_id', v_op_id, 'status', 'ALREADY_APPLIED', 'server_seq', v_existing_seq);
          CONTINUE;
        END IF;

        v_seq := public.next_business_seq(p_business_id);
        INSERT INTO public.traders (
          id, business_id, name, location, phone, phone_normalized,
          notes, is_active, version, idempotency_key, created_by, device_id, created_at, updated_at, server_seq
        ) VALUES (
          v_entity_id, p_business_id, trim(v_payload->>'name'),
          coalesce(nullif(trim(v_payload->>'location'), ''), 'Namakkal'),
          v_payload->>'phone', v_payload->>'phone_normalized',
          v_payload->>'notes', true, 1, v_idem_key, v_user_id, p_device_id,
          coalesce((v_payload->>'created_at')::TIMESTAMPTZ, now()), now(), v_seq
        );

        INSERT INTO public.audit_logs (business_id, actor_user_id, device_id, category, action, entity_type, entity_id, details, occurred_at, server_seq)
        VALUES (p_business_id, v_user_id, p_device_id, 'master_data', 'TRADER_CREATED', 'traders', v_entity_id,
                jsonb_build_object('name', trim(v_payload->>'name')), now(), v_seq);

      ELSIF v_entity_type = 'trader_opening_balance' THEN
        SELECT server_seq INTO v_existing_seq FROM public.trader_opening_balances
        WHERE business_id = p_business_id AND (id = v_entity_id OR idempotency_key = v_idem_key) LIMIT 1;

        IF v_existing_seq IS NOT NULL THEN
          v_results := v_results || jsonb_build_object('op_id', v_op_id, 'status', 'ALREADY_APPLIED', 'server_seq', v_existing_seq);
          CONTINUE;
        END IF;

        v_seq := public.next_business_seq(p_business_id);
        INSERT INTO public.trader_opening_balances (
          id, business_id, trader_id, opening_date, amount_paise, notes,
          idempotency_key, created_by, device_id, created_at, server_seq
        ) VALUES (
          v_entity_id, p_business_id, (v_payload->>'trader_id')::UUID,
          (v_payload->>'opening_date')::DATE, (v_payload->>'amount_paise')::BIGINT,
          v_payload->>'notes', v_idem_key, v_user_id, p_device_id,
          coalesce((v_payload->>'created_at')::TIMESTAMPTZ, now()), v_seq
        );

        INSERT INTO public.audit_logs (business_id, actor_user_id, device_id, category, action, entity_type, entity_id, details, occurred_at, server_seq)
        VALUES (p_business_id, v_user_id, p_device_id, 'transaction', 'TRADER_OPENING_CREATED', 'trader_opening_balances', v_entity_id,
                jsonb_build_object('trader_id', v_payload->>'trader_id', 'amount_paise', (v_payload->>'amount_paise')::BIGINT, 'opening_date', v_payload->>'opening_date'),
                now(), v_seq);

      ELSIF v_entity_type = 'stock_opening' THEN
        SELECT server_seq INTO v_existing_seq FROM public.stock_openings
        WHERE business_id = p_business_id AND (id = v_entity_id OR idempotency_key = v_idem_key) LIMIT 1;

        IF v_existing_seq IS NOT NULL THEN
          v_results := v_results || jsonb_build_object('op_id', v_op_id, 'status', 'ALREADY_APPLIED', 'server_seq', v_existing_seq);
          CONTINUE;
        END IF;

        v_plates := (v_payload->>'plates_count')::INTEGER;
        v_loose := (v_payload->>'loose_eggs_count')::SMALLINT;
        v_total_eggs := (v_plates * 30) + v_loose;

        v_seq := public.next_business_seq(p_business_id);
        INSERT INTO public.stock_openings (
          id, business_id, plates_count, loose_eggs_count, opening_eggs, opening_date, notes,
          idempotency_key, created_by, device_id, created_at, server_seq
        ) VALUES (
          v_entity_id, p_business_id, v_plates, v_loose, v_total_eggs,
          (v_payload->>'opening_date')::DATE, v_payload->>'notes',
          v_idem_key, v_user_id, p_device_id,
          coalesce((v_payload->>'created_at')::TIMESTAMPTZ, now()), v_seq
        );

        INSERT INTO public.audit_logs (business_id, actor_user_id, device_id, category, action, entity_type, entity_id, details, occurred_at, server_seq)
        VALUES (p_business_id, v_user_id, p_device_id, 'transaction', 'STOCK_OPENING_CREATED', 'stock_openings', v_entity_id,
                jsonb_build_object('opening_eggs', v_total_eggs, 'opening_date', v_payload->>'opening_date'),
                now(), v_seq);

      ELSIF v_entity_type = 'stock_adjustment' THEN
        SELECT server_seq INTO v_existing_seq FROM public.stock_adjustments
        WHERE business_id = p_business_id AND (id = v_entity_id OR idempotency_key = v_idem_key) LIMIT 1;

        IF v_existing_seq IS NOT NULL THEN
          v_results := v_results || jsonb_build_object('op_id', v_op_id, 'status', 'ALREADY_APPLIED', 'server_seq', v_existing_seq);
          CONTINUE;
        END IF;

        v_plates := (v_payload->>'plates_count')::INTEGER;
        v_loose := (v_payload->>'loose_eggs_count')::SMALLINT;
        v_total_eggs := (v_plates * 30) + v_loose;

        v_seq := public.next_business_seq(p_business_id);
        INSERT INTO public.stock_adjustments (
          id, business_id, adjustment_date, occurred_at, adjustment_type,
          plates_count, loose_eggs_count, total_eggs, signed_delta_eggs,
          reason_category, reason_notes, idempotency_key, created_by, device_id, created_at, server_seq
        ) VALUES (
          v_entity_id, p_business_id, (v_payload->>'adjustment_date')::DATE,
          coalesce((v_payload->>'occurred_at')::TIMESTAMPTZ, now()),
          v_payload->>'adjustment_type', v_plates, v_loose, v_total_eggs,
          CASE WHEN (v_payload->>'adjustment_type') = 'increase' THEN v_total_eggs ELSE -v_total_eggs END,
          v_payload->>'reason_category', trim(v_payload->>'reason_notes'),
          v_idem_key, v_user_id, p_device_id,
          coalesce((v_payload->>'created_at')::TIMESTAMPTZ, now()), v_seq
        );

        INSERT INTO public.audit_logs (business_id, actor_user_id, device_id, category, action, entity_type, entity_id, details, occurred_at, server_seq)
        VALUES (p_business_id, v_user_id, p_device_id, 'transaction', 'STOCK_ADJUSTMENT_CREATED', 'stock_adjustments', v_entity_id,
                jsonb_build_object('adjustment_type', v_payload->>'adjustment_type', 'total_eggs', v_total_eggs, 'reason_category', v_payload->>'reason_category'),
                now(), v_seq);

      ELSIF v_entity_type = 'purchase' THEN
        SELECT server_seq INTO v_existing_seq FROM public.purchases
        WHERE business_id = p_business_id AND (id = v_entity_id OR idempotency_key = v_idem_key) LIMIT 1;

        IF v_existing_seq IS NOT NULL THEN
          v_results := v_results || jsonb_build_object('op_id', v_op_id, 'status', 'ALREADY_APPLIED', 'server_seq', v_existing_seq);
          CONTINUE;
        END IF;

        v_plates := (v_payload->>'plates_count')::INTEGER;
        v_loose := (v_payload->>'loose_eggs_count')::SMALLINT;
        v_total_eggs := (v_plates * 30) + v_loose;
        v_total_amount := (v_payload->>'total_amount_paise')::BIGINT;
        v_paid := coalesce((v_payload->>'payment_made_paise')::BIGINT, 0);
        v_outstanding := v_total_amount - v_paid;

        v_seq := public.next_business_seq(p_business_id);
        INSERT INTO public.purchases (
          id, business_id, trader_id, purchase_date, occurred_at,
          plates_count, loose_eggs_count, total_eggs, total_amount_paise,
          payment_made_paise, outstanding_amount_paise, payment_method, notes,
          idempotency_key, created_by, device_id, created_at, server_seq
        ) VALUES (
          v_entity_id, p_business_id, (v_payload->>'trader_id')::UUID,
          (v_payload->>'purchase_date')::DATE, coalesce((v_payload->>'occurred_at')::TIMESTAMPTZ, now()),
          v_plates, v_loose, v_total_eggs, v_total_amount,
          v_paid, v_outstanding, coalesce(v_payload->>'payment_method', 'none'), v_payload->>'notes',
          v_idem_key, v_user_id, p_device_id,
          coalesce((v_payload->>'created_at')::TIMESTAMPTZ, now()), v_seq
        );

        INSERT INTO public.audit_logs (business_id, actor_user_id, device_id, category, action, entity_type, entity_id, details, occurred_at, server_seq)
        VALUES (p_business_id, v_user_id, p_device_id, 'transaction', 'PURCHASE_CREATED', 'purchases', v_entity_id,
                jsonb_build_object('trader_id', v_payload->>'trader_id', 'total_eggs', v_total_eggs, 'total_amount_paise', v_total_amount, 'payment_made_paise', v_paid),
                now(), v_seq);

      ELSIF v_entity_type = 'trader_payment' THEN
        SELECT server_seq INTO v_existing_seq FROM public.trader_payments
        WHERE business_id = p_business_id AND (id = v_entity_id OR idempotency_key = v_idem_key) LIMIT 1;

        IF v_existing_seq IS NOT NULL THEN
          v_results := v_results || jsonb_build_object('op_id', v_op_id, 'status', 'ALREADY_APPLIED', 'server_seq', v_existing_seq);
          CONTINUE;
        END IF;

        v_seq := public.next_business_seq(p_business_id);
        INSERT INTO public.trader_payments (
          id, business_id, trader_id, payment_date, occurred_at,
          amount_paise, payment_method, reference_no, notes,
          idempotency_key, created_by, device_id, created_at, server_seq
        ) VALUES (
          v_entity_id, p_business_id, (v_payload->>'trader_id')::UUID,
          (v_payload->>'payment_date')::DATE, coalesce((v_payload->>'occurred_at')::TIMESTAMPTZ, now()),
          (v_payload->>'amount_paise')::BIGINT, v_payload->>'payment_method',
          v_payload->>'reference_no', v_payload->>'notes',
          v_idem_key, v_user_id, p_device_id,
          coalesce((v_payload->>'created_at')::TIMESTAMPTZ, now()), v_seq
        );

        INSERT INTO public.audit_logs (business_id, actor_user_id, device_id, category, action, entity_type, entity_id, details, occurred_at, server_seq)
        VALUES (p_business_id, v_user_id, p_device_id, 'transaction', 'TRADER_PAYMENT_CREATED', 'trader_payments', v_entity_id,
                jsonb_build_object('trader_id', v_payload->>'trader_id', 'amount_paise', (v_payload->>'amount_paise')::BIGINT),
                now(), v_seq);

      ELSIF v_entity_type = 'sale' THEN
        SELECT server_seq INTO v_existing_seq FROM public.sales
        WHERE business_id = p_business_id AND (id = v_entity_id OR idempotency_key = v_idem_key) LIMIT 1;

        IF v_existing_seq IS NOT NULL THEN
          v_results := v_results || jsonb_build_object('op_id', v_op_id, 'status', 'ALREADY_APPLIED', 'server_seq', v_existing_seq);
          CONTINUE;
        END IF;

        SELECT is_active INTO v_cust_active
        FROM public.customers
        WHERE business_id = p_business_id AND id = (v_payload->>'customer_id')::UUID;

        IF v_cust_active IS DISTINCT FROM true THEN
          RAISE EXCEPTION 'Cannot create sale for archived or missing customer %', v_payload->>'customer_id';
        END IF;

        v_plates := (v_payload->>'plates_count')::INTEGER;
        v_loose := (v_payload->>'loose_eggs_count')::SMALLINT;
        v_total_eggs := (v_plates * 30) + v_loose;
        v_total_amount := v_total_eggs * (v_payload->>'unit_price_paise')::BIGINT;
        v_paid := coalesce((v_payload->>'payment_received_paise')::BIGINT, 0);
        v_outstanding := v_total_amount - v_paid;

        v_seq := public.next_business_seq(p_business_id);
        INSERT INTO public.sales (
          id, business_id, customer_id, sale_date, occurred_at,
          plates_count, loose_eggs_count, total_eggs, unit_price_paise, total_amount_paise,
          payment_received_paise, outstanding_amount_paise, payment_method, notes,
          idempotency_key, created_by, device_id, created_at, server_seq
        ) VALUES (
          v_entity_id, p_business_id, (v_payload->>'customer_id')::UUID,
          (v_payload->>'sale_date')::DATE, coalesce((v_payload->>'occurred_at')::TIMESTAMPTZ, now()),
          v_plates, v_loose, v_total_eggs, (v_payload->>'unit_price_paise')::BIGINT, v_total_amount,
          v_paid, v_outstanding, coalesce(v_payload->>'payment_method', 'none'), v_payload->>'notes',
          v_idem_key, v_user_id, p_device_id,
          coalesce((v_payload->>'created_at')::TIMESTAMPTZ, now()), v_seq
        );

        INSERT INTO public.audit_logs (business_id, actor_user_id, device_id, category, action, entity_type, entity_id, details, occurred_at, server_seq)
        VALUES (p_business_id, v_user_id, p_device_id, 'transaction', 'SALE_CREATED', 'sales', v_entity_id,
                jsonb_build_object('customer_id', v_payload->>'customer_id', 'total_eggs', v_total_eggs, 'total_amount_paise', v_total_amount, 'payment_received_paise', v_paid, 'outstanding_amount_paise', v_outstanding),
                now(), v_seq);

      ELSIF v_entity_type = 'customer_payment' THEN
        SELECT server_seq INTO v_existing_seq FROM public.customer_payments
        WHERE business_id = p_business_id AND (id = v_entity_id OR idempotency_key = v_idem_key) LIMIT 1;

        IF v_existing_seq IS NOT NULL THEN
          v_results := v_results || jsonb_build_object('op_id', v_op_id, 'status', 'ALREADY_APPLIED', 'server_seq', v_existing_seq);
          CONTINUE;
        END IF;

        v_seq := public.next_business_seq(p_business_id);
        INSERT INTO public.customer_payments (
          id, business_id, customer_id, payment_date, occurred_at,
          amount_paise, payment_method, reference_no, notes,
          idempotency_key, created_by, device_id, created_at, server_seq
        ) VALUES (
          v_entity_id, p_business_id, (v_payload->>'customer_id')::UUID,
          (v_payload->>'payment_date')::DATE, coalesce((v_payload->>'occurred_at')::TIMESTAMPTZ, now()),
          (v_payload->>'amount_paise')::BIGINT, v_payload->>'payment_method',
          v_payload->>'reference_no', v_payload->>'notes',
          v_idem_key, v_user_id, p_device_id,
          coalesce((v_payload->>'created_at')::TIMESTAMPTZ, now()), v_seq
        );

        INSERT INTO public.audit_logs (business_id, actor_user_id, device_id, category, action, entity_type, entity_id, details, occurred_at, server_seq)
        VALUES (p_business_id, v_user_id, p_device_id, 'transaction', 'CUSTOMER_PAYMENT_CREATED', 'customer_payments', v_entity_id,
                jsonb_build_object('customer_id', v_payload->>'customer_id', 'amount_paise', (v_payload->>'amount_paise')::BIGINT),
                now(), v_seq);
      ELSE
        RAISE EXCEPTION 'Unsupported CREATE entity_type: %', v_entity_type;
      END IF;

      v_applied_count := v_applied_count + 1;
      v_results := v_results || jsonb_build_object('op_id', v_op_id, 'status', 'APPLIED', 'server_seq', v_seq);

    -- ======================== VOID OPERATIONS ==========================
    ELSIF v_op_type = 'VOID' THEN
      v_void_reason := trim(coalesce(v_payload->>'void_reason', ''));
      IF length(v_void_reason) = 0 THEN
        RAISE EXCEPTION 'void_reason is mandatory for VOID operations';
      END IF;

      IF v_entity_type NOT IN (
        'customer_opening_balance', 'trader_opening_balance', 'stock_opening',
        'stock_adjustment', 'purchase', 'trader_payment', 'sale', 'customer_payment'
      ) THEN
        RAISE EXCEPTION 'Unsupported VOID entity_type: %', v_entity_type;
      END IF;

      IF v_entity_type = 'sale' THEN
        SELECT is_voided, server_seq INTO v_existing_voided, v_existing_seq FROM public.sales WHERE business_id = p_business_id AND id = v_entity_id;
        IF NOT FOUND THEN RAISE EXCEPTION 'Sale % not found', v_entity_id; END IF;
        IF v_existing_voided THEN v_results := v_results || jsonb_build_object('op_id', v_op_id, 'status', 'ALREADY_APPLIED', 'server_seq', v_existing_seq); CONTINUE; END IF;
        v_seq := public.next_business_seq(p_business_id);
        UPDATE public.sales SET is_voided = true, voided_at = now(), voided_by = v_user_id, voided_device_id = p_device_id, void_reason = v_void_reason, server_seq = v_seq WHERE id = v_entity_id;
      ELSIF v_entity_type = 'customer_payment' THEN
        SELECT is_voided, server_seq INTO v_existing_voided, v_existing_seq FROM public.customer_payments WHERE business_id = p_business_id AND id = v_entity_id;
        IF NOT FOUND THEN RAISE EXCEPTION 'Customer payment % not found', v_entity_id; END IF;
        IF v_existing_voided THEN v_results := v_results || jsonb_build_object('op_id', v_op_id, 'status', 'ALREADY_APPLIED', 'server_seq', v_existing_seq); CONTINUE; END IF;
        v_seq := public.next_business_seq(p_business_id);
        UPDATE public.customer_payments SET is_voided = true, voided_at = now(), voided_by = v_user_id, voided_device_id = p_device_id, void_reason = v_void_reason, server_seq = v_seq WHERE id = v_entity_id;
      ELSIF v_entity_type = 'purchase' THEN
        SELECT is_voided, server_seq INTO v_existing_voided, v_existing_seq FROM public.purchases WHERE business_id = p_business_id AND id = v_entity_id;
        IF NOT FOUND THEN RAISE EXCEPTION 'Purchase % not found', v_entity_id; END IF;
        IF v_existing_voided THEN v_results := v_results || jsonb_build_object('op_id', v_op_id, 'status', 'ALREADY_APPLIED', 'server_seq', v_existing_seq); CONTINUE; END IF;
        v_seq := public.next_business_seq(p_business_id);
        UPDATE public.purchases SET is_voided = true, voided_at = now(), voided_by = v_user_id, voided_device_id = p_device_id, void_reason = v_void_reason, server_seq = v_seq WHERE id = v_entity_id;
      ELSIF v_entity_type = 'trader_payment' THEN
        SELECT is_voided, server_seq INTO v_existing_voided, v_existing_seq FROM public.trader_payments WHERE business_id = p_business_id AND id = v_entity_id;
        IF NOT FOUND THEN RAISE EXCEPTION 'Trader payment % not found', v_entity_id; END IF;
        IF v_existing_voided THEN v_results := v_results || jsonb_build_object('op_id', v_op_id, 'status', 'ALREADY_APPLIED', 'server_seq', v_existing_seq); CONTINUE; END IF;
        v_seq := public.next_business_seq(p_business_id);
        UPDATE public.trader_payments SET is_voided = true, voided_at = now(), voided_by = v_user_id, voided_device_id = p_device_id, void_reason = v_void_reason, server_seq = v_seq WHERE id = v_entity_id;
      ELSIF v_entity_type = 'stock_adjustment' THEN
        SELECT is_voided, server_seq INTO v_existing_voided, v_existing_seq FROM public.stock_adjustments WHERE business_id = p_business_id AND id = v_entity_id;
        IF NOT FOUND THEN RAISE EXCEPTION 'Stock adjustment % not found', v_entity_id; END IF;
        IF v_existing_voided THEN v_results := v_results || jsonb_build_object('op_id', v_op_id, 'status', 'ALREADY_APPLIED', 'server_seq', v_existing_seq); CONTINUE; END IF;
        v_seq := public.next_business_seq(p_business_id);
        UPDATE public.stock_adjustments SET is_voided = true, voided_at = now(), voided_by = v_user_id, voided_device_id = p_device_id, void_reason = v_void_reason, server_seq = v_seq WHERE id = v_entity_id;
      ELSIF v_entity_type = 'stock_opening' THEN
        SELECT is_voided, server_seq INTO v_existing_voided, v_existing_seq FROM public.stock_openings WHERE business_id = p_business_id AND id = v_entity_id;
        IF NOT FOUND THEN RAISE EXCEPTION 'Stock opening % not found', v_entity_id; END IF;
        IF v_existing_voided THEN v_results := v_results || jsonb_build_object('op_id', v_op_id, 'status', 'ALREADY_APPLIED', 'server_seq', v_existing_seq); CONTINUE; END IF;
        v_seq := public.next_business_seq(p_business_id);
        UPDATE public.stock_openings SET is_voided = true, voided_at = now(), voided_by = v_user_id, voided_device_id = p_device_id, void_reason = v_void_reason, server_seq = v_seq WHERE id = v_entity_id;
      ELSIF v_entity_type = 'customer_opening_balance' THEN
        SELECT is_voided, server_seq INTO v_existing_voided, v_existing_seq FROM public.customer_opening_balances WHERE business_id = p_business_id AND id = v_entity_id;
        IF NOT FOUND THEN RAISE EXCEPTION 'Customer opening balance % not found', v_entity_id; END IF;
        IF v_existing_voided THEN v_results := v_results || jsonb_build_object('op_id', v_op_id, 'status', 'ALREADY_APPLIED', 'server_seq', v_existing_seq); CONTINUE; END IF;
        v_seq := public.next_business_seq(p_business_id);
        UPDATE public.customer_opening_balances SET is_voided = true, voided_at = now(), voided_by = v_user_id, voided_device_id = p_device_id, void_reason = v_void_reason, server_seq = v_seq WHERE id = v_entity_id;
      ELSIF v_entity_type = 'trader_opening_balance' THEN
        SELECT is_voided, server_seq INTO v_existing_voided, v_existing_seq FROM public.trader_opening_balances WHERE business_id = p_business_id AND id = v_entity_id;
        IF NOT FOUND THEN RAISE EXCEPTION 'Trader opening balance % not found', v_entity_id; END IF;
        IF v_existing_voided THEN v_results := v_results || jsonb_build_object('op_id', v_op_id, 'status', 'ALREADY_APPLIED', 'server_seq', v_existing_seq); CONTINUE; END IF;
        v_seq := public.next_business_seq(p_business_id);
        UPDATE public.trader_opening_balances SET is_voided = true, voided_at = now(), voided_by = v_user_id, voided_device_id = p_device_id, void_reason = v_void_reason, server_seq = v_seq WHERE id = v_entity_id;
      END IF;

      INSERT INTO public.audit_logs (business_id, actor_user_id, device_id, category, action, entity_type, entity_id, details, occurred_at, server_seq)
      VALUES (p_business_id, v_user_id, p_device_id, 'void', upper(v_entity_type) || '_VOIDED', v_entity_type, v_entity_id,
              jsonb_build_object('void_reason', v_void_reason), now(), v_seq);

      v_applied_count := v_applied_count + 1;
      v_results := v_results || jsonb_build_object('op_id', v_op_id, 'status', 'APPLIED', 'server_seq', v_seq);

    -- ======================== MASTER PROFILE UPDATES ====================
    ELSIF v_op_type = 'UPDATE_MASTER' THEN
      IF v_entity_type = 'customer' THEN
        v_seq := public.next_business_seq(p_business_id);
        UPDATE public.customers
        SET name = coalesce(nullif(trim(v_payload->>'name'), ''), name),
            customer_type = coalesce(v_payload->>'customer_type', customer_type),
            phone = coalesce(v_payload->>'phone', phone),
            phone_normalized = coalesce(v_payload->>'phone_normalized', phone_normalized),
            address = coalesce(v_payload->>'address', address),
            notes = coalesce(v_payload->>'notes', notes),
            is_active = coalesce((v_payload->>'is_active')::BOOLEAN, is_active),
            version = version + 1,
            updated_at = now(),
            server_seq = v_seq
        WHERE business_id = p_business_id AND id = v_entity_id;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'Customer % not found', v_entity_id;
        END IF;
      ELSIF v_entity_type = 'trader' THEN
        v_seq := public.next_business_seq(p_business_id);
        UPDATE public.traders
        SET name = coalesce(nullif(trim(v_payload->>'name'), ''), name),
            location = coalesce(nullif(trim(v_payload->>'location'), ''), location),
            phone = coalesce(v_payload->>'phone', phone),
            phone_normalized = coalesce(v_payload->>'phone_normalized', phone_normalized),
            notes = coalesce(v_payload->>'notes', notes),
            is_active = coalesce((v_payload->>'is_active')::BOOLEAN, is_active),
            version = version + 1,
            updated_at = now(),
            server_seq = v_seq
        WHERE business_id = p_business_id AND id = v_entity_id;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'Trader % not found', v_entity_id;
        END IF;
      ELSE
        RAISE EXCEPTION 'UPDATE_MASTER is only permitted for customer and trader profiles';
      END IF;

      INSERT INTO public.audit_logs (business_id, actor_user_id, device_id, category, action, entity_type, entity_id, details, occurred_at, server_seq)
      VALUES (p_business_id, v_user_id, p_device_id, 'master_data', upper(v_entity_type) || '_UPDATED', v_entity_type, v_entity_id,
              '{}'::jsonb, now(), v_seq);

      v_applied_count := v_applied_count + 1;
      v_results := v_results || jsonb_build_object('op_id', v_op_id, 'status', 'APPLIED', 'server_seq', v_seq);

    -- ======================== SAFE MASTER DELETE =======================
    ELSIF v_op_type = 'DELETE_MASTER' THEN
      IF v_entity_type <> 'customer' THEN
        RAISE EXCEPTION 'DELETE_MASTER is only permitted for unused customer records';
      END IF;

      IF NOT EXISTS (SELECT 1 FROM public.customers WHERE business_id = p_business_id AND id = v_entity_id) THEN
        v_results := v_results || jsonb_build_object('op_id', v_op_id, 'status', 'ALREADY_APPLIED', 'server_seq', 0);
        CONTINUE;
      END IF;

      SELECT (
        EXISTS (SELECT 1 FROM public.sales WHERE business_id = p_business_id AND customer_id = v_entity_id)
        OR EXISTS (SELECT 1 FROM public.customer_payments WHERE business_id = p_business_id AND customer_id = v_entity_id)
        OR EXISTS (SELECT 1 FROM public.customer_opening_balances WHERE business_id = p_business_id AND customer_id = v_entity_id)
      ) INTO v_has_refs;

      IF v_has_refs THEN
        RAISE EXCEPTION 'Cannot permanently delete customer % with existing financial records', v_entity_id;
      END IF;

      PERFORM set_config('app.allow_protected_delete', 'on', true);
      DELETE FROM public.customers WHERE business_id = p_business_id AND id = v_entity_id;
      PERFORM set_config('app.allow_protected_delete', 'off', true);

      v_seq := public.next_business_seq(p_business_id);
      INSERT INTO public.audit_logs (business_id, actor_user_id, device_id, category, action, entity_type, entity_id, details, occurred_at, server_seq)
      VALUES (p_business_id, v_user_id, p_device_id, 'master_data', 'CUSTOMER_DELETED', 'customer', v_entity_id,
              '{}'::jsonb, now(), v_seq);

      v_applied_count := v_applied_count + 1;
      v_results := v_results || jsonb_build_object('op_id', v_op_id, 'status', 'APPLIED', 'server_seq', v_seq);

    ELSE
      RAISE EXCEPTION 'Unsupported op_type: %', v_op_type;
    END IF;
  END LOOP;

  SELECT last_seq INTO v_latest_seq FROM public.business_sync_counters WHERE business_id = p_business_id;

  IF v_applied_count > 0 THEN
    v_seq := public.next_business_seq(p_business_id);
    v_latest_seq := v_seq;
    INSERT INTO public.audit_logs (business_id, actor_user_id, device_id, category, action, entity_type, entity_id, details, occurred_at, server_seq)
    VALUES (p_business_id, v_user_id, p_device_id, 'sync', 'SYNC_PUSH_COMPLETED', 'devices', p_device_id,
            jsonb_build_object('applied_count', v_applied_count), now(), v_seq);
  END IF;

  UPDATE public.devices
  SET last_synced_seq = greatest(last_synced_seq, coalesce(v_latest_seq, 0)),
      last_seen_at = now()
  WHERE id = p_device_id AND business_id = p_business_id;

  RETURN jsonb_build_object('latest_seq', coalesce(v_latest_seq, 0), 'results', v_results);
END;
$$;

REVOKE ALL ON FUNCTION public.sync_push_operations(UUID, UUID, JSONB, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_push_operations(UUID, UUID, JSONB, INTEGER) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.sync_pull_changes(
  p_business_id UUID,
  p_device_id UUID,
  p_after_seq BIGINT DEFAULT 0
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_device_active BOOLEAN;
  v_latest_seq BIGINT := 0;
  v_reset_epoch INTEGER := 0;
  v_last_reset_at TIMESTAMPTZ;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_business_member(p_business_id) THEN
    RAISE EXCEPTION 'Unauthorized business access';
  END IF;

  SELECT is_active INTO v_device_active
  FROM public.devices
  WHERE id = p_device_id AND business_id = p_business_id;

  IF v_device_active IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Device is unregistered or revoked';
  END IF;

  SELECT coalesce(last_seq, 0) INTO v_latest_seq
  FROM public.business_sync_counters
  WHERE business_id = p_business_id;

  SELECT coalesce(reset_epoch, 0), last_reset_at
  INTO v_reset_epoch, v_last_reset_at
  FROM public.businesses
  WHERE id = p_business_id;

  UPDATE public.devices
  SET last_synced_seq = greatest(last_synced_seq, v_latest_seq),
      last_seen_at = now()
  WHERE id = p_device_id AND business_id = p_business_id;

  RETURN jsonb_build_object(
    'latest_seq', v_latest_seq,
    'reset_epoch', v_reset_epoch,
    'last_reset_at', v_last_reset_at,
    'businesses', coalesce((SELECT jsonb_agg(t) FROM public.businesses t WHERE t.id = p_business_id), '[]'::jsonb),
    'business_members', coalesce((SELECT jsonb_agg(t) FROM public.business_members t WHERE t.business_id = p_business_id), '[]'::jsonb),
    'devices', coalesce((SELECT jsonb_agg(t ORDER BY t.created_at) FROM public.devices t WHERE t.business_id = p_business_id), '[]'::jsonb),
    'customers', coalesce((SELECT jsonb_agg(t ORDER BY t.server_seq) FROM public.customers t WHERE t.business_id = p_business_id AND t.server_seq > p_after_seq), '[]'::jsonb),
    'customer_opening_balances', coalesce((SELECT jsonb_agg(t ORDER BY t.server_seq) FROM public.customer_opening_balances t WHERE t.business_id = p_business_id AND t.server_seq > p_after_seq), '[]'::jsonb),
    'traders', coalesce((SELECT jsonb_agg(t ORDER BY t.server_seq) FROM public.traders t WHERE t.business_id = p_business_id AND t.server_seq > p_after_seq), '[]'::jsonb),
    'trader_opening_balances', coalesce((SELECT jsonb_agg(t ORDER BY t.server_seq) FROM public.trader_opening_balances t WHERE t.business_id = p_business_id AND t.server_seq > p_after_seq), '[]'::jsonb),
    'stock_openings', coalesce((SELECT jsonb_agg(t ORDER BY t.server_seq) FROM public.stock_openings t WHERE t.business_id = p_business_id AND t.server_seq > p_after_seq), '[]'::jsonb),
    'stock_adjustments', coalesce((SELECT jsonb_agg(t ORDER BY t.server_seq) FROM public.stock_adjustments t WHERE t.business_id = p_business_id AND t.server_seq > p_after_seq), '[]'::jsonb),
    'purchases', coalesce((SELECT jsonb_agg(t ORDER BY t.server_seq) FROM public.purchases t WHERE t.business_id = p_business_id AND t.server_seq > p_after_seq), '[]'::jsonb),
    'trader_payments', coalesce((SELECT jsonb_agg(t ORDER BY t.server_seq) FROM public.trader_payments t WHERE t.business_id = p_business_id AND t.server_seq > p_after_seq), '[]'::jsonb),
    'sales', coalesce((SELECT jsonb_agg(t ORDER BY t.server_seq) FROM public.sales t WHERE t.business_id = p_business_id AND t.server_seq > p_after_seq), '[]'::jsonb),
    'customer_payments', coalesce((SELECT jsonb_agg(t ORDER BY t.server_seq) FROM public.customer_payments t WHERE t.business_id = p_business_id AND t.server_seq > p_after_seq), '[]'::jsonb),
    'audit_logs', coalesce((SELECT jsonb_agg(t ORDER BY t.server_seq) FROM public.audit_logs t WHERE t.business_id = p_business_id AND t.server_seq > p_after_seq), '[]'::jsonb)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.reset_business_test_data(
  p_business_id UUID,
  p_device_id UUID,
  p_confirmation_text TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_device_active BOOLEAN;
  v_new_epoch INTEGER;
  v_seq BIGINT;
  v_reset_at TIMESTAMPTZ := now();
BEGIN
  IF v_user_id IS NULL OR NOT public.is_business_owner(p_business_id) THEN
    RAISE EXCEPTION 'Only an active business owner can reset test data';
  END IF;

  SELECT is_active INTO v_device_active
  FROM public.devices
  WHERE id = p_device_id AND business_id = p_business_id AND user_id = v_user_id;

  IF v_device_active IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Device is unregistered, revoked, or does not belong to the caller';
  END IF;

  IF p_confirmation_text IS DISTINCT FROM 'DELETE ALL TEST DATA' THEN
    RAISE EXCEPTION 'Invalid confirmation text. Type DELETE ALL TEST DATA exactly.';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_business_id::text, 0));

  PERFORM set_config('app.allow_protected_delete', 'on', true);

  DELETE FROM public.audit_logs WHERE business_id = p_business_id;
  DELETE FROM public.customer_payments WHERE business_id = p_business_id;
  DELETE FROM public.sales WHERE business_id = p_business_id;
  DELETE FROM public.trader_payments WHERE business_id = p_business_id;
  DELETE FROM public.purchases WHERE business_id = p_business_id;
  DELETE FROM public.stock_adjustments WHERE business_id = p_business_id;
  DELETE FROM public.stock_openings WHERE business_id = p_business_id;
  DELETE FROM public.customer_opening_balances WHERE business_id = p_business_id;
  DELETE FROM public.trader_opening_balances WHERE business_id = p_business_id;
  DELETE FROM public.customers WHERE business_id = p_business_id;
  DELETE FROM public.traders WHERE business_id = p_business_id;

  PERFORM set_config('app.allow_protected_delete', 'off', true);

  INSERT INTO public.business_sync_counters (business_id, last_seq)
  VALUES (p_business_id, 0)
  ON CONFLICT (business_id) DO UPDATE SET last_seq = 0;

  UPDATE public.devices
  SET last_synced_seq = 0,
      last_seen_at = v_reset_at
  WHERE business_id = p_business_id;

  UPDATE public.businesses
  SET reset_epoch = coalesce(reset_epoch, 0) + 1,
      last_reset_at = v_reset_at,
      last_reset_by = v_user_id
  WHERE id = p_business_id
  RETURNING reset_epoch INTO v_new_epoch;

  v_seq := public.next_business_seq(p_business_id);
  INSERT INTO public.audit_logs (
    business_id, actor_user_id, device_id, category, action, entity_type, entity_id, details, occurred_at, server_seq
  ) VALUES (
    p_business_id, v_user_id, p_device_id, 'sync', 'TEST_DATA_RESET', 'businesses', p_business_id,
    jsonb_build_object('reset_epoch', v_new_epoch), v_reset_at, v_seq
  );

  RETURN jsonb_build_object(
    'reset_epoch', v_new_epoch,
    'last_reset_at', v_reset_at,
    'server_seq', v_seq
  );
END;
$$;

REVOKE ALL ON FUNCTION public.reset_business_test_data(UUID, UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reset_business_test_data(UUID, UUID, TEXT) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.sync_pull_changes(UUID, UUID, BIGINT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_pull_changes(UUID, UUID, BIGINT) TO authenticated, service_role;
