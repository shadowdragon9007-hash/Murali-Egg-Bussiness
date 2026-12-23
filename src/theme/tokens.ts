export const colors = {
  background: '#FFFFFF',
  surface: '#F7F7F7',
  surfacePressed: '#EFEFF4',
  ink: '#000000',
  textPrimary: '#111111',
  textSecondary: '#6B7280',
  textMuted: '#8E8E93',
  textInverse: '#FFFFFF',
  border: '#E5E5EA',
  borderStrong: '#111111',
  pillSolidBg: '#000000',
  pillSolidText: '#FFFFFF',
  pillMutedBg: '#EFEFF4',
  pillMutedText: '#111111',
  overlay: 'rgba(0, 0, 0, 0.45)',
} as const;

export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 24,
  xxxl: 32,
} as const;

export const radii = {
  sm: 8,
  md: 12,
  lg: 16,
  pill: 9999,
} as const;

export const typography = {
  largeTitle: {
    fontSize: 28,
    lineHeight: 34,
    fontWeight: '700' as const,
    letterSpacing: -0.4,
  },
  title: {
    fontSize: 20,
    lineHeight: 26,
    fontWeight: '600' as const,
    letterSpacing: -0.2,
  },
  heading: {
    fontSize: 16,
    lineHeight: 22,
    fontWeight: '600' as const,
  },
  body: {
    fontSize: 15,
    lineHeight: 21,
    fontWeight: '400' as const,
  },
  caption: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '500' as const,
  },
  micro: {
    fontSize: 11,
    lineHeight: 15,
    fontWeight: '500' as const,
  },
} as const;
