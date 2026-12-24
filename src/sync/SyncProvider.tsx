import NetInfo from '@react-native-community/netinfo';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import { getLocalDatabase, getSyncStateValue, type SqliteDriver } from '@/db';
import { getSupabaseClient } from '@/lib/supabase';
import { getPendingOutboxCount } from '@/repositories';
import { SyncEngine, type SyncRunResult, type SyncStatusCode } from './syncEngine';

interface SyncContextValue {
  readonly status: SyncStatusCode;
  readonly pendingCount: number;
  readonly lastSyncedAt: string | null;
  readonly lastError: string | null;
  readonly syncNow: (forceRetry?: boolean) => Promise<SyncRunResult | null>;
}

const SyncContext = createContext<SyncContextValue | undefined>(undefined);

export function SyncProvider({
  children,
  businessId,
  deviceId,
  injectedDb,
  disableAutoSync = false,
  onDeviceRevoked,
}: {
  readonly children: React.ReactNode;
  readonly businessId: string | null;
  readonly deviceId: string | null;
  readonly injectedDb?: SqliteDriver;
  readonly disableAutoSync?: boolean;
  readonly onDeviceRevoked?: () => void;
}) {
  const [status, setStatus] = useState<SyncStatusCode>('IDLE');
  const [pendingCount, setPendingCount] = useState(0);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);
  const dbRef = useRef<SqliteDriver | null>(injectedDb ?? null);
  const engineRef = useRef<SyncEngine | null>(null);

  const refreshLocalMeta = useCallback(async () => {
    const db = dbRef.current ?? injectedDb ?? (await getLocalDatabase());
    dbRef.current = db;
    const [count, syncedAt, revoked] = await Promise.all([
      businessId ? getPendingOutboxCount(db, businessId) : Promise.resolve(0),
      getSyncStateValue(db, 'last_synced_at'),
      getSyncStateValue(db, 'device_revoked'),
    ]);
    setPendingCount(count);
    setLastSyncedAt(syncedAt);
    if (revoked === '1') {
      setStatus('DEVICE_REVOKED');
      onDeviceRevoked?.();
    } else if (count > 0) {
      setStatus('OFFLINE_PENDING');
    }
  }, [businessId, injectedDb, onDeviceRevoked]);

  const syncNow = useCallback(
    async (forceRetry = false): Promise<SyncRunResult | null> => {
      if (!businessId || !deviceId || disableAutoSync) {
        await refreshLocalMeta();
        return null;
      }

      const db = dbRef.current ?? injectedDb ?? (await getLocalDatabase());
      dbRef.current = db;
      if (!engineRef.current) {
        try {
          engineRef.current = new SyncEngine(db, getSupabaseClient());
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Sync unavailable';
          setStatus('ERROR_RETRYABLE');
          setLastError(message);
          return null;
        }
      }

      setStatus('SYNCING');
      const result = await engineRef.current.syncNow({
        businessId,
        deviceId,
        forceRetryDue: forceRetry,
      });

      setStatus(result.status);
      setPendingCount(result.remainingOutboxCount);
      setLastSyncedAt(result.lastSyncedAt);
      setLastError(result.errorMessage);
      if (result.status === 'DEVICE_REVOKED') {
        onDeviceRevoked?.();
      }
      return result;
    },
    [businessId, deviceId, disableAutoSync, injectedDb, onDeviceRevoked, refreshLocalMeta],
  );

  useEffect(() => {
    void refreshLocalMeta();
  }, [refreshLocalMeta]);

  useEffect(() => {
    if (!businessId || !deviceId || disableAutoSync) return;

    const timer = setTimeout(() => {
      void syncNow();
    }, 0);

    const appStateSub = AppState.addEventListener('change', (nextState: AppStateStatus) => {
      if (nextState === 'active') {
        void syncNow();
      }
    });

    const netSub = NetInfo.addEventListener((state) => {
      if (state.isConnected && state.isInternetReachable !== false) {
        void syncNow();
      }
    });

    return () => {
      clearTimeout(timer);
      appStateSub.remove();
      netSub();
    };
  }, [businessId, deviceId, disableAutoSync, syncNow]);

  const value = useMemo<SyncContextValue>(
    () => ({
      status,
      pendingCount,
      lastSyncedAt,
      lastError,
      syncNow,
    }),
    [status, pendingCount, lastSyncedAt, lastError, syncNow],
  );

  return <SyncContext.Provider value={value}>{children}</SyncContext.Provider>;
}

export function useSync(): SyncContextValue {
  const ctx = useContext(SyncContext);
  if (!ctx) {
    throw new Error('useSync must be used inside a SyncProvider');
  }
  return ctx;
}
