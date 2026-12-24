import React, { useEffect, useState } from 'react';
import { Modal, Pressable, StyleSheet, View } from 'react-native';
import {
  Card,
  ConfirmSheet,
  LanguageToggle,
  MonoButton,
  MonoText,
  PlateEggInput,
  ScreenContainer,
  StatusPill,
  TextInputField,
} from '@/components';
import { useApp } from '@/context/AppContext';
import { formatEggQuantity, getTodayIstDate } from '@/domain';
import { useI18n } from '@/i18n';
import { getSupabaseClient } from '@/lib/supabase';
import {
  createStockAdjustment,
  getActiveStockOpening,
  getCurrentStock,
  getCurrentUserBusinessRole,
  getPendingOutboxCount,
  listAuditLogs,
  listStockMovements,
  setStockOpening,
  voidFinancialRecord,
  type AuditLogRow,
  type ProvisionalStockSummary,
  type StockAdjustmentType,
  type StockMovementRow,
  type StockReasonCategory,
} from '@/repositories';
import { executeResetAllTestData, RESET_CONFIRMATION_PHRASE, useSync } from '@/sync';
import { colors, radii, spacing } from '@/theme';

const REASONS: readonly StockReasonCategory[] = [
  'breakage',
  'spoilage',
  'count_correction',
  'other',
];

