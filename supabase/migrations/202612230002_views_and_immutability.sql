-- ============================================================================
-- Migration 0002: Derived Views (security_invoker) & Immutability Triggers
-- ============================================================================

-- 1. Derived Stock Balance View
CREATE VIEW public.v_current_stock
WITH (security_invoker = true) AS
SELECT
  b.id AS business_id,
  COALESCE(
    (SELECT SUM(so.opening_eggs)
     FROM public.stock_openings so
     WHERE so.business_id = b.id AND so.is_voided = false),
    0
  )::BIGINT
  + COALESCE(
    (SELECT SUM(p.total_eggs)
     FROM public.purchases p
     WHERE p.business_id = b.id AND p.is_voided = false),
    0
  )::BIGINT
  - COALESCE(
    (SELECT SUM(s.total_eggs)
     FROM public.sales s
     WHERE s.business_id = b.id AND s.is_voided = false),
    0
  )::BIGINT
  + COALESCE(
    (SELECT SUM(sa.signed_delta_eggs)
     FROM public.stock_adjustments sa
     WHERE sa.business_id = b.id AND sa.is_voided = false),
    0
  )::BIGINT AS remaining_eggs
FROM public.businesses b;

-- 2. Derived Unified Stock Movements View
CREATE VIEW public.v_stock_movements
WITH (security_invoker = true) AS
SELECT
  id,
  business_id,
  'OPENING'::TEXT AS movement_type,
  opening_date AS business_date,
  created_at AS occurred_at,
  plates_count,
  loose_eggs_count,
  opening_eggs::BIGINT AS signed_delta_eggs,
  notes AS reference_note,
  device_id,
  created_by,
  is_voided,
  void_reason
FROM public.stock_openings
UNION ALL
SELECT
  id,
  business_id,
  'PURCHASE'::TEXT AS movement_type,
  purchase_date AS business_date,
  occurred_at,
  plates_count,
  loose_eggs_count,
  total_eggs::BIGINT AS signed_delta_eggs,
  notes AS reference_note,
  device_id,
  created_by,
  is_voided,
  void_reason
FROM public.purchases
UNION ALL
SELECT
  id,
  business_id,
  'SALE'::TEXT AS movement_type,
  sale_date AS business_date,
  occurred_at,
  plates_count,
  loose_eggs_count,
  (-total_eggs)::BIGINT AS signed_delta_eggs,
  notes AS reference_note,
  device_id,
  created_by,
  is_voided,
  void_reason
FROM public.sales
UNION ALL
SELECT
  id,
  business_id,
  'ADJUSTMENT'::TEXT AS movement_type,
  adjustment_date AS business_date,
  occurred_at,
  plates_count,
  loose_eggs_count,
  signed_delta_eggs::BIGINT AS signed_delta_eggs,
  reason_notes AS reference_note,
  device_id,
  created_by,
  is_voided,
  void_reason
FROM public.stock_adjustments;

-- 3. Derived Customer Balances View (Option 2; independent aggregations prevent join fan-out)
-- Sign convention:
--   opening_balance_paise > 0 => customer owes business
--   opening_balance_paise < 0 => customer advance credit
CREATE VIEW public.v_customer_balances
WITH (security_invoker = true) AS
WITH ledger AS (
  SELECT
    c.id AS customer_id,
    c.business_id,
    c.name,
    c.customer_type,
    COALESCE(cob.opening_balance_paise, 0)::BIGINT AS opening_balance_paise,
    cob.opening_balance_date,
    COALESCE(s.total_sales_paise, 0)::BIGINT AS total_sales_paise,
    COALESCE(s.total_paid_at_sale_paise, 0)::BIGINT AS total_paid_at_sale_paise,
    COALESCE(s.total_outstanding_at_sale_paise, 0)::BIGINT AS total_sales_outstanding_paise,
    COALESCE(cp.total_later_paid_paise, 0)::BIGINT AS total_later_paid_paise,
    (
      COALESCE(cob.opening_balance_paise, 0)
      + COALESCE(s.total_outstanding_at_sale_paise, 0)
      - COALESCE(cp.total_later_paid_paise, 0)
    )::BIGINT AS net_balance_paise
  FROM public.customers c
  LEFT JOIN (
    SELECT customer_id,
           SUM(amount_paise) AS opening_balance_paise,
           MAX(opening_date) AS opening_balance_date
    FROM public.customer_opening_balances
    WHERE is_voided = false
    GROUP BY customer_id
  ) cob ON cob.customer_id = c.id
  LEFT JOIN (
    SELECT customer_id,
           SUM(total_amount_paise) AS total_sales_paise,
           SUM(payment_received_paise) AS total_paid_at_sale_paise,
           SUM(outstanding_amount_paise) AS total_outstanding_at_sale_paise
    FROM public.sales
    WHERE is_voided = false
    GROUP BY customer_id
  ) s ON s.customer_id = c.id
  LEFT JOIN (
    SELECT customer_id,
           SUM(amount_paise) AS total_later_paid_paise
    FROM public.customer_payments
    WHERE is_voided = false
    GROUP BY customer_id
  ) cp ON cp.customer_id = c.id
)
SELECT
  customer_id,
  business_id,
  name,
  customer_type,
  opening_balance_paise,
  opening_balance_date,
  total_sales_paise,
  total_paid_at_sale_paise,
  total_sales_outstanding_paise,
  total_later_paid_paise,
  net_balance_paise,
  GREATEST(net_balance_paise, 0)::BIGINT AS pending_amount_paise,
  GREATEST(-net_balance_paise, 0)::BIGINT AS advance_credit_paise,
  CASE
    WHEN net_balance_paise > 0 THEN 'PENDING'
    WHEN net_balance_paise < 0 THEN 'ADVANCE_CREDIT'
    ELSE 'SETTLED'
  END AS balance_status
