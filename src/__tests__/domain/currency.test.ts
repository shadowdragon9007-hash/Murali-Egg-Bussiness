import {
  computeAccountBalance,
  computeSaleTotals,
  formatPaiseToInr,
  parseRupeesInputToPaise,
  previewAccountPaymentSplit,
} from '@/domain';

describe('currency & Option 2 balance domain math', () => {
  test('parses decimal rupees to exact integer paise without float drift', () => {
    expect(parseRupeesInputToPaise('19.99')).toBe(1999);
    expect(parseRupeesInputToPaise('5.4')).toBe(540);
    expect(parseRupeesInputToPaise('₹1,25,000.50')).toBe(12500050);
    expect(parseRupeesInputToPaise('.75')).toBe(75);
    expect(parseRupeesInputToPaise('0')).toBe(0);
    expect(parseRupeesInputToPaise('')).toBeNull();
    expect(parseRupeesInputToPaise('5.456')).toBeNull();
    expect(parseRupeesInputToPaise('-100')).toBeNull();
    expect(parseRupeesInputToPaise('-100.25', { allowNegative: true })).toBe(-10025);
  });

  test('formats paise with Indian digit grouping', () => {
    expect(formatPaiseToInr(0)).toBe('₹0.00');
    expect(formatPaiseToInr(545)).toBe('₹5.45');
    expect(formatPaiseToInr(12345675)).toBe('₹1,23,456.75');
    expect(formatPaiseToInr(-50000, { trimZeroPaise: true })).toBe('-₹500');
  });

  test('computes exact sale totals and payment statuses', () => {
    expect(computeSaleTotals(300, 540, 162000)).toEqual({
      totalAmountPaise: 162000,
      paymentReceivedPaise: 162000,
      outstandingAmountPaise: 0,
      paymentStatus: 'PAID',
    });

    expect(computeSaleTotals(75, 550, 20000)).toEqual({
      totalAmountPaise: 41250,
      paymentReceivedPaise: 20000,
      outstandingAmountPaise: 21250,
      paymentStatus: 'PARTIAL',
    });

    expect(computeSaleTotals(30, 600, 0)).toEqual({
      totalAmountPaise: 18000,
      paymentReceivedPaise: 0,
      outstandingAmountPaise: 18000,
      paymentStatus: 'CREDIT',
    });

    expect(() => computeSaleTotals(30, 600, 18001)).toThrow();
  });

  test('computes Option 2 account balance with positive pending, zero settled, and negative advance credit', () => {
    // Customer owes opening ₹5,000 + ₹3,000 credit sales - ₹2,000 later payment = ₹6,000 pending
    expect(computeAccountBalance(500000, 300000, 200000)).toEqual({
      netBalancePaise: 600000,
      pendingAmountPaise: 600000,
      advanceAmountPaise: 0,
    });

    // Customer starts with -₹1,000 advance credit and buys ₹1,000 on credit -> settled
    expect(computeAccountBalance(-100000, 100000, 0)).toEqual({
      netBalancePaise: 0,
      pendingAmountPaise: 0,
      advanceAmountPaise: 0,
    });

    // Customer overpays ₹4,850 pending with ₹5,000 -> ₹0 pending, ₹150 explicit advance credit
    expect(computeAccountBalance(0, 485000, 500000)).toEqual({
      netBalancePaise: -15000,
      pendingAmountPaise: 0,
      advanceAmountPaise: 15000,
    });
  });

  test('previews provisional overpayment split accurately', () => {
    expect(previewAccountPaymentSplit(485000, 500000)).toEqual({
      appliedToPendingPaise: 485000,
      excessAdvancePaise: 15000,
      projectedNetBalancePaise: -15000,
      projectedPendingPaise: 0,
      projectedAdvancePaise: 15000,
    });
  });
});
