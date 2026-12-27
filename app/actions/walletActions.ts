'use server';

import { revalidatePath } from 'next/cache';
import { getAuthenticatedUser, requireFinancialAdmin } from '@/lib/auth/server';
import {
  savePlayerBankAccount,
  savePlayerUpiDetails,
  setPreferredPaymentMethod,
  requestPlayerPayout,
  requestPlayerWalletRedemption,
  distributeTournamentPrizes,
  updatePayoutStatus,
  getWalletPaymentSettings,
  updateWalletPaymentSettings,
  createWalletDepositRequest,
  adminApproveDeposit,
  adminRejectDeposit,
  getPlayerWalletOverview,
  getPlayerWalletBalanceSnapshot,
} from '@/services/walletService';
import { createClient, getAdminOrAuthClient } from '@/lib/supabase/server';
import { uploadPaymentProof } from '@/lib/cloudinary/payment-proof';
import { validateRedemptionAmountInr } from '@/lib/wallet/redemption';
import { checkUserCapabilityAllowed } from '@/services/userRestrictionService';
import {
  createOrResumeCustomerPaymentSession,
  getActiveUpiAvailability,
} from '@/services/upiCircleService';
import { PaymentMethodType, PayoutStatus, WalletPaymentSettings } from '@/types/wallet';
import type { UpiPaymentSession } from '@/types/upiCircle';

export interface ActionResult<T = any> {
  success: boolean;
  data?: T;
  error?: string;
  code?: string;
}

/**
 * Server Action for players to securely save/update their Bank Account details.
 */
export async function saveBankAccountAction(params: {
  accountHolderName: string;
  bankName: string;
  accountNumber: string;
  confirmAccountNumber: string;
  ifscCode: string;
  isPreferred?: boolean;
}): Promise<ActionResult> {
  try {
    const { user } = await getAuthenticatedUser();
    if (!user) {
      return { success: false, error: 'Authentication required. Please sign in.' };
    }

    const supabase = await createClient();
    const res = await savePlayerBankAccount(user.id, params, supabase);
    if (!res.success) {
      return res;
    }

    revalidatePath('/dashboard/wallet');
    revalidatePath('/dashboard/profile');
    return { success: true };
  } catch (err: any) {
    console.error('saveBankAccountAction error:', err);
    return { success: false, error: err.message || 'Failed to save bank account details.' };
  }
}

/**
 * Server Action for players to securely save/update their UPI / Google Pay ID.
 */
export async function saveUpiDetailsAction(params: {
  upiId: string;
  confirmUpiId: string;
  isPreferred?: boolean;
}): Promise<ActionResult> {
  try {
    const { user } = await getAuthenticatedUser();
    if (!user) {
      return { success: false, error: 'Authentication required. Please sign in.' };
    }

    const supabase = await createClient();
    const res = await savePlayerUpiDetails(user.id, params, supabase);
    if (!res.success) {
      return res;
    }

    revalidatePath('/dashboard/wallet');
    revalidatePath('/dashboard/profile');
    return { success: true };
  } catch (err: any) {
    console.error('saveUpiDetailsAction error:', err);
    return { success: false, error: err.message || 'Failed to save UPI details.' };
  }
}

/**
 * Server Action for players to toggle their preferred payment method.
 */
export async function setPreferredPaymentMethodAction(params: {
  paymentMethodType: PaymentMethodType;
}): Promise<ActionResult> {
  try {
    const { user } = await getAuthenticatedUser();
    if (!user) {
      return { success: false, error: 'Authentication required. Please sign in.' };
    }

    const supabase = await createClient();
    const res = await setPreferredPaymentMethod(user.id, params.paymentMethodType, supabase);
    if (!res.success) {
      return res;
    }

    revalidatePath('/dashboard/wallet');
    revalidatePath('/dashboard/profile');
    return { success: true };
  } catch (err: any) {
    console.error('setPreferredPaymentMethodAction error:', err);
    return { success: false, error: err.message || 'Failed to update preferred payment method.' };
  }
}

/**
 * Server Action for players to request an amount to redeem from their available wallet balance.
 * Atomically locks funds and generates an official Redemption Support Ticket (24h SLA).
 */
export async function requestRedeemAmountAction(params: {
  amountInr: number;
  paymentMethodId?: string;
  upiId?: string;
  notes?: string;
}): Promise<
  ActionResult<{
    ticketId: string;
    ticketNumber: string;
    payoutReference: string;
    amountInr: number;
    destination: string;
    newAvailableBalanceInr: number;
  }>
