-- ============================================================================
-- Migration 0003: Row Level Security (RLS) & Access Controls
-- ============================================================================

-- Helper functions (SECURITY DEFINER avoids infinite recursion on business_members RLS)
CREATE OR REPLACE FUNCTION public.is_active_business_member(p_business_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.business_members bm
    WHERE bm.business_id = p_business_id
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
    FROM public.business_members bm
    WHERE bm.business_id = p_business_id
      AND bm.user_id = auth.uid()
      AND bm.is_active = true
      AND bm.role = 'owner'
  );
$$;

REVOKE ALL ON FUNCTION public.is_active_business_member(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_active_business_member(UUID) TO authenticated;

REVOKE ALL ON FUNCTION public.is_business_owner(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_business_owner(UUID) TO authenticated;

-- Enable RLS on ALL 15 tables
ALTER TABLE public.businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.business_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customer_opening_balances ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.traders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trader_opening_balances ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_openings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_adjustments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trader_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customer_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.business_sync_counters ENABLE ROW LEVEL SECURITY;

-- Read-only SELECT policies scoped strictly to authorized business members
CREATE POLICY sel_businesses ON public.businesses
  FOR SELECT TO authenticated
  USING (public.is_active_business_member(id));

CREATE POLICY sel_business_members ON public.business_members
  FOR SELECT TO authenticated
  USING (public.is_active_business_member(business_id));

CREATE POLICY sel_devices ON public.devices
  FOR SELECT TO authenticated
  USING (public.is_active_business_member(business_id));

CREATE POLICY sel_customers ON public.customers
  FOR SELECT TO authenticated
  USING (public.is_active_business_member(business_id));

CREATE POLICY sel_customer_opening_balances ON public.customer_opening_balances
  FOR SELECT TO authenticated
  USING (public.is_active_business_member(business_id));

CREATE POLICY sel_traders ON public.traders
  FOR SELECT TO authenticated
  USING (public.is_active_business_member(business_id));

CREATE POLICY sel_trader_opening_balances ON public.trader_opening_balances
  FOR SELECT TO authenticated
  USING (public.is_active_business_member(business_id));

CREATE POLICY sel_stock_openings ON public.stock_openings
  FOR SELECT TO authenticated
  USING (public.is_active_business_member(business_id));

CREATE POLICY sel_stock_adjustments ON public.stock_adjustments
  FOR SELECT TO authenticated
  USING (public.is_active_business_member(business_id));

CREATE POLICY sel_purchases ON public.purchases
  FOR SELECT TO authenticated
  USING (public.is_active_business_member(business_id));

CREATE POLICY sel_trader_payments ON public.trader_payments
  FOR SELECT TO authenticated
  USING (public.is_active_business_member(business_id));

CREATE POLICY sel_sales ON public.sales
  FOR SELECT TO authenticated
  USING (public.is_active_business_member(business_id));

CREATE POLICY sel_customer_payments ON public.customer_payments
  FOR SELECT TO authenticated
  USING (public.is_active_business_member(business_id));

CREATE POLICY sel_audit_logs ON public.audit_logs
  FOR SELECT TO authenticated
  USING (public.is_active_business_member(business_id));

-- business_sync_counters has NO SELECT/write policy for authenticated users (internal RPC only)

-- Defense-in-depth: revoke all direct mutations from anon & authenticated;
-- all writes go through authenticated RPCs (create_business_workspace, register_device, sync_push_operations, etc.)
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;
REVOKE INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public FROM authenticated;
GRANT SELECT ON public.businesses, public.business_members, public.devices,
  public.customers, public.customer_opening_balances,
  public.traders, public.trader_opening_balances,
  public.stock_openings, public.stock_adjustments,
  public.purchases, public.trader_payments,
  public.sales, public.customer_payments,
  public.audit_logs,
  public.v_current_stock, public.v_stock_movements,
  public.v_customer_balances, public.v_trader_balances
  TO authenticated;
