import { createAdminClient } from '@/lib/supabase/admin';
import {
  DEFAULT_GLOBAL_FINANCIAL_CONTROLS,
  type GlobalFinancialControls,
} from '@/types/adminControls';

export type UserCapability = 'login' | 'tournament' | 'one_vs_one' | 'deposit' | 'withdrawal' | 'chat';

export interface EffectiveUserRestrictions {
  accountStatus: 'active' | 'suspended' | 'disabled';
  loginDisabled: boolean;
  tournamentAccessDisabled: boolean;
  oneVsOneDisabled: boolean;
  depositsDisabled: boolean;
  withdrawalsDisabled: boolean;
  chatDisabled: boolean;
  walletStatus: 'active' | 'frozen' | 'suspended';
  restrictionReason: string | null;
  restrictionExpiresAt: string | null;
  globalControls: GlobalFinancialControls;
}

export function normalizeGlobalControls(raw: unknown): GlobalFinancialControls {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_GLOBAL_FINANCIAL_CONTROLS };
  }
  const obj = raw as Record<string, unknown>;
  return {
    deposits_suspended: Boolean(obj.deposits_suspended),
    withdrawals_suspended: Boolean(obj.withdrawals_suspended),
    tournament_payments_suspended: Boolean(obj.tournament_payments_suspended),
    one_vs_one_payments_suspended: Boolean(obj.one_vs_one_payments_suspended),
    wallet_maintenance_mode: Boolean(obj.wallet_maintenance_mode),
    emergency_transaction_freeze: Boolean(obj.emergency_transaction_freeze),
    min_deposit_inr: Number(obj.min_deposit_inr ?? DEFAULT_GLOBAL_FINANCIAL_CONTROLS.min_deposit_inr),
    max_deposit_inr: Number(obj.max_deposit_inr ?? DEFAULT_GLOBAL_FINANCIAL_CONTROLS.max_deposit_inr),
    min_redemption_inr: Number(obj.min_redemption_inr ?? DEFAULT_GLOBAL_FINANCIAL_CONTROLS.min_redemption_inr),
    daily_deposit_limit_inr:
      obj.daily_deposit_limit_inr !== null && obj.daily_deposit_limit_inr !== undefined
        ? Number(obj.daily_deposit_limit_inr)
        : null,
    monthly_deposit_limit_inr:
      obj.monthly_deposit_limit_inr !== null && obj.monthly_deposit_limit_inr !== undefined
        ? Number(obj.monthly_deposit_limit_inr)
        : null,
    daily_withdrawal_limit_inr:
      obj.daily_withdrawal_limit_inr !== null && obj.daily_withdrawal_limit_inr !== undefined
        ? Number(obj.daily_withdrawal_limit_inr)
        : null,
    monthly_withdrawal_limit_inr:
      obj.monthly_withdrawal_limit_inr !== null && obj.monthly_withdrawal_limit_inr !== undefined
        ? Number(obj.monthly_withdrawal_limit_inr)
        : null,
    high_value_adjustment_threshold_inr: Number(
      obj.high_value_adjustment_threshold_inr ??
        DEFAULT_GLOBAL_FINANCIAL_CONTROLS.high_value_adjustment_threshold_inr
    ),
    suspension_banner_message: String(obj.suspension_banner_message || ''),
    notify_admins_on_change: obj.notify_admins_on_change !== false,
  };
}

/**
 * Fetches effective profile + wallet + global restrictions for a user.
 * Automatically treats expired temporary restrictions (`restriction_expires_at <= now()`)
 * as lifted so expired locks never persist past expiry.
 */
