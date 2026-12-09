import { createAdminClient } from '@/lib/supabase/admin';
import { normalizeGlobalControls } from '@/services/userRestrictionService';
import type {
  AdminApprovalRequestRecord,
  AdminUserControlRow,
  AnalyticsGranularity,
  AnalyticsTimeframe,
  FinancialAnalyticsSnapshot,
  FinancialReportType,
  FinancialSeriesPoint,
  GeneratedReportResult,
  GlobalFinancialControls,
  PeriodComparisonKPI,
  PlayerFinancialProfileDetail,
  RecoveryActionType,
  RecoverySnapshotRecord,
  UserRestrictionHistoryItem,
  WalletDiscrepancyItem,
} from '@/types/adminControls';

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function getIstParts(date: Date) {
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  return {
    year: ist.getUTCFullYear(),
    month: ist.getUTCMonth(),
    day: ist.getUTCDate(),
    dayOfWeek: ist.getUTCDay(), // 0 = Sun
  };
}

function istDateToUtcIso(year: number, month: number, day: number): string {
  const utcMs = Date.UTC(year, month, day, 0, 0, 0) - IST_OFFSET_MS;
  return new Date(utcMs).toISOString();
}

export function resolveTimeframeBounds(
  timeframe: AnalyticsTimeframe,
  customStart?: string,
  customEnd?: string
): { startIso: string; endIso: string; prevStartIso: string; prevEndIso: string } {
  const now = new Date();
  const { year, month, day, dayOfWeek } = getIstParts(now);

  if (timeframe === 'today') {
    const startIso = istDateToUtcIso(year, month, day);
    const endIso = istDateToUtcIso(year, month, day + 1);
    const prevStartIso = istDateToUtcIso(year, month, day - 1);
    return { startIso, endIso, prevStartIso, prevEndIso: startIso };
  }

  if (timeframe === 'yesterday') {
    const startIso = istDateToUtcIso(year, month, day - 1);
    const endIso = istDateToUtcIso(year, month, day);
    const prevStartIso = istDateToUtcIso(year, month, day - 2);
    return { startIso, endIso, prevStartIso, prevEndIso: startIso };
  }

  if (timeframe === 'weekly') {
    // Monday-anchored IST week (or last 7 full days starting Mon)
    const diffToMon = (dayOfWeek + 6) % 7;
    const startIso = istDateToUtcIso(year, month, day - diffToMon);
    const endIso = istDateToUtcIso(year, month, day + 1);
    const prevStartIso = istDateToUtcIso(year, month, day - diffToMon - 7);
    return { startIso, endIso, prevStartIso, prevEndIso: startIso };
  }

  if (timeframe === 'current_month') {
    const startIso = istDateToUtcIso(year, month, 1);
    const endIso = istDateToUtcIso(year, month + 1, 1);
    const prevStartIso = istDateToUtcIso(year, month - 1, 1);
    return { startIso, endIso, prevStartIso, prevEndIso: startIso };
  }

  if (timeframe === 'previous_month') {
    const startIso = istDateToUtcIso(year, month - 1, 1);
    const endIso = istDateToUtcIso(year, month, 1);
    const prevStartIso = istDateToUtcIso(year, month - 2, 1);
    return { startIso, endIso, prevStartIso, prevEndIso: startIso };
  }

  if (timeframe === 'yearly') {
    const startIso = istDateToUtcIso(year, 0, 1);
    const endIso = istDateToUtcIso(year + 1, 0, 1);
    const prevStartIso = istDateToUtcIso(year - 1, 0, 1);
    return { startIso, endIso, prevStartIso, prevEndIso: startIso };
  }

  if (timeframe === 'custom' && customStart && customEnd) {
    const sDate = new Date(`${customStart}T00:00:00+05:30`);
    const eDate = new Date(`${customEnd}T00:00:00+05:30`);
    const safeStart = Number.isNaN(sDate.getTime()) ? new Date(istDateToUtcIso(year, month, 1)) : sDate;
    const safeEndRaw = Number.isNaN(eDate.getTime()) ? now : new Date(eDate.getTime() + 86400_000);
    const safeEnd = safeEndRaw <= safeStart ? new Date(safeStart.getTime() + 86400_000) : safeEndRaw;
    const span = safeEnd.getTime() - safeStart.getTime();
    return {
      startIso: safeStart.toISOString(),
      endIso: safeEnd.toISOString(),
      prevStartIso: new Date(safeStart.getTime() - span).toISOString(),
      prevEndIso: safeStart.toISOString(),
    };
  }

  // lifetime
  return {
    startIso: '2024-01-01T00:00:00.000Z',
    endIso: new Date(now.getTime() + 86400_000).toISOString(),
    prevStartIso: '2023-01-01T00:00:00.000Z',
    prevEndIso: '2024-01-01T00:00:00.000Z',
  };
}

function computeGrowthPct(current: number, previous: number): number | null {
  if (previous === 0) {
    return current === 0 ? 0 : null;
  }
  return Math.round(((current - previous) / Math.abs(previous)) * 1000) / 10;
}

function mapRpcAnalyticsSnapshot(
  timeframe: AnalyticsTimeframe,
  startIso: string,
  endIso: string,
  raw: Record<string, any>
): FinancialAnalyticsSnapshot {
  const liab = (raw.liabilities || {}) as Record<string, any>;
  const series = Array.isArray(raw.series)
    ? raw.series.map(
        (pt: any): FinancialSeriesPoint => ({
          bucket: String(pt.bucket || ''),
          depositsPaise: Number(pt.deposits_paise || 0),
          tournamentGrossPaise: Number(pt.tournament_gross_paise || 0),
          tournamentPrizesPaise: Number(pt.tournament_prizes_paise || 0),
          oneVsOneGrossPaise: Number(pt.one_vs_one_gross_paise || 0),
          oneVsOneCommissionPaise: Number(pt.one_vs_one_commission_paise || 0),
          netProfitPaise: Number(pt.net_profit_paise || 0),
        })
      )
    : [];

  return {
    timeframe,
    startIso,
    endIso,
    depositsApprovedPaise: Number(raw.deposits_approved_paise || 0),
    depositsApprovedCount: Number(raw.deposits_approved_count || 0),
    depositsPendingPaise: Number(raw.deposits_pending_paise || 0),
    payoutsDisbursedPaise: Number(raw.payouts_disbursed_paise || 0),
    tournamentGrossPaise: Number(raw.tournament_gross_paise || 0),
    tournamentRefundsPaise: Number(raw.tournament_refunds_paise || 0),
    tournamentPrizesAwardedPaise: Number(raw.tournament_prizes_awarded_paise || 0),
    tournamentNetRevenuePaise: Number(raw.tournament_net_revenue_paise || 0),
    oneVsOneSettledCount: Number(raw.one_vs_one_settled_count || 0),
    oneVsOneGrossPaise: Number(raw.one_vs_one_gross_paise || 0),
    oneVsOneWinnerPayoutsPaise: Number(raw.one_vs_one_winner_payouts_paise || 0),
    oneVsOneCommissionPaise: Number(raw.one_vs_one_commission_paise || 0),
    oneVsOneRefundsPaise: Number(raw.one_vs_one_refunds_paise || 0),
    bonusRewardPaise: Number(raw.bonus_reward_paise || 0),
    adminCreditPaise: Number(raw.admin_credit_paise || 0),
    adminDebitPaise: Number(raw.admin_debit_paise || 0),
    grossCollectionsPaise: Number(raw.gross_collections_paise || 0),
    netRevenueProfitPaise: Number(raw.net_revenue_profit_paise || 0),
    liabilities: {
      availableWalletsPaise: Number(liab.available_wallets_paise || 0),
      lockedWalletsPaise: Number(liab.locked_wallets_paise || 0),
      directPrizePayoutsPendingPaise: Number(liab.direct_prize_payouts_pending_paise || 0),
      open1v1EscrowPaise: Number(liab.open_1v1_escrow_paise || 0),
      totalPlatformLiabilitiesPaise: Number(liab.total_platform_liabilities_paise || 0),
    },
    series,
  };
}

