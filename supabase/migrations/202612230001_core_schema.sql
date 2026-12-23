-- ============================================================================
-- Migration 0001: Core Schema for Egg Business Manager
-- Follows DATABASE_DESIGN.md & BUSINESS_REQUIREMENTS.md exactly.
-- Conventions:
--   * 1 plate = 30 eggs (inventory stored in integer eggs)
--   * Currency INR stored in integer paise (BIGINT, 1 INR = 100 paise)
--   * Dates stored in Asia/Kolkata (IST) DATE + UTC occurred_at TIMESTAMPTZ
--   * Option 2 account-level payments (no sale_id/purchase_id linking)
--   * Dedicated opening balance tables with sign conventions:
--       Customer: > 0 customer owes business, < 0 customer advance credit
--       Trader:   > 0 business owes trader,   < 0 advance paid to trader
-- ============================================================================

-- 1. Businesses (shared tenant workspace)
CREATE TABLE public.businesses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  name_ta TEXT NULL,
  eggs_per_plate SMALLINT NOT NULL DEFAULT 30 CHECK (eggs_per_plate = 30),
  currency_code TEXT NOT NULL DEFAULT 'INR' CHECK (currency_code = 'INR'),
  timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Business Members (links auth.users to shared business)
CREATE TABLE public.business_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'staff')),
  display_name TEXT NOT NULL CHECK (length(trim(display_name)) > 0),
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, user_id),
  UNIQUE (business_id, id)
);

-- 3. Devices (separate authenticated device sessions under the same business)
CREATE TABLE public.devices (
  id UUID PRIMARY KEY,
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id),
  device_name TEXT NOT NULL CHECK (length(trim(device_name)) > 0),
  platform TEXT NOT NULL CHECK (platform IN ('ios', 'android', 'other')),
  app_version TEXT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  last_synced_seq BIGINT NOT NULL DEFAULT 0,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, user_id) REFERENCES public.business_members(business_id, user_id)
);

-- 4. Customers (master directory; opening balances stored separately)
CREATE TABLE public.customers (
  id UUID PRIMARY KEY,
  business_id UUID NOT NULL REFERENCES public.businesses(id),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  customer_type TEXT NOT NULL DEFAULT 'retail_shop'
    CHECK (customer_type IN ('retail_shop', 'hotel', 'bakery', 'individual', 'other')),
  phone TEXT NULL,
  phone_normalized TEXT NULL,
  address TEXT NULL,
  notes TEXT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  idempotency_key UUID NOT NULL,
  created_by UUID NOT NULL REFERENCES auth.users(id),
  device_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  server_seq BIGINT NOT NULL,
  FOREIGN KEY (business_id, device_id) REFERENCES public.devices(business_id, id),
  UNIQUE (business_id, id),
  UNIQUE (business_id, idempotency_key)
);

CREATE INDEX idx_customers_sync ON public.customers(business_id, server_seq);
CREATE INDEX idx_customers_phone ON public.customers(business_id, phone_normalized)
  WHERE phone_normalized IS NOT NULL;

-- 5. Customer Opening Balances (dedicated table; never counted as new sales)
CREATE TABLE public.customer_opening_balances (
  id UUID PRIMARY KEY,
  business_id UUID NOT NULL REFERENCES public.businesses(id),
  customer_id UUID NOT NULL,
  opening_date DATE NOT NULL,
  amount_paise BIGINT NOT NULL CHECK (amount_paise <> 0),
  notes TEXT NULL,
  idempotency_key UUID NOT NULL,
  created_by UUID NOT NULL REFERENCES auth.users(id),
  device_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  is_voided BOOLEAN NOT NULL DEFAULT false,
  voided_at TIMESTAMPTZ NULL,
  voided_by UUID NULL REFERENCES auth.users(id),
  voided_device_id UUID NULL,
  void_reason TEXT NULL,
  server_seq BIGINT NOT NULL,
  FOREIGN KEY (business_id, customer_id) REFERENCES public.customers(business_id, id),
  FOREIGN KEY (business_id, device_id) REFERENCES public.devices(business_id, id),
  FOREIGN KEY (business_id, voided_device_id) REFERENCES public.devices(business_id, id),
  UNIQUE (business_id, idempotency_key),
  CONSTRAINT chk_cust_opening_void CHECK (
    (is_voided = false AND voided_at IS NULL AND voided_by IS NULL AND voided_device_id IS NULL AND void_reason IS NULL)
    OR
    (is_voided = true AND voided_at IS NOT NULL AND voided_by IS NOT NULL AND voided_device_id IS NOT NULL AND length(trim(coalesce(void_reason, ''))) > 0)
  )
);

