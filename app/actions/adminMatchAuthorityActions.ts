'use server';

import { revalidatePath } from 'next/cache';
import { requireAllowedAdminRoles, type AdminRole } from '@/lib/auth/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { invalidatePlayerDashboardCache } from '@/services/playerDashboardService';
import { invalidateWalletCache } from '@/services/walletService';
import { reEvaluateMatchPredictionsAdmin } from '@/services/predictionService';

export type TournamentMatchOperation =
  | 'start_live'
  | 'update_live_score'
  | 'force_complete'
  | 'override_completed'
  | 'pause'
  | 'resume'
  | 'reopen'
  | 'reset'
  | 'cancel'
  | 'reverse_result'
  | 'reassign_players'
  | 'set_walkover'
  | 'set_forfeit'
  | 'set_draw';

export type OneVsOneMatchOperation =
  | 'edit_scores'
  | 'override_result'
  | 'force_complete'
  | 'pause'
  | 'resume'
  | 'reopen'
  | 'reset'
  | 'cancel_and_refund'
  | 'reverse_result'
  | 'reassign_players'
  | 'manage_evidence';

export interface AuthorityActionResult<T = any> {
  success: boolean;
  code?: string;
  error?: string;
  message?: string;
  data?: T;
  affectedMatches?: any[];
}

const TOURNAMENT_FULL_AUTHORITY_OPS = new Set<TournamentMatchOperation>([
  'override_completed',
  'reopen',
  'reset',
  'cancel',
  'reverse_result',
  'reassign_players',
  'set_forfeit',
  'set_draw',
]);

const ONE_VS_ONE_FULL_AUTHORITY_OPS = new Set<OneVsOneMatchOperation>([
  'edit_scores',
  'override_result',
  'force_complete',
  'reopen',
  'reset',
  'cancel_and_refund',
  'reverse_result',
  'reassign_players',
]);

function revalidateMatchPaths(tournamentId?: string | null, matchId?: string | null) {
  invalidatePlayerDashboardCache();
  const paths = [
    '/admin/matches',
    '/admin/one-vs-one',
    '/admin/payouts',
    '/admin/finance',
    '/dashboard',
    '/dashboard/matches',
    '/dashboard/wallet',
  ];
  if (matchId) {
    paths.push(`/admin/matches/${matchId}`, `/matches/${matchId}`, `/live/${matchId}`);
  }
  if (tournamentId) {
    paths.push(
      `/admin/tournaments/${tournamentId}`,
      `/admin/tournaments/${tournamentId}/matches`,
      `/admin/tournaments/${tournamentId}/bracket`,
      `/admin/tournaments/${tournamentId}/disputes`,
      `/admin/tournaments/${tournamentId}/schedule`,
      `/tournaments/${tournamentId}`
    );
    if (matchId) {
      paths.push(`/admin/tournaments/${tournamentId}/matches/${matchId}`);
    }
  }
  for (const p of paths) {
    try {
      revalidatePath(p);
    } catch {
      // Non-fatal outside request cache context (e.g. CLI test runs)
    }
  }
}

/**
 * Loads full Admin Match Authority context (submissions, signed proofs, disputes,
 * player warnings, tournament prize status, audit history, and caller permissions).
 */