/**
 * Fallback read-only ledger analytics computation using identical accounting formulas
 * if migration 20261209120000 has not yet been applied in production.
 */
async function computeAnalyticsFallback(
  timeframe: AnalyticsTimeframe,
  startIso: string,
  endIso: string,
  granularity: AnalyticsGranularity
): Promise<FinancialAnalyticsSnapshot> {
  const adminClient = createAdminClient();

  const [
    depositsRes,
    txRes,
    payoutsRes,
    prizesRes,
    settlementsRes,
    matchesRes,
    cardsRes,
    walletsRes,
    tourneyRegsRes,
  ] = await Promise.all([
    (adminClient.from('wallet_deposits') as any)
      .select('amount_paise, status, approved_at, reviewed_at, created_at'),
    (adminClient.from('wallet_transactions') as any)
      .select('transaction_type, amount_paise, status, reference_type, reference_id, created_at')
      .eq('status', 'completed'),
    (adminClient.from('payout_transactions') as any)
      .select('amount_paise, payout_status, prize_distribution_id, paid_at, updated_at, created_at'),
    (adminClient.from('prize_distributions') as any)
      .select('prize_amount_paise, status, approved_at, created_at')
      .eq('status', 'awarded'),
    (adminClient.from('one_vs_one_settlements') as any)
      .select('match_id, card_id, winner_id, amount_paise, mode, status, settled_at, created_at'),
    (adminClient.from('one_vs_one_matches') as any)
      .select('id, match_mode, status'),
    (adminClient.from('one_vs_one_cards') as any)
      .select('id, entry_amount'),
    (adminClient.from('player_wallets') as any)
      .select('available_balance_paise, locked_balance_paise'),
    (adminClient.from('tournament_registrations') as any)
      .select('status, payment_method, amount_paise, verified_amount_paise, verified_at, confirmed_at, approved_at, created_at'),
  ]);

  const sMs = new Date(startIso).getTime();
  const eMs = new Date(endIso).getTime();
  const inRange = (ts?: string | null) => {
    if (!ts) return false;
    const ms = new Date(ts).getTime();
    return ms >= sMs && ms < eMs;
  };

  const deposits = depositsRes.data || [];
  let depositsApprovedPaise = 0;
  let depositsApprovedCount = 0;
  let depositsPendingPaise = 0;
  for (const d of deposits) {
    if (d.status === 'approved' && inRange(d.approved_at || d.reviewed_at || d.created_at)) {
      depositsApprovedPaise += Number(d.amount_paise || 0);
      depositsApprovedCount++;
    } else if (d.status === 'pending' || d.status === 'under_review') {
      depositsPendingPaise += Number(d.amount_paise || 0);
    }
  }

  let payoutsDisbursedPaise = 0;
  let directPrizePayoutsPendingPaise = 0;
  for (const p of payoutsRes.data || []) {
    if (p.payout_status === 'PAID' && inRange(p.paid_at || p.updated_at || p.created_at)) {
      payoutsDisbursedPaise += Number(p.amount_paise || 0);
    } else if (
      p.prize_distribution_id &&
      ['PENDING', 'PENDING_APPROVAL', 'APPROVED', 'PROCESSING'].includes(p.payout_status)
    ) {
      directPrizePayoutsPendingPaise += Number(p.amount_paise || 0);
    }
  }

  const cardEntryMap = new Map<string, number>();
  for (const c of cardsRes.data || []) {
    cardEntryMap.set(c.id, Math.round(Number(c.entry_amount || 0) * 100));
  }
  const matchMap = new Map<string, any>();
  for (const m of matchesRes.data || []) {
    matchMap.set(m.id, m);
  }

  let tournamentWalletGross = 0;
  let tournamentRefundsPaise = 0;
  let oneVsOneRefundsPaise = 0;
  let bonusRewardPaise = 0;
  let adminCreditPaise = 0;
  let adminDebitPaise = 0;
  const openEscrowByMatch = new Map<string, number>();

  for (const tx of txRes.data || []) {
    const amt = Number(tx.amount_paise || 0);
    if (tx.reference_type === 'one_vs_one_match' && tx.reference_id) {
      const m = matchMap.get(tx.reference_id);
      if (
        m &&
        m.match_mode === 'real' &&
        ['waiting', 'matched', 'room_submitted', 'ready', 'in_progress', 'result_submitted', 'disputed'].includes(m.status)
      ) {
        if (tx.transaction_type === 'ONE_VS_ONE_ENTRY_FEE') {
          openEscrowByMatch.set(tx.reference_id, (openEscrowByMatch.get(tx.reference_id) || 0) + amt);
        } else if (tx.transaction_type === 'ONE_VS_ONE_ENTRY_REFUND') {
          openEscrowByMatch.set(tx.reference_id, (openEscrowByMatch.get(tx.reference_id) || 0) - amt);
        }
      }
    }

    if (!inRange(tx.created_at)) continue;
    if (tx.transaction_type === 'TOURNAMENT_ENTRY_FEE') tournamentWalletGross += amt;
    else if (tx.transaction_type === 'TOURNAMENT_ENTRY_REFUND') tournamentRefundsPaise += amt;
    else if (tx.transaction_type === 'ONE_VS_ONE_ENTRY_REFUND' && tx.reference_type === 'one_vs_one_match') {
      oneVsOneRefundsPaise += amt;
    } else if (tx.transaction_type === 'BONUS_REWARD') bonusRewardPaise += amt;
    else if (tx.transaction_type === 'ADMIN_CREDIT') adminCreditPaise += amt;
    else if (tx.transaction_type === 'ADMIN_DEBIT') adminDebitPaise += amt;
  }

  let open1v1EscrowPaise = 0;
  for (const val of openEscrowByMatch.values()) {
    if (val > 0) open1v1EscrowPaise += val;
  }

  let tournamentManualGross = 0;
  for (const r of tourneyRegsRes.data || []) {
    if (
      ['approved', 'confirmed'].includes(r.status) &&
      r.payment_method &&
      !['wallet', 'free'].includes(r.payment_method) &&
      inRange(r.verified_at || r.confirmed_at || r.approved_at || r.created_at)
    ) {
      tournamentManualGross += Number(r.verified_amount_paise ?? r.amount_paise ?? 0);
    }
  }

  let tournamentPrizesAwardedPaise = 0;
  for (const pr of prizesRes.data || []) {
    if (inRange(pr.approved_at || pr.created_at)) {
      tournamentPrizesAwardedPaise += Number(pr.prize_amount_paise || 0);
    }
  }

  let oneVsOneSettledCount = 0;
  let oneVsOneGrossPaise = 0;
  let oneVsOneWinnerPayoutsPaise = 0;
  for (const s of settlementsRes.data || []) {
    const m = matchMap.get(s.match_id);
    if (
      s.mode === 'real' &&
      s.status === 'completed' &&
      m?.match_mode === 'real' &&
      s.winner_id &&
      inRange(s.settled_at || s.created_at)
    ) {
      oneVsOneSettledCount++;
      oneVsOneGrossPaise += (cardEntryMap.get(s.card_id) || 0) * 2;
      oneVsOneWinnerPayoutsPaise += Number(s.amount_paise || 0);
    }
  }

  let availableWalletsPaise = 0;
  let lockedWalletsPaise = 0;
  for (const w of walletsRes.data || []) {
    availableWalletsPaise += Number(w.available_balance_paise || 0);
    lockedWalletsPaise += Number(w.locked_balance_paise || 0);
  }

  const tournamentGrossPaise = tournamentWalletGross + tournamentManualGross;
  const tournamentNetRevenuePaise = tournamentGrossPaise - tournamentRefundsPaise - tournamentPrizesAwardedPaise;
  const oneVsOneCommissionPaise = oneVsOneGrossPaise - oneVsOneWinnerPayoutsPaise;
  const grossCollectionsPaise = (tournamentGrossPaise - tournamentRefundsPaise) + oneVsOneGrossPaise;
  const netRevenueProfitPaise =
    tournamentNetRevenuePaise +
    oneVsOneCommissionPaise -
    (bonusRewardPaise + adminCreditPaise - adminDebitPaise);

  // Build clean bucket series
  const bucketMap = new Map<string, FinancialSeriesPoint>();
  const toBucketKey = (iso: string) => {
    const ist = new Date(new Date(iso).getTime() + IST_OFFSET_MS);
    const y = ist.getUTCFullYear();
    const m = String(ist.getUTCMonth() + 1).padStart(2, '0');
    const d = String(ist.getUTCDate()).padStart(2, '0');
    if (granularity === 'monthly') return `${y}-${m}`;
    if (granularity === 'weekly') {
      const dow = (ist.getUTCDay() + 6) % 7;
      const mon = new Date(Date.UTC(y, ist.getUTCMonth(), ist.getUTCDate() - dow));
      return `${mon.getUTCFullYear()}-${String(mon.getUTCMonth() + 1).padStart(2, '0')}-${String(mon.getUTCDate()).padStart(2, '0')}`;
    }
    return `${y}-${m}-${d}`;
  };

  const ensureBucket = (key: string) => {
    let entry = bucketMap.get(key);
    if (!entry) {
      entry = {
        bucket: key,
        depositsPaise: 0,
        tournamentGrossPaise: 0,
        tournamentPrizesPaise: 0,
        oneVsOneGrossPaise: 0,
        oneVsOneCommissionPaise: 0,
        netProfitPaise: 0,
      };
      bucketMap.set(key, entry);
    }
    return entry;
  };

  for (const d of deposits) {
    const ts = d.approved_at || d.reviewed_at || d.created_at;
    if (d.status === 'approved' && inRange(ts)) {
      ensureBucket(toBucketKey(ts)).depositsPaise += Number(d.amount_paise || 0);
    }
  }
  for (const tx of txRes.data || []) {
    if (!inRange(tx.created_at)) continue;
    if (tx.transaction_type === 'TOURNAMENT_ENTRY_FEE') {
      const b = ensureBucket(toBucketKey(tx.created_at));
      b.tournamentGrossPaise += Number(tx.amount_paise || 0);
      b.netProfitPaise += Number(tx.amount_paise || 0);
    } else if (tx.transaction_type === 'TOURNAMENT_ENTRY_REFUND') {
      const b = ensureBucket(toBucketKey(tx.created_at));
      b.tournamentGrossPaise -= Number(tx.amount_paise || 0);
      b.netProfitPaise -= Number(tx.amount_paise || 0);
    }
  }
  for (const pr of prizesRes.data || []) {
    const ts = pr.approved_at || pr.created_at;
    if (inRange(ts)) {
      const b = ensureBucket(toBucketKey(ts));
      b.tournamentPrizesPaise += Number(pr.prize_amount_paise || 0);
      b.netProfitPaise -= Number(pr.prize_amount_paise || 0);
    }
  }
  for (const s of settlementsRes.data || []) {
    const ts = s.settled_at || s.created_at;
    const m = matchMap.get(s.match_id);
    if (s.mode === 'real' && s.status === 'completed' && m?.match_mode === 'real' && s.winner_id && inRange(ts)) {
      const g = (cardEntryMap.get(s.card_id) || 0) * 2;
      const comm = g - Number(s.amount_paise || 0);
      const b = ensureBucket(toBucketKey(ts));
      b.oneVsOneGrossPaise += g;
      b.oneVsOneCommissionPaise += comm;
      b.netProfitPaise += comm;
    }
  }

  return {
    timeframe,
    startIso,
    endIso,
    depositsApprovedPaise,
    depositsApprovedCount,
    depositsPendingPaise,
    payoutsDisbursedPaise,
    tournamentGrossPaise,
    tournamentRefundsPaise,
    tournamentPrizesAwardedPaise,
    tournamentNetRevenuePaise,
    oneVsOneSettledCount,
    oneVsOneGrossPaise,
    oneVsOneWinnerPayoutsPaise,
    oneVsOneCommissionPaise,
    oneVsOneRefundsPaise,
    bonusRewardPaise,
    adminCreditPaise,
    adminDebitPaise,
    grossCollectionsPaise,
    netRevenueProfitPaise,
    liabilities: {
      availableWalletsPaise,
      lockedWalletsPaise,
      directPrizePayoutsPendingPaise,
      open1v1EscrowPaise,
      totalPlatformLiabilitiesPaise:
        availableWalletsPaise + lockedWalletsPaise + directPrizePayoutsPendingPaise + open1v1EscrowPaise,
    },
    series: Array.from(bucketMap.values()).sort((a, b) => a.bucket.localeCompare(b.bucket)),
  };
}

