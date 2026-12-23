-- ============================================================================
-- Migration 0007: Strict One-Email-Account = One-Business Isolation
-- 1. Verifies existing data has zero ownership ambiguity before migrating.
-- 2. Adds owner_user_id (UNIQUE NOT NULL) to public.businesses and backfills it
--    from existing business_members without deleting or resetting any records.
-- 3. Enforces 1:1 constraints on public.business_members (UNIQUE user_id,
--    UNIQUE business_id) and removes add_business_member_by_email.
-- 4. Adds race-safe, idempotent provision_personal_business_for_user +
--    auth.users trigger + ensure_personal_business RPC.
-- 5. Tightens RLS helpers, register_device, revoke_device, log_device_activity,
--    sync_push_operations, and sync_pull_changes to bind strictly to auth.uid().
-- ============================================================================

DO $$
DECLARE
  v_bad_biz_count INTEGER;
  v_multi_member_users INTEGER;
  v_multi_member_biz INTEGER;
BEGIN
  SELECT COUNT(*) INTO v_bad_biz_count
  FROM public.businesses b
  WHERE (
    SELECT COUNT(*)
    FROM public.business_members bm
    WHERE bm.business_id = b.id AND bm.role = 'owner' AND bm.is_active = true
  ) <> 1;

  IF v_bad_biz_count > 0 THEN
    RAISE EXCEPTION 'Ambiguous business ownership: % business(es) do not have exactly 1 active owner', v_bad_biz_count;
  END IF;

  SELECT COUNT(*) INTO v_multi_member_users
  FROM (
    SELECT user_id
    FROM public.business_members
    GROUP BY user_id
    HAVING COUNT(*) > 1
  ) sub;

  IF v_multi_member_users > 0 THEN
    RAISE EXCEPTION 'Ambiguous membership: % user(s) belong to multiple businesses', v_multi_member_users;
  END IF;

  SELECT COUNT(*) INTO v_multi_member_biz
  FROM (
    SELECT business_id
    FROM public.business_members
    GROUP BY business_id
    HAVING COUNT(*) > 1
  ) sub;

  IF v_multi_member_biz > 0 THEN
    RAISE EXCEPTION 'Shared business detected: % business(es) have multiple members', v_multi_member_biz;
  END IF;
END;
$$;

ALTER TABLE public.businesses
  ADD COLUMN IF NOT EXISTS owner_user_id UUID NULL REFERENCES auth.users(id);

UPDATE public.businesses b
SET owner_user_id = bm.user_id
FROM public.business_members bm
WHERE bm.business_id = b.id
  AND bm.role = 'owner'
  AND bm.is_active = true
  AND b.owner_user_id IS NULL;

