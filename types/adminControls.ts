export type AnalyticsTimeframe =
  | 'today'
  | 'yesterday'
  | 'weekly'
  | 'current_month'
  | 'previous_month'
  | 'yearly'
  | 'lifetime'
  | 'custom';

export type AnalyticsGranularity = 'daily' | 'weekly' | 'monthly';

export interface PlatformLiabilities {
  availableWalletsPaise: number;
  lockedWalletsPaise: number;
  directPrizePayoutsPendingPaise: number;
  open1v1EscrowPaise: number;
  totalPlatformLiabilitiesPaise: number;
}

export interface FinancialSeriesPoint {
  bucket: string;
  depositsPaise: number;
  tournamentGrossPaise: number;
  tournamentPrizesPaise: number;
  oneVsOneGrossPaise: number;
  oneVsOneCommissionPaise: number;
  netProfitPaise: number;
}

export interface FinancialAnalyticsSnapshot {
  timeframe: AnalyticsTimeframe;
  startIso: string;
  endIso: string;
  depositsApprovedPaise: number;
  depositsApprovedCount: number;
  depositsPendingPaise: number;
  payoutsDisbursedPaise: number;
  tournamentGrossPaise: number;
  tournamentRefundsPaise: number;
  tournamentPrizesAwardedPaise: number;
  tournamentNetRevenuePaise: number;
  oneVsOneSettledCount: number;
  oneVsOneGrossPaise: number;
  oneVsOneWinnerPayoutsPaise: number;
  oneVsOneCommissionPaise: number;
  oneVsOneRefundsPaise: number;
  bonusRewardPaise: number;
  adminCreditPaise: number;
  adminDebitPaise: number;
  grossCollectionsPaise: number;
  netRevenueProfitPaise: number;
  liabilities: PlatformLiabilities;
  series: FinancialSeriesPoint[];
}

export interface PeriodComparisonKPI {
  todayNetPaise: number;
  yesterdayNetPaise: number;
  dayOverDayPct: number | null;
  currentMonthNetPaise: number;
  previousMonthNetPaise: number;
  monthOverMonthPct: number | null;
  weeklyNetPaise: number;
  yearlyNetPaise: number;
  lifetimeNetPaise: number;
  selectedGrossPct: number | null;
  selectedNetPct: number | null;
}

export interface GlobalFinancialControls {
  deposits_suspended: boolean;
  withdrawals_suspended: boolean;
  tournament_payments_suspended: boolean;
  one_vs_one_payments_suspended: boolean;
  wallet_maintenance_mode: boolean;
  emergency_transaction_freeze: boolean;
  min_deposit_inr: number;
  max_deposit_inr: number;
  min_redemption_inr: number;
  daily_deposit_limit_inr: number | null;
  monthly_deposit_limit_inr: number | null;
  daily_withdrawal_limit_inr: number | null;
  monthly_withdrawal_limit_inr: number | null;
  high_value_adjustment_threshold_inr: number;
  suspension_banner_message: string;
  notify_admins_on_change: boolean;
}

export const DEFAULT_GLOBAL_FINANCIAL_CONTROLS: GlobalFinancialControls = {
  deposits_suspended: false,
  withdrawals_suspended: false,
  tournament_payments_suspended: false,
  one_vs_one_payments_suspended: false,
  wallet_maintenance_mode: false,
  emergency_transaction_freeze: false,
  min_deposit_inr: 10,
  max_deposit_inr: 2000,
  min_redemption_inr: 10,
  daily_deposit_limit_inr: 10000,
  monthly_deposit_limit_inr: 100000,
  daily_withdrawal_limit_inr: 25000,
  monthly_withdrawal_limit_inr: 250000,
  high_value_adjustment_threshold_inr: 5000,
  suspension_banner_message: '',
  notify_admins_on_change: true,
};

export interface WalletDiscrepancyItem {
  walletId: string;
  userId: string;
  playerName: string;
  playerEmail: string | null;
  walletStatus: 'active' | 'frozen' | 'suspended';
  availableBalancePaise: number;
  lockedBalancePaise: number;
  expectedLockedPaise: number;
  lockedDeltaPaise: number;
  totalDepositedPaise: number;
  expectedDepositedPaise: number;
  depositedDeltaPaise: number;
  totalSpentPaise: number;
  expectedSpentPaise: number;
  spentDeltaPaise: number;
  totalEarningsPaise: number;
  expectedEarningsPaise: number;
  earningsDeltaPaise: number;
  hasDiscrepancy: boolean;
}

