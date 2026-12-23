import { EGGS_PER_PLATE } from './constants';

export interface PlateEggBreakdown {
  readonly plates: number;
  readonly looseEggs: number;
  readonly totalEggs: number;
  readonly isNegative: boolean;
}

function assertSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${label} must be a safe integer, received ${value}`);
  }
}

/**
 * Converts plates and loose eggs into total individual eggs using the invariant 1 plate = 30 eggs.
 * Rejects negative or non-integer inputs.
 */
export function platesAndEggsToTotal(plates: number, looseEggs: number): number {
  assertSafeInteger(plates, 'plates');
  assertSafeInteger(looseEggs, 'looseEggs');

  if (plates < 0) {
    throw new Error('plates cannot be negative');
  }
  if (looseEggs < 0) {
    throw new Error('looseEggs cannot be negative');
  }

  const total = plates * EGGS_PER_PLATE + looseEggs;
  assertSafeInteger(total, 'totalEggs');
  return total;
}

/**
 * Normalizes non-negative plates and loose eggs so looseEggs is strictly in [0, 29].
 */
export function normalizePlatesAndEggs(plates: number, looseEggs: number): PlateEggBreakdown {
  const totalEggs = platesAndEggsToTotal(plates, looseEggs);
  return totalEggsToPlatesAndEggs(totalEggs);
}

/**
 * Decomposes any signed integer egg count (including negative offline stock balances)
 * into non-negative plates/looseEggs magnitudes plus an isNegative flag.
 */
export function totalEggsToPlatesAndEggs(totalEggs: number): PlateEggBreakdown {
  assertSafeInteger(totalEggs, 'totalEggs');

  const isNegative = totalEggs < 0;
  const absEggs = Math.abs(totalEggs);
  const plates = Math.floor(absEggs / EGGS_PER_PLATE);
  const looseEggs = absEggs % EGGS_PER_PLATE;

  return {
    plates,
    looseEggs,
    totalEggs,
    isNegative,
  };
}

/**
 * Formats an integer egg count cleanly for English or Tamil UI and reports.
 */
export function formatEggQuantity(
  totalEggs: number,
  locale: 'en' | 'ta' = 'en',
  options?: { includeTotalEggs?: boolean },
): string {
  const { plates, looseEggs, isNegative } = totalEggsToPlatesAndEggs(totalEggs);
  const sign = isNegative ? '-' : '';

  const plateUnit =
    locale === 'ta' ? (plates === 1 ? 'தட்டு' : 'தட்டுகள்') : plates === 1 ? 'Plate' : 'Plates';
  const eggUnit =
    locale === 'ta' ? (looseEggs === 1 ? 'முட்டை' : 'முட்டைகள்') : looseEggs === 1 ? 'Egg' : 'Eggs';
  const totalUnit =
    locale === 'ta'
      ? Math.abs(totalEggs) === 1
        ? 'முட்டை'
        : 'முட்டைகள்'
      : Math.abs(totalEggs) === 1
        ? 'egg'
        : 'eggs';

  let main: string;
  if (plates > 0 && looseEggs > 0) {
    main = `${sign}${plates} ${plateUnit} ${looseEggs} ${eggUnit}`;
  } else if (plates > 0) {
    main = `${sign}${plates} ${plateUnit}`;
  } else {
    main = `${sign}${looseEggs} ${eggUnit}`;
  }

  if (options?.includeTotalEggs) {
    return `${main} (${totalEggs} ${totalUnit})`;
  }
  return main;
}
