export const MIN_REDEMPTION_INR = 10;
// Matches PostgreSQL NUMERIC(10, 2) column capacity on payout_transactions.amount_inr
// and support_tickets.expected_payout; user maximum is strictly constrained by their
// actual available wallet balance.
const DB_MAX_NUMERIC_10_2_INR = 99_999_999.99;

export type RedemptionAmountValidationResult =
  | {
      valid: true;
      amountPaise: number;
      normalizedInr: number;
    }
  | {
      valid: false;
      error: string;
    };

/**
 * Validates player redemption amount in INR and normalizes to exact integer paise
 * so wallet locks, payout records, support tickets, and responses stay identical.
 */
export function validateRedemptionAmountInr(amountInr: unknown): RedemptionAmountValidationResult {
  if (typeof amountInr !== 'number' || !Number.isFinite(amountInr)) {
    return { valid: false, error: 'Please enter a valid redemption amount.' };
  }

  if (amountInr < MIN_REDEMPTION_INR) {
    return { valid: false, error: `Minimum redemption amount is ₹${MIN_REDEMPTION_INR}.` };
  }

  const decimalStr = amountInr.toString();
  if (!/^\d+(?:\.\d{1,2})?$/.test(decimalStr)) {
    return {
      valid: false,
      error: 'Redemption amount cannot have more than 2 decimal places.',
    };
  }

  if (amountInr > DB_MAX_NUMERIC_10_2_INR) {
    return {
      valid: false,
      error: 'Redemption amount exceeds supported database numeric precision.',
    };
  }

  const roundedPaise = Math.round(amountInr * 100);
  if (!Number.isSafeInteger(roundedPaise) || roundedPaise <= 0) {
    return { valid: false, error: 'Please enter a valid redemption amount.' };
  }

  return {
    valid: true,
    amountPaise: roundedPaise,
    normalizedInr: roundedPaise / 100,
  };
}