export async function getEffectiveUserRestrictions(userId: string): Promise<EffectiveUserRestrictions> {
  const adminClient = createAdminClient();
  const [profileResRaw, walletResRaw, globalRes] = await Promise.all([
    (adminClient.from('profiles') as any)
      .select(
        'account_status, suspension_reason, login_disabled, tournament_access_disabled, one_vs_one_disabled, deposits_disabled, withdrawals_disabled, chat_disabled, restriction_reason, restriction_expires_at'
      )
      .eq('id', userId)
      .maybeSingle(),
    (adminClient.from('player_wallets') as any)
      .select('status, deposits_disabled, withdrawals_disabled, freeze_reason, restriction_expires_at')
      .eq('user_id', userId)
      .maybeSingle(),
    (adminClient.from('site_settings') as any)
      .select('value')
      .eq('key', 'global_financial_controls')
      .maybeSingle(),
  ]);

  let prof = (profileResRaw.data || {}) as Record<string, any>;
  if (profileResRaw.error) {
    const fallbackProf = await (adminClient.from('profiles') as any)
      .select('account_status, suspension_reason')
      .eq('id', userId)
      .maybeSingle();
    prof = (fallbackProf.data || {}) as Record<string, any>;
  }

  let wal = (walletResRaw.data || {}) as Record<string, any>;
  if (walletResRaw.error) {
    const fallbackWal = await (adminClient.from('player_wallets') as any)
      .select('status')
      .eq('user_id', userId)
      .maybeSingle();
    wal = (fallbackWal.data || {}) as Record<string, any>;
  }

  const globalControls = normalizeGlobalControls(globalRes.data?.value);

  const nowMs = Date.now();
  const profileExpired =
    Boolean(prof.restriction_expires_at) && new Date(prof.restriction_expires_at).getTime() <= nowMs;
  const walletExpired =
    Boolean(wal.restriction_expires_at) && new Date(wal.restriction_expires_at).getTime() <= nowMs;

  const rawStatus = (prof.account_status as 'active' | 'suspended' | 'disabled') || 'active';
  const accountStatus: 'active' | 'suspended' | 'disabled' =
    profileExpired && rawStatus === 'suspended' ? 'active' : rawStatus;

  const walletRawStatus = (wal.status as 'active' | 'frozen' | 'suspended') || 'active';
  const walletStatus: 'active' | 'frozen' | 'suspended' =
    walletExpired && walletRawStatus !== 'active' ? 'active' : walletRawStatus;

  return {
    accountStatus,
    loginDisabled: profileExpired ? false : Boolean(prof.login_disabled),
    tournamentAccessDisabled: profileExpired ? false : Boolean(prof.tournament_access_disabled),
    oneVsOneDisabled: profileExpired ? false : Boolean(prof.one_vs_one_disabled),
    depositsDisabled:
      (profileExpired ? false : Boolean(prof.deposits_disabled)) ||
      (walletExpired ? false : Boolean(wal.deposits_disabled)),
    withdrawalsDisabled:
      (profileExpired ? false : Boolean(prof.withdrawals_disabled)) ||
      (walletExpired ? false : Boolean(wal.withdrawals_disabled)),
    chatDisabled: profileExpired ? false : Boolean(prof.chat_disabled),
    walletStatus,
    restrictionReason: prof.restriction_reason || prof.suspension_reason || wal.freeze_reason || null,
    restrictionExpiresAt: profileExpired ? null : prof.restriction_expires_at || null,
    globalControls,
  };
}

/**
 * Validates whether a user is allowed to perform the specified capability.
 * Never alters `auth.users` identity records; enforces restrictions authoritatively server-side.
 */