CREATE UNIQUE INDEX uq_customer_opening_one_active
  ON public.customer_opening_balances(business_id, customer_id)
  WHERE is_voided = false;
CREATE INDEX idx_cust_opening_sync ON public.customer_opening_balances(business_id, server_seq);

-- 6. Traders (Namakkal wholesale suppliers; opening balances stored separately)
CREATE TABLE public.traders (
  id UUID PRIMARY KEY,
  business_id UUID NOT NULL REFERENCES public.businesses(id),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  location TEXT NOT NULL DEFAULT 'Namakkal',
  phone TEXT NULL,
  phone_normalized TEXT NULL,
  notes TEXT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  idempotency_key UUID NOT NULL,
  created_by UUID NOT NULL REFERENCES auth.users(id),
  device_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  server_seq BIGINT NOT NULL,
  FOREIGN KEY (business_id, device_id) REFERENCES public.devices(business_id, id),
  UNIQUE (business_id, id),
  UNIQUE (business_id, idempotency_key)
);

CREATE INDEX idx_traders_sync ON public.traders(business_id, server_seq);

-- 7. Trader Opening Balances (dedicated table; never counted as new purchases)
CREATE TABLE public.trader_opening_balances (
  id UUID PRIMARY KEY,
  business_id UUID NOT NULL REFERENCES public.businesses(id),
  trader_id UUID NOT NULL,
  opening_date DATE NOT NULL,
  amount_paise BIGINT NOT NULL CHECK (amount_paise <> 0),
  notes TEXT NULL,
  idempotency_key UUID NOT NULL,
  created_by UUID NOT NULL REFERENCES auth.users(id),
  device_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  is_voided BOOLEAN NOT NULL DEFAULT false,
  voided_at TIMESTAMPTZ NULL,
  voided_by UUID NULL REFERENCES auth.users(id),
  voided_device_id UUID NULL,
  void_reason TEXT NULL,
  server_seq BIGINT NOT NULL,
  FOREIGN KEY (business_id, trader_id) REFERENCES public.traders(business_id, id),
  FOREIGN KEY (business_id, device_id) REFERENCES public.devices(business_id, id),
  FOREIGN KEY (business_id, voided_device_id) REFERENCES public.devices(business_id, id),
  UNIQUE (business_id, idempotency_key),
  CONSTRAINT chk_trader_opening_void CHECK (
    (is_voided = false AND voided_at IS NULL AND voided_by IS NULL AND voided_device_id IS NULL AND void_reason IS NULL)
    OR
    (is_voided = true AND voided_at IS NOT NULL AND voided_by IS NOT NULL AND voided_device_id IS NOT NULL AND length(trim(coalesce(void_reason, ''))) > 0)
  )
);

CREATE UNIQUE INDEX uq_trader_opening_one_active
  ON public.trader_opening_balances(business_id, trader_id)
  WHERE is_voided = false;
CREATE INDEX idx_trader_opening_sync ON public.trader_opening_balances(business_id, server_seq);

