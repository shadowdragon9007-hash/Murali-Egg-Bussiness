import React, { useState } from 'react';
import { Pressable, StyleSheet, TextInput, View, type TextInputProps } from 'react-native';
import { colors, radii, spacing, typography } from '@/theme';
import { MonoText } from './MonoText';

export interface TextInputFieldProps extends Omit<TextInputProps, 'style'> {
  readonly label: string;
  readonly hintText?: string;
}

function EyeGlyph({ visible }: { readonly visible: boolean }) {
  return (
    <View style={styles.eyeFrame} pointerEvents="none">
      <View style={styles.eyeOuter}>
        <View style={[styles.eyePupil, visible ? styles.eyePupilActive : undefined]} />
      </View>
      {!visible ? <View style={styles.eyeSlash} /> : null}
    </View>
  );
}

export function TextInputField({ label, hintText, secureTextEntry, ...rest }: TextInputFieldProps) {
  const [passwordVisible, setPasswordVisible] = useState(false);
  const hasPasswordToggle = Boolean(secureTextEntry);
  const effectiveSecure = hasPasswordToggle ? !passwordVisible : false;

  return (
    <View style={styles.container}>
      <MonoText variant="caption" tone="secondary">
        {label}
      </MonoText>
      <View style={styles.inputWrapper}>
        <TextInput
          {...rest}
          secureTextEntry={effectiveSecure}
          accessibilityLabel={label}
          placeholderTextColor={colors.textMuted}
          style={[
            styles.input,
            hasPasswordToggle ? styles.inputWithToggle : undefined,
            rest.multiline ? styles.multiline : undefined,
          ]}
        />
        {hasPasswordToggle ? (
          <Pressable
            testID={rest.testID ? `${rest.testID}-toggle` : 'password-visibility-toggle'}
            accessibilityRole="button"
            accessibilityLabel={passwordVisible ? 'Hide password' : 'Show password'}
            hitSlop={8}
            onPress={() => setPasswordVisible((prev) => !prev)}
            style={styles.toggleButton}
          >
            <EyeGlyph visible={passwordVisible} />
          </Pressable>
        ) : null}
      </View>
      {hintText ? (
        <MonoText variant="micro" tone="muted">
          {hintText}
        </MonoText>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: spacing.xs,
  },
  inputWrapper: {
    position: 'relative',
    justifyContent: 'center',
  },
  input: {
    minHeight: 48,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.md,
    backgroundColor: colors.surface,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
    color: colors.textPrimary,
    fontSize: typography.body.fontSize,
  },
  inputWithToggle: {
    paddingRight: 48,
  },
  multiline: {
    minHeight: 84,
    textAlignVertical: 'top',
  },
  toggleButton: {
    position: 'absolute',
    right: spacing.sm,
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  eyeFrame: {
    width: 22,
    height: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  eyeOuter: {
    width: 20,
    height: 12,
    borderRadius: 10,
    borderWidth: 1.5,
    borderColor: colors.textSecondary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  eyePupil: {
    width: 5,
    height: 5,
    borderRadius: 3,
    backgroundColor: colors.textSecondary,
  },
  eyePupilActive: {
    backgroundColor: colors.textPrimary,
  },
  eyeSlash: {
    position: 'absolute',
    width: 22,
    height: 1.5,
    backgroundColor: colors.textSecondary,
    transform: [{ rotate: '-35deg' }],
  },
});
