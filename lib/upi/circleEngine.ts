import type {
  UpiAccountRecord,
  UpiCircleSettings,
  UpiAnalyticsTimeframe,
  UpiAccountPerformanceRow,
} from '@/types/upiCircle';

export const DEFAULT_UPI_TRANSACTION_LIMIT = 17;

/**
 * Computes remaining approved-transfer capacity for an account in its current cycle.
 */
export function getAccountRemainingCapacity(account: Pick<UpiAccountRecord, 'maxSuccessfulTransactions' | 'verifiedTransactionsCount'>): number {
  return Math.max(0, Number(account.maxSuccessfulTransactions || DEFAULT_UPI_TRANSACTION_LIMIT) - Number(account.verifiedTransactionsCount || 0));
}

/**
 * Checks whether a queued/paused account is currently eligible for selection or activation.
 */
export function isAccountEligibleForActivation(
  account: UpiAccountRecord,
  nowMs: number = Date.now(),
  excludeId?: string | null
): boolean {
  if (excludeId && account.id === excludeId) return false;
  if (account.isArchived) return false;
  if (account.status !== 'queued') return false;
  if (!account.isEnabled) return false;
  if (getAccountRemainingCapacity(account) <= 0) return false;

  if (account.holdUntil) {
    const holdMs = new Date(account.holdUntil).getTime();
    if (!Number.isNaN(holdMs) && holdMs > nowMs) return false;
  }

  return true;
}

/**
 * Deterministic next-account selector matching the PostgreSQL `_pick_next_eligible_upi_account` logic.
 */
export function selectNextEligibleAccount(
  accounts: UpiAccountRecord[],
  currentAccountId: string | null,
  settings: Pick<UpiCircleSettings, 'rotationMode' | 'autoActivate' | 'globalUpiEnabled' | 'emergencyPaused' | 'nextForcedAccountId'>,
  nowMs: number = Date.now()
): UpiAccountRecord | null {
  if (!settings.globalUpiEnabled || settings.emergencyPaused) return null;
  if (!settings.autoActivate || settings.rotationMode === 'manual') return null;

  const currentAccount = currentAccountId
    ? accounts.find((a) => a.id === currentAccountId) || null
    : null;

  // 1. Due scheduled activation takes precedence
  const scheduledReady = accounts
    .filter((a) => {
      if (!isAccountEligibleForActivation(a, nowMs, currentAccountId)) return false;
      if (!a.scheduledActivateAt) return false;
      const schedMs = new Date(a.scheduledActivateAt).getTime();
      return !Number.isNaN(schedMs) && schedMs <= nowMs;
    })
    .sort((a, b) => {
      const sa = new Date(a.scheduledActivateAt!).getTime();
      const sb = new Date(b.scheduledActivateAt!).getTime();
      if (sa !== sb) return sa - sb;
      if (a.priority !== b.priority) return a.priority - b.priority;
      return a.queueOrder - b.queueOrder;
    });

  if (scheduledReady.length > 0) return scheduledReady[0];

  // 2. Forced next account override
  if (settings.nextForcedAccountId && settings.nextForcedAccountId !== currentAccountId) {
    const forced = accounts.find(
      (a) =>
        a.id === settings.nextForcedAccountId &&
        !a.isArchived &&
        (a.status === 'queued' || a.status === 'paused') &&
        getAccountRemainingCapacity(a) > 0 &&
        (!a.holdUntil || new Date(a.holdUntil).getTime() <= nowMs)
    );
    if (forced) return forced;
  }

  const eligible = accounts.filter((a) => isAccountEligibleForActivation(a, nowMs, currentAccountId));
  if (eligible.length === 0) return null;

  // 3. Priority-based strategy
  if (settings.rotationMode === 'priority') {
    return [...eligible].sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (a.queueOrder !== b.queueOrder) return a.queueOrder - b.queueOrder;
      return a.createdAt.localeCompare(b.createdAt);
    })[0];
  }

  // 4. Capacity-based strategy (most remaining transfers first)
  if (settings.rotationMode === 'capacity') {
    return [...eligible].sort((a, b) => {
      const remDiff = getAccountRemainingCapacity(b) - getAccountRemainingCapacity(a);
      if (remDiff !== 0) return remDiff;
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (a.queueOrder !== b.queueOrder) return a.queueOrder - b.queueOrder;
      return a.createdAt.localeCompare(b.createdAt);
    })[0];
  }

  // 5. Sequential / Automatic wrap-around strategy
  if (currentAccount) {
    const forward = eligible
      .filter((a) => a.queueOrder > currentAccount.queueOrder)
      .sort((a, b) => {
        if (a.queueOrder !== b.queueOrder) return a.queueOrder - b.queueOrder;
        if (a.priority !== b.priority) return a.priority - b.priority;
        return a.createdAt.localeCompare(b.createdAt);
      });
    if (forward.length > 0) return forward[0];
  }

  return [...eligible].sort((a, b) => {
    if (a.queueOrder !== b.queueOrder) return a.queueOrder - b.queueOrder;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.createdAt.localeCompare(b.createdAt);
  })[0];
}

/**
 * Evaluates whether approving one more payment crosses a 75%, 90%, or 100% alert threshold.
 */
