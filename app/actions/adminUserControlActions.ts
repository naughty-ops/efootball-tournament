'use server';

import { revalidatePath } from 'next/cache';
import { hasRequiredAdminRole, requireAdmin } from '@/lib/auth/server';
import { createAdminClient } from '@/lib/supabase/admin';
import {
  getAdminUsersControlDirectory,
  getPlayerFullFinancialProfile,
} from '@/services/adminFinancialControlService';
import { invalidateWalletCache } from '@/services/walletService';

export async function getAdminUsersDirectoryAction() {
  try {
    const { role } = await requireAdmin('moderator');
    const isFinancial = hasRequiredAdminRole(role, 'finance_admin');
    const rows = await getAdminUsersControlDirectory();

    // Domain isolation: strip granular wallet financial numbers for non-financial roles
    const sanitized = isFinancial
      ? rows
      : rows.map((r) => ({
          ...r,
          availableBalancePaise: 0,
          lockedBalancePaise: 0,
          totalDepositedPaise: 0,
          totalSpentPaise: 0,
          totalEarningsPaise: 0,
          dailyDepositLimitPaise: null,
          monthlyDepositLimitPaise: null,
          dailyWithdrawalLimitPaise: null,
          monthlyWithdrawalLimitPaise: null,
        }));

    return { success: true as const, data: sanitized, canManageWallet: isFinancial };
  } catch (err: any) {
    return { success: false as const, error: err?.message || 'Unauthorized' };
  }
}

export async function getPlayerControlProfileAction(userId: string) {
  try {
    const { user, role } = await requireAdmin('moderator');
    const isFinancial = hasRequiredAdminRole(role, 'finance_admin');
    const detail = await getPlayerFullFinancialProfile(user.id, userId);
    if (!detail) {
      return { success: false as const, error: 'Player not found.' };
    }

    if (!isFinancial) {
      detail.transactions = [];
      detail.deposits = [];
      detail.payouts = [];
      detail.discrepancy = null;
      detail.user.availableBalancePaise = 0;
      detail.user.lockedBalancePaise = 0;
      detail.user.totalDepositedPaise = 0;
      detail.user.totalSpentPaise = 0;
      detail.user.totalEarningsPaise = 0;
    }

    return { success: true as const, data: detail, canManageWallet: isFinancial };
  } catch (err: any) {
    return { success: false as const, error: err?.message || 'Failed to load player profile.' };
  }
}

export async function updateUserRestrictionsAction(params: {
  userId: string;
  accountStatus: 'active' | 'suspended' | 'disabled';
  loginDisabled: boolean;
  tournamentAccessDisabled: boolean;
  oneVsOneDisabled: boolean;
  depositsDisabled: boolean;
  withdrawalsDisabled: boolean;
  chatDisabled: boolean;
  expiresAt?: string | null;
  reason: string;
  adminNotes?: string;
}) {
  try {
    const { user, role } = await requireAdmin('moderator');
    const isFinancial = hasRequiredAdminRole(role, 'finance_admin');
    const adminClient = createAdminClient();

    // Fetch existing values so non-financial admins preserve existing deposit/withdrawal toggles safely
    const { data: existingProf } = await (adminClient.from('profiles') as any)
      .select('deposits_disabled, withdrawals_disabled')
      .eq('id', params.userId)
      .maybeSingle();

    const depositsDisabled = isFinancial
      ? params.depositsDisabled
      : Boolean(existingProf?.deposits_disabled);
    const withdrawalsDisabled = isFinancial
      ? params.withdrawalsDisabled
      : Boolean(existingProf?.withdrawals_disabled);

    if (
      !isFinancial &&
      ((params.depositsDisabled !== Boolean(existingProf?.deposits_disabled)) ||
        (params.withdrawalsDisabled !== Boolean(existingProf?.withdrawals_disabled)))
    ) {
      return {
        success: false as const,
        error: 'Forbidden: Only Financial Admins or Super Admins can modify deposit or withdrawal restrictions.',
      };
    }

    const cleanReason = params.reason.trim();
    if (cleanReason.length < 3) {
      return { success: false as const, error: 'Reason (minimum 3 characters) is required.' };
    }

    const { data, error } = await (adminClient.rpc as any)('admin_set_user_restrictions', {
      p_user_id: params.userId,
      p_account_status: params.accountStatus,
      p_login_disabled: params.loginDisabled,
      p_tournament_access_disabled: params.tournamentAccessDisabled,
      p_one_vs_one_disabled: params.oneVsOneDisabled,
      p_deposits_disabled: depositsDisabled,
      p_withdrawals_disabled: withdrawalsDisabled,
      p_chat_disabled: params.chatDisabled,
      p_expires_at: params.expiresAt || null,
      p_reason: cleanReason,
      p_admin_notes: params.adminNotes?.trim() || null,
      p_admin_id: user.id,
    });

    if (error || !data?.success) {
      return { success: false as const, error: error?.message || data?.error || 'Failed to update user restrictions.' };
    }

    invalidateWalletCache(params.userId);
    revalidatePath('/admin/users');
    revalidatePath('/admin/participants');
    revalidatePath('/admin/dashboard');
    revalidatePath('/dashboard');
    return { success: true as const };
  } catch (err: any) {
    return { success: false as const, error: err?.message || 'Failed to update user restrictions.' };
  }
}