export async function checkUserCapabilityAllowed(
  userId: string,
  capability: UserCapability,
  options?: { isPaidOperation?: boolean }
): Promise<{ allowed: boolean; reason?: string; code?: string }> {
  const r = await getEffectiveUserRestrictions(userId);
  const g = r.globalControls;

  if (r.accountStatus !== 'active' || r.loginDisabled) {
    return {
      allowed: false,
      code: 'ACCOUNT_RESTRICTED',
      reason: r.restrictionReason
        ? `Your account is ${r.accountStatus === 'active' ? 'login-restricted' : r.accountStatus}: ${r.restrictionReason}`
        : 'Your account is currently suspended or restricted. Please contact support.',
    };
  }

  if (capability === 'login') {
    return { allowed: true };
  }

  if (capability === 'chat' && r.chatDisabled) {
    return {
      allowed: false,
      code: 'CHAT_RESTRICTED',
      reason: r.restrictionReason || 'Support/dispute messaging has been disabled for your account.',
    };
  }

  if (capability === 'tournament') {
    if (r.tournamentAccessDisabled) {
      return {
        allowed: false,
        code: 'TOURNAMENT_RESTRICTED',
        reason: r.restrictionReason || 'Tournament access is restricted on your account.',
      };
    }
    if (options?.isPaidOperation) {
      if (g.emergency_transaction_freeze) {
        return { allowed: false, code: 'EMERGENCY_FREEZE', reason: 'All wallet payments are temporarily frozen.' };
      }
      if (g.wallet_maintenance_mode) {
        return { allowed: false, code: 'MAINTENANCE_MODE', reason: 'Wallet maintenance mode is currently active.' };
      }
      if (g.tournament_payments_suspended) {
        return {
          allowed: false,
          code: 'TOURNAMENT_PAYMENTS_SUSPENDED',
          reason: g.suspension_banner_message || 'Paid tournament registrations are temporarily suspended.',
        };
      }
      if (r.walletStatus !== 'active') {
        return { allowed: false, code: 'WALLET_RESTRICTED', reason: `Your wallet is currently ${r.walletStatus}.` };
      }
    }
  }

  if (capability === 'one_vs_one') {
    if (r.oneVsOneDisabled) {
      return {
        allowed: false,
        code: 'ONE_VS_ONE_RESTRICTED',
        reason: r.restrictionReason || '1v1 matchmaking is restricted on your account.',
      };
    }
    if (options?.isPaidOperation) {
      if (g.emergency_transaction_freeze) {
        return { allowed: false, code: 'EMERGENCY_FREEZE', reason: 'All wallet payments are temporarily frozen.' };
      }
      if (g.wallet_maintenance_mode) {
        return { allowed: false, code: 'MAINTENANCE_MODE', reason: 'Wallet maintenance mode is currently active.' };
      }
      if (g.one_vs_one_payments_suspended) {
        return {
          allowed: false,
          code: 'ONE_VS_ONE_PAYMENTS_SUSPENDED',
          reason: g.suspension_banner_message || 'Paid 1v1 challenge entries are temporarily suspended.',
        };
      }
      if (r.walletStatus !== 'active') {
        return { allowed: false, code: 'WALLET_RESTRICTED', reason: `Your wallet is currently ${r.walletStatus}.` };
      }
    }
  }

  if (capability === 'deposit') {
    if (g.emergency_transaction_freeze) {
      return { allowed: false, code: 'EMERGENCY_FREEZE', reason: 'All financial transactions are temporarily frozen.' };
    }
    if (g.wallet_maintenance_mode) {
      return { allowed: false, code: 'MAINTENANCE_MODE', reason: 'Wallet maintenance mode is currently active.' };
    }
    if (g.deposits_suspended) {
      return {
        allowed: false,
        code: 'DEPOSITS_SUSPENDED',
        reason: g.suspension_banner_message || 'Wallet deposits are temporarily suspended.',
      };
    }
    if (r.depositsDisabled || r.walletStatus !== 'active') {
      return {
        allowed: false,
        code: 'DEPOSIT_RESTRICTED',
        reason: r.restrictionReason || 'Wallet deposits are currently disabled for your account.',
      };
    }
  }

  if (capability === 'withdrawal') {
    if (g.emergency_transaction_freeze) {
      return { allowed: false, code: 'EMERGENCY_FREEZE', reason: 'All financial transactions are temporarily frozen.' };
    }
    if (g.wallet_maintenance_mode) {
      return { allowed: false, code: 'MAINTENANCE_MODE', reason: 'Wallet maintenance mode is currently active.' };
    }
    if (g.withdrawals_suspended) {
      return {
        allowed: false,
        code: 'WITHDRAWALS_SUSPENDED',
        reason: g.suspension_banner_message || 'Wallet withdrawals are temporarily suspended.',
      };
    }
    if (r.withdrawalsDisabled || r.walletStatus !== 'active') {
      return {
        allowed: false,
        code: 'WITHDRAWAL_RESTRICTED',
        reason: r.restrictionReason || 'Wallet withdrawals are currently disabled for your account.',
      };
    }
  }

  return { allowed: true };
}
