'use client';

import React, { useState, useEffect, useCallback } from 'react';
import {
  ShieldCheck,
  Edit3,
  PauseCircle,
  PlayCircle,
  RotateCcw,
  RefreshCw,
  CheckCircle2,
  Ban,
  Undo2,
  Users,
  AlertTriangle,
  FileWarning,
  History,
  Coins,
  Trash2,
  ExternalLink,
  Loader2,
  UserX,
  Lock,
} from 'lucide-react';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { createClient } from '@/lib/supabase/client';
import type { AdminRole } from '@/lib/auth/server';
import {
  getMatchAuthorityContextAction,
  adminTournamentMatchAction,
  adminTournamentSubmissionAction,
  adminReconcileTournamentPrizesAction,
  adminIssueWarningAction,
  adminRevokeWarningAction,
  adminRemoveTournamentPlayerAction,
  adminSuspendPlayerFromMatchCenterAction,
  adminMatchDisputeInterventionAction,
  type TournamentMatchOperation,
} from '@/app/actions/adminMatchAuthorityActions';
import { MatchAuthorityConfirmModal, type DiffRow } from './MatchAuthorityConfirmModal';

interface ParticipantMini {
  id: string;
  user_id?: string | null;
  username: string;
  status?: string;
}

interface MatchAuthorityControlPanelProps {
  matchId: string;
  tournamentId: string;
  matchPosition?: number;
  currentStatus: string;
  currentScoreA: number;
  currentScoreB: number;
  currentPenaltyScoreA?: number | null;
  currentPenaltyScoreB?: number | null;
  currentDecidedBy?: string | null;
  currentWinnerId?: string | null;
  currentVersion?: number;
  participantA: ParticipantMini | null;
  participantB: ParticipantMini | null;
  isGroupOrLeague: boolean;
  onRefreshMatch: () => Promise<void> | void;
}

interface PendingConfirmConfig {
  title: string;
  subtitle?: string;
  severity: 'normal' | 'warning' | 'destructive';
  diffRows: DiffRow[];
  requirePhrase?: string | null;
  confirmLabel: string;
  financialWarning?: string | null;
  execute: (reason: string, cascadeDownstream: boolean) => Promise<{
    success: boolean;
    code?: string;
    error?: string;
    message?: string;
    affectedMatches?: any[];
  }>;
}

