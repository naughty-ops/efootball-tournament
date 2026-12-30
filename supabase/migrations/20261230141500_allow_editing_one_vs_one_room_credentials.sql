-- Allow Player 1 to edit 1v1 eFootball room credentials during active pre-result stages
-- (matched, room_submitted, ready, in_progress) without resetting player readiness.

CREATE OR REPLACE FUNCTION public.submit_one_vs_one_room(
  p_match_id uuid,
  p_user_id uuid,
  p_room_id text,
  p_room_password text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id UUID := auth.uid();
  v_is_service BOOLEAN := (COALESCE(auth.role(), '') = 'service_role' OR current_user = 'postgres');
  v_player RECORD;
  v_match RECORD;
  v_next_status TEXT;
  v_is_edit BOOLEAN := FALSE;
BEGIN
  IF NOT v_is_service THEN
    IF v_caller_id IS NULL OR v_caller_id != p_user_id THEN
      RAISE EXCEPTION 'Unauthorized: Caller identity mismatch.';
    END IF;
  END IF;

  SELECT * INTO v_player
  FROM public.one_vs_one_match_players
  WHERE match_id = p_match_id
    AND user_id = p_user_id
    AND player_position = 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Only Player 1 is authorized to create and submit room credentials.';
  END IF;

  SELECT * INTO v_match
  FROM public.one_vs_one_matches
  WHERE id = p_match_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Match not found.';
  END IF;

  IF v_match.status NOT IN ('matched', 'room_submitted', 'ready', 'in_progress') THEN
    RAISE EXCEPTION 'Cannot update room credentials for a match with status: %', v_match.status;
  END IF;

  IF p_room_id IS NULL OR trim(p_room_id) = '' THEN
    RAISE EXCEPTION 'eFootball Room ID cannot be empty.';
  END IF;

  v_is_edit := v_match.room_id IS NOT NULL AND trim(v_match.room_id) <> '';
  v_next_status := CASE
    WHEN v_match.status = 'matched' THEN 'room_submitted'
    ELSE v_match.status
  END;

  UPDATE public.one_vs_one_matches
  SET room_id = trim(p_room_id),
      room_password = trim(COALESCE(p_room_password, '')),
      room_submitted_by = p_user_id,
      room_submitted_at = COALESCE(room_submitted_at, now()),
      status = v_next_status,
      version = COALESCE(version, 1) + 1,
      updated_at = now()
  WHERE id = p_match_id;

  INSERT INTO public.one_vs_one_events (
    match_id,
    actor_id,
    event_type,
    event_payload
  ) VALUES (
    p_match_id,
    p_user_id,
    CASE WHEN v_is_edit THEN 'room_updated' ELSE 'room_submitted' END,
    jsonb_build_object(
      'previous_room_id', v_match.room_id,
      'room_id', trim(p_room_id),
      'submitted_at', now()
    )
  );

  RETURN jsonb_build_object(
    'success', true,
    'status', v_next_status,
    'is_edit', v_is_edit
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.submit_one_vs_one_room(uuid, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.submit_one_vs_one_room(uuid, uuid, text, text) FROM anon;
GRANT EXECUTE ON FUNCTION public.submit_one_vs_one_room(uuid, uuid, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.submit_one_vs_one_room(uuid, uuid, text, text) TO service_role;
