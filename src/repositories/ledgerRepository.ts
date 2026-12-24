import * as Crypto from 'expo-crypto';
import {
  removeSyncStateValue,
  setSyncStateValue,
  type SqlBindValue,
  type SqliteDriver,
  type SyncOutboxEntityType,
  type SyncOutboxOpType,
  type SyncOutboxRow,
} from '@/db';
import {
  computeSaleTotals,
  getTodayIstDate,
  normalizePlatesAndEggs,
  previewAccountPaymentSplit,
  totalEggsToPlatesAndEggs,
  type PaymentPreviewSplit,
} from '@/domain';

export type PaymentMethod = 'none' | 'cash' | 'upi' | 'bank_transfer' | 'cheque';
export type PaidPaymentMethod = Exclude<PaymentMethod, 'none'>;
export type CustomerType = 'retail_shop' | 'hotel' | 'bakery' | 'individual' | 'other';
export type StockAdjustmentType = 'increase' | 'decrease';
export type StockReasonCategory = 'breakage' | 'spoilage' | 'count_correction' | 'other';

export interface ActorContext {
  readonly businessId: string;
  readonly userId: string;
  readonly deviceId: string;
}

export interface ProvisionalStockSummary {
  readonly remainingEggs: number;
  readonly plates: number;
  readonly looseEggs: number;
  readonly isNegative: boolean;
  readonly isProvisional: boolean;
  readonly pendingOutboxCount: number;
}

export interface CustomerBalanceRow {
  readonly customer_id: string;
  readonly business_id: string;
  readonly name: string;
  readonly customer_type: CustomerType;
  readonly opening_balance_paise: number;
  readonly opening_balance_date: string | null;
  readonly total_sales_paise: number;
  readonly total_paid_at_sale_paise: number;
  readonly total_sales_outstanding_paise: number;
  readonly total_later_paid_paise: number;
  readonly net_balance_paise: number;
  readonly pending_amount_paise: number;
  readonly advance_credit_paise: number;
  readonly balance_status: 'PENDING' | 'SETTLED' | 'ADVANCE_CREDIT';
}

export interface TraderBalanceRow {
  readonly trader_id: string;
  readonly business_id: string;
  readonly name: string;
  readonly location: string;
  readonly opening_balance_paise: number;
  readonly opening_balance_date: string | null;
  readonly total_purchases_paise: number;
  readonly total_paid_at_purchase_paise: number;
  readonly total_purchases_outstanding_paise: number;
  readonly total_later_paid_paise: number;
  readonly net_balance_paise: number;
  readonly pending_payable_paise: number;
  readonly advance_paid_paise: number;
  readonly balance_status: 'PAYABLE' | 'SETTLED' | 'ADVANCE_PAID';
}

export interface ProvisionalPaymentPreview extends PaymentPreviewSplit {
  readonly isProvisional: true;
  readonly pendingOutboxCount: number;
}

function normalizePhone(phone?: string | null): string | null {
  if (!phone) return null;
  const digits = phone.replace(/[^0-9]/g, '');
  return digits.length > 0 ? digits : null;
}

async function enqueueOutbox(
  db: SqliteDriver,
  params: {
    readonly businessId: string;
    readonly entityType: SyncOutboxEntityType;
    readonly entityId: string;
    readonly opType: SyncOutboxOpType;
    readonly payload: Record<string, unknown>;
    readonly createdAt: string;
  },
): Promise<string> {
  const opId = Crypto.randomUUID();
  await db.runAsync(
    `INSERT INTO sync_outbox (op_id, business_id, entity_type, entity_id, op_type, payload_json, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?);`,
    [
      opId,
      params.businessId,
      params.entityType,
      params.entityId,
      params.opType,
      JSON.stringify(params.payload),
      params.createdAt,
    ],
  );
  return opId;
}

/**
 * Seeds local business, membership, and device rows so SQLite foreign keys
 * (`devices`, `businesses`, `business_members`) are satisfied offline.
 */
export async function upsertLocalWorkspaceContext(
  db: SqliteDriver,
  params: {
    readonly business: {
      readonly id: string;
      readonly name: string;
      readonly name_ta: string | null;
      readonly username?: string | null;
      readonly eggs_per_plate?: number;
      readonly currency_code?: string;
      readonly timezone?: string;
      readonly created_at?: string;
    };
    readonly member: {
      readonly id: string;
      readonly user_id: string;
      readonly role: 'owner' | 'staff';
      readonly display_name: string;
      readonly created_at?: string;
    };
    readonly device: {
      readonly id: string;
      readonly device_name: string;
      readonly platform: 'ios' | 'android' | 'other';
      readonly app_version?: string | null;
      readonly created_at?: string;
    };
  },
): Promise<void> {
  const nowIso = new Date().toISOString();
  await db.withTransactionAsync(async () => {
    await db.runAsync(
      `INSERT INTO businesses (id, name, name_ta, username, eggs_per_plate, currency_code, timezone, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         name_ta = excluded.name_ta,
         username = COALESCE(excluded.username, businesses.username);`,
      [
        params.business.id,
        params.business.name,
        params.business.name_ta,
        params.business.username ?? null,
        params.business.eggs_per_plate ?? 30,
        params.business.currency_code ?? 'INR',
        params.business.timezone ?? 'Asia/Kolkata',
        params.business.created_at ?? nowIso,
      ],
    );

    await db.runAsync(
      `INSERT INTO business_members (id, business_id, user_id, role, display_name, is_active, created_at)
       VALUES (?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT(business_id, user_id) DO UPDATE SET
         role = excluded.role,
         display_name = excluded.display_name,
         is_active = 1;`,
      [
        params.member.id,
        params.business.id,
        params.member.user_id,
        params.member.role,
        params.member.display_name,
        params.member.created_at ?? nowIso,
      ],
    );

    await db.runAsync(
      `INSERT INTO devices (id, business_id, user_id, device_name, platform, app_version, is_active, last_synced_seq, last_seen_at, revoked_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, NULL, ?)
       ON CONFLICT(id) DO UPDATE SET
         user_id = excluded.user_id,
         device_name = excluded.device_name,
         platform = excluded.platform,
         app_version = excluded.app_version,
         last_seen_at = excluded.last_seen_at;`,
      [
        params.device.id,
        params.business.id,
        params.member.user_id,
        params.device.device_name,
        params.device.platform,
        params.device.app_version ?? null,
        nowIso,
        params.device.created_at ?? nowIso,
      ],
    );
  });
}

export async function updateLocalBusinessProfile(
  db: SqliteDriver,
  businessId: string,
  params: { readonly username: string | null; readonly name: string },
): Promise<void> {
  await db.runAsync(`UPDATE businesses SET username = ?, name = ? WHERE id = ?;`, [
    params.username,
    params.name,
    businessId,
  ]);
}

// ============================================================================
// Customers & Customer Opening Balances
// ============================================================================

export async function createCustomer(
  db: SqliteDriver,
  actor: ActorContext,
  input: {
    readonly name: string;
    readonly customerType?: CustomerType;
    readonly phone?: string;
    readonly address?: string;
    readonly notes?: string;
  },
): Promise<{ readonly id: string; readonly idempotencyKey: string }> {
  const id = Crypto.randomUUID();
  const idempotencyKey = Crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const trimmedName = input.name.trim();
  const customerType = input.customerType ?? 'retail_shop';
  const phone = input.phone?.trim() || null;
  const phoneNormalized = normalizePhone(phone);
  const address = input.address?.trim() || null;
  const notes = input.notes?.trim() || null;

  await db.withTransactionAsync(async () => {
    await db.runAsync(
      `INSERT INTO customers (
        id, business_id, name, customer_type, phone, phone_normalized,
        address, notes, is_active, version, idempotency_key, created_by, device_id, created_at, updated_at, server_seq
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, 0);`,
      [
        id,
        actor.businessId,
        trimmedName,
        customerType,
        phone,
        phoneNormalized,
        address,
        notes,
        idempotencyKey,
        actor.userId,
        actor.deviceId,
        nowIso,
        nowIso,
      ],
    );

    await enqueueOutbox(db, {
      businessId: actor.businessId,
      entityType: 'customer',
      entityId: id,
      opType: 'CREATE',
      createdAt: nowIso,
      payload: {
        name: trimmedName,
        customer_type: customerType,
        phone,
        phone_normalized: phoneNormalized,
        address,
        notes,
        idempotency_key: idempotencyKey,
        created_at: nowIso,
      },
    });
  });

  return { id, idempotencyKey };
}