export async function getAnalyticsSnapshot(
  adminId: string,
  timeframe: AnalyticsTimeframe,
  granularity: AnalyticsGranularity,
  customStart?: string,
  customEnd?: string
): Promise<FinancialAnalyticsSnapshot> {
  const { startIso, endIso } = resolveTimeframeBounds(timeframe, customStart, customEnd);
  const adminClient = createAdminClient();

  try {
    const { data, error } = await (adminClient.rpc as any)('admin_get_financial_analytics', {
      p_start_ts: startIso,
      p_end_ts: endIso,
      p_granularity: granularity,
      p_admin_id: adminId,
    });
    if (!error && data && typeof data === 'object') {
      return mapRpcAnalyticsSnapshot(timeframe, startIso, endIso, data);
    }
  } catch {
    // Fallback below if migration not yet applied
  }

  return computeAnalyticsFallback(timeframe, startIso, endIso, granularity);
}

export async function getAdminFinancialDashboardBundle(
  adminId: string,
  params: {
    timeframe: AnalyticsTimeframe;
    granularity: AnalyticsGranularity;
    customStart?: string;
    customEnd?: string;
  }
): Promise<{
  selected: FinancialAnalyticsSnapshot;
  comparisons: PeriodComparisonKPI;
}> {
  const { prevStartIso, prevEndIso } = resolveTimeframeBounds(
    params.timeframe,
    params.customStart,
    params.customEnd
  );

  const [selected, prevPeriod, today, yesterday, weekly, currentMonth, previousMonth, yearly, lifetime] =
    await Promise.all([
      getAnalyticsSnapshot(adminId, params.timeframe, params.granularity, params.customStart, params.customEnd),
      computeAnalyticsPeriodOnly(adminId, prevStartIso, prevEndIso, params.granularity),
      getAnalyticsSnapshot(adminId, 'today', 'daily'),
      getAnalyticsSnapshot(adminId, 'yesterday', 'daily'),
      getAnalyticsSnapshot(adminId, 'weekly', 'daily'),
      getAnalyticsSnapshot(adminId, 'current_month', 'daily'),
      getAnalyticsSnapshot(adminId, 'previous_month', 'daily'),
      getAnalyticsSnapshot(adminId, 'yearly', 'monthly'),
      getAnalyticsSnapshot(adminId, 'lifetime', 'monthly'),
    ]);

  return {
    selected,
    comparisons: {
      todayNetPaise: today.netRevenueProfitPaise,
      yesterdayNetPaise: yesterday.netRevenueProfitPaise,
      dayOverDayPct: computeGrowthPct(today.netRevenueProfitPaise, yesterday.netRevenueProfitPaise),
      currentMonthNetPaise: currentMonth.netRevenueProfitPaise,
      previousMonthNetPaise: previousMonth.netRevenueProfitPaise,
      monthOverMonthPct: computeGrowthPct(
        currentMonth.netRevenueProfitPaise,
        previousMonth.netRevenueProfitPaise
      ),
      weeklyNetPaise: weekly.netRevenueProfitPaise,
      yearlyNetPaise: yearly.netRevenueProfitPaise,
      lifetimeNetPaise: lifetime.netRevenueProfitPaise,
      selectedGrossPct: computeGrowthPct(selected.grossCollectionsPaise, prevPeriod.grossCollectionsPaise),
      selectedNetPct: computeGrowthPct(selected.netRevenueProfitPaise, prevPeriod.netRevenueProfitPaise),
    },
  };
}

