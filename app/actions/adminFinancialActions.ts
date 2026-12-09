'use server';

import { revalidatePath } from 'next/cache';
import { requireFinancialAdmin, requireSuperAdmin } from '@/lib/auth/server';
import { createAdminClient } from '@/lib/supabase/admin';
import {
  generateFinancialReportDataset,
  getAdminFinancialDashboardBundle,
  getGlobalFinancialControls,
  getWalletDiscrepanciesList,
  listAdminApprovalRequests,
  listRecoverySnapshots,
  runResetAndRecoveryRpc,
} from '@/services/adminFinancialControlService';
import { invalidateWalletCache } from '@/services/walletService';
import type {
  AnalyticsGranularity,
  AnalyticsTimeframe,
  ApprovalActionType,
  FinancialReportType,
  GlobalFinancialControls,
  RecoveryActionType,
} from '@/types/adminControls';

export async function getAdminAnalyticsAction(params: {
  timeframe: AnalyticsTimeframe;
  granularity: AnalyticsGranularity;
  customStart?: string;
  customEnd?: string;
}) {
  try {
    const { user } = await requireFinancialAdmin();
    const bundle = await getAdminFinancialDashboardBundle(user.id, params);
    return { success: true as const, data: bundle };
  } catch (err: any) {
    return { success: false as const, error: err?.message || 'Unauthorized or failed to load financial analytics.' };
  }
}

export async function getWalletDiscrepanciesAction() {
  try {
    const { user } = await requireFinancialAdmin();
    const discrepancies = await getWalletDiscrepanciesList(user.id);
    return { success: true as const, data: discrepancies };
  } catch (err: any) {
    return { success: false as const, error: err?.message || 'Failed to detect wallet discrepancies.' };
  }
}

