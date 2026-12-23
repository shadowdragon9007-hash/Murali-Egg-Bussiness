import type { SupabaseClient } from '@supabase/supabase-js';
import { getSyncStateValue, setSyncStateValue } from '@/db';
import {
  archiveCustomer,
  createCustomer,
  createCustomerPayment,
  createPurchase,
  createSale,
  createStockAdjustment,
  createTrader,
  deleteCustomerIfUnused,
  getCurrentStock,
  getCurrentUserBusinessRole,
  getCustomerBalances,
  getCustomerDetail,
  getCustomerPendingReportData,
  getPendingOutboxCount,
  listOutboxOperations,
  restoreCustomer,
  setCustomerOpeningBalance,
  setStockOpening,
  upsertLocalWorkspaceContext,
  type ActorContext,
} from '@/repositories';
import { executeResetAllTestData, SyncEngine } from '@/sync';
import { createTestSqliteDriver } from '../helpers/sqlJsDriver';

let mockUuidCounter = 0;
jest.mock('expo-crypto', () => ({
  randomUUID: jest.fn(() => {
    mockUuidCounter += 1;
    const suffix = String(mockUuidCounter).padStart(12, '0');
    return `00000000-0000-4000-9000-${suffix}`;
  }),
}));

const businessId = '10000000-0000-4000-9000-000000000001';
const ownerUserId = '20000000-0000-4000-9000-000000000001';
const staffUserId = '20000000-0000-4000-9000-000000000002';
const phoneADeviceId = '30000000-0000-4000-9000-000000000001';
const phoneBDeviceId = '30000000-0000-4000-9000-000000000002';

const actorA: ActorContext = { businessId, userId: ownerUserId, deviceId: phoneADeviceId };
const actorB: ActorContext = { businessId, userId: staffUserId, deviceId: phoneBDeviceId };

async function seedWorkspace(
  driver: Awaited<ReturnType<typeof createTestSqliteDriver>>['driver'],
  actor: ActorContext,
  role: 'owner' | 'staff',
) {
  await upsertLocalWorkspaceContext(driver, {
    business: {
      id: actor.businessId,
      name: 'Test Egg Farm',
      name_ta: null,
    },
    member: {
      id:
        role === 'owner'
          ? '40000000-0000-4000-9000-000000000001'
          : '40000000-0000-4000-9000-000000000002',
      user_id: actor.userId,
      role,
      display_name: role === 'owner' ? 'Owner' : 'Staff',
    },
    device: {
      id: actor.deviceId,
      device_name: role === 'owner' ? 'Owner Phone' : 'Staff Phone',
      platform: 'android',
      app_version: '1.0.0',
    },
  });
  await setSyncStateValue(driver, 'device_id', actor.deviceId);
  await setSyncStateValue(driver, 'active_business_id', actor.businessId);
  await setSyncStateValue(driver, 'device_revoked', '0');
}

