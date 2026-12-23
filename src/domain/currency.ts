import { PAISE_PER_RUPEE } from './constants';

export type SalePaymentStatus = 'PAID' | 'PARTIAL' | 'CREDIT';
export type CustomerBalanceStatus = 'PENDING' | 'SETTLED' | 'ADVANCE_CREDIT';
export type TraderBalanceStatus = 'PAYABLE' | 'SETTLED' | 'ADVANCE_PAID';

export interface SaleFinancialTotals {
  readonly totalAmountPaise: number;
  readonly paymentReceivedPaise: number;
  readonly outstandingAmountPaise: number;
  readonly paymentStatus: SalePaymentStatus;
}

export interface AccountBalanceResult {
  readonly netBalancePaise: number;
  readonly pendingAmountPaise: number;
  readonly advanceAmountPaise: number;
}

export interface PaymentPreviewSplit {
  readonly appliedToPendingPaise: number;
  readonly excessAdvancePaise: number;
  readonly projectedNetBalancePaise: number;
  readonly projectedPendingPaise: number;
  readonly projectedAdvancePaise: number;
}

function assertSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${label} must be a safe integer, received ${value}`);
  }
}

/**
 * Parses a decimal Rupee string (e.g. "5.45", "1,250.5", "-500") into exact integer paise
 * without floating-point arithmetic. Rejects > 2 decimal places or malformed text.
 */
export function parseRupeesInputToPaise(
  rawInput: string,
  options?: { allowNegative?: boolean },
): number | null {
  const cleaned = rawInput.replace(/,/g, '').replace(/₹/g, '').trim();
  if (cleaned.length === 0) {
    return null;
  }

  const match = /^(-)?(\d+)(?:\.(\d{0,2}))?$|^(-)?\.(\d{1,2})$/.exec(cleaned);
  if (!match) {
    return null;
  }

  const isNegative = Boolean(match[1] || match[4]);
  if (isNegative && !options?.allowNegative) {
    return null;
  }

  const wholePart = match[2] ?? '0';
  const fracPart = (match[3] ?? match[5] ?? '').padEnd(2, '0');

  const paiseBigInt = BigInt(wholePart) * BigInt(PAISE_PER_RUPEE) + BigInt(fracPart);
  const signedBigInt = isNegative ? -paiseBigInt : paiseBigInt;
  const asNumber = Number(signedBigInt);

  if (!Number.isSafeInteger(asNumber)) {
    return null;
  }
  return asNumber;
}

/**
 * Formats an integer amount in paise as an Indian-grouped Rupee string (e.g. "₹1,23,456.50").
 * Pure string integer grouping avoids Hermes/Android Intl.NumberFormat inconsistencies.
 */
export function formatPaiseToInr(
  paise: number,
  options?: { showSymbol?: boolean; trimZeroPaise?: boolean },
): string {
  assertSafeInteger(paise, 'paise');

  const showSymbol = options?.showSymbol ?? true;
  const trimZeroPaise = options?.trimZeroPaise ?? false;

  const isNegative = paise < 0;
  const absPaise = Math.abs(paise);
  const rupees = Math.floor(absPaise / PAISE_PER_RUPEE);
  const remPaise = absPaise % PAISE_PER_RUPEE;

  const groupedRupees = formatIndianIntegerGrouping(rupees);
  const paiseSuffix =
    trimZeroPaise && remPaise === 0 ? '' : `.${String(remPaise).padStart(2, '0')}`;
  const prefix = `${isNegative ? '-' : ''}${showSymbol ? '₹' : ''}`;

  return `${prefix}${groupedRupees}${paiseSuffix}`;
}

function formatIndianIntegerGrouping(value: number): string {
  const str = String(value);
  if (str.length <= 3) {
    return str;
  }
  const lastThree = str.slice(-3);
  const rest = str.slice(0, -3);
  const groupedRest = rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return `${groupedRest},${lastThree}`;
}

/**
 * Computes exact sale totals in integer paise (BR-03, BR-05).
 */
export function computeSaleTotals(
  totalEggs: number,
  unitPricePaise: number,
  paymentReceivedPaise: number,
): SaleFinancialTotals {
  assertSafeInteger(totalEggs, 'totalEggs');
  assertSafeInteger(unitPricePaise, 'unitPricePaise');
  assertSafeInteger(paymentReceivedPaise, 'paymentReceivedPaise');

  if (totalEggs <= 0) {
    throw new Error('totalEggs must be greater than 0');
  }
  if (unitPricePaise <= 0) {
    throw new Error('unitPricePaise must be greater than 0');
  }

  const totalAmountPaise = totalEggs * unitPricePaise;
  assertSafeInteger(totalAmountPaise, 'totalAmountPaise');

  if (paymentReceivedPaise < 0 || paymentReceivedPaise > totalAmountPaise) {
    throw new Error('paymentReceivedPaise must be between 0 and totalAmountPaise');
  }

  const outstandingAmountPaise = totalAmountPaise - paymentReceivedPaise;
  let paymentStatus: SalePaymentStatus = 'PARTIAL';
  if (paymentReceivedPaise === totalAmountPaise) {
    paymentStatus = 'PAID';
  } else if (paymentReceivedPaise === 0) {
    paymentStatus = 'CREDIT';
  }

  return {
    totalAmountPaise,
    paymentReceivedPaise,
    outstandingAmountPaise,
    paymentStatus,
  };
}

/**
 * Option 2 account-level balance calculation:
 *   netBalance = openingBalance + totalDocumentsOutstanding - totalSubsequentPayments
 * Positive net = pending receivable (customer) or pending payable (trader).
 * Negative net = advance credit (customer) or advance paid (trader).
 */
export function computeAccountBalance(
  openingBalancePaise: number,
  totalDocumentsOutstandingPaise: number,
  totalSubsequentPaymentsPaise: number,
): AccountBalanceResult {
  assertSafeInteger(openingBalancePaise, 'openingBalancePaise');
  assertSafeInteger(totalDocumentsOutstandingPaise, 'totalDocumentsOutstandingPaise');
  assertSafeInteger(totalSubsequentPaymentsPaise, 'totalSubsequentPaymentsPaise');

  if (totalDocumentsOutstandingPaise < 0) {
    throw new Error('totalDocumentsOutstandingPaise cannot be negative');
  }
  if (totalSubsequentPaymentsPaise < 0) {
    throw new Error('totalSubsequentPaymentsPaise cannot be negative');
  }

  const netBalancePaise =
    openingBalancePaise + totalDocumentsOutstandingPaise - totalSubsequentPaymentsPaise;
  assertSafeInteger(netBalancePaise, 'netBalancePaise');

  return {
    netBalancePaise,
    pendingAmountPaise: Math.max(netBalancePaise, 0),
    advanceAmountPaise: Math.max(-netBalancePaise, 0),
  };
}

/**
 * Computes a provisional offline preview of how an account-level payment reduces pending balance
 * and converts any overpayment into explicit advance credit / advance paid.
 */
export function previewAccountPaymentSplit(
  currentNetBalancePaise: number,
  paymentAmountPaise: number,
): PaymentPreviewSplit {
  assertSafeInteger(currentNetBalancePaise, 'currentNetBalancePaise');
  assertSafeInteger(paymentAmountPaise, 'paymentAmountPaise');

  if (paymentAmountPaise <= 0) {
    throw new Error('paymentAmountPaise must be greater than 0');
  }

  const currentPending = Math.max(currentNetBalancePaise, 0);
  const appliedToPendingPaise = Math.min(currentPending, paymentAmountPaise);
  const excessAdvancePaise = paymentAmountPaise - appliedToPendingPaise;
  const projectedNetBalancePaise = currentNetBalancePaise - paymentAmountPaise;

  return {
    appliedToPendingPaise,
    excessAdvancePaise,
    projectedNetBalancePaise,
    projectedPendingPaise: Math.max(projectedNetBalancePaise, 0),
    projectedAdvancePaise: Math.max(-projectedNetBalancePaise, 0),
  };
}
