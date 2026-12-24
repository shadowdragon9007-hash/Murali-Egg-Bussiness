import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AppProvider } from '@/context/AppContext';
import { initializeLocalDatabase } from '@/db';
import { I18nProvider } from '@/i18n';
import { AppNavigator } from '@/navigation/AppNavigator';
import { AuthScreen } from '@/screens/AuthScreen';
import { UsernameSetupScreen } from '@/screens/UsernameSetupScreen';
import {
  EMAIL_VERIFICATION_REQUIRED_MESSAGE,
  completeAuthSessionFromUrl,
  formatEggBusinessHeading,
  getAuthRedirectUrl,
  getOrCreateDeviceId,
  resendConfirmationEmail,
  restoreAppSession,
  signInWithEmail,
  signOutCurrentDevice,
  signUpWithEmail,
} from '@/services';
import { createTestSqliteDriver } from '../helpers/sqlJsDriver';

const testMetrics = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 0, left: 0, right: 0, bottom: 0 },
};

const mockSignUp = jest.fn();
const mockSignInWithPassword = jest.fn();
const mockResend = jest.fn();
const mockSignOut = jest.fn();
const mockGetSession = jest.fn();
const mockRpc = jest.fn();
const mockExchangeCodeForSession = jest.fn();
const mockSetSession = jest.fn();

const mockSecureStoreMap = new Map<string, string>();
let mockUuidSeq = 0;

jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async (key: string) => mockSecureStoreMap.get(key) ?? null),
  setItemAsync: jest.fn(async (key: string, val: string) => {
    mockSecureStoreMap.set(key, val);
  }),
  deleteItemAsync: jest.fn(async (key: string) => {
    mockSecureStoreMap.delete(key);
  }),
}));

jest.mock('expo-crypto', () => ({
  randomUUID: jest.fn(() => {
    mockUuidSeq += 1;
    return `99999999-9999-4999-8999-${String(mockUuidSeq).padStart(12, '0')}`;
  }),
}));

jest.mock('expo-linking', () => ({
  createURL: jest.fn((path: string) => `eggmanager://${path.replace(/^\/+/, '')}`),
  getInitialURL: jest.fn(async () => null),
  addEventListener: jest.fn(() => ({ remove: jest.fn() })),
}));

jest.mock('@/lib/supabase', () => ({
  getSupabaseClient: () => ({
    auth: {
      signUp: mockSignUp,
      signInWithPassword: mockSignInWithPassword,
      resend: mockResend,
      signOut: mockSignOut,
      getSession: mockGetSession,
      exchangeCodeForSession: mockExchangeCodeForSession,
      setSession: mockSetSession,
      onAuthStateChange: () => ({
        data: { subscription: { unsubscribe: jest.fn() } },
      }),
    },
    rpc: mockRpc,
  }),
}));

