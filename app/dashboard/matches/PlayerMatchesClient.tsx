'use client';

import React, { useState, useMemo, useTransition, useEffect, useCallback, useRef } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  Swords,
  Radio,
  Flame,
  CheckCircle2,
  Clock,
  Filter,
  Trophy,
  ArrowRight,
  ExternalLink,
  AlertCircle,
  RefreshCw,
  Shield,
  Search,
  User,
  ShieldAlert,
  Flag,
  FileImage,
  UploadCloud,
  History,
  Calendar,
  Award,
  Loader2,
} from 'lucide-react';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { SwipeableTabBar, SwipeableTabContainer } from '@/components/ui/SwipeableTabs';
import type { PlayerMatchItem } from '@/services/playerDashboardService';
import { isCompletedMatchStatus } from '@/lib/matchClassification';
import { useRealtimeMatches } from '@/hooks/useRealtimeMatches';
import OpponentWhatsAppButton from '@/components/dashboard/OpponentWhatsAppButton';
import ReportMatchIssueModal from '@/components/match/ReportMatchIssueModal';
import SubmitMatchScoreModal from '@/components/match/SubmitMatchScoreModal';
import UploadMatchEvidenceModal from '@/components/match/UploadMatchEvidenceModal';
import { usePlayerDashboardTabStore } from '@/lib/stores/useTabStateStore';

interface PlayerMatchesClientProps {
  initialActiveMatches?: PlayerMatchItem[];
  initialHistoryMatches?: PlayerMatchItem[];
  initialMatches?: PlayerMatchItem[];
  userDisplayName: string;
  initialError?: string | null;
  onActiveCountChange?: (count: number) => void;
}

type HistoryOutcomeFilter = 'all' | 'win' | 'draw' | 'loss';

function dedupeMatchesById(list: PlayerMatchItem[]): PlayerMatchItem[] {
  const map = new Map<string, PlayerMatchItem>();
  list.forEach((item) => {
    if (item?.id && !map.has(item.id)) {
      map.set(item.id, item);
    }
  });
  return Array.from(map.values());
}

function formatCompletionDateTime(iso?: string | null): string {
  if (!iso) return 'Recently completed';
  try {
    return new Date(iso).toLocaleString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return 'Recently completed';
  }
}

const EMPTY_MATCHES: PlayerMatchItem[] = [];

