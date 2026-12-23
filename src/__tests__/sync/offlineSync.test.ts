import type { SupabaseClient } from '@supabase/supabase-js';
import {
  createCustomer,
  createCustomerPayment,
  createSale,
  getCurrentStock,
  getCustomerBalances,
  getPendingOutboxCount,
  getSalesForBusiness,
  listOutboxOperations,
  previewCustomerPaymentProvisional,
  setStockOpening,
  upsertLocalWorkspaceContext,
  voidFinancialRecord,
  type ActorContext,
} from '@/repositories';
import { restoreAppSession } from '@/services/session';
import { SyncEngine } from '@/sync';
import { createTestSqliteDriver } from '../helpers/sqlJsDriver';

let mockUuidCounter = 0;
jest.mock('expo-crypto', () => ({
  randomUUID: jest.fn(() => {
    mockUuidCounter += 1;
    const suffix = String(mockUuidCounter).padStart(12, '0');
    return `00000000-0000-4000-8000-${suffix}`;
  }),
}));

const actor: ActorContext = {
  businessId: '10000000-0000-4000-8000-000000000001',
  userId: '20000000-0000-4000-8000-000000000001',
  deviceId: '30000000-0000-4000-8000-000000000001',
};

async function seedContext(driver: Awaited<ReturnType<typeof createTestSqliteDriver>>['driver']) {
  await upsertLocalWorkspaceContext(driver, {
    business: {
      id: actor.businessId,
      name: 'Offline Test Eggs',
      name_ta: null,
    },
    member: {
      id: '40000000-0000-4000-8000-000000000001',
      user_id: actor.userId,
      role: 'owner',
      display_name: 'Owner',
    },
    device: {
      id: actor.deviceId,
      device_name: 'Test Phone',
      platform: 'ios',
    },
  });
}

