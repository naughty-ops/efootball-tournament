'use client';

import React from 'react';
import {
  BarChart3,
  TrendingUp,
  Users,
  RefreshCw,
  Award,
  CheckCircle2,
  Clock,
  XCircle,
  Info,
} from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import type { UpiAnalyticsReport, UpiAnalyticsTimeframe } from '@/types/upiCircle';
import { formatDate } from '@/lib/utils';

interface UpiCircleAnalyticsPanelProps {
  analytics: UpiAnalyticsReport;
  timeframe: UpiAnalyticsTimeframe;
  customFrom: string;
  customTo: string;
  loading?: boolean;
  onTimeframeChange: (tf: UpiAnalyticsTimeframe) => void;
  onCustomRangeChange: (from: string, to: string) => void;
}

const TIMEFRAMES: Array<{ id: UpiAnalyticsTimeframe; label: string }> = [
  { id: 'today', label: 'Today' },
  { id: 'yesterday', label: 'Yesterday' },
  { id: 'last_7_days', label: 'Last 7 Days' },
  { id: 'last_30_days', label: 'Last 30 Days' },
  { id: 'this_month', label: 'This Month' },
  { id: 'previous_month', label: 'Prev Month' },
  { id: 'lifetime', label: 'Lifetime' },
  { id: 'custom', label: 'Custom Range' },
];

