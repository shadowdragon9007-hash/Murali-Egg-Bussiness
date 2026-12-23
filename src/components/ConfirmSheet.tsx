import React from 'react';
import { Modal, Pressable, StyleSheet, View } from 'react-native';
import { useI18n } from '@/i18n';
import { colors, radii, spacing } from '@/theme';
import { MonoButton } from './MonoButton';
import { MonoText } from './MonoText';

export interface ConfirmSheetProps {
  readonly visible: boolean;
  readonly title: string;
  readonly message: string;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  readonly confirmDisabled?: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
  readonly children?: React.ReactNode;
}

export function ConfirmSheet({
  visible,
  title,
  message,
  confirmLabel,
  cancelLabel,
  confirmDisabled = false,
  onConfirm,
  onCancel,
  children,
}: ConfirmSheetProps) {
  const { t } = useI18n();

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onCancel}>
      <View style={styles.backdrop}>
        <Pressable style={styles.dismissArea} onPress={onCancel} />
        <View style={styles.sheet} accessibilityViewIsModal>
          <View style={styles.handle} />
          <MonoText variant="title">{title}</MonoText>
          <MonoText variant="body" tone="secondary">
            {message}
          </MonoText>
          {children}
          <View style={styles.actions}>
            <MonoButton
              label={cancelLabel ?? t.common.cancel}
              variant="secondary"
              onPress={onCancel}
              style={styles.actionButton}
              testID="confirm-sheet-cancel"
            />
            <MonoButton
              label={confirmLabel ?? t.common.confirm}
              variant="primary"
              disabled={confirmDisabled}
              onPress={onConfirm}
              style={styles.actionButton}
              testID="confirm-sheet-confirm"
            />
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: colors.overlay,
    justifyContent: 'flex-end',
  },
  dismissArea: {
    flex: 1,
  },
  sheet: {
    backgroundColor: colors.background,
    borderTopLeftRadius: radii.lg,
    borderTopRightRadius: radii.lg,
    paddingHorizontal: spacing.xl,
    paddingTop: spacing.md,
    paddingBottom: spacing.xxxl,
    gap: spacing.md,
  },
  handle: {
    alignSelf: 'center',
    width: 40,
    height: 4,
    borderRadius: radii.pill,
    backgroundColor: colors.border,
    marginBottom: spacing.xs,
  },
  actions: {
    flexDirection: 'row',
    gap: spacing.md,
    marginTop: spacing.sm,
  },
  actionButton: {
    flex: 1,
  },
});
