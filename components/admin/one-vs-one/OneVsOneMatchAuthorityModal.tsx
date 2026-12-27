'use client';

import React, { useState, useEffect, useCallback } from 'react';
import {
  X,
  ShieldCheck,
  Edit3,
  PauseCircle,
  PlayCircle,
  RotateCcw,
  Undo2,
  Ban,
  RefreshCw,
  CheckCircle2,
  ExternalLink,
  Trash2,
  Wallet,
  AlertTriangle,
  History,
  Loader2,
  Lock,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import type { AdminRole } from '@/lib/auth/server';
import type { OneVsOneMatchDetail } from '@/types/oneVsOne';
import {
  getMatchAuthorityContextAction,
  adminOneVsOneMatchAction,
  adminOneVsOneFinancialReconcileAction,
  adminIssueWarningAction,
  adminRevokeWarningAction,
  adminSuspendPlayerFromMatchCenterAction,
  adminMatchDisputeInterventionAction,
  type OneVsOneMatchOperation,
} from '@/app/actions/adminMatchAuthorityActions';
import { MatchAuthorityConfirmModal, type DiffRow } from '@/components/admin/MatchAuthorityConfirmModal';

interface OneVsOneMatchAuthorityModalProps {
  match: OneVsOneMatchDetail | null;
  onClose: () => void;
  onSuccess: () => Promise<void> | void;
}

interface PendingOneVsOneConfirm {
  title: string;
  severity: 'normal' | 'warning' | 'destructive';
  requirePhrase?: string | null;
  confirmLabel: string;
  diffRows: DiffRow[];
  financialWarning?: string | null;
  execute: (reason: string) => Promise<{ success: boolean; error?: string; message?: string }>;
}

export function OneVsOneMatchAuthorityModal({
  match,
  onClose,
  onSuccess,
}: OneVsOneMatchAuthorityModalProps) {
  const [tab, setTab] = useState<'scores' | 'lifecycle' | 'evidence' | 'finance' | 'warnings' | 'audit'>('scores');
  const [loading, setLoading] = useState(true);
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
  const [resultsList, setResultsList] = useState<any[]>([]);
  const [disputes, setDisputes] = useState<any[]>([]);
  const [settlement, setSettlement] = useState<any | null>(null);
  const [warnings, setWarnings] = useState<any[]>([]);
  const [auditLogs, setAuditLogs] = useState<any[]>([]);

  const p1 = match?.players?.find((p) => p.player_position === 1);
  const p2 = match?.players?.find((p) => p.player_position === 2);

  const [score1, setScore1] = useState<number>(match?.result?.player_one_score ?? 0);
  const [score2, setScore2] = useState<number>(match?.result?.player_two_score ?? 0);
  const [winnerId, setWinnerId] = useState<string>(match?.result?.claimed_winner_id || '');
  const [reassignP1Id, setReassignP1Id] = useState<string>(p1?.user_id || '');
  const [reassignP2Id, setReassignP2Id] = useState<string>(p2?.user_id || '');

  const [warnUserId, setWarnUserId] = useState<string>(p1?.user_id || '');
  const [warnSeverity, setWarnSeverity] = useState<'minor' | 'major' | 'critical'>('minor');
  const [warnCategory, setWarnCategory] = useState<string>('fake_score_report');
  const [suspendDurationHours, setSuspendDurationHours] = useState<string>('24');
  const [suspendMode, setSuspendMode] = useState<'suspend_1v1' | 'block_id' | 'unblock'>('suspend_1v1');

  const [pendingConfirm, setPendingConfirm] = useState<PendingOneVsOneConfirm | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const [executing, setExecuting] = useState(false);
  const [lastSettlementReceipt, setLastSettlementReceipt] = useState<{
    winnerName: string;
    winnerId: string | null;
    amountInr: number;
    status: string;
    settlementRef: string | null;
    transactionRef: string | null;
    isDryRun: boolean;
    alreadySettled: boolean;
  } | null>(null);

  const loadContext = useCallback(async () => {
    if (!match) return;
    setLoading(true);
    const res = await getMatchAuthorityContextAction({
      matchEngine: 'one_vs_one',
      matchId: match.id,
    });
    if (res.success && res.data) {
      setCallerRole(res.data.callerRole);
      setCaps(res.data.capabilities);
      setResultsList(res.data.submissions);
      setDisputes(res.data.disputes);
      setSettlement(res.data.settlement);
      setWarnings(res.data.warnings);
      setAuditLogs(res.data.auditLogs);
      if (res.data.submissions.length > 0) {
        const r = res.data.submissions[0];
        setScore1(r.player_one_score ?? 0);
        setScore2(r.player_two_score ?? 0);
        setWinnerId(r.claimed_winner_id || '');
      }
    }
    setLoading(false);
  }, [match]);

  useEffect(() => {
    if (match) {
      setReassignP1Id(p1?.user_id || '');
      setReassignP2Id(p2?.user_id || '');
      setWarnUserId(p1?.user_id || p2?.user_id || '');
      setFeedback(null);
      setLastSettlementReceipt(null);
      loadContext();
    }
  }, [match, p1?.user_id, p2?.user_id, loadContext]);

  if (!match) return null;

  const isCompleted = match.status === 'completed';
  const authoritativeWinnerId =
    score1 > score2 ? (p1?.user_id || null) : score2 > score1 ? (p2?.user_id || null) : null;
  const authoritativeWinnerName =
    authoritativeWinnerId === p1?.user_id
      ? p1?.profile?.display_name || 'Player 1'
      : authoritativeWinnerId === p2?.user_id
      ? p2?.profile?.display_name || 'Player 2'
      : 'Official Draw (Entry Refund)';

  const handleConfirmExecute = async (reason: string) => {
    if (!pendingConfirm) return;
    setExecuting(true);
    setModalError(null);
    const res = await pendingConfirm.execute(reason);
    setExecuting(false);
    if (!res.success) {
      setModalError(res.error || 'Action failed.');
      return;
    }
    const settlePayload = (res as any)?.data?.settlement;
    if (settlePayload && settlePayload.success) {
      const wId = settlePayload.winner_id || null;
      const wName =
        wId === p1?.user_id
          ? p1?.profile?.display_name || 'Player 1'
          : wId === p2?.user_id
          ? p2?.profile?.display_name || 'Player 2'
          : 'Draw / Entry Refund';
      setLastSettlementReceipt({
        winnerName: wName,
        winnerId: wId,
        amountInr: Number(settlePayload.amount_inr ?? 0),
        status: settlePayload.status || 'completed',
        settlementRef: settlePayload.settlement_ref || null,
        transactionRef: settlePayload.transaction_ref || null,
        isDryRun: Boolean(settlePayload.is_dry_run),
        alreadySettled: Boolean(settlePayload.already_settled),
      });
    }
    setPendingConfirm(null);
    setFeedback({ type: 'success', message: res.message || '1v1 match updated.' });
    await onSuccess();
    await loadContext();
  };

  const openMatchOp = (
    op: OneVsOneMatchOperation,
    opts?: {
      title?: string;
      severity?: 'normal' | 'warning' | 'destructive';
      requirePhrase?: string | null;
      overrideWinner?: string | null;
      s1?: number | null;
      s2?: number | null;
      removeP1Proof?: boolean;
      removeP2Proof?: boolean;
    }
  ) => {
    const nextS1 = opts?.s1 !== undefined ? opts.s1 : score1;
    const nextS2 = opts?.s2 !== undefined ? opts.s2 : score2;
    const nextWinner = opts?.overrideWinner !== undefined ? opts.overrideWinner : winnerId || null;

    setModalError(null);
    setPendingConfirm({
      title: opts?.title || `1v1 ${op.replaceAll('_', ' ')}`,
      severity: opts?.severity || (['override_result', 'reset', 'reverse_result', 'cancel_and_refund'].includes(op) ? 'destructive' : 'warning'),
      requirePhrase: opts?.requirePhrase ?? (['reset', 'reverse_result', 'cancel_and_refund'].includes(op) ? 'CONFIRM' : null),
      confirmLabel: opts?.title || 'Confirm',
      financialWarning:
        match.match_mode === 'real' && settlement?.status === 'completed'
          ? 'Real-money settlement exists! Reversing or changing the winner will flag settlement for Finance / Super Admin ledger reconciliation.'
          : null,
      diffRows: [
        { label: 'Match Code', before: match.match_code, after: match.match_code },
        { label: 'Status', before: match.status, after: op === 'pause' ? 'paused' : op === 'cancel_and_refund' ? 'cancelled' : op === 'reopen' || op === 'reset' || op === 'reverse_result' ? 'in_progress' : 'completed' },
        ...(nextS1 !== null && nextS2 !== null
          ? [{ label: 'Score', before: `${resultsList[0]?.player_one_score ?? 0}-${resultsList[0]?.player_two_score ?? 0}`, after: `${nextS1}-${nextS2}` }]
          : []),
        {
          label: 'Winner',
          before: resultsList[0]?.claimed_winner_id ? resultsList[0].claimed_winner_id.slice(0, 8) : 'Draw / None',
          after: nextWinner ? nextWinner.slice(0, 8) : 'Draw / None',
        },
      ],
      execute: (reason) =>
        adminOneVsOneMatchAction({
          matchId: match.id,
          operation: op,
          expectedVersion: match.version ?? null,
          playerOneScore: nextS1,
          playerTwoScore: nextS2,
          winnerId: nextWinner,
          removeP1Screenshot: opts?.removeP1Proof ?? false,
          removeP2Screenshot: opts?.removeP2Proof ?? false,
          newP1UserId: op === 'reassign_players' ? reassignP1Id || null : null,
          newP2UserId: op === 'reassign_players' ? reassignP2Id || null : null,
          reason,
        }),
    });
  };

  return (
    <div className="fixed inset-0 z-[99990] flex items-center justify-center p-3 sm:p-4 bg-black/85 backdrop-blur-md">
      <div className="relative w-full max-w-3xl max-h-[92dvh] overflow-y-auto rounded-3xl border border-white/20 bg-[#08081A] text-white shadow-2xl p-5 sm:p-6 space-y-5">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-white/10 pb-3">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <ShieldCheck className="h-5 w-5 text-[#00E676]" />
              <h3 className="text-base sm:text-lg font-black uppercase tracking-wider">
                1v1 Authority Control — <span className="font-mono text-[#00E676]">{match.match_code}</span>
              </h3>
              <Badge className="bg-white/10 text-[#FFFF00] text-[10px] font-mono uppercase">{callerRole}</Badge>
              <Badge className="bg-white/10 text-white text-[10px] uppercase">{match.status}</Badge>
            </div>
            <p className="text-xs text-white/60 mt-1">
              Mode: <span className="uppercase font-bold text-white">{match.match_mode}</span> • Tier: {match.card?.name || 'Standard'} •{' '}
              {p1?.profile?.display_name || 'Player 1'} vs {p2?.profile?.display_name || 'Waiting'}
            </p>
          </div>
          <button type="button" onClick={onClose} className="text-white/50 hover:text-white p-1 cursor-pointer">
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Tabs */}
        <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
          {[
            { id: 'scores', label: 'Scores & Override', icon: Edit3 },
            { id: 'lifecycle', label: 'Lifecycle & Players', icon: RotateCcw },
            { id: 'evidence', label: 'Evidence & Disputes', icon: ExternalLink },
            { id: 'finance', label: 'Finance & Settlement', icon: Wallet },
            { id: 'warnings', label: `Warnings (${warnings.length})`, icon: AlertTriangle },
            { id: 'audit', label: `Audit (${auditLogs.length})`, icon: History },
          ].map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id as any)}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap cursor-pointer ${
                  tab === t.id ? 'bg-[#00E676] text-[#050515]' : 'bg-white/5 text-white/70 hover:text-white'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>

        {feedback && (
          <div
            className={`rounded-2xl border p-3 text-xs font-semibold ${
              feedback.type === 'success'
                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
                : 'border-red-500/40 bg-red-500/10 text-red-200'
            }`}
          >
            {feedback.message}
          </div>
        )}

        {lastSettlementReceipt && (
          <div className="rounded-2xl border border-[#00E676]/40 bg-[#00E676]/10 p-3.5 text-xs space-y-1.5">
            <p className="font-black uppercase tracking-wider text-[#00E676]">
              Verified Wallet Settlement Confirmation
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-white/90">
              <p>Winner: <span className="font-bold text-white">{lastSettlementReceipt.winnerName}</span></p>
              <p>Prize Credited: <span className="font-bold text-[#FFFF00]">₹{lastSettlementReceipt.amountInr}</span></p>
              <p>
                Settlement Status:{' '}
                <span className="font-bold uppercase text-[#00E676]">
                  {lastSettlementReceipt.alreadySettled ? 'Already Settled' : lastSettlementReceipt.status}
                  {lastSettlementReceipt.isDryRun ? ' (Simulated)' : ''}
                </span>
              </p>
              <p className="font-mono text-[11px]">
                Tx Ref: <span className="font-bold text-white">{lastSettlementReceipt.transactionRef || lastSettlementReceipt.settlementRef || 'Recorded'}</span>
              </p>
            </div>
            {lastSettlementReceipt.settlementRef && (
              <p className="text-[10px] font-mono text-white/60">
                Settlement Ref: {lastSettlementReceipt.settlementRef}
              </p>
            )}
          </div>
        )}

        {loading ? (
          <div className="py-12 flex items-center justify-center gap-2 text-xs text-white/60">
            <Loader2 className="h-5 w-5 animate-spin text-[#00E676]" /> Loading authoritative state...
          </div>
        ) : (
          <>
            {/* SCORES & OVERRIDE */}
            {tab === 'scores' && (
              <div className="space-y-4">
                {!caps.canOverrideCompleted && (
                  <div className="rounded-xl border border-white/15 bg-white/5 p-3 text-xs text-white/75 flex items-center gap-2">
                    <Lock className="h-4 w-4 text-[#FFFF00]" />
                    <span>Score overrides are restricted to Admin and Super Admin.</span>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="rounded-2xl border border-white/10 bg-white/5 p-3.5 space-y-2">
                    <label className="text-[11px] font-bold uppercase text-white/60 block">
                      P1 ({p1?.profile?.display_name || 'Player 1'}) Score
                    </label>
                    <Input
                      type="number"
                      min={0}
                      value={score1}
                      onChange={(e) => setScore1(Math.max(0, Number(e.target.value)))}
                      className="bg-black/40 border-white/15 text-white font-mono font-black text-lg"
                    />
                  </div>
                  <div className="rounded-2xl border border-white/10 bg-white/5 p-3.5 space-y-2">
                    <label className="text-[11px] font-bold uppercase text-white/60 block">
                      P2 ({p2?.profile?.display_name || 'Player 2'}) Score
                    </label>
                    <Input
                      type="number"
                      min={0}
                      value={score2}
                      onChange={(e) => setScore2(Math.max(0, Number(e.target.value)))}
                      className="bg-black/40 border-white/15 text-white font-mono font-black text-lg"
                    />
                  </div>
                </div>

                <div>
                  <label className="text-[11px] font-bold uppercase text-white/60 block mb-1.5">
                    {isCompleted ? 'Winner / Outcome Selection' : 'Authoritative Winner & Prize Preview (Derived from Scores)'}
                  </label>
                  {isCompleted ? (
                    <select
                      value={winnerId}
                      onChange={(e) => setWinnerId(e.target.value)}
                      className="w-full h-10 rounded-xl border border-white/15 bg-black/40 px-3 text-xs text-white"
                    >
                      <option value="">Auto from score (Equal = Official Draw)</option>
                      {p1 && <option value={p1.user_id}>{p1.profile?.display_name || p1.user_id} (Player 1)</option>}
                      {p2 && <option value={p2.user_id}>{p2.profile?.display_name || p2.user_id} (Player 2)</option>}
                    </select>
                  ) : (
                    <div className="rounded-xl border border-white/15 bg-black/40 px-3 py-2.5 text-xs text-white flex items-center justify-between gap-2 flex-wrap">
                      <span>
                        Winner: <span className="font-bold text-[#00E676]">{authoritativeWinnerName}</span>
                      </span>
                      <span className="font-mono font-bold text-[#FFFF00]">
                        {authoritativeWinnerId
                          ? match.match_mode === 'real'
                            ? `Wallet Prize: ₹${match.card?.advertised_payout ?? 0}`
                            : `Simulated Prize: ₹${match.card?.advertised_payout ?? 0}`
                          : 'Draw: Entry Refund'}
                      </span>
                    </div>
                  )}
                </div>

                {caps.canOverrideCompleted && (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      onClick={() =>
                        openMatchOp(isCompleted ? 'override_result' : 'force_complete', {
                          title: isCompleted ? 'Override Completed 1v1 Result' : 'Force Complete 1v1 Match & Credit Prize',
                          severity: isCompleted ? 'destructive' : 'warning',
                          overrideWinner: isCompleted ? (winnerId || null) : authoritativeWinnerId,
                        })
                      }
                      className="rounded-full bg-[#00E676] hover:bg-[#00C853] text-[#050515] font-black text-xs uppercase"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5 mr-1.5" />
                      {isCompleted ? 'Override Result' : 'Force Complete & Settle'}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        openMatchOp('override_result', {
                          title: 'Force Official Draw (Refund Eligible)',
                          overrideWinner: null,
                          s1: score1,
                          s2: score1,
                        })
                      }
                      className="rounded-full border-blue-400/40 text-blue-200 hover:bg-blue-500/20 text-xs font-bold"
                    >
                      Declare Draw ({score1}-{score1})
                    </Button>
                  </div>
                )}
              </div>
            )}

            {/* LIFECYCLE & REASSIGN */}
            {tab === 'lifecycle' && (
              <div className="space-y-4">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {caps.canPauseResume && match.status !== 'paused' && !isCompleted && (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => openMatchOp('pause', { title: 'Pause 1v1 Match', severity: 'warning' })}
                      className="rounded-xl border-amber-400/40 text-amber-200 text-xs font-bold gap-1.5"
                    >
                      <PauseCircle className="h-4 w-4" /> Pause
                    </Button>
                  )}
                  {caps.canPauseResume && match.status === 'paused' && (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => openMatchOp('resume', { title: 'Resume 1v1 Match', severity: 'normal' })}
                      className="rounded-xl border-emerald-400/40 text-emerald-200 text-xs font-bold gap-1.5"
                    >
                      <PlayCircle className="h-4 w-4" /> Resume
                    </Button>
                  )}
                  {caps.canLifecycleFull && (
                    <>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => openMatchOp('reopen', { title: 'Reopen 1v1 Match', overrideWinner: null })}
                        className="rounded-xl border-blue-400/40 text-blue-200 text-xs font-bold gap-1.5"
                      >
                        <RotateCcw className="h-4 w-4" /> Reopen
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() =>
                          openMatchOp('reverse_result', {
                            title: 'Reverse 1v1 Result',
                            severity: 'destructive',
                            requirePhrase: 'REVERSE',
                            overrideWinner: null,
                            s1: 0,
                            s2: 0,
                          })
                        }
                        className="rounded-xl border-orange-400/40 text-orange-200 text-xs font-bold gap-1.5"
                      >
                        <Undo2 className="h-4 w-4" /> Reverse Result
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() =>
                          openMatchOp('reset', {
                            title: 'Reset 1v1 Match',
                            severity: 'destructive',
                            requirePhrase: 'RESET',
                            overrideWinner: null,
                            s1: 0,
                            s2: 0,
                          })
                        }
                        className="rounded-xl border-red-400/40 text-red-200 text-xs font-bold gap-1.5"
                      >
                        <RefreshCw className="h-4 w-4" /> Reset
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() =>
                          openMatchOp('cancel_and_refund', {
                            title: 'Cancel 1v1 Match',
                            severity: 'destructive',
                            requirePhrase: 'CANCEL',
                            overrideWinner: null,
                          })
                        }
                        className="rounded-xl border-red-500/50 bg-red-600/20 text-red-200 text-xs font-bold gap-1.5"
                      >
                        <Ban className="h-4 w-4" /> Cancel Match
                      </Button>
                    </>
                  )}
                </div>

                {caps.canLifecycleFull && (
                  <div className="rounded-2xl border border-white/10 bg-white/5 p-3.5 space-y-3">
                    <h4 className="text-xs font-black uppercase text-white/80">Reassign Players (User UUID)</h4>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <Input
                        value={reassignP1Id}
                        onChange={(e) => setReassignP1Id(e.target.value)}
                        placeholder="Player 1 User UUID"
                        className="bg-black/40 border-white/15 text-xs font-mono text-white"
                      />
                      <Input
                        value={reassignP2Id}
                        onChange={(e) => setReassignP2Id(e.target.value)}
                        placeholder="Player 2 User UUID"
                        className="bg-black/40 border-white/15 text-xs font-mono text-white"
                      />
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => openMatchOp('reassign_players', { title: 'Reassign 1v1 Players', severity: 'warning' })}
                      className="rounded-full bg-white text-[#050515] font-black text-xs uppercase"
                    >
                      Save Reassignment
                    </Button>
                  </div>
                )}
              </div>
            )}

            {/* EVIDENCE & DISPUTES */}
            {tab === 'evidence' && (
              <div className="space-y-4">
                {resultsList.length === 0 ? (
                  <p className="text-xs text-white/50 italic">No result submission yet.</p>
                ) : (
                  resultsList.map((r) => (
                    <div key={r.id} className="rounded-2xl border border-white/10 bg-white/5 p-4 space-y-3 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="font-bold">Score: {r.player_one_score} - {r.player_two_score}</span>
                        <Badge className="bg-white/10 text-white">{r.status}</Badge>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {r.screenshot_signed_url && (
                          <>
                            <Button asChild size="sm" variant="outline" className="rounded-full border-white/20 text-xs">
                              <a href={r.screenshot_signed_url} target="_blank" rel="noreferrer">View P1 Screenshot</a>
                            </Button>
                            {caps.canModerateEvidence && (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                onClick={() => openMatchOp('manage_evidence', { title: 'Remove P1 Screenshot', removeP1Proof: true })}
                                className="rounded-full border-red-400/40 text-red-200 text-xs"
                              >
                                <Trash2 className="h-3 w-3 mr-1" /> Remove P1 Proof
                              </Button>
                            )}
                          </>
                        )}
                        {r.opponent_screenshot_signed_url && (
                          <>
                            <Button asChild size="sm" variant="outline" className="rounded-full border-white/20 text-xs">
                              <a href={r.opponent_screenshot_signed_url} target="_blank" rel="noreferrer">View P2 Screenshot</a>
                            </Button>
                            {caps.canModerateEvidence && (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                onClick={() => openMatchOp('manage_evidence', { title: 'Remove P2 Screenshot', removeP2Proof: true })}
                                className="rounded-full border-red-400/40 text-red-200 text-xs"
                              >
                                <Trash2 className="h-3 w-3 mr-1" /> Remove P2 Proof
                              </Button>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  ))
                )}

                {disputes.map((d) => (
                  <div key={d.id} className="rounded-2xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-amber-300 uppercase">{d.reason}</span>
                      <Badge className="bg-black/40 text-white">{d.status}</Badge>
                    </div>
                    <p className="text-white/80">{d.description}</p>
                    {d.evidence_signed_url && (
                      <a href={d.evidence_signed_url} target="_blank" rel="noreferrer" className="text-[#00E676] underline inline-block">
                        Open Dispute Proof
                      </a>
                    )}
                    {caps.canModerateEvidence && !['resolved', 'dismissed'].includes(d.status) && (
                      <div className="flex flex-wrap gap-2 pt-1">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            setModalError(null);
                            setPendingConfirm({
                              title: 'Investigate 1v1 Dispute',
                              severity: 'normal',
                              confirmLabel: 'Mark Under Review',
                              diffRows: [{ label: 'Status', before: d.status, after: 'under_review' }],
                              execute: (reason) =>
                                adminMatchDisputeInterventionAction({
                                  matchEngine: 'one_vs_one',
                                  disputeId: d.id,
                                  matchId: match.id,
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
                            setModalError(null);
                            setPendingConfirm({
                              title: 'Request Additional 1v1 Proof',
                              severity: 'warning',
                              confirmLabel: 'Request Proof & Notify',
                              diffRows: [{ label: 'Action', before: d.status, after: 'Players Notified for Proof' }],
                              execute: (reason) =>
                                adminMatchDisputeInterventionAction({
                                  matchEngine: 'one_vs_one',
                                  disputeId: d.id,
                                  matchId: match.id,
                                  action: 'request_proof',
                                  targetUserIds: [p1?.user_id || '', p2?.user_id || ''].filter(Boolean),
                                  reason,
                                }),
                            });
                          }}
                          className="rounded-full border-amber-400/40 text-amber-200 text-xs h-7"
                        >
                          Request Proof
                        </Button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* FINANCE & SETTLEMENT RECONCILIATION */}
            {tab === 'finance' && (
              <div className="space-y-4">
                <div className="rounded-2xl border border-white/10 bg-white/5 p-4 text-xs space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-white/60 uppercase font-bold">Settlement Status</span>
                    <Badge className="bg-white/10 text-[#00E676] font-mono uppercase">
                      {settlement?.status || 'none'}
                    </Badge>
                  </div>
                  <p className="text-white/80">
                    Mode: <span className="font-bold uppercase">{match.match_mode}</span> • Amount: ₹{settlement?.amount_inr ?? 0}
                  </p>
                  {settlement?.failure_reason && (
                    <p className="text-amber-300">Note: {settlement.failure_reason}</p>
                  )}
                </div>

                {caps.canReconcileFinancials ? (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => {
                        setModalError(null);
                        setPendingConfirm({
                          title: 'Reconcile 1v1 Winner & Wallet Ledger',
                          severity: 'destructive',
                          requirePhrase: 'RECONCILE',
                          confirmLabel: 'Reconcile Financials',
                          diffRows: [
                            { label: 'Settlement Status', before: settlement?.status || 'none', after: 'completed (reconciled)' },
                          ],
                          execute: (reason) =>
                            adminOneVsOneFinancialReconcileAction({
                              matchId: match.id,
                              action: 'reconcile_winner_change',
                              reason,
                            }),
                        });
                      }}
                      className="rounded-full bg-[#00E676] hover:bg-[#00C853] text-[#050515] font-black text-xs uppercase"
                    >
                      Reconcile Winner Payout
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setModalError(null);
                        setPendingConfirm({
                          title: 'Reverse Prize & Refund Real Entry Fees',
                          severity: 'destructive',
                          requirePhrase: 'REFUND',
                          confirmLabel: 'Reverse & Refund',
                          diffRows: [
                            { label: 'Financial Action', before: settlement?.status || 'none', after: 'Cancelled + Entry Refunded' },
                          ],
                          execute: (reason) =>
                            adminOneVsOneFinancialReconcileAction({
                              matchId: match.id,
                              action: 'reverse_prize_and_refund_entries',
                              reason,
                            }),
                        });
                      }}
                      className="rounded-full border-red-400/40 text-red-200 hover:bg-red-500/20 font-bold text-xs"
                    >
                      Reverse Prize & Refund Entries
                    </Button>
                  </div>
                ) : (
                  <p className="text-xs text-white/55">Financial ledger reconciliation requires Finance Admin or Super Admin role.</p>
                )}
              </div>
            )}

            {/* PLAYER WARNINGS */}
            {tab === 'warnings' && (
              <div className="space-y-4">
                {caps.canIssueWarnings && (
                  <div className="rounded-2xl border border-white/10 bg-white/5 p-3.5 space-y-3">
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <select
                        value={warnUserId}
                        onChange={(e) => setWarnUserId(e.target.value)}
                        className="h-9 rounded-xl border border-white/15 bg-black/40 px-2.5 text-xs text-white"
                      >
                        {p1 && <option value={p1.user_id}>{p1.profile?.display_name || 'Player 1'}</option>}
                        {p2 && <option value={p2.user_id}>{p2.profile?.display_name || 'Player 2'}</option>}
                      </select>
                      <select
                        value={warnSeverity}
                        onChange={(e) => setWarnSeverity(e.target.value as any)}
                        className="h-9 rounded-xl border border-white/15 bg-black/40 px-2.5 text-xs text-white"
                      >
                        <option value="minor">Minor</option>
                        <option value="major">Major</option>
                        <option value="critical">Critical</option>
                      </select>
                      <select
                        value={warnCategory}
                        onChange={(e) => setWarnCategory(e.target.value)}
                        className="h-9 rounded-xl border border-white/15 bg-black/40 px-2.5 text-xs text-white"
                      >
                        <option value="fake_score_report">Fake Score / Proof</option>
                        <option value="unsportsmanlike_conduct">Conduct</option>
                        <option value="lag_abuse">Exploit / Lag</option>
                      </select>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        size="sm"
                        disabled={!warnUserId}
                        onClick={() => {
                          setModalError(null);
                          setPendingConfirm({
                            title: 'Issue 1v1 Player Warning',
                            severity: 'warning',
                            confirmLabel: 'Issue Warning',
                            diffRows: [{ label: 'Warning', before: 'None', after: `${warnSeverity} (${warnCategory})` }],
                            execute: (reason) =>
                              adminIssueWarningAction({
                                userId: warnUserId,
                                matchEngine: 'one_vs_one',
                                matchId: match.id,
                                severity: warnSeverity,
                                category: warnCategory,
                                reason,
                              }),
                          });
                        }}
                        className="rounded-full bg-[#FFFF00] text-[#050515] font-black text-xs"
                      >
                        Issue Warning
                      </Button>

                      {caps.canRemoveOrSuspendPlayers && warnUserId && (
                        <div className="w-full basis-full pt-2 mt-2 border-t border-white/10 flex flex-wrap items-center gap-2">
                          <select
                            value={suspendMode}
                            onChange={(e) => setSuspendMode(e.target.value as any)}
                            className="h-8 rounded-xl border border-white/15 bg-black/40 px-2 text-xs text-white"
                          >
                            <option value="suspend_1v1">Suspend 1v1 Access</option>
                            <option value="block_id">Block Player ID / Login</option>
                            <option value="unblock">Restore / Unblock</option>
                          </select>
                          <select
                            value={suspendDurationHours}
                            onChange={(e) => setSuspendDurationHours(e.target.value)}
                            disabled={suspendMode === 'unblock'}
                            className="h-8 rounded-xl border border-white/15 bg-black/40 px-2 text-xs text-white disabled:opacity-50"
                          >
                            <option value="24">24 Hours</option>
                            <option value="72">3 Days</option>
                            <option value="168">7 Days</option>
                            <option value="permanent">Permanent</option>
                          </select>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              const expiryIso =
                                suspendMode === 'unblock' || suspendDurationHours === 'permanent'
                                  ? null
                                  : new Date(Date.now() + Number(suspendDurationHours) * 3600 * 1000).toISOString();
                              setModalError(null);
                              setPendingConfirm({
                                title:
                                  suspendMode === 'unblock'
                                    ? 'Restore Player Access'
                                    : suspendMode === 'block_id'
                                    ? 'Block Player ID & Login'
                                    : 'Temporarily Suspend 1v1 Access',
                                severity: suspendMode === 'unblock' ? 'normal' : 'destructive',
                                requirePhrase: suspendMode === 'unblock' ? null : 'CONFIRM',
                                confirmLabel: 'Apply Sanction',
                                diffRows: [
                                  {
                                    label: 'Sanction',
                                    before: 'Current State',
                                    after: `${suspendMode} (${suspendDurationHours})`,
                                  },
                                ],
                                execute: (reason) =>
                                  adminSuspendPlayerFromMatchCenterAction({
                                    userId: warnUserId,
                                    tournamentAccessDisabled: suspendMode === 'block_id',
                                    oneVsOneDisabled: suspendMode !== 'unblock',
                                    loginDisabled: suspendMode === 'block_id',
                                    accountStatus:
                                      suspendMode === 'unblock'
                                        ? 'active'
                                        : suspendMode === 'block_id'
                                        ? 'disabled'
                                        : 'suspended',
                                    expiresAt: expiryIso,
                                    reason,
                                    matchId: match.id,
                                  }),
                              });
                            }}
                            className={`rounded-full text-xs ${
                              suspendMode === 'unblock'
                                ? 'border-emerald-400/40 text-emerald-200'
                                : 'border-red-400/40 text-red-200'
                            }`}
                          >
                            Apply Sanction
                          </Button>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {warnings.map((w) => (
                  <div key={w.id} className="rounded-xl border border-white/10 bg-white/5 p-3 flex items-center justify-between text-xs">
                    <div>
                      <Badge className="mr-2 bg-white/10">{w.status} • {w.severity}</Badge>
                      <span>{w.reason}</span>
                    </div>
                    {caps.canIssueWarnings && w.status === 'active' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setModalError(null);
                          setPendingConfirm({
                            title: 'Revoke Warning',
                            severity: 'normal',
                            confirmLabel: 'Revoke',
                            diffRows: [{ label: 'Status', before: 'active', after: 'revoked' }],
                            execute: (reason) => adminRevokeWarningAction({ warningId: w.id, reason, matchId: match.id }),
                          });
                        }}
                        className="rounded-full border-white/20 text-xs"
                      >
                        Revoke
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* AUDIT LOGS */}
            {tab === 'audit' && (
              <div className="space-y-2.5">
                {auditLogs.length === 0 ? (
                  <p className="text-xs text-white/50 italic">No administrative actions recorded yet.</p>
                ) : (
                  auditLogs.map((log) => (
                    <div key={log.id} className="rounded-2xl border border-white/10 bg-white/5 p-3 text-xs space-y-1">
                      <div className="flex items-center justify-between">
                        <Badge className="bg-[#00E676]/20 text-[#00E676] font-mono text-[10px]">{log.action}</Badge>
                        <span className="text-white/50">{new Date(log.created_at).toLocaleString()}</span>
                      </div>
                      <p className="font-semibold text-white/90">Reason: {log.reason}</p>
                      <pre className="text-[10px] font-mono text-white/60 overflow-x-auto bg-black/30 p-2 rounded-lg">
                        {JSON.stringify({ previous: log.previous_values, updated: log.new_values }, null, 2)}
                      </pre>
                    </div>
                  ))
                )}
              </div>
            )}
          </>
        )}

        <MatchAuthorityConfirmModal
          isOpen={Boolean(pendingConfirm)}
          onClose={() => {
            setPendingConfirm(null);
            setModalError(null);
          }}
          onConfirm={handleConfirmExecute}
          title={pendingConfirm?.title || ''}
          severity={pendingConfirm?.severity}
          diffRows={pendingConfirm?.diffRows}
          financialWarning={pendingConfirm?.financialWarning}
          requirePhrase={pendingConfirm?.requirePhrase}
          confirmLabel={pendingConfirm?.confirmLabel}
          isLoading={executing}
          externalError={modalError}
        />
      </div>
    </div>
  );
}
