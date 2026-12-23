import React, { useEffect, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import {
  Card,
  MonoButton,
  MonoText,
  ScreenContainer,
  StatusPill,
  TextInputField,
} from '@/components';
import { useApp } from '@/context/AppContext';
import { formatEggQuantity, formatPaiseToInr, getTodayIstDate, shiftIstDate } from '@/domain';
import { useI18n } from '@/i18n';
import {
  getCustomerPendingReportData,
  getDailySalesReportData,
  getTraderPendingReportData,
  type CustomerPendingReportData,
  type DailySalesReportData,
  type TraderPendingReportData,
} from '@/repositories';
import {
  buildCustomerPendingReportHtml,
  buildDailySalesReportHtml,
  buildTraderPendingReportHtml,
  generateAndSharePdf,
  getNotoSansTamilBase64,
} from '@/reports';
import { useSync } from '@/sync';
import { spacing } from '@/theme';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function ReportsScreen() {
  const { language, t } = useI18n();
  const { db, actor, businessName, dataVersion } = useApp();
  const { pendingCount, syncNow } = useSync();

  const [reportDate, setReportDate] = useState(getTodayIstDate());
  const [dailyData, setDailyData] = useState<DailySalesReportData | null>(null);
  const [customerData, setCustomerData] = useState<CustomerPendingReportData | null>(null);
  const [traderData, setTraderData] = useState<TraderPendingReportData | null>(null);
  const [exportingKey, setExportingKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    if (!db || !actor) return;
    if (!DATE_PATTERN.test(reportDate)) return;

    let active = true;
    void Promise.all([
      getDailySalesReportData(db, actor.businessId, reportDate),
      getCustomerPendingReportData(db, actor.businessId),
      getTraderPendingReportData(db, actor.businessId),
    ]).then(([daily, cust, trader]) => {
      if (!active) return;
      setDailyData(daily);
      setCustomerData(cust);
      setTraderData(trader);
    });
    return () => {
      active = false;
    };
  }, [db, actor, reportDate, dataVersion, pendingCount]);

  const handleExport = async (
    key: 'daily' | 'customer' | 'trader',
    buildHtml: (fontBase64: string | null) => string,
  ) => {
    setFeedback(null);
    setExportingKey(key);
    try {
      const fontBase64 = await getNotoSansTamilBase64();
      const html = buildHtml(fontBase64);
      await generateAndSharePdf(html);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'PDF export failed');
    } finally {
      setExportingKey(null);
    }
  };

  const isProvisional = Boolean(
    dailyData?.isProvisional || customerData?.isProvisional || traderData?.isProvisional,
  );

  return (
    <ScreenContainer>
      <View style={styles.headerRow}>
        <MonoText variant="largeTitle">{t.reports.title}</MonoText>
        <StatusPill
          testID="reports-sync-status-pill"
          label={isProvisional ? t.common.provisionalBadge : t.reports.syncedDataLabel}
          variant={isProvisional ? 'outlined' : 'solid'}
        />
      </View>

      {isProvisional ? (
        <Card variant="subtle">
          <MonoText variant="caption" tone="primary">
            {t.reports.provisionalWarning}
          </MonoText>
          <MonoButton
            label={t.reports.syncBeforeExport}
            variant="secondary"
            onPress={() => void syncNow(true)}
          />
        </Card>
      ) : null}

      {feedback ? <MonoText variant="caption">{feedback}</MonoText> : null}

      {/* 1. Daily Sales PDF */}
      <Card>
        <MonoText variant="title">{t.reports.dailySalesTitle}</MonoText>
        <TextInputField
          testID="reports-date-input"
          label={t.reports.selectDate}
          value={reportDate}
          onChangeText={setReportDate}
          placeholder="YYYY-MM-DD"
        />
        <View style={styles.dateStepper}>
          <MonoButton
            testID="reports-date-prev"
            label={t.reports.prevDay}
            variant="secondary"
            onPress={() => {
              if (DATE_PATTERN.test(reportDate)) {
                setReportDate(shiftIstDate(reportDate, -1));
              }
            }}
            style={styles.stepBtn}
          />
          <MonoButton
            testID="reports-date-today"
            label={t.reports.today}
            variant="secondary"
            onPress={() => setReportDate(getTodayIstDate())}
            style={styles.stepBtn}
          />
          <MonoButton
            testID="reports-date-next"
            label={t.reports.nextDay}
            variant="secondary"
            onPress={() => {
              if (DATE_PATTERN.test(reportDate)) {
                setReportDate(shiftIstDate(reportDate, 1));
              }
            }}
            style={styles.stepBtn}
          />
        </View>

        <View style={styles.rowBetween}>
          <MonoText variant="body" tone="secondary">
            {t.reports.salesCount}
          </MonoText>
          <MonoText variant="heading" tabular testID="reports-daily-count">
            {dailyData ? String(dailyData.salesCount) : '0'}
          </MonoText>
        </View>
        <View style={styles.rowBetween}>
          <MonoText variant="body" tone="secondary">
            {t.reports.quantitySold}
          </MonoText>
          <MonoText variant="heading" tabular testID="reports-daily-qty">
            {dailyData
              ? formatEggQuantity(dailyData.totalEggsSold, language, { includeTotalEggs: true })
              : '—'}
          </MonoText>
        </View>
        <View style={styles.rowBetween}>
          <MonoText variant="body" tone="secondary">
            {t.salesForm.totalAmount}
          </MonoText>
          <MonoText variant="title" tabular testID="reports-daily-total">
            {dailyData ? formatPaiseToInr(dailyData.totalSalesPaise) : '₹0.00'}
          </MonoText>
        </View>
        <View style={styles.rowBetween}>
          <MonoText variant="caption" tone="secondary">
            {t.reports.collectedAtSale} / {t.reports.collectedLater}
          </MonoText>
          <MonoText variant="caption" tabular testID="reports-daily-collected">
            {dailyData
              ? `${formatPaiseToInr(dailyData.collectedAtSalePaise)} / ${formatPaiseToInr(dailyData.collectedLaterPaise)}`
              : '₹0.00 / ₹0.00'}
          </MonoText>
        </View>

        <MonoButton
          testID="export-daily-pdf-btn"
          label={t.reports.generateDailyPdf}
          loading={exportingKey === 'daily'}
          disabled={!dailyData}
          onPress={() => {
            if (!dailyData) return;
            void handleExport('daily', (fontBase64) =>
              buildDailySalesReportHtml(dailyData, {
                businessName: businessName || t.appName,
                language,
                fontBase64,
              }),
            );
          }}
        />
      </Card>

      {/* 2. Customer Pending Report */}
      <Card>
        <MonoText variant="title">{t.reports.customerPendingTitle}</MonoText>
        <View style={styles.rowBetween}>
          <MonoText variant="body" tone="secondary">
            {t.reports.totalCustomerPending}
          </MonoText>
          <MonoText variant="title" tabular testID="reports-customer-pending-total">
            {customerData ? formatPaiseToInr(customerData.totalPendingPaise) : '₹0.00'}
          </MonoText>
        </View>
        <View style={styles.rowBetween}>
          <MonoText variant="body" tone="secondary">
            {t.reports.totalCustomerAdvances}
          </MonoText>
          <MonoText variant="heading" tabular testID="reports-customer-advance-total">
            {customerData ? formatPaiseToInr(customerData.totalAdvancesPaise) : '₹0.00'}
          </MonoText>
        </View>
        <MonoButton
          testID="export-customer-pdf-btn"
          label={t.reports.generateCustomerPdf}
          variant="secondary"
          loading={exportingKey === 'customer'}
          disabled={!customerData}
          onPress={() => {
            if (!customerData) return;
            void handleExport('customer', (fontBase64) =>
              buildCustomerPendingReportHtml(customerData, {
                businessName: businessName || t.appName,
                language,
                fontBase64,
              }),
            );
          }}
        />
      </Card>

      {/* 3. Trader Pending Report */}
      <Card>
        <MonoText variant="title">{t.reports.traderPendingTitle}</MonoText>
        <View style={styles.rowBetween}>
          <MonoText variant="body" tone="secondary">
            {t.reports.totalTraderPayable}
          </MonoText>
          <MonoText variant="title" tabular testID="reports-trader-payable-total">
            {traderData ? formatPaiseToInr(traderData.totalPayablePaise) : '₹0.00'}
          </MonoText>
        </View>
        <View style={styles.rowBetween}>
          <MonoText variant="body" tone="secondary">
            {t.reports.totalTraderAdvances}
          </MonoText>
          <MonoText variant="heading" tabular testID="reports-trader-advance-total">
            {traderData ? formatPaiseToInr(traderData.totalAdvancesPaise) : '₹0.00'}
          </MonoText>
        </View>
        <MonoButton
          testID="export-trader-pdf-btn"
          label={t.reports.generateTraderPdf}
          variant="secondary"
          loading={exportingKey === 'trader'}
          disabled={!traderData}
          onPress={() => {
            if (!traderData) return;
            void handleExport('trader', (fontBase64) =>
              buildTraderPendingReportHtml(traderData, {
                businessName: businessName || t.appName,
                language,
                fontBase64,
              }),
            );
          }}
        />
      </Card>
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
  dateStepper: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  stepBtn: {
    flex: 1,
  },
  rowBetween: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: spacing.sm,
  },
});
