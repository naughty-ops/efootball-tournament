'use client';

import React, { useState } from 'react';
import {
  History,
  Trophy,
  Swords,
  Clock,
  ExternalLink,
  ShieldCheck,
  XCircle,
  AlertTriangle,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import type { OneVsOneMatchDetail, OneVsOneArenaStats } from '@/types/oneVsOne';
import OpponentWhatsAppButton, {
  buildOneVsOneWhatsAppContext,
} from '@/components/dashboard/OpponentWhatsAppButton';

interface OneVsOneHistorySectionProps {
  historyMatches: OneVsOneMatchDetail[];
  currentUserId: string;
  userDisplayName?: string;
  stats?: OneVsOneArenaStats;
  showStatsSummary?: boolean;
  isLoading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  onExploreTiers?: () => void;
  title?: string;
}

type HistoryFilter = 'all' | 'wins' | 'losses' | 'draws' | 'archived';

export default function OneVsOneHistorySection({
  historyMatches,
  currentUserId,
  userDisplayName = 'Player',
  stats,
  showStatsSummary = true,
  isLoading = false,
  error = null,
  onRetry,
  onExploreTiers,
  title = '1v1 Match History',
}: OneVsOneHistorySectionProps) {
  const [filter, setFilter] = useState<HistoryFilter>('all');

  // Deduplicate defensively by match id
  const uniqueHistoryMatches = Array.from(
    new Map(historyMatches.map((m) => [m.id, m])).values()
  );

  const isArchived = (m: OneVsOneMatchDetail) =>
    m.status === 'cancelled' || m.status === 'expired';
  const concludedMatches = uniqueHistoryMatches.filter((m) => !isArchived(m));
  const archivedMatches = uniqueHistoryMatches.filter(isArchived);

  const isMatchDraw = (m: OneVsOneMatchDetail) =>
    !isArchived(m) &&
    Boolean(
      m.result &&
        m.result.player_one_score === m.result.player_two_score &&
        !m.result.claimed_winner_id
    );

  const isMatchWin = (m: OneVsOneMatchDetail) =>
    !isArchived(m) && m.result?.claimed_winner_id === currentUserId;

  const isMatchLoss = (m: OneVsOneMatchDetail) =>
    !isArchived(m) &&
    Boolean(m.result?.claimed_winner_id && m.result.claimed_winner_id !== currentUserId);

  const winsCount = concludedMatches.filter(isMatchWin).length;
  const lossesCount = concludedMatches.filter(isMatchLoss).length;
  const drawsCount = concludedMatches.filter(isMatchDraw).length;

  const displayTotal = stats && stats.totalMatches > 0 ? stats.totalMatches : concludedMatches.length;
  const displayWins = stats && stats.totalMatches > 0 ? stats.wins : winsCount;
  const displayLosses = stats && stats.totalMatches > 0 ? stats.losses : lossesCount;
  const displayDraws = stats && stats.totalMatches > 0 ? stats.draws : drawsCount;
  const displayWinRate =
    stats && stats.totalMatches > 0
      ? stats.winRate
      : displayTotal > 0
      ? Math.round((displayWins / displayTotal) * 100)
      : 0;

  const visibleMatches =
    filter === 'archived'
      ? archivedMatches
      : concludedMatches.filter((m) => {
          if (filter === 'wins') return isMatchWin(m);
          if (filter === 'losses') return isMatchLoss(m);
          if (filter === 'draws') return isMatchDraw(m);
          return true;
        });

  const formatTimestamp = (iso: string | null | undefined) => {
    if (!iso) return '';
    try {
      return new Date(iso).toLocaleString('en-IN', {
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return '';
    }
  };

  return (
    <div id="match-history" className="space-y-4 min-w-0">
      {/* Header & Filter Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-lg sm:text-xl font-black font-display uppercase tracking-wider text-white flex items-center gap-2">
            <History className="h-5 w-5 text-[#FFFF00] shrink-0" />
            <span>{title}</span>
          </h3>
          <p className="text-xs text-white/60 mt-0.5">
            Track completed duels, scores, settlements, and cancelled/expired queues.
          </p>
        </div>

        {historyMatches.length > 0 && (
          <div
            data-swipe-ignore="true"
            className="no-swipe flex items-center gap-1.5 p-1 bg-[#05053B] border border-white/15 rounded-full w-fit max-w-full overflow-x-auto no-scrollbar shrink-0"
          >
            <button
              type="button"
              onClick={() => setFilter('all')}
              className={`px-3 py-1 rounded-full text-xs font-bold whitespace-nowrap transition-all cursor-pointer ${
                filter === 'all'
                  ? 'bg-[#FFFF00] text-[#08088F]'
                  : 'text-white/70 hover:text-white'
              }`}
            >
              Concluded ({concludedMatches.length})
            </button>
            <button
              type="button"
              onClick={() => setFilter('wins')}
              className={`px-3 py-1 rounded-full text-xs font-bold whitespace-nowrap transition-all cursor-pointer ${
                filter === 'wins'
                  ? 'bg-[#00E676] text-[#08088F]'
                  : 'text-white/70 hover:text-white'
              }`}
            >
              Wins ({winsCount})
            </button>
            <button
              type="button"
              onClick={() => setFilter('losses')}
              className={`px-3 py-1 rounded-full text-xs font-bold whitespace-nowrap transition-all cursor-pointer ${
                filter === 'losses'
                  ? 'bg-[#FF168B] text-white'
                  : 'text-white/70 hover:text-white'
              }`}
            >
              Defeats ({lossesCount})
            </button>
            {drawsCount > 0 && (
              <button
                type="button"
                onClick={() => setFilter('draws')}
                className={`px-3 py-1 rounded-full text-xs font-bold whitespace-nowrap transition-all cursor-pointer ${
                  filter === 'draws'
                    ? 'bg-cyan-400 text-[#08088F]'
                    : 'text-white/70 hover:text-white'
                }`}
              >
                Draws ({drawsCount})
              </button>
            )}
            {archivedMatches.length > 0 && (
              <button
                type="button"
                onClick={() => setFilter('archived')}
                className={`px-3 py-1 rounded-full text-xs font-bold whitespace-nowrap transition-all cursor-pointer ${
                  filter === 'archived'
                    ? 'bg-white/25 text-white'
                    : 'text-white/70 hover:text-white'
                }`}
              >
                Cancelled / Expired ({archivedMatches.length})
              </button>
            )}
          </div>
        )}
      </div>

      {/* Stats Summary Strip */}
      {showStatsSummary && (
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 sm:gap-3">
          <div className="rounded-2xl bg-[#07074A] border border-white/15 p-3 text-white">
            <span className="text-[10px] font-bold uppercase text-white/50 block">Played</span>
            <span className="text-xl font-black font-display text-white">{displayTotal}</span>
          </div>
          <div className="rounded-2xl bg-[#07074A] border border-[#00E676]/25 p-3 text-white">
            <span className="text-[10px] font-bold uppercase text-[#00E676]/80 block">Wins</span>
            <span className="text-xl font-black font-display text-[#00E676]">{displayWins}</span>
          </div>
          <div className="rounded-2xl bg-[#07074A] border border-[#FF168B]/25 p-3 text-white">
            <span className="text-[10px] font-bold uppercase text-[#FF168B]/80 block">Defeats</span>
            <span className="text-xl font-black font-display text-[#FF168B]">{displayLosses}</span>
          </div>
          <div className="rounded-2xl bg-[#07074A] border border-cyan-500/25 p-3 text-white">
            <span className="text-[10px] font-bold uppercase text-cyan-300/80 block">Draws</span>
            <span className="text-xl font-black font-display text-cyan-300">{displayDraws}</span>
          </div>
          <div className="col-span-2 sm:col-span-1 rounded-2xl bg-[#07074A] border border-[#FFFF00]/30 p-3 text-white">
            <span className="text-[10px] font-bold uppercase text-[#FFFF00]/80 block">Win Rate</span>
            <span className="text-xl font-black font-display text-[#FFFF00]">{displayWinRate}%</span>
          </div>
        </div>
      )}

      {/* Error State */}
      {error && (
        <div className="rounded-2xl border border-red-500/35 bg-red-950/35 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-red-200">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-red-400 shrink-0" />
            <span>{error}</span>
          </div>
          {onRetry && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={onRetry}
              disabled={isLoading}
              className="rounded-full border-red-400/40 text-red-200 hover:bg-red-500/20 text-xs font-bold h-8 px-3 shrink-0 cursor-pointer"
            >
              {isLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" /> : <RefreshCw className="h-3.5 w-3.5 mr-1" />}
              Retry
            </Button>
          )}
        </div>
      )}

      {/* History List */}
      {isLoading && visibleMatches.length === 0 ? (
        <div className="rounded-2xl border border-white/15 bg-white/5 p-6 sm:p-8 text-center space-y-2">
          <Loader2 className="h-6 w-6 text-[#FFFF00] animate-spin mx-auto" />
          <p className="text-xs text-white/60">Loading 1v1 match history...</p>
        </div>
      ) : visibleMatches.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-white/15 bg-white/5 p-6 sm:p-8 text-center space-y-3">
          <p className="text-xs sm:text-sm text-white/60">
            {historyMatches.length === 0
              ? 'No 1v1 matches recorded yet. Enter a challenge tier to start building your match history.'
              : 'No matches found for this filter.'}
          </p>
          {onExploreTiers && historyMatches.length === 0 && (
            <Button
              type="button"
              onClick={onExploreTiers}
              className="rounded-full bg-[#FFFF00] hover:bg-yellow-300 text-[#08088F] font-black text-xs uppercase tracking-wider h-9 px-5 cursor-pointer"
            >
              <Swords className="h-3.5 w-3.5 mr-1.5" />
              Browse Challenge Tiers
            </Button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          {visibleMatches.map((m) => {
            const archived = isArchived(m);
            const isWin = isMatchWin(m);
            const isDraw = isMatchDraw(m);
            const isDisputed = m.status === 'disputed' && !m.result?.verified_at;
            const isCancelled = m.status === 'cancelled';
            const isExpired = m.status === 'expired';

            const badgeLabel = isCancelled
              ? 'Cancelled'
              : isExpired
              ? 'Expired'
              : isWin
              ? 'Victory'
              : isDraw
              ? 'Draw'
              : isDisputed
              ? 'Disputed'
              : 'Defeat';

            const badgeClasses = isCancelled || isExpired
              ? 'bg-white/10 text-white/75 border border-white/20'
              : isWin
              ? 'bg-[#00E676]/20 text-[#00E676] border border-[#00E676]/40'
              : isDraw
              ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
              : isDisputed
              ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
              : 'bg-[#FF168B]/20 text-[#FF168B] border border-[#FF168B]/40';

            const myScore =
              m.result && m.userPosition === 2
                ? m.result.player_two_score
                : m.result?.player_one_score;
            const oppScore =
              m.result && m.userPosition === 2
                ? m.result.player_one_score
                : m.result?.player_two_score;

            const timestamp = formatTimestamp(m.completed_at || m.cancelled_at || m.created_at);
            const proofUrl = m.result?.screenshot_signed_url || m.result?.opponent_screenshot_signed_url;

            return (
              <Card
                key={m.id}
                className="rounded-2xl bg-gradient-to-b from-[#1010C5] to-[#080860] border border-white/15 p-4 text-white flex flex-col justify-between gap-3 shadow-lg min-w-0"
              >
                <div className="flex items-start justify-between gap-3 min-w-0">
                  <div className="space-y-1 min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[10px] font-black uppercase text-[#FF168B] bg-[#FF168B]/15 border border-[#FF168B]/35 px-2 py-0.5 rounded-full">
                        {m.card?.name || '1v1'}
                      </span>
                      <span className="text-xs font-mono text-white/50 truncate">{m.match_code}</span>
                      {timestamp && (
                        <span className="text-[10px] text-white/45 flex items-center gap-1">
                          <Clock className="h-3 w-3 shrink-0" />
                          {timestamp}
                        </span>
                      )}
                    </div>

                    <div className="text-sm font-bold text-white truncate">
                      {archived ? (
                        <span className="text-white/75 flex items-center gap-1.5 text-xs">
                          <XCircle className="h-3.5 w-3.5 text-white/50 shrink-0" />
                          {isCancelled
                            ? 'Matchmaking queue cancelled (entry refunded)'
                            : 'Matchmaking timed out (entry refunded)'}
                        </span>
                      ) : (
                        <div className="flex items-start gap-2 min-w-0">
                          {m.opponent?.profile?.avatar_url && (
                            <img
                              src={m.opponent.profile.avatar_url}
                              alt={m.opponent?.profile?.display_name || 'Verified Rival'}
                              className="h-6 w-6 rounded-full object-cover border border-white/25 shrink-0 mt-0.5"
                            />
                          )}
                          <div className="min-w-0 flex-1">
                            {m.opponent ? (
                              <OpponentWhatsAppButton
                                align="left"
                                matchMode="1v1"
                                nameClassName="text-sm font-bold text-[#FFFF00]"
                                yourName={userDisplayName}
                                match={buildOneVsOneWhatsAppContext(m)}
                              />
                            ) : (
                              <span className="text-[#FFFF00] truncate block">Verified Rival</span>
                            )}
                            {m.opponent?.profile?.efootball_id && (
                              <span className="text-[11px] font-mono text-white/50 block truncate">
                                ID: {m.opponent.profile.efootball_id}
                              </span>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="text-right shrink-0">
                    <span className={`text-xs font-black uppercase px-2.5 py-1 rounded-full inline-block ${badgeClasses}`}>
                      {badgeLabel}
                    </span>
                    <div className="text-xs font-mono text-white/75 mt-1">
                      {m.result
                        ? `You ${myScore ?? 0} - ${oppScore ?? 0}`
                        : isDisputed
                        ? 'Under Review'
                        : archived
                        ? `₹${m.card?.entry_amount || 0} Refunded`
                        : 'Concluded'}
                    </div>
                  </div>
                </div>

                {/* Footer metadata: Prize / Settlement / Proof */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-white/10 text-[11px] text-white/65">
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <span>
                      Entry: <strong className="text-white">₹{m.card?.entry_amount || 0}</strong>
                    </span>
                    {!archived && (
                      <span>
                        Prize:{' '}
                        <strong className={isWin ? 'text-[#00E676]' : 'text-white/80'}>
                          ₹{m.settlement?.amount_inr ?? (m.card?.advertised_payout || 0)}
                        </strong>
                      </span>
                    )}
                    {m.settlement?.settlement_ref && (
                      <span className="inline-flex items-center gap-1 text-[#00E676] font-mono">
                        <ShieldCheck className="h-3 w-3 shrink-0" />
                        {m.settlement.settlement_ref}
                      </span>
                    )}
                    {isDisputed && (
                      <span className="inline-flex items-center gap-1 text-amber-300">
                        <AlertTriangle className="h-3 w-3 shrink-0" />
                        Admin Review
                      </span>
                    )}
                  </div>

                  {proofUrl && (
                    <a
                      href={proofUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-cyan-300 hover:underline font-bold shrink-0"
                    >
                      <Trophy className="h-3 w-3" />
                      <span>Proof</span>
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
