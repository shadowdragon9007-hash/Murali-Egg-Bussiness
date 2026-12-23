import React from 'react';
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { colors, radii, spacing } from '@/theme';

export type CardVariant = 'outlined' | 'subtle';

export interface CardProps {
  readonly children: React.ReactNode;
  readonly variant?: CardVariant;
  readonly style?: StyleProp<ViewStyle>;
}

export function Card({ children, variant = 'outlined', style }: CardProps) {
  return (
    <View style={[styles.base, variant === 'outlined' ? styles.outlined : styles.subtle, style]}>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  base: {
    borderRadius: radii.md,
    padding: spacing.lg,
    gap: spacing.md,
  },
  outlined: {
    backgroundColor: colors.background,
    borderWidth: 1,
    borderColor: colors.border,
  },
  subtle: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
});