> {
  try {
    const { user } = await getAuthenticatedUser();
    if (!user) {
      return { success: false, error: 'Authentication required. Please sign in.' };
    }

    const cap = await checkUserCapabilityAllowed(user.id, 'withdrawal', { isPaidOperation: true });
    if (!cap.allowed) {
      return { success: false, error: cap.reason || 'Withdrawals are currently disabled for your account.' };
    }

    const amountCheck = validateRedemptionAmountInr(params.amountInr);
    if (!amountCheck.valid) {
      return { success: false, error: amountCheck.error };
    }

    const res = await requestPlayerWalletRedemption(user.id, {
      ...params,
      amountInr: amountCheck.normalizedInr,
    });
    if (!res.success) {
      return { success: false, error: res.error };
    }

    revalidatePath('/dashboard/wallet');
    revalidatePath('/dashboard/tickets');
    revalidatePath('/admin/payouts');
    revalidatePath('/admin/tickets');

    return {
      success: true,
      data: {
        ticketId: res.ticketId!,
        ticketNumber: res.ticketNumber!,
        payoutReference: res.payoutReference!,
        amountInr: res.amountInr!,
        destination: res.destination!,
        newAvailableBalanceInr: res.newAvailableBalanceInr!,
      },
    };
  } catch (err: any) {
    console.error('requestRedeemAmountAction error:', err);
    return { success: false, error: err.message || 'Failed to submit redemption request.' };
  }
}

/**
 * Server Action for players to request a manual prize payout.
 */
export async function requestPayoutAction(params?: {
  amountInr?: number;
  paymentMethodId?: string;
  upiId?: string;
  notes?: string;
}): Promise<ActionResult<{ payoutReference: string; ticketNumber?: string; ticketId?: string }>> {
  try {
    const { user } = await getAuthenticatedUser();
    if (!user) {
      return { success: false, error: 'Authentication required. Please sign in.' };
    }

    const cap = await checkUserCapabilityAllowed(user.id, 'withdrawal', { isPaidOperation: true });
    if (!cap.allowed) {
      return { success: false, error: cap.reason || 'Payout requests are currently disabled for your account.' };
    }

    let normalizedParams = params;
    if (params?.amountInr !== undefined) {
      const amountCheck = validateRedemptionAmountInr(params.amountInr);
      if (!amountCheck.valid) {
        return { success: false, error: amountCheck.error };
      }
      normalizedParams = { ...params, amountInr: amountCheck.normalizedInr };
    }

    const res = await requestPlayerPayout(user.id, normalizedParams);
    if (!res.success) {
      return { success: false, error: res.error };
    }

    revalidatePath('/dashboard/wallet');
    revalidatePath('/dashboard/tickets');
    revalidatePath('/admin/payouts');
    revalidatePath('/admin/tickets');
    return {
      success: true,
      data: {
        payoutReference: res.payoutReference!,
        ticketNumber: res.ticketNumber,
        ticketId: res.ticketId,
      },
    };
  } catch (err: any) {
    console.error('requestPayoutAction error:', err);
    return { success: false, error: err.message || 'Failed to submit payout request.' };
  }
}

/**
 * Server Action for administrators to distribute prizes for a completed tournament.
 */
export async function adminDistributePrizesAction(params: {
  tournamentId: string;
  customNotes?: string;
}): Promise<ActionResult<{ awardedCount: number }>> {
  try {
    const { user: adminUser } = await requireFinancialAdmin();
    const res = await distributeTournamentPrizes(params.tournamentId, adminUser.id, params.customNotes);

    if (!res.success) {
      return { success: false, error: res.error };
    }

    revalidatePath('/admin/payouts');
    revalidatePath('/admin/wallet');
    revalidatePath('/admin/finance');
    revalidatePath('/dashboard/wallet');
    revalidatePath(`/tournaments/${params.tournamentId}`);
    return { success: true, data: { awardedCount: res.awardedCount! } };
  } catch (err: any) {
    console.error('adminDistributePrizesAction error:', err);
    return { success: false, error: err.message || 'Failed to distribute tournament prizes.' };
  }
}

/**
 * Server Action for administrators to update payout status (PROCESSING, PAID, REJECTED, FAILED).
 */