-- 8. Stock Openings (initial inventory baseline)
CREATE TABLE public.stock_openings (
  id UUID PRIMARY KEY,
  business_id UUID NOT NULL REFERENCES public.businesses(id),
  plates_count INTEGER NOT NULL CHECK (plates_count >= 0),
  loose_eggs_count SMALLINT NOT NULL CHECK (loose_eggs_count >= 0 AND loose_eggs_count < 30),
  opening_eggs BIGINT NOT NULL CHECK (opening_eggs >= 0 AND opening_eggs = (plates_count * 30) + loose_eggs_count),
  opening_date DATE NOT NULL,
  notes TEXT NULL,
  idempotency_key UUID NOT NULL,
  created_by UUID NOT NULL REFERENCES auth.users(id),
  device_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  is_voided BOOLEAN NOT NULL DEFAULT false,
  voided_at TIMESTAMPTZ NULL,
  voided_by UUID NULL REFERENCES auth.users(id),
  voided_device_id UUID NULL,
  void_reason TEXT NULL,
  server_seq BIGINT NOT NULL,
  FOREIGN KEY (business_id, device_id) REFERENCES public.devices(business_id, id),
  FOREIGN KEY (business_id, voided_device_id) REFERENCES public.devices(business_id, id),
  UNIQUE (business_id, idempotency_key),
  CONSTRAINT chk_stock_opening_void CHECK (
    (is_voided = false AND voided_at IS NULL AND voided_by IS NULL AND voided_device_id IS NULL AND void_reason IS NULL)
    OR
    (is_voided = true AND voided_at IS NOT NULL AND voided_by IS NOT NULL AND voided_device_id IS NOT NULL AND length(trim(coalesce(void_reason, ''))) > 0)
  )
);

CREATE UNIQUE INDEX uq_stock_openings_one_active
  ON public.stock_openings(business_id)
  WHERE is_voided = false;
CREATE INDEX idx_stock_openings_sync ON public.stock_openings(business_id, server_seq);

-- 9. Stock Adjustments (manual breakage, spoilage, count corrections)
CREATE TABLE public.stock_adjustments (
  id UUID PRIMARY KEY,
  business_id UUID NOT NULL REFERENCES public.businesses(id),
  adjustment_date DATE NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  adjustment_type TEXT NOT NULL CHECK (adjustment_type IN ('increase', 'decrease')),
  plates_count INTEGER NOT NULL CHECK (plates_count >= 0),
  loose_eggs_count SMALLINT NOT NULL CHECK (loose_eggs_count >= 0 AND loose_eggs_count < 30),
  total_eggs INTEGER NOT NULL CHECK (total_eggs > 0 AND total_eggs = (plates_count * 30) + loose_eggs_count),
  signed_delta_eggs INTEGER NOT NULL,
  reason_category TEXT NOT NULL CHECK (reason_category IN ('breakage', 'spoilage', 'count_correction', 'other')),
  reason_notes TEXT NOT NULL CHECK (length(trim(reason_notes)) > 0),
  idempotency_key UUID NOT NULL,
  created_by UUID NOT NULL REFERENCES auth.users(id),
  device_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  is_voided BOOLEAN NOT NULL DEFAULT false,
  voided_at TIMESTAMPTZ NULL,
  voided_by UUID NULL REFERENCES auth.users(id),
  voided_device_id UUID NULL,
  void_reason TEXT NULL,
  server_seq BIGINT NOT NULL,
  FOREIGN KEY (business_id, device_id) REFERENCES public.devices(business_id, id),
  FOREIGN KEY (business_id, voided_device_id) REFERENCES public.devices(business_id, id),
  UNIQUE (business_id, idempotency_key),
  CONSTRAINT chk_stock_adj_delta CHECK (
    (adjustment_type = 'increase' AND signed_delta_eggs = total_eggs)
    OR
    (adjustment_type = 'decrease' AND signed_delta_eggs = -total_eggs)
  ),
  CONSTRAINT chk_stock_adj_void CHECK (
    (is_voided = false AND voided_at IS NULL AND voided_by IS NULL AND voided_device_id IS NULL AND void_reason IS NULL)
    OR
    (is_voided = true AND voided_at IS NOT NULL AND voided_by IS NOT NULL AND voided_device_id IS NOT NULL AND length(trim(coalesce(void_reason, ''))) > 0)
  )
);