async function computeAnalyticsPeriodOnly(
  adminId: string,
  startIso: string,
  endIso: string,
  granularity: AnalyticsGranularity
): Promise<FinancialAnalyticsSnapshot> {
  const adminClient = createAdminClient();
  try {
    const { data, error } = await (adminClient.rpc as any)('admin_get_financial_analytics', {
      p_start_ts: startIso,
      p_end_ts: endIso,
      p_granularity: granularity,
      p_admin_id: adminId,
    });
    if (!error && data) {
      return mapRpcAnalyticsSnapshot('custom', startIso, endIso, data);
    }
  } catch {
    // fallback
  }
  return computeAnalyticsFallback('custom', startIso, endIso, granularity);
}

export async function getWalletDiscrepanciesList(adminId: string): Promise<WalletDiscrepancyItem[]> {
  const adminClient = createAdminClient();
  try {
    const { data, error } = await (adminClient.rpc as any)('admin_detect_wallet_discrepancies', {
      p_user_id: null,
      p_admin_id: adminId,
    });
    if (!error && data?.success && Array.isArray(data.wallets)) {
      return data.wallets.map((w: any) => ({
        walletId: w.wallet_id,
        userId: w.user_id,
        playerName: w.player_name || 'Player',
        playerEmail: w.player_email || null,
        walletStatus: w.wallet_status || 'active',
        availableBalancePaise: Number(w.available_balance_paise || 0),
        lockedBalancePaise: Number(w.locked_balance_paise || 0),
        expectedLockedPaise: Number(w.expected_locked_paise || 0),
        lockedDeltaPaise: Number(w.locked_delta_paise || 0),
        totalDepositedPaise: Number(w.total_deposited_paise || 0),
        expectedDepositedPaise: Number(w.expected_deposited_paise || 0),
        depositedDeltaPaise: Number(w.deposited_delta_paise || 0),
        totalSpentPaise: Number(w.total_spent_paise || 0),
        expectedSpentPaise: Number(w.expected_spent_paise || 0),
        spentDeltaPaise: Number(w.spent_delta_paise || 0),
        totalEarningsPaise: Number(w.total_earnings_paise || 0),
        expectedEarningsPaise: Number(w.expected_earnings_paise || 0),
        earningsDeltaPaise: Number(w.earnings_delta_paise || 0),
        hasDiscrepancy: Boolean(w.has_discrepancy),
      }));
    }
  } catch {
    // Fallback below
  }

  const [walletsRes, profilesRes, depRes, txRes, payoutRes] = await Promise.all([
    (adminClient.from('player_wallets') as any).select('*'),
    (adminClient.from('profiles') as any).select('id, display_name, efootball_id, email'),
    (adminClient.from('wallet_deposits') as any).select('user_id, amount_paise').eq('status', 'approved'),
    (adminClient.from('wallet_transactions') as any).select('wallet_id, transaction_type, amount_paise, reference_type, status').eq('status', 'completed'),
    (adminClient.from('payout_transactions') as any).select('player_id, amount_paise, payout_status, prize_distribution_id').is('prize_distribution_id', null).in('payout_status', ['PENDING', 'PENDING_APPROVAL', 'APPROVED', 'PROCESSING']),
  ]);

  const profMap = new Map<string, any>((profilesRes.data || []).map((p: any) => [p.id, p]));
  const depMap = new Map<string, number>();
  for (const d of depRes.data || []) depMap.set(d.user_id, (depMap.get(d.user_id) || 0) + Number(d.amount_paise || 0));
  const lockMap = new Map<string, number>();
  for (const po of payoutRes.data || []) lockMap.set(po.player_id, (lockMap.get(po.player_id) || 0) + Number(po.amount_paise || 0));

  const spentMap = new Map<string, { spent: number; refund: number; earn: number }>();
  for (const t of txRes.data || []) {
    const cur = spentMap.get(t.wallet_id) || { spent: 0, refund: 0, earn: 0 };
    const amt = Number(t.amount_paise || 0);
    if (['TOURNAMENT_ENTRY_FEE', 'ONE_VS_ONE_ENTRY_FEE'].includes(t.transaction_type)) cur.spent += amt;
    else if (
      (t.transaction_type === 'TOURNAMENT_ENTRY_REFUND') ||
      (t.transaction_type === 'ONE_VS_ONE_ENTRY_REFUND' && t.reference_type !== 'payout')
    ) {
      cur.refund += amt;
    } else if (['TOURNAMENT_PRIZE', 'ONE_VS_ONE_PRIZE', 'MATCH_WIN_PRIZE', 'BONUS_REWARD'].includes(t.transaction_type)) {
      cur.earn += amt;
    }
    spentMap.set(t.wallet_id, cur);
  }

  return (walletsRes.data || []).map((w: any): WalletDiscrepancyItem => {
    const p = profMap.get(w.user_id);
    const txSums = spentMap.get(w.id) || { spent: 0, refund: 0, earn: 0 };
    const expLocked = lockMap.get(w.user_id) || 0;
    const expDep = depMap.get(w.user_id) || 0;
    const expSpent = Math.max(0, txSums.spent - txSums.refund);
    const expEarn = txSums.earn;
    const curEarn = Number(w.total_earnings_paise || 0);
    return {
      walletId: w.id,
      userId: w.user_id,
      playerName: p?.display_name || p?.efootball_id || 'Player',
      playerEmail: p?.email || null,
      walletStatus: w.status || 'active',
      availableBalancePaise: Number(w.available_balance_paise || 0),
      lockedBalancePaise: Number(w.locked_balance_paise || 0),
      expectedLockedPaise: expLocked,
      lockedDeltaPaise: Number(w.locked_balance_paise || 0) - expLocked,
      totalDepositedPaise: Number(w.total_deposited_paise || 0),
      expectedDepositedPaise: expDep,
      depositedDeltaPaise: Number(w.total_deposited_paise || 0) - expDep,
      totalSpentPaise: Number(w.total_spent_paise || 0),
      expectedSpentPaise: expSpent,
      spentDeltaPaise: Number(w.total_spent_paise || 0) - expSpent,
      totalEarningsPaise: curEarn,
      expectedEarningsPaise: expEarn,
      earningsDeltaPaise: curEarn - expEarn,
      hasDiscrepancy:
        Number(w.available_balance_paise || 0) < 0 ||
        Number(w.locked_balance_paise || 0) < 0 ||
        Number(w.locked_balance_paise || 0) !== expLocked ||
        Number(w.total_deposited_paise || 0) !== expDep ||
        Number(w.total_spent_paise || 0) !== expSpent,
    };
  });
}