export async function setCustomerOpeningBalance(
  db: SqliteDriver,
  actor: ActorContext,
  input: {
    readonly customerId: string;
    readonly openingDate?: string;
    readonly amountPaise: number;
    readonly notes?: string;
  },
): Promise<{ readonly id: string }> {
  const id = Crypto.randomUUID();
  const idempotencyKey = Crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const openingDate = input.openingDate ?? getTodayIstDate();
  const notes = input.notes?.trim() || null;

  await db.withTransactionAsync(async () => {
    await db.runAsync(
      `INSERT INTO customer_opening_balances (
        id, business_id, customer_id, opening_date, amount_paise, notes,
        idempotency_key, created_by, device_id, created_at, is_voided, server_seq
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0);`,
      [
        id,
        actor.businessId,
        input.customerId,
        openingDate,
        input.amountPaise,
        notes,
        idempotencyKey,
        actor.userId,
        actor.deviceId,
        nowIso,
      ],
    );

    await enqueueOutbox(db, {
      businessId: actor.businessId,
      entityType: 'customer_opening_balance',
      entityId: id,
      opType: 'CREATE',
      createdAt: nowIso,
      payload: {
        customer_id: input.customerId,
        opening_date: openingDate,
        amount_paise: input.amountPaise,
        notes,
        idempotency_key: idempotencyKey,
        created_at: nowIso,
      },
    });
  });

  return { id };
}

// ============================================================================
// Traders & Trader Opening Balances
// ============================================================================

export async function createTrader(
  db: SqliteDriver,
  actor: ActorContext,
  input: {
    readonly name: string;
    readonly location?: string;
    readonly phone?: string;
    readonly notes?: string;
  },
): Promise<{ readonly id: string; readonly idempotencyKey: string }> {
  const id = Crypto.randomUUID();
  const idempotencyKey = Crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const trimmedName = input.name.trim();
  const location = input.location?.trim() || 'Namakkal';
  const phone = input.phone?.trim() || null;
  const phoneNormalized = normalizePhone(phone);
  const notes = input.notes?.trim() || null;

  await db.withTransactionAsync(async () => {
    await db.runAsync(
      `INSERT INTO traders (
        id, business_id, name, location, phone, phone_normalized, notes,
        is_active, version, idempotency_key, created_by, device_id, created_at, updated_at, server_seq
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, 0);`,
      [
        id,
        actor.businessId,
        trimmedName,
        location,
        phone,
        phoneNormalized,
        notes,
        idempotencyKey,
        actor.userId,
        actor.deviceId,
        nowIso,
        nowIso,
      ],
    );

    await enqueueOutbox(db, {
      businessId: actor.businessId,
      entityType: 'trader',
      entityId: id,
      opType: 'CREATE',
      createdAt: nowIso,
      payload: {
        name: trimmedName,
        location,
        phone,
        phone_normalized: phoneNormalized,
        notes,
        idempotency_key: idempotencyKey,
        created_at: nowIso,
      },
    });
  });

  return { id, idempotencyKey };
}

export async function setTraderOpeningBalance(
  db: SqliteDriver,
  actor: ActorContext,
  input: {
    readonly traderId: string;
    readonly openingDate?: string;
    readonly amountPaise: number;
    readonly notes?: string;
  },
): Promise<{ readonly id: string }> {
  const id = Crypto.randomUUID();
  const idempotencyKey = Crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const openingDate = input.openingDate ?? getTodayIstDate();
  const notes = input.notes?.trim() || null;

  await db.withTransactionAsync(async () => {
    await db.runAsync(
      `INSERT INTO trader_opening_balances (
        id, business_id, trader_id, opening_date, amount_paise, notes,
        idempotency_key, created_by, device_id, created_at, is_voided, server_seq
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0);`,
      [
        id,
        actor.businessId,
        input.traderId,
        openingDate,
        input.amountPaise,
        notes,
        idempotencyKey,
        actor.userId,
        actor.deviceId,
        nowIso,
      ],
    );

    await enqueueOutbox(db, {
      businessId: actor.businessId,
      entityType: 'trader_opening_balance',
      entityId: id,
      opType: 'CREATE',
      createdAt: nowIso,
      payload: {
        trader_id: input.traderId,
        opening_date: openingDate,
        amount_paise: input.amountPaise,
        notes,
        idempotency_key: idempotencyKey,
        created_at: nowIso,
      },
    });
  });

  return { id };
}

// ============================================================================
// Stock Opening & Manual Stock Adjustments
// ============================================================================

export async function setStockOpening(
  db: SqliteDriver,
  actor: ActorContext,
  input: {
    readonly plates: number;
    readonly looseEggs: number;
    readonly openingDate?: string;
    readonly notes?: string;
  },
): Promise<{ readonly id: string; readonly openingEggs: number }> {
  const id = Crypto.randomUUID();
  const idempotencyKey = Crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const openingDate = input.openingDate ?? getTodayIstDate();
  const normalized = normalizePlatesAndEggs(input.plates, input.looseEggs);
  const notes = input.notes?.trim() || null;

  await db.withTransactionAsync(async () => {
    await db.runAsync(
      `INSERT INTO stock_openings (
        id, business_id, plates_count, loose_eggs_count, opening_eggs, opening_date, notes,
        idempotency_key, created_by, device_id, created_at, is_voided, server_seq
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0);`,
      [
        id,
        actor.businessId,
        normalized.plates,
        normalized.looseEggs,
        normalized.totalEggs,
        openingDate,
        notes,
        idempotencyKey,
        actor.userId,
        actor.deviceId,
        nowIso,
      ],
    );

    await enqueueOutbox(db, {
      businessId: actor.businessId,
      entityType: 'stock_opening',
      entityId: id,
      opType: 'CREATE',
      createdAt: nowIso,
      payload: {
        plates_count: normalized.plates,
        loose_eggs_count: normalized.looseEggs,
        opening_date: openingDate,
        notes,
        idempotency_key: idempotencyKey,
        created_at: nowIso,
      },
    });
  });

  return { id, openingEggs: normalized.totalEggs };
}

export async function createStockAdjustment(
  db: SqliteDriver,
  actor: ActorContext,
  input: {
    readonly adjustmentType: StockAdjustmentType;
    readonly plates: number;
    readonly looseEggs: number;
    readonly reasonCategory: StockReasonCategory;
    readonly reasonNotes: string;
    readonly adjustmentDate?: string;
  },
): Promise<{ readonly id: string; readonly signedDeltaEggs: number }> {
  const id = Crypto.randomUUID();
  const idempotencyKey = Crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const adjustmentDate = input.adjustmentDate ?? getTodayIstDate();
  const normalized = normalizePlatesAndEggs(input.plates, input.looseEggs);
  if (normalized.totalEggs <= 0) {
    throw new Error('Stock adjustment quantity must be greater than 0');
  }
  const reasonNotes = input.reasonNotes.trim();
  if (!reasonNotes) {
    throw new Error('Reason notes are mandatory for stock adjustments');
  }
  const signedDeltaEggs =
    input.adjustmentType === 'increase' ? normalized.totalEggs : -normalized.totalEggs;

  await db.withTransactionAsync(async () => {
    await db.runAsync(
      `INSERT INTO stock_adjustments (
        id, business_id, adjustment_date, occurred_at, adjustment_type,
        plates_count, loose_eggs_count, total_eggs, signed_delta_eggs,
        reason_category, reason_notes, idempotency_key, created_by, device_id, created_at, is_voided, server_seq
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0);`,
      [
        id,
        actor.businessId,
        adjustmentDate,
        nowIso,
        input.adjustmentType,
        normalized.plates,
        normalized.looseEggs,
        normalized.totalEggs,
        signedDeltaEggs,
        input.reasonCategory,
        reasonNotes,
        idempotencyKey,
        actor.userId,
        actor.deviceId,
        nowIso,
      ],
    );

    await enqueueOutbox(db, {
      businessId: actor.businessId,
      entityType: 'stock_adjustment',
      entityId: id,
      opType: 'CREATE',
      createdAt: nowIso,
      payload: {
        adjustment_date: adjustmentDate,
        occurred_at: nowIso,
        adjustment_type: input.adjustmentType,
        plates_count: normalized.plates,
        loose_eggs_count: normalized.looseEggs,
        reason_category: input.reasonCategory,
        reason_notes: reasonNotes,
        idempotency_key: idempotencyKey,
        created_at: nowIso,
      },
    });
  });

  return { id, signedDeltaEggs };
}

