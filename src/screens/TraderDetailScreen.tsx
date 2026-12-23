import React, { useEffect, useState } from 'react';
import { Modal, StyleSheet, View } from 'react-native';
import {
  Card,
  ConfirmSheet,
  CurrencyInput,
  MonoButton,
  MonoText,
  ScreenContainer,
  StatusPill,
  TextInputField,
} from '@/components';
import { useApp } from '@/context/AppContext';
import { formatEggQuantity, formatPaiseToInr, getTodayIstDate } from '@/domain';
import { useI18n } from '@/i18n';
import {
  getTraderDetail,
  setTraderOpeningBalance,
  updateTrader,
  voidFinancialRecord,
  type OpeningBalanceRow,
  type PartyPaymentRow,
  type PurchaseListItem,
  type TraderBalanceRow,
  type TraderProfileRow,
} from '@/repositories';
import { useSync } from '@/sync';
import { colors, radii, spacing } from '@/theme';

export interface TraderDetailScreenProps {
  readonly traderId: string;
  readonly onBack: () => void;
  readonly onOpenNewPurchase: (traderId: string) => void;
  readonly onOpenTraderPayment: (traderId: string) => void;
}

export function TraderDetailScreen({
  traderId,
  onBack,
  onOpenNewPurchase,
  onOpenTraderPayment,
}: TraderDetailScreenProps) {
  const { language, t } = useI18n();
  const { db, actor, dataVersion, bumpDataVersion } = useApp();
  const { syncNow } = useSync();

  const [profile, setProfile] = useState<TraderProfileRow | null>(null);
  const [balance, setBalance] = useState<TraderBalanceRow | null>(null);
  const [activeOpening, setActiveOpening] = useState<OpeningBalanceRow | null>(null);
  const [purchases, setPurchases] = useState<PurchaseListItem[]>([]);
  const [payments, setPayments] = useState<PartyPaymentRow[]>([]);
  const [isProvisional, setIsProvisional] = useState(false);

  const [editVisible, setEditVisible] = useState(false);
  const [editName, setEditName] = useState('');
  const [editLocation, setEditLocation] = useState('Namakkal');
  const [editPhone, setEditPhone] = useState('');

  const [openingVisible, setOpeningVisible] = useState(false);
  const [openingText, setOpeningText] = useState('');
  const [openingPaise, setOpeningPaise] = useState<number | null>(null);
  const [openingDate, setOpeningDate] = useState(getTodayIstDate());
  const [openingNotes, setOpeningNotes] = useState('');
  const [openingError, setOpeningError] = useState<string | null>(null);

  const [voidTarget, setVoidTarget] = useState<{
    readonly entityType: 'purchase' | 'trader_payment' | 'trader_opening_balance';
    readonly entityId: string;
  } | null>(null);
  const [voidReason, setVoidReason] = useState('');

  useEffect(() => {
    if (!db || !actor) return;
    let active = true;
    void getTraderDetail(db, actor.businessId, traderId).then((res) => {
      if (!active) return;
      setProfile(res.profile);
      setBalance(res.balance);
      setActiveOpening(res.activeOpening);
      setPurchases(res.purchases);
      setPayments(res.payments);
      setIsProvisional(res.isProvisional);
      if (res.profile) {
        setEditName(res.profile.name);
        setEditLocation(res.profile.location);
        setEditPhone(res.profile.phone ?? '');
      }
    });
    return () => {
      active = false;
    };
  }, [db, actor, traderId, dataVersion]);

  const handleSaveEdit = async () => {
    if (!db || !actor || !profile || !editName.trim()) return;
    await updateTrader(db, actor, {
      traderId: profile.id,
      name: editName,
      location: editLocation,
      phone: editPhone,
    });
    setEditVisible(false);
    bumpDataVersion();
    void syncNow();
  };

  const handleSaveOpening = async () => {
    if (!db || !actor) return;
    setOpeningError(null);
    if (openingPaise === null || openingPaise === 0) {
      setOpeningError(t.common.required);
      return;
    }
    try {
      await setTraderOpeningBalance(db, actor, {
        traderId,
        openingDate,
        amountPaise: openingPaise,
        notes: openingNotes,
      });
      setOpeningVisible(false);
      setOpeningText('');
      setOpeningPaise(null);
      setOpeningNotes('');
      bumpDataVersion();
      void syncNow();
    } catch (err) {
      setOpeningError(err instanceof Error ? err.message : 'Failed to save opening balance');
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

  if (!profile) {
    return (
      <ScreenContainer>
        <MonoButton label={t.common.back} variant="ghost" onPress={onBack} />
      </ScreenContainer>
    );
  }

  return (
    <ScreenContainer>
      <View style={styles.topBar}>
        <MonoButton label={`← ${t.common.back}`} variant="ghost" onPress={onBack} />
        <MonoButton
          label={t.common.edit}
          variant="secondary"
          onPress={() => setEditVisible(true)}
        />
      </View>

      <View style={styles.titleBlock}>
        <MonoText variant="largeTitle">{profile.name}</MonoText>
        <MonoText variant="caption" tone="secondary">
          {profile.location}
          {profile.phone ? ` · ${profile.phone}` : ''}
        </MonoText>
        {isProvisional ? <StatusPill label={t.common.provisionalBadge} variant="outlined" /> : null}
      </View>

      <Card variant="subtle">
        <View style={styles.rowBetween}>
          <MonoText variant="caption" tone="secondary">
            {balance?.balance_status === 'ADVANCE_PAID' ? t.status.advancePaid : t.status.payable}
          </MonoText>
          <MonoText variant="largeTitle" tabular testID="trader-detail-balance">
            {balance
              ? balance.balance_status === 'ADVANCE_PAID'
                ? formatPaiseToInr(balance.advance_paid_paise)
                : formatPaiseToInr(balance.pending_payable_paise)
              : '₹0.00'}
          </MonoText>
        </View>
        <MonoText variant="micro" tone="muted" tabular>
          {t.traders.openingBalance}: {formatPaiseToInr(balance?.opening_balance_paise ?? 0)}
        </MonoText>
      </Card>

      <View style={styles.actionRow}>
        <MonoButton
          testID="trader-detail-new-purchase-btn"
          label={t.home.newPurchase}
          onPress={() => onOpenNewPurchase(traderId)}
          style={styles.halfBtn}
        />
        <MonoButton
          testID="trader-detail-pay-btn"
          label={t.traders.recordPayment}
          variant="secondary"
          onPress={() => onOpenTraderPayment(traderId)}
          style={styles.halfBtn}
        />
      </View>

      <Card>
        <View style={styles.rowBetween}>
          <MonoText variant="heading">{t.traders.openingBalance}</MonoText>
          {activeOpening ? (
            <MonoButton
              label={t.common.voidAction}
              variant="ghost"
              onPress={() =>
                setVoidTarget({
                  entityType: 'trader_opening_balance',
                  entityId: activeOpening.id,
                })
              }
            />
          ) : (
            <MonoButton
              testID="set-trader-opening-btn"
              label={t.traders.setOpeningBalance}
              variant="secondary"
              onPress={() => setOpeningVisible(true)}
            />
          )}
        </View>
        {activeOpening ? (
          <MonoText variant="body" tabular>
            {formatPaiseToInr(activeOpening.amount_paise)} ({activeOpening.opening_date})
          </MonoText>
        ) : (
          <MonoText variant="caption" tone="muted">
            {t.traders.openingSignHint}
          </MonoText>
        )}
      </Card>

      <MonoText variant="heading">{t.traders.purchasesHistory}</MonoText>
      {purchases.length === 0 ? (
        <Card variant="subtle">
          <MonoText variant="caption" tone="secondary">
            {t.common.noRecords}
          </MonoText>
        </Card>
      ) : (
        purchases.map((p) => (
          <Card key={p.id}>
            <View style={styles.rowBetween}>
              <MonoText variant="body" tabular>
                {formatEggQuantity(p.total_eggs, language)}
              </MonoText>
              <MonoText variant="heading" tabular>
                {formatPaiseToInr(p.total_amount_paise)}
              </MonoText>
            </View>
            <View style={styles.rowBetween}>
              <MonoText variant="micro" tone="muted" tabular>
                {p.purchase_date} · {t.purchaseForm.outstandingPayable}:{' '}
                {formatPaiseToInr(p.outstanding_amount_paise)}
              </MonoText>
              {p.is_voided ? (
                <StatusPill label={t.common.voided} variant="outlined" />
              ) : (
                <MonoButton
                  label={t.common.voidAction}
                  variant="ghost"
                  onPress={() => setVoidTarget({ entityType: 'purchase', entityId: p.id })}
                />
              )}
            </View>
          </Card>
        ))
      )}

      <MonoText variant="heading">{t.traders.paymentsHistory}</MonoText>
      {payments.length === 0 ? (
        <Card variant="subtle">
          <MonoText variant="caption" tone="secondary">
            {t.common.noRecords}
          </MonoText>
        </Card>
      ) : (
        payments.map((p) => (
          <Card key={p.id}>
            <View style={styles.rowBetween}>
              <MonoText variant="body">
                {p.payment_date} · {t.paymentMethods[p.payment_method]}
              </MonoText>
              <MonoText variant="heading" tabular>
                {formatPaiseToInr(p.amount_paise)}
              </MonoText>
            </View>
            {p.is_voided ? (
              <StatusPill label={t.common.voided} variant="outlined" />
            ) : (
              <MonoButton
                label={t.common.voidAction}
                variant="ghost"
                onPress={() => setVoidTarget({ entityType: 'trader_payment', entityId: p.id })}
              />
            )}
          </Card>
        ))
      )}

      <Modal visible={editVisible} transparent animationType="slide">
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <MonoText variant="title">{t.traders.editTrader}</MonoText>
            <TextInputField
              label={t.traders.traderName}
              value={editName}
              onChangeText={setEditName}
            />
            <TextInputField
              label={t.traders.locationLabel}
              value={editLocation}
              onChangeText={setEditLocation}
            />
            <TextInputField
              label={t.common.phoneOptional}
              value={editPhone}
              onChangeText={setEditPhone}
              keyboardType="phone-pad"
            />
            <View style={styles.actionRow}>
              <MonoButton
                label={t.common.cancel}
                variant="secondary"
                onPress={() => setEditVisible(false)}
                style={styles.halfBtn}
              />
              <MonoButton
                label={t.common.save}
                onPress={() => void handleSaveEdit()}
                style={styles.halfBtn}
              />
            </View>
          </View>
        </View>
      </Modal>

      <Modal visible={openingVisible} transparent animationType="slide">
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <MonoText variant="title">{t.traders.setOpeningBalance}</MonoText>
            <CurrencyInput
              testID="trader-opening-amount-input"
              label={t.common.amountInr}
              valueText={openingText}
              allowNegative
              onChangeText={(txt, p) => {
                setOpeningText(txt);
                setOpeningPaise(p);
              }}
              hintText={t.traders.openingSignHint}
            />
            <TextInputField
              label={t.common.dateLabel}
              value={openingDate}
              onChangeText={setOpeningDate}
            />
            <TextInputField
              label={t.common.notesOptional}
              value={openingNotes}
              onChangeText={setOpeningNotes}
            />
            {openingError ? <MonoText variant="caption">{openingError}</MonoText> : null}
            <View style={styles.actionRow}>
              <MonoButton
                label={t.common.cancel}
                variant="secondary"
                onPress={() => setOpeningVisible(false)}
                style={styles.halfBtn}
              />
              <MonoButton
                testID="save-trader-opening-btn"
                label={t.common.save}
                onPress={() => void handleSaveOpening()}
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
          testID="trader-void-reason-input"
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
  topBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  titleBlock: {
    gap: spacing.xs,
  },
  rowBetween: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: spacing.sm,
  },
  actionRow: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  halfBtn: {
    flex: 1,
  },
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
});