export async function adminUpdatePayoutStatusAction(params: {
  payoutId: string;
  newStatus: PayoutStatus;
  utrReference?: string;
  failureReason?: string;
  receiptUrl?: string;
}): Promise<ActionResult> {
  try {
    const { user: adminUser } = await requireFinancialAdmin();
    const res = await updatePayoutStatus({
      payoutId: params.payoutId,
      adminUserId: adminUser.id,
      newStatus: params.newStatus,
      utrReference: params.utrReference,
      failureReason: params.failureReason,
      receiptUrl: params.receiptUrl,
    });

    if (!res.success) {
      return { success: false, error: res.error };
    }

    revalidatePath('/admin/payouts');
    revalidatePath('/admin/wallet');
    revalidatePath('/admin/finance');
    revalidatePath('/dashboard/wallet');
    revalidatePath('/dashboard/profile');
    revalidatePath('/admin/tickets');
    revalidatePath('/dashboard/tickets');
    return { success: true };
  } catch (err: any) {
    console.error('adminUpdatePayoutStatusAction error:', err);
    return { success: false, error: err.message || 'Failed to update payout status.' };
  }
}

/**
 * Server Action to mark player notifications as read.
 */
export async function markNotificationReadAction(notificationId: string): Promise<ActionResult> {
  try {
    const { user } = await getAuthenticatedUser();
    if (!user) {
      return { success: false, error: 'Unauthorized' };
    }

    const supabase = await createClient();
    await (supabase.from('player_notifications') as any)
      .update({ is_read: true })
      .eq('id', notificationId)
      .eq('user_id', user.id);

    revalidatePath('/dashboard/wallet');
    revalidatePath('/dashboard/profile');
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

/**
 * Server Action for players to submit a manual UPI deposit request with screenshot proof and UTR.
 */
export async function submitWalletDepositAction(formData: FormData): Promise<ActionResult<{ depositId: string; depositRef: string }>> {
  try {
    const { user } = await getAuthenticatedUser();
    if (!user) {
      return { success: false, code: 'AUTH_REQUIRED', error: 'Authentication required. Please sign in.' };
    }

    const depCap = await checkUserCapabilityAllowed(user.id, 'deposit', { isPaidOperation: true });
    if (!depCap.allowed) {
      return { success: false, code: depCap.code, error: depCap.reason || 'Deposits are currently suspended or disabled.' };
    }

    const amountInrStr = formData.get('amountInr') as string;
    const utrReference = formData.get('utrReference') as string;
    const playerNotes = (formData.get('playerNotes') as string) || '';
    const sessionId = ((formData.get('sessionId') as string) || '').trim() || undefined;
    const file = formData.get('screenshot') as File | null;

    if (!amountInrStr) {
      return { success: false, code: 'AMOUNT_OUT_OF_RANGE', error: 'Deposit amount is required.' };
    }

    const amountInr = Number(amountInrStr);
    if (!Number.isFinite(amountInr) || amountInr <= 0) {
      return { success: false, code: 'AMOUNT_OUT_OF_RANGE', error: 'Please enter a valid numeric deposit amount.' };
    }

    if (!utrReference || !utrReference.trim()) {
      return { success: false, code: 'INVALID_UTR', error: '12-digit UTR / UPI Transaction Reference ID is required.' };
    }

    if (!file || file.size === 0) {
      return { success: false, code: 'PROOF_REQUIRED', error: 'Payment screenshot proof is mandatory.' };
    }

    // Validate file type
    const validTypes = ['image/jpeg', 'image/png', 'image/webp'];
    if (!validTypes.includes(file.type)) {
      return { success: false, code: 'INVALID_FILE_TYPE', error: 'Unsupported file format. Please upload a JPG, PNG, or WEBP image.' };
    }

    // Validate file size (max 5MB)
    const MAX_SIZE = 5 * 1024 * 1024;
    if (file.size > MAX_SIZE) {
      return { success: false, code: 'FILE_TOO_LARGE', error: 'Screenshot file size exceeds 5MB limit. Please upload a smaller image.' };
    }

    // ── Cloudinary Upload ────────────────────────────────────────────────────
    // Upload to Cloudinary as `type: "authenticated"` (private, requires signed URL).
    // Server-side only: API_SECRET never touches the browser.
    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    let cloudinaryPublicId: string;
    try {
      const proofUpload = await uploadPaymentProof(buffer, user.id);
      cloudinaryPublicId = proofUpload.publicId;
    } catch (uploadErr: any) {
      console.error('[Payment Proof] Cloudinary upload failed:', uploadErr);
      return {
        success: false,
        code: 'CLOUDINARY_UPLOAD_FAILED',
        error: `Failed to upload payment proof screenshot: ${uploadErr.message || 'Upload service error.'}`,
      };
    }

    // Create deposit request in database (admin client bypasses RLS)
    const depositRes = await createWalletDepositRequest({
      userId: user.id,
      amountInr,
      utrReference: utrReference.trim(),
      proofImagePath: cloudinaryPublicId,   // Store Cloudinary public_id in existing column
      proofCloudinaryPublicId: cloudinaryPublicId,
      playerNotes,
      sessionId,
    });

    if (!depositRes.success) {
      // Note: Cloudinary asset is orphaned but NOT deleted —
      // deleting risks removing a valid record if there's a race condition.
      // Orphaned assets are cleaned up via periodic Cloudinary audit or admin tooling.
      console.error('[Payment Proof] DB insert failed after Cloudinary upload:', depositRes.error);
      return { success: false, code: depositRes.code, error: depositRes.error };
    }

    revalidatePath('/dashboard/wallet');
    revalidatePath('/admin/wallet');
    revalidatePath('/admin/upi-circle');

    return {
      success: true,
      data: {
        depositId: depositRes.depositId!,
        depositRef: depositRes.depositRef!,
      },
    };
  } catch (err: any) {
    console.error('submitWalletDepositAction error:', err);
    return { success: false, error: err.message || 'Failed to submit deposit request.' };
  }
}

/**
 * Server Action to fetch active wallet payment settings (QR code, UPI ID, Phone, limits).
 */
export async function getWalletPaymentSettingsAction(): Promise<ActionResult<WalletPaymentSettings>> {
  try {
    const settings = await getWalletPaymentSettings();
    return { success: true, data: settings };
  } catch (err: any) {
    return { success: false, error: err.message || 'Failed to load payment settings' };
  }
}

/**
 * Server Action for admins to update UPI payment configuration.
 */
export async function updateWalletPaymentSettingsAction(
  settings: Partial<WalletPaymentSettings>
): Promise<ActionResult> {
  try {
    const { user: adminUser } = await requireFinancialAdmin();
    const res = await updateWalletPaymentSettings(settings, adminUser.id);
    if (!res.success) {
      return { success: false, error: res.error };
    }

    revalidatePath('/admin/wallet');
    revalidatePath('/dashboard/wallet');
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message || 'Failed to update payment configuration' };
  }
}

/**
 * Server Action for admins to upload or replace the active UPI QR code image.
 */
export async function uploadAdminQrCodeAction(formData: FormData): Promise<ActionResult<{ publicUrl: string }>> {
  try {
    const { user: adminUser } = await requireFinancialAdmin();
    const file = formData.get('file') as File | null;

    if (!file || file.size === 0) {
      return { success: false, error: 'No QR image file provided.' };
    }

    const validTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/svg+xml'];
    if (!validTypes.includes(file.type)) {
      return { success: false, error: 'Supported formats: PNG, JPG, WEBP, SVG.' };
    }

    if (file.size > 5 * 1024 * 1024) {
      return { success: false, error: 'File size exceeds 5MB limit.' };
    }

    const fileExt = file.name.split('.').pop()?.toLowerCase() || 'png';
    const fileName = `admin_upi_qr_${Date.now()}.${fileExt}`;
    const storagePath = `qr/${fileName}`;

    const adminClient = await getAdminOrAuthClient();
    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    const { error: uploadErr } = await adminClient.storage
      .from('payment-assets')
      .upload(storagePath, buffer, {
        contentType: file.type,
        upsert: true,
      });

    if (uploadErr) {
      return { success: false, error: `Upload failed: ${uploadErr.message}` };
    }

    const { data: publicData } = adminClient.storage
      .from('payment-assets')
      .getPublicUrl(storagePath);

    const publicUrl = publicData.publicUrl;

    // Automatically update wallet_payment_settings with new QR URL
    await updateWalletPaymentSettings({ upiQrImageUrl: publicUrl }, adminUser.id);

    revalidatePath('/admin/wallet');
    revalidatePath('/dashboard/wallet');

    return { success: true, data: { publicUrl } };
  } catch (err: any) {
    return { success: false, error: err.message || 'Failed to upload QR code image' };
  }
}

/**
 * Server Action for admins to approve a pending deposit request.
 */
export async function adminApproveDepositAction(params: {
  depositId: string;
  adminNotes?: string;
}): Promise<
  ActionResult<{
    newBalancePaise?: number;
    transactionRef?: string;
    rotationTriggered?: boolean;
    rotationEventId?: string | null;
  }>
> {
  try {
    const { user: adminUser } = await requireFinancialAdmin();
    const res = await adminApproveDeposit({
      depositId: params.depositId,
      adminUserId: adminUser.id,
      adminNotes: params.adminNotes,
    });

    if (!res.success) {
      return { success: false, error: res.error };
    }

    revalidatePath('/admin/wallet');
    revalidatePath('/admin/upi-circle');
    revalidatePath('/dashboard/wallet');
    return { success: true, data: res };
  } catch (err: any) {
    return { success: false, error: err.message || 'Failed to approve deposit request' };
  }
}

/**
 * Server Action for admins to reject a pending deposit request.
 */
export async function adminRejectDepositAction(params: {
  depositId: string;
  rejectionReason: string;
}): Promise<ActionResult> {
  try {
    const { user: adminUser } = await requireFinancialAdmin();
    const res = await adminRejectDeposit({
      depositId: params.depositId,
      adminUserId: adminUser.id,
      rejectionReason: params.rejectionReason,
    });

    if (!res.success) {
      return { success: false, error: res.error };
    }

    revalidatePath('/admin/wallet');
    revalidatePath('/admin/upi-circle');
    revalidatePath('/dashboard/wallet');
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message || 'Failed to reject deposit request' };
  }
}

