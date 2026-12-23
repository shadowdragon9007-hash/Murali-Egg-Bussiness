import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { Card, MonoButton, MonoText, ScreenContainer, StatusPill } from '@/components';
import { useApp } from '@/context/AppContext';
import { formatEggQuantity, formatPaiseToInr } from '@/domain';
import { useI18n } from '@/i18n';
import { getDashboardSummary, type DashboardSummary } from '@/repositories';
import { useSync } from '@/sync';
import { colors, spacing } from '@/theme';

export interface HomeScreenProps {
  readonly onOpenNewSale: () => void;
  readonly onOpenNewPurchase: () => void;
  readonly onOpenCustomerPayment: () => void;
  readonly onOpenTraderPayment: () => void;
  readonly onOpenStockAdjustment: () => void;
}

export function HomeScreen({
  onOpenNewSale,
  onOpenNewPurchase,
  onOpenCustomerPayment,
  onOpenTraderPayment,
  onOpenStockAdjustment,
}: HomeScreenProps) {
  const { language, t } = useI18n();
  const { db, actor, businessName, dataVersion, deviceRevoked } = useApp();
  const { status, pendingCount, syncNow } = useSync();

  const [summary, setSummary] = useState<DashboardSummary | null>(null);

  useEffect(() => {
    if (!db || !actor) return;
    let active = true;
    void getDashboardSummary(db, actor.businessId).then((res) => {
      if (active) setSummary(res);
    });
    return () => {
      active = false;
    };
  }, [db, actor, dataVersion, pendingCount]);

  const syncLabel =
    deviceRevoked || status === 'DEVICE_REVOKED'
      ? t.status.deviceRevoked
      : status === 'SYNCING'
        ? t.status.syncing
        : pendingCount > 0
          ? `${pendingCount} · ${t.status.pendingSync}`
          : status === 'ERROR_RETRYABLE'
            ? t.status.syncError
            : t.status.synced;

  const syncVariant =
    status === 'SYNCED' && pendingCount === 0 && !deviceRevoked ? 'solid' : 'outlined';

  return (
    <ScreenContainer>
      <View style={styles.headerRow}>
        <View style={styles.headerText}>
          <MonoText variant="largeTitle" numberOfLines={2}>
            {businessName || t.appName}
          </MonoText>
        </View>
        <Pressable onPress={() => void syncNow(true)} testID="home-sync-pill">
          <StatusPill label={syncLabel} variant={syncVariant} />
        </Pressable>
      </View>

      {summary?.isProvisional ? (
        <StatusPill
          label={t.common.provisionalBadge}
          variant="outlined"
          testID="home-provisional-badge"
        />
      ) : null}

      <Card variant="subtle">
        <MonoText variant="caption" tone="secondary">
          {t.home.remainingStock}
        </MonoText>
        <MonoText variant="largeTitle" tabular testID="home-remaining-stock">
          {summary
            ? formatEggQuantity(summary.stock.remainingEggs, language, { includeTotalEggs: true })
            : '—'}
        </MonoText>
        {summary?.stock.isNegative ? (
          <View style={styles.alertBox}>
            <MonoText variant="caption" tone="primary" style={styles.alertText}>
              {t.home.negativeStockAlert}
            </MonoText>
          </View>
        ) : null}
      </Card>

      <Card>
        <View style={styles.metricGrid}>
          <View style={styles.metricBox}>
            <MonoText variant="caption" tone="secondary">
              {t.home.todaySales}
            </MonoText>
            <MonoText variant="title" tabular testID="home-today-sales">
              {summary ? formatPaiseToInr(summary.todaySalesTotalPaise) : '—'}
            </MonoText>
            <MonoText variant="micro" tone="muted">
              {summary ? `${summary.todaySalesCount}` : '0'}
            </MonoText>
          </View>

          <View style={styles.metricBox}>
            <MonoText variant="caption" tone="secondary">
              {t.home.todayCollections}
            </MonoText>
            <MonoText variant="title" tabular testID="home-today-collections">
              {summary ? formatPaiseToInr(summary.todayCollectedPaise) : '—'}
            </MonoText>
          </View>
        </View>
      </Card>

      <Card>
        <View style={styles.metricGrid}>
          <View style={styles.metricBox}>
            <MonoText variant="caption" tone="secondary">
              {t.home.customerPending}
            </MonoText>
            <MonoText variant="title" tabular testID="home-customer-pending">
              {summary ? formatPaiseToInr(summary.totalCustomerPendingPaise) : '—'}
            </MonoText>
            {summary && summary.totalCustomerAdvancePaise > 0 ? (
              <MonoText variant="micro" tone="secondary" tabular testID="home-customer-advance">
                {t.home.customerAdvance}: {formatPaiseToInr(summary.totalCustomerAdvancePaise)}
              </MonoText>
            ) : null}
          </View>

          <View style={styles.metricBox}>
            <MonoText variant="caption" tone="secondary">
              {t.home.traderPayable}
            </MonoText>
            <MonoText variant="title" tabular testID="home-trader-payable">
              {summary ? formatPaiseToInr(summary.totalTraderPayablePaise) : '—'}
            </MonoText>
            {summary && summary.totalTraderAdvancePaise > 0 ? (
              <MonoText variant="micro" tone="secondary" tabular testID="home-trader-advance">
                {t.home.traderAdvance}: {formatPaiseToInr(summary.totalTraderAdvancePaise)}
              </MonoText>
            ) : null}
          </View>
        </View>
      </Card>

      <View style={styles.actionsSection}>
        <MonoText variant="heading">{t.home.quickActions}</MonoText>
        <MonoButton testID="qa-new-sale" label={t.home.newSale} onPress={onOpenNewSale} />
        <MonoButton
          testID="qa-new-purchase"
          label={t.home.newPurchase}
          variant="secondary"
          onPress={onOpenNewPurchase}
        />
        <View style={styles.rowActions}>
          <MonoButton
            testID="qa-customer-payment"
            label={t.home.customerPayment}
            variant="secondary"
            onPress={onOpenCustomerPayment}
            style={styles.halfBtn}
          />
          <MonoButton
            testID="qa-trader-payment"
            label={t.home.traderPayment}
            variant="secondary"
            onPress={onOpenTraderPayment}
            style={styles.halfBtn}
          />
        </View>
        <MonoButton
          testID="qa-stock-adjustment"
          label={t.home.stockAdjustment}
          variant="ghost"
          onPress={onOpenStockAdjustment}
        />
      </View>
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: spacing.md,
  },
  headerText: {
    flex: 1,
  },
  alertBox: {
    borderWidth: 1,
    borderColor: colors.borderStrong,
    padding: spacing.sm,
    borderRadius: 8,
    backgroundColor: colors.background,
  },
  alertText: {
    fontWeight: '600',
  },
  metricGrid: {
    flexDirection: 'row',
    gap: spacing.md,
  },
  metricBox: {
    flex: 1,
    gap: spacing.xs,
  },
  actionsSection: {
    gap: spacing.sm,
  },
  rowActions: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  halfBtn: {
    flex: 1,
  },
});
