# Database Design — Egg Business Manager

## 1. Architecture Overview

The application uses a **dual-database offline-first architecture**:
1. **Cloud Authoritative Store:** **Supabase (PostgreSQL 15+)** shared across all authorized devices in a business, protected by **Row Level Security (RLS)**, tenant-safe composite foreign keys, immutability triggers, and serialized per-business sync RPCs.
2. **Local Edge Store:** **Expo SQLite** on each device storing an exact local mirror of business data plus `sync_outbox` and `sync_state`.

### Core Modeling Decisions

| Decision | Choice | Why It Prevents Financial Bugs |
| :--- | :--- | :--- |
| **Inventory Storage** | Integer `eggs` (`plates_count * 30 + loose_eggs_count`) | Exact integer math; zero fractional plate rounding errors. |
| **Money Storage** | Integer **paise** (`BIGINT` in Postgres, 64-bit `INTEGER` in SQLite; `₹1 = 100 paise`) | Eliminates IEEE-754 floating-point drift across JS/SQLite/Postgres. |
| **Opening Baselines** | Dedicated `customer_opening_balances`, `trader_opening_balances`, `stock_openings` tables | Keeps historical opening balances strictly separate from sales/purchases with opening dates and full void auditability. |
| **Balances & Stock** | **Derived via SQL views**, never mutable columns | Eliminates lost updates when multiple devices operate offline concurrently. |
| **Financial Edits** | **Append-only + Monotonic Soft-Void** (`is_voided: false -> true`) | Preserves original records, enforces mandatory void reason, and recalculates balances automatically across devices. |
| **Stock Movements** | Derived `v_stock_movements` view over openings, purchases, sales, and manual `stock_adjustments` | Guarantees stock movement audit history can never diverge from actual transactions. |
| **Idempotency** | Client-generated UUID v4 (`id` + `idempotency_key`) | Prevents duplicate transactions on double-taps, retries, and dropped connections. |
| **Sync Cursor** | Server-assigned monotonic `server_seq` (`BIGINT`) under per-business advisory lock | Eliminates phone clock skew and commit-order gaps during incremental pull. |
| **Dates** | Explicit `DATE` in `Asia/Kolkata` (`IST`) + UTC `occurred_at` (`TIMESTAMPTZ`) | Daily reports and opening dates never shift across midnight due to device timezone errors. |

---

## 2. Entity Relationship Diagram

```mermaid
erDiagram
    businesses ||--o{ business_members : has
    businesses ||--o{ devices : registers
    businesses ||--o{ stock_openings : initializes
    businesses ||--o{ stock_adjustments : adjusts
    businesses ||--o{ customers : serves
    businesses ||--o{ customer_opening_balances : sets_opening
    businesses ||--o{ traders : sources_from
    businesses ||--o{ trader_opening_balances : sets_opening
    businesses ||--o{ purchases : records
    businesses ||--o{ trader_payments : records
    businesses ||--o{ sales : records
    businesses ||--o{ customer_payments : records
    businesses ||--o{ audit_logs : logs

    devices ||--o{ stock_openings : originates
    devices ||--o{ stock_adjustments : originates
    devices ||--o{ customer_opening_balances : originates
    devices ||--o{ trader_opening_balances : originates
    devices ||--o{ purchases : originates
    devices ||--o{ trader_payments : originates
    devices ||--o{ sales : originates
    devices ||--o{ customer_payments : originates
    devices ||--o{ audit_logs : records

    customers ||--o{ customer_opening_balances : has_opening
    customers ||--o{ sales : buys
    customers ||--o{ customer_payments : pays

    traders ||--o{ trader_opening_balances : has_opening
    traders ||--o{ purchases : supplies
    traders ||--o{ trader_payments : receives
```

---

## 3. PostgreSQL Cloud Schema (Supabase)

> **Tenant Integrity Pattern:** Core parent tables (`customers`, `traders`, `devices`, `sales`, `purchases`) define `UNIQUE (business_id, id)` so child tables enforce **composite foreign keys** (`FOREIGN KEY (business_id, <parent>_id)`), making cross-business or cross-party linkage impossible at the database layer.

### 3.1 `businesses`
Shared tenant workspace representing the egg distribution business.

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` | Tenant identifier |
| `name` | `TEXT` | `NOT NULL CHECK (length(trim(name)) > 0)` | Business display name (English) |
| `name_ta` | `TEXT` | `NULL` | Optional Tamil display name for PDFs |
| `eggs_per_plate` | `SMALLINT` | `NOT NULL DEFAULT 30 CHECK (eggs_per_plate = 30)` | Hard business invariant |
| `currency_code` | `TEXT` | `NOT NULL DEFAULT 'INR' CHECK (currency_code = 'INR')` | Fixed INR |
| `timezone` | `TEXT` | `NOT NULL DEFAULT 'Asia/Kolkata'` | Business calendar timezone |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |

### 3.2 `business_members`
Links authenticated Supabase Email/Password users (`auth.users`) to the shared business account.

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` | |
| `business_id` | `UUID` | `NOT NULL REFERENCES businesses(id) ON DELETE CASCADE` | |
| `user_id` | `UUID` | `NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE` | |
| `role` | `TEXT` | `NOT NULL CHECK (role IN ('owner', 'staff'))` | Authorization level |
| `display_name` | `TEXT` | `NOT NULL CHECK (length(trim(display_name)) > 0)` | Shown in audit logs |
| `is_active` | `BOOLEAN` | `NOT NULL DEFAULT true` | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |

- **Unique Constraints:** `UNIQUE (business_id, user_id)`, `UNIQUE (business_id, id)`

### 3.3 `devices`
Tracks each authenticated physical phone operating under the business account. Multiple phones hold separate Supabase Auth sessions and separate `devices` rows.

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PRIMARY KEY` | Persistent device UUID generated in `expo-secure-store` |
| `business_id` | `UUID` | `NOT NULL REFERENCES businesses(id) ON DELETE CASCADE` | |
| `user_id` | `UUID` | `NOT NULL REFERENCES auth.users(id)` | Authenticated member using this device |
| `device_name` | `TEXT` | `NOT NULL CHECK (length(trim(device_name)) > 0)` | e.g., "Owner iPhone", "Van 1 Phone" |
| `platform` | `TEXT` | `NOT NULL CHECK (platform IN ('ios', 'android', 'other'))` | |
| `app_version` | `TEXT` | `NULL` | Helpful for sync diagnostics |
| `is_active` | `BOOLEAN` | `NOT NULL DEFAULT true` | Owner can revoke a lost/stolen device |
| `last_synced_seq` | `BIGINT` | `NOT NULL DEFAULT 0` | Diagnostic cursor |
| `last_seen_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | Updated on auth/sync |
| `revoked_at` | `TIMESTAMPTZ` | `NULL` | Set if revoked by owner |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |

- **Unique Constraint:** `UNIQUE (business_id, id)` (target for composite device FKs)
- **Device Foreign Key:** `FOREIGN KEY (business_id, user_id) REFERENCES business_members(business_id, user_id)`

### 3.4 `customers`
Master directory of retail shops, hotels, bakeries, and individual buyers. Opening balances are stored separately in `customer_opening_balances`.

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PRIMARY KEY` | Client UUID v4 |
| `business_id` | `UUID` | `NOT NULL REFERENCES businesses(id)` | |
| `name` | `TEXT` | `NOT NULL CHECK (length(trim(name)) > 0)` | Customer or shop name |
| `customer_type` | `TEXT` | `NOT NULL DEFAULT 'retail_shop' CHECK (customer_type IN ('retail_shop', 'hotel', 'bakery', 'individual', 'other'))` | Segment |
| `phone` | `TEXT` | `NULL` | Display phone |
| `phone_normalized` | `TEXT` | `NULL` | Digits-only phone for duplicate hints/search |
| `address` | `TEXT` | `NULL` | Optional town/area |
| `notes` | `TEXT` | `NULL` | |
| `is_active` | `BOOLEAN` | `NOT NULL DEFAULT true` | Soft-archive |
| `version` | `INTEGER` | `NOT NULL DEFAULT 1 CHECK (version >= 1)` | Master profile optimistic version |
| `idempotency_key` | `UUID` | `NOT NULL` | |
| `created_by` | `UUID` | `NOT NULL REFERENCES auth.users(id)` | |
| `device_id` | `UUID` | `NOT NULL` | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `server_seq` | `BIGINT` | `NOT NULL` | Sync pull cursor |

- **Foreign Keys & Indexes:**
  - `FOREIGN KEY (business_id, device_id) REFERENCES devices(business_id, id)`
  - `UNIQUE (business_id, id)`
  - `UNIQUE (business_id, idempotency_key)`
  - `CREATE INDEX idx_customers_sync ON customers(business_id, server_seq);`
  - `CREATE INDEX idx_customers_phone ON customers(business_id, phone_normalized) WHERE phone_normalized IS NOT NULL;`

### 3.5 `customer_opening_balances`
Dedicated opening balance record for a customer (Rule 1 & BR-11). **Never counted as a new sale.**

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PRIMARY KEY` | Client UUID v4 |
| `business_id` | `UUID` | `NOT NULL REFERENCES businesses(id)` | |
| `customer_id` | `UUID` | `NOT NULL` | |
| `opening_date` | `DATE` | `NOT NULL` | IST opening balance effective date |
| `amount_paise` | `BIGINT` | `NOT NULL CHECK (amount_paise <> 0)` | Signed: `> 0` customer owes business; `< 0` advance credit |
| `notes` | `TEXT` | `NULL` | e.g., "Carried forward from old register" |
| `idempotency_key` | `UUID` | `NOT NULL` | |
| `created_by` | `UUID` | `NOT NULL REFERENCES auth.users(id)` | |
| `device_id` | `UUID` | `NOT NULL` | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `is_voided` | `BOOLEAN` | `NOT NULL DEFAULT false` | Monotonic (`false -> true`) |
| `voided_at` | `TIMESTAMPTZ` | `NULL` | |
| `voided_by` | `UUID` | `NULL REFERENCES auth.users(id)` | |
| `voided_device_id` | `UUID` | `NULL` | |
| `void_reason` | `TEXT` | `NULL` | Mandatory when voided |
| `server_seq` | `BIGINT` | `NOT NULL` | |

- **Foreign Keys & Constraints:**
  - `FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id)`
  - `FOREIGN KEY (business_id, device_id) REFERENCES devices(business_id, id)`
  - `FOREIGN KEY (business_id, voided_device_id) REFERENCES devices(business_id, id)`
  - Standard void integrity `CHECK` (requires `voided_at`, `voided_by`, `voided_device_id`, and non-empty `void_reason` when `is_voided = true`).
  - `UNIQUE (business_id, idempotency_key)`
  - Partial unique index: `CREATE UNIQUE INDEX uq_customer_opening_one_active ON customer_opening_balances(business_id, customer_id) WHERE is_voided = false;`
  - `CREATE INDEX idx_cust_opening_sync ON customer_opening_balances(business_id, server_seq);`