export function evaluateAccountCapacityThreshold(
  previousCount: number,
  newCount: number,
  maxLimit: number
): 'capacity_75' | 'capacity_90' | 'capacity_100' | null {
  const safeLimit = Math.max(1, maxLimit);
  const oldPct = (previousCount / safeLimit) * 100;
  const newPct = (newCount / safeLimit) * 100;

  if (newCount >= safeLimit && previousCount < safeLimit) return 'capacity_100';
  if (oldPct < 90 && newPct >= 90 && newCount < safeLimit) return 'capacity_90';
  if (oldPct < 75 && newPct >= 75 && newPct < 90) return 'capacity_75';
  return null;
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/**
 * Computes IST-aligned inclusive UTC timestamp bounds for UPI analytics queries.
 */
export function computeUpiAnalyticsDateRange(
  timeframe: UpiAnalyticsTimeframe,
  customFrom?: string | null,
  customTo?: string | null,
  now: Date = new Date()
): { fromIso: string | null; toIso: string | null } {
  if (timeframe === 'lifetime') {
    return { fromIso: null, toIso: null };
  }

  if (timeframe === 'custom') {
    const fromIso = customFrom ? new Date(`${customFrom}T00:00:00+05:30`).toISOString() : null;
    const toIso = customTo ? new Date(`${customTo}T23:59:59.999+05:30`).toISOString() : null;
    return { fromIso, toIso };
  }

  // Derive current date components in IST (+05:30)
  const istNow = new Date(now.getTime() + IST_OFFSET_MS);
  const y = istNow.getUTCFullYear();
  const m = istNow.getUTCMonth();
  const d = istNow.getUTCDate();

  const istDayStartUtc = (year: number, month: number, day: number) =>
    new Date(Date.UTC(year, month, day, 0, 0, 0, 0) - IST_OFFSET_MS);

  const todayStart = istDayStartUtc(y, m, d);

  if (timeframe === 'today') {
    return { fromIso: todayStart.toISOString(), toIso: now.toISOString() };
  }
  if (timeframe === 'yesterday') {
    const yestStart = istDayStartUtc(y, m, d - 1);
    const yestEnd = new Date(todayStart.getTime() - 1);
    return { fromIso: yestStart.toISOString(), toIso: yestEnd.toISOString() };
  }
  if (timeframe === 'last_7_days') {
    const start = istDayStartUtc(y, m, d - 6);
    return { fromIso: start.toISOString(), toIso: now.toISOString() };
  }
  if (timeframe === 'last_30_days') {
    const start = istDayStartUtc(y, m, d - 29);
    return { fromIso: start.toISOString(), toIso: now.toISOString() };
  }
  if (timeframe === 'this_month') {
    const start = istDayStartUtc(y, m, 1);
    return { fromIso: start.toISOString(), toIso: now.toISOString() };
  }
  // previous_month
  const prevStart = istDayStartUtc(y, m - 1, 1);
  const prevEnd = new Date(istDayStartUtc(y, m, 1).getTime() - 1);
  return { fromIso: prevStart.toISOString(), toIso: prevEnd.toISOString() };
}

/**
 * Aggregates approved deposits into per-account performance rows deterministically.
 */
export function buildAccountPerformanceRows(
  accounts: UpiAccountRecord[],
  approvedDeposits: Array<{ upi_account_id?: string | null; amount_paise?: number | null; approved_at?: string | null }>
): UpiAccountPerformanceRow[] {
  const agg = new Map<string, { count: number; sumPaise: number; lastAt: string | null }>();
  for (const dep of approvedDeposits) {
    if (!dep.upi_account_id) continue;
    const prev = agg.get(dep.upi_account_id) || { count: 0, sumPaise: 0, lastAt: null };
    prev.count += 1;
    prev.sumPaise += Number(dep.amount_paise || 0);
    if (dep.approved_at && (!prev.lastAt || dep.approved_at > prev.lastAt)) {
      prev.lastAt = dep.approved_at;
    }
    agg.set(dep.upi_account_id, prev);
  }

  return accounts.map((acc) => {
    const periodStats = agg.get(acc.id);
    const transfers = periodStats ? periodStats.count : acc.totalVerifiedCount;
    const amountInr = periodStats ? periodStats.sumPaise / 100 : acc.totalApprovedAmountInr;
    const maxLim = Math.max(1, acc.maxSuccessfulTransactions);
    const utilization = Math.min(100, Math.round((acc.verifiedTransactionsCount / maxLim) * 100));

    return {
      accountId: acc.id,
      accountCode: acc.accountCode,
      displayName: acc.displayName,
      upiId: acc.upiId,
      status: acc.status,
      totalSuccessfulTransfers: transfers,
      totalApprovedAmountInr: Number(amountInr.toFixed(2)),
      averageTransactionInr: transfers > 0 ? Number((amountInr / transfers).toFixed(2)) : 0,
      firstActivation: acc.firstActivatedAt || null,
      lastActivation: acc.lastActivatedAt || null,
      lastSuccessfulTransfer: periodStats?.lastAt || acc.lastPaymentAt || null,
      totalActiveSeconds: acc.totalActiveSeconds,
      rotationCount: acc.rotationCount,
      capacityUtilizationPct: utilization,
      maxLimit: acc.maxSuccessfulTransactions,
      cycleApprovedCount: acc.verifiedTransactionsCount,
    };
  });
}