/**
 * Customer payment session creation / resumption for Add Money modal.
 */
export async function createUpiDepositSessionAction(
  amountInr?: number
): Promise<ActionResult<{ session: UpiPaymentSession; resumed?: boolean }>> {
  try {
    const { user } = await getAuthenticatedUser();
    if (!user) {
      return { success: false, code: 'AUTH_REQUIRED', error: 'Authentication required. Please sign in.' };
    }

    const cap = await checkUserCapabilityAllowed(user.id, 'deposit', { isPaidOperation: true });
    if (!cap.allowed) {
      return { success: false, code: cap.code, error: cap.reason || 'Deposits are currently disabled.' };
    }

    const res = await createOrResumeCustomerPaymentSession(user.id, amountInr);
    if (!res.success || !res.session) {
      return { success: false, code: res.code, error: res.error || 'Payment QR unavailable.' };
    }

    return { success: true, data: { session: res.session, resumed: res.resumed } };
  } catch (err: any) {
    return { success: false, error: err.message || 'Failed to assign payment session.' };
  }
}

/**
 * Checks global UPI availability & active QR info safely for authenticated users.
 */
export async function getActiveUpiAvailabilityAction(): Promise<
  ActionResult<Awaited<ReturnType<typeof getActiveUpiAvailability>>>