describe('Auth Verification, Password Eye Toggle, Username Setup & Single-Device Enforcement', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSignOut.mockResolvedValue({ error: null });
    mockGetSession.mockResolvedValue({ data: { session: null }, error: null });
  });

  test('1-5. Email registration, unconfirmed login rejection, resend confirmation, and expired link handling', async () => {
    expect(getAuthRedirectUrl()).toBe('eggmanager://auth/callback');

    mockSignUp.mockResolvedValueOnce({
      data: { user: { id: 'u1', email: 'new@example.com' }, session: null },
      error: null,
    });
    await signUpWithEmail('new@example.com', 'Password123!');
    expect(mockSignUp).toHaveBeenCalledWith({
      email: 'new@example.com',
      password: 'Password123!',
      options: { emailRedirectTo: 'eggmanager://auth/callback' },
    });

    // Unconfirmed login rejected
    mockSignInWithPassword.mockResolvedValueOnce({
      data: {
        user: {
          id: 'u1',
          email: 'new@example.com',
          email_confirmed_at: null,
          app_metadata: { provider: 'email' },
        },
        session: null,
      },
      error: null,
    });
    await expect(signInWithEmail('new@example.com', 'Password123!')).rejects.toThrow(
      EMAIL_VERIFICATION_REQUIRED_MESSAGE,
    );
    expect(mockSignOut).toHaveBeenCalledWith({ scope: 'local' });

    // Resend confirmation
    mockResend.mockResolvedValueOnce({ error: null });
    await resendConfirmationEmail('new@example.com');
    expect(mockResend).toHaveBeenCalledWith({
      type: 'signup',
      email: 'new@example.com',
      options: { emailRedirectTo: 'eggmanager://auth/callback' },
    });

    // Expired confirmation link handling
    await expect(
      completeAuthSessionFromUrl(
        'eggmanager://auth/callback#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired',
      ),
    ).rejects.toThrow(/expired/i);

    // Already-used confirmation link handling
    await expect(
      completeAuthSessionFromUrl(
        'eggmanager://auth/callback?error=access_denied&error_description=Token+already+used',
      ),
    ).rejects.toThrow(/already been used/i);
  });

  test('6. Password visibility eye toggle shows/hides password without clearing text on Login and Sign Up', async () => {
    const { driver: db } = await createTestSqliteDriver();
    const { findByTestId, getByTestId, getByText } = await render(
      <SafeAreaProvider initialMetrics={testMetrics}>
        <I18nProvider>
          <AppProvider injectedDb={db} initialActor={null}>
            <AuthScreen />
          </AppProvider>
        </I18nProvider>
      </SafeAreaProvider>,
    );

    const passwordInput = await findByTestId('auth-password-input');
    await fireEvent.changeText(passwordInput, 'SecretPass99');
    expect(getByTestId('auth-password-input').props.secureTextEntry).toBe(true);
    expect(getByTestId('auth-password-input').props.value).toBe('SecretPass99');

    await fireEvent.press(getByTestId('auth-password-input-toggle'));
    expect(getByTestId('auth-password-input').props.secureTextEntry).toBe(false);
    expect(getByTestId('auth-password-input').props.value).toBe('SecretPass99');

    // Switch to Sign Up and test confirm-password eye toggle
    await fireEvent.press(getByText('New user? Create an account'));
    const confirmInput = await findByTestId('auth-confirm-password-input');
    await fireEvent.changeText(confirmInput, 'SecretPass99');
    expect(getByTestId('auth-confirm-password-input').props.secureTextEntry).toBe(true);
    await fireEvent.press(getByTestId('auth-confirm-password-input-toggle'));
    expect(getByTestId('auth-confirm-password-input').props.secureTextEntry).toBe(false);
    expect(getByTestId('auth-confirm-password-input').props.value).toBe('SecretPass99');
  });

  test('6b. Unconfirmed login UI shows verify message and Resend Confirmation button', async () => {
    const { driver: db } = await createTestSqliteDriver();
    mockSignInWithPassword.mockResolvedValueOnce({
      data: { user: null, session: null },
      error: { message: 'Email not confirmed' },
    });
    mockResend.mockResolvedValueOnce({ error: null });

    const { findByTestId, getByTestId } = await render(
      <SafeAreaProvider initialMetrics={testMetrics}>
        <I18nProvider>
          <AppProvider injectedDb={db} initialActor={null}>
            <AuthScreen />
          </AppProvider>
        </I18nProvider>
      </SafeAreaProvider>,
    );

    await fireEvent.changeText(await findByTestId('auth-email-input'), 'pending@example.com');
    await fireEvent.changeText(getByTestId('auth-password-input'), 'Password123!');
    await fireEvent.press(getByTestId('auth-submit-btn'));

    await waitFor(() => {
      expect(getByTestId('auth-feedback').props.children).toBe(EMAIL_VERIFICATION_REQUIRED_MESSAGE);
      expect(getByTestId('auth-resend-confirmation-btn')).toBeTruthy();
    });

    await fireEvent.press(getByTestId('auth-resend-confirmation-btn'));
    await waitFor(() => {
      expect(mockResend).toHaveBeenCalledTimes(1);
    });
  });

  test('7-11. First-login username setup, case-insensitive duplicate check, simultaneous conflict, and dynamic heading', async () => {
    expect(formatEggBusinessHeading('shadow')).toBe('Shadow Egg Center');
    expect(formatEggBusinessHeading('vignesh')).toBe('Vignesh Egg Center');
    expect(formatEggBusinessHeading('murali')).toBe('Murali Egg Center');

    const { driver: db } = await createTestSqliteDriver();
    await initializeLocalDatabase(db);
    const bizId = '11111111-1111-4111-8111-111111111111';
    const userId = '22222222-2222-4222-8222-222222222222';
    const deviceId = '33333333-3333-4333-8333-333333333333';
    await db.runAsync(
      `INSERT INTO businesses (id, name, name_ta, username, created_at) VALUES (?, 'My Egg Business', NULL, NULL, '2026-12-24T00:00:00Z');`,
      [bizId],
    );

    mockRpc.mockImplementation(async (fn: string, args: Record<string, unknown>) => {
      if (fn === 'check_username_available') {
        const name = String(args.p_username).toLowerCase();
        if (name === 'shadow') {
          return { data: { available: false, normalized: 'shadow', reason: 'TAKEN' }, error: null };
        }
        return {
          data: {
            available: true,
            normalized: name,
            suggested_heading: formatEggBusinessHeading(name),
            reason: null,
          },
          error: null,
        };
      }
      if (fn === 'claim_business_username') {
        const name = String(args.p_username).toLowerCase();
        if (name === 'raced') {
          return { data: null, error: new Error('Username is already taken') };
        }
        return {
          data: {
            business_id: bizId,
            username: String(args.p_username),
            username_normalized: name,
            business_name: formatEggBusinessHeading(name),
          },
          error: null,
        };
      }
      return { data: null, error: null };
    });

    const { findByTestId, getByTestId } = await render(
      <SafeAreaProvider initialMetrics={testMetrics}>
        <I18nProvider>
          <AppProvider
            injectedDb={db}
            initialActor={{ businessId: bizId, userId, deviceId }}
            initialBusinessName="My Egg Business"
            initialUsername={null}
          >
            <UsernameSetupScreen />
          </AppProvider>
        </I18nProvider>
      </SafeAreaProvider>,
    );

    await fireEvent.changeText(await findByTestId('username-setup-input'), 'Shadow');
    await waitFor(() => {
      expect(getByTestId('username-availability-status').props.children).toBe(
        'This username is already taken',
      );
    });

    // Simultaneous claim rejection
    await fireEvent.changeText(getByTestId('username-setup-input'), 'raced');
    await waitFor(() => {
      expect(getByTestId('username-availability-status').props.children).toBe(
        'Username is available',
      );
    });
    await fireEvent.press(getByTestId('username-save-btn'));
    await waitFor(() => {
      expect(getByTestId('username-setup-error').props.children).toBe(
        'This username is already taken',
      );
    });

    // Valid unique claim updates local SQLite businesses.name & username
    await fireEvent.changeText(getByTestId('username-setup-input'), 'vignesh');
    await waitFor(() => {
      expect(getByTestId('username-heading-preview').props.children).toBe('Vignesh Egg Center');
    });
    await fireEvent.press(getByTestId('username-save-btn'));
    await waitFor(async () => {
      const row = await db.getFirstAsync<{ name: string; username: string | null }>(
        `SELECT name, username FROM businesses WHERE id = ?;`,
        [bizId],
      );
      expect(row?.username).toBe('vignesh');
      expect(row?.name).toBe('Vignesh Egg Center');
    });
  });

  test('7b. Returning user with saved username skips UsernameSetupScreen and sees dashboard', async () => {
    const { driver: db } = await createTestSqliteDriver();
    await initializeLocalDatabase(db);
    const bizId = '11111111-1111-4111-8111-111111111111';
    const userId = '22222222-2222-4222-8222-222222222222';
    const deviceId = '33333333-3333-4333-8333-333333333333';

    const { queryByTestId, findByText } = await render(
      <SafeAreaProvider initialMetrics={testMetrics}>
        <I18nProvider>
          <AppProvider
            injectedDb={db}
            initialActor={{ businessId: bizId, userId, deviceId }}
            initialBusinessName="Murali Egg Center"
            initialUsername="murali"
          >
            <AppNavigator disableAutoSync />
          </AppProvider>
        </I18nProvider>
      </SafeAreaProvider>,
    );

    expect(await findByText('Murali Egg Center')).toBeTruthy();
    expect(queryByTestId('username-setup-input')).toBeNull();
  });

  test('12-15. Phone 1 revoked when Phone 2 logs in: clears cache, signs out, and cannot regain access on restart', async () => {
    const { driver: dbPhone1 } = await createTestSqliteDriver();
    await initializeLocalDatabase(dbPhone1);

    const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
    const bizId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
    const phone1Id = '11111111-1111-4111-8111-111111111111';

    mockGetSession.mockResolvedValue({
      data: {
        session: {
          user: {
            id: userId,
            email: 'owner@example.com',
            email_confirmed_at: '2026-12-24T00:00:00Z',
            app_metadata: { provider: 'email' },
          },
        },
      },
      error: null,
    });

    await dbPhone1.runAsync(
      `INSERT INTO businesses (id, name, username, created_at) VALUES (?, 'Shadow Egg Center', 'shadow', '2026-12-24T00:00:00Z');`,
      [bizId],
    );
    await dbPhone1.runAsync(
      `INSERT INTO business_members (id, business_id, user_id, role, display_name, is_active, created_at) VALUES ('m1', ?, ?, 'owner', 'Owner', 1, '2026-12-24T00:00:00Z');`,
      [bizId, userId],
    );
    await dbPhone1.runAsync(
      `INSERT INTO devices (id, business_id, user_id, device_name, platform, is_active, last_synced_seq, last_seen_at, created_at) VALUES (?, ?, ?, 'Phone 1', 'android', 1, 0, '2026-12-24T00:00:00Z', '2026-12-24T00:00:00Z');`,
      [phone1Id, bizId, userId],
    );
    await dbPhone1.runAsync(
      `INSERT INTO customers (id, business_id, name, is_active, idempotency_key, created_by, device_id, created_at, updated_at) VALUES ('c1', ?, 'Secret Customer', 1, 'idem-c1', ?, ?, '2026-12-24T00:00:00Z', '2026-12-24T00:00:00Z');`,
      [bizId, userId, phone1Id],
    );
    await dbPhone1.runAsync(
      `INSERT INTO sync_state (key, value) VALUES ('active_business_id', ?), ('active_user_id', ?);`,
      [bizId, userId],
    );

    mockRpc.mockResolvedValueOnce({
      data: null,
      error: { message: 'Device has been revoked' },
    });

    const supabaseStub = {
      auth: { getSession: mockGetSession, signOut: mockSignOut },
      rpc: mockRpc,
    } as never;

    const revokedResult = await restoreAppSession({
      db: dbPhone1,
      supabase: supabaseStub,
      deviceId: phone1Id,
      deviceName: 'Phone 1',
      platform: 'android',
    });

    expect(revokedResult.deviceRevoked).toBe(true);
    expect(revokedResult.authenticated).toBe(false);
    expect(revokedResult.actor).toBeNull();
    expect(mockSignOut).toHaveBeenCalledWith({ scope: 'local' });

    const remainingCust = await dbPhone1.getAllAsync(`SELECT * FROM customers;`);
    expect(remainingCust).toHaveLength(0);

    // Restarting Phone 1 offline or online cannot regain access
    const restartResult = await restoreAppSession({
      db: dbPhone1,
      supabase: supabaseStub,
      deviceId: phone1Id,
      deviceName: 'Phone 1',
      platform: 'android',
    });
    expect(restartResult.deviceRevoked).toBe(true);
    expect(restartResult.authenticated).toBe(false);
    expect(restartResult.actor).toBeNull();
  });

  test('D-E. Active restart preserves deviceId; manual logout & re-login rotates deviceId so phone is not locked out', async () => {
    const userId = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
    const bizId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
    const { driver: db } = await createTestSqliteDriver();
    await initializeLocalDatabase(db);

    mockSignInWithPassword.mockResolvedValue({
      data: {
        user: {
          id: userId,
          email: 'relogin@example.com',
          email_confirmed_at: '2026-12-24T00:00:00Z',
          app_metadata: { provider: 'email' },
        },
        session: { user: { id: userId } },
      },
      error: null,
    });
    mockGetSession.mockResolvedValue({
      data: {
        session: {
          user: {
            id: userId,
            email: 'relogin@example.com',
            email_confirmed_at: '2026-12-24T00:00:00Z',
            app_metadata: { provider: 'email' },
          },
        },
      },
      error: null,
    });

    // 1. Explicit login generates deviceId #1
    await signInWithEmail('relogin@example.com', 'Password123!');
    const deviceId1 = await getOrCreateDeviceId(userId);
    expect(deviceId1).toBeTruthy();

    // 2. App restart keeps the exact same deviceId #1
    const sameDeviceIdOnRestart = await getOrCreateDeviceId(userId);
    expect(sameDeviceIdOnRestart).toBe(deviceId1);

    // 3. Manual logout clears deviceId, and re-login generates a fresh deviceId #2
    await signOutCurrentDevice(bizId, db);
    await signInWithEmail('relogin@example.com', 'Password123!');
    const deviceId2 = await getOrCreateDeviceId(userId);
    expect(deviceId2).toBeTruthy();
    expect(deviceId2).not.toBe(deviceId1);
  });
});
