-- ==============================================================================
-- Migration: 20261209140000_fix_matches_tournament_id_and_dispute_rpc.sql
-- Purpose:
--   1. Backfill missing public.matches.tournament_id from rounds/groups/participants
--      (fixes "null value in column tournament_id of relation match_disputes").
--   2. Backfill missing public.match_activity_logs.tournament_id from matches.
--   3. Add BEFORE INSERT OR UPDATE trigger on public.matches to guarantee
--      tournament_id is always populated automatically from round_id/group_id.
--   4. Harden submit_player_score, request_match_walkover, and
--      submit_match_screenshot_proof to resolve v_tournament_id defensively
--      from rounds/groups and run with safe search_path = pg_catalog, public, pg_temp.
-- ==============================================================================

-- 1. Backfill existing matches where tournament_id IS NULL
UPDATE public.matches m
SET tournament_id = COALESCE(
  (SELECT r.tournament_id FROM public.rounds r WHERE r.id = m.round_id),
  (SELECT g.tournament_id FROM public.groups g WHERE g.id = m.group_id),
  (SELECT pa.tournament_id FROM public.participants pa WHERE pa.id = m.participant_a),
  (SELECT pb.tournament_id FROM public.participants pb WHERE pb.id = m.participant_b)
)
WHERE m.tournament_id IS NULL
  AND COALESCE(
    (SELECT r.tournament_id FROM public.rounds r WHERE r.id = m.round_id),
    (SELECT g.tournament_id FROM public.groups g WHERE g.id = m.group_id),
    (SELECT pa.tournament_id FROM public.participants pa WHERE pa.id = m.participant_a),
    (SELECT pb.tournament_id FROM public.participants pb WHERE pb.id = m.participant_b)
  ) IS NOT NULL;

-- 2. Backfill existing match_activity_logs where tournament_id IS NULL
UPDATE public.match_activity_logs mal
SET tournament_id = m.tournament_id
FROM public.matches m
WHERE mal.match_id = m.id
  AND mal.tournament_id IS NULL
  AND m.tournament_id IS NOT NULL;

-- 3. Trigger to prevent future matches rows with NULL tournament_id
CREATE OR REPLACE FUNCTION public.trg_sync_match_tournament_id()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
BEGIN
  IF NEW.tournament_id IS NULL THEN
    IF NEW.round_id IS NOT NULL THEN
      SELECT r.tournament_id INTO NEW.tournament_id FROM public.rounds r WHERE r.id = NEW.round_id;
    END IF;
    IF NEW.tournament_id IS NULL AND NEW.group_id IS NOT NULL THEN
      SELECT g.tournament_id INTO NEW.tournament_id FROM public.groups g WHERE g.id = NEW.group_id;
    END IF;
    IF NEW.tournament_id IS NULL AND NEW.participant_a IS NOT NULL THEN
      SELECT pa.tournament_id INTO NEW.tournament_id FROM public.participants pa WHERE pa.id = NEW.participant_a;
    END IF;
    IF NEW.tournament_id IS NULL AND NEW.participant_b IS NOT NULL THEN
      SELECT pb.tournament_id INTO NEW.tournament_id FROM public.participants pb WHERE pb.id = NEW.participant_b;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_match_tournament_id ON public.matches;
CREATE TRIGGER trg_sync_match_tournament_id
  BEFORE INSERT OR UPDATE ON public.matches
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_sync_match_tournament_id();

-- 4. Defensive tournament_id resolution inside submit_player_score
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

  IF v_match.submission_deadline IS NOT NULL AND v_now > v_match.submission_deadline THEN
    UPDATE public.matches
    SET status = 'result_pending_admin',
        forfeit_reason = '30-minute result submission window expired',
        tournament_id = COALESCE(tournament_id, v_tournament_id),
        updated_at = v_now
    WHERE id = p_match_id;

    INSERT INTO public.match_disputes (
      match_id, tournament_id, reporter_participant_id, opponent_participant_id, reason, details, status
    ) VALUES (
      p_match_id, v_tournament_id, p_participant_id, v_opp_part_id, 'timeout_no_result',
      'Result submission attempted after 30-minute match deadline elapsed', 'open'
    );

    RETURN jsonb_build_object(
      'success', false,
      'expired', true,
      'status', 'result_pending_admin',
      'error', 'The 30-minute match completion window has expired. Match is marked for Admin Review.'
    );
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