### 3.6 `traders`
Master directory of wholesale egg traders in Namakkal. Opening balances are stored separately in `trader_opening_balances`.

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PRIMARY KEY` | Client UUID v4 |
| `business_id` | `UUID` | `NOT NULL REFERENCES businesses(id)` | |
| `name` | `TEXT` | `NOT NULL CHECK (length(trim(name)) > 0)` | Trader / agency name |
| `location` | `TEXT` | `NOT NULL DEFAULT 'Namakkal'` | Origin market |
| `phone` | `TEXT` | `NULL` | |
| `phone_normalized` | `TEXT` | `NULL` | |
| `notes` | `TEXT` | `NULL` | |
| `is_active` | `BOOLEAN` | `NOT NULL DEFAULT true` | |
| `version` | `INTEGER` | `NOT NULL DEFAULT 1 CHECK (version >= 1)` | |
| `idempotency_key` | `UUID` | `NOT NULL` | |
| `created_by` | `UUID` | `NOT NULL REFERENCES auth.users(id)` | |
| `device_id` | `UUID` | `NOT NULL` | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `server_seq` | `BIGINT` | `NOT NULL` | |

- **Foreign Keys & Indexes:**
  - `FOREIGN KEY (business_id, device_id) REFERENCES devices(business_id, id)`
  - `UNIQUE (business_id, id)`
  - `UNIQUE (business_id, idempotency_key)`
  - `CREATE INDEX idx_traders_sync ON traders(business_id, server_seq);`

### 3.7 `trader_opening_balances`
Dedicated opening balance record for a Namakkal trader (Rule 1 & BR-11). **Never counted as a new purchase.**

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PRIMARY KEY` | Client UUID v4 |
| `business_id` | `UUID` | `NOT NULL REFERENCES businesses(id)` | |
| `trader_id` | `UUID` | `NOT NULL` | |
| `opening_date` | `DATE` | `NOT NULL` | IST opening balance effective date |
| `amount_paise` | `BIGINT` | `NOT NULL CHECK (amount_paise <> 0)` | Signed: `> 0` business owes trader; `< 0` advance paid |
| `notes` | `TEXT` | `NULL` | |
| `idempotency_key` | `UUID` | `NOT NULL` | |
| `created_by` | `UUID` | `NOT NULL REFERENCES auth.users(id)` | |
| `device_id` | `UUID` | `NOT NULL` | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `is_voided` | `BOOLEAN` | `NOT NULL DEFAULT false` | |
| `voided_at` | `TIMESTAMPTZ` | `NULL` | |
| `voided_by` | `UUID` | `NULL REFERENCES auth.users(id)` | |
| `voided_device_id` | `UUID` | `NULL` | |
| `void_reason` | `TEXT` | `NULL` | Mandatory when voided |
| `server_seq` | `BIGINT` | `NOT NULL` | |

- **Foreign Keys & Constraints:**
  - `FOREIGN KEY (business_id, trader_id) REFERENCES traders(business_id, id)`
  - `FOREIGN KEY (business_id, device_id) REFERENCES devices(business_id, id)`
  - `FOREIGN KEY (business_id, voided_device_id) REFERENCES devices(business_id, id)`
  - Standard void integrity `CHECK`
  - `UNIQUE (business_id, idempotency_key)`
  - Partial unique index: `CREATE UNIQUE INDEX uq_trader_opening_one_active ON trader_opening_balances(business_id, trader_id) WHERE is_voided = false;`
  - `CREATE INDEX idx_trader_opening_sync ON trader_opening_balances(business_id, server_seq);`

