import { formatIstDisplayDate, getIstDayBoundsUtc, toIstDateString } from '@/domain';

describe('Asia/Kolkata (IST) business date utilities', () => {
  test('maps UTC timestamps cleanly to IST calendar dates around midnight boundaries', () => {
    // 18:29:59 UTC = 23:59:59 IST same day
    expect(toIstDateString('2026-12-23T18:29:59.000Z')).toBe('2026-12-23');
    // 18:30:00 UTC = 00:00:00 IST next day
    expect(toIstDateString('2026-12-23T18:30:00.000Z')).toBe('2026-12-24');
  });

  test('computes exact UTC bounds for an IST calendar day', () => {
    expect(getIstDayBoundsUtc('2026-12-24')).toEqual({
      startUtcIso: '2026-12-23T18:30:00.000Z',
      endUtcIso: '2026-12-24T18:29:59.999Z',
    });
  });

  test('rejects invalid calendar dates such as Feb 30', () => {
    expect(() => getIstDayBoundsUtc('2026-02-30')).toThrow();
    expect(() => getIstDayBoundsUtc('24-12-2026')).toThrow();
  });

  test('formats display dates for English and Tamil', () => {
    expect(formatIstDisplayDate('2026-12-23', 'en')).toBe('23 Dec 2026');
    expect(formatIstDisplayDate('2026-12-23', 'ta')).toBe('23-12-2026');
  });
});
