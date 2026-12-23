# Business Requirements — Egg Business Manager

## 1. Document Purpose & Business Context

**Egg Business Manager** is a commercial financial record-keeping mobile application designed for an egg distribution business operating in Tamil Nadu, India.

- **Procurement:** The business purchases eggs in bulk from multiple wholesale traders in **Namakkal**.
- **Distribution:** The business sells eggs to **retail shops**, **hotels**, **bakeries**, and **individual customers**.
- **Operational Reality:** Sales, stock movements, and collections frequently happen on the road across multiple phones (owner and staff) sharing the same business account, often in areas with intermittent mobile data. Financial records must be exact, auditable, and resistant to network failures or concurrent multi-device updates.

---

## 2. Core Data & Financial Standards

| Standard | Specification | Rationale |
| :--- | :--- | :--- |
| **Inventory Unit** | Stored strictly as integer `eggs`. `1 plate = 30 eggs`. | Eliminates fractional plate rounding drift (`5/30` plates). |
| **Display Format** | Normalized `X Plates + Y Eggs` (`floor(eggs / 30)` and `eggs % 30`). | Matches real-world egg trade terminology while keeping math exact. |
| **Currency** | Indian Rupee (`INR`, `₹`), stored strictly as integer **paise** (`1 ₹ = 100 paise`). | Prevents IEEE-754 floating-point drift in SQLite and JavaScript. |
| **Business Timezone** | `Asia/Kolkata` (`IST`, `UTC+05:30`). | Ensures daily sales reports and stock logs group by Tamil Nadu calendar day, not UTC. |
| **Auditability** | Financial records are immutable once created; corrections require **Void (with mandatory reason) + Re-entry**, never silent editing or deletion. | Preserves trustworthy cash, credit, and stock audit trails across phones. |

---

## 3. Detailed Business Rules

### BR-01: Plate-to-Egg Conversion
- **Rule:** One plate contains **exactly 30 eggs**.
- **System Behavior:**
  - `eggs_per_plate = 30` is a system-wide invariant enforced in both client validation and database check constraints.
  - Given `plates` and `loose_eggs`, `total_eggs = (plates * 30) + loose_eggs`.
  - When `loose_eggs >= 30` is entered by a user, the system normalizes it for display and storage (`normalized_plates = plates + floor(loose_eggs / 30)`, `normalized_loose = loose_eggs % 30`) while preserving the exact `total_eggs`.

### BR-02: Full Plates and Individual Egg Sales
- **Rule:** Customers can buy full plates, individual eggs, or a combination of both.
- **System Behavior:**
  - Every sale record explicitly stores:
    - Quantity in full **plates** (`plates_count >= 0`)
    - Quantity in **loose eggs** (`0 <= loose_eggs_count < 30`)
    - Quantity in **total individual eggs** (`total_eggs > 0`, equal to `plates_count * 30 + loose_eggs_count`)
  - Examples: `10 plates + 0 eggs = 300 eggs`; `0 plates + 12 eggs = 12 eggs`; `2 plates + 15 eggs = 75 eggs`.

### BR-03: Manual Per-Egg Selling Price on Every Sale
- **Rule:** Selling price per egg is entered manually for every sale.
- **System Behavior:**
  - `unit_price_paise` (`> 0`) must be explicitly entered by the user for every sale transaction; there is no automatic global daily price override.
  - `total_amount_paise = total_eggs * unit_price_paise` is calculated deterministically and stored on the sale record.
  - The app may display the customer's previous sale rate as a non-binding visual hint for reference, but the user must explicitly enter/confirm the unit price for the current sale.

### BR-04: Customer-Specific Pricing
- **Rule:** Different customers can have different prices (even on the same day or for the same quantity).
- **System Behavior:**
  - Pricing is stored per `sale` record (`unit_price_paise`), not locked on the `customer` master record.
  - Selling to a hotel at `₹5.40/egg`, a bakery at `₹5.55/egg`, and a walk-in individual at `₹6.00/egg` on the same day is natively supported.

### BR-05: Full Payment, Partial Payment, and Credit Sales
- **Rule:** Every sale supports full payment, partial payment, or full credit, and explicitly records payment received and outstanding amount at the time of sale.
- **System Behavior:**
  - Every `sale` permanently records:
    - `total_amount_paise` (`total_eggs * unit_price_paise`)
    - `payment_received_paise` (`0 <= payment_received_paise <= total_amount_paise`)
    - `outstanding_amount_paise` (`total_amount_paise - payment_received_paise`)
    - `payment_method` (`cash`, `upi`, `bank_transfer`, `cheque`, or `none` when `payment_received_paise = 0`)
  - Derived sale payment status (point-in-sale snapshot):
    - **Paid (`PAID`):** `payment_received_paise == total_amount_paise` (`outstanding_amount_paise == 0`)
    - **Partial (`PARTIAL`):** `0 < payment_received_paise < total_amount_paise`
    - **Credit (`CREDIT`):** `payment_received_paise == 0` (`outstanding_amount_paise == total_amount_paise`)
  - Individual sale records are preserved permanently for history, daily reports, and auditing—they are never mutated by subsequent lump-sum payments.