export function MatchAuthorityControlPanel({
  matchId,
  tournamentId,
  matchPosition,
  currentStatus,
  currentScoreA,
  currentScoreB,
  currentPenaltyScoreA,
  currentPenaltyScoreB,
  currentDecidedBy,
  currentWinnerId,
  currentVersion,
  participantA,
  participantB,
  isGroupOrLeague,
  onRefreshMatch,
}: MatchAuthorityControlPanelProps) {
  const [activeTab, setActiveTab] = useState<'scores' | 'lifecycle' | 'evidence' | 'players' | 'audit'>('scores');
  const [loadingContext, setLoadingContext] = useState(true);
  const [contextError, setContextError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const [callerRole, setCallerRole] = useState<AdminRole>('moderator');
  const [caps, setCaps] = useState({
    canOverrideCompleted: false,
    canLifecycleFull: false,
    canPauseResume: false,
    canModerateEvidence: false,
    canIssueWarnings: false,
    canRemoveOrSuspendPlayers: false,
    canReconcileFinancials: false,
  });
  const [auditLogs, setAuditLogs] = useState<any[]>([]);
  const [submissions, setSubmissions] = useState<any[]>([]);
  const [disputes, setDisputes] = useState<any[]>([]);
  const [warnings, setWarnings] = useState<any[]>([]);
  const [prizeDistributions, setPrizeDistributions] = useState<any[]>([]);
  const [participants, setParticipants] = useState<any[]>([]);

  // Score Override State
  const [scoreA, setScoreA] = useState<number>(currentScoreA);
  const [scoreB, setScoreB] = useState<number>(currentScoreB);
  const [penA, setPenA] = useState<string>(currentPenaltyScoreA != null ? String(currentPenaltyScoreA) : '');
  const [penB, setPenB] = useState<string>(currentPenaltyScoreB != null ? String(currentPenaltyScoreB) : '');
  const [decidedBy, setDecidedBy] = useState<string>(currentDecidedBy || 'normal');
  const [winnerOverrideId, setWinnerOverrideId] = useState<string>(currentWinnerId || '');
  const [adminNotes, setAdminNotes] = useState<string>('');

  // Reassign players state
  const [reassignA, setReassignA] = useState<string>(participantA?.id || '');
  const [reassignB, setReassignB] = useState<string>(participantB?.id || '');

  // Warning state
  const [warnTargetUserId, setWarnTargetUserId] = useState<string>(participantA?.user_id || '');
  const [warnParticipantId, setWarnParticipantId] = useState<string>(participantA?.id || '');
  const [warnSeverity, setWarnSeverity] = useState<'minor' | 'major' | 'critical'>('minor');
  const [warnCategory, setWarnCategory] = useState<string>('unsportsmanlike_conduct');

  // Player Removal state
  const [removeTargetPartId, setRemoveTargetPartId] = useState<string>(participantA?.id || '');
  const [removeDisqualify, setRemoveDisqualify] = useState<boolean>(false);
  const [removeAwardWalkover, setRemoveAwardWalkover] = useState<boolean>(true);
  const [removeReplacementId, setRemoveReplacementId] = useState<string>('');

  // Suspension Duration & Mode
  const [suspendDurationHours, setSuspendDurationHours] = useState<string>('24');
  const [suspendActionMode, setSuspendActionMode] = useState<'temp_suspend' | 'block_id' | 'unblock'>('temp_suspend');

  // Inline Submission Replacement state
  const [editingSubId, setEditingSubId] = useState<string | null>(null);
  const [replaceMyScore, setReplaceMyScore] = useState<number>(0);
  const [replaceOppScore, setReplaceOppScore] = useState<number>(0);
  const [replaceProofUrl, setReplaceProofUrl] = useState<string>('');

  // Confirm Modal state
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmConfig | null>(null);
  const [affectedCascadeMatches, setAffectedCascadeMatches] = useState<any[]>([]);
  const [modalError, setModalError] = useState<string | null>(null);
  const [isExecuting, setIsExecuting] = useState(false);

  useEffect(() => {
    setScoreA(currentScoreA);
    setScoreB(currentScoreB);
    setPenA(currentPenaltyScoreA != null ? String(currentPenaltyScoreA) : '');
    setPenB(currentPenaltyScoreB != null ? String(currentPenaltyScoreB) : '');
    setDecidedBy(currentDecidedBy || 'normal');
    setWinnerOverrideId(currentWinnerId || '');
    setReassignA(participantA?.id || '');
    setReassignB(participantB?.id || '');
    if (!warnTargetUserId && participantA?.user_id) {
      setWarnTargetUserId(participantA.user_id);
      setWarnParticipantId(participantA.id);
    }
    if (!removeTargetPartId && participantA?.id) {
      setRemoveTargetPartId(participantA.id);
    }
  }, [
    currentScoreA,
    currentScoreB,
    currentPenaltyScoreA,
    currentPenaltyScoreB,
    currentDecidedBy,
    currentWinnerId,
    participantA?.id,
    participantA?.user_id,
    participantB?.id,
  ]);

  const loadContext = useCallback(async () => {
    setLoadingContext(true);
    const res = await getMatchAuthorityContextAction({
      matchEngine: 'tournament',
      matchId,
      tournamentId,
    });
    if (res.success && res.data) {
      setCallerRole(res.data.callerRole);
      setCaps(res.data.capabilities);
      setAuditLogs(res.data.auditLogs);
      setSubmissions(res.data.submissions);
      setDisputes(res.data.disputes);
      setWarnings(res.data.warnings);
      setPrizeDistributions(res.data.prizeDistributions);
      setParticipants(res.data.participants);
      setContextError(null);
    } else {
      setContextError(res.error || 'Failed to load admin match authority data.');
    }
    setLoadingContext(false);
  }, [matchId, tournamentId]);

  useEffect(() => {
    loadContext();
  }, [loadContext]);

  // Realtime sync on match changes
  useEffect(() => {
    const supabase = createClient();
    const channel = supabase
      .channel(`admin-authority-match-${matchId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'matches', filter: `id=eq.${matchId}` },
        () => {
          onRefreshMatch();
          loadContext();
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'match_submissions', filter: `match_id=eq.${matchId}` },
        () => loadContext()
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'match_disputes', filter: `match_id=eq.${matchId}` },
        () => loadContext()
      )
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'match_admin_audit_logs', filter: `match_id=eq.${matchId}` },
        () => loadContext()
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [matchId, loadContext, onRefreshMatch]);

  const awardedPrizes = prizeDistributions.filter((p) => p.status === 'awarded');
  const hasAwardedPrizes = awardedPrizes.length > 0;
  const isCompletedState = ['completed', 'walkover', 'forfeited'].includes(currentStatus.toLowerCase());

  const runWithConfirmation = async (reason: string, cascadeDownstream: boolean) => {
    if (!pendingConfirm) return;
    setIsExecuting(true);
    setModalError(null);
    const res = await pendingConfirm.execute(reason, cascadeDownstream);
    setIsExecuting(false);

    if (!res.success) {
      if (res.code === 'CASCADE_CONFIRMATION_REQUIRED' && res.affectedMatches) {
        setAffectedCascadeMatches(res.affectedMatches);
        setModalError('Downstream knockout matches require cascade acknowledgement below.');
        return;
      }
      setModalError(res.error || 'Operation failed.');
      return;
    }

    setPendingConfirm(null);
    setAffectedCascadeMatches([]);
    setFeedback({ type: 'success', message: res.message || 'Action applied and audited.' });
    await onRefreshMatch();
    await loadContext();
  };

  const openOperationConfirm = (
    op: TournamentMatchOperation,
    opts?: {
      title?: string;
      severity?: 'normal' | 'warning' | 'destructive';
      requirePhrase?: string | null;
      overrideWinnerId?: string | null;
      overrideDecidedBy?: any;
      partA?: string | null;
      partB?: string | null;
      sA?: number | null;
      sB?: number | null;
    }
  ) => {
    const nextSA = opts?.sA !== undefined ? opts.sA : scoreA;
    const nextSB = opts?.sB !== undefined ? opts.sB : scoreB;
    const nextWinner = opts?.overrideWinnerId !== undefined ? opts.overrideWinnerId : winnerOverrideId || null;
    const winnerName =
      nextWinner === participantA?.id
        ? participantA?.username || 'Player A'
        : nextWinner === participantB?.id
        ? participantB?.username || 'Player B'
        : isGroupOrLeague && nextSA === nextSB
        ? 'Draw'
        : 'Cleared / TBD';

    const oldWinnerName =
      currentWinnerId === participantA?.id
        ? participantA?.username || 'Player A'
        : currentWinnerId === participantB?.id
        ? participantB?.username || 'Player B'
        : 'None';

    setAffectedCascadeMatches([]);
    setModalError(null);
    setPendingConfirm({
      title: opts?.title || `Confirm ${op.replaceAll('_', ' ')}`,
      subtitle: `Match #${matchPosition ?? ''} • Version v${currentVersion ?? 1} • Role: ${callerRole}`,
      severity: opts?.severity || (['reset', 'cancel', 'reverse_result', 'override_completed'].includes(op) ? 'destructive' : 'warning'),
      requirePhrase: opts?.requirePhrase ?? (['reset', 'reverse_result', 'cancel'].includes(op) ? 'CONFIRM' : null),
      confirmLabel: opts?.title || 'Execute Action',
      financialWarning: hasAwardedPrizes
        ? `This tournament already has ${awardedPrizes.length} awarded prize record(s). Changing winners may require Prize Reconciliation by a Finance/Super Admin.`
        : null,
      diffRows: [
        { label: 'Status', before: currentStatus, after: op === 'pause' ? 'paused' : op === 'cancel' ? 'cancelled' : op.includes('complete') || op === 'override_completed' ? 'completed' : op === 'set_walkover' ? 'walkover' : op === 'set_forfeit' ? 'forfeited' : 'pending/ready' },
        ...(nextSA !== null && nextSB !== null
          ? [{ label: 'Score', before: `${currentScoreA} - ${currentScoreB}`, after: `${nextSA} - ${nextSB}` }]
          : []),
        { label: 'Winner', before: oldWinnerName, after: winnerName },
      ],
      execute: (reason, cascade) =>
        adminTournamentMatchAction({
          matchId,
          tournamentId,
          operation: op,
          expectedVersion: currentVersion ?? null,
          scoreA: nextSA,
          scoreB: nextSB,
          penaltyScoreA: penA !== '' ? Number(penA) : null,
          penaltyScoreB: penB !== '' ? Number(penB) : null,
          decidedBy: (opts?.overrideDecidedBy ?? decidedBy) || null,
          winnerId: nextWinner,
          participantA: opts?.partA !== undefined ? opts.partA : participantA?.id || null,
          participantB: opts?.partB !== undefined ? opts.partB : participantB?.id || null,
          reason,
          notes: adminNotes || null,
          cascadeDownstream: cascade,
          idempotencyKey: `${matchId}-${op}-${currentVersion ?? 1}-${Date.now()}`,
        }),
    });
  };

  return (
    <Card className="bg-[#08081F] border border-white/15 text-white shadow-xl rounded-3xl overflow-hidden">
      <CardHeader className="border-b border-white/10 p-5 sm:p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded-xl bg-[#FFFF00]/15 border border-[#FFFF00]/40 flex items-center justify-center text-[#FFFF00]">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-base sm:text-lg font-black uppercase tracking-wider text-white">
                  Full Admin Match Authority
                </h2>
                <Badge className="bg-white/10 text-[#FFFF00] border border-[#FFFF00]/30 text-[10px] font-mono uppercase">
                  Role: {callerRole}
                </Badge>
                {currentVersion !== undefined && (
                  <Badge className="bg-white/5 text-white/70 border border-white/15 text-[10px] font-mono">
                    v{currentVersion}
                  </Badge>
                )}
              </div>
              <p className="text-xs text-white/60 mt-0.5">
                Server-enforced RBAC, concurrency row locking, downstream bracket cascade, and immutable audit history.
              </p>
            </div>
          </div>

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={loadContext}
            disabled={loadingContext}
            className="rounded-full border-white/15 bg-white/5 text-white hover:bg-white/10 text-xs gap-1.5 self-start sm:self-auto"
          >
            {loadingContext ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            <span>Sync Authority State</span>
          </Button>
        </div>

        {/* Navigation Tabs */}
        <div className="flex items-center gap-1.5 pt-4 overflow-x-auto pb-1">
          {[
            { id: 'scores', label: 'Scores & Override', icon: Edit3 },
            { id: 'lifecycle', label: 'Lifecycle & Bracket', icon: RotateCcw },
            { id: 'evidence', label: `Submissions (${submissions.length})`, icon: FileWarning },
            { id: 'players', label: `Players & Warnings (${warnings.length})`, icon: Users },
            { id: 'audit', label: `Audit History (${auditLogs.length})`, icon: History },
          ].map((tab) => {
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id as any)}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap transition-all cursor-pointer ${
                  activeTab === tab.id
                    ? 'bg-[#FFFF00] text-[#050515]'
                    : 'bg-white/5 text-white/70 hover:text-white hover:bg-white/10'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>
      </CardHeader>

      <CardContent className="p-5 sm:p-6 space-y-5">
        {feedback && (
          <div
            className={`rounded-2xl border p-3.5 text-xs font-semibold flex items-center justify-between gap-2 ${
              feedback.type === 'success'
                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
                : 'border-red-500/40 bg-red-500/10 text-red-200'
            }`}
          >
            <span>{feedback.message}</span>
            <button type="button" onClick={() => setFeedback(null)} className="text-white/50 hover:text-white">
              Dismiss
            </button>
          </div>
        )}

        {contextError && (
          <div className="rounded-2xl border border-red-500/40 bg-red-500/10 p-3.5 text-xs text-red-200">
            {contextError}
          </div>
        )}

        {hasAwardedPrizes && (
          <div className="rounded-2xl border border-amber-500/40 bg-amber-500/10 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-2.5 text-xs text-amber-100">
              <Coins className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
              <div>
                <p className="font-bold text-amber-300">
                  Tournament Prizes Awarded ({awardedPrizes.length} active position(s))
                </p>
                <p className="text-amber-100/80 mt-0.5">
                  Overriding podium winners will invalidate prior unpaid allocations. Use Finance Reconciliation to cancel/re-sync safely.
                </p>
              </div>
            </div>
            {caps.canReconcileFinancials && (
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  setAffectedCascadeMatches([]);
                  setModalError(null);
                  setPendingConfirm({
                    title: 'Reconcile Tournament Prizes',
                    subtitle: `Cancels unpaid/approved awards in tournament ${tournamentId.slice(0, 8)}`,
                    severity: 'destructive',
                    requirePhrase: 'RECONCILE',
                    confirmLabel: 'Reconcile Prizes',
                    diffRows: awardedPrizes.map((p) => ({
                      label: p.position_title,
                      before: `₹${p.prize_amount_inr} (${p.status})`,
                      after: 'Cancelled if unpaid (PAID preserved for manual recovery)',
                    })),
                    execute: (reason) => adminReconcileTournamentPrizesAction({ tournamentId, reason }),
                  });
                }}
                className="rounded-full bg-amber-400 hover:bg-amber-300 text-[#050515] font-black text-xs shrink-0"
              >
                Reconcile Prizes
              </Button>
            )}
          </div>
        )}

        {/* TAB 1: SCORES & RESULT OVERRIDE */}
        {activeTab === 'scores' && (
          <div className="space-y-4">
            {!caps.canOverrideCompleted && (
              <div className="rounded-2xl border border-white/15 bg-white/5 p-3 text-xs text-white/75 flex items-center gap-2">
                <Lock className="h-4 w-4 text-[#FFFF00] shrink-0" />
                <span>
                  {callerRole === 'finance_admin'
                    ? 'Finance Admin role has reconciliation authority only. Unrestricted score overrides are restricted to Admin / Super Admin.'
                    : 'Moderator role can update live scores or approve walkovers on unresolved matches; post-completion overrides require Admin / Super Admin.'}
                </span>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="rounded-2xl border border-white/10 bg-white/5 p-4 space-y-2">
                <label className="text-[11px] font-bold uppercase text-white/60 block">
                  {participantA?.username || 'Player A'} Score
                </label>
                <Input
                  type="number"
                  min={0}
                  value={scoreA}
                  onChange={(e) => setScoreA(Math.max(0, Number(e.target.value)))}
                  className="bg-black/40 border-white/15 text-white font-mono text-lg font-black"
                />
                {decidedBy === 'penalties' && (
                  <Input
                    type="number"
                    min={0}
                    placeholder="Penalty Score A"
                    value={penA}
                    onChange={(e) => setPenA(e.target.value)}
                    className="bg-black/40 border-white/15 text-white font-mono text-xs"
                  />
                )}
              </div>

              <div className="rounded-2xl border border-white/10 bg-white/5 p-4 space-y-2">
                <label className="text-[11px] font-bold uppercase text-white/60 block">
                  {participantB?.username || 'Player B'} Score
                </label>
                <Input
                  type="number"
                  min={0}
                  value={scoreB}
                  onChange={(e) => setScoreB(Math.max(0, Number(e.target.value)))}
                  className="bg-black/40 border-white/15 text-white font-mono text-lg font-black"
                />
                {decidedBy === 'penalties' && (
                  <Input
                    type="number"
                    min={0}
                    placeholder="Penalty Score B"
                    value={penB}
                    onChange={(e) => setPenB(e.target.value)}
                    className="bg-black/40 border-white/15 text-white font-mono text-xs"
                  />
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="text-[11px] font-bold uppercase text-white/60 block mb-1.5">
                  Decision Type
                </label>
                <select
                  value={decidedBy}
                  onChange={(e) => setDecidedBy(e.target.value)}
                  className="w-full h-10 rounded-xl border border-white/15 bg-black/40 px-3 text-xs text-white"
                >
                  <option value="normal">Normal Full-Time</option>
                  <option value="extra_time">Extra Time</option>
                  <option value="penalties">Penalty Shootout</option>
                  <option value="walkover">Walkover</option>
                  <option value="forfeit">Forfeit / DQ</option>
                  {isGroupOrLeague && <option value="draw">Draw</option>}
                  <option value="admin_override">Admin Override</option>
                </select>
              </div>

              <div>
                <label className="text-[11px] font-bold uppercase text-white/60 block mb-1.5">
                  Authoritative Winner
                </label>
                <select
                  value={winnerOverrideId}
                  onChange={(e) => setWinnerOverrideId(e.target.value)}
                  className="w-full h-10 rounded-xl border border-white/15 bg-black/40 px-3 text-xs text-white"
                >
                  <option value="">Auto-determine from score (or Draw)</option>
                  {participantA && <option value={participantA.id}>{participantA.username} (Slot A)</option>}
                  {participantB && <option value={participantB.id}>{participantB.username} (Slot B)</option>}
                </select>
              </div>
            </div>

            <div>
              <label className="text-[11px] font-bold uppercase text-white/60 block mb-1.5">
                Admin Match Notes (Optional)
              </label>
              <Input
                value={adminNotes}
                onChange={(e) => setAdminNotes(e.target.value)}
                placeholder="Private administrative note stored on the match record..."
                className="bg-black/40 border-white/15 text-white text-xs"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-2">
              {caps.canPauseResume && !isCompletedState && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => openOperationConfirm('update_live_score', { title: 'Save Live Score' })}
                  className="rounded-full border-white/20 bg-white/5 text-white hover:bg-white/10 text-xs font-bold"
                >
                  Update Live Score Only
                </Button>
              )}

              {caps.canOverrideCompleted && (
                <>
                  <Button
                    type="button"
                    size="sm"
                    onClick={() =>
                      openOperationConfirm(isCompletedState ? 'override_completed' : 'force_complete', {
                        title: isCompletedState ? 'Override Completed Result' : 'Force Complete Match',
                        severity: isCompletedState ? 'destructive' : 'warning',
                      })
                    }
                    className="rounded-full bg-[#FFFF00] hover:bg-yellow-300 text-[#050515] text-xs font-black uppercase"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5 mr-1.5" />
                    {isCompletedState ? 'Override Completed Result' : 'Force Complete Match'}
                  </Button>

                  {isGroupOrLeague && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        openOperationConfirm('set_draw', {
                          title: 'Record Official Draw',
                          overrideWinnerId: null,
                          overrideDecidedBy: 'draw',
                          sA: scoreA,
                          sB: scoreA,
                        })
                      }
                      className="rounded-full border-blue-400/40 bg-blue-500/15 text-blue-200 hover:bg-blue-500/25 text-xs font-bold"
                    >
                      Set Draw ({scoreA}-{scoreA})
                    </Button>
                  )}

                  {participantA && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        openOperationConfirm('set_walkover', {
                          title: `Award Walkover to ${participantA.username}`,
                          overrideWinnerId: participantA.id,
                          overrideDecidedBy: 'walkover',
                          sA: 3,
                          sB: 0,
                        })
                      }
                      className="rounded-full border-emerald-400/40 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25 text-xs font-bold"
                    >
                      Walkover: {participantA.username}
                    </Button>
                  )}

                  {participantB && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        openOperationConfirm('set_walkover', {
                          title: `Award Walkover to ${participantB.username}`,
                          overrideWinnerId: participantB.id,
                          overrideDecidedBy: 'walkover',
                          sA: 0,
                          sB: 3,
                        })
                      }
                      className="rounded-full border-emerald-400/40 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25 text-xs font-bold"
                    >
                      Walkover: {participantB.username}
                    </Button>
                  )}

                  {participantA && participantB && (
                    <>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          openOperationConfirm('set_forfeit', {
                            title: `Forfeit Match (Winner: ${participantB.username})`,
                            overrideWinnerId: participantB.id,
                            overrideDecidedBy: 'forfeit',
                            sA: 0,
                            sB: 3,
                          })
                        }
                        className="rounded-full border-orange-400/40 bg-orange-500/15 text-orange-200 hover:bg-orange-500/25 text-xs font-bold"
                      >
                        Forfeit: {participantA.username}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          openOperationConfirm('set_forfeit', {
                            title: `Forfeit Match (Winner: ${participantA.username})`,
                            overrideWinnerId: participantA.id,
                            overrideDecidedBy: 'forfeit',
                            sA: 3,
                            sB: 0,
                          })
                        }
                        className="rounded-full border-orange-400/40 bg-orange-500/15 text-orange-200 hover:bg-orange-500/25 text-xs font-bold"
                      >
                        Forfeit: {participantB.username}
                      </Button>
                    </>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {/* TAB 2: LIFECYCLE & BRACKET REASSIGNMENT */}
        {activeTab === 'lifecycle' && (
          <div className="space-y-5">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              {caps.canPauseResume && currentStatus.toLowerCase() !== 'paused' && !isCompletedState && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => openOperationConfirm('pause', { title: 'Pause Match', severity: 'warning' })}
                  className="rounded-xl border-amber-400/40 bg-amber-500/10 text-amber-200 hover:bg-amber-500/20 text-xs font-bold gap-1.5"
                >
                  <PauseCircle className="h-4 w-4" /> Pause
                </Button>
              )}

              {caps.canPauseResume && currentStatus.toLowerCase() === 'paused' && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => openOperationConfirm('resume', { title: 'Resume Match', severity: 'normal' })}
                  className="rounded-xl border-emerald-400/40 bg-emerald-500/10 text-emerald-200 hover:bg-emerald-500/20 text-xs font-bold gap-1.5"
                >
                  <PlayCircle className="h-4 w-4" /> Resume
                </Button>
              )}

              {caps.canLifecycleFull && (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() =>
                      openOperationConfirm('reopen', {
                        title: 'Reopen Match',
                        severity: 'warning',
                        overrideWinnerId: null,
                      })
                    }
                    className="rounded-xl border-blue-400/40 bg-blue-500/10 text-blue-200 hover:bg-blue-500/20 text-xs font-bold gap-1.5"
                  >
                    <RotateCcw className="h-4 w-4" /> Reopen
                  </Button>

                  <Button
                    type="button"
                    variant="outline"
                    onClick={() =>
                      openOperationConfirm('reverse_result', {
                        title: 'Reverse Completed Result',
                        severity: 'destructive',
                        requirePhrase: 'REVERSE',
                        overrideWinnerId: null,
                        sA: 0,
                        sB: 0,
                      })
                    }
                    className="rounded-xl border-orange-400/40 bg-orange-500/10 text-orange-200 hover:bg-orange-500/20 text-xs font-bold gap-1.5"
                  >
                    <Undo2 className="h-4 w-4" /> Reverse Result
                  </Button>

                  <Button
                    type="button"
                    variant="outline"
                    onClick={() =>
                      openOperationConfirm('reset', {
                        title: 'Reset Match (0-0)',
                        severity: 'destructive',
                        requirePhrase: 'RESET',
                        overrideWinnerId: null,
                        sA: 0,
                        sB: 0,
                      })
                    }
                    className="rounded-xl border-red-400/40 bg-red-500/10 text-red-200 hover:bg-red-500/20 text-xs font-bold gap-1.5"
                  >
                    <RefreshCw className="h-4 w-4" /> Reset Fixture
                  </Button>

                  <Button
                    type="button"
                    variant="outline"
                    onClick={() =>
                      openOperationConfirm('cancel', {
                        title: 'Cancel Match',
                        severity: 'destructive',
                        requirePhrase: 'CANCEL',
                        overrideWinnerId: null,
                        sA: 0,
                        sB: 0,
                      })
                    }
                    className="rounded-xl border-red-500/50 bg-red-600/20 text-red-200 hover:bg-red-600/30 text-xs font-bold gap-1.5"
                  >
                    <Ban className="h-4 w-4" /> Cancel Match
                  </Button>
                </>
              )}
            </div>

            {caps.canLifecycleFull && (
              <div className="rounded-2xl border border-white/10 bg-white/5 p-4 space-y-3">
                <h4 className="text-xs font-black uppercase tracking-wider text-white/80">
                  Reassign Match Players (Bracket / Fixture Override)
                </h4>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="text-[10px] font-bold uppercase text-white/50 block mb-1">Slot A</label>
                    <select
                      value={reassignA}
                      onChange={(e) => setReassignA(e.target.value)}
                      className="w-full h-10 rounded-xl border border-white/15 bg-black/40 px-3 text-xs text-white"
                    >
                      <option value="">-- Empty / TBD --</option>
                      {participants.map((p) => (
                        <option key={p.id} value={p.id} disabled={p.id === reassignB}>
                          {p.username} ({p.status})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="text-[10px] font-bold uppercase text-white/50 block mb-1">Slot B</label>
                    <select
                      value={reassignB}
                      onChange={(e) => setReassignB(e.target.value)}
                      className="w-full h-10 rounded-xl border border-white/15 bg-black/40 px-3 text-xs text-white"
                    >
                      <option value="">-- Empty / TBD --</option>
                      {participants.map((p) => (
                        <option key={p.id} value={p.id} disabled={p.id === reassignA}>
                          {p.username} ({p.status})
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  onClick={() =>
                    openOperationConfirm('reassign_players', {
                      title: 'Reassign Match Players',
                      severity: 'warning',
                      partA: reassignA || null,
                      partB: reassignB || null,
                      sA: 0,
                      sB: 0,
                      overrideWinnerId: null,
                    })
                  }
                  className="rounded-full bg-white text-[#050515] hover:bg-white/90 text-xs font-black uppercase"
                >
                  Apply Player Reassignment
                </Button>
              </div>
            )}
          </div>
        )}

        {/* TAB 3: SUBMISSIONS & EVIDENCE */}
        {activeTab === 'evidence' && (
          <div className="space-y-4">
            <div className="space-y-2.5">
              <h4 className="text-xs font-black uppercase tracking-wider text-white/70">
                Player Score Submissions ({submissions.length})
              </h4>
              {submissions.length === 0 ? (
                <p className="text-xs text-white/50 italic">No player score submissions recorded for this match.</p>
              ) : (
                submissions.map((sub) => (
                  <div
                    key={sub.id}
                    className="rounded-2xl border border-white/10 bg-white/5 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="space-y-1 text-xs">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-bold text-white">
                          Reported: {sub.my_score} - {sub.opponent_score}
                        </span>
                        <Badge className="bg-white/10 text-white/80 text-[10px]">
                          {sub.submission_status || 'active'}
                        </Badge>
                      </div>
                      <p className="text-[11px] text-white/50 font-mono">
                        Participant: {sub.participant_id.slice(0, 8)} • {new Date(sub.updated_at || sub.created_at).toLocaleString()}
                      </p>
                      {sub.admin_notes && <p className="text-[11px] text-amber-300">Admin Note: {sub.admin_notes}</p>}
                    </div>

                    <div className="flex items-center gap-2 flex-wrap">
                      {sub.screenshot_url && (
                        <Button asChild size="sm" variant="outline" className="rounded-full border-white/20 text-xs h-8">
                          <a href={sub.screenshot_url} target="_blank" rel="noreferrer">
                            <ExternalLink className="h-3 w-3 mr-1" /> Proof
                          </a>
                        </Button>
                      )}
                      {caps.canModerateEvidence && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            if (editingSubId === sub.id) {
                              setEditingSubId(null);
                            } else {
                              setEditingSubId(sub.id);
                              setReplaceMyScore(sub.my_score ?? 0);
                              setReplaceOppScore(sub.opponent_score ?? 0);
                              setReplaceProofUrl(sub.screenshot_url || '');
                            }
                          }}
                          className="rounded-full border-blue-400/40 text-blue-200 hover:bg-blue-500/20 text-xs h-8"
                        >
                          Replace Submission
                        </Button>
                      )}
                      {caps.canModerateEvidence && sub.screenshot_url && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            setAffectedCascadeMatches([]);
                            setModalError(null);
                            setPendingConfirm({
                              title: 'Remove Submission Screenshot',
                              severity: 'warning',
                              confirmLabel: 'Remove Screenshot',
                              diffRows: [{ label: 'Screenshot', before: 'Attached URL', after: 'Cleared (Original URL preserved in audit log)' }],
                              execute: (reason) =>
                                adminTournamentSubmissionAction({
                                  submissionId: sub.id,
                                  matchId,
                                  tournamentId,
                                  action: 'remove_screenshot',
                                  reason,
                                }),
                            });
                          }}
                          className="rounded-full border-amber-400/40 text-amber-200 hover:bg-amber-500/20 text-xs h-8"
                        >
                          Remove Proof
                        </Button>
                      )}
                      {caps.canModerateEvidence && sub.submission_status !== 'removed_by_admin' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            setAffectedCascadeMatches([]);
                            setModalError(null);
                            setPendingConfirm({
                              title: 'Mark Submission Removed',
                              severity: 'destructive',
                              confirmLabel: 'Remove Submission',
                              diffRows: [
                                {
                                  label: 'Submission',
                                  before: `${sub.my_score}-${sub.opponent_score} (${sub.submission_status || 'active'})`,
                                  after: 'removed_by_admin',
                                },
                              ],
                              execute: (reason) =>
                                adminTournamentSubmissionAction({
                                  submissionId: sub.id,
                                  matchId,
                                  tournamentId,
                                  action: 'remove_submission',
                                  reason,
                                }),
                            });
                          }}
                          className="rounded-full border-red-400/40 text-red-200 hover:bg-red-500/20 text-xs h-8"
                        >
                          <Trash2 className="h-3 w-3 mr-1" /> Remove
                        </Button>
                      )}
                    </div>

                    {editingSubId === sub.id && (
                      <div className="w-full basis-full pt-3 mt-2 border-t border-white/10 grid grid-cols-1 sm:grid-cols-4 gap-2 items-end">
                        <div>
                          <label className="text-[10px] uppercase text-white/50 block mb-1">My Score</label>
                          <Input
                            type="number"
                            min={0}
                            value={replaceMyScore}
                            onChange={(e) => setReplaceMyScore(Math.max(0, Number(e.target.value)))}
                            className="h-8 bg-black/40 border-white/15 text-xs text-white"
                          />
                        </div>
                        <div>
                          <label className="text-[10px] uppercase text-white/50 block mb-1">Opp Score</label>
                          <Input
                            type="number"
                            min={0}
                            value={replaceOppScore}
                            onChange={(e) => setReplaceOppScore(Math.max(0, Number(e.target.value)))}
                            className="h-8 bg-black/40 border-white/15 text-xs text-white"
                          />
                        </div>
                        <div>
                          <label className="text-[10px] uppercase text-white/50 block mb-1">Evidence URL (Optional)</label>
                          <Input
                            value={replaceProofUrl}
                            onChange={(e) => setReplaceProofUrl(e.target.value)}
                            placeholder="https://..."
                            className="h-8 bg-black/40 border-white/15 text-xs text-white"
                          />
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          onClick={() => {
                            setAffectedCascadeMatches([]);
                            setModalError(null);
                            setPendingConfirm({
                              title: 'Replace Score Submission',
                              severity: 'warning',
                              confirmLabel: 'Save Replacement',
                              diffRows: [
                                {
                                  label: 'Submitted Score',
                                  before: `${sub.my_score} - ${sub.opponent_score}`,
                                  after: `${replaceMyScore} - ${replaceOppScore}`,
                                },
                              ],
                              execute: async (reason) => {
                                const r = await adminTournamentSubmissionAction({
                                  submissionId: sub.id,
                                  matchId,
                                  tournamentId,
                                  action: 'replace',
                                  myScore: replaceMyScore,
                                  opponentScore: replaceOppScore,
                                  screenshotUrl: replaceProofUrl.trim() || null,
                                  reason,
                                });
                                if (r.success) setEditingSubId(null);
                                return r;
                              },
                            });
                          }}
                          className="rounded-full bg-[#FFFF00] text-[#050515] font-black text-xs h-8"
                        >
                          Save Replace
                        </Button>
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>

            {disputes.length > 0 && (
              <div className="space-y-2 pt-2 border-t border-white/10">
                <h4 className="text-xs font-black uppercase tracking-wider text-white/70">
                  Match Disputes & Complaints ({disputes.length})
                </h4>
                {disputes.map((d) => (
                  <div key={d.id} className="rounded-2xl border border-white/10 bg-white/5 p-3.5 text-xs space-y-2">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <span className="font-bold text-amber-300 uppercase">{d.reason}</span>
                      <Badge className="bg-white/10 text-white text-[10px]">{d.status}</Badge>
                    </div>
                    {d.details && <p className="text-white/75">{d.details}</p>}
                    <div className="flex flex-wrap gap-2">
                      {d.evidence_signed_url && (
                        <Button asChild size="sm" variant="outline" className="rounded-full border-white/20 text-xs h-7">
                          <a href={d.evidence_signed_url} target="_blank" rel="noreferrer">Dispute Evidence</a>
                        </Button>
                      )}
                      {d.reporter_screenshot_signed_url && (
                        <Button asChild size="sm" variant="outline" className="rounded-full border-white/20 text-xs h-7">
                          <a href={d.reporter_screenshot_signed_url} target="_blank" rel="noreferrer">Reporter Proof</a>
                        </Button>
                      )}
                      {d.opponent_screenshot_signed_url && (
                        <Button asChild size="sm" variant="outline" className="rounded-full border-white/20 text-xs h-7">
                          <a href={d.opponent_screenshot_signed_url} target="_blank" rel="noreferrer">Opponent Proof</a>
                        </Button>
                      )}
                    </div>
                    {caps.canModerateEvidence && !['resolved', 'rejected', 'closed'].includes(String(d.status).toLowerCase()) && (
                      <div className="flex flex-wrap gap-2 pt-1">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            setAffectedCascadeMatches([]);
                            setModalError(null);
                            setPendingConfirm({
                              title: 'Mark Dispute Under Investigation',
                              severity: 'normal',
                              confirmLabel: 'Start Investigation',
                              diffRows: [{ label: 'Dispute Status', before: d.status, after: 'under_investigation' }],
                              execute: (reason) =>
                                adminMatchDisputeInterventionAction({
                                  matchEngine: 'tournament',
                                  disputeId: d.id,
                                  matchId,
                                  tournamentId,
                                  action: 'investigate',
                                  reason,
                                }),
                            });
                          }}
                          className="rounded-full border-blue-400/40 text-blue-200 text-xs h-7"
                        >
                          Investigate
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            setAffectedCascadeMatches([]);
                            setModalError(null);
                            setPendingConfirm({
                              title: 'Request Additional Proof From Players',
                              severity: 'warning',
                              confirmLabel: 'Request Proof & Notify',
                              diffRows: [{ label: 'Dispute Status', before: d.status, after: 'waiting_for_player (Players Notified)' }],
                              execute: (reason) =>
                                adminMatchDisputeInterventionAction({
                                  matchEngine: 'tournament',
                                  disputeId: d.id,
                                  matchId,
                                  tournamentId,
                                  action: 'request_proof',
                                  targetUserIds: [participantA?.user_id || '', participantB?.user_id || ''].filter(Boolean),
                                  reason,
                                }),
                            });
                          }}
                          className="rounded-full border-amber-400/40 text-amber-200 text-xs h-7"
                        >
                          Request Additional Proof
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            setAffectedCascadeMatches([]);
                            setModalError(null);
                            setPendingConfirm({
                              title: 'Dismiss / Reject Dispute',
                              severity: 'warning',
                              confirmLabel: 'Dismiss Dispute',
                              diffRows: [{ label: 'Dispute Status', before: d.status, after: 'rejected' }],
                              execute: (reason) =>
                                adminMatchDisputeInterventionAction({
                                  matchEngine: 'tournament',
                                  disputeId: d.id,
                                  matchId,
                                  tournamentId,
                                  action: 'dismiss',
                                  reason,
                                }),
                            });
                          }}
                          className="rounded-full border-red-400/40 text-red-200 text-xs h-7"
                        >
                          Dismiss Dispute
                        </Button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* TAB 4: PLAYER WARNINGS, REMOVAL & SUSPENSION */}
        {activeTab === 'players' && (
          <div className="space-y-5">
            {caps.canIssueWarnings && (
              <div className="rounded-2xl border border-white/10 bg-white/5 p-4 space-y-3">
                <h4 className="text-xs font-black uppercase tracking-wider text-[#FFFF00]">
                  Issue Official Player Warning
                </h4>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <select
                    value={warnTargetUserId}
                    onChange={(e) => {
                      const uid = e.target.value;
                      setWarnTargetUserId(uid);
                      const matched = [participantA, participantB].find((p) => p?.user_id === uid);
                      setWarnParticipantId(matched?.id || '');
                    }}
                    className="h-10 rounded-xl border border-white/15 bg-black/40 px-3 text-xs text-white"
                  >
                    <option value="">-- Select Player --</option>
                    {participantA?.user_id && <option value={participantA.user_id}>{participantA.username} (Slot A)</option>}
                    {participantB?.user_id && <option value={participantB.user_id}>{participantB.username} (Slot B)</option>}
                  </select>
                  <select
                    value={warnSeverity}
                    onChange={(e) => setWarnSeverity(e.target.value as any)}
                    className="h-10 rounded-xl border border-white/15 bg-black/40 px-3 text-xs text-white"
                  >
                    <option value="minor">Minor Warning</option>
                    <option value="major">Major Warning</option>
                    <option value="critical">Critical Violation</option>
                  </select>
                  <select
                    value={warnCategory}
                    onChange={(e) => setWarnCategory(e.target.value)}
                    className="h-10 rounded-xl border border-white/15 bg-black/40 px-3 text-xs text-white"
                  >
                    <option value="unsportsmanlike_conduct">Unsportsmanlike Conduct</option>
                    <option value="fake_score_report">Fake Score / Evidence</option>
                    <option value="no_show_delay">Match Delay / No-Show</option>
                    <option value="lag_abuse">Connection / Exploit Abuse</option>
                  </select>
                </div>
                <Button
                  type="button"
                  size="sm"
                  disabled={!warnTargetUserId}
                  onClick={() => {
                    setAffectedCascadeMatches([]);
                    setModalError(null);
                    setPendingConfirm({
                      title: 'Issue Official Match Warning',
                      severity: warnSeverity === 'critical' ? 'destructive' : 'warning',
                      confirmLabel: 'Issue Warning',
                      diffRows: [
                        { label: 'Severity / Category', before: 'None', after: `${warnSeverity.toUpperCase()} (${warnCategory})` },
                      ],
                      execute: (reason) =>
                        adminIssueWarningAction({
                          userId: warnTargetUserId,
                          matchEngine: 'tournament',
                          matchId,
                          tournamentId,
                          participantId: warnParticipantId || null,
                          severity: warnSeverity,
                          category: warnCategory,
                          reason,
                        }),
                    });
                  }}
                  className="rounded-full bg-[#FFFF00] hover:bg-yellow-300 text-[#050515] text-xs font-black uppercase"
                >
                  Issue Warning
                </Button>
              </div>
            )}

            {/* Existing Warnings List */}
            {warnings.length > 0 && (
              <div className="space-y-2">
                <h4 className="text-xs font-black uppercase text-white/70">Match Warnings ({warnings.length})</h4>
                {warnings.map((w) => (
                  <div
                    key={w.id}
                    className="rounded-2xl border border-white/10 bg-white/5 p-3 flex items-center justify-between gap-3 text-xs"
                  >
                    <div>
                      <div className="flex items-center gap-2">
                        <Badge className={w.status === 'active' ? 'bg-red-500/20 text-red-300' : 'bg-white/10 text-white/60'}>
                          {w.status} • {w.severity}
                        </Badge>
                        <span className="font-bold text-white">{w.category}</span>
                      </div>
                      <p className="text-white/70 mt-1">{w.reason}</p>
                    </div>
                    {caps.canIssueWarnings && w.status === 'active' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setAffectedCascadeMatches([]);
                          setModalError(null);
                          setPendingConfirm({
                            title: 'Revoke Player Warning',
                            severity: 'normal',
                            confirmLabel: 'Revoke Warning',
                            diffRows: [{ label: 'Warning Status', before: 'active', after: 'revoked' }],
                            execute: (reason) =>
                              adminRevokeWarningAction({ warningId: w.id, reason, matchId, tournamentId }),
                          });
                        }}
                        className="rounded-full border-white/20 text-xs shrink-0"
                      >
                        Revoke
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* Remove / Disqualify / Suspend Player */}
            {caps.canRemoveOrSuspendPlayers && (
              <div className="rounded-2xl border border-red-500/30 bg-red-950/20 p-4 space-y-3">
                <h4 className="text-xs font-black uppercase tracking-wider text-red-300 flex items-center gap-1.5">
                  <UserX className="h-4 w-4" /> Remove Player From Match / Suspend Account
                </h4>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <select
                    value={removeTargetPartId}
                    onChange={(e) => setRemoveTargetPartId(e.target.value)}
                    className="h-10 rounded-xl border border-white/15 bg-black/40 px-3 text-xs text-white"
                  >
                    <option value="">-- Select Match Participant --</option>
                    {participantA && <option value={participantA.id}>{participantA.username} (Slot A)</option>}
                    {participantB && <option value={participantB.id}>{participantB.username} (Slot B)</option>}
                  </select>

                  <select
                    value={removeReplacementId}
                    onChange={(e) => setRemoveReplacementId(e.target.value)}
                    disabled={removeAwardWalkover}
                    className="h-10 rounded-xl border border-white/15 bg-black/40 px-3 text-xs text-white disabled:opacity-50"
                  >
                    <option value="">-- No Replacement (Empty Slot) --</option>
                    {participants
                      .filter((p) => p.id !== participantA?.id && p.id !== participantB?.id)
                      .map((p) => (
                        <option key={p.id} value={p.id}>
                          Substitute: {p.username}
                        </option>
                      ))}
                  </select>
                </div>

                <div className="flex flex-wrap gap-4 text-xs text-white/80">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={removeAwardWalkover}
                      onChange={(e) => setRemoveAwardWalkover(e.target.checked)}
                    />
                    <span>Award walkover to opponent</span>
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={removeDisqualify}
                      onChange={(e) => setRemoveDisqualify(e.target.checked)}
                    />
                    <span>Disqualify participant from tournament</span>
                  </label>
                </div>

                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    disabled={!removeTargetPartId}
                    onClick={() => {
                      setAffectedCascadeMatches([]);
                      setModalError(null);
                      setPendingConfirm({
                        title: 'Remove Player From Match',
                        severity: 'destructive',
                        requirePhrase: 'REMOVE',
                        confirmLabel: 'Remove Player',
                        diffRows: [
                          {
                            label: 'Action',
                            before: 'Active in fixture',
                            after: removeAwardWalkover
                              ? 'Removed + Opponent Walkover'
                              : removeReplacementId
                              ? 'Replaced by substitute'
                              : 'Slot cleared',
                          },
                        ],
                        execute: (reason) =>
                          adminRemoveTournamentPlayerAction({
                            matchId,
                            tournamentId,
                            participantId: removeTargetPartId,
                            expectedVersion: currentVersion ?? null,
                            disqualifyFromTournament: removeDisqualify,
                            awardWalkoverToOpponent: removeAwardWalkover,
                            replacementParticipantId: removeAwardWalkover ? null : removeReplacementId || null,
                            reason,
                          }),
                      });
                    }}
                    className="rounded-full bg-red-600 hover:bg-red-700 text-white text-xs font-bold"
                  >
                    Remove From Match
                  </Button>

                  <div className="w-full basis-full pt-3 mt-2 border-t border-red-500/20 space-y-2.5">
                    <span className="text-[11px] font-bold uppercase text-red-200 block">
                      Temporary Suspension & Player ID Block Controls
                    </span>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <select
                        value={suspendActionMode}
                        onChange={(e) => setSuspendActionMode(e.target.value as any)}
                        className="h-9 rounded-xl border border-white/15 bg-black/40 px-2.5 text-xs text-white"
                      >
                        <option value="temp_suspend">Suspend Tournament Access</option>
                        <option value="block_id">Block Player ID / Account Login</option>
                        <option value="unblock">Restore / Unblock Player</option>
                      </select>
                      <select
                        value={suspendDurationHours}
                        onChange={(e) => setSuspendDurationHours(e.target.value)}
                        disabled={suspendActionMode === 'unblock'}
                        className="h-9 rounded-xl border border-white/15 bg-black/40 px-2.5 text-xs text-white disabled:opacity-50"
                      >
                        <option value="24">Duration: 24 Hours</option>
                        <option value="72">Duration: 3 Days</option>
                        <option value="168">Duration: 7 Days</option>
                        <option value="720">Duration: 30 Days</option>
                        <option value="permanent">Permanent</option>
                      </select>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {[participantA, participantB]
                        .filter((p): p is ParticipantMini => Boolean(p?.user_id))
                        .map((p) => {
                          const label =
                            suspendActionMode === 'unblock'
                              ? `Unblock ${p.username}`
                              : suspendActionMode === 'block_id'
                              ? `Block ID: ${p.username}`
                              : `Suspend ${p.username} (${suspendDurationHours === 'permanent' ? 'Perm' : `${suspendDurationHours}h`})`;
                          return (
                            <Button
                              key={p.id}
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => {
                                const expiryIso =
                                  suspendActionMode === 'unblock' || suspendDurationHours === 'permanent'
                                    ? null
                                    : new Date(Date.now() + Number(suspendDurationHours) * 3600 * 1000).toISOString();
                                setAffectedCascadeMatches([]);
                                setModalError(null);
                                setPendingConfirm({
                                  title: label,
                                  severity: suspendActionMode === 'unblock' ? 'normal' : 'destructive',
                                  requirePhrase: suspendActionMode === 'unblock' ? null : 'CONFIRM',
                                  confirmLabel: label,
                                  diffRows: [
                                    {
                                      label: 'Account / Access',
                                      before: 'Current State',
                                      after:
                                        suspendActionMode === 'unblock'
                                          ? 'Active (Restrictions Lifted)'
                                          : suspendActionMode === 'block_id'
                                          ? `Disabled + Login Blocked (${suspendDurationHours === 'permanent' ? 'Permanent' : `${suspendDurationHours}h`})`
                                          : `Suspended Tournament Access (${suspendDurationHours === 'permanent' ? 'Permanent' : `${suspendDurationHours}h`})`,
                                    },
                                  ],
                                  execute: (reason) =>
                                    adminSuspendPlayerFromMatchCenterAction({
                                      userId: p.user_id!,
                                      tournamentAccessDisabled: suspendActionMode !== 'unblock',
                                      oneVsOneDisabled: suspendActionMode === 'block_id',
                                      loginDisabled: suspendActionMode === 'block_id',
                                      accountStatus:
                                        suspendActionMode === 'unblock'
                                          ? 'active'
                                          : suspendActionMode === 'block_id'
                                          ? 'disabled'
                                          : 'suspended',
                                      expiresAt: expiryIso,
                                      reason,
                                      matchId,
                                      tournamentId,
                                    }),
                                });
                              }}
                              className={`rounded-full text-xs ${
                                suspendActionMode === 'unblock'
                                  ? 'border-emerald-400/40 text-emerald-200 hover:bg-emerald-500/20'
                                  : 'border-red-400/40 text-red-200 hover:bg-red-500/20'
                              }`}
                            >
                              {label}
                            </Button>
                          );
                        })}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* TAB 5: IMMUTABLE AUDIT HISTORY */}
        {activeTab === 'audit' && (
          <div className="space-y-3">
            {auditLogs.length === 0 ? (
              <p className="text-xs text-white/50 italic">No administrative match authority actions recorded yet.</p>
            ) : (
              auditLogs.map((log) => (
                <div key={log.id} className="rounded-2xl border border-white/10 bg-white/5 p-3.5 space-y-2 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Badge className="bg-[#FFFF00]/15 text-[#FFFF00] border border-[#FFFF00]/30 font-mono text-[10px]">
                        {log.action}
                      </Badge>
                      <span className="text-[11px] font-mono text-white/60">Role: {log.admin_role}</span>
                    </div>
                    <span className="text-[11px] text-white/50">{new Date(log.created_at).toLocaleString()}</span>
                  </div>
                  <p className="text-white/90 font-semibold">Reason: {log.reason}</p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px] font-mono">
                    <div className="rounded-xl bg-black/30 p-2 border border-white/5 overflow-x-auto">
                      <span className="text-red-300/80 block mb-1 uppercase text-[9px]">Previous</span>
                      <pre className="text-white/70 whitespace-pre-wrap">{JSON.stringify(log.previous_values, null, 2)}</pre>
                    </div>
                    <div className="rounded-xl bg-black/30 p-2 border border-white/5 overflow-x-auto">
                      <span className="text-emerald-300/80 block mb-1 uppercase text-[9px]">Updated</span>
                      <pre className="text-white/70 whitespace-pre-wrap">{JSON.stringify(log.new_values, null, 2)}</pre>
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </CardContent>

      <MatchAuthorityConfirmModal
        isOpen={Boolean(pendingConfirm)}
        onClose={() => {
          setPendingConfirm(null);
          setAffectedCascadeMatches([]);
          setModalError(null);
        }}
        onConfirm={runWithConfirmation}
        title={pendingConfirm?.title || ''}
        subtitle={pendingConfirm?.subtitle}
        severity={pendingConfirm?.severity}
        diffRows={pendingConfirm?.diffRows}
        affectedMatches={affectedCascadeMatches}
        financialWarning={pendingConfirm?.financialWarning}
        requirePhrase={pendingConfirm?.requirePhrase}
        confirmLabel={pendingConfirm?.confirmLabel}
        isLoading={isExecuting}
        externalError={modalError}
      />
    </Card>
  );
}