function fmtInr(val: number): string {
  return `₹${Number(val || 0).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function fmtDuration(seconds: number): string {
  if (!seconds || seconds <= 0) return '0m';
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (hrs > 0) return `${hrs}h ${mins}m`;
  return `${mins}m`;
}

export default function UpiCircleAnalyticsPanel({
  analytics,
  timeframe,
  customFrom,
  customTo,
  loading,
  onTimeframeChange,
  onCustomRangeChange,
}: UpiCircleAnalyticsPanelProps) {
  const maxDayAmt = Math.max(1, ...analytics.dailySeries.map((d) => d.approvedAmountInr));

  return (
    <div className="space-y-5 animate-in fade-in duration-200">
      {/* Filter Controls */}
      <Card className="bg-[#0A0A7A] border border-white/20 rounded-2xl p-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex items-center gap-1.5 flex-wrap">
            {TIMEFRAMES.map((tf) => (
              <button
                key={tf.id}
                type="button"
                disabled={loading}
                onClick={() => onTimeframeChange(tf.id)}
                className={`px-3 py-1.5 rounded-lg text-[11px] font-bold uppercase tracking-wider transition-all cursor-pointer ${
                  timeframe === tf.id
                    ? 'bg-[#FFFF00] text-[#08088F] font-black shadow-sm'
                    : 'bg-white/5 hover:bg-white/10 text-white/75 hover:text-white'
                }`}
              >
                {tf.label}
              </button>
            ))}
          </div>

          {timeframe === 'custom' && (
            <div className="flex items-center gap-2 flex-wrap">
              <Input
                type="date"
                value={customFrom}
                onChange={(e) => onCustomRangeChange(e.target.value, customTo)}
                className="bg-[#05054B] border-white/20 text-white text-xs h-9 w-36 rounded-xl"
              />
              <span className="text-xs text-white/50">to</span>
              <Input
                type="date"
                value={customTo}
                onChange={(e) => onCustomRangeChange(customFrom, e.target.value)}
                className="bg-[#05054B] border-white/20 text-white text-xs h-9 w-36 rounded-xl"
              />
            </div>
          )}
        </div>
      </Card>

      {/* Liability Distinction Notice */}
      <div className="p-3.5 rounded-2xl bg-sky-500/10 border border-sky-400/30 text-sky-100 text-xs flex items-start gap-2.5">
        <Info className="h-4 w-4 text-sky-300 shrink-0 mt-0.5" />
        <span>{analytics.liabilityNotice}</span>
      </div>

      {/* Period KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <Card className="bg-[#0A0A7A] border border-[#00E676]/40 rounded-2xl">
          <CardContent className="p-4 space-y-1">
            <div className="flex items-center justify-between text-[11px] font-black uppercase text-[#00E676]">
              <span>Approved Collections</span>
              <CheckCircle2 className="h-4 w-4" />
            </div>
            <div className="text-2xl font-black font-display text-white">
              {fmtInr(analytics.totalApprovedAmountInr)}
            </div>
            <p className="text-[11px] text-white/60">
              {analytics.totalSuccessfulDeposits} transfers · Avg {fmtInr(analytics.averageDepositInr)}
            </p>
          </CardContent>
        </Card>

        <Card className="bg-[#0A0A7A] border border-amber-400/40 rounded-2xl">
          <CardContent className="p-4 space-y-1">
            <div className="flex items-center justify-between text-[11px] font-black uppercase text-amber-300">
              <span>Pending Review (Excluded)</span>
              <Clock className="h-4 w-4" />
            </div>
            <div className="text-2xl font-black font-display text-white">
              {fmtInr(analytics.pendingDepositsAmountInr)}
            </div>
            <p className="text-[11px] text-white/60">
              {analytics.pendingDepositsCount} unapproved claims
            </p>
          </CardContent>
        </Card>

        <Card className="bg-[#0A0A7A] border border-rose-400/40 rounded-2xl">
          <CardContent className="p-4 space-y-1">
            <div className="flex items-center justify-between text-[11px] font-black uppercase text-rose-300">
              <span>Rejected Claims</span>
              <XCircle className="h-4 w-4" />
            </div>
            <div className="text-2xl font-black font-display text-white">
              {fmtInr(analytics.rejectedDepositsAmountInr)}
            </div>
            <p className="text-[11px] text-white/60">
              {analytics.rejectedDepositsCount} rejected slips
            </p>
          </CardContent>
        </Card>

        <Card className="bg-[#0A0A7A] border border-[#FFFF00]/40 rounded-2xl">
          <CardContent className="p-4 space-y-1">
            <div className="flex items-center justify-between text-[11px] font-black uppercase text-[#FFFF00]">
              <span>Top QR & Customers</span>
              <Award className="h-4 w-4" />
            </div>
            <div className="text-lg font-black font-display text-white truncate">
              {analytics.bestPerformingAccountName || 'No approved data'}
            </div>
            <p className="text-[11px] text-white/60">
              {analytics.uniqueCustomers} customers · {analytics.totalRotationsInPeriod} rotations
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Collection Trend Chart */}
      <Card className="bg-[#0A0A7A] border border-white/20 rounded-2xl">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-black uppercase tracking-wider text-white flex items-center gap-2">
            <BarChart3 className="h-4 w-4 text-[#FFFF00]" />
            <span>Daily Approved Collection Trend (IST)</span>
          </CardTitle>
        </CardHeader>
        <CardContent>
          {analytics.dailySeries.length === 0 ? (
            <div className="py-10 text-center text-xs text-white/50">
              No approved UPI deposits recorded within the selected period.
            </div>
          ) : (
            <div className="overflow-x-auto pb-2">
              <div className="min-w-[420px] h-48 flex items-end gap-2 pt-6 px-2 border-b border-white/15">
                {analytics.dailySeries.map((pt) => {
                  const pct = Math.max(8, Math.round((pt.approvedAmountInr / maxDayAmt) * 100));
                  return (
                    <div
                      key={pt.date}
                      className="flex-1 min-w-[26px] flex flex-col items-center gap-1.5 group h-full justify-end"
                      title={`${pt.date}: ${fmtInr(pt.approvedAmountInr)} (${pt.approvedCount} tx)`}
                    >
                      <span className="text-[9px] font-mono text-[#FFFF00] opacity-0 group-hover:opacity-100 transition-opacity whitespace-nowrap">
                        ₹{Math.round(pt.approvedAmountInr)}
                      </span>
                      <div
                        className="w-full max-w-[32px] rounded-t-lg bg-gradient-to-t from-[#3434FF] to-[#00E676] transition-all group-hover:brightness-125"
                        style={{ height: `${pct}%` }}
                      />
                      <span className="text-[9px] font-mono text-white/60">{pt.label}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Account Performance Intelligence Table */}
      <Card className="bg-[#0A0A7A] border border-white/20 rounded-2xl overflow-hidden">
        <CardHeader className="pb-3 border-b border-white/10">
          <CardTitle className="text-sm font-black uppercase tracking-wider text-white flex items-center gap-2">
            <TrendingUp className="h-4 w-4 text-[#00E676]" />
            <span>Account Performance Intelligence</span>
          </CardTitle>
        </CardHeader>
        <div className="w-full overflow-x-auto">
          <table className="w-full min-w-[820px] text-xs text-left">
            <thead className="bg-[#060645] text-[10px] uppercase tracking-wider text-white/60 border-b border-white/10">
              <tr>
                <th className="py-3 px-4">Account</th>
                <th className="py-3 px-3">Status</th>
                <th className="py-3 px-3 text-center">Cycle Usage</th>
                <th className="py-3 px-3 text-center">Approved Tx</th>
                <th className="py-3 px-3 text-right">Approved Volume</th>
                <th className="py-3 px-3 text-right">Avg Ticket</th>
                <th className="py-3 px-3 text-center">Rotations</th>
                <th className="py-3 px-3 text-center">Active Time</th>
                <th className="py-3 px-4">Last Transfer</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/10">
              {analytics.accountPerformance.map((row) => (
                <tr key={row.accountId} className="hover:bg-white/5 transition-colors">
                  <td className="py-3 px-4">
                    <div className="font-bold text-white">{row.displayName}</div>
                    <div className="text-[10px] font-mono text-white/50">
                      {row.accountCode} · {row.upiId}
                    </div>
                  </td>
                  <td className="py-3 px-3 uppercase font-black text-[10px]">
                    <span
                      className={`px-2 py-0.5 rounded-full ${
                        row.status === 'active'
                          ? 'bg-[#00E676]/20 text-[#00E676]'
                          : row.status === 'queued'
                          ? 'bg-sky-500/20 text-sky-300'
                          : row.status === 'completed'
                          ? 'bg-[#FFFF00]/20 text-[#FFFF00]'
                          : 'bg-white/10 text-white/60'
                      }`}
                    >
                      {row.status}
                    </span>
                  </td>
                  <td className="py-3 px-3 text-center">
                    <div className="font-mono font-bold text-white">
                      {row.cycleApprovedCount}/{row.maxLimit} ({row.capacityUtilizationPct}%)
                    </div>
                  </td>
                  <td className="py-3 px-3 text-center font-bold text-white">
                    {row.totalSuccessfulTransfers}
                  </td>
                  <td className="py-3 px-3 text-right font-black text-[#00E676]">
                    {fmtInr(row.totalApprovedAmountInr)}
                  </td>
                  <td className="py-3 px-3 text-right font-mono text-white/80">
                    {fmtInr(row.averageTransactionInr)}
                  </td>
                  <td className="py-3 px-3 text-center text-white/80 font-mono">
                    {row.rotationCount}
                  </td>
                  <td className="py-3 px-3 text-center text-white/70 font-mono">
                    {fmtDuration(row.totalActiveSeconds)}
                  </td>
                  <td className="py-3 px-4 text-white/60 text-[11px]">
                    {row.lastSuccessfulTransfer ? formatDate(row.lastSuccessfulTransfer) : '—'}
                  </td>
                </tr>
              ))}
              {analytics.accountPerformance.length === 0 && (
                <tr>
                  <td colSpan={9} className="py-8 text-center text-white/50">
                    No UPI accounts registered yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}