### BR-06: Subsequent Customer Payments & Overpayment Handling (Option 2 — Account-Level Allocation)
- **Rule:** Customer payments reduce the customer's overall outstanding balance without linking to individual sales, and overpayments are tracked explicitly as customer credit/advance.
- **System Behavior:**
  - **No Sale Linking Required:** Subsequent payments are strictly account-level (`customer_payments` has no `sale_id` link). Users simply select the customer and enter the amount received.
  - Recording a later customer payment creates an immutable `customer_payments` record (`amount_paise > 0`, `payment_method`, `payment_date` IST, optional `reference_no`, and `notes`), preserved intact for payment history and auditing.
  - **Account Balance Calculation** (excluding voided entries):
    ```text
    net_balance_paise =
        COALESCE(active customer_opening_balances.amount_paise, 0)
      + SUM(sales.outstanding_amount_paise)
      - SUM(customer_payments.amount_paise)
    ```
    where `sales.outstanding_amount_paise = sales.total_amount_paise - sales.payment_received_paise`.
  - **Pending Amount vs. Customer Advance / Credit:**
    - If `net_balance_paise > 0`: **Pending Amount** = `net_balance_paise`, **Customer Advance Credit** = `0` (`PENDING`).
    - If `net_balance_paise == 0`: **Pending Amount** = `0`, **Customer Advance Credit** = `0` (`SETTLED`).
    - If `net_balance_paise < 0` (e.g., customer overpays or carries a negative opening balance): **Pending Amount** = `0`, **Customer Advance Credit** = `ABS(net_balance_paise)` (`ADVANCE_CREDIT`).
  - **Explicit Overpayment & Provisional Offline Preview Handling:** Payments exceeding the current pending balance are never rejected or truncated. While offline, any payment split preview shown in the UI (e.g., `"Provisional: ₹4,850 settles pending balance; ₹150 recorded as Customer Advance Credit"`) is **provisional** based on locally cached device data. After synchronization, the server computes the **authoritative balance** across all synced devices, prevents duplicate payment processing via `idempotency_key`, and preserves every individual payment record intact. Future credit or partial sales automatically draw down advance credit through the account ledger formula.
  - **No Cross-Customer Netting:** Business-wide **Total Customer Pending** sums `MAX(net_balance_paise, 0)` across customers; total advances held (`MAX(-net_balance_paise, 0)`) are displayed separately so advances never mask another customer's receivable.

### BR-07: Multiple Namakkal Wholesale Traders
- **Rule:** Support purchasing eggs from multiple wholesale traders in Namakkal.
- **System Behavior:**
  - Maintain a `traders` registry supporting multiple independent Namakkal suppliers (name, phone, location defaulting to `Namakkal`, active status).
  - Every purchase transaction must reference a specific `trader_id`.

### BR-08: Manual Trader Purchase Amount Entry
- **Rule:** Trader purchase amount is entered manually.
- **System Behavior:**
  - Purchase entry records `trader_id`, `plates_count`, `loose_eggs_count`, `total_eggs` (`> 0`), and `total_amount_paise` (`> 0`) entered manually by the user (since wholesale bills may reflect batch rates, transport adjustments, or negotiated lump totals rather than a fixed unit rate).
  - The app may display the implied effective rate per egg (`total_amount_paise / total_eggs`) as read-only informational text.

