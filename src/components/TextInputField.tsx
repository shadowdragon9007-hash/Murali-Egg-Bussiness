import React from 'react';
import { StyleSheet, TextInput, View, type TextInputProps } from 'react-native';
import { colors, radii, spacing, typography } from '@/theme';
import { MonoText } from './MonoText';

export interface TextInputFieldProps extends Omit<TextInputProps, 'style'> {
  readonly label: string;
  readonly hintText?: string;
}

export function TextInputField({ label, hintText, ...rest }: TextInputFieldProps) {
  return (
    <View style={styles.container}>
      <MonoText variant="caption" tone="secondary">
        {label}
      </MonoText>
      <TextInput
        {...rest}
        accessibilityLabel={label}
        placeholderTextColor={colors.textMuted}
        style={[styles.input, rest.multiline ? styles.multiline : undefined]}
      />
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
  input: {
    minHeight: 48,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.sm,
    backgroundColor: colors.surface,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    color: colors.textPrimary,
    ...typography.body,
  },
  multiline: {
    minHeight: 84,
    textAlignVertical: 'top',
  },
});
