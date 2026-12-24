import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import { getSupabaseClient } from '@/lib/supabase';

const DEVICE_ID_STORAGE_KEY = 'egg_manager_device_id';
const fallbackDeviceIds = new Map<string, string>();

export type DevicePlatform = 'ios' | 'android' | 'other';

export interface BusinessDevice {
  readonly id: string;
  readonly business_id: string;
  readonly user_id: string;
  readonly device_name: string;
  readonly platform: DevicePlatform;
  readonly app_version: string | null;
  readonly is_active: boolean;
  readonly last_synced_seq: number;
  readonly last_seen_at: string;
  readonly revoked_at: string | null;
}

export function getCurrentPlatform(): DevicePlatform {
  if (Platform.OS === 'ios') return 'ios';
  if (Platform.OS === 'android') return 'android';
  return 'other';
}

/**
 * Returns a persistent UUID v4 identifying this physical phone installation
 * scoped strictly to the given user account so switching accounts never reuses
 * another user's device_id.
 */
export async function getOrCreateDeviceId(userId?: string): Promise<string> {
  const storageKey = userId ? `${DEVICE_ID_STORAGE_KEY}_${userId}` : DEVICE_ID_STORAGE_KEY;

  if (Platform.OS === 'web') {
    const existingWeb = fallbackDeviceIds.get(storageKey);
    if (existingWeb) {
      return existingWeb;
    }
    const createdWeb = Crypto.randomUUID();
    fallbackDeviceIds.set(storageKey, createdWeb);
    return createdWeb;
  }

  const existing = await SecureStore.getItemAsync(storageKey);
  if (existing) {
    return existing;
  }

  const created = Crypto.randomUUID();
  await SecureStore.setItemAsync(storageKey, created);
  return created;
}

export async function clearDeviceId(userId?: string): Promise<void> {
  const storageKey = userId ? `${DEVICE_ID_STORAGE_KEY}_${userId}` : DEVICE_ID_STORAGE_KEY;
  if (Platform.OS === 'web') {
    fallbackDeviceIds.delete(storageKey);
    return;
  }
  await SecureStore.deleteItemAsync(storageKey);
}

export async function rotateDeviceId(userId?: string): Promise<string> {
  const storageKey = userId ? `${DEVICE_ID_STORAGE_KEY}_${userId}` : DEVICE_ID_STORAGE_KEY;
  const created = Crypto.randomUUID();
  if (Platform.OS === 'web') {
    fallbackDeviceIds.set(storageKey, created);
    return created;
  }
  await SecureStore.setItemAsync(storageKey, created);
  return created;
}

export async function registerCurrentDevice(params: {
  readonly businessId: string;
  readonly deviceName: string;
  readonly appVersion?: string;
}): Promise<{ readonly deviceId: string; readonly status: string }> {
  const supabase = getSupabaseClient();
  const sessionData =
    typeof supabase.auth?.getSession === 'function'
      ? (await supabase.auth.getSession()).data
      : { session: null };
  const deviceId = await getOrCreateDeviceId(sessionData.session?.user?.id);

  const { data, error } = await supabase.rpc('register_device', {
    p_business_id: params.businessId,
    p_device_id: deviceId,
    p_device_name: params.deviceName,
    p_platform: getCurrentPlatform(),
    p_app_version: params.appVersion ?? null,
  });

  if (error) {
    throw error;
  }

  return {
    deviceId,
    status: String((data as { status?: string } | null)?.status ?? 'DEVICE_REGISTERED'),
  };
}

export async function listBusinessDevices(businessId: string): Promise<BusinessDevice[]> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from('devices')
    .select(
      'id, business_id, user_id, device_name, platform, app_version, is_active, last_synced_seq, last_seen_at, revoked_at',
    )
    .eq('business_id', businessId)
    .order('last_seen_at', { ascending: false });

  if (error) {
    throw error;
  }
  return (data ?? []) as BusinessDevice[];
}

export async function revokeBusinessDevice(params: {
  readonly businessId: string;
  readonly targetDeviceId: string;
  readonly reason: string;
}): Promise<void> {
  const supabase = getSupabaseClient();
  const { data: sessionData } = await supabase.auth.getSession();
  const callingDeviceId = await getOrCreateDeviceId(sessionData.session?.user?.id);
  const { error } = await supabase.rpc('revoke_device', {
    p_business_id: params.businessId,
    p_calling_device_id: callingDeviceId,
    p_target_device_id: params.targetDeviceId,
    p_reason: params.reason,
  });
  if (error) {
    throw error;
  }
}

export async function logDeviceActivity(params: {
  readonly businessId: string;
  readonly action: 'USER_SIGNED_IN' | 'USER_SIGNED_OUT' | 'PASSWORD_RESET_REQUESTED';
  readonly details?: Record<string, unknown>;
}): Promise<void> {
  const supabase = getSupabaseClient();
  const sessionData =
    typeof supabase.auth?.getSession === 'function'
      ? (await supabase.auth.getSession()).data
      : { session: null };
  const deviceId = await getOrCreateDeviceId(sessionData.session?.user?.id);
  const { error } = await supabase.rpc('log_device_activity', {
    p_business_id: params.businessId,
    p_device_id: deviceId,
    p_action: params.action,
    p_details: params.details ?? {},
  });
  if (error) {
    throw error;
  }
}
