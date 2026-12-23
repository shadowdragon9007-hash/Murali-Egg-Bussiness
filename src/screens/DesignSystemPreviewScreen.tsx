import React, { useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import {
  Card,
  ConfirmSheet,
  CurrencyInput,
  LanguageToggle,
  MonoButton,
  MonoText,
  PlateEggInput,
  ScreenContainer,
  StatusPill,
} from '@/components';
import {
  computeSaleTotals,
  formatIstDisplayDate,
  formatPaiseToInr,
  getTodayIstDate,
  platesAndEggsToTotal,
} from '@/domain';
import { useI18n } from '@/i18n';
import { colors, spacing } from '@/theme';

function parseNonNegInt(text: string): number {
  if (!text) return 0;
  const parsed = Number.parseInt(text, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

export function DesignSystemPreviewScreen() {
  const { language, t } = useI18n();

  const [platesText, setPlatesText] = useState('2');
  const [looseEggsText, setLooseEggsText] = useState('15');
  const [priceText, setPriceText] = useState('5.50');
  const [pricePaise, setPricePaise] = useState<number | null>(550);
  const [receivedText, setReceivedText] = useState('200.00');
  const [receivedPaise, setReceivedPaise] = useState<number | null>(20000);
  const [sheetVisible, setSheetVisible] = useState(false);
  const [confirmedCount, setConfirmedCount] = useState(0);

  const totalEggs = useMemo(
    () => platesAndEggsToTotal(parseNonNegInt(platesText), parseNonNegInt(looseEggsText)),
    [platesText, looseEggsText],
  );

  const saleTotals = useMemo(() => {
    if (totalEggs <= 0 || !pricePaise || pricePaise <= 0) {
      return null;
    }
    const clampedPaid = Math.min(Math.max(receivedPaise ?? 0, 0), totalEggs * pricePaise);
    return computeSaleTotals(totalEggs, pricePaise, clampedPaid);
  }, [totalEggs, pricePaise, receivedPaise]);

  const todayDisplay = useMemo(() => formatIstDisplayDate(getTodayIstDate(), language), [language]);

  return (
    <ScreenContainer>
      <View style={styles.header}>
        <View style={styles.headerTopRow}>
          <MonoText variant="micro" tone="secondary" style={styles.phaseTag}>
            {t.preview.phaseTag}
          </MonoText>
          <LanguageToggle />
        </View>

        <MonoText variant="largeTitle" testID="preview-title">
          {t.preview.title}
        </MonoText>
        <MonoText variant="body" tone="secondary">
          {t.preview.subtitle}
        </MonoText>
        <MonoText variant="caption" tone="muted" tabular>
          IST · {todayDisplay}
        </MonoText>
      </View>

      <Card>
        <MonoText variant="heading">{t.preview.quantityCardTitle}</MonoText>
        <PlateEggInput
          platesText={platesText}
          looseEggsText={looseEggsText}
          onChangePlatesText={setPlatesText}
          onChangeLooseEggsText={setLooseEggsText}
        />
      </Card>

      <Card>
        <MonoText variant="heading">{t.preview.saleAmountCardTitle}</MonoText>
        <CurrencyInput
          testID="unit-price-input"
          label={t.preview.pricePerEggLabel}
          valueText={priceText}
          onChangeText={(text, paise) => {
            setPriceText(text);
            setPricePaise(paise);
          }}
        />
        <CurrencyInput
          testID="payment-received-input"
          label={t.preview.paymentReceivedLabel}
          valueText={receivedText}
          onChangeText={(text, paise) => {
            setReceivedText(text);
            setReceivedPaise(paise);
          }}
          hintText={t.common.provisionalOfflineNote}
        />

        <View style={styles.divider} />

        <View style={styles.metricRow}>
          <MonoText variant="body" tone="secondary" style={styles.metricLabel}>
            {t.preview.totalAmountLabel}
          </MonoText>
          <MonoText variant="title" tabular testID="preview-total-amount">
            {saleTotals ? formatPaiseToInr(saleTotals.totalAmountPaise) : '—'}
          </MonoText>
        </View>

        <View style={styles.metricRow}>
          <MonoText variant="body" tone="secondary" style={styles.metricLabel}>
            {t.preview.outstandingLabel}
          </MonoText>
          <MonoText variant="heading" tabular testID="preview-outstanding-amount">
            {saleTotals ? formatPaiseToInr(saleTotals.outstandingAmountPaise) : '—'}
          </MonoText>
        </View>
      </Card>

      <Card variant="subtle">
        <MonoText variant="heading">{t.preview.statusSummaryLabel}</MonoText>
        <View style={styles.pillWrap}>
          <StatusPill label={t.status.paid} variant="solid" />
          <StatusPill label={t.status.partial} variant="outlined" />
          <StatusPill label={t.status.credit} variant="subtle" />
          <StatusPill label={t.status.synced} variant="solid" />
          <StatusPill label={t.status.pendingSync} variant="outlined" />
          <StatusPill label={t.status.advanceCredit} variant="subtle" />
        </View>
      </Card>

      <View style={styles.buttonGroup}>
        <MonoButton
          testID="open-confirm-sheet-btn"
          label={t.preview.confirmSheetButton}
          onPress={() => setSheetVisible(true)}
        />
        {confirmedCount > 0 ? (
          <MonoText
            testID="confirmed-counter"
            variant="caption"
            tone="secondary"
            style={styles.confirmedNote}
          >
            {t.preview.lastConfirmedAction} ({confirmedCount})
          </MonoText>
        ) : null}
      </View>

      <ConfirmSheet
        visible={sheetVisible}
        title={t.preview.confirmSheetTitle}
        message={t.preview.confirmSheetMessage}
        onCancel={() => setSheetVisible(false)}
        onConfirm={() => {
          setConfirmedCount((c) => c + 1);
          setSheetVisible(false);
        }}
      />
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  header: {
    gap: spacing.xs,
  },
  headerTopRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: spacing.sm,
    marginBottom: spacing.xs,
  },
  phaseTag: {
    flexShrink: 1,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  divider: {
    height: 1,
    backgroundColor: colors.border,
  },
  metricRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: spacing.md,
  },
  metricLabel: {
    flex: 1,
  },
  pillWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  buttonGroup: {
    gap: spacing.sm,
    paddingBottom: spacing.lg,
  },
  confirmedNote: {
    textAlign: 'center',
  },
});
