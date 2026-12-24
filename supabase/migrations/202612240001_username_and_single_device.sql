-- ============================================================================
-- Egg Business Manager - Migration 0008
-- 1. Globally unique, case-insensitive business usernames + dynamic heading
-- 2. Strictly one active mobile device per email/business account
-- ============================================================================

-- 1. Add username and active-device tracking columns to businesses
ALTER TABLE public.businesses
  ADD COLUMN IF NOT EXISTS username TEXT NULL,
  ADD COLUMN IF NOT EXISTS username_normalized TEXT NULL,
  ADD COLUMN IF NOT EXISTS active_device_id UUID NULL,
  ADD COLUMN IF NOT EXISTS device_generation BIGINT NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_businesses_username_format'
      AND conrelid = 'public.businesses'::regclass
  ) THEN
    ALTER TABLE public.businesses
      ADD CONSTRAINT chk_businesses_username_format
      CHECK (
        username_normalized IS NULL
        OR (
          length(username_normalized) BETWEEN 3 AND 24
          AND username_normalized ~ '^[a-z0-9_]+$'
          AND username = trim(username)
          AND lower(username) = username_normalized
        )
      );
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_businesses_username_normalized
  ON public.businesses (username_normalized)
  WHERE username_normalized IS NOT NULL;

-- 2. Deterministic business heading formatter: e.g. 'shadow' -> 'Shadow Egg Center'
CREATE OR REPLACE FUNCTION public.format_egg_business_heading(p_username TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT initcap(replace(trim(coalesce(p_username, '')), '_', ' ')) || ' Egg Center';
$$;

-- 3. Live username availability check (authenticated users only)
CREATE OR REPLACE FUNCTION public.check_username_available(p_username TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_clean TEXT := trim(coalesce(p_username, ''));
  v_norm TEXT := lower(trim(coalesce(p_username, '')));
  v_existing_owner UUID;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  IF length(v_norm) < 3 OR length(v_norm) > 24 OR v_norm !~ '^[a-z0-9_]+$' THEN
    RETURN jsonb_build_object(
      'available', false,
      'normalized', v_norm,
      'reason', 'INVALID_FORMAT'
    );
  END IF;

  SELECT owner_user_id INTO v_existing_owner
  FROM public.businesses
  WHERE username_normalized = v_norm
  LIMIT 1;

  IF v_existing_owner IS NOT NULL AND v_existing_owner <> v_user_id THEN
    RETURN jsonb_build_object(
      'available', false,
      'normalized', v_norm,
      'reason', 'TAKEN'
    );
  END IF;

  RETURN jsonb_build_object(
    'available', true,
    'normalized', v_norm,
    'suggested_heading', public.format_egg_business_heading(v_clean),
    'reason', NULL
  );
END;
$$;

REVOKE ALL ON FUNCTION public.check_username_available(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.check_username_available(TEXT) TO authenticated, service_role;

-- 4. Atomic server-enforced username claim + dynamic business heading update
CREATE OR REPLACE FUNCTION public.claim_business_username(
  p_business_id UUID,
  p_device_id UUID,
  p_username TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_clean TEXT := trim(coalesce(p_username, ''));
  v_norm TEXT := lower(trim(coalesce(p_username, '')));
  v_active_device_id UUID;
  v_device_active BOOLEAN;
  v_existing_id UUID;
  v_heading TEXT;
  v_seq BIGINT;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_business_owner(p_business_id) THEN
    RAISE EXCEPTION 'Unauthorized business access';
  END IF;

  IF length(v_norm) < 3 OR length(v_norm) > 24 OR v_norm !~ '^[a-z0-9_]+$' THEN
    RAISE EXCEPTION 'Username must be 3 to 24 characters using letters, numbers, or underscores';
  END IF;

  -- Lock both the candidate normalized username and the target business atomically
  PERFORM pg_advisory_xact_lock(hashtextextended('username:' || v_norm, 0));
  PERFORM public.assert_active_business_device(p_business_id, p_device_id);

  SELECT id INTO v_existing_id
  FROM public.businesses
  WHERE username_normalized = v_norm
    AND id <> p_business_id
  LIMIT 1;

  IF v_existing_id IS NOT NULL THEN
    RAISE EXCEPTION 'Username is already taken';
  END IF;

  v_heading := public.format_egg_business_heading(v_clean);

  BEGIN
    UPDATE public.businesses
    SET username = v_clean,
        username_normalized = v_norm,
        name = v_heading
    WHERE id = p_business_id
      AND owner_user_id = v_user_id;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION 'Username is already taken';
  END;

  UPDATE public.business_members
  SET display_name = initcap(replace(v_clean, '_', ' '))
  WHERE business_id = p_business_id
    AND user_id = v_user_id;

  v_seq := public.next_business_seq(p_business_id);
  INSERT INTO public.audit_logs (
    business_id, actor_user_id, device_id, category, action,
    entity_type, entity_id, details, occurred_at, server_seq
  ) VALUES (
    p_business_id, v_user_id, p_device_id, 'master_data', 'USERNAME_CLAIMED',
    'businesses', p_business_id,
    jsonb_build_object(
      'username', v_clean,
      'username_normalized', v_norm,
      'business_name', v_heading
    ),
    now(), v_seq
  );

  RETURN jsonb_build_object(
    'business_id', p_business_id,
    'username', v_clean,
    'username_normalized', v_norm,
    'business_name', v_heading,
    'server_seq', v_seq
  );
END;
$$;

REVOKE ALL ON FUNCTION public.claim_business_username(UUID, UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_business_username(UUID, UUID, TEXT) TO authenticated, service_role;

-- 5. Enforce strictly one active device per business/email inside ensure_personal_business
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
  v_revoked_count INTEGER := 0;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  IF p_device_id IS NULL THEN
    RAISE EXCEPTION 'p_device_id is required';
  END IF;

  SELECT email INTO v_email FROM auth.users WHERE id = v_user_id;
  v_business_id := public.provision_personal_business_for_user(v_user_id, v_email);

  PERFORM pg_advisory_xact_lock(hashtextextended(v_business_id::text, 0));

  SELECT user_id, business_id, is_active
  INTO v_dev_owner, v_dev_biz, v_dev_active
  FROM public.devices
  WHERE id = p_device_id;

  IF FOUND THEN
    IF v_dev_owner <> v_user_id OR v_dev_biz <> v_business_id THEN
      RAISE EXCEPTION 'Device ID belongs to another account';
    END IF;
    IF v_dev_active IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'Device has been revoked';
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

  -- Strictly revoke all OTHER active devices for this email/business
  UPDATE public.devices
  SET is_active = false,
      revoked_at = coalesce(revoked_at, now())
  WHERE business_id = v_business_id
    AND user_id = v_user_id
    AND id <> p_device_id
    AND is_active = true;
  GET DIAGNOSTICS v_revoked_count = ROW_COUNT;

  IF v_revoked_count > 0 THEN
    v_seq := public.next_business_seq(v_business_id);
    INSERT INTO public.audit_logs (
      business_id, actor_user_id, device_id, category, action,
      entity_type, entity_id, details, occurred_at, server_seq
    ) VALUES (
      v_business_id, v_user_id, p_device_id, 'device', 'PREVIOUS_DEVICE_SUPERSEDED',
      'devices', p_device_id,
      jsonb_build_object('revoked_count', v_revoked_count),
      now(), v_seq
    );
  END IF;

  UPDATE public.businesses
  SET active_device_id = p_device_id,
      device_generation = CASE
        WHEN active_device_id IS DISTINCT FROM p_device_id THEN device_generation + 1
        ELSE greatest(device_generation, 1)
      END
  WHERE id = v_business_id;

  SELECT id, name, name_ta, username, active_device_id, device_generation, eggs_per_plate, currency_code, timezone, created_at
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
    'username', v_biz.username,
    'active_device_id', v_biz.active_device_id,
    'device_generation', v_biz.device_generation,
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

-- 6. Enforce strictly one active device inside register_device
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
  v_biz RECORD;
  v_seq BIGINT;
  v_revoked_count INTEGER := 0;
  v_status TEXT := 'DEVICE_ACTIVE';
BEGIN
  IF v_user_id IS NULL OR NOT public.is_business_owner(p_business_id) THEN
    RAISE EXCEPTION 'Unauthorized business access';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_business_id::text, 0));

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
  ELSE
    v_status := 'DEVICE_REGISTERED';
    INSERT INTO public.devices (id, business_id, user_id, device_name, platform, app_version, is_active)
    VALUES (p_device_id, p_business_id, v_user_id, trim(p_device_name), p_platform, p_app_version, true);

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
  END IF;

  -- Strictly revoke any other active devices for this account
  UPDATE public.devices
  SET is_active = false,
      revoked_at = coalesce(revoked_at, now())
  WHERE business_id = p_business_id
    AND user_id = v_user_id
    AND id <> p_device_id
    AND is_active = true;
  GET DIAGNOSTICS v_revoked_count = ROW_COUNT;

  IF v_revoked_count > 0 THEN
    v_seq := public.next_business_seq(p_business_id);
    INSERT INTO public.audit_logs (
      business_id, actor_user_id, device_id, category, action,
      entity_type, entity_id, details, occurred_at, server_seq
    ) VALUES (
      p_business_id, v_user_id, p_device_id, 'device', 'PREVIOUS_DEVICE_SUPERSEDED',
      'devices', p_device_id,
      jsonb_build_object('revoked_count', v_revoked_count),
      now(), v_seq
    );
  END IF;

  UPDATE public.businesses
  SET active_device_id = p_device_id,
      device_generation = CASE
        WHEN active_device_id IS DISTINCT FROM p_device_id THEN device_generation + 1
        ELSE greatest(device_generation, 1)
      END
  WHERE id = p_business_id;

  SELECT name, username, active_device_id, device_generation
  INTO v_biz
  FROM public.businesses
  WHERE id = p_business_id;

  RETURN jsonb_build_object(
    'device_id', p_device_id,
    'status', v_status,
    'active_device_id', v_biz.active_device_id,
    'device_generation', v_biz.device_generation,
    'username', v_biz.username,
    'business_name', v_biz.name
  );
END;
$$;

-- 7. Helper to assert the caller's device is BOTH active AND the sole active_device_id
CREATE OR REPLACE FUNCTION public.assert_active_business_device(
  p_business_id UUID,
  p_device_id UUID
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_active_device_id UUID;
  v_device_active BOOLEAN;
BEGIN
  IF v_user_id IS NULL OR NOT public.is_business_owner(p_business_id) THEN
    RAISE EXCEPTION 'Unauthorized business access';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_business_id::text, 0));

  SELECT b.active_device_id, d.is_active
  INTO v_active_device_id, v_device_active
  FROM public.businesses b
  JOIN public.devices d
    ON d.id = p_device_id
   AND d.business_id = b.id
   AND d.user_id = v_user_id
  WHERE b.id = p_business_id
    AND b.owner_user_id = v_user_id;

  IF NOT FOUND
     OR v_device_active IS DISTINCT FROM true
     OR (v_active_device_id IS NOT NULL AND v_active_device_id IS DISTINCT FROM p_device_id)
  THEN
    RAISE EXCEPTION 'Device is unregistered or revoked';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.assert_active_business_device(UUID, UUID) FROM PUBLIC, anon, authenticated;

-- 8. Enforce active_device_id in sync_pull_changes, log_device_activity, reset_business_test_data, and sync_push_operations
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
  PERFORM public.assert_active_business_device(p_business_id, p_device_id);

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
  v_latest_seq BIGINT := 0;
  v_reset_epoch INTEGER := 0;
  v_last_reset_at TIMESTAMPTZ;
BEGIN
  PERFORM public.assert_active_business_device(p_business_id, p_device_id);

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
  v_new_epoch INTEGER;
  v_seq BIGINT;
  v_reset_at TIMESTAMPTZ := now();
BEGIN
  PERFORM public.assert_active_business_device(p_business_id, p_device_id);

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
    'latest_seq', v_seq
  );
END;
$$;