FROM ledger;

-- 4. Derived Trader Balances View (Option 2; independent aggregations prevent join fan-out)
-- Sign convention:
--   opening_balance_paise > 0 => business owes trader
--   opening_balance_paise < 0 => advance paid to trader
CREATE VIEW public.v_trader_balances
WITH (security_invoker = true) AS
WITH ledger AS (
  SELECT
    t.id AS trader_id,
    t.business_id,
    t.name,
    t.location,
    COALESCE(tob.opening_balance_paise, 0)::BIGINT AS opening_balance_paise,
    tob.opening_balance_date,
    COALESCE(p.total_purchases_paise, 0)::BIGINT AS total_purchases_paise,
    COALESCE(p.total_paid_at_purchase_paise, 0)::BIGINT AS total_paid_at_purchase_paise,
    COALESCE(p.total_outstanding_at_purchase_paise, 0)::BIGINT AS total_purchases_outstanding_paise,
    COALESCE(tp.total_later_paid_paise, 0)::BIGINT AS total_later_paid_paise,
    (
      COALESCE(tob.opening_balance_paise, 0)
      + COALESCE(p.total_outstanding_at_purchase_paise, 0)
      - COALESCE(tp.total_later_paid_paise, 0)
    )::BIGINT AS net_balance_paise
  FROM public.traders t
  LEFT JOIN (
    SELECT trader_id,
           SUM(amount_paise) AS opening_balance_paise,
           MAX(opening_date) AS opening_balance_date
    FROM public.trader_opening_balances
    WHERE is_voided = false
    GROUP BY trader_id
  ) tob ON tob.trader_id = t.id
  LEFT JOIN (
    SELECT trader_id,
           SUM(total_amount_paise) AS total_purchases_paise,
           SUM(payment_made_paise) AS total_paid_at_purchase_paise,
           SUM(outstanding_amount_paise) AS total_outstanding_at_purchase_paise
    FROM public.purchases
    WHERE is_voided = false
    GROUP BY trader_id
  ) p ON p.trader_id = t.id
  LEFT JOIN (
    SELECT trader_id,
           SUM(amount_paise) AS total_later_paid_paise
    FROM public.trader_payments
    WHERE is_voided = false
    GROUP BY trader_id
  ) tp ON tp.trader_id = t.id
)
SELECT
  trader_id,
  business_id,
  name,
  location,
  opening_balance_paise,
  opening_balance_date,
  total_purchases_paise,
  total_paid_at_purchase_paise,
  total_purchases_outstanding_paise,
  total_later_paid_paise,
  net_balance_paise,
  GREATEST(net_balance_paise, 0)::BIGINT AS pending_payable_paise,
  GREATEST(-net_balance_paise, 0)::BIGINT AS advance_paid_paise,
  CASE
    WHEN net_balance_paise > 0 THEN 'PAYABLE'
    WHEN net_balance_paise < 0 THEN 'ADVANCE_PAID'
    ELSE 'SETTLED'
  END AS balance_status
FROM ledger;

-- 5. Immutability Triggers (Allow ONLY monotonic false -> true voiding on financial tables)
CREATE OR REPLACE FUNCTION public.enforce_financial_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  old_stripped JSONB;
  new_stripped JSONB;
