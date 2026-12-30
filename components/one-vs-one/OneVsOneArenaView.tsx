'use client';

import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams, usePathname } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createClient } from '@/lib/supabase/client';
import { queryKeys } from '@/lib/query/queryKeys';
import {
  Swords,
  Trophy,
  Wallet,
  ShieldCheck,
  Clock,
  CheckCircle2,
  AlertTriangle,
  History,
  ArrowRight,
  User,
  Plus,
  Gamepad2,
  Image as ImageIcon,
  X,
  Eye,
  Bell,
  Share2,
  ExternalLink,
  Users,
  KeyRound,
  Sparkles,
} from 'lucide-react';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import type {
  OneVsOneCard,
  OneVsOneMatchDetail,
  OneVsOneArenaStats,
  AvailableWaitingMatch,
} from '@/types/oneVsOne';
import OneVsOneCardGrid from './OneVsOneCardGrid';
import OneVsOneWaitingQueue from './OneVsOneWaitingQueue';
import OneVsOneMatchRoom from './OneVsOneMatchRoom';
import JoinMatchModal from './JoinMatchModal';
import ShareMatchModal from './ShareMatchModal';
import OneVsOneEligibilityModal from './OneVsOneEligibilityModal';
import OneVsOneHistorySection from './OneVsOneHistorySection';
import { useMemberPresence } from '@/hooks/useMemberPresence';
import { useRealtimeOneVsOneMatch } from '@/hooks/useRealtimeOneVsOneMatch';
import {
  joinWaitingMatchByCodeAction,
  getActiveMatchAction,
  getAvailableWaitingMatchesAction,
  getUserMatchHistoryAction,
  cancelWaitingMatchAction,
} from '@/app/actions/oneVsOneActions';

interface OneVsOneArenaViewProps {
  cards: OneVsOneCard[];
  initialActiveMatch: OneVsOneMatchDetail | null;
  historyMatches: OneVsOneMatchDetail[];
  historyError?: string | null;
  stats: OneVsOneArenaStats;
  isEligible: boolean;
  currentUserId: string;
  userAvailableBalanceInr: number;
  userDisplayName?: string;
  initialAvailableMatches?: AvailableWaitingMatch[];
}