### BR-09: Trader Payments, Outstanding Payables & Overpayment Handling
- **Rule:** Track trader payments and outstanding payables using the same account-level ledger model while preserving individual purchase and payment histories.
- **System Behavior:**
  - At purchase time, the purchase record permanently captures `payment_made_paise` (`0 <= payment_made_paise <= total_amount_paise`), `outstanding_amount_paise` (`total_amount_paise - payment_made_paise`), and `payment_method`.
  - Subsequent payments to a trader are recorded as immutable, account-level `trader_payments` entries (`amount_paise > 0`, `payment_method`, `payment_date` IST, optional `reference_no`, and `notes`—no individual `purchase_id` linking required).
  - Trader account balance formula (excluding voided entries):
    ```text
    net_balance_paise =
        COALESCE(active trader_opening_balances.amount_paise, 0)
      + SUM(purchases.outstanding_amount_paise)
      - SUM(trader_payments.amount_paise)
    ```
  - **Pending Payable vs. Advance Paid to Trader:**
    - If `net_balance_paise > 0`: **Pending Payable** = `net_balance_paise`, **Advance Paid** = `0` (`PAYABLE`).
    - If `net_balance_paise == 0`: **Pending Payable** = `0`, **Advance Paid** = `0` (`SETTLED`).
    - If `net_balance_paise < 0`: **Pending Payable** = `0`, **Advance Paid to Trader** = `ABS(net_balance_paise)` (`ADVANCE_PAID`).
  - Overpayments/advances sent to Namakkal traders are preserved explicitly as `Advance Paid` and automatically offset subsequent credit purchases from that trader, without netting against payables owed to other traders. Offline payment split previews are provisional until synchronized; post-sync server calculation determines the authoritative trader balance while deduplicating via `idempotency_key` and preserving every payment record.

### BR-10: Automatic Remaining Stock & Manual Stock Adjustments
- **Rule:** Automatically calculate remaining egg stock while supporting auditable manual stock adjustments.
- **System Behavior:**
  - Remaining stock is always computed from active (non-voided) ledger records across four sources:
    ```text
    remaining_stock_eggs =
        COALESCE(active stock_openings.opening_eggs, 0)
      + SUM(purchases.total_eggs)
      - SUM(sales.total_eggs)
      + SUM(stock_adjustments.signed_delta_eggs)
    ```
  - **Manual Stock Adjustments (`stock_adjustments`):**
    - Supports recording physical inventory variances such as breakage/cracked eggs, spoilage, or manual physical count reconciliation (`increase` or `decrease`).
    - Every adjustment requires quantity (in plates, loose eggs, and total eggs `> 0`), direction (`increase` / `decrease`), reason category (`breakage`, `spoilage`, `count_correction`, `other`), mandatory written reason, adjustment date (`IST`), originating `device_id`, and user attribution (`created_by`).
    - Adjustments are immutable once created and can only be corrected by voiding with a mandatory reason and re-entering.
  - **Stock Movement History:** All stock-affecting entries (`stock_openings`, `purchases`, `sales`, `stock_adjustments`) combine into a chronological stock movement audit view.
  - **Offline Concurrency Policy:** Because two offline phones can sell concurrently against cached stock before syncing, cloud synchronization must **never discard or reject a completed physical sale** if total synced stock dips below zero. Instead, the system displays a clear **Negative Stock Alert** until the missing purchase or stock adjustment syncs/is recorded.

### BR-11: Dedicated Opening Stock & Existing Customer/Trader Opening Balances
- **Rule:** Support initializing opening stock and existing customer/trader balances via dedicated opening records with opening dates.
- **System Behavior:**
  - **Opening Stock (`stock_openings`):** Dedicated record storing `opening_eggs >= 0`, `effective_date` (`IST`), `notes`, `device_id`, and `created_by`. At most one active (non-voided) opening stock record may exist per business.
  - **Customer Opening Balances (`customer_opening_balances`):** Dedicated record per customer storing `opening_date` (`IST`), `amount_paise` (`<> 0`), `notes`, `device_id`, and `created_by`. Sign convention: **positive (`> 0`) = customer owes the business**, **negative (`< 0`) = customer advance credit**. At most one active opening balance record may exist per customer.
  - **Trader Opening Balances (`trader_opening_balances`):** Dedicated record per trader storing `opening_date` (`IST`), `amount_paise` (`<> 0`), `notes`, `device_id`, and `created_by`. Sign convention: **positive (`> 0`) = business owes trader**, **negative (`< 0`) = advance paid to trader**. At most one active opening balance record may exist per trader.
  - **Report Isolation Guarantee:** Opening balance records are **never** counted as daily sales, wholesale purchases, cash collections, or daily revenue—they affect only the opening balance baseline and total receivable/payable balances.

### BR-12: Multi-Device Access & Authentication
- **Rule:** Multiple phones must access the same cloud business data using separate authenticated device sessions under the same business account.
- **System Behavior:**
  - **Authentication:** Initial authentication uses **Supabase Email/Password** sign-in (`auth.users`) with **secure password recovery** (reset email + deep-link password update flow).
  - **Separate Device Sessions:** Each phone holds its own independent Supabase session (stored securely in `expo-secure-store`) and registers a distinct `devices` record (`device_id`, `device_name`, `platform`, `user_id`, `is_active`). Signing out on one phone uses local session scope so other phones remain signed in.
  - **Shared Business Account:** Authorized users/devices link to the shared `business_id` via `business_members` (`owner` or `staff`). PostgreSQL Row Level Security (RLS) isolates all records by `business_id`, and owners can revoke a lost or retired device without affecting other devices.

