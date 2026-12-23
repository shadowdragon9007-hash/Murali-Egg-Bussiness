import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import * as Linking from 'expo-linking';
import { getLocalDatabase, type SqliteDriver } from '@/db';
import { getSupabaseClient } from '@/lib/supabase';
import { clearAllLocalBusinessData, type ActorContext } from '@/repositories';
import {
  completeAuthSessionFromUrl,
  getCurrentPlatform,
  getOrCreateDeviceId,
  restoreAppSession,
  signOutCurrentDevice,
} from '@/services';

export interface AuthNotice {
  readonly tone: 'success' | 'error';
  readonly text: string;
}

interface AppContextValue {
  readonly db: SqliteDriver | null;
  readonly loading: boolean;
  readonly authenticated: boolean;
  readonly actor: ActorContext | null;
  readonly businessName: string;
  readonly deviceRevoked: boolean;
  readonly dataVersion: number;
  readonly authNotice: AuthNotice | null;
  readonly clearAuthNotice: () => void;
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
  const [authNotice, setAuthNotice] = useState<AuthNotice | null>(null);
  const dbRef = useRef<SqliteDriver | null>(injectedDb ?? null);
  const actorUserIdRef = useRef<string | null>(initialActor?.userId ?? null);

  useEffect(() => {
    dbRef.current = db;
  }, [db]);

  useEffect(() => {
    actorUserIdRef.current = actor?.userId ?? null;
  }, [actor?.userId]);

  const clearAuthNotice = useCallback(() => {
    setAuthNotice(null);
  }, []);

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

    const supabase = getSupabaseClient();
    const { data: sessionData } = await supabase.auth.getSession();
    const userId = sessionData.session?.user?.id;
    const deviceId = userId ? await getOrCreateDeviceId(userId) : undefined;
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
    await signOutCurrentDevice(actor?.businessId, db ?? undefined);
    setAuthenticated(false);
    setActor(null);
    setBusinessName('');
    setDeviceRevoked(false);
    setAuthNotice(null);
  }, [actor?.businessId, db]);

  const handleIncomingAuthUrl = useCallback(
    async (url: string): Promise<boolean> => {
      try {
        const result = await completeAuthSessionFromUrl(url);
        if (!result.handled) {
          return false;
        }
        if (result.sessionEstablished) {
          await refreshSession();
          setAuthNotice({
            tone: 'success',
            text:
              result.type === 'signup'
                ? 'Email confirmed. You are now signed in.'
                : 'Authentication completed.',
          });
        } else {
          setAuthNotice({
            tone: 'error',
            text: 'Verification link did not establish a session. Please try signing in.',
          });
        }
        return true;
      } catch (err) {
        setAuthNotice({
          tone: 'error',
          text: err instanceof Error ? err.message : 'Authentication link failed.',
        });
        return true;
      }
    },
    [refreshSession],
  );

  useEffect(() => {
    if (injectedDb !== undefined) {
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const initialUrl = await Linking.getInitialURL();
        const handledInitial = initialUrl ? await handleIncomingAuthUrl(initialUrl) : false;
        if (!handledInitial) {
          await refreshSession();
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();

    const subscription = Linking.addEventListener('url', ({ url }) => {
      void handleIncomingAuthUrl(url);
    });

    const supabase = getSupabaseClient();
    const {
      data: { subscription: authSubscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (cancelled) return;
      if (event === 'SIGNED_OUT' || !session?.user) {
        void (async () => {
          const driver = dbRef.current ?? (await getLocalDatabase());
          await clearAllLocalBusinessData(driver);
          if (!cancelled) {
            setAuthenticated(false);
            setActor(null);
            setBusinessName('');
            setDeviceRevoked(false);
            setAuthNotice(null);
          }
        })();
        return;
      }

      if (event === 'SIGNED_IN' || event === 'USER_UPDATED') {
        if (actorUserIdRef.current && session.user.id !== actorUserIdRef.current) {
          void refreshSession();
        }
      }
    });

    return () => {
      cancelled = true;
      subscription.remove();
      authSubscription.unsubscribe();
    };
  }, [handleIncomingAuthUrl, injectedDb, refreshSession]);

  const value = useMemo<AppContextValue>(
    () => ({
      db,
      loading,
      authenticated,
      actor,
      businessName,
      deviceRevoked,
      dataVersion,
      authNotice,
      clearAuthNotice,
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
      authNotice,
      clearAuthNotice,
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
