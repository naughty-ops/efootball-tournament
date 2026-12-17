'use client';

import React, { useState, useEffect } from 'react';
import { useSearchParams, useRouter, usePathname } from 'next/navigation';
import { Swords, Flame, Trophy, ShieldCheck } from 'lucide-react';
import { cn } from '@/lib/utils';
import PlayerMatchesClient from '@/app/dashboard/matches/PlayerMatchesClient';
import OneVsOneArenaView from '@/components/one-vs-one/OneVsOneArenaView';
import { useMemberPresence } from '@/hooks/useMemberPresence';
import type { PlayerMatchItem } from '@/services/playerDashboardService';
import type {
  OneVsOneCard,
  OneVsOneMatchDetail,
  OneVsOneArenaStats,
  AvailableWaitingMatch,
  ArenaLeaderboardEntry,
} from '@/types/oneVsOne';

interface CompetitionMatchesHubProps {
  initialActiveMatches?: PlayerMatchItem[];
  initialHistoryMatches?: PlayerMatchItem[];
  initialMatches?: PlayerMatchItem[];
  userDisplayName: string;
  initialError?: string | null;
  // 1v1 Arena Props
  cards: OneVsOneCard[];
  active1v1Match: OneVsOneMatchDetail | null;
  history1v1Matches: OneVsOneMatchDetail[];
  history1v1Error?: string | null;
  arenaStats: OneVsOneArenaStats;
  isEligible: boolean;
  currentUserId: string;
  availableBalanceInr: number;
  initialMode?: 'tournaments' | '1v1';
  initialAvailableMatches?: AvailableWaitingMatch[];
  initialLeaderboard?: ArenaLeaderboardEntry[];
}

