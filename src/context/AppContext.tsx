import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { getLocalDatabase, type SqliteDriver } from '@/db';
import { getSupabaseClient } from '@/lib/supabase';
import type { ActorContext } from '@/repositories';
import {
  getCurrentPlatform,
  getOrCreateDeviceId,
  restoreAppSession,
  signOutCurrentDevice,
} from '@/services';

interface AppContextValue {
  readonly db: SqliteDriver | null;
  readonly loading: boolean;
  readonly authenticated: boolean;
  readonly actor: ActorContext | null;
  readonly businessName: string;
  readonly deviceRevoked: boolean;
  readonly dataVersion: number;
  readonly bumpDataVersion: () => void;
  readonly refreshSession: () => Promise<void>;
  readonly signOut: () => Promise<void>;
}

const AppContext = createContext<AppContextValue | undefined>(undefined);

export function AppProvider({
  children,
  injectedDb,
  initialActor,
  initialBusinessName,
}: {
  readonly children: React.ReactNode;
  readonly injectedDb?: SqliteDriver;
  readonly initialActor?: ActorContext | null;
  readonly initialBusinessName?: string;
}) {
  const [db, setDb] = useState<SqliteDriver | null>(injectedDb ?? null);
  const [loading, setLoading] = useState(injectedDb === undefined);
  const [authenticated, setAuthenticated] = useState(Boolean(initialActor));
  const [actor, setActor] = useState<ActorContext | null>(initialActor ?? null);
  const [businessName, setBusinessName] = useState(initialBusinessName ?? '');
  const [deviceRevoked, setDeviceRevoked] = useState(false);
  const [dataVersion, setDataVersion] = useState(0);

  const bumpDataVersion = useCallback(() => {
    setDataVersion((v) => v + 1);
  }, []);

  const loadBusinessName = useCallback(async (driver: SqliteDriver, businessId: string) => {
    const row = await driver.getFirstAsync<{ name: string }>(
      `SELECT name FROM businesses WHERE id = ?;`,
      [businessId],
    );
    if (row?.name) {
      setBusinessName(row.name);
    }
  }, []);

  const refreshSession = useCallback(async () => {
    const driver = db ?? (await getLocalDatabase());
    setDb(driver);

    const [deviceId, supabase] = await Promise.all([
      getOrCreateDeviceId(),
      Promise.resolve(getSupabaseClient()),
    ]);
    const restored = await restoreAppSession({
      db: driver,
      supabase,
      deviceId,
      deviceName: 'Mobile Device',
      platform: getCurrentPlatform(),
    });

    setAuthenticated(restored.authenticated);
    setActor(restored.actor);
    setDeviceRevoked(restored.deviceRevoked);

    if (restored.actor) {
      await loadBusinessName(driver, restored.actor.businessId);
    } else {
      setBusinessName('');
    }
    setDataVersion((v) => v + 1);
  }, [db, loadBusinessName]);

  const signOut = useCallback(async () => {
    await signOutCurrentDevice(actor?.businessId);
    setAuthenticated(false);
    setActor(null);
    setBusinessName('');
    setDeviceRevoked(false);
  }, [actor?.businessId]);

  useEffect(() => {
    if (injectedDb !== undefined) {
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        await refreshSession();
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [injectedDb, refreshSession]);

  const value = useMemo<AppContextValue>(
    () => ({
      db,
      loading,
      authenticated,
      actor,
      businessName,
      deviceRevoked,
      dataVersion,
      bumpDataVersion,
      refreshSession,
      signOut,
    }),
    [
      db,
      loading,
      authenticated,
      actor,
      businessName,
      deviceRevoked,
      dataVersion,
      bumpDataVersion,
      refreshSession,
      signOut,
    ],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) {
    throw new Error('useApp must be used inside AppProvider');
  }
  return ctx;
}