function parseNonNegInt(text: string): number {
  if (!text) return 0;
  const parsed = Number.parseInt(text, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

export function StockMoreScreen() {
  const { language, t } = useI18n();
  const { db, actor, businessName, username, dataVersion, bumpDataVersion, saveUsername, signOut } =
    useApp();
  const { syncNow } = useSync();

  const [stock, setStock] = useState<ProvisionalStockSummary | null>(null);
  const [activeOpening, setActiveOpening] = useState<{
    readonly id: string;
    readonly opening_eggs: number;
    readonly opening_date: string;
  } | null>(null);
  const [movements, setMovements] = useState<StockMovementRow[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogRow[]>([]);

  // Opening Stock modal
  const [openingVisible, setOpeningVisible] = useState(false);
  const [openPlates, setOpenPlates] = useState('0');
  const [openLoose, setOpenLoose] = useState('0');
  const [openDate, setOpenDate] = useState(getTodayIstDate());

  // Manual Adjustment modal
  const [adjVisible, setAdjVisible] = useState(false);
  const [adjType, setAdjType] = useState<StockAdjustmentType>('decrease');
  const [adjPlates, setAdjPlates] = useState('0');
  const [adjLoose, setAdjLoose] = useState('0');
  const [adjReasonCat, setAdjReasonCat] = useState<StockReasonCategory>('breakage');
  const [adjNotes, setAdjNotes] = useState('');
  const [adjError, setAdjError] = useState<string | null>(null);

  // Void confirmation
  const [voidTarget, setVoidTarget] = useState<{
    readonly entityType: 'stock_opening' | 'stock_adjustment';
    readonly entityId: string;
  } | null>(null);
  const [voidReason, setVoidReason] = useState('');

  // Data Management / Reset All Test Data (Testing phase only)
  const [userRole, setUserRole] = useState<'owner' | 'staff' | null>(null);
  const [resetVisible, setResetVisible] = useState(false);
  const [resetConfirmText, setResetConfirmText] = useState('');
  const [resetting, setResetting] = useState(false);
  const [resetFeedback, setResetFeedback] = useState<string | null>(null);
  const [signOutConfirmVisible, setSignOutConfirmVisible] = useState(false);
  const [pendingBeforeSignOut, setPendingBeforeSignOut] = useState(0);

  // Business Username update
  const [editUsername, setEditUsername] = useState<string | null>(null);
  const [usernameSaving, setUsernameSaving] = useState(false);
  const [usernameFeedback, setUsernameFeedback] = useState<string | null>(null);
  const displayedUsername = editUsername ?? username ?? '';

  useEffect(() => {
    if (!db || !actor) return;
    let active = true;
    void Promise.all([
      getCurrentStock(db, actor.businessId),
      getActiveStockOpening(db, actor.businessId),
      listStockMovements(db, actor.businessId),
      listAuditLogs(db, actor.businessId),
      getCurrentUserBusinessRole(db, actor.businessId, actor.userId),
    ]).then(([st, open, mov, aud, role]) => {
      if (!active) return;
      setStock(st);
      setActiveOpening(open);
      setMovements(mov);
      setAuditLogs(aud);
      setUserRole(role);
    });
    return () => {
      active = false;
    };
  }, [db, actor, dataVersion]);

  const handleResetAllTestData = async () => {
    if (!db || !actor) return;
    setResetFeedback(null);
    setResetting(true);
    try {
      await executeResetAllTestData({
        db,
        supabase: getSupabaseClient(),
        businessId: actor.businessId,
        deviceId: actor.deviceId,
        confirmationText: resetConfirmText,
      });
      setResetVisible(false);
      setResetConfirmText('');
      setResetFeedback(t.stock.resetSuccess);
      bumpDataVersion();
    } catch (err) {
      setResetFeedback(err instanceof Error ? err.message : 'Reset failed');
    } finally {
      setResetting(false);
    }
  };

  const handleSaveOpening = async () => {
    if (!db || !actor) return;
    await setStockOpening(db, actor, {
      plates: parseNonNegInt(openPlates),
      looseEggs: parseNonNegInt(openLoose),
      openingDate: openDate,
    });
    setOpeningVisible(false);
    bumpDataVersion();
    void syncNow();
  };

  const handleSaveAdjustment = async () => {
    if (!db || !actor) return;
    setAdjError(null);
    try {
      await createStockAdjustment(db, actor, {
        adjustmentType: adjType,
        plates: parseNonNegInt(adjPlates),
        looseEggs: parseNonNegInt(adjLoose),
        reasonCategory: adjReasonCat,
        reasonNotes: adjNotes,
        adjustmentDate: getTodayIstDate(),
      });
      setAdjVisible(false);
      setAdjPlates('0');
      setAdjLoose('0');
      setAdjNotes('');
      bumpDataVersion();
      void syncNow();
    } catch (err) {
      setAdjError(err instanceof Error ? err.message : 'Failed to save adjustment');
    }
  };

  const handleConfirmVoid = async () => {
    if (!db || !actor || !voidTarget || !voidReason.trim()) return;
    await voidFinancialRecord(db, actor, {
      entityType: voidTarget.entityType,
      entityId: voidTarget.entityId,
      voidReason,
    });
    setVoidTarget(null);
    setVoidReason('');
    bumpDataVersion();
    void syncNow();
  };

  return (
    <ScreenContainer>
      <View style={styles.headerRow}>
        <MonoText variant="largeTitle" style={styles.flex}>
          {t.stock.title}
        </MonoText>
        <LanguageToggle />
      </View>

      <Card variant="subtle">
        <MonoText variant="caption" tone="secondary">
          {t.home.remainingStock}
        </MonoText>
        <MonoText variant="largeTitle" tabular testID="stock-screen-remaining">
          {stock
            ? formatEggQuantity(stock.remainingEggs, language, { includeTotalEggs: true })
            : '—'}
        </MonoText>
      </Card>

      <Card>
        <View style={styles.rowBetween}>
          <MonoText variant="heading">{t.stock.openingStock}</MonoText>
          {activeOpening ? (
            <MonoButton
              label={t.common.voidAction}
              variant="ghost"
              onPress={() =>
                setVoidTarget({ entityType: 'stock_opening', entityId: activeOpening.id })
              }
            />
          ) : (
            <MonoButton
              testID="set-opening-stock-btn"
              label={t.stock.setOpeningStock}
              variant="secondary"
              onPress={() => setOpeningVisible(true)}
            />
          )}
        </View>
        {activeOpening ? (
          <MonoText variant="body" tabular>
            {formatEggQuantity(activeOpening.opening_eggs, language, { includeTotalEggs: true })} (
            {activeOpening.opening_date})
          </MonoText>
        ) : null}
      </Card>

      <MonoButton
        testID="open-stock-adjustment-btn"
        label={t.stock.manualAdjustment}
        onPress={() => setAdjVisible(true)}
      />

      <MonoText variant="heading">{t.stock.movementsHistory}</MonoText>
      {movements.length === 0 ? (
        <Card variant="subtle">
          <MonoText variant="caption" tone="secondary">
            {t.common.noRecords}
          </MonoText>
        </Card>
      ) : (
        movements.slice(0, 15).map((m) => (
          <Card key={`${m.movement_type}-${m.id}`}>
            <View style={styles.rowBetween}>
              <MonoText variant="caption" tone="secondary">
                {m.movement_type} · {m.business_date}
              </MonoText>
              <MonoText variant="heading" tabular>
                {m.signed_delta_eggs > 0 ? `+${m.signed_delta_eggs}` : m.signed_delta_eggs}
              </MonoText>
            </View>
            {m.reference_note ? (
              <MonoText variant="micro" tone="muted">
                {m.reference_note}
              </MonoText>
            ) : null}
            {m.is_voided ? (
              <StatusPill label={t.common.voided} variant="outlined" />
            ) : m.movement_type === 'ADJUSTMENT' ? (
              <MonoButton
                label={t.common.voidAction}
                variant="ghost"
                onPress={() => setVoidTarget({ entityType: 'stock_adjustment', entityId: m.id })}
              />
            ) : null}
          </Card>
        ))
      )}

      <MonoText variant="heading">{t.stock.auditLogsTitle}</MonoText>
      {auditLogs.slice(0, 10).map((a) => (
        <Card key={a.id} variant="subtle">
          <MonoText variant="caption" tone="primary">
            {a.action}
          </MonoText>
          <MonoText variant="micro" tone="muted">
            {a.category} · {a.occurred_at}
          </MonoText>
        </Card>
      ))}

      <Card variant="subtle">
        <MonoText variant="heading">{t.usernameSetup.changeUsernameTitle}</MonoText>
        <MonoText variant="caption" tone="secondary">
          {businessName || t.appName}
        </MonoText>
        <TextInputField
          testID="settings-username-input"
          label={t.usernameSetup.label}
          value={displayedUsername}
          onChangeText={setEditUsername}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder={t.usernameSetup.placeholder}
        />
        {usernameFeedback ? (
          <MonoText testID="settings-username-feedback" variant="caption" tone="primary">
            {usernameFeedback}
          </MonoText>
        ) : null}
        <MonoButton
          testID="settings-username-save-btn"
          label={t.usernameSetup.changeUsernameButton}
          variant="secondary"
          loading={usernameSaving}
          disabled={usernameSaving || !displayedUsername.trim()}
          onPress={() => {
            void (async () => {
              setUsernameFeedback(null);
              setUsernameSaving(true);
              try {
                await saveUsername(displayedUsername.trim());
                setEditUsername(null);
                setUsernameFeedback(t.usernameSetup.usernameSaved);
              } catch (err) {
                setUsernameFeedback(err instanceof Error ? err.message : t.auth.authFailed);
              } finally {
                setUsernameSaving(false);
              }
            })();
          }}
        />
      </Card>

      <Card variant="subtle">
        <MonoText variant="heading">{t.stock.dataManagementTitle}</MonoText>
        <MonoText variant="caption" tone="secondary">
          {userRole === 'owner' ? t.stock.resetWarning : t.stock.resetOwnerOnly}
        </MonoText>
        {resetFeedback ? (
          <MonoText testID="reset-feedback" variant="caption" tone="primary">
            {resetFeedback}
          </MonoText>
        ) : null}
        <MonoButton
          testID="open-reset-test-data-btn"
          label={t.stock.resetTestDataButton}
          variant="secondary"
          disabled={userRole !== 'owner'}
          onPress={() => {
            setResetFeedback(null);
            setResetConfirmText('');
            setResetVisible(true);
          }}
        />
      </Card>

      <MonoButton
        testID="sign-out-btn"
        label={t.auth.signOutThisDevice}
        variant="secondary"
        onPress={() => {
          void (async () => {
            const pending = db && actor ? await getPendingOutboxCount(db, actor.businessId) : 0;
            if (pending > 0) {
              setPendingBeforeSignOut(pending);
              setSignOutConfirmVisible(true);
            } else {
              await signOut();
            }
          })();
        }}
      />

      <ConfirmSheet
        visible={signOutConfirmVisible}
        title={t.auth.signOutWarningTitle}
        message={`${t.auth.signOutUnsyncedWarning} (${pendingBeforeSignOut})`}
        onCancel={() => setSignOutConfirmVisible(false)}
        onConfirm={() => {
          setSignOutConfirmVisible(false);
          void signOut();
        }}
      />

      <Modal visible={resetVisible} transparent animationType="slide">
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <MonoText variant="title">{t.stock.resetTestDataButton}</MonoText>
            <MonoText variant="caption" tone="primary">
              {t.stock.resetWarning}
            </MonoText>
            <TextInputField
              testID="reset-confirm-input"
              label={t.stock.resetTypeLabel}
              value={resetConfirmText}
              onChangeText={setResetConfirmText}
              autoCapitalize="characters"
              placeholder={RESET_CONFIRMATION_PHRASE}
            />
            {resetFeedback ? (
              <MonoText variant="caption" tone="primary">
                {resetFeedback}
              </MonoText>
            ) : null}
            <View style={styles.rowBetween}>
              <MonoButton
                label={t.common.cancel}
                variant="secondary"
                disabled={resetting}
                onPress={() => setResetVisible(false)}
                style={styles.halfBtn}
              />
              <MonoButton
                testID="confirm-reset-test-data-btn"
                label={t.common.confirm}
                loading={resetting}
                disabled={resetting || resetConfirmText !== RESET_CONFIRMATION_PHRASE}
                onPress={() => void handleResetAllTestData()}
                style={styles.halfBtn}
              />
            </View>
          </View>
        </View>
      </Modal>

      <Modal visible={openingVisible} transparent animationType="slide">
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <MonoText variant="title">{t.stock.setOpeningStock}</MonoText>
            <PlateEggInput
              platesText={openPlates}
              looseEggsText={openLoose}
              onChangePlatesText={setOpenPlates}
              onChangeLooseEggsText={setOpenLoose}
            />
            <TextInputField
              label={t.common.dateLabel}
              value={openDate}
              onChangeText={setOpenDate}
            />
            <View style={styles.rowBetween}>
              <MonoButton
                label={t.common.cancel}
                variant="secondary"
                onPress={() => setOpeningVisible(false)}
                style={styles.halfBtn}
              />
              <MonoButton
                testID="save-opening-stock-btn"
                label={t.common.save}
                onPress={() => void handleSaveOpening()}
                style={styles.halfBtn}
              />
            </View>
          </View>
        </View>
      </Modal>

      <Modal visible={adjVisible} transparent animationType="slide">
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <MonoText variant="title">{t.stock.manualAdjustment}</MonoText>
            <View style={styles.chipWrap}>
              {(
                [
                  ['decrease', t.stock.decrease],
                  ['increase', t.stock.increase],
                ] as const
              ).map(([k, lbl]) => (
                <Pressable
                  key={k}
                  onPress={() => setAdjType(k)}
                  style={[styles.chip, adjType === k && styles.chipActive]}
                >
                  <MonoText variant="caption" tone={adjType === k ? 'inverse' : 'primary'}>
                    {lbl}
                  </MonoText>
                </Pressable>
              ))}
            </View>

            <PlateEggInput
              platesText={adjPlates}
              looseEggsText={adjLoose}
              onChangePlatesText={setAdjPlates}
              onChangeLooseEggsText={setAdjLoose}
            />

            <View style={styles.chipWrap}>
              {REASONS.map((rc) => (
                <Pressable
                  key={rc}
                  onPress={() => setAdjReasonCat(rc)}
                  style={[styles.chip, adjReasonCat === rc && styles.chipActive]}
                >
                  <MonoText variant="caption" tone={adjReasonCat === rc ? 'inverse' : 'primary'}>
                    {t.stock.reasons[rc]}
                  </MonoText>
                </Pressable>
              ))}
            </View>

            <TextInputField
              testID="stock-adj-notes-input"
              label={t.stock.reasonNotes}
              value={adjNotes}
              onChangeText={setAdjNotes}
            />
            {adjError ? <MonoText variant="caption">{adjError}</MonoText> : null}

            <View style={styles.rowBetween}>
              <MonoButton
                label={t.common.cancel}
                variant="secondary"
                onPress={() => setAdjVisible(false)}
                style={styles.halfBtn}
              />
              <MonoButton
                testID="save-stock-adj-btn"
                label={t.stock.saveAdjustment}
                onPress={() => void handleSaveAdjustment()}
                style={styles.halfBtn}
              />
            </View>
          </View>
        </View>
      </Modal>

      <ConfirmSheet
        visible={voidTarget !== null}
        title={t.common.voidAction}
        message={t.common.voidReasonLabel}
        confirmDisabled={!voidReason.trim()}
        onCancel={() => {
          setVoidTarget(null);
          setVoidReason('');
        }}
        onConfirm={() => void handleConfirmVoid()}
      >
        <TextInputField
          label={t.common.voidReasonLabel}
          value={voidReason}
          onChangeText={setVoidReason}
          placeholder={t.common.voidReasonPlaceholder}
        />
      </ConfirmSheet>
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  headerRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: spacing.sm,
  },
  flex: { flex: 1 },
  rowBetween: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: spacing.sm,
  },
  halfBtn: { flex: 1 },
  modalBackdrop: {
    flex: 1,
    backgroundColor: colors.overlay,
    justifyContent: 'flex-end',
  },
  modalCard: {
    backgroundColor: colors.background,
    borderTopLeftRadius: radii.lg,
    borderTopRightRadius: radii.lg,
    padding: spacing.xl,
    gap: spacing.md,
  },
  chipWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  chip: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.border,
  },
  chipActive: {
    backgroundColor: colors.ink,
    borderColor: colors.ink,
  },
});
