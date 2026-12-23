-- ============================================================================
-- Migration 0005: Include business devices in sync_pull_changes
-- Ensures each phone's local SQLite devices table stays in sync for FK
-- integrity and device name display in audit logs.
-- ============================================================================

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
