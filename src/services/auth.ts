import * as Linking from 'expo-linking';
import * as WebBrowser from 'expo-web-browser';
import type { SqliteDriver } from '@/db';
import { getSupabaseClient } from '@/lib/supabase';
import { clearAllLocalBusinessData } from '@/repositories';
import { getCurrentPlatform, getOrCreateDeviceId, logDeviceActivity } from './device';

export const AUTH_CALLBACK_PATH = '/auth/callback';

export type MemberRole = 'owner' | 'staff';

export type AuthCallbackType = 'signup' | 'recovery' | 'oauth' | 'magiclink' | 'unknown';

export interface AuthCallbackResult {
  readonly handled: boolean;
  readonly type: AuthCallbackType;
  readonly sessionEstablished: boolean;
}

export interface GoogleSignInResult {
  readonly status: 'success' | 'cancelled';
}

export interface BusinessMembership {
  readonly id: string;
  readonly business_id: string;
  readonly role: MemberRole;
  readonly display_name: string;
  readonly is_active: boolean;
  readonly business: {
    readonly id: string;
    readonly name: string;
    readonly name_ta: string | null;
    readonly eggs_per_plate: number;
    readonly currency_code: string;
    readonly timezone: string;
  };
}

export function getAuthRedirectUrl(path: string = AUTH_CALLBACK_PATH): string {
  return Linking.createURL(path);
}

function parseParamSegment(segment: string, target: Record<string, string>): void {
  if (!segment) {
    return;
  }
  for (const pair of segment.split('&')) {
    if (!pair) continue;
    const eqIndex = pair.indexOf('=');
    const rawKey = eqIndex >= 0 ? pair.slice(0, eqIndex) : pair;
    const rawValue = eqIndex >= 0 ? pair.slice(eqIndex + 1) : '';
    const key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
    const value = decodeURIComponent(rawValue.replace(/\+/g, ' '));
    if (key) {
      target[key] = value;
    }
  }
}

export function extractAuthParamsFromUrl(url: string): Record<string, string> {
  const params: Record<string, string> = {};
  const hashIndex = url.indexOf('#');
  const beforeHash = hashIndex >= 0 ? url.slice(0, hashIndex) : url;
  const hashPart = hashIndex >= 0 ? url.slice(hashIndex + 1) : '';

  const queryIndex = beforeHash.indexOf('?');
  const queryPart = queryIndex >= 0 ? beforeHash.slice(queryIndex + 1) : '';

  parseParamSegment(queryPart, params);
  parseParamSegment(hashPart, params);
  return params;
}

function normalizeCallbackType(rawType: string | undefined, hasCode: boolean): AuthCallbackType {
  if (rawType === 'signup' || rawType === 'recovery' || rawType === 'magiclink') {
    return rawType;
  }
  if (hasCode) {
    return 'oauth';
  }
  return 'unknown';
}

/**
 * Completes a Supabase auth session from an incoming deep-link URL
 * (email confirmation, Google OAuth, or password recovery).
 */
export async function completeAuthSessionFromUrl(url: string): Promise<AuthCallbackResult> {
  const params = extractAuthParamsFromUrl(url);
  const hasAuthParam = Boolean(
    params.code ||
    params.access_token ||
    params.refresh_token ||
    params.error ||
    params.error_description,
  );
  const isAuthPath = url.includes('auth/callback') || url.includes('auth/reset-password');

  if (!hasAuthParam && !isAuthPath) {
    return { handled: false, type: 'unknown', sessionEstablished: false };
  }

  if (params.error || params.error_description) {
    throw new Error(params.error_description || params.error || 'Authentication failed');
  }

  const supabase = getSupabaseClient();
  const type = normalizeCallbackType(params.type, Boolean(params.code));

  if (params.code) {
    const { data, error } = await supabase.auth.exchangeCodeForSession(params.code);
    if (error) {
      throw error;
    }
    return {
      handled: true,
      type,
      sessionEstablished: Boolean(data.session),
    };
  }

  if (params.access_token && params.refresh_token) {
    const { data, error } = await supabase.auth.setSession({
      access_token: params.access_token,
      refresh_token: params.refresh_token,
    });
    if (error) {
      throw error;
    }
    return {
      handled: true,
      type: type === 'unknown' ? 'oauth' : type,
      sessionEstablished: Boolean(data.session),
    };
  }

  return { handled: true, type, sessionEstablished: false };
}

export async function signUpWithEmail(email: string, password: string) {
  const supabase = getSupabaseClient();
  const emailRedirectTo = getAuthRedirectUrl();
  const { data, error } = await supabase.auth.signUp({
    email: email.trim().toLowerCase(),
    password,
    options: {
      emailRedirectTo,
    },
  });
  if (error) {
    throw error;
  }
  return data;
}

export async function signInWithEmail(email: string, password: string) {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase.auth.signInWithPassword({
    email: email.trim().toLowerCase(),
    password,
  });
  if (error) {
    throw error;
  }
  return data;
}

/**
 * Initiates Supabase Google OAuth in an Expo WebBrowser session and establishes
 * the local Supabase session from the `eggmanager://auth/callback` redirect.
 */