// ============================================================================
// Purchases & Trader Payments (Option 2)
// ============================================================================

export async function createPurchase(
  db: SqliteDriver,
  actor: ActorContext,
  input: {
    readonly traderId: string;
    readonly plates: number;
    readonly looseEggs: number;
    readonly totalAmountPaise: number;
    readonly paymentMadePaise?: number;
    readonly paymentMethod?: PaymentMethod;
    readonly purchaseDate?: string;
    readonly notes?: string;
  },
): Promise<{
  readonly id: string;
  readonly totalEggs: number;
  readonly outstandingAmountPaise: number;
}> {
  const id = Crypto.randomUUID();
  const idempotencyKey = Crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const purchaseDate = input.purchaseDate ?? getTodayIstDate();
  const normalized = normalizePlatesAndEggs(input.plates, input.looseEggs);
  const paymentMadePaise = input.paymentMadePaise ?? 0;
  const paymentMethod: PaymentMethod =
    paymentMadePaise === 0 ? 'none' : (input.paymentMethod ?? 'cash');
  if (paymentMadePaise > 0 && paymentMethod === 'none') {
    throw new Error('Payment method is required when paymentMadePaise > 0');
  }
  const outstandingAmountPaise = input.totalAmountPaise - paymentMadePaise;
  const notes = input.notes?.trim() || null;

  await db.withTransactionAsync(async () => {
    await db.runAsync(
      `INSERT INTO purchases (
        id, business_id, trader_id, purchase_date, occurred_at,
        plates_count, loose_eggs_count, total_eggs, total_amount_paise,
        payment_made_paise, outstanding_amount_paise, payment_method, notes,
        idempotency_key, created_by, device_id, created_at, is_voided, server_seq
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0);`,
      [
        id,
        actor.businessId,
        input.traderId,
        purchaseDate,
        nowIso,
        normalized.plates,
        normalized.looseEggs,
        normalized.totalEggs,
        input.totalAmountPaise,
        paymentMadePaise,
        outstandingAmountPaise,
        paymentMethod,
        notes,
        idempotencyKey,
        actor.userId,
        actor.deviceId,
        nowIso,
      ],
    );

    await enqueueOutbox(db, {
      businessId: actor.businessId,
      entityType: 'purchase',
      entityId: id,
      opType: 'CREATE',
      createdAt: nowIso,
      payload: {
        trader_id: input.traderId,
        purchase_date: purchaseDate,
        occurred_at: nowIso,
        plates_count: normalized.plates,
        loose_eggs_count: normalized.looseEggs,
        total_amount_paise: input.totalAmountPaise,
        payment_made_paise: paymentMadePaise,
        payment_method: paymentMethod,
        notes,
        idempotency_key: idempotencyKey,
        created_at: nowIso,
      },
    });
  });

  return { id, totalEggs: normalized.totalEggs, outstandingAmountPaise };
}

export async function createTraderPayment(
  db: SqliteDriver,
  actor: ActorContext,
  input: {
    readonly traderId: string;
    readonly amountPaise: number;
    readonly paymentMethod: PaidPaymentMethod;
    readonly paymentDate?: string;
    readonly referenceNo?: string;
    readonly notes?: string;
  },
): Promise<{ readonly id: string }> {
  const id = Crypto.randomUUID();
  const idempotencyKey = Crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const paymentDate = input.paymentDate ?? getTodayIstDate();
  const referenceNo = input.referenceNo?.trim() || null;
  const notes = input.notes?.trim() || null;

  await db.withTransactionAsync(async () => {
    await db.runAsync(
      `INSERT INTO trader_payments (
        id, business_id, trader_id, payment_date, occurred_at,
        amount_paise, payment_method, reference_no, notes,
        idempotency_key, created_by, device_id, created_at, is_voided, server_seq
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0);`,
      [
        id,
        actor.businessId,
        input.traderId,
        paymentDate,
        nowIso,
        input.amountPaise,
        input.paymentMethod,
        referenceNo,
        notes,
        idempotencyKey,
        actor.userId,
        actor.deviceId,
        nowIso,
      ],
    );

    await enqueueOutbox(db, {
      businessId: actor.businessId,
      entityType: 'trader_payment',
      entityId: id,
      opType: 'CREATE',
      createdAt: nowIso,
      payload: {
        trader_id: input.traderId,
        payment_date: paymentDate,
        occurred_at: nowIso,
        amount_paise: input.amountPaise,
        payment_method: input.paymentMethod,
        reference_no: referenceNo,
        notes,
        idempotency_key: idempotencyKey,
        created_at: nowIso,
      },
    });
  });

  return { id };
}

// ============================================================================
// Sales & Customer Payments (Option 2)
// ============================================================================

export async function createSale(
  db: SqliteDriver,
  actor: ActorContext,
  input: {
    readonly customerId: string;
    readonly plates: number;
    readonly looseEggs: number;
    readonly unitPricePaise: number;
    readonly paymentReceivedPaise?: number;
    readonly paymentMethod?: PaymentMethod;
    readonly saleDate?: string;
    readonly notes?: string;
  },
): Promise<{
  readonly id: string;
  readonly idempotencyKey: string;
  readonly totalEggs: number;
  readonly totalAmountPaise: number;
  readonly outstandingAmountPaise: number;
}> {
  const id = Crypto.randomUUID();
  const idempotencyKey = Crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const saleDate = input.saleDate ?? getTodayIstDate();
  const normalized = normalizePlatesAndEggs(input.plates, input.looseEggs);
  const paymentReceivedPaise = input.paymentReceivedPaise ?? 0;
  const totals = computeSaleTotals(
    normalized.totalEggs,
    input.unitPricePaise,
    paymentReceivedPaise,
  );
  const paymentMethod: PaymentMethod =
    totals.paymentReceivedPaise === 0 ? 'none' : (input.paymentMethod ?? 'cash');
  if (totals.paymentReceivedPaise > 0 && paymentMethod === 'none') {
    throw new Error('Payment method is required when paymentReceivedPaise > 0');
  }
  const notes = input.notes?.trim() || null;

  await db.withTransactionAsync(async () => {
    const customerRow = await db.getFirstAsync<{ is_active: number }>(
      `SELECT is_active FROM customers WHERE id = ? AND business_id = ?;`,
      [input.customerId, actor.businessId],
    );
    if (!customerRow) {
      throw new Error('Customer not found');
    }
    if (Number(customerRow.is_active) !== 1) {
      throw new Error('Cannot create sale for an archived customer');
    }

    await db.runAsync(
      `INSERT INTO sales (
        id, business_id, customer_id, sale_date, occurred_at,
        plates_count, loose_eggs_count, total_eggs, unit_price_paise, total_amount_paise,
        payment_received_paise, outstanding_amount_paise, payment_method, notes,
        idempotency_key, created_by, device_id, created_at, is_voided, server_seq
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0);`,
      [
        id,
        actor.businessId,
        input.customerId,
        saleDate,
        nowIso,
        normalized.plates,
        normalized.looseEggs,
        normalized.totalEggs,
        input.unitPricePaise,
        totals.totalAmountPaise,
        totals.paymentReceivedPaise,
        totals.outstandingAmountPaise,
        paymentMethod,
        notes,
        idempotencyKey,
        actor.userId,
        actor.deviceId,
        nowIso,
      ],
    );

    await enqueueOutbox(db, {
      businessId: actor.businessId,
      entityType: 'sale',
      entityId: id,
      opType: 'CREATE',
      createdAt: nowIso,
      payload: {
        customer_id: input.customerId,
        sale_date: saleDate,
        occurred_at: nowIso,
        plates_count: normalized.plates,
        loose_eggs_count: normalized.looseEggs,
        unit_price_paise: input.unitPricePaise,
        payment_received_paise: totals.paymentReceivedPaise,
        payment_method: paymentMethod,
        notes,
        idempotency_key: idempotencyKey,
        created_at: nowIso,
      },
    });
  });

  return {
    id,
    idempotencyKey,
    totalEggs: normalized.totalEggs,
    totalAmountPaise: totals.totalAmountPaise,
    outstandingAmountPaise: totals.outstandingAmountPaise,
  };
}

