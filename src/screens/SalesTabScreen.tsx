import React, { useEffect, useMemo, useState } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import {
  Card,
  MonoButton,
  MonoText,
  ScreenContainer,
  StatusPill,
  TextInputField,
} from '@/components';
import { useApp } from '@/context/AppContext';
import { formatEggQuantity, formatPaiseToInr } from '@/domain';
import { useI18n } from '@/i18n';
import {
  createCustomer,
  getCustomerBalances,
  listRecentSales,
  restoreCustomer,
  type CustomerBalanceRow,
  type CustomerType,
  type SaleListItem,
} from '@/repositories';
import { useSync } from '@/sync';
import { colors, radii, spacing } from '@/theme';

export interface SalesTabScreenProps {
  readonly onSelectCustomer: (customerId: string) => void;
  readonly onOpenNewSale: (preselectedCustomerId?: string) => void;
}

const CUSTOMER_TYPES: readonly CustomerType[] = [
  'retail_shop',
  'hotel',
  'bakery',
  'individual',
  'other',
];

export function SalesTabScreen({ onSelectCustomer, onOpenNewSale }: SalesTabScreenProps) {
  const { language, t } = useI18n();
  const { db, actor, dataVersion, bumpDataVersion } = useApp();
  const { syncNow } = useSync();

  const [subTab, setSubTab] = useState<'customers' | 'sales'>('customers');
  const [search, setSearch] = useState('');
  const [customers, setCustomers] = useState<CustomerBalanceRow[]>([]);
  const [archivedCustomers, setArchivedCustomers] = useState<CustomerBalanceRow[]>([]);
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const [sales, setSales] = useState<SaleListItem[]>([]);
  const [isProvisional, setIsProvisional] = useState(false);

  const [addVisible, setAddVisible] = useState(false);
  const [newName, setNewName] = useState('');
  const [newType, setNewType] = useState<CustomerType>('retail_shop');
  const [newPhone, setNewPhone] = useState('');
  const [newAddress, setNewAddress] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!db || !actor) return;
    let active = true;
    void Promise.all([
      getCustomerBalances(db, actor.businessId, { filter: 'active' }),
      getCustomerBalances(db, actor.businessId, { filter: 'archived' }),
      listRecentSales(db, actor.businessId),
    ]).then(([custRes, archRes, salesRes]) => {
      if (!active) return;
      setCustomers(custRes.rows);
      setArchivedCustomers(archRes.rows);
      setIsProvisional(custRes.isProvisional);
      setSales(salesRes);
    });
    return () => {
      active = false;
    };
  }, [db, actor, dataVersion]);

  const handleRestoreCustomer = async (customerId: string) => {
    if (!db || !actor) return;
    await restoreCustomer(db, actor, customerId);
    bumpDataVersion();
    void syncNow();
  };

  const filteredCustomers = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return customers;
    return customers.filter((c) => c.name.toLowerCase().includes(q));
  }, [customers, search]);

  const handleCreateCustomer = async () => {
    if (!db || !actor) return;
    setFormError(null);
    if (!newName.trim()) {
      setFormError(t.common.required);
      return;
    }

    setSaving(true);
    try {
      await createCustomer(db, actor, {
        name: newName,
        customerType: newType,
        phone: newPhone,
        address: newAddress,
      });
      setNewName('');
      setNewPhone('');
      setNewAddress('');
      setAddVisible(false);
      bumpDataVersion();
      void syncNow();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to add customer');
    } finally {
      setSaving(false);
    }
  };

  return (
    <ScreenContainer>
      <View style={styles.headerRow}>
        <MonoText variant="largeTitle" style={styles.headerTitle}>
          {t.tabs.sales}
        </MonoText>
        <MonoButton
          testID="sales-tab-new-sale-btn"
          label={t.home.newSale}
          onPress={() => onOpenNewSale()}
        />
      </View>

      {isProvisional ? <StatusPill label={t.common.provisionalBadge} variant="outlined" /> : null}

      <View style={styles.segmentRow}>
        <Pressable
          testID="sales-subtab-customers"
          onPress={() => setSubTab('customers')}
          style={[styles.segmentBtn, subTab === 'customers' && styles.segmentActive]}
        >
          <MonoText
            variant="caption"
            tone={subTab === 'customers' ? 'inverse' : 'primary'}
            style={styles.segmentText}
          >
            {t.customers.title}
          </MonoText>
        </Pressable>
        <Pressable
          testID="sales-subtab-recent"
          onPress={() => setSubTab('sales')}
          style={[styles.segmentBtn, subTab === 'sales' && styles.segmentActive]}
        >
          <MonoText
            variant="caption"
            tone={subTab === 'sales' ? 'inverse' : 'primary'}
            style={styles.segmentText}
          >
            {t.customers.recentSales}
          </MonoText>
        </Pressable>
      </View>

      {subTab === 'customers' ? (
        <View style={styles.listSection}>
          <View style={styles.searchRow}>
            <View style={styles.searchFlex}>
              <TextInputField
                testID="customers-search-input"
                label={t.common.search}
                value={search}
                onChangeText={setSearch}
                placeholder={t.common.search}
              />
            </View>
            <MonoButton
              testID="add-customer-open-btn"
              label={`+ ${t.common.add}`}
              variant="secondary"
              onPress={() => setAddVisible(true)}
              style={styles.addBtn}
            />
          </View>

          {filteredCustomers.length === 0 ? (
            <Card variant="subtle">
              <MonoText variant="body" tone="secondary">
                {t.common.noRecords}
              </MonoText>
            </Card>
          ) : (
            filteredCustomers.map((c) => {
              const badgeText =
                c.balance_status === 'PENDING'
                  ? `${t.status.pending}: ${formatPaiseToInr(c.pending_amount_paise)}`
                  : c.balance_status === 'ADVANCE_CREDIT'
                    ? `${t.status.advanceCredit}: ${formatPaiseToInr(c.advance_credit_paise)}`
                    : t.common.settled;

              const badgeVariant =
                c.balance_status === 'PENDING'
                  ? 'solid'
                  : c.balance_status === 'ADVANCE_CREDIT'
                    ? 'outlined'
                    : 'subtle';

              return (
                <Pressable
                  key={c.customer_id}
                  testID={`customer-row-${c.customer_id}`}
                  onPress={() => onSelectCustomer(c.customer_id)}
                >
                  <Card>
                    <View style={styles.rowBetween}>
                      <View style={styles.rowLeft}>
                        <MonoText variant="heading">{c.name}</MonoText>
                        <MonoText variant="caption" tone="secondary">
                          {t.customers.types[c.customer_type]}
                        </MonoText>
                      </View>
                      <StatusPill label={badgeText} variant={badgeVariant} />
                    </View>
                  </Card>
                </Pressable>
              );
            })
          )}

          {archivedCustomers.length > 0 ? (
            <View style={styles.listSection}>
              <MonoButton
                testID="archived-customers-toggle"
                label={`${t.customers.archivedSection} (${archivedCustomers.length}) ${archivedExpanded ? '▲' : '▼'}`}
                variant="ghost"
                onPress={() => setArchivedExpanded((v) => !v)}
              />
              {archivedExpanded
                ? archivedCustomers.map((c) => (
                    <Card key={c.customer_id} variant="subtle">
                      <View style={styles.rowBetween}>
                        <Pressable
                          onPress={() => onSelectCustomer(c.customer_id)}
                          style={styles.rowLeft}
                        >
                          <MonoText variant="heading">{c.name}</MonoText>
                          <MonoText variant="caption" tone="secondary">
                            {t.customers.archivedBadge} · {formatPaiseToInr(c.pending_amount_paise)}
                          </MonoText>
                        </Pressable>
                        <MonoButton
                          testID={`restore-customer-btn-${c.customer_id}`}
                          label={t.customers.restoreCustomer}
                          variant="secondary"
                          onPress={() => void handleRestoreCustomer(c.customer_id)}
                        />
                      </View>
                    </Card>
                  ))
                : null}
            </View>
          ) : null}
        </View>
      ) : (
        <View style={styles.listSection}>
          {sales.length === 0 ? (
            <Card variant="subtle">
              <MonoText variant="body" tone="secondary">
                {t.common.noRecords}
              </MonoText>
            </Card>
          ) : (
            sales.map((s) => (
              <Pressable key={s.id} onPress={() => onSelectCustomer(s.customer_id)}>
                <Card>
                  <View style={styles.rowBetween}>
                    <MonoText variant="heading" style={styles.rowLeft}>
                      {s.customer_name}
                    </MonoText>
                    <MonoText variant="heading" tabular>
                      {formatPaiseToInr(s.total_amount_paise)}
                    </MonoText>
                  </View>
                  <MonoText variant="caption" tone="secondary" tabular>
                    {formatEggQuantity(s.total_eggs, language, { includeTotalEggs: true })} ·{' '}
                    {formatPaiseToInr(s.unit_price_paise)}/egg
                  </MonoText>
                  <View style={styles.rowBetween}>
                    <MonoText variant="micro" tone="muted" tabular>
                      {s.sale_date} · {t.salesForm.outstandingAmount}:{' '}
                      {formatPaiseToInr(s.outstanding_amount_paise)}
                    </MonoText>
                    {s.is_voided ? (
                      <StatusPill label={t.common.voided} variant="outlined" />
                    ) : (
                      <StatusPill
                        label={
                          s.outstanding_amount_paise === 0
                            ? t.status.paid
                            : s.payment_received_paise === 0
                              ? t.status.credit
                              : t.status.partial
                        }
                        variant={s.outstanding_amount_paise === 0 ? 'solid' : 'subtle'}
                      />
                    )}
                  </View>
                </Card>
              </Pressable>
            ))
          )}
        </View>
      )}

      <Modal visible={addVisible} transparent animationType="slide">
        <KeyboardAvoidingView
          style={styles.modalBackdrop}
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        >
          <View style={styles.modalCard}>
            <ScrollView keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
              <View style={styles.modalInner}>
                <MonoText variant="title">{t.customers.addCustomer}</MonoText>
                <TextInputField
                  testID="new-customer-name-input"
                  label={t.customers.customerName}
                  value={newName}
                  onChangeText={setNewName}
                  placeholder="Murugan Bakery"
                />
                <MonoText variant="caption" tone="secondary">
                  {t.customers.customerType}
                </MonoText>
                <View style={styles.typeWrap}>
                  {CUSTOMER_TYPES.map((ct) => (
                    <Pressable
                      key={ct}
                      onPress={() => setNewType(ct)}
                      style={[styles.typeChip, newType === ct && styles.typeChipActive]}
                    >
                      <MonoText variant="caption" tone={newType === ct ? 'inverse' : 'primary'}>
                        {t.customers.types[ct]}
                      </MonoText>
                    </Pressable>
                  ))}
                </View>
                <TextInputField
                  testID="new-customer-phone-input"
                  label={t.common.phoneOptional}
                  value={newPhone}
                  onChangeText={setNewPhone}
                  keyboardType="phone-pad"
                />
                <TextInputField
                  label={t.common.addressOptional}
                  value={newAddress}
                  onChangeText={setNewAddress}
                />
                {formError ? <MonoText variant="caption">{formError}</MonoText> : null}
                <View style={styles.modalActions}>
                  <MonoButton
                    label={t.common.cancel}
                    variant="secondary"
                    onPress={() => setAddVisible(false)}
                    style={styles.halfBtn}
                  />
                  <MonoButton
                    testID="save-new-customer-btn"
                    label={t.common.save}
                    loading={saving}
                    onPress={() => void handleCreateCustomer()}
                    style={styles.halfBtn}
                  />
                </View>
              </View>
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: spacing.md,
  },
  headerTitle: {
    flex: 1,
  },
  segmentRow: {
    flexDirection: 'row',
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.pill,
    padding: 3,
    backgroundColor: colors.surface,
  },
  segmentBtn: {
    flex: 1,
    paddingVertical: spacing.sm,
    alignItems: 'center',
    borderRadius: radii.pill,
  },
  segmentActive: {
    backgroundColor: colors.ink,
  },
  segmentText: {
    fontWeight: '600',
  },
  listSection: {
    gap: spacing.md,
  },
  searchRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: spacing.sm,
  },
  searchFlex: {
    flex: 1,
  },
  addBtn: {
    minWidth: 92,
  },
  rowBetween: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: spacing.sm,
  },
  rowLeft: {
    flex: 1,
    gap: 2,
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
    maxHeight: '88%',
  },
  modalInner: {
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
  modalActions: {
    flexDirection: 'row',
    gap: spacing.md,
    marginTop: spacing.sm,
  },
  halfBtn: {
    flex: 1,
  },
});
