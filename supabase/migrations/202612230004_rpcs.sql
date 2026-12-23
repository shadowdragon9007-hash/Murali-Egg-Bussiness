-- ============================================================================
-- Migration 0004: Business Onboarding, Device Sessions & Sync RPCs
-- ============================================================================

-- Internal monotonic sequence allocator (MUST be called while holding business advisory lock)
CREATE OR REPLACE FUNCTION public.next_business_seq(p_business_id UUID)
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_next BIGINT;
BEGIN
  UPDATE public.business_sync_counters
  SET last_seq = last_seq + 1
  WHERE business_id = p_business_id
  RETURNING last_seq INTO v_next;

  IF v_next IS NULL THEN
    INSERT INTO public.business_sync_counters (business_id, last_seq)
    VALUES (p_business_id, 1)
    ON CONFLICT (business_id) DO UPDATE SET last_seq = public.business_sync_counters.last_seq + 1
    RETURNING last_seq INTO v_next;
  END IF;

  RETURN v_next;
END;
$$;

REVOKE ALL ON FUNCTION public.next_business_seq(UUID) FROM PUBLIC;

-- 1. Create Business Workspace & Register Owner + First Device
CREATE OR REPLACE FUNCTION public.create_business_workspace(
  p_business_name TEXT,
  p_business_name_ta TEXT DEFAULT NULL,
  p_owner_display_name TEXT DEFAULT 'Owner',
  p_device_id UUID DEFAULT gen_random_uuid(),
  p_device_name TEXT DEFAULT 'Primary Phone',
  p_platform TEXT DEFAULT 'other'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_business_id UUID;
  v_seq BIGINT;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  INSERT INTO public.businesses (name, name_ta)
  VALUES (trim(p_business_name), NULLIF(trim(coalesce(p_business_name_ta, '')), ''))
  RETURNING id INTO v_business_id;

  INSERT INTO public.business_sync_counters (business_id, last_seq)
  VALUES (v_business_id, 0);

  INSERT INTO public.business_members (business_id, user_id, role, display_name)
  VALUES (v_business_id, v_user_id, 'owner', trim(p_owner_display_name));

  INSERT INTO public.devices (id, business_id, user_id, device_name, platform)
  VALUES (p_device_id, v_business_id, v_user_id, trim(p_device_name), p_platform);

  PERFORM pg_advisory_xact_lock(hashtextextended(v_business_id::text, 0));

  v_seq := public.next_business_seq(v_business_id);
  INSERT INTO public.audit_logs (
    business_id, actor_user_id, device_id, category, action,
    entity_type, entity_id, details, occurred_at, server_seq
  ) VALUES (
    v_business_id, v_user_id, p_device_id, 'device', 'BUSINESS_CREATED',
    'businesses', v_business_id,
    jsonb_build_object('business_name', trim(p_business_name), 'device_name', trim(p_device_name)),
    now(), v_seq
  );

  RETURN jsonb_build_object(
    'business_id', v_business_id,
    'device_id', p_device_id,
    'role', 'owner'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.create_business_workspace(TEXT, TEXT, TEXT, UUID, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_business_workspace(TEXT, TEXT, TEXT, UUID, TEXT, TEXT) TO authenticated;

-- 2. Add Existing Email/Password User to Shared Business (Owner only)
CREATE OR REPLACE FUNCTION public.add_business_member_by_email(
  p_business_id UUID,
  p_member_email TEXT,
  p_display_name TEXT,
  p_role TEXT DEFAULT 'staff'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_id UUID := auth.uid();
  v_target_user_id UUID;
  v_member_id UUID;
  v_seq BIGINT;
BEGIN
  IF v_actor_id IS NULL OR NOT public.is_business_owner(p_business_id) THEN
    RAISE EXCEPTION 'Only an active business owner can add members';
  END IF;

  IF p_role NOT IN ('owner', 'staff') THEN
    RAISE EXCEPTION 'Invalid role: %', p_role;
  END IF;

  SELECT id INTO v_target_user_id
  FROM auth.users
  WHERE lower(email) = lower(trim(p_member_email))
  LIMIT 1;

  IF v_target_user_id IS NULL THEN
    RAISE EXCEPTION 'No registered user found for email %', p_member_email;
  END IF;

  INSERT INTO public.business_members (business_id, user_id, role, display_name, is_active)
  VALUES (p_business_id, v_target_user_id, p_role, trim(p_display_name), true)
  ON CONFLICT (business_id, user_id) DO UPDATE
    SET role = EXCLUDED.role,
        display_name = EXCLUDED.display_name,
        is_active = true
  RETURNING id INTO v_member_id;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_business_id::text, 0));
  v_seq := public.next_business_seq(p_business_id);

  INSERT INTO public.audit_logs (
    business_id, actor_user_id, device_id, category, action,
    entity_type, entity_id, details, occurred_at, server_seq
  ) VALUES (
    p_business_id, v_actor_id, NULL, 'device', 'MEMBER_ADDED',
    'business_members', v_member_id,
    jsonb_build_object('member_user_id', v_target_user_id, 'role', p_role, 'display_name', trim(p_display_name)),
    now(), v_seq
  );

  RETURN jsonb_build_object('member_id', v_member_id, 'user_id', v_target_user_id, 'role', p_role);
END;
$$;

REVOKE ALL ON FUNCTION public.add_business_member_by_email(UUID, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.add_business_member_by_email(UUID, TEXT, TEXT, TEXT) TO authenticated;

-- 3. Register / Refresh Authenticated Device Session
CREATE OR REPLACE FUNCTION public.register_device(
  p_business_id UUID,
  p_device_id UUID,
  p_device_name TEXT,
  p_platform TEXT,
  p_app_version TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_existing RECORD;
  v_action TEXT;
  v_seq BIGINT;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_business_member(p_business_id) THEN
    RAISE EXCEPTION 'Unauthorized business access';
  END IF;

  SELECT * INTO v_existing
  FROM public.devices
  WHERE id = p_device_id;

  IF FOUND THEN
    IF v_existing.business_id <> p_business_id THEN
      RAISE EXCEPTION 'Device ID is bound to a different business';
    END IF;
    IF v_existing.is_active = false THEN
      RAISE EXCEPTION 'This device has been revoked by the business owner';
    END IF;

    UPDATE public.devices
    SET user_id = v_user_id,
        device_name = trim(p_device_name),
        platform = p_platform,
        app_version = p_app_version,
        last_seen_at = now()
    WHERE id = p_device_id;

    v_action := 'DEVICE_SIGNED_IN';
  ELSE
    INSERT INTO public.devices (id, business_id, user_id, device_name, platform, app_version)
    VALUES (p_device_id, p_business_id, v_user_id, trim(p_device_name), p_platform, p_app_version);

    v_action := 'DEVICE_REGISTERED';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_business_id::text, 0));
  v_seq := public.next_business_seq(p_business_id);

  INSERT INTO public.audit_logs (
    business_id, actor_user_id, device_id, category, action,
    entity_type, entity_id, details, occurred_at, server_seq
  ) VALUES (
    p_business_id, v_user_id, p_device_id, 'device', v_action,
    'devices', p_device_id,
    jsonb_build_object('device_name', trim(p_device_name), 'platform', p_platform, 'app_version', p_app_version),
    now(), v_seq
  );

  RETURN jsonb_build_object('device_id', p_device_id, 'status', v_action);
END;
$$;

REVOKE ALL ON FUNCTION public.register_device(UUID, UUID, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.register_device(UUID, UUID, TEXT, TEXT, TEXT) TO authenticated;

-- 4. Revoke Lost / Retired Device (Owner only)
CREATE OR REPLACE FUNCTION public.revoke_device(
  p_business_id UUID,
  p_target_device_id UUID,
  p_reason TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_id UUID := auth.uid();
  v_seq BIGINT;
BEGIN
  IF v_actor_id IS NULL OR NOT public.is_business_owner(p_business_id) THEN
    RAISE EXCEPTION 'Only an active business owner can revoke devices';
  END IF;

  IF length(trim(coalesce(p_reason, ''))) = 0 THEN
    RAISE EXCEPTION 'Revocation reason is required';
  END IF;

  UPDATE public.devices
  SET is_active = false,
      revoked_at = now()
  WHERE id = p_target_device_id
    AND business_id = p_business_id
    AND is_active = true;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Active device not found for this business';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_business_id::text, 0));
  v_seq := public.next_business_seq(p_business_id);

  INSERT INTO public.audit_logs (
    business_id, actor_user_id, device_id, category, action,
    entity_type, entity_id, details, occurred_at, server_seq
  ) VALUES (
    p_business_id, v_actor_id, p_target_device_id, 'device', 'DEVICE_REVOKED',
    'devices', p_target_device_id,
    jsonb_build_object('reason', trim(p_reason)),
    now(), v_seq
  );

  RETURN jsonb_build_object('device_id', p_target_device_id, 'revoked', true);
END;
$$;

REVOKE ALL ON FUNCTION public.revoke_device(UUID, UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.revoke_device(UUID, UUID, TEXT) TO authenticated;

-- 5. Log Device Activity (sign out, password reset request, etc.)
CREATE OR REPLACE FUNCTION public.log_device_activity(
  p_business_id UUID,
  p_device_id UUID,
  p_action TEXT,
  p_details JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_seq BIGINT;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_active_business_member(p_business_id) THEN
    RAISE EXCEPTION 'Unauthorized business access';
  END IF;

  IF p_action NOT IN ('USER_SIGNED_IN', 'USER_SIGNED_OUT', 'PASSWORD_RESET_REQUESTED') THEN
    RAISE EXCEPTION 'Unsupported device activity action: %', p_action;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_business_id::text, 0));
  v_seq := public.next_business_seq(p_business_id);

  INSERT INTO public.audit_logs (
    business_id, actor_user_id, device_id, category, action,
    entity_type, entity_id, details, occurred_at, server_seq
  ) VALUES (
    p_business_id, v_user_id, p_device_id, 'device', p_action,
    'devices', p_device_id, coalesce(p_details, '{}'::jsonb), now(), v_seq
  );

  RETURN jsonb_build_object('logged', true, 'server_seq', v_seq);
END;
$$;

REVOKE ALL ON FUNCTION public.log_device_activity(UUID, UUID, TEXT, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.log_device_activity(UUID, UUID, TEXT, JSONB) TO authenticated;

-- 6. Ordered, Idempotent, Advisory-Locked Sync Push RPC
CREATE OR REPLACE FUNCTION public.sync_push_operations(
  p_business_id UUID,
  p_device_id UUID,
  p_ops JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_device_active BOOLEAN;
  v_op JSONB;
  v_op_id TEXT;
  v_entity_type TEXT;
  v_entity_id UUID;
  v_op_type TEXT;
  v_payload JSONB;
  v_idem_key UUID;
  v_existing_seq BIGINT;
  v_existing_voided BOOLEAN;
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

  FOR v_op IN SELECT * FROM jsonb_array_elements(p_ops)
  LOOP
    v_op_id := v_op->>'op_id';
    v_entity_type := v_op->>'entity_type';
    v_entity_id := (v_op->>'entity_id')::UUID;
    v_op_type := v_op->>'op_type';
    v_payload := v_op->'payload';
    v_idem_key := coalesce((v_payload->>'idempotency_key')::UUID, v_entity_id);
    v_existing_seq := NULL;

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

      -- Dispatch per table cleanly while preserving static SQL safety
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
      ELSE
        RAISE EXCEPTION 'UPDATE_MASTER is only permitted for customer and trader profiles';
      END IF;

      INSERT INTO public.audit_logs (business_id, actor_user_id, device_id, category, action, entity_type, entity_id, details, occurred_at, server_seq)
      VALUES (p_business_id, v_user_id, p_device_id, 'master_data', upper(v_entity_type) || '_UPDATED', v_entity_type, v_entity_id,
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

  RETURN jsonb_build_object(
    'results', v_results,
    'latest_seq', coalesce(v_latest_seq, 0)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.sync_push_operations(UUID, UUID, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sync_push_operations(UUID, UUID, JSONB) TO authenticated;

-- 7. Incremental Sync Pull RPC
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

  UPDATE public.devices
  SET last_synced_seq = greatest(last_synced_seq, v_latest_seq),
      last_seen_at = now()
  WHERE id = p_device_id AND business_id = p_business_id;

  RETURN jsonb_build_object(
    'latest_seq', v_latest_seq,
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

REVOKE ALL ON FUNCTION public.sync_pull_changes(UUID, UUID, BIGINT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sync_pull_changes(UUID, UUID, BIGINT) TO authenticated;