export async function createCustomerPayment(
  db: SqliteDriver,
  actor: ActorContext,
  input: {
    readonly customerId: string;
    readonly amountPaise: number;
    readonly paymentMethod: PaidPaymentMethod;
    readonly paymentDate?: string;
    readonly referenceNo?: string;
    readonly notes?: string;
  },
): Promise<{ readonly id: string; readonly idempotencyKey: string }> {
  const id = Crypto.randomUUID();
  const idempotencyKey = Crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const paymentDate = input.paymentDate ?? getTodayIstDate();
  const referenceNo = input.referenceNo?.trim() || null;
  const notes = input.notes?.trim() || null;

  await db.withTransactionAsync(async () => {
    await db.runAsync(
      `INSERT INTO customer_payments (
        id, business_id, customer_id, payment_date, occurred_at,
        amount_paise, payment_method, reference_no, notes,
        idempotency_key, created_by, device_id, created_at, is_voided, server_seq
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0);`,
      [
        id,
        actor.businessId,
        input.customerId,
        paymentDate,
        nowIso,
        input.amountPaise,
        input.paymentMethod,
        referenceNo,
        notes,
        idempotencyKey,
        actor.userId,
        actor.deviceId,
        nowIso,
      ],
    );

    await enqueueOutbox(db, {
      businessId: actor.businessId,
      entityType: 'customer_payment',
      entityId: id,
      opType: 'CREATE',
      createdAt: nowIso,
      payload: {
        customer_id: input.customerId,
        payment_date: paymentDate,
        occurred_at: nowIso,
        amount_paise: input.amountPaise,
        payment_method: input.paymentMethod,
        reference_no: referenceNo,
        notes,
        idempotency_key: idempotencyKey,
        created_at: nowIso,
      },
    });
  });

  return { id, idempotencyKey };
}

// ============================================================================
// Immutable Financial Voiding (Preserves original record + recalculates)
// ============================================================================

type VoidableEntityType =
  | 'customer_opening_balance'
  | 'trader_opening_balance'
  | 'stock_opening'
  | 'stock_adjustment'
  | 'purchase'
  | 'trader_payment'
  | 'sale'
  | 'customer_payment';

const VOID_TABLE_MAP: Record<VoidableEntityType, string> = {
  customer_opening_balance: 'customer_opening_balances',
  trader_opening_balance: 'trader_opening_balances',
  stock_opening: 'stock_openings',
  stock_adjustment: 'stock_adjustments',
  purchase: 'purchases',
  trader_payment: 'trader_payments',
  sale: 'sales',
  customer_payment: 'customer_payments',
};

export async function voidFinancialRecord(
  db: SqliteDriver,
  actor: ActorContext,
  params: {
    readonly entityType: VoidableEntityType;
    readonly entityId: string;
    readonly voidReason: string;
  },
): Promise<void> {
  const reason = params.voidReason.trim();
  if (!reason) {
    throw new Error('voidReason is mandatory when voiding a financial record');
  }

  const tableName = VOID_TABLE_MAP[params.entityType];
  const nowIso = new Date().toISOString();

  await db.withTransactionAsync(async () => {
    const res = await db.runAsync(
      `UPDATE ${tableName}
       SET is_voided = 1,
           voided_at = ?,
           voided_by = ?,
           voided_device_id = ?,
           void_reason = ?
       WHERE id = ? AND business_id = ? AND is_voided = 0;`,
      [nowIso, actor.userId, actor.deviceId, reason, params.entityId, actor.businessId],
    );

    if (res.changes === 0) {
      throw new Error(
        `Active ${params.entityType} (${params.entityId}) not found or already voided`,
      );
    }

    await enqueueOutbox(db, {
      businessId: actor.businessId,
      entityType: params.entityType,
      entityId: params.entityId,
      opType: 'VOID',
      createdAt: nowIso,
      payload: {
        void_reason: reason,
      },
    });
  });
}

// ============================================================================
// Local Derived Queries & Provisional Previews
// ============================================================================

export async function getPendingOutboxCount(db: SqliteDriver, businessId: string): Promise<number> {
  const row = await db.getFirstAsync<{ count: number }>(
    `SELECT COUNT(*) AS count FROM sync_outbox WHERE business_id = ?;`,
    [businessId],
  );
  return row ? Number(row.count) : 0;
}

export async function listOutboxOperations(
  db: SqliteDriver,
  businessId: string,
): Promise<SyncOutboxRow[]> {
  return db.getAllAsync<SyncOutboxRow>(
    `SELECT * FROM sync_outbox WHERE business_id = ? ORDER BY local_seq ASC;`,
    [businessId],
  );
}

export async function getCurrentStock(
  db: SqliteDriver,
  businessId: string,
): Promise<ProvisionalStockSummary> {
  const [stockRow, pendingOutboxCount] = await Promise.all([
    db.getFirstAsync<{ remaining_eggs: number }>(
      `SELECT remaining_eggs FROM v_current_stock WHERE business_id = ?;`,
      [businessId],
    ),
    getPendingOutboxCount(db, businessId),
  ]);

  const remainingEggs = stockRow ? Number(stockRow.remaining_eggs) : 0;
  const breakdown = totalEggsToPlatesAndEggs(remainingEggs);

  return {
    remainingEggs,
    plates: breakdown.plates,
    looseEggs: breakdown.looseEggs,
    isNegative: breakdown.isNegative,
    isProvisional: pendingOutboxCount > 0,
    pendingOutboxCount,
  };
}

export type CustomerFilter = 'active' | 'archived' | 'all';

export async function getCustomerBalances(
  db: SqliteDriver,
  businessId: string,
  options: { readonly filter?: CustomerFilter } = {},
): Promise<{ readonly rows: CustomerBalanceRow[]; readonly isProvisional: boolean }> {
  const filter = options.filter ?? 'active';
  const activeClause =
    filter === 'active'
      ? 'AND c.is_active = 1'
      : filter === 'archived'
        ? 'AND c.is_active = 0'
        : '';

  const [rows, pendingOutboxCount] = await Promise.all([
    db.getAllAsync<CustomerBalanceRow>(
      `SELECT v.*
       FROM v_customer_balances v
       JOIN customers c ON c.id = v.customer_id AND c.business_id = v.business_id
       WHERE v.business_id = ? ${activeClause}
       ORDER BY v.pending_amount_paise DESC, v.name ASC;`,
      [businessId],
    ),
    getPendingOutboxCount(db, businessId),
  ]);
  return { rows, isProvisional: pendingOutboxCount > 0 };
}