CREATE INDEX idx_stock_adj_sync ON public.stock_adjustments(business_id, server_seq);
CREATE INDEX idx_stock_adj_date ON public.stock_adjustments(business_id, adjustment_date DESC)
  WHERE is_voided = false;

-- 10. Purchases (wholesale purchases from Namakkal traders)
CREATE TABLE public.purchases (
  id UUID PRIMARY KEY,
  business_id UUID NOT NULL REFERENCES public.businesses(id),
  trader_id UUID NOT NULL,
  purchase_date DATE NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  plates_count INTEGER NOT NULL CHECK (plates_count >= 0),
  loose_eggs_count SMALLINT NOT NULL CHECK (loose_eggs_count >= 0 AND loose_eggs_count < 30),
  total_eggs INTEGER NOT NULL CHECK (total_eggs > 0 AND total_eggs = (plates_count * 30) + loose_eggs_count),
  total_amount_paise BIGINT NOT NULL CHECK (total_amount_paise > 0),
  payment_made_paise BIGINT NOT NULL DEFAULT 0 CHECK (payment_made_paise >= 0 AND payment_made_paise <= total_amount_paise),
  outstanding_amount_paise BIGINT NOT NULL CHECK (outstanding_amount_paise >= 0 AND outstanding_amount_paise = total_amount_paise - payment_made_paise),
  payment_method TEXT NOT NULL DEFAULT 'none' CHECK (payment_method IN ('none', 'cash', 'upi', 'bank_transfer', 'cheque')),
  notes TEXT NULL,
  idempotency_key UUID NOT NULL,
  created_by UUID NOT NULL REFERENCES auth.users(id),
  device_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  is_voided BOOLEAN NOT NULL DEFAULT false,
  voided_at TIMESTAMPTZ NULL,
  voided_by UUID NULL REFERENCES auth.users(id),
  voided_device_id UUID NULL,
  void_reason TEXT NULL,
  server_seq BIGINT NOT NULL,
  FOREIGN KEY (business_id, trader_id) REFERENCES public.traders(business_id, id),
  FOREIGN KEY (business_id, device_id) REFERENCES public.devices(business_id, id),
  FOREIGN KEY (business_id, voided_device_id) REFERENCES public.devices(business_id, id),
  UNIQUE (business_id, id),
  UNIQUE (business_id, idempotency_key),
  CONSTRAINT chk_purchase_payment_method CHECK (
    (payment_made_paise = 0 AND payment_method = 'none')
    OR
    (payment_made_paise > 0 AND payment_method <> 'none')
  ),
  CONSTRAINT chk_purchase_void CHECK (
    (is_voided = false AND voided_at IS NULL AND voided_by IS NULL AND voided_device_id IS NULL AND void_reason IS NULL)
    OR
    (is_voided = true AND voided_at IS NOT NULL AND voided_by IS NOT NULL AND voided_device_id IS NOT NULL AND length(trim(coalesce(void_reason, ''))) > 0)
  )
);

CREATE INDEX idx_purchases_sync ON public.purchases(business_id, server_seq);
CREATE INDEX idx_purchases_trader_date ON public.purchases(business_id, trader_id, purchase_date DESC)
  WHERE is_voided = false;