BEGIN
  IF OLD.is_voided = true THEN
    RAISE EXCEPTION 'Voided financial records are immutable and cannot be modified or un-voided (table: %, id: %)', TG_TABLE_NAME, OLD.id;
  END IF;

  IF NEW.is_voided IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Financial records cannot be edited directly; void with a mandatory reason instead (table: %, id: %)', TG_TABLE_NAME, OLD.id;
  END IF;

  -- Strip only allowed void metadata + server_seq; every financial/party/date field must remain identical
  old_stripped := to_jsonb(OLD) - ARRAY['is_voided', 'voided_at', 'voided_by', 'voided_device_id', 'void_reason', 'server_seq'];
  new_stripped := to_jsonb(NEW) - ARRAY['is_voided', 'voided_at', 'voided_by', 'voided_device_id', 'void_reason', 'server_seq'];

  IF old_stripped IS DISTINCT FROM new_stripped THEN
    RAISE EXCEPTION 'Cannot mutate financial columns during void operation (table: %, id: %)', TG_TABLE_NAME, OLD.id;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.reject_row_deletion()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Deletion is prohibited on financial/audit table % (id: %)', TG_TABLE_NAME, OLD.id;
END;
$$;

CREATE OR REPLACE FUNCTION public.reject_audit_update()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Audit logs are strictly append-only and cannot be updated (id: %)', OLD.id;
END;
$$;

-- Attach immutability UPDATE triggers to all financial tables
CREATE TRIGGER trg_immutable_customer_opening_balances
  BEFORE UPDATE ON public.customer_opening_balances
  FOR EACH ROW EXECUTE FUNCTION public.enforce_financial_immutability();

CREATE TRIGGER trg_immutable_trader_opening_balances
  BEFORE UPDATE ON public.trader_opening_balances
  FOR EACH ROW EXECUTE FUNCTION public.enforce_financial_immutability();

CREATE TRIGGER trg_immutable_stock_openings
  BEFORE UPDATE ON public.stock_openings
  FOR EACH ROW EXECUTE FUNCTION public.enforce_financial_immutability();

CREATE TRIGGER trg_immutable_stock_adjustments
  BEFORE UPDATE ON public.stock_adjustments
  FOR EACH ROW EXECUTE FUNCTION public.enforce_financial_immutability();

CREATE TRIGGER trg_immutable_purchases
  BEFORE UPDATE ON public.purchases
  FOR EACH ROW EXECUTE FUNCTION public.enforce_financial_immutability();

CREATE TRIGGER trg_immutable_trader_payments
  BEFORE UPDATE ON public.trader_payments
  FOR EACH ROW EXECUTE FUNCTION public.enforce_financial_immutability();

CREATE TRIGGER trg_immutable_sales
  BEFORE UPDATE ON public.sales
  FOR EACH ROW EXECUTE FUNCTION public.enforce_financial_immutability();

CREATE TRIGGER trg_immutable_customer_payments
  BEFORE UPDATE ON public.customer_payments
  FOR EACH ROW EXECUTE FUNCTION public.enforce_financial_immutability();

CREATE TRIGGER trg_immutable_audit_logs_update
  BEFORE UPDATE ON public.audit_logs
  FOR EACH ROW EXECUTE FUNCTION public.reject_audit_update();

-- Attach DELETE protection triggers to all financial, master, and audit tables
CREATE TRIGGER trg_no_delete_customers BEFORE DELETE ON public.customers FOR EACH ROW EXECUTE FUNCTION public.reject_row_deletion();
CREATE TRIGGER trg_no_delete_customer_opening_balances BEFORE DELETE ON public.customer_opening_balances FOR EACH ROW EXECUTE FUNCTION public.reject_row_deletion();
CREATE TRIGGER trg_no_delete_traders BEFORE DELETE ON public.traders FOR EACH ROW EXECUTE FUNCTION public.reject_row_deletion();
CREATE TRIGGER trg_no_delete_trader_opening_balances BEFORE DELETE ON public.trader_opening_balances FOR EACH ROW EXECUTE FUNCTION public.reject_row_deletion();
CREATE TRIGGER trg_no_delete_stock_openings BEFORE DELETE ON public.stock_openings FOR EACH ROW EXECUTE FUNCTION public.reject_row_deletion();
CREATE TRIGGER trg_no_delete_stock_adjustments BEFORE DELETE ON public.stock_adjustments FOR EACH ROW EXECUTE FUNCTION public.reject_row_deletion();
CREATE TRIGGER trg_no_delete_purchases BEFORE DELETE ON public.purchases FOR EACH ROW EXECUTE FUNCTION public.reject_row_deletion();
CREATE TRIGGER trg_no_delete_trader_payments BEFORE DELETE ON public.trader_payments FOR EACH ROW EXECUTE FUNCTION public.reject_row_deletion();
CREATE TRIGGER trg_no_delete_sales BEFORE DELETE ON public.sales FOR EACH ROW EXECUTE FUNCTION public.reject_row_deletion();
CREATE TRIGGER trg_no_delete_customer_payments BEFORE DELETE ON public.customer_payments FOR EACH ROW EXECUTE FUNCTION public.reject_row_deletion();
CREATE TRIGGER trg_no_delete_audit_logs BEFORE DELETE ON public.audit_logs FOR EACH ROW EXECUTE FUNCTION public.reject_row_deletion();