### 3.8 `stock_openings`
Establishes the initial egg inventory baseline with an explicit opening date (BR-11).

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PRIMARY KEY` | Client UUID v4 |
| `business_id` | `UUID` | `NOT NULL REFERENCES businesses(id)` | |
| `plates_count` | `INTEGER` | `NOT NULL CHECK (plates_count >= 0)` | Canonical plates |
| `loose_eggs_count` | `SMALLINT` | `NOT NULL CHECK (loose_eggs_count >= 0 AND loose_eggs_count < 30)` | Canonical remainder |
| `opening_eggs` | `BIGINT` | `NOT NULL CHECK (opening_eggs >= 0 AND opening_eggs = (plates_count * 30) + loose_eggs_count)` | Initial egg count |
| `opening_date` | `DATE` | `NOT NULL` | IST opening date |
| `notes` | `TEXT` | `NULL` | |
| `idempotency_key` | `UUID` | `NOT NULL` | |
| `created_by` | `UUID` | `NOT NULL REFERENCES auth.users(id)` | |
| `device_id` | `UUID` | `NOT NULL` | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `is_voided` | `BOOLEAN` | `NOT NULL DEFAULT false` | |
| `voided_at` | `TIMESTAMPTZ` | `NULL` | |
| `voided_by` | `UUID` | `NULL REFERENCES auth.users(id)` | |
| `voided_device_id` | `UUID` | `NULL` | |
| `void_reason` | `TEXT` | `NULL` | Mandatory when voided |
| `server_seq` | `BIGINT` | `NOT NULL` | |

- **Foreign Keys & Constraints:**
  - `FOREIGN KEY (business_id, device_id) REFERENCES devices(business_id, id)`
  - `FOREIGN KEY (business_id, voided_device_id) REFERENCES devices(business_id, id)`
  - Standard void integrity `CHECK`
  - `UNIQUE (business_id, idempotency_key)`
  - Partial unique index: `CREATE UNIQUE INDEX uq_stock_openings_one_active ON stock_openings(business_id) WHERE is_voided = false;`

### 3.9 `stock_adjustments`
Manual stock adjustments (breakage, spoilage, count correction) with full quantity, mandatory reason, date, device, and void history (BR-10).

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PRIMARY KEY` | Client UUID v4 |
| `business_id` | `UUID` | `NOT NULL REFERENCES businesses(id)` | |
| `adjustment_date` | `DATE` | `NOT NULL` | IST calendar date |
| `occurred_at` | `TIMESTAMPTZ` | `NOT NULL` | Event timestamp |
| `adjustment_type` | `TEXT` | `NOT NULL CHECK (adjustment_type IN ('increase', 'decrease'))` | Direction |
| `plates_count` | `INTEGER` | `NOT NULL CHECK (plates_count >= 0)` | Magnitude in plates |
| `loose_eggs_count` | `SMALLINT` | `NOT NULL CHECK (loose_eggs_count >= 0 AND loose_eggs_count < 30)` | Magnitude in loose eggs |
| `total_eggs` | `INTEGER` | `NOT NULL CHECK (total_eggs > 0 AND total_eggs = (plates_count * 30) + loose_eggs_count)` | Positive magnitude |
| `signed_delta_eggs` | `INTEGER` | `NOT NULL` | Positive for increase, negative for decrease |
| `reason_category` | `TEXT` | `NOT NULL CHECK (reason_category IN ('breakage', 'spoilage', 'count_correction', 'other'))` | Structured category |
| `reason_notes` | `TEXT` | `NOT NULL CHECK (length(trim(reason_notes)) > 0)` | Mandatory explanation |
| `idempotency_key` | `UUID` | `NOT NULL` | |
| `created_by` | `UUID` | `NOT NULL REFERENCES auth.users(id)` | |
| `device_id` | `UUID` | `NOT NULL` | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `is_voided` | `BOOLEAN` | `NOT NULL DEFAULT false` | |
| `voided_at` | `TIMESTAMPTZ` | `NULL` | |
| `voided_by` | `UUID` | `NULL REFERENCES auth.users(id)` | |
| `voided_device_id` | `UUID` | `NULL` | |
| `void_reason` | `TEXT` | `NULL` | Mandatory when voided |
| `server_seq` | `BIGINT` | `NOT NULL` | |

- **Additional Constraints & Foreign Keys:**
  - `CHECK ((adjustment_type = 'increase' AND signed_delta_eggs = total_eggs) OR (adjustment_type = 'decrease' AND signed_delta_eggs = -total_eggs))`
  - `FOREIGN KEY (business_id, device_id) REFERENCES devices(business_id, id)`
  - `FOREIGN KEY (business_id, voided_device_id) REFERENCES devices(business_id, id)`
  - Standard void integrity `CHECK`
  - `UNIQUE (business_id, idempotency_key)`
  - `CREATE INDEX idx_stock_adj_sync ON stock_adjustments(business_id, server_seq);`
  - `CREATE INDEX idx_stock_adj_date ON stock_adjustments(business_id, adjustment_date DESC) WHERE is_voided = false;`