export async function getAdminUsersControlDirectory(): Promise<AdminUserControlRow[]> {
  const adminClient = createAdminClient();
  const [profilesRes, walletsRes] = await Promise.all([
    (adminClient.from('profiles') as any).select('*').order('created_at', { ascending: false }),
    (adminClient.from('player_wallets') as any).select('*'),
  ]);

  const walletByUser = new Map<string, any>((walletsRes.data || []).map((w: any) => [w.user_id, w]));
  return (profilesRes.data || []).map((p: any): AdminUserControlRow => {
    const w = walletByUser.get(p.id) || {};
    return {
      userId: p.id,
      displayName: p.display_name || p.efootball_id || 'Player',
      email: p.email || null,
      efootballId: p.efootball_id || null,
      whatsappVerified: Boolean(p.whatsapp_verified),
      efootballVerified: Boolean(p.efootball_id_verified),
      accountStatus: (p.account_status as 'active' | 'suspended' | 'disabled') || 'active',
      loginDisabled: Boolean(p.login_disabled),
      tournamentAccessDisabled: Boolean(p.tournament_access_disabled),
      oneVsOneDisabled: Boolean(p.one_vs_one_disabled),
      depositsDisabled: Boolean(p.deposits_disabled || w.deposits_disabled),
      withdrawalsDisabled: Boolean(p.withdrawals_disabled || w.withdrawals_disabled),
      chatDisabled: Boolean(p.chat_disabled),
      restrictionReason: p.restriction_reason || p.suspension_reason || w.freeze_reason || null,
      restrictionExpiresAt: p.restriction_expires_at || w.restriction_expires_at || null,
      adminNotes: p.admin_notes || null,
      walletStatus: (w.status as 'active' | 'frozen' | 'suspended') || 'active',
      availableBalancePaise: Number(w.available_balance_paise || 0),
      lockedBalancePaise: Number(w.locked_balance_paise || 0),
      totalDepositedPaise: Number(w.total_deposited_paise || 0),
      totalSpentPaise: Number(w.total_spent_paise || 0),
      totalEarningsPaise: Number(w.total_earnings_paise || 0),
      dailyDepositLimitPaise: w.daily_deposit_limit_paise !== null && w.daily_deposit_limit_paise !== undefined ? Number(w.daily_deposit_limit_paise) : null,
      monthlyDepositLimitPaise: w.monthly_deposit_limit_paise !== null && w.monthly_deposit_limit_paise !== undefined ? Number(w.monthly_deposit_limit_paise) : null,
      dailyWithdrawalLimitPaise: w.daily_withdrawal_limit_paise !== null && w.daily_withdrawal_limit_paise !== undefined ? Number(w.daily_withdrawal_limit_paise) : null,
      monthlyWithdrawalLimitPaise: w.monthly_withdrawal_limit_paise !== null && w.monthly_withdrawal_limit_paise !== undefined ? Number(w.monthly_withdrawal_limit_paise) : null,
      createdAt: p.created_at,
    };
  });
}

