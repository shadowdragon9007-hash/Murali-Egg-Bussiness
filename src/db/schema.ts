/**
 * Local Expo SQLite schema mirroring Supabase PostgreSQL tables, constraints,
 * derived views (independent aggregations without join fan-out), and sync tables.
 */

export const SQLITE_PRAGMAS = `
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
`;

export const SQLITE_MIGRATION_001 = `
CREATE TABLE IF NOT EXISTS businesses (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  name_ta TEXT NULL,
  username TEXT NULL,
  eggs_per_plate INTEGER NOT NULL DEFAULT 30 CHECK (eggs_per_plate = 30),
  currency_code TEXT NOT NULL DEFAULT 'INR' CHECK (currency_code = 'INR'),
  timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS business_members (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'staff')),
  display_name TEXT NOT NULL CHECK (length(trim(display_name)) > 0),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL,
  UNIQUE (business_id, user_id),
  UNIQUE (business_id, id)
);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  device_name TEXT NOT NULL CHECK (length(trim(device_name)) > 0),
  platform TEXT NOT NULL CHECK (platform IN ('ios', 'android', 'other')),
  app_version TEXT NULL,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  last_synced_seq INTEGER NOT NULL DEFAULT 0,
  last_seen_at TEXT NOT NULL,
  revoked_at TEXT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (business_id, id),
  FOREIGN KEY (business_id, user_id) REFERENCES business_members(business_id, user_id)
);

CREATE TABLE IF NOT EXISTS customers (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  customer_type TEXT NOT NULL DEFAULT 'retail_shop'
    CHECK (customer_type IN ('retail_shop', 'hotel', 'bakery', 'individual', 'other')),
  phone TEXT NULL,
  phone_normalized TEXT NULL,
  address TEXT NULL,
  notes TEXT NULL,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  idempotency_key TEXT NOT NULL,
  created_by TEXT NOT NULL,
  device_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  server_seq INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (business_id, device_id) REFERENCES devices(business_id, id),
  UNIQUE (business_id, id),
  UNIQUE (business_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers(business_id, phone_normalized)
  WHERE phone_normalized IS NOT NULL;

CREATE TABLE IF NOT EXISTS customer_opening_balances (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  customer_id TEXT NOT NULL,
  opening_date TEXT NOT NULL,
  amount_paise INTEGER NOT NULL CHECK (amount_paise <> 0),
  notes TEXT NULL,
  idempotency_key TEXT NOT NULL,
  created_by TEXT NOT NULL,
  device_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  is_voided INTEGER NOT NULL DEFAULT 0 CHECK (is_voided IN (0, 1)),
  voided_at TEXT NULL,
  voided_by TEXT NULL,
  voided_device_id TEXT NULL,
  void_reason TEXT NULL,
  server_seq INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  FOREIGN KEY (business_id, device_id) REFERENCES devices(business_id, id),
  FOREIGN KEY (business_id, voided_device_id) REFERENCES devices(business_id, id),
  UNIQUE (business_id, idempotency_key),
  CHECK (
    (is_voided = 0 AND voided_at IS NULL AND voided_by IS NULL AND voided_device_id IS NULL AND void_reason IS NULL)
    OR
    (is_voided = 1 AND voided_at IS NOT NULL AND voided_by IS NOT NULL AND voided_device_id IS NOT NULL AND length(trim(coalesce(void_reason, ''))) > 0)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_customer_opening_one_active
  ON customer_opening_balances(business_id, customer_id)
  WHERE is_voided = 0;

CREATE TABLE IF NOT EXISTS traders (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  location TEXT NOT NULL DEFAULT 'Namakkal',
  phone TEXT NULL,
  phone_normalized TEXT NULL,
  notes TEXT NULL,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  idempotency_key TEXT NOT NULL,
  created_by TEXT NOT NULL,
  device_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  server_seq INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (business_id, device_id) REFERENCES devices(business_id, id),
  UNIQUE (business_id, id),
  UNIQUE (business_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS trader_opening_balances (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  trader_id TEXT NOT NULL,
  opening_date TEXT NOT NULL,
  amount_paise INTEGER NOT NULL CHECK (amount_paise <> 0),
  notes TEXT NULL,
  idempotency_key TEXT NOT NULL,
  created_by TEXT NOT NULL,
  device_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  is_voided INTEGER NOT NULL DEFAULT 0 CHECK (is_voided IN (0, 1)),
  voided_at TEXT NULL,
  voided_by TEXT NULL,
  voided_device_id TEXT NULL,
  void_reason TEXT NULL,
  server_seq INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (business_id, trader_id) REFERENCES traders(business_id, id),
  FOREIGN KEY (business_id, device_id) REFERENCES devices(business_id, id),
  FOREIGN KEY (business_id, voided_device_id) REFERENCES devices(business_id, id),
  UNIQUE (business_id, idempotency_key),
  CHECK (
    (is_voided = 0 AND voided_at IS NULL AND voided_by IS NULL AND voided_device_id IS NULL AND void_reason IS NULL)
    OR
    (is_voided = 1 AND voided_at IS NOT NULL AND voided_by IS NOT NULL AND voided_device_id IS NOT NULL AND length(trim(coalesce(void_reason, ''))) > 0)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_trader_opening_one_active
  ON trader_opening_balances(business_id, trader_id)
  WHERE is_voided = 0;

CREATE TABLE IF NOT EXISTS stock_openings (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  plates_count INTEGER NOT NULL CHECK (plates_count >= 0),
  loose_eggs_count INTEGER NOT NULL CHECK (loose_eggs_count >= 0 AND loose_eggs_count < 30),
  opening_eggs INTEGER NOT NULL CHECK (opening_eggs >= 0 AND opening_eggs = (plates_count * 30) + loose_eggs_count),
  opening_date TEXT NOT NULL,
  notes TEXT NULL,
  idempotency_key TEXT NOT NULL,
  created_by TEXT NOT NULL,
  device_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  is_voided INTEGER NOT NULL DEFAULT 0 CHECK (is_voided IN (0, 1)),
  voided_at TEXT NULL,
  voided_by TEXT NULL,
  voided_device_id TEXT NULL,
  void_reason TEXT NULL,
  server_seq INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (business_id, device_id) REFERENCES devices(business_id, id),
  FOREIGN KEY (business_id, voided_device_id) REFERENCES devices(business_id, id),
  UNIQUE (business_id, idempotency_key),
  CHECK (
    (is_voided = 0 AND voided_at IS NULL AND voided_by IS NULL AND voided_device_id IS NULL AND void_reason IS NULL)
    OR
    (is_voided = 1 AND voided_at IS NOT NULL AND voided_by IS NOT NULL AND voided_device_id IS NOT NULL AND length(trim(coalesce(void_reason, ''))) > 0)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_openings_one_active
  ON stock_openings(business_id)
  WHERE is_voided = 0;

CREATE TABLE IF NOT EXISTS stock_adjustments (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  adjustment_date TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  adjustment_type TEXT NOT NULL CHECK (adjustment_type IN ('increase', 'decrease')),
  plates_count INTEGER NOT NULL CHECK (plates_count >= 0),
  loose_eggs_count INTEGER NOT NULL CHECK (loose_eggs_count >= 0 AND loose_eggs_count < 30),
  total_eggs INTEGER NOT NULL CHECK (total_eggs > 0 AND total_eggs = (plates_count * 30) + loose_eggs_count),
  signed_delta_eggs INTEGER NOT NULL,
  reason_category TEXT NOT NULL CHECK (reason_category IN ('breakage', 'spoilage', 'count_correction', 'other')),
  reason_notes TEXT NOT NULL CHECK (length(trim(reason_notes)) > 0),
  idempotency_key TEXT NOT NULL,
  created_by TEXT NOT NULL,
  device_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  is_voided INTEGER NOT NULL DEFAULT 0 CHECK (is_voided IN (0, 1)),
  voided_at TEXT NULL,
  voided_by TEXT NULL,
  voided_device_id TEXT NULL,
  void_reason TEXT NULL,
  server_seq INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (business_id, device_id) REFERENCES devices(business_id, id),
  FOREIGN KEY (business_id, voided_device_id) REFERENCES devices(business_id, id),
  UNIQUE (business_id, idempotency_key),
  CHECK (
    (adjustment_type = 'increase' AND signed_delta_eggs = total_eggs)
    OR
    (adjustment_type = 'decrease' AND signed_delta_eggs = -total_eggs)
  ),
  CHECK (
    (is_voided = 0 AND voided_at IS NULL AND voided_by IS NULL AND voided_device_id IS NULL AND void_reason IS NULL)
    OR
    (is_voided = 1 AND voided_at IS NOT NULL AND voided_by IS NOT NULL AND voided_device_id IS NOT NULL AND length(trim(coalesce(void_reason, ''))) > 0)
  )
);

CREATE TABLE IF NOT EXISTS purchases (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  trader_id TEXT NOT NULL,
  purchase_date TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  plates_count INTEGER NOT NULL CHECK (plates_count >= 0),
  loose_eggs_count INTEGER NOT NULL CHECK (loose_eggs_count >= 0 AND loose_eggs_count < 30),
  total_eggs INTEGER NOT NULL CHECK (total_eggs > 0 AND total_eggs = (plates_count * 30) + loose_eggs_count),
  total_amount_paise INTEGER NOT NULL CHECK (total_amount_paise > 0),
  payment_made_paise INTEGER NOT NULL DEFAULT 0 CHECK (payment_made_paise >= 0 AND payment_made_paise <= total_amount_paise),
  outstanding_amount_paise INTEGER NOT NULL CHECK (outstanding_amount_paise >= 0 AND outstanding_amount_paise = total_amount_paise - payment_made_paise),
  payment_method TEXT NOT NULL DEFAULT 'none' CHECK (payment_method IN ('none', 'cash', 'upi', 'bank_transfer', 'cheque')),
  notes TEXT NULL,
  idempotency_key TEXT NOT NULL,
  created_by TEXT NOT NULL,
  device_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  is_voided INTEGER NOT NULL DEFAULT 0 CHECK (is_voided IN (0, 1)),
  voided_at TEXT NULL,
  voided_by TEXT NULL,
  voided_device_id TEXT NULL,
  void_reason TEXT NULL,
  server_seq INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (business_id, trader_id) REFERENCES traders(business_id, id),
  FOREIGN KEY (business_id, device_id) REFERENCES devices(business_id, id),
  FOREIGN KEY (business_id, voided_device_id) REFERENCES devices(business_id, id),
  UNIQUE (business_id, id),
  UNIQUE (business_id, idempotency_key),
  CHECK (
    (payment_made_paise = 0 AND payment_method = 'none')
    OR
    (payment_made_paise > 0 AND payment_method <> 'none')
  ),
  CHECK (
    (is_voided = 0 AND voided_at IS NULL AND voided_by IS NULL AND voided_device_id IS NULL AND void_reason IS NULL)
    OR
    (is_voided = 1 AND voided_at IS NOT NULL AND voided_by IS NOT NULL AND voided_device_id IS NOT NULL AND length(trim(coalesce(void_reason, ''))) > 0)
  )
);

CREATE TABLE IF NOT EXISTS trader_payments (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  trader_id TEXT NOT NULL,
  payment_date TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  payment_method TEXT NOT NULL CHECK (payment_method IN ('cash', 'upi', 'bank_transfer', 'cheque')),
  reference_no TEXT NULL,
  notes TEXT NULL,
  idempotency_key TEXT NOT NULL,
  created_by TEXT NOT NULL,
  device_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  is_voided INTEGER NOT NULL DEFAULT 0 CHECK (is_voided IN (0, 1)),
  voided_at TEXT NULL,
  voided_by TEXT NULL,
  voided_device_id TEXT NULL,
  void_reason TEXT NULL,
  server_seq INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (business_id, trader_id) REFERENCES traders(business_id, id),
  FOREIGN KEY (business_id, device_id) REFERENCES devices(business_id, id),
  FOREIGN KEY (business_id, voided_device_id) REFERENCES devices(business_id, id),
  UNIQUE (business_id, idempotency_key),
  CHECK (
    (is_voided = 0 AND voided_at IS NULL AND voided_by IS NULL AND voided_device_id IS NULL AND void_reason IS NULL)
    OR
    (is_voided = 1 AND voided_at IS NOT NULL AND voided_by IS NOT NULL AND voided_device_id IS NOT NULL AND length(trim(coalesce(void_reason, ''))) > 0)
  )
);

CREATE TABLE IF NOT EXISTS sales (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  customer_id TEXT NOT NULL,
  sale_date TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  plates_count INTEGER NOT NULL CHECK (plates_count >= 0),
  loose_eggs_count INTEGER NOT NULL CHECK (loose_eggs_count >= 0 AND loose_eggs_count < 30),
  total_eggs INTEGER NOT NULL CHECK (total_eggs > 0 AND total_eggs = (plates_count * 30) + loose_eggs_count),
  unit_price_paise INTEGER NOT NULL CHECK (unit_price_paise > 0),
  total_amount_paise INTEGER NOT NULL CHECK (total_amount_paise = total_eggs * unit_price_paise),
  payment_received_paise INTEGER NOT NULL DEFAULT 0 CHECK (payment_received_paise >= 0 AND payment_received_paise <= total_amount_paise),
  outstanding_amount_paise INTEGER NOT NULL CHECK (outstanding_amount_paise >= 0 AND outstanding_amount_paise = total_amount_paise - payment_received_paise),
  payment_method TEXT NOT NULL DEFAULT 'none' CHECK (payment_method IN ('none', 'cash', 'upi', 'bank_transfer', 'cheque')),
  notes TEXT NULL,
  idempotency_key TEXT NOT NULL,
  created_by TEXT NOT NULL,
  device_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  is_voided INTEGER NOT NULL DEFAULT 0 CHECK (is_voided IN (0, 1)),
  voided_at TEXT NULL,
  voided_by TEXT NULL,
  voided_device_id TEXT NULL,
  void_reason TEXT NULL,
  server_seq INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  FOREIGN KEY (business_id, device_id) REFERENCES devices(business_id, id),
  FOREIGN KEY (business_id, voided_device_id) REFERENCES devices(business_id, id),
  UNIQUE (business_id, id),
  UNIQUE (business_id, idempotency_key),
  CHECK (
    (payment_received_paise = 0 AND payment_method = 'none')
    OR
    (payment_received_paise > 0 AND payment_method <> 'none')
  ),
  CHECK (
    (is_voided = 0 AND voided_at IS NULL AND voided_by IS NULL AND voided_device_id IS NULL AND void_reason IS NULL)
    OR
    (is_voided = 1 AND voided_at IS NOT NULL AND voided_by IS NOT NULL AND voided_device_id IS NOT NULL AND length(trim(coalesce(void_reason, ''))) > 0)
  )
);

CREATE INDEX IF NOT EXISTS idx_sales_daily ON sales(business_id, sale_date DESC, occurred_at DESC)
  WHERE is_voided = 0;

CREATE TABLE IF NOT EXISTS customer_payments (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  customer_id TEXT NOT NULL,
  payment_date TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  payment_method TEXT NOT NULL CHECK (payment_method IN ('cash', 'upi', 'bank_transfer', 'cheque')),
  reference_no TEXT NULL,
  notes TEXT NULL,
  idempotency_key TEXT NOT NULL,
  created_by TEXT NOT NULL,
  device_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  is_voided INTEGER NOT NULL DEFAULT 0 CHECK (is_voided IN (0, 1)),
  voided_at TEXT NULL,
  voided_by TEXT NULL,
  voided_device_id TEXT NULL,
  void_reason TEXT NULL,
  server_seq INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id),
  FOREIGN KEY (business_id, device_id) REFERENCES devices(business_id, id),
  FOREIGN KEY (business_id, voided_device_id) REFERENCES devices(business_id, id),
  UNIQUE (business_id, idempotency_key),
  CHECK (
    (is_voided = 0 AND voided_at IS NULL AND voided_by IS NULL AND voided_device_id IS NULL AND void_reason IS NULL)
    OR
    (is_voided = 1 AND voided_at IS NOT NULL AND voided_by IS NOT NULL AND voided_device_id IS NOT NULL AND length(trim(coalesce(void_reason, ''))) > 0)
  )
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  actor_user_id TEXT NULL,
  device_id TEXT NULL,
  category TEXT NOT NULL CHECK (category IN ('transaction', 'void', 'sync', 'device', 'master_data')),
  action TEXT NOT NULL CHECK (length(trim(action)) > 0),
  entity_type TEXT NULL,
  entity_id TEXT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  server_seq INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (business_id, device_id) REFERENCES devices(business_id, id)
);

CREATE TABLE IF NOT EXISTS sync_outbox (
  local_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  op_id TEXT NOT NULL UNIQUE,
  business_id TEXT NOT NULL DEFAULT '',
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  op_type TEXT NOT NULL CHECK (op_type IN ('CREATE', 'UPDATE_MASTER', 'VOID', 'DELETE_MASTER')),
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'IN_FLIGHT', 'FAILED_RETRYABLE', 'BLOCKED_REVOKED', 'DEAD_LETTER')),
  retry_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT NULL,
  last_error TEXT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sync_outbox_status ON sync_outbox(business_id, status, next_retry_at, local_seq);

CREATE TABLE IF NOT EXISTS sync_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- ============================================================================
-- Derived Views (Matching PostgreSQL Views; independent aggregations)
-- ============================================================================

CREATE VIEW IF NOT EXISTS v_current_stock AS
SELECT
  b.id AS business_id,
  COALESCE((SELECT SUM(so.opening_eggs) FROM stock_openings so WHERE so.business_id = b.id AND so.is_voided = 0), 0)
  + COALESCE((SELECT SUM(p.total_eggs) FROM purchases p WHERE p.business_id = b.id AND p.is_voided = 0), 0)
  - COALESCE((SELECT SUM(s.total_eggs) FROM sales s WHERE s.business_id = b.id AND s.is_voided = 0), 0)
  + COALESCE((SELECT SUM(sa.signed_delta_eggs) FROM stock_adjustments sa WHERE sa.business_id = b.id AND sa.is_voided = 0), 0)
  AS remaining_eggs
FROM businesses b;

CREATE VIEW IF NOT EXISTS v_stock_movements AS
SELECT id, business_id, 'OPENING' AS movement_type, opening_date AS business_date, created_at AS occurred_at,
       plates_count, loose_eggs_count, opening_eggs AS signed_delta_eggs,
       notes AS reference_note, device_id, created_by, is_voided, void_reason
FROM stock_openings
UNION ALL
SELECT id, business_id, 'PURCHASE' AS movement_type, purchase_date AS business_date, occurred_at,
       plates_count, loose_eggs_count, total_eggs AS signed_delta_eggs,
       notes AS reference_note, device_id, created_by, is_voided, void_reason
FROM purchases
UNION ALL
SELECT id, business_id, 'SALE' AS movement_type, sale_date AS business_date, occurred_at,
       plates_count, loose_eggs_count, -total_eggs AS signed_delta_eggs,
       notes AS reference_note, device_id, created_by, is_voided, void_reason
FROM sales
UNION ALL
SELECT id, business_id, 'ADJUSTMENT' AS movement_type, adjustment_date AS business_date, occurred_at,
       plates_count, loose_eggs_count, signed_delta_eggs,
       reason_notes AS reference_note, device_id, created_by, is_voided, void_reason
FROM stock_adjustments;

CREATE VIEW IF NOT EXISTS v_customer_balances AS
WITH ledger AS (
  SELECT
    c.id AS customer_id,
    c.business_id,
    c.name,
    c.customer_type,
    COALESCE(cob.opening_balance_paise, 0) AS opening_balance_paise,
    cob.opening_balance_date,
    COALESCE(s.total_sales_paise, 0) AS total_sales_paise,
    COALESCE(s.total_paid_at_sale_paise, 0) AS total_paid_at_sale_paise,
    COALESCE(s.total_outstanding_at_sale_paise, 0) AS total_sales_outstanding_paise,
    COALESCE(cp.total_later_paid_paise, 0) AS total_later_paid_paise,
    COALESCE(cob.opening_balance_paise, 0)
      + COALESCE(s.total_outstanding_at_sale_paise, 0)
      - COALESCE(cp.total_later_paid_paise, 0) AS net_balance_paise
  FROM customers c
  LEFT JOIN (
    SELECT customer_id,
           SUM(amount_paise) AS opening_balance_paise,
           MAX(opening_date) AS opening_balance_date
    FROM customer_opening_balances
    WHERE is_voided = 0
    GROUP BY customer_id
  ) cob ON cob.customer_id = c.id
  LEFT JOIN (
    SELECT customer_id,
           SUM(total_amount_paise) AS total_sales_paise,
           SUM(payment_received_paise) AS total_paid_at_sale_paise,
           SUM(outstanding_amount_paise) AS total_outstanding_at_sale_paise
    FROM sales
    WHERE is_voided = 0
    GROUP BY customer_id
  ) s ON s.customer_id = c.id
  LEFT JOIN (
    SELECT customer_id,
           SUM(amount_paise) AS total_later_paid_paise
    FROM customer_payments
    WHERE is_voided = 0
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
  MAX(net_balance_paise, 0) AS pending_amount_paise,
  MAX(-net_balance_paise, 0) AS advance_credit_paise,
  CASE
    WHEN net_balance_paise > 0 THEN 'PENDING'
    WHEN net_balance_paise < 0 THEN 'ADVANCE_CREDIT'
    ELSE 'SETTLED'
  END AS balance_status
FROM ledger;

CREATE VIEW IF NOT EXISTS v_trader_balances AS
WITH ledger AS (
  SELECT
    t.id AS trader_id,
    t.business_id,
    t.name,
    t.location,
    COALESCE(tob.opening_balance_paise, 0) AS opening_balance_paise,
    tob.opening_balance_date,
    COALESCE(p.total_purchases_paise, 0) AS total_purchases_paise,
    COALESCE(p.total_paid_at_purchase_paise, 0) AS total_paid_at_purchase_paise,
    COALESCE(p.total_outstanding_at_purchase_paise, 0) AS total_purchases_outstanding_paise,
    COALESCE(tp.total_later_paid_paise, 0) AS total_later_paid_paise,
    COALESCE(tob.opening_balance_paise, 0)
      + COALESCE(p.total_outstanding_at_purchase_paise, 0)
      - COALESCE(tp.total_later_paid_paise, 0) AS net_balance_paise
  FROM traders t
  LEFT JOIN (
    SELECT trader_id,
           SUM(amount_paise) AS opening_balance_paise,
           MAX(opening_date) AS opening_balance_date
    FROM trader_opening_balances
    WHERE is_voided = 0
    GROUP BY trader_id
  ) tob ON tob.trader_id = t.id
  LEFT JOIN (
    SELECT trader_id,
           SUM(total_amount_paise) AS total_purchases_paise,
           SUM(payment_made_paise) AS total_paid_at_purchase_paise,
           SUM(outstanding_amount_paise) AS total_outstanding_at_purchase_paise
    FROM purchases
    WHERE is_voided = 0
    GROUP BY trader_id
  ) p ON p.trader_id = t.id
  LEFT JOIN (
    SELECT trader_id,
           SUM(amount_paise) AS total_later_paid_paise
    FROM trader_payments
    WHERE is_voided = 0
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
  MAX(net_balance_paise, 0) AS pending_payable_paise,
  MAX(-net_balance_paise, 0) AS advance_paid_paise,
  CASE
    WHEN net_balance_paise > 0 THEN 'PAYABLE'
    WHEN net_balance_paise < 0 THEN 'ADVANCE_PAID'
    ELSE 'SETTLED'
  END AS balance_status
FROM ledger;
`;
