import { en, ta } from '@/i18n';

function flattenKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      keys.push(...flattenKeys(value as Record<string, unknown>, fullKey));
    } else {
      keys.push(fullKey);
    }
  }
  return keys.sort();
}

function getLeafValues(obj: Record<string, unknown>): string[] {
  const values: string[] = [];
  for (const value of Object.values(obj)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      values.push(...getLeafValues(value as Record<string, unknown>));
    } else if (typeof value === 'string') {
      values.push(value);
    }
  }
  return values;
}

describe('bilingual English & Tamil i18n parity', () => {
  test('English and Tamil dictionaries have identical keys', () => {
    const enKeys = flattenKeys(en as unknown as Record<string, unknown>);
    const taKeys = flattenKeys(ta as unknown as Record<string, unknown>);
    expect(taKeys).toEqual(enKeys);
  });

  test('no translation leaf string is empty', () => {
    for (const val of getLeafValues(en as unknown as Record<string, unknown>)) {
      expect(val.trim().length).toBeGreaterThan(0);
    }
    for (const val of getLeafValues(ta as unknown as Record<string, unknown>)) {
      expect(val.trim().length).toBeGreaterThan(0);
    }
  });
});
