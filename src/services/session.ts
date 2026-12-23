import type { SupabaseClient } from '@supabase/supabase-js';
import { getSyncStateValue, setSyncStateValue, type SqliteDriver } from '@/db';
import { upsertLocalWorkspaceContext, type ActorContext } from '@/repositories';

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
  readonly deviceId: string;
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
  const cachedBusinessId = await getSyncStateValue(params.db, 'active_business_id');
  const cachedRevoked = (await getSyncStateValue(params.db, 'device_revoked')) === '1';

  // Persist current device_id in sync_state
  await setSyncStateValue(params.db, 'device_id', params.deviceId);

  if (!cachedBusinessId) {
    // User is signed in, but hasn't selected/created a business workspace yet
    const { data: memberships, error: memErr } = await params.supabase
      .from('business_members')
      .select(
        'id, business_id, role, display_name, businesses!inner(id, name, name_ta, eggs_per_plate, currency_code, timezone, created_at)',
      )
      .eq('user_id', user.id)
      .eq('is_active', true)
      .limit(1);

    if (memErr || !memberships || memberships.length === 0) {
      return {
        authenticated: true,
        actor: null,
        deviceRevoked: false,
        offlineReady: false,
        errorMessage: memErr?.message ?? null,
      };
    }

    const first = memberships[0] as Record<string, unknown>;
    const biz = (
      Array.isArray(first.businesses) ? first.businesses[0] : first.businesses
    ) as Record<string, unknown>;
    const businessId = String(first.business_id);

    await upsertLocalWorkspaceContext(params.db, {
      business: {
        id: businessId,
        name: String(biz.name),
        name_ta: (biz.name_ta as string | null) ?? null,
        eggs_per_plate: Number(biz.eggs_per_plate ?? 30),
        currency_code: String(biz.currency_code ?? 'INR'),
        timezone: String(biz.timezone ?? 'Asia/Kolkata'),
        created_at: String(biz.created_at),
      },
      member: {
        id: String(first.id),
        user_id: user.id,
        role: first.role as 'owner' | 'staff',
        display_name: String(first.display_name),
      },
      device: {
        id: params.deviceId,
        device_name: params.deviceName,
        platform: params.platform,
        app_version: params.appVersion ?? null,
      },
    });

    await setSyncStateValue(params.db, 'active_business_id', businessId);
    await setSyncStateValue(params.db, 'device_revoked', '0');

    const { error: regErr } = await params.supabase.rpc('register_device', {
      p_business_id: businessId,
      p_device_id: params.deviceId,
      p_device_name: params.deviceName,
      p_platform: params.platform,
      p_app_version: params.appVersion ?? null,
    });

    const isRevoked = Boolean(
      regErr &&
      (regErr.message.toLowerCase().includes('revoked') ||
        regErr.message.toLowerCase().includes('unregistered')),
    );
    if (isRevoked) {
      await setSyncStateValue(params.db, 'device_revoked', '1');
    }

    return {
      authenticated: true,
      actor: { businessId, userId: user.id, deviceId: params.deviceId },
      deviceRevoked: isRevoked,
      offlineReady: true,
      errorMessage: regErr?.message ?? null,
    };
  }

  // Cached workspace exists: try online device refresh, but gracefully fall back offline
  let deviceRevoked = cachedRevoked;
  let errorMessage: string | null = null;

  try {
    const { error: regErr } = await params.supabase.rpc('register_device', {
      p_business_id: cachedBusinessId,
      p_device_id: params.deviceId,
      p_device_name: params.deviceName,
      p_platform: params.platform,
      p_app_version: params.appVersion ?? null,
    });

    if (regErr) {
      errorMessage = regErr.message;
      const lower = regErr.message.toLowerCase();
      if (lower.includes('revoked') || lower.includes('unregistered')) {
        deviceRevoked = true;
        await setSyncStateValue(params.db, 'device_revoked', '1');
      }
    } else {
      deviceRevoked = false;
      await setSyncStateValue(params.db, 'device_revoked', '0');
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
      deviceId: params.deviceId,
    },
    deviceRevoked,
    offlineReady: true,
    errorMessage,
  };
}