export async function getTraderBalances(
  db: SqliteDriver,
  businessId: string,
): Promise<{ readonly rows: TraderBalanceRow[]; readonly isProvisional: boolean }> {
  const [rows, pendingOutboxCount] = await Promise.all([
    db.getAllAsync<TraderBalanceRow>(
      `SELECT * FROM v_trader_balances WHERE business_id = ? ORDER BY pending_payable_paise DESC, name ASC;`,
      [businessId],
    ),
    getPendingOutboxCount(db, businessId),
  ]);
  return { rows, isProvisional: pendingOutboxCount > 0 };
}

export async function previewCustomerPaymentProvisional(
  db: SqliteDriver,
  businessId: string,
  customerId: string,
  paymentAmountPaise: number,
): Promise<ProvisionalPaymentPreview> {
  const [row, pendingOutboxCount] = await Promise.all([
    db.getFirstAsync<{ net_balance_paise: number }>(
      `SELECT net_balance_paise FROM v_customer_balances WHERE business_id = ? AND customer_id = ?;`,
      [businessId, customerId],
    ),
    getPendingOutboxCount(db, businessId),
  ]);

  const currentNet = row ? Number(row.net_balance_paise) : 0;
  return {
    ...previewAccountPaymentSplit(currentNet, paymentAmountPaise),
    isProvisional: true,
    pendingOutboxCount,
  };
}

export async function previewTraderPaymentProvisional(
  db: SqliteDriver,
  businessId: string,
  traderId: string,
  paymentAmountPaise: number,
): Promise<ProvisionalPaymentPreview> {
  const [row, pendingOutboxCount] = await Promise.all([
    db.getFirstAsync<{ net_balance_paise: number }>(
      `SELECT net_balance_paise FROM v_trader_balances WHERE business_id = ? AND trader_id = ?;`,
      [businessId, traderId],
    ),
    getPendingOutboxCount(db, businessId),
  ]);

  const currentNet = row ? Number(row.net_balance_paise) : 0;
  return {
    ...previewAccountPaymentSplit(currentNet, paymentAmountPaise),
    isProvisional: true,
    pendingOutboxCount,
  };
}

export async function getSalesForBusiness(
  db: SqliteDriver,
  businessId: string,
): Promise<Record<string, SqlBindValue>[]> {
  return db.getAllAsync<Record<string, SqlBindValue>>(
    `SELECT * FROM sales WHERE business_id = ? ORDER BY occurred_at DESC;`,
    [businessId],
  );
}

// ============================================================================
// Phase 4 Master Updates & Detail / Dashboard Queries
// ============================================================================

export interface CustomerProfileRow {
  readonly id: string;
  readonly business_id: string;
  readonly name: string;
  readonly customer_type: CustomerType;
  readonly phone: string | null;
  readonly address: string | null;
  readonly notes: string | null;
  readonly is_active: number;
}

export interface TraderProfileRow {
  readonly id: string;
  readonly business_id: string;
  readonly name: string;
  readonly location: string;
  readonly phone: string | null;
  readonly notes: string | null;
  readonly is_active: number;
}

export interface OpeningBalanceRow {
  readonly id: string;
  readonly opening_date: string;
  readonly amount_paise: number;
  readonly notes: string | null;
}

export interface SaleListItem {
  readonly id: string;
  readonly customer_id: string;
  readonly customer_name: string;
  readonly sale_date: string;
  readonly occurred_at: string;
  readonly plates_count: number;
  readonly loose_eggs_count: number;
  readonly total_eggs: number;
  readonly unit_price_paise: number;
  readonly total_amount_paise: number;
  readonly payment_received_paise: number;
  readonly outstanding_amount_paise: number;
  readonly payment_method: PaymentMethod;
  readonly notes: string | null;
  readonly is_voided: number;
  readonly void_reason: string | null;
}

export interface PurchaseListItem {
  readonly id: string;
  readonly trader_id: string;
  readonly trader_name: string;
  readonly purchase_date: string;
  readonly occurred_at: string;
  readonly plates_count: number;
  readonly loose_eggs_count: number;
  readonly total_eggs: number;
  readonly total_amount_paise: number;
  readonly payment_made_paise: number;
  readonly outstanding_amount_paise: number;
  readonly payment_method: PaymentMethod;
  readonly notes: string | null;
  readonly is_voided: number;
  readonly void_reason: string | null;
}

export interface PartyPaymentRow {
  readonly id: string;
  readonly payment_date: string;
  readonly occurred_at: string;
  readonly amount_paise: number;
  readonly payment_method: PaidPaymentMethod;
  readonly reference_no: string | null;
  readonly notes: string | null;
  readonly is_voided: number;
  readonly void_reason: string | null;
}

export interface StockMovementRow {
  readonly id: string;
  readonly movement_type: 'OPENING' | 'PURCHASE' | 'SALE' | 'ADJUSTMENT';
  readonly business_date: string;
  readonly occurred_at: string;
  readonly plates_count: number;
  readonly loose_eggs_count: number;
  readonly signed_delta_eggs: number;
  readonly reference_note: string | null;
  readonly is_voided: number;
  readonly void_reason: string | null;
}

export interface AuditLogRow {
  readonly id: string;
  readonly category: string;
  readonly action: string;
  readonly entity_type: string | null;
  readonly details_json: string;
  readonly occurred_at: string;
}

export interface DashboardSummary {
  readonly stock: ProvisionalStockSummary;
  readonly todaySalesCount: number;
  readonly todaySalesTotalPaise: number;
  readonly todayCollectedPaise: number;
  readonly totalCustomerPendingPaise: number;
  readonly totalCustomerAdvancePaise: number;
  readonly totalTraderPayablePaise: number;
  readonly totalTraderAdvancePaise: number;
  readonly isProvisional: boolean;
  readonly pendingOutboxCount: number;
}

export async function updateCustomer(
  db: SqliteDriver,
  actor: ActorContext,
  input: {
    readonly customerId: string;
    readonly name: string;
    readonly customerType: CustomerType;
    readonly phone?: string;
    readonly address?: string;
    readonly notes?: string;
    readonly isActive?: boolean;
  },
): Promise<void> {
  const nowIso = new Date().toISOString();
  const name = input.name.trim();
  if (!name) throw new Error('Customer name is required');
  const phone = input.phone?.trim() || null;
  const phoneNormalized = normalizePhone(phone);
  const address = input.address?.trim() || null;
  const notes = input.notes?.trim() || null;
  const isActive = input.isActive ?? true;

  await db.withTransactionAsync(async () => {
    const res = await db.runAsync(
      `UPDATE customers
       SET name = ?, customer_type = ?, phone = ?, phone_normalized = ?,
           address = ?, notes = ?, is_active = ?, version = version + 1, updated_at = ?
       WHERE id = ? AND business_id = ?;`,
      [
        name,
        input.customerType,
        phone,
        phoneNormalized,
        address,
        notes,
        isActive ? 1 : 0,
        nowIso,
        input.customerId,
        actor.businessId,
      ],
    );
    if (res.changes === 0) throw new Error('Customer not found');

    await enqueueOutbox(db, {
      businessId: actor.businessId,
      entityType: 'customer',
      entityId: input.customerId,
      opType: 'UPDATE_MASTER',
      createdAt: nowIso,
      payload: {
        name,
        customer_type: input.customerType,
        phone,
        phone_normalized: phoneNormalized,
        address,
        notes,
        is_active: isActive,
      },
    });
  });
}

async function setCustomerActiveStatus(
  db: SqliteDriver,
  actor: ActorContext,
  customerId: string,
  isActive: boolean,
): Promise<void> {
  const nowIso = new Date().toISOString();
  await db.withTransactionAsync(async () => {
    const res = await db.runAsync(
      `UPDATE customers
       SET is_active = ?, version = version + 1, updated_at = ?
       WHERE id = ? AND business_id = ?;`,
      [isActive ? 1 : 0, nowIso, customerId, actor.businessId],
    );
    if (res.changes === 0) throw new Error('Customer not found');

    await enqueueOutbox(db, {
      businessId: actor.businessId,
      entityType: 'customer',
      entityId: customerId,
      opType: 'UPDATE_MASTER',
      createdAt: nowIso,
      payload: {
        is_active: isActive,
      },
    });
  });
}