export async function getPlayerFullFinancialProfile(
  adminId: string,
  userId: string
): Promise<PlayerFinancialProfileDetail | null> {
  const adminClient = createAdminClient();
  const [users, txRes, depRes, poRes, histRes, discList] = await Promise.all([
    getAdminUsersControlDirectory(),
    (adminClient.from('wallet_transactions') as any)
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(100),
    (adminClient.from('wallet_deposits') as any)
      .select('id, deposit_reference, amount_paise, status, utr_reference, created_at')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(50),
    (adminClient.from('payout_transactions') as any)
      .select('id, payout_reference, amount_paise, payout_status, utr_reference, created_at')
      .eq('player_id', userId)
      .order('created_at', { ascending: false })
      .limit(50),
    (adminClient.from('user_restriction_history') as any)
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(50)
      .then((r: any) => r)
      .catch(() => ({ data: [] })),
    getWalletDiscrepanciesList(adminId),
  ]);

  const user = users.find((u) => u.userId === userId);
  if (!user) return null;

  return {
    user,
    transactions: (txRes.data || []).map((t: any) => ({
      id: t.id,
      transactionRef: t.transaction_ref,
      transactionType: t.transaction_type,
      amountPaise: Number(t.amount_paise || 0),
      amountInr: Number(t.amount_inr || 0),
      status: t.status,
      referenceType: t.reference_type,
      referenceId: t.reference_id || null,
      description: t.description || null,
      balanceAfterPaise: t.balance_after_paise !== null && t.balance_after_paise !== undefined ? Number(t.balance_after_paise) : null,
      createdAt: t.created_at,
    })),
    deposits: (depRes.data || []).map((d: any) => ({
      id: d.id,
      depositReference: d.deposit_reference,
      amountPaise: Number(d.amount_paise || 0),
      status: d.status,
      utrReference: d.utr_reference,
      createdAt: d.created_at,
    })),
    payouts: (poRes.data || []).map((p: any) => ({
      id: p.id,
      payoutReference: p.payout_reference,
      amountPaise: Number(p.amount_paise || 0),
      payoutStatus: p.payout_status,
      utrReference: p.utr_reference || null,
      createdAt: p.created_at,
    })),
    restrictionHistory: (histRes?.data || []).map(
      (h: any): UserRestrictionHistoryItem => ({
        id: h.id,
        userId: h.user_id,
        adminId: h.admin_id || null,
        adminEmail: null,
        actionType: h.action_type,
        isPermanent: Boolean(h.is_permanent),
        expiresAt: h.expires_at || null,
        reason: h.reason,
        adminNotes: h.admin_notes || null,
        previousState: h.previous_state || {},
        newState: h.new_state || {},
        createdAt: h.created_at,
      })
    ),
    discrepancy: discList.find((d) => d.userId === userId) || null,
  };
}

export async function getGlobalFinancialControls(): Promise<GlobalFinancialControls> {
  const adminClient = createAdminClient();
  const { data } = await (adminClient.from('site_settings') as any)
    .select('value')
    .eq('key', 'global_financial_controls')
    .maybeSingle();
  return normalizeGlobalControls(data?.value);
}

export async function listAdminApprovalRequests(): Promise<AdminApprovalRequestRecord[]> {
  const adminClient = createAdminClient();
  try {
    const { data, error } = await (adminClient.from('admin_approval_requests') as any)
      .select('*')
      .order('created_at', { ascending: false })
      .limit(100);
    if (error || !data) return [];

    const adminIds = [...new Set(data.map((r: any) => r.requester_id).filter(Boolean))];
    const targetIds = [...new Set(data.map((r: any) => r.target_user_id).filter(Boolean))];

    const [adminsRes, targetsRes] = await Promise.all([
      adminIds.length > 0 ? (adminClient.from('admin_users') as any).select('id, email').in('id', adminIds) : { data: [] },
      targetIds.length > 0 ? (adminClient.from('profiles') as any).select('id, display_name').in('id', targetIds) : { data: [] },
    ]);

    const adminEmailMap = new Map<string, string>((adminsRes.data || []).map((a: any) => [a.id, a.email]));
    const targetNameMap = new Map<string, string>((targetsRes.data || []).map((t: any) => [t.id, t.display_name]));

    return data.map(
      (r: any): AdminApprovalRequestRecord => ({
        id: r.id,
        requestRef: r.request_ref,
        actionType: r.action_type,
        targetUserId: r.target_user_id || null,
        targetUserName: r.target_user_id ? targetNameMap.get(r.target_user_id) || r.target_user_id : null,
        requesterId: r.requester_id,
        requesterEmail: adminEmailMap.get(r.requester_id) || null,
        requesterRole: r.requester_role,
        requiredApproverScope: r.required_approver_scope,
        status: r.status,
        payload: r.payload || {},
        dryRunPreview: r.dry_run_preview || {},
        reason: r.reason,
        approverId: r.approver_id || null,
        approverRole: r.approver_role || null,
        decisionNotes: r.decision_notes || null,
        decidedAt: r.decided_at || null,
        executedAt: r.executed_at || null,
        executionResult: r.execution_result || null,
        expiresAt: r.expires_at,
        createdAt: r.created_at,
      })
    );
  } catch {
    return [];
  }
}

export async function listRecoverySnapshots(): Promise<RecoverySnapshotRecord[]> {
  const adminClient = createAdminClient();
  try {
    const { data, error } = await (adminClient.from('admin_recovery_snapshots') as any)
      .select('*')
      .order('created_at', { ascending: false })
      .limit(50);
    if (error || !data) return [];
    return data.map((s: any) => ({
      id: s.id,
      snapshotRef: s.snapshot_ref,
      actionType: s.action_type,
      executedBy: s.executed_by,
      reason: s.reason,
      beforeSnapshot: s.before_snapshot || {},
      afterSummary: s.after_summary || {},
      createdAt: s.created_at,
    }));
  } catch {
    return [];
  }
}

