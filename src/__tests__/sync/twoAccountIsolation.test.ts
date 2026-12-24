import React from 'react';
import { render, waitFor } from '@testing-library/react-native';
import type { SupabaseClient } from '@supabase/supabase-js';
import { AppProvider, useApp } from '@/context/AppContext';
import {
  getSyncStateValue,
  initializeLocalDatabase,
  setSyncStateValue,
  type SqliteDriver,
} from '@/db';
import * as supabaseLib from '@/lib/supabase';
import {
  clearAllLocalBusinessData,
  createCustomer,
  createSale,
  getCurrentStock,
  getCustomerBalances,
  getPendingOutboxCount,
  listOutboxOperations,
  setStockOpening,
  upsertLocalWorkspaceContext,
  type ActorContext,
} from '@/repositories';
import { getOrCreateDeviceId } from '@/services/device';
import { restoreAppSession } from '@/services/session';
import { SyncEngine } from '@/sync';
import { createTestSqliteDriver } from '../helpers/sqlJsDriver';

let mockLocalDbForContext: SqliteDriver | null = null;
jest.mock('@/db', () => {
  const actual = jest.requireActual('@/db');
  return {
    ...actual,
    getLocalDatabase: jest.fn(async () => mockLocalDbForContext),
  };
});

let mockUuidCounter = 0;
jest.mock('expo-crypto', () => ({
  randomUUID: jest.fn(() => {
    mockUuidCounter += 1;
    return `00000000-0000-4000-a000-${String(mockUuidCounter).padStart(12, '0')}`;
  }),
}));

jest.mock('expo-secure-store', () => {
  const store = new Map<string, string>();
  return {
    getItemAsync: jest.fn(async (key: string) => store.get(key) ?? null),
    setItemAsync: jest.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    deleteItemAsync: jest.fn(async (key: string) => {
      store.delete(key);
    }),
  };
});

