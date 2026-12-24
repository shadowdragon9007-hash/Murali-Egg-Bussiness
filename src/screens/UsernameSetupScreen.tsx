import React, { useEffect, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import {
  Card,
  LanguageToggle,
  MonoButton,
  MonoText,
  ScreenContainer,
  TextInputField,
} from '@/components';
import { useApp } from '@/context/AppContext';
import { useI18n } from '@/i18n';
import {
  checkUsernameAvailability,
  formatEggBusinessHeading,
  validateUsernameFormat,
} from '@/services';
import { colors, spacing } from '@/theme';

export function UsernameSetupScreen() {
  const { t } = useI18n();
  const { saveUsername, handleDeviceRevoked, signOut } = useApp();

  const [username, setUsername] = useState('');
  const [availability, setAvailability] = useState<
    'idle' | 'checking' | 'available' | 'taken' | 'invalid'
  >('idle');
  const [saving, setSaving] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const trimmed = username.trim();
  const validation = validateUsernameFormat(trimmed);

  const handleUsernameChange = (nextText: string) => {
    setUsername(nextText);
    setErrorText(null);
    const nextTrimmed = nextText.trim();
    if (!nextTrimmed) {
      setAvailability('idle');
    } else if (!validateUsernameFormat(nextTrimmed).valid) {
      setAvailability('invalid');
    } else {
      setAvailability('checking');
    }
  };

  useEffect(() => {
    if (!trimmed || !validation.valid) {
      return;
    }

    let cancelled = false;
    const timer = setTimeout(() => {
      void checkUsernameAvailability(trimmed)
        .then((res) => {
          if (cancelled) return;
          if (!res.available && res.reason === 'INVALID_FORMAT') {
            setAvailability('invalid');
          } else {
            setAvailability(res.available ? 'available' : 'taken');
          }
        })
        .catch(() => {
          if (!cancelled) {
            setAvailability('idle');
          }
        });
    }, 300);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [trimmed, validation.valid]);

  const handleSave = async () => {
    setErrorText(null);
    if (!validation.valid) {
      setErrorText(t.usernameSetup.invalidFormat);
      return;
    }

    setSaving(true);
    try {
      await saveUsername(trimmed);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.auth.authFailed;
      const lower = msg.toLowerCase();
      if (lower.includes('revoked') || lower.includes('unregistered')) {
        await handleDeviceRevoked();
        return;
      }
      if (lower.includes('already taken')) {
        setAvailability('taken');
        setErrorText(t.usernameSetup.taken);
      } else {
        setErrorText(msg);
      }
    } finally {
      setSaving(false);
    }
  };

  const statusText =
    availability === 'checking'
      ? t.usernameSetup.checking
      : availability === 'available'
        ? t.usernameSetup.available
        : availability === 'taken'
          ? t.usernameSetup.taken
          : availability === 'invalid'
            ? t.usernameSetup.invalidFormat
            : null;

  return (
    <ScreenContainer>
      <View style={styles.topRow}>
        <MonoText variant="largeTitle">{t.appName}</MonoText>
        <LanguageToggle />
      </View>

      <Card>
        <MonoText variant="title">{t.usernameSetup.title}</MonoText>
        <MonoText variant="body" tone="secondary">
          {t.usernameSetup.subtitle}
        </MonoText>

        <TextInputField
          testID="username-setup-input"
          label={t.usernameSetup.label}
          value={username}
          onChangeText={handleUsernameChange}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder={t.usernameSetup.placeholder}
          hintText={t.usernameSetup.hint}
        />

        {statusText ? (
          <MonoText
            testID="username-availability-status"
            variant="caption"
            tone={availability === 'available' ? 'primary' : 'secondary'}
            style={styles.statusText}
          >
            {statusText}
          </MonoText>
        ) : null}

        {validation.valid ? (
          <View style={styles.previewBox}>
            <MonoText variant="caption" tone="secondary">
              {t.usernameSetup.headingPreviewLabel}
            </MonoText>
            <MonoText testID="username-heading-preview" variant="heading">
              {formatEggBusinessHeading(trimmed)}
            </MonoText>
          </View>
        ) : null}

        {errorText ? (
          <MonoText
            testID="username-setup-error"
            variant="caption"
            tone="primary"
            style={styles.error}
          >
            {errorText}
          </MonoText>
        ) : null}

        <MonoButton
          testID="username-save-btn"
          label={t.usernameSetup.saveButton}
          loading={saving}
          disabled={saving || !validation.valid || availability === 'taken'}
          onPress={() => void handleSave()}
        />

        <MonoButton
          label={t.auth.signOutThisDevice}
          variant="ghost"
          disabled={saving}
          onPress={() => void signOut()}
        />
      </Card>
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  topRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: spacing.md,
  },
  statusText: {
    fontWeight: '600',
  },
  previewBox: {
    padding: spacing.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.background,
    gap: spacing.xs,
  },
  error: {
    fontWeight: '600',
  },
});
