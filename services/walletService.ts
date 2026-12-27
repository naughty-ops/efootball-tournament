import 'server-only';
import { createClient, getAuthenticatedUser, getAdminOrAuthClient } from '@/lib/supabase/server';
import { createAdminClient, isServiceRoleConfigured } from '@/lib/supabase/admin';
import {
  WalletOverview,
  WalletTransactionItem,
  PlayerPaymentMethod,
  DecryptedPaymentDetails,
  PrizeDistributionRecord,
  PayoutTransactionRecord,
  MonthlyEarningsPoint,
  PaymentMethodType,
  PayoutStatus,
  TransactionType,
  PlayerNotificationRecord,
  AdminFinancialOverviewStats,
  PerformanceAnalyticsData,
  PerformancePeriod,
  PerformanceDataPoint,
  WalletDepositStatus,
  WalletDepositRecord,
  WalletPaymentSettings,
} from '@/types/wallet';
import {
  generatePaymentProofUrl,
  isValidPaymentProofPublicId,
} from '@/lib/cloudinary/payment-proof';
import {
  encryptSensitiveField,
  decryptSensitiveField,
  maskAccountNumber,
  isValidAccountNumber,
  isValidIfscCode,
  isValidUpiId,
} from '@/lib/wallet/crypto';
import { validateRedemptionAmountInr } from '@/lib/wallet/redemption';

// Format helper
export function paiseToInr(paise: number | bigint): number {
  return Number(paise) / 100;
}

export function inrToPaise(inr: number): bigint {
  return BigInt(Math.round(inr * 100));
}

interface WalletCacheEntry<T> {
  data: T;
  timestamp: number;
}
const walletOverviewCache = new Map<string, WalletCacheEntry<WalletOverview>>();
const walletTransactionsCache = new Map<string, WalletCacheEntry<{ transactions: WalletTransactionItem[]; totalCount: number }>>();
const paymentMethodsCache = new Map<string, WalletCacheEntry<PlayerPaymentMethod[]>>();
const payoutsCache = new Map<string, WalletCacheEntry<PayoutTransactionRecord[]>>();
const adminFinancialOverviewCache = new Map<string, WalletCacheEntry<AdminFinancialOverviewStats>>();
const adminPayoutsCache = new Map<string, WalletCacheEntry<{ payouts: PayoutTransactionRecord[]; totalCount: number }>>();
const adminCompletedTournamentsCache = new Map<string, WalletCacheEntry<any[]>>();

const WALLET_CACHE_TTL_MS = 30 * 1000; // 30s in-memory TTL for instant tab switching

export function invalidateWalletCache(userId?: string) {
  if (userId) {
    walletOverviewCache.delete(userId);
    paymentMethodsCache.delete(userId);
    payoutsCache.delete(userId);
    for (const key of walletTransactionsCache.keys()) {
      if (key.startsWith(userId)) walletTransactionsCache.delete(key);
    }
  } else {
    walletOverviewCache.clear();
    walletTransactionsCache.clear();
    paymentMethodsCache.clear();
    payoutsCache.clear();
  }
  adminFinancialOverviewCache.clear();
  adminPayoutsCache.clear();
  adminCompletedTournamentsCache.clear();
}

/**
 * Resolves the optimal Supabase client for player-scoped wallet operations.
 * 1. If a custom client is explicitly provided, it is returned immediately.
 * 2. In a server context (Server Action / Server Component), attempts to use
 *    `await createClient()`. When authenticated, this uses the user's session
 *    cookies, guaranteeing that Postgres Row Level Security (RLS) policies
 *    (e.g., auth.uid() = user_id) evaluate successfully with the 'authenticated' role.
 * 3. Falls back to `createAdminClient()` if service role is configured or outside request context.
 */
async function getPlayerClient(customClient?: any) {
  if (customClient) return customClient;

  try {
    const user = await getAuthenticatedUser();
    if (user) {
      return await createClient();
    }
  } catch {
    // cookies() unavailable or outside request context
  }

  return await getAdminOrAuthClient();
}

/**
 * Ensures a player wallet record exists for the given user ID.
 */
export async function getOrCreatePlayerWallet(userId: string, customClient?: any): Promise<{ id: string; userId: string }> {
  const client = await getPlayerClient(customClient);
  const now = new Date().toISOString();

  const { data: existing } = await (client.from('player_wallets') as any)
    .select('id, user_id')
    .eq('user_id', userId)
    .maybeSingle();

  if (existing) {
    return { id: existing.id, userId: existing.user_id };
  }

  let { data: created, error } = await (client.from('player_wallets') as any)
    .insert({ user_id: userId, created_at: now, updated_at: now })
    .select('id, user_id')
    .single();

  if ((error || !created) && isServiceRoleConfigured()) {
    const adminFallback = createAdminClient();
    const fallbackRes = await (adminFallback.from('player_wallets') as any)
      .insert({ user_id: userId, created_at: now, updated_at: now })
      .select('id, user_id')
      .single();
    if (!fallbackRes.error && fallbackRes.data) {
      created = fallbackRes.data;
      error = null;
    }
  }

  if (error || !created) {
    // If conflict due to race condition, re-query
    const { data: fallback } = await (client.from('player_wallets') as any)
      .select('id, user_id')
      .eq('user_id', userId)
      .single();
    if (fallback) return { id: fallback.id, userId: fallback.user_id };
    throw new Error(`Failed to initialize wallet: ${error?.message || 'Unknown error'}`);
  }

  return { id: created.id, userId: created.user_id };
}

/**
 * Fetches authoritative live wallet balance & status directly from `player_wallets`,
 * bypassing the 30s in-memory overview cache and failing loudly on database errors.
 */
export async function getPlayerWalletBalanceSnapshot(
  userId: string,
  customClient?: any
): Promise<{
  availableBalancePaise: number;
  availableBalanceInr: number;
  lockedBalancePaise: number;
  lockedBalanceInr: number;
  walletStatus: 'active' | 'frozen' | 'suspended';
}> {
  const client = await getPlayerClient(customClient);
  const wallet = await getOrCreatePlayerWallet(userId, client);
  const { data: walletRow, error } = await (client.from('player_wallets') as any)
    .select('available_balance_paise, locked_balance_paise, status')
    .eq('id', wallet.id)
    .single();

  if (error || !walletRow) {
    throw new Error(error?.message || 'Unable to verify wallet balance.');
  }

  const availableBalancePaise = Number(walletRow.available_balance_paise || 0);
  const lockedBalancePaise = Number(walletRow.locked_balance_paise || 0);
  const walletStatus = (walletRow.status as 'active' | 'frozen' | 'suspended') || 'active';

  return {
    availableBalancePaise,
    availableBalanceInr: paiseToInr(availableBalancePaise),
    lockedBalancePaise,
    lockedBalanceInr: paiseToInr(lockedBalancePaise),
    walletStatus,
  };
}

/**
 * Calculates authoritative financial overview figures from the database.
 * Never trusts frontend or client-supplied amounts.
 */
export async function getPlayerWalletOverview(userId: string, customClient?: any): Promise<WalletOverview> {
  const cached = walletOverviewCache.get(userId);
  if (cached && Date.now() - cached.timestamp < WALLET_CACHE_TTL_MS) {
    return cached.data;
  }

  const defaultOverview: WalletOverview = {
    availableBalancePaise: 0,
    availableBalanceInr: 0,
    lockedBalancePaise: 0,
    lockedBalanceInr: 0,
    totalDepositedPaise: 0,
    totalDepositedInr: 0,
    walletStatus: 'active',
    totalEarningsPaise: 0,
    totalEarningsInr: 0,
    pendingEarningsPaise: 0,
    pendingEarningsInr: 0,
    availablePayoutPaise: 0,
    availablePayoutInr: 0,
    processingPayoutPaise: 0,
    processingPayoutInr: 0,
    totalPaidPaise: 0,
    totalPaidInr: 0,
    unpaidRewardsPaise: 0,
    unpaidRewardsInr: 0,
    nextExpectedPayout: null,
  };

  try {
    const client = await getPlayerClient(customClient);

    // 0. Fetch stored wallet balance and status
    const wallet = await getOrCreatePlayerWallet(userId, client);
    const { data: walletRow } = await (client.from('player_wallets') as any)
      .select('available_balance_paise, locked_balance_paise, total_deposited_paise, status')
      .eq('id', wallet.id)
      .maybeSingle();

    const availableBalancePaise = Number(walletRow?.available_balance_paise || 0);
    const lockedBalancePaise = Number(walletRow?.locked_balance_paise || 0);
    const totalDepositedPaise = Number(walletRow?.total_deposited_paise || 0);
    const walletStatus = (walletRow?.status as 'active' | 'frozen' | 'suspended') || 'active';

    // 1. Total awarded tournament prizes
    const { data: awardedPrizes } = await (client.from('prize_distributions') as any)
      .select('prize_amount_paise')
      .eq('player_id', userId)
      .eq('status', 'awarded');

    let totalEarningsPaise = 0;
    if (awardedPrizes && awardedPrizes.length > 0) {
      totalEarningsPaise = awardedPrizes.reduce(
        (sum: number, row: any) => sum + Number(row.prize_amount_paise || 0),
        0
      );
    }

    // 2. Pending approval tournament prizes
    const { data: pendingPrizes } = await (client.from('prize_distributions') as any)
      .select('prize_amount_paise')
      .eq('player_id', userId)
      .eq('status', 'pending_approval');

    let pendingEarningsPaise = 0;
    if (pendingPrizes && pendingPrizes.length > 0) {
      pendingEarningsPaise = pendingPrizes.reduce(
        (sum: number, row: any) => sum + Number(row.prize_amount_paise || 0),
        0
      );
    }

    // 3. Payout transactions breakdown (Available, Processing, Paid)
    const { data: allPayouts } = await (client.from('payout_transactions') as any)
      .select(`
        id,
        amount_paise,
        amount_inr,
        payout_status,
        deadline_at,
        created_at,
        prize_distribution_id,
        prize_distributions:prize_distribution_id (
          id,
          position_title,
          tournaments:tournament_id (id, name)
        )
      `)
      .eq('player_id', userId)
      .order('deadline_at', { ascending: true, nullsFirst: false });

    let availablePayoutPaise = 0;
    let processingPayoutPaise = 0;
    let totalPaidPaise = 0;
    let nextExpectedPayout: WalletOverview['nextExpectedPayout'] = null;

    const now = new Date();

    if (allPayouts && allPayouts.length > 0) {
      for (const p of allPayouts) {
        const paise = Number(p.amount_paise || 0);
        if (p.payout_status === 'PAID') {
          totalPaidPaise += paise;
        } else if (p.payout_status === 'PROCESSING') {
          processingPayoutPaise += paise;
          if (!nextExpectedPayout) {
            const deadline = p.deadline_at || new Date(new Date(p.created_at).getTime() + 24 * 3600 * 1000).toISOString();
            const tName = p.prize_distributions?.tournaments?.name || 'Tournament Prize';
            nextExpectedPayout = {
              amountInr: Number(p.amount_inr || paiseToInr(paise)),
              deadlineAt: deadline,
              tournamentName: tName,
              status: p.payout_status,
              isOverdue: new Date(deadline).getTime() < now.getTime(),
            };
          }
        } else if (p.payout_status === 'APPROVED' || p.payout_status === 'PENDING' || p.payout_status === 'PENDING_APPROVAL') {
          availablePayoutPaise += paise;
          if (!nextExpectedPayout) {
            const deadline = p.deadline_at || new Date(new Date(p.created_at).getTime() + 24 * 3600 * 1000).toISOString();
            const tName = p.prize_distributions?.tournaments?.name || 'Tournament Prize';
            nextExpectedPayout = {
              amountInr: Number(p.amount_inr || paiseToInr(paise)),
              deadlineAt: deadline,
              tournamentName: tName,
              status: p.payout_status,
              isOverdue: new Date(deadline).getTime() < now.getTime(),
            };
          }
        }
      }
    }

    // Unpaid rewards = Awarded prize money - Total Paid
    const unpaidRewardsPaise = Math.max(0, totalEarningsPaise - totalPaidPaise);

    const overviewResult: WalletOverview = {
      availableBalancePaise,
      availableBalanceInr: paiseToInr(availableBalancePaise),
      lockedBalancePaise,
      lockedBalanceInr: paiseToInr(lockedBalancePaise),
      totalDepositedPaise,
      totalDepositedInr: paiseToInr(totalDepositedPaise),
      walletStatus,
      totalEarningsPaise,
      totalEarningsInr: paiseToInr(totalEarningsPaise),
      pendingEarningsPaise,
      pendingEarningsInr: paiseToInr(pendingEarningsPaise),
      availablePayoutPaise,
      availablePayoutInr: paiseToInr(availablePayoutPaise),
      processingPayoutPaise,
      processingPayoutInr: paiseToInr(processingPayoutPaise),
      totalPaidPaise,
      totalPaidInr: paiseToInr(totalPaidPaise),
      unpaidRewardsPaise,
      unpaidRewardsInr: paiseToInr(unpaidRewardsPaise),
      nextExpectedPayout,
    };
    walletOverviewCache.set(userId, { data: overviewResult, timestamp: Date.now() });
    return overviewResult;
  } catch (err) {
    console.warn('getPlayerWalletOverview: Fallback to default overview due to error:', err);
    return defaultOverview;
  }
}

