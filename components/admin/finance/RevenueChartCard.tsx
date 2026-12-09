'use client';

import React, { useState } from 'react';
import { BarChart3, TrendingUp } from 'lucide-react';
import type { AnalyticsGranularity, FinancialSeriesPoint } from '@/types/adminControls';

interface RevenueChartCardProps {
  series: FinancialSeriesPoint[];
  granularity: AnalyticsGranularity;
  onGranularityChange: (gran: AnalyticsGranularity) => void;
  isLoading?: boolean;
}

type ChartMetric = 'net_vs_gross' | 'deposits_vs_commission';

function formatInrCompact(paise: number): string {
  const inr = paise / 100;
  if (Math.abs(inr) >= 100000) return `₹${(inr / 100000).toFixed(1)}L`;
  if (Math.abs(inr) >= 1000) return `₹${(inr / 1000).toFixed(1)}k`;
  return `₹${inr.toFixed(0)}`;
}

export default function RevenueChartCard({
  series,
  granularity,
  onGranularityChange,
  isLoading = false,
}: RevenueChartCardProps) {
  const [metric, setMetric] = useState<ChartMetric>('net_vs_gross');
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const visibleSeries = series.slice(-24);
  const maxValPaise = Math.max(
    1000,
    ...visibleSeries.flatMap((p) => {
      if (metric === 'deposits_vs_commission') {
        return [Math.abs(p.depositsPaise), Math.abs(p.oneVsOneCommissionPaise)];
      }
      const gross = p.tournamentGrossPaise + p.oneVsOneGrossPaise;
      return [Math.abs(gross), Math.abs(p.netProfitPaise)];
    })
  );

  const hoveredPoint = hoveredIdx !== null ? visibleSeries[hoveredIdx] : null;

  return (
    <div className="bg-[#0A0A7A] border border-white/20 rounded-2xl p-4 sm:p-5 shadow-lg space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="h-9 w-9 rounded-xl bg-[#1818D4] border border-white/20 flex items-center justify-center text-[#FFFF00] shrink-0">
            <BarChart3 className="h-4 w-4" />
          </div>
          <div>
            <h3 className="text-sm sm:text-base font-black text-white uppercase tracking-wide font-display">
              Revenue &amp; Collection Trajectory
            </h3>
            <p className="text-[11px] text-white/60">
              Verified ledger buckets (Deposits isolated from Platform Profit)
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-xl bg-black/30 p-1 border border-white/10">
            <button
              type="button"
              onClick={() => setMetric('net_vs_gross')}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-black transition cursor-pointer ${
                metric === 'net_vs_gross' ? 'bg-[#FFFF00] text-[#08088F]' : 'text-white/70 hover:text-white'
              }`}
            >
              Gross vs Profit
            </button>
            <button
              type="button"
              onClick={() => setMetric('deposits_vs_commission')}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-black transition cursor-pointer ${
                metric === 'deposits_vs_commission'
                  ? 'bg-[#FFFF00] text-[#08088F]'
                  : 'text-white/70 hover:text-white'
              }`}
            >
              Deposits vs 1v1 Comm.
            </button>
          </div>

          <div className="inline-flex rounded-xl bg-black/30 p-1 border border-white/10">
            {(['daily', 'weekly', 'monthly'] as AnalyticsGranularity[]).map((g) => (
              <button
                key={g}
                type="button"
                onClick={() => onGranularityChange(g)}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-black uppercase transition cursor-pointer ${
                  granularity === g ? 'bg-[#1818D4] text-[#FFFF00]' : 'text-white/65 hover:text-white'
                }`}
              >
                {g}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Hover / Selected Readout Strip */}
      <div className="min-h-[34px] rounded-xl bg-black/25 border border-white/10 px-3 py-1.5 flex flex-wrap items-center justify-between gap-2 text-xs">
        {hoveredPoint ? (
          <>
            <span className="font-mono font-bold text-[#FFFF00]">{hoveredPoint.bucket}</span>
            <div className="flex flex-wrap items-center gap-4">
              <span className="text-white/80">
                Deposits:{' '}
                <strong className="text-cyan-300">
                  ₹{(hoveredPoint.depositsPaise / 100).toLocaleString('en-IN')}
                </strong>
              </span>
              <span className="text-white/80">
                Collections:{' '}
                <strong className="text-white">
                  ₹{((hoveredPoint.tournamentGrossPaise + hoveredPoint.oneVsOneGrossPaise) / 100).toLocaleString('en-IN')}
                </strong>
              </span>
              <span className="text-white/80">
                1v1 Comm:{' '}
                <strong className="text-[#FFFF00]">
                  ₹{(hoveredPoint.oneVsOneCommissionPaise / 100).toLocaleString('en-IN')}
                </strong>
              </span>
              <span className="text-white/80">
                Net Profit:{' '}
                <strong className={hoveredPoint.netProfitPaise >= 0 ? 'text-emerald-400' : 'text-pink-400'}>
                  ₹{(hoveredPoint.netProfitPaise / 100).toLocaleString('en-IN')}
                </strong>
              </span>
            </div>
          </>
        ) : (
          <span className="text-white/55 flex items-center gap-1.5">
            <TrendingUp className="h-3.5 w-3.5 text-[#FFFF00]" />
            Hover or tap any bar to inspect exact period breakdown
          </span>
        )}
      </div>

      {isLoading ? (
        <div className="h-52 flex items-center justify-center text-xs text-white/60">
          Refreshing ledger series...
        </div>
      ) : visibleSeries.length === 0 ? (
        <div className="h-52 flex items-center justify-center text-xs text-white/60 border border-dashed border-white/15 rounded-xl">
          No settled transactions recorded in the selected date window.
        </div>
      ) : (
        <div className="overflow-x-auto pb-1">
          <div className="min-w-[520px] h-52 flex items-end gap-1.5 px-2 pt-4 pb-1 border-b border-white/15">
            {visibleSeries.map((pt, idx) => {
              const primaryPaise =
                metric === 'deposits_vs_commission'
                  ? pt.depositsPaise
                  : pt.tournamentGrossPaise + pt.oneVsOneGrossPaise;
              const secondaryPaise =
                metric === 'deposits_vs_commission' ? pt.oneVsOneCommissionPaise : pt.netProfitPaise;

              const h1 = Math.max(4, Math.round((Math.max(0, primaryPaise) / maxValPaise) * 145));
              const h2 = Math.max(4, Math.round((Math.abs(secondaryPaise) / maxValPaise) * 145));
              const isSelected = hoveredIdx === idx;

              return (
                <button
                  key={pt.bucket}
                  type="button"
                  onMouseEnter={() => setHoveredIdx(idx)}
                  onFocus={() => setHoveredIdx(idx)}
                  onClick={() => setHoveredIdx(idx)}
                  className={`flex-1 min-w-[20px] flex flex-col items-center justify-end gap-1 group cursor-pointer rounded-t-lg p-1 transition ${
                    isSelected ? 'bg-white/10' : 'hover:bg-white/5'
                  }`}
                >
                  <div className="w-full flex items-end justify-center gap-1 h-[150px]">
                    <div
                      style={{ height: `${h1}px` }}
                      className={`w-2.5 sm:w-3 rounded-t-md transition-all ${
                        metric === 'deposits_vs_commission' ? 'bg-cyan-400/85' : 'bg-white/75'
                      }`}
                      title={`${pt.bucket}: ${formatInrCompact(primaryPaise)}`}
                    />
                    <div
                      style={{ height: `${h2}px` }}
                      className={`w-2.5 sm:w-3 rounded-t-md transition-all ${
                        secondaryPaise < 0
                          ? 'bg-[#FF2885]'
                          : metric === 'deposits_vs_commission'
                          ? 'bg-[#FFFF00]'
                          : 'bg-emerald-400'
                      }`}
                      title={`${pt.bucket}: ${formatInrCompact(secondaryPaise)}`}
                    />
                  </div>
                  <span className="text-[9px] font-mono text-white/60 truncate max-w-[52px]">
                    {pt.bucket.length === 10 ? pt.bucket.slice(5) : pt.bucket}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="flex flex-wrap items-center gap-4 pt-2.5 text-[11px] text-white/75">
            <span className="flex items-center gap-1.5">
              <span
                className={`h-2.5 w-2.5 rounded-sm ${
                  metric === 'deposits_vs_commission' ? 'bg-cyan-400' : 'bg-white/75'
                }`}
              />
              {metric === 'deposits_vs_commission' ? 'Approved Deposits (Custodial)' : 'Gross Entry Collections'}
            </span>
            <span className="flex items-center gap-1.5">
              <span
                className={`h-2.5 w-2.5 rounded-sm ${
                  metric === 'deposits_vs_commission' ? 'bg-[#FFFF00]' : 'bg-emerald-400'
                }`}
              />
              {metric === 'deposits_vs_commission' ? '1v1 Platform Commission' : 'Net Profit (Positive)'}
            </span>
            {metric === 'net_vs_gross' && (
              <span className="flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-sm bg-[#FF2885]" />
                Prize Outflow &gt; Collections (Period Deficit)
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