export default function PlayerMatchesClient({
  initialActiveMatches,
  initialHistoryMatches,
  initialMatches = EMPTY_MATCHES,
  userDisplayName,
  initialError,
  onActiveCountChange,
}: PlayerMatchesClientProps) {
  const router = useRouter();
  const { matchesFilter: selectedTab, setMatchesFilter: setSelectedTab } = usePlayerDashboardTabStore();

  const onActiveCountChangeRef = useRef(onActiveCountChange);
  useEffect(() => {
    onActiveCountChangeRef.current = onActiveCountChange;
  }, [onActiveCountChange]);

  const [activeMatches, setActiveMatches] = useState<PlayerMatchItem[]>(() => {
    const source = initialActiveMatches ?? initialMatches;
    return dedupeMatchesById(source.filter((m) => !isCompletedMatchStatus(m.status)));
  });
  const [historyMatches, setHistoryMatches] = useState<PlayerMatchItem[]>(() => {
    const source =
      initialHistoryMatches ??
      initialMatches.filter((m) => isCompletedMatchStatus(m.status));
    return dedupeMatchesById(source.filter((m) => isCompletedMatchStatus(m.status)));
  });
  const [historyOutcomeFilter, setHistoryOutcomeFilter] = useState<HistoryOutcomeFilter>('all');
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(initialError || null);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [feedbackMsg, setFeedbackMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [disputeModalMatch, setDisputeModalMatch] = useState<PlayerMatchItem | null>(null);
  const [submitScoreMatch, setSubmitScoreMatch] = useState<PlayerMatchItem | null>(null);
  const [uploadEvidenceMatch, setUploadEvidenceMatch] = useState<PlayerMatchItem | null>(null);
  const [currentPage, setCurrentPage] = useState<number>(1);
  const PAGE_SIZE = 10;

  const [isTabPending, startTabTransition] = useTransition();
  const isRefreshingRef = useRef(false);
  const pendingRefreshRef = useRef(false);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMountedRef = useRef(true);
  const prevInitialActiveRef = useRef(initialActiveMatches ?? initialMatches);
  const prevInitialHistoryRef = useRef(initialHistoryMatches);
  const prevInitialMatchesRef = useRef(initialMatches);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const nextSource = initialActiveMatches ?? initialMatches;
    if (
      prevInitialActiveRef.current === nextSource &&
      prevInitialMatchesRef.current === initialMatches
    ) {
      return;
    }
    prevInitialActiveRef.current = nextSource;
    prevInitialMatchesRef.current = initialMatches;
    const nextActive = dedupeMatchesById(nextSource.filter((m) => !isCompletedMatchStatus(m.status)));
    setActiveMatches(nextActive);
    onActiveCountChangeRef.current?.(nextActive.length);
  }, [initialActiveMatches, initialMatches]);

  useEffect(() => {
    if (prevInitialHistoryRef.current === initialHistoryMatches) {
      return;
    }
    prevInitialHistoryRef.current = initialHistoryMatches;
    const source =
      initialHistoryMatches ??
      initialMatches.filter((m) => isCompletedMatchStatus(m.status));
    setHistoryMatches(dedupeMatchesById(source.filter((m) => isCompletedMatchStatus(m.status))));
  }, [initialHistoryMatches, initialMatches]);

  useEffect(() => {
    setLoadError(initialError || null);
  }, [initialError]);

  const refreshMatches = useCallback(async (attempt = 0) => {
    if (!isMountedRef.current) return;
    if (isRefreshingRef.current) {
      pendingRefreshRef.current = true;
      return;
    }
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    isRefreshingRef.current = true;
    setIsRefreshing(true);
    let shouldRetry = false;
    try {
      const response = await fetch('/api/dashboard/matches', {
        method: 'GET',
        cache: 'no-store',
        credentials: 'same-origin',
      });
      const res = await response.json().catch(() => null);
      if (!isMountedRef.current) return;
      if (response.ok && res?.success && res?.data) {
        const freshActive = dedupeMatchesById(
          res.data.activeMatches.filter((m: PlayerMatchItem) => !isCompletedMatchStatus(m.status))
        );
        const freshHistory = dedupeMatchesById(
          res.data.historyMatches.filter((m: PlayerMatchItem) => isCompletedMatchStatus(m.status))
        );
        setActiveMatches(freshActive);
        setHistoryMatches(freshHistory);
        setLoadError(null);
        onActiveCountChangeRef.current?.(freshActive.length);
      } else if (response.status >= 500 && attempt < 2) {
        shouldRetry = true;
      } else if (res && !res.success && res.error) {
        setLoadError(res.error);
      } else if (!response.ok) {
        setLoadError(`Failed to refresh matches (${response.status}).`);
      }
    } catch (err: any) {
      if (!isMountedRef.current) return;
      if (attempt < 2) {
        shouldRetry = true;
      } else {
        setLoadError(err?.message || 'Failed to refresh matches.');
      }
    } finally {
      isRefreshingRef.current = false;
      if (isMountedRef.current) {
        setIsRefreshing(false);
      }
      if (isMountedRef.current && pendingRefreshRef.current) {
        pendingRefreshRef.current = false;
        void refreshMatches(0);
      } else if (isMountedRef.current && shouldRetry) {
        retryTimerRef.current = setTimeout(() => {
          retryTimerRef.current = null;
          if (isMountedRef.current) {
            void refreshMatches(attempt + 1);
          }
        }, 1200);
      }
    }
  }, []);

  // Realtime listener: remove completed matches immediately and update Match History
  const { connectionStatus: realtimeStatus } = useRealtimeMatches((payload) => {
    const newRow = payload?.new;
    if (payload?.table === 'matches' && newRow?.id && isCompletedMatchStatus(newRow?.status)) {
      setActiveMatches((prev) => {
        const next = prev.filter((m) => m.id !== newRow.id);
        if (next.length !== prev.length) {
          onActiveCountChangeRef.current?.(next.length);
        }
        return next;
      });
    }
    void refreshMatches();
  });

  // Also reconcile on tab focus / visibility return so external admin completions update immediately
  useEffect(() => {
    const handleVisibilityOrFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        void refreshMatches();
      }
    };
    window.addEventListener('focus', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    return () => {
      window.removeEventListener('focus', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
    };
  }, [refreshMatches]);

  const handleTabChange = (tab: string) => {
    startTabTransition(() => {
      setSelectedTab(tab as 'active' | 'upcoming' | 'live' | 'history');
      setCurrentPage(1);
    });
  };

  const handleSearchChange = (q: string) => {
    setSearchQuery(q);
    setCurrentPage(1);
  };

  // Calculate real, data-backed match metrics strictly separating active vs history
  const stats = useMemo(() => {
    const activeCount = activeMatches.length;
    const liveCount = activeMatches.filter((m) => m.isLive).length;
    const upcomingCount = activeMatches.filter((m) => !m.isLive).length;
    const historyCount = historyMatches.length;
    const wins = historyMatches.filter((m) => m.result === 'win').length;
    const draws = historyMatches.filter((m) => m.result === 'draw').length;
    const losses = historyMatches.filter((m) => m.result === 'loss').length;
    const winRate = historyCount > 0 ? Math.round((wins / historyCount) * 100) : 0;

    return {
      activeCount,
      liveCount,
      upcomingCount,
      historyCount,
      wins,
      draws,
      losses,
      winRate,
    };
  }, [activeMatches, historyMatches]);

  const tabItems = useMemo(
    () => [
      { id: 'active', label: 'Active Matches', icon: Swords, badge: stats.activeCount },
      { id: 'upcoming', label: 'Upcoming', icon: Clock, badge: stats.upcomingCount > 0 ? stats.upcomingCount : undefined },
      { id: 'live', label: 'Live Now', icon: Flame, badge: stats.liveCount > 0 ? stats.liveCount : undefined },
      { id: 'history', label: 'Match History', icon: History, badge: stats.historyCount > 0 ? stats.historyCount : undefined },
    ],
    [stats]
  );
  const tabIds = useMemo(() => ['active', 'upcoming', 'live', 'history'], []);

  const filteredMatches = useMemo(() => {
    const sourceList =
      selectedTab === 'history'
        ? historyMatches.filter((m) => {
            if (historyOutcomeFilter === 'win') return m.result === 'win';
            if (historyOutcomeFilter === 'draw') return m.result === 'draw';
            if (historyOutcomeFilter === 'loss') return m.result === 'loss';
            return true;
          })
        : activeMatches.filter((m) => {
            if (isCompletedMatchStatus(m.status)) return false;
            if (selectedTab === 'live') return m.isLive;
            if (selectedTab === 'upcoming') return !m.isLive;
            return true;
          });

    const q = searchQuery.trim().toLowerCase();
    if (!q) return sourceList;

    return sourceList.filter(
      (m) =>
        m.tournamentName.toLowerCase().includes(q) ||
        m.roundName.toLowerCase().includes(q) ||
        m.opponentUsername.toLowerCase().includes(q) ||
        (m.opponentDisplayName || '').toLowerCase().includes(q) ||
        (m.opponentEfootballId || '').toLowerCase().includes(q)
    );
  }, [activeMatches, historyMatches, selectedTab, historyOutcomeFilter, searchQuery]);

  const totalPages = Math.max(1, Math.ceil(filteredMatches.length / PAGE_SIZE));
  const paginatedMatches = useMemo(() => {
    const startIndex = (currentPage - 1) * PAGE_SIZE;
    return filteredMatches.slice(startIndex, startIndex + PAGE_SIZE);
  }, [filteredMatches, currentPage]);

  return (
    <div className="space-y-8 min-w-0 max-w-full">
      {/* 1. Summary Cards Section */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4 min-w-0 max-w-full">
        {/* Active Fixtures */}
        <Card className="bg-[#1818D4] border border-white/20 rounded-[24px] p-3.5 sm:p-5 shadow-lg text-white min-w-0">
          <div className="flex items-center justify-between pb-2">
            <span className="text-[11px] sm:text-xs font-black uppercase tracking-wider text-white/70">Active Matches</span>
            <div className="h-8 w-8 rounded-full bg-[#0A0A7A] border border-white/20 flex items-center justify-center text-[#FFFF00] shrink-0">
              <Swords className="h-4 w-4" />
            </div>
          </div>
          <div className="text-2xl sm:text-3xl font-black text-[#FFFF00] font-display">{stats.activeCount}</div>
          <p className="text-[10px] sm:text-[11px] text-white/60 mt-1">Pending &amp; ongoing fixtures</p>
        </Card>

        {/* Live Matches */}
        <Card className="bg-[#1818D4] border border-white/20 rounded-[24px] p-3.5 sm:p-5 shadow-lg text-white min-w-0">
          <div className="flex items-center justify-between pb-2">
            <span className="text-[11px] sm:text-xs font-black uppercase tracking-wider text-white/70">Live Now</span>
            <div className="h-8 w-8 rounded-full bg-[#0A0A7A] border border-white/20 flex items-center justify-center text-[#FF168B] shrink-0">
              <Radio className="h-4 w-4" />
            </div>
          </div>
          <div className="text-2xl sm:text-3xl font-black text-[#FF168B] font-display">{stats.liveCount}</div>
          <p className="text-[10px] sm:text-[11px] text-white/60 mt-1">Awaiting / in progress</p>
        </Card>

        {/* Upcoming Fixtures */}
        <Card className="bg-[#1818D4] border border-white/20 rounded-[24px] p-3.5 sm:p-5 shadow-lg text-white min-w-0">
          <div className="flex items-center justify-between pb-2">
            <span className="text-[11px] sm:text-xs font-black uppercase tracking-wider text-white/70">Upcoming</span>
            <div className="h-8 w-8 rounded-full bg-[#0A0A7A] border border-white/20 flex items-center justify-center text-[#FFFF00] shrink-0">
              <Clock className="h-4 w-4" />
            </div>
          </div>
          <div className="text-2xl sm:text-3xl font-black text-[#FFFF00] font-display">{stats.upcomingCount}</div>
          <p className="text-[10px] sm:text-[11px] text-white/60 mt-1">Scheduled / ready</p>
        </Card>

        {/* Completed Record */}
        <Card className="bg-[#1818D4] border border-white/20 rounded-[24px] p-3.5 sm:p-5 shadow-lg text-white min-w-0">
          <div className="flex items-center justify-between pb-2">
            <span className="text-[11px] sm:text-xs font-black uppercase tracking-wider text-white/70">Match History</span>
            <div className="h-8 w-8 rounded-full bg-[#0A0A7A] border border-white/20 flex items-center justify-center text-[#00C853] shrink-0">
              <CheckCircle2 className="h-4 w-4" />
            </div>
          </div>
          <div className="text-lg sm:text-2xl font-black text-white font-display whitespace-nowrap">
            <span className="text-[#00C853]">{stats.wins}W</span> -{' '}
            <span className="text-white/70">{stats.draws}D</span> -{' '}
            <span className="text-red-400">{stats.losses}L</span>
          </div>
          <p className="text-[10px] sm:text-[11px] text-white/60 mt-1">
            {stats.historyCount > 0 ? `${stats.historyCount} completed • ${stats.winRate}% win rate` : 'No matches played yet'}
          </p>
        </Card>
      </div>

      {/* Query Error State */}
      {loadError && (
        <Card className="p-6 text-center bg-red-950/40 border border-red-500/30 rounded-3xl space-y-3 text-white">
          <div className="mx-auto h-11 w-11 rounded-2xl bg-red-500/20 flex items-center justify-center text-red-400">
            <AlertCircle className="h-5 w-5" />
          </div>
          <div>
            <h3 className="text-base font-black text-white uppercase font-display">Unable to Retrieve Matches</h3>
            <p className="text-xs text-white/70 max-w-md mx-auto mt-1">
              {loadError}
            </p>
          </div>
          <Button
            type="button"
            onClick={() => void refreshMatches()}
            disabled={isRefreshing}
            variant="outline"
            size="sm"
            className="rounded-full text-xs font-black uppercase tracking-wider border-white/30 text-white hover:bg-white/10 gap-1.5 cursor-pointer"
          >
            {isRefreshing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            <span>Retry Query</span>
          </Button>
        </Card>
      )}

      {/* 2. Controls: Search, Refresh & Tabs Bar */}
      <div className="flex flex-col md:flex-row items-stretch md:items-center justify-between gap-4 min-w-0 max-w-full w-full">
        {/* Swipeable Tabs Bar */}
        <SwipeableTabBar
          tabs={tabItems}
          activeTab={selectedTab}
          onTabChange={handleTabChange}
          className="w-full min-w-0 max-w-full md:w-auto"
        />

        {/* Search + Refresh Controls */}
        <div className="flex items-center gap-2 w-full md:w-auto">
          <div className="relative flex-1 md:w-64">
            <Search className="absolute left-3.5 top-3.5 h-4 w-4 text-white/50" />
            <Input
              placeholder="Search opponent or tournament..."
              value={searchQuery}
              onChange={(e) => handleSearchChange(e.target.value)}
              className="pl-10 h-11 sm:h-10 text-base sm:text-xs bg-[#0A0A7A] border-white/20 text-white placeholder:text-white/40 focus:border-[#FFFF00] rounded-full"
            />
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void refreshMatches()}
            disabled={isRefreshing}
            title={realtimeStatus === 'connected' ? 'Realtime active • Click to sync' : 'Sync matches'}
            className="h-11 sm:h-10 px-3.5 rounded-full border-white/20 bg-[#0A0A7A] text-white hover:bg-white/10 gap-1.5 shrink-0 cursor-pointer"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', isRefreshing && 'animate-spin text-[#FFFF00]')} />
            <span className="hidden sm:inline text-xs font-bold">Sync</span>
          </Button>
        </div>
      </div>

      {/* Match History Secondary Outcome Filter Pills */}
      {selectedTab === 'history' && historyMatches.length > 0 && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-1">
          <div className="text-xs text-white/75 flex items-center gap-2">
            <History className="h-4 w-4 text-[#FFFF00]" />
            <span>
              Showing <strong className="text-white">{filteredMatches.length}</strong> completed {filteredMatches.length === 1 ? 'match' : 'matches'} in Match History
            </span>
          </div>
          <div className="flex items-center gap-1.5 p-1 bg-[#07074A] border border-white/15 rounded-full w-fit max-w-full overflow-x-auto no-scrollbar">
            {([
              { key: 'all', label: `All (${stats.historyCount})` },
              { key: 'win', label: `Wins (${stats.wins})` },
              { key: 'draw', label: `Draws (${stats.draws})` },
              { key: 'loss', label: `Losses (${stats.losses})` },
            ] as const).map((pill) => (
              <button
                key={pill.key}
                type="button"
                onClick={() => {
                  setHistoryOutcomeFilter(pill.key);
                  setCurrentPage(1);
                }}
                className={cn(
                  'px-3 py-1 rounded-full text-xs font-bold whitespace-nowrap transition-all cursor-pointer',
                  historyOutcomeFilter === pill.key
                    ? 'bg-[#FFFF00] text-[#08088F]'
                    : 'text-white/70 hover:text-white'
                )}
              >
                {pill.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Feedback Banner */}
      {feedbackMsg && (
        <div
          className={cn(
            'p-4 rounded-2xl flex items-center justify-between gap-3 text-xs font-semibold animate-in fade-in duration-200',
            feedbackMsg.type === 'success'
              ? 'bg-emerald-500/10 border border-emerald-500/30 text-emerald-300'
              : 'bg-rose-500/10 border border-rose-500/30 text-rose-300'
          )}
        >
          <div className="flex items-center gap-2">
            {feedbackMsg.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
            ) : (
              <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
            )}
            <span>{feedbackMsg.text}</span>
          </div>
          <button
            onClick={() => setFeedbackMsg(null)}
            className="text-white/60 hover:text-white text-xs underline cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* 3. Matches Grid */}
      <SwipeableTabContainer
        activeTab={selectedTab}
        onTabChange={handleTabChange}
        tabs={tabIds}
      >
      {isRefreshing && filteredMatches.length === 0 ? (
        <Card className="p-8 sm:p-12 text-center bg-[#1818D4] border border-white/20 rounded-[32px] space-y-3 text-white">
          <Loader2 className="h-8 w-8 text-[#FFFF00] animate-spin mx-auto" />
          <p className="text-xs text-white/75 font-semibold">Synchronizing your matches...</p>
        </Card>
      ) : filteredMatches.length === 0 ? (
        <Card className="p-8 sm:p-12 text-center bg-[#1818D4] border border-white/20 rounded-[32px] space-y-4 text-white">
          <div className="mx-auto h-16 w-16 rounded-2xl bg-[#0A0A7A] border border-white/20 flex items-center justify-center text-[#FFFF00]">
            {selectedTab === 'live' ? (
              <Radio className="h-8 w-8 text-[#FF168B]" />
            ) : selectedTab === 'history' ? (
              <History className="h-8 w-8 text-[#00C853]" />
            ) : (
              <Swords className="h-8 w-8 text-[#FFFF00]" />
            )}
          </div>
          <div>
            <h3 className="text-lg font-black text-white font-display uppercase tracking-wider">
              {searchQuery
                ? `No fixtures matching "${searchQuery}"`
                : selectedTab === 'active'
                ? 'No Active Matches Right Now'
                : selectedTab === 'history'
                ? 'No Completed Matches Yet'
                : selectedTab === 'live'
                ? 'No Live Matches Currently in Progress'
                : `No ${selectedTab} matches found`}
            </h3>
            <p className="text-xs text-white/70 max-w-md mx-auto mt-1 leading-relaxed">
              {searchQuery
                ? 'Try adjusting your search query or switching tabs.'
                : selectedTab === 'history'
                ? 'Your completed tournament matches, final scores, outcomes, and rewards will appear here automatically once a match concludes.'
                : selectedTab === 'live'
                ? 'None of your registered tournament fixtures are currently live on field. Check public tournament broadcasts or wait for your round kickoff.'
                : 'Completed matches automatically move to Match History. Active fixtures will appear here when published by administrators.'}
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
            {selectedTab === 'live' ? (
              <>
                <Button asChild className="bg-[#FFFF00] hover:bg-[#E6E600] text-[#08088F] font-black text-xs rounded-full shadow-lg uppercase tracking-wider px-6 cursor-pointer">
                  <Link href="/live">Browse Live Broadcasts</Link>
                </Button>
                <Button asChild variant="outline" className="border-white/20 hover:bg-white/10 text-white font-black text-xs rounded-full uppercase tracking-wider px-6 cursor-pointer">
                  <Link href="/dashboard/tournaments">My Tournaments</Link>
                </Button>
              </>
            ) : (
              <Button asChild className="bg-[#FFFF00] hover:bg-[#E6E600] text-[#08088F] font-black text-xs rounded-full shadow-lg uppercase tracking-wider px-6 cursor-pointer">
                <Link href="/dashboard/tournaments">Check Tournament Status</Link>
              </Button>
            )}
          </div>
        </Card>
      ) : (
        <div className="space-y-6">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            {paginatedMatches.map((m) => {
            const statusUpper = (m.status || '').toUpperCase();
            const isCompleted = ['COMPLETED', 'WALKOVER', 'FORFEITED', 'CANCELLED'].includes(statusUpper);
            const isDisputed = statusUpper === 'DISPUTED';
            const isTimeout = statusUpper === 'RESULT_PENDING_ADMIN';
            const isInProgress = ['IN_PROGRESS', 'AWAITING_RESULT', 'RESULT_VERIFICATION', 'LIVE'].includes(statusUpper);
            const isReview = ['UNDER_REVIEW', 'ADMIN_REVIEW', 'DISPUTED', 'RESULT_PENDING_ADMIN'].includes(statusUpper);
            const isWon = m.result === 'win';
            const isLost = m.result === 'loss';
            const hasOpponent = Boolean(m.opponentParticipantId);
            const canSubmitScore = hasOpponent && !isCompleted && !isReview;

            return (
              <Card
                key={m.id}
                className={cn(
                  'p-4 sm:p-5 bg-[#1818D4] border rounded-[28px] shadow-xl transition-all space-y-4 flex flex-col justify-between text-white min-h-[260px]',
                  isDisputed
                    ? 'border-rose-500/80 bg-[#170a2c] shadow-[0_0_20px_rgba(244,63,94,0.3)]'
                    : isTimeout
                    ? 'border-amber-500/70 bg-[#1c1208]'
                    : isInProgress
                    ? 'border-[#00C853] ring-2 ring-[#00C853]/30 shadow-[0_0_20px_rgba(0,200,83,0.2)]'
                    : isReview
                    ? 'border-amber-500/50 bg-[#1414A0]'
                    : isCompleted
                    ? 'border-white/20 bg-gradient-to-b from-[#1414B8] to-[#0B0B6E]'
                    : 'border-white/20 hover:border-[#FFFF00]/50'
                )}
              >
                {/* Header: Tournament + Format + Round + Matchday + Status */}
                <div className="flex items-start justify-between gap-2 border-b border-white/10 pb-3">
                  <div>
                    <span className="text-sm font-black text-white font-display uppercase tracking-wider block line-clamp-1">
                      {m.tournamentName}
                    </span>
                    <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                      <span className="text-[11px] text-white/70 font-semibold">
                        {m.roundName}
                      </span>
                      {m.tournamentFormat && (
                        <span className="text-[10px] font-bold text-white/60 uppercase px-2 py-0.5 rounded-full bg-white/5 border border-white/10">
                          {m.tournamentFormat.replace(/_/g, ' ')}
                        </span>
                      )}
                      {m.matchday && (
                        <span className="text-[10px] font-black text-white/90 uppercase px-2 py-0.5 rounded-full bg-[#08088F] border border-white/10">
                          Matchday {m.matchday}
                        </span>
                      )}
                      <span className="text-[10px] font-black text-[#FFFF00] uppercase px-2 py-0.5 rounded-full bg-[#0A0A7A] border border-white/10">
                        {m.userSide.toUpperCase()}
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {isDisputed ? (
                      <Badge className="bg-rose-500 text-white font-black text-[10px] px-2.5 py-0.5 border-0 rounded-full uppercase tracking-wider shadow-sm flex items-center gap-1 animate-pulse">
                        <ShieldAlert className="w-3 h-3" />
                        DISPUTED
                      </Badge>
                    ) : isTimeout ? (
                      <Badge className="bg-amber-500 text-slate-950 font-black text-[10px] px-2.5 py-0.5 border-0 rounded-full uppercase tracking-wider shadow-sm flex items-center gap-1">
                        <Clock className="w-3 h-3" />
                        PENDING ADMIN
                      </Badge>
                    ) : isInProgress ? (
                      <Badge className="bg-[#00C853] text-[#08088F] font-black text-[10px] animate-pulse px-2.5 py-0.5 border-0 gap-1 rounded-full uppercase tracking-wider shadow-md">
                        <Radio className="h-3 w-3" />
                        IN PROGRESS
                      </Badge>
                    ) : isReview ? (
                      <Badge className="bg-amber-500 text-slate-950 font-black text-[10px] px-2.5 py-0.5 border-0 rounded-full uppercase tracking-wider shadow-sm flex items-center gap-1">
                        <ShieldAlert className="w-3 h-3" />
                        {m.status.toUpperCase()}
                      </Badge>
                    ) : isCompleted ? (
                      isWon ? (
                        <Badge className="bg-[#00C853] text-[#08088F] font-black text-[10px] px-2.5 py-0.5 border-0 rounded-full uppercase tracking-wider shadow-sm">
                          VICTORY
                        </Badge>
                      ) : isLost ? (
                        <Badge variant="destructive" className="font-black text-[10px] px-2.5 py-0.5 rounded-full uppercase tracking-wider">
                          DEFEAT
                        </Badge>
                      ) : (
                        <Badge variant="outline" className="text-[10px] font-black text-white border-white/30 rounded-full uppercase tracking-wider">
                          DRAW
                        </Badge>
                      )
                    ) : (
                      <Badge variant="secondary" className="bg-[#0A0A7A] text-white border border-white/20 text-[10px] font-black rounded-full uppercase tracking-wider">
                        {m.status.toUpperCase()}
                      </Badge>
                    )}
                  </div>
                </div>

                {/* Status Banners: Conflicting Scores (Scenario B) / Timeout / In-Progress */}
                {isDisputed && (
                  <div className="p-3 rounded-2xl bg-rose-500/15 border border-rose-500/40 text-rose-200 text-xs flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2.5">
                    <div className="flex items-center gap-2">
                      <ShieldAlert className="w-4 h-4 shrink-0 text-rose-400" />
                      <div>
                        <span className="font-bold">Conflicting Scores Reported!</span>
                        <p className="text-[11px] text-rose-300/80">
                          {m.userSubmission?.screenshotUrl
                            ? 'Screenshot evidence submitted. Awaiting Admin Desk decision.'
                            : 'Both players reported different scores. Please upload a screenshot of your match result.'}
                        </p>
                      </div>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => setUploadEvidenceMatch(m)}
                      className="h-8 text-xs font-black bg-rose-500 hover:bg-rose-600 text-white rounded-full px-4 shrink-0 uppercase tracking-wider cursor-pointer"
                    >
                      <FileImage className="w-3.5 h-3.5 mr-1" />
                      {m.userSubmission?.screenshotUrl ? 'Re-upload Proof' : 'Upload Screenshot Proof'}
                    </Button>
                  </div>
                )}

                {isTimeout && (
                  <div className="p-3 rounded-2xl bg-amber-500/15 border border-amber-500/40 text-amber-200 text-xs flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2.5">
                    <div className="flex items-center gap-2">
                      <ShieldAlert className="w-4 h-4 shrink-0 text-amber-400" />
                      <div>
                        <span className="font-bold">Pending Admin Review</span>
                        <p className="text-[11px] text-amber-300/80">
                          An administrator is reviewing this match.
                        </p>
                      </div>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => setDisputeModalMatch(m)}
                      className="h-8 text-xs font-bold border-amber-500/50 text-amber-300 hover:bg-amber-500/20 rounded-full px-3 shrink-0"
                    >
                      <Flag className="w-3.5 h-3.5 mr-1 text-amber-400" />
                      Report Issue
                    </Button>
                  </div>
                )}

                {/* Score Submission Status Banner */}
                {canSubmitScore && (
                  <div className="p-2.5 rounded-xl bg-indigo-500/15 border border-indigo-500/30 text-indigo-200 text-xs flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      {m.userSubmission ? (
                        <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                      ) : (
                        <Clock className="w-4 h-4 text-yellow-400 shrink-0" />
                      )}
                      <span>
                        {m.userSubmission ? (
                          <>
                            Your submission: <strong className="text-white font-mono">{m.userSubmission.myScore} - {m.userSubmission.opponentScore}</strong>
                            {m.opponentSubmission ? ' • Opponent submitted' : ' • Waiting for opponent score'}
                          </>
                        ) : m.opponentSubmission ? (
                          <>Opponent submitted their score. Submit final score to verify.</>
                        ) : (
                          <>Submit final score when your match is finished.</>
                        )}
                      </span>
                    </div>
                    {m.userSubmission ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setSubmitScoreMatch(m)}
                        className="h-7 text-[11px] font-bold text-[#FFFF00] hover:text-white hover:bg-white/10 rounded-full px-2.5 cursor-pointer"
                      >
                        Edit Score
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => setSubmitScoreMatch(m)}
                        className="h-7 text-[11px] font-black bg-[#00C853] hover:bg-[#00B048] text-[#08088F] rounded-full px-3 uppercase tracking-wider cursor-pointer"
                      >
                        Submit Score
                      </Button>
                    )}
                  </div>
                )}

                {/* Score / Matchup Display */}
                <div className="grid grid-cols-7 items-center gap-1.5 sm:gap-2 py-3.5 bg-[#0A0A7A]/70 rounded-2xl px-3 sm:px-4 border border-white/10 min-h-[76px]">
                  {/* You */}
                  <div className="col-span-3 min-w-0 flex items-center gap-2.5">
                    <div className="h-9 w-9 rounded-full bg-[#1818D4] border border-[#FFFF00]/60 flex items-center justify-center font-black text-xs text-[#FFFF00] shrink-0">
                      {userDisplayName.charAt(0).toUpperCase()}
                    </div>
                    <div className="min-w-0">
                      <span className="text-[10px] font-black text-[#FFFF00] uppercase tracking-wider block">
                        You ({m.userSide})
                      </span>
                      <span className="text-xs sm:text-sm font-black text-white truncate block">
                        {userDisplayName}
                      </span>
                    </div>
                  </div>

                  {/* Scoreboard */}
                  <div className="col-span-1 text-center shrink-0">
                    {isCompleted ? (
                      <div className="flex flex-col items-center">
                        <div className="flex items-center gap-1.5 text-xl font-black text-[#FFFF00] font-display">
                          <span>{m.userScore}</span>
                          <span className="text-white/40 text-sm">-</span>
                          <span>{m.opponentScore}</span>
                        </div>
                        {m.decidedBy === 'penalties' && (
                          <span className="text-[9px] font-bold text-white/60 tracking-wider">
                            ({m.userPenalties ?? 0} - {m.opponentPenalties ?? 0} pens)
                          </span>
                        )}
                      </div>
                    ) : m.userSubmission ? (
                      <div className="flex flex-col items-center">
                        <span className="text-[10px] font-black text-emerald-400 uppercase tracking-wider">SUBMITTED</span>
                        <div className="flex items-center gap-1 text-sm font-black text-white/80">
                          <span>{m.userSubmission.myScore}</span>
                          <span className="text-white/40">:</span>
                          <span>{m.userSubmission.opponentScore}</span>
                        </div>
                      </div>
                    ) : (
                      <div className="h-8 w-8 rounded-full bg-[#08088F] border border-white/20 mx-auto flex items-center justify-center text-[10px] font-black text-[#FFFF00]">
                        VS
                      </div>
                    )}
                  </div>

                  {/* Opponent */}
                  <div className="col-span-3 min-w-0 flex items-center justify-end gap-2.5 text-right">
                    <div className="min-w-0">
                      <span className="text-[10px] font-bold text-white/60 uppercase tracking-wider block">
                        Opponent ({m.userSide === 'home' ? 'away' : 'home'})
                      </span>
                      <OpponentWhatsAppButton
                        match={m}
                        yourName={userDisplayName}
                      />
                      {m.opponentEfootballId && (
                        <span className="text-[10px] font-mono text-white/55 block truncate">
                          ID: {m.opponentEfootballId}
                        </span>
                      )}
                    </div>
                    {m.opponentAvatarUrl ? (
                      <img
                        src={m.opponentAvatarUrl}
                        alt={m.opponentDisplayName || m.opponentUsername}
                        className="h-9 w-9 rounded-full object-cover border border-white/25 shrink-0"
                      />
                    ) : (
                      <div className="h-9 w-9 rounded-full bg-[#08088F] border border-white/20 flex items-center justify-center font-black text-xs text-white/80 shrink-0">
                        {(m.opponentDisplayName || m.opponentUsername).charAt(0).toUpperCase()}
                      </div>
                    )}
                  </div>
                </div>

                {/* Match History Metadata Strip: Completion Timestamp + Status + Prize/Reward */}
                {isCompleted && (
                  <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[#07074A]/80 border border-white/10 text-[11px] text-white/75">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <Calendar className="h-3.5 w-3.5 text-[#FFFF00] shrink-0" />
                      <span className="truncate">
                        {formatCompletionDateTime(m.updatedAt || m.scheduledTime || m.createdAt)}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0 flex-wrap">
                      <span className="px-2 py-0.5 rounded-full bg-white/10 text-[10px] font-bold uppercase text-white/80">
                        {m.status}
                      </span>
                      {typeof m.rewardInr === 'number' && m.rewardInr > 0 ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#00E676]/20 border border-[#00E676]/40 text-[#00E676] font-black text-[10px]">
                          <Award className="h-3 w-3 shrink-0" />
                          Reward: ₹{m.rewardInr}
                        </span>
                      ) : typeof m.prizePoolInr === 'number' && m.prizePoolInr > 0 ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#FFFF00]/15 border border-[#FFFF00]/30 text-[#FFFF00] font-bold text-[10px]">
                          <Trophy className="h-3 w-3 shrink-0" />
                          Prize Pool: ₹{m.prizePoolInr}
                        </span>
                      ) : null}
                    </div>
                  </div>
                )}

                {/* Dual Score Submission Status Bar */}
                {!isCompleted && hasOpponent && (
                  <div className="grid grid-cols-2 gap-2 pt-1 border-t border-white/10">
                    {/* Your Score Status */}
                    <div className="p-2 rounded-xl bg-[#0A0A7A] border border-white/10 flex items-center justify-between text-xs">
                      <span className="text-[11px] text-white/70">Your Score:</span>
                      {m.userSubmission ? (
                        <span className="inline-flex items-center gap-1 font-bold text-emerald-400 text-[11px]">
                          <CheckCircle2 className="w-3.5 h-3.5" /> Submitted
                        </span>
                      ) : (
                        <span className="font-bold text-yellow-400 text-[11px]">Pending</span>
                      )}
                    </div>

                    {/* Opponent Score Status */}
                    <div className="p-2 rounded-xl bg-[#0A0A7A] border border-white/10 flex items-center justify-between text-xs">
                      <span className="text-[11px] text-white/70">Opponent:</span>
                      {m.opponentSubmission ? (
                        <span className="inline-flex items-center gap-1 font-bold text-emerald-400 text-[11px]">
                          <CheckCircle2 className="w-3.5 h-3.5" /> Submitted
                        </span>
                      ) : (
                        <span className="font-bold text-white/50 text-[11px]">Awaiting Score</span>
                      )}
                    </div>
                  </div>
                )}

                {/* Action Buttons: SUBMIT SCORE, UPLOAD PROOF, REPORT ISSUE, VIEW BRACKET */}
                <div className="pt-2 border-t border-white/10 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    {/* Report Match Issue (Pre-match or general issue, no screenshot proof needed) */}
                    {!isCompleted && !isDisputed && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setDisputeModalMatch(m)}
                        className="h-8 text-xs font-bold border-rose-500/40 text-rose-300 hover:bg-rose-500/20 rounded-full gap-1 cursor-pointer"
                        title="Report match issue to Admin Desk"
                      >
                        <Flag className="w-3.5 h-3.5 text-rose-400" />
                        <span>Report Issue</span>
                      </Button>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    {/* Submit Score Action */}
                    {canSubmitScore && !m.userSubmission && (
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => setSubmitScoreMatch(m)}
                        className="h-8 text-xs font-black bg-[#FFFF00] hover:bg-[#E6E600] text-[#08088F] rounded-full gap-1.5 shadow-lg uppercase tracking-wider cursor-pointer"
                      >
                        <Trophy className="w-3.5 h-3.5" />
                        <span>Submit Score</span>
                      </Button>
                    )}

                    {/* Upload Screenshot Proof Action when match is disputed */}
                    {isDisputed && (
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => setUploadEvidenceMatch(m)}
                        className="h-8 text-xs font-black bg-rose-500 hover:bg-rose-600 text-white rounded-full gap-1.5 shadow-md uppercase tracking-wider cursor-pointer"
                      >
                        <FileImage className="w-3.5 h-3.5" />
                        <span>Upload Proof</span>
                      </Button>
                    )}

                    {/* View Bracket Link */}
                    <Button asChild variant="ghost" size="sm" className="h-8 text-xs font-black text-[#FFFF00] hover:text-white hover:bg-white/10 rounded-full gap-1 uppercase tracking-wider cursor-pointer">
                      <Link href={`/tournaments/${m.tournamentId}`}>
                        <span>View Bracket</span>
                        <ArrowRight className="h-3 w-3" />
                      </Link>
                    </Button>
                  </div>
                </div>
              </Card>
            );
          })}
        </div>

        {/* Pagination Controls */}
        {totalPages > 1 && (
          <div className="flex flex-col sm:flex-row items-center justify-between gap-4 pt-4 border-t border-white/10">
            <span className="text-xs text-white/60">
              Showing page <strong className="text-white font-bold">{currentPage}</strong> of{' '}
              <strong className="text-white font-bold">{totalPages}</strong> ({filteredMatches.length} matches)
            </span>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                disabled={currentPage === 1}
                className="h-9 px-4 rounded-full border-white/20 text-white hover:bg-white/10 text-xs font-bold disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
              >
                Previous
              </Button>
              <div className="flex items-center gap-1 px-2">
                {Array.from({ length: totalPages }).map((_, i) => {
                  const pageNum = i + 1;
                  return (
                    <button
                      key={pageNum}
                      onClick={() => setCurrentPage(pageNum)}
                      className={cn(
                        'w-8 h-8 rounded-full text-xs font-black transition-colors cursor-pointer',
                        currentPage === pageNum
                          ? 'bg-[#FFFF00] text-[#08088F]'
                          : 'text-white/70 hover:bg-white/10 hover:text-white'
                      )}
                    >
                      {pageNum}
                    </button>
                  );
                })}
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                disabled={currentPage === totalPages}
                className="h-9 px-4 rounded-full border-white/20 text-white hover:bg-white/10 text-xs font-bold disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
              >
                Next
              </Button>
            </div>
          </div>
        )}
      </div>
      )}
      </SwipeableTabContainer>

      {/* Report Issue Modal (Strictly without screenshot proof for pre-match/general reports) */}
      {disputeModalMatch && (
        <ReportMatchIssueModal
          isOpen={Boolean(disputeModalMatch)}
          onClose={() => setDisputeModalMatch(null)}
          matchId={disputeModalMatch.id}
          tournamentId={disputeModalMatch.tournamentId}
          reporterParticipantId={disputeModalMatch.userParticipantId || ''}
          opponentParticipantId={disputeModalMatch.opponentParticipantId}
          opponentName={disputeModalMatch.opponentDisplayName || disputeModalMatch.opponentUsername}
          onSuccess={() => {
            setFeedbackMsg({
              type: 'success',
              text: 'Issue submitted. Admin Match Desk will investigate promptly.',
            });
            router.refresh();
          }}
        />
      )}

      {/* Submit Match Score Modal */}
      {submitScoreMatch && (
        <SubmitMatchScoreModal
          isOpen={Boolean(submitScoreMatch)}
          onClose={() => setSubmitScoreMatch(null)}
          matchId={submitScoreMatch.id}
          tournamentId={submitScoreMatch.tournamentId}
          participantId={submitScoreMatch.userParticipantId || ''}
          userDisplayName={userDisplayName}
          opponentDisplayName={submitScoreMatch.opponentDisplayName || submitScoreMatch.opponentUsername}
          userSide={submitScoreMatch.userSide}
          existingMyScore={submitScoreMatch.userSubmission?.myScore}
          existingOpponentScore={submitScoreMatch.userSubmission?.opponentScore}
          onSuccess={(result) => {
            if (result.matching || result.verified || isCompletedMatchStatus(result.status)) {
              const completedId = submitScoreMatch.id;
              setActiveMatches((prev) => {
                const next = prev.filter((item) => item.id !== completedId);
                onActiveCountChange?.(next.length);
                return next;
              });
              setFeedbackMsg({
                type: 'success',
                text: 'Both scores matched! Match completed and moved to Match History.',
              });
            } else if (result.conflict || result.status === 'disputed') {
              setFeedbackMsg({
                type: 'error',
                text: 'Conflicting scores reported! Match marked DISPUTED. Please upload screenshot proof.',
              });
            } else {
              setFeedbackMsg({
                type: 'success',
                text: 'Score submitted successfully! Waiting for opponent score submission.',
              });
            }
            void refreshMatches();
            router.refresh();
          }}
        />
      )}

      {/* Upload Match Evidence Modal (Cloudinary Upload for Conflicting Scores) */}
      {uploadEvidenceMatch && (
        <UploadMatchEvidenceModal
          isOpen={Boolean(uploadEvidenceMatch)}
          onClose={() => setUploadEvidenceMatch(null)}
          matchId={uploadEvidenceMatch.id}
          tournamentId={uploadEvidenceMatch.tournamentId}
          participantId={uploadEvidenceMatch.userParticipantId || ''}
          existingScreenshotUrl={uploadEvidenceMatch.userSubmission?.screenshotUrl}
          onSuccess={() => {
            setFeedbackMsg({
              type: 'success',
              text: 'Screenshot proof uploaded to Cloudinary! Admin dispute ticket updated.',
            });
            router.refresh();
          }}
        />
      )}
    </div>
  );
}
