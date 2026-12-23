# Production Release Guide — Egg Business Manager

## 1. Supabase Production Setup

1. Create a dedicated production Supabase project (separate from dev/local).
2. Link and push all 5 PostgreSQL migrations:
   ```bash
   supabase link --project-ref <PROD_PROJECT_REF>
   supabase db push
   ```
3. Configure **Authentication -> URL Configuration**:
   - Add `eggmanager://auth/reset-password` to **Redirect URLs**.
   - Under **Authentication -> Providers -> Email**: keep Email/Password enabled, set minimum password length to `8`, and disable anonymous sign-ins.
4. Verify **RLS & Permissions**:
   - Confirm RLS is enabled on all 15 `public` tables and all 4 views (`v_current_stock`, `v_stock_movements`, `v_customer_balances`, `v_trader_balances`) use `security_invoker = true`.

---

## 2. Environment Variables (Mobile App)

Create `.env` locally (never commit `.env` to Git) or configure EAS Secrets:

```bash
EXPO_PUBLIC_SUPABASE_URL=https://<PROD_PROJECT_REF>.supabase.co
EXPO_PUBLIC_SUPABASE_ANON_KEY=<PROD_ANON_PUBLIC_KEY>
```

> **Security Rule:** Never place `SUPABASE_SERVICE_ROLE_KEY`, database passwords, or SMTP secrets in `EXPO_PUBLIC_*` variables or mobile source files.

---

## 3. Building Android APK / AAB with EAS Build

1. Install/login to EAS CLI:
   ```bash
   npx eas-cli@latest login
   ```
2. Set production environment variables in EAS:
   ```bash
   npx eas-cli@latest env:create --name EXPO_PUBLIC_SUPABASE_URL --value "https://<PROD_PROJECT_REF>.supabase.co" --environment preview --environment production
   npx eas-cli@latest env:create --name EXPO_PUBLIC_SUPABASE_ANON_KEY --value "<PROD_ANON_PUBLIC_KEY>" --environment preview --environment production
   ```
3. Build an **internal Android APK** for physical-phone UAT:
   ```bash
   npx eas-cli@latest build --platform android --profile preview
   ```
4. Build a **Play Store Android App Bundle (AAB)** after UAT passes:
   ```bash
   npx eas-cli@latest build --platform android --profile production
   ```

---

## 4. Backup & Disaster Recovery

- **Cloud Database Backups:**
  - Enable Supabase daily automated backups (and Point-in-Time Recovery on Pro plans).
  - Weekly manual logical snapshot:
    ```bash
    pg_dump "$PROD_DB_URL" --schema=public --format=custom --file="egg_manager_$(date +%F).dump"
    ```
- **Revoked / Lost Phone Recovery:**
  - If a staff phone is lost or stolen, the owner revokes it immediately via `revoke_device`.
  - If a device was revoked while holding unsynchronized offline records (`sync_outbox.status = 'BLOCKED_REVOKED'`), the records remain preserved in local SQLite (`egg_business_manager.db`) and are not deleted, allowing manual review/re-entry before wiping the device.

---

## 5. Physical Android Device Acceptance Checklist (Required Before Production Sign-Off)

Because no Android SDK/device is connected to the build workstation, the following checks **must** be executed on at least two real Android phones using the `preview` APK:

- [ ] Install APK on Android Phone 1 (Owner) and Android Phone 2 (Staff).
- [ ] Sign in with Email/Password, test Forgot Password email deep link (`eggmanager://auth/reset-password`), force-close app, reopen, and verify session restoration.
- [ ] Verify native `expo-sqlite` persistence: switch Airplane Mode ON, record a sale (`plates + loose eggs`, manual price/egg), force-close app, reopen offline, and confirm the sale and provisional badge remain.
- [ ] Record sales & payments on both phones offline, turn internet ON, and confirm both phones converge to identical stock, customer pending/advance, and trader payable/advance totals.
- [ ] Generate all 3 PDFs (Daily Sales, Customer Pending, Trader Pending) in both **English** and **Tamil**, visually inspect `Noto Sans Tamil` ligatures, test 100+ row pagination, and share via WhatsApp.
- [ ] Test small-screen Android keyboard behavior inside `Add Customer`, `Add Trader`, `Opening Balance`, and `Manual Stock Adjustment` modals.
- [ ] Revoke Phone 2 from Phone 1, verify Phone 2 is blocked from syncing new writes, and confirm Phone 2's unsynchronized local records remain intact.
