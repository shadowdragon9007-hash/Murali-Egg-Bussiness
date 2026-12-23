import {
  EGGS_PER_PLATE,
  formatEggQuantity,
  normalizePlatesAndEggs,
  platesAndEggsToTotal,
  totalEggsToPlatesAndEggs,
} from '@/domain';

describe('egg quantity domain math (1 plate = 30 eggs)', () => {
  test('invariant constant is strictly 30 eggs per plate', () => {
    expect(EGGS_PER_PLATE).toBe(30);
  });

  test('converts plates and loose eggs accurately', () => {
    expect(platesAndEggsToTotal(0, 0)).toBe(0);
    expect(platesAndEggsToTotal(1, 0)).toBe(30);
    expect(platesAndEggsToTotal(0, 15)).toBe(15);
    expect(platesAndEggsToTotal(12, 17)).toBe(377);
    expect(platesAndEggsToTotal(2, 45)).toBe(105);
  });

  test('normalizes overflow loose eggs into canonical plates and < 30 remainder', () => {
    expect(normalizePlatesAndEggs(2, 45)).toEqual({
      plates: 3,
      looseEggs: 15,
      totalEggs: 105,
      isNegative: false,
    });
  });

  test('decomposes positive, zero, and negative stock cleanly', () => {
    expect(totalEggsToPlatesAndEggs(0)).toEqual({
      plates: 0,
      looseEggs: 0,
      totalEggs: 0,
      isNegative: false,
    });

    expect(totalEggsToPlatesAndEggs(65)).toEqual({
      plates: 2,
      looseEggs: 5,
      totalEggs: 65,
      isNegative: false,
    });

    expect(totalEggsToPlatesAndEggs(-45)).toEqual({
      plates: 1,
      looseEggs: 15,
      totalEggs: -45,
      isNegative: true,
    });
  });

  test('rejects negative or non-integer inputs', () => {
    expect(() => platesAndEggsToTotal(-1, 0)).toThrow();
    expect(() => platesAndEggsToTotal(0, -1)).toThrow();
    expect(() => platesAndEggsToTotal(1.5, 0)).toThrow();
    expect(() => platesAndEggsToTotal(1, 0.2)).toThrow();
    expect(() => totalEggsToPlatesAndEggs(10.5)).toThrow();
  });

  test('formats English and Tamil egg strings clearly', () => {
    expect(formatEggQuantity(30, 'en')).toBe('1 Plate');
    expect(formatEggQuantity(75, 'en', { includeTotalEggs: true })).toBe(
      '2 Plates 15 Eggs (75 eggs)',
    );
    expect(formatEggQuantity(12, 'ta')).toBe('12 முட்டைகள்');
    expect(formatEggQuantity(-35, 'en')).toBe('-1 Plate 5 Eggs');
  });
});
