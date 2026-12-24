import type { SupabaseClient } from '@supabase/supabase-js';
import { getSyncStateValue, setSyncStateValue, type SqliteDriver } from '@/db';
import {
  clearAllLocalBusinessData,
  updateLocalBusinessProfile,
  upsertLocalWorkspaceContext,
  type ActorContext,
} from '@/repositories';
import { EMAIL_VERIFICATION_REQUIRED_MESSAGE, isUnconfirmedEmailUser } from './auth';
import { clearDeviceId, getOrCreateDeviceId } from './device';

export interface RestoredSessionState {
  readonly authenticated: boolean;
  readonly actor: ActorContext | null;
  readonly deviceRevoked: boolean;
  readonly offlineReady: boolean;
  readonly errorMessage: string | null;
}

/**
 * Restores the user's Supabase Auth session and active business/device context across app restarts.
 * Works both online (refreshing device registration) and offline (using cached `sync_state` + SQLite).
 */
export async function restoreAppSession(params: {
  readonly db: SqliteDriver;
  readonly supabase: SupabaseClient;
  readonly deviceId?: string;
  readonly deviceName: string;
  readonly platform: 'ios' | 'android' | 'other';
  readonly appVersion?: string;
}): Promise<RestoredSessionState> {
  const { data: sessionData, error: sessionErr } = await params.supabase.auth.getSession();

  if (sessionErr || !sessionData.session?.user) {
    return {
      authenticated: false,
      actor: null,
      deviceRevoked: false,
      offlineReady: false,
      errorMessage: sessionErr?.message ?? null,
    };
  }

  const user = sessionData.session.user;

  if (isUnconfirmedEmailUser(user)) {
    if (typeof params.supabase.auth.signOut === 'function') {
      await params.supabase.auth.signOut({ scope: 'local' });
    }
    return {
      authenticated: false,
      actor: null,
      deviceRevoked: false,
      offlineReady: false,
      errorMessage: EMAIL_VERIFICATION_REQUIRED_MESSAGE,
    };
  }

  const effectiveDeviceId = params.deviceId ?? (await getOrCreateDeviceId(user.id));
  const cachedUserId = await getSyncStateValue(params.db, 'active_user_id');
  let cachedBusinessId = await getSyncStateValue(params.db, 'active_business_id');

  // Strict account-switch isolation: never reuse previous user's local SQLite cache
  if (cachedBusinessId) {
    let belongsToCurrentUser = cachedUserId === user.id;
    if (!belongsToCurrentUser && !cachedUserId) {
      const localMember = await params.db.getFirstAsync<{ user_id: string }>(
        `SELECT user_id FROM business_members WHERE business_id = ? AND user_id = ? LIMIT 1;`,
        [cachedBusinessId, user.id],
      );
      belongsToCurrentUser = Boolean(localMember);
    }
    if (!belongsToCurrentUser) {
      await clearAllLocalBusinessData(params.db);
      cachedBusinessId = null;
    }
  }

  const cachedRevoked = (await getSyncStateValue(params.db, 'device_revoked')) === '1';
  if (cachedRevoked) {
    await clearAllLocalBusinessData(params.db);
    await clearDeviceId(user.id);
    if (typeof params.supabase.auth.signOut === 'function') {
      await params.supabase.auth.signOut({ scope: 'local' });
    }
    return {
      authenticated: false,
      actor: null,
      deviceRevoked: true,
      offlineReady: false,
      errorMessage: 'Device has been revoked.',
    };
  }

  // Persist current account-scoped device_id & active_user_id in sync_state
  await setSyncStateValue(params.db, 'device_id', effectiveDeviceId);
  await setSyncStateValue(params.db, 'active_user_id', user.id);

  if (!cachedBusinessId) {
    // Automatically provision or fetch this user's dedicated 1:1 business & register their device
    const { data: bizPayload, error: ensureErr } = await params.supabase.rpc(
      'ensure_personal_business',
      {
        p_device_id: effectiveDeviceId,
        p_device_name: params.deviceName,
        p_platform: params.platform,
        p_app_version: params.appVersion ?? null,
      },
    );

    if (ensureErr || !bizPayload) {
      const msg = ensureErr?.message ?? 'Failed to provision personal business';
      const lower = msg.toLowerCase();
      const isRevoked = lower.includes('revoked') || lower.includes('unregistered');
      if (isRevoked) {
        await clearAllLocalBusinessData(params.db);
        await clearDeviceId(user.id);
        await setSyncStateValue(params.db, 'device_revoked', '1');
        if (typeof params.supabase.auth.signOut === 'function') {
          await params.supabase.auth.signOut({ scope: 'local' });
        }
      }
      return {
        authenticated: isRevoked ? false : true,
        actor: null,
        deviceRevoked: isRevoked,
        offlineReady: false,
        errorMessage: msg,
      };
    }

    const p = bizPayload as Record<string, unknown>;
    const businessId = String(p.business_id);

    await upsertLocalWorkspaceContext(params.db, {
      business: {
        id: businessId,
        name: String(p.business_name),
        name_ta: (p.business_name_ta as string | null) ?? null,
        username: (p.username as string | null) ?? null,
        eggs_per_plate: Number(p.eggs_per_plate ?? 30),
        currency_code: String(p.currency_code ?? 'INR'),
        timezone: String(p.timezone ?? 'Asia/Kolkata'),
        created_at: String(p.created_at ?? new Date().toISOString()),
      },
      member: {
        id: String(p.member_id),
        user_id: user.id,
        role: 'owner',
        display_name: String(p.display_name ?? 'Owner'),
      },
      device: {
        id: effectiveDeviceId,
        device_name: params.deviceName,
        platform: params.platform,
        app_version: params.appVersion ?? null,
      },
    });

    await setSyncStateValue(params.db, 'active_business_id', businessId);
    await setSyncStateValue(params.db, 'active_user_id', user.id);
    await setSyncStateValue(params.db, 'device_revoked', '0');

    return {
      authenticated: true,
      actor: { businessId, userId: user.id, deviceId: effectiveDeviceId },
      deviceRevoked: false,
      offlineReady: true,
      errorMessage: null,
    };
  }

  // Cached workspace exists for THIS user: try online device refresh, gracefully fall back offline
  let deviceRevoked: boolean = cachedRevoked;
  let errorMessage: string | null = null;

  try {
    const { data: regData, error: regErr } = await params.supabase.rpc('register_device', {
      p_business_id: cachedBusinessId,
      p_device_id: effectiveDeviceId,
      p_device_name: params.deviceName,
      p_platform: params.platform,
      p_app_version: params.appVersion ?? null,
    });

    if (regErr) {
      errorMessage = regErr.message;
      const lower = regErr.message.toLowerCase();
      if (lower.includes('revoked') || lower.includes('unregistered')) {
        deviceRevoked = true;
        await clearAllLocalBusinessData(params.db);
        await clearDeviceId(user.id);
        await setSyncStateValue(params.db, 'device_revoked', '1');
        if (typeof params.supabase.auth.signOut === 'function') {
          await params.supabase.auth.signOut({ scope: 'local' });
        }
        return {
          authenticated: false,
          actor: null,
          deviceRevoked: true,
          offlineReady: false,
          errorMessage,
        };
      }
    } else {
      deviceRevoked = false;
      await setSyncStateValue(params.db, 'device_revoked', '0');
      const regObj = (regData ?? {}) as Record<string, unknown>;
      if (typeof regObj.business_name === 'string') {
        await updateLocalBusinessProfile(params.db, cachedBusinessId, {
          username: typeof regObj.username === 'string' ? regObj.username : null,
          name: regObj.business_name,
        });
      }
    }
  } catch (err) {
    // Offline startup: preserve cached actor & unsynchronized local records
    errorMessage = err instanceof Error ? err.message : 'Offline';
  }

  return {
    authenticated: true,
    actor: {
      businessId: cachedBusinessId,
      userId: user.id,
      deviceId: effectiveDeviceId,
    },
    deviceRevoked,
    offlineReady: true,
    errorMessage,
  };
}
