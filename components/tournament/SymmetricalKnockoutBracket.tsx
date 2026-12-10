'use client';

import React, { useState, useMemo, useRef, useEffect, useCallback } from 'react';
import {
  Trophy,
  Medal,
  Swords,
  Edit,
  Radio,
  Users,
  CheckCircle2,
  Clock,
  Sparkles,
  ChevronLeft,
  ChevronRight,
  Eye,
  Award,
  Zap,
  Filter,
  Check,
  RotateCcw,
  Target,
  Share2,
  Image as ImageIcon,
} from 'lucide-react';
import type { BracketOverview, FullMatchData, RoundWithMatches } from '@/services/bracketService';
import type { Participant } from '@/types/database';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn, formatDate } from '@/lib/utils';
import { formatTournamentFormat } from '@/components/tournament/TournamentCard';
import { BracketImageShareModal } from '@/components/tournament/BracketImageShareModal';

interface SymmetricalKnockoutBracketProps {
  bracket: BracketOverview | null;
  isAdmin?: boolean;
  onScoreMatch?: (match: FullMatchData) => void;
  onEditSlot?: (match: FullMatchData, slot: 'participant_a' | 'participant_b') => void;
  onMatchClick?: (match: FullMatchData) => void;
}

type FilterStatus = 'all' | 'live' | 'upcoming' | 'completed' | 'current';

/**
 * Helper to compute smart placeholder for TBD slots (e.g. "WINNER OF M01")
 */
function getSmartPlaceholder(match: FullMatchData, isSlotA: boolean, roundName?: string): string {
  if (match.notes && match.notes.includes('BYE')) return 'BYE (Auto-Advance)';

  const rName = (roundName || '').toLowerCase();
  if (rName.includes('grand final') || rName === 'final') {
    return isSlotA ? 'WINNER OF SF1' : 'WINNER OF SF2';
  }
  if (rName.includes('semi')) {
    if (match.match_position === 1) {
      return isSlotA ? 'WINNER OF QF1' : 'WINNER OF QF2';
    }
    if (match.match_position === 2) {
      return isSlotA ? 'WINNER OF QF3' : 'WINNER OF QF4';
    }
  }

  const parentMatchNumber = isSlotA
    ? match.match_position * 2 - 1
    : match.match_position * 2;
  return `WINNER OF MATCH #${parentMatchNumber}`;
}

/**
 * Reusable Player Slot Component within a Match Card
 */