-- 5. Defensive tournament_id resolution inside request_match_walkover & submit_match_screenshot_proof
CREATE OR REPLACE FUNCTION public.request_match_walkover(
  p_match_id uuid,
  p_participant_id uuid,
  p_user_id uuid,
  p_reason text DEFAULT 'Opponent no-show after grace period'::text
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
  v_my_started_at TIMESTAMPTZ;
  v_opponent_started_at TIMESTAMPTZ;
  v_opponent_id UUID;
  v_deadline TIMESTAMPTZ;
  v_now TIMESTAMPTZ := now();
  v_dispute_id UUID;
BEGIN
  SELECT * INTO v_match FROM public.matches WHERE id = p_match_id FOR UPDATE;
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

  IF NOT public.is_admin() THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.participants WHERE id = p_participant_id AND user_id = p_user_id
    ) THEN
      RETURN jsonb_build_object('success', false, 'error', 'Unauthorized participant');
    END IF;
  END IF;

  v_is_participant_a := (v_match.participant_a = p_participant_id);
  v_is_participant_b := (v_match.participant_b = p_participant_id);
  IF NOT v_is_participant_a AND NOT v_is_participant_b THEN
    RETURN jsonb_build_object('success', false, 'error', 'Participant is not assigned to this match');
  END IF;
  IF v_match.status IN ('completed', 'walkover', 'cancelled', 'forfeited') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Match already finalized (' || v_match.status || ')');
  END IF;

  IF v_is_participant_a THEN
    v_my_started_at := v_match.player_a_started_at;
    v_opponent_started_at := v_match.player_b_started_at;
    v_opponent_id := v_match.participant_b;
  ELSE
    v_my_started_at := v_match.player_b_started_at;
    v_opponent_started_at := v_match.player_a_started_at;
    v_opponent_id := v_match.participant_a;
  END IF;

  IF v_my_started_at IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'You must check in / start the match yourself before requesting a walkover');
  END IF;
  IF v_opponent_started_at IS NOT NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Opponent has already checked in. Cannot request no-show walkover.');
  END IF;

  v_deadline := COALESCE(v_match.checkin_deadline, v_match.scheduled_time + (COALESCE(v_match.grace_period_minutes, 15) || ' minutes')::interval);
  IF v_deadline IS NOT NULL AND v_now < v_deadline THEN
    RETURN jsonb_build_object('success', false, 'error', 'Grace period has not expired yet. Deadline: ' || to_char(v_deadline, 'YYYY-MM-DD HH24:MI:SS OF'));
  END IF;
  IF v_match.walkover_requested_by IS NOT NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'A walkover request is already pending review for this match');
  END IF;

  UPDATE public.matches
  SET walkover_requested_by = p_participant_id,
      walkover_requested_at = v_now,
      forfeit_reason = p_reason,
      status = 'under_review',
      tournament_id = COALESCE(tournament_id, v_tournament_id),
      updated_at = v_now
  WHERE id = p_match_id;

  INSERT INTO public.match_disputes (
    match_id, tournament_id, reporter_participant_id, opponent_participant_id, reason, details, status
  ) VALUES (
    p_match_id, v_tournament_id, p_participant_id, v_opponent_id, 'opponent_no_show', p_reason, 'open'
  ) RETURNING id INTO v_dispute_id;

  INSERT INTO public.match_activity_logs (
    match_id, tournament_id, actor_id, actor_role, action, details
  ) VALUES (
    p_match_id, v_tournament_id, p_user_id, 'player', 'walkover_requested',
    jsonb_build_object('requested_by', p_participant_id, 'opponent_id', v_opponent_id, 'dispute_id', v_dispute_id, 'reason', p_reason)
  );

  RETURN jsonb_build_object(
    'success', true, 'dispute_id', v_dispute_id, 'status', 'under_review',
    'message', 'Walkover request filed and submitted to Admin Match Desk for review'
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.submit_match_screenshot_proof(
  p_match_id uuid,
  p_participant_id uuid,
  p_user_id uuid,
  p_screenshot_url text,
  p_screenshot_public_id text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_match RECORD;
  v_tournament_id UUID;
  v_dispute RECORD;
  v_is_reporter BOOLEAN;
  v_now TIMESTAMPTZ := now();
  v_both_evidence BOOLEAN := false;
BEGIN
  IF p_screenshot_url IS NULL OR trim(p_screenshot_url) = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Screenshot URL cannot be empty');
  END IF;

  SELECT * INTO v_match FROM public.matches WHERE id = p_match_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Match not found');
  END IF;

  v_tournament_id := COALESCE(
    v_match.tournament_id,
    (SELECT r.tournament_id FROM public.rounds r WHERE r.id = v_match.round_id),
    (SELECT g.tournament_id FROM public.groups g WHERE g.id = v_match.group_id),
    (SELECT pa.tournament_id FROM public.participants pa WHERE pa.id = v_match.participant_a)
  );

  IF NOT public.is_admin() THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.participants WHERE id = p_participant_id AND user_id = p_user_id
    ) THEN
      RETURN jsonb_build_object('success', false, 'error', 'Unauthorized participant');
    END IF;
  END IF;

  UPDATE public.match_submissions
  SET screenshot_url = p_screenshot_url,
      screenshot_public_id = p_screenshot_public_id,
      updated_at = v_now
  WHERE match_id = p_match_id AND participant_id = p_participant_id;

  SELECT * INTO v_dispute
  FROM public.match_disputes
  WHERE match_id = p_match_id AND status IN ('open', 'under_review')
  ORDER BY created_at DESC LIMIT 1 FOR UPDATE;

  IF FOUND THEN
    v_is_reporter := (v_dispute.reporter_participant_id = p_participant_id);
    IF v_is_reporter THEN
      UPDATE public.match_disputes
      SET reporter_screenshot_url = p_screenshot_url,
          evidence_url = COALESCE(evidence_url, p_screenshot_url),
          updated_at = v_now
      WHERE id = v_dispute.id;
      v_both_evidence := (v_dispute.opponent_screenshot_url IS NOT NULL);
    ELSE
      UPDATE public.match_disputes
      SET opponent_screenshot_url = p_screenshot_url,
          updated_at = v_now
      WHERE id = v_dispute.id;
      v_both_evidence := (v_dispute.reporter_screenshot_url IS NOT NULL);
    END IF;

    IF v_both_evidence THEN
      UPDATE public.match_disputes SET status = 'under_review', updated_at = v_now WHERE id = v_dispute.id;
    END IF;
  END IF;

  INSERT INTO public.match_activity_logs (
    match_id, tournament_id, actor_id, actor_role, action, details
  ) VALUES (
    p_match_id, v_tournament_id, p_user_id, 'player', 'screenshot_proof_submitted',
    jsonb_build_object('participant_id', p_participant_id, 'screenshot_url', p_screenshot_url, 'both_evidence_submitted', v_both_evidence)
  );

  RETURN jsonb_build_object(
    'success', true, 'match_id', p_match_id, 'both_evidence_submitted', v_both_evidence,
    'message', 'Screenshot evidence submitted successfully.'
  );
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.submit_player_score(UUID, UUID, UUID, INTEGER, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_player_score(UUID, UUID, UUID, INTEGER, INTEGER) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.request_match_walkover(UUID, UUID, UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.request_match_walkover(UUID, UUID, UUID, TEXT) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.submit_match_screenshot_proof(UUID, UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_match_screenshot_proof(UUID, UUID, UUID, TEXT, TEXT) TO authenticated, service_role;
