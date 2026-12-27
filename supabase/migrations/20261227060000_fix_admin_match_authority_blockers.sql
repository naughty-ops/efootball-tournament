-- ============================================================================
-- FULL ADMIN MATCH AUTHORITY — PRODUCTION BLOCKER REMEDIATION
-- Migration: 20261227060000_fix_admin_match_authority_blockers.sql
-- Version strictly > 20261227054746.
-- Fixes:
--   1. player_notifications_type_check constraint compliance ('tournament'/'system')
--   2. Accurate Grand Final & Knockout detection across knockout, group_knockout, league
--   3. Added 'start_live' audited operation to admin_manage_tournament_match
--   4. Cross-action 1v1 prize reversal idempotency + A->B->A winner toggle support
--   5. Hardened admin_resolve_one_vs_one_dispute (no fake 0-0 fallback, strict ACL)
--   6. Safe supabase_realtime publication coverage for RLS-protected tables
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. TOURNAMENT MATCH AUTHORITY RPC (FIX NOTIFICATIONS, FINAL DETECTION, START_LIVE)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.admin_manage_tournament_match(
  p_admin_id uuid,
  p_match_id uuid,
  p_operation text,
  p_expected_version integer DEFAULT NULL,
  p_score_a integer DEFAULT NULL,
  p_score_b integer DEFAULT NULL,
  p_penalty_score_a integer DEFAULT NULL,
  p_penalty_score_b integer DEFAULT NULL,
  p_decided_by text DEFAULT NULL,
  p_winner_id uuid DEFAULT NULL,
  p_participant_a uuid DEFAULT NULL,
  p_participant_b uuid DEFAULT NULL,
  p_reason text DEFAULT NULL,
  p_notes text DEFAULT NULL,
  p_cascade_downstream boolean DEFAULT false,
  p_idempotency_key text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_admin_id uuid;
  v_admin_role text;
  v_allowed_roles text[];
  v_clean_reason text := trim(COALESCE(p_reason, ''));
  v_existing_audit RECORD;
  v_match RECORD;
  v_round RECORD;
  v_tournament RECORD;
  v_tournament_id uuid;
  v_now timestamptz := now();
  v_prev_snapshot jsonb;
  v_new_snapshot jsonb;
  v_new_status text;
  v_new_score_a integer;
  v_new_score_b integer;
  v_new_pen_a integer;
  v_new_pen_b integer;
  v_new_decided_by text;
  v_new_winner_id uuid;
  v_new_loser_id uuid;
  v_old_winner_id uuid;
  v_old_loser_id uuid;
  v_new_part_a uuid;
  v_new_part_b uuid;
  v_is_knockout boolean := false;
  v_is_grand_final boolean := false;
  v_affected_matches jsonb := '[]'::jsonb;
  v_has_played_downstream boolean := false;
  v_curr_next_id uuid;
  v_hop_slot text;
  v_desc RECORD;
  v_child_reset_count integer := 0;
  v_awarded_prizes_count integer := 0;
  v_financial_impact jsonb := '{}'::jsonb;
  v_downstream_impact jsonb := '{}'::jsonb;
  v_p_user_a uuid;
  v_p_user_b uuid;
  v_runner_up uuid;
  v_new_version integer;
  v_iter integer := 0;
  v_round_match_count integer := 0;
  v_has_children boolean := false;
  v_has_higher_round boolean := false;
BEGIN
  -- 1. Validate operation & RBAC permission matrix
  IF p_operation IN ('pause', 'resume', 'start_live', 'update_live_score') THEN
    v_allowed_roles := ARRAY['super_admin', 'admin', 'moderator'];
  ELSIF p_operation IN ('set_walkover', 'force_complete') THEN
    v_allowed_roles := ARRAY['super_admin', 'admin', 'moderator'];
  ELSIF p_operation IN (
    'override_completed', 'reopen', 'reset', 'cancel', 'reverse_result',
    'reassign_players', 'set_forfeit', 'set_draw'
  ) THEN
    v_allowed_roles := ARRAY['super_admin', 'admin'];
  ELSE
    RETURN jsonb_build_object('success', false, 'error', 'Unsupported tournament match operation: ' || COALESCE(p_operation, 'null'));
  END IF;

  SELECT admin_id, admin_role INTO v_admin_id, v_admin_role
  FROM public._resolve_acting_admin(p_admin_id, v_allowed_roles);

  IF length(v_clean_reason) < 3 THEN
    RETURN jsonb_build_object('success', false, 'error', 'An administrative reason (minimum 3 characters) is required.');
  END IF;

  IF p_idempotency_key IS NOT NULL AND length(trim(p_idempotency_key)) > 0 THEN
    SELECT * INTO v_existing_audit
    FROM public.match_admin_audit_logs
    WHERE idempotency_key = trim(p_idempotency_key);
    IF FOUND THEN
      RETURN jsonb_build_object(
        'success', true,
        'idempotent', true,
        'audit_id', v_existing_audit.id,
        'new_values', v_existing_audit.new_values
      );
    END IF;
  END IF;

  -- 2. Lock match row
  SELECT * INTO v_match
  FROM public.matches
  WHERE id = p_match_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Tournament match not found.');
  END IF;

  IF p_expected_version IS NOT NULL AND v_match.version <> p_expected_version THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'VERSION_CONFLICT',
      'error', format('Match was modified concurrently (expected v%s, current v%s). Refresh and try again.', p_expected_version, v_match.version),
      'current_version', v_match.version
    );
  END IF;

  IF v_admin_role = 'moderator' AND lower(v_match.status) IN ('completed', 'walkover', 'forfeited') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Forbidden: Moderators cannot modify completed or settled matches.');
  END IF;
  IF v_admin_role = 'moderator' AND p_operation = 'force_complete' AND lower(v_match.status) NOT IN ('disputed', 'under_review', 'result_verification', 'awaiting_result', 'result_pending_admin') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Forbidden: Moderators can only finalize disputed or awaiting-review matches.');
  END IF;

  SELECT * INTO v_round FROM public.rounds WHERE id = v_match.round_id;

  v_tournament_id := COALESCE(
    v_match.tournament_id,
    v_round.tournament_id,
    (SELECT g.tournament_id FROM public.groups g WHERE g.id = v_match.group_id)
  );

  SELECT * INTO v_tournament
  FROM public.tournaments
  WHERE id = v_tournament_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Parent tournament not found.');
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.matches c WHERE c.next_match_id = v_match.id
  ) INTO v_has_children;

  SELECT COUNT(*) INTO v_round_match_count
  FROM public.matches m2
  WHERE m2.round_id = v_match.round_id;

  SELECT EXISTS (
    SELECT 1 FROM public.rounds r2
    WHERE r2.tournament_id = v_tournament_id
      AND r2.round_number > COALESCE(v_round.round_number, 0)
  ) INTO v_has_higher_round;

  -- Strictly distinguish knockout playoff fixtures from league/group matchday fixtures
  v_is_knockout := (
    v_match.group_id IS NULL
    AND (
      v_tournament.format = 'knockout'
      OR v_match.next_match_id IS NOT NULL
      OR v_has_children
      OR lower(COALESCE(v_round.name, '')) ~ '(final|quarter|semi|eliminator|playoff|round of|bracket|^qf|^sf)'
    )
  );

  -- Only true Grand Final / Championship matches can auto-complete the tournament and crown champion
  v_is_grand_final := (
    v_is_knockout
    AND v_match.next_match_id IS NULL
    AND v_match.group_id IS NULL
    AND (
      lower(COALESCE(v_round.name, '')) IN ('final', 'grand final', 'championship final')
      OR (
        v_has_children
        AND v_round_match_count = 1
        AND NOT v_has_higher_round
      )
      OR (
        v_tournament.format = 'knockout'
        AND v_round_match_count = 1
        AND NOT v_has_higher_round
      )
    )
  );

  v_prev_snapshot := jsonb_build_object(
    'status', v_match.status,
    'score_a', v_match.score_a,
    'score_b', v_match.score_b,
    'penalty_score_a', v_match.penalty_score_a,
    'penalty_score_b', v_match.penalty_score_b,
    'decided_by', v_match.decided_by,
    'winner_id', v_match.winner_id,
    'participant_a', v_match.participant_a,
    'participant_b', v_match.participant_b,
    'notes', v_match.notes,
    'forfeit_reason', v_match.forfeit_reason,
    'version', v_match.version,
    'tournament_status', v_tournament.status,
    'champion_id', v_tournament.champion_id,
    'runner_up_id', v_tournament.runner_up_id
  );

  v_new_status := v_match.status;
  v_new_score_a := v_match.score_a;
  v_new_score_b := v_match.score_b;
  v_new_pen_a := v_match.penalty_score_a;
  v_new_pen_b := v_match.penalty_score_b;
  v_new_decided_by := v_match.decided_by;
  v_new_winner_id := v_match.winner_id;
  v_new_part_a := v_match.participant_a;
  v_new_part_b := v_match.participant_b;
  v_old_winner_id := v_match.winner_id;
  IF v_old_winner_id IS NOT NULL THEN
    v_old_loser_id := CASE WHEN v_old_winner_id = v_match.participant_a THEN v_match.participant_b ELSE v_match.participant_a END;
  END IF;

  IF p_operation = 'pause' THEN
    IF lower(v_match.status) IN ('completed', 'walkover', 'cancelled', 'forfeited', 'void') THEN
      RETURN jsonb_build_object('success', false, 'error', 'Cannot pause a finalized match. Use Reopen first.');
    END IF;
    v_new_status := 'paused';
  ELSIF p_operation = 'resume' THEN
    IF lower(v_match.status) <> 'paused' THEN
      RETURN jsonb_build_object('success', false, 'error', 'Match is not paused.');
    END IF;
    v_new_status := CASE WHEN v_match.participant_a IS NOT NULL AND v_match.participant_b IS NOT NULL THEN 'ready' ELSE 'pending' END;
  ELSIF p_operation = 'start_live' THEN
    IF lower(v_match.status) IN ('completed', 'walkover', 'cancelled', 'forfeited', 'void') THEN
      RETURN jsonb_build_object('success', false, 'error', 'Cannot start a finalized match. Reopen it first.');
    END IF;
    IF v_new_part_a IS NULL OR v_new_part_b IS NULL THEN
      RETURN jsonb_build_object('success', false, 'error', 'Both participants must be assigned before starting live.');
    END IF;
    v_new_status := 'live';
  ELSIF p_operation = 'update_live_score' THEN
    IF COALESCE(p_score_a, -1) < 0 OR COALESCE(p_score_b, -1) < 0 THEN
      RETURN jsonb_build_object('success', false, 'error', 'Scores cannot be negative.');
    END IF;
    v_new_score_a := p_score_a;
    v_new_score_b := p_score_b;
    IF lower(v_match.status) IN ('pending', 'scheduled', 'ready') THEN
      v_new_status := 'live';
    END IF;
  ELSIF p_operation = 'reassign_players' THEN
    IF lower(v_match.status) IN ('completed', 'walkover', 'forfeited') AND NOT p_cascade_downstream THEN
      RETURN jsonb_build_object('success', false, 'error', 'Reopen or reverse the completed match before reassigning players.');
    END IF;
    IF p_participant_a IS NOT NULL AND p_participant_b IS NOT NULL AND p_participant_a = p_participant_b THEN
      RETURN jsonb_build_object('success', false, 'error', 'Participant A and Participant B cannot be the same player.');
    END IF;
    IF p_participant_a IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.participants WHERE id = p_participant_a AND tournament_id = v_tournament_id
    ) THEN
      RETURN jsonb_build_object('success', false, 'error', 'Participant A does not belong to this tournament.');
    END IF;
    IF p_participant_b IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.participants WHERE id = p_participant_b AND tournament_id = v_tournament_id
    ) THEN
      RETURN jsonb_build_object('success', false, 'error', 'Participant B does not belong to this tournament.');
    END IF;
    v_new_part_a := p_participant_a;
    v_new_part_b := p_participant_b;
    v_new_winner_id := NULL;
    v_new_score_a := 0;
    v_new_score_b := 0;
    v_new_pen_a := NULL;
    v_new_pen_b := NULL;
    v_new_status := CASE WHEN v_new_part_a IS NOT NULL AND v_new_part_b IS NOT NULL THEN 'ready' ELSE 'pending' END;
  ELSIF p_operation IN ('force_complete', 'override_completed') THEN
    IF COALESCE(p_score_a, -1) < 0 OR COALESCE(p_score_b, -1) < 0 THEN
      RETURN jsonb_build_object('success', false, 'error', 'Scores cannot be negative.');
    END IF;
    IF v_new_part_a IS NULL OR v_new_part_b IS NULL THEN
      RETURN jsonb_build_object('success', false, 'error', 'Both participants must be assigned before completing with scores.');
    END IF;
    v_new_score_a := p_score_a;
    v_new_score_b := p_score_b;
    v_new_pen_a := p_penalty_score_a;
    v_new_pen_b := p_penalty_score_b;
    v_new_decided_by := COALESCE(p_decided_by, CASE WHEN p_penalty_score_a IS NOT NULL AND p_penalty_score_b IS NOT NULL THEN 'penalties' ELSE 'admin_override' END);

    IF p_winner_id IS NOT NULL THEN
      IF p_winner_id NOT IN (v_new_part_a, v_new_part_b) THEN
        RETURN jsonb_build_object('success', false, 'error', 'Selected winner must be a participant in this match.');
      END IF;
      v_new_winner_id := p_winner_id;
    ELSIF v_new_score_a > v_new_score_b THEN
      v_new_winner_id := v_new_part_a;
    ELSIF v_new_score_b > v_new_score_a THEN
      v_new_winner_id := v_new_part_b;
    ELSIF v_new_decided_by = 'penalties' AND v_new_pen_a IS NOT NULL AND v_new_pen_b IS NOT NULL AND v_new_pen_a <> v_new_pen_b THEN
      v_new_winner_id := CASE WHEN v_new_pen_a > v_new_pen_b THEN v_new_part_a ELSE v_new_part_b END;
    ELSIF NOT v_is_knockout THEN
      v_new_winner_id := NULL;
      v_new_decided_by := COALESCE(p_decided_by, 'draw');
    ELSE
      RETURN jsonb_build_object('success', false, 'error', 'Knockout match ties require penalty scores or an explicit winner override.');
    END IF;
    v_new_status := 'completed';
  ELSIF p_operation = 'set_draw' THEN
    IF v_is_knockout THEN
      RETURN jsonb_build_object('success', false, 'error', 'Knockout matches cannot end in a draw unless reopened/reset.');
    END IF;
    v_new_score_a := COALESCE(p_score_a, v_match.score_a);
    v_new_score_b := COALESCE(p_score_b, v_match.score_b);
    IF v_new_score_a <> v_new_score_b THEN
      RETURN jsonb_build_object('success', false, 'error', 'Draw result requires equal scores for both players.');
    END IF;
    v_new_pen_a := NULL;
    v_new_pen_b := NULL;
    v_new_winner_id := NULL;
    v_new_decided_by := 'draw';
    v_new_status := 'completed';
  ELSIF p_operation IN ('set_walkover', 'set_forfeit') THEN
    IF p_winner_id IS NULL OR p_winner_id NOT IN (COALESCE(v_new_part_a, gen_random_uuid()), COALESCE(v_new_part_b, gen_random_uuid())) THEN
      RETURN jsonb_build_object('success', false, 'error', 'Must specify an advancing winner from this match.');
    END IF;
    v_new_winner_id := p_winner_id;
    v_new_score_a := COALESCE(p_score_a, CASE WHEN p_winner_id = v_new_part_a THEN 3 ELSE 0 END);
    v_new_score_b := COALESCE(p_score_b, CASE WHEN p_winner_id = v_new_part_b THEN 3 ELSE 0 END);
    v_new_pen_a := NULL;
    v_new_pen_b := NULL;
    v_new_decided_by := CASE WHEN p_operation = 'set_forfeit' THEN 'forfeit' ELSE 'walkover' END;
    v_new_status := CASE WHEN p_operation = 'set_forfeit' THEN 'forfeited' ELSE 'walkover' END;
  ELSIF p_operation IN ('reopen', 'reverse_result', 'reset', 'cancel') THEN
    v_new_winner_id := NULL;
    v_new_pen_a := NULL;
    v_new_pen_b := NULL;
    v_new_decided_by := 'normal';
    IF p_operation = 'reopen' THEN
      v_new_status := CASE WHEN v_new_part_a IS NOT NULL AND v_new_part_b IS NOT NULL THEN 'ready' ELSE 'pending' END;
      v_new_score_a := COALESCE(p_score_a, v_match.score_a);
      v_new_score_b := COALESCE(p_score_b, v_match.score_b);
    ELSIF p_operation IN ('reset', 'reverse_result') THEN
      v_new_score_a := 0;
      v_new_score_b := 0;
      v_new_status := CASE WHEN v_new_part_a IS NOT NULL AND v_new_part_b IS NOT NULL THEN 'ready' ELSE 'pending' END;
    ELSE
      v_new_score_a := 0;
      v_new_score_b := 0;
      v_new_status := 'cancelled';
    END IF;
  END IF;

  -- 4. Inspect downstream knockout chain if winner changes or is cleared
  IF v_match.next_match_id IS NOT NULL AND (
    (v_old_winner_id IS DISTINCT FROM v_new_winner_id)
    OR p_operation IN ('reopen', 'reset', 'reverse_result', 'cancel', 'reassign_players')
  ) THEN
    v_curr_next_id := v_match.next_match_id;
    v_iter := 0;

    WHILE v_curr_next_id IS NOT NULL AND v_iter < 12 LOOP
      v_iter := v_iter + 1;
      SELECT * INTO v_desc
      FROM public.matches
      WHERE id = v_curr_next_id
      FOR UPDATE;

      EXIT WHEN NOT FOUND;

      IF lower(v_desc.status) IN ('completed', 'walkover', 'forfeited') OR v_desc.winner_id IS NOT NULL OR v_desc.score_a > 0 OR v_desc.score_b > 0 THEN
        v_has_played_downstream := true;
      END IF;

      v_affected_matches := v_affected_matches || jsonb_build_object(
        'id', v_desc.id,
        'round_id', v_desc.round_id,
        'match_position', v_desc.match_position,
        'status', v_desc.status,
        'score_a', v_desc.score_a,
        'score_b', v_desc.score_b,
        'winner_id', v_desc.winner_id
      );

      v_curr_next_id := v_desc.next_match_id;
    END LOOP;

    IF v_has_played_downstream AND NOT p_cascade_downstream THEN
      RETURN jsonb_build_object(
        'success', false,
        'code', 'CASCADE_CONFIRMATION_REQUIRED',
        'error', 'Downstream knockout matches already have results. Explicit cascade confirmation is required to recalculate them.',
        'affected_matches', v_affected_matches
      );
    END IF;

    v_curr_next_id := v_match.next_match_id;
    v_hop_slot := COALESCE(v_match.winner_slot, 'participant_a');
    v_iter := 0;

    WHILE v_curr_next_id IS NOT NULL AND v_iter < 12 LOOP
      v_iter := v_iter + 1;
      SELECT * INTO v_desc
      FROM public.matches
      WHERE id = v_curr_next_id;

      EXIT WHEN NOT FOUND;

      IF v_iter = 1 THEN
        UPDATE public.matches
        SET participant_a = CASE WHEN v_hop_slot = 'participant_a' THEN v_new_winner_id ELSE participant_a END,
            participant_b = CASE WHEN v_hop_slot = 'participant_b' THEN v_new_winner_id ELSE participant_b END,
            score_a = CASE WHEN p_cascade_downstream THEN 0 ELSE score_a END,
            score_b = CASE WHEN p_cascade_downstream THEN 0 ELSE score_b END,
            penalty_score_a = CASE WHEN p_cascade_downstream THEN NULL ELSE penalty_score_a END,
            penalty_score_b = CASE WHEN p_cascade_downstream THEN NULL ELSE penalty_score_b END,
            winner_id = CASE WHEN p_cascade_downstream THEN NULL ELSE winner_id END,
            status = CASE
              WHEN p_cascade_downstream OR lower(status) IN ('pending', 'ready') THEN
                CASE
                  WHEN (CASE WHEN v_hop_slot = 'participant_a' THEN v_new_winner_id ELSE participant_a END) IS NOT NULL
                   AND (CASE WHEN v_hop_slot = 'participant_b' THEN v_new_winner_id ELSE participant_b END) IS NOT NULL
                  THEN 'ready'
                  ELSE 'pending'
                END
              ELSE status
            END,
            version = version + 1,
            updated_at = v_now
        WHERE id = v_desc.id;
      ELSE
        UPDATE public.matches
        SET participant_a = CASE WHEN v_hop_slot = 'participant_a' THEN NULL ELSE participant_a END,
            participant_b = CASE WHEN v_hop_slot = 'participant_b' THEN NULL ELSE participant_b END,
            score_a = 0,
            score_b = 0,
            penalty_score_a = NULL,
            penalty_score_b = NULL,
            winner_id = NULL,
            status = 'pending',
            version = version + 1,
            updated_at = v_now
        WHERE id = v_desc.id;
      END IF;

      IF p_cascade_downstream THEN
        UPDATE public.match_predictions
        SET result = 'pending', locked_at = NULL, updated_at = v_now
        WHERE match_id = v_desc.id;
      END IF;

      IF v_desc.participant_a IS NOT NULL THEN
        UPDATE public.participants SET status = 'active', updated_at = v_now
        WHERE id = v_desc.participant_a AND tournament_id = v_tournament_id AND status = 'eliminated';
      END IF;
      IF v_desc.participant_b IS NOT NULL THEN
        UPDATE public.participants SET status = 'active', updated_at = v_now
        WHERE id = v_desc.participant_b AND tournament_id = v_tournament_id AND status = 'eliminated';
      END IF;

      v_child_reset_count := v_child_reset_count + 1;
      v_hop_slot := COALESCE(v_desc.winner_slot, 'participant_a');
      v_curr_next_id := v_desc.next_match_id;
    END LOOP;
  END IF;

  -- 5. Update current match record
  v_new_version := v_match.version + 1;

  UPDATE public.matches
  SET status = v_new_status,
      score_a = v_new_score_a,
      score_b = v_new_score_b,
      penalty_score_a = v_new_pen_a,
      penalty_score_b = v_new_pen_b,
      decided_by = v_new_decided_by,
      winner_id = v_new_winner_id,
      participant_a = v_new_part_a,
      participant_b = v_new_part_b,
      actual_start_time = CASE WHEN p_operation = 'start_live' THEN COALESCE(actual_start_time, v_now) ELSE actual_start_time END,
      notes = COALESCE(NULLIF(trim(COALESCE(p_notes, '')), ''), notes),
      paused_at = CASE WHEN p_operation = 'pause' THEN v_now WHEN p_operation IN ('resume','start_live','reopen','reset','force_complete','override_completed','cancel') THEN NULL ELSE paused_at END,
      pause_reason = CASE WHEN p_operation = 'pause' THEN v_clean_reason WHEN p_operation IN ('resume','start_live','reopen','reset','force_complete','override_completed','cancel') THEN NULL ELSE pause_reason END,
      paused_by = CASE WHEN p_operation = 'pause' THEN v_admin_id WHEN p_operation IN ('resume','start_live','reopen','reset','force_complete','override_completed','cancel') THEN NULL ELSE paused_by END,
      forfeit_reason = CASE WHEN p_operation IN ('set_walkover', 'set_forfeit') THEN v_clean_reason WHEN p_operation IN ('reopen', 'reset', 'reverse_result', 'resume') THEN NULL ELSE forfeit_reason END,
      admin_override_count = admin_override_count + 1,
      last_admin_action_at = v_now,
      version = v_new_version,
      updated_at = v_now
  WHERE id = p_match_id;

  -- 6. Participant elimination state updates strictly for knockout matches
  IF v_is_knockout THEN
    IF v_old_loser_id IS NOT NULL THEN
      UPDATE public.participants
      SET status = 'active', updated_at = v_now
      WHERE id = v_old_loser_id AND tournament_id = v_tournament_id AND status = 'eliminated';
    END IF;
    IF v_new_winner_id IS NOT NULL AND lower(v_new_status) IN ('completed', 'walkover', 'forfeited') THEN
      v_new_loser_id := CASE WHEN v_new_winner_id = v_new_part_a THEN v_new_part_b ELSE v_new_part_a END;
      IF v_new_loser_id IS NOT NULL THEN
        UPDATE public.participants
        SET status = 'eliminated', updated_at = v_now
        WHERE id = v_new_loser_id AND tournament_id = v_tournament_id AND status <> 'disqualified';
      END IF;
    END IF;
  END IF;

  -- 7. Sync tournament champion / status strictly for true Grand Final or completed tournament reopen
  IF v_is_grand_final THEN
    IF lower(v_new_status) IN ('completed', 'walkover', 'forfeited') AND v_new_winner_id IS NOT NULL THEN
      v_runner_up := CASE WHEN v_new_winner_id = v_new_part_a THEN v_new_part_b ELSE v_new_part_a END;
      UPDATE public.tournaments
      SET status = 'completed',
          champion_id = v_new_winner_id,
          runner_up_id = v_runner_up,
          completed_at = COALESCE(completed_at, v_now),
          updated_at = v_now
      WHERE id = v_tournament_id;
    ELSIF p_operation IN ('reopen', 'reset', 'reverse_result', 'cancel', 'reassign_players') THEN
      UPDATE public.tournaments
      SET status = CASE WHEN status = 'completed' THEN 'ongoing' ELSE status END,
          champion_id = NULL,
          runner_up_id = NULL,
          completed_at = NULL,
          updated_at = v_now
      WHERE id = v_tournament_id;
    END IF;
  ELSIF p_operation IN ('reopen', 'reset', 'reverse_result', 'override_completed') AND v_tournament.status = 'completed' THEN
    IF p_operation IN ('reopen', 'reset', 'reverse_result') OR p_cascade_downstream OR NOT v_is_knockout THEN
      UPDATE public.tournaments
      SET status = 'ongoing',
          champion_id = CASE WHEN (p_cascade_downstream OR NOT v_is_knockout) THEN NULL ELSE champion_id END,
          runner_up_id = CASE WHEN (p_cascade_downstream OR NOT v_is_knockout) THEN NULL ELSE runner_up_id END,
          completed_at = CASE WHEN (p_cascade_downstream OR NOT v_is_knockout) THEN NULL ELSE completed_at END,
          updated_at = v_now
      WHERE id = v_tournament_id;
    END IF;
  END IF;

  IF p_operation IN ('force_complete', 'override_completed', 'set_walkover', 'set_forfeit', 'set_draw', 'reset', 'cancel') THEN
    UPDATE public.match_disputes
    SET status = 'resolved',
        resolution_action = 'admin_match_authority_' || p_operation,
        admin_notes = v_clean_reason,
        resolved_by = v_admin_id,
        resolved_at = v_now,
        updated_at = v_now
    WHERE match_id = p_match_id
      AND status IN ('open', 'pending_review', 'under_investigation', 'under_review', 'waiting_for_player');
  END IF;

  SELECT COUNT(*) INTO v_awarded_prizes_count
  FROM public.prize_distributions
  WHERE tournament_id = v_tournament_id AND status = 'awarded';

  IF v_awarded_prizes_count > 0 AND (v_old_winner_id IS DISTINCT FROM v_new_winner_id OR p_operation IN ('reopen', 'reset', 'reverse_result', 'cancel')) THEN
    v_financial_impact := jsonb_build_object(
      'prize_reconciliation_required', true,
      'awarded_prize_count', v_awarded_prizes_count,
      'tournament_id', v_tournament_id
    );
  END IF;

  v_downstream_impact := jsonb_build_object(
    'downstream_matches_touched', v_child_reset_count,
    'cascade_applied', p_cascade_downstream,
    'is_knockout', v_is_knockout,
    'is_grand_final', v_is_grand_final,
    'affected_matches', v_affected_matches
  );

  v_new_snapshot := jsonb_build_object(
    'status', v_new_status,
    'score_a', v_new_score_a,
    'score_b', v_new_score_b,
    'penalty_score_a', v_new_pen_a,
    'penalty_score_b', v_new_pen_b,
    'decided_by', v_new_decided_by,
    'winner_id', v_new_winner_id,
    'participant_a', v_new_part_a,
    'participant_b', v_new_part_b,
    'version', v_new_version
  );

  INSERT INTO public.match_admin_audit_logs (
    match_engine, match_id, tournament_id, admin_id, admin_role, action, reason,
    previous_values, new_values, financial_impact, downstream_impact, idempotency_key
  ) VALUES (
    'tournament', p_match_id, v_tournament_id, v_admin_id, v_admin_role,
    'TOURNAMENT_MATCH_' || upper(p_operation), v_clean_reason,
    v_prev_snapshot, v_new_snapshot, v_financial_impact, v_downstream_impact,
    NULLIF(trim(COALESCE(p_idempotency_key, '')), '')
  );

  INSERT INTO public.admin_audit_logs (
    admin_id, action, entity_type, details, previous_values, new_values, reason, status
  ) VALUES (
    v_admin_id,
    'TOURNAMENT_MATCH_' || upper(p_operation),
    'matches',
    jsonb_build_object('match_id', p_match_id, 'tournament_id', v_tournament_id, 'admin_role', v_admin_role, 'downstream_impact', v_downstream_impact, 'financial_impact', v_financial_impact),
    v_prev_snapshot,
    v_new_snapshot,
    v_clean_reason,
    'success'
  );

  INSERT INTO public.match_activity_logs (
    match_id, tournament_id, actor_id, actor_role, action, reason, previous_values, new_values, details
  ) VALUES (
    p_match_id, v_tournament_id, v_admin_id, 'admin', 'admin_' || p_operation, v_clean_reason,
    v_prev_snapshot, v_new_snapshot,
    jsonb_build_object('admin_role', v_admin_role, 'downstream_matches_touched', v_child_reset_count)
  );

  SELECT user_id INTO v_p_user_a FROM public.participants WHERE id = v_new_part_a;
  SELECT user_id INTO v_p_user_b FROM public.participants WHERE id = v_new_part_b;

  -- Notification type strictly permitted by player_notifications_type_check ('tournament')
  IF v_p_user_a IS NOT NULL THEN
    INSERT INTO public.player_notifications (user_id, title, message, type, action_url)
    VALUES (
      v_p_user_a,
      'Match Updated by Admin',
      format('Match #%s (%s) was updated (%s). Score: %s-%s. Reason: %s',
        v_match.match_position, v_tournament.name, upper(replace(p_operation, '_', ' ')), v_new_score_a, v_new_score_b, v_clean_reason),
      'tournament',
      '/dashboard/matches'
    );
  END IF;

  IF v_p_user_b IS NOT NULL AND v_p_user_b IS DISTINCT FROM v_p_user_a THEN
    INSERT INTO public.player_notifications (user_id, title, message, type, action_url)
    VALUES (
      v_p_user_b,
      'Match Updated by Admin',
      format('Match #%s (%s) was updated (%s). Score: %s-%s. Reason: %s',
        v_match.match_position, v_tournament.name, upper(replace(p_operation, '_', ' ')), v_new_score_a, v_new_score_b, v_clean_reason),
      'tournament',
      '/dashboard/matches'
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'match_id', p_match_id,
    'tournament_id', v_tournament_id,
    'version', v_new_version,
    'status', v_new_status,
    'score_a', v_new_score_a,
    'score_b', v_new_score_b,
    'winner_id', v_new_winner_id,
    'is_knockout', v_is_knockout,
    'is_grand_final', v_is_grand_final,
    'downstream_impact', v_downstream_impact,
    'financial_impact', v_financial_impact
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_manage_tournament_match(uuid, uuid, text, integer, integer, integer, integer, integer, text, uuid, uuid, uuid, text, text, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_manage_tournament_match(uuid, uuid, text, integer, integer, integer, integer, integer, text, uuid, uuid, uuid, text, text, boolean, text) TO service_role;

-- ----------------------------------------------------------------------------
-- 2. 1v1 MATCH AUTHORITY RPC (FIX NOTIFICATION TYPE -> 'tournament')
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.admin_manage_one_vs_one_match(
  p_admin_id uuid,
  p_match_id uuid,
  p_operation text,
  p_expected_version integer DEFAULT NULL,
  p_player_one_score integer DEFAULT NULL,
  p_player_two_score integer DEFAULT NULL,
  p_winner_id uuid DEFAULT NULL,
  p_remove_p1_screenshot boolean DEFAULT false,
  p_remove_p2_screenshot boolean DEFAULT false,
  p_new_p1_user_id uuid DEFAULT NULL,
  p_new_p2_user_id uuid DEFAULT NULL,
  p_reason text DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_admin_id uuid;
  v_admin_role text;
  v_allowed_roles text[];
  v_clean_reason text := trim(COALESCE(p_reason, ''));
  v_existing_audit RECORD;
  v_match RECORD;
  v_result RECORD;
  v_settlement RECORD;
  v_now timestamptz := now();
  v_new_version integer;
  v_p1 RECORD;
  v_p2 RECORD;
  v_prev_snapshot jsonb;
  v_new_snapshot jsonb;
  v_new_status text;
  v_effective_winner uuid;
  v_score_1 integer;
  v_score_2 integer;
  v_needs_fin_reconcile boolean := false;
BEGIN
  IF p_operation IN ('pause', 'resume', 'manage_evidence') THEN
    v_allowed_roles := ARRAY['super_admin', 'admin', 'moderator'];
  ELSIF p_operation IN (
    'edit_scores', 'override_result', 'force_complete', 'reopen',
    'reset', 'cancel_and_refund', 'reverse_result', 'reassign_players'
  ) THEN
    v_allowed_roles := ARRAY['super_admin', 'admin'];
  ELSE
    RETURN jsonb_build_object('success', false, 'error', 'Unsupported 1v1 match operation: ' || COALESCE(p_operation, 'null'));
  END IF;

  SELECT admin_id, admin_role INTO v_admin_id, v_admin_role
  FROM public._resolve_acting_admin(p_admin_id, v_allowed_roles);

  IF length(v_clean_reason) < 3 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Reason (minimum 3 characters) is required.');
  END IF;

  IF p_idempotency_key IS NOT NULL AND length(trim(p_idempotency_key)) > 0 THEN
    SELECT * INTO v_existing_audit
    FROM public.match_admin_audit_logs
    WHERE idempotency_key = trim(p_idempotency_key);
    IF FOUND THEN
      RETURN jsonb_build_object('success', true, 'idempotent', true, 'audit_id', v_existing_audit.id, 'new_values', v_existing_audit.new_values);
    END IF;
  END IF;

  SELECT * INTO v_match FROM public.one_vs_one_matches WHERE id = p_match_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', '1v1 match not found.');
  END IF;

  IF p_expected_version IS NOT NULL AND v_match.version <> p_expected_version THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'VERSION_CONFLICT',
      'error', format('1v1 match modified concurrently (expected v%s, current v%s). Refresh and retry.', p_expected_version, v_match.version)
    );
  END IF;

  SELECT * INTO v_p1 FROM public.one_vs_one_match_players WHERE match_id = p_match_id AND player_position = 1 FOR UPDATE;
  SELECT * INTO v_p2 FROM public.one_vs_one_match_players WHERE match_id = p_match_id AND player_position = 2 FOR UPDATE;
  SELECT * INTO v_result FROM public.one_vs_one_results WHERE match_id = p_match_id FOR UPDATE;
  SELECT * INTO v_settlement FROM public.one_vs_one_settlements WHERE match_id = p_match_id FOR UPDATE;

  v_prev_snapshot := jsonb_build_object(
    'match_status', v_match.status,
    'version', v_match.version,
    'p1_user_id', v_p1.user_id,
    'p2_user_id', v_p2.user_id,
    'result', CASE WHEN v_result.id IS NOT NULL THEN to_jsonb(v_result) ELSE NULL END,
    'settlement_status', v_settlement.status,
    'settlement_winner_id', v_settlement.winner_id
  );

  v_new_status := v_match.status;

  IF p_operation = 'pause' THEN
    IF v_match.status IN ('completed', 'cancelled', 'expired', 'void') THEN
      RETURN jsonb_build_object('success', false, 'error', 'Cannot pause a finalized 1v1 match.');
    END IF;
    v_new_status := 'paused';
  ELSIF p_operation = 'resume' THEN
    IF v_match.status <> 'paused' THEN
      RETURN jsonb_build_object('success', false, 'error', '1v1 match is not paused.');
    END IF;
    v_new_status := CASE WHEN v_p2.id IS NOT NULL THEN 'in_progress' ELSE 'waiting' END;
  ELSIF p_operation = 'manage_evidence' THEN
    IF v_result.id IS NOT NULL THEN
      UPDATE public.one_vs_one_results
      SET screenshot_url = CASE WHEN p_remove_p1_screenshot THEN NULL ELSE screenshot_url END,
          opponent_screenshot_url = CASE WHEN p_remove_p2_screenshot THEN NULL ELSE opponent_screenshot_url END,
          screenshot_removed_by = CASE WHEN (p_remove_p1_screenshot OR p_remove_p2_screenshot) THEN v_admin_id ELSE screenshot_removed_by END,
          screenshot_removed_reason = CASE WHEN (p_remove_p1_screenshot OR p_remove_p2_screenshot) THEN v_clean_reason ELSE screenshot_removed_reason END,
          admin_notes = v_clean_reason,
          updated_at = v_now
      WHERE id = v_result.id;
    END IF;
  ELSIF p_operation IN ('edit_scores', 'override_result', 'force_complete') THEN
    IF COALESCE(p_player_one_score, -1) < 0 OR COALESCE(p_player_two_score, -1) < 0 THEN
      RETURN jsonb_build_object('success', false, 'error', 'Scores cannot be negative.');
    END IF;
    v_score_1 := p_player_one_score;
    v_score_2 := p_player_two_score;

    IF p_winner_id IS NOT NULL AND p_winner_id NOT IN (COALESCE(v_p1.user_id, gen_random_uuid()), COALESCE(v_p2.user_id, gen_random_uuid())) THEN
      RETURN jsonb_build_object('success', false, 'error', 'Selected winner is not a participant of this 1v1 match.');
    END IF;

    IF p_winner_id IS NOT NULL THEN
      v_effective_winner := p_winner_id;
    ELSIF v_score_1 > v_score_2 THEN
      v_effective_winner := v_p1.user_id;
    ELSIF v_score_2 > v_score_1 THEN
      v_effective_winner := v_p2.user_id;
    ELSE
      v_effective_winner := NULL;
    END IF;

    INSERT INTO public.one_vs_one_results (
      match_id, submitted_by, claimed_winner_id, player_one_score, player_two_score,
      status, verified_by, verified_at, admin_notes
    ) VALUES (
      p_match_id, COALESCE(v_p1.user_id, v_match.created_by), v_effective_winner,
      v_score_1, v_score_2, 'verified', v_admin_id, v_now, v_clean_reason
    )
    ON CONFLICT (match_id) DO UPDATE SET
      claimed_winner_id = EXCLUDED.claimed_winner_id,
      player_one_score = EXCLUDED.player_one_score,
      player_two_score = EXCLUDED.player_two_score,
      status = 'verified',
      verified_by = v_admin_id,
      verified_at = v_now,
      admin_notes = v_clean_reason,
      updated_at = v_now;

    v_new_status := 'completed';
    UPDATE public.one_vs_one_match_players SET is_active = false WHERE match_id = p_match_id;
    UPDATE public.one_vs_one_disputes
    SET status = 'resolved', admin_notes = v_clean_reason, resolved_by = v_admin_id, resolved_at = v_now, updated_at = v_now
    WHERE match_id = p_match_id AND status IN ('open', 'under_review');

    IF v_settlement.id IS NOT NULL AND v_settlement.status = 'completed' AND (v_settlement.winner_id IS DISTINCT FROM v_effective_winner) THEN
      v_needs_fin_reconcile := true;
    END IF;
  ELSIF p_operation IN ('reopen', 'reset', 'reverse_result') THEN
    v_new_status := CASE
      WHEN v_p2.id IS NOT NULL THEN 'in_progress'
      ELSE 'waiting'
    END;
    UPDATE public.one_vs_one_match_players SET is_active = true WHERE match_id = p_match_id;
    IF p_operation IN ('reset', 'reverse_result') AND v_result.id IS NOT NULL THEN
      UPDATE public.one_vs_one_results
      SET status = 'disputed',
          claimed_winner_id = NULL,
          player_one_score = 0,
          player_two_score = 0,
          admin_notes = v_clean_reason,
          updated_at = v_now
      WHERE id = v_result.id;
    END IF;
    IF v_settlement.id IS NOT NULL AND v_settlement.status = 'completed' THEN
      v_needs_fin_reconcile := true;
    END IF;
  ELSIF p_operation = 'cancel_and_refund' THEN
    v_new_status := 'cancelled';
    UPDATE public.one_vs_one_match_players SET is_active = false WHERE match_id = p_match_id;
    UPDATE public.one_vs_one_disputes
    SET status = 'resolved', admin_notes = 'Cancelled: ' || v_clean_reason, resolved_by = v_admin_id, resolved_at = v_now, updated_at = v_now
    WHERE match_id = p_match_id AND status IN ('open', 'under_review');
    IF v_settlement.id IS NOT NULL AND v_settlement.status = 'completed' THEN
      v_needs_fin_reconcile := true;
    END IF;
  ELSIF p_operation = 'reassign_players' THEN
    IF v_match.status IN ('completed', 'cancelled') THEN
      RETURN jsonb_build_object('success', false, 'error', 'Reopen 1v1 match before reassigning players.');
    END IF;
    IF p_new_p1_user_id IS NOT NULL AND p_new_p2_user_id IS NOT NULL AND p_new_p1_user_id = p_new_p2_user_id THEN
      RETURN jsonb_build_object('success', false, 'error', 'Player 1 and Player 2 cannot be the same user.');
    END IF;
    IF p_new_p1_user_id IS NOT NULL AND v_p1.id IS NOT NULL THEN
      UPDATE public.one_vs_one_match_players SET user_id = p_new_p1_user_id WHERE id = v_p1.id;
    END IF;
    IF p_new_p2_user_id IS NOT NULL THEN
      IF v_p2.id IS NOT NULL THEN
        UPDATE public.one_vs_one_match_players SET user_id = p_new_p2_user_id WHERE id = v_p2.id;
      ELSE
        INSERT INTO public.one_vs_one_match_players (match_id, user_id, player_position, ready_status, is_active)
        VALUES (p_match_id, p_new_p2_user_id, 2, 'ready', true);
      END IF;
    END IF;
  END IF;

  v_new_version := v_match.version + 1;

  UPDATE public.one_vs_one_matches
  SET status = v_new_status,
      completed_at = CASE WHEN v_new_status = 'completed' THEN COALESCE(completed_at, v_now) WHEN v_new_status IN ('in_progress', 'waiting') THEN NULL ELSE completed_at END,
      cancelled_at = CASE WHEN v_new_status = 'cancelled' THEN COALESCE(cancelled_at, v_now) WHEN v_new_status IN ('in_progress', 'waiting') THEN NULL ELSE cancelled_at END,
      paused_at = CASE WHEN p_operation = 'pause' THEN v_now WHEN p_operation <> 'pause' THEN NULL ELSE paused_at END,
      pause_reason = CASE WHEN p_operation = 'pause' THEN v_clean_reason WHEN p_operation <> 'pause' THEN NULL ELSE pause_reason END,
      paused_by = CASE WHEN p_operation = 'pause' THEN v_admin_id WHEN p_operation <> 'pause' THEN NULL ELSE paused_by END,
      admin_override_count = admin_override_count + 1,
      last_admin_action_at = v_now,
      version = v_new_version,
      updated_at = v_now
  WHERE id = p_match_id;

  IF v_needs_fin_reconcile AND v_settlement.id IS NOT NULL THEN
    UPDATE public.one_vs_one_settlements
    SET status = 'under_review',
        failure_reason = 'Admin match override requires financial reconciliation: ' || v_clean_reason,
        updated_at = v_now
    WHERE id = v_settlement.id;
  END IF;

  v_new_snapshot := jsonb_build_object(
    'match_status', v_new_status,
    'version', v_new_version,
    'player_one_score', p_player_one_score,
    'player_two_score', p_player_two_score,
    'winner_id', v_effective_winner,
    'financial_reconciliation_required', v_needs_fin_reconcile
  );

  INSERT INTO public.one_vs_one_events (match_id, actor_id, event_type, event_payload)
  VALUES (
    p_match_id, v_admin_id, 'admin_' || p_operation,
    jsonb_build_object('admin_role', v_admin_role, 'reason', v_clean_reason, 'new_values', v_new_snapshot)
  );

  INSERT INTO public.match_admin_audit_logs (
    match_engine, match_id, admin_id, admin_role, action, reason,
    previous_values, new_values, financial_impact, idempotency_key
  ) VALUES (
    'one_vs_one', p_match_id, v_admin_id, v_admin_role, 'ONE_VS_ONE_' || upper(p_operation), v_clean_reason,
    v_prev_snapshot, v_new_snapshot,
    jsonb_build_object('financial_reconciliation_required', v_needs_fin_reconcile, 'match_mode', v_match.match_mode),
    NULLIF(trim(COALESCE(p_idempotency_key, '')), '')
  );

  INSERT INTO public.admin_audit_logs (
    admin_id, action, entity_type, details, previous_values, new_values, reason, status
  ) VALUES (
    v_admin_id, 'ONE_VS_ONE_' || upper(p_operation), 'one_vs_one_matches',
    jsonb_build_object('match_id', p_match_id, 'match_code', v_match.match_code, 'admin_role', v_admin_role),
    v_prev_snapshot, v_new_snapshot, v_clean_reason, 'success'
  );

  IF v_p1.user_id IS NOT NULL THEN
    INSERT INTO public.player_notifications (user_id, title, message, type, action_url)
    VALUES (
      v_p1.user_id,
      '1 VS 1 Match Updated by Admin',
      format('Match %s was updated (%s). Reason: %s', v_match.match_code, upper(replace(p_operation, '_', ' ')), v_clean_reason),
      'tournament',
      '/dashboard/matches?mode=1v1'
    );
  END IF;
  IF v_p2.user_id IS NOT NULL THEN
    INSERT INTO public.player_notifications (user_id, title, message, type, action_url)
    VALUES (
      v_p2.user_id,
      '1 VS 1 Match Updated by Admin',
      format('Match %s was updated (%s). Reason: %s', v_match.match_code, upper(replace(p_operation, '_', ' ')), v_clean_reason),
      'tournament',
      '/dashboard/matches?mode=1v1'
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'match_id', p_match_id,
    'status', v_new_status,
    'version', v_new_version,
    'financial_reconciliation_required', v_needs_fin_reconcile
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_manage_one_vs_one_match(uuid, uuid, text, integer, integer, integer, uuid, boolean, boolean, uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_manage_one_vs_one_match(uuid, uuid, text, integer, integer, integer, uuid, boolean, boolean, uuid, uuid, text, text) TO service_role;

-- ----------------------------------------------------------------------------
-- 3. PLAYER WARNINGS & MATCH REMOVAL RPCs (FIX NOTIFICATION TYPE -> 'system'/'tournament')
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.admin_manage_player_warning(
  p_admin_id uuid,
  p_action text,
  p_user_id uuid DEFAULT NULL,
  p_warning_id uuid DEFAULT NULL,
  p_match_engine text DEFAULT 'general',
  p_match_id uuid DEFAULT NULL,
  p_tournament_id uuid DEFAULT NULL,
  p_participant_id uuid DEFAULT NULL,
  p_severity text DEFAULT 'minor',
  p_category text DEFAULT 'conduct',
  p_reason text DEFAULT NULL,
  p_evidence_url text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_admin_id uuid;
  v_admin_role text;
  v_clean_reason text := trim(COALESCE(p_reason, ''));
  v_warning RECORD;
  v_new_id uuid;
  v_now timestamptz := now();
BEGIN
  SELECT admin_id, admin_role INTO v_admin_id, v_admin_role
  FROM public._resolve_acting_admin(p_admin_id, ARRAY['super_admin', 'admin', 'moderator']);

  IF length(v_clean_reason) < 3 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Reason (minimum 3 characters) is required.');
  END IF;

  IF p_action = 'issue' THEN
    IF p_user_id IS NULL THEN
      RETURN jsonb_build_object('success', false, 'error', 'Target player user ID is required.');
    END IF;
    INSERT INTO public.player_warnings (
      user_id, participant_id, match_engine, match_id, tournament_id,
      severity, category, reason, evidence_url, status, issued_by, issued_by_role
    ) VALUES (
      p_user_id, p_participant_id, COALESCE(p_match_engine, 'general'), p_match_id, p_tournament_id,
      COALESCE(p_severity, 'minor'), COALESCE(NULLIF(trim(p_category), ''), 'conduct'),
      v_clean_reason, NULLIF(trim(COALESCE(p_evidence_url, '')), ''), 'active', v_admin_id, v_admin_role
    ) RETURNING id INTO v_new_id;

    INSERT INTO public.admin_audit_logs (admin_id, target_user_id, action, entity_type, details, reason, status)
    VALUES (
      v_admin_id, p_user_id, 'PLAYER_WARNING_ISSUED', 'player_warnings',
      jsonb_build_object('warning_id', v_new_id, 'severity', p_severity, 'category', p_category, 'match_id', p_match_id, 'match_engine', p_match_engine),
      v_clean_reason, 'success'
    );

    IF p_match_id IS NOT NULL AND p_match_engine IN ('tournament', 'one_vs_one') THEN
      INSERT INTO public.match_admin_audit_logs (
        match_engine, match_id, tournament_id, admin_id, admin_role, action, reason, previous_values, new_values
      ) VALUES (
        p_match_engine, p_match_id, p_tournament_id, v_admin_id, v_admin_role, 'PLAYER_WARNING_ISSUED',
        v_clean_reason, '{}'::jsonb, jsonb_build_object('warning_id', v_new_id, 'user_id', p_user_id, 'severity', p_severity)
      );
    END IF;

    INSERT INTO public.player_notifications (user_id, title, message, type, action_url)
    VALUES (
      p_user_id,
      'Official Match Warning Issued',
      format('An administrator issued a %s warning (%s): %s', COALESCE(p_severity, 'minor'), COALESCE(p_category, 'conduct'), v_clean_reason),
      'system',
      '/dashboard/matches'
    );

    RETURN jsonb_build_object('success', true, 'warning_id', v_new_id);
  ELSIF p_action = 'revoke' THEN
    IF p_warning_id IS NULL THEN
      RETURN jsonb_build_object('success', false, 'error', 'Warning ID is required.');
    END IF;
    SELECT * INTO v_warning FROM public.player_warnings WHERE id = p_warning_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', false, 'error', 'Warning not found.');
    END IF;
    IF v_warning.status = 'revoked' THEN
      RETURN jsonb_build_object('success', true, 'already_revoked', true);
    END IF;

    UPDATE public.player_warnings
    SET status = 'revoked', revoked_by = v_admin_id, revoked_reason = v_clean_reason, revoked_at = v_now, updated_at = v_now
    WHERE id = p_warning_id;

    INSERT INTO public.admin_audit_logs (admin_id, target_user_id, action, entity_type, details, reason, status)
    VALUES (v_admin_id, v_warning.user_id, 'PLAYER_WARNING_REVOKED', 'player_warnings', jsonb_build_object('warning_id', p_warning_id), v_clean_reason, 'success');

    IF v_warning.match_id IS NOT NULL AND v_warning.match_engine IN ('tournament', 'one_vs_one') THEN
      INSERT INTO public.match_admin_audit_logs (
        match_engine, match_id, tournament_id, admin_id, admin_role, action, reason, previous_values, new_values
      ) VALUES (
        v_warning.match_engine, v_warning.match_id, v_warning.tournament_id, v_admin_id, v_admin_role,
        'PLAYER_WARNING_REVOKED', v_clean_reason,
        jsonb_build_object('warning_id', p_warning_id, 'status', 'active'),
        jsonb_build_object('warning_id', p_warning_id, 'status', 'revoked')
      );
    END IF;

    INSERT INTO public.player_notifications (user_id, title, message, type, action_url)
    VALUES (
      v_warning.user_id,
      'Warning Revoked',
      format('A previous official warning (%s) was revoked by administration: %s', v_warning.category, v_clean_reason),
      'system',
      '/dashboard/matches'
    );

    RETURN jsonb_build_object('success', true, 'warning_id', p_warning_id);
  ELSE
    RETURN jsonb_build_object('success', false, 'error', 'Unsupported warning action.');
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_manage_player_warning(uuid, text, uuid, uuid, text, uuid, uuid, uuid, text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_manage_player_warning(uuid, text, uuid, uuid, text, uuid, uuid, uuid, text, text, text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_remove_tournament_player_from_match(
  p_admin_id uuid,
  p_match_id uuid,
  p_participant_id uuid,
  p_expected_version integer DEFAULT NULL,
  p_disqualify_from_tournament boolean DEFAULT false,
  p_award_walkover_to_opponent boolean DEFAULT false,
  p_replacement_participant_id uuid DEFAULT NULL,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_admin_id uuid;
  v_admin_role text;
  v_clean_reason text := trim(COALESCE(p_reason, ''));
  v_match RECORD;
  v_opponent_id uuid;
  v_removed_user_id uuid;
  v_res jsonb;
  v_now timestamptz := now();
BEGIN
  SELECT admin_id, admin_role INTO v_admin_id, v_admin_role
  FROM public._resolve_acting_admin(p_admin_id, ARRAY['super_admin', 'admin']);

  IF length(v_clean_reason) < 3 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Removal reason (minimum 3 characters) is required.');
  END IF;

  SELECT * INTO v_match FROM public.matches WHERE id = p_match_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Match not found.');
  END IF;

  IF p_participant_id NOT IN (COALESCE(v_match.participant_a, gen_random_uuid()), COALESCE(v_match.participant_b, gen_random_uuid())) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Participant is not in this match.');
  END IF;

  v_opponent_id := CASE WHEN v_match.participant_a = p_participant_id THEN v_match.participant_b ELSE v_match.participant_a END;
  SELECT user_id INTO v_removed_user_id FROM public.participants WHERE id = p_participant_id;

  IF p_disqualify_from_tournament THEN
    UPDATE public.participants
    SET status = 'disqualified', updated_at = v_now
    WHERE id = p_participant_id;
  END IF;

  IF p_award_walkover_to_opponent AND v_opponent_id IS NOT NULL THEN
    v_res := public.admin_manage_tournament_match(
      p_admin_id => v_admin_id,
      p_match_id => p_match_id,
      p_operation => 'set_walkover',
      p_expected_version => p_expected_version,
      p_winner_id => v_opponent_id,
      p_reason => 'Player removed (' || v_clean_reason || ')',
      p_cascade_downstream => false
    );
  ELSE
    v_res := public.admin_manage_tournament_match(
      p_admin_id => v_admin_id,
      p_match_id => p_match_id,
      p_operation => 'reassign_players',
      p_expected_version => p_expected_version,
      p_participant_a => CASE WHEN v_match.participant_a = p_participant_id THEN p_replacement_participant_id ELSE v_match.participant_a END,
      p_participant_b => CASE WHEN v_match.participant_b = p_participant_id THEN p_replacement_participant_id ELSE v_match.participant_b END,
      p_reason => 'Player removed from match: ' || v_clean_reason,
      p_cascade_downstream => false
    );
  END IF;

  IF v_removed_user_id IS NOT NULL AND COALESCE((v_res ->> 'success')::boolean, false) THEN
    INSERT INTO public.player_notifications (user_id, title, message, type, action_url)
    VALUES (
      v_removed_user_id,
      CASE WHEN p_disqualify_from_tournament THEN 'Disqualified from Tournament Match' ELSE 'Removed from Match Fixture' END,
      format('You were removed from match #%s by administration. Reason: %s', v_match.match_position, v_clean_reason),
      'tournament',
      '/dashboard/matches'
    );
  END IF;

  RETURN v_res;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_remove_tournament_player_from_match(uuid, uuid, uuid, integer, boolean, boolean, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_remove_tournament_player_from_match(uuid, uuid, uuid, integer, boolean, boolean, uuid, text) TO service_role;

-- ----------------------------------------------------------------------------
-- 4. 1v1 FINANCIAL RECONCILIATION (CROSS-ACTION REVERSAL & A->B->A TOGGLES)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.admin_reconcile_one_vs_one_financials(
  p_admin_id uuid,
  p_match_id uuid,
  p_action text,
  p_reason text,
  p_idempotency_key text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_admin_id uuid;
  v_admin_role text;
  v_clean_reason text := trim(COALESCE(p_reason, ''));
  v_match RECORD;
  v_result RECORD;
  v_card RECORD;
  v_settlement RECORD;
  v_unreversed_prize RECORD;
  v_old_wallet RECORD;
  v_new_wallet RECORD;
  v_old_before bigint;
  v_old_after bigint;
  v_new_before bigint;
  v_new_after bigint;
  v_prize_paise bigint;
  v_prize_inr numeric(10, 2);
  v_rev_ref text;
  v_new_ref text;
  v_new_tx_id uuid;
  v_p RECORD;
  v_now timestamptz := now();
  v_key text;
  v_win_idem text;
BEGIN
  SELECT admin_id, admin_role INTO v_admin_id, v_admin_role
  FROM public._resolve_acting_admin(p_admin_id, ARRAY['super_admin', 'finance_admin']);

  IF length(v_clean_reason) < 5 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Financial reconciliation reason (minimum 5 characters) is required.');
  END IF;

  SELECT * INTO v_match FROM public.one_vs_one_matches WHERE id = p_match_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', '1v1 match not found.');
  END IF;

  v_key := COALESCE(
    NULLIF(trim(COALESCE(p_idempotency_key, '')), ''),
    '1v1-finrec-' || p_match_id::text || '-' || p_action || '-v' || v_match.version::text
  );

  SELECT * INTO v_card FROM public.one_vs_one_cards WHERE id = v_match.card_id;
  SELECT * INTO v_result FROM public.one_vs_one_results WHERE match_id = p_match_id FOR UPDATE;
  SELECT * INTO v_settlement FROM public.one_vs_one_settlements WHERE match_id = p_match_id FOR UPDATE;

  -- Look up ONLY the latest unreversed ONE_VS_ONE_PRIZE credit for this match
  SELECT wt.* INTO v_unreversed_prize
  FROM public.wallet_transactions wt
  WHERE wt.reference_type = 'one_vs_one_match'
    AND wt.reference_id = p_match_id::text
    AND wt.transaction_type = 'ONE_VS_ONE_PRIZE'
    AND wt.status = 'completed'
    AND NOT EXISTS (
      SELECT 1 FROM public.wallet_transactions rev
      WHERE rev.reference_type = 'one_vs_one_match'
        AND rev.reference_id = p_match_id::text
        AND rev.transaction_type = 'ADMIN_DEBIT'
        AND rev.status = 'completed'
        AND rev.metadata ->> 'reversed_tx_id' = wt.id::text
    )
  ORDER BY wt.created_at DESC
  LIMIT 1;

  IF p_action = 'reverse_prize_and_refund_entries' THEN
    IF v_unreversed_prize.id IS NOT NULL THEN
      SELECT * INTO v_old_wallet FROM public.player_wallets WHERE user_id = v_unreversed_prize.user_id FOR UPDATE;
      IF v_old_wallet.available_balance_paise < v_unreversed_prize.amount_paise THEN
        RETURN jsonb_build_object(
          'success', false,
          'code', 'INSUFFICIENT_BALANCE_FOR_REVERSAL',
          'error', format('Previous winner wallet balance (₹%s) is lower than prize ₹%s. Hold/adjust wallet before reversing.',
            ROUND(v_old_wallet.available_balance_paise::numeric / 100, 2)::text, v_unreversed_prize.amount_inr::text)
        );
      END IF;

      v_old_before := v_old_wallet.available_balance_paise;
      v_old_after := v_old_before - v_unreversed_prize.amount_paise;
      v_rev_ref := 'TX-1V1-REV-' || to_char(v_now, 'YYYYMMDD') || '-' || upper(substr(gen_random_uuid()::text, 1, 8));

      UPDATE public.player_wallets
      SET available_balance_paise = v_old_after,
          total_earnings_paise = GREATEST(0, total_earnings_paise - v_unreversed_prize.amount_paise),
          version = version + 1,
          updated_at = v_now
      WHERE id = v_old_wallet.id;

      INSERT INTO public.wallet_transactions (
        transaction_ref, wallet_id, user_id, transaction_type, amount_paise, amount_inr,
        status, reference_type, reference_id, description, idempotency_key, balance_after_paise, created_by, metadata
      ) VALUES (
        v_rev_ref, v_old_wallet.id, v_unreversed_prize.user_id, 'ADMIN_DEBIT',
        v_unreversed_prize.amount_paise, v_unreversed_prize.amount_inr, 'completed',
        'one_vs_one_match', p_match_id::text,
        '1v1 Prize Reversal (' || v_match.match_code || '): ' || v_clean_reason,
        '1v1-rev-tx-' || v_unreversed_prize.id::text,
        v_old_after, v_admin_id,
        jsonb_build_object('reversed_tx_id', v_unreversed_prize.id::text, 'reason', v_clean_reason)
      );
    END IF;

    IF v_match.match_mode = 'real' THEN
      FOR v_p IN (SELECT user_id FROM public.one_vs_one_match_players WHERE match_id = p_match_id) LOOP
        PERFORM public.refund_one_vs_one_entry(p_match_id, v_p.user_id, v_clean_reason);
      END LOOP;
    END IF;

    IF v_settlement.id IS NOT NULL THEN
      UPDATE public.one_vs_one_settlements
      SET status = 'cancelled',
          winner_id = NULL,
          failure_reason = 'Reversed & refunded by finance admin: ' || v_clean_reason,
          updated_at = v_now
      WHERE id = v_settlement.id;
    END IF;
  ELSIF p_action = 'reconcile_winner_change' THEN
    IF v_match.status <> 'completed' OR v_result.id IS NULL THEN
      RETURN jsonb_build_object('success', false, 'error', 'Match must be in completed state with verified result before winner financial reconciliation.');
    END IF;

    IF v_match.match_mode <> 'real' THEN
      UPDATE public.one_vs_one_settlements
      SET winner_id = v_result.claimed_winner_id,
          status = 'completed',
          failure_reason = NULL,
          settled_at = v_now,
          updated_at = v_now
      WHERE match_id = p_match_id;
    ELSE
      -- Reverse unreversed prior prize ONLY if it was paid to a DIFFERENT player than current winner
      IF v_unreversed_prize.id IS NOT NULL AND v_unreversed_prize.user_id IS DISTINCT FROM v_result.claimed_winner_id THEN
        SELECT * INTO v_old_wallet FROM public.player_wallets WHERE user_id = v_unreversed_prize.user_id FOR UPDATE;
        IF v_old_wallet.available_balance_paise < v_unreversed_prize.amount_paise THEN
          RETURN jsonb_build_object(
            'success', false,
            'code', 'INSUFFICIENT_BALANCE_FOR_REVERSAL',
            'error', format('Prior winner balance (₹%s) is insufficient to debit ₹%s automatically.',
              ROUND(v_old_wallet.available_balance_paise::numeric / 100, 2)::text, v_unreversed_prize.amount_inr::text)
          );
        END IF;

        v_old_before := v_old_wallet.available_balance_paise;
        v_old_after := v_old_before - v_unreversed_prize.amount_paise;
        v_rev_ref := 'TX-1V1-REV-' || to_char(v_now, 'YYYYMMDD') || '-' || upper(substr(gen_random_uuid()::text, 1, 8));

        UPDATE public.player_wallets
        SET available_balance_paise = v_old_after,
            total_earnings_paise = GREATEST(0, total_earnings_paise - v_unreversed_prize.amount_paise),
            version = version + 1,
            updated_at = v_now
        WHERE id = v_old_wallet.id;

        INSERT INTO public.wallet_transactions (
          transaction_ref, wallet_id, user_id, transaction_type, amount_paise, amount_inr,
          status, reference_type, reference_id, description, idempotency_key, balance_after_paise, created_by, metadata
        ) VALUES (
          v_rev_ref, v_old_wallet.id, v_unreversed_prize.user_id, 'ADMIN_DEBIT',
          v_unreversed_prize.amount_paise, v_unreversed_prize.amount_inr, 'completed',
          'one_vs_one_match', p_match_id::text,
          '1v1 Winner Correction Debit (' || v_match.match_code || '): ' || v_clean_reason,
          '1v1-rev-tx-' || v_unreversed_prize.id::text,
          v_old_after, v_admin_id,
          jsonb_build_object('reversed_tx_id', v_unreversed_prize.id::text, 'reason', v_clean_reason)
        );
      END IF;

      IF v_result.claimed_winner_id IS NULL THEN
        FOR v_p IN (SELECT user_id FROM public.one_vs_one_match_players WHERE match_id = p_match_id) LOOP
          PERFORM public.refund_one_vs_one_entry(p_match_id, v_p.user_id, 'Draw reconciliation: ' || v_clean_reason);
        END LOOP;
        UPDATE public.one_vs_one_settlements
        SET winner_id = NULL, amount_paise = 0, amount_inr = 0, status = 'completed', failure_reason = NULL, settled_at = v_now, updated_at = v_now
        WHERE match_id = p_match_id;
      ELSE
        v_prize_inr := COALESCE(v_card.advertised_payout, 0);
        v_prize_paise := round(v_prize_inr * 100)::bigint;
        v_win_idem := v_key || '-win-' || v_result.claimed_winner_id::text;

        -- Credit only if current winner does NOT already hold an unreversed ONE_VS_ONE_PRIZE for this match
        IF v_prize_paise > 0
           AND (v_unreversed_prize.id IS NULL OR v_unreversed_prize.user_id IS DISTINCT FROM v_result.claimed_winner_id)
           AND NOT EXISTS (SELECT 1 FROM public.wallet_transactions WHERE idempotency_key = v_win_idem)
        THEN
          SELECT * INTO v_new_wallet FROM public.player_wallets WHERE user_id = v_result.claimed_winner_id FOR UPDATE;
          IF NOT FOUND THEN
            INSERT INTO public.player_wallets (user_id, available_balance_paise)
            VALUES (v_result.claimed_winner_id, 0)
            RETURNING * INTO v_new_wallet;
          END IF;

          v_new_before := v_new_wallet.available_balance_paise;
          v_new_after := v_new_before + v_prize_paise;
          v_new_ref := 'TXN-1V1-WIN-REC-' || to_char(v_now, 'YYYYMMDD') || '-' || upper(substr(gen_random_uuid()::text, 1, 8));

          UPDATE public.player_wallets
          SET available_balance_paise = v_new_after,
              total_earnings_paise = total_earnings_paise + v_prize_paise,
              version = version + 1,
              updated_at = v_now
          WHERE id = v_new_wallet.id;

          INSERT INTO public.wallet_transactions (
            transaction_ref, wallet_id, user_id, transaction_type, amount_paise, amount_inr,
            status, reference_type, reference_id, description, idempotency_key, balance_after_paise, created_by, metadata
          ) VALUES (
            v_new_ref, v_new_wallet.id, v_result.claimed_winner_id, 'ONE_VS_ONE_PRIZE',
            v_prize_paise, v_prize_inr, 'completed', 'one_vs_one_match', p_match_id::text,
            '1v1 Reconciled Victory (' || v_match.match_code || ')',
            v_win_idem,
            v_new_after, v_admin_id,
            jsonb_build_object('reconciled', true, 'reason', v_clean_reason, 'match_version', v_match.version)
          ) RETURNING id INTO v_new_tx_id;
        END IF;

        INSERT INTO public.one_vs_one_settlements (
          settlement_ref, match_id, winner_id, card_id, amount_paise, amount_inr,
          mode, status, wallet_transaction_id, idempotency_key, settled_at, metadata
        ) VALUES (
          'SETTLE-1V1-' || to_char(v_now, 'YYYYMMDD') || '-' || upper(substr(gen_random_uuid()::text, 1, 8)),
          p_match_id, v_result.claimed_winner_id, v_match.card_id, v_prize_paise, v_prize_inr,
          'real', 'completed', COALESCE(v_new_tx_id, v_settlement.wallet_transaction_id),
          'settle-1v1-' || p_match_id::text, v_now,
          jsonb_build_object('reconciled_by', v_admin_id, 'reason', v_clean_reason)
        )
        ON CONFLICT (match_id) DO UPDATE SET
          winner_id = EXCLUDED.winner_id,
          amount_paise = EXCLUDED.amount_paise,
          amount_inr = EXCLUDED.amount_inr,
          status = 'completed',
          wallet_transaction_id = COALESCE(EXCLUDED.wallet_transaction_id, one_vs_one_settlements.wallet_transaction_id),
          failure_reason = NULL,
          settled_at = v_now,
          updated_at = v_now;
      END IF;
    END IF;
  ELSE
    RETURN jsonb_build_object('success', false, 'error', 'Unsupported 1v1 financial reconciliation action.');
  END IF;

  INSERT INTO public.financial_audit_logs (actor_id, action, target_type, target_id, previous_state, new_state, metadata)
  VALUES (
    v_admin_id, 'ONE_VS_ONE_FINANCIAL_RECONCILE', 'one_vs_one_matches', p_match_id::text,
    jsonb_build_object('settlement', CASE WHEN v_settlement.id IS NOT NULL THEN to_jsonb(v_settlement) ELSE NULL END),
    jsonb_build_object('action', p_action, 'winner_id', v_result.claimed_winner_id, 'match_version', v_match.version),
    jsonb_build_object('reason', v_clean_reason, 'admin_role', v_admin_role)
  );

  INSERT INTO public.match_admin_audit_logs (
    match_engine, match_id, admin_id, admin_role, action, reason, previous_values, new_values, financial_impact, idempotency_key
  ) VALUES (
    'one_vs_one', p_match_id, v_admin_id, v_admin_role, 'ONE_VS_ONE_FINANCIAL_RECONCILE_' || upper(p_action),
    v_clean_reason,
    jsonb_build_object('settlement_winner', v_settlement.winner_id, 'settlement_status', v_settlement.status),
    jsonb_build_object('new_winner', v_result.claimed_winner_id, 'action', p_action),
    jsonb_build_object('reconciled', true, 'mode', v_match.match_mode),
    v_key
  ) ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

  RETURN jsonb_build_object('success', true, 'action', p_action);
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_reconcile_one_vs_one_financials(uuid, uuid, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_reconcile_one_vs_one_financials(uuid, uuid, text, text, text) TO service_role;

-- ----------------------------------------------------------------------------
-- 5. HARDEN admin_resolve_one_vs_one_dispute (REMOVE UNSAFE 0-0 & LOCK ACL)
-- ----------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.admin_resolve_one_vs_one_dispute(uuid, uuid, uuid, text);

CREATE OR REPLACE FUNCTION public.admin_resolve_one_vs_one_dispute(
  p_dispute_id uuid,
  p_admin_id uuid DEFAULT NULL::uuid,
  p_winner_id uuid DEFAULT NULL::uuid,
  p_admin_notes text DEFAULT NULL::text,
  p_player_one_score integer DEFAULT NULL::integer,
  p_player_two_score integer DEFAULT NULL::integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_admin_id uuid;
  v_admin_role text;
  v_dispute RECORD;
  v_match RECORD;
  v_existing_result RECORD;
  v_final_s1 integer;
  v_final_s2 integer;
  v_settle_res jsonb;
  v_clean_notes text := trim(COALESCE(p_admin_notes, 'Resolved by administrative review.'));
  v_now timestamptz := now();
BEGIN
  SELECT admin_id, admin_role INTO v_admin_id, v_admin_role
  FROM public._resolve_acting_admin(p_admin_id, ARRAY['super_admin', 'admin', 'moderator']);

  SELECT * INTO v_dispute FROM public.one_vs_one_disputes WHERE id = p_dispute_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Dispute not found.');
  END IF;

  IF v_dispute.status = 'resolved' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Dispute has already been resolved.');
  END IF;

  SELECT * INTO v_match FROM public.one_vs_one_matches WHERE id = v_dispute.match_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Associated 1v1 match not found.');
  END IF;

  IF p_winner_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.one_vs_one_match_players WHERE match_id = v_dispute.match_id AND user_id = p_winner_id
  ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid winner selection: Selected user is not a participant of this match.');
  END IF;

  SELECT * INTO v_existing_result FROM public.one_vs_one_results WHERE match_id = v_dispute.match_id FOR UPDATE;

  IF p_player_one_score IS NOT NULL AND p_player_two_score IS NOT NULL THEN
    IF p_player_one_score < 0 OR p_player_two_score < 0 THEN
      RETURN jsonb_build_object('success', false, 'error', 'Reviewed scores cannot be negative.');
    END IF;
    v_final_s1 := p_player_one_score;
    v_final_s2 := p_player_two_score;
  ELSIF v_existing_result.id IS NOT NULL THEN
    -- Preserve actual submitted/reviewed scores instead of forcing 0-0
    v_final_s1 := v_existing_result.player_one_score;
    v_final_s2 := v_existing_result.player_two_score;
  ELSE
    RETURN jsonb_build_object('success', false, 'error', 'Reviewed Player 1 and Player 2 scores are required when no prior result record exists.');
  END IF;

  UPDATE public.one_vs_one_disputes
  SET status = 'resolved',
      admin_notes = v_clean_notes,
      resolved_by = v_admin_id,
      resolved_at = v_now,
      updated_at = v_now
  WHERE id = p_dispute_id;

  INSERT INTO public.one_vs_one_results (
    match_id, submitted_by, claimed_winner_id, player_one_score, player_two_score,
    status, verified_by, verified_at, admin_notes
  ) VALUES (
    v_dispute.match_id, v_dispute.submitted_by, p_winner_id, v_final_s1, v_final_s2,
    'verified', v_admin_id, v_now, v_clean_notes
  )
  ON CONFLICT (match_id) DO UPDATE SET
    status = 'verified',
    claimed_winner_id = EXCLUDED.claimed_winner_id,
    player_one_score = EXCLUDED.player_one_score,
    player_two_score = EXCLUDED.player_two_score,
    verified_by = v_admin_id,
    verified_at = v_now,
    admin_notes = v_clean_notes,
    updated_at = v_now;

  UPDATE public.one_vs_one_matches
  SET status = 'completed',
      completed_at = COALESCE(completed_at, v_now),
      version = version + 1,
      last_admin_action_at = v_now,
      updated_at = v_now
  WHERE id = v_dispute.match_id;

  UPDATE public.one_vs_one_match_players SET is_active = false WHERE match_id = v_dispute.match_id;

  INSERT INTO public.one_vs_one_events (match_id, actor_id, event_type, event_payload)
  VALUES (
    v_dispute.match_id, v_admin_id, 'dispute_resolved',
    jsonb_build_object(
      'resolved_by', v_admin_id,
      'admin_role', v_admin_role,
      'winner_id', p_winner_id,
      'player_one_score', v_final_s1,
      'player_two_score', v_final_s2,
      'notes', v_clean_notes
    )
  );

  INSERT INTO public.match_admin_audit_logs (
    match_engine, match_id, admin_id, admin_role, action, reason, previous_values, new_values
  ) VALUES (
    'one_vs_one', v_dispute.match_id, v_admin_id, v_admin_role, 'ONE_VS_ONE_DISPUTE_RESOLVED', v_clean_notes,
    jsonb_build_object('dispute_status', v_dispute.status, 'prior_result', CASE WHEN v_existing_result.id IS NOT NULL THEN to_jsonb(v_existing_result) ELSE NULL END),
    jsonb_build_object('winner_id', p_winner_id, 'player_one_score', v_final_s1, 'player_two_score', v_final_s2)
  );

  v_settle_res := public.settle_one_vs_one_match(
    v_dispute.match_id,
    v_admin_id,
    (v_match.match_mode = 'real')
  );

  RETURN jsonb_build_object('success', true, 'settlement', v_settle_res);
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_resolve_one_vs_one_dispute(uuid, uuid, uuid, text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_resolve_one_vs_one_dispute(uuid, uuid, uuid, text, integer, integer) TO service_role;

-- ----------------------------------------------------------------------------
-- 6. SAFE SUPABASE REALTIME PUBLICATION ADDITIONS (ALL RLS SELECT PROTECTED)
-- ----------------------------------------------------------------------------

DO $$
DECLARE
  v_tbl text;
BEGIN
  FOREACH v_tbl IN ARRAY ARRAY[
    'match_submissions',
    'match_disputes',
    'match_admin_audit_logs',
    'player_notifications'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = v_tbl
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', v_tbl);
    END IF;
  END LOOP;
END $$;
