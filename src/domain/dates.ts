import { IST_OFFSET_MINUTES } from './constants';

const IST_OFFSET_MS = IST_OFFSET_MINUTES * 60 * 1000;

/**
 * Converts a UTC Date (or ISO string) into an IST (Asia/Kolkata) calendar date string `YYYY-MM-DD`.
 * Never uses the device's local timezone so daily reports never shift at UTC midnight.
 */
export function toIstDateString(input: Date | string): string {
  const date = typeof input === 'string' ? new Date(input) : input;
  const ms = date.getTime();
  if (Number.isNaN(ms)) {
    throw new Error(`Invalid date input: ${String(input)}`);
  }

  const shifted = new Date(ms + IST_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Returns today's calendar date in Asia/Kolkata (`YYYY-MM-DD`).
 */
export function getTodayIstDate(now: Date = new Date()): string {
  return toIstDateString(now);
}

/**
 * Returns exact UTC start and end ISO timestamps covering an IST calendar day (`YYYY-MM-DD`).
 */
export function getIstDayBoundsUtc(istDate: string): {
  readonly startUtcIso: string;
  readonly endUtcIso: string;
} {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(istDate);
  if (!match) {
    throw new Error(`Expected YYYY-MM-DD date string, received: ${istDate}`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date: ${istDate}`);
  }

  const startUtcMs = Date.UTC(year, month - 1, day, 0, 0, 0, 0) - IST_OFFSET_MS;
  const endUtcMs = Date.UTC(year, month - 1, day, 23, 59, 59, 999) - IST_OFFSET_MS;

  return {
    startUtcIso: new Date(startUtcMs).toISOString(),
    endUtcIso: new Date(endUtcMs).toISOString(),
  };
}

/**
 * Formats an IST `YYYY-MM-DD` string into `DD MMM YYYY` (English) or `DD-MM-YYYY` (Tamil/numeric).
 */
export function formatIstDisplayDate(istDate: string, locale: 'en' | 'ta' = 'en'): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(istDate);
  if (!match) {
    throw new Error(`Expected YYYY-MM-DD date string, received: ${istDate}`);
  }
  const [, year, monthStr, day] = match;
  if (locale === 'ta') {
    return `${day}-${monthStr}-${year}`;
  }
  const months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];
  const monthName = months[Number(monthStr) - 1] ?? monthStr;
  return `${day} ${monthName} ${year}`;
}

/**
 * Shifts an IST `YYYY-MM-DD` calendar date by `deltaDays` without device-timezone drift.
 */
export function shiftIstDate(istDate: string, deltaDays: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(istDate);
  if (!match) {
    throw new Error(`Expected YYYY-MM-DD date string, received: ${istDate}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day + deltaDays));
  const y = utc.getUTCFullYear();
  const m = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const d = String(utc.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
