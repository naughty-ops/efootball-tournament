'use client';

import React, { useState, useTransition } from 'react';
import Link from 'next/link';
import {
  TrendingUp,
  Wallet,
  ShieldCheck,
  AlertTriangle,
  FileSpreadsheet,
  RotateCcw,
  Globe,
  CheckCircle2,
  XCircle,
  Download,
  RefreshCw,
  ArrowUpRight,
  Lock,
  Loader2,
  Users,
  CheckSquare,
} from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import RevenueChartCard from './RevenueChartCard';
import type {
  AdminApprovalRequestRecord,
  AnalyticsGranularity,
  AnalyticsTimeframe,
  FinancialAnalyticsSnapshot,
  FinancialReportType,
  GeneratedReportResult,
  GlobalFinancialControls,
  PeriodComparisonKPI,
  RecoveryActionType,
  RecoverySnapshotRecord,
  WalletDiscrepancyItem,
} from '@/types/adminControls';
import {
  bulkFreezeOrRestoreWalletsAction,
  generateFinancialReportAction,
  getAdminAnalyticsAction,
  getWalletDiscrepanciesAction,
  listApprovalsAction,
  listRecoverySnapshotsAction,
  reviewApprovalRequestAction,
  runRecoveryCenterAction,
  updateGlobalFinancialControlsAction,
} from '@/app/actions/adminFinancialActions';
import { formatDate } from '@/lib/utils';

interface AdminFinancialControlCenterProps {
  currentAdminId: string;
  isSuperAdmin: boolean;
  initialBundle: {
    selected: FinancialAnalyticsSnapshot;
    comparisons: PeriodComparisonKPI;
  };
  initialDiscrepancies: WalletDiscrepancyItem[];
  initialApprovals: AdminApprovalRequestRecord[];
  initialGlobalControls: GlobalFinancialControls;
  initialSnapshots: RecoverySnapshotRecord[];
}

const TIMEFRAMES: Array<{ id: AnalyticsTimeframe; label: string }> = [
  { id: 'today', label: 'Today' },
  { id: 'yesterday', label: 'Yesterday' },
  { id: 'weekly', label: 'Weekly' },
  { id: 'current_month', label: 'Current Month' },
  { id: 'previous_month', label: 'Previous Month' },
  { id: 'yearly', label: 'Yearly' },
  { id: 'lifetime', label: 'Lifetime' },
  { id: 'custom', label: 'Custom Range' },
];

const RECOVERY_ACTIONS: Array<{
  action: RecoveryActionType;
  label: string;
  description: string;
  needsHours?: boolean;
  needsTxId?: boolean;
}> = [
  {
    action: 'recalculate_wallet_stats',
    label: 'Recalculate Wallet Statistics',
    description: 'Recompute total_spent_paise & total_earnings_paise from completed ledger entries (preserves available balances).',
  },
  {
    action: 'reconcile_wallet_balances',
    label: 'Reconcile Locked Redemption Balances',
    description: 'Align player_wallets.locked_balance_paise with active pending wallet redemption payouts.',
  },
  {
    action: 'resolve_stale_deposits',
    label: 'Resolve Stale Deposit Requests',
    description: 'Cancel unreviewed pending/under_review deposits older than threshold hours without crediting.',
    needsHours: true,
  },
  {
    action: 'resolve_stale_payouts',
    label: 'Resolve Stale Wallet Payouts',
    description: 'Fail stale PENDING wallet redemptions older than threshold hours and refund locked funds atomically.',
    needsHours: true,
  },
  {
    action: 'reset_wallet_limits',
    label: 'Reset Custom User Wallet Limits',
    description: 'Clear per-user daily/monthly deposit & withdrawal limit overrides back to platform defaults.',
  },
  {
    action: 'reset_upi_rotation',
    label: 'Reset UPI Rotation State Safely',
    description: 'Reset UPI cycle counter state while keeping deposit history and UPI audit trails untouched.',
  },
  {
    action: 'restore_eligible_restrictions',
    label: 'Restore Expired Account Restrictions',
    description: 'Restore accounts and wallets whose restriction_expires_at has already passed.',
  },
  {
    action: 'reverse_admin_adjustment',
    label: 'Compensating Reversal of Admin Credit/Debit',
    description: 'Create an immutable offsetting ADMIN_CREDIT/ADMIN_DEBIT entry referencing the original transaction UUID.',
    needsTxId: true,
  },
];

const REPORT_TYPES: Array<{ id: FinancialReportType; label: string; desc: string }> = [
  { id: 'daily_closing', label: 'Daily Financial Closing', desc: 'IST day custodial deposits, realized profits & liabilities' },
  { id: 'monthly_statement', label: 'Monthly Financial Statement', desc: 'Month-to-date tournament, 1v1 commission & payout statement' },
  { id: 'player_financial', label: 'Player-Wise Financial Report', desc: 'All players balances, locked funds, deposits & spend' },
  { id: 'tournament_revenue', label: 'Tournament Revenue Report', desc: 'Gross collections, refunds, prizes awarded & net margin' },
  { id: 'one_vs_one_revenue', label: '1v1 Settled Revenue Report', desc: 'Completed real settlements, payouts & platform commissions' },
  { id: 'pending_liabilities', label: 'Pending Liabilities Report', desc: 'Available + locked balances + unpaid payout commitments' },
  { id: 'failed_transactions', label: 'Failed & Disputed Report', desc: 'Rejected deposits, failed payouts & failed 1v1 settlements' },
  { id: 'audit_logs', label: 'Audit Logs Export', desc: 'Financial & administrative immutable audit trail' },
];

