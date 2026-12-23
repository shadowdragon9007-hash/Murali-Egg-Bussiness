import React, { useEffect, useState } from 'react';
import { Modal, Pressable, StyleSheet, View } from 'react-native';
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
  archiveCustomer,
  deleteCustomerIfUnused,
  getCustomerDetail,
  getCustomerReferenceCounts,
  restoreCustomer,
  setCustomerOpeningBalance,
  updateCustomer,
  voidFinancialRecord,
  type CustomerBalanceRow,
  type CustomerProfileRow,
  type CustomerReferenceCounts,
  type CustomerType,
  type OpeningBalanceRow,
  type PartyPaymentRow,
  type SaleListItem,
} from '@/repositories';
import { useSync } from '@/sync';
import { colors, radii, spacing } from '@/theme';

export interface CustomerDetailScreenProps {
  readonly customerId: string;
  readonly onBack: () => void;
  readonly onOpenNewSale: (customerId: string) => void;
  readonly onOpenCustomerPayment: (customerId: string) => void;
}

const CUSTOMER_TYPES: readonly CustomerType[] = [
  'retail_shop',
  'hotel',
  'bakery',
  'individual',
  'other',
];

export function CustomerDetailScreen({
  customerId,
  onBack,
  onOpenNewSale,
  onOpenCustomerPayment,
}: CustomerDetailScreenProps) {
  const { language, t } = useI18n();
  const { db, actor, dataVersion, bumpDataVersion } = useApp();
  const { syncNow } = useSync();

  const [profile, setProfile] = useState<CustomerProfileRow | null>(null);
  const [balance, setBalance] = useState<CustomerBalanceRow | null>(null);
  const [activeOpening, setActiveOpening] = useState<OpeningBalanceRow | null>(null);
  const [sales, setSales] = useState<SaleListItem[]>([]);
  const [payments, setPayments] = useState<PartyPaymentRow[]>([]);
  const [isProvisional, setIsProvisional] = useState(false);
  const [refCounts, setRefCounts] = useState<CustomerReferenceCounts>({
    salesCount: 0,
    paymentsCount: 0,
    openingsCount: 0,
    totalCount: 0,
  });
  const [manageConfirm, setManageConfirm] = useState<'archive' | 'delete' | null>(null);
  const [manageError, setManageError] = useState<string | null>(null);

  // Edit profile modal
  const [editVisible, setEditVisible] = useState(false);
  const [editName, setEditName] = useState('');
  const [editType, setEditType] = useState<CustomerType>('retail_shop');
  const [editPhone, setEditPhone] = useState('');
  const [editAddress, setEditAddress] = useState('');

  // Opening balance modal
  const [openingVisible, setOpeningVisible] = useState(false);
  const [openingText, setOpeningText] = useState('');
  const [openingPaise, setOpeningPaise] = useState<number | null>(null);
  const [openingDate, setOpeningDate] = useState(getTodayIstDate());
  const [openingNotes, setOpeningNotes] = useState('');
  const [openingError, setOpeningError] = useState<string | null>(null);

  // Void confirmation sheet
  const [voidTarget, setVoidTarget] = useState<{
    readonly entityType: 'sale' | 'customer_payment' | 'customer_opening_balance';
    readonly entityId: string;
  } | null>(null);
  const [voidReason, setVoidReason] = useState('');

  useEffect(() => {
    if (!db || !actor) return;
    let active = true;
    void Promise.all([
      getCustomerDetail(db, actor.businessId, customerId),
      getCustomerReferenceCounts(db, actor.businessId, customerId),
    ]).then(([res, refs]) => {
      if (!active) return;
      setProfile(res.profile);
      setBalance(res.balance);
      setActiveOpening(res.activeOpening);
      setSales(res.sales);
      setPayments(res.payments);
      setIsProvisional(res.isProvisional);
      setRefCounts(refs);
      if (res.profile) {
        setEditName(res.profile.name);
        setEditType(res.profile.customer_type);
        setEditPhone(res.profile.phone ?? '');
        setEditAddress(res.profile.address ?? '');
      }
    });
    return () => {
      active = false;
    };
  }, [db, actor, customerId, dataVersion]);

  const handleSaveEdit = async () => {
    if (!db || !actor || !profile || !editName.trim()) return;
    await updateCustomer(db, actor, {
      customerId: profile.id,
      name: editName,
      customerType: editType,
      phone: editPhone,
      address: editAddress,
      isActive: profile.is_active === 1,
    });
    setEditVisible(false);
    bumpDataVersion();
    void syncNow();
  };

  const handleRestore = async () => {
    if (!db || !actor || !profile) return;
    setManageError(null);
    await restoreCustomer(db, actor, profile.id);
    bumpDataVersion();
    void syncNow();
  };

  const handleConfirmManage = async () => {
    if (!db || !actor || !profile || !manageConfirm) return;
    setManageError(null);
    try {
      if (manageConfirm === 'archive') {
        await archiveCustomer(db, actor, profile.id);
        setManageConfirm(null);
        bumpDataVersion();
        void syncNow();
      } else {
        await deleteCustomerIfUnused(db, actor, profile.id);
        setManageConfirm(null);
        bumpDataVersion();
        void syncNow();
        onBack();
      }
    } catch (err) {
      setManageError(err instanceof Error ? err.message : 'Action failed');
      setManageConfirm(null);
    }
  };

  const handleSaveOpening = async () => {
    if (!db || !actor) return;
    setOpeningError(null);
    if (openingPaise === null || openingPaise === 0) {
      setOpeningError(t.common.required);
      return;
    }
    try {
      await setCustomerOpeningBalance(db, actor, {
        customerId,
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
          testID="edit-customer-open-btn"
          label={t.common.edit}
          variant="secondary"
          onPress={() => setEditVisible(true)}
        />
      </View>

      <View style={styles.titleBlock}>
        <MonoText variant="largeTitle" testID="customer-detail-name">
          {profile.name}
        </MonoText>
        <MonoText variant="caption" tone="secondary">
          {t.customers.types[profile.customer_type]}
          {profile.phone ? ` · ${profile.phone}` : ''}
        </MonoText>
        {profile.is_active === 0 ? (
          <StatusPill label={t.customers.archivedBadge} variant="solid" />
        ) : null}
        {isProvisional ? <StatusPill label={t.common.provisionalBadge} variant="outlined" /> : null}
      </View>

      <Card variant="subtle">
        <View style={styles.rowBetween}>
          <MonoText variant="caption" tone="secondary">
            {balance?.balance_status === 'ADVANCE_CREDIT'
              ? t.status.advanceCredit
              : t.status.pending}
          </MonoText>
          <MonoText variant="largeTitle" tabular testID="customer-detail-balance">
            {balance
              ? balance.balance_status === 'ADVANCE_CREDIT'
                ? formatPaiseToInr(balance.advance_credit_paise)
                : formatPaiseToInr(balance.pending_amount_paise)
              : '₹0.00'}
          </MonoText>
        </View>
        <MonoText variant="micro" tone="muted" tabular>
          {t.customers.openingBalance}: {formatPaiseToInr(balance?.opening_balance_paise ?? 0)}
        </MonoText>
      </Card>

      <View style={styles.actionRow}>
        <MonoButton
          testID="cust-detail-new-sale-btn"
          label={t.home.newSale}
          disabled={profile.is_active === 0}
          onPress={() => onOpenNewSale(customerId)}
          style={styles.halfBtn}
        />
        <MonoButton
          testID="cust-detail-record-payment-btn"
          label={t.customers.recordPayment}
          variant="secondary"
          onPress={() => onOpenCustomerPayment(customerId)}
          style={styles.halfBtn}
        />
      </View>

      {profile.is_active === 0 ? (
        <MonoText variant="caption" tone="secondary">
          {t.customers.archivedNoNewSale}
        </MonoText>
      ) : null}

      <Card variant="subtle">
        <View style={styles.actionRow}>
          {profile.is_active === 1 ? (
            <MonoButton
              testID="archive-customer-btn"
              label={t.customers.archiveCustomer}
              variant="secondary"
              onPress={() => setManageConfirm('archive')}
              style={styles.halfBtn}
            />
          ) : (
            <MonoButton
              testID="restore-customer-btn"
              label={t.customers.restoreCustomer}
              variant="secondary"
              onPress={() => void handleRestore()}
              style={styles.halfBtn}
            />
          )}
          {refCounts.totalCount === 0 ? (
            <MonoButton
              testID="delete-customer-btn"
              label={t.customers.deletePermanently}
              variant="ghost"
              onPress={() => setManageConfirm('delete')}
              style={styles.halfBtn}
            />
          ) : null}
        </View>
        {refCounts.totalCount > 0 ? (
          <MonoText variant="micro" tone="muted">
            {t.customers.cannotDeleteWithRecords}
          </MonoText>
        ) : null}
        {manageError ? (
          <MonoText variant="caption" tone="primary">
            {manageError}
          </MonoText>
        ) : null}
      </Card>

      <Card>
        <View style={styles.rowBetween}>
          <MonoText variant="heading">{t.customers.openingBalance}</MonoText>
          {activeOpening ? (
            <MonoButton
              label={t.common.voidAction}
              variant="ghost"
              onPress={() =>
                setVoidTarget({
                  entityType: 'customer_opening_balance',
                  entityId: activeOpening.id,
                })
              }
            />
          ) : (
            <MonoButton
              testID="set-customer-opening-btn"
              label={t.customers.setOpeningBalance}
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
            {t.customers.openingSignHint}
          </MonoText>
        )}
      </Card>

      <MonoText variant="heading">{t.customers.salesHistory}</MonoText>
      {sales.length === 0 ? (
        <Card variant="subtle">
          <MonoText variant="caption" tone="secondary">
            {t.common.noRecords}
          </MonoText>
        </Card>
      ) : (
        sales.map((s) => (
          <Card key={s.id}>
            <View style={styles.rowBetween}>
              <MonoText variant="body" tabular>
                {formatEggQuantity(s.total_eggs, language)} @ {formatPaiseToInr(s.unit_price_paise)}
              </MonoText>
              <MonoText variant="heading" tabular>
                {formatPaiseToInr(s.total_amount_paise)}
              </MonoText>
            </View>
            <View style={styles.rowBetween}>
              <MonoText variant="micro" tone="muted" tabular>
                {s.sale_date} · {t.salesForm.outstandingAmount}:{' '}
                {formatPaiseToInr(s.outstanding_amount_paise)}
              </MonoText>
              {s.is_voided ? (
                <StatusPill label={t.common.voided} variant="outlined" />
              ) : (
                <MonoButton
                  label={t.common.voidAction}
                  variant="ghost"
                  onPress={() => setVoidTarget({ entityType: 'sale', entityId: s.id })}
                />
              )}
            </View>
          </Card>
        ))
      )}

      <MonoText variant="heading">{t.customers.paymentsHistory}</MonoText>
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
                onPress={() => setVoidTarget({ entityType: 'customer_payment', entityId: p.id })}
              />
            )}
          </Card>
        ))
      )}

      <Modal visible={editVisible} transparent animationType="slide">
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <MonoText variant="title">{t.customers.editCustomer}</MonoText>
            <TextInputField
              testID="edit-customer-name-input"
              label={t.customers.customerName}
              value={editName}
              onChangeText={setEditName}
            />
            <View style={styles.typeWrap}>
              {CUSTOMER_TYPES.map((ct) => (
                <Pressable
                  key={ct}
                  onPress={() => setEditType(ct)}
                  style={[styles.typeChip, editType === ct && styles.typeChipActive]}
                >
                  <MonoText variant="caption" tone={editType === ct ? 'inverse' : 'primary'}>
                    {t.customers.types[ct]}
                  </MonoText>
                </Pressable>
              ))}
            </View>
            <TextInputField
              label={t.common.phoneOptional}
              value={editPhone}
              onChangeText={setEditPhone}
              keyboardType="phone-pad"
            />
            <TextInputField
              label={t.common.addressOptional}
              value={editAddress}
              onChangeText={setEditAddress}
            />
            <View style={styles.actionRow}>
              <MonoButton
                label={t.common.cancel}
                variant="secondary"
                onPress={() => setEditVisible(false)}
                style={styles.halfBtn}
              />
              <MonoButton
                testID="save-edit-customer-btn"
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
            <MonoText variant="title">{t.customers.setOpeningBalance}</MonoText>
            <CurrencyInput
              testID="customer-opening-amount-input"
              label={t.common.amountInr}
              valueText={openingText}
              allowNegative
              onChangeText={(txt, p) => {
                setOpeningText(txt);
                setOpeningPaise(p);
              }}
              hintText={t.customers.openingSignHint}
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
                testID="save-customer-opening-btn"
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
          testID="void-reason-input"
          label={t.common.voidReasonLabel}
          value={voidReason}
          onChangeText={setVoidReason}
          placeholder={t.common.voidReasonPlaceholder}
        />
      </ConfirmSheet>

      <ConfirmSheet
        visible={manageConfirm !== null}
        title={
          manageConfirm === 'archive'
            ? t.customers.archiveConfirmTitle
            : t.customers.deleteConfirmTitle
        }
        message={
          manageConfirm === 'archive' ? t.customers.archiveConfirmMsg : t.customers.deleteConfirmMsg
        }
        onCancel={() => setManageConfirm(null)}
        onConfirm={() => void handleConfirmManage()}
      />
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
  typeWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  typeChip: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.border,
  },
  typeChipActive: {
    backgroundColor: colors.ink,
    borderColor: colors.ink,
  },
});
