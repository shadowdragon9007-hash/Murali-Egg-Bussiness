import React, { useState } from 'react';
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
import { requestPasswordReset, signInWithEmail, signUpWithEmail } from '@/services';
import { spacing } from '@/theme';

type AuthMode = 'sign_in' | 'sign_up' | 'forgot';

export function AuthScreen() {
  const { t } = useI18n();
  const { refreshSession } = useApp();

  const [mode, setMode] = useState<AuthMode>('sign_in');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  const handleSubmit = async () => {
    setFeedback(null);
    if (!email.trim()) {
      setFeedback(t.common.required);
      return;
    }

    setSubmitting(true);
    try {
      if (mode === 'forgot') {
        await requestPasswordReset(email);
        setFeedback(t.auth.resetSentMessage);
        return;
      }

      if (password.length < 8) {
        setFeedback('Password must be at least 8 characters');
        return;
      }

      if (mode === 'sign_in') {
        await signInWithEmail(email, password);
      } else {
        await signUpWithEmail(email, password);
      }
      await refreshSession();
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Authentication failed');
    } finally {
      setSubmitting(false);
    }
  };

  const title =
    mode === 'sign_in'
      ? t.auth.signInTitle
      : mode === 'sign_up'
        ? t.auth.signUpTitle
        : t.auth.forgotPasswordTitle;

  return (
    <ScreenContainer>
      <View style={styles.topRow}>
        <MonoText variant="largeTitle">{t.appName}</MonoText>
        <LanguageToggle />
      </View>

      <Card>
        <MonoText variant="title">{title}</MonoText>

        <TextInputField
          testID="auth-email-input"
          label={t.auth.emailLabel}
          value={email}
          onChangeText={setEmail}
          autoCapitalize="none"
          keyboardType="email-address"
          placeholder="owner@example.com"
        />

        {mode !== 'forgot' ? (
          <TextInputField
            testID="auth-password-input"
            label={t.auth.passwordLabel}
            value={password}
            onChangeText={setPassword}
            secureTextEntry
            placeholder="••••••••"
          />
        ) : null}

        {feedback ? (
          <MonoText variant="caption" tone="primary" style={styles.feedback}>
            {feedback}
          </MonoText>
        ) : null}

        <MonoButton
          testID="auth-submit-btn"
          label={
            mode === 'sign_in'
              ? t.auth.signInButton
              : mode === 'sign_up'
                ? t.auth.signUpButton
                : t.auth.sendResetButton
          }
          loading={submitting}
          onPress={() => void handleSubmit()}
        />

        {mode === 'sign_in' ? (
          <>
            <MonoButton
              label={t.auth.forgotPasswordLink}
              variant="ghost"
              onPress={() => {
                setFeedback(null);
                setMode('forgot');
              }}
            />
            <MonoButton
              label={t.auth.switchToSignUp}
              variant="secondary"
              onPress={() => {
                setFeedback(null);
                setMode('sign_up');
              }}
            />
          </>
        ) : (
          <MonoButton
            label={t.auth.switchToSignIn}
            variant="secondary"
            onPress={() => {
              setFeedback(null);
              setMode('sign_in');
            }}
          />
        )}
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
  feedback: {
    fontWeight: '600',
  },
});
