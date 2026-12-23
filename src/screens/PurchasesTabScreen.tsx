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
  createTrader,
  getTraderBalances,
  listRecentPurchases,
  type PurchaseListItem,
  type TraderBalanceRow,
} from '@/repositories';
import { useSync } from '@/sync';
import { colors, radii, spacing } from '@/theme';

export interface PurchasesTabScreenProps {
  readonly onSelectTrader: (traderId: string) => void;
  readonly onOpenNewPurchase: (preselectedTraderId?: string) => void;
}

export function PurchasesTabScreen({ onSelectTrader, onOpenNewPurchase }: PurchasesTabScreenProps) {
  const { language, t } = useI18n();
  const { db, actor, dataVersion, bumpDataVersion } = useApp();
  const { syncNow } = useSync();

  const [subTab, setSubTab] = useState<'traders' | 'purchases'>('traders');
  const [search, setSearch] = useState('');
  const [traders, setTraders] = useState<TraderBalanceRow[]>([]);
  const [purchases, setPurchases] = useState<PurchaseListItem[]>([]);
  const [isProvisional, setIsProvisional] = useState(false);

  const [addVisible, setAddVisible] = useState(false);
  const [newName, setNewName] = useState('');
  const [newLocation, setNewLocation] = useState('Namakkal');
  const [newPhone, setNewPhone] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!db || !actor) return;
    let active = true;
    void Promise.all([
      getTraderBalances(db, actor.businessId),
      listRecentPurchases(db, actor.businessId),
    ]).then(([traderRes, purchRes]) => {
      if (!active) return;
      setTraders(traderRes.rows);
      setIsProvisional(traderRes.isProvisional);
      setPurchases(purchRes);
    });
    return () => {
      active = false;
    };
  }, [db, actor, dataVersion]);

  const filteredTraders = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return traders;
    return traders.filter((tr) => tr.name.toLowerCase().includes(q));
  }, [traders, search]);

  const handleCreateTrader = async () => {
    if (!db || !actor) return;
    setFormError(null);
    if (!newName.trim()) {
      setFormError(t.common.required);
      return;
    }

    setSaving(true);
    try {
      await createTrader(db, actor, {
        name: newName,
        location: newLocation,
        phone: newPhone,
      });
      setNewName('');
      setNewLocation('Namakkal');
      setNewPhone('');
      setAddVisible(false);
      bumpDataVersion();
      void syncNow();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to add trader');
    } finally {
      setSaving(false);
    }
  };

  return (
    <ScreenContainer>
      <View style={styles.headerRow}>
        <MonoText variant="largeTitle" style={styles.headerTitle}>
          {t.tabs.purchases}
        </MonoText>
        <MonoButton
          testID="purchases-tab-new-btn"
          label={t.home.newPurchase}
          onPress={() => onOpenNewPurchase()}
        />
      </View>

      {isProvisional ? <StatusPill label={t.common.provisionalBadge} variant="outlined" /> : null}

      <View style={styles.segmentRow}>
        <Pressable
          testID="purchases-subtab-traders"
          onPress={() => setSubTab('traders')}
          style={[styles.segmentBtn, subTab === 'traders' && styles.segmentActive]}
        >
          <MonoText
            variant="caption"
            tone={subTab === 'traders' ? 'inverse' : 'primary'}
            style={styles.segmentText}
          >
            {t.traders.title}
          </MonoText>
        </Pressable>
        <Pressable
          testID="purchases-subtab-recent"
          onPress={() => setSubTab('purchases')}
          style={[styles.segmentBtn, subTab === 'purchases' && styles.segmentActive]}
        >
          <MonoText
            variant="caption"
            tone={subTab === 'purchases' ? 'inverse' : 'primary'}
            style={styles.segmentText}
          >
            {t.traders.recentPurchases}
          </MonoText>
        </Pressable>
      </View>

      {subTab === 'traders' ? (
        <View style={styles.listSection}>
          <View style={styles.searchRow}>
            <View style={styles.searchFlex}>
              <TextInputField
                label={t.common.search}
                value={search}
                onChangeText={setSearch}
                placeholder={t.common.search}
              />
            </View>
            <MonoButton
              testID="add-trader-open-btn"
              label={`+ ${t.common.add}`}
              variant="secondary"
              onPress={() => setAddVisible(true)}
              style={styles.addBtn}
            />
          </View>

          {filteredTraders.length === 0 ? (
            <Card variant="subtle">
              <MonoText variant="body" tone="secondary">
                {t.common.noRecords}
              </MonoText>
            </Card>
          ) : (
            filteredTraders.map((tr) => {
              const badgeText =
                tr.balance_status === 'PAYABLE'
                  ? `${t.status.payable}: ${formatPaiseToInr(tr.pending_payable_paise)}`
                  : tr.balance_status === 'ADVANCE_PAID'
                    ? `${t.status.advancePaid}: ${formatPaiseToInr(tr.advance_paid_paise)}`
                    : t.common.settled;

              const badgeVariant =
                tr.balance_status === 'PAYABLE'
                  ? 'solid'
                  : tr.balance_status === 'ADVANCE_PAID'
                    ? 'outlined'
                    : 'subtle';

              return (
                <Pressable
                  key={tr.trader_id}
                  testID={`trader-row-${tr.trader_id}`}
                  onPress={() => onSelectTrader(tr.trader_id)}
                >
                  <Card>
                    <View style={styles.rowBetween}>
                      <View style={styles.rowLeft}>
                        <MonoText variant="heading">{tr.name}</MonoText>
                        <MonoText variant="caption" tone="secondary">
                          {tr.location}
                        </MonoText>
                      </View>
                      <StatusPill label={badgeText} variant={badgeVariant} />
                    </View>
                  </Card>
                </Pressable>
              );
            })
          )}
        </View>
      ) : (
        <View style={styles.listSection}>
          {purchases.length === 0 ? (
            <Card variant="subtle">
              <MonoText variant="body" tone="secondary">
                {t.common.noRecords}
              </MonoText>
            </Card>
          ) : (
            purchases.map((p) => (
              <Pressable key={p.id} onPress={() => onSelectTrader(p.trader_id)}>
                <Card>
                  <View style={styles.rowBetween}>
                    <MonoText variant="heading" style={styles.rowLeft}>
                      {p.trader_name}
                    </MonoText>
                    <MonoText variant="heading" tabular>
                      {formatPaiseToInr(p.total_amount_paise)}
                    </MonoText>
                  </View>
                  <MonoText variant="caption" tone="secondary" tabular>
                    {formatEggQuantity(p.total_eggs, language, { includeTotalEggs: true })}
                  </MonoText>
                  <View style={styles.rowBetween}>
                    <MonoText variant="micro" tone="muted" tabular>
                      {p.purchase_date} · {t.purchaseForm.outstandingPayable}:{' '}
                      {formatPaiseToInr(p.outstanding_amount_paise)}
                    </MonoText>
                    {p.is_voided ? <StatusPill label={t.common.voided} variant="outlined" /> : null}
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
                <MonoText variant="title">{t.traders.addTrader}</MonoText>
                <TextInputField
                  testID="new-trader-name-input"
                  label={t.traders.traderName}
                  value={newName}
                  onChangeText={setNewName}
                  placeholder="Namakkal Egg Mart"
                />
                <TextInputField
                  label={t.traders.locationLabel}
                  value={newLocation}
                  onChangeText={setNewLocation}
                />
                <TextInputField
                  label={t.common.phoneOptional}
                  value={newPhone}
                  onChangeText={setNewPhone}
                  keyboardType="phone-pad"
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
                    testID="save-new-trader-btn"
                    label={t.common.save}
                    loading={saving}
                    onPress={() => void handleCreateTrader()}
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
  modalActions: {
    flexDirection: 'row',
    gap: spacing.md,
    marginTop: spacing.sm,
  },
  halfBtn: {
    flex: 1,
  },
});