export async function archiveCustomer(
  db: SqliteDriver,
  actor: ActorContext,
  customerId: string,
): Promise<void> {
  await setCustomerActiveStatus(db, actor, customerId, false);
}

export async function restoreCustomer(
  db: SqliteDriver,
  actor: ActorContext,
  customerId: string,
): Promise<void> {
  await setCustomerActiveStatus(db, actor, customerId, true);
}

export interface CustomerReferenceCounts {
  readonly salesCount: number;
  readonly paymentsCount: number;
  readonly openingsCount: number;
  readonly totalCount: number;
}

export async function getCustomerReferenceCounts(
  db: SqliteDriver,
  businessId: string,
  customerId: string,
): Promise<CustomerReferenceCounts> {
  const [salesRow, paymentsRow, openingsRow] = await Promise.all([
    db.getFirstAsync<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM sales WHERE business_id = ? AND customer_id = ?;`,
      [businessId, customerId],
    ),
    db.getFirstAsync<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM customer_payments WHERE business_id = ? AND customer_id = ?;`,
      [businessId, customerId],
    ),
    db.getFirstAsync<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM customer_opening_balances WHERE business_id = ? AND customer_id = ?;`,
      [businessId, customerId],
    ),
  ]);
  const salesCount = Number(salesRow?.cnt ?? 0);
  const paymentsCount = Number(paymentsRow?.cnt ?? 0);
  const openingsCount = Number(openingsRow?.cnt ?? 0);
  return {
    salesCount,
    paymentsCount,
    openingsCount,
    totalCount: salesCount + paymentsCount + openingsCount,
  };
}

export async function deleteCustomerIfUnused(
  db: SqliteDriver,
  actor: ActorContext,
  customerId: string,
): Promise<void> {
  const refs = await getCustomerReferenceCounts(db, actor.businessId, customerId);
  if (refs.totalCount > 0) {
    throw new Error(
      'Cannot permanently delete a customer with existing sales, payments, or opening balances. Archive them instead.',
    );
  }

  const nowIso = new Date().toISOString();
  await db.withTransactionAsync(async () => {
    const res = await db.runAsync(`DELETE FROM customers WHERE id = ? AND business_id = ?;`, [
      customerId,
      actor.businessId,
    ]);
    if (res.changes === 0) throw new Error('Customer not found');

    await enqueueOutbox(db, {
      businessId: actor.businessId,
      entityType: 'customer',
      entityId: customerId,
      opType: 'DELETE_MASTER',
      createdAt: nowIso,
      payload: {
        created_at: nowIso,
      },
    });
  });
}

export async function getCurrentUserBusinessRole(
  db: SqliteDriver,
  businessId: string,
  userId: string,
): Promise<'owner' | 'staff' | null> {
  const row = await db.getFirstAsync<{ role: 'owner' | 'staff' }>(
    `SELECT role FROM business_members WHERE business_id = ? AND user_id = ? AND is_active = 1 LIMIT 1;`,
    [businessId, userId],
  );
  return row?.role ?? null;
}

/**
 * Atomically wipes all operational business data and stale outbox items from local SQLite
 * after a server-confirmed test data reset, while preserving auth/device/workspace/language state.
 */
export async function resetLocalBusinessTestData(
  db: SqliteDriver,
  businessId: string,
  newResetEpoch: number,
): Promise<void> {
  await db.withTransactionAsync(async () => {
    await db.runAsync(`DELETE FROM audit_logs WHERE business_id = ?;`, [businessId]);
    await db.runAsync(`DELETE FROM customer_payments WHERE business_id = ?;`, [businessId]);
    await db.runAsync(`DELETE FROM sales WHERE business_id = ?;`, [businessId]);
    await db.runAsync(`DELETE FROM trader_payments WHERE business_id = ?;`, [businessId]);
    await db.runAsync(`DELETE FROM purchases WHERE business_id = ?;`, [businessId]);
    await db.runAsync(`DELETE FROM stock_adjustments WHERE business_id = ?;`, [businessId]);
    await db.runAsync(`DELETE FROM stock_openings WHERE business_id = ?;`, [businessId]);
    await db.runAsync(`DELETE FROM customer_opening_balances WHERE business_id = ?;`, [businessId]);
    await db.runAsync(`DELETE FROM trader_opening_balances WHERE business_id = ?;`, [businessId]);
    await db.runAsync(`DELETE FROM customers WHERE business_id = ?;`, [businessId]);
    await db.runAsync(`DELETE FROM traders WHERE business_id = ?;`, [businessId]);
    await db.runAsync(`DELETE FROM sync_outbox;`);

    await setSyncStateValue(db, 'last_server_seq', '0');
    await setSyncStateValue(db, 'last_synced_at', '');
    await setSyncStateValue(db, 'reset_epoch', String(newResetEpoch));
  });
}

/**
 * Completely clears all cached business, operational, and sync-cursor data from local SQLite
 * when signing out or switching accounts so the next account never sees the previous account's data.
 * Preserves `schema_version` and UI language preferences.
 */
export async function clearAllLocalBusinessData(db: SqliteDriver): Promise<void> {
  await db.withTransactionAsync(async () => {
    await db.runAsync(`DELETE FROM audit_logs;`);
    await db.runAsync(`DELETE FROM customer_payments;`);
    await db.runAsync(`DELETE FROM sales;`);
    await db.runAsync(`DELETE FROM trader_payments;`);
    await db.runAsync(`DELETE FROM purchases;`);
    await db.runAsync(`DELETE FROM stock_adjustments;`);
    await db.runAsync(`DELETE FROM stock_openings;`);
    await db.runAsync(`DELETE FROM customer_opening_balances;`);
    await db.runAsync(`DELETE FROM trader_opening_balances;`);
    await db.runAsync(`DELETE FROM customers;`);
    await db.runAsync(`DELETE FROM traders;`);
    await db.runAsync(`DELETE FROM devices;`);
    await db.runAsync(`DELETE FROM business_members;`);
    await db.runAsync(`DELETE FROM businesses;`);
    await db.runAsync(`DELETE FROM sync_outbox;`);

    await removeSyncStateValue(db, 'active_business_id');
    await removeSyncStateValue(db, 'active_user_id');
    await removeSyncStateValue(db, 'device_id');
    await removeSyncStateValue(db, 'device_revoked');
    await removeSyncStateValue(db, 'last_server_seq');
    await removeSyncStateValue(db, 'last_synced_at');
    await removeSyncStateValue(db, 'reset_epoch');
  });
}

export async function updateTrader(
  db: SqliteDriver,
  actor: ActorContext,
  input: {
    readonly traderId: string;
    readonly name: string;
    readonly location?: string;
    readonly phone?: string;
    readonly notes?: string;
    readonly isActive?: boolean;
  },
): Promise<void> {
  const nowIso = new Date().toISOString();
  const name = input.name.trim();
  if (!name) throw new Error('Trader name is required');
  const location = input.location?.trim() || 'Namakkal';
  const phone = input.phone?.trim() || null;
  const phoneNormalized = normalizePhone(phone);
  const notes = input.notes?.trim() || null;
  const isActive = input.isActive ?? true;

  await db.withTransactionAsync(async () => {
    const res = await db.runAsync(
      `UPDATE traders
       SET name = ?, location = ?, phone = ?, phone_normalized = ?,
           notes = ?, is_active = ?, version = version + 1, updated_at = ?
       WHERE id = ? AND business_id = ?;`,
      [
        name,
        location,
        phone,
        phoneNormalized,
        notes,
        isActive ? 1 : 0,
        nowIso,
        input.traderId,
        actor.businessId,
      ],
    );
    if (res.changes === 0) throw new Error('Trader not found');

    await enqueueOutbox(db, {
      businessId: actor.businessId,
      entityType: 'trader',
      entityId: input.traderId,
      opType: 'UPDATE_MASTER',
      createdAt: nowIso,
      payload: {
        name,
        location,
        phone,
        phone_normalized: phoneNormalized,
        notes,
        is_active: isActive,
      },
    });
  });
}

export async function getLastCustomerUnitPricePaise(
  db: SqliteDriver,
  businessId: string,
  customerId: string,
): Promise<number | null> {
  const row = await db.getFirstAsync<{ unit_price_paise: number }>(
    `SELECT unit_price_paise FROM sales
     WHERE business_id = ? AND customer_id = ? AND is_voided = 0
     ORDER BY occurred_at DESC LIMIT 1;`,
    [businessId, customerId],
  );
  return row ? Number(row.unit_price_paise) : null;
}

export async function getCustomerDetail(
  db: SqliteDriver,
  businessId: string,
  customerId: string,
): Promise<{
  readonly profile: CustomerProfileRow | null;
  readonly balance: CustomerBalanceRow | null;
  readonly activeOpening: OpeningBalanceRow | null;
  readonly sales: SaleListItem[];
  readonly payments: PartyPaymentRow[];
  readonly isProvisional: boolean;
}> {
  const [profile, balance, activeOpening, sales, payments, pendingCount] = await Promise.all([
    db.getFirstAsync<CustomerProfileRow>(
      `SELECT id, business_id, name, customer_type, phone, address, notes, is_active
       FROM customers WHERE business_id = ? AND id = ?;`,
      [businessId, customerId],
    ),
    db.getFirstAsync<CustomerBalanceRow>(
      `SELECT * FROM v_customer_balances WHERE business_id = ? AND customer_id = ?;`,
      [businessId, customerId],
    ),
    db.getFirstAsync<OpeningBalanceRow>(
      `SELECT id, opening_date, amount_paise, notes
       FROM customer_opening_balances
       WHERE business_id = ? AND customer_id = ? AND is_voided = 0 LIMIT 1;`,
      [businessId, customerId],
    ),
    db.getAllAsync<SaleListItem>(
      `SELECT s.*, c.name AS customer_name
       FROM sales s
       JOIN customers c ON c.id = s.customer_id
       WHERE s.business_id = ? AND s.customer_id = ?
       ORDER BY s.occurred_at DESC LIMIT 50;`,
      [businessId, customerId],
    ),
    db.getAllAsync<PartyPaymentRow>(
      `SELECT id, payment_date, occurred_at, amount_paise, payment_method, reference_no, notes, is_voided, void_reason
       FROM customer_payments
       WHERE business_id = ? AND customer_id = ?
       ORDER BY occurred_at DESC LIMIT 50;`,
      [businessId, customerId],
    ),
    getPendingOutboxCount(db, businessId),
  ]);

  return {
    profile,
    balance,
    activeOpening,
    sales,
    payments,
    isProvisional: pendingCount > 0,
  };
}

export async function getTraderDetail(
  db: SqliteDriver,
  businessId: string,
  traderId: string,
): Promise<{
  readonly profile: TraderProfileRow | null;
  readonly balance: TraderBalanceRow | null;
  readonly activeOpening: OpeningBalanceRow | null;
  readonly purchases: PurchaseListItem[];
  readonly payments: PartyPaymentRow[];
  readonly isProvisional: boolean;
}> {
  const [profile, balance, activeOpening, purchases, payments, pendingCount] = await Promise.all([
    db.getFirstAsync<TraderProfileRow>(
      `SELECT id, business_id, name, location, phone, notes, is_active
       FROM traders WHERE business_id = ? AND id = ?;`,
      [businessId, traderId],
    ),
    db.getFirstAsync<TraderBalanceRow>(
      `SELECT * FROM v_trader_balances WHERE business_id = ? AND trader_id = ?;`,
      [businessId, traderId],
    ),
    db.getFirstAsync<OpeningBalanceRow>(
      `SELECT id, opening_date, amount_paise, notes
       FROM trader_opening_balances
       WHERE business_id = ? AND trader_id = ? AND is_voided = 0 LIMIT 1;`,
      [businessId, traderId],
    ),
    db.getAllAsync<PurchaseListItem>(
      `SELECT p.*, t.name AS trader_name
       FROM purchases p
       JOIN traders t ON t.id = p.trader_id
       WHERE p.business_id = ? AND p.trader_id = ?
       ORDER BY p.occurred_at DESC LIMIT 50;`,
      [businessId, traderId],
    ),
    db.getAllAsync<PartyPaymentRow>(
      `SELECT id, payment_date, occurred_at, amount_paise, payment_method, reference_no, notes, is_voided, void_reason
       FROM trader_payments
       WHERE business_id = ? AND trader_id = ?
       ORDER BY occurred_at DESC LIMIT 50;`,
      [businessId, traderId],
    ),
    getPendingOutboxCount(db, businessId),
  ]);

  return {
    profile,
    balance,
    activeOpening,
    purchases,
    payments,
    isProvisional: pendingCount > 0,
  };
}

export async function getDashboardSummary(
  db: SqliteDriver,
  businessId: string,
  istDate: string = getTodayIstDate(),
): Promise<DashboardSummary> {
  const [stock, todaySales, todayLaterPayments, custTotals, traderTotals] = await Promise.all([
    getCurrentStock(db, businessId),
    db.getFirstAsync<{ cnt: number; total: number; paid_at_sale: number }>(
      `SELECT COUNT(*) AS cnt,
              COALESCE(SUM(total_amount_paise), 0) AS total,
              COALESCE(SUM(payment_received_paise), 0) AS paid_at_sale
       FROM sales
       WHERE business_id = ? AND sale_date = ? AND is_voided = 0;`,
      [businessId, istDate],
    ),
    db.getFirstAsync<{ later_paid: number }>(
      `SELECT COALESCE(SUM(amount_paise), 0) AS later_paid
       FROM customer_payments
       WHERE business_id = ? AND payment_date = ? AND is_voided = 0;`,
      [businessId, istDate],
    ),
    db.getFirstAsync<{ pending: number; advance: number }>(
      `SELECT COALESCE(SUM(pending_amount_paise), 0) AS pending,
              COALESCE(SUM(advance_credit_paise), 0) AS advance
       FROM v_customer_balances WHERE business_id = ?;`,
      [businessId],
    ),
    db.getFirstAsync<{ payable: number; advance: number }>(
      `SELECT COALESCE(SUM(pending_payable_paise), 0) AS payable,
              COALESCE(SUM(advance_paid_paise), 0) AS advance
       FROM v_trader_balances WHERE business_id = ?;`,
      [businessId],
    ),
  ]);

  return {
    stock,
    todaySalesCount: Number(todaySales?.cnt ?? 0),
    todaySalesTotalPaise: Number(todaySales?.total ?? 0),
    todayCollectedPaise:
      Number(todaySales?.paid_at_sale ?? 0) + Number(todayLaterPayments?.later_paid ?? 0),
    totalCustomerPendingPaise: Number(custTotals?.pending ?? 0),
    totalCustomerAdvancePaise: Number(custTotals?.advance ?? 0),
    totalTraderPayablePaise: Number(traderTotals?.payable ?? 0),
    totalTraderAdvancePaise: Number(traderTotals?.advance ?? 0),
    isProvisional: stock.isProvisional,
    pendingOutboxCount: stock.pendingOutboxCount,
  };
}

export async function listRecentSales(
  db: SqliteDriver,
  businessId: string,
  limit = 50,
): Promise<SaleListItem[]> {
  return db.getAllAsync<SaleListItem>(
    `SELECT s.*, c.name AS customer_name
     FROM sales s
     JOIN customers c ON c.id = s.customer_id
     WHERE s.business_id = ?
     ORDER BY s.occurred_at DESC LIMIT ?;`,
    [businessId, limit],
  );
}

export async function listRecentPurchases(
  db: SqliteDriver,
  businessId: string,
  limit = 50,
): Promise<PurchaseListItem[]> {
  return db.getAllAsync<PurchaseListItem>(
    `SELECT p.*, t.name AS trader_name
     FROM purchases p
     JOIN traders t ON t.id = p.trader_id
     WHERE p.business_id = ?
     ORDER BY p.occurred_at DESC LIMIT ?;`,
    [businessId, limit],
  );
}

export async function listStockMovements(
  db: SqliteDriver,
  businessId: string,
  limit = 60,
): Promise<StockMovementRow[]> {
  return db.getAllAsync<StockMovementRow>(
    `SELECT id, movement_type, business_date, occurred_at, plates_count, loose_eggs_count,
            signed_delta_eggs, reference_note, is_voided, void_reason
     FROM v_stock_movements
     WHERE business_id = ?
     ORDER BY occurred_at DESC LIMIT ?;`,
    [businessId, limit],
  );
}

export async function getActiveStockOpening(
  db: SqliteDriver,
  businessId: string,
): Promise<{
  readonly id: string;
  readonly plates_count: number;
  readonly loose_eggs_count: number;
  readonly opening_eggs: number;
  readonly opening_date: string;
  readonly notes: string | null;
} | null> {
  return db.getFirstAsync(
    `SELECT id, plates_count, loose_eggs_count, opening_eggs, opening_date, notes
     FROM stock_openings
     WHERE business_id = ? AND is_voided = 0 LIMIT 1;`,
    [businessId],
  );
}

export async function listAuditLogs(
  db: SqliteDriver,
  businessId: string,
  limit = 60,
): Promise<AuditLogRow[]> {
  return db.getAllAsync<AuditLogRow>(
    `SELECT id, category, action, entity_type, details_json, occurred_at
     FROM audit_logs
     WHERE business_id = ?
     ORDER BY occurred_at DESC LIMIT ?;`,
    [businessId, limit],
  );
}

// ============================================================================
// Phase 5 Report Queries (Reuses existing tables & v_customer_balances / v_trader_balances)
// ============================================================================

export interface DailySalesReportData {
  readonly reportDate: string;
  readonly generatedAtIso: string;
  readonly sales: SaleListItem[];
  readonly salesCount: number;
  readonly voidedSalesCount: number;
  readonly totalEggsSold: number;
  readonly totalSalesPaise: number;
  readonly collectedAtSalePaise: number;
  readonly collectedLaterPaise: number;
  readonly totalOutstandingFromSalesPaise: number;
  readonly remainingStockEggs: number;
  readonly isProvisional: boolean;
  readonly pendingOutboxCount: number;
  readonly lastSyncedAt: string | null;
}

export interface CustomerPendingReportData {
  readonly generatedAtIso: string;
  readonly rows: CustomerBalanceRow[];
  readonly totalPendingPaise: number;
  readonly totalAdvancesPaise: number;
  readonly isProvisional: boolean;
  readonly pendingOutboxCount: number;
  readonly lastSyncedAt: string | null;
}

export interface TraderPendingReportData {
  readonly generatedAtIso: string;
  readonly rows: TraderBalanceRow[];
  readonly totalPayablePaise: number;
  readonly totalAdvancesPaise: number;
  readonly isProvisional: boolean;
  readonly pendingOutboxCount: number;
  readonly lastSyncedAt: string | null;
}

async function getSyncFreshnessMeta(
  db: SqliteDriver,
  businessId: string,
): Promise<{
  readonly isProvisional: boolean;
  readonly pendingOutboxCount: number;
  readonly lastSyncedAt: string | null;
}> {
  const [pendingOutboxCount, lastSyncedRow] = await Promise.all([
    getPendingOutboxCount(db, businessId),
    db.getFirstAsync<{ value: string }>(
      `SELECT value FROM sync_state WHERE key = 'last_synced_at';`,
    ),
  ]);
  return {
    isProvisional: pendingOutboxCount > 0,
    pendingOutboxCount,
    lastSyncedAt: lastSyncedRow?.value ?? null,
  };
}

export async function getDailySalesReportData(
  db: SqliteDriver,
  businessId: string,
  istDate: string,
): Promise<DailySalesReportData> {
  const [sales, voidedRow, laterRow, stock, syncMeta] = await Promise.all([
    db.getAllAsync<SaleListItem>(
      `SELECT s.*, c.name AS customer_name
       FROM sales s
       JOIN customers c ON c.id = s.customer_id
       WHERE s.business_id = ? AND s.sale_date = ? AND s.is_voided = 0
       ORDER BY s.occurred_at ASC;`,
      [businessId, istDate],
    ),
    db.getFirstAsync<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM sales
       WHERE business_id = ? AND sale_date = ? AND is_voided = 1;`,
      [businessId, istDate],
    ),
    db.getFirstAsync<{ later_paid: number }>(
      `SELECT COALESCE(SUM(amount_paise), 0) AS later_paid
       FROM customer_payments
       WHERE business_id = ? AND payment_date = ? AND is_voided = 0;`,
      [businessId, istDate],
    ),
    getCurrentStock(db, businessId),
    getSyncFreshnessMeta(db, businessId),
  ]);

  let totalEggsSold = 0;
  let totalSalesPaise = 0;
  let collectedAtSalePaise = 0;
  let totalOutstandingFromSalesPaise = 0;

  for (const s of sales) {
    totalEggsSold += Number(s.total_eggs);
    totalSalesPaise += Number(s.total_amount_paise);
    collectedAtSalePaise += Number(s.payment_received_paise);
    totalOutstandingFromSalesPaise += Number(s.outstanding_amount_paise);
  }

  return {
    reportDate: istDate,
    generatedAtIso: new Date().toISOString(),
    sales,
    salesCount: sales.length,
    voidedSalesCount: Number(voidedRow?.cnt ?? 0),
    totalEggsSold,
    totalSalesPaise,
    collectedAtSalePaise,
    collectedLaterPaise: Number(laterRow?.later_paid ?? 0),
    totalOutstandingFromSalesPaise,
    remainingStockEggs: stock.remainingEggs,
    ...syncMeta,
  };
}

