/** System-wide invariant: one plate contains exactly 30 eggs (BR-01). */
export const EGGS_PER_PLATE = 30 as const;

/** Canonical currency code. All monetary values are stored in integer paise (1 INR = 100 paise). */
export const CURRENCY_CODE = 'INR' as const;
export const PAISE_PER_RUPEE = 100 as const;

/** Canonical business calendar timezone for Tamil Nadu operations. */
export const IST_TIMEZONE = 'Asia/Kolkata' as const;
export const IST_OFFSET_MINUTES = 330 as const; // UTC+05:30
