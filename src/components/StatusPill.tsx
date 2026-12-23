import React from 'react';
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { colors, radii, spacing } from '@/theme';
import { MonoText } from './MonoText';

export type StatusPillVariant = 'solid' | 'outlined' | 'subtle';

export interface StatusPillProps {
  readonly label: string;
  readonly variant?: StatusPillVariant;
  readonly testID?: string;
  readonly style?: StyleProp<ViewStyle>;
}

export function StatusPill({ label, variant = 'subtle', testID, style }: StatusPillProps) {
  return (
    <View
      testID={testID}
      style={[
        styles.base,
        variant === 'solid' && styles.solid,
        variant === 'outlined' && styles.outlined,
        variant === 'subtle' && styles.subtle,
        style,
      ]}
    >
      <MonoText
        variant="caption"
        tone={variant === 'solid' ? 'inverse' : 'primary'}
        style={styles.text}
      >
        {label}
      </MonoText>
    </View>
  );
}

const styles = StyleSheet.create({
  base: {
    alignSelf: 'flex-start',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radii.pill,
  },
  solid: {
    backgroundColor: colors.pillSolidBg,
  },
  outlined: {
    backgroundColor: colors.background,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  subtle: {
    backgroundColor: colors.pillMutedBg,
  },
  text: {
    fontWeight: '600',
  },
});
