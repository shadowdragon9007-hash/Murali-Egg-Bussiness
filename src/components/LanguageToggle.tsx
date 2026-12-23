import React from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useI18n, type Language } from '@/i18n';
import { colors, radii, spacing } from '@/theme';
import { MonoText } from './MonoText';

export function LanguageToggle() {
  const { language, setLanguage, t } = useI18n();

  const renderOption = (option: Language, label: string) => {
    const active = language === option;
    return (
      <Pressable
        key={option}
        testID={`lang-option-${option}`}
        accessibilityRole="button"
        accessibilityState={{ selected: active }}
        onPress={() => setLanguage(option)}
        style={[styles.option, active && styles.optionActive]}
      >
        <MonoText variant="caption" tone={active ? 'inverse' : 'primary'} style={styles.optionText}>
          {label}
        </MonoText>
      </Pressable>
    );
  };

  return (
    <View style={styles.track} accessibilityLabel={t.languageLabel}>
      {renderOption('en', t.english)}
      {renderOption('ta', t.tamil)}
    </View>
  );
}

const styles = StyleSheet.create({
  track: {
    flexDirection: 'row',
    backgroundColor: colors.surface,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 3,
    alignSelf: 'flex-start',
  },
  option: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radii.pill,
  },
  optionActive: {
    backgroundColor: colors.ink,
  },
  optionText: {
    fontWeight: '600',
  },
});
