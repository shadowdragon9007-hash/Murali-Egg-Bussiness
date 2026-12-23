import React from 'react';
import { Text, type StyleProp, type TextProps, type TextStyle } from 'react-native';
import { colors, typography } from '@/theme';

export type MonoTextVariant = keyof typeof typography;
export type MonoTextTone = 'primary' | 'secondary' | 'muted' | 'inverse';

export interface MonoTextProps extends TextProps {
  readonly variant?: MonoTextVariant;
  readonly tone?: MonoTextTone;
  readonly tabular?: boolean;
  readonly style?: StyleProp<TextStyle>;
}

const toneColorMap: Record<MonoTextTone, string> = {
  primary: colors.textPrimary,
  secondary: colors.textSecondary,
  muted: colors.textMuted,
  inverse: colors.textInverse,
};

export function MonoText({
  variant = 'body',
  tone = 'primary',
  tabular = false,
  style,
  children,
  ...rest
}: MonoTextProps) {
  return (
    <Text
      {...rest}
      style={[
        typography[variant],
        { color: toneColorMap[tone] },
        tabular ? { fontVariant: ['tabular-nums'] } : undefined,
        style,
      ]}
    >
      {children}
    </Text>
  );
}