export default function OneVsOneArenaView({
  cards,
  initialActiveMatch,
  historyMatches,
  historyError = null,
  stats,
  isEligible,
  currentUserId,
  userAvailableBalanceInr,
  userDisplayName = 'Player',
  initialAvailableMatches = [],
}: OneVsOneArenaViewProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const activeMatchQueryKey = useMemo(
    () => queryKeys.oneVsOne.activeMatch(currentUserId),
    [currentUserId]
  );

  const [arenaModeTab, setArenaModeTab] = useState<'1v1' | 'super4' | 'super8' | 'history'>('1v1');
  const [availableMatches, setAvailableMatches] = useState<AvailableWaitingMatch[]>(initialAvailableMatches);
  const [liveHistory, setLiveHistory] = useState<OneVsOneMatchDetail[]>(historyMatches);
  const [liveHistoryError, setLiveHistoryError] = useState<string | null>(historyError);
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);
  const [isCancellingFromLobby, setIsCancellingFromLobby] = useState(false);
  const [roomSyncStatus, setRoomSyncStatus] = useState<'waiting' | 'received' | 'updated'>(() =>
    initialActiveMatch?.room_id ? 'received' : 'waiting'
  );
  const lastRoomSnapshotRef = useRef<{
    matchId: string | null;
    roomId: string | null;
    roomPassword: string | null;
  }>({
    matchId: initialActiveMatch?.id ?? null,
    roomId: initialActiveMatch?.room_id ?? null,
    roomPassword: initialActiveMatch?.room_password ?? null,
  });

  const {
    data: activeMatch = initialActiveMatch,
    isFetching: isQueryFetchingMatch,
    refetch: refetchActiveMatchQuery,
  } = useQuery<OneVsOneMatchDetail | null>({
    queryKey: activeMatchQueryKey,
    queryFn: async () => {
      const res = await getActiveMatchAction();
      if (!res.success) {
        throw new Error(res.error || 'Failed to sync active 1v1 match');
      }
      return res.data ?? null;
    },
    initialData: initialActiveMatch,
    staleTime: 10 * 1000,
    gcTime: 10 * 60 * 1000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: true,
  });

  const activeMatchRef = useRef<OneVsOneMatchDetail | null>(activeMatch);
  useEffect(() => {
    activeMatchRef.current = activeMatch;
  }, [activeMatch]);

  // UI state
  const [localEligible, setLocalEligible] = useState(isEligible);
  const eligible = isEligible || localEligible;
  const [showEligibilityModal, setShowEligibilityModal] = useState(false);
  const [pendingJoinAction, setPendingJoinAction] = useState<
    | { type: 'direct'; matchCode: string; matchId: string }
    | { type: 'modal'; code: string }
    | null
  >(null);
  const [browsingLobby, setBrowsingLobby] = useState(false);
  const [dismissNotificationBanner, setDismissNotificationBanner] = useState(false);
  const [showJoinModal, setShowJoinModal] = useState(false);
  const [joinModalCode, setJoinModalCode] = useState('');
  const [shareMatchTarget, setShareMatchTarget] = useState<OneVsOneMatchDetail | null>(null);
  const [joiningMatchId, setJoiningMatchId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const clearJoinCodeParams = useCallback(() => {
    const hasJoin = searchParams?.has('joinMatch') || searchParams?.has('matchCode');
    if (!hasJoin) return;
    const params = new URLSearchParams(searchParams.toString());
    params.delete('joinMatch');
    params.delete('matchCode');
    const qs = params.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  }, [searchParams, pathname, router]);

  // Real-time member presence tracking
  useMemberPresence({
    userId: currentUserId,
    activity: activeMatch
      ? activeMatch.status === 'waiting'
        ? `1v1 Matchmaking (${activeMatch.match_code})`
        : `In 1v1 Room (${activeMatch.match_code})`
      : 'In Arena Lobby',
  });

  useEffect(() => {
    if (initialActiveMatch) {
      const cached = queryClient.getQueryData<OneVsOneMatchDetail | null>(activeMatchQueryKey);
      const cachedUpdated = cached?.updated_at ? new Date(cached.updated_at).getTime() : 0;
      const propUpdated = initialActiveMatch.updated_at
        ? new Date(initialActiveMatch.updated_at).getTime()
        : 0;
      if (!cached || cached.id !== initialActiveMatch.id || propUpdated > cachedUpdated) {
        queryClient.setQueryData(activeMatchQueryKey, initialActiveMatch);
      }
    }
  }, [initialActiveMatch, queryClient, activeMatchQueryKey]);

  useEffect(() => {
    setAvailableMatches(initialAvailableMatches);
  }, [initialAvailableMatches]);

  useEffect(() => {
    setLiveHistory(historyMatches);
  }, [historyMatches]);

  useEffect(() => {
    setLiveHistoryError(historyError);
  }, [historyError]);

  // Handle URL deep linking (e.g. ?joinMatch=1V1-XXXX-YYYY or ?matchCode=...)
  useEffect(() => {
    const code = searchParams.get('joinMatch') || searchParams.get('matchCode');
    if (code && !activeMatch) {
      if (!eligible) {
        setPendingJoinAction({ type: 'modal', code });
        setShowEligibilityModal(true);
      } else {
        setJoinModalCode(code);
        setShowJoinModal(true);
      }
    }
  }, [searchParams, activeMatch, eligible]);

  // Check persisted notification banner state
  useEffect(() => {
    if (typeof window !== 'undefined') {
      const dismissed = localStorage.getItem('efootball_dismissed_match_bell');
      if (dismissed === 'true') {
        setDismissNotificationBanner(true);
      }
    }
  }, []);

  const handleDismissBanner = () => {
    setDismissNotificationBanner(true);
    if (typeof window !== 'undefined') {
      localStorage.setItem('efootball_dismissed_match_bell', 'true');
    }
  };

  const reconcileRoomSyncStatus = useCallback((nextMatch: OneVsOneMatchDetail | null) => {
    if (!nextMatch || !nextMatch.room_id) {
      lastRoomSnapshotRef.current = {
        matchId: nextMatch?.id ?? null,
        roomId: null,
        roomPassword: null,
      };
      setRoomSyncStatus('waiting');
      return;
    }

    const prev = lastRoomSnapshotRef.current;
    const nextPass = nextMatch.room_password ?? '';
    const prevPass = prev.roomPassword ?? '';

    if (prev.matchId !== nextMatch.id) {
      setRoomSyncStatus('received');
    } else if (!prev.roomId) {
      setRoomSyncStatus('received');
    } else if (prev.roomId !== nextMatch.room_id || prevPass !== nextPass) {
      setRoomSyncStatus('updated');
    }

    lastRoomSnapshotRef.current = {
      matchId: nextMatch.id,
      roomId: nextMatch.room_id,
      roomPassword: nextMatch.room_password ?? '',
    };
  }, []);

  const refreshAvailableMatches = useCallback(async () => {
    try {
      const res = await getAvailableWaitingMatchesAction();
      if (res.success && res.data) {
        setAvailableMatches(res.data);
      }
    } catch (err) {
      console.warn('[OneVsOneArenaView] Error refreshing available matches:', err);
    }
  }, []);

  const refreshHistory = useCallback(async () => {
    setIsLoadingHistory(true);
    try {
      const res = await getUserMatchHistoryAction();
      if (res.success && res.data) {
        setLiveHistory(res.data);
        setLiveHistoryError(null);
      } else if (!res.success && res.error) {
        setLiveHistoryError(res.error);
      }
    } catch (err: any) {
      console.warn('[OneVsOneArenaView] Error refreshing match history:', err);
      setLiveHistoryError(err?.message || 'Failed to load match history.');
    } finally {
      setIsLoadingHistory(false);
    }
  }, []);

  // Synchronize active match data with TanStack Query deduplication (zero dropped updates)
  const syncActiveMatch = useCallback(async () => {
    try {
      const previousMatch = activeMatchRef.current;
      const result = await refetchActiveMatchQuery();
      if (result.status !== 'success') return;

      const fresh = result.data ?? null;
      if (!fresh) {
        if (previousMatch) {
          setBrowsingLobby(false);
          void refreshAvailableMatches();
          void refreshHistory();
          router.refresh();
        }
        reconcileRoomSyncStatus(null);
        return;
      }

      if (
        previousMatch &&
        previousMatch.id === fresh.id &&
        new Date(fresh.updated_at || 0).getTime() < new Date(previousMatch.updated_at || 0).getTime()
      ) {
        queryClient.setQueryData(activeMatchQueryKey, previousMatch);
        return;
      }

      reconcileRoomSyncStatus(fresh);
    } catch (err) {
      console.warn('[OneVsOneArenaView] Error syncing active match:', err);
    }
  }, [
    refetchActiveMatchQuery,
    queryClient,
    activeMatchQueryKey,
    refreshAvailableMatches,
    refreshHistory,
    router,
    reconcileRoomSyncStatus,
  ]);

  // Apply immediate Postgres Realtime changes (including Room ID & Password) to TanStack Query cache
  const handleRealtimeMatchRow = useCallback(
    (newRow: Record<string, any>) => {
      if (!newRow || !newRow.id) return;
      const terminalStatuses = ['completed', 'cancelled', 'expired', 'void'];
      if (terminalStatuses.includes(newRow.status)) {
        return;
      }

      let updatedSnapshot: OneVsOneMatchDetail | null = null;
      queryClient.setQueryData<OneVsOneMatchDetail | null>(activeMatchQueryKey, (prev) => {
        if (!prev || prev.id !== newRow.id) return prev;
        updatedSnapshot = {
          ...prev,
          room_id: newRow.room_id !== undefined ? newRow.room_id : prev.room_id,
          room_password:
            newRow.room_password !== undefined ? newRow.room_password : prev.room_password,
          room_submitted_by:
            newRow.room_submitted_by !== undefined
              ? newRow.room_submitted_by
              : prev.room_submitted_by,
          room_submitted_at:
            newRow.room_submitted_at !== undefined
              ? newRow.room_submitted_at
              : prev.room_submitted_at,
          status: newRow.status ?? prev.status,
          version: newRow.version ?? prev.version,
          paused_at: newRow.paused_at !== undefined ? newRow.paused_at : prev.paused_at,
          pause_reason: newRow.pause_reason !== undefined ? newRow.pause_reason : prev.pause_reason,
          updated_at: newRow.updated_at ?? prev.updated_at,
        };
        return updatedSnapshot;
      });

      if (updatedSnapshot) {
        reconcileRoomSyncStatus(updatedSnapshot);
      }
    },
    [queryClient, activeMatchQueryKey, reconcileRoomSyncStatus]
  );

  // Ensure active queue & open matches reconcile on mount even if router cache was stale
  useEffect(() => {
    const timer = setTimeout(() => {
      void syncActiveMatch();
      void refreshAvailableMatches();
    }, 0);
    return () => clearTimeout(timer);
  }, [syncActiveMatch, refreshAvailableMatches]);

  // Subscribe to Realtime updates on active match with automatic backoff reconnection
  const {
    connectionState: realtimeConnectionState,
    isRefreshing: isRealtimeRefreshing,
    refreshNow: refreshMatchNow,
  } = useRealtimeOneVsOneMatch({
    matchId: activeMatch?.id,
    userId: currentUserId,
    onUpdate: syncActiveMatch,
    onMatchRowUpdate: handleRealtimeMatchRow,
  });

  // User-scoped Realtime listener: reconciles Active Match & Match History whenever
  // any participation record or settlement changes (e.g. completed by opponent or admin)
  useEffect(() => {
    if (!currentUserId) return;
    const supabase = createClient();
    let isMounted = true;

    const channel = supabase
      .channel(`1v1:user:${currentUserId}:sync`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'one_vs_one_match_players',
          filter: `user_id=eq.${currentUserId}`,
        },
        () => {
          if (!isMounted) return;
          void syncActiveMatch();
          void refreshHistory();
        }
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'one_vs_one_settlements',
          filter: `winner_id=eq.${currentUserId}`,
        },
        () => {
          if (!isMounted) return;
          void refreshHistory();
        }
      )
      .subscribe();

    return () => {
      isMounted = false;
      supabase.removeChannel(channel);
    };
  }, [currentUserId, syncActiveMatch, refreshHistory]);

  // Realtime subscription for available open challenges in the lobby
  // Eliminates 12s polling while ensuring instantaneous discovery of new waiting matches
  useEffect(() => {
    if (activeMatch || arenaModeTab !== '1v1') return;

    const supabase = createClient();
    const channelTopic = '1v1:lobby:available_matches';
    let isMounted = true;

    const channel = supabase
      .channel(channelTopic)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'one_vs_one_matches',
        },
        async (payload: any) => {
          if (!isMounted) return;
          const status = payload.new?.status || payload.old?.status;
          if (status === 'waiting' || status === 'matched' || status === 'cancelled' || status === 'expired') {
            const res = await getAvailableWaitingMatchesAction();
            if (isMounted && res.success && res.data) {
              setAvailableMatches(res.data);
            }
          }
        }
      )
      .subscribe();

    return () => {
      isMounted = false;
      supabase.removeChannel(channel);
    };
  }, [activeMatch, arenaModeTab]);

  const handleMatchInitiated = async (data: {
    matchId: string;
    matchCode?: string;
    status?: string;
    cardId: string;
  }) => {
    const card = cards.find((c) => c.id === data.cardId);
    setBrowsingLobby(false);

    if (data.status === 'waiting') {
      const optimisticWaitingMatch: OneVsOneMatchDetail = {
        id: data.matchId,
        match_code: data.matchCode || '1V1-MATCH',
        card_id: data.cardId,
        status: 'waiting',
        match_mode: card && card.entry_amount > 0 ? 'real' : 'free',
        created_by: currentUserId,
        expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        room_id: null,
        room_password: null,
        room_submitted_by: null,
        room_submitted_at: null,
        matched_at: null,
        started_at: null,
        completed_at: null,
        cancelled_at: null,
        card: card || null,
        players: [
          {
            id: `temp-${currentUserId}`,
            match_id: data.matchId,
            user_id: currentUserId,
            player_position: 1,
            ready_status: 'pending',
            is_active: true,
            joined_at: new Date().toISOString(),
            ready_at: null,
            room_viewed_at: null,
            profile: {
              display_name: userDisplayName,
              avatar_url: null,
              efootball_id: null,
            },
          },
        ],
        opponent: null,
        userPosition: 1,
        result: null,
      };
      queryClient.setQueryData(activeMatchQueryKey, optimisticWaitingMatch);
      reconcileRoomSyncStatus(optimisticWaitingMatch);
    }

    // Always hydrate authoritative server state (crucial when status === 'matched' for Player 2!)
    // and refresh server props (wallet balance, active card counts).
    await Promise.all([syncActiveMatch(), refreshAvailableMatches()]);
    router.refresh();
  };

  const handleQueueCancelled = async () => {
    queryClient.setQueryData(activeMatchQueryKey, null);
    reconcileRoomSyncStatus(null);
    setBrowsingLobby(false);
    await Promise.all([refreshAvailableMatches(), refreshHistory()]);
    router.refresh();
  };

  const handleCancelActiveQueueFromLobby = async () => {
    if (!activeMatch || activeMatch.status !== 'waiting') return;
    setIsCancellingFromLobby(true);
    setActionError(null);
    const res = await cancelWaitingMatchAction(activeMatch.id);
    setIsCancellingFromLobby(false);
    if (!res.success) {
      setActionError(res.error || 'Failed to cancel active matchmaking.');
      return;
    }
    await handleQueueCancelled();
  };

  const executeDirectJoin = async (matchCode: string, matchId: string) => {
    setJoiningMatchId(matchId);
    setActionError(null);

    const res = await joinWaitingMatchByCodeAction(matchCode);
    setJoiningMatchId(null);

    if (!res.success) {
      const msg = res.error || 'Failed to join match.';
      setActionError(msg);
      if (msg.toLowerCase().includes('already have an active')) {
        await syncActiveMatch();
      }
      return;
    }

    setBrowsingLobby(false);
    await Promise.all([syncActiveMatch(), refreshAvailableMatches()]);
    router.refresh();
  };

  const handleDirectJoin = async (matchCode: string, matchId: string) => {
    if (!eligible) {
      setPendingJoinAction({ type: 'direct', matchCode, matchId });
      setShowEligibilityModal(true);
      return;
    }
    await executeDirectJoin(matchCode, matchId);
  };

  const handleOpenEnterCode = () => {
    if (!eligible) {
      setPendingJoinAction({ type: 'modal', code: '' });
      setShowEligibilityModal(true);
      return;
    }
    setJoinModalCode('');
    setShowJoinModal(true);
  };

  const handleEligibilityConfirmed = () => {
    setLocalEligible(true);
    setShowEligibilityModal(false);
    const pending = pendingJoinAction;
    setPendingJoinAction(null);
    if (!pending) return;
    if (pending.type === 'direct') {
      executeDirectJoin(pending.matchCode, pending.matchId);
    } else if (pending.type === 'modal') {
      setJoinModalCode(pending.code);
      setShowJoinModal(true);
    }
  };

  const scrollToLeaderboard = () => {
    const el = document.getElementById('leaderboard');
    if (el) {
      el.scrollIntoView({ behavior: 'smooth' });
    }
  };

  const scrollToCreateMatch = () => {
    const el = document.getElementById('challenge-tiers');
    if (el) {
      el.scrollIntoView({ behavior: 'smooth' });
    }
  };

  const ownWaitingMatch = activeMatch?.status === 'waiting' ? activeMatch : null;
  const totalAvailableCount = availableMatches.length + (ownWaitingMatch ? 1 : 0);

  return (
    <div className="space-y-6 sm:space-y-8 min-w-0 max-w-full">
      {/* 1. Header Bar: User Greeting, Online Count, Wallet & Leaderboard Button */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 sm:p-5 rounded-2xl bg-gradient-to-r from-[#07074A] to-[#0A0A70] border border-white/15 shadow-xl text-white min-w-0">
        <div className="flex items-center gap-3 min-w-0">
          <div className="h-11 w-11 rounded-full bg-[#1E1EF5] border-2 border-[#FFFF00] flex items-center justify-center font-black text-sm text-[#FFFF00] shadow-md shadow-blue-600/30 shrink-0">
            {userDisplayName[0]?.toUpperCase() || 'P'}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-base sm:text-lg font-black font-display tracking-wide uppercase text-white truncate max-w-[180px] sm:max-w-[260px]">
                {userDisplayName}
              </span>
              <div
                className="flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-[10px] font-bold text-[#00E676] shrink-0"
                title="Connected to Live Arena"
              >
                <span className="relative flex h-1.5 w-1.5">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#00E676] opacity-75" />
                  <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-[#00E676]" />
                </span>
                <span>Online</span>
              </div>
            </div>
            <p className="text-xs text-white/60 truncate">eFootball Head-to-Head Arena</p>
          </div>
        </div>

        {/* Right Area: Wallet & Leaderboard Action */}
        <div className="flex items-center gap-2 sm:gap-3 flex-wrap w-full sm:w-auto">
          {/* Wallet Balance Display */}
          <Link
            href="/dashboard/wallet"
            className="flex items-center gap-2 px-3 sm:px-3.5 py-2 rounded-xl bg-[#08088F] hover:bg-[#1010C5] border border-[#00E676]/40 text-white transition-all group shadow-inner shrink-0"
          >
            <div className="h-6 w-6 rounded-full bg-[#00E676]/15 flex items-center justify-center text-[#00E676] shrink-0">
              <Wallet className="h-3.5 w-3.5" />
            </div>
            <div className="text-left">
              <span className="text-[9px] uppercase font-bold text-white/50 block leading-tight">Wallet</span>
              <span className="text-xs sm:text-sm font-black font-display text-[#00E676] leading-none">
                ₹{userAvailableBalanceInr.toFixed(2)}
              </span>
            </div>
            <span className="ml-1 text-[10px] font-black text-[#FFFF00] bg-[#FFFF00]/10 px-1.5 py-0.5 rounded uppercase">
              + Add
            </span>
          </Link>

          {/* History Tab Shortcut */}
          <Button
            onClick={() => setArenaModeTab('history')}
            variant="outline"
            className="rounded-xl border-white/20 text-white hover:bg-white/10 text-xs font-black uppercase tracking-wider h-10 px-3 sm:px-3.5 gap-1.5 cursor-pointer"
          >
            <History className="h-3.5 w-3.5 text-[#00E676]" />
            <span>History</span>
          </Button>

          {/* Leaderboard Jump Button */}
          <Button
            onClick={scrollToLeaderboard}
            variant="outline"
            className="rounded-xl border-white/20 text-white hover:bg-white/10 text-xs font-black uppercase tracking-wider h-10 px-3 sm:px-3.5 gap-1.5 cursor-pointer"
          >
            <Trophy className="h-3.5 w-3.5 text-[#FFFF00]" />
            <span>Leaderboard</span>
          </Button>

          {/* Join with Code Button */}
          <Button
            onClick={handleOpenEnterCode}
            variant="outline"
            className="rounded-xl border-[#FFFF00]/40 text-[#FFFF00] hover:bg-[#FFFF00]/10 text-xs font-black uppercase tracking-wider h-10 px-3 sm:px-3.5 gap-1.5 cursor-pointer"
          >
            <KeyRound className="h-3.5 w-3.5" />
            <span>Enter Code</span>
          </Button>
        </div>
      </div>

      {/* 2. Notification Bell Banner (Dismissible) */}
      {!dismissNotificationBanner && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 sm:p-4 rounded-2xl bg-[#1010C5] border border-[#FFFF00]/30 text-white shadow-lg animate-in fade-in duration-300">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="h-8 w-8 rounded-full bg-[#FFFF00] text-[#08088F] flex items-center justify-center shrink-0 shadow-md">
              <Bell className="h-4 w-4 fill-current" />
            </div>
            <span className="text-xs sm:text-sm font-bold text-white leading-snug">
              Tap the bell to get notified the instant a new match opens
            </span>
          </div>
          <Button
            onClick={handleDismissBanner}
            size="sm"
            className="rounded-full bg-[#FFFF00] hover:bg-yellow-300 text-[#08088F] text-xs font-black uppercase tracking-wider px-4 h-8 shrink-0 cursor-pointer shadow-md self-end sm:self-auto"
          >
            Got it
          </Button>
        </div>
      )}

      {/* 4. Game Modes Segmented Navigation Bar (1V1, Super 4, Super 8) */}
      <div
        data-swipe-ignore="true"
        className="no-swipe flex items-center gap-2 p-1.5 bg-[#05053B] border border-white/15 rounded-2xl w-fit max-w-full overflow-x-auto no-scrollbar shadow-inner"
      >
        {/* TAB 1: 1V1 */}
        <button
          onClick={() => setArenaModeTab('1v1')}
          className={`flex items-center gap-2 px-4 sm:px-5 py-2.5 rounded-xl text-xs sm:text-sm font-black uppercase tracking-wider transition-all duration-200 cursor-pointer shrink-0 ${
            arenaModeTab === '1v1'
              ? 'bg-[#FFFF00] text-[#08088F] shadow-md shadow-yellow-500/25 scale-[1.02]'
              : 'text-white/70 hover:text-white hover:bg-white/5'
          }`}
        >
          <Swords className="h-4 w-4" />
          <span>1V1</span>
          <span
            className={`ml-1 px-2 py-0.5 rounded-full text-[10px] font-black ${
              arenaModeTab === '1v1'
                ? 'bg-[#08088F] text-[#FFFF00]'
                : 'bg-[#FF168B] text-white shadow-sm'
            }`}
            title={`${availableMatches.length + (activeMatch?.status === 'waiting' ? 1 : 0)} Available Matches`}
          >
            {availableMatches.length + (activeMatch?.status === 'waiting' ? 1 : 0)}
          </span>
        </button>

        {/* TAB 2: SUPER 4 */}
        <button
          onClick={() => setArenaModeTab('super4')}
          className={`flex items-center gap-2 px-4 sm:px-5 py-2.5 rounded-xl text-xs sm:text-sm font-black uppercase tracking-wider transition-all duration-200 cursor-pointer shrink-0 ${
            arenaModeTab === 'super4'
              ? 'bg-[#FFFF00] text-[#08088F] shadow-md shadow-yellow-500/25 scale-[1.02]'
              : 'text-white/70 hover:text-white hover:bg-white/5'
          }`}
        >
          <Users className="h-4 w-4" />
          <span>Super 4</span>
        </button>

        {/* TAB 3: SUPER 8 */}
        <button
          onClick={() => setArenaModeTab('super8')}
          className={`flex items-center gap-2 px-4 sm:px-5 py-2.5 rounded-xl text-xs sm:text-sm font-black uppercase tracking-wider transition-all duration-200 cursor-pointer shrink-0 ${
            arenaModeTab === 'super8'
              ? 'bg-[#FFFF00] text-[#08088F] shadow-md shadow-yellow-500/25 scale-[1.02]'
              : 'text-white/70 hover:text-white hover:bg-white/5'
          }`}
        >
          <Trophy className="h-4 w-4" />
          <span>Super 8</span>
        </button>

        {/* TAB 4: MATCH HISTORY */}
        <button
          onClick={() => setArenaModeTab('history')}
          className={`flex items-center gap-2 px-4 sm:px-5 py-2.5 rounded-xl text-xs sm:text-sm font-black uppercase tracking-wider transition-all duration-200 cursor-pointer shrink-0 ${
            arenaModeTab === 'history'
              ? 'bg-[#FFFF00] text-[#08088F] shadow-md shadow-yellow-500/25 scale-[1.02]'
              : 'text-white/70 hover:text-white hover:bg-white/5'
          }`}
        >
          <History className="h-4 w-4" />
          <span>History</span>
          {liveHistory.length > 0 && (
            <span
              className={`ml-1 px-2 py-0.5 rounded-full text-[10px] font-black ${
                arenaModeTab === 'history'
                  ? 'bg-[#08088F] text-[#FFFF00]'
                  : 'bg-white/15 text-white'
              }`}
            >
              {liveHistory.length}
            </span>
          )}
        </button>
      </div>

      {/* Action Error Message */}
      {actionError && (
        <div className="p-3.5 rounded-2xl bg-red-950/60 border border-red-500/40 text-xs text-red-300 font-bold flex items-center justify-between gap-3">
          <span>{actionError}</span>
          <button onClick={() => setActionError(null)} className="text-white/60 hover:text-white">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* 5. TAB 1: 1V1 ARENA CONTENT */}
      {arenaModeTab === '1v1' && (
        <div className="space-y-8">
          {activeMatch && browsingLobby && (
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-2xl bg-amber-500/15 border border-amber-400/40 text-white">
              <div className="flex items-center gap-3 min-w-0">
                <AlertTriangle className="h-5 w-5 text-amber-300 shrink-0" />
                <div className="min-w-0">
                  <p className="text-xs sm:text-sm font-black uppercase tracking-wider text-white">
                    {activeMatch.status === 'waiting'
                      ? `Matchmaking Queue Active (${activeMatch.match_code})`
                      : activeMatch.status === 'disputed'
                      ? `Active Match Dispute Under Review (${activeMatch.match_code})`
                      : `Active 1v1 Match in Progress (${activeMatch.match_code})`}
                  </p>
                  <p className="text-[11px] text-white/75">
                    {activeMatch.status === 'waiting'
                      ? `Searching for an opponent in ${activeMatch.card?.name || '1v1 Arena'}. Cancel your queue to enter a different tier.`
                      : activeMatch.status === 'disputed'
                      ? 'Your disputed fixture is awaiting administrative resolution. New 1v1 matches unlock once resolved.'
                      : 'Your live 1v1 room is active. Return anytime to submit Room ID or scores.'}
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <Button
                  onClick={() => setBrowsingLobby(false)}
                  className="rounded-full bg-[#FFFF00] hover:bg-yellow-300 text-[#08088F] font-black text-xs uppercase tracking-wider h-9 px-5 shrink-0 cursor-pointer"
                >
                  {activeMatch.status === 'waiting' ? 'Open Queue Room' : 'View Match Room'}
                </Button>
                {activeMatch.status === 'waiting' && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={isCancellingFromLobby}
                    onClick={handleCancelActiveQueueFromLobby}
                    className="rounded-full border-red-400/50 text-red-300 hover:bg-red-500/15 font-bold text-xs h-9 px-4 shrink-0 cursor-pointer"
                  >
                    {isCancellingFromLobby ? 'Cancelling...' : 'Cancel Queue'}
                  </Button>
                )}
              </div>
            </div>
          )}

          {activeMatch && !browsingLobby ? (
            <OneVsOneMatchRoom
              key={activeMatch.id}
              match={activeMatch}
              currentUserId={currentUserId}
              userDisplayName={userDisplayName}
              connectionState={realtimeConnectionState}
              isRefreshing={isRealtimeRefreshing || isQueryFetchingMatch}
              roomSyncStatus={roomSyncStatus}
              onRefreshRequested={() => void refreshMatchNow()}
              onQueueCancelled={handleQueueCancelled}
              onBrowseLobby={() => setBrowsingLobby(true)}
            />
          ) : (
            <>
              {/* Available Matches Section */}
              <div className="space-y-4">
                {totalAvailableCount > 0 ? (
                  <>
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-white/15 pb-3">
                      <div className="min-w-0">
                        <h3 className="text-lg sm:text-xl font-black font-display uppercase tracking-wider text-white flex items-center gap-2">
                          <Swords className="h-5 w-5 text-[#FF168B] shrink-0" />
                          <span>Available Matches ({totalAvailableCount})</span>
                        </h3>
                        <p className="text-xs text-white/60">
                          Open challenges waiting for opponents. Join instantly with one tap.
                        </p>
                      </div>

                      {!activeMatch && (
                        <Button
                          onClick={scrollToCreateMatch}
                          className="rounded-full bg-[#FFFF00] hover:bg-yellow-300 text-[#08088F] font-black text-xs uppercase tracking-wider h-10 px-5 gap-1.5 cursor-pointer shadow-lg shadow-yellow-500/20 self-start sm:self-auto shrink-0"
                        >
                          <Plus className="h-4 w-4" />
                          <span>Create Match</span>
                        </Button>
                      )}
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3.5">
                      {ownWaitingMatch && (
                        <Card
                          key={`own-${ownWaitingMatch.id}`}
                          className="rounded-2xl bg-gradient-to-b from-[#1E1EF5]/40 to-[#080860] border-2 border-[#FFFF00]/60 p-4 sm:p-5 text-white shadow-xl flex flex-col justify-between gap-4 transition-all min-w-0"
                        >
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <span className="text-[10px] font-black uppercase text-[#08088F] bg-[#FFFF00] px-2.5 py-0.5 rounded-full">
                              Your Queue • {ownWaitingMatch.card?.name || '1v1'}
                            </span>
                            <span className="text-xs font-mono text-[#FFFF00] truncate">
                              {ownWaitingMatch.match_code}
                            </span>
                          </div>

                          <div className="space-y-1">
                            <div className="flex items-center gap-2">
                              <span className="relative flex h-2.5 w-2.5 shrink-0">
                                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#00E676] opacity-75" />
                                <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-[#00E676]" />
                              </span>
                              <span className="text-sm font-bold text-white truncate">
                                Waiting for Opponent...
                              </span>
                            </div>
                            <div className="flex items-center gap-3 text-xs pt-1">
                              <span className="text-white/60">
                                Entry: <strong className="text-white">₹{ownWaitingMatch.card?.entry_amount || 0}</strong>
                              </span>
                              <span className="text-white/60">
                                Payout:{' '}
                                <strong className="text-[#00E676] font-display font-black">
                                  ₹{ownWaitingMatch.card?.advertised_payout || 0}
                                </strong>
                              </span>
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-white/10">
                            <Button
                              onClick={() => setBrowsingLobby(false)}
                              className="flex-1 rounded-xl bg-[#FFFF00] hover:bg-yellow-300 text-[#08088F] font-black text-xs uppercase tracking-wider h-9 cursor-pointer transition-all shadow-md"
                            >
                              Open Room
                            </Button>
                            <Button
                              onClick={() => setShareMatchTarget(ownWaitingMatch)}
                              variant="outline"
                              size="sm"
                              className="rounded-xl border-white/20 text-white hover:bg-white/10 h-9 px-2.5 cursor-pointer"
                              title="Share match link"
                            >
                              <Share2 className="h-3.5 w-3.5 text-[#FFFF00]" />
                            </Button>
                            <Button
                              onClick={handleCancelActiveQueueFromLobby}
                              disabled={isCancellingFromLobby}
                              variant="outline"
                              size="sm"
                              className="rounded-xl border-red-400/40 text-red-300 hover:bg-red-500/15 h-9 px-2.5 text-xs font-bold cursor-pointer"
                            >
                              {isCancellingFromLobby ? '...' : 'Cancel'}
                            </Button>
                          </div>
                        </Card>
                      )}

                      {availableMatches.map((am) => (
                        <Card
                          key={am.id}
                          className="rounded-2xl bg-gradient-to-b from-[#1010C5] to-[#080860] border border-white/20 hover:border-[#FFFF00]/50 p-4 sm:p-5 text-white shadow-xl flex flex-col justify-between gap-4 transition-all min-w-0"
                        >
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <span className="text-[10px] font-black uppercase text-[#FF168B] bg-[#FF168B]/15 border border-[#FF168B]/35 px-2.5 py-0.5 rounded-full">
                              {am.card?.name || '1v1'}
                            </span>
                            <span className="text-xs font-mono text-white/50 truncate">{am.match_code}</span>
                          </div>

                          <div className="space-y-1">
                            <div className="flex items-center gap-2">
                              <div className="h-7 w-7 rounded-full bg-[#08088F] border border-white/20 flex items-center justify-center font-bold text-xs text-[#FFFF00]">
                                {am.creator_profile?.display_name?.[0]?.toUpperCase() || 'P'}
                              </div>
                              <span className="text-sm font-bold text-white truncate">
                                {am.creator_profile?.display_name || 'Verified Rival'}
                              </span>
                            </div>
                            <div className="flex items-center gap-3 text-xs pt-1">
                              <span className="text-white/60">
                                Entry: <strong className="text-white">₹{am.card?.entry_amount || 0}</strong>
                              </span>
                              <span className="text-white/60">
                                Payout:{' '}
                                <strong className="text-[#00E676] font-display font-black">
                                  ₹{am.card?.advertised_payout || 0}
                                </strong>
                              </span>
                            </div>
                          </div>

                          <div className="flex items-center gap-2 pt-1 border-t border-white/10">
                            <Button
                              onClick={() => handleDirectJoin(am.match_code, am.id)}
                              disabled={joiningMatchId === am.id}
                              className="flex-1 rounded-xl bg-[#FFFF00] hover:bg-yellow-300 text-[#08088F] font-black text-xs uppercase tracking-wider h-9 cursor-pointer transition-all shadow-md"
                            >
                              <span>{joiningMatchId === am.id ? 'Joining...' : 'Join Match'}</span>
                            </Button>
                            <Button
                              onClick={() => {
                                // Share this match info
                                const dummyMatch: any = {
                                  id: am.id,
                                  match_code: am.match_code,
                                  card: am.card,
                                };
                                setShareMatchTarget(dummyMatch);
                              }}
                              variant="outline"
                              size="sm"
                              className="rounded-xl border-white/20 text-white hover:bg-white/10 h-9 px-2.5"
                              title="Share match link"
                            >
                              <Share2 className="h-3.5 w-3.5 text-[#FFFF00]" />
                            </Button>
                          </div>
                        </Card>
                      ))}
                    </div>
                  </>
                ) : (
                  /* Unified interactive button on 1VS 1 containing Available Matches (0) */
                  <button
                    type="button"
                    onClick={scrollToCreateMatch}
                    aria-label="Available Matches (0) - Create Match"
                    className="w-full text-left rounded-3xl border-2 border-dashed border-[#FFFF00]/40 hover:border-[#FFFF00] bg-gradient-to-b from-[#1010C5]/40 to-[#08084A]/60 hover:from-[#1010C5]/70 hover:to-[#080860] p-5 sm:p-7 space-y-4 transition-all duration-300 group cursor-pointer shadow-xl hover:shadow-[#FFFF00]/15 hover:scale-[1.008] active:scale-[0.99] select-none block focus:outline-none focus-visible:ring-2 focus-visible:ring-[#FFFF00] focus-visible:ring-offset-2 focus-visible:ring-offset-[#05053B]"
                  >
                    {/* Top inside button: Available Matches (0) Header & Description */}
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-white/15 pb-4 pointer-events-none">
                      <div>
                        <div className="flex items-center gap-2">
                          <Swords className="h-5 w-5 text-[#FF168B]" />
                          <span className="text-lg sm:text-xl font-black font-display uppercase tracking-wider text-white group-hover:text-[#FFFF00] transition-colors">
                            Available Matches (0)
                          </span>
                        </div>
                        <p className="text-xs text-white/70 mt-0.5">
                          Open challenges waiting for opponents. Join instantly with one tap.
                        </p>
                      </div>

                      <span className="inline-flex items-center gap-1.5 rounded-full bg-[#FFFF00] group-hover:bg-yellow-300 text-[#08088F] font-black text-xs uppercase tracking-wider px-4 py-2 shrink-0 shadow-md shadow-yellow-500/20 transition-all self-start sm:self-auto">
                        <Plus className="h-3.5 w-3.5" />
                        <span>Create Match</span>
                      </span>
                    </div>

                    {/* Center body inside button: Prompt and primary action */}
                    <div className="py-2 text-center space-y-3.5 pointer-events-none">
                      <div className="h-12 w-12 rounded-2xl bg-[#FFFF00]/15 border border-[#FFFF00]/30 flex items-center justify-center mx-auto text-[#FFFF00] group-hover:scale-110 group-hover:bg-[#FFFF00] group-hover:text-[#08088F] transition-all shadow-md">
                        <Swords className="h-6 w-6" />
                      </div>
                      <div className="space-y-1">
                        <h4 className="text-base sm:text-lg font-black uppercase text-white font-display group-hover:text-[#FFFF00] transition-colors">
                          No 1V1 matches waiting right now.
                        </h4>
                        <p className="text-xs text-white/70 max-w-md mx-auto leading-relaxed">
                          Create one below and share your link to challenge verified players immediately!
                        </p>
                      </div>
                      <div className="pt-1">
                        <span className="inline-flex items-center gap-2 rounded-full bg-[#FFFF00] group-hover:bg-yellow-300 text-[#08088F] font-black text-xs uppercase tracking-wider h-11 px-7 shadow-lg shadow-yellow-500/25 transition-all">
                          <Plus className="h-4 w-4" />
                          <span>Create Match</span>
                        </span>
                      </div>
                    </div>
                  </button>
                )}
              </div>

              {/* Challenge Tiers Card Grid */}
              <div id="challenge-tiers" className="pt-4">
                <OneVsOneCardGrid
                  cards={cards}
                  isEligible={eligible}
                  activeMatch={activeMatch}
                  onResumeActiveMatch={() => setBrowsingLobby(false)}
                  onActiveMatchCancelled={handleQueueCancelled}
                  onActiveMatchDetected={syncActiveMatch}
                  onEligibilityConfirmed={() => setLocalEligible(true)}
                  onMatchInitiated={handleMatchInitiated}
                />
              </div>
          </>
        )}

          {/* Always-accessible Match History Section inside 1v1 view */}
          <div className="pt-6 border-t border-white/15">
            <OneVsOneHistorySection
              historyMatches={liveHistory}
              currentUserId={currentUserId}
              userDisplayName={userDisplayName}
              stats={stats}
              showStatsSummary={false}
              isLoading={isLoadingHistory}
              error={liveHistoryError}
              onRetry={() => void refreshHistory()}
              title="Recent 1v1 Arena Matches"
              onExploreTiers={() => {
                setBrowsingLobby(true);
                setTimeout(scrollToCreateMatch, 50);
              }}
            />
          </div>
        </div>
      )}

      {/* 6. TAB 2: SUPER 4 CONTENT */}
      {arenaModeTab === 'super4' && (
        <div className="space-y-6">
          <div className="border-b border-white/15 pb-3">
            <h3 className="text-lg sm:text-xl font-black font-display uppercase tracking-wider text-white">
              Available rooms
            </h3>
            <p className="text-xs text-white/60">
              No Super 4 rooms open right now. New rooms are published by admin, check back soon.
            </p>
          </div>

          <div className="rounded-3xl border border-dashed border-white/20 bg-white/5 p-8 text-center space-y-4 max-w-xl mx-auto">
            <div className="h-14 w-14 rounded-2xl bg-[#1E1EF5]/20 border border-[#1E1EF5]/40 text-[#1E1EF5] flex items-center justify-center mx-auto">
              <Users className="h-7 w-7 text-[#FFFF00]" />
            </div>
            <div className="space-y-1">
              <h4 className="text-lg font-black uppercase text-white font-display">
                Super 4 Mini-Knockouts
              </h4>
              <p className="text-xs text-white/70 max-w-md mx-auto leading-relaxed">
                4-Player mini-bracket tournament. 2 Semi-Finals, 1 Grand Final. Winner takes the full pot.
                New rooms are scheduled continuously by admin.
              </p>
            </div>
            <Button
              onClick={() => alert('Notification enabled for upcoming Super 4 rooms!')}
              className="rounded-full bg-[#FFFF00] hover:bg-yellow-300 text-[#08088F] font-black text-xs uppercase tracking-wider h-10 px-6 gap-2 cursor-pointer shadow-lg shadow-yellow-500/20"
            >
              <Bell className="h-4 w-4" />
              <span>Notify Me When Rooms Open</span>
            </Button>
          </div>
        </div>
      )}

      {/* 7. TAB 3: SUPER 8 CONTENT */}
      {arenaModeTab === 'super8' && (
        <div className="space-y-6">
          <div className="border-b border-white/15 pb-3">
            <h3 className="text-lg sm:text-xl font-black font-display uppercase tracking-wider text-white">
              Available rooms
            </h3>
            <p className="text-xs text-white/60">
              No Super 8 rooms open right now. New rooms are published by admin, check back soon.
            </p>
          </div>

          <div className="rounded-3xl border border-dashed border-white/20 bg-white/5 p-8 text-center space-y-4 max-w-xl mx-auto">
            <div className="h-14 w-14 rounded-2xl bg-[#FF168B]/20 border border-[#FF168B]/40 text-[#FF168B] flex items-center justify-center mx-auto">
              <Trophy className="h-7 w-7 text-[#FF168B]" />
            </div>
            <div className="space-y-1">
              <h4 className="text-lg font-black uppercase text-white font-display">
                Super 8 Championship Rooms
              </h4>
              <p className="text-xs text-white/70 max-w-md mx-auto leading-relaxed">
                8-Player championship bracket. Quarter-Finals, Semi-Finals, and Grand Final. Payouts distributed to Top 2 finishers.
              </p>
            </div>
            <Button
              onClick={() => alert('Notification enabled for upcoming Super 8 rooms!')}
              className="rounded-full bg-[#FFFF00] hover:bg-yellow-300 text-[#08088F] font-black text-xs uppercase tracking-wider h-10 px-6 gap-2 cursor-pointer shadow-lg shadow-yellow-500/20"
            >
              <Bell className="h-4 w-4" />
              <span>Notify Me When Rooms Open</span>
            </Button>
          </div>
        </div>
      )}

      {/* 8. TAB 4: DEDICATED MATCH HISTORY CONTENT */}
      {arenaModeTab === 'history' && (
        <div className="space-y-6">
          <OneVsOneHistorySection
            historyMatches={liveHistory}
            currentUserId={currentUserId}
            userDisplayName={userDisplayName}
            stats={stats}
            showStatsSummary={true}
            isLoading={isLoadingHistory}
            error={liveHistoryError}
            onRetry={() => void refreshHistory()}
            title="Complete 1v1 Match History"
            onExploreTiers={() => {
              setArenaModeTab('1v1');
              setBrowsingLobby(true);
            }}
          />
        </div>
      )}

      {/* Join Match Modal */}
      {showJoinModal && (
        <JoinMatchModal
          initialCode={joinModalCode}
          onClose={() => {
            setShowJoinModal(false);
            clearJoinCodeParams();
          }}
          onJoined={async () => {
            setShowJoinModal(false);
            setBrowsingLobby(false);
            clearJoinCodeParams();
            await syncActiveMatch();
            router.refresh();
          }}
        />
      )}

      {/* Share Match Modal (from Available Matches or Active Match) */}
      {shareMatchTarget && (
        <ShareMatchModal
          match={shareMatchTarget}
          onClose={() => setShareMatchTarget(null)}
        />
      )}

      {/* Age & Eligibility Confirmation Modal for Direct Join / Code Join */}
      <OneVsOneEligibilityModal
        isOpen={showEligibilityModal}
        onClose={() => {
          setShowEligibilityModal(false);
          setPendingJoinAction(null);
          clearJoinCodeParams();
        }}
        onConfirmed={handleEligibilityConfirmed}
      />
    </div>
  );
}