export async function executeOrQueueWalletAdjustmentAction(params: {
  userId: string;
  direction: 'credit' | 'debit';
  amountInr: number;
  reason: string;
  idempotencyKey?: string;
  forceTwoPersonApproval?: boolean;
}) {
  try {
    const { user } = await requireFinancialAdmin();
    const amt = Number(params.amountInr);
    if (!Number.isFinite(amt) || amt <= 0) {
      return { success: false as const, error: 'Adjustment amount must be greater than zero.' };
    }
    if (!/^\d+(?:\.\d{1,2})?$/.test(amt.toString())) {
      return { success: false as const, error: 'Amount cannot have more than 2 decimal places.' };
    }
    const amountPaise = Math.round(amt * 100);
    const reason = (params.reason || '').trim();
    if (reason.length < 5) {
      return { success: false as const, error: 'A clear reason (min 5 chars) is required.' };
    }

    const controls = await getGlobalFinancialControls();
    const thresholdPaise = Math.round((controls.high_value_adjustment_threshold_inr || 5000) * 100);
    const adminClient = createAdminClient();

    if (params.forceTwoPersonApproval || amountPaise >= thresholdPaise) {
      const { data: reqData, error: reqErr } = await (adminClient.rpc as any)('admin_create_approval_request', {
        p_action_type: params.direction === 'credit' ? 'WALLET_CREDIT' : 'WALLET_DEBIT',
        p_target_user_id: params.userId,
        p_payload: { direction: params.direction, amount_paise: amountPaise, amount_inr: amt },
        p_dry_run_preview: {
          direction: params.direction,
          amount_inr: amt,
          threshold_inr: controls.high_value_adjustment_threshold_inr,
        },
        p_reason: reason,
        p_admin_id: user.id,
      });

      if (reqErr || !reqData?.success) {
        return { success: false as const, error: reqErr?.message || reqData?.error || 'Failed to queue two-person approval.' };
      }

      revalidatePath('/admin/finance');
      return {
        success: true as const,
        queuedForApproval: true,
        requestRef: reqData.request_ref,
        message: `Adjustment queued for Two-Person Approval (${reqData.request_ref}). A second Financial/Super Admin must approve it.`,
      };
    }

    const idemKey =
      params.idempotencyKey?.trim() ||
      `adm-adj-${user.id.slice(0, 8)}-${params.userId.slice(0, 8)}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    const { data, error } = await (adminClient.rpc as any)('admin_execute_wallet_adjustment', {
      p_user_id: params.userId,
      p_direction: params.direction,
      p_amount_paise: amountPaise,
      p_reason: reason,
      p_idempotency_key: idemKey,
      p_admin_id: user.id,
      p_approval_id: null,
    });

    if (error) {
      return { success: false as const, error: error.message };
    }
    if (!data?.success) {
      return { success: false as const, error: data?.error || 'Wallet adjustment failed.' };
    }

    invalidateWalletCache(params.userId);
    revalidatePath('/admin/finance');
    revalidatePath('/admin/users');
    revalidatePath('/dashboard/wallet');
    return {
      success: true as const,
      queuedForApproval: false,
      transactionRef: data.transaction_ref,
      newBalancePaise: data.new_balance_paise,
    };
  } catch (err: any) {
    return { success: false as const, error: err?.message || 'Unexpected error during wallet adjustment.' };
  }
}

export async function updatePlayerWalletControlsAction(params: {
  userId: string;
  status: 'active' | 'frozen' | 'suspended';
  depositsDisabled: boolean;
  withdrawalsDisabled: boolean;
  dailyDepositLimitInr?: number | null;
  monthlyDepositLimitInr?: number | null;
  dailyWithdrawalLimitInr?: number | null;
  monthlyWithdrawalLimitInr?: number | null;
  expiresAt?: string | null;
  reason: string;
}) {
  try {
    const { user } = await requireFinancialAdmin();
    const adminClient = createAdminClient();

    const toPaise = (val?: number | null) =>
      val !== null && val !== undefined && Number.isFinite(val) && val >= 0 ? Math.round(val * 100) : null;

    const { data, error } = await (adminClient.rpc as any)('admin_set_wallet_controls', {
      p_user_id: params.userId,
      p_status: params.status,
      p_deposits_disabled: params.depositsDisabled,
      p_withdrawals_disabled: params.withdrawalsDisabled,
      p_daily_deposit_limit_paise: toPaise(params.dailyDepositLimitInr),
      p_monthly_deposit_limit_paise: toPaise(params.monthlyDepositLimitInr),
      p_daily_withdrawal_limit_paise: toPaise(params.dailyWithdrawalLimitInr),
      p_monthly_withdrawal_limit_paise: toPaise(params.monthlyWithdrawalLimitInr),
      p_expires_at: params.expiresAt || null,
      p_reason: params.reason.trim(),
      p_admin_id: user.id,
    });

    if (error || !data?.success) {
      return { success: false as const, error: error?.message || data?.error || 'Failed to update wallet controls.' };
    }

    invalidateWalletCache(params.userId);
    revalidatePath('/admin/finance');
    revalidatePath('/admin/users');
    revalidatePath('/dashboard/wallet');
    return { success: true as const };
  } catch (err: any) {
    return { success: false as const, error: err?.message || 'Failed to update wallet controls.' };
  }
}

export async function bulkFreezeOrRestoreWalletsAction(params: {
  userIds: string[];
  action: 'freeze' | 'unfreeze';
  reason: string;
}) {
  try {
    const { user } = await requireFinancialAdmin();
    if (!params.userIds.length) {
      return { success: false as const, error: 'Select at least one player wallet.' };
    }
    const cleanReason = params.reason.trim();
    if (cleanReason.length < 5) {
      return { success: false as const, error: 'Reason (min 5 chars) is required for bulk wallet actions.' };
    }

    const adminClient = createAdminClient();
    let updatedCount = 0;
    const errors: string[] = [];

    for (const uid of params.userIds) {
      const { data, error } = await (adminClient.rpc as any)('admin_set_wallet_controls', {
        p_user_id: uid,
        p_status: params.action === 'freeze' ? 'frozen' : 'active',
        p_deposits_disabled: params.action === 'freeze',
        p_withdrawals_disabled: params.action === 'freeze',
        p_reason: cleanReason,
        p_admin_id: user.id,
      });
      if (error || !data?.success) {
        errors.push(`${uid}: ${error?.message || data?.error || 'Failed'}`);
      } else {
        updatedCount++;
        invalidateWalletCache(uid);
      }
    }

    revalidatePath('/admin/finance');
    revalidatePath('/admin/users');
    return { success: errors.length === 0, updatedCount, errors };
  } catch (err: any) {
    return { success: false as const, error: err?.message || 'Bulk wallet operation failed.' };
  }
}

export async function updateGlobalFinancialControlsAction(params: {
  controls: Partial<GlobalFinancialControls>;
  reason: string;
}) {
  try {
    const { user, role } = await requireFinancialAdmin();
    const current = await getGlobalFinancialControls();
    const isEmergencyOrMaintChange =
      (params.controls.emergency_transaction_freeze !== undefined &&
        params.controls.emergency_transaction_freeze !== current.emergency_transaction_freeze) ||
      (params.controls.wallet_maintenance_mode !== undefined &&
        params.controls.wallet_maintenance_mode !== current.wallet_maintenance_mode);

    if (isEmergencyOrMaintChange && role !== 'super_admin') {
      return {
        success: false as const,
        error: 'Forbidden: Only Super Admin can toggle Emergency Transaction Freeze or Maintenance Mode.',
      };
    }

    const adminClient = createAdminClient();
    const { data, error } = await (adminClient.rpc as any)('admin_update_global_financial_controls', {
      p_controls: params.controls,
      p_reason: params.reason.trim(),
      p_admin_id: user.id,
      p_approval_id: null,
    });

    if (error || !data?.success) {
      return { success: false as const, error: error?.message || data?.error || 'Failed to update global controls.' };
    }

    revalidatePath('/admin/finance');
    revalidatePath('/dashboard/wallet');
    revalidatePath('/dashboard/matches');
    revalidatePath('/tournaments');
    return { success: true as const, data: normalizeControlsFromResult(data.controls) };
  } catch (err: any) {
    return { success: false as const, error: err?.message || 'Failed to update global controls.' };
  }
}

function normalizeControlsFromResult(raw: unknown): GlobalFinancialControls {
  return raw as GlobalFinancialControls;
}

export async function listApprovalsAction() {
  try {
    await requireFinancialAdmin();
    const items = await listAdminApprovalRequests();
    return { success: true as const, data: items };
  } catch (err: any) {
    return { success: false as const, error: err?.message || 'Failed to load approvals.' };
  }
}

export async function createApprovalRequestAction(params: {
  actionType: ApprovalActionType;
  targetUserId?: string;
  payload: Record<string, unknown>;
  dryRunPreview?: Record<string, unknown>;
  reason: string;
}) {
  try {
    const { user } = await requireFinancialAdmin();
    const adminClient = createAdminClient();
    const { data, error } = await (adminClient.rpc as any)('admin_create_approval_request', {
      p_action_type: params.actionType,
      p_target_user_id: params.targetUserId || null,
      p_payload: params.payload,
      p_dry_run_preview: params.dryRunPreview || {},
      p_reason: params.reason.trim(),
      p_admin_id: user.id,
    });
    if (error || !data?.success) {
      return { success: false as const, error: error?.message || data?.error || 'Failed to submit approval request.' };
    }
    revalidatePath('/admin/finance');
    return { success: true as const, data };
  } catch (err: any) {
    return { success: false as const, error: err?.message || 'Failed to submit approval request.' };
  }
}

export async function reviewApprovalRequestAction(params: {
  requestId: string;
  decision: 'approve' | 'reject';
  decisionNotes?: string;
  confirmationPhrase?: string;
}) {
  try {
    const { user } = await requireFinancialAdmin();
    const adminClient = createAdminClient();
    const { data, error } = await (adminClient.rpc as any)('admin_review_and_execute_approval', {
      p_request_id: params.requestId,
      p_decision: params.decision,
      p_decision_notes: params.decisionNotes?.trim() || null,
      p_confirmation_phrase: params.confirmationPhrase?.trim() || null,
      p_admin_id: user.id,
    });

    if (error || !data?.success) {
      return { success: false as const, error: error?.message || data?.error || 'Failed to process approval decision.' };
    }

    invalidateWalletCache();
    revalidatePath('/admin/finance');
    revalidatePath('/admin/users');
    revalidatePath('/dashboard/wallet');
    return { success: true as const, data };
  } catch (err: any) {
    return { success: false as const, error: err?.message || 'Failed to review approval.' };
  }
}

export async function runRecoveryCenterAction(params: {
  action: RecoveryActionType;
  payload?: Record<string, unknown>;
  dryRun: boolean;
  confirmationPhrase?: string;
  reason: string;
}) {
  try {
    const { user } = await requireSuperAdmin();
    const result = await runResetAndRecoveryRpc({
      adminId: user.id,
      action: params.action,
      payload: params.payload,
      dryRun: params.dryRun,
      confirmationPhrase: params.confirmationPhrase,
      reason: params.reason,
    });
    if (!result?.success) {
      return { success: false as const, error: result?.error || 'Recovery action failed.' };
    }
    if (!params.dryRun) {
      invalidateWalletCache();
      revalidatePath('/admin/finance');
      revalidatePath('/admin/users');
      revalidatePath('/admin/wallet');
      revalidatePath('/admin/payouts');
    }
    return { success: true as const, data: result };
  } catch (err: any) {
    return { success: false as const, error: err?.message || 'Super Admin privileges required.' };
  }
}

export async function listRecoverySnapshotsAction() {
  try {
    await requireSuperAdmin();
    const snapshots = await listRecoverySnapshots();
    return { success: true as const, data: snapshots };
  } catch (err: any) {
    return { success: false as const, error: err?.message || 'Failed to load recovery snapshots.' };
  }
}

export async function generateFinancialReportAction(params: {
  reportType: FinancialReportType;
  startDate?: string;
  endDate?: string;
}) {
  try {
    const { user } = await requireFinancialAdmin();
    const report = await generateFinancialReportDataset(
      user.id,
      params.reportType,
      params.startDate,
      params.endDate
    );
    return { success: true as const, data: report };
  } catch (err: any) {
    return { success: false as const, error: err?.message || 'Failed to generate report.' };
  }
}