> {
  try {
    const { user } = await getAuthenticatedUser();
    if (!user) {
      return { success: false, code: 'AUTH_REQUIRED', error: 'Authentication required.' };
    }
    const info = await getActiveUpiAvailability();
    return { success: true, data: info };
  } catch (err: any) {
    return { success: false, error: err.message || 'Failed to check UPI availability.' };
  }
}

/**
 * Server Action to fetch the authenticated player's wallet balance & status.
 */
export async function getPlayerWalletBalanceAction(): Promise<ActionResult<{
  availableBalancePaise: number;
  availableBalanceInr: number;
  lockedBalancePaise: number;
  lockedBalanceInr: number;
  walletStatus: string;
}>> {
  try {
    const { user } = await getAuthenticatedUser();
    if (!user) {
      return { success: false, error: 'Authentication required. Please sign in.' };
    }

    const snapshot = await getPlayerWalletBalanceSnapshot(user.id);
    return {
      success: true,
      data: {
        availableBalancePaise: snapshot.availableBalancePaise,
        availableBalanceInr: snapshot.availableBalanceInr,
        lockedBalancePaise: snapshot.lockedBalancePaise,
        lockedBalanceInr: snapshot.lockedBalanceInr,
        walletStatus: snapshot.walletStatus,
      },
    };
  } catch (err: any) {
    console.error('getPlayerWalletBalanceAction error:', err);
    return { success: false, error: err.message || 'Failed to fetch wallet balance.' };
  }
}