### 3.10 `purchases`
Wholesale egg purchases from Namakkal traders. Increases stock and updates trader payable.

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PRIMARY KEY` | Client UUID v4 |
| `business_id` | `UUID` | `NOT NULL REFERENCES businesses(id)` | |
| `trader_id` | `UUID` | `NOT NULL` | |
| `purchase_date` | `DATE` | `NOT NULL` | IST business date |
| `occurred_at` | `TIMESTAMPTZ` | `NOT NULL` | |
| `plates_count` | `INTEGER` | `NOT NULL CHECK (plates_count >= 0)` | Canonical plates |
| `loose_eggs_count` | `SMALLINT` | `NOT NULL CHECK (loose_eggs_count >= 0 AND loose_eggs_count < 30)` | Canonical loose eggs |
| `total_eggs` | `INTEGER` | `NOT NULL CHECK (total_eggs > 0 AND total_eggs = (plates_count * 30) + loose_eggs_count)` | Stock intake |
| `total_amount_paise` | `BIGINT` | `NOT NULL CHECK (total_amount_paise > 0)` | Entered manually (BR-08) |
| `payment_made_paise` | `BIGINT` | `NOT NULL DEFAULT 0 CHECK (payment_made_paise >= 0 AND payment_made_paise <= total_amount_paise)` | Paid at purchase |
| `outstanding_amount_paise` | `BIGINT` | `NOT NULL CHECK (outstanding_amount_paise >= 0 AND outstanding_amount_paise = total_amount_paise - payment_made_paise)` | Unpaid payable from this purchase |
| `payment_method` | `TEXT` | `NOT NULL DEFAULT 'none' CHECK (payment_method IN ('none', 'cash', 'upi', 'bank_transfer', 'cheque'))` | |
| `notes` | `TEXT` | `NULL` | Vehicle / load note |
| `idempotency_key` | `UUID` | `NOT NULL` | |
| `created_by` | `UUID` | `NOT NULL REFERENCES auth.users(id)` | |
| `device_id` | `UUID` | `NOT NULL` | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `is_voided` | `BOOLEAN` | `NOT NULL DEFAULT false` | |
| `voided_at` | `TIMESTAMPTZ` | `NULL` | |
| `voided_by` | `UUID` | `NULL REFERENCES auth.users(id)` | |
| `voided_device_id` | `UUID` | `NULL` | |
| `void_reason` | `TEXT` | `NULL` | Mandatory when voided |
| `server_seq` | `BIGINT` | `NOT NULL` | |

- **Additional Constraints & Foreign Keys:**
  - `FOREIGN KEY (business_id, trader_id) REFERENCES traders(business_id, id)`
  - `FOREIGN KEY (business_id, device_id) REFERENCES devices(business_id, id)`
  - `FOREIGN KEY (business_id, voided_device_id) REFERENCES devices(business_id, id)`
  - `UNIQUE (business_id, id)`
  - `CHECK ((payment_made_paise = 0 AND payment_method = 'none') OR (payment_made_paise > 0 AND payment_method <> 'none'))`
  - Standard void integrity `CHECK`
  - `UNIQUE (business_id, idempotency_key)`
  - `CREATE INDEX idx_purchases_sync ON purchases(business_id, server_seq);`
  - `CREATE INDEX idx_purchases_trader_date ON purchases(business_id, trader_id, purchase_date DESC) WHERE is_voided = false;`

### 3.11 `trader_payments`
Subsequent/standalone account-level payments made to Namakkal traders. Reduces the trader's overall payable balance (or creates explicit advance paid on overpayment) without linking to individual purchases, preserving all purchase and payment histories.

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PRIMARY KEY` | Client UUID v4 |
| `business_id` | `UUID` | `NOT NULL REFERENCES businesses(id)` | |
| `trader_id` | `UUID` | `NOT NULL` | |
| `payment_date` | `DATE` | `NOT NULL` | IST business date |
| `occurred_at` | `TIMESTAMPTZ` | `NOT NULL` | |
| `amount_paise` | `BIGINT` | `NOT NULL CHECK (amount_paise > 0)` | Payment amount |
| `payment_method` | `TEXT` | `NOT NULL CHECK (payment_method IN ('cash', 'upi', 'bank_transfer', 'cheque'))` | |
| `reference_no` | `TEXT` | `NULL` | UPI ref / UTR / cheque |
| `notes` | `TEXT` | `NULL` | |
| `idempotency_key` | `UUID` | `NOT NULL` | |
| `created_by` | `UUID` | `NOT NULL REFERENCES auth.users(id)` | |
| `device_id` | `UUID` | `NOT NULL` | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `is_voided` | `BOOLEAN` | `NOT NULL DEFAULT false` | |
| `voided_at` | `TIMESTAMPTZ` | `NULL` | |
| `voided_by` | `UUID` | `NULL REFERENCES auth.users(id)` | |
| `voided_device_id` | `UUID` | `NULL` | |
| `void_reason` | `TEXT` | `NULL` | Mandatory when voided |
| `server_seq` | `BIGINT` | `NOT NULL` | |

- **Foreign Keys & Indexes:**
  - `FOREIGN KEY (business_id, trader_id) REFERENCES traders(business_id, id)`
  - `FOREIGN KEY (business_id, device_id) REFERENCES devices(business_id, id)`
  - `FOREIGN KEY (business_id, voided_device_id) REFERENCES devices(business_id, id)`
  - Standard void integrity `CHECK`
  - `UNIQUE (business_id, idempotency_key)`
  - `CREATE INDEX idx_trader_payments_sync ON trader_payments(business_id, server_seq);`
  - `CREATE INDEX idx_trader_payments_trader_date ON trader_payments(business_id, trader_id, payment_date DESC) WHERE is_voided = false;`

