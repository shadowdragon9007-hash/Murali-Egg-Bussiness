import React from 'react';
import { StyleSheet, TextInput, View } from 'react-native';
import { parseRupeesInputToPaise } from '@/domain';
import { colors, radii, spacing, typography } from '@/theme';
import { MonoText } from './MonoText';

export interface CurrencyInputProps {
  readonly label: string;
  readonly valueText: string;
  readonly onChangeText: (text: string, parsedPaise: number | null) => void;
  readonly placeholder?: string;
  readonly allowNegative?: boolean;
  readonly hintText?: string;
  readonly testID?: string;
}

export function CurrencyInput({
  label,
  valueText,
  onChangeText,
  placeholder = '0.00',
  allowNegative = false,
  hintText,
  testID,
}: CurrencyInputProps) {
  const parsedPaise = parseRupeesInputToPaise(valueText, { allowNegative });
  const hasInvalidFormat = valueText.trim().length > 0 && parsedPaise === null;

  return (
    <View style={styles.container}>
      <MonoText variant="caption" tone="secondary">
        {label}
      </MonoText>
      <View style={[styles.inputWrapper, hasInvalidFormat ? styles.inputWrapperError : undefined]}>
        <MonoText variant="title" tone="secondary" style={styles.prefix}>
          ₹
        </MonoText>
        <TextInput
          testID={testID}
          accessibilityLabel={label}
          value={valueText}
          onChangeText={(next) => {
            onChangeText(next, parseRupeesInputToPaise(next, { allowNegative }));
          }}
          keyboardType="decimal-pad"
          placeholder={placeholder}
          placeholderTextColor={colors.textMuted}
          style={styles.input}
        />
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
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.sm,
    backgroundColor: colors.surface,
    paddingHorizontal: spacing.md,
  },
  inputWrapperError: {
    borderColor: colors.borderStrong,
    borderWidth: 1.5,
  },
  prefix: {
    marginRight: spacing.xs,
  },
  input: {
    flex: 1,
    minHeight: 46,
    color: colors.textPrimary,
    ...typography.title,
    fontVariant: ['tabular-nums'],
  },
});
