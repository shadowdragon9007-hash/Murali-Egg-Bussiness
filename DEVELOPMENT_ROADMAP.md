# Development Roadmap — Egg Business Manager

## Guiding Philosophy
Build a **financially airtight, offline-resilient commercial ledger** in disciplined, verifiable phases. Every phase has strict exit criteria and avoids feature creep outside the agreed business rules.

---

## Phase 0: Architecture & Documentation *(Approved)*
- **Deliverables:**
  - [README.md](file:///Users/vigneshmurali/Documents/Egg%20Sales%20Software/README.md)
  - [BUSINESS_REQUIREMENTS.md](file:///Users/vigneshmurali/Documents/Egg%20Sales%20Software/BUSINESS_REQUIREMENTS.md)
  - [DATABASE_DESIGN.md](file:///Users/vigneshmurali/Documents/Egg%20Sales%20Software/DATABASE_DESIGN.md)
  - [DEVELOPMENT_ROADMAP.md](file:///Users/vigneshmurali/Documents/Egg%20Sales%20Software/DEVELOPMENT_ROADMAP.md)
  - [.gitignore](file:///Users/vigneshmurali/Documents/Egg%20Sales%20Software/.gitignore)
- **Exit Gate:** Approved by user (including Option 2 account-level payment allocation, signed opening balance conventions, independent balance aggregations without join fan-out, and provisional offline previews vs. authoritative post-sync server balances).

---

## Phase 1: Project Foundation, Design System & Bilingual Core *(In Progress)*
- **Scope:**
  - Initialize Expo TypeScript project (`strict: true`), path aliases, ESLint/Prettier, and test runner (`jest` / `vitest`).
  - Implement core domain math utilities (unit-tested):
    - `platesAndEggsToTotal(plates, looseEggs)` / `totalEggsToPlatesAndEggs(totalEggs)` (`30 eggs/plate` invariant).
    - INR paise formatters (`formatPaiseToInr`, safe integer input parser preventing floating-point bugs).
    - `Asia/Kolkata` (`IST`) date utilities (`getTodayIstDate()`, IST day boundaries).
  - Build Apple-inspired minimalist UI kit:
    - Strict monochrome palette (`#FFFFFF`, `#F7F7F7`, `#000000`, `#111111`, `#E5E5EA` hairlines, `#6B7280` secondary text).
    - Reusable components: `ScreenContainer`, `Card`, `MonoButton`, `PlateEggInput`, `CurrencyInput`, `StatusPill`, `ConfirmSheet`.
  - Set up `i18n` architecture supporting instant **English (`en`)** and **Tamil (`ta`)** switching, validating button/label layouts with Tamil text lengths.
- **Exit Gate:** All domain math unit tests pass; core monochrome UI & Tamil/English switching render cleanly on iOS & Android simulators.

---

## Phase 2: Supabase Backend, Auth & PostgreSQL Schema
- **Scope:**
  - Write versioned Supabase SQL migrations implementing all tables (`businesses`, `business_members`, `devices`, `customers`, `customer_opening_balances`, `traders`, `trader_opening_balances`, `stock_openings`, `stock_adjustments`, `purchases`, `trader_payments`, `sales`, `customer_payments`, `audit_logs`, `business_sync_counters`), composite foreign keys, check constraints, unique `idempotency_key` indexes, and derived views (`v_current_stock`, `v_stock_movements`, `v_customer_balances`, `v_trader_balances` with independent per-party subqueries preventing SQL join fan-out).
  - Implement immutability triggers blocking edits/deletes on financial & audit tables (allowing only `false -> true` void transitions with mandatory `void_reason` and `voided_device_id`).
  - Implement `register_device`, `revoke_device`, `sync_push_operations` (with automatic `audit_logs` emission under per-business `pg_advisory_xact_lock`, idempotency deduplication, and authoritative post-sync balance calculation), and `sync_pull_changes` RPCs.
  - Configure Supabase **Email/Password Auth** with deep-link **secure password recovery** and strict RLS policies across all tables.
- **Exit Gate:** SQL migration tests verify composite FKs, opening balance isolation and sign conventions, fan-out-free balance aggregation, immutability triggers, duplicate `idempotency_key` deduplication, and RLS isolation.

---

## Phase 3: Local Expo SQLite Engine, Device Auth & Offline Sync Layer
- **Scope:**
  - Implement Expo SQLite schema initialization, migration runner (`WAL` mode + `foreign_keys = ON`), and local derived views matching PostgreSQL (`v_current_stock`, `v_stock_movements`, `v_customer_balances`, `v_trader_balances`).
  - Implement secure session persistence (`expo-secure-store`), persistent device registration (`devices`), local-scoped sign-out (`scope: 'local'`), and device activity audit logging.
  - Build repository write layer using atomic SQLite transactions: every mutation updates local domain tables **and** appends to `sync_outbox` with UUID v4 `id` and `idempotency_key`.
  - Build the Sync Engine:
    - Automatic triggers: app launch, foreground resume, network reconnect (`NetInfo`), post-mutation (when online), plus manual "Sync Now" button.
    - FIFO push via `sync_push_operations` with exponential backoff on transient failures and `DEAD_LETTER` alerting.
    - Incremental pull via `sync_pull_changes` (`server_seq > last_server_seq`) updating local tables and `audit_logs` atomically.
    - Offline UI sync banner & status pill (`Synced`, `N Pending Offline`, `Syncing...`, `Error`).
- **Exit Gate:** Integration tests verify offline write -> restart app -> reconnect -> push/pull roundtrip across two separate authenticated devices with zero duplicates and identical derived stock/balances.

---

## Phase 4: Core Operational Workflows
- **Scope:**
  - **Auth & Business Onboarding:** Email/Password login, password recovery flow, device naming/registration, initial Opening Stock setup (`stock_openings`), and device management screen (view/revoke active devices).
  - **Home Dashboard:**
    - Current Remaining Stock (`Plates + Eggs` and total eggs), Negative Stock warning alert if concurrent offline sales exceeded stock.
    - Today's Sales count & ₹ total, Today's Cash/UPI collected, Total Customer Pending Receivable (`₹`), Total Trader Pending Payable (`₹`).
    - Quick action entry points (`New Sale`, `Record Purchase`, `Customer Payment`, `Trader Payment`, `Stock Adjustment`).
  - **Sales & Customers Module:**
    - Customer directory (`Retail Shop`, `Hotel`, `Bakery`, `Individual`) with search, duplicate-phone warning, dedicated **Customer Opening Balance** setup/void (`customer_opening_balances` with opening date; positive = customer owes business, negative = customer advance credit), pending amount / advance credit badge, and preserved sale & payment ledger history.
    - Fast Sale screen: Customer picker -> Plates & Loose Eggs input (persisting plates, loose eggs, and total eggs) -> Manual Price/Egg input (with optional previous rate hint) -> Auto Total -> Payment Received & Outstanding Amount breakdown -> Method -> Save.
    - Record Later Customer Payment screen (Option 2 account-level payment reducing overall customer balance without linking individual sales, with provisional offline overpayment-to-advance preview, method, reference, notes).
    - Void Transaction flow (mandatory void reason, preserving original record and recalculating stock/balances).
  - **Purchases, Traders & Stock Module:**
    - Trader directory (Namakkal wholesale suppliers) with dedicated **Trader Opening Balance** setup/void (`trader_opening_balances` with opening date; positive = business owes trader, negative = advance paid to trader), outstanding payable / advance paid badge, and ledger history.
    - Fast Purchase screen: Trader picker -> Plates & Loose Eggs -> Manual Purchase Amount (`₹`) -> Payment Made & Outstanding Payable -> Method -> Save.
    - Record Later Trader Payment screen (account-level payment reducing overall trader balance without linking individual purchases, with provisional offline overpayment-to-advance preview, method, reference, notes).
    - **Manual Stock Adjustments & Stock Movement History:** Record increase/decrease adjustments (plates/eggs, reason category, mandatory reason notes, IST date) and browse chronological `v_stock_movements` history.
  - **Audit Log Viewer:** Filterable activity log showing transaction creation, voids (with reasons), sync events, and device sign-ins/registrations.
- **Exit Gate:** End-to-end verification of all business rules across two separate authenticated phones syncing to the same business account.

---

## Phase 5: Daily Sales PDF & Pending Balance Reports
- **Scope:**
  - Bundle `Noto Sans Tamil` font into PDF HTML templates to ensure crisp Tamil + English PDF rendering on iOS and Android (`expo-print`).
  - Implement **Daily Sales PDF Report** (IST date picker, sync freshness banner, sales totals strictly excluding opening balances and voids, itemized table showing Plates+Eggs, Total Eggs, Price/Egg, Total, Payment Received, Outstanding Amount, and Remaining Stock summary).
  - Implement **Customer Pending PDF Report** (showing separated Opening Balance, Total Sales, Total Paid, Pending Receivable, and Customer Advance Credit when overpaid, without netting advances across customers).
  - Implement **Trader Pending PDF Report** (showing separated Opening Balance, Total Purchases, Total Paid, Pending Payable, and Advance Paid to Trader when overpaid).
  - Integrate native share sheet (`expo-sharing`).
- **Exit Gate:** Generated PDFs verified on iOS & Android in both English and Tamil with accurate totals, crisp Tamil ligatures, and no clipping.

---

## Phase 6: Resilience Testing, Verification & Production Readiness
- **Scope:**
  - **Concurrency & Chaos Testing:**
    - Simultaneous offline sales, payments, opening balances, and stock adjustments across 2+ authenticated devices, followed by sync reconciliation.
    - Double-tap / mid-request network drop tests verifying zero duplicate transactions.
    - Wrong phone clock/timezone tests verifying IST `DATE` fields and `server_seq` cursor integrity.
    - Concurrent offline sales exceeding stock verifying Negative Stock Alert without lost sales.
    - Device revocation test confirming revoked phone cannot push new writes while active phones continue uninterrupted.
  - **Performance & Release Prep:**
    - Validate rapid sales entry speed and list pagination on large ledgers.
    - Environment separation (`dev` / `prod` Supabase projects) and EAS build validation.
- **Exit Gate:** Full acceptance sign-off against all requirements with zero unresolved sync, audit, or financial discrepancies.