/**
 * Retrieves paginated transactions from the immutable ledger for a player.
 */
export async function getPlayerWalletTransactions(
  userId: string,
  options?: {
    search?: string;
    type?: string;
    status?: string;
    page?: number;
    pageSize?: number;
  },
  customClient?: any
): Promise<{ transactions: WalletTransactionItem[]; totalCount: number }> {
  try {
    const client = await getPlayerClient(customClient);
    const page = Math.max(1, options?.page || 1);
    const pageSize = Math.max(1, Math.min(100, options?.pageSize || 20));
    const offset = (page - 1) * pageSize;

    let query = (client.from('wallet_transactions') as any)
      .select(
        `
        id,
        transaction_ref,
        wallet_id,
        user_id,
        transaction_type,
        amount_paise,
        amount_inr,
        balance_after_paise,
        status,
        reference_type,
        reference_id,
        tournament_id,
        description,
        idempotency_key,
        created_at,
        tournaments:tournament_id (id, name)
      `,
        { count: 'exact' }
      )
      .eq('user_id', userId);

    if (options?.type && options.type !== 'all') {
      query = query.eq('transaction_type', options.type);
    }

    if (options?.status && options.status !== 'all') {
      query = query.eq('status', options.status);
    }

    if (options?.search && options.search.trim()) {
      const term = `%${options.search.trim()}%`;
      query = query.or(`description.ilike.${term},transaction_ref.ilike.${term}`);
    }

    query = query.order('created_at', { ascending: false }).range(offset, offset + pageSize - 1);

    const { data, count, error } = await query;
    if (error) {
      console.warn('Error fetching wallet transactions:', error);
      return { transactions: [], totalCount: 0 };
    }

    const transactions: WalletTransactionItem[] = (data || []).map((row: any) => ({
      id: row.id,
      transactionRef: row.transaction_ref,
      walletId: row.wallet_id,
      userId: row.user_id,
      transactionType: row.transaction_type,
      amountPaise: Number(row.amount_paise),
      amountInr: Number(row.amount_inr),
      balanceAfterPaise: row.balance_after_paise != null ? Number(row.balance_after_paise) : null,
      balanceAfterInr: row.balance_after_paise != null ? paiseToInr(Number(row.balance_after_paise)) : null,
      status: row.status,
      referenceType: row.reference_type,
      referenceId: row.reference_id,
      tournamentId: row.tournament_id,
      tournamentName: row.tournaments?.name || null,
      description: row.description,
      idempotencyKey: row.idempotency_key,
      createdAt: row.created_at,
    }));

    return { transactions, totalCount: count || 0 };
  } catch (err) {
    console.warn('getPlayerWalletTransactions: Catch error, returning empty:', err);
    return { transactions: [], totalCount: 0 };
  }
}

/**
 * Aggregates monthly earnings and payouts for the performance chart.
 */
export async function getPlayerMonthlyEarnings(userId: string, customClient?: any): Promise<MonthlyEarningsPoint[]> {
  try {
    const client = await getPlayerClient(customClient);

    const { data, error } = await (client.from('wallet_transactions') as any)
      .select('transaction_type, amount_inr, status, created_at')
      .eq('user_id', userId)
      .eq('status', 'completed')
      .order('created_at', { ascending: true });

    if (error || !data || data.length === 0) {
      return [];
    }

    const monthMap = new Map<string, { month: string; yearMonth: string; prizesInr: number; payoutsInr: number }>();

    for (const row of data) {
      const d = new Date(row.created_at);
      const yearMonth = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const month = d.toLocaleDateString('en-US', { month: 'short', year: 'numeric' });

      if (!monthMap.has(yearMonth)) {
        monthMap.set(yearMonth, { month, yearMonth, prizesInr: 0, payoutsInr: 0 });
      }

      const current = monthMap.get(yearMonth)!;
      const amount = Number(row.amount_inr || 0);

      if (row.transaction_type === 'TOURNAMENT_PRIZE' || row.transaction_type === 'BONUS_REWARD' || row.transaction_type === 'ONE_VS_ONE_PRIZE') {
        current.prizesInr += amount;
      } else if (row.transaction_type === 'PAYOUT_COMPLETED') {
        current.payoutsInr += amount;
      }
    }

    return Array.from(monthMap.values()).sort((a, b) => a.yearMonth.localeCompare(b.yearMonth));
  } catch (err) {
    console.warn('getPlayerMonthlyEarnings error:', err);
    return [];
  }
}

/**
 * Calculates authoritative, interactive performance analytics for Day, Week, and Month.
 * Uses 100% real database ledger transactions without fabricated data.
 */
export async function getPlayerPerformanceAnalytics(
  userId: string,
  timeframe: PerformancePeriod = 'month',
  customClient?: any
): Promise<PerformanceAnalyticsData> {
  const client = await getPlayerClient(customClient);

  const { data: rows } = await (client.from('wallet_transactions') as any)
    .select('transaction_type, amount_inr, status, created_at')
    .eq('user_id', userId)
    .eq('status', 'completed')
    .order('created_at', { ascending: true });

  const txs = rows || [];
  const now = new Date();

  if (timeframe === 'day') {
    const todayStr = now.toISOString().slice(0, 10);
    const yesterday = new Date(now.getTime() - 24 * 3600 * 1000);
    const yesterdayStr = yesterday.toISOString().slice(0, 10);

    const hourlyMap = new Map<number, { prizesInr: number; payoutsInr: number }>();
    for (let h = 0; h < 24; h++) {
      hourlyMap.set(h, { prizesInr: 0, payoutsInr: 0 });
    }

    let todayPrizes = 0;
    let todayPayouts = 0;
    let yesterdayPrizes = 0;

    for (const tx of txs) {
      const d = new Date(tx.created_at);
      const dateStr = d.toISOString().slice(0, 10);
      const amt = Number(tx.amount_inr || 0);

      if (dateStr === todayStr) {
        const hour = d.getHours();
        const bucket = hourlyMap.get(hour) || { prizesInr: 0, payoutsInr: 0 };
        if (tx.transaction_type === 'TOURNAMENT_PRIZE' || tx.transaction_type === 'BONUS_REWARD' || tx.transaction_type === 'ONE_VS_ONE_PRIZE') {
          bucket.prizesInr += amt;
          todayPrizes += amt;
        } else if (tx.transaction_type === 'PAYOUT_COMPLETED') {
          bucket.payoutsInr += amt;
          todayPayouts += amt;
        }
        hourlyMap.set(hour, bucket);
      } else if (dateStr === yesterdayStr) {
        if (tx.transaction_type === 'TOURNAMENT_PRIZE' || tx.transaction_type === 'BONUS_REWARD' || tx.transaction_type === 'ONE_VS_ONE_PRIZE') {
          yesterdayPrizes += amt;
        }
      }
    }

    const dataPoints: PerformanceDataPoint[] = [];
    for (let h = 0; h < 24; h++) {
      const b = hourlyMap.get(h)!;
      dataPoints.push({
        key: `hour-${h}`,
        label: `${String(h).padStart(2, '0')}:00`,
        prizesInr: b.prizesInr,
        payoutsInr: b.payoutsInr,
      });
    }

    let comparison = null;
    if (yesterdayPrizes > 0) {
      const diff = todayPrizes - yesterdayPrizes;
      const pct = (diff / yesterdayPrizes) * 100;
      comparison = {
        previousEarningsInr: yesterdayPrizes,
        percentageChange: Number(pct.toFixed(1)),
        isPositive: diff >= 0,
        comparisonLabel: 'vs yesterday',
      };
    }

    return {
      timeframe: 'day',
      totalEarningsInr: todayPrizes,
      totalPayoutsInr: todayPayouts,
      dataPoints,
      comparison,
    };
  }

  if (timeframe === 'week') {
    const days: { dateStr: string; label: string }[] = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 24 * 3600 * 1000);
      const dateStr = d.toISOString().slice(0, 10);
      const label = d.toLocaleDateString('en-US', { weekday: 'short', month: 'numeric', day: 'numeric' });
      days.push({ dateStr, label });
    }

    const dayMap = new Map<string, { prizesInr: number; payoutsInr: number }>();
    for (const d of days) {
      dayMap.set(d.dateStr, { prizesInr: 0, payoutsInr: 0 });
    }

    const prevWeekStart = new Date(now.getTime() - 14 * 24 * 3600 * 1000);
    const prevWeekEnd = new Date(now.getTime() - 7 * 24 * 3600 * 1000);

    let weekPrizes = 0;
    let weekPayouts = 0;
    let prevWeekPrizes = 0;

    for (const tx of txs) {
      const txDate = new Date(tx.created_at);
      const dateStr = txDate.toISOString().slice(0, 10);
      const amt = Number(tx.amount_inr || 0);

      if (dayMap.has(dateStr)) {
        const bucket = dayMap.get(dateStr)!;
        if (tx.transaction_type === 'TOURNAMENT_PRIZE' || tx.transaction_type === 'BONUS_REWARD' || tx.transaction_type === 'ONE_VS_ONE_PRIZE') {
          bucket.prizesInr += amt;
          weekPrizes += amt;
        } else if (tx.transaction_type === 'PAYOUT_COMPLETED') {
          bucket.payoutsInr += amt;
          weekPayouts += amt;
        }
      } else if (txDate >= prevWeekStart && txDate < prevWeekEnd) {
        if (tx.transaction_type === 'TOURNAMENT_PRIZE' || tx.transaction_type === 'BONUS_REWARD' || tx.transaction_type === 'ONE_VS_ONE_PRIZE') {
          prevWeekPrizes += amt;
        }
      }
    }

    const dataPoints: PerformanceDataPoint[] = days.map((d) => {
      const b = dayMap.get(d.dateStr)!;
      return {
        key: d.dateStr,
        label: d.label,
        prizesInr: b.prizesInr,
        payoutsInr: b.payoutsInr,
      };
    });

    let comparison = null;
    if (prevWeekPrizes > 0) {
      const diff = weekPrizes - prevWeekPrizes;
      const pct = (diff / prevWeekPrizes) * 100;
      comparison = {
        previousEarningsInr: prevWeekPrizes,
        percentageChange: Number(pct.toFixed(1)),
        isPositive: diff >= 0,
        comparisonLabel: 'vs previous week',
      };
    }

    return {
      timeframe: 'week',
      totalEarningsInr: weekPrizes,
      totalPayoutsInr: weekPayouts,
      dataPoints,
      comparison,
    };
  }

  // Month timeframe: Last 30 days
  const days: { dateStr: string; label: string }[] = [];
  for (let i = 29; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 24 * 3600 * 1000);
    const dateStr = d.toISOString().slice(0, 10);
    const label = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    days.push({ dateStr, label });
  }

  const monthDayMap = new Map<string, { prizesInr: number; payoutsInr: number }>();
  for (const d of days) {
    monthDayMap.set(d.dateStr, { prizesInr: 0, payoutsInr: 0 });
  }

  const prevMonthStart = new Date(now.getTime() - 60 * 24 * 3600 * 1000);
  const prevMonthEnd = new Date(now.getTime() - 30 * 24 * 3600 * 1000);

  let monthPrizes = 0;
  let monthPayouts = 0;
  let prevMonthPrizes = 0;

  for (const tx of txs) {
    const txDate = new Date(tx.created_at);
    const dateStr = txDate.toISOString().slice(0, 10);
    const amt = Number(tx.amount_inr || 0);

    if (monthDayMap.has(dateStr)) {
      const bucket = monthDayMap.get(dateStr)!;
      if (tx.transaction_type === 'TOURNAMENT_PRIZE' || tx.transaction_type === 'BONUS_REWARD' || tx.transaction_type === 'ONE_VS_ONE_PRIZE') {
        bucket.prizesInr += amt;
        monthPrizes += amt;
      } else if (tx.transaction_type === 'PAYOUT_COMPLETED') {
        bucket.payoutsInr += amt;
        monthPayouts += amt;
      }
    } else if (txDate >= prevMonthStart && txDate < prevMonthEnd) {
      if (tx.transaction_type === 'TOURNAMENT_PRIZE' || tx.transaction_type === 'BONUS_REWARD' || tx.transaction_type === 'ONE_VS_ONE_PRIZE') {
        prevMonthPrizes += amt;
      }
    }
  }

  const dataPoints: PerformanceDataPoint[] = days.map((d) => {
    const b = monthDayMap.get(d.dateStr)!;
    return {
      key: d.dateStr,
      label: d.label,
      prizesInr: b.prizesInr,
      payoutsInr: b.payoutsInr,
    };
  });

  let comparison = null;
  if (prevMonthPrizes > 0) {
    const diff = monthPrizes - prevMonthPrizes;
    const pct = (diff / prevMonthPrizes) * 100;
    comparison = {
      previousEarningsInr: prevMonthPrizes,
      percentageChange: Number(pct.toFixed(1)),
      isPositive: diff >= 0,
      comparisonLabel: 'vs previous month',
    };
  }

  return {
    timeframe: 'month',
    totalEarningsInr: monthPrizes,
    totalPayoutsInr: monthPayouts,
    dataPoints,
    comparison,
  };
}