describe('Customer Archive/Delete & Complete Test Data Reset', () => {
  beforeEach(() => {
    mockUuidCounter = 0;
  });

  test('archives customer, hides from active list, blocks new sales, preserves history & pending reports, and restores', async () => {
    const { driver } = await createTestSqliteDriver();
    try {
      await seedWorkspace(driver, actorA, 'owner');
      await setStockOpening(driver, actorA, {
        plates: 10,
        looseEggs: 0,
        openingDate: '2026-12-23',
      });

      const cust = await createCustomer(driver, actorA, {
        name: 'Kovai Bakery',
        customerType: 'bakery',
      });
      await setCustomerOpeningBalance(driver, actorA, {
        customerId: cust.id,
        openingDate: '2026-12-23',
        amountPaise: 5000,
      });
      await createSale(driver, actorA, {
        customerId: cust.id,
        plates: 1,
        looseEggs: 0,
        unitPricePaise: 600,
        paymentReceivedPaise: 8000,
        paymentMethod: 'cash',
      });
      await createCustomerPayment(driver, actorA, {
        customerId: cust.id,
        amountPaise: 2000,
        paymentMethod: 'upi',
      });

      await archiveCustomer(driver, actorA, cust.id);

      const active = await getCustomerBalances(driver, businessId, { filter: 'active' });
      expect(active.rows).toHaveLength(0);

      const archived = await getCustomerBalances(driver, businessId, { filter: 'archived' });
      expect(archived.rows).toHaveLength(1);
      expect(archived.rows[0]?.customer_id).toBe(cust.id);
      // 5000 opening + (18000 - 8000) sale outstanding - 2000 later payment = 13000 paise
      expect(archived.rows[0]?.pending_amount_paise).toBe(13000);

      // Pending report still reflects archived customer balance
      const pendingReport = await getCustomerPendingReportData(driver, businessId);
      expect(pendingReport.totalPendingPaise).toBe(13000);

      // History preserved on detail screen
      const detail = await getCustomerDetail(driver, businessId, cust.id);
      expect(detail.profile?.is_active).toBe(0);
      expect(detail.sales).toHaveLength(1);
      expect(detail.payments).toHaveLength(1);
      expect(detail.activeOpening?.amount_paise).toBe(5000);

      // New sales to archived customer are blocked
      await expect(
        createSale(driver, actorA, {
          customerId: cust.id,
          plates: 1,
          looseEggs: 0,
          unitPricePaise: 600,
        }),
      ).rejects.toThrow('Cannot create sale for an archived customer');

      // Restore customer
      await restoreCustomer(driver, actorA, cust.id);
      const restoredActive = await getCustomerBalances(driver, businessId, { filter: 'active' });
      expect(restoredActive.rows).toHaveLength(1);

      await createSale(driver, actorA, {
        customerId: cust.id,
        plates: 0,
        looseEggs: 5,
        unitPricePaise: 600,
      });
      const detailAfter = await getCustomerDetail(driver, businessId, cust.id);
      expect(detailAfter.sales).toHaveLength(2);
    } finally {
      await driver.closeAsync();
    }
  });

  test('permanently deletes customer only when no financial records exist', async () => {
    const { driver } = await createTestSqliteDriver();
    try {
      await seedWorkspace(driver, actorA, 'owner');
      const usedCust = await createCustomer(driver, actorA, {
        name: 'Used Customer',
        customerType: 'retail_shop',
      });
      await setCustomerOpeningBalance(driver, actorA, {
        customerId: usedCust.id,
        openingDate: '2026-12-23',
        amountPaise: 1000,
      });

      await expect(deleteCustomerIfUnused(driver, actorA, usedCust.id)).rejects.toThrow(
        'Cannot permanently delete a customer with existing sales, payments, or opening balances',
      );

      const unusedCust = await createCustomer(driver, actorA, {
        name: 'Unused Customer',
        customerType: 'individual',
      });
      await deleteCustomerIfUnused(driver, actorA, unusedCust.id);

      const all = await getCustomerBalances(driver, businessId, { filter: 'all' });
      expect(all.rows.map((r) => r.customer_id)).toEqual([usedCust.id]);

      const outbox = await listOutboxOperations(driver, businessId);
      const deleteOp = outbox.find(
        (op) => op.entity_id === unusedCust.id && op.op_type === 'DELETE_MASTER',
      );
      expect(deleteOp).toBeDefined();
    } finally {
      await driver.closeAsync();
    }
  });

  test('enforces confirmation text, owner authorization, and rollback on reset failure', async () => {
    const { driver } = await createTestSqliteDriver();
    try {
      await seedWorkspace(driver, actorB, 'staff');
      expect(await getCurrentUserBusinessRole(driver, businessId, staffUserId)).toBe('staff');

      const cust = await createCustomer(driver, actorB, {
        name: 'Keep Me',
        customerType: 'hotel',
      });

      const rpcMock = jest.fn().mockResolvedValue({
        data: null,
        error: { message: 'Only an active business owner can reset test data' },
      });
      const fakeSupabase = { rpc: rpcMock } as unknown as SupabaseClient;

      // Invalid confirmation text fails before calling RPC
      await expect(
        executeResetAllTestData({
          db: driver,
          supabase: fakeSupabase,
          businessId,
          deviceId: phoneBDeviceId,
          confirmationText: 'delete all test data',
        }),
      ).rejects.toThrow('DELETE ALL TEST DATA');
      expect(rpcMock).not.toHaveBeenCalled();

      // Server authorization error rolls back / preserves all local data & outbox
      await expect(
        executeResetAllTestData({
          db: driver,
          supabase: fakeSupabase,
          businessId,
          deviceId: phoneBDeviceId,
          confirmationText: 'DELETE ALL TEST DATA',
        }),
      ).rejects.toMatchObject({
        message: 'Only an active business owner can reset test data',
      });

      const active = await getCustomerBalances(driver, businessId, { filter: 'active' });
      expect(active.rows.map((r) => r.customer_id)).toEqual([cust.id]);
      expect(await getPendingOutboxCount(driver, businessId)).toBeGreaterThan(0);
    } finally {
      await driver.closeAsync();
    }
  });

  test('resets all operational data on owner device and blocks stale offline outbox on second device', async () => {
    const { driver: dbA } = await createTestSqliteDriver();
    const { driver: dbB } = await createTestSqliteDriver();

    try {
      await seedWorkspace(dbA, actorA, 'owner');
      await seedWorkspace(dbB, actorB, 'staff');

      // Populate operational data on Device A
      await setStockOpening(dbA, actorA, { plates: 5, looseEggs: 0, openingDate: '2026-12-23' });
      await createStockAdjustment(dbA, actorA, {
        adjustmentType: 'decrease',
        plates: 0,
        looseEggs: 5,
        reasonCategory: 'breakage',
        reasonNotes: 'Broken in crate',
      });
      const cust = await createCustomer(dbA, actorA, {
        name: 'Test Customer',
        customerType: 'retail_shop',
      });
      const trader = await createTrader(dbA, actorA, {
        name: 'Namakkal Trader',
        location: 'Namakkal',
      });
      await createPurchase(dbA, actorA, {
        traderId: trader.id,
        plates: 2,
        looseEggs: 0,
        totalAmountPaise: 30000,
      });
      await createSale(dbA, actorA, {
        customerId: cust.id,
        plates: 1,
        looseEggs: 0,
        unitPricePaise: 600,
      });

      // Device B also has stale offline data created BEFORE reset
      const staleCust = await createCustomer(dbB, actorB, {
        name: 'Stale Offline Customer',
        customerType: 'individual',
      });
      await createSale(dbB, actorB, {
        customerId: staleCust.id,
        plates: 1,
        looseEggs: 0,
        unitPricePaise: 600,
      });
      await setSyncStateValue(dbB, 'last_server_seq', '15');

      // Shared server mock simulating reset_epoch advancement from 0 -> 1
      let serverResetEpoch = 0;
      const serverRpc = jest.fn(async (fnName: string, args: Record<string, unknown>) => {
        if (fnName === 'reset_business_test_data') {
          serverResetEpoch += 1;
          return {
            data: {
              reset_epoch: serverResetEpoch,
              last_reset_at: '2026-12-23T07:30:00.000Z',
              server_seq: 0,
            },
            error: null,
          };
        }
        if (fnName === 'sync_push_operations') {
          const clientEpoch = Number(args.p_reset_epoch ?? 0);
          if (clientEpoch < serverResetEpoch) {
            return {
              data: null,
              error: {
                message: `RESET_EPOCH_MISMATCH: Business test data was reset on server (epoch ${serverResetEpoch}). Sync pull required.`,
              },
            };
          }
          return { data: { latest_seq: 1, results: [] }, error: null };
        }
        if (fnName === 'sync_pull_changes') {
          return {
            data: {
              latest_seq: 0,
              reset_epoch: serverResetEpoch,
              last_reset_at: '2026-12-23T07:30:00.000Z',
              businesses: [],
              business_members: [],
              devices: [],
              customers: [],
              customer_opening_balances: [],
              traders: [],
              trader_opening_balances: [],
              stock_openings: [],
              stock_adjustments: [],
              purchases: [],
              trader_payments: [],
              sales: [],
              customer_payments: [],
              audit_logs: [],
            },
            error: null,
          };
        }
        return { data: null, error: null };
      });
      const fakeSupabase = { rpc: serverRpc } as unknown as SupabaseClient;

      // Owner executes Reset All Test Data on Device A
      const resetRes = await executeResetAllTestData({
        db: dbA,
        supabase: fakeSupabase,
        businessId,
        deviceId: phoneADeviceId,
        confirmationText: 'DELETE ALL TEST DATA',
      });
      expect(resetRes.resetEpoch).toBe(1);

      // Device A operational data & outbox wiped; auth/workspace/device preserved
      expect((await getCustomerBalances(dbA, businessId, { filter: 'all' })).rows).toHaveLength(0);
      expect((await getCurrentStock(dbA, businessId)).remainingEggs).toBe(0);
      expect(await getPendingOutboxCount(dbA, businessId)).toBe(0);
      expect(await getSyncStateValue(dbA, 'active_business_id')).toBe(businessId);
      expect(await getSyncStateValue(dbA, 'device_id')).toBe(phoneADeviceId);
      expect(await getSyncStateValue(dbA, 'reset_epoch')).toBe('1');
      expect(await getCurrentUserBusinessRole(dbA, businessId, ownerUserId)).toBe('owner');

      // Device B comes online with stale outbox -> sync_push_operations rejects with RESET_EPOCH_MISMATCH
      // -> SyncEngine reconciles via pull, wipes Device B's stale data & outbox, and syncs cleanly
      const syncB = new SyncEngine(dbB, fakeSupabase);
      const syncResB = await syncB.syncNow({ businessId, deviceId: phoneBDeviceId });
      expect(syncResB.status).toBe('SYNCED');
      expect(syncResB.remainingOutboxCount).toBe(0);
      expect(syncResB.pulledSeq).toBe(0);
      expect((await getCustomerBalances(dbB, businessId, { filter: 'all' })).rows).toHaveLength(0);
      expect(await getSyncStateValue(dbB, 'reset_epoch')).toBe('1');
    } finally {
      await dbA.closeAsync();
      await dbB.closeAsync();
    }
  });
});
