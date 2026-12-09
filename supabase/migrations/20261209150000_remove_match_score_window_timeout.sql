-- Remove the 30-minute result submission window limit on tournament matches
-- and restore matches paused solely because of the 30-minute timeout.

CREATE OR REPLACE FUNCTION public.start_player_match(
  p_match_id uuid,
  p_participant_id uuid,
  p_user_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_match RECORD;
  v_tournament_id UUID;
  v_is_participant_a BOOLEAN;
  v_is_participant_b BOOLEAN;
  v_now TIMESTAMPTZ := now();
  v_new_status TEXT;
  v_both_started BOOLEAN;
  v_actual_start TIMESTAMPTZ;
BEGIN
  -- Lock match row for update
  SELECT * INTO v_match
  FROM public.matches
  WHERE id = p_match_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Match not found');
  END IF;

  v_tournament_id := COALESCE(
    v_match.tournament_id,
    (SELECT r.tournament_id FROM public.rounds r WHERE r.id = v_match.round_id),
    (SELECT g.tournament_id FROM public.groups g WHERE g.id = v_match.group_id),
    (SELECT pa.tournament_id FROM public.participants pa WHERE pa.id = v_match.participant_a)
  );

  -- Enforce authenticated caller identity unless running as service_role / postgres / admin
  IF NOT (COALESCE(auth.role(), '') = 'service_role' OR current_user = 'postgres' OR COALESCE(auth.jwt() ->> 'role', '') = 'service_role') AND NOT public.is_admin() THEN
    IF auth.uid() IS NULL OR auth.uid() != p_user_id THEN
      RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Caller identity mismatch');
    END IF;
  END IF;

  -- Validate participant authorization unless admin
  IF NOT public.is_admin() THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.participants
      WHERE id = p_participant_id AND user_id = p_user_id
    ) THEN
      RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: You are not assigned to this participant');
    END IF;
  END IF;

  v_is_participant_a := (v_match.participant_a = p_participant_id);
  v_is_participant_b := (v_match.participant_b = p_participant_id);

  IF NOT v_is_participant_a AND NOT v_is_participant_b THEN
    RETURN jsonb_build_object('success', false, 'error', 'Participant is not assigned to this match');
  END IF;

  -- Prevent restart if match is already in terminal state
  IF v_match.status IN ('completed', 'walkover', 'cancelled', 'forfeited', 'COMPLETED') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Match has already concluded (' || v_match.status || ')');
  END IF;

  -- Update individual checkin timestamp
  IF v_is_participant_a THEN
    IF v_match.player_a_started_at IS NULL THEN
      UPDATE public.matches
      SET player_a_started_at = v_now,
          tournament_id = COALESCE(tournament_id, v_tournament_id),
          updated_at = v_now
      WHERE id = p_match_id;
    END IF;
    v_both_started := (v_match.player_b_started_at IS NOT NULL);
  ELSE
    IF v_match.player_b_started_at IS NULL THEN
      UPDATE public.matches
      SET player_b_started_at = v_now,
          tournament_id = COALESCE(tournament_id, v_tournament_id),
          updated_at = v_now
      WHERE id = p_match_id;
    END IF;
    v_both_started := (v_match.player_a_started_at IS NOT NULL);
  END IF;

  -- If BOTH players have started: transition directly to in_progress with no score deadline limit
  IF v_both_started THEN
    v_actual_start := COALESCE(v_match.actual_start_time, v_now);
    v_new_status := 'in_progress';

    UPDATE public.matches
    SET status = 'in_progress',
        actual_start_time = v_actual_start,
        completion_deadline = NULL,
        submission_deadline = NULL,
        tournament_id = COALESCE(tournament_id, v_tournament_id),
        updated_at = v_now
    WHERE id = p_match_id;
  ELSE
    v_new_status := 'waiting_for_players';
    UPDATE public.matches
    SET status = 'waiting_for_players',
        tournament_id = COALESCE(tournament_id, v_tournament_id),
        updated_at = v_now
    WHERE id = p_match_id
      AND status NOT IN ('in_progress', 'awaiting_result', 'result_verification', 'disputed', 'result_pending_admin');
  END IF;

  -- Log activity
  IF v_tournament_id IS NOT NULL THEN
    INSERT INTO public.match_activity_logs (
      match_id,
      tournament_id,
      actor_id,
      actor_role,
      action,
      details
    ) VALUES (
      p_match_id,
      v_tournament_id,
      p_user_id,
      'player',
      'player_start_match',
      jsonb_build_object(
        'participant_id', p_participant_id,
        'is_participant_a', v_is_participant_a,
        'status', v_new_status,
        'both_started', v_both_started,
        'actual_start_time', v_actual_start,
        'completion_deadline', NULL
      )
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'match_id', p_match_id,
    'status', v_new_status,
    'both_started', v_both_started,
    'actual_start_time', v_actual_start,
    'completion_deadline', NULL
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.submit_player_score(
  p_match_id uuid,
  p_participant_id uuid,
  p_user_id uuid,
  p_my_score integer,
  p_opponent_score integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_match RECORD;
  v_tournament_id UUID;
  v_is_participant_a BOOLEAN;
  v_is_participant_b BOOLEAN;
  v_opp_part_id UUID;
  v_opp_sub RECORD;
  v_now TIMESTAMPTZ := now();
  v_claimed_a INTEGER;
  v_claimed_b INTEGER;
  v_opp_claimed_a INTEGER;
  v_opp_claimed_b INTEGER;
  v_matching BOOLEAN;
  v_winner_id UUID := NULL;
  v_dispute_id UUID;
BEGIN
  IF p_my_score < 0 OR p_opponent_score < 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Scores cannot be negative');
  END IF;

  SELECT * INTO v_match
  FROM public.matches
  WHERE id = p_match_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Match not found');
  END IF;

  v_tournament_id := COALESCE(
    v_match.tournament_id,
    (SELECT r.tournament_id FROM public.rounds r WHERE r.id = v_match.round_id),
    (SELECT g.tournament_id FROM public.groups g WHERE g.id = v_match.group_id),
    (SELECT pa.tournament_id FROM public.participants pa WHERE pa.id = v_match.participant_a)
  );

  IF v_tournament_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Match tournament reference could not be resolved');
  END IF;

  IF NOT (COALESCE(auth.role(), '') = 'service_role' OR current_user = 'postgres' OR COALESCE(auth.jwt() ->> 'role', '') = 'service_role') AND NOT public.is_admin() THEN
    IF auth.uid() IS NULL OR auth.uid() != p_user_id THEN
      RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Caller identity mismatch');
    END IF;
  END IF;

  IF NOT public.is_admin() THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.participants
      WHERE id = p_participant_id AND user_id = p_user_id
    ) THEN
      RETURN jsonb_build_object('success', false, 'error', 'Unauthorized participant');
    END IF;
  END IF;

  v_is_participant_a := (v_match.participant_a = p_participant_id);
  v_is_participant_b := (v_match.participant_b = p_participant_id);

  IF NOT v_is_participant_a AND NOT v_is_participant_b THEN
    RETURN jsonb_build_object('success', false, 'error', 'Participant is not assigned to this match');
  END IF;

  IF v_is_participant_a THEN
    v_opp_part_id := v_match.participant_b;
    v_claimed_a := p_my_score;
    v_claimed_b := p_opponent_score;
  ELSE
    v_opp_part_id := v_match.participant_a;
    v_claimed_a := p_opponent_score;
    v_claimed_b := p_my_score;
  END IF;

  IF v_match.actual_start_time IS NULL AND (v_match.player_a_started_at IS NULL OR v_match.player_b_started_at IS NULL) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Cannot submit score: Match has not been started by both players yet');
  END IF;

  IF v_match.status IN ('completed', 'walkover', 'cancelled', 'COMPLETED') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Match is already completed and finalized. Results cannot be modified.');
  END IF;

  INSERT INTO public.match_submissions (
    match_id, tournament_id, participant_id, user_id, my_score, opponent_score, updated_at
  ) VALUES (
    p_match_id, v_tournament_id, p_participant_id, p_user_id, p_my_score, p_opponent_score, v_now
  )
  ON CONFLICT (match_id, participant_id) DO UPDATE SET
    my_score = EXCLUDED.my_score,
    opponent_score = EXCLUDED.opponent_score,
    updated_at = v_now;

  SELECT * INTO v_opp_sub
  FROM public.match_submissions
  WHERE match_id = p_match_id AND participant_id = v_opp_part_id;

  IF NOT FOUND THEN
    UPDATE public.matches
    SET status = 'awaiting_result',
        tournament_id = COALESCE(tournament_id, v_tournament_id),
        forfeit_reason = CASE
          WHEN forfeit_reason LIKE '30-minute result submission%' THEN NULL
          ELSE forfeit_reason
        END,
        submission_deadline = NULL,
        completion_deadline = NULL,
        updated_at = v_now
    WHERE id = p_match_id;

    INSERT INTO public.match_activity_logs (
      match_id, tournament_id, actor_id, actor_role, action, details
    ) VALUES (
      p_match_id, v_tournament_id, p_user_id, 'player', 'score_submitted_single',
      jsonb_build_object('participant_id', p_participant_id, 'my_score', p_my_score, 'opponent_score', p_opponent_score)
    );

    RETURN jsonb_build_object(
      'success', true,
      'status', 'awaiting_result',
      'both_submitted', false,
      'message', 'Your score was submitted successfully. Waiting for your opponent to submit their score.'
    );
  END IF;

  IF v_is_participant_a THEN
    v_opp_claimed_a := v_opp_sub.opponent_score;
    v_opp_claimed_b := v_opp_sub.my_score;
  ELSE
    v_opp_claimed_a := v_opp_sub.my_score;
    v_opp_claimed_b := v_opp_sub.opponent_score;
  END IF;

  v_matching := (v_claimed_a = v_opp_claimed_a AND v_claimed_b = v_opp_claimed_b);

  IF v_matching THEN
    IF v_claimed_a > v_claimed_b THEN
      v_winner_id := v_match.participant_a;
    ELSIF v_claimed_b > v_claimed_a THEN
      v_winner_id := v_match.participant_b;
    ELSE
      v_winner_id := NULL;
    END IF;

    UPDATE public.matches
    SET status = 'completed',
        score_a = v_claimed_a,
        score_b = v_claimed_b,
        winner_id = v_winner_id,
        forfeit_reason = CASE
          WHEN forfeit_reason LIKE '30-minute result submission%' THEN NULL
          ELSE forfeit_reason
        END,
        submission_deadline = NULL,
        completion_deadline = NULL,
        tournament_id = COALESCE(tournament_id, v_tournament_id),
        updated_at = v_now
    WHERE id = p_match_id;

    INSERT INTO public.match_activity_logs (
      match_id, tournament_id, actor_id, actor_role, action, details
    ) VALUES (
      p_match_id, v_tournament_id, p_user_id, 'system', 'scores_matched_auto_verify',
      jsonb_build_object('score_a', v_claimed_a, 'score_b', v_claimed_b, 'winner_id', v_winner_id)
    );

    RETURN jsonb_build_object(
      'success', true,
      'status', 'completed',
      'both_submitted', true,
      'matching', true,
      'score_a', v_claimed_a,
      'score_b', v_claimed_b,
      'winner_id', v_winner_id,
      'message', 'Scores match! Result verified automatically and marked as completed.'
    );
  ELSE
    UPDATE public.matches
    SET status = 'disputed',
        tournament_id = COALESCE(tournament_id, v_tournament_id),
        forfeit_reason = 'Conflicting scores reported: P1 reported ' || v_claimed_a || '-' || v_claimed_b || ', P2 reported ' || v_opp_claimed_a || '-' || v_opp_claimed_b,
        submission_deadline = NULL,
        completion_deadline = NULL,
        updated_at = v_now
    WHERE id = p_match_id;

    INSERT INTO public.match_disputes (
      match_id, tournament_id, reporter_participant_id, opponent_participant_id,
      reason, details, reporter_score_a, reporter_score_b, opponent_score_a, opponent_score_b, status
    ) VALUES (
      p_match_id, v_tournament_id, p_participant_id, v_opp_part_id, 'conflicting_scores',
      'Conflicting scores reported: ' || v_claimed_a || '-' || v_claimed_b || ' vs ' || v_opp_claimed_a || '-' || v_opp_claimed_b,
      v_claimed_a, v_claimed_b, v_opp_claimed_a, v_opp_claimed_b, 'open'
    ) RETURNING id INTO v_dispute_id;

    INSERT INTO public.match_activity_logs (
      match_id, tournament_id, actor_id, actor_role, action, details
    ) VALUES (
      p_match_id, v_tournament_id, p_user_id, 'system', 'scores_conflict_disputed',
      jsonb_build_object('dispute_id', v_dispute_id, 'my_score_a', v_claimed_a, 'my_score_b', v_claimed_b, 'opp_score_a', v_opp_claimed_a, 'opp_score_b', v_opp_claimed_b)
    );

    RETURN jsonb_build_object(
      'success', true,
      'status', 'disputed',
      'both_submitted', true,
      'conflict', true,
      'dispute_id', v_dispute_id,
      'message', 'Conflicting scores reported. Match has been flagged as DISPUTED. Please upload screenshot proof.'
    );
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.start_player_match(uuid, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.start_player_match(uuid, uuid, uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.submit_player_score(uuid, uuid, uuid, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_player_score(uuid, uuid, uuid, integer, integer) TO authenticated, service_role;

-- Close open timeout-only disputes triggered by the old 30-minute window
UPDATE public.match_disputes md
SET status = 'closed',
    admin_notes = '30-minute match score window restriction removed',
    resolution_action = 'reopened_no_time_limit',
    resolved_at = now(),
    updated_at = now()
FROM public.matches m
WHERE md.match_id = m.id
  AND m.status = 'result_pending_admin'
  AND m.forfeit_reason LIKE '30-minute result submission%'
  AND md.reason = 'timeout_no_result'
  AND md.status = 'open';

-- Restore matches paused solely due to the 30-minute score submission timeout
UPDATE public.matches
SET status = 'in_progress',
    forfeit_reason = NULL,
    submission_deadline = NULL,
    completion_deadline = NULL,
    updated_at = now()
WHERE status = 'result_pending_admin'
  AND forfeit_reason LIKE '30-minute result submission%';

-- Clear any remaining 30-minute completion/submission deadlines on non-terminal matches
UPDATE public.matches
SET submission_deadline = NULL,
    completion_deadline = NULL,
    updated_at = now()
WHERE status NOT IN ('completed', 'walkover', 'cancelled', 'forfeited', 'COMPLETED')
  AND (submission_deadline IS NOT NULL OR completion_deadline IS NOT NULL);