/**
 * Retrieves player payment methods with masked account numbers.
 * Plaintext and encrypted account numbers are never returned here.
 */
export async function getPlayerPaymentMethods(userId: string, customClient?: any): Promise<PlayerPaymentMethod[]> {
  const cached = paymentMethodsCache.get(userId);
  if (cached && Date.now() - cached.timestamp < WALLET_CACHE_TTL_MS) {
    return cached.data;
  }

  try {
    const client = await getPlayerClient(customClient);

    const { data, error } = await (client.from('player_payment_methods') as any)
      .select('id, user_id, payment_method_type, account_holder_name, bank_name, masked_account_number, ifsc_code, upi_id, is_preferred, created_at, updated_at')
      .eq('user_id', userId)
      .order('is_preferred', { ascending: false });

    if (error) {
      console.warn('Error fetching player payment methods with client, trying admin fallback:', error);
      if (isServiceRoleConfigured()) {
        const adminClient = createAdminClient();
        const { data: adminData } = await (adminClient.from('player_payment_methods') as any)
          .select('id, user_id, payment_method_type, account_holder_name, bank_name, masked_account_number, ifsc_code, upi_id, is_preferred, created_at, updated_at')
          .eq('user_id', userId)
          .order('is_preferred', { ascending: false });
        if (adminData) {
          const fallbackMapped: PlayerPaymentMethod[] = adminData.map((m: any) => ({
            id: m.id,
            userId: m.user_id,
            paymentMethodType: m.payment_method_type,
            accountHolderName: m.account_holder_name,
            bankName: m.bank_name,
            maskedAccountNumber: m.masked_account_number,
            ifscCode: m.ifsc_code,
            upiId: m.upi_id,
            isPreferred: Boolean(m.is_preferred),
            createdAt: m.created_at,
            updatedAt: m.updated_at,
          }));
          paymentMethodsCache.set(userId, { data: fallbackMapped, timestamp: Date.now() });
          return fallbackMapped;
        }
      }
      return [];
    }

    if (!data) {
      return [];
    }

    const result: PlayerPaymentMethod[] = data.map((m: any) => ({
      id: m.id,
      userId: m.user_id,
      paymentMethodType: m.payment_method_type,
      accountHolderName: m.account_holder_name,
      bankName: m.bank_name,
      maskedAccountNumber: m.masked_account_number,
      ifscCode: m.ifsc_code,
      upiId: m.upi_id,
      isPreferred: Boolean(m.is_preferred),
      createdAt: m.created_at,
      updatedAt: m.updated_at,
    }));
    paymentMethodsCache.set(userId, { data: result, timestamp: Date.now() });
    return result;
  } catch (err) {
    console.warn('getPlayerPaymentMethods error:', err);
    return [];
  }
}

/**
 * Saves or updates Bank Account details for a player.
 * Encrypts account number server-side using AES-256-GCM.
 */
export async function savePlayerBankAccount(
  userId: string,
  params: {
    accountHolderName: string;
    bankName: string;
    accountNumber: string;
    confirmAccountNumber: string;
    ifscCode: string;
    isPreferred?: boolean;
  },
  customClient?: any
): Promise<{ success: boolean; error?: string }> {
  const holder = params.accountHolderName?.trim();
  const bank = params.bankName?.trim();
  const acc = params.accountNumber?.replace(/[\s-]/g, '');
  const confirmAcc = params.confirmAccountNumber?.replace(/[\s-]/g, '');
  const ifsc = params.ifscCode?.trim().toUpperCase();

  if (!holder || holder.length < 2) {
    return { success: false, error: 'Valid Account Holder Name is required (minimum 2 characters).' };
  }
  if (!bank || bank.length < 2) {
    return { success: false, error: 'Valid Bank Name is required.' };
  }
  if (!acc || !isValidAccountNumber(acc)) {
    return { success: false, error: 'Valid Bank Account Number is required (9 to 18 digits).' };
  }
  if (acc !== confirmAcc) {
    return { success: false, error: 'Account numbers do not match. Please verify and re-enter.' };
  }
  if (!ifsc || !isValidIfscCode(ifsc)) {
    return { success: false, error: 'Invalid IFSC code format. Expected 11 characters (e.g. SBIN0001234).' };
  }

  const encryptedAccount = encryptSensitiveField(acc);
  const maskedAccount = maskAccountNumber(acc);
  const isPreferred = params.isPreferred ?? false;
  const now = new Date().toISOString();
  const client = await getPlayerClient(customClient);

  if (isPreferred) {
    await (client.from('player_payment_methods') as any)
      .update({ is_preferred: false, updated_at: now })
      .eq('user_id', userId);
  }

  let { error } = await (client.from('player_payment_methods') as any).upsert(
    {
      user_id: userId,
      payment_method_type: 'bank_account',
      account_holder_name: holder,
      bank_name: bank,
      encrypted_account_number: encryptedAccount,
      masked_account_number: maskedAccount,
      ifsc_code: ifsc,
      is_preferred: isPreferred,
      updated_at: now,
    },
    { onConflict: 'user_id,payment_method_type' }
  );

  if (error && isServiceRoleConfigured()) {
    const adminFallback = createAdminClient();
    const fallbackRes = await (adminFallback.from('player_payment_methods') as any).upsert(
      {
        user_id: userId,
        payment_method_type: 'bank_account',
        account_holder_name: holder,
        bank_name: bank,
        encrypted_account_number: encryptedAccount,
        masked_account_number: maskedAccount,
        ifsc_code: ifsc,
        is_preferred: isPreferred,
        updated_at: now,
      },
      { onConflict: 'user_id,payment_method_type' }
    );
    error = fallbackRes.error;
  }

  if (error) {
    console.error('Failed to save bank account:', error);
    return { success: false, error: error.message || 'Failed to save bank account details.' };
  }

  paymentMethodsCache.delete(userId);
  invalidateWalletCache(userId);

  // Audit log (never records plaintext or encrypted account number)
  try {
    await (client.from('financial_audit_logs') as any).insert({
      actor_id: userId,
      action: 'SAVE_BANK_ACCOUNT',
      target_type: 'player_payment_methods',
      target_id: userId,
      new_state: {
        payment_method_type: 'bank_account',
        bank_name: bank,
        masked_account_number: maskedAccount,
        ifsc_code: ifsc,
        is_preferred: isPreferred,
      },
    });
  } catch (auditErr) {
    console.warn('Audit log write error:', auditErr);
  }

  return { success: true };
}

/**
 * Saves or updates UPI / Google Pay details for a player.
 */
export async function savePlayerUpiDetails(
  userId: string,
  params: {
    upiId: string;
    confirmUpiId: string;
    isPreferred?: boolean;
  },
  customClient?: any
): Promise<{ success: boolean; error?: string }> {
  const upi = params.upiId?.trim().toLowerCase();
  const confirmUpi = params.confirmUpiId?.trim().toLowerCase();

  if (!upi || !isValidUpiId(upi)) {
    return { success: false, error: 'Invalid UPI ID format. Expected format: username@bank (e.g. player@okaxis).' };
  }
  if (upi !== confirmUpi) {
    return { success: false, error: 'UPI IDs do not match. Please verify and re-enter.' };
  }

  const isPreferred = params.isPreferred ?? false;
  const now = new Date().toISOString();
  const client = await getPlayerClient(customClient);

  if (isPreferred) {
    await (client.from('player_payment_methods') as any)
      .update({ is_preferred: false, updated_at: now })
      .eq('user_id', userId);
  }

  let { error } = await (client.from('player_payment_methods') as any).upsert(
    {
      user_id: userId,
      payment_method_type: 'upi',
      upi_id: upi,
      is_preferred: isPreferred,
      updated_at: now,
    },
    { onConflict: 'user_id,payment_method_type' }
  );

  if (error && isServiceRoleConfigured()) {
    const adminFallback = createAdminClient();
    const fallbackRes = await (adminFallback.from('player_payment_methods') as any).upsert(
      {
        user_id: userId,
        payment_method_type: 'upi',
        upi_id: upi,
        is_preferred: isPreferred,
        updated_at: now,
      },
      { onConflict: 'user_id,payment_method_type' }
    );
    error = fallbackRes.error;
  }

  if (error) {
    console.error('Failed to save UPI details:', error);
    return { success: false, error: error.message || 'Failed to save UPI details.' };
  }

  paymentMethodsCache.delete(userId);
  invalidateWalletCache(userId);

  // Audit log
  try {
    await (client.from('financial_audit_logs') as any).insert({
      actor_id: userId,
      action: 'SAVE_UPI_DETAILS',
      target_type: 'player_payment_methods',
      target_id: userId,
      new_state: {
        payment_method_type: 'upi',
        upi_id: upi,
        is_preferred: isPreferred,
      },
    });
  } catch (auditErr) {
    console.warn('Audit log write error:', auditErr);
  }

  return { success: true };
}

/**
 * Switches the player's preferred payout method between Bank Account and UPI.
 */
