import React, { useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import {
  Card,
  CurrencyInput,
  MonoButton,
  MonoText,
  PlateEggInput,
  ScreenContainer,
  TextInputField,
} from '@/components';
import { useApp } from '@/context/AppContext';
import {
  computeSaleTotals,
  formatPaiseToInr,
  getTodayIstDate,
  platesAndEggsToTotal,
} from '@/domain';
import { useI18n } from '@/i18n';
import {
  createSale,
  getCustomerBalances,
  getLastCustomerUnitPricePaise,
  type CustomerBalanceRow,
  type PaidPaymentMethod,
} from '@/repositories';
import { useSync } from '@/sync';
import { colors, radii, spacing } from '@/theme';

export interface SaleEntryScreenProps {
  readonly preselectedCustomerId?: string;
  readonly onDone: () => void;
  readonly onCancel: () => void;
}

const PAID_METHODS: readonly PaidPaymentMethod[] = ['cash', 'upi', 'bank_transfer', 'cheque'];

function parseNonNegInt(text: string): number {
  if (!text) return 0;
  const parsed = Number.parseInt(text, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

export function SaleEntryScreen({ preselectedCustomerId, onDone, onCancel }: SaleEntryScreenProps) {
  const { t } = useI18n();
  const { db, actor, bumpDataVersion } = useApp();
  const { syncNow } = useSync();

  const [customers, setCustomers] = useState<CustomerBalanceRow[]>([]);
  const [customerId, setCustomerId] = useState<string>(preselectedCustomerId ?? '');
  const [lastRatePaise, setLastRatePaise] = useState<number | null>(null);

  const [platesText, setPlatesText] = useState('1');
  const [looseEggsText, setLooseEggsText] = useState('0');
  const [unitPriceText, setUnitPriceText] = useState('');
  const [unitPricePaise, setUnitPricePaise] = useState<number | null>(null);

  const [payMode, setPayMode] = useState<'full' | 'partial' | 'credit'>('full');
  const [partialText, setPartialText] = useState('');
  const [partialPaise, setPartialPaise] = useState<number | null>(0);
  const [method, setMethod] = useState<PaidPaymentMethod>('cash');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!db || !actor) return;
    let active = true;
    void getCustomerBalances(db, actor.businessId).then((res) => {
      if (!active) return;
      setCustomers(res.rows);
      if (!customerId && res.rows[0]) {
        setCustomerId(res.rows[0].customer_id);
      }
    });
    return () => {
      active = false;
    };
  }, [db, actor, customerId]);

  useEffect(() => {
    if (!db || !actor || !customerId) {
      return;
    }
    let active = true;
    void getLastCustomerUnitPricePaise(db, actor.businessId, customerId).then((rate) => {
      if (active) setLastRatePaise(rate);
    });
    return () => {
      active = false;
    };
  }, [db, actor, customerId]);

  const totalEggs = useMemo(
    () => platesAndEggsToTotal(parseNonNegInt(platesText), parseNonNegInt(looseEggsText)),
    [platesText, looseEggsText],
  );

  const totals = useMemo(() => {
    if (totalEggs <= 0 || !unitPricePaise || unitPricePaise <= 0) return null;
    const total = totalEggs * unitPricePaise;
    const paid =
      payMode === 'full'
        ? total
        : payMode === 'credit'
          ? 0
          : Math.min(Math.max(partialPaise ?? 0, 0), total);
    return computeSaleTotals(totalEggs, unitPricePaise, paid);
  }, [totalEggs, unitPricePaise, payMode, partialPaise]);

  const handleSave = async () => {
    if (!db || !actor) return;
    setErrorMsg(null);

    if (!customerId) {
      setErrorMsg(t.salesForm.selectCustomer);
      return;
    }
    if (totalEggs <= 0 || !unitPricePaise || unitPricePaise <= 0) {
      setErrorMsg(t.common.required);
      return;
    }
    if (
      payMode === 'partial' &&
      (partialPaise === null || partialPaise <= 0 || partialPaise >= totalEggs * unitPricePaise)
    ) {
      setErrorMsg('Partial payment must be between ₹0.01 and total amount');
      return;
    }

    setSaving(true);
    try {
      await createSale(db, actor, {
        customerId,
        plates: parseNonNegInt(platesText),
        looseEggs: parseNonNegInt(looseEggsText),
        unitPricePaise,
        paymentReceivedPaise: totals?.paymentReceivedPaise ?? 0,
        paymentMethod: payMode === 'credit' ? 'none' : method,
        saleDate: getTodayIstDate(),
        notes,
      });
      bumpDataVersion();
      void syncNow();
      onDone();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save sale');
    } finally {
      setSaving(false);
    }
  };

  return (
    <ScreenContainer>
      <View style={styles.topBar}>
        <MonoButton label={`← ${t.common.cancel}`} variant="ghost" onPress={onCancel} />
        <MonoText variant="title">{t.salesForm.title}</MonoText>
        <View style={styles.spacer} />
      </View>

      <Card>
        <MonoText variant="caption" tone="secondary">
          {t.salesForm.selectCustomer}
        </MonoText>
        <View style={styles.chipWrap}>
          {customers.map((c) => (
            <Pressable
              key={c.customer_id}
              testID={`sale-select-customer-${c.customer_id}`}
              onPress={() => setCustomerId(c.customer_id)}
              style={[styles.chip, customerId === c.customer_id && styles.chipActive]}
            >
              <MonoText
                variant="caption"
                tone={customerId === c.customer_id ? 'inverse' : 'primary'}
              >
                {c.name}
              </MonoText>
            </Pressable>
          ))}
        </View>
      </Card>

      <Card>
        <PlateEggInput
          platesText={platesText}
          looseEggsText={looseEggsText}
          onChangePlatesText={setPlatesText}
          onChangeLooseEggsText={setLooseEggsText}
        />

        <CurrencyInput
          testID="sale-unit-price-input"
          label={t.salesForm.pricePerEgg}
          valueText={unitPriceText}
          onChangeText={(txt, p) => {
            setUnitPriceText(txt);
            setUnitPricePaise(p);
          }}
          hintText={
            lastRatePaise
              ? `${t.salesForm.lastPriceHint}: ${formatPaiseToInr(lastRatePaise)}`
              : undefined
          }
        />
      </Card>

      <Card>
        <MonoText variant="caption" tone="secondary">
          {t.salesForm.paymentMode}
        </MonoText>
        <View style={styles.chipWrap}>
          {(
            [
              ['full', t.salesForm.fullPayment],
              ['partial', t.salesForm.partialPayment],
              ['credit', t.salesForm.creditSale],
            ] as const
          ).map(([modeKey, label]) => (
            <Pressable
              key={modeKey}
              testID={`sale-pay-mode-${modeKey}`}
              onPress={() => setPayMode(modeKey)}
              style={[styles.chip, payMode === modeKey && styles.chipActive]}
            >
              <MonoText variant="caption" tone={payMode === modeKey ? 'inverse' : 'primary'}>
                {label}
              </MonoText>
            </Pressable>
          ))}
        </View>

        {payMode === 'partial' ? (
          <CurrencyInput
            testID="sale-partial-paid-input"
            label={t.salesForm.paymentReceived}
            valueText={partialText}
            onChangeText={(txt, p) => {
              setPartialText(txt);
              setPartialPaise(p);
            }}
          />
        ) : null}

        {payMode !== 'credit' ? (
          <View style={styles.chipWrap}>
            {PAID_METHODS.map((m) => (
              <Pressable
                key={m}
                testID={`sale-method-${m}`}
                onPress={() => setMethod(m)}
                style={[styles.chip, method === m && styles.chipActive]}
              >
                <MonoText variant="caption" tone={method === m ? 'inverse' : 'primary'}>
                  {t.paymentMethods[m]}
                </MonoText>
              </Pressable>
            ))}
          </View>
        ) : null}

        <TextInputField label={t.common.notesOptional} value={notes} onChangeText={setNotes} />

        <View style={styles.divider} />
        <View style={styles.rowBetween}>
          <MonoText variant="body" tone="secondary">
            {t.salesForm.totalAmount}
          </MonoText>
          <MonoText variant="title" tabular testID="sale-form-total">
            {totals ? formatPaiseToInr(totals.totalAmountPaise) : '—'}
          </MonoText>
        </View>
        <View style={styles.rowBetween}>
          <MonoText variant="body" tone="secondary">
            {t.salesForm.outstandingAmount}
          </MonoText>
          <MonoText variant="heading" tabular testID="sale-form-outstanding">
            {totals ? formatPaiseToInr(totals.outstandingAmountPaise) : '—'}
          </MonoText>
        </View>
      </Card>

      {errorMsg ? <MonoText variant="caption">{errorMsg}</MonoText> : null}

      <MonoButton
        testID="save-sale-btn"
        label={t.salesForm.saveSale}
        loading={saving}
        onPress={() => void handleSave()}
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
  spacer: { width: 48 },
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
  divider: {
    height: 1,
    backgroundColor: colors.border,
  },
  rowBetween: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
});
