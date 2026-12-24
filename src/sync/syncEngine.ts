import type { SupabaseClient } from '@supabase/supabase-js';
import {
  getSyncStateValue,
  setSyncStateValue,
  type SqlBindValue,
  type SqliteDriver,
  type SyncOutboxRow,
} from '@/db';
import { resetLocalBusinessTestData } from '@/repositories';

export type SyncStatusCode =
  'IDLE' | 'SYNCING' | 'SYNCED' | 'OFFLINE_PENDING' | 'ERROR_RETRYABLE' | 'DEVICE_REVOKED';

export interface SyncRunResult {
  readonly status: SyncStatusCode;
  readonly pushedCount: number;
  readonly pulledSeq: number;
  readonly remainingOutboxCount: number;
  readonly lastSyncedAt: string | null;
  readonly errorMessage: string | null;
}

interface PushOpResult {
  readonly op_id: string;
  readonly status: 'APPLIED' | 'ALREADY_APPLIED';
  readonly server_seq: number;
}

const MAX_BATCH_SIZE = 50;

function computeBackoffMs(retryCount: number): number {
  const baseMs = 2000;
  const maxMs = 5 * 60 * 1000;
  return Math.min(baseMs * Math.pow(2, Math.max(0, retryCount - 1)), maxMs);
}

function isRevokedDeviceError(message: string): boolean {
  const lower = message.toLowerCase();
  return lower.includes('revoked') || lower.includes('unregistered');
}

function isResetEpochMismatchError(message: string): boolean {
  return message.includes('RESET_EPOCH_MISMATCH');
}

function boolToInt(val: unknown): number {
  return val === true || val === 1 ? 1 : 0;
}