export interface AdminUserControlRow {
  userId: string;
  displayName: string;
  email: string | null;
  efootballId: string | null;
  whatsappVerified: boolean;
  efootballVerified: boolean;
  accountStatus: 'active' | 'suspended' | 'disabled';
  loginDisabled: boolean;
  tournamentAccessDisabled: boolean;
  oneVsOneDisabled: boolean;
  depositsDisabled: boolean;
  withdrawalsDisabled: boolean;
  chatDisabled: boolean;
  restrictionReason: string | null;
  restrictionExpiresAt: string | null;
  adminNotes: string | null;
  walletStatus: 'active' | 'frozen' | 'suspended';
  availableBalancePaise: number;
  lockedBalancePaise: number;
  totalDepositedPaise: number;
  totalSpentPaise: number;
  totalEarningsPaise: number;
  dailyDepositLimitPaise: number | null;
  monthlyDepositLimitPaise: number | null;
  dailyWithdrawalLimitPaise: number | null;
  monthlyWithdrawalLimitPaise: number | null;
  createdAt: string;
}

export interface UserRestrictionHistoryItem {
  id: string;
  userId: string;
  adminId: string | null;
  adminEmail: string | null;
  actionType: string;
  isPermanent: boolean;
  expiresAt: string | null;
  reason: string;
  adminNotes: string | null;
  previousState: Record<string, unknown>;
  newState: Record<string, unknown>;
  createdAt: string;
}

export interface PlayerFinancialProfileDetail {
  user: AdminUserControlRow;
  transactions: Array<{
    id: string;
    transactionRef: string;
    transactionType: string;
    amountPaise: number;
    amountInr: number;
    status: string;
    referenceType: string;
    referenceId: string | null;
    description: string | null;
    balanceAfterPaise: number | null;
    createdAt: string;
  }>;
  deposits: Array<{
    id: string;
    depositReference: string;
    amountPaise: number;
    status: string;
    utrReference: string;
    createdAt: string;
  }>;
  payouts: Array<{
    id: string;
    payoutReference: string;
    amountPaise: number;
    payoutStatus: string;
    utrReference: string | null;
    createdAt: string;
  }>;
  restrictionHistory: UserRestrictionHistoryItem[];
  discrepancy: WalletDiscrepancyItem | null;
}

export type ApprovalActionType =
  | 'WALLET_CREDIT'
  | 'WALLET_DEBIT'
  | 'BULK_WALLET_MAINTENANCE'
  | 'GLOBAL_FINANCIAL_CONTROLS'
  | 'RECOVERY_RESET'
  | 'REVERSE_ADJUSTMENT';

export interface AdminApprovalRequestRecord {
  id: string;
  requestRef: string;
  actionType: ApprovalActionType;
  targetUserId: string | null;
  targetUserName?: string | null;
  requesterId: string;
  requesterEmail?: string | null;
  requesterRole: string;
  requiredApproverScope: 'financial' | 'super_admin';
  status: 'pending' | 'approved' | 'rejected' | 'executed' | 'cancelled' | 'expired';
  payload: Record<string, unknown>;
  dryRunPreview: Record<string, unknown>;
  reason: string;
  approverId: string | null;
  approverRole: string | null;
  decisionNotes: string | null;
  decidedAt: string | null;
  executedAt: string | null;
  executionResult: Record<string, unknown> | null;
  expiresAt: string;
  createdAt: string;
}

export type RecoveryActionType =
  | 'recalculate_wallet_stats'
  | 'reconcile_wallet_balances'
  | 'resolve_stale_deposits'
  | 'resolve_stale_payouts'
  | 'reset_wallet_limits'
  | 'reset_upi_rotation'
  | 'restore_eligible_restrictions'
  | 'reverse_admin_adjustment';

export interface RecoverySnapshotRecord {
  id: string;
  snapshotRef: string;
  actionType: string;
  executedBy: string;
  executedByEmail?: string | null;
  reason: string;
  beforeSnapshot: Record<string, unknown>;
  afterSummary: Record<string, unknown>;
  createdAt: string;
}

export type FinancialReportType =
  | 'daily_closing'
  | 'monthly_statement'
  | 'player_financial'
  | 'tournament_revenue'
  | 'one_vs_one_revenue'
  | 'pending_liabilities'
  | 'failed_transactions'
  | 'audit_logs';

export interface GeneratedReportResult {
  reportType: FinancialReportType;
  title: string;
  generatedAt: string;
  headers: string[];
  rows: Array<Array<string | number>>;
  csvContent: string;
  excelXmlContent: string;
  filenameBase: string;
}