export async function signInWithGoogle(): Promise<GoogleSignInResult> {
  const supabase = getSupabaseClient();
  const redirectTo = getAuthRedirectUrl();

  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: 'google',
    options: {
      redirectTo,
      skipBrowserRedirect: true,
    },
  });

  if (error) {
    throw error;
  }
  if (!data?.url) {
    throw new Error('Unable to start Google sign-in.');
  }

  const browserResult = await WebBrowser.openAuthSessionAsync(data.url, redirectTo);
  if (browserResult.type === 'cancel' || browserResult.type === 'dismiss') {
    return { status: 'cancelled' };
  }
  if (browserResult.type !== 'success' || !browserResult.url) {
    throw new Error('Google sign-in did not complete.');
  }

  const callback = await completeAuthSessionFromUrl(browserResult.url);
  if (!callback.sessionEstablished) {
    throw new Error('Google sign-in did not return an active session.');
  }

  return { status: 'success' };
}

/**
 * Initiates Supabase password recovery email with deep link back to this app.
 */
export async function requestPasswordReset(email: string): Promise<void> {
  const supabase = getSupabaseClient();
  const redirectTo = Linking.createURL('/auth/reset-password');
  const { error } = await supabase.auth.resetPasswordForEmail(email.trim().toLowerCase(), {
    redirectTo,
  });
  if (error) {
    throw error;
  }
}

/**
 * Completes password recovery once the user opens the recovery deep link and sets a new password.
 */
export async function updatePassword(newPassword: string): Promise<void> {
  const supabase = getSupabaseClient();
  const { error } = await supabase.auth.updateUser({ password: newPassword });
  if (error) {
    throw error;
  }
}

/**
 * Signs out ONLY this physical phone (`scope: 'local'`) and clears cached local SQLite
 * business data so switching accounts on the same device never leaks the previous user's data.
 */
export async function signOutCurrentDevice(
  activeBusinessId?: string,
  db?: SqliteDriver,
): Promise<void> {
  if (activeBusinessId) {
    try {
      await logDeviceActivity({
        businessId: activeBusinessId,
        action: 'USER_SIGNED_OUT',
      });
    } catch {
      // Do not block local sign-out if network is offline while signing out
    }
  }
  const supabase = getSupabaseClient();
  const { error } = await supabase.auth.signOut({ scope: 'local' });
  if (error) {
    throw error;
  }
  if (db) {
    await clearAllLocalBusinessData(db);
  }
}

export async function getMyBusinessMemberships(): Promise<BusinessMembership[]> {
  const supabase = getSupabaseClient();
  const {
    data: { user },
    error: userError,
  } = await supabase.auth.getUser();

  if (userError) {
    throw userError;
  }
  if (!user) {
    return [];
  }

  const { data, error } = await supabase
    .from('business_members')
    .select(
      'id, business_id, role, display_name, is_active, businesses!inner(id, name, name_ta, eggs_per_plate, currency_code, timezone)',
    )
    .eq('user_id', user.id)
    .eq('is_active', true);

  if (error) {
    throw error;
  }

  return (data ?? []).map((row) => {
    const biz = Array.isArray(row.businesses) ? row.businesses[0] : row.businesses;
    return {
      id: row.id as string,
      business_id: row.business_id as string,
      role: row.role as MemberRole,
      display_name: row.display_name as string,
      is_active: row.is_active as boolean,
      business: biz as BusinessMembership['business'],
    };
  });
}

export async function createBusinessWorkspace(params: {
  readonly businessName: string;
  readonly businessNameTa?: string;
  readonly ownerDisplayName: string;
  readonly deviceName: string;
}): Promise<{ readonly businessId: string; readonly deviceId: string }> {
  const supabase = getSupabaseClient();
  const { data: sessionData } = await supabase.auth.getSession();
  const deviceId = await getOrCreateDeviceId(sessionData.session?.user?.id);

  const { data, error } = await supabase.rpc('create_business_workspace', {
    p_business_name: params.businessName,
    p_business_name_ta: params.businessNameTa ?? null,
    p_owner_display_name: params.ownerDisplayName,
    p_device_id: deviceId,
    p_device_name: params.deviceName,
    p_platform: getCurrentPlatform(),
  });

  if (error) {
    throw error;
  }

  const result = data as { business_id: string; device_id: string };
  return {
    businessId: result.business_id,
    deviceId: result.device_id,
  };
}

export async function addBusinessMemberByEmail(params: {
  readonly businessId: string;
  readonly memberEmail: string;
  readonly displayName: string;
  readonly role?: MemberRole;
}): Promise<{ readonly memberId: string; readonly userId: string }> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase.rpc('add_business_member_by_email', {
    p_business_id: params.businessId,
    p_member_email: params.memberEmail,
    p_display_name: params.displayName,
    p_role: params.role ?? 'staff',
  });

  if (error) {
    throw error;
  }

  const result = data as { member_id: string; user_id: string };
  return {
    memberId: result.member_id,
    userId: result.user_id,
  };
}