export default function CompetitionMatchesHub({
  initialActiveMatches,
  initialHistoryMatches,
  initialMatches = [],
  userDisplayName,
  initialError,
  cards,
  active1v1Match,
  history1v1Matches,
  history1v1Error = null,
  arenaStats,
  isEligible,
  currentUserId,
  availableBalanceInr,
  initialMode = 'tournaments',
  initialAvailableMatches = [],
  initialLeaderboard = [],
}: CompetitionMatchesHubProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const resolvedInitialActive = initialActiveMatches ?? initialMatches;
  const resolvedInitialHistory = initialHistoryMatches ?? [];
  const [activeTournamentCount, setActiveTournamentCount] = useState<number>(resolvedInitialActive.length);

  useEffect(() => {
    setActiveTournamentCount(resolvedInitialActive.length);
  }, [resolvedInitialActive.length]);

  const [activeMode, setActiveMode] = useState<'tournaments' | '1v1'>(() => {
    const modeParam = searchParams?.get('mode');
    if (modeParam === '1v1' || modeParam === 'tournaments') return modeParam;
    if (searchParams?.get('joinMatch') || searchParams?.get('matchCode')) return '1v1';
    if (active1v1Match) return '1v1';
    return initialMode;
  });

  // Keep state synchronized if URL search param changes externally
  useEffect(() => {
    const modeParam = searchParams?.get('mode');
    if (modeParam === '1v1' || modeParam === 'tournaments') {
      setActiveMode(modeParam);
    } else if (searchParams?.get('joinMatch') || searchParams?.get('matchCode')) {
      setActiveMode('1v1');
    }
  }, [searchParams]);

  const handleModeChange = (mode: 'tournaments' | '1v1') => {
    setActiveMode(mode);
    const params = new URLSearchParams(searchParams?.toString() || '');
    params.set('mode', mode);
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  };

  // Real-time member presence tracking in Competition Center
  useMemberPresence({
    userId: currentUserId,
    activity: active1v1Match
      ? active1v1Match.status === 'waiting'
        ? `1v1 Matchmaking (${active1v1Match.match_code})`
        : `Playing 1v1 (${active1v1Match.match_code})`
      : activeMode === 'tournaments'
      ? 'Viewing Tournaments'
      : 'In 1v1 Arena Lobby',
  });

  return (
    <div className="space-y-6 sm:space-y-8 min-w-0 max-w-full">
      {/* Competition Mode Segmented Selector */}
      <div
        data-swipe-ignore="true"
        className="no-swipe grid grid-cols-2 sm:inline-flex items-center gap-1.5 sm:gap-2 p-1.5 bg-[#07074A] border border-white/15 rounded-2xl w-full sm:w-fit max-w-full shadow-inner"
      >
        <button
          type="button"
          onClick={() => handleModeChange('tournaments')}
          className={cn(
            'flex items-center justify-center gap-1.5 sm:gap-2 px-2.5 sm:px-4 py-2 sm:py-2.5 rounded-xl text-[11px] sm:text-sm font-black uppercase tracking-wider transition-all duration-200 cursor-pointer min-w-0',
            activeMode === 'tournaments'
              ? 'bg-[#00E676] text-[#08088F] shadow-md shadow-[#00E676]/20'
              : 'text-white/70 hover:text-white hover:bg-white/5'
          )}
        >
          <Trophy className="h-3.5 w-3.5 sm:h-4 sm:w-4 shrink-0" />
          <span className="truncate sm:hidden">Fixtures</span>
          <span className="hidden sm:inline whitespace-nowrap">Tournament Fixtures</span>
          {activeTournamentCount > 0 && (
            <span
              className={cn(
                'px-1.5 py-0.5 text-[10px] rounded-full font-black leading-none shrink-0',
                activeMode === 'tournaments'
                  ? 'bg-[#08088F] text-[#00E676]'
                  : 'bg-white/10 text-white/70'
              )}
            >
              {activeTournamentCount}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => handleModeChange('1v1')}
          className={cn(
            'flex items-center justify-center gap-1.5 sm:gap-2 px-2.5 sm:px-4 py-2 sm:py-2.5 rounded-xl text-[11px] sm:text-sm font-black uppercase tracking-wider transition-all duration-200 cursor-pointer min-w-0',
            activeMode === '1v1'
              ? 'bg-[#FFFF00] text-[#08088F] shadow-md shadow-yellow-500/25'
              : 'text-white/70 hover:text-white hover:bg-white/5'
          )}
        >
          <Flame className={cn('h-3.5 w-3.5 sm:h-4 sm:w-4 shrink-0', activeMode === '1v1' ? 'text-[#FF168B]' : 'text-[#FF168B]/80')} />
          <span className="truncate sm:hidden">1v1 Arena</span>
          <span className="hidden sm:inline whitespace-nowrap">1 VS 1 Challenge Arena</span>
          {active1v1Match ? (
            <span className="hidden min-[400px]:inline-flex px-1.5 sm:px-2 py-0.5 text-[9px] sm:text-[10px] rounded-full font-black leading-none bg-[#FF168B] text-white animate-pulse shrink-0">
              Active
            </span>
          ) : (
            <span
              className={cn(
                'px-1.5 sm:px-2 py-0.5 text-[9px] sm:text-[10px] rounded-full font-black leading-none border shrink-0',
                activeMode === '1v1'
                  ? 'bg-[#FF168B] text-white border-[#FF168B]'
                  : 'bg-[#FF168B]/20 text-[#FF168B] border-[#FF168B]/40'
              )}
            >
              Live
            </span>
          )}
        </button>
      </div>

      {/* Ongoing 1v1 Match Notice when navigating Tournament Fixtures */}
      {active1v1Match && activeMode === 'tournaments' && (
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 p-4 bg-[#FF168B]/10 border border-[#FF168B]/30 rounded-2xl text-white">
          <div className="flex items-center gap-3">
            <span className="relative flex h-3 w-3 shrink-0">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#FF168B] opacity-75"></span>
              <span className="relative inline-flex rounded-full h-3 w-3 bg-[#FF168B]"></span>
            </span>
            <div className="space-y-0.5">
              <p className="text-xs sm:text-sm font-black uppercase tracking-wider text-white">
                Active 1v1 Match in Progress ({active1v1Match.match_code})
              </p>
              <p className="text-[11px] text-white/70">
                Your live 1v1 match is currently running. You can jump back to the arena anytime.
              </p>
            </div>
          </div>
          <button
            onClick={() => handleModeChange('1v1')}
            className="px-4 py-2 bg-[#FF168B] hover:bg-[#FF168B]/90 text-white font-black text-xs uppercase tracking-wider rounded-xl transition-all shadow-md shadow-[#FF168B]/25 cursor-pointer shrink-0"
          >
            Return to Arena
          </button>
        </div>
      )}

      {/* Mode View */}
      {activeMode === 'tournaments' ? (
        <PlayerMatchesClient
          initialActiveMatches={resolvedInitialActive}
          initialHistoryMatches={resolvedInitialHistory}
          userDisplayName={userDisplayName}
          initialError={initialError}
          onActiveCountChange={setActiveTournamentCount}
        />
      ) : (
        <OneVsOneArenaView
          cards={cards}
          initialActiveMatch={active1v1Match}
          historyMatches={history1v1Matches}
          historyError={history1v1Error}
          stats={arenaStats}
          isEligible={isEligible}
          currentUserId={currentUserId}
          userAvailableBalanceInr={availableBalanceInr}
          userDisplayName={userDisplayName}
          initialAvailableMatches={initialAvailableMatches}
          initialLeaderboard={initialLeaderboard}
        />
      )}
    </div>
  );
}
