export type UpiAccountStatus =
  | 'draft'
  | 'queued'
  | 'active'
  | 'exhausted'
  | 'completed'
  | 'paused'
  | 'disabled'
  | 'maintenance';

export type UpiRotationMode =
  | 'sequential'
  | 'priority'
  | 'manual'
  | 'automatic'
  | 'capacity';

export type UpiAnalyticsTimeframe =
  | 'today'
  | 'yesterday'
  | 'last_7_days'
  | 'last_30_days'
  | 'this_month'
  | 'previous_month'
  | 'custom'
  | 'lifetime';

export interface UpiAccountRecord {
  id: string;
  accountCode: string;
  displayName: string;
  upiId: string;
  accountHolderName: string;
  phoneNumber?: string | null;
  qrCodeUrl?: string | null;
  status: UpiAccountStatus;
  maxSuccessfulTransactions: number;
  verifiedTransactionsCount: number;
  remainingCapacity: number;
  totalVerifiedCount: number;
  totalApprovedAmountPaise: number;
  totalApprovedAmountInr: number;
  cycleApprovedAmountPaise: number;
  cycleApprovedAmountInr: number;
  rotationCount: number;
  isActive: boolean;
  isEnabled: boolean;
  priority: number;
  queueOrder: number;
  scheduledActivateAt?: string | null;
  holdUntil?: string | null;
  firstActivatedAt?: string | null;
  lastActivatedAt?: string | null;
  lastRotatedAt?: string | null;
  lastPaymentAt?: string | null;
  totalActiveSeconds: number;
  isArchived: boolean;
  notes?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UpiCircleSettings {
  defaultTransactionLimit: number;
  rotationMode: UpiRotationMode;
  autoActivate: boolean;
  skipUnavailable: boolean;
  pauseBetweenRotationsSeconds: number;
  rotationCooldownUntil?: string | null;
  maxActiveAccounts: number;
  globalUpiEnabled: boolean;
  emergencyPaused: boolean;
  emergencyPauseReason?: string | null;
  sessionExpiryMinutes: number;
  nextForcedAccountId?: string | null;
  updatedAt?: string | null;
}

export interface UpiPaymentSession {
  id: string;
  sessionRef: string;
  depositReference: string;
  upiAccountId: string;
  assignedUpiId: string;
  assignedAccountName: string;
  assignedHolderName: string;
  assignedPhoneNumber?: string | null;
  assignedQrUrl?: string | null;
  assignedAccountCode?: string | null;
  expiresAt: string;
  amountInr?: number | null;
}

export interface UpiRotationEvent {
  id: string;
  fromUpiAccountId?: string | null;
  toUpiAccountId?: string | null;
  fromAccountName?: string | null;
  toAccountName?: string | null;
  triggerType: string;
  rotationMode?: string | null;
  verifiedPaymentsAtRotation: number;
  configuredLimit: number;
  triggeredBy?: string | null;
  depositIdTrigger?: string | null;
  notes?: string | null;
  createdAt: string;
}

export interface UpiAdminAlert {
  id: string;
  alertType: string;
  severity: 'info' | 'warning' | 'critical';
  upiAccountId?: string | null;
  depositId?: string | null;
  title: string;
  message: string;
  metadata?: Record<string, any>;
  isAcknowledged: boolean;
  createdAt: string;
}

export interface UpiCircleOverviewKpis {
  totalAccounts: number;
  activeAccounts: number;
  queuedAccounts: number;
  exhaustedAccounts: number;
  completedAccounts: number;
  pausedAccounts: number;
  disabledAccounts: number;
  todaySuccessfulTransfers: number;
  todayCollectionInr: number;
  yesterdayCollectionInr: number;
  weekCollectionInr: number;
  monthCollectionInr: number;
  lifetimeCollectionInr: number;
  pendingDepositAmountInr: number;
  pendingDepositCount: number;
  rejectedDepositAmountInr: number;
  rejectedDepositCount: number;
  currentAccountRemainingCapacity: number;
}

export interface UpiAccountPerformanceRow {
  accountId: string;
  accountCode: string;
  displayName: string;
  upiId: string;
  status: UpiAccountStatus;
  totalSuccessfulTransfers: number;
  totalApprovedAmountInr: number;
  averageTransactionInr: number;
  firstActivation?: string | null;
  lastActivation?: string | null;
  lastSuccessfulTransfer?: string | null;
  totalActiveSeconds: number;
  rotationCount: number;
  capacityUtilizationPct: number;
  maxLimit: number;
  cycleApprovedCount: number;
}

export interface UpiAnalyticsReport {
  timeframe: UpiAnalyticsTimeframe;
  fromIso: string | null;
  toIso: string | null;
  totalSuccessfulDeposits: number;
  totalApprovedAmountInr: number;
  averageDepositInr: number;
  pendingDepositsCount: number;
  pendingDepositsAmountInr: number;
  rejectedDepositsCount: number;
  rejectedDepositsAmountInr: number;
  uniqueCustomers: number;
  totalRotationsInPeriod: number;
  bestPerformingAccountName: string | null;
  bestPerformingAccountAmountInr: number;
  dailySeries: Array<{
    date: string;
    label: string;
    approvedAmountInr: number;
    approvedCount: number;
  }>;
  accountPerformance: UpiAccountPerformanceRow[];
  liabilityNotice: string;
}

export type UpiRecoveryActionType =
  | 'reset_account_capacity'
  | 'reset_exhausted_account'
  | 'reset_all_eligible_accounts'
  | 'rebuild_queue'
  | 'recalculate_counters'
  | 'reconcile_totals'
  | 'repair_states'
  | 'recover_interrupted_rotation'
  | 'verify_wallet_consistency';

export interface UpiRecoveryPreview {
  action: UpiRecoveryActionType;
  title: string;
  description: string;
  affectedCount: number;
  affectedRecords: Array<Record<string, any>>;
  expectedOutcome: string;
  warnings: string[];
}