-- 11. Trader Payments (Option 2 account-level payments; no purchase_id linking)
CREATE TABLE public.trader_payments (
  id UUID PRIMARY KEY,
  business_id UUID NOT NULL REFERENCES public.businesses(id),
  trader_id UUID NOT NULL,
  payment_date DATE NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  amount_paise BIGINT NOT NULL CHECK (amount_paise > 0),
  payment_method TEXT NOT NULL CHECK (payment_method IN ('cash', 'upi', 'bank_transfer', 'cheque')),
  reference_no TEXT NULL,
  notes TEXT NULL,
  idempotency_key UUID NOT NULL,
  created_by UUID NOT NULL REFERENCES auth.users(id),
  device_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  is_voided BOOLEAN NOT NULL DEFAULT false,
  voided_at TIMESTAMPTZ NULL,
  voided_by UUID NULL REFERENCES auth.users(id),
  voided_device_id UUID NULL,
  void_reason TEXT NULL,
  server_seq BIGINT NOT NULL,
  FOREIGN KEY (business_id, trader_id) REFERENCES public.traders(business_id, id),
  FOREIGN KEY (business_id, device_id) REFERENCES public.devices(business_id, id),
  FOREIGN KEY (business_id, voided_device_id) REFERENCES public.devices(business_id, id),
  UNIQUE (business_id, idempotency_key),
  CONSTRAINT chk_trader_payment_void CHECK (
    (is_voided = false AND voided_at IS NULL AND voided_by IS NULL AND voided_device_id IS NULL AND void_reason IS NULL)
    OR
    (is_voided = true AND voided_at IS NOT NULL AND voided_by IS NOT NULL AND voided_device_id IS NOT NULL AND length(trim(coalesce(void_reason, ''))) > 0)
  )
);

CREATE INDEX idx_trader_payments_sync ON public.trader_payments(business_id, server_seq);
CREATE INDEX idx_trader_payments_trader_date ON public.trader_payments(business_id, trader_id, payment_date DESC)
  WHERE is_voided = false;

-- 12. Sales (stores individual eggs, plates, loose eggs, manual price/egg, total, received, outstanding)
CREATE TABLE public.sales (
  id UUID PRIMARY KEY,
  business_id UUID NOT NULL REFERENCES public.businesses(id),
  customer_id UUID NOT NULL,
  sale_date DATE NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  plates_count INTEGER NOT NULL CHECK (plates_count >= 0),
  loose_eggs_count SMALLINT NOT NULL CHECK (loose_eggs_count >= 0 AND loose_eggs_count < 30),
  total_eggs INTEGER NOT NULL CHECK (total_eggs > 0 AND total_eggs = (plates_count * 30) + loose_eggs_count),
  unit_price_paise BIGINT NOT NULL CHECK (unit_price_paise > 0),
  total_amount_paise BIGINT NOT NULL CHECK (total_amount_paise = total_eggs * unit_price_paise),
  payment_received_paise BIGINT NOT NULL DEFAULT 0 CHECK (payment_received_paise >= 0 AND payment_received_paise <= total_amount_paise),
  outstanding_amount_paise BIGINT NOT NULL CHECK (outstanding_amount_paise >= 0 AND outstanding_amount_paise = total_amount_paise - payment_received_paise),
  payment_method TEXT NOT NULL DEFAULT 'none' CHECK (payment_method IN ('none', 'cash', 'upi', 'bank_transfer', 'cheque')),
  notes TEXT NULL,
  idempotency_key UUID NOT NULL,
  created_by UUID NOT NULL REFERENCES auth.users(id),
  device_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  is_voided BOOLEAN NOT NULL DEFAULT false,
  voided_at TIMESTAMPTZ NULL,
  voided_by UUID NULL REFERENCES auth.users(id),
  voided_device_id UUID NULL,
  void_reason TEXT NULL,
  server_seq BIGINT NOT NULL,
  FOREIGN KEY (business_id, customer_id) REFERENCES public.customers(business_id, id),
  FOREIGN KEY (business_id, device_id) REFERENCES public.devices(business_id, id),
  FOREIGN KEY (business_id, voided_device_id) REFERENCES public.devices(business_id, id),
  UNIQUE (business_id, id),
  UNIQUE (business_id, idempotency_key),
  CONSTRAINT chk_sale_payment_method CHECK (
    (payment_received_paise = 0 AND payment_method = 'none')
    OR
    (payment_received_paise > 0 AND payment_method <> 'none')
  ),
  CONSTRAINT chk_sale_void CHECK (
    (is_voided = false AND voided_at IS NULL AND voided_by IS NULL AND voided_device_id IS NULL AND void_reason IS NULL)
    OR
    (is_voided = true AND voided_at IS NOT NULL AND voided_by IS NOT NULL AND voided_device_id IS NOT NULL AND length(trim(coalesce(void_reason, ''))) > 0)
  )
);

