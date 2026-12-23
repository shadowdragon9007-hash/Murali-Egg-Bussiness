import {
  completeAuthSessionFromUrl,
  getCurrentPlatform,
  getOrCreateDeviceId,
  requestPasswordReset,
  signInWithEmail,
  signInWithGoogle,
  signOutCurrentDevice,
  signUpWithEmail,
  updatePassword,
} from '@/services';
import { getSupabaseConfig } from '@/lib/supabase';

const mockSignUp = jest.fn();
const mockSignInWithPassword = jest.fn();
const mockSignInWithOAuth = jest.fn();
const mockExchangeCodeForSession = jest.fn();
const mockSetSession = jest.fn();
const mockResetPasswordForEmail = jest.fn();
const mockUpdateUser = jest.fn();
const mockSignOut = jest.fn();
const mockRpc = jest.fn();
const mockOpenAuthSessionAsync = jest.fn();

jest.mock('@/lib/supabase', () => {
  const actual = jest.requireActual('@/lib/supabase');
  return {
    ...actual,
    getSupabaseClient: () => ({
      auth: {
        signUp: mockSignUp,
        signInWithPassword: mockSignInWithPassword,
        signInWithOAuth: mockSignInWithOAuth,
        exchangeCodeForSession: mockExchangeCodeForSession,
        setSession: mockSetSession,
        resetPasswordForEmail: mockResetPasswordForEmail,
        updateUser: mockUpdateUser,
        signOut: mockSignOut,
      },
      rpc: mockRpc,
    }),
  };
});

jest.mock('expo-web-browser', () => ({
  openAuthSessionAsync: (...args: unknown[]) => mockOpenAuthSessionAsync(...args),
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

jest.mock('expo-crypto', () => ({
  randomUUID: jest.fn(() => '11111111-2222-4333-8444-555555555555'),
}));

jest.mock('expo-linking', () => ({
  createURL: jest.fn((path: string) => `eggmanager://${path.replace(/^\//, '')}`),
}));

describe('Phase 2 Supabase Email/Password Auth & Device Services', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSignUp.mockResolvedValue({ data: { user: { id: 'u1' }, session: null }, error: null });
    mockSignInWithPassword.mockResolvedValue({ data: { session: {} }, error: null });
    mockSignInWithOAuth.mockResolvedValue({
      data: { url: 'https://vyuxdpettebklecyqwll.supabase.co/auth/v1/authorize?provider=google' },
      error: null,
    });
    mockExchangeCodeForSession.mockResolvedValue({
      data: { session: { access_token: 'at-pkce', user: { id: 'u1' } } },
      error: null,
    });
    mockSetSession.mockResolvedValue({
      data: { session: { access_token: 'at-implicit', user: { id: 'u1' } } },
      error: null,
    });
    mockResetPasswordForEmail.mockResolvedValue({ data: {}, error: null });
    mockUpdateUser.mockResolvedValue({ data: { user: {} }, error: null });
    mockSignOut.mockResolvedValue({ error: null });
    mockRpc.mockResolvedValue({ data: { logged: true }, error: null });
  });

  test('throws clear error when Supabase env vars are missing', () => {
    const prevUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;
    delete process.env.EXPO_PUBLIC_SUPABASE_URL;
    delete process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;

    expect(() => getSupabaseConfig()).toThrow('Missing EXPO_PUBLIC_SUPABASE_URL');

    process.env.EXPO_PUBLIC_SUPABASE_URL = prevUrl;
    process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY = prevKey;
  });

  test('normalizes email during sign-up (with emailRedirectTo) and sign-in', async () => {
    await signUpWithEmail('  Owner@Example.COM ', 'SecretPass123');
    expect(mockSignUp).toHaveBeenCalledWith({
      email: 'owner@example.com',
      password: 'SecretPass123',
      options: {
        emailRedirectTo: 'eggmanager://auth/callback',
      },
    });

    await signInWithEmail('  Staff@Example.COM ', 'SecretPass123');
    expect(mockSignInWithPassword).toHaveBeenCalledWith({
      email: 'staff@example.com',
      password: 'SecretPass123',
    });
  });

  test('completes email confirmation deep link (implicit tokens and PKCE code) and rejects errors', async () => {
    const signupResult = await completeAuthSessionFromUrl(
      'eggmanager://auth/callback#access_token=at1&refresh_token=rt1&type=signup',
    );
    expect(mockSetSession).toHaveBeenCalledWith({ access_token: 'at1', refresh_token: 'rt1' });
    expect(signupResult).toEqual({ handled: true, type: 'signup', sessionEstablished: true });

    const pkceResult = await completeAuthSessionFromUrl(
      'eggmanager://auth/callback?code=pkce-code-123',
    );
    expect(mockExchangeCodeForSession).toHaveBeenCalledWith('pkce-code-123');
    expect(pkceResult).toEqual({ handled: true, type: 'oauth', sessionEstablished: true });

    await expect(
      completeAuthSessionFromUrl(
        'eggmanager://auth/callback?error=access_denied&error_description=Link+expired',
      ),
    ).rejects.toThrow('Link expired');

    const ignored = await completeAuthSessionFromUrl('eggmanager://home');
    expect(ignored).toEqual({ handled: false, type: 'unknown', sessionEstablished: false });
  });

  test('completes Google OAuth sign-in, handles cancellation, and surfaces errors', async () => {
    mockOpenAuthSessionAsync.mockResolvedValueOnce({
      type: 'success',
      url: 'eggmanager://auth/callback?code=google-auth-code',
    });

    const success = await signInWithGoogle();
    expect(mockSignInWithOAuth).toHaveBeenCalledWith({
      provider: 'google',
      options: {
        redirectTo: 'eggmanager://auth/callback',
        skipBrowserRedirect: true,
      },
    });
    expect(mockExchangeCodeForSession).toHaveBeenCalledWith('google-auth-code');
    expect(success).toEqual({ status: 'success' });

    mockOpenAuthSessionAsync.mockResolvedValueOnce({ type: 'cancel' });
    const cancelled = await signInWithGoogle();
    expect(cancelled).toEqual({ status: 'cancelled' });

    mockSignInWithOAuth.mockResolvedValueOnce({
      data: { url: null },
      error: new Error('OAuth disabled'),
    });
    await expect(signInWithGoogle()).rejects.toThrow('OAuth disabled');
  });

  test('requests password recovery using app deep link and updates password', async () => {
    await requestPasswordReset(' Owner@Example.COM ');
    expect(mockResetPasswordForEmail).toHaveBeenCalledWith('owner@example.com', {
      redirectTo: 'eggmanager://auth/reset-password',
    });

    await updatePassword('NewStrongPass123');
    expect(mockUpdateUser).toHaveBeenCalledWith({ password: 'NewStrongPass123' });
  });

  test('signs out ONLY current device with scope: local and logs activity', async () => {
    await signOutCurrentDevice('biz-uuid-1');

    expect(mockRpc).toHaveBeenCalledWith(
      'log_device_activity',
      expect.objectContaining({
        p_business_id: 'biz-uuid-1',
        p_action: 'USER_SIGNED_OUT',
      }),
    );
    expect(mockSignOut).toHaveBeenCalledWith({ scope: 'local' });
  });

  test('creates and persists a stable device UUID and valid platform', async () => {
    const id1 = await getOrCreateDeviceId();
    const id2 = await getOrCreateDeviceId();
    expect(id1).toBe('11111111-2222-4333-8444-555555555555');
    expect(id2).toBe(id1);
    expect(['ios', 'android', 'other']).toContain(getCurrentPlatform());
  });
});