describe('One-Email = One-Business Local SQLite & Device Isolation', () => {
  beforeEach(() => {
    mockUuidCounter = 0;
  });

  test('generates distinct persistent device IDs per user account', async () => {
    const devA1 = await getOrCreateDeviceId('user-father');
    const devB1 = await getOrCreateDeviceId('user-son');
    const devA2 = await getOrCreateDeviceId('user-father');
    const devB2 = await getOrCreateDeviceId('user-son');

    expect(devA1).not.toBe(devB1);
    expect(devA1).toBe(devA2);
    expect(devB1).toBe(devB2);
  });

  test('wipes previous account SQLite cache on account switch and isolates two accounts on the same phone', async () => {
    const { driver } = await createTestSqliteDriver();
    try {
      const fatherId = 'f1111111-0000-4000-8000-000000000001';
      const fatherBizId = 'fb111111-0000-4000-8000-000000000001';
      const sonId = '51111111-0000-4000-8000-000000000002';
      const sonBizId = '5b111111-0000-4000-8000-000000000002';

      let currentUserId = fatherId;

      const fakeSupabase = {
        auth: {
          getSession: jest.fn(async () => ({
            data: { session: { user: { id: currentUserId } } },
            error: null,
          })),
        },
        rpc: jest.fn(async (fnName: string, args: Record<string, unknown>) => {
          if (fnName === 'ensure_personal_business') {
            const isFather = currentUserId === fatherId;
            return {
              data: {
                business_id: isFather ? fatherBizId : sonBizId,
                business_name: isFather ? 'Father Eggs' : 'Son Eggs',
                business_name_ta: null,
                eggs_per_plate: 30,
                currency_code: 'INR',
                timezone: 'Asia/Kolkata',
                created_at: '2026-12-23T08:00:00Z',
                member_id: isFather ? 'm-father' : 'm-son',
                role: 'owner',
                display_name: isFather ? 'Father' : 'Son',
                device_id: args.p_device_id,
              },
              error: null,
            };
          }
          if (fnName === 'register_device') {
            return { data: { status: 'DEVICE_ACTIVE' }, error: null };
          }
          return { data: null, error: null };
        }),
      } as unknown as SupabaseClient;

      // 1. Father logs in on phone
      const fatherDevId = await getOrCreateDeviceId(fatherId);
      const fatherRestore = await restoreAppSession({
        db: driver,
        supabase: fakeSupabase,
        deviceId: fatherDevId,
        deviceName: 'Shared Phone',
        platform: 'android',
      });
      expect(fatherRestore.authenticated).toBe(true);
      expect(fatherRestore.actor?.businessId).toBe(fatherBizId);

      // Father creates stock, customer, and sale locally
      const fatherActor: ActorContext = fatherRestore.actor!;
      await setStockOpening(driver, fatherActor, {
        plates: 5,
        looseEggs: 0,
        openingDate: '2026-12-23',
      });
      const cust = await createCustomer(driver, fatherActor, {
        name: 'Father Only Customer',
        customerType: 'retail_shop',
      });
      await createSale(driver, fatherActor, {
        customerId: cust.id,
        plates: 1,
        looseEggs: 0,
        unitPricePaise: 600,
      });

      expect((await getCustomerBalances(driver, fatherBizId, { filter: 'all' })).rows).toHaveLength(
        1,
      );
      expect((await getCurrentStock(driver, fatherBizId)).remainingEggs).toBe(120);
      expect(await getPendingOutboxCount(driver, fatherBizId)).toBe(3);

      // 2. Switch auth session to Son on the SAME phone (even without explicit sign-out wipe)
      currentUserId = sonId;
      const sonDevId = await getOrCreateDeviceId(sonId);
      expect(sonDevId).not.toBe(fatherDevId);

      const sonRestore = await restoreAppSession({
        db: driver,
        supabase: fakeSupabase,
        deviceId: sonDevId,
        deviceName: 'Shared Phone',
        platform: 'android',
      });
      expect(sonRestore.authenticated).toBe(true);
      expect(sonRestore.actor?.businessId).toBe(sonBizId);
      expect(sonRestore.actor?.deviceId).toBe(sonDevId);

      // Father's local SQLite records, balances, stock, and outbox are completely wiped
      expect((await getCustomerBalances(driver, fatherBizId, { filter: 'all' })).rows).toHaveLength(
        0,
      );
      expect((await getCustomerBalances(driver, sonBizId, { filter: 'all' })).rows).toHaveLength(0);
      expect((await getCurrentStock(driver, sonBizId)).remainingEggs).toBe(0);
      expect(await getPendingOutboxCount(driver, sonBizId)).toBe(0);
      expect(await getSyncStateValue(driver, 'active_user_id')).toBe(sonId);
      expect(await getSyncStateValue(driver, 'active_business_id')).toBe(sonBizId);
    } finally {
      await driver.closeAsync();
    }
  });

  test('scopes sync_outbox by business_id so pending operations never reach another business', async () => {
    const { driver } = await createTestSqliteDriver();
    try {
      const bizA = 'aaaa0000-0000-4000-8000-000000000001';
      const bizB = 'bbbb0000-0000-4000-8000-000000000002';
      const userA = '11110000-0000-4000-8000-000000000001';
      const userB = '22220000-0000-4000-8000-000000000002';
      const devA = 'd1110000-0000-4000-8000-000000000001';
      const devB = 'd2220000-0000-4000-8000-000000000002';

      await upsertLocalWorkspaceContext(driver, {
        business: { id: bizA, name: 'Biz A', name_ta: null },
        member: { id: 'mA', user_id: userA, role: 'owner', display_name: 'Owner A' },
        device: { id: devA, device_name: 'Phone A', platform: 'android' },
      });
      await upsertLocalWorkspaceContext(driver, {
        business: { id: bizB, name: 'Biz B', name_ta: null },
        member: { id: 'mB', user_id: userB, role: 'owner', display_name: 'Owner B' },
        device: { id: devB, device_name: 'Phone B', platform: 'android' },
      });
      await setSyncStateValue(driver, 'active_business_id', bizB);

      const custA = await createCustomer(
        driver,
        { businessId: bizA, userId: userA, deviceId: devA },
        {
          name: 'Biz A Customer',
        },
      );
      const outboxA = await listOutboxOperations(driver, bizA);
      expect(outboxA).toHaveLength(1);
      expect(outboxA[0]?.business_id).toBe(bizA);
      expect(outboxA[0]?.entity_id).toBe(custA.id);
      expect(await getPendingOutboxCount(driver, bizB)).toBe(0);

      const rpcMock = jest.fn(async (fnName: string) => {
        if (fnName === 'sync_pull_changes') {
          return {
            data: {
              latest_seq: 0,
              reset_epoch: 0,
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
        return { data: { latest_seq: 0, results: [] }, error: null };
      });
      const fakeSupabase = { rpc: rpcMock } as unknown as SupabaseClient;

      const engineB = new SyncEngine(driver, fakeSupabase);
      const resB = await engineB.syncNow({ businessId: bizB, deviceId: devB });
      expect(resB.pushedCount).toBe(0);
      expect(resB.remainingOutboxCount).toBe(0);
      // sync_push_operations was NEVER called for Biz B using Biz A's outbox
      expect(rpcMock).not.toHaveBeenCalledWith('sync_push_operations', expect.anything());
      // Biz A's outbox remains untouched
      expect(await getPendingOutboxCount(driver, bizA)).toBe(1);
    } finally {
      await driver.closeAsync();
    }
  });

  test('aborts writing pulled rows if user signs out while sync is in progress', async () => {
    const { driver } = await createTestSqliteDriver();
    try {
      const bizA = 'aaaa0000-0000-4000-8000-000000000011';
      const userA = '11110000-0000-4000-8000-000000000011';
      const devA = 'd1110000-0000-4000-8000-000000000011';

      await upsertLocalWorkspaceContext(driver, {
        business: { id: bizA, name: 'Biz A', name_ta: null },
        member: { id: 'mA', user_id: userA, role: 'owner', display_name: 'Owner A' },
        device: { id: devA, device_name: 'Phone A', platform: 'android' },
      });
      await setSyncStateValue(driver, 'active_business_id', bizA);
      await setSyncStateValue(driver, 'active_user_id', userA);

      let resolvePull!: (val: unknown) => void;
      const pullPromise = new Promise((resolve) => {
        resolvePull = resolve;
      });

      const fakeSupabase = {
        rpc: jest.fn(async (fnName: string) => {
          if (fnName === 'sync_pull_changes') {
            return pullPromise;
          }
          return { data: { latest_seq: 0, results: [] }, error: null };
        }),
      } as unknown as SupabaseClient;

      const engine = new SyncEngine(driver, fakeSupabase);
      const syncPromise = engine.syncNow({ businessId: bizA, deviceId: devA });

      // User signs out while sync_pull_changes is in flight
      await clearAllLocalBusinessData(driver);

      // Now the in-flight pull resolves with Business A's customer data
      resolvePull({
        data: {
          latest_seq: 5,
          reset_epoch: 0,
          businesses: [{ id: bizA, name: 'Biz A', created_at: '2026-12-23T08:00:00Z' }],
          business_members: [],
          devices: [],
          customers: [
            {
              id: 'c9990000-0000-4000-8000-000000000099',
              business_id: bizA,
              name: 'Leaked After SignOut',
              customer_type: 'retail_shop',
              is_active: true,
              version: 1,
              idempotency_key: 'c9990000-0000-4000-8000-000000000099',
              created_by: userA,
              device_id: devA,
              created_at: '2026-12-23T08:00:00Z',
              updated_at: '2026-12-23T08:00:00Z',
              server_seq: 5,
            },
          ],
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
      });

      const res = await syncPromise;
      expect(res.pulledSeq).toBe(0);
      expect((await getCustomerBalances(driver, bizA, { filter: 'all' })).rows).toHaveLength(0);
      expect(await getSyncStateValue(driver, 'active_business_id')).toBeNull();
    } finally {
      await driver.closeAsync();
    }
  });

  test('does not restore device_revoked or cached data when sign-out happens during in-flight push', async () => {
    const { driver } = await createTestSqliteDriver();
    try {
      const bizA = 'aaaa0000-0000-4000-8000-000000000022';
      const userA = '11110000-0000-4000-8000-000000000022';
      const devA = 'd1110000-0000-4000-8000-000000000022';

      await upsertLocalWorkspaceContext(driver, {
        business: { id: bizA, name: 'Biz A', name_ta: null },
        member: { id: 'mA', user_id: userA, role: 'owner', display_name: 'Owner A' },
        device: { id: devA, device_name: 'Phone A', platform: 'android' },
      });
      await setSyncStateValue(driver, 'active_business_id', bizA);
      await setSyncStateValue(driver, 'active_user_id', userA);
      await createCustomer(
        driver,
        { businessId: bizA, userId: userA, deviceId: devA },
        { name: 'Push Cust' },
      );

      let resolvePush!: (val: unknown) => void;
      const pushPromise = new Promise((resolve) => {
        resolvePush = resolve;
      });

      const fakeSupabase = {
        rpc: jest.fn(async (fnName: string) => {
          if (fnName === 'sync_push_operations') {
            return pushPromise;
          }
          return {
            data: {
              latest_seq: 1,
              reset_epoch: 0,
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
        }),
      } as unknown as SupabaseClient;

      const engine = new SyncEngine(driver, fakeSupabase);
      const syncPromise = engine.syncNow({ businessId: bizA, deviceId: devA });

      // User signs out while sync_push_operations is in flight
      await clearAllLocalBusinessData(driver);
      resolvePush({ data: { latest_seq: 1, results: [] }, error: null });

      await syncPromise;
      expect(await getSyncStateValue(driver, 'device_revoked')).toBeNull();
      expect(await getSyncStateValue(driver, 'active_business_id')).toBeNull();
      expect((await getCustomerBalances(driver, bizA, { filter: 'all' })).rows).toHaveLength(0);
    } finally {
      await driver.closeAsync();
    }
  });

  test('migrates schema v2 sync_outbox to v3 preserving active business_id', async () => {
    const { driver } = await createTestSqliteDriver();
    try {
      // Downgrade sync_outbox to v2 shape to test v2 -> v3 migration path
      await driver.execAsync(`
        DROP TABLE sync_outbox;
        CREATE TABLE sync_outbox (
          local_seq INTEGER PRIMARY KEY AUTOINCREMENT,
          op_id TEXT NOT NULL UNIQUE,
          entity_type TEXT NOT NULL,
          entity_id TEXT NOT NULL,
          op_type TEXT NOT NULL CHECK (op_type IN ('CREATE', 'UPDATE_MASTER', 'VOID', 'DELETE_MASTER')),
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'PENDING',
          retry_count INTEGER NOT NULL DEFAULT 0,
          next_retry_at TEXT NULL,
          last_error TEXT NULL,
          created_at TEXT NOT NULL
        );
        INSERT INTO sync_state (key, value) VALUES ('schema_version', '2')
          ON CONFLICT(key) DO UPDATE SET value = '2';
        INSERT INTO sync_state (key, value) VALUES ('active_business_id', 'biz-v2')
          ON CONFLICT(key) DO UPDATE SET value = 'biz-v2';
        INSERT INTO sync_outbox (op_id, entity_type, entity_id, op_type, payload_json, created_at)
          VALUES ('op-v2-1', 'customer', 'cust-1', 'CREATE', '{}', '2026-12-23T08:00:00Z');
      `);

      await initializeLocalDatabase(driver);
      expect(Number(await getSyncStateValue(driver, 'schema_version'))).toBeGreaterThanOrEqual(3);
      const rows = await listOutboxOperations(driver, 'biz-v2');
      expect(rows).toHaveLength(1);
      expect(rows[0]?.business_id).toBe('biz-v2');
    } finally {
      await driver.closeAsync();
    }
  });

  test('clears local business data and resets auth state on external SIGNED_OUT event', async () => {
    const { driver } = await createTestSqliteDriver();
    try {
      const bizId = 'cccc0000-0000-4000-8000-000000000001';
      const userId = '33330000-0000-4000-8000-000000000001';
      const devId = 'd3330000-0000-4000-8000-000000000001';

      await upsertLocalWorkspaceContext(driver, {
        business: { id: bizId, name: 'External SignOut Biz', name_ta: null },
        member: { id: 'mC', user_id: userId, role: 'owner', display_name: 'Owner C' },
        device: { id: devId, device_name: 'Phone C', platform: 'android' },
      });
      await setSyncStateValue(driver, 'active_business_id', bizId);
      await setSyncStateValue(driver, 'active_user_id', userId);
      await createCustomer(
        driver,
        { businessId: bizId, userId, deviceId: devId },
        { name: 'Cust C' },
      );

      let authCallback: ((event: string, session: unknown) => void) | null = null;
      mockLocalDbForContext = driver;
      const getClientSpy = jest.spyOn(supabaseLib, 'getSupabaseClient').mockReturnValue({
        auth: {
          getSession: jest.fn(async () => ({
            data: { session: { user: { id: userId } } },
            error: null,
          })),
          onAuthStateChange: jest.fn((cb: (event: string, session: unknown) => void) => {
            authCallback = cb;
            return { data: { subscription: { unsubscribe: jest.fn() } } };
          }),
        },
        rpc: jest.fn(async () => ({ data: { status: 'DEVICE_ACTIVE' }, error: null })),
      } as unknown as SupabaseClient);

      let latestAuth = false;
      function Probe() {
        const { authenticated } = useApp();
        latestAuth = authenticated;
        return null;
      }

      render(React.createElement(AppProvider, null, React.createElement(Probe)));

      await waitFor(() => expect(latestAuth).toBe(true));
      expect(authCallback).not.toBeNull();

      authCallback!('SIGNED_OUT', null);

      await waitFor(() => expect(latestAuth).toBe(false));
      expect((await getCustomerBalances(driver, bizId, { filter: 'all' })).rows).toHaveLength(0);
      expect(await getSyncStateValue(driver, 'active_business_id')).toBeNull();

      getClientSpy.mockRestore();
      mockLocalDbForContext = null;
    } finally {
      await driver.closeAsync();
    }
  });
});