async function applyPulledChanges(
  db: SqliteDriver,
  businessId: string,
  initialActiveBusinessId: string | null,
  payload: Record<string, unknown>,
  pendingEntityIds: ReadonlySet<string>,
): Promise<number> {
  const latestSeq = Number(payload.latest_seq ?? 0);

  const businesses = (payload.businesses ?? []) as Record<string, unknown>[];
  const members = (payload.business_members ?? []) as Record<string, unknown>[];
  const devices = (payload.devices ?? []) as Record<string, unknown>[];
  const customers = (payload.customers ?? []) as Record<string, unknown>[];
  const custOpenings = (payload.customer_opening_balances ?? []) as Record<string, unknown>[];
  const traders = (payload.traders ?? []) as Record<string, unknown>[];
  const traderOpenings = (payload.trader_opening_balances ?? []) as Record<string, unknown>[];
  const stockOpenings = (payload.stock_openings ?? []) as Record<string, unknown>[];
  const stockAdjustments = (payload.stock_adjustments ?? []) as Record<string, unknown>[];
  const purchases = (payload.purchases ?? []) as Record<string, unknown>[];
  const traderPayments = (payload.trader_payments ?? []) as Record<string, unknown>[];
  const sales = (payload.sales ?? []) as Record<string, unknown>[];
  const customerPayments = (payload.customer_payments ?? []) as Record<string, unknown>[];
  const auditLogs = (payload.audit_logs ?? []) as Record<string, unknown>[];

  let abortedDueToSessionChange = false;

  await db.withTransactionAsync(async () => {
    const currentActiveBusinessId = await getSyncStateValue(db, 'active_business_id');
    const localBizExists = await db.getFirstAsync<{ id: string }>(
      `SELECT id FROM businesses WHERE id = ? LIMIT 1;`,
      [businessId],
    );
    if (
      !localBizExists ||
      (currentActiveBusinessId !== null && currentActiveBusinessId !== businessId) ||
      (initialActiveBusinessId !== null && currentActiveBusinessId === null)
    ) {
      abortedDueToSessionChange = true;
      return;
    }

    for (const b of businesses) {
      await db.runAsync(
        `INSERT INTO businesses (id, name, name_ta, username, eggs_per_plate, currency_code, timezone, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           name_ta = excluded.name_ta,
           username = COALESCE(excluded.username, businesses.username);`,
        [
          String(b.id),
          String(b.name),
          (b.name_ta as string | null) ?? null,
          (b.username as string | null) ?? null,
          Number(b.eggs_per_plate ?? 30),
          String(b.currency_code ?? 'INR'),
          String(b.timezone ?? 'Asia/Kolkata'),
          String(b.created_at),
        ],
      );
    }

    for (const m of members) {
      await db.runAsync(
        `INSERT INTO business_members (id, business_id, user_id, role, display_name, is_active, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(business_id, user_id) DO UPDATE SET
           role = excluded.role, display_name = excluded.display_name, is_active = excluded.is_active;`,
        [
          String(m.id),
          String(m.business_id),
          String(m.user_id),
          String(m.role),
          String(m.display_name),
          boolToInt(m.is_active),
          String(m.created_at),
        ],
      );
    }

    for (const d of devices) {
      await db.runAsync(
        `INSERT INTO devices (id, business_id, user_id, device_name, platform, app_version, is_active, last_synced_seq, last_seen_at, revoked_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           device_name = excluded.device_name,
           is_active = excluded.is_active,
           last_synced_seq = excluded.last_synced_seq,
           last_seen_at = excluded.last_seen_at,
           revoked_at = excluded.revoked_at;`,
        [
          String(d.id),
          String(d.business_id),
          String(d.user_id),
          String(d.device_name),
          String(d.platform),
          (d.app_version as string | null) ?? null,
          boolToInt(d.is_active),
          Number(d.last_synced_seq ?? 0),
          String(d.last_seen_at),
          (d.revoked_at as string | null) ?? null,
          String(d.created_at),
        ],
      );
    }

    for (const c of customers) {
      if (pendingEntityIds.has(String(c.id))) continue;
      await db.runAsync(
        `INSERT INTO customers (
          id, business_id, name, customer_type, phone, phone_normalized, address, notes,
          is_active, version, idempotency_key, created_by, device_id, created_at, updated_at, server_seq
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name, customer_type = excluded.customer_type, phone = excluded.phone,
          phone_normalized = excluded.phone_normalized, address = excluded.address, notes = excluded.notes,
          is_active = excluded.is_active, version = excluded.version, updated_at = excluded.updated_at, server_seq = excluded.server_seq;`,
        [
          String(c.id),
          String(c.business_id),
          String(c.name),
          String(c.customer_type),
          (c.phone as string | null) ?? null,
          (c.phone_normalized as string | null) ?? null,
          (c.address as string | null) ?? null,
          (c.notes as string | null) ?? null,
          boolToInt(c.is_active),
          Number(c.version),
          String(c.idempotency_key),
          String(c.created_by),
          String(c.device_id),
          String(c.created_at),
          String(c.updated_at),
          Number(c.server_seq),
        ],
      );
    }

    for (const t of traders) {
      if (pendingEntityIds.has(String(t.id))) continue;
      await db.runAsync(
        `INSERT INTO traders (
          id, business_id, name, location, phone, phone_normalized, notes,
          is_active, version, idempotency_key, created_by, device_id, created_at, updated_at, server_seq
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name, location = excluded.location, phone = excluded.phone,
          phone_normalized = excluded.phone_normalized, notes = excluded.notes,
          is_active = excluded.is_active, version = excluded.version, updated_at = excluded.updated_at, server_seq = excluded.server_seq;`,
        [
          String(t.id),
          String(t.business_id),
          String(t.name),
          String(t.location),
          (t.phone as string | null) ?? null,
          (t.phone_normalized as string | null) ?? null,
          (t.notes as string | null) ?? null,
          boolToInt(t.is_active),
          Number(t.version),
          String(t.idempotency_key),
          String(t.created_by),
          String(t.device_id),
          String(t.created_at),
          String(t.updated_at),
          Number(t.server_seq),
        ],
      );
    }

    for (const cob of custOpenings) {
      if (pendingEntityIds.has(String(cob.id))) continue;
      await db.runAsync(
        `INSERT INTO customer_opening_balances (
          id, business_id, customer_id, opening_date, amount_paise, notes,
          idempotency_key, created_by, device_id, created_at,
          is_voided, voided_at, voided_by, voided_device_id, void_reason, server_seq
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          is_voided = MAX(customer_opening_balances.is_voided, excluded.is_voided),
          voided_at = COALESCE(customer_opening_balances.voided_at, excluded.voided_at),
          voided_by = COALESCE(customer_opening_balances.voided_by, excluded.voided_by),
          voided_device_id = COALESCE(customer_opening_balances.voided_device_id, excluded.voided_device_id),
          void_reason = COALESCE(customer_opening_balances.void_reason, excluded.void_reason),
          server_seq = excluded.server_seq;`,
        voidableParams(cob, [
          String(cob.id),
          String(cob.business_id),
          String(cob.customer_id),
          String(cob.opening_date),
          Number(cob.amount_paise),
          (cob.notes as string | null) ?? null,
          String(cob.idempotency_key),
          String(cob.created_by),
          String(cob.device_id),
          String(cob.created_at),
        ]),
      );
    }

    for (const tob of traderOpenings) {
      if (pendingEntityIds.has(String(tob.id))) continue;
      await db.runAsync(
        `INSERT INTO trader_opening_balances (
          id, business_id, trader_id, opening_date, amount_paise, notes,
          idempotency_key, created_by, device_id, created_at,
          is_voided, voided_at, voided_by, voided_device_id, void_reason, server_seq
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          is_voided = MAX(trader_opening_balances.is_voided, excluded.is_voided),
          voided_at = COALESCE(trader_opening_balances.voided_at, excluded.voided_at),
          voided_by = COALESCE(trader_opening_balances.voided_by, excluded.voided_by),
          voided_device_id = COALESCE(trader_opening_balances.voided_device_id, excluded.voided_device_id),
          void_reason = COALESCE(trader_opening_balances.void_reason, excluded.void_reason),
          server_seq = excluded.server_seq;`,
        voidableParams(tob, [
          String(tob.id),
          String(tob.business_id),
          String(tob.trader_id),
          String(tob.opening_date),
          Number(tob.amount_paise),
          (tob.notes as string | null) ?? null,
          String(tob.idempotency_key),
          String(tob.created_by),
          String(tob.device_id),
          String(tob.created_at),
        ]),
      );
    }

    for (const so of stockOpenings) {
      if (pendingEntityIds.has(String(so.id))) continue;
      await db.runAsync(
        `INSERT INTO stock_openings (
          id, business_id, plates_count, loose_eggs_count, opening_eggs, opening_date, notes,
          idempotency_key, created_by, device_id, created_at,
          is_voided, voided_at, voided_by, voided_device_id, void_reason, server_seq
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          is_voided = MAX(stock_openings.is_voided, excluded.is_voided),
          voided_at = COALESCE(stock_openings.voided_at, excluded.voided_at),
          voided_by = COALESCE(stock_openings.voided_by, excluded.voided_by),
          voided_device_id = COALESCE(stock_openings.voided_device_id, excluded.voided_device_id),
          void_reason = COALESCE(stock_openings.void_reason, excluded.void_reason),
          server_seq = excluded.server_seq;`,
        voidableParams(so, [
          String(so.id),
          String(so.business_id),
          Number(so.plates_count),
          Number(so.loose_eggs_count),
          Number(so.opening_eggs),
          String(so.opening_date),
          (so.notes as string | null) ?? null,
          String(so.idempotency_key),
          String(so.created_by),
          String(so.device_id),
          String(so.created_at),
        ]),
      );
    }

    for (const sa of stockAdjustments) {
      if (pendingEntityIds.has(String(sa.id))) continue;
      await db.runAsync(
        `INSERT INTO stock_adjustments (
          id, business_id, adjustment_date, occurred_at, adjustment_type,
          plates_count, loose_eggs_count, total_eggs, signed_delta_eggs,
          reason_category, reason_notes, idempotency_key, created_by, device_id, created_at,
          is_voided, voided_at, voided_by, voided_device_id, void_reason, server_seq
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          is_voided = MAX(stock_adjustments.is_voided, excluded.is_voided),
          voided_at = COALESCE(stock_adjustments.voided_at, excluded.voided_at),
          voided_by = COALESCE(stock_adjustments.voided_by, excluded.voided_by),
          voided_device_id = COALESCE(stock_adjustments.voided_device_id, excluded.voided_device_id),
          void_reason = COALESCE(stock_adjustments.void_reason, excluded.void_reason),
          server_seq = excluded.server_seq;`,
        voidableParams(sa, [
          String(sa.id),
          String(sa.business_id),
          String(sa.adjustment_date),
          String(sa.occurred_at),
          String(sa.adjustment_type),
          Number(sa.plates_count),
          Number(sa.loose_eggs_count),
          Number(sa.total_eggs),
          Number(sa.signed_delta_eggs),
          String(sa.reason_category),
          String(sa.reason_notes),
          String(sa.idempotency_key),
          String(sa.created_by),
          String(sa.device_id),
          String(sa.created_at),
        ]),
      );
    }

    for (const p of purchases) {
      if (pendingEntityIds.has(String(p.id))) continue;
      await db.runAsync(
        `INSERT INTO purchases (
          id, business_id, trader_id, purchase_date, occurred_at,
          plates_count, loose_eggs_count, total_eggs, total_amount_paise,
          payment_made_paise, outstanding_amount_paise, payment_method, notes,
          idempotency_key, created_by, device_id, created_at,
          is_voided, voided_at, voided_by, voided_device_id, void_reason, server_seq
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          is_voided = MAX(purchases.is_voided, excluded.is_voided),
          voided_at = COALESCE(purchases.voided_at, excluded.voided_at),
          voided_by = COALESCE(purchases.voided_by, excluded.voided_by),
          voided_device_id = COALESCE(purchases.voided_device_id, excluded.voided_device_id),
          void_reason = COALESCE(purchases.void_reason, excluded.void_reason),
          server_seq = excluded.server_seq;`,
        voidableParams(p, [
          String(p.id),
          String(p.business_id),
          String(p.trader_id),
          String(p.purchase_date),
          String(p.occurred_at),
          Number(p.plates_count),
          Number(p.loose_eggs_count),
          Number(p.total_eggs),
          Number(p.total_amount_paise),
          Number(p.payment_made_paise),
          Number(p.outstanding_amount_paise),
          String(p.payment_method),
          (p.notes as string | null) ?? null,
          String(p.idempotency_key),
          String(p.created_by),
          String(p.device_id),
          String(p.created_at),
        ]),
      );
    }

    for (const tp of traderPayments) {
      if (pendingEntityIds.has(String(tp.id))) continue;
      await db.runAsync(
        `INSERT INTO trader_payments (
          id, business_id, trader_id, payment_date, occurred_at,
          amount_paise, payment_method, reference_no, notes,
          idempotency_key, created_by, device_id, created_at,
          is_voided, voided_at, voided_by, voided_device_id, void_reason, server_seq
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          is_voided = MAX(trader_payments.is_voided, excluded.is_voided),
          voided_at = COALESCE(trader_payments.voided_at, excluded.voided_at),
          voided_by = COALESCE(trader_payments.voided_by, excluded.voided_by),
          voided_device_id = COALESCE(trader_payments.voided_device_id, excluded.voided_device_id),
          void_reason = COALESCE(trader_payments.void_reason, excluded.void_reason),
          server_seq = excluded.server_seq;`,
        voidableParams(tp, [
          String(tp.id),
          String(tp.business_id),
          String(tp.trader_id),
          String(tp.payment_date),
          String(tp.occurred_at),
          Number(tp.amount_paise),
          String(tp.payment_method),
          (tp.reference_no as string | null) ?? null,
          (tp.notes as string | null) ?? null,
          String(tp.idempotency_key),
          String(tp.created_by),
          String(tp.device_id),
          String(tp.created_at),
        ]),
      );
    }

    for (const s of sales) {
      if (pendingEntityIds.has(String(s.id))) continue;
      await db.runAsync(
        `INSERT INTO sales (
          id, business_id, customer_id, sale_date, occurred_at,
          plates_count, loose_eggs_count, total_eggs, unit_price_paise, total_amount_paise,
          payment_received_paise, outstanding_amount_paise, payment_method, notes,
          idempotency_key, created_by, device_id, created_at,
          is_voided, voided_at, voided_by, voided_device_id, void_reason, server_seq
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          is_voided = MAX(sales.is_voided, excluded.is_voided),
          voided_at = COALESCE(sales.voided_at, excluded.voided_at),
          voided_by = COALESCE(sales.voided_by, excluded.voided_by),
          voided_device_id = COALESCE(sales.voided_device_id, excluded.voided_device_id),
          void_reason = COALESCE(sales.void_reason, excluded.void_reason),
          server_seq = excluded.server_seq;`,
        voidableParams(s, [
          String(s.id),
          String(s.business_id),
          String(s.customer_id),
          String(s.sale_date),
          String(s.occurred_at),
          Number(s.plates_count),
          Number(s.loose_eggs_count),
          Number(s.total_eggs),
          Number(s.unit_price_paise),
          Number(s.total_amount_paise),
          Number(s.payment_received_paise),
          Number(s.outstanding_amount_paise),
          String(s.payment_method),
          (s.notes as string | null) ?? null,
          String(s.idempotency_key),
          String(s.created_by),
          String(s.device_id),
          String(s.created_at),
        ]),
      );
    }

    for (const cp of customerPayments) {
      if (pendingEntityIds.has(String(cp.id))) continue;
      await db.runAsync(
        `INSERT INTO customer_payments (
          id, business_id, customer_id, payment_date, occurred_at,
          amount_paise, payment_method, reference_no, notes,
          idempotency_key, created_by, device_id, created_at,
          is_voided, voided_at, voided_by, voided_device_id, void_reason, server_seq
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          is_voided = MAX(customer_payments.is_voided, excluded.is_voided),
          voided_at = COALESCE(customer_payments.voided_at, excluded.voided_at),
          voided_by = COALESCE(customer_payments.voided_by, excluded.voided_by),
          voided_device_id = COALESCE(customer_payments.voided_device_id, excluded.voided_device_id),
          void_reason = COALESCE(customer_payments.void_reason, excluded.void_reason),
          server_seq = excluded.server_seq;`,
        voidableParams(cp, [
          String(cp.id),
          String(cp.business_id),
          String(cp.customer_id),
          String(cp.payment_date),
          String(cp.occurred_at),
          Number(cp.amount_paise),
          String(cp.payment_method),
          (cp.reference_no as string | null) ?? null,
          (cp.notes as string | null) ?? null,
          String(cp.idempotency_key),
          String(cp.created_by),
          String(cp.device_id),
          String(cp.created_at),
        ]),
      );
    }

    for (const al of auditLogs) {
      await db.runAsync(
        `INSERT INTO audit_logs (
          id, business_id, actor_user_id, device_id, category, action,
          entity_type, entity_id, details_json, occurred_at, created_at, server_seq
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO NOTHING;`,
        [
          String(al.id),
          String(al.business_id),
          (al.actor_user_id as string | null) ?? null,
          (al.device_id as string | null) ?? null,
          String(al.category),
          String(al.action),
          (al.entity_type as string | null) ?? null,
          (al.entity_id as string | null) ?? null,
          JSON.stringify(al.details ?? {}),
          String(al.occurred_at),
          String(al.created_at),
          Number(al.server_seq),
        ],
      );

      if (
        String(al.action) === 'CUSTOMER_DELETED' &&
        al.entity_type === 'customer' &&
        al.entity_id &&
        !pendingEntityIds.has(String(al.entity_id))
      ) {
        const custId = String(al.entity_id);
        await db.runAsync(
          `DELETE FROM customers
           WHERE id = ? AND business_id = ?
             AND NOT EXISTS (SELECT 1 FROM sales WHERE customer_id = ?)
             AND NOT EXISTS (SELECT 1 FROM customer_payments WHERE customer_id = ?)
             AND NOT EXISTS (SELECT 1 FROM customer_opening_balances WHERE customer_id = ?);`,
          [custId, String(al.business_id), custId, custId, custId],
        );
      }
    }

    await setSyncStateValue(db, 'last_server_seq', String(latestSeq));
    await setSyncStateValue(db, 'last_synced_at', new Date().toISOString());
  });

  return abortedDueToSessionChange ? 0 : latestSeq;
}