export async function setPreferredPaymentMethod(
  userId: string,
  paymentMethodType: PaymentMethodType,
  customClient?: any
): Promise<{ success: boolean; error?: string }> {
  const client = await getPlayerClient(customClient);
  const now = new Date().toISOString();

  // Reset all
  await (client.from('player_payment_methods') as any)
    .update({ is_preferred: false, updated_at: now })
    .eq('user_id', userId);

  // Set selected
  let { error } = await (client.from('player_payment_methods') as any)
    .update({ is_preferred: true, updated_at: now })
    .eq('user_id', userId)
    .eq('payment_method_type', paymentMethodType);

  if (error && isServiceRoleConfigured()) {
    const adminFallback = createAdminClient();
    const fallbackRes = await (adminFallback.from('player_payment_methods') as any)
      .update({ is_preferred: true, updated_at: now })
      .eq('user_id', userId)
      .eq('payment_method_type', paymentMethodType);
    error = fallbackRes.error;
  }

  if (error) {
    console.error('Failed to update preferred payment method:', error);
    return { success: false, error: error.message || 'Failed to update preferred payment method.' };
  }

  paymentMethodsCache.delete(userId);
  invalidateWalletCache(userId);

  try {
    await (client.from('financial_audit_logs') as any).insert({
      actor_id: userId,
      action: 'SET_PREFERRED_PAYMENT_METHOD',
      target_type: 'player_payment_methods',
      target_id: userId,
      new_state: { preferred_method: paymentMethodType },
    });
  } catch (auditErr) {
    console.warn('Audit log write error:', auditErr);
  }

  return { success: true };
}

/**
 * Retrieves player's payout history with 24-hour SLA tracking and payment details.
 */
export async function getPlayerPayouts(userId: string, customClient?: any): Promise<PayoutTransactionRecord[]> {
  const cached = payoutsCache.get(userId);
  if (cached && Date.now() - cached.timestamp < WALLET_CACHE_TTL_MS) {
    return cached.data;
  }

  try {
    const client = await getPlayerClient(customClient);

    let { data, error } = await (client.from('payout_transactions') as any)
      .select(`
        id,
        payout_reference,
        player_id,
        prize_distribution_id,
        amount_paise,
        amount_inr,
        payment_method_id,
        payment_method_type,
        payout_status,
        utr_reference,
        processed_by,
        paid_at,
        eligible_at,
        deadline_at,
        receipt_url,
        receipt_reference,
        failure_reason,
        created_at,
        updated_at
      `)
      .eq('player_id', userId)
      .order('created_at', { ascending: false });

    if (error && isServiceRoleConfigured()) {
      const adminFallback = createAdminClient();
      const fallbackRes = await (adminFallback.from('payout_transactions') as any)
        .select(`
          id,
          payout_reference,
          player_id,
          prize_distribution_id,
          amount_paise,
          amount_inr,
          payment_method_id,
          payment_method_type,
          payout_status,
          utr_reference,
          processed_by,
          paid_at,
          eligible_at,
          deadline_at,
          receipt_url,
          receipt_reference,
          failure_reason,
          created_at,
          updated_at
        `)
        .eq('player_id', userId)
        .order('created_at', { ascending: false });
      if (!fallbackRes.error && fallbackRes.data) {
        data = fallbackRes.data;
        error = null;
      }
    }

    if (error || !data) {
      return [];
    }

    // Gather prize distribution ids to fetch tournament names and positions
    const distIds = data.map((r: any) => r.prize_distribution_id).filter(Boolean);
    const tournamentMap = new Map<string, { name: string; positionTitle: string }>();

    if (distIds.length > 0) {
      const { data: dists } = await (client.from('prize_distributions') as any)
        .select('id, position_title, tournament_id, tournaments:tournament_id (id, name)')
        .in('id', distIds);

      if (dists) {
        for (const d of dists) {
          tournamentMap.set(d.id, {
            name: d.tournaments?.name || 'Tournament',
            positionTitle: d.position_title || 'Winner',
          });
        }
      }
    }

    // Gather payment methods to show masked bank/UPI
    const pmIds = data.map((r: any) => r.payment_method_id).filter(Boolean);
    const pmMap = new Map<string, any>();
    if (pmIds.length > 0) {
      const { data: pms } = await (client.from('player_payment_methods') as any)
        .select('id, payment_method_type, account_holder_name, bank_name, masked_account_number, ifsc_code, upi_id')
        .in('id', pmIds);
      if (pms) {
        for (const pm of pms) {
          pmMap.set(pm.id, pm);
        }
      }
    }

    const result: PayoutTransactionRecord[] = data.map((row: any) => {
      const distInfo = row.prize_distribution_id ? tournamentMap.get(row.prize_distribution_id) : null;
      const pm = row.payment_method_id ? pmMap.get(row.payment_method_id) : null;

      let paymentDetails: DecryptedPaymentDetails | null = null;
      if (pm) {
        paymentDetails = {
          id: pm.id,
          paymentMethodType: pm.payment_method_type,
          accountHolderName: pm.account_holder_name,
          bankName: pm.bank_name,
          maskedAccountNumber: pm.masked_account_number,
          ifscCode: pm.ifsc_code,
          upiId: pm.upi_id,
          isPreferred: false,
        };
      }

      return {
        id: row.id,
        payoutReference: row.payout_reference,
        playerId: row.player_id,
        prizeDistributionId: row.prize_distribution_id,
        tournamentName: distInfo?.name || null,
        positionTitle: distInfo?.positionTitle || null,
        amountPaise: Number(row.amount_paise),
        amountInr: Number(row.amount_inr),
        paymentMethodId: row.payment_method_id,
        paymentMethodType: row.payment_method_type,
        payoutStatus: row.payout_status,
        utrReference: null, // Admin details / UTR kept internal and not shared to users
        processedBy: null, // Admin user ID kept internal
        paidAt: row.paid_at,
        eligibleAt: row.eligible_at || row.created_at,
        deadlineAt: row.deadline_at || new Date(new Date(row.created_at).getTime() + 24 * 3600 * 1000).toISOString(),
        receiptUrl: row.receipt_url,
        receiptReference: row.receipt_reference,
        failureReason: row.failure_reason,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        paymentDetails,
      };
    });
    payoutsCache.set(userId, { data: result, timestamp: Date.now() });
    return result;
  } catch (err) {
    console.warn('getPlayerPayouts error:', err);
    return [];
  }
}

/**
 * Player requests an amount to redeem from their available wallet balance.
 * Atomically locks the balance, creates a payout transaction, and opens a
 * dedicated Redemption Request Support Ticket for administrator processing and tracking.
 */
export async function requestPlayerWalletRedemption(
  userId: string,
  params: {
    amountInr: number;
    paymentMethodId?: string;
    upiId?: string;
    notes?: string;
  }
): Promise<{
  success: boolean;
  error?: string;
  ticketId?: string;
  ticketNumber?: string;
  payoutReference?: string;
  amountInr?: number;
  destination?: string;
  newAvailableBalanceInr?: number;
}> {
  try {
    const amountCheck = validateRedemptionAmountInr(params.amountInr);
    if (!amountCheck.valid) {
      return { success: false, error: amountCheck.error };
    }

    const adminClient = createAdminClient();
    const { data, error } = await (adminClient.rpc as any)('request_wallet_redemption', {
      p_user_id: userId,
      p_amount_inr: amountCheck.normalizedInr,
      p_payment_method_id: params.paymentMethodId || null,
      p_upi_id: params.upiId ? params.upiId.trim() : null,
      p_notes: params.notes ? params.notes.trim() : null,
    });

    if (error) {
      console.error('[requestPlayerWalletRedemption] RPC Error:', error);
      return { success: false, error: error.message };
    }

    if (!data?.success) {
      return { success: false, error: data?.error || 'Redemption request failed.' };
    }

    invalidateWalletCache(userId);

    return {
      success: true,
      ticketId: data.ticketId,
      ticketNumber: data.ticketNumber,
      payoutReference: data.payoutReference,
      amountInr: data.amountInr,
      destination: data.destination,
      newAvailableBalanceInr: data.newAvailableBalanceInr,
    };
  } catch (err: any) {
    console.error('[requestPlayerWalletRedemption] Unexpected error:', err);
    return { success: false, error: err.message || 'Failed to submit redemption request.' };
  }
}

/**
 * Player requests a manual prize payout / balance redemption.
 */
export async function requestPlayerPayout(
  userId: string,
  params?: {
    amountInr?: number;
    paymentMethodId?: string;
    upiId?: string;
    notes?: string;
  }
): Promise<{ success: boolean; error?: string; payoutReference?: string; ticketNumber?: string; ticketId?: string }> {
  if (params?.amountInr === undefined) {
    // When omitted, claim the full available balance
    const overview = await getPlayerWalletOverview(userId);
    const availableCheck = validateRedemptionAmountInr(overview.availableBalanceInr);
    if (!availableCheck.valid) {
      return {
        success: false,
        error:
          overview.availableBalanceInr < 10
            ? 'Insufficient available balance to redeem (Minimum ₹10).'
            : availableCheck.error,
      };
    }
    return requestPlayerWalletRedemption(userId, {
      amountInr: availableCheck.normalizedInr,
      paymentMethodId: params?.paymentMethodId,
      upiId: params?.upiId,
      notes: params?.notes,
    });
  }

  return requestPlayerWalletRedemption(userId, {
    amountInr: params.amountInr,
    paymentMethodId: params.paymentMethodId,
    upiId: params.upiId,
    notes: params.notes,
  });
}

/**
 * ============================================================================
 * ADMIN SERVICES (PRIZE DISTRIBUTION & DIRECT PAYOUT OPERATIONS)
 * ============================================================================
 */