export async function getCustomerPendingReportData(
  db: SqliteDriver,
  businessId: string,
): Promise<CustomerPendingReportData> {
  const [rows, syncMeta] = await Promise.all([
    db.getAllAsync<CustomerBalanceRow>(
      `SELECT * FROM v_customer_balances
       WHERE business_id = ? AND (pending_amount_paise > 0 OR advance_credit_paise > 0)
       ORDER BY pending_amount_paise DESC, advance_credit_paise DESC, name ASC;`,
      [businessId],
    ),
    getSyncFreshnessMeta(db, businessId),
  ]);

  let totalPendingPaise = 0;
  let totalAdvancesPaise = 0;
  for (const r of rows) {
    totalPendingPaise += Number(r.pending_amount_paise);
    totalAdvancesPaise += Number(r.advance_credit_paise);
  }

  return {
    generatedAtIso: new Date().toISOString(),
    rows,
    totalPendingPaise,
    totalAdvancesPaise,
    ...syncMeta,
  };
}

export async function getTraderPendingReportData(
  db: SqliteDriver,
  businessId: string,
): Promise<TraderPendingReportData> {
  const [rows, syncMeta] = await Promise.all([
    db.getAllAsync<TraderBalanceRow>(
      `SELECT * FROM v_trader_balances
       WHERE business_id = ? AND (pending_payable_paise > 0 OR advance_paid_paise > 0)
       ORDER BY pending_payable_paise DESC, advance_paid_paise DESC, name ASC;`,
      [businessId],
    ),
    getSyncFreshnessMeta(db, businessId),
  ]);

  let totalPayablePaise = 0;
  let totalAdvancesPaise = 0;
  for (const r of rows) {
    totalPayablePaise += Number(r.pending_payable_paise);
    totalAdvancesPaise += Number(r.advance_paid_paise);
  }

  return {
    generatedAtIso: new Date().toISOString(),
    rows,
    totalPayablePaise,
    totalAdvancesPaise,
    ...syncMeta,
  };
}