function voidableParams(row: Record<string, unknown>, baseParams: SqlBindValue[]): SqlBindValue[] {
  return [
    ...baseParams,
    boolToInt(row.is_voided),
    (row.voided_at as string | null) ?? null,
    (row.voided_by as string | null) ?? null,
    (row.voided_device_id as string | null) ?? null,
    (row.void_reason as string | null) ?? null,
    Number(row.server_seq ?? 0),
  ];
}

export class SyncEngine {
  private inFlightPromise: Promise<SyncRunResult> | null = null;

  constructor(
    private readonly db: SqliteDriver,
    private readonly supabase: SupabaseClient,
  ) {}

  async syncNow(params: {
    readonly businessId: string;
    readonly deviceId: string;
    readonly forceRetryDue?: boolean;
  }): Promise<SyncRunResult> {
    if (this.inFlightPromise) {
      return this.inFlightPromise;
    }

    this.inFlightPromise = this.executeSync(params).finally(() => {
      this.inFlightPromise = null;
    });
    return this.inFlightPromise;
  }

  private async executeSync(params: {
    readonly businessId: string;
    readonly deviceId: string;
    readonly forceRetryDue?: boolean;
  }): Promise<SyncRunResult> {
    let pushedCount = 0;
    let forceFullPullAfterReset = false;
    const initialActiveBusinessId = await getSyncStateValue(this.db, 'active_business_id');
    const localResetEpoch =
      Number.parseInt((await getSyncStateValue(this.db, 'reset_epoch')) ?? '0', 10) || 0;

    // Reset any stale IN_FLIGHT rows left behind by a mid-sync crash/app close
    await this.db.runAsync(
      `UPDATE sync_outbox SET status = 'PENDING' WHERE business_id = ? AND status = 'IN_FLIGHT';`,
      [params.businessId],
    );

    const nowIso = new Date().toISOString();
    const dueOps = await this.db.getAllAsync<SyncOutboxRow>(
      params.forceRetryDue
        ? `SELECT * FROM sync_outbox WHERE business_id = ? AND status IN ('PENDING', 'FAILED_RETRYABLE', 'BLOCKED_REVOKED') ORDER BY local_seq ASC LIMIT ?;`
        : `SELECT * FROM sync_outbox WHERE business_id = ? AND status IN ('PENDING', 'FAILED_RETRYABLE') AND (next_retry_at IS NULL OR next_retry_at <= ?) ORDER BY local_seq ASC LIMIT ?;`,
      params.forceRetryDue
        ? [params.businessId, MAX_BATCH_SIZE]
        : [params.businessId, nowIso, MAX_BATCH_SIZE],
    );

    // 1. Ordered FIFO Push
    if (dueOps.length > 0) {
      const opIds = dueOps.map((o) => o.op_id);
      const placeholders = opIds.map(() => '?').join(',');

      await this.db.runAsync(
        `UPDATE sync_outbox SET status = 'IN_FLIGHT' WHERE business_id = ? AND op_id IN (${placeholders});`,
        [params.businessId, ...opIds],
      );

      const rpcPayload = dueOps.map((row) => ({
        op_id: row.op_id,
        entity_type: row.entity_type,
        entity_id: row.entity_id,
        op_type: row.op_type,
        payload: JSON.parse(row.payload_json) as Record<string, unknown>,
      }));

      const { data: pushData, error: pushErr } = await this.supabase.rpc('sync_push_operations', {
        p_business_id: params.businessId,
        p_device_id: params.deviceId,
        p_ops: rpcPayload,
        p_reset_epoch: localResetEpoch,
      });

      if (pushErr) {
        const message = pushErr.message || 'Push sync failed';
        if (isResetEpochMismatchError(message)) {
          // Server test data was reset: pull from seq 0 to reconcile epoch & clear stale outbox
          forceFullPullAfterReset = true;
        } else {
          const revoked = isRevokedDeviceError(message);

          if (revoked) {
            await this.db.withTransactionAsync(async () => {
              await setSyncStateValue(this.db, 'device_revoked', '1');
              await this.db.runAsync(
                `UPDATE sync_outbox
                 SET status = 'BLOCKED_REVOKED',
                     last_error = ?
                 WHERE business_id = ? AND op_id IN (${placeholders});`,
                [message, params.businessId, ...opIds],
              );
            });
          } else {
            // Transient / network error: preserve all unsynced records with exponential backoff
            await this.db.withTransactionAsync(async () => {
              for (const op of dueOps) {
                const nextRetryCount = op.retry_count + 1;
                const nextRetryAt = new Date(
                  Date.now() + computeBackoffMs(nextRetryCount),
                ).toISOString();
                await this.db.runAsync(
                  `UPDATE sync_outbox
                   SET status = 'FAILED_RETRYABLE',
                       retry_count = ?,
                       next_retry_at = ?,
                       last_error = ?
                   WHERE business_id = ? AND op_id = ?;`,
                  [nextRetryCount, nextRetryAt, message, params.businessId, op.op_id],
                );
              }
            });
          }

          const remaining = await this.countOutbox(params.businessId);
          return {
            status: revoked ? 'DEVICE_REVOKED' : 'ERROR_RETRYABLE',
            pushedCount: 0,
            pulledSeq: Number((await getSyncStateValue(this.db, 'last_server_seq')) ?? '0'),
            remainingOutboxCount: remaining,
            lastSyncedAt: await getSyncStateValue(this.db, 'last_synced_at'),
            errorMessage: message,
          };
        }
      }

      if (!forceFullPullAfterReset) {
        // Remove confirmed APPLIED / ALREADY_APPLIED items from outbox atomically
        const results = (pushData as { results?: PushOpResult[] } | null)?.results ?? [];
        const confirmedOpIds = results
          .filter((r) => r.status === 'APPLIED' || r.status === 'ALREADY_APPLIED')
          .map((r) => r.op_id);

        if (confirmedOpIds.length > 0) {
          const delPlaceholders = confirmedOpIds.map(() => '?').join(',');
          await this.db.runAsync(
            `DELETE FROM sync_outbox WHERE business_id = ? AND op_id IN (${delPlaceholders});`,
            [params.businessId, ...confirmedOpIds],
          );
          pushedCount = confirmedOpIds.length;
        }

        const stillActiveBiz = await getSyncStateValue(this.db, 'active_business_id');
        if (!stillActiveBiz || stillActiveBiz === params.businessId) {
          const localBizExists = await this.db.getFirstAsync<{ id: string }>(
            `SELECT id FROM businesses WHERE id = ? LIMIT 1;`,
            [params.businessId],
          );
          if (localBizExists) {
            await setSyncStateValue(this.db, 'device_revoked', '0');
          }
        }
      }
    }

    // 2. Incremental Pull using monotonic server_seq cursor
    const lastSeqStr = (await getSyncStateValue(this.db, 'last_server_seq')) ?? '0';
    let effectiveAfterSeq = forceFullPullAfterReset ? 0 : Number.parseInt(lastSeqStr, 10) || 0;

    let { data: pullData, error: pullErr } = await this.supabase.rpc('sync_pull_changes', {
      p_business_id: params.businessId,
      p_device_id: params.deviceId,
      p_after_seq: effectiveAfterSeq,
    });

    if (pullErr) {
      const message = pullErr.message || 'Pull sync failed';
      const revoked = isRevokedDeviceError(message);
      if (revoked) {
        await setSyncStateValue(this.db, 'device_revoked', '1');
      }
      return {
        status: revoked ? 'DEVICE_REVOKED' : 'ERROR_RETRYABLE',
        pushedCount,
        pulledSeq: effectiveAfterSeq,
        remainingOutboxCount: await this.countOutbox(params.businessId),
        lastSyncedAt: await getSyncStateValue(this.db, 'last_synced_at'),
        errorMessage: message,
      };
    }

    const serverResetEpoch = Number(
      (pullData as Record<string, unknown> | null)?.reset_epoch ?? localResetEpoch,
    );
    if (serverResetEpoch > localResetEpoch) {
      await resetLocalBusinessTestData(this.db, params.businessId, serverResetEpoch);
      if (effectiveAfterSeq > 0) {
        effectiveAfterSeq = 0;
        const freshPull = await this.supabase.rpc('sync_pull_changes', {
          p_business_id: params.businessId,
          p_device_id: params.deviceId,
          p_after_seq: 0,
        });
        if (!freshPull.error) {
          pullData = freshPull.data;
        }
      }
    }

    // Protect any remaining unsynced local entity IDs from being overwritten during pull
    const remainingRows = await this.db.getAllAsync<{ entity_id: string }>(
      `SELECT DISTINCT entity_id FROM sync_outbox WHERE business_id = ?;`,
      [params.businessId],
    );
    const pendingEntityIds = new Set(remainingRows.map((r) => r.entity_id));

    const newSeq = await applyPulledChanges(
      this.db,
      params.businessId,
      initialActiveBusinessId,
      (pullData ?? {}) as Record<string, unknown>,
      pendingEntityIds,
    );
    const remainingOutboxCount = await this.countOutbox(params.businessId);

    return {
      status: remainingOutboxCount > 0 ? 'OFFLINE_PENDING' : 'SYNCED',
      pushedCount,
      pulledSeq: newSeq,
      remainingOutboxCount,
      lastSyncedAt: await getSyncStateValue(this.db, 'last_synced_at'),
      errorMessage: null,
    };
  }