export async function getAdminFinancialOverview(customClient?: any): Promise<AdminFinancialOverviewStats> {
  const cached = adminFinancialOverviewCache.get('overview');
  if (cached && Date.now() - cached.timestamp < WALLET_CACHE_TTL_MS) {
    return cached.data;
  }

  const adminClient = await getAdminOrAuthClient(customClient);
  const now = new Date();

  const [awardedRes, pendingRes, payoutsRes] = await Promise.all([
    (adminClient.from('prize_distributions') as any).select('prize_amount_paise').eq('status', 'awarded'),
    (adminClient.from('prize_distributions') as any).select('prize_amount_paise').eq('status', 'pending_approval'),
    (adminClient.from('payout_transactions') as any).select('amount_paise, payout_status, deadline_at, created_at'),
  ]);

  if (awardedRes.error || pendingRes.error || payoutsRes.error) {
    const err = awardedRes.error || pendingRes.error || payoutsRes.error;
    console.error('[getAdminFinancialOverview] Database error:', err);
    throw new Error(`Failed to load financial overview: ${err?.message || 'Database query failed'}`);
  }

  let totalPrizeAwardedPaise = 0;
  if (awardedRes.data) {
    totalPrizeAwardedPaise = awardedRes.data.reduce(
      (sum: number, r: any) => sum + Number(r.prize_amount_paise || 0),
      0
    );
  }

  let pendingApprovalPaise = 0;
  if (pendingRes.data) {
    pendingApprovalPaise = pendingRes.data.reduce(
      (sum: number, r: any) => sum + Number(r.prize_amount_paise || 0),
      0
    );
  }

  let totalPaidPaise = 0;
  let approvedUnpaidPaise = 0;
  let processingPayoutsPaise = 0;
  let pendingPayoutsCount = 0;
  let processingPayoutsCount = 0;
  let paidPayoutsCount = 0;
  let rejectedPayoutsCount = 0;
  let failedPayoutsCount = 0;
  let overduePayoutsCount = 0;
  let dueSoonPayoutsCount = 0;
  let urgentPayoutsCount = 0;

  if (payoutsRes.data) {
    for (const p of payoutsRes.data) {
      const paise = Number(p.amount_paise || 0);
      const deadline = p.deadline_at ? new Date(p.deadline_at) : new Date(new Date(p.created_at).getTime() + 24 * 3600 * 1000);
      const msRemaining = deadline.getTime() - now.getTime();

      if (p.payout_status === 'PAID') {
        totalPaidPaise += paise;
        paidPayoutsCount++;
      } else if (p.payout_status === 'PROCESSING') {
        processingPayoutsPaise += paise;
        processingPayoutsCount++;
        if (msRemaining < 0) {
          overduePayoutsCount++;
        } else if (msRemaining <= 3600 * 1000) {
          urgentPayoutsCount++;
        } else if (msRemaining <= 6 * 3600 * 1000) {
          dueSoonPayoutsCount++;
        }
      } else if (p.payout_status === 'APPROVED' || p.payout_status === 'PENDING' || p.payout_status === 'PENDING_APPROVAL') {
        approvedUnpaidPaise += paise;
        pendingPayoutsCount++;
        if (msRemaining < 0) {
          overduePayoutsCount++;
        } else if (msRemaining <= 3600 * 1000) {
          urgentPayoutsCount++;
        } else if (msRemaining <= 6 * 3600 * 1000) {
          dueSoonPayoutsCount++;
        }
      } else if (p.payout_status === 'REJECTED') {
        rejectedPayoutsCount++;
      } else if (p.payout_status === 'FAILED') {
        failedPayoutsCount++;
        if (msRemaining < 0) {
          overduePayoutsCount++;
        }
      }
    }
  }

  const totalOutstandingPaise = Math.max(0, totalPrizeAwardedPaise - totalPaidPaise);

  const result: AdminFinancialOverviewStats = {
    totalPrizeAwardedPaise,
    totalPrizeAwardedInr: paiseToInr(totalPrizeAwardedPaise),
    pendingApprovalPaise,
    pendingApprovalInr: paiseToInr(pendingApprovalPaise),
    approvedUnpaidPaise,
    approvedUnpaidInr: paiseToInr(approvedUnpaidPaise),
    processingPayoutsPaise,
    processingPayoutsInr: paiseToInr(processingPayoutsPaise),
    totalPaidPaise,
    totalPaidInr: paiseToInr(totalPaidPaise),
    failedPayoutsCount,
    overduePayoutsCount,
    totalOutstandingPaise,
    totalOutstandingInr: paiseToInr(totalOutstandingPaise),
    pendingPayoutsCount,
    processingPayoutsCount,
    paidPayoutsCount,
    rejectedPayoutsCount,
    dueSoonPayoutsCount,
    urgentPayoutsCount,
  };

  adminFinancialOverviewCache.set('overview', { data: result, timestamp: Date.now() });
  return result;
}

/**
 * Retrieves tournaments ready for prize distribution (completed tournaments with winners).
 */
export async function getTournamentsForPrizeDistribution(customClient?: any): Promise<any[]> {
  const cached = adminCompletedTournamentsCache.get('completed');
  if (cached && Date.now() - cached.timestamp < WALLET_CACHE_TTL_MS) {
    return cached.data;
  }

  const adminClient = await getAdminOrAuthClient(customClient);

  const { data, error } = await (adminClient.from('tournaments') as any)
    .select(`
      id,
      name,
      status,
      format,
      prize_pool_paise,
      first_place_prize_paise,
      second_place_prize_paise,
      third_place_prize_paise,
      prize_distribution,
      champion_id,
      runner_up_id,
      third_place_id,
      completed_at,
      created_at
    `)
    .eq('status', 'completed')
    .order('completed_at', { ascending: false });

  if (error || !data) {
    return [];
  }

  // Auto-heal missing runner_up_id or champion_id from concluded final matches
  const missingPodiumTournaments = data.filter((t: any) => !t.runner_up_id || !t.champion_id);
  if (missingPodiumTournaments.length > 0) {
    const tIds = missingPodiumTournaments.map((t: any) => t.id);
    const { data: finalMatches } = await (adminClient.from('matches') as any)
      .select('id, tournament_id, participant_a, participant_b, winner_id, status')
      .in('tournament_id', tIds)
      .is('next_match_id', null)
      .is('group_id', null)
      .in('status', ['completed', 'walkover']);

    if (finalMatches && finalMatches.length > 0) {
      for (const fm of finalMatches) {
        const t = data.find((x: any) => x.id === fm.tournament_id);
        if (t) {
          const winId = fm.winner_id || t.champion_id;
          if (winId) {
            const runnerUpId = fm.participant_a === winId ? fm.participant_b : fm.participant_a;
            if (!t.champion_id) t.champion_id = winId;
            if (!t.runner_up_id && runnerUpId) t.runner_up_id = runnerUpId;

            // Persist healed IDs back to the database
            await (adminClient.from('tournaments') as any)
              .update({
                champion_id: t.champion_id,
                runner_up_id: t.runner_up_id,
                updated_at: new Date().toISOString(),
              })
              .eq('id', t.id);
          }
        }
      }
    }
  }

  // Gather participant IDs
  const allParticipantIds = [
    ...new Set(
      data.flatMap((t: any) => [t.champion_id, t.runner_up_id, t.third_place_id]).filter(Boolean)
    ),
  ];

  const participantMap = new Map<string, any>();
  if (allParticipantIds.length > 0) {
    const { data: participants } = await (adminClient.from('participants') as any)
      .select('id, username, real_name, user_id')
      .in('id', allParticipantIds);
    if (participants) {
      for (const p of participants) {
        participantMap.set(p.id, p);
      }
    }
  }

  // Check which tournaments already have distributions
  const tournamentIds = data.map((t: any) => t.id);
  const { data: existingDistributions } = await (adminClient.from('prize_distributions') as any)
    .select('tournament_id, position, status')
    .in('tournament_id', tournamentIds);

  const distributedMap = new Map<string, Set<number>>();
  if (existingDistributions) {
    for (const d of existingDistributions) {
      if (d.status === 'awarded') {
        const set = distributedMap.get(d.tournament_id) || new Set<number>();
        set.add(Number(d.position));
        distributedMap.set(d.tournament_id, set);
      }
    }
  }

  const result = data.map((t: any) => {
    const champion = t.champion_id ? participantMap.get(t.champion_id) || null : null;
    const runner_up = t.runner_up_id ? participantMap.get(t.runner_up_id) || null : null;
    const third_place = t.third_place_id ? participantMap.get(t.third_place_id) || null : null;

    const firstPrize = Number(t.first_place_prize_paise || t.prize_distribution?.first?.paise || 0);
    const secondPrize = Number(t.second_place_prize_paise || t.prize_distribution?.second?.paise || 0);
    const thirdPrize = Number(t.third_place_prize_paise || t.prize_distribution?.third?.paise || 0);

    let eligibleCount = 0;
    if (firstPrize > 0 && champion?.user_id) eligibleCount++;
    if (secondPrize > 0 && runner_up?.user_id) eligibleCount++;
    if (thirdPrize > 0 && third_place?.user_id) eligibleCount++;

    // Fallback if user_id not resolved yet, count positions with configured prizes
    if (eligibleCount === 0) {
      if (firstPrize > 0) eligibleCount++;
      if (secondPrize > 0) eligibleCount++;
      if (thirdPrize > 0) eligibleCount++;
    }

    const awardedPositions = distributedMap.get(t.id) || new Set<number>();
    const distributedCount = awardedPositions.size;
    const hasDistributedPrizes = eligibleCount > 0 ? distributedCount >= eligibleCount : distributedCount > 0;
    const isPartiallyDistributed = distributedCount > 0 && distributedCount < eligibleCount;

    return {
      ...t,
      first_place_prize_paise: firstPrize,
      second_place_prize_paise: secondPrize,
      third_place_prize_paise: thirdPrize,
      champion,
      runner_up,
      third_place,
      eligibleCount,
      distributedCount,
      hasDistributedPrizes,
      isPartiallyDistributed,
    };
  });

  adminCompletedTournamentsCache.set('completed', { data: result, timestamp: Date.now() });
  return result;
}

/**
 * Distributes prizes for a tournament atomically and creates ledger transactions.
 * Strictly prevents duplicate distributions per position.
 */
