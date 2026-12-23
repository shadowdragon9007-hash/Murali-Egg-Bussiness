import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import {
  Card,
  CurrencyInput,
  MonoButton,
  MonoText,
  ScreenContainer,
  StatusPill,
  TextInputField,
} from '@/components';
import { useApp } from '@/context/AppContext';
import { formatPaiseToInr, getTodayIstDate } from '@/domain';
import { useI18n } from '@/i18n';
import {
  createCustomerPayment,
  createTraderPayment,
  getCustomerBalances,
  getTraderBalances,
  previewCustomerPaymentProvisional,
  previewTraderPaymentProvisional,
  type PaidPaymentMethod,
  type ProvisionalPaymentPreview,
} from '@/repositories';
import { useSync } from '@/sync';
import { colors, radii, spacing } from '@/theme';

export interface PaymentEntryScreenProps {
  readonly mode: 'customer' | 'trader';
  readonly preselectedPartyId?: string;
  readonly onDone: () => void;
  readonly onCancel: () => void;
}

const PAID_METHODS: readonly PaidPaymentMethod[] = ['cash', 'upi', 'bank_transfer', 'cheque'];

export function PaymentEntryScreen({
  mode,
  preselectedPartyId,
  onDone,
  onCancel,
}: PaymentEntryScreenProps) {
  const { t } = useI18n();
  const { db, actor, bumpDataVersion } = useApp();
  const { syncNow } = useSync();

  const [parties, setParties] = useState<
    { readonly id: string; readonly name: string; readonly netBalancePaise: number }[]
  >([]);
  const [partyId, setPartyId] = useState(preselectedPartyId ?? '');
  const [amountText, setAmountText] = useState('');
  const [amountPaise, setAmountPaise] = useState<number | null>(null);
  const [method, setMethod] = useState<PaidPaymentMethod>('cash');
  const [referenceNo, setReferenceNo] = useState('');
  const [notes, setNotes] = useState('');
  const [preview, setPreview] = useState<ProvisionalPaymentPreview | null>(null);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!db || !actor) return;
    let active = true;
    if (mode === 'customer') {
      void getCustomerBalances(db, actor.businessId).then((res) => {
        if (!active) return;
        const mapped = res.rows.map((r) => ({
          id: r.customer_id,
          name: r.name,
          netBalancePaise: r.net_balance_paise,
        }));
        setParties(mapped);
        if (!partyId && mapped[0]) setPartyId(mapped[0].id);
      });
    } else {
      void getTraderBalances(db, actor.businessId).then((res) => {
        if (!active) return;
        const mapped = res.rows.map((r) => ({
          id: r.trader_id,
          name: r.name,
          netBalancePaise: r.net_balance_paise,
        }));
        setParties(mapped);
        if (!partyId && mapped[0]) setPartyId(mapped[0].id);
      });
    }
    return () => {
      active = false;
    };
  }, [db, actor, mode, partyId]);

  useEffect(() => {
    if (!db || !actor || !partyId || !amountPaise || amountPaise <= 0) {
      return;
    }
    let active = true;
    const fn =
      mode === 'customer' ? previewCustomerPaymentProvisional : previewTraderPaymentProvisional;
    void fn(db, actor.businessId, partyId, amountPaise).then((res) => {
      if (active) setPreview(res);
    });
    return () => {
      active = false;
    };
  }, [db, actor, mode, partyId, amountPaise]);

  const selectedParty = parties.find((p) => p.id === partyId);

  const handleSave = async () => {
    if (!db || !actor) return;
    setErrorMsg(null);
    if (!partyId || !amountPaise || amountPaise <= 0) {
      setErrorMsg(t.common.required);
      return;
    }

    setSaving(true);
    try {
      if (mode === 'customer') {
        await createCustomerPayment(db, actor, {
          customerId: partyId,
          amountPaise,
          paymentMethod: method,
          paymentDate: getTodayIstDate(),
          referenceNo,
          notes,
        });
      } else {
        await createTraderPayment(db, actor, {
          traderId: partyId,
          amountPaise,
          paymentMethod: method,
          paymentDate: getTodayIstDate(),
          referenceNo,
          notes,
        });
      }
      bumpDataVersion();
      void syncNow();
      onDone();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save payment');
    } finally {
      setSaving(false);
    }
  };

  return (
    <ScreenContainer>
      <View style={styles.topBar}>
        <MonoButton label={`← ${t.common.cancel}`} variant="ghost" onPress={onCancel} />
        <MonoText variant="title">
          {mode === 'customer' ? t.paymentForm.customerTitle : t.paymentForm.traderTitle}
        </MonoText>
        <View style={styles.spacer} />
      </View>

      <Card>
        <MonoText variant="caption" tone="secondary">
          {mode === 'customer' ? t.salesForm.selectCustomer : t.purchaseForm.selectTrader}
        </MonoText>
        <View style={styles.chipWrap}>
          {parties.map((p) => (
            <Pressable
              key={p.id}
              testID={`payment-select-party-${p.id}`}
              onPress={() => setPartyId(p.id)}
              style={[styles.chip, partyId === p.id && styles.chipActive]}
            >
              <MonoText variant="caption" tone={partyId === p.id ? 'inverse' : 'primary'}>
                {p.name}
              </MonoText>
            </Pressable>
          ))}
        </View>

        {selectedParty ? (
          <View style={styles.rowBetween}>
            <MonoText variant="caption" tone="secondary">
              {t.paymentForm.currentBalance}
            </MonoText>
            <MonoText variant="heading" tabular>
              {formatPaiseToInr(selectedParty.netBalancePaise)}
            </MonoText>
          </View>
        ) : null}
      </Card>

      <Card>
        <CurrencyInput
          testID="payment-amount-input"
          label={t.paymentForm.amountLabel}
          valueText={amountText}
          onChangeText={(txt, p) => {
            setAmountText(txt);
            setAmountPaise(p);
          }}
        />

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

        <TextInputField
          label={t.paymentForm.referenceOptional}
          value={referenceNo}
          onChangeText={setReferenceNo}
        />
        <TextInputField label={t.common.notesOptional} value={notes} onChangeText={setNotes} />
      </Card>

      {preview && amountPaise && amountPaise > 0 ? (
        <Card variant="subtle">
          <View style={styles.rowBetween}>
            <MonoText variant="caption" tone="secondary">
              {t.paymentForm.provisionalPreviewTitle}
            </MonoText>
            <StatusPill label={t.common.provisionalBadge} variant="outlined" />
          </View>
          <View style={styles.rowBetween}>
            <MonoText variant="body">{t.paymentForm.appliedToPending}</MonoText>
            <MonoText variant="heading" tabular testID="payment-preview-applied">
              {formatPaiseToInr(preview.appliedToPendingPaise)}
            </MonoText>
          </View>
          <View style={styles.rowBetween}>
            <MonoText variant="body">{t.paymentForm.recordedAsAdvance}</MonoText>
            <MonoText variant="heading" tabular testID="payment-preview-advance">
              {formatPaiseToInr(preview.excessAdvancePaise)}
            </MonoText>
          </View>
          <MonoText variant="micro" tone="muted">
            {t.common.provisionalOfflineNote}
          </MonoText>
        </Card>
      ) : null}

      {errorMsg ? <MonoText variant="caption">{errorMsg}</MonoText> : null}

      <MonoButton
        testID="save-payment-btn"
        label={t.paymentForm.savePayment}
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
  rowBetween: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: spacing.sm,
  },
});