  private async countOutbox(businessId: string): Promise<number> {
    const row = await this.db.getFirstAsync<{ count: number }>(
      `SELECT COUNT(*) AS count FROM sync_outbox WHERE business_id = ?;`,
      [businessId],
    );
    return row ? Number(row.count) : 0;
  }
}

export const RESET_CONFIRMATION_PHRASE = 'DELETE ALL TEST DATA';

/**
 * Atomically resets all operational test data on Supabase via the owner-only
 * `reset_business_test_data` RPC, then wipes local SQLite operational tables & outbox.
 */
export async function executeResetAllTestData(params: {
  readonly db: SqliteDriver;
  readonly supabase: SupabaseClient;
  readonly businessId: string;
  readonly deviceId: string;
  readonly confirmationText: string;
}): Promise<{ readonly resetEpoch: number; readonly lastResetAt: string }> {
  if (params.confirmationText !== RESET_CONFIRMATION_PHRASE) {
    throw new Error(`Please type ${RESET_CONFIRMATION_PHRASE} to confirm.`);
  }

  const { data, error } = await params.supabase.rpc('reset_business_test_data', {
    p_business_id: params.businessId,
    p_device_id: params.deviceId,
    p_confirmation_text: params.confirmationText,
  });

  if (error) {
    throw error;
  }

  const payload = (data ?? {}) as { reset_epoch?: number; last_reset_at?: string };
  const resetEpoch = Number(payload.reset_epoch ?? 1);
  const lastResetAt = String(payload.last_reset_at ?? new Date().toISOString());

  await resetLocalBusinessTestData(params.db, params.businessId, resetEpoch);

  return { resetEpoch, lastResetAt };
}