export async function distributeTournamentPrizes(
  tournamentId: string,
  adminUserId: string,
  customNotes?: string
): Promise<{ success: boolean; error?: string; awardedCount?: number }> {
  const adminClient = await getAdminOrAuthClient();

  // 1. Fetch tournament
  const { data: tournament, error: tourError } = await (adminClient.from('tournaments') as any)
    .select(`
      id,
      name,
      status,
      first_place_prize_paise,
      second_place_prize_paise,
      third_place_prize_paise,
      prize_distribution,
      champion_id,
      runner_up_id,
      third_place_id,
      format
    `)
    .eq('id', tournamentId)
    .single();

  if (tourError || !tournament) {
    return { success: false, error: 'Tournament not found.' };
  }

  if (tournament.status !== 'completed') {
    return { success: false, error: 'Cannot distribute prizes: Tournament is not in COMPLETED status.' };
  }

  // Auto-heal missing runner_up_id or champion_id from final match if needed
  if (!tournament.runner_up_id || !tournament.champion_id) {
    const { data: finalMatches } = await (adminClient.from('matches') as any)
      .select('id, participant_a, participant_b, winner_id, status')
      .eq('tournament_id', tournamentId)
      .is('next_match_id', null)
      .is('group_id', null)
      .in('status', ['completed', 'walkover'])
      .limit(1);

    if (finalMatches && finalMatches.length > 0) {
      const fm = finalMatches[0];
      const winId = fm.winner_id || tournament.champion_id;
      if (winId) {
        const runnerUpId = fm.participant_a === winId ? fm.participant_b : fm.participant_a;
        if (!tournament.champion_id) tournament.champion_id = winId;
        if (!tournament.runner_up_id && runnerUpId) tournament.runner_up_id = runnerUpId;

        await (adminClient.from('tournaments') as any)
          .update({
            champion_id: tournament.champion_id,
            runner_up_id: tournament.runner_up_id,
            updated_at: new Date().toISOString(),
          })
          .eq('id', tournamentId);
      }
    }
  }

  // Fetch participant winner records directly
  const participantIds = [tournament.champion_id, tournament.runner_up_id, tournament.third_place_id].filter(Boolean);
  const { data: participants } = await (adminClient.from('participants') as any)
    .select('id, username, real_name, user_id')
    .in('id', participantIds);

  const partMap = new Map((participants || []).map((p: any) => [p.id, p]));
  const champion = tournament.champion_id ? partMap.get(tournament.champion_id) : null;
  const runner_up = tournament.runner_up_id ? partMap.get(tournament.runner_up_id) : null;
  const third_place = tournament.third_place_id ? partMap.get(tournament.third_place_id) : null;

  // 2. Check duplicate distribution protection per position
  const { data: existingDistributions } = await (adminClient.from('prize_distributions') as any)
    .select('id, position')
    .eq('tournament_id', tournamentId)
    .eq('status', 'awarded');

  const awardedPositions = new Set<number>(
    (existingDistributions || []).map((d: any) => Number(d.position))
  );

  // Read prizes with fallback to prize_distribution JSONB
  const firstPrize = Number(
    tournament.first_place_prize_paise ||
    tournament.prize_distribution?.first?.paise ||
    0
  );
  const secondPrize = Number(
    tournament.second_place_prize_paise ||
    tournament.prize_distribution?.second?.paise ||
    0
  );
  const thirdPrize = Number(
    tournament.third_place_prize_paise ||
    tournament.prize_distribution?.third?.paise ||
    0
  );

  // 3. Compile winners list
  interface WinnerSlot {
    position: number;
    positionTitle: string;
    prizePaise: number;
    participant: {
      id: string;
      user_id: string;
      username?: string;
      real_name?: string;
    };
  }

  const candidateSlots = [
    {
      position: 1,
      positionTitle: 'Champion (1st Place)',
      prizePaise: firstPrize,
      participant: champion,
    },
    {
      position: 2,
      positionTitle: 'Runner-up (2nd Place)',
      prizePaise: secondPrize,
      participant: runner_up,
    },
    {
      position: 3,
      positionTitle: '3rd Place',
      prizePaise: thirdPrize,
      participant: third_place,
    },
  ];

  const eligibleSlots = candidateSlots.filter(
    (w): w is WinnerSlot => Boolean(w.prizePaise > 0 && w.participant && (w.participant as any).user_id)
  );

  // Filter out positions that have already been awarded
  const winnersToAward: WinnerSlot[] = eligibleSlots.filter(
    (w) => !awardedPositions.has(w.position)
  );

  if (eligibleSlots.length === 0) {
    return {
      success: false,
      error: 'No prize winners with linked user accounts found. Ensure prize amounts and participant winners are configured.',
    };
  }

  if (winnersToAward.length === 0) {
    return {
      success: false,
      error: `All configured prize positions (${awardedPositions.size}) for "${tournament.name}" have already been awarded. Duplicate distribution is strictly blocked.`,
    };
  }

  let awardedCount = 0;
  const now = new Date().toISOString();
  const dateStr = now.slice(0, 10).replace(/-/g, '');

  for (const slot of winnersToAward) {
    const winnerUserId = slot.participant.user_id;
    const prizePaise = slot.prizePaise;
    const prizeInr = paiseToInr(prizePaise);
    const distRef = `PRZ-${dateStr}-${tournamentId.slice(0, 4).toUpperCase()}-P${slot.position}`;

    // Ensure wallet exists
    const wallet = await getOrCreatePlayerWallet(winnerUserId);

    // Insert Prize Distribution record
    const { data: distRecord, error: distErr } = await (adminClient.from('prize_distributions') as any)
      .insert({
        distribution_reference: distRef,
        tournament_id: tournamentId,
        player_id: winnerUserId,
        participant_id: slot.participant.id,
        position: slot.position,
        position_title: slot.positionTitle,
        prize_amount_paise: prizePaise,
        prize_amount_inr: prizeInr,
        status: 'awarded',
        approved_by: adminUserId,
        approved_at: now,
        notes: customNotes || `Prize awarded for ${slot.positionTitle} in ${tournament.name}`,
      })
      .select('id')
      .single();

    if (distErr || !distRecord) {
      console.error(`Error inserting prize distribution for position ${slot.position}:`, distErr);
      continue;
    }

    // Insert Authoritative Ledger Transaction
    const txRef = `TX-${dateStr}-${distRecord.id.slice(0, 8).toUpperCase()}`;
    const idempotencyKey = `dist-${distRecord.id}`;

    await (adminClient.from('wallet_transactions') as any).insert({
      transaction_ref: txRef,
      wallet_id: wallet.id,
      user_id: winnerUserId,
      transaction_type: 'TOURNAMENT_PRIZE',
      amount_paise: prizePaise,
      amount_inr: prizeInr,
      status: 'completed',
      reference_type: 'prize_distribution',
      reference_id: distRecord.id,
      tournament_id: tournamentId,
      description: `Tournament Prize: ${slot.positionTitle} - ${tournament.name}`,
      idempotency_key: idempotencyKey,
      created_at: now,
    });

    // Automatically provision Direct Payout with 24-hour SLA
    const { data: pmData } = await (adminClient.from('player_payment_methods') as any)
      .select('id, payment_method_type, is_preferred')
      .eq('user_id', winnerUserId)
      .order('is_preferred', { ascending: false })
      .limit(1);
    const preferredPm = pmData && pmData.length > 0 ? pmData[0] : null;

    const eligibleAt = now;
    const deadlineAt = new Date(new Date(now).getTime() + 24 * 3600 * 1000).toISOString();
    const payoutRef = `PAY-${dateStr}-${distRecord.id.slice(0, 4).toUpperCase()}-P${slot.position}`;

    await (adminClient.from('payout_transactions') as any).insert({
      payout_reference: payoutRef,
      player_id: winnerUserId,
      prize_distribution_id: distRecord.id,
      amount_paise: prizePaise,
      amount_inr: prizeInr,
      payment_method_id: preferredPm ? preferredPm.id : null,
      payment_method_type: preferredPm ? preferredPm.payment_method_type : null,
      payout_status: 'APPROVED',
      eligible_at: eligibleAt,
      deadline_at: deadlineAt,
      created_at: now,
      updated_at: now,
    });

    // Notify Player with 24h SLA details
    await (adminClient.from('player_notifications') as any).insert({
      user_id: winnerUserId,
      title: 'Tournament Prize Confirmed! 🏆',
      message: `Congratulations! You won ₹${prizeInr.toLocaleString('en-IN')} for ${slot.positionTitle} in "${tournament.name}". Payout SLA started: administrator transfer scheduled within 24 hours to your registered payment method.`,
      type: 'financial',
      action_url: '/dashboard/wallet',
    });

    awardedCount++;
  }

  // Audit log
  await (adminClient.from('financial_audit_logs') as any).insert({
    actor_id: adminUserId,
    action: 'DISTRIBUTE_TOURNAMENT_PRIZES',
    target_type: 'tournaments',
    target_id: tournamentId,
    new_state: {
      tournament_id: tournamentId,
      tournament_name: tournament.name,
      awarded_count: awardedCount,
    },
  });

  return { success: true, awardedCount };
}

/**
 * Retrieves admin payouts queue with decrypted payment details for manual payout execution.
 * Prioritizes overdue payouts and upcoming 24h SLA deadlines.
 */
export async function getAdminPayoutsList(options?: {
  status?: string;
  search?: string;
  page?: number;
  pageSize?: number;
}, customClient?: any): Promise<{ payouts: PayoutTransactionRecord[]; totalCount: number }> {
  const cacheKey = JSON.stringify(options || {});
  const cached = adminPayoutsCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < WALLET_CACHE_TTL_MS) {
    return cached.data;
  }

  const adminClient = await getAdminOrAuthClient(customClient);
  const page = Math.max(1, options?.page || 1);
  const pageSize = Math.max(1, Math.min(100, options?.pageSize || 20));
  const offset = (page - 1) * pageSize;
  const nowIso = new Date().toISOString();

  let query = (adminClient.from('payout_transactions') as any)
    .select(
      `
      id,
      payout_reference,
      player_id,
      prize_distribution_id,
      amount_paise,
      amount_inr,
      payment_method_id,
      payment_method_type,
      payout_status,
      utr_reference,
      processed_by,
      paid_at,
      eligible_at,
      deadline_at,
      receipt_url,
      receipt_reference,
      failure_reason,
      created_at,
      updated_at
      `,
      { count: 'exact' }
    );

  if (options?.status && options.status !== 'all') {
    if (options.status === 'overdue') {
      query = query
        .lt('deadline_at', nowIso)
        .not('payout_status', 'in', '("PAID","REJECTED")');
    } else {
      query = query.eq('payout_status', options.status);
    }
  }

  // Prioritize SLA: Order by deadline_at ascending so imminent & overdue items appear at the top
  query = query.order('deadline_at', { ascending: true, nullsFirst: false }).range(offset, offset + pageSize - 1);

  const { data, count, error } = await query;
  if (error || !data) {
    console.error('[getAdminPayoutsList] Error fetching admin payouts:', error);
    throw new Error(`Failed to load admin payouts: ${error?.message || 'Unknown database error'}`);
  }

  // Fetch player profiles
  const playerIds = [...new Set(data.map((r: any) => r.player_id).filter(Boolean))];
  const profileMap = new Map<string, any>();
  if (playerIds.length > 0) {
    const { data: profiles } = await (adminClient.from('profiles') as any)
      .select('id, display_name, email, efootball_id')
      .in('id', playerIds);
    if (profiles) {
      for (const p of profiles) {
        profileMap.set(p.id, p);
      }
    }
  }

  // Fetch tournament and prize distribution metadata
  const distIds = [...new Set(data.map((r: any) => r.prize_distribution_id).filter(Boolean))];
  const distMap = new Map<string, { tournamentName: string; positionTitle: string }>();
  if (distIds.length > 0) {
    const { data: dists } = await (adminClient.from('prize_distributions') as any)
      .select('id, position_title, tournament_id, tournaments:tournament_id (id, name)')
      .in('id', distIds);
    if (dists) {
      for (const d of dists) {
        distMap.set(d.id, {
          tournamentName: d.tournaments?.name || 'Tournament',
          positionTitle: d.position_title || 'Prize Winner',
        });
      }
    }
  }

  // Fetch payment methods with decrypted details for manual bank transfer execution
  const paymentMethodIds = [...new Set(data.map((r: any) => r.payment_method_id).filter(Boolean))];
  const paymentMethodMap = new Map<string, any>();
  if (paymentMethodIds.length > 0) {
    const { data: pms } = await (adminClient.from('player_payment_methods') as any)
      .select('id, payment_method_type, account_holder_name, bank_name, encrypted_account_number, masked_account_number, ifsc_code, upi_id, is_preferred')
      .in('id', paymentMethodIds);
    if (pms) {
      for (const pm of pms) {
        paymentMethodMap.set(pm.id, pm);
      }
    }
  }

  const payouts: PayoutTransactionRecord[] = data.map((row: any) => {
    let decryptedDetails: DecryptedPaymentDetails | null = null;
    const pm = row.payment_method_id ? paymentMethodMap.get(row.payment_method_id) : null;

    if (pm) {
      let plaintextAccount: string | null = null;
      if (pm.encrypted_account_number) {
        try {
          plaintextAccount = decryptSensitiveField(pm.encrypted_account_number);
        } catch {
          plaintextAccount = null;
        }
      }

      decryptedDetails = {
        id: pm.id,
        paymentMethodType: pm.payment_method_type,
        accountHolderName: pm.account_holder_name,
        bankName: pm.bank_name,
        accountNumber: plaintextAccount,
        maskedAccountNumber: pm.masked_account_number || (plaintextAccount ? maskAccountNumber(plaintextAccount) : null),
        ifscCode: pm.ifsc_code,
        upiId: pm.upi_id,
        isPreferred: Boolean(pm.is_preferred),
      };
    }

    const prof = profileMap.get(row.player_id);
    const distInfo = row.prize_distribution_id ? distMap.get(row.prize_distribution_id) : null;

    return {
      id: row.id,
      payoutReference: row.payout_reference,
      playerId: row.player_id,
      playerName: prof?.display_name || 'Player',
      playerEmail: prof?.email || null,
      prizeDistributionId: row.prize_distribution_id,
      tournamentName: distInfo?.tournamentName || null,
      positionTitle: distInfo?.positionTitle || null,
      amountPaise: Number(row.amount_paise),
      amountInr: Number(row.amount_inr),
      paymentMethodId: row.payment_method_id,
      paymentMethodType: row.payment_method_type,
      payoutStatus: row.payout_status,
      utrReference: null, // Admin details / UTR kept internal and not shared to users
      processedBy: null, // Admin user ID kept internal
      paidAt: row.paid_at,
      eligibleAt: row.eligible_at || row.created_at,
      deadlineAt: row.deadline_at || new Date(new Date(row.created_at).getTime() + 24 * 3600 * 1000).toISOString(),
      receiptUrl: row.receipt_url,
      receiptReference: row.receipt_reference,
      failureReason: row.failure_reason,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      paymentDetails: decryptedDetails,
    };
  });

  const result = { payouts, totalCount: count || 0 };
  adminPayoutsCache.set(cacheKey, { data: result, timestamp: Date.now() });
  return result;
}

/**
 * Updates payout status by an authorized financial administrator.
 * When status is set to PAID, requires UTR reference and inserts PAYOUT_COMPLETED into ledger.
 */
