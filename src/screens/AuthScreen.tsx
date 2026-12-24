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
import {
  EMAIL_VERIFICATION_REQUIRED_MESSAGE,
  requestPasswordReset,
  resendConfirmationEmail,
  signInWithEmail,
  signInWithGoogle,
  signUpWithEmail,
} from '@/services';
import { colors, spacing } from '@/theme';

type AuthMode = 'sign_in' | 'sign_up' | 'forgot';

export function AuthScreen() {
  const { t } = useI18n();
  const { refreshSession, authNotice, clearAuthNotice } = useApp();

  const [mode, setMode] = useState<AuthMode>('sign_in');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [googleSubmitting, setGoogleSubmitting] = useState(false);
  const [resending, setResending] = useState(false);
  const [showResendConfirmation, setShowResendConfirmation] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  const displayedFeedback = feedback ?? authNotice?.text ?? null;

  const handleSubmit = async () => {
    setFeedback(null);
    setShowResendConfirmation(false);
    clearAuthNotice();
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
        setFeedback(t.auth.passwordMinLength);
        return;
      }

      if (mode === 'sign_up' && password !== confirmPassword) {
        setFeedback(t.auth.passwordsDoNotMatch);
        return;
      }

      if (mode === 'sign_in') {
        await signInWithEmail(email, password);
        await refreshSession();
      } else {
        const result = await signUpWithEmail(email, password);
        if (result.session) {
          await refreshSession();
        } else {
          setShowResendConfirmation(true);
          setFeedback(t.auth.confirmationSentMessage);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.auth.authFailed;
      const lower = msg.toLowerCase();
      if (
        msg === EMAIL_VERIFICATION_REQUIRED_MESSAGE ||
        lower.includes('email not confirmed') ||
        lower.includes('verify your email')
      ) {
        setShowResendConfirmation(true);
        setFeedback(t.auth.verifyEmailRequired);
      } else {
        setFeedback(msg);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleResendConfirmation = async () => {
    if (!email.trim()) {
      setFeedback(t.common.required);
      return;
    }
    setResending(true);
    try {
      await resendConfirmationEmail(email);
      setFeedback(t.auth.confirmationResentMessage);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : t.auth.authFailed);
    } finally {
      setResending(false);
    }
  };

  const handleGoogleSignIn = async () => {
    setFeedback(null);
    setShowResendConfirmation(false);
    clearAuthNotice();
    setGoogleSubmitting(true);
    try {
      const result = await signInWithGoogle();
      if (result.status === 'cancelled') {
        setFeedback(t.auth.googleCancelled);
        return;
      }
      await refreshSession();
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : t.auth.authFailed);
    } finally {
      setGoogleSubmitting(false);
    }
  };

  const busy = submitting || googleSubmitting || resending;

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

        {mode === 'sign_up' ? (
          <TextInputField
            testID="auth-confirm-password-input"
            label={t.auth.confirmPasswordLabel}
            value={confirmPassword}
            onChangeText={setConfirmPassword}
            secureTextEntry
            placeholder="••••••••"
          />
        ) : null}

        {displayedFeedback ? (
          <MonoText testID="auth-feedback" variant="caption" tone="primary" style={styles.feedback}>
            {displayedFeedback}
          </MonoText>
        ) : null}

        {showResendConfirmation && mode !== 'forgot' ? (
          <MonoButton
            testID="auth-resend-confirmation-btn"
            label={t.auth.resendConfirmationButton}
            variant="secondary"
            loading={resending}
            disabled={busy}
            onPress={() => void handleResendConfirmation()}
          />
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
          disabled={busy}
          onPress={() => void handleSubmit()}
        />

        {mode !== 'forgot' ? (
          <>
            <View style={styles.dividerRow}>
              <View style={styles.dividerLine} />
              <MonoText variant="caption" tone="muted">
                {t.auth.orDivider}
              </MonoText>
              <View style={styles.dividerLine} />
            </View>
            <MonoButton
              testID="auth-google-btn"
              label={t.auth.continueWithGoogle}
              variant="secondary"
              loading={googleSubmitting}
              disabled={busy}
              onPress={() => void handleGoogleSignIn()}
            />
          </>
        ) : null}

        {mode === 'sign_in' ? (
          <>
            <MonoButton
              label={t.auth.forgotPasswordLink}
              variant="ghost"
              disabled={busy}
              onPress={() => {
                setFeedback(null);
                clearAuthNotice();
                setMode('forgot');
              }}
            />
            <MonoButton
              label={t.auth.switchToSignUp}
              variant="ghost"
              disabled={busy}
              onPress={() => {
                setFeedback(null);
                clearAuthNotice();
                setMode('sign_up');
              }}
            />
          </>
        ) : (
          <MonoButton
            label={t.auth.switchToSignIn}
            variant="ghost"
            disabled={busy}
            onPress={() => {
              setFeedback(null);
              clearAuthNotice();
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
  dividerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginVertical: spacing.xs,
  },
  dividerLine: {
    flex: 1,
    height: 1,
    backgroundColor: colors.border,
  },
});