CREATE INDEX idx_sales_sync ON public.sales(business_id, server_seq);
CREATE INDEX idx_sales_daily ON public.sales(business_id, sale_date DESC, occurred_at DESC)
  WHERE is_voided = false;
CREATE INDEX idx_sales_customer ON public.sales(business_id, customer_id, sale_date DESC)
  WHERE is_voided = false;

-- 13. Customer Payments (Option 2 account-level payments; no sale_id linking)
CREATE TABLE public.customer_payments (
  id UUID PRIMARY KEY,
  business_id UUID NOT NULL REFERENCES public.businesses(id),
  customer_id UUID NOT NULL,
  payment_date DATE NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  amount_paise BIGINT NOT NULL CHECK (amount_paise > 0),
  payment_method TEXT NOT NULL CHECK (payment_method IN ('cash', 'upi', 'bank_transfer', 'cheque')),
  reference_no TEXT NULL,
  notes TEXT NULL,
  idempotency_key UUID NOT NULL,
  created_by UUID NOT NULL REFERENCES auth.users(id),
  device_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  is_voided BOOLEAN NOT NULL DEFAULT false,
  voided_at TIMESTAMPTZ NULL,
  voided_by UUID NULL REFERENCES auth.users(id),
  voided_device_id UUID NULL,
  void_reason TEXT NULL,
  server_seq BIGINT NOT NULL,
  FOREIGN KEY (business_id, customer_id) REFERENCES public.customers(business_id, id),
  FOREIGN KEY (business_id, device_id) REFERENCES public.devices(business_id, id),
  FOREIGN KEY (business_id, voided_device_id) REFERENCES public.devices(business_id, id),
  UNIQUE (business_id, idempotency_key),
  CONSTRAINT chk_customer_payment_void CHECK (
    (is_voided = false AND voided_at IS NULL AND voided_by IS NULL AND voided_device_id IS NULL AND void_reason IS NULL)
    OR
    (is_voided = true AND voided_at IS NOT NULL AND voided_by IS NOT NULL AND voided_device_id IS NOT NULL AND length(trim(coalesce(void_reason, ''))) > 0)
  )
);

CREATE INDEX idx_customer_payments_sync ON public.customer_payments(business_id, server_seq);
CREATE INDEX idx_customer_payments_cust_date ON public.customer_payments(business_id, customer_id, payment_date DESC)
  WHERE is_voided = false;

-- 14. Audit Logs (immutable operational & financial trail)
CREATE TABLE public.audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id),
  actor_user_id UUID NULL REFERENCES auth.users(id),
  device_id UUID NULL,
  category TEXT NOT NULL CHECK (category IN ('transaction', 'void', 'sync', 'device', 'master_data')),
  action TEXT NOT NULL CHECK (length(trim(action)) > 0),
  entity_type TEXT NULL,
  entity_id UUID NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  server_seq BIGINT NOT NULL,
  FOREIGN KEY (business_id, device_id) REFERENCES public.devices(business_id, id)
);

CREATE INDEX idx_audit_logs_sync ON public.audit_logs(business_id, server_seq);
CREATE INDEX idx_audit_logs_recent ON public.audit_logs(business_id, occurred_at DESC);
CREATE INDEX idx_audit_logs_entity ON public.audit_logs(business_id, entity_type, entity_id)
  WHERE entity_id IS NOT NULL;

-- 15. Business Sync Counters (per-business monotonic cursor)
CREATE TABLE public.business_sync_counters (
  business_id UUID PRIMARY KEY REFERENCES public.businesses(id) ON DELETE CASCADE,
  last_seq BIGINT NOT NULL DEFAULT 0
);
