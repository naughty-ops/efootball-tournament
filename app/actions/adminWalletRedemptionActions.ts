'use server';

import { revalidatePath } from 'next/cache';
import { requireFinancialAdmin } from '@/lib/auth/server';
import {
  executeAdminWalletAdjustment,
  getAdminPlayerWalletDetail,
  getAdminPlayerWalletsDirectory,
  getAdminRedemptionsDirectory,
  processAdminRedemptionAction,
} from '@/services/adminWalletRedemptionService';

export async function getAdminPlayerWalletsAction(params?: {
  search?: string;
  statusFilter?: 'all' | 'active' | 'restricted' | 'with_balance';
}) {
  try {
    await requireFinancialAdmin();
    const data = await getAdminPlayerWalletsDirectory(params);
    return { success: true as const, data };
  } catch (err: any) {
    return { success: false as const, error: err?.message || 'Unauthorized: Unable to load player wallets.' };
  }
}

export async function getAdminPlayerWalletDetailAction(userId: string) {
  try {
    await requireFinancialAdmin();
    const detail = await getAdminPlayerWalletDetail(userId);
    if (!detail) {
      return { success: false as const, error: 'Player wallet record not found.' };
    }
    return { success: true as const, data: detail };
  } catch (err: any) {
    return { success: false as const, error: err?.message || 'Unauthorized: Unable to load wallet detail.' };
  }
}

export async function adminAdjustPlayerWalletAction(params: {
  targetUserId: string;
  direction: 'credit' | 'debit';
  amountInr: number | string;
  reason: string;
  idempotencyKey: string;
}) {
  try {
    const { user } = await requireFinancialAdmin();
    const res = await executeAdminWalletAdjustment({
      ...params,
      adminUserId: user.id,
    });

    if (!res.success) {
      return res;
    }

    revalidatePath('/admin/player-wallets');
    revalidatePath('/admin/finance');
    revalidatePath('/admin/users');
    revalidatePath('/dashboard/wallet');
    return res;
  } catch (err: any) {
    return { success: false as const, error: err?.message || 'Unauthorized or failed to adjust wallet balance.' };
  }
}

export async function getAdminRedemptionsAction(params?: {
  filter?: 'all' | 'pending' | 'approved' | 'rejected' | 'completed';
  search?: string;
}) {
  try {
    await requireFinancialAdmin();
    const data = await getAdminRedemptionsDirectory(params);
    return { success: true as const, data };
  } catch (err: any) {
    return { success: false as const, error: err?.message || 'Unauthorized: Unable to load redemptions.' };
  }
}

export async function adminProcessRedemptionAction(params: {
  payoutId: string;
  action: 'APPROVE' | 'REJECT' | 'MARK_PROCESSING' | 'MARK_PAID';
  utrReference?: string;
  rejectionReason?: string;
  adminNotes?: string;
}) {
  try {
    const { user } = await requireFinancialAdmin();
    const res = await processAdminRedemptionAction({
      ...params,
      adminUserId: user.id,
    });

    if (!res.success) {
      return res;
    }

    revalidatePath('/admin/redemptions');
    revalidatePath('/admin/player-wallets');
    revalidatePath('/admin/payouts');
    revalidatePath('/admin/tickets');
    revalidatePath('/admin/finance');
    revalidatePath('/dashboard/wallet');
    revalidatePath('/dashboard/tickets');
    return res;
  } catch (err: any) {
    return { success: false as const, error: err?.message || 'Unauthorized or failed to process redemption.' };
  }
}