### 3.12 `sales`
Sales transactions to customers. Explicitly stores individual eggs, plates, loose eggs, manual price per egg, total amount, payment received, and outstanding amount (BR-02 to BR-05).

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PRIMARY KEY` | Client UUID v4 |
| `business_id` | `UUID` | `NOT NULL REFERENCES businesses(id)` | |
| `customer_id` | `UUID` | `NOT NULL` | |
| `sale_date` | `DATE` | `NOT NULL` | IST business date for Daily PDF |
| `occurred_at` | `TIMESTAMPTZ` | `NOT NULL` | Event timestamp |
| `plates_count` | `INTEGER` | `NOT NULL CHECK (plates_count >= 0)` | Quantity in full plates |
| `loose_eggs_count` | `SMALLINT` | `NOT NULL CHECK (loose_eggs_count >= 0 AND loose_eggs_count < 30)` | Quantity in loose eggs |
| `total_eggs` | `INTEGER` | `NOT NULL CHECK (total_eggs > 0 AND total_eggs = (plates_count * 30) + loose_eggs_count)` | Quantity in individual eggs |
| `unit_price_paise` | `BIGINT` | `NOT NULL CHECK (unit_price_paise > 0)` | Manual per-egg selling price |
| `total_amount_paise` | `BIGINT` | `NOT NULL CHECK (total_amount_paise = total_eggs * unit_price_paise)` | Exact computed total |
| `payment_received_paise` | `BIGINT` | `NOT NULL DEFAULT 0 CHECK (payment_received_paise >= 0 AND payment_received_paise <= total_amount_paise)` | Payment received at sale |
| `outstanding_amount_paise` | `BIGINT` | `NOT NULL CHECK (outstanding_amount_paise >= 0 AND outstanding_amount_paise = total_amount_paise - payment_received_paise)` | Credit/unpaid balance from this sale |
| `payment_method` | `TEXT` | `NOT NULL DEFAULT 'none' CHECK (payment_method IN ('none', 'cash', 'upi', 'bank_transfer', 'cheque'))` | |
| `notes` | `TEXT` | `NULL` | |
| `idempotency_key` | `UUID` | `NOT NULL` | |
| `created_by` | `UUID` | `NOT NULL REFERENCES auth.users(id)` | |
| `device_id` | `UUID` | `NOT NULL` | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `is_voided` | `BOOLEAN` | `NOT NULL DEFAULT false` | |
| `voided_at` | `TIMESTAMPTZ` | `NULL` | |
| `voided_by` | `UUID` | `NULL REFERENCES auth.users(id)` | |
| `voided_device_id` | `UUID` | `NULL` | |
| `void_reason` | `TEXT` | `NULL` | Mandatory when voided |
| `server_seq` | `BIGINT` | `NOT NULL` | |

- **Foreign Keys & Indexes:**
  - `FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id)`
  - `FOREIGN KEY (business_id, device_id) REFERENCES devices(business_id, id)`
  - `FOREIGN KEY (business_id, voided_device_id) REFERENCES devices(business_id, id)`
  - `UNIQUE (business_id, id)`
  - `CHECK ((payment_received_paise = 0 AND payment_method = 'none') OR (payment_received_paise > 0 AND payment_method <> 'none'))`
  - Standard void integrity `CHECK`
  - `UNIQUE (business_id, idempotency_key)`
  - `CREATE INDEX idx_sales_sync ON sales(business_id, server_seq);`
  - `CREATE INDEX idx_sales_daily ON sales(business_id, sale_date DESC, occurred_at DESC) WHERE is_voided = false;`
  - `CREATE INDEX idx_sales_customer ON sales(business_id, customer_id, sale_date DESC) WHERE is_voided = false;`

### 3.13 `customer_payments`
Subsequent/standalone account-level payments received from customers (Option 2). Reduces the customer's overall outstanding balance (or records explicit customer advance credit on overpayment) without linking to individual sales, preserving all sale and payment histories.

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PRIMARY KEY` | Client UUID v4 |
| `business_id` | `UUID` | `NOT NULL REFERENCES businesses(id)` | |
| `customer_id` | `UUID` | `NOT NULL` | |
| `payment_date` | `DATE` | `NOT NULL` | IST business date |
| `occurred_at` | `TIMESTAMPTZ` | `NOT NULL` | |
| `amount_paise` | `BIGINT` | `NOT NULL CHECK (amount_paise > 0)` | Amount received |
| `payment_method` | `TEXT` | `NOT NULL CHECK (payment_method IN ('cash', 'upi', 'bank_transfer', 'cheque'))` | |
| `reference_no` | `TEXT` | `NULL` | UPI ref / cheque / bank ref |
| `notes` | `TEXT` | `NULL` | |
| `idempotency_key` | `UUID` | `NOT NULL` | |
| `created_by` | `UUID` | `NOT NULL REFERENCES auth.users(id)` | |
| `device_id` | `UUID` | `NOT NULL` | |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | |
| `is_voided` | `BOOLEAN` | `NOT NULL DEFAULT false` | |
| `voided_at` | `TIMESTAMPTZ` | `NULL` | |
| `voided_by` | `UUID` | `NULL REFERENCES auth.users(id)` | |
| `voided_device_id` | `UUID` | `NULL` | |
| `void_reason` | `TEXT` | `NULL` | Mandatory when voided |
| `server_seq` | `BIGINT` | `NOT NULL` | |

- **Foreign Keys & Indexes:**
  - `FOREIGN KEY (business_id, customer_id) REFERENCES customers(business_id, id)`
  - `FOREIGN KEY (business_id, device_id) REFERENCES devices(business_id, id)`
  - `FOREIGN KEY (business_id, voided_device_id) REFERENCES devices(business_id, id)`
  - Standard void integrity `CHECK`
  - `UNIQUE (business_id, idempotency_key)`
  - `CREATE INDEX idx_customer_payments_sync ON customer_payments(business_id, server_seq);`
  - `CREATE INDEX idx_customer_payments_cust_date ON customer_payments(business_id, customer_id, payment_date DESC) WHERE is_voided = false;`