export async function getMatchAuthorityContextAction(params: {
  matchEngine: 'tournament' | 'one_vs_one';
  matchId: string;
  tournamentId?: string | null;
}): Promise<AuthorityActionResult<{
  callerRole: AdminRole;
  capabilities: {
    canOverrideCompleted: boolean;
    canLifecycleFull: boolean;
    canPauseResume: boolean;
    canModerateEvidence: boolean;
    canIssueWarnings: boolean;
    canRemoveOrSuspendPlayers: boolean;
    canReconcileFinancials: boolean;
  };
  auditLogs: any[];
  submissions: any[];
  disputes: any[];
  warnings: any[];
  prizeDistributions: any[];
  settlement: any | null;
  participants: any[];
}>> {
  try {
    const { role } = await requireAllowedAdminRoles([
      'super_admin',
      'admin',
      'moderator',
      'finance_admin',
    ]);
    const adminClient = createAdminClient();

    const signUrl = async (raw?: string | null): Promise<string | null> => {
      if (!raw) return null;
      if (raw.startsWith('http')) return raw;
      try {
        const { data } = await adminClient.storage.from('payment-proofs').createSignedUrl(raw, 3600);
        return data?.signedUrl || null;
      } catch {
        return null;
      }
    };

    const [auditRes, warningsRes] = await Promise.all([
      (adminClient.from('match_admin_audit_logs') as any)
        .select('*')
        .eq('match_engine', params.matchEngine)
        .eq('match_id', params.matchId)
        .order('created_at', { ascending: false })
        .limit(50),
      (adminClient.from('player_warnings') as any)
        .select('*')
        .eq('match_engine', params.matchEngine)
        .eq('match_id', params.matchId)
        .order('created_at', { ascending: false })
        .limit(30),
    ]);

    let submissions: any[] = [];
    let disputes: any[] = [];
    let prizeDistributions: any[] = [];
    let settlement: any | null = null;
    let participants: any[] = [];

    if (params.matchEngine === 'tournament') {
      const [subRes, dispRes] = await Promise.all([
        (adminClient.from('match_submissions') as any)
          .select('*')
          .eq('match_id', params.matchId)
          .order('created_at', { ascending: false }),
        (adminClient.from('match_disputes') as any)
          .select('*')
          .eq('match_id', params.matchId)
          .order('created_at', { ascending: false }),
      ]);
      submissions = await Promise.all(
        (subRes.data || []).map(async (s: any) => ({
          ...s,
          screenshot_signed_url: await signUrl(s.screenshot_url),
        }))
      );
      disputes = await Promise.all(
        (dispRes.data || []).map(async (d: any) => ({
          ...d,
          evidence_signed_url: await signUrl(d.evidence_url),
          reporter_screenshot_signed_url: await signUrl(d.reporter_screenshot_url),
          opponent_screenshot_signed_url: await signUrl(d.opponent_screenshot_url),
        }))
      );

      if (params.tournamentId) {
        const [prizeRes, partRes] = await Promise.all([
          (adminClient.from('prize_distributions') as any)
            .select('id, distribution_reference, player_id, participant_id, position, position_title, prize_amount_inr, status, approved_at, notes')
            .eq('tournament_id', params.tournamentId)
            .order('position', { ascending: true }),
          (adminClient.from('participants') as any)
            .select('id, user_id, username, status, seed_number')
            .eq('tournament_id', params.tournamentId)
            .order('username', { ascending: true }),
        ]);
        prizeDistributions = prizeRes.data || [];
        participants = partRes.data || [];
      }
    } else {
      const [resRes, dispRes, settRes] = await Promise.all([
        (adminClient.from('one_vs_one_results') as any)
          .select('*')
          .eq('match_id', params.matchId),
        (adminClient.from('one_vs_one_disputes') as any)
          .select('*')
          .eq('match_id', params.matchId)
          .order('created_at', { ascending: false }),
        (adminClient.from('one_vs_one_settlements') as any)
          .select('*')
          .eq('match_id', params.matchId)
          .maybeSingle(),
      ]);

      submissions = await Promise.all(
        (resRes.data || []).map(async (r: any) => ({
          ...r,
          screenshot_signed_url: await signUrl(r.screenshot_url),
          opponent_screenshot_signed_url: await signUrl(r.opponent_screenshot_url),
        }))
      );
      disputes = await Promise.all(
        (dispRes.data || []).map(async (d: any) => ({
          ...d,
          evidence_signed_url: await signUrl(d.evidence_url),
        }))
      );
      settlement = settRes.data || null;
    }

    return {
      success: true,
      data: {
        callerRole: role,
        capabilities: {
          canOverrideCompleted: role === 'super_admin' || role === 'admin',
          canLifecycleFull: role === 'super_admin' || role === 'admin',
          canPauseResume: role === 'super_admin' || role === 'admin' || role === 'moderator',
          canModerateEvidence: role === 'super_admin' || role === 'admin' || role === 'moderator',
          canIssueWarnings: role === 'super_admin' || role === 'admin' || role === 'moderator',
          canRemoveOrSuspendPlayers: role === 'super_admin' || role === 'admin',
          canReconcileFinancials: role === 'super_admin' || role === 'finance_admin',
        },
        auditLogs: auditRes.data || [],
        submissions,
        disputes,
        warnings: warningsRes.data || [],
        prizeDistributions,
        settlement,
        participants,
      },
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to load match authority context.' };
  }
}

/**
 * Full Server-Authoritative Tournament Match Control (scores, overrides, lifecycle, cascade).
 */
export async function adminTournamentMatchAction(params: {
  matchId: string;
  tournamentId?: string | null;
  operation: TournamentMatchOperation;
  expectedVersion?: number | null;
  scoreA?: number | null;
  scoreB?: number | null;
  penaltyScoreA?: number | null;
  penaltyScoreB?: number | null;
  decidedBy?: 'normal' | 'penalties' | 'extra_time' | 'forfeit' | 'walkover' | 'draw' | 'admin_override' | null;
  winnerId?: string | null;
  participantA?: string | null;
  participantB?: string | null;
  reason: string;
  notes?: string | null;
  cascadeDownstream?: boolean;
  idempotencyKey?: string | null;
}): Promise<AuthorityActionResult> {
  try {
    const allowed: AdminRole[] = TOURNAMENT_FULL_AUTHORITY_OPS.has(params.operation)
      ? ['super_admin', 'admin']
      : ['super_admin', 'admin', 'moderator'];
    const { user: adminUser } = await requireAllowedAdminRoles(allowed);

    const cleanReason = (params.reason || '').trim();
    if (cleanReason.length < 3) {
      return { success: false, error: 'An administrative reason (minimum 3 characters) is required.' };
    }

    const adminClient = createAdminClient();
    const { data, error } = await (adminClient.rpc as any)('admin_manage_tournament_match', {
      p_admin_id: adminUser.id,
      p_match_id: params.matchId,
      p_operation: params.operation,
      p_expected_version: params.expectedVersion ?? null,
      p_score_a: params.scoreA ?? null,
      p_score_b: params.scoreB ?? null,
      p_penalty_score_a: params.penaltyScoreA ?? null,
      p_penalty_score_b: params.penaltyScoreB ?? null,
      p_decided_by: params.decidedBy ?? null,
      p_winner_id: params.winnerId ?? null,
      p_participant_a: params.participantA ?? null,
      p_participant_b: params.participantB ?? null,
      p_reason: cleanReason,
      p_notes: params.notes ?? null,
      p_cascade_downstream: params.cascadeDownstream ?? false,
      p_idempotency_key: params.idempotencyKey ?? null,
    });

    if (error) {
      return { success: false, error: error.message || 'Database rejected match authority action.' };
    }

    if (!data?.success) {
      return {
        success: false,
        code: data?.code,
        error: data?.error || 'Match authority action failed.',
        affectedMatches: data?.affected_matches,
      };
    }

    // Re-evaluate predictions for the updated match (and downstream reset predictions handled in SQL)
    try {
      await reEvaluateMatchPredictionsAdmin(params.matchId, adminClient);
    } catch (predErr) {
      console.warn('[adminTournamentMatchAction] Prediction re-evaluation warning:', predErr);
    }

    const tId = data.tournament_id || params.tournamentId;
    revalidateMatchPaths(tId, params.matchId);

    return {
      success: true,
      data,
      message: `Match updated (${params.operation.replaceAll('_', ' ')}) successfully.`,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Internal error updating tournament match.' };
  }
}

/**
 * Moderate / Replace / Remove a player score submission or screenshot proof (preserving audit history).
 */
export async function adminTournamentSubmissionAction(params: {
  submissionId: string;
  matchId: string;
  tournamentId?: string | null;
  action: 'replace' | 'remove_submission' | 'remove_screenshot';
  myScore?: number | null;
  opponentScore?: number | null;
  screenshotUrl?: string | null;
  reason: string;
}): Promise<AuthorityActionResult> {
  try {
    const { user: adminUser } = await requireAllowedAdminRoles(['super_admin', 'admin', 'moderator']);
    const adminClient = createAdminClient();

    const { data, error } = await (adminClient.rpc as any)('admin_manage_match_submission', {
      p_admin_id: adminUser.id,
      p_submission_id: params.submissionId,
      p_action: params.action,
      p_my_score: params.myScore ?? null,
      p_opponent_score: params.opponentScore ?? null,
      p_screenshot_url: params.screenshotUrl ?? null,
      p_reason: params.reason.trim(),
    });

    if (error || !data?.success) {
      return { success: false, error: error?.message || data?.error || 'Submission update failed.' };
    }

    revalidateMatchPaths(params.tournamentId, params.matchId);
    return { success: true, data, message: 'Submission record updated with full audit log.' };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to modify submission.' };
  }
}

/**
 * Reassigns a single bracket slot safely via Server Action (replaces browser-direct overrideMatchSlot).
 */
export async function adminReassignBracketSlotAction(params: {
  matchId: string;
  tournamentId: string;
  slot: 'participant_a' | 'participant_b';
  newParticipantId: string | null;
  expectedVersion?: number | null;
  reason: string;
}): Promise<AuthorityActionResult> {
  try {
    const { role } = await requireAllowedAdminRoles(['super_admin', 'admin']);
    const adminClient = createAdminClient();

    const { data: match, error: mErr } = await (adminClient.from('matches') as any)
      .select('id, participant_a, participant_b, version')
      .eq('id', params.matchId)
      .single();

    if (mErr || !match) {
      return { success: false, error: 'Match not found.' };
    }

    const nextA = params.slot === 'participant_a' ? params.newParticipantId : match.participant_a;
    const nextB = params.slot === 'participant_b' ? params.newParticipantId : match.participant_b;

    return await adminTournamentMatchAction({
      matchId: params.matchId,
      tournamentId: params.tournamentId,
      operation: 'reassign_players',
      expectedVersion: params.expectedVersion ?? match.version,
      participantA: nextA,
      participantB: nextB,
      reason: params.reason || `Manual bracket slot override (${role})`,
      cascadeDownstream: true,
    });
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to reassign bracket slot.' };
  }
}

/**
 * Finance Admin / Super Admin: Reconciles tournament prize distributions & unpaid payouts after match overrides.
 */
export async function adminReconcileTournamentPrizesAction(params: {
  tournamentId: string;
  positions?: number[];
  reason: string;
}): Promise<AuthorityActionResult> {
  try {
    const { user: adminUser, role } = await requireAllowedAdminRoles(['super_admin', 'finance_admin']);
    const adminClient = createAdminClient();

    // Respect configured high-value / Super Admin financial reversal threshold if enabled
    if (role !== 'super_admin') {
      const [{ data: settingsRow }, { data: awardedRows }] = await Promise.all([
        (adminClient.from('site_settings') as any)
          .select('value')
          .eq('key', 'global_financial_controls')
          .maybeSingle(),
        (adminClient.from('prize_distributions') as any)
          .select('prize_amount_inr')
          .eq('tournament_id', params.tournamentId)
          .eq('status', 'awarded'),
      ]);
      const thresholdInr = Number(settingsRow?.value?.high_value_adjustment_threshold_inr ?? 5000);
      const totalInr = (awardedRows || []).reduce((acc: number, r: any) => acc + Number(r.prize_amount_inr || 0), 0);
      if (settingsRow?.value?.require_super_admin_for_reversals || (thresholdInr > 0 && totalInr >= thresholdInr)) {
        return {
          success: false,
          code: 'SUPER_ADMIN_APPROVAL_REQUIRED',
          error: `Reconciliation exceeds configured threshold (₹${thresholdInr}) or requires Super Admin authorization.`,
        };
      }
    }

    const { data, error } = await (adminClient.rpc as any)('admin_reconcile_tournament_prizes', {
      p_admin_id: adminUser.id,
      p_tournament_id: params.tournamentId,
      p_positions: params.positions && params.positions.length > 0 ? params.positions : [1, 2, 3],
      p_reason: params.reason.trim(),
    });

    if (error || !data?.success) {
      return { success: false, error: error?.message || data?.error || 'Prize reconciliation failed.' };
    }

    invalidateWalletCache();
    revalidateMatchPaths(params.tournamentId, null);

    const conflictMsg = data.requires_manual_paid_recovery
      ? ` ${data.paid_conflicts?.length || 0} already-PAID payout(s) require manual two-person wallet recovery.`
      : '';

    return {
      success: true,
      data,
      message: `Cancelled ${data.cancelled_count} unpaid/pending prize allocation(s).${conflictMsg}`,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to reconcile tournament prizes.' };
  }
}

/**
 * Full Server-Authoritative 1v1 Match Control (scores, overrides, lifecycle, evidence, player reassign).
 */
export async function adminOneVsOneMatchAction(params: {
  matchId: string;
  operation: OneVsOneMatchOperation;
  expectedVersion?: number | null;
  playerOneScore?: number | null;
  playerTwoScore?: number | null;
  winnerId?: string | null;
  removeP1Screenshot?: boolean;
  removeP2Screenshot?: boolean;
  newP1UserId?: string | null;
  newP2UserId?: string | null;
  reason: string;
  idempotencyKey?: string | null;
}): Promise<AuthorityActionResult> {
  try {
    const allowed: AdminRole[] = ONE_VS_ONE_FULL_AUTHORITY_OPS.has(params.operation)
      ? ['super_admin', 'admin']
      : ['super_admin', 'admin', 'moderator'];
    const { user: adminUser } = await requireAllowedAdminRoles(allowed);

    const cleanReason = (params.reason || '').trim();
    if (cleanReason.length < 3) {
      return { success: false, error: 'Reason (minimum 3 characters) is required.' };
    }

    const adminClient = createAdminClient();
    const { data, error } = await (adminClient.rpc as any)('admin_manage_one_vs_one_match', {
      p_admin_id: adminUser.id,
      p_match_id: params.matchId,
      p_operation: params.operation,
      p_expected_version: params.expectedVersion ?? null,
      p_player_one_score: params.playerOneScore ?? null,
      p_player_two_score: params.playerTwoScore ?? null,
      p_winner_id: params.winnerId ?? null,
      p_remove_p1_screenshot: params.removeP1Screenshot ?? false,
      p_remove_p2_screenshot: params.removeP2Screenshot ?? false,
      p_new_p1_user_id: params.newP1UserId ?? null,
      p_new_p2_user_id: params.newP2UserId ?? null,
      p_reason: cleanReason,
      p_idempotency_key: params.idempotencyKey ?? null,
    });

    if (error || !data?.success) {
      const isSettlementFailure = data?.code === 'SETTLEMENT_FAILED';
      return {
        success: false,
        code: data?.code,
        error: isSettlementFailure
          ? "Match finalization failed: Winner's prize could not be credited. Please retry or investigate the settlement."
          : error?.message || data?.error || '1v1 match action failed.',
      };
    }

    invalidateWalletCache();
    revalidateMatchPaths(null, params.matchId);
    const settlement = data.settlement;
    let successMsg = `1v1 match updated (${params.operation.replaceAll('_', ' ')}) successfully.`;
    if (data.financial_reconciliation_required) {
      successMsg = '1v1 match updated. Settlement flagged for Finance Admin / Super Admin financial reconciliation.';
    } else if (settlement?.already_settled) {
      successMsg = `Match already finalized and settled (${settlement.settlement_ref || 'completed'}). No duplicate credit issued.`;
    } else if (settlement?.success && settlement?.amount_inr > 0) {
      successMsg = `Match finalized and prize ₹${settlement.amount_inr} credited (${settlement.transaction_ref || settlement.settlement_ref}).`;
    } else if (settlement?.success) {
      successMsg = `Match finalized and settlement completed (${settlement.settlement_ref || 'completed'}).`;
    }

    return {
      success: true,
      data,
      message: successMsg,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to update 1v1 match.' };
  }
}

/**
 * Finance Admin / Super Admin: Reconciles 1v1 real-mode prize payouts & entry refunds after match changes.
 */
export async function adminOneVsOneFinancialReconcileAction(params: {
  matchId: string;
  action: 'reconcile_winner_change' | 'reverse_prize_and_refund_entries';
  reason: string;
  idempotencyKey?: string | null;
}): Promise<AuthorityActionResult> {
  try {
    const { user: adminUser, role } = await requireAllowedAdminRoles(['super_admin', 'finance_admin']);
    const adminClient = createAdminClient();

    if (role !== 'super_admin') {
      const [{ data: settingsRow }, { data: settlementRow }] = await Promise.all([
        (adminClient.from('site_settings') as any)
          .select('value')
          .eq('key', 'global_financial_controls')
          .maybeSingle(),
        (adminClient.from('one_vs_one_settlements') as any)
          .select('amount_inr')
          .eq('match_id', params.matchId)
          .maybeSingle(),
      ]);
      const thresholdInr = Number(settingsRow?.value?.high_value_adjustment_threshold_inr ?? 5000);
      const amtInr = Number(settlementRow?.amount_inr || 0);
      if (settingsRow?.value?.require_super_admin_for_reversals || (thresholdInr > 0 && amtInr >= thresholdInr)) {
        return {
          success: false,
          code: 'SUPER_ADMIN_APPROVAL_REQUIRED',
          error: `1v1 financial reversal (₹${amtInr}) exceeds configured threshold (₹${thresholdInr}) or requires Super Admin authorization.`,
        };
      }
    }

    const { data, error } = await (adminClient.rpc as any)('admin_reconcile_one_vs_one_financials', {
      p_admin_id: adminUser.id,
      p_match_id: params.matchId,
      p_action: params.action,
      p_reason: params.reason.trim(),
      p_idempotency_key: params.idempotencyKey ?? null,
    });

    if (error || !data?.success) {
      return {
        success: false,
        code: data?.code,
        error: error?.message || data?.error || '1v1 financial reconciliation failed.',
      };
    }

    invalidateWalletCache();
    revalidateMatchPaths(null, params.matchId);
    return { success: true, data, message: '1v1 financial ledger reconciled successfully.' };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to reconcile 1v1 financials.' };
  }
}

/**
 * Finance Admin / Super Admin: Safely recovers missing settlement/wallet credit on an
 * eligible previously completed real-mode 1v1 match without duplicating payouts.
 */
export async function adminRecoverUnpaidOneVsOneSettlementAction(params: {
  matchId: string;
  reason: string;
  idempotencyKey?: string | null;
}): Promise<AuthorityActionResult> {
  try {
    const { user: adminUser } = await requireAllowedAdminRoles(['super_admin', 'finance_admin']);
    const cleanReason = (params.reason || '').trim();
    if (cleanReason.length < 5) {
      return { success: false, error: 'Recovery reason (minimum 5 characters) is required.' };
    }

    const adminClient = createAdminClient();
    const { data, error } = await (adminClient.rpc as any)('admin_recover_one_vs_one_settlement', {
      p_admin_id: adminUser.id,
      p_match_id: params.matchId,
      p_reason: cleanReason,
      p_idempotency_key: params.idempotencyKey ?? null,
    });

    if (error || !data?.success) {
      return {
        success: false,
        code: data?.code,
        error: error?.message || data?.error || 'Failed to recover unpaid 1v1 settlement.',
      };
    }

    invalidateWalletCache();
    revalidateMatchPaths(null, params.matchId);
    const s = data.settlement || data;
    return {
      success: true,
      data,
      message: s?.already_settled
        ? `Match already settled (${s.settlement_ref || 'completed'}). No duplicate payout created.`
        : `Recovered settlement (${s?.settlement_ref || 'completed'}) and credited ₹${s?.amount_inr ?? 0} (${s?.transaction_ref || 'wallet updated'}).`,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to recover unpaid 1v1 settlement.' };
  }
}

/**
 * Issue an official match-linked or general player warning (Super Admin, Admin, Moderator).
 */
export async function adminIssueWarningAction(params: {
  userId: string;
  matchEngine: 'tournament' | 'one_vs_one' | 'general';
  matchId?: string | null;
  tournamentId?: string | null;
  participantId?: string | null;
  severity: 'minor' | 'major' | 'critical';
  category: string;
  reason: string;
  evidenceUrl?: string | null;
}): Promise<AuthorityActionResult> {
  try {
    const { user: adminUser } = await requireAllowedAdminRoles(['super_admin', 'admin', 'moderator']);
    const adminClient = createAdminClient();

    const { data, error } = await (adminClient.rpc as any)('admin_manage_player_warning', {
      p_admin_id: adminUser.id,
      p_action: 'issue',
      p_user_id: params.userId,
      p_warning_id: null,
      p_match_engine: params.matchEngine,
      p_match_id: params.matchId ?? null,
      p_tournament_id: params.tournamentId ?? null,
      p_participant_id: params.participantId ?? null,
      p_severity: params.severity,
      p_category: params.category,
      p_reason: params.reason.trim(),
      p_evidence_url: params.evidenceUrl ?? null,
    });

    if (error || !data?.success) {
      return { success: false, error: error?.message || data?.error || 'Failed to issue warning.' };
    }

    revalidateMatchPaths(params.tournamentId, params.matchId);
    return { success: true, data, message: 'Player warning issued and logged.' };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to issue player warning.' };
  }
}

/**
 * Revoke a previously issued warning while keeping the audit history immutable.
 */
export async function adminRevokeWarningAction(params: {
  warningId: string;
  reason: string;
  matchId?: string | null;
  tournamentId?: string | null;
}): Promise<AuthorityActionResult> {
  try {
    const { user: adminUser } = await requireAllowedAdminRoles(['super_admin', 'admin', 'moderator']);
    const adminClient = createAdminClient();

    const { data, error } = await (adminClient.rpc as any)('admin_manage_player_warning', {
      p_admin_id: adminUser.id,
      p_action: 'revoke',
      p_user_id: null,
      p_warning_id: params.warningId,
      p_reason: params.reason.trim(),
    });

    if (error || !data?.success) {
      return { success: false, error: error?.message || data?.error || 'Failed to revoke warning.' };
    }

    revalidateMatchPaths(params.tournamentId, params.matchId);
    return { success: true, data, message: 'Warning revoked successfully.' };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to revoke warning.' };
  }
}

/**
 * Removes or disqualifies a tournament participant from a match fixture atomically.
 */
export async function adminRemoveTournamentPlayerAction(params: {
  matchId: string;
  tournamentId: string;
  participantId: string;
  expectedVersion?: number | null;
  disqualifyFromTournament: boolean;
  awardWalkoverToOpponent: boolean;
  replacementParticipantId?: string | null;
  reason: string;
}): Promise<AuthorityActionResult> {
  try {
    const { user: adminUser } = await requireAllowedAdminRoles(['super_admin', 'admin']);
    const adminClient = createAdminClient();

    const { data, error } = await (adminClient.rpc as any)('admin_remove_tournament_player_from_match', {
      p_admin_id: adminUser.id,
      p_match_id: params.matchId,
      p_participant_id: params.participantId,
      p_expected_version: params.expectedVersion ?? null,
      p_disqualify_from_tournament: params.disqualifyFromTournament,
      p_award_walkover_to_opponent: params.awardWalkoverToOpponent,
      p_replacement_participant_id: params.replacementParticipantId ?? null,
      p_reason: params.reason.trim(),
    });

    if (error || !data?.success) {
      return {
        success: false,
        code: data?.code,
        error: error?.message || data?.error || 'Failed to remove player from match.',
        affectedMatches: data?.affected_matches,
      };
    }

    revalidateMatchPaths(params.tournamentId, params.matchId);
    return { success: true, data, message: 'Player removed from match successfully.' };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to remove player from match.' };
  }
}

/**
 * Suspends, temporarily restricts, blocks login/ID, or restores a player directly from Match Center.
 */
export async function adminSuspendPlayerFromMatchCenterAction(params: {
  userId: string;
  tournamentAccessDisabled: boolean;
  oneVsOneDisabled: boolean;
  loginDisabled?: boolean;
  accountStatus: 'active' | 'suspended' | 'disabled';
  expiresAt?: string | null;
  reason: string;
  matchId?: string | null;
  tournamentId?: string | null;
}): Promise<AuthorityActionResult> {
  try {
    const { user: adminUser } = await requireAllowedAdminRoles(['super_admin', 'admin']);
    const cleanReason = (params.reason || '').trim();
    if (cleanReason.length < 3) {
      return { success: false, error: 'Suspension reason (minimum 3 characters) is required.' };
    }

    const adminClient = createAdminClient();
    const { data: existingProf } = await (adminClient.from('profiles') as any)
      .select('login_disabled, deposits_disabled, withdrawals_disabled, chat_disabled')
      .eq('id', params.userId)
      .maybeSingle();

    const nextLoginDisabled =
      params.loginDisabled !== undefined ? params.loginDisabled : Boolean(existingProf?.login_disabled);

    const { data, error } = await (adminClient.rpc as any)('admin_set_user_restrictions', {
      p_user_id: params.userId,
      p_account_status: params.accountStatus,
      p_login_disabled: nextLoginDisabled,
      p_tournament_access_disabled: params.tournamentAccessDisabled,
      p_one_vs_one_disabled: params.oneVsOneDisabled,
      p_deposits_disabled: Boolean(existingProf?.deposits_disabled),
      p_withdrawals_disabled: Boolean(existingProf?.withdrawals_disabled),
      p_chat_disabled: Boolean(existingProf?.chat_disabled),
      p_expires_at: params.expiresAt || null,
      p_reason: cleanReason,
      p_admin_notes: params.matchId ? `Match Center action (match ${params.matchId})` : 'Match Center action',
      p_admin_id: adminUser.id,
    });

    if (error || !data?.success) {
      return { success: false, error: error?.message || data?.error || 'Failed to update player restrictions.' };
    }

    invalidateWalletCache(params.userId);
    revalidateMatchPaths(params.tournamentId, params.matchId);
    return { success: true, message: 'Player restriction status updated.' };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to update player suspension.' };
  }
}

/**
 * Dispute Investigation / Request Additional Proof / Dismiss directly inside Match Detail (Super Admin, Admin, Moderator).
 */
export async function adminMatchDisputeInterventionAction(params: {
  matchEngine: 'tournament' | 'one_vs_one';
  disputeId: string;
  matchId: string;
  tournamentId?: string | null;
  action: 'investigate' | 'request_proof' | 'dismiss';
  targetUserIds?: string[];
  reason: string;
}): Promise<AuthorityActionResult> {
  try {
    const { user: adminUser, role } = await requireAllowedAdminRoles(['super_admin', 'admin', 'moderator']);
    const cleanReason = (params.reason || '').trim();
    if (cleanReason.length < 3) {
      return { success: false, error: 'Reason (minimum 3 characters) is required.' };
    }

    const adminClient = createAdminClient();
    const now = new Date().toISOString();

    if (params.matchEngine === 'tournament') {
      const nextStatus =
        params.action === 'investigate'
          ? 'under_investigation'
          : params.action === 'request_proof'
          ? 'waiting_for_player'
          : 'rejected';

      const { data: oldDisp, error: fetchErr } = await (adminClient.from('match_disputes') as any)
        .select('*')
        .eq('id', params.disputeId)
        .single();

      if (fetchErr || !oldDisp) {
        return { success: false, error: 'Tournament dispute not found.' };
      }

      const { error: updErr } = await (adminClient.from('match_disputes') as any)
        .update({
          status: nextStatus,
          resolution_action: params.action,
          admin_notes: cleanReason,
          assigned_admin_id: adminUser.id,
          resolved_by: params.action === 'dismiss' ? adminUser.id : oldDisp.resolved_by,
          resolved_at: params.action === 'dismiss' ? now : oldDisp.resolved_at,
          updated_at: now,
        })
        .eq('id', params.disputeId);

      if (updErr) {
        return { success: false, error: updErr.message || 'Failed to update dispute.' };
      }

      if (params.action === 'investigate' || params.action === 'request_proof') {
        await (adminClient.from('matches') as any)
          .update({ status: 'under_review', updated_at: now })
          .eq('id', params.matchId)
          .not('status', 'in', '("completed","walkover","forfeited")');
      }

      await (adminClient.from('match_admin_audit_logs') as any).insert({
        match_engine: 'tournament',
        match_id: params.matchId,
        tournament_id: params.tournamentId || oldDisp.tournament_id,
        admin_id: adminUser.id,
        admin_role: role,
        action: `DISPUTE_${params.action.toUpperCase()}`,
        reason: cleanReason,
        previous_values: { status: oldDisp.status },
        new_values: { status: nextStatus, action: params.action },
      });
    } else {
      const nextStatus =
        params.action === 'dismiss' ? 'dismissed' : 'under_review';

      const { data: oldDisp, error: fetchErr } = await (adminClient.from('one_vs_one_disputes') as any)
        .select('*')
        .eq('id', params.disputeId)
        .single();

      if (fetchErr || !oldDisp) {
        return { success: false, error: '1v1 dispute not found.' };
      }

      const { error: updErr } = await (adminClient.from('one_vs_one_disputes') as any)
        .update({
          status: nextStatus,
          admin_notes: cleanReason,
          resolved_by: params.action === 'dismiss' ? adminUser.id : oldDisp.resolved_by,
          resolved_at: params.action === 'dismiss' ? now : oldDisp.resolved_at,
          updated_at: now,
        })
        .eq('id', params.disputeId);

      if (updErr) {
        return { success: false, error: updErr.message || 'Failed to update 1v1 dispute.' };
      }

      await (adminClient.from('match_admin_audit_logs') as any).insert({
        match_engine: 'one_vs_one',
        match_id: params.matchId,
        admin_id: adminUser.id,
        admin_role: role,
        action: `ONE_VS_ONE_DISPUTE_${params.action.toUpperCase()}`,
        reason: cleanReason,
        previous_values: { status: oldDisp.status },
        new_values: { status: nextStatus, action: params.action },
      });
    }

    if (params.action === 'request_proof' && params.targetUserIds && params.targetUserIds.length > 0) {
      for (const uid of new Set(params.targetUserIds.filter(Boolean))) {
        await (adminClient.from('player_notifications') as any).insert({
          user_id: uid,
          title: 'Additional Match Proof Requested',
          message: `An administrator requested additional screenshot/match evidence for your disputed match. Note: ${cleanReason}`,
          type: 'tournament',
          action_url: params.matchEngine === 'one_vs_one' ? '/dashboard/matches?mode=1v1' : '/dashboard/matches',
        });
      }
    }

    revalidateMatchPaths(params.tournamentId, params.matchId);
    return {
      success: true,
      message:
        params.action === 'request_proof'
          ? 'Additional proof requested and players notified.'
          : `Dispute marked as ${params.action}.`,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to process dispute intervention.' };
  }
}

/**
 * Server-authoritative live stream room & status control for tournament matches.
 */
export async function adminManageMatchStreamAction(params: {
  matchId: string;
  tournamentId?: string | null;
  action: 'toggle_stream' | 'set_room';
  enableLive?: boolean;
  roomName?: string | null;
  setLive?: boolean;
  reason?: string;
}): Promise<AuthorityActionResult> {
  try {
    const { user: adminUser, role } = await requireAllowedAdminRoles([
      'super_admin',
      'admin',
      'moderator',
      'streamer',
    ]);
    const adminClient = createAdminClient();
    const { data: existingMatch, error: fetchErr } = await (adminClient.from('matches') as any)
      .select('id, tournament_id, status, live_room_name, version')
      .eq('id', params.matchId)
      .single();

    if (fetchErr || !existingMatch) {
      return { success: false, error: 'Tournament match not found.' };
    }

    const now = new Date().toISOString();
    let nextStatus = existingMatch.status;
    let nextRoomName = existingMatch.live_room_name;

    if (params.action === 'toggle_stream') {
      const enable = Boolean(params.enableLive);
      const room = params.roomName?.trim() || `efootball-match-${params.matchId}`;
      nextStatus = enable ? 'in_progress' : 'scheduled';
      nextRoomName = enable ? room : null;
    } else {
      const trimmed = params.roomName?.trim() || null;
      nextRoomName = trimmed;
      if (trimmed && params.setLive !== false) {
        nextStatus = 'live';
      }
    }

    const nextVersion = Number(existingMatch.version || 1) + 1;
    const { error: updErr } = await (adminClient.from('matches') as any)
      .update({
        status: nextStatus,
        live_room_name: nextRoomName,
        version: nextVersion,
        updated_at: now,
      })
      .eq('id', params.matchId);

    if (updErr) {
      return { success: false, error: updErr.message || 'Failed to update match stream settings.' };
    }

    await (adminClient.from('match_admin_audit_logs') as any).insert({
      match_engine: 'tournament',
      match_id: params.matchId,
      tournament_id: existingMatch.tournament_id || params.tournamentId || null,
      admin_id: adminUser.id,
      admin_role: role,
      action:
        params.action === 'toggle_stream'
          ? params.enableLive
            ? 'STREAM_ENABLED'
            : 'STREAM_DISABLED'
          : 'STREAM_ROOM_UPDATED',
      reason: params.reason?.trim() || 'Admin live stream configuration updated.',
      previous_values: {
        status: existingMatch.status,
        live_room_name: existingMatch.live_room_name,
        version: existingMatch.version,
      },
      new_values: {
        status: nextStatus,
        live_room_name: nextRoomName,
        version: nextVersion,
      },
    });

    revalidateMatchPaths(existingMatch.tournament_id || params.tournamentId, params.matchId);
    return { success: true, message: 'Live stream settings updated.' };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to update match stream.' };
  }
}