function fmtInr(paise: number): string {
  return `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export default function AdminFinancialControlCenter({
  currentAdminId,
  isSuperAdmin,
  initialBundle,
  initialDiscrepancies,
  initialApprovals,
  initialGlobalControls,
  initialSnapshots,
}: AdminFinancialControlCenterProps) {
  const [activeTab, setActiveTab] = useState<
    'analytics' | 'discrepancies' | 'approvals' | 'global' | 'reports' | 'recovery'
  >('analytics');
  const [isPending, startTransition] = useTransition();
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; msg: string } | null>(null);

  // Analytics state
  const [timeframe, setTimeframe] = useState<AnalyticsTimeframe>('current_month');
  const [granularity, setGranularity] = useState<AnalyticsGranularity>('daily');
  const [customStart, setCustomStart] = useState('');
  const [customEnd, setCustomEnd] = useState('');
  const [bundle, setBundle] = useState(initialBundle);

  // Discrepancies & bulk state
  const [discrepancies, setDiscrepancies] = useState<WalletDiscrepancyItem[]>(initialDiscrepancies);
  const [selectedBulkUsers, setSelectedBulkUsers] = useState<string[]>([]);
  const [bulkReason, setBulkReason] = useState('');

  // Approvals state
  const [approvals, setApprovals] = useState<AdminApprovalRequestRecord[]>(initialApprovals);
  const [decisionNotes, setDecisionNotes] = useState<Record<string, string>>({});

  // Global controls state
  const [controls, setControls] = useState<GlobalFinancialControls>(initialGlobalControls);
  const [controlsReason, setControlsReason] = useState('');

  // Reports state
  const [reportStart, setReportStart] = useState('');
  const [reportEnd, setReportEnd] = useState('');
  const [previewReport, setPreviewReport] = useState<GeneratedReportResult | null>(null);

  // Recovery center state
  const [recoveryAction, setRecoveryAction] = useState<RecoveryActionType>('recalculate_wallet_stats');
  const [staleHours, setStaleHours] = useState('72');
  const [reverseTxId, setReverseTxId] = useState('');
  const [recoveryReason, setRecoveryReason] = useState('');
  const [confirmPhrase, setConfirmPhrase] = useState('');
  const [dryRunResult, setDryRunResult] = useState<Record<string, unknown> | null>(null);
  const [snapshots, setSnapshots] = useState<RecoverySnapshotRecord[]>(initialSnapshots);

  const refreshAnalytics = (tf: AnalyticsTimeframe, gran: AnalyticsGranularity, s = customStart, e = customEnd) => {
    setFeedback(null);
    startTransition(async () => {
      const res = await getAdminAnalyticsAction({
        timeframe: tf,
        granularity: gran,
        customStart: s || undefined,
        customEnd: e || undefined,
      });
      if (!res.success || !res.data) {
        setFeedback({ type: 'error', msg: res.error || 'Failed to load analytics.' });
        return;
      }
      setBundle(res.data);
    });
  };

  const handleBulkAction = (action: 'freeze' | 'unfreeze') => {
    setFeedback(null);
    startTransition(async () => {
      const res = await bulkFreezeOrRestoreWalletsAction({
        userIds: selectedBulkUsers,
        action,
        reason: bulkReason,
      });
      if (!res.success) {
        setFeedback({ type: 'error', msg: res.error || res.errors?.join('; ') || 'Bulk action failed.' });
        return;
      }
      setFeedback({ type: 'success', msg: `${action === 'freeze' ? 'Froze' : 'Unfroze'} ${res.updatedCount} wallets.` });
      setSelectedBulkUsers([]);
      setBulkReason('');
      const refreshed = await getWalletDiscrepanciesAction();
      if (refreshed.success && refreshed.data) setDiscrepancies(refreshed.data);
    });
  };

  const handleReviewApproval = (reqId: string, decision: 'approve' | 'reject') => {
    setFeedback(null);
    startTransition(async () => {
      const res = await reviewApprovalRequestAction({
        requestId: reqId,
        decision,
        decisionNotes: decisionNotes[reqId] || '',
      });
      if (!res.success) {
        setFeedback({ type: 'error', msg: res.error || 'Failed to review request.' });
        return;
      }
      setFeedback({ type: 'success', msg: `Request ${decision === 'approve' ? 'approved & executed' : 'rejected'}.` });
      const listRes = await listApprovalsAction();
      if (listRes.success && listRes.data) setApprovals(listRes.data);
    });
  };

  const handleSaveGlobalControls = (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    startTransition(async () => {
      const res = await updateGlobalFinancialControlsAction({
        controls,
        reason: controlsReason,
      });
      if (!res.success) {
        setFeedback({ type: 'error', msg: res.error || 'Failed to save global controls.' });
        return;
      }
      setControlsReason('');
      setFeedback({ type: 'success', msg: 'Global financial switches and limits updated with audit trail.' });
    });
  };

  const downloadBlob = (content: string, mime: string, filename: string) => {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleRunReport = (reportType: FinancialReportType, mode: 'preview' | 'csv' | 'xls') => {
    setFeedback(null);
    startTransition(async () => {
      const res = await generateFinancialReportAction({
        reportType,
        startDate: reportStart || undefined,
        endDate: reportEnd || undefined,
      });
      if (!res.success || !res.data) {
        setFeedback({ type: 'error', msg: res.error || 'Failed to generate report.' });
        return;
      }
      setPreviewReport(res.data);
      if (mode === 'csv') {
        downloadBlob(res.data.csvContent, 'text/csv;charset=utf-8;', `${res.data.filenameBase}.csv`);
      } else if (mode === 'xls') {
        downloadBlob(res.data.excelXmlContent, 'application/vnd.ms-excel', `${res.data.filenameBase}.xls`);
      }
    });
  };

  const expectedPhrase = `CONFIRM-${recoveryAction.toUpperCase().replace(/_/g, '-')}`;

  const handleRunRecovery = (dryRun: boolean) => {
    setFeedback(null);
    startTransition(async () => {
      const res = await runRecoveryCenterAction({
        action: recoveryAction,
        payload: {
          stale_hours: Number(staleHours) || 72,
          transaction_id: reverseTxId.trim() || undefined,
        },
        dryRun,
        confirmationPhrase: dryRun ? undefined : confirmPhrase,
        reason: recoveryReason,
      });
      if (!res.success) {
        setFeedback({ type: 'error', msg: res.error || 'Recovery execution failed.' });
        return;
      }
      setDryRunResult(res.data);
      setFeedback({
        type: 'success',
        msg: dryRun
          ? 'Dry-run preview generated. Inspect diff below before confirming live execution.'
          : `Recovery completed & snapshotted (${res.data?.snapshot_ref || 'OK'}).`,
      });
      if (!dryRun) {
        setConfirmPhrase('');
        const [disc, snaps] = await Promise.all([
          getWalletDiscrepanciesAction(),
          listRecoverySnapshotsAction(),
        ]);
        if (disc.success && disc.data) setDiscrepancies(disc.data);
        if (snaps.success && snaps.data) setSnapshots(snaps.data);
      }
    });
  };

  const { selected, comparisons } = bundle;
  const mismatchCount = discrepancies.filter((d) => d.hasDiscrepancy).length;
  const pendingApprovalsCount = approvals.filter((a) => a.status === 'pending').length;

  return (
    <div className="space-y-6 text-white">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <Badge className="bg-[#0A0A7A] text-[#FFFF00] border border-white/20 gap-1.5 py-1 px-3 rounded-full text-xs font-black uppercase tracking-wider mb-2">
            <TrendingUp className="h-3.5 w-3.5 text-[#FFFF00]" />
            <span>Financial &amp; Risk Command Center</span>
          </Badge>
          <h1 className="text-2xl sm:text-3xl font-black font-display uppercase tracking-wider text-white">
            Admin Financial Control Center
          </h1>
          <p className="text-xs sm:text-sm text-white/70 mt-1">
            Verified ledger analytics, custodial liability separation, dual-control approvals, exports &amp; safe recovery.
          </p>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button asChild variant="outline" className="border-white/25 bg-[#0A0A7A] hover:bg-white/10 text-white text-xs font-black uppercase rounded-xl h-9 cursor-pointer">
            <Link href="/admin/users">
              <Users className="h-3.5 w-3.5 mr-1.5 text-[#FFFF00]" />
              Player Controls
            </Link>
          </Button>
          <Button
            onClick={() => refreshAnalytics(timeframe, granularity)}
            disabled={isPending}
            className="bg-[#FFFF00] hover:bg-[#E6E600] text-[#08088F] text-xs font-black uppercase rounded-xl h-9 cursor-pointer"
          >
            {isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" /> : <RefreshCw className="h-3.5 w-3.5 mr-1.5" />}
            Refresh
          </Button>
        </div>
      </div>

      {/* Emergency / Maintenance Active Warning Banner */}
      {(controls.emergency_transaction_freeze || controls.wallet_maintenance_mode || controls.deposits_suspended || controls.withdrawals_suspended) && (
        <div className="rounded-2xl bg-pink-500/20 border border-pink-400/50 p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2 font-black text-pink-200 uppercase">
            <AlertTriangle className="h-4 w-4 text-[#FFFF00] shrink-0" />
            <span>
              Active Global Controls:{' '}
              {[
                controls.emergency_transaction_freeze && 'EMERGENCY FREEZE',
                controls.wallet_maintenance_mode && 'MAINTENANCE MODE',
                controls.deposits_suspended && 'DEPOSITS PAUSED',
                controls.withdrawals_suspended && 'WITHDRAWALS PAUSED',
              ]
                .filter(Boolean)
                .join(' • ')}
            </span>
          </div>
          <Button
            size="sm"
            onClick={() => setActiveTab('global')}
            className="bg-pink-500 hover:bg-pink-600 text-white text-[10px] font-black uppercase rounded-lg h-7 cursor-pointer"
          >
            Manage Switches
          </Button>
        </div>
      )}

      {/* Navigation Tabs */}
      <div className="flex overflow-x-auto gap-1.5 pb-1 border-b border-white/15">
        {[
          { id: 'analytics', label: 'Earnings Dashboard', icon: TrendingUp },
          { id: 'discrepancies', label: `Wallets & Discrepancies (${mismatchCount})`, icon: Wallet },
          { id: 'approvals', label: `Approvals (${pendingApprovalsCount})`, icon: CheckSquare },
          { id: 'global', label: 'Global Controls', icon: Globe },
          { id: 'reports', label: 'Reports & Exports', icon: FileSpreadsheet },
          ...(isSuperAdmin ? [{ id: 'recovery', label: 'Reset & Recovery', icon: RotateCcw }] : []),
        ].map((t) => {
          const Icon = t.icon;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => {
                setActiveTab(t.id as any);
                setFeedback(null);
              }}
              className={`px-3.5 py-2 rounded-t-xl text-xs font-black uppercase tracking-wide flex items-center gap-1.5 whitespace-nowrap border-b-2 transition cursor-pointer ${
                activeTab === t.id
                  ? 'bg-[#1818D4] text-[#FFFF00] border-[#FFFF00]'
                  : 'text-white/70 hover:text-white border-transparent'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {t.label}
            </button>
          );
        })}
      </div>

      {feedback && (
        <div
          className={`rounded-xl p-3 text-xs font-bold flex items-center gap-2 border ${
            feedback.type === 'success'
              ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
              : 'bg-pink-500/15 border-pink-500/40 text-pink-200'
          }`}
        >
          {feedback.type === 'success' ? <CheckCircle2 className="h-4 w-4 shrink-0" /> : <XCircle className="h-4 w-4 shrink-0" />}
          <span>{feedback.msg}</span>
        </div>
      )}

      {/* TAB 1: ANALYTICS & EARNINGS DASHBOARD */}
      {activeTab === 'analytics' && (
        <div className="space-y-5">
          {/* Period Comparison Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            {[
              { label: 'Today Net Profit', val: comparisons.todayNetPaise, pct: comparisons.dayOverDayPct, sub: 'vs Yesterday' },
              { label: 'Yesterday Net', val: comparisons.yesterdayNetPaise, pct: null, sub: 'IST Previous Day' },
              { label: 'Weekly Net', val: comparisons.weeklyNetPaise, pct: null, sub: 'Week to Date' },
              { label: 'Current Month Net', val: comparisons.currentMonthNetPaise, pct: comparisons.monthOverMonthPct, sub: 'vs Prev Month' },
              { label: 'Previous Month Net', val: comparisons.previousMonthNetPaise, pct: null, sub: 'Closed Month' },
              { label: 'Yearly / Lifetime Net', val: comparisons.yearlyNetPaise, pct: null, sub: `Life: ${fmtInr(comparisons.lifetimeNetPaise)}` },
            ].map((item) => (
              <div key={item.label} className="p-3.5 rounded-2xl bg-[#1818D4] border border-white/20 space-y-1">
                <div className="text-[10px] font-black uppercase text-white/70 truncate">{item.label}</div>
                <div className={`text-lg font-black font-display ${item.val >= 0 ? 'text-[#FFFF00]' : 'text-[#FF2885]'}`}>
                  {fmtInr(item.val)}
                </div>
                <div className="flex items-center justify-between text-[10px] text-white/60">
                  <span className="truncate">{item.sub}</span>
                  {item.pct !== null && (
                    <span className={`font-black ${item.pct >= 0 ? 'text-emerald-300' : 'text-pink-300'}`}>
                      {item.pct >= 0 ? `+${item.pct}%` : `${item.pct}%`}
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>

          {/* Timeframe Selector */}
          <div className="p-3.5 rounded-2xl bg-[#0A0A7A] border border-white/15 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="flex flex-wrap gap-1.5">
              {TIMEFRAMES.map((tf) => (
                <button
                  key={tf.id}
                  type="button"
                  onClick={() => {
                    setTimeframe(tf.id);
                    if (tf.id !== 'custom') refreshAnalytics(tf.id, granularity);
                  }}
                  className={`px-3 py-1.5 rounded-xl text-[11px] font-black uppercase border cursor-pointer transition ${
                    timeframe === tf.id
                      ? 'bg-[#FFFF00] text-[#08088F] border-[#FFFF00]'
                      : 'bg-black/25 text-white/75 border-white/15 hover:text-white'
                  }`}
                >
                  {tf.label}
                </button>
              ))}
            </div>
            {timeframe === 'custom' && (
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  type="date"
                  value={customStart}
                  onChange={(e) => setCustomStart(e.target.value)}
                  className="h-8 w-36 bg-black/30 border-white/20 text-white text-xs"
                />
                <Input
                  type="date"
                  value={customEnd}
                  onChange={(e) => setCustomEnd(e.target.value)}
                  className="h-8 w-36 bg-black/30 border-white/20 text-white text-xs"
                />
                <Button
                  size="sm"
                  onClick={() => refreshAnalytics('custom', granularity, customStart, customEnd)}
                  className="bg-[#FFFF00] text-[#08088F] text-xs font-black uppercase h-8 rounded-xl cursor-pointer"
                >
                  Apply Range
                </Button>
              </div>
            )}
          </div>

          {/* 3-Column Separation: Realized Profit vs Tournament/1v1 Breakdown vs Custodial Deposits & Liabilities */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <Card className="bg-[#0A0A7A] border border-white/20 rounded-2xl text-white">
              <CardHeader className="pb-2">
                <CardTitle className="text-xs font-black uppercase text-[#FFFF00]">
                  Selected Period Net Revenue Summary
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-2.5 text-xs">
                <div className="flex justify-between py-1 border-b border-white/10">
                  <span className="text-white/70">Gross Entry Collections</span>
                  <span className="font-black text-white">{fmtInr(selected.grossCollectionsPaise)}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-white/10">
                  <span className="text-white/70">Tournament Net Margin</span>
                  <span className="font-bold text-cyan-300">{fmtInr(selected.tournamentNetRevenuePaise)}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-white/10">
                  <span className="text-white/70">1v1 Settled Commission ({selected.oneVsOneSettledCount})</span>
                  <span className="font-bold text-emerald-300">{fmtInr(selected.oneVsOneCommissionPaise)}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-white/10">
                  <span className="text-white/70">Bonuses / Admin Net Cost</span>
                  <span className="font-bold text-amber-300">
                    {fmtInr(selected.bonusRewardPaise + selected.adminCreditPaise - selected.adminDebitPaise)}
                  </span>
                </div>
                <div className="flex justify-between pt-1 text-sm">
                  <span className="font-black uppercase text-white">Net Platform Profit</span>
                  <span className={`font-black font-display ${selected.netRevenueProfitPaise >= 0 ? 'text-[#FFFF00]' : 'text-[#FF2885]'}`}>
                    {fmtInr(selected.netRevenueProfitPaise)}
                  </span>
                </div>
              </CardContent>
            </Card>

            <Card className="bg-[#0A0A7A] border border-white/20 rounded-2xl text-white">
              <CardHeader className="pb-2">
                <CardTitle className="text-xs font-black uppercase text-cyan-300">
                  Tournaments &amp; 1v1 Cashflows
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-2.5 text-xs">
                <div className="flex justify-between py-1 border-b border-white/10">
                  <span className="text-white/70">Tournament Entry Fees</span>
                  <span className="font-bold text-white">{fmtInr(selected.tournamentGrossPaise)}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-white/10">
                  <span className="text-white/70">Tournament Entry Refunds</span>
                  <span className="font-bold text-amber-300">-{fmtInr(selected.tournamentRefundsPaise)}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-white/10">
                  <span className="text-white/70">Tournament Prizes Awarded</span>
                  <span className="font-bold text-pink-300">-{fmtInr(selected.tournamentPrizesAwardedPaise)}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-white/10">
                  <span className="text-white/70">1v1 Settled Gross Pool</span>
                  <span className="font-bold text-white">{fmtInr(selected.oneVsOneGrossPaise)}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-white/10">
                  <span className="text-white/70">1v1 Winner Payouts</span>
                  <span className="font-bold text-pink-300">-{fmtInr(selected.oneVsOneWinnerPayoutsPaise)}</span>
                </div>
                <div className="flex justify-between pt-1">
                  <span className="text-white/70">1v1 Cancelled/Draw Refunds</span>
                  <span className="font-bold text-cyan-300">{fmtInr(selected.oneVsOneRefundsPaise)}</span>
                </div>
              </CardContent>
            </Card>

            <Card className="bg-[#0A0A7A] border border-white/20 rounded-2xl text-white">
              <CardHeader className="pb-2">
                <CardTitle className="text-xs font-black uppercase text-emerald-300">
                  Custodial Deposits &amp; Wallet Liabilities
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-2.5 text-xs">
                <div className="flex justify-between py-1 border-b border-white/10">
                  <span className="text-white/70">Approved Player Deposits ({selected.depositsApprovedCount})</span>
                  <span className="font-bold text-cyan-300">{fmtInr(selected.depositsApprovedPaise)}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-white/10">
                  <span className="text-white/70">Disbursed Payouts (PAID)</span>
                  <span className="font-bold text-white">{fmtInr(selected.payoutsDisbursedPaise)}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-white/10">
                  <span className="text-white/70">Available Wallet Balances</span>
                  <span className="font-bold text-[#FFFF00]">{fmtInr(selected.liabilities.availableWalletsPaise)}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-white/10">
                  <span className="text-white/70">Locked Redemption Liabilities</span>
                  <span className="font-bold text-amber-300">{fmtInr(selected.liabilities.lockedWalletsPaise)}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-white/10">
                  <span className="text-white/70">Open 1v1 Escrow Held</span>
                  <span className="font-bold text-white">{fmtInr(selected.liabilities.open1v1EscrowPaise)}</span>
                </div>
                <div className="flex justify-between pt-1 text-sm">
                  <span className="font-black uppercase text-white">Total Custodial Liabilities</span>
                  <span className="font-black text-amber-300">{fmtInr(selected.liabilities.totalPlatformLiabilitiesPaise)}</span>
                </div>
              </CardContent>
            </Card>
          </div>

          <RevenueChartCard
            series={selected.series}
            granularity={granularity}
            isLoading={isPending}
            onGranularityChange={(g) => {
              setGranularity(g);
              refreshAnalytics(timeframe, g);
            }}
          />
        </div>
      )}

      {/* TAB 2: WALLET DISCREPANCIES & BULK MAINTENANCE */}
      {activeTab === 'discrepancies' && (
        <div className="space-y-4">
          <div className="p-4 rounded-2xl bg-[#0A0A7A] border border-white/20 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-black uppercase text-[#FFFF00]">Bulk Wallet Maintenance ({selectedBulkUsers.length} selected)</h3>
              <p className="text-xs text-white/65">Select player wallets below to batch-freeze or restore with audit tracking.</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                placeholder="Bulk action audit reason (min 5 chars)..."
                value={bulkReason}
                onChange={(e) => setBulkReason(e.target.value)}
                className="h-9 w-64 bg-black/30 border-white/20 text-white text-xs"
              />
              <Button
                size="sm"
                disabled={isPending || selectedBulkUsers.length === 0}
                onClick={() => handleBulkAction('freeze')}
                className="bg-pink-500 hover:bg-pink-600 text-white text-xs font-black uppercase h-9 rounded-xl cursor-pointer"
              >
                <Lock className="h-3.5 w-3.5 mr-1" /> Freeze Selected
              </Button>
              <Button
                size="sm"
                disabled={isPending || selectedBulkUsers.length === 0}
                onClick={() => handleBulkAction('unfreeze')}
                className="bg-emerald-500 hover:bg-emerald-600 text-white text-xs font-black uppercase h-9 rounded-xl cursor-pointer"
              >
                Unfreeze Selected
              </Button>
            </div>
          </div>

          <Card className="bg-[#0A0A7A] border border-white/20 rounded-2xl text-white overflow-hidden">
            <CardContent className="p-0 overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-black/30 text-[10px] font-black uppercase text-white/65 border-b border-white/10">
                  <tr>
                    <th className="py-3 px-3">Sel</th>
                    <th className="py-3 px-4">Player</th>
                    <th className="py-3 px-4">Status</th>
                    <th className="py-3 px-4 text-right">Available</th>
                    <th className="py-3 px-4 text-right">Locked (Delta)</th>
                    <th className="py-3 px-4 text-right">Deposited (Offset)</th>
                    <th className="py-3 px-4 text-right">Spent (Delta)</th>
                    <th className="py-3 px-4 text-center">Integrity</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/10">
                  {discrepancies.map((d) => {
                    const checked = selectedBulkUsers.includes(d.userId);
                    return (
                      <tr key={d.walletId} className="hover:bg-white/5">
                        <td className="py-3 px-3">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) =>
                              setSelectedBulkUsers((prev) =>
                                e.target.checked ? [...prev, d.userId] : prev.filter((id) => id !== d.userId)
                              )
                            }
                            className="h-4 w-4 accent-[#FFFF00]"
                          />
                        </td>
                        <td className="py-3 px-4">
                          <div className="font-bold text-white">{d.playerName}</div>
                          <div className="text-[10px] text-white/50">{d.playerEmail || d.userId}</div>
                        </td>
                        <td className="py-3 px-4 uppercase font-black text-[10px]">{d.walletStatus}</td>
                        <td className="py-3 px-4 text-right font-black text-[#FFFF00]">{fmtInr(d.availableBalancePaise)}</td>
                        <td className="py-3 px-4 text-right">
                          {fmtInr(d.lockedBalancePaise)}{' '}
                          <span className={d.lockedDeltaPaise !== 0 ? 'text-pink-400 font-bold' : 'text-white/45'}>
                            ({d.lockedDeltaPaise === 0 ? 'OK' : fmtInr(d.lockedDeltaPaise)})
                          </span>
                        </td>
                        <td className="py-3 px-4 text-right">
                          {fmtInr(d.totalDepositedPaise)}{' '}
                          <span className={d.depositedDeltaPaise !== 0 ? 'text-amber-300' : 'text-white/45'}>
                            ({d.depositedDeltaPaise === 0 ? '0' : fmtInr(d.depositedDeltaPaise)})
                          </span>
                        </td>
                        <td className="py-3 px-4 text-right">
                          {fmtInr(d.totalSpentPaise)}{' '}
                          <span className={d.spentDeltaPaise !== 0 ? 'text-pink-400 font-bold' : 'text-white/45'}>
                            ({d.spentDeltaPaise === 0 ? '0' : fmtInr(d.spentDeltaPaise)})
                          </span>
                        </td>
                        <td className="py-3 px-4 text-center">
                          <Badge className={d.hasDiscrepancy ? 'bg-amber-500/20 text-amber-300' : 'bg-emerald-500/20 text-emerald-300'}>
                            {d.hasDiscrepancy ? 'Review Offset' : 'Balanced'}
                          </Badge>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </CardContent>
          </Card>
        </div>
      )}

      {/* TAB 3: TWO-PERSON APPROVAL QUEUE */}
      {activeTab === 'approvals' && (
        <div className="space-y-3">
          {approvals.length === 0 ? (
            <div className="p-8 rounded-2xl bg-[#0A0A7A] border border-white/15 text-center text-xs text-white/60">
              No two-person approval requests recorded yet. High-value wallet adjustments and dual-control changes appear here.
            </div>
          ) : (
            approvals.map((req) => {
              const isSelf = req.requesterId === currentAdminId;
              return (
                <Card key={req.id} className="bg-[#0A0A7A] border border-white/20 rounded-2xl text-white">
                  <CardContent className="p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4 text-xs">
                    <div className="space-y-1.5 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge className="bg-[#1818D4] text-[#FFFF00] font-black">{req.actionType}</Badge>
                        <span className="font-mono text-[#FFFF00] font-bold">{req.requestRef}</span>
                        <Badge
                          className={`uppercase font-black ${
                            req.status === 'pending'
                              ? 'bg-amber-500/20 text-amber-300'
                              : req.status === 'executed'
                              ? 'bg-emerald-500/20 text-emerald-300'
                              : 'bg-pink-500/20 text-pink-300'
                          }`}
                        >
                          {req.status}
                        </Badge>
                      </div>
                      <p className="font-bold text-white">{req.reason}</p>
                      <div className="text-[11px] text-white/65">
                        Requested by: {req.requesterEmail || req.requesterId} ({req.requesterRole}) • Scope: {req.requiredApproverScope} •{' '}
                        {formatDate(req.createdAt)}
                      </div>
                      <pre className="text-[10px] bg-black/30 rounded-xl p-2 overflow-x-auto text-cyan-200 max-w-xl">
                        {JSON.stringify(req.payload)}
                      </pre>
                    </div>

                    {req.status === 'pending' && (
                      <div className="flex flex-col gap-2 min-w-[240px]">
                        <Input
                          placeholder="Review decision notes..."
                          value={decisionNotes[req.id] || ''}
                          onChange={(e) => setDecisionNotes((p) => ({ ...p, [req.id]: e.target.value }))}
                          className="h-8 bg-black/30 border-white/20 text-white text-xs"
                        />
                        {isSelf ? (
                          <div className="text-[11px] text-amber-300 font-bold">
                            Dual-control active: another authorized admin must review this request.
                          </div>
                        ) : (
                          <div className="flex gap-2">
                            <Button
                              size="sm"
                              disabled={isPending}
                              onClick={() => handleReviewApproval(req.id, 'approve')}
                              className="flex-1 bg-emerald-500 hover:bg-emerald-600 text-white font-black text-xs uppercase rounded-xl h-8 cursor-pointer"
                            >
                              Approve &amp; Execute
                            </Button>
                            <Button
                              size="sm"
                              disabled={isPending}
                              onClick={() => handleReviewApproval(req.id, 'reject')}
                              className="flex-1 bg-pink-500 hover:bg-pink-600 text-white font-black text-xs uppercase rounded-xl h-8 cursor-pointer"
                            >
                              Reject
                            </Button>
                          </div>
                        )}
                      </div>
                    )}
                  </CardContent>
                </Card>
              );
            })
          )}
        </div>
      )}

      {/* TAB 4: GLOBAL FINANCIAL CONTROLS */}
      {activeTab === 'global' && (
        <form onSubmit={handleSaveGlobalControls} className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
            {[
              { key: 'deposits_suspended', label: 'Suspend Global Deposits', desc: 'Block new deposit submissions platform-wide', superOnly: false },
              { key: 'withdrawals_suspended', label: 'Suspend Global Withdrawals', desc: 'Block player redemption / payout requests', superOnly: false },
              { key: 'tournament_payments_suspended', label: 'Suspend Paid Tournaments', desc: 'Block wallet tournament entry fees', superOnly: false },
              { key: 'one_vs_one_payments_suspended', label: 'Suspend Paid 1v1 Matches', desc: 'Block real-money 1v1 entry creation/joining', superOnly: false },
              { key: 'wallet_maintenance_mode', label: 'Wallet Maintenance Mode', desc: 'Super Admin only — pause all player wallet flows', superOnly: true },
              { key: 'emergency_transaction_freeze', label: 'EMERGENCY TRANSACTION FREEZE', desc: 'Super Admin only — halt all wallet credits, debits & approvals', superOnly: true },
            ].map((sw) => {
              const checked = Boolean((controls as any)[sw.key]);
              const locked = sw.superOnly && !isSuperAdmin;
              return (
                <label
                  key={sw.key}
                  className={`p-4 rounded-2xl border flex items-start justify-between gap-3 transition ${
                    checked ? 'bg-pink-500/15 border-pink-400/50' : 'bg-[#0A0A7A] border-white/20'
                  } ${locked ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer'}`}
                >
                  <div>
                    <div className="text-xs font-black uppercase text-white">{sw.label}</div>
                    <div className="text-[11px] text-white/65 mt-0.5">{sw.desc}</div>
                  </div>
                  <input
                    type="checkbox"
                    disabled={locked}
                    checked={checked}
                    onChange={(e) => setControls((prev) => ({ ...prev, [sw.key]: e.target.checked }))}
                    className="h-4 w-4 accent-[#FFFF00] mt-0.5"
                  />
                </label>
              );
            })}
          </div>

          <Card className="bg-[#0A0A7A] border border-white/20 rounded-2xl text-white">
            <CardHeader className="pb-2">
              <CardTitle className="text-xs font-black uppercase text-[#FFFF00]">
                Configurable Transaction &amp; Dual-Control Thresholds
              </CardTitle>
            </CardHeader>
            <CardContent className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
              {[
                { key: 'min_deposit_inr', label: 'Min Deposit (INR)' },
                { key: 'max_deposit_inr', label: 'Max Deposit (INR)' },
                { key: 'min_redemption_inr', label: 'Min Redemption (INR)' },
                { key: 'high_value_adjustment_threshold_inr', label: '2-Person Approval Threshold (INR)' },
                { key: 'daily_deposit_limit_inr', label: 'Global Daily Deposit Cap (INR)' },
                { key: 'monthly_deposit_limit_inr', label: 'Global Monthly Deposit Cap (INR)' },
                { key: 'daily_withdrawal_limit_inr', label: 'Global Daily Withdrawal Cap (INR)' },
                { key: 'monthly_withdrawal_limit_inr', label: 'Global Monthly Withdrawal Cap (INR)' },
              ].map((f) => (
                <div key={f.key}>
                  <label className="text-[10px] font-bold uppercase text-white/65">{f.label}</label>
                  <Input
                    type="number"
                    min="0"
                    value={(controls as any)[f.key] ?? ''}
                    onChange={(e) =>
                      setControls((prev) => ({
                        ...prev,
                        [f.key]: e.target.value === '' ? null : Number(e.target.value),
                      }))
                    }
                    className="h-9 bg-black/30 border-white/20 text-white text-xs mt-1"
                  />
                </div>
              ))}
              <div className="sm:col-span-2 lg:col-span-4">
                <label className="text-[10px] font-bold uppercase text-white/65">Player Suspension Notice Banner</label>
                <Input
                  placeholder="Optional notice shown to players when controls are active..."
                  value={controls.suspension_banner_message}
                  onChange={(e) => setControls((prev) => ({ ...prev, suspension_banner_message: e.target.value }))}
                  className="h-9 bg-black/30 border-white/20 text-white text-xs mt-1"
                />
              </div>
              <div className="sm:col-span-2 lg:col-span-3">
                <label className="text-[10px] font-bold uppercase text-white/65">Mandatory Audit Reason</label>
                <Input
                  required
                  placeholder="Explain why global financial controls are being updated..."
                  value={controlsReason}
                  onChange={(e) => setControlsReason(e.target.value)}
                  className="h-9 bg-black/30 border-white/20 text-white text-xs mt-1"
                />
              </div>
              <div className="flex items-end">
                <Button
                  type="submit"
                  disabled={isPending}
                  className="w-full bg-[#FFFF00] hover:bg-[#E6E600] text-[#08088F] font-black text-xs uppercase rounded-xl h-9 cursor-pointer"
                >
                  Save Global Controls
                </Button>
              </div>
            </CardContent>
          </Card>
        </form>
      )}

      {/* TAB 5: FINANCIAL REPORTS & CSV / EXCEL EXPORTS */}
      {activeTab === 'reports' && (
        <div className="space-y-4">
          <div className="p-4 rounded-2xl bg-[#0A0A7A] border border-white/20 flex flex-wrap items-center gap-3 text-xs">
            <span className="font-black uppercase text-[#FFFF00]">Audit Export Window:</span>
            <Input
              type="date"
              value={reportStart}
              onChange={(e) => setReportStart(e.target.value)}
              className="h-8 w-36 bg-black/30 border-white/20 text-white text-xs"
            />
            <Input
              type="date"
              value={reportEnd}
              onChange={(e) => setReportEnd(e.target.value)}
              className="h-8 w-36 bg-black/30 border-white/20 text-white text-xs"
            />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
            {REPORT_TYPES.map((rep) => (
              <Card key={rep.id} className="bg-[#0A0A7A] border border-white/20 rounded-2xl text-white flex flex-col justify-between">
                <CardHeader className="pb-2">
                  <CardTitle className="text-xs font-black uppercase text-white">{rep.label}</CardTitle>
                  <p className="text-[11px] text-white/60">{rep.desc}</p>
                </CardHeader>
                <CardContent className="flex flex-wrap gap-1.5 pt-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={isPending}
                    onClick={() => handleRunReport(rep.id, 'preview')}
                    className="border-white/20 bg-white/10 text-white text-[10px] font-black uppercase h-7 rounded-lg cursor-pointer"
                  >
                    Preview
                  </Button>
                  <Button
                    size="sm"
                    disabled={isPending}
                    onClick={() => handleRunReport(rep.id, 'csv')}
                    className="bg-[#1818D4] text-[#FFFF00] text-[10px] font-black uppercase h-7 rounded-lg cursor-pointer"
                  >
                    <Download className="h-3 w-3 mr-1" /> CSV
                  </Button>
                  <Button
                    size="sm"
                    disabled={isPending}
                    onClick={() => handleRunReport(rep.id, 'xls')}
                    className="bg-[#FFFF00] text-[#08088F] text-[10px] font-black uppercase h-7 rounded-lg cursor-pointer"
                  >
                    <Download className="h-3 w-3 mr-1" /> Excel
                  </Button>
                </CardContent>
              </Card>
            ))}
          </div>

          {previewReport && (
            <Card className="bg-[#0A0A7A] border border-white/20 rounded-2xl text-white overflow-hidden">
              <CardHeader className="p-4 border-b border-white/10 flex flex-row items-center justify-between">
                <div>
                  <CardTitle className="text-sm font-black uppercase text-[#FFFF00]">{previewReport.title}</CardTitle>
                  <p className="text-[11px] text-white/60">{previewReport.rows.length} rows generated</p>
                </div>
                <ArrowUpRight className="h-4 w-4 text-[#FFFF00]" />
              </CardHeader>
              <CardContent className="p-0 overflow-x-auto max-h-96">
                <table className="w-full text-xs text-left">
                  <thead className="bg-black/30 text-[10px] font-black uppercase text-white/70">
                    <tr>
                      {previewReport.headers.map((h) => (
                        <th key={h} className="py-2.5 px-3 whitespace-nowrap">{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/10">
                    {previewReport.rows.slice(0, 100).map((row, idx) => (
                      <tr key={idx} className="hover:bg-white/5">
                        {row.map((cell, ci) => (
                          <td key={ci} className="py-2 px-3 whitespace-nowrap">{String(cell)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </CardContent>
            </Card>
          )}
        </div>
      )}

      {/* TAB 6: RESET & RECOVERY CENTER (SUPER ADMIN ONLY) */}
      {activeTab === 'recovery' && isSuperAdmin && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <div className="lg:col-span-2 space-y-4">
            <Card className="bg-[#0A0A7A] border border-white/20 rounded-2xl text-white">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-black uppercase text-[#FFFF00] flex items-center gap-2">
                  <ShieldCheck className="h-4 w-4" /> Super Admin Reset &amp; Safe Recovery Workflows
                </CardTitle>
                <p className="text-xs text-white/65">
                  Every workflow runs a non-destructive Dry-Run preview first and preserves immutable ledger &amp; payout records.
                </p>
              </CardHeader>
              <CardContent className="space-y-4 text-xs">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {RECOVERY_ACTIONS.map((ra) => (
                    <button
                      key={ra.action}
                      type="button"
                      onClick={() => {
                        setRecoveryAction(ra.action);
                        setDryRunResult(null);
                      }}
                      className={`p-3 rounded-xl border text-left transition cursor-pointer ${
                        recoveryAction === ra.action
                          ? 'bg-[#1818D4] border-[#FFFF00] text-white'
                          : 'bg-black/25 border-white/15 text-white/75 hover:text-white'
                      }`}
                    >
                      <div className="font-black uppercase text-[11px] text-[#FFFF00]">{ra.label}</div>
                      <div className="text-[10px] text-white/70 mt-1">{ra.description}</div>
                    </button>
                  ))}
                </div>

                {(recoveryAction === 'resolve_stale_deposits' || recoveryAction === 'resolve_stale_payouts') && (
                  <div>
                    <label className="text-[10px] font-bold uppercase text-white/70">Stale Threshold (Hours)</label>
                    <Input
                      type="number"
                      min="1"
                      value={staleHours}
                      onChange={(e) => setStaleHours(e.target.value)}
                      className="h-9 bg-black/30 border-white/20 text-white text-xs mt-1 max-w-xs"
                    />
                  </div>
                )}

                {recoveryAction === 'reverse_admin_adjustment' && (
                  <div>
                    <label className="text-[10px] font-bold uppercase text-white/70">Original Admin Adjustment Transaction UUID</label>
                    <Input
                      placeholder="UUID from wallet_transactions..."
                      value={reverseTxId}
                      onChange={(e) => setReverseTxId(e.target.value)}
                      className="h-9 bg-black/30 border-white/20 text-white text-xs mt-1"
                    />
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="text-[10px] font-bold uppercase text-white/70">Mandatory Reason (min 5 chars)</label>
                    <Input
                      placeholder="Operational / recovery justification..."
                      value={recoveryReason}
                      onChange={(e) => setRecoveryReason(e.target.value)}
                      className="h-9 bg-black/30 border-white/20 text-white text-xs mt-1"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] font-bold uppercase text-white/70">
                      Confirmation Phrase ({expectedPhrase})
                    </label>
                    <Input
                      placeholder={expectedPhrase}
                      value={confirmPhrase}
                      onChange={(e) => setConfirmPhrase(e.target.value)}
                      className="h-9 bg-black/30 border-white/20 text-white text-xs font-mono mt-1"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    disabled={isPending}
                    onClick={() => handleRunRecovery(true)}
                    className="bg-[#1818D4] hover:bg-[#1E1EE8] text-white border border-white/20 font-black text-xs uppercase rounded-xl h-9 cursor-pointer"
                  >
                    1. Run Dry-Run Preview
                  </Button>
                  <Button
                    type="button"
                    disabled={isPending || confirmPhrase !== expectedPhrase}
                    onClick={() => handleRunRecovery(false)}
                    className="bg-pink-500 hover:bg-pink-600 text-white font-black text-xs uppercase rounded-xl h-9 cursor-pointer disabled:opacity-40"
                  >
                    2. Execute Recovery (Requires Phrase)
                  </Button>
                </div>

                {dryRunResult && (
                  <pre className="p-3 rounded-xl bg-black/40 border border-white/15 text-[11px] text-cyan-200 overflow-x-auto max-h-64">
                    {JSON.stringify(dryRunResult, null, 2)}
                  </pre>
                )}
              </CardContent>
            </Card>
          </div>

          <Card className="bg-[#0A0A7A] border border-white/20 rounded-2xl text-white">
            <CardHeader className="pb-2">
              <CardTitle className="text-xs font-black uppercase text-white">Recent Recovery Snapshots</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 text-xs">
              {snapshots.length === 0 ? (
                <p className="text-white/50">No recovery executions logged yet.</p>
              ) : (
                snapshots.map((s) => (
                  <div key={s.id} className="p-2.5 rounded-xl bg-black/25 border border-white/10 space-y-1">
                    <div className="font-mono text-[10px] text-[#FFFF00] font-bold">{s.snapshotRef}</div>
                    <div className="font-bold">{s.actionType}</div>
                    <div className="text-[11px] text-white/70">{s.reason}</div>
                    <div className="text-[10px] text-white/45">{formatDate(s.createdAt)}</div>
                  </div>
                ))
              )}
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}
