# Egg Business Manager

Commercial-grade, offline-first mobile financial record-keeping application for an egg distribution business in Tamil Nadu, India—sourcing wholesale eggs from Namakkal traders and distributing to retail shops, hotels, bakeries, and individual customers.

> **Project Status:** Phase 0 — Architecture & Specification Complete (Awaiting Approval). No application dependencies have been installed and no source code has been generated yet.

---

## Core Capabilities

- **Exact Inventory Tracking:** Enforces `1 plate = 30 eggs`. Supports entering full plates, loose individual eggs, or both, while automatically maintaining exact remaining stock across opening stock, wholesale purchases, and sales.
- **Flexible Manual Pricing:** Supports per-sale manual egg pricing so every customer (retail shops, hotels, bakeries, individuals) can have custom rates per transaction.
- **Complete Payment & Credit Ledgers:** Handles full payment, partial payment, and full credit at point of sale, plus standalone subsequent payments from customers and to Namakkal traders.
- **Opening Baselines:** Supports onboarding existing stock counts as well as opening receivables/payables for existing customers and traders.
- **Multi-Phone Shared Cloud Data:** Multiple authorized phones share the same business ledger backed by Supabase (PostgreSQL) with Row Level Security (RLS).
- **Offline-First Synchronization:** Every operation is persisted locally to Expo SQLite with a transactional outbox and idempotency keys, enabling uninterrupted field operation even with zero connectivity and reliable sync upon reconnection.
- **PDF Reporting:** Generates daily sales PDFs and customer/trader pending balance PDFs formatted for sharing.
- **Minimalist Bilingual Interface:** Apple-inspired monochrome (white and black) UI with full English and Tamil (`தமிழ்`) language support.

### Explicit Exclusions

To remain fast, reliable, and focused purely on financial record-keeping, this system intentionally excludes:

- GST / tax billing or customer invoice printing
- Thermal/POS receipt printing
- Expense management (fuel, rent, wages, vehicle maintenance, etc.)
- Multi-SKU product catalogs beyond eggs

---

## Technology Stack

| Layer | Technology | Role |
| :--- | :--- | :--- |
| Mobile App | React Native + Expo + TypeScript | Cross-platform iOS & Android UI |
| Local Persistence | Expo SQLite | Offline-first storage & transactional outbox |
| Cloud Backend | Supabase (Auth + PostgreSQL + RPC) | Multi-phone shared truth, RLS, ordered sync |
| Reports | HTML-to-PDF (`expo-print` + `expo-sharing`) | Daily sales & pending balance PDFs with Tamil font support |

---

## Architecture Overview

```text
+---------------------------------------------------------------+
|                Mobile App (React Native / Expo)               |
|                                                               |
|  UI Screens (Read/Write ONLY via Local SQLite Repository)     |
|       |                                                       |
|       v   Atomic Local Transaction                            |
|  +-----------------------+     +---------------------------+  |
|  | Local Domain Tables   |     | sync_outbox (FIFO Queue)  |  |
|  | (sales, purchases,    |     | - uuid idempotency_key    |  |
|  |  payments, stock...)  |     | - payload_json, retries   |  |
|  +-----------------------+     +-------------+-------------+  |
+----------------------------------------------|----------------+
                                               |
                     Sync Engine (Online / Foreground / Manual)
                     1. Push outbox batch -> Supabase RPC
                     2. Pull server_seq > cursor -> SQLite
                                               |
                                               v
+---------------------------------------------------------------+
|               Supabase Cloud (PostgreSQL + RLS)               |
|                                                               |
|  - Business-scoped advisory-locked sync_push_operations RPC   |
|  - Immutable financial tables + monotonic voiding             |
|  - Monotonic server_seq cursor for gap-free incremental pull  |
+---------------------------------------------------------------+
```

### Core Architectural Principles

1. **Derived Balances, Append-Only Ledgers:** Stock levels and customer/trader outstanding balances are always computed from immutable transactions (plus explicit void reversals), never updated via mutable balance counters that could overwrite each other across phones.
2. **Local-First UI:** All screens read directly from local Expo SQLite so field entry works instantly offline and online.
3. **Deterministic Idempotency:** Every transaction receives a client-generated UUID v4 (`id` and `idempotency_key`) before touching SQLite, preventing duplicate records on double-taps, retries, or dropped connections.

---

## Project Documentation

- [BUSINESS_REQUIREMENTS.md](file:///Users/vigneshmurali/Documents/Egg%20Sales%20Software/BUSINESS_REQUIREMENTS.md) — Complete specification of all 15 business rules, financial invariants, bilingual UX rules, and out-of-scope boundaries.
- [DATABASE_DESIGN.md](file:///Users/vigneshmurali/Documents/Egg%20Sales%20Software/DATABASE_DESIGN.md) — Full PostgreSQL + Expo SQLite schema, relationships, check constraints, RLS policies, sync tables, and RPC design.
- [DEVELOPMENT_ROADMAP.md](file:///Users/vigneshmurali/Documents/Egg%20Sales%20Software/DEVELOPMENT_ROADMAP.md) — Phased implementation plan, verification checkpoints, and testing strategy.