ALTER TABLE public.businesses
  ALTER COLUMN owner_user_id SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_businesses_owner_user') THEN
    ALTER TABLE public.businesses ADD CONSTRAINT uq_businesses_owner_user UNIQUE (owner_user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_business_members_user') THEN
    ALTER TABLE public.business_members ADD CONSTRAINT uq_business_members_user UNIQUE (user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_business_members_business') THEN
    ALTER TABLE public.business_members ADD CONSTRAINT uq_business_members_business UNIQUE (business_id);
  END IF;
END;
$$;

-- Disable multi-user business sharing completely (drop any overload)
DO $$
DECLARE
  v_proc REGPROCEDURE;
BEGIN
  FOR v_proc IN
    SELECT p.oid::regprocedure
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'add_business_member_by_email'
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', v_proc);
    EXECUTE format('DROP FUNCTION %s', v_proc);
  END LOOP;
END;
$$;

-- Lock RLS helper functions to strict 1:1 ownership
CREATE OR REPLACE FUNCTION public.is_active_business_member(p_business_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.businesses b
    JOIN public.business_members bm ON bm.business_id = b.id
    WHERE b.id = p_business_id
      AND b.owner_user_id = auth.uid()
      AND bm.user_id = auth.uid()
      AND bm.is_active = true
  );
$$;

CREATE OR REPLACE FUNCTION public.is_business_owner(p_business_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.businesses b
    JOIN public.business_members bm ON bm.business_id = b.id
    WHERE b.id = p_business_id
      AND b.owner_user_id = auth.uid()
      AND bm.user_id = auth.uid()
      AND bm.is_active = true
      AND bm.role = 'owner'
  );
$$;

-- Idempotent per-user personal business provisioning
CREATE OR REPLACE FUNCTION public.provision_personal_business_for_user(
  p_user_id UUID,
  p_email TEXT DEFAULT NULL,
  p_business_name TEXT DEFAULT NULL,
  p_business_name_ta TEXT DEFAULT NULL,
  p_owner_display_name TEXT DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_business_id UUID;
  v_default_biz_name TEXT;
  v_display_name TEXT;
  v_email_prefix TEXT;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'p_user_id is required';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_user_id::text, 1));

  SELECT id INTO v_business_id
  FROM public.businesses
  WHERE owner_user_id = p_user_id
  LIMIT 1;

  IF v_business_id IS NOT NULL THEN
    RETURN v_business_id;
  END IF;

  v_email_prefix := NULLIF(trim(split_part(coalesce(p_email, ''), '@', 1)), '');
  v_default_biz_name := coalesce(
    NULLIF(trim(coalesce(p_business_name, '')), ''),
    CASE WHEN v_email_prefix IS NOT NULL THEN v_email_prefix || ' Egg Business' ELSE 'My Egg Business' END
  );
  v_display_name := coalesce(
    NULLIF(trim(coalesce(p_owner_display_name, '')), ''),
    v_email_prefix,
    'Owner'
  );

  INSERT INTO public.businesses (name, name_ta, owner_user_id)
  VALUES (v_default_biz_name, NULLIF(trim(coalesce(p_business_name_ta, '')), ''), p_user_id)
  RETURNING id INTO v_business_id;

  INSERT INTO public.business_sync_counters (business_id, last_seq)
  VALUES (v_business_id, 0);

  INSERT INTO public.business_members (business_id, user_id, role, display_name, is_active)
  VALUES (v_business_id, p_user_id, 'owner', v_display_name, true);

  RETURN v_business_id;
END;
$$;

REVOKE ALL ON FUNCTION public.provision_personal_business_for_user(UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;

-- Auto-create a separate business whenever a new auth.users account is created
CREATE OR REPLACE FUNCTION public.handle_new_user_business()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM public.provision_personal_business_for_user(NEW.id, NEW.email);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_auth_user_create_business ON auth.users;
CREATE TRIGGER trg_auth_user_create_business
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_user_business();

-- Backfill any existing auth.users who do not yet have a business
DO $$
DECLARE
  v_user RECORD;
BEGIN
  FOR v_user IN
    SELECT u.id, u.email
    FROM auth.users u
    LEFT JOIN public.businesses b ON b.owner_user_id = u.id
    WHERE b.id IS NULL
  LOOP
    PERFORM public.provision_personal_business_for_user(v_user.id, v_user.email);
  END LOOP;
END;
$$;

-- Idempotent RPC called by the mobile app on login / session restore
CREATE OR REPLACE FUNCTION public.ensure_personal_business(
  p_device_id UUID,
  p_device_name TEXT DEFAULT 'Mobile Device',
  p_platform TEXT DEFAULT 'other',
  p_app_version TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_email TEXT;
  v_business_id UUID;
  v_biz RECORD;
  v_member RECORD;
  v_dev_owner UUID;
  v_dev_biz UUID;
  v_dev_active BOOLEAN;
  v_seq BIGINT;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  IF p_device_id IS NULL THEN
    RAISE EXCEPTION 'p_device_id is required';
  END IF;

  SELECT email INTO v_email FROM auth.users WHERE id = v_user_id;
  v_business_id := public.provision_personal_business_for_user(v_user_id, v_email);

  SELECT user_id, business_id, is_active
  INTO v_dev_owner, v_dev_biz, v_dev_active
  FROM public.devices
  WHERE id = p_device_id;

  IF FOUND THEN
    IF v_dev_owner <> v_user_id OR v_dev_biz <> v_business_id THEN
      RAISE EXCEPTION 'Device ID belongs to another account';
    END IF;
    IF v_dev_active IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Device is revoked';
    END IF;
    UPDATE public.devices
    SET device_name = coalesce(NULLIF(trim(p_device_name), ''), device_name),
        platform = p_platform,
        app_version = coalesce(p_app_version, app_version),
        last_seen_at = now()
    WHERE id = p_device_id;
  ELSE
    INSERT INTO public.devices (id, business_id, user_id, device_name, platform, app_version, is_active)
    VALUES (
      p_device_id,
      v_business_id,
      v_user_id,
      coalesce(NULLIF(trim(p_device_name), ''), 'Mobile Device'),
      p_platform,
      p_app_version,
      true
    );

    PERFORM pg_advisory_xact_lock(hashtextextended(v_business_id::text, 0));
    v_seq := public.next_business_seq(v_business_id);
    INSERT INTO public.audit_logs (
      business_id, actor_user_id, device_id, category, action,
      entity_type, entity_id, details, occurred_at, server_seq
    ) VALUES (
      v_business_id, v_user_id, p_device_id, 'device', 'DEVICE_REGISTERED',
      'devices', p_device_id,
      jsonb_build_object('device_name', coalesce(NULLIF(trim(p_device_name), ''), 'Mobile Device'), 'platform', p_platform),
      now(), v_seq
    );
  END IF;

  SELECT id, name, name_ta, eggs_per_plate, currency_code, timezone, created_at
  INTO v_biz
  FROM public.businesses
  WHERE id = v_business_id;

  SELECT id, role, display_name
  INTO v_member
  FROM public.business_members
  WHERE business_id = v_business_id AND user_id = v_user_id;

  RETURN jsonb_build_object(
    'business_id', v_biz.id,
    'business_name', v_biz.name,
    'business_name_ta', v_biz.name_ta,
    'eggs_per_plate', v_biz.eggs_per_plate,
    'currency_code', v_biz.currency_code,
    'timezone', v_biz.timezone,
    'created_at', v_biz.created_at,
    'member_id', v_member.id,
    'role', v_member.role,
    'display_name', v_member.display_name,
    'device_id', p_device_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.ensure_personal_business(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ensure_personal_business(UUID, TEXT, TEXT, TEXT) TO authenticated, service_role;

-- Update create_business_workspace to enforce 1:1 (never creates a second business for the same user)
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
  v_email TEXT;
  v_business_id UUID;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  SELECT email INTO v_email FROM auth.users WHERE id = v_user_id;
  v_business_id := public.provision_personal_business_for_user(
    v_user_id,
    v_email,
    p_business_name,
    p_business_name_ta,
    p_owner_display_name
  );

  PERFORM public.ensure_personal_business(p_device_id, p_device_name, p_platform, NULL);

  RETURN jsonb_build_object(
    'business_id', v_business_id,
    'device_id', p_device_id,
    'role', 'owner'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.create_business_workspace(TEXT, TEXT, TEXT, UUID, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_business_workspace(TEXT, TEXT, TEXT, UUID, TEXT, TEXT) TO authenticated, service_role;

-- Tighten register_device, revoke_device, log_device_activity to bind user_id = auth.uid()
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
  v_seq BIGINT;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_business_owner(p_business_id) THEN
    RAISE EXCEPTION 'Unauthorized business access';
  END IF;

  SELECT id, business_id, user_id, is_active
  INTO v_existing
  FROM public.devices
  WHERE id = p_device_id;

  IF FOUND THEN
    IF v_existing.business_id <> p_business_id OR v_existing.user_id <> v_user_id THEN
      RAISE EXCEPTION 'Device ID belongs to another business or account';
    END IF;
    IF NOT v_existing.is_active THEN
      RAISE EXCEPTION 'Device has been revoked';
    END IF;

    UPDATE public.devices
    SET device_name = trim(p_device_name),
        platform = p_platform,
        app_version = coalesce(p_app_version, app_version),
        last_seen_at = now()
    WHERE id = p_device_id;

    RETURN jsonb_build_object('device_id', p_device_id, 'status', 'DEVICE_ACTIVE');
  END IF;

  INSERT INTO public.devices (id, business_id, user_id, device_name, platform, app_version, is_active)
  VALUES (p_device_id, p_business_id, v_user_id, trim(p_device_name), p_platform, p_app_version, true);

  PERFORM pg_advisory_xact_lock(hashtextextended(p_business_id::text, 0));
  v_seq := public.next_business_seq(p_business_id);

  INSERT INTO public.audit_logs (
    business_id, actor_user_id, device_id, category, action,
    entity_type, entity_id, details, occurred_at, server_seq
  ) VALUES (
    p_business_id, v_user_id, p_device_id, 'device', 'DEVICE_REGISTERED',
    'devices', p_device_id,
    jsonb_build_object('device_name', trim(p_device_name), 'platform', p_platform),
    now(), v_seq
  );

  RETURN jsonb_build_object('device_id', p_device_id, 'status', 'DEVICE_REGISTERED');
END;
$$;

CREATE OR REPLACE FUNCTION public.revoke_device(
  p_business_id UUID,
  p_target_device_id UUID,
  p_reason TEXT DEFAULT 'Revoked by business owner'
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

  UPDATE public.devices
  SET is_active = false,
      revoked_at = now()
  WHERE id = p_target_device_id
    AND business_id = p_business_id
    AND user_id = v_actor_id
    AND is_active = true;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Active device % not found in business', p_target_device_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_business_id::text, 0));
  v_seq := public.next_business_seq(p_business_id);

  INSERT INTO public.audit_logs (
    business_id, actor_user_id, device_id, category, action,
    entity_type, entity_id, details, occurred_at, server_seq
  ) VALUES (
    p_business_id, v_actor_id, p_target_device_id, 'device', 'DEVICE_REVOKED',
    'devices', p_target_device_id,
    jsonb_build_object('reason', coalesce(NULLIF(trim(p_reason), ''), 'Revoked by business owner')),
    now(), v_seq
  );

  RETURN jsonb_build_object('device_id', p_target_device_id, 'status', 'REVOKED');
END;
$$;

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
  v_device_active BOOLEAN;
  v_seq BIGINT;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_business_owner(p_business_id) THEN
    RAISE EXCEPTION 'Unauthorized business access';
  END IF;

  SELECT is_active INTO v_device_active
  FROM public.devices
  WHERE id = p_device_id AND business_id = p_business_id AND user_id = v_user_id;

  IF v_device_active IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Device is unregistered or revoked';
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

-- Tighten sync_pull_changes to also require devices.user_id = v_user_id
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
  IF v_user_id IS NULL OR NOT public.is_business_owner(p_business_id) THEN
    RAISE EXCEPTION 'Unauthorized business access';
  END IF;

  SELECT is_active INTO v_device_active
  FROM public.devices
  WHERE id = p_device_id AND business_id = p_business_id AND user_id = v_user_id;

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
  WHERE id = p_device_id AND business_id = p_business_id AND user_id = v_user_id;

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

REVOKE ALL ON FUNCTION public.register_device(UUID, UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.register_device(UUID, UUID, TEXT, TEXT, TEXT) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.revoke_device(UUID, UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.revoke_device(UUID, UUID, TEXT) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.log_device_activity(UUID, UUID, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.log_device_activity(UUID, UUID, TEXT, JSONB) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.sync_pull_changes(UUID, UUID, BIGINT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_pull_changes(UUID, UUID, BIGINT) TO authenticated, service_role;

-- Tighten sync_push_operations to enforce 1:1 ownership and device user_id binding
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
  IF v_user_id IS NULL OR NOT public.is_business_owner(p_business_id) THEN
    RAISE EXCEPTION 'Unauthorized business access';
  END IF;

  SELECT is_active INTO v_device_active
  FROM public.devices
  WHERE id = p_device_id AND business_id = p_business_id AND user_id = v_user_id;

  IF v_device_active IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Device is unregistered or revoked';
  END IF;

  IF jsonb_typeof(p_ops) <> 'array' THEN
    RAISE EXCEPTION 'p_ops must be a JSON array';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_business_id::text, 0));

  SELECT reset_epoch, last_reset_at
  INTO v_reset_epoch, v_last_reset_at
  FROM public.businesses
  WHERE id = p_business_id AND owner_user_id = v_user_id;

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
        IF NOT FOUND THEN RAISE EXCEPTION 'Customer % not found', v_entity_id; END IF;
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
        IF NOT FOUND THEN RAISE EXCEPTION 'Trader % not found', v_entity_id; END IF;
      ELSE
        RAISE EXCEPTION 'UPDATE_MASTER is only permitted for customer and trader profiles';
      END IF;

      INSERT INTO public.audit_logs (business_id, actor_user_id, device_id, category, action, entity_type, entity_id, details, occurred_at, server_seq)
      VALUES (p_business_id, v_user_id, p_device_id, 'master_data', upper(v_entity_type) || '_UPDATED', v_entity_type, v_entity_id,
              '{}'::jsonb, now(), v_seq);

      v_applied_count := v_applied_count + 1;
      v_results := v_results || jsonb_build_object('op_id', v_op_id, 'status', 'APPLIED', 'server_seq', v_seq);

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
  WHERE id = p_device_id AND business_id = p_business_id AND user_id = v_user_id;

  RETURN jsonb_build_object('latest_seq', coalesce(v_latest_seq, 0), 'results', v_results);
END;
$$;

REVOKE ALL ON FUNCTION public.sync_push_operations(UUID, UUID, JSONB, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_push_operations(UUID, UUID, JSONB, INTEGER) TO authenticated, service_role;