function escapeCsvCell(val: string | number): string {
  const str = String(val ?? '');
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function escapeXml(val: string | number): string {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildCsvAndExcel(
  title: string,
  headers: string[],
  rows: Array<Array<string | number>>
): { csvContent: string; excelXmlContent: string } {
  const csvLines = [
    headers.map(escapeCsvCell).join(','),
    ...rows.map((row) => row.map(escapeCsvCell).join(',')),
  ];
  const csvContent = '\uFEFF' + csvLines.join('\r\n');

  const headerCells = headers
    .map((h) => `<Cell ss:StyleID="hdr"><Data ss:Type="String">${escapeXml(h)}</Data></Cell>`)
    .join('');
  const bodyRows = rows
    .map((row) => {
      const cells = row
        .map((c) => {
          const isNum = typeof c === 'number' && Number.isFinite(c);
          return `<Cell><Data ss:Type="${isNum ? 'Number' : 'String'}">${escapeXml(c)}</Data></Cell>`;
        })
        .join('');
      return `<Row>${cells}</Row>`;
    })
    .join('\n');

  const excelXmlContent = `<?xml version="1.0"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
 xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
 <Styles>
  <Style ss:ID="hdr">
   <Font ss:Bold="1" ss:Color="#FFFFFF"/>
   <Interior ss:Color="#08088F" ss:Pattern="Solid"/>
  </Style>
 </Styles>
 <Worksheet ss:Name="${escapeXml(title.slice(0, 31))}">
  <Table>
   <Row>${headerCells}</Row>
   ${bodyRows}
  </Table>
 </Worksheet>
</Workbook>`;

  return { csvContent, excelXmlContent };
}

export async function generateFinancialReportDataset(
  adminId: string,
  reportType: FinancialReportType,
  startDate?: string,
  endDate?: string
): Promise<GeneratedReportResult> {
  const adminClient = createAdminClient();
  const { startIso, endIso } = resolveTimeframeBounds(
    startDate && endDate ? 'custom' : 'current_month',
    startDate,
    endDate
  );

  let title = 'Financial Report';
  let headers: string[] = [];
  let rows: Array<Array<string | number>> = [];
  const stamp = new Date().toISOString().slice(0, 10);

  if (reportType === 'daily_closing' || reportType === 'monthly_statement') {
    const tf: AnalyticsTimeframe = reportType === 'daily_closing' ? 'today' : 'current_month';
    const gran: AnalyticsGranularity = reportType === 'daily_closing' ? 'daily' : 'monthly';
    const snap = await getAnalyticsSnapshot(adminId, tf, gran);
    title = reportType === 'daily_closing' ? 'Daily Financial Closing' : 'Monthly Financial Statement';
    headers = ['Metric', 'Amount (INR)', 'Amount (Paise)', 'Classification'];
    rows = [
      ['Approved Custodial Deposits', snap.depositsApprovedPaise / 100, snap.depositsApprovedPaise, 'Custodial Inflow (Liability)'],
      ['Pending Custodial Deposits', snap.depositsPendingPaise / 100, snap.depositsPendingPaise, 'Pending Review'],
      ['Tournament Gross Entry Fees', snap.tournamentGrossPaise / 100, snap.tournamentGrossPaise, 'Revenue Inflow'],
      ['Tournament Entry Refunds', snap.tournamentRefundsPaise / 100, snap.tournamentRefundsPaise, 'Revenue Contra'],
      ['Tournament Prizes Awarded', snap.tournamentPrizesAwardedPaise / 100, snap.tournamentPrizesAwardedPaise, 'Prize Cost'],
      ['Tournament Net Revenue', snap.tournamentNetRevenuePaise / 100, snap.tournamentNetRevenuePaise, 'Net Revenue'],
      ['1v1 Settled Gross Pool', snap.oneVsOneGrossPaise / 100, snap.oneVsOneGrossPaise, 'Revenue Inflow'],
      ['1v1 Winner Payouts', snap.oneVsOneWinnerPayoutsPaise / 100, snap.oneVsOneWinnerPayoutsPaise, 'Prize Cost'],
      ['1v1 Platform Commission', snap.oneVsOneCommissionPaise / 100, snap.oneVsOneCommissionPaise, 'Realized Commission'],
      ['1v1 Cancelled/Draw Refunds', snap.oneVsOneRefundsPaise / 100, snap.oneVsOneRefundsPaise, 'Operational Refund'],
      ['Admin Credits & Bonuses', (snap.adminCreditPaise + snap.bonusRewardPaise) / 100, snap.adminCreditPaise + snap.bonusRewardPaise, 'Adjustment Outflow'],
      ['Admin Debits Recovered', snap.adminDebitPaise / 100, snap.adminDebitPaise, 'Adjustment Recovery'],
      ['Net Platform Revenue / Profit', snap.netRevenueProfitPaise / 100, snap.netRevenueProfitPaise, 'Net Profit'],
      ['Available Player Wallet Liability', snap.liabilities.availableWalletsPaise / 100, snap.liabilities.availableWalletsPaise, 'Liability'],
      ['Locked Redemption Liability', snap.liabilities.lockedWalletsPaise / 100, snap.liabilities.lockedWalletsPaise, 'Liability'],
      ['Open 1v1 Escrow Liability', snap.liabilities.open1v1EscrowPaise / 100, snap.liabilities.open1v1EscrowPaise, 'Escrow Liability'],
    ];
  } else if (reportType === 'player_financial') {
    title = 'Player Financial Report';
    const users = await getAdminUsersControlDirectory();
    headers = ['User ID', 'Player Name', 'Email', 'Account Status', 'Wallet Status', 'Available (INR)', 'Locked (INR)', 'Deposited (INR)', 'Spent (INR)', 'Earnings (INR)'];
    rows = users.map((u) => [
      u.userId,
      u.displayName,
      u.email || '',
      u.accountStatus,
      u.walletStatus,
      u.availableBalancePaise / 100,
      u.lockedBalancePaise / 100,
      u.totalDepositedPaise / 100,
      u.totalSpentPaise / 100,
      u.totalEarningsPaise / 100,
    ]);
  } else if (reportType === 'tournament_revenue') {
    title = 'Tournament Revenue Report';
    const [tRes, txRes, prRes] = await Promise.all([
      (adminClient.from('tournaments') as any).select('id, name, status, is_paid, entry_fee_paise, prize_pool_paise, confirmed_slots_count, created_at').order('created_at', { ascending: false }),
      (adminClient.from('wallet_transactions') as any).select('tournament_id, transaction_type, amount_paise').eq('status', 'completed').in('transaction_type', ['TOURNAMENT_ENTRY_FEE', 'TOURNAMENT_ENTRY_REFUND']),
      (adminClient.from('prize_distributions') as any).select('tournament_id, prize_amount_paise').eq('status', 'awarded'),
    ]);
    headers = ['Tournament ID', 'Name', 'Status', 'Paid', 'Confirmed Slots', 'Wallet Gross (INR)', 'Wallet Refunds (INR)', 'Prizes Awarded (INR)', 'Net Revenue (INR)'];
    rows = (tRes.data || []).map((t: any) => {
      const gross = (txRes.data || []).filter((x: any) => x.tournament_id === t.id && x.transaction_type === 'TOURNAMENT_ENTRY_FEE').reduce((s: number, x: any) => s + Number(x.amount_paise || 0), 0);
      const ref = (txRes.data || []).filter((x: any) => x.tournament_id === t.id && x.transaction_type === 'TOURNAMENT_ENTRY_REFUND').reduce((s: number, x: any) => s + Number(x.amount_paise || 0), 0);
      const prz = (prRes.data || []).filter((x: any) => x.tournament_id === t.id).reduce((s: number, x: any) => s + Number(x.prize_amount_paise || 0), 0);
      return [t.id, t.name, t.status, t.is_paid ? 'Yes' : 'No', Number(t.confirmed_slots_count || 0), gross / 100, ref / 100, prz / 100, (gross - ref - prz) / 100];
    });
  } else if (reportType === 'one_vs_one_revenue') {
    title = '1v1 Settled Revenue Report';
    const [sRes, cRes, mRes] = await Promise.all([
      (adminClient.from('one_vs_one_settlements') as any).select('*').order('created_at', { ascending: false }).limit(500),
      (adminClient.from('one_vs_one_cards') as any).select('id, name, entry_amount'),
      (adminClient.from('one_vs_one_matches') as any).select('id, match_code, match_mode, status'),
    ]);
    const cMap = new Map<string, any>((cRes.data || []).map((c: any) => [c.id, c]));
    const mMap = new Map<string, any>((mRes.data || []).map((m: any) => [m.id, m]));
    headers = ['Settlement Ref', 'Match Code', 'Card', 'Mode', 'Status', 'Gross Entry (INR)', 'Winner Payout (INR)', 'Platform Commission (INR)', 'Settled At'];
    rows = (sRes.data || []).map((s: any) => {
      const c = cMap.get(s.card_id);
      const m = mMap.get(s.match_id);
      const grossInr = s.mode === 'real' && s.winner_id ? Number(c?.entry_amount || 0) * 2 : 0;
      const winInr = Number(s.amount_paise || 0) / 100;
      return [s.settlement_ref, m?.match_code || s.match_id, c?.name || s.card_id, s.mode, s.status, grossInr, winInr, grossInr - winInr, s.settled_at || s.created_at];
    });
  } else if (reportType === 'pending_liabilities') {
    title = 'Pending Financial Liabilities';
    const [wRes, poRes, pMapRes] = await Promise.all([
      (adminClient.from('player_wallets') as any).select('user_id, available_balance_paise, locked_balance_paise, status').or('available_balance_paise.gt.0,locked_balance_paise.gt.0'),
      (adminClient.from('payout_transactions') as any).select('player_id, payout_reference, amount_paise, payout_status, deadline_at').in('payout_status', ['PENDING', 'PENDING_APPROVAL', 'APPROVED', 'PROCESSING']),
      (adminClient.from('profiles') as any).select('id, display_name, email'),
    ]);
    const pMap = new Map<string, any>((pMapRes.data || []).map((p: any) => [p.id, p]));
    headers = ['Liability Type', 'Reference / User ID', 'Player', 'Status', 'Amount (INR)', 'Deadline / Updated'];
    rows = [
      ...(wRes.data || []).map((w: any) => {
        const p = pMap.get(w.user_id);
        return ['Wallet Balance (Avail + Locked)', w.user_id, p?.display_name || 'Player', w.status, (Number(w.available_balance_paise || 0) + Number(w.locked_balance_paise || 0)) / 100, 'Custodial'];
      }),
      ...(poRes.data || []).map((po: any) => {
        const p = pMap.get(po.player_id);
        return ['Pending Payout Request', po.payout_reference, p?.display_name || 'Player', po.payout_status, Number(po.amount_paise || 0) / 100, po.deadline_at || ''];
      }),
    ];
  } else if (reportType === 'failed_transactions') {
    title = 'Failed & Disputed Transactions';
    const [depRes, poRes, setRes] = await Promise.all([
      (adminClient.from('wallet_deposits') as any).select('deposit_reference, user_id, amount_inr, status, rejection_reason, created_at').in('status', ['rejected', 'cancelled']),
      (adminClient.from('payout_transactions') as any).select('payout_reference, player_id, amount_inr, payout_status, failure_reason, created_at').in('payout_status', ['FAILED', 'REJECTED']),
      (adminClient.from('one_vs_one_settlements') as any).select('settlement_ref, match_id, amount_inr, status, failure_reason, created_at').eq('status', 'failed'),
    ]);
    headers = ['Source', 'Reference', 'Target ID', 'Status', 'Amount (INR)', 'Reason', 'Created At'];
    rows = [
      ...(depRes.data || []).map((d: any) => ['Deposit', d.deposit_reference, d.user_id, d.status, Number(d.amount_inr || 0), d.rejection_reason || '', d.created_at]),
      ...(poRes.data || []).map((p: any) => ['Payout', p.payout_reference, p.player_id, p.payout_status, Number(p.amount_inr || 0), p.failure_reason || '', p.created_at]),
      ...(setRes.data || []).map((s: any) => ['1v1 Settlement', s.settlement_ref, s.match_id, s.status, Number(s.amount_inr || 0), s.failure_reason || '', s.created_at]),
    ];
  } else {
    title = 'Immutable Audit Export';
    const [finRes, admRes] = await Promise.all([
      (adminClient.from('financial_audit_logs') as any).select('*').gte('created_at', startIso).lt('created_at', endIso).order('created_at', { ascending: false }).limit(500),
      (adminClient.from('admin_audit_logs') as any).select('*').gte('created_at', startIso).lt('created_at', endIso).order('created_at', { ascending: false }).limit(500),
    ]);
    headers = ['Log Stream', 'Actor / Admin ID', 'Action', 'Target Type', 'Target ID', 'Reason / Details', 'Created At'];
    rows = [
      ...(finRes.data || []).map((f: any) => ['Financial Audit', f.actor_id || '', f.action, f.target_type, f.target_id, JSON.stringify(f.metadata || {}), f.created_at]),
      ...(admRes.data || []).map((a: any) => ['Admin Audit', a.admin_id || '', a.action, a.entity_type, a.target_user_id || '', a.reason || '', a.created_at]),
    ];
  }

  const { csvContent, excelXmlContent } = buildCsvAndExcel(title, headers, rows);
  return {
    reportType,
    title,
    generatedAt: new Date().toISOString(),
    headers,
    rows,
    csvContent,
    excelXmlContent,
    filenameBase: `efootball_${reportType}_${stamp}`,
  };
}

export async function runResetAndRecoveryRpc(params: {
  adminId: string;
  action: RecoveryActionType;
  payload?: Record<string, unknown>;
  dryRun: boolean;
  confirmationPhrase?: string;
  reason: string;
  approvalId?: string;
}) {
  const adminClient = createAdminClient();
  const { data, error } = await (adminClient.rpc as any)('admin_reset_and_recovery_action', {
    p_action: params.action,
    p_payload: params.payload || {},
    p_dry_run: params.dryRun,
    p_confirmation_phrase: params.confirmationPhrase || null,
    p_reason: params.reason,
    p_admin_id: params.adminId,
    p_approval_id: params.approvalId || null,
  });
  if (error) return { success: false, error: error.message };
  return data;
}