### 3.14 `audit_logs`
Immutable append-only audit trail covering transaction creation, voiding, synchronization events, and device activity (BR-13).

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PRIMARY KEY DEFAULT gen_random_uuid()` | |
| `business_id` | `UUID` | `NOT NULL REFERENCES businesses(id)` | |
| `actor_user_id` | `UUID` | `NULL REFERENCES auth.users(id)` | Authenticated user |
| `device_id` | `UUID` | `NULL` | Originating phone |
| `category` | `TEXT` | `NOT NULL CHECK (category IN ('transaction', 'void', 'sync', 'device', 'master_data'))` | Event domain |
| `action` | `TEXT` | `NOT NULL` | e.g., `'SALE_CREATED'`, `'SALE_VOIDED'`, `'SYNC_COMPLETED'`, `'DEVICE_SIGNED_IN'`, `'DEVICE_REVOKED'` |
| `entity_type` | `TEXT` | `NULL` | Target table name |
| `entity_id` | `UUID` | `NULL` | Target record ID |
| `details` | `JSONB` | `NOT NULL DEFAULT '{}'::jsonb` | Structured summary (amounts, egg counts, void reason, sync counts) |
| `occurred_at` | `TIMESTAMPTZ` | `NOT NULL` | When event happened on device/server |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | Cloud persistence timestamp |
| `server_seq` | `BIGINT` | `NOT NULL` | Pulled down to devices for audit viewing |

- **Foreign Keys & Indexes:**
  - `FOREIGN KEY (business_id, device_id) REFERENCES devices(business_id, id)`
  - `CREATE INDEX idx_audit_logs_sync ON audit_logs(business_id, server_seq);`
  - `CREATE INDEX idx_audit_logs_recent ON audit_logs(business_id, occurred_at DESC);`
  - `CREATE INDEX idx_audit_logs_entity ON audit_logs(business_id, entity_type, entity_id) WHERE entity_id IS NOT NULL;`

### 3.15 `business_sync_counters`
Internal PostgreSQL counter table ensuring strictly monotonic, gap-free-per-commit `server_seq` assignment per business.

| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `business_id` | `UUID` | `PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE` | |
| `last_seq` | `BIGINT` | `NOT NULL DEFAULT 0` | Incremented inside advisory lock |

---

## 4. Derived Views (PostgreSQL & SQLite Parity)

Both PostgreSQL and Expo SQLite implement identical derived views so stock, stock movements, and balances recalculate automatically whenever transactions or voids occur.

### 4.1 Remaining Stock (`v_current_stock`)
```sql
SELECT
  b.id AS business_id,
  COALESCE((SELECT so.opening_eggs FROM stock_openings so WHERE so.business_id = b.id AND so.is_voided = false LIMIT 1), 0)
  + COALESCE((SELECT SUM(p.total_eggs) FROM purchases p WHERE p.business_id = b.id AND p.is_voided = false), 0)
  - COALESCE((SELECT SUM(s.total_eggs) FROM sales s WHERE s.business_id = b.id AND s.is_voided = false), 0)
  + COALESCE((SELECT SUM(sa.signed_delta_eggs) FROM stock_adjustments sa WHERE sa.business_id = b.id AND sa.is_voided = false), 0)
  AS remaining_eggs
FROM businesses b;
```

### 4.2 Stock Movements History (`v_stock_movements`)
Unified chronological view of every stock-affecting event without duplicating mutable stock rows:
```sql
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
```

### 4.3 Customer Balances (`v_customer_balances`)
Opening balances, sales, and customer payments are **each aggregated independently by `customer_id`** before being joined to `customers`, eliminating SQL join fan-out that could multiply financial totals. Opening balances are never mixed into `total_sales_paise` (sign convention: positive = customer owes the business, negative = customer advance credit). Overpayments produce explicit `advance_credit_paise` (`pending_amount_paise = 0`) so excess amounts are never lost or silently netted against other customers. Offline payment split previews are provisional; after sync, the authoritative balance is computed from all deduplicated, preserved records *(Note: SQLite view uses `MAX(expr, 0)` where PostgreSQL uses `GREATEST(expr, 0)`)*:
```sql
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
    WHERE is_voided = false
    GROUP BY customer_id
  ) cob ON cob.customer_id = c.id
  LEFT JOIN (
    SELECT customer_id,
           SUM(total_amount_paise) AS total_sales_paise,
           SUM(payment_received_paise) AS total_paid_at_sale_paise,
           SUM(outstanding_amount_paise) AS total_outstanding_at_sale_paise
    FROM sales
    WHERE is_voided = false
    GROUP BY customer_id
  ) s ON s.customer_id = c.id
  LEFT JOIN (
    SELECT customer_id,
           SUM(amount_paise) AS total_later_paid_paise
    FROM customer_payments
    WHERE is_voided = false
    GROUP BY customer_id
  ) cp ON cp.customer_id = c.id
)
SELECT
  *,
  GREATEST(net_balance_paise, 0) AS pending_amount_paise,
  GREATEST(-net_balance_paise, 0) AS advance_credit_paise,
  CASE
    WHEN net_balance_paise > 0 THEN 'PENDING'
    WHEN net_balance_paise < 0 THEN 'ADVANCE_CREDIT'
    ELSE 'SETTLED'
  END AS balance_status
FROM ledger;
```

### 4.4 Trader Balances (`v_trader_balances`)
Opening balances, purchases, and trader payments are **each aggregated independently by `trader_id`** before being joined to `traders` to prevent SQL join fan-out. Opening balances are never mixed into `total_purchases_paise` (sign convention: positive = business owes trader, negative = advance paid to trader). Overpayments to traders produce explicit `advance_paid_paise` (`pending_payable_paise = 0`) *(SQLite uses `MAX(expr, 0)`)*:
```sql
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
    WHERE is_voided = false
    GROUP BY trader_id
  ) tob ON tob.trader_id = t.id
  LEFT JOIN (
    SELECT trader_id,
           SUM(total_amount_paise) AS total_purchases_paise,
           SUM(payment_made_paise) AS total_paid_at_purchase_paise,
           SUM(outstanding_amount_paise) AS total_outstanding_at_purchase_paise
    FROM purchases
    WHERE is_voided = false
    GROUP BY trader_id
  ) p ON p.trader_id = t.id
  LEFT JOIN (
    SELECT trader_id,
           SUM(amount_paise) AS total_later_paid_paise
    FROM trader_payments
    WHERE is_voided = false
    GROUP BY trader_id
  ) tp ON tp.trader_id = t.id
)
SELECT
  *,
  GREATEST(net_balance_paise, 0) AS pending_payable_paise,
  GREATEST(-net_balance_paise, 0) AS advance_paid_paise,
  CASE
    WHEN net_balance_paise > 0 THEN 'PAYABLE'
    WHEN net_balance_paise < 0 THEN 'ADVANCE_PAID'
    ELSE 'SETTLED'
  END AS balance_status