export async function updatePayoutStatus(params: {
  payoutId: string;
  adminUserId: string;
  newStatus: PayoutStatus;
  utrReference?: string;
  failureReason?: string;
  receiptUrl?: string;
  customClient?: any;
}): Promise<{ success: boolean; error?: string }> {
  const adminClient = await getAdminOrAuthClient(params.customClient);
  const now = new Date().toISOString();

  // 1. Fetch current payout
  const { data: payout, error: fetchErr } = await (adminClient.from('payout_transactions') as any)
    .select(`
      id,
      payout_reference,
      player_id,
      amount_paise,
      amount_inr,
      payout_status,
      payment_method_type,
      prize_distribution_id,
      prize_distributions:prize_distribution_id (
        id,
        position_title,
        tournaments:tournament_id (id, name)
      )
    `)
    .eq('id', params.payoutId)
    .single();

  if (fetchErr || !payout) {
    return { success: false, error: 'Payout transaction record not found.' };
  }

  const tournamentName = payout.prize_distributions?.tournaments?.name || 'Tournament Prize';

  // 2. Validate transitions & execute atomic database stored procedure
  if (params.newStatus === 'PAID') {
    const utr = params.utrReference?.trim();
    if (!utr || utr.length < 4) {
      return { success: false, error: 'UTR / Transaction Reference is required to mark a payout as PAID.' };
    }
  } else if (params.newStatus === 'REJECTED' || params.newStatus === 'FAILED') {
    const reason = params.failureReason?.trim();
    if (!reason || reason.length < 3) {
      return { success: false, error: 'A mandatory explanation reason (min 3 chars) is required when rejecting or failing a payout.' };
    }
  }

  // Call atomic stored procedure which safely manages:
  // - Deducting locked redemption balance on PAID (never altering locked funds for direct prizes)
  // - Returning payout funds directly to available_balance_paise on REJECTED / FAILED
  // - Idempotent PAYOUT_REVERSAL / PAYOUT_COMPLETED ledger insertion
  // - Synchronizing support_tickets status
  // - Recording immutable financial & admin audit logs
  // - Dispatching player notifications
  const { data: rpcData, error: rpcErr } = await (adminClient.rpc as any)('admin_finalize_payout_status', {
    p_payout_id: params.payoutId,
    p_new_status: params.newStatus,
    p_utr_reference: params.utrReference?.trim() || null,
    p_failure_reason: params.failureReason?.trim() || null,
    p_receipt_url: params.receiptUrl?.trim() || null,
    p_admin_notes: null,
    p_admin_id: params.adminUserId || null,
  });

  if (rpcErr) {
    console.error('admin_finalize_payout_status RPC error:', rpcErr);
    return { success: false, error: rpcErr.message || 'Failed to update payout status.' };
  }

  if (rpcData && rpcData.success === false) {
    return { success: false, error: rpcData.message || 'Failed to update payout status.' };
  }

  invalidateWalletCache(payout.player_id);
  return { success: true };
}

/**
 * ============================================================================
 * WALLET DEPOSIT & PAYMENT CONFIGURATION SERVICES
 * ============================================================================
 */

export const DEFAULT_WALLET_PAYMENT_SETTINGS: WalletPaymentSettings = {
  upiQrImageUrl: '',
  upiId: 'efootball@upi',
  upiPhoneNumber: '9207516227',
  accountHolderName: 'eFootball Tournament Admin',
  instructions:
    '1. Scan the QR code or copy the UPI ID or Phone number.\n2. Pay the exact deposit amount using any UPI app (GPay, PhonePe, Paytm).\n3. Copy the 12-digit UTR / UPI Transaction Reference ID.\n4. Take a screenshot of the payment confirmation.\n5. Upload the screenshot and enter the UTR below, then submit.\nYour wallet will be credited after admin verification (10-30 mins).',
  minDepositInr: 10,
  maxDepositInr: 2000,
};

export async function getWalletPaymentSettings(customClient?: any): Promise<WalletPaymentSettings> {
  try {
    const client = await getPlayerClient(customClient);
    const [settingsRes, activeUpiRes] = await Promise.all([
      (client.from('site_settings') as any)
        .select('value')
        .eq('key', 'wallet_payment_settings')
        .maybeSingle(),
      (client.rpc as any)('get_active_upi_account').catch(() => ({ data: null, error: null })),
    ]);

    const val = settingsRes?.data?.value || {};
    const activeUpi = activeUpiRes?.data?.has_active_account ? activeUpiRes.data.account : null;

    return {
      upiQrImageUrl: activeUpi?.qr_code_url ?? val.upi_qr_image_url ?? '',
      upiId: activeUpi?.upi_id || val.upi_id || DEFAULT_WALLET_PAYMENT_SETTINGS.upiId,
      upiPhoneNumber: activeUpi?.phone_number || val.upi_phone_number || DEFAULT_WALLET_PAYMENT_SETTINGS.upiPhoneNumber,
      accountHolderName: activeUpi?.account_holder_name || val.account_holder_name || DEFAULT_WALLET_PAYMENT_SETTINGS.accountHolderName,
      instructions: val.instructions || DEFAULT_WALLET_PAYMENT_SETTINGS.instructions,
      minDepositInr: Number(val.min_deposit_inr || 10),
      maxDepositInr: Number(val.max_deposit_inr || 2000),
    };
  } catch (err) {
    console.error('getWalletPaymentSettings error:', err);
    return DEFAULT_WALLET_PAYMENT_SETTINGS;
  }
}

export async function updateWalletPaymentSettings(
  settings: Partial<WalletPaymentSettings>,
  adminUserId: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const adminClient = await getAdminOrAuthClient();
    const current = await getWalletPaymentSettings(adminClient);

    const updated = {
      upi_qr_image_url: settings.upiQrImageUrl ?? current.upiQrImageUrl,
      upi_id: settings.upiId ?? current.upiId,
      upi_phone_number: settings.upiPhoneNumber ?? current.upiPhoneNumber,
      account_holder_name: settings.accountHolderName ?? current.accountHolderName,
      instructions: settings.instructions ?? current.instructions,
      min_deposit_inr: settings.minDepositInr ?? current.minDepositInr,
      max_deposit_inr: settings.maxDepositInr ?? current.maxDepositInr,
    };

    const { error } = await (adminClient.from('site_settings') as any).upsert({
      key: 'wallet_payment_settings',
      value: updated,
      updated_at: new Date().toISOString(),
    });

    if (error) {
      return { success: false, error: error.message };
    }

    await (adminClient.from('financial_audit_logs') as any).insert({
      actor_id: adminUserId,
      action: 'UPDATE_WALLET_PAYMENT_SETTINGS',
      target_type: 'site_settings',
      target_id: 'wallet_payment_settings',
      new_state: updated,
      created_at: new Date().toISOString(),
    });

    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message || 'Failed to update payment settings' };
  }
}

export async function createWalletDepositRequest(params: {
  userId: string;
  amountInr: number;
  utrReference: string;
  proofImagePath: string;
  proofCloudinaryPublicId?: string;
  playerNotes?: string;
  sessionId?: string;
}): Promise<{
  success: boolean;
  error?: string;
  code?: string;
  depositId?: string;
  depositRef?: string;
  assignedUpiId?: string;
  assignedAccountName?: string;
}> {
  try {
    // ── Pre-flight validation (client side, before hitting the DB) ──────────
    const adminClient = await getAdminOrAuthClient();
    const settings = await getWalletPaymentSettings(adminClient);

    const amt = Number(params.amountInr);
    if (!Number.isFinite(amt) || amt < settings.minDepositInr || amt > settings.maxDepositInr) {
      return {
        success: false,
        code: 'AMOUNT_OUT_OF_RANGE',
        error: `Deposit amount must be between ₹${settings.minDepositInr} and ₹${settings.maxDepositInr}.`,
      };
    }

    const cleanUtr = params.utrReference.trim().toUpperCase();
    if (!cleanUtr || cleanUtr.length < 6 || cleanUtr.length > 30) {
      return {
        success: false,
        code: 'INVALID_UTR',
        error: 'Please enter a valid 6 to 30 character UTR / Transaction Reference ID.',
      };
    }

    if (!params.proofImagePath || !params.proofImagePath.trim()) {
      return { success: false, code: 'PROOF_REQUIRED', error: 'Payment screenshot proof is required.' };
    }

    // ── Validate Cloudinary ownership prefix (SEC-04) ───────────────────────
    if (params.proofCloudinaryPublicId) {
      const cleanProofId = params.proofCloudinaryPublicId.trim();
      const safeUidHyphen = params.userId;
      const safeUidNoHyphen = params.userId.replace(/-/g, '');
      const validPrefixHyphen = `efootball/payment-proofs/${safeUidHyphen}/`;
      const validPrefixNoHyphen = `efootball/payment-proofs/${safeUidNoHyphen}/`;
      if (!cleanProofId.startsWith(validPrefixHyphen) && !cleanProofId.startsWith(validPrefixNoHyphen)) {
        return {
          success: false,
          code: 'INVALID_PROOF_OWNERSHIP',
          error: 'Payment proof screenshot reference does not belong to your account.',
        };
      }
    }

    // ── Wallet lookup (admin client — read-only, no RLS concern) ────────────
    const wallet = await getOrCreatePlayerWallet(params.userId);
    const amountPaise = inrToPaise(amt);
    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const randSuffix = Math.random().toString(36).substring(2, 6).toUpperCase();
    const depositRef = `DEP-${dateStr}-${randSuffix}`;

    // ── Use authenticated user client for the SECURITY DEFINER RPC call ─────
    // The function submit_wallet_deposit_request runs as postgres (SECURITY
    // DEFINER) and re-validates auth.uid() internally, so the client only needs
    // EXECUTE privilege on the function (granted to authenticated role).
    // This avoids any dependency on the sb_secret_ key being treated as
    // service_role at the PostgREST layer.
    let rpcClient: any;
    try {
      const user = await getAuthenticatedUser();
      if (!user) {
        return { success: false, code: 'AUTH_REQUIRED', error: 'Your session has expired. Please sign in again.' };
      }
      rpcClient = await createClient();
    } catch {
      // Fallback to admin client if cookies unavailable (edge case)
      rpcClient = adminClient;
    }

    let rpcRes = await (rpcClient.rpc as any)('submit_wallet_deposit_request', {
      p_user_id: params.userId,
      p_wallet_id: wallet.id,
      p_amount_inr: amt,
      p_amount_paise: Number(amountPaise),
      p_deposit_reference: depositRef,
      p_utr_reference: cleanUtr,
      p_proof_image_path: params.proofImagePath.trim(),
      p_proof_cloudinary_public_id: params.proofCloudinaryPublicId ?? null,
      p_player_notes: params.playerNotes?.trim() ?? null,
      p_session_id: params.sessionId ?? null,
    });

    // Backward-compatible fallback if live DB has not yet applied 10-arg RPC overload
    if (rpcRes.error && /function public\.submit_wallet_deposit_request/i.test(rpcRes.error.message || '')) {
      rpcRes = await (rpcClient.rpc as any)('submit_wallet_deposit_request', {
        p_user_id: params.userId,
        p_wallet_id: wallet.id,
        p_amount_inr: amt,
        p_amount_paise: Number(amountPaise),
        p_deposit_reference: depositRef,
        p_utr_reference: cleanUtr,
        p_proof_image_path: params.proofImagePath.trim(),
        p_proof_cloudinary_public_id: params.proofCloudinaryPublicId ?? null,
        p_player_notes: params.playerNotes?.trim() ?? null,
      });
    }

    const { data: rpcResult, error: rpcError } = rpcRes;

    if (rpcError) {
      // Network / PostgREST error (not a business-logic rejection from the function)
      console.error('[createWalletDepositRequest] RPC error:', rpcError);
      return {
        success: false,
        code: 'DB_ERROR',
        error: 'Deposit submission failed. Please try again.',
      };
    }

    // rpcResult is the jsonb returned by the function
    const result = rpcResult as {
      success: boolean;
      code?: string;
      error?: string;
      deposit_id?: string;
      deposit_reference?: string;
      assigned_upi_id?: string;
      assigned_account_name?: string;
    };

    if (!result?.success) {
      return {
        success: false,
        code: result?.code,
        error: result?.error || 'Deposit submission failed.',
      };
    }

    // ── Dispatch player notification (best-effort, non-blocking) ────────────
    Promise.resolve(
      (adminClient.from('player_notifications') as any).insert({
        user_id: params.userId,
        title: 'Deposit Under Review',
        message: `Your ₹${amt} deposit request has been submitted and is awaiting verification.`,
        type: 'financial',
        action_url: '/dashboard/wallet?tab=deposits',
        created_at: new Date().toISOString(),
      })
    ).catch(() => {});

    invalidateWalletCache(params.userId);

    return {
      success: true,
      depositId: result.deposit_id,
      depositRef: result.deposit_reference,
      assignedUpiId: result.assigned_upi_id,
      assignedAccountName: result.assigned_account_name,
    };
  } catch (err: any) {
    return { success: false, code: 'UNEXPECTED', error: err.message || 'Error submitting deposit request' };
  }
}