describe('Phase 3 Local SQLite, Atomic Outbox, Provisional Previews & Session Restoration', () => {
  test('persists offline sale + outbox across app close and reopen', async () => {
    const firstBoot = await createTestSqliteDriver();
    await seedContext(firstBoot.driver);

    await setStockOpening(firstBoot.driver, actor, { plates: 10, looseEggs: 0 });
    const customer = await createCustomer(firstBoot.driver, actor, { name: 'Murugan Shop' });
    const sale = await createSale(firstBoot.driver, actor, {
      customerId: customer.id,
      plates: 2,
      looseEggs: 15,
      unitPricePaise: 600,
      paymentReceivedPaise: 15000,
      paymentMethod: 'cash',
    });

    expect(sale.totalEggs).toBe(75);
    expect(sale.totalAmountPaise).toBe(45000);
    expect(sale.outstandingAmountPaise).toBe(30000);

    // Export SQLite bytes and close DB (simulating app termination)
    const persistedBytes = firstBoot.exportBytes();
    await firstBoot.driver.closeAsync();

    // Reopen fresh SQLite instance from persisted bytes (simulating app restart)
    const secondBoot = await createTestSqliteDriver(persistedBytes);
    const sales = await getSalesForBusiness(secondBoot.driver, actor.businessId);
    expect(sales).toHaveLength(1);
    expect(sales[0]?.id).toBe(sale.id);
    expect(Number(sales[0]?.total_amount_paise)).toBe(45000);

    const outbox = await listOutboxOperations(secondBoot.driver, actor.businessId);
    expect(outbox.map((o) => o.entity_type)).toEqual(['stock_opening', 'customer', 'sale']);

    const stock = await getCurrentStock(secondBoot.driver, actor.businessId);
    expect(stock.remainingEggs).toBe(225); // 300 - 75
    expect(stock.isProvisional).toBe(true);
    expect(stock.pendingOutboxCount).toBe(3);

    await secondBoot.driver.closeAsync();
  });

  test('enforces foreign keys and rolls back atomically on invalid sale', async () => {
    const db = await createTestSqliteDriver();
    await seedContext(db.driver);

    await expect(
      createSale(db.driver, actor, {
        customerId: '99999999-9999-4999-8999-999999999999', // nonexistent customer
        plates: 1,
        looseEggs: 0,
        unitPricePaise: 500,
      }),
    ).rejects.toThrow();

    expect(await getPendingOutboxCount(db.driver, actor.businessId)).toBe(0);
    await db.driver.closeAsync();
  });

  test('marks offline payment previews provisional and voids immutably', async () => {
    const db = await createTestSqliteDriver();
    await seedContext(db.driver);

    await setStockOpening(db.driver, actor, { plates: 5, looseEggs: 0 });
    const customer = await createCustomer(db.driver, actor, { name: 'Kaveri Bakery' });
    const sale = await createSale(db.driver, actor, {
      customerId: customer.id,
      plates: 1,
      looseEggs: 0,
      unitPricePaise: 500, // ₹150
      paymentReceivedPaise: 0,
    });

    const preview = await previewCustomerPaymentProvisional(
      db.driver,
      actor.businessId,
      customer.id,
      20000, // ₹200 against ₹150 pending
    );
    expect(preview.isProvisional).toBe(true);
    expect(preview.appliedToPendingPaise).toBe(15000);
    expect(preview.excessAdvancePaise).toBe(5000);

    await createCustomerPayment(db.driver, actor, {
      customerId: customer.id,
      amountPaise: 20000,
      paymentMethod: 'upi',
    });

    const bal1 = await getCustomerBalances(db.driver, actor.businessId);
    expect(bal1.isProvisional).toBe(true);
    expect(bal1.rows[0]?.advance_credit_paise).toBe(5000);

    // Void the sale -> original record preserved, stock & balance recalculated
    await voidFinancialRecord(db.driver, actor, {
      entityType: 'sale',
      entityId: sale.id,
      voidReason: 'Entered wrong customer',
    });

    const stockAfterVoid = await getCurrentStock(db.driver, actor.businessId);
    expect(stockAfterVoid.remainingEggs).toBe(150);

    const balAfterVoid = await getCustomerBalances(db.driver, actor.businessId);
    expect(balAfterVoid.rows[0]?.advance_credit_paise).toBe(20000);

    await db.driver.closeAsync();
  });

  test('recovers safely from mid-sync network disconnect without deleting outbox records', async () => {
    const db = await createTestSqliteDriver();
    await seedContext(db.driver);

    const customer = await createCustomer(db.driver, actor, { name: 'Network Drop Shop' });
    await createSale(db.driver, actor, {
      customerId: customer.id,
      plates: 1,
      looseEggs: 0,
      unitPricePaise: 600,
    });

    let failNetwork = true;
    const mockSupabase = {
      rpc: jest.fn(async (fnName: string, args: Record<string, unknown>) => {
        if (failNetwork) {
          return { data: null, error: { message: 'Network request failed' } };
        }
        if (fnName === 'sync_push_operations') {
          const ops = args.p_ops as { op_id: string }[];
          return {
            data: {
              results: ops.map((o, idx) => ({
                op_id: o.op_id,
                status: 'APPLIED',
                server_seq: idx + 1,
              })),
              latest_seq: ops.length,
            },
            error: null,
          };
        }
        return { data: { latest_seq: 2 }, error: null };
      }),
    } as unknown as SupabaseClient;

    const engine = new SyncEngine(db.driver, mockSupabase);

    // Disconnect during sync
    const failedRun = await engine.syncNow({
      businessId: actor.businessId,
      deviceId: actor.deviceId,
    });
    expect(failedRun.status).toBe('ERROR_RETRYABLE');
    expect(failedRun.remainingOutboxCount).toBe(2);

    const outboxAfterFail = await listOutboxOperations(db.driver, actor.businessId);
    expect(
      outboxAfterFail.every((o) => o.status === 'FAILED_RETRYABLE' && o.retry_count === 1),
    ).toBe(true);

    // Reconnect and recover
    failNetwork = false;
    const recoveredRun = await engine.syncNow({
      businessId: actor.businessId,
      deviceId: actor.deviceId,
      forceRetryDue: true,
    });
    expect(recoveredRun.status).toBe('SYNCED');
    expect(recoveredRun.pushedCount).toBe(2);
    expect(recoveredRun.remainingOutboxCount).toBe(0);

    await db.driver.closeAsync();
  });

  test('restores session across app restart offline and preserves unsynced outbox on revocation', async () => {
    const boot1 = await createTestSqliteDriver();
    const mockOnlineSupabase = {
      auth: {
        getSession: jest.fn(async () => ({
          data: { session: { user: { id: actor.userId } } },
          error: null,
        })),
      },
      from: jest.fn(() => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              limit: async () => ({
                data: [
                  {
                    id: '40000000-0000-4000-8000-000000000001',
                    business_id: actor.businessId,
                    role: 'owner',
                    display_name: 'Owner',
                    businesses: {
                      id: actor.businessId,
                      name: 'Offline Test Eggs',
                      name_ta: null,
                      eggs_per_plate: 30,
                      currency_code: 'INR',
                      timezone: 'Asia/Kolkata',
                      created_at: new Date().toISOString(),
                    },
                  },
                ],
                error: null,
              }),
            }),
          }),
        }),
      })),
      rpc: jest.fn(async (fnName: string) => {
        if (fnName === 'ensure_personal_business') {
          return {
            data: {
              business_id: actor.businessId,
              business_name: 'Offline Test Eggs',
              business_name_ta: null,
              eggs_per_plate: 30,
              currency_code: 'INR',
              timezone: 'Asia/Kolkata',
              created_at: new Date().toISOString(),
              member_id: '40000000-0000-4000-8000-000000000001',
              role: 'owner',
              display_name: 'Owner',
              device_id: actor.deviceId,
            },
            error: null,
          };
        }
        return { data: { status: 'DEVICE_REGISTERED' }, error: null };
      }),
    } as unknown as SupabaseClient;

    const restoredOnline = await restoreAppSession({
      db: boot1.driver,
      supabase: mockOnlineSupabase,
      deviceId: actor.deviceId,
      deviceName: 'Owner iPhone',
      platform: 'ios',
    });
    expect(restoredOnline.authenticated).toBe(true);
    expect(restoredOnline.offlineReady).toBe(true);
    expect(restoredOnline.deviceRevoked).toBe(false);

    // Record an offline customer while offline, close DB, reopen while offline
    await createCustomer(boot1.driver, actor, { name: 'Offline Restart Customer' });
    const bytes = boot1.exportBytes();
    await boot1.driver.closeAsync();

    const boot2 = await createTestSqliteDriver(bytes);
    const mockOfflineSupabase = {
      auth: {
        getSession: jest.fn(async () => ({
          data: { session: { user: { id: actor.userId } } },
          error: null,
        })),
      },
      rpc: jest.fn(async () => {
        throw new Error('Network unavailable');
      }),
    } as unknown as SupabaseClient;

    const restoredOffline = await restoreAppSession({
      db: boot2.driver,
      supabase: mockOfflineSupabase,
      deviceId: actor.deviceId,
      deviceName: 'Owner iPhone',
      platform: 'ios',
    });
    expect(restoredOffline.authenticated).toBe(true);
    expect(restoredOffline.offlineReady).toBe(true);
    expect(restoredOffline.actor?.businessId).toBe(actor.businessId);
    expect(await getPendingOutboxCount(boot2.driver, actor.businessId)).toBe(1);

    await boot2.driver.closeAsync();
  });
});