FROM ledger;
```

---

## 5. Local Expo SQLite Schema Extensions

Each device mirrors all domain tables above (using `TEXT` for UUIDs/ISO dates/timestamps/JSON and `INTEGER` for all egg counts, paise amounts, booleans `0|1`, and `server_seq`, with `PRAGMA foreign_keys = ON` and `PRAGMA journal_mode = WAL`) plus two local sync-control tables:

### 5.1 `sync_outbox` (Local-Only)
| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `local_seq` | `INTEGER` | `PRIMARY KEY AUTOINCREMENT` | Strict FIFO causal ordering |
| `op_id` | `TEXT` | `NOT NULL UNIQUE` | UUID v4 per queued mutation |
| `entity_type` | `TEXT` | `NOT NULL` | `'customer' \| 'customer_opening_balance' \| 'trader' \| 'trader_opening_balance' \| 'stock_opening' \| 'stock_adjustment' \| 'purchase' \| 'trader_payment' \| 'sale' \| 'customer_payment' \| 'audit_event'` |
| `entity_id` | `TEXT` | `NOT NULL` | Target record UUID |
| `op_type` | `TEXT` | `NOT NULL` | `'CREATE' \| 'UPDATE_MASTER' \| 'VOID' \| 'LOG_EVENT'` |
| `payload_json` | `TEXT` | `NOT NULL` | Exact canonical snapshot at commit time |
| `status` | `TEXT` | `NOT NULL DEFAULT 'PENDING'` | `'PENDING' \| 'IN_FLIGHT' \| 'FAILED_RETRYABLE' \| 'DEAD_LETTER'` |
| `retry_count` | `INTEGER` | `NOT NULL DEFAULT 0` | Exponential backoff counter |
| `next_retry_at` | `TEXT` | `NULL` | ISO UTC timestamp |
| `last_error` | `TEXT` | `NULL` | Diagnostic error text |
| `created_at` | `TEXT` | `NOT NULL` | ISO UTC timestamp |

### 5.2 `sync_state` (Local-Only)
| Column | Type | Constraints | Notes |
| :--- | :--- | :--- | :--- |
| `key` | `TEXT` | `PRIMARY KEY` | `'last_server_seq'`, `'last_synced_at'`, `'active_business_id'`, `'device_id'` |
| `value` | `TEXT` | `NOT NULL` | |

---

## 6. Cloud Security, Immutability & Sync RPC Design

1. **Supabase Auth & Multi-Device Session Isolation:**
   - Users authenticate with **Email/Password** (`signInWithPassword`) and recover forgotten passwords via email reset deep link (`resetPasswordForEmail` -> `updateUser`).
   - Session tokens persist in encrypted device storage (`expo-secure-store`).
   - Each phone registers a distinct `devices` row (`register_device` RPC) and records `DEVICE_SIGNED_IN` / `DEVICE_REGISTERED` in `audit_logs`.
   - Signing out on one device invokes `supabase.auth.signOut({ scope: 'local' })` so other active phones remain authenticated.

2. **Row Level Security (RLS) & Immutability Triggers:**
   - RLS enabled on **every** cloud table; `SELECT` requires an active `business_members` row for `auth.uid()`.
   - Direct table `DELETE` is **revoked/denied** on all business, ledger, opening, adjustment, and audit tables.
   - `BEFORE UPDATE` triggers on `stock_openings`, `stock_adjustments`, `customer_opening_balances`, `trader_opening_balances`, `purchases`, `trader_payments`, `sales`, and `customer_payments` reject any modification to amounts, quantities, dates, or parties; only `OLD.is_voided = false -> NEW.is_voided = true` (with `void_reason`, `voided_at`, `voided_by`, `voided_device_id`) is permitted.
   - `audit_logs` rejects all `UPDATE` and `DELETE` operations unconditionally.

3. **Ordered, Auditable Sync RPCs:**
   - `sync_push_operations(p_business_id, p_device_id, p_ops jsonb)`:
     1. Verifies `auth.uid()` is an active member of `p_business_id` and `p_device_id` is an active (`is_active = true`) registered device for `p_business_id`.
     2. Acquires `PERFORM pg_advisory_xact_lock(hashtextextended(p_business_id::text, 0));`.
     3. Processes each queued operation in client FIFO order:
        - Deduplicates via `(business_id, idempotency_key)` (`ALREADY_APPLIED`) and monotonic `is_voided` convergence.
        - Increments `business_sync_counters.last_seq` for each newly applied write and **automatically inserts a corresponding row into `audit_logs`** (`transaction`, `void`, or `master_data`).
        - Logs sync completion (`SYNC_PUSH_COMPLETED`) and updates `devices.last_synced_seq` and `devices.last_seen_at`.
   - `sync_pull_changes(p_business_id, p_device_id, p_after_seq, p_limit)`:
     - Returns all changes across domain tables and `audit_logs` with `server_seq > p_after_seq` ordered by `server_seq ASC`, plus `latest_seq`.