function PlayerSlot({
  participant,
  score,
  isWinner,
  isLoser,
  isBye,
  isCompleted,
  isLive,
  isSlotA,
  match,
  roundName,
  hoveredParticipantId,
  onHoverParticipant,
  onClickSlot,
  isAdmin,
}: {
  participant: Participant | null | undefined;
  score: number | null | undefined;
  isWinner: boolean;
  isLoser: boolean;
  isBye: boolean;
  isCompleted: boolean;
  isLive: boolean;
  isSlotA: boolean;
  match: FullMatchData;
  roundName?: string;
  hoveredParticipantId: string | null;
  onHoverParticipant: (id: string | null) => void;
  onClickSlot?: () => void;
  isAdmin?: boolean;
}) {
  const isHoveredPlayer = participant && hoveredParticipantId === participant.id;

  const getInitials = (name: string) => {
    if (!name) return 'P';
    const parts = name.trim().split(' ');
    if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
    return name.slice(0, 2).toUpperCase();
  };

  const placeholderText = getSmartPlaceholder(match, isSlotA, roundName);

  return (
    <div
      onClick={onClickSlot}
      onMouseEnter={() => participant && onHoverParticipant(participant.id)}
      onMouseLeave={() => onHoverParticipant(null)}
      className={cn(
        'group flex items-center justify-between gap-2 px-3 py-2 rounded-xl transition-all duration-200 border',
        isHoveredPlayer
          ? 'bg-blue-100/90 border-[#3434FF] ring-2 ring-[#3434FF]/40 shadow-xs'
          : isWinner
          ? 'bg-gradient-to-r from-blue-50 via-indigo-50/80 to-blue-50 border-[#3434FF]/50 shadow-xs'
          : isLoser
          ? 'bg-slate-50/60 border-transparent opacity-60'
          : participant
          ? 'bg-white border-slate-200 hover:border-[#3434FF] hover:bg-blue-50/30'
          : 'bg-slate-50/40 border-dashed border-slate-200',
        isAdmin && onClickSlot ? 'cursor-pointer' : ''
      )}
    >
      {/* Player Identity */}
      <div className="flex items-center gap-2 min-w-0 flex-1">
        {participant?.seed_number ? (
          <span className="text-[10px] font-extrabold text-[#08088F] bg-blue-100 px-1.5 py-0.5 rounded-md border border-blue-200 shrink-0">
            #{participant.seed_number}
          </span>
        ) : null}

        {/* Avatar / Initials Circle */}
        <div
          className={cn(
            'h-6 w-6 rounded-full flex items-center justify-center text-[10px] font-black shrink-0 transition-transform duration-200 group-hover:scale-110 shadow-2xs border',
            isWinner
              ? 'bg-[#3434FF] text-[#FFFF00] border-[#3434FF] ring-2 ring-blue-200'
              : participant
              ? 'bg-[#08088F] text-white border-[#08088F]'
              : 'bg-slate-200 text-slate-400 border-slate-300'
          )}
        >
          {participant ? getInitials(participant.real_name || participant.username) : '?'}
        </div>

        {/* Player Name or Smart Placeholder */}
        <div className="min-w-0 flex-1">
          <span
            title={participant ? (participant.real_name || participant.username) : placeholderText}
            className={cn(
              'text-xs font-bold block truncate tracking-tight',
              isWinner
                ? 'text-[#08088F] font-black'
                : isLoser
                ? 'text-slate-400 line-through'
                : participant
                ? 'text-[#08088F]'
                : 'text-slate-400 text-[10px] italic font-semibold'
            )}
          >
            {participant ? (participant.real_name || participant.username) : placeholderText}
          </span>
        </div>
      </div>

      {/* Score Box & Winner Tag */}
      <div className="flex items-center gap-1.5 shrink-0">
        {isWinner && (
          <Badge className="bg-[#3434FF] text-[#FFFF00] text-[9px] font-black px-1.5 py-0 border-0 uppercase shadow-xs">
            WIN
          </Badge>
        )}
        {score !== null && score !== undefined ? (
          <span
            className={cn(
              'h-7 min-w-[28px] px-1.5 rounded-lg flex items-center justify-center text-xs font-black tabular-nums border shadow-2xs transition-all gap-0.5',
              isWinner
                ? 'bg-[#08088F] text-[#FFFF00] border-[#08088F] scale-105'
                : isLive
                ? 'bg-rose-100 text-rose-700 border-rose-300 font-extrabold'
                : isCompleted
                ? 'bg-slate-100 text-slate-900 border-slate-300'
                : 'bg-slate-100 text-slate-700 border-slate-200'
            )}
          >
            <span>{score}</span>
            {match.decided_by === 'penalties' &&
              (isSlotA ? match.penalty_score_a : match.penalty_score_b) !== null &&
              (isSlotA ? match.penalty_score_a : match.penalty_score_b) !== undefined && (
                <span className={cn('text-[10px] font-mono font-bold ml-0.5', isWinner ? 'text-blue-200' : 'text-[#08088F] bg-blue-50 px-1 rounded')}>
                  ({isSlotA ? match.penalty_score_a : match.penalty_score_b})
                </span>
              )}
          </span>
        ) : (
          <span className="h-7 w-7 rounded-lg flex items-center justify-center text-xs text-slate-300 bg-slate-50 border border-slate-200 font-mono">
            -
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * Reusable Interactive Match Card
 */
function MatchCard({
  match,
  roundName,
  isFinalMatch = false,
  isAdmin = false,
  hoveredParticipantId,
  onHoverParticipant,
  onScoreMatch,
  onEditSlot,
  onMatchClick,
}: {
  match: FullMatchData;
  roundName?: string;
  isFinalMatch?: boolean;
  isAdmin?: boolean;
  hoveredParticipantId: string | null;
  onHoverParticipant: (id: string | null) => void;
  onScoreMatch?: (match: FullMatchData) => void;
  onEditSlot?: (match: FullMatchData, slot: 'participant_a' | 'participant_b') => void;
  onMatchClick?: (match: FullMatchData) => void;
}) {
  const playerA = match.participantAUser;
  const playerB = match.participantBUser;

  const isCompleted = match.status === 'completed' || match.status === 'walkover';
  const isLive = match.status === 'live';
  const isBye = match.status === 'walkover' || Boolean(match.notes?.includes('BYE'));

  const isWinnerA = isCompleted && match.winner_id === match.participant_a && Boolean(match.participant_a);
  const isWinnerB = isCompleted && match.winner_id === match.participant_b && Boolean(match.participant_b);
  const isLoserA = isCompleted && !isWinnerA && Boolean(match.participant_a);
  const isLoserB = isCompleted && !isWinnerB && Boolean(match.participant_b);

  const containsHoveredPlayer =
    hoveredParticipantId &&
    (playerA?.id === hoveredParticipantId || playerB?.id === hoveredParticipantId);

  const canEditScore = isAdmin && (Boolean(playerA && playerB) || isCompleted || isLive || match.status === 'ready');

  return (
    <Card
      className={cn(
        'relative transition-all duration-300 overflow-hidden flex flex-col justify-between group hover:-translate-y-0.5',
        containsHoveredPlayer
          ? 'ring-4 ring-[#3434FF]/50 border-[#3434FF] shadow-md scale-102 z-20'
          : hoveredParticipantId
          ? 'opacity-50 grayscale-20 scale-98'
          : isFinalMatch
          ? 'w-72 sm:w-80 border-2 border-amber-400 bg-gradient-to-b from-white via-amber-50/30 to-yellow-50/50 shadow-lg ring-4 ring-amber-400/20'
          : isLive
          ? 'w-64 border-2 border-rose-400 bg-rose-50/20 shadow-md ring-2 ring-rose-300/30'
          : isCompleted
          ? 'w-64 border-blue-200/90 bg-white hover:border-[#3434FF] shadow-xs hover:shadow-md'
          : 'w-64 border-slate-200 bg-white/95 hover:border-slate-300 shadow-2xs'
      )}
    >
      {/* Match Header */}
      <div
        className={cn(
          'px-3 py-1.5 border-b flex items-center justify-between text-[10px] font-extrabold uppercase tracking-wider',
          isFinalMatch
            ? 'bg-gradient-to-r from-amber-500 via-yellow-500 to-amber-500 text-slate-950 border-amber-300'
            : isLive
            ? 'bg-rose-600 text-white border-rose-500'
            : 'bg-[#1212B8] text-white border-white/10'
        )}
      >
        <span className="flex items-center gap-1.5 font-mono">
          {isFinalMatch ? <Trophy className="h-3 w-3 text-slate-950" /> : <Swords className="h-3 w-3 opacity-70" />}
          <span>MATCH #{match.match_position}</span>
        </span>

        <div className="flex items-center gap-1">
          {isLive && (
            <Badge className="bg-white text-rose-700 font-black text-[9px] px-1.5 py-0 border-0 gap-1 animate-pulse">
              <Radio className="h-2.5 w-2.5 text-rose-600" />
              <span>LIVE</span>
            </Badge>
          )}
          {isBye && (
            <Badge variant="outline" className="bg-amber-100 text-amber-800 border-amber-300 text-[9px] font-extrabold">
              BYE
            </Badge>
          )}
          {!isLive && !isBye && (
            <Badge
              variant={isCompleted ? 'default' : 'outline'}
              className={cn(
                'text-[9px] font-bold px-1.5 py-0 capitalize',
                isCompleted ? 'bg-[#3434FF] text-white border-0' : 'text-slate-500 border-slate-300'
              )}
            >
              {match.status}
            </Badge>
          )}
        </div>
      </div>

      {/* Slots Body */}
      <div className="p-2.5 space-y-2">
        <PlayerSlot
          participant={playerA}
          score={match.score_a}
          isWinner={isWinnerA}
          isLoser={isLoserA}
          isBye={!playerA && isBye}
          isCompleted={isCompleted}
          isLive={isLive}
          isSlotA={true}
          match={match}
          roundName={roundName}
          hoveredParticipantId={hoveredParticipantId}
          onHoverParticipant={onHoverParticipant}
          onClickSlot={isAdmin && onEditSlot ? () => onEditSlot(match, 'participant_a') : undefined}
          isAdmin={isAdmin}
        />

        <PlayerSlot
          participant={playerB}
          score={match.score_b}
          isWinner={isWinnerB}
          isLoser={isLoserB}
          isBye={!playerB && isBye}
          isCompleted={isCompleted}
          isLive={isLive}
          isSlotA={false}
          match={match}
          roundName={roundName}
          hoveredParticipantId={hoveredParticipantId}
          onHoverParticipant={onHoverParticipant}
          onClickSlot={isAdmin && onEditSlot ? () => onEditSlot(match, 'participant_b') : undefined}
          isAdmin={isAdmin}
        />
      </div>

      {/* Footer Controls */}
      <div className="px-2.5 py-1.5 bg-slate-50/80 border-t border-slate-100 flex items-center justify-between gap-1 text-[10px]">
        {match.scheduled_time ? (
          <span className="flex items-center gap-1 text-slate-500 font-medium truncate">
            <Clock className="h-3 w-3 text-slate-400" />
            <span>{formatDate(match.scheduled_time)}</span>
          </span>
        ) : (
          <span className="text-slate-400 font-mono">Knockout Stage</span>
        )}

        <div className="flex items-center gap-1">
          {isAdmin && canEditScore && onScoreMatch && (
            <Button
              size="sm"
              onClick={() => onScoreMatch(match)}
              className="h-6 px-2 text-[10px] font-extrabold bg-[#3434FF] hover:bg-blue-700 text-white gap-1 rounded-lg shadow-2xs"
            >
              <Edit className="h-3 w-3" />
              <span>Edit Score</span>
            </Button>
          )}

          {onMatchClick && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => onMatchClick(match)}
              className="h-6 px-1.5 text-[10px] font-semibold text-slate-600 hover:text-[#08088F]"
            >
              <Eye className="h-3 w-3" />
            </Button>
          )}
        </div>
      </div>
    </Card>
  );
}

/**
 * Main Symmetrical Knockout Bracket System Component
 */
/**
 * Explicitly identify Knockout Playoff rounds.
 * Strictly excludes Matchday 1..N, Group Stage, or League rounds.
 */
export function isKnockoutRoundName(name: string): boolean {
  if (!name) return false;
  const n = name.toLowerCase().trim();
  if (n.includes('matchday') || n.includes('league') || n.includes('group stage') || n.startsWith('md')) {
    return false;
  }
  return (
    n.includes('quarter') ||
    n.includes('semi') ||
    n.includes('final') ||
    n.includes('playoff') ||
    n.includes('eliminator') ||
    n.includes('round of') ||
    n.includes('bracket') ||
    n.startsWith('qf') ||
    n.startsWith('sf')
  );
}

export default function SymmetricalKnockoutBracket({
  bracket,
  isAdmin = false,
  onScoreMatch,
  onEditSlot,
  onMatchClick,
}: SymmetricalKnockoutBracketProps) {
  const [activeMobileRoundIdx, setActiveMobileRoundIdx] = useState(0);
  const [viewMode, setViewMode] = useState<'tree' | 'list'>('tree');
  const [filterStatus, setFilterStatus] = useState<FilterStatus>('all');
  const [hoveredParticipantId, setHoveredParticipantId] = useState<string | null>(null);
  const [isShareImageOpen, setIsShareImageOpen] = useState(false);

  const treeScrollRef = useRef<HTMLDivElement>(null);
  const dragStateRef = useRef<{ isDown: boolean; startX: number; scrollLeft: number; moved: boolean }>({
    isDown: false,
    startX: 0,
    scrollLeft: 0,
    moved: false,
  });
  const [isDraggingCanvas, setIsDraggingCanvas] = useState(false);
  const [scrollBounds, setScrollBounds] = useState<{ canLeft: boolean; canRight: boolean; overflows: boolean }>({
    canLeft: false,
    canRight: false,
    overflows: false,
  });

  const updateScrollBounds = useCallback(() => {
    const el = treeScrollRef.current;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    setScrollBounds({
      canLeft: el.scrollLeft > 8,
      canRight: el.scrollLeft < maxScroll - 8,
      overflows: maxScroll > 8,
    });
  }, []);

  useEffect(() => {
    if (viewMode !== 'tree') return;
    const raf = requestAnimationFrame(updateScrollBounds);
    window.addEventListener('resize', updateScrollBounds);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', updateScrollBounds);
    };
  }, [viewMode, bracket, filterStatus, updateScrollBounds]);

  const scrollTreeBy = (delta: number) => {
    const el = treeScrollRef.current;
    if (!el) return;
    el.scrollBy({ left: delta, behavior: 'smooth' });
  };

  const scrollTreeToCenter = () => {
    const el = treeScrollRef.current;
    if (!el) return;
    const targetLeft = Math.max(0, (el.scrollWidth - el.clientWidth) / 2);
    el.scrollTo({ left: targetLeft, behavior: 'smooth' });
  };

  const handleTreeMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, a, input, [role="button"]')) return;
    const el = treeScrollRef.current;
    if (!el || el.scrollWidth <= el.clientWidth + 2) return;
    dragStateRef.current = {
      isDown: true,
      startX: e.clientX,
      scrollLeft: el.scrollLeft,
      moved: false,
    };
    setIsDraggingCanvas(true);
  };

  const handleTreeMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    const el = treeScrollRef.current;
    if (!drag.isDown || !el) return;
    const dx = e.clientX - drag.startX;
    if (Math.abs(dx) > 4) drag.moved = true;
    el.scrollLeft = drag.scrollLeft - dx;
  };

  const endTreeDrag = () => {
    if (!dragStateRef.current.isDown) return;
    dragStateRef.current.isDown = false;
    setIsDraggingCanvas(false);
  };

  // Defense-in-Depth Filtering: Ensure SymmetricalKnockoutBracket ONLY operates on Knockout Playoff rounds.
  // Strictly excludes Matchday 1..N, Group Stage, and League rounds.
  const rounds = useMemo(() => {
    if (!bracket || !bracket.rounds) return [];
    return bracket.rounds
      .filter((r) => isKnockoutRoundName(r.name))
      .sort((a, b) => a.round_number - b.round_number);
  }, [bracket]);

  const maxRoundNumber = rounds.length > 0 ? Math.max(...rounds.map((r) => r.round_number)) : 0;

  // Calculate Real Completion Metrics
  const allMatches = useMemo(() => rounds.flatMap((r) => r.matches || []), [rounds]);
  const completedMatchesCount = useMemo(
    () => allMatches.filter((m) => m.status === 'completed' || m.status === 'walkover').length,
    [allMatches]
  );
  const totalMatchesCount = allMatches.length;
  const completionPercentage = Math.round((completedMatchesCount / (totalMatchesCount || 1)) * 100);

  // Active/Current Round Detection
  const currentActiveRoundNumber = useMemo(() => {
    const unresolvedRound = rounds.find(
      (r) => (r.matches || []).some((m) => m.status === 'live' || m.status === 'pending' || m.status === 'ready')
    );
    return unresolvedRound ? unresolvedRound.round_number : maxRoundNumber;
  }, [rounds, maxRoundNumber]);

  // Remaining Active Players Count
  const remainingPlayersCount = useMemo(() => {
    const currentRound = rounds.find((r) => r.round_number === currentActiveRoundNumber);
    if (!currentRound) return 2;
    const playersInRound = new Set<string>();
    (currentRound.matches || []).forEach((m) => {
      if (m.participant_a) playersInRound.add(m.participant_a);
      if (m.participant_b) playersInRound.add(m.participant_b);
    });
    return playersInRound.size || (currentRound.matches || []).length * 2;
  }, [rounds, currentActiveRoundNumber]);

  // Rounds excluding the Grand Final round
  const prelimRounds = useMemo(
    () => rounds.filter((r) => r.round_number < maxRoundNumber).sort((a, b) => a.round_number - b.round_number),
    [rounds, maxRoundNumber]
  );

  if (!bracket || rounds.length === 0 || bracket.status === 'Not Generated') {
    return (
      <Card className="border-dashed border-2 border-slate-200 bg-white p-12 text-center rounded-3xl">
        <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl bg-blue-50 text-[#08088F] mb-4 border border-blue-200 shadow-2xs">
          <Swords className="h-8 w-8" />
        </div>
        <h3 className="text-lg font-black text-[#08088F]">Knockout bracket will appear once fixtures are generated</h3>
        <p className="text-xs text-slate-500 max-w-md mx-auto mt-1">
          The playoff tree will automatically map Round of 16, Quarter-Finals, Semi-Finals, and Grand Final matches dynamically as participants qualify.
        </p>
      </Card>
    );
  }

  const { tournament } = bracket;
  const isCompleted = tournament.status === 'completed';
  const champion = tournament.championUser;
  const runnerUp = tournament.runnerUpUser;

  const grandFinalRound =
    rounds.find((r) => r.round_number === maxRoundNumber) ||
    rounds.find((r) => {
      const n = r.name.toLowerCase().trim();
      return n === 'grand final' || n === 'final' || n === 'finals';
    });
  const grandFinalMatch = grandFinalRound?.matches[0];

  // Apply Filter to Match Collections
  const filterMatch = (m: FullMatchData, roundNum: number) => {
    if (filterStatus === 'live') return m.status === 'live';
    if (filterStatus === 'upcoming') return m.status === 'pending' || m.status === 'ready';
    if (filterStatus === 'completed') return m.status === 'completed' || m.status === 'walkover';
    if (filterStatus === 'current') return roundNum === currentActiveRoundNumber;
    return true;
  };

  return (
    <div className="space-y-6">
      {/* 1. STAGE PROGRESSION JOURNEY BAR */}
      <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100">
          <div className="flex items-center gap-2">
            <Badge className="bg-[#08088F] text-[#FFFF00] font-black text-[10px] uppercase px-2.5 py-0.5">
              TOURNAMENT JOURNEY
            </Badge>
            <span className="text-xs font-black text-[#08088F]">
              {completionPercentage}% Complete ({completedMatchesCount}/{totalMatchesCount} Matches)
            </span>
          </div>

          <div className="flex items-center gap-3 text-xs text-slate-500 font-bold">
            <span className="flex items-center gap-1">
              <Users className="h-3.5 w-3.5 text-[#3434FF]" />
              <span>{remainingPlayersCount} Players Remaining</span>
            </span>
            <span className="text-slate-300">•</span>
            <span className="flex items-center gap-1 text-[#08088F]">
              <Target className="h-3.5 w-3.5 text-[#3434FF]" />
              <span>Current Stage: Round {currentActiveRoundNumber}</span>
            </span>
          </div>
        </div>

        {/* Progress Stages Bar */}
        <div
          data-swipe-ignore="true"
          className="flex items-center gap-2 overflow-x-auto no-scrollbar py-1 touch-auto overscroll-x-contain"
        >
          {rounds.map((r, idx) => {
            const isRoundComplete = r.matches.every((m) => m.status === 'completed' || m.status === 'walkover');
            const isCurrentStage = r.round_number === currentActiveRoundNumber;
            const isFinalStage = r.round_number === maxRoundNumber;

            return (
              <React.Fragment key={r.id}>
                <div
                  className={cn(
                    'flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-black shrink-0 transition-all border',
                    isFinalStage && isCompleted
                      ? 'bg-[#FFFF00] text-[#08088F] border-[#FFFF00] shadow-sm'
                      : isCurrentStage
                      ? 'bg-[#3434FF] text-white border-[#3434FF] shadow-xs ring-2 ring-blue-200'
                      : isRoundComplete
                      ? 'bg-blue-50 text-[#08088F] border-blue-200'
                      : 'bg-slate-50 text-slate-400 border-slate-200'
                  )}
                >
                  {isRoundComplete ? (
                    <CheckCircle2 className="h-3.5 w-3.5 text-[#3434FF] shrink-0" />
                  ) : isFinalStage ? (
                    <Trophy className="h-3.5 w-3.5 text-[#08088F] shrink-0" />
                  ) : null}
                  <span>{r.name.toUpperCase()}</span>
                </div>
                {idx < rounds.length - 1 && <span className="text-slate-300 font-bold shrink-0">→</span>}
              </React.Fragment>
            );
          })}
          <span className="text-slate-300 font-bold shrink-0">→</span>
          <div
            className={cn(
              'flex items-center gap-1 px-3 py-1.5 rounded-xl text-xs font-black shrink-0 border',
              isCompleted
                ? 'bg-amber-400 text-slate-950 border-amber-300 shadow-xs'
                : 'bg-slate-50 text-slate-400 border-slate-200'
            )}
          >
            <span>🏆 CHAMPION</span>
          </div>
        </div>

        {/* Dynamic Progress Indicator Line */}
        <div className="w-full bg-slate-100 rounded-full h-1.5 overflow-hidden">
          <div
            className="bg-gradient-to-r from-[#3434FF] to-[#08088F] h-full transition-all duration-500"
            style={{ width: `${completionPercentage}%` }}
          />
        </div>
      </div>

      {/* 2. HEADER TOOLBAR & FILTER CONTROLS */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white p-4 rounded-2xl border border-slate-200 shadow-xs">
        {/* Filters */}
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-xs font-extrabold text-[#08088F] flex items-center gap-1 mr-1">
            <Filter className="h-3.5 w-3.5 text-[#3434FF]" />
            <span>Filter Matches:</span>
          </span>

          {(
            [
              { key: 'all', label: 'All Matches' },
              { key: 'live', label: '🔴 Live' },
              { key: 'upcoming', label: 'Upcoming' },
              { key: 'completed', label: '✓ Completed' },
              { key: 'current', label: 'Current Round' },
            ] as const
          ).map(({ key, label }) => (
            <button
              key={key}
              onClick={() => setFilterStatus(key)}
              className={cn(
                'px-2.5 py-1 text-xs font-bold rounded-lg transition-all border',
                filterStatus === key
                  ? 'bg-[#08088F] text-[#FFFF00] border-[#08088F] shadow-2xs'
                  : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100 hover:text-[#08088F]'
              )}
            >
              {label}
            </button>
          ))}
        </div>

        {/* View Mode & Actions */}
        <div className="flex items-center gap-2 flex-wrap">
          {hoveredParticipantId && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setHoveredParticipantId(null)}
              className="h-8 text-xs font-bold gap-1 border-blue-300 text-[#08088F] bg-blue-50"
            >
              <RotateCcw className="h-3 w-3" />
              <span>Clear Path Highlight</span>
            </Button>
          )}

          <Button
            type="button"
            size="sm"
            onClick={() => setIsShareImageOpen(true)}
            className="h-8 px-3 text-xs font-black gap-1.5 rounded-xl bg-[#FFFF00] hover:bg-[#FFFF00]/90 text-[#08088F] border border-amber-300 shadow-xs"
          >
            <ImageIcon className="h-3.5 w-3.5 shrink-0" />
            <span>Share Bracket Image</span>
          </Button>

          <div className="flex items-center p-1 bg-slate-100 rounded-xl border border-slate-200">
            <button
              onClick={() => setViewMode('tree')}
              className={cn(
                'px-3 py-1 text-xs font-bold rounded-lg transition-all',
                viewMode === 'tree' ? 'bg-[#08088F] text-white shadow-2xs' : 'text-slate-500 hover:text-[#08088F]'
              )}
            >
              Playoff Tree
            </button>
            <button
              onClick={() => setViewMode('list')}
              className={cn(
                'px-3 py-1 text-xs font-bold rounded-lg transition-all',
                viewMode === 'list' ? 'bg-[#08088F] text-white shadow-2xs' : 'text-slate-500 hover:text-[#08088F]'
              )}
            >
              Round List
            </button>
          </div>
        </div>
      </div>

      {/* 3. SYMMETRICAL BRACKET CANVAS (DESKTOP & TABLET) */}
      {viewMode === 'tree' ? (
        <div
          data-swipe-ignore="true"
          className="rounded-3xl border border-white/20 bg-[#1010C5] shadow-2xl overflow-hidden"
        >
          {/* Quick Horizontal Pan Controls */}
          {scrollBounds.overflows && (
            <div className="flex items-center justify-between gap-2 px-4 sm:px-6 py-2.5 bg-[#0A0A8F]/80 border-b border-white/15 text-white flex-wrap">
              <span className="text-[11px] font-bold text-[#D9DCFF] flex items-center gap-1.5">
                <Swords className="h-3.5 w-3.5 text-[#FFFF00] shrink-0" />
                <span>Swipe or scroll horizontally to explore both bracket wings</span>
              </span>

              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label="Scroll bracket left"
                  onClick={() => scrollTreeBy(-320)}
                  disabled={!scrollBounds.canLeft}
                  className="h-7 px-2.5 text-[11px] font-black rounded-lg bg-white/10 hover:bg-white/20 text-white disabled:opacity-40 gap-1"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">Left</span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  onClick={scrollTreeToCenter}
                  className="h-7 px-2.5 text-[11px] font-black rounded-lg bg-[#FFFF00] hover:bg-[#FFFF00]/90 text-[#08088F] gap-1"
                >
                  <Trophy className="h-3 w-3" />
                  <span>Center Final</span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label="Scroll bracket right"
                  onClick={() => scrollTreeBy(320)}
                  disabled={!scrollBounds.canRight}
                  className="h-7 px-2.5 text-[11px] font-black rounded-lg bg-white/10 hover:bg-white/20 text-white disabled:opacity-40 gap-1"
                >
                  <span className="hidden sm:inline">Right</span>
                  <ChevronRight className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          )}

          <div
            ref={treeScrollRef}
            data-swipe-ignore="true"
            onScroll={updateScrollBounds}
            onMouseDown={handleTreeMouseDown}
            onMouseMove={handleTreeMouseMove}
            onMouseUp={endTreeDrag}
            onMouseLeave={endTreeDrag}
            className={cn(
              'relative w-full overflow-x-auto touch-auto overscroll-x-contain p-4 sm:p-8 select-none sm:select-auto [&::-webkit-scrollbar]:h-2 [&::-webkit-scrollbar-track]:bg-[#08088F]/60 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-[#FFFF00]/60 hover:[&::-webkit-scrollbar-thumb]:bg-[#FFFF00]',
              scrollBounds.overflows && (isDraggingCanvas ? 'cursor-grabbing' : 'cursor-grab')
            )}
          >
            <div className="flex items-center w-max mx-auto gap-8 sm:gap-12 py-4">
            {/* LEFT WING: R16 -> QF -> SF */}
            <div className="flex items-center gap-8 sm:gap-10">
              {prelimRounds.map((round) => {
                const leftMatches = round.matches
                  .filter((m) => m.match_position <= Math.ceil(round.matches.length / 2))
                  .filter((m) => filterMatch(m, round.round_number));

                return (
                  <div key={`left-round-${round.id}`} className="flex flex-col gap-6 items-center">
                    {/* Round Title */}
                    <div className="text-center py-1.5 px-4 bg-white/90 rounded-xl border border-slate-200 shadow-2xs w-full flex items-center justify-center gap-1.5">
                      <span className="text-[11px] font-black text-[#08088F] uppercase tracking-wider">
                        {round.name}
                      </span>
                      {round.round_number === currentActiveRoundNumber && (
                        <Badge className="bg-[#3434FF] text-white text-[8px] px-1 py-0 border-0">ACTIVE</Badge>
                      )}
                    </div>

                    {/* Match Cards Stack */}
                    <div className="flex flex-col gap-6 justify-around h-full min-h-[300px]">
                      {leftMatches.map((m) => (
                        <MatchCard
                          key={m.id}
                          match={m}
                          roundName={round.name}
                          isAdmin={isAdmin}
                          hoveredParticipantId={hoveredParticipantId}
                          onHoverParticipant={setHoveredParticipantId}
                          onScoreMatch={onScoreMatch}
                          onEditSlot={onEditSlot}
                          onMatchClick={onMatchClick}
                        />
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* CENTER COLUMN: CHAMPION STAGE + GRAND FINAL */}
            <div className="flex flex-col items-center gap-8 px-4 shrink-0">
              {/* CHAMPION STAGE */}
              <div className="w-72 sm:w-80 rounded-3xl border-2 border-amber-400 bg-gradient-to-b from-slate-900 via-[#0B2518] to-slate-950 p-6 text-white text-center shadow-xl relative overflow-hidden">
                <div className="absolute top-2 left-4">
                  <Sparkles className="h-4 w-4 text-amber-400/50" />
                </div>
                <div className="absolute top-2 right-4">
                  <Sparkles className="h-4 w-4 text-amber-400/50" />
                </div>

                <div className="flex flex-col items-center gap-2">
                  <div className="h-14 w-14 rounded-2xl bg-gradient-to-br from-amber-400 to-yellow-500 text-slate-950 flex items-center justify-center shadow-lg ring-4 ring-amber-400/20">
                    <Trophy className="h-8 w-8" />
                  </div>

                  <div>
                    <Badge className="bg-amber-400 text-slate-950 font-black text-[10px] uppercase tracking-widest px-2.5 py-0.5 border-0 mb-1">
                      🏆 TOURNAMENT CHAMPION
                    </Badge>
                    <h3 className="text-2xl sm:text-3xl font-black text-transparent bg-clip-text bg-gradient-to-r from-amber-200 via-yellow-300 to-amber-400 tracking-tight truncate max-w-[240px]">
                      {champion ? champion.username : 'Winner TBD'}
                    </h3>
                    {champion?.real_name && (
                      <p className="text-xs text-amber-300/80 font-semibold">{champion.real_name}</p>
                    )}
                  </div>

                  {runnerUp ? (
                    <div className="mt-2 pt-2 border-t border-amber-500/20 w-full flex items-center justify-center gap-2 text-xs text-slate-300">
                      <Medal className="h-3.5 w-3.5 text-slate-400" />
                      <span>Runner-Up: <strong className="text-white">{runnerUp.username}</strong></span>
                    </div>
                  ) : (
                    <p className="text-[10px] text-amber-300/60 uppercase font-bold tracking-wider mt-1">
                      Awaiting Grand Final Completion
                    </p>
                  )}
                </div>
              </div>

              {/* GRAND FINAL MATCH */}
              {grandFinalMatch && filterMatch(grandFinalMatch, maxRoundNumber) && (
                <div className="flex flex-col items-center gap-2">
                  <div className="text-center py-1.5 px-6 bg-gradient-to-r from-amber-500 to-yellow-500 text-slate-950 rounded-xl font-black text-xs uppercase tracking-widest shadow-md">
                    ⚡ GRAND FINAL
                  </div>

                  <MatchCard
                    match={grandFinalMatch}
                    roundName={grandFinalRound?.name}
                    isFinalMatch={true}
                    isAdmin={isAdmin}
                    hoveredParticipantId={hoveredParticipantId}
                    onHoverParticipant={setHoveredParticipantId}
                    onScoreMatch={onScoreMatch}
                    onEditSlot={onEditSlot}
                    onMatchClick={onMatchClick}
                  />
                </div>
              )}
            </div>

            {/* RIGHT WING: SF <- QF <- R16 */}
            <div className="flex items-center gap-8 sm:gap-10">
              {[...prelimRounds].reverse().map((round) => {
                const rightMatches = round.matches
                  .filter((m) => m.match_position > Math.ceil(round.matches.length / 2))
                  .filter((m) => filterMatch(m, round.round_number));

                return (
                  <div key={`right-round-${round.id}`} className="flex flex-col gap-6 items-center">
                    {/* Round Title */}
                    <div className="text-center py-1.5 px-4 bg-white/90 rounded-xl border border-slate-200 shadow-2xs w-full flex items-center justify-center gap-1.5">
                      <span className="text-[11px] font-black text-[#08088F] uppercase tracking-wider">
                        {round.name}
                      </span>
                      {round.round_number === currentActiveRoundNumber && (
                        <Badge className="bg-[#3434FF] text-white text-[8px] px-1 py-0 border-0">ACTIVE</Badge>
                      )}
                    </div>

                    {/* Match Cards Stack */}
                    <div className="flex flex-col gap-6 justify-around h-full min-h-[300px]">
                      {rightMatches.map((m) => (
                        <MatchCard
                          key={m.id}
                          match={m}
                          roundName={round.name}
                          isAdmin={isAdmin}
                          hoveredParticipantId={hoveredParticipantId}
                          onHoverParticipant={setHoveredParticipantId}
                          onScoreMatch={onScoreMatch}
                          onEditSlot={onEditSlot}
                          onMatchClick={onMatchClick}
                        />
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
          </div>
        </div>
      ) : (
        /* Round List Fallback View */
        <div className="space-y-6">
          <div className="flex items-center justify-between bg-white p-2 rounded-2xl border border-slate-200 shadow-xs">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setActiveMobileRoundIdx((prev) => Math.max(0, prev - 1))}
              disabled={activeMobileRoundIdx === 0}
              className="h-8 px-2"
            >
              <ChevronLeft className="h-4 w-4" />
            </Button>

            <span className="text-xs font-black text-[#08088F]">
              {rounds[activeMobileRoundIdx]?.name || `Round ${activeMobileRoundIdx + 1}`} ({activeMobileRoundIdx + 1}/{rounds.length})
            </span>

            <Button
              variant="ghost"
              size="sm"
              onClick={() => setActiveMobileRoundIdx((prev) => Math.min(rounds.length - 1, prev + 1))}
              disabled={activeMobileRoundIdx === rounds.length - 1}
              className="h-8 px-2"
            >
              <ChevronRight className="h-4 w-4" />
            </Button>
          </div>

          {rounds[activeMobileRoundIdx] && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {rounds[activeMobileRoundIdx].matches
                .filter((m) => filterMatch(m, rounds[activeMobileRoundIdx].round_number))
                .map((m) => (
                  <MatchCard
                    key={m.id}
                    match={m}
                    roundName={rounds[activeMobileRoundIdx].name}
                    isFinalMatch={m.round_id === grandFinalRound?.id}
                    isAdmin={isAdmin}
                    hoveredParticipantId={hoveredParticipantId}
                    onHoverParticipant={setHoveredParticipantId}
                    onScoreMatch={onScoreMatch}
                    onEditSlot={onEditSlot}
                    onMatchClick={onMatchClick}
                  />
                ))}
            </div>
          )}
        </div>
      )}

      <BracketImageShareModal
        isOpen={isShareImageOpen}
        onClose={() => setIsShareImageOpen(false)}
        bracket={bracket}
      />
    </div>
  );
}
