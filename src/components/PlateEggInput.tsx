import React, { useMemo } from 'react';
import { StyleSheet, TextInput, View } from 'react-native';
import { formatEggQuantity, platesAndEggsToTotal } from '@/domain';
import { useI18n } from '@/i18n';
import { colors, radii, spacing, typography } from '@/theme';
import { MonoText } from './MonoText';

export interface PlateEggInputProps {
  readonly platesText: string;
  readonly looseEggsText: string;
  readonly onChangePlatesText: (text: string) => void;
  readonly onChangeLooseEggsText: (text: string) => void;
  readonly platesTestID?: string;
  readonly looseEggsTestID?: string;
  readonly summaryTestID?: string;
}

function sanitizeDigits(value: string): string {
  return value.replace(/[^0-9]/g, '');
}

function parseNonNegInt(text: string): number {
  if (!text) return 0;
  const parsed = Number.parseInt(text, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

export function PlateEggInput({
  platesText,
  looseEggsText,
  onChangePlatesText,
  onChangeLooseEggsText,
  platesTestID = 'plate-input',
  looseEggsTestID = 'loose-egg-input',
  summaryTestID = 'plate-egg-summary',
}: PlateEggInputProps) {
  const { language, t } = useI18n();

  const totalEggs = useMemo(() => {
    const plates = parseNonNegInt(platesText);
    const loose = parseNonNegInt(looseEggsText);
    return platesAndEggsToTotal(plates, loose);
  }, [platesText, looseEggsText]);

  return (
    <View style={styles.container}>
      <View style={styles.row}>
        <View style={styles.field}>
          <MonoText variant="caption" tone="secondary">
            {t.common.plates}
          </MonoText>
          <TextInput
            testID={platesTestID}
            accessibilityLabel={t.common.plates}
            value={platesText}
            onChangeText={(text) => onChangePlatesText(sanitizeDigits(text))}
            keyboardType="number-pad"
            placeholder="0"
            placeholderTextColor={colors.textMuted}
            style={styles.input}
          />
        </View>

        <View style={styles.field}>
          <MonoText variant="caption" tone="secondary">
            {t.common.looseEggs}
          </MonoText>
          <TextInput
            testID={looseEggsTestID}
            accessibilityLabel={t.common.looseEggs}
            value={looseEggsText}
            onChangeText={(text) => onChangeLooseEggsText(sanitizeDigits(text))}
            keyboardType="number-pad"
            placeholder="0"
            placeholderTextColor={colors.textMuted}
            style={styles.input}
          />
        </View>
      </View>

      <View style={styles.footerRow}>
        <MonoText variant="micro" tone="muted">
          {t.common.plateRuleHint}
        </MonoText>
        <MonoText
          testID={summaryTestID}
          variant="caption"
          tone="primary"
          tabular
          style={styles.summaryText}
        >
          {formatEggQuantity(totalEggs, language, { includeTotalEggs: true })}
        </MonoText>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: spacing.sm,
  },
  row: {
    flexDirection: 'row',
    gap: spacing.md,
  },
  field: {
    flex: 1,
    gap: spacing.xs,
  },
  input: {
    minHeight: 48,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.sm,
    backgroundColor: colors.surface,
    paddingHorizontal: spacing.md,
    color: colors.textPrimary,
    ...typography.title,
    fontVariant: ['tabular-nums'],
  },
  footerRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: spacing.sm,
  },
  summaryText: {
    fontWeight: '600',
  },
});
