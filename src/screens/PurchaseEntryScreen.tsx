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
import { formatPaiseToInr, getTodayIstDate, platesAndEggsToTotal } from '@/domain';
import { useI18n } from '@/i18n';
import {
  createPurchase,
  getTraderBalances,
  type PaidPaymentMethod,
  type TraderBalanceRow,
} from '@/repositories';
import { useSync } from '@/sync';
import { colors, radii, spacing } from '@/theme';

export interface PurchaseEntryScreenProps {
  readonly preselectedTraderId?: string;
  readonly onDone: () => void;
  readonly onCancel: () => void;
}

const PAID_METHODS: readonly PaidPaymentMethod[] = ['cash', 'upi', 'bank_transfer', 'cheque'];

function parseNonNegInt(text: string): number {
  if (!text) return 0;
  const parsed = Number.parseInt(text, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

export function PurchaseEntryScreen({
  preselectedTraderId,
  onDone,
  onCancel,
}: PurchaseEntryScreenProps) {
  const { t } = useI18n();
  const { db, actor, bumpDataVersion } = useApp();
  const { syncNow } = useSync();

  const [traders, setTraders] = useState<TraderBalanceRow[]>([]);
  const [traderId, setTraderId] = useState<string>(preselectedTraderId ?? '');
  const [platesText, setPlatesText] = useState('10');
  const [looseEggsText, setLooseEggsText] = useState('0');
  const [totalText, setTotalText] = useState('');
  const [totalPaise, setTotalPaise] = useState<number | null>(null);
  const [paidText, setPaidText] = useState('0');
  const [paidPaise, setPaidPaise] = useState<number | null>(0);
  const [method, setMethod] = useState<PaidPaymentMethod>('upi');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!db || !actor) return;
    let active = true;
    void getTraderBalances(db, actor.businessId).then((res) => {
      if (!active) return;
      setTraders(res.rows);
      if (!traderId && res.rows[0]) {
        setTraderId(res.rows[0].trader_id);
      }
    });
    return () => {
      active = false;
    };
  }, [db, actor, traderId]);

  const totalEggs = useMemo(
    () => platesAndEggsToTotal(parseNonNegInt(platesText), parseNonNegInt(looseEggsText)),
    [platesText, looseEggsText],
  );

  const clampedPaidPaise = useMemo(() => {
    if (!totalPaise || totalPaise <= 0) return 0;
    return Math.min(Math.max(paidPaise ?? 0, 0), totalPaise);
  }, [totalPaise, paidPaise]);

  const outstandingPaise = totalPaise ? Math.max(totalPaise - clampedPaidPaise, 0) : 0;
  const impliedRatePaise = totalPaise && totalEggs > 0 ? Math.round(totalPaise / totalEggs) : null;

  const handleSave = async () => {
    if (!db || !actor) return;
    setErrorMsg(null);
    if (!traderId) {
      setErrorMsg(t.purchaseForm.selectTrader);
      return;
    }
    if (totalEggs <= 0 || !totalPaise || totalPaise <= 0) {
      setErrorMsg(t.common.required);
      return;
    }

    setSaving(true);
    try {
      await createPurchase(db, actor, {
        traderId,
        plates: parseNonNegInt(platesText),
        looseEggs: parseNonNegInt(looseEggsText),
        totalAmountPaise: totalPaise,
        paymentMadePaise: clampedPaidPaise,
        paymentMethod: clampedPaidPaise === 0 ? 'none' : method,
        purchaseDate: getTodayIstDate(),
        notes,
      });
      bumpDataVersion();
      void syncNow();
      onDone();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save purchase');
    } finally {
      setSaving(false);
    }
  };

  return (
    <ScreenContainer>
      <View style={styles.topBar}>
        <MonoButton label={`← ${t.common.cancel}`} variant="ghost" onPress={onCancel} />
        <MonoText variant="title">{t.purchaseForm.title}</MonoText>
        <View style={styles.spacer} />
      </View>

      <Card>
        <MonoText variant="caption" tone="secondary">
          {t.purchaseForm.selectTrader}
        </MonoText>
        <View style={styles.chipWrap}>
          {traders.map((tr) => (
            <Pressable
              key={tr.trader_id}
              testID={`purchase-select-trader-${tr.trader_id}`}
              onPress={() => setTraderId(tr.trader_id)}
              style={[styles.chip, traderId === tr.trader_id && styles.chipActive]}
            >
              <MonoText variant="caption" tone={traderId === tr.trader_id ? 'inverse' : 'primary'}>
                {tr.name}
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
          testID="purchase-total-amount-input"
          label={t.purchaseForm.totalAmount}
          valueText={totalText}
          onChangeText={(txt, p) => {
            setTotalText(txt);
            setTotalPaise(p);
          }}
          hintText={
            impliedRatePaise
              ? `${t.purchaseForm.impliedRate}: ${formatPaiseToInr(impliedRatePaise)}`
              : undefined
          }
        />

        <CurrencyInput
          testID="purchase-paid-amount-input"
          label={t.purchaseForm.paymentMade}
          valueText={paidText}
          onChangeText={(txt, p) => {
            setPaidText(txt);
            setPaidPaise(p);
          }}
        />

        {clampedPaidPaise > 0 ? (
          <View style={styles.chipWrap}>
            {PAID_METHODS.map((m) => (
              <Pressable
                key={m}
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
            {t.purchaseForm.outstandingPayable}
          </MonoText>
          <MonoText variant="title" tabular testID="purchase-form-outstanding">
            {formatPaiseToInr(outstandingPaise)}
          </MonoText>
        </View>
      </Card>

      {errorMsg ? <MonoText variant="caption">{errorMsg}</MonoText> : null}

      <MonoButton
        testID="save-purchase-btn"
        label={t.purchaseForm.savePurchase}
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