### BR-13: Offline Operation, Synchronization & Transaction Corrections
- **Rule:** The application must work offline, synchronize reliably, preserve original financial records on correction, and maintain an audit log.
- **System Behavior:**
  - All creates and voids persist immediately into local Expo SQLite and an atomic `sync_outbox` queue, allowing uninterrupted offline operation.
  - Every UI screen reads exclusively from local SQLite.
  - When online, the sync engine pushes outbox operations idempotently to Supabase and pulls incremental updates using a monotonic server sequence (`server_seq`), independent of phone clock drift.
  - **Financial Corrections (Void + Recalculate):**
    - Financial records (`sales`, `purchases`, `customer_payments`, `trader_payments`, `stock_openings`, `stock_adjustments`, `customer_opening_balances`, `trader_opening_balances`) cannot be edited or deleted.
    - Corrections require **Voiding** the erroneous record with a **mandatory void reason**, preserving the original record (`is_voided = true`, `voided_at`, `voided_by`, `voided_device_id`, `void_reason`), and recording a new corrected transaction if needed.
    - Voiding automatically recalculates remaining stock, customer pending balances, trader pending balances, and daily report totals across all devices.
  - **Audit Log (`audit_logs`):**
    - Automatically captures important operations across the business: transaction creation, voiding (with reason), synchronization events, and device activity (registration, sign-in, local sign-out, password reset request, device revocation).

### BR-14: Daily Sales PDF & Pending Reports
- **Rule:** Generate daily sales PDF and pending balance reports.
- **System Behavior:**
  1. **Daily Sales PDF Report** (selectable IST date, default today):
     - Header: Business name, date, generated timestamp, and sync freshness indicator (warning if local unsynced changes exist).
     - Summary Block: Total Eggs & Plates Sold, Total Sales Value (`₹`), Payment Received at Sale (`₹`), Credit Issued Today (`₹`), Later Customer Collections Today (`₹`), Remaining Stock (`Plates + Eggs`). (Excludes opening balance entries and voided sales from sales totals).
     - Itemized Table: Time, Customer Name, Plates + Eggs (and total eggs), Price/Egg, Total, Payment Received, Outstanding Amount, Status (`Paid` / `Partial` / `Credit`), Method. Voided sales excluded from totals with optional void count noted in footer.
  2. **Customer Pending PDF Report:**
     - Lists customers with non-zero balances, displaying Opening Balance (from `customer_opening_balances`), Total Sales, Total Payments Received (`at sale + subsequent payments`), **Pending Receivable (`₹`)**, **Customer Advance Credit (`₹`)** (when overpaid), Last Activity Date, Grand Total Receivable (`SUM(pending)`), and separate Total Customer Advances held.
  3. **Trader Pending PDF Report:**
     - Lists Namakkal traders with non-zero balances, displaying Opening Balance (from `trader_opening_balances`), Total Purchases, Total Payments Made (`at purchase + subsequent payments`), **Pending Payable (`₹`)**, **Advance Paid to Trader (`₹`)** (when overpaid), Last Activity Date, Grand Total Payable (`SUM(pending)`), and separate Total Trader Advances.
  - All PDFs support both English and Tamil (`Noto Sans Tamil` embedded font) and export cleanly via the native share sheet.

### BR-15: Strict Out-of-Scope Boundaries
- **Rule:** No billing, invoice printing, expenses, or unrelated POS functionality.
- **Explicitly Excluded Features:**
  - Tax / GST invoicing, sequential GST invoice numbering, or e-invoicing
  - Bluetooth thermal / POS receipt printing
  - Business expense tracking (fuel, vehicle servicing, driver wages, shop rent, etc.)
  - Multi-SKU product catalogs or barcode/POS cart checkout
  - Complex double-entry accounting (trial balance, P&L statements, depreciation)

---

## 4. Design & Bilingual UX Requirements

- **Visual Language:** Apple-inspired minimalist aesthetic. Primary palette is pure white (`#FFFFFF` / `#F7F7F7` surface) and crisp black (`#000000` / `#111111` ink) with subtle neutral grayscale hairlines (`#E5E5EA`, `#6B7280`). High contrast for outdoor daylight visibility during deliveries.
- **Navigation Simplicity:** Flat bottom-tab navigation (`Home`, `Sales`, `Purchases`, `Reports` + quick `+` entry sheets and accessible Settings/Audit History) with zero clutter.
- **Bilingual Support (English & Tamil):**
  - User-switchable anytime between **English** and **தமிழ்**.
  - All screens, validation errors, void confirmation dialogs, audit descriptions, and PDF reports are fully localized with Tamil-safe layout sizing.
