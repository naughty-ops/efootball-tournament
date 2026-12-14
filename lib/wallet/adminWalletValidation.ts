export type RedemptionApprovalStatus = 'PENDING' | 'APPROVED' | 'REJECTED';
export type RedemptionPaymentStatus = 'UNPAID' | 'PROCESSING' | 'PAID' | 'FAILED';

export function validateWalletAdjustmentInput(params: {
  targetUserId: string;
  direction: 'credit' | 'debit';
  amountInr: number | string;
  reason: string;
  idempotencyKey: string;
}):
  | {
      valid: true;
      amountPaise: number;
      normalizedInr: number;
      reason: string;
      idempotencyKey: string;
    }
  | { valid: false; error: string } {
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (!params.targetUserId || !uuidRegex.test(params.targetUserId.trim())) {
    return { valid: false, error: 'Invalid target player user ID.' };
  }
  if (params.direction !== 'credit' && params.direction !== 'debit') {
    return { valid: false, error: 'Adjustment type must be credit or debit.' };
  }

  const rawAmt = typeof params.amountInr === 'string' ? params.amountInr.trim() : String(params.amountInr);
  if (!/^\d+(?:\.\d{1,2})?$/.test(rawAmt)) {
    return { valid: false, error: 'Amount must be a positive number with up to 2 decimal places.' };
  }
  const numericAmt = Number(rawAmt);
  if (!Number.isFinite(numericAmt) || numericAmt <= 0) {
    return { valid: false, error: 'Adjustment amount must be greater than ₹0.' };
  }
  const amountPaise = Math.round(numericAmt * 100);
  if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0 || amountPaise > 9999999999) {
    return { valid: false, error: 'Adjustment amount exceeds supported database limits.' };
  }

  const cleanReason = (params.reason || '').trim();
  if (cleanReason.length < 3) {
    return { valid: false, error: 'A mandatory reason (at least 3 characters) is required.' };
  }

  const cleanKey = (params.idempotencyKey || '').trim();
  if (cleanKey.length < 8) {
    return { valid: false, error: 'Missing idempotency key for duplicate-transaction protection.' };
  }

  return {
    valid: true,
    amountPaise,
    normalizedInr: amountPaise / 100,
    reason: cleanReason,
    idempotencyKey: cleanKey,
  };
}

export function resolveRedemptionStatusPair(row: {
  payout_status?: string | null;
  approval_status?: string | null;
  payment_status?: string | null;
}): { approvalStatus: RedemptionApprovalStatus; paymentStatus: RedemptionPaymentStatus } {
  const pStatus = (row.payout_status || 'PENDING').toUpperCase();
  const rawApproval = (row.approval_status || '').toUpperCase();
  const rawPayment = (row.payment_status || '').toUpperCase();

  let approvalStatus: RedemptionApprovalStatus;
  if (rawApproval === 'PENDING' || rawApproval === 'APPROVED' || rawApproval === 'REJECTED') {
    if (rawApproval === 'PENDING' && ['APPROVED', 'PROCESSING', 'PAID', 'FAILED'].includes(pStatus)) {
      approvalStatus = 'APPROVED';
    } else if (rawApproval === 'PENDING' && pStatus === 'REJECTED') {
      approvalStatus = 'REJECTED';
    } else {
      approvalStatus = rawApproval;
    }
  } else {
    if (['APPROVED', 'PROCESSING', 'PAID', 'FAILED'].includes(pStatus)) {
      approvalStatus = 'APPROVED';
    } else if (pStatus === 'REJECTED') {
      approvalStatus = 'REJECTED';
    } else {
      approvalStatus = 'PENDING';
    }
  }

  let paymentStatus: RedemptionPaymentStatus;
  if (rawPayment === 'UNPAID' || rawPayment === 'PROCESSING' || rawPayment === 'PAID' || rawPayment === 'FAILED') {
    if (pStatus === 'PAID' && rawPayment !== 'PAID') {
      paymentStatus = 'PAID';
    } else if (pStatus === 'PROCESSING' && rawPayment === 'UNPAID') {
      paymentStatus = 'PROCESSING';
    } else {
      paymentStatus = rawPayment;
    }
  } else {
    if (pStatus === 'PAID') paymentStatus = 'PAID';
    else if (pStatus === 'PROCESSING') paymentStatus = 'PROCESSING';
    else if (pStatus === 'FAILED') paymentStatus = 'FAILED';
    else paymentStatus = 'UNPAID';
  }

  return { approvalStatus, paymentStatus };
}