export async function getPlayerWalletDeposits(
  userId: string,
  options?: { page?: number; pageSize?: number; status?: string },
  customClient?: any
): Promise<{ deposits: WalletDepositRecord[]; totalCount: number }> {
  try {
    const client = await getPlayerClient(customClient);
    const page = Math.max(1, options?.page || 1);
    const pageSize = Math.max(1, Math.min(100, options?.pageSize || 20));
    const offset = (page - 1) * pageSize;

    let query = (client.from('wallet_deposits') as any)
      .select('*', { count: 'exact' })
      .eq('user_id', userId);

    if (options?.status && options.status !== 'all') {
      query = query.eq('status', options.status);
    }

    query = query.order('created_at', { ascending: false }).range(offset, offset + pageSize - 1);

    const { data, count, error } = await query;
    if (error) {
      console.error('[getPlayerWalletDeposits] Database error:', error);
      throw new Error(`Failed to load deposits: ${error.message}`);
    }
    if (!data) {
      return { deposits: [], totalCount: 0 };
    }

    // Generate signed proof preview URLs (1 hour).
    // New records: Cloudinary authenticated type (private, signed).
    // Legacy records: Supabase Storage signed URL.
    const deposits: WalletDepositRecord[] = await Promise.all(
      data.map(async (row: any) => {
        let proofSignedUrl: string | null = null;
        if (row.proof_cloudinary_public_id && isValidPaymentProofPublicId(row.proof_cloudinary_public_id)) {
          // New Cloudinary-backed record
          try {
            proofSignedUrl = generatePaymentProofUrl(row.proof_cloudinary_public_id, 3600);
          } catch {
            // non-blocking
          }
        } else if (row.proof_image_path) {
          // Legacy Supabase Storage record
          try {
            const { data: signedData } = await client.storage
              .from('payment-proofs')
              .createSignedUrl(row.proof_image_path, 3600);
            proofSignedUrl = signedData?.signedUrl || null;
          } catch {
            // non-blocking
          }
        }

        return {
          id: row.id,
          depositReference: row.deposit_reference,
          userId: row.user_id,
          walletId: row.wallet_id,
          amountPaise: Number(row.amount_paise),
          amountInr: Number(row.amount_inr),
          status: row.status,
          paymentMethod: row.payment_method,
          utrReference: row.utr_reference,
          proofImagePath: row.proof_image_path,
          proofCloudinaryPublicId: row.proof_cloudinary_public_id || null,
          proofSignedUrl,
          adminNotes: row.admin_notes,
          rejectionReason: row.rejection_reason,
          reviewedBy: row.reviewed_by,
          reviewedAt: row.reviewed_at,
          approvedAt: row.approved_at,
          upiAccountId: row.upi_account_id || null,
          sessionId: row.session_id || null,
          assignedUpiId: row.assigned_upi_id || null,
          assignedAccountName: row.assigned_account_name || null,
          assignedHolderName: row.assigned_holder_name || null,
          assignedQrUrl: row.assigned_qr_url || null,
          assignedAccountCode: row.assigned_account_code || null,
          expiresAt: row.expires_at || null,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        };
      })
    );

    return { deposits, totalCount: count || 0 };
  } catch (err) {
    console.error('[getPlayerWalletDeposits] error:', err);
    throw err;
  }
}

export async function getAdminWalletDeposits(options?: {
  page?: number;
  pageSize?: number;
  status?: string;
  search?: string;
}, customClient?: any): Promise<{
  deposits: WalletDepositRecord[];
  totalCount: number;
  summary: { pendingCount: number; approvedSumInr: number; rejectedCount: number };
}> {
  try {
    const adminClient = await getAdminOrAuthClient(customClient);
    const page = Math.max(1, options?.page || 1);
    const pageSize = Math.max(1, Math.min(100, options?.pageSize || 50));
    const offset = (page - 1) * pageSize;

    // Summary metrics
    const [underReviewRes, approvedRes, rejectedRes] = await Promise.all([
      (adminClient.from('wallet_deposits') as any)
        .select('id', { count: 'exact', head: true })
        .eq('status', 'under_review'),
      (adminClient.from('wallet_deposits') as any)
        .select('amount_inr')
        .eq('status', 'approved'),
      (adminClient.from('wallet_deposits') as any)
        .select('id', { count: 'exact', head: true })
        .eq('status', 'rejected'),
    ]);

    const pendingCount = underReviewRes.count || 0;
    const rejectedCount = rejectedRes.count || 0;
    const approvedSumInr = (approvedRes.data || []).reduce(
      (sum: number, r: any) => sum + Number(r.amount_inr || 0),
      0
    );

    let query = (adminClient.from('wallet_deposits') as any)
      .select('*', { count: 'exact' });

    if (options?.status && options.status !== 'all') {
      query = query.eq('status', options.status);
    }

    if (options?.search && options.search.trim()) {
      const term = `%${options.search.trim()}%`;
      query = query.or(`utr_reference.ilike.${term},deposit_reference.ilike.${term}`);
    }

    query = query.order('created_at', { ascending: false }).range(offset, offset + pageSize - 1);

    const { data, count, error } = await query;
    if (error || !data) {
      console.error('[getAdminWalletDeposits] query error:', error);
      throw new Error(`Failed to load admin wallet deposits: ${error?.message || 'Database query error'}`);
    }

    // Fetch player profiles
    const userIds = [...new Set(data.map((r: any) => r.user_id).filter(Boolean))];
    const profileMap = new Map<string, any>();
    if (userIds.length > 0) {
      const { data: profiles } = await (adminClient.from('profiles') as any)
        .select('id, display_name, efootball_id')
        .in('id', userIds);
      if (profiles) {
        for (const p of profiles) {
          profileMap.set(p.id, p);
        }
      }
    }

    // Generate signed proof preview URLs (1 hour).
    // New records: Cloudinary authenticated type (private, signed).
    // Legacy records: Supabase Storage signed URL.
    const deposits: WalletDepositRecord[] = await Promise.all(
      data.map(async (row: any) => {
        let proofSignedUrl: string | null = null;
        if (row.proof_cloudinary_public_id && isValidPaymentProofPublicId(row.proof_cloudinary_public_id)) {
          // New Cloudinary-backed record
          try {
            proofSignedUrl = generatePaymentProofUrl(row.proof_cloudinary_public_id, 3600);
          } catch {
            // non-blocking
          }
        } else if (row.proof_image_path) {
          // Legacy Supabase Storage record
          try {
            const { data: signedData } = await adminClient.storage
              .from('payment-proofs')
              .createSignedUrl(row.proof_image_path, 3600);
            proofSignedUrl = signedData?.signedUrl || null;
          } catch {
            // non-blocking
          }
        }

        const profile = profileMap.get(row.user_id);

        return {
          id: row.id,
          depositReference: row.deposit_reference,
          userId: row.user_id,
          userName: profile?.display_name || profile?.efootball_id || 'Player',
          userEmail: null,
          walletId: row.wallet_id,
          amountPaise: Number(row.amount_paise),
          amountInr: Number(row.amount_inr),
          status: row.status,
          paymentMethod: row.payment_method,
          utrReference: row.utr_reference,
          proofImagePath: row.proof_image_path,
          proofCloudinaryPublicId: row.proof_cloudinary_public_id || null,
          proofSignedUrl,
          adminNotes: row.admin_notes,
          rejectionReason: row.rejection_reason,
          reviewedBy: row.reviewed_by,
          reviewedAt: row.reviewed_at,
          approvedAt: row.approved_at,
          upiAccountId: row.upi_account_id || null,
          sessionId: row.session_id || null,
          assignedUpiId: row.assigned_upi_id || null,
          assignedAccountName: row.assigned_account_name || null,
          assignedHolderName: row.assigned_holder_name || null,
          assignedQrUrl: row.assigned_qr_url || null,
          assignedAccountCode: row.assigned_account_code || null,
          expiresAt: row.expires_at || null,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        };
      })
    );

    return {
      deposits,
      totalCount: count || 0,
      summary: { pendingCount, approvedSumInr, rejectedCount },
    };
  } catch (err) {
    console.error('[getAdminWalletDeposits] error:', err);
    throw err;
  }
}

export async function adminApproveDeposit(params: {
  depositId: string;
  adminUserId?: string;
  adminId?: string;
  adminNotes?: string;
}): Promise<{
  success: boolean;
  error?: string;
  newBalancePaise?: number;
  transactionRef?: string;
  rotationTriggered?: boolean;
  rotationEventId?: string | null;
}> {
  try {
    const adminId = params.adminUserId || params.adminId;
    if (!adminId) {
      return { success: false, error: 'Admin user ID is required.' };
    }

    let rpcClient: any;
    try {
      const user = await getAuthenticatedUser();
      if (user) {
        rpcClient = await createClient();
      }
    } catch {
      // Outside request context
    }
    if (!rpcClient) {
      rpcClient = await getAdminOrAuthClient();
    }

    const { data, error } = await (rpcClient.rpc as any)('admin_approve_wallet_deposit', {
      p_deposit_id: params.depositId,
      p_admin_id: adminId,
      p_admin_notes: params.adminNotes || null,
    });

    if (error) {
      return { success: false, error: error.message };
    }

    if (!data || data.success === false) {
      return { success: false, error: data?.error || 'Failed to approve deposit.' };
    }

    invalidateWalletCache();

    return {
      success: true,
      newBalancePaise: data.new_balance_paise,
      transactionRef: data.transaction_ref,
      rotationTriggered: Boolean(data.rotation_triggered),
      rotationEventId: data.rotation_event_id || null,
    };
  } catch (err: any) {
    return { success: false, error: err.message || 'Error approving deposit' };
  }
}

export async function adminRejectDeposit(params: {
  depositId: string;
  adminUserId?: string;
  adminId?: string;
  rejectionReason: string;
}): Promise<{ success: boolean; error?: string }> {
  try {
    const adminId = params.adminUserId || params.adminId;
    if (!adminId) {
      return { success: false, error: 'Admin user ID is required.' };
    }

    const reason = params.rejectionReason?.trim();
    if (!reason || reason.length < 3) {
      return { success: false, error: 'A valid rejection reason (minimum 3 characters) is required.' };
    }

    let rpcClient: any;
    try {
      const user = await getAuthenticatedUser();
      if (user) {
        rpcClient = await createClient();
      }
    } catch {
      // Outside request context
    }
    if (!rpcClient) {
      rpcClient = await getAdminOrAuthClient();
    }

    const { data, error } = await (rpcClient.rpc as any)('admin_reject_wallet_deposit', {
      p_deposit_id: params.depositId,
      p_admin_id: adminId,
      p_rejection_reason: reason,
    });

    if (error) {
      return { success: false, error: error.message };
    }

    if (!data || data.success === false) {
      return { success: false, error: data?.error || 'Failed to reject deposit.' };
    }

    invalidateWalletCache();

    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message || 'Error rejecting deposit' };
  }
}
