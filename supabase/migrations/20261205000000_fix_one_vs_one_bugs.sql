-- ============================================================================
-- Migration: 20261205000000_fix_one_vs_one_bugs.sql
-- Description:
-- Comprehensive 1 VS 1 Challenge Arena Bug Fixes & Security Hardening:
--   1. Realtime: Publish one_vs_one_results and one_vs_one_disputes to
--      supabase_realtime, and allow authenticated lobby users to observe open
--      waiting matches (without exposing room credentials).
--   2. Overload Cleanup: Drop legacy 2-arg confirm_one_vs_one_result(uuid, uuid)
--      leaving a single unambiguous 3-arg RPC.
--   3. Expiry & Stuck Player Lock Remediation: Clean up expired waiting queues
--      globally for the calling user BEFORE active-match checks in both
--      join_or_create_one_vs_one_match and join_waiting_match_by_code, and
--      expire any currently stale waiting matches with automatic entry refund.
--   4. Concurrency Fix: Lock match row FOR UPDATE in confirm_one_vs_one_ready,
--      submit_one_vs_one_result, and confirm_one_vs_one_result.
--   5. Draw Settlement Fix: Refund both players' entry fees and record an
--      idempotent completed settlement row on confirmed draws in real mode.
--   6. Dispute Resolution Fix: Upsert one_vs_one_results in
--      admin_resolve_one_vs_one_dispute if no result row existed yet, and
--      validate awarded winner belongs to match.
--   7. Authorization Hardening: Enforce auth.uid() identity matching across all
--      1v1 player and admin RPCs (unless invoked by service_role/postgres).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Realtime Publication & Waiting Lobby Read Policy
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.one_vs_one_results;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.one_vs_one_disputes;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
  END IF;
END $$;

DROP POLICY IF EXISTS "Participants and admins can view matches" ON public.one_vs_one_matches;
CREATE POLICY "Participants and admins can view matches"
  ON public.one_vs_one_matches FOR SELECT
  USING (
    created_by = auth.uid() OR
    (status = 'waiting' AND expires_at > now() AND room_id IS NULL) OR
    EXISTS (
      SELECT 1 FROM public.one_vs_one_match_players
      WHERE one_vs_one_match_players.match_id = one_vs_one_matches.id
        AND one_vs_one_match_players.user_id = auth.uid()
    ) OR
    public.is_admin()
  );

-- ----------------------------------------------------------------------------
-- 2. Drop Legacy 2-Arg Overload of confirm_one_vs_one_result
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.confirm_one_vs_one_result(UUID, UUID);

-- ----------------------------------------------------------------------------
-- 3. Helper: Expire Stale Waiting Matches & Refund Hosts
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.expire_stale_waiting_one_vs_one_matches(
  p_user_id UUID DEFAULT NULL,
  p_card_id UUID DEFAULT NULL
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_expired_rec RECORD;
  v_count INTEGER := 0;
BEGIN
  FOR v_expired_rec IN (
    SELECT m.id, m.created_by
    FROM public.one_vs_one_matches m
    WHERE m.status = 'waiting'
      AND m.expires_at <= now()
      AND (p_card_id IS NULL OR m.card_id = p_card_id)
      AND (
        p_user_id IS NULL
        OR m.created_by = p_user_id
        OR EXISTS (
          SELECT 1 FROM public.one_vs_one_match_players p
          WHERE p.match_id = m.id AND p.user_id = p_user_id AND p.is_active = true
        )
      )
    FOR UPDATE OF m SKIP LOCKED
  ) LOOP
    UPDATE public.one_vs_one_matches
    SET status = 'expired', updated_at = now()
    WHERE id = v_expired_rec.id;

    UPDATE public.one_vs_one_match_players
    SET is_active = false
    WHERE match_id = v_expired_rec.id AND is_active = true;

    PERFORM public.refund_one_vs_one_entry(
      v_expired_rec.id,
      v_expired_rec.created_by,
      'Matchmaking Expired'
    );

    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.expire_stale_waiting_one_vs_one_matches(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.expire_stale_waiting_one_vs_one_matches(UUID, UUID) TO service_role;

-- One-time cleanup of any currently expired waiting matches
SELECT public.expire_stale_waiting_one_vs_one_matches(NULL, NULL);

-- ----------------------------------------------------------------------------
-- 4. Fix join_or_create_one_vs_one_match (Auth + Pre-Check Expiry Cleanup)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.join_or_create_one_vs_one_match(
  p_card_id UUID,
  p_user_id UUID,
  p_jurisdiction TEXT DEFAULT 'IN'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_is_service BOOLEAN := (COALESCE(auth.role(), '') = 'service_role' OR current_user = 'postgres');
  v_card RECORD;
  v_active_match_id UUID;
  v_candidate_match RECORD;
  v_match_id UUID;
  v_match_code TEXT;
  v_result JSONB;

  -- Financial variables
  v_entry_amount NUMERIC(10, 2);
  v_entry_amount_paise BIGINT;
  v_match_mode TEXT;
  v_wallet RECORD;
  v_balance_before BIGINT;
  v_balance_after BIGINT;
  v_entry_idempotency_key TEXT;
  v_entry_tx_ref TEXT;
BEGIN
  IF NOT v_is_service THEN
    IF v_caller_id IS NULL OR v_caller_id != p_user_id THEN
      RAISE EXCEPTION 'Unauthorized: Caller identity mismatch.';
    END IF;
  END IF;

  -- 1. Validate Card exists and is active
  SELECT * INTO v_card
  FROM public.one_vs_one_cards
  WHERE id = p_card_id AND status = 'active';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Selected challenge card is not currently active or does not exist.';
  END IF;

  v_entry_amount := COALESCE(v_card.entry_amount, 0.00);
  v_entry_amount_paise := round(v_entry_amount * 100)::bigint;

  IF v_entry_amount_paise > 0 THEN
    v_match_mode := 'real';
  ELSE
    v_match_mode := 'free';
  END IF;

  -- 2. Expire stale waiting matches for caller (across ALL cards) and for target card BEFORE active-match check
  PERFORM public.expire_stale_waiting_one_vs_one_matches(p_user_id, NULL);
  PERFORM public.expire_stale_waiting_one_vs_one_matches(NULL, p_card_id);

  -- Clean up any stray active player flags on already terminal matches
  UPDATE public.one_vs_one_match_players p
  SET is_active = false
  FROM public.one_vs_one_matches m
  WHERE p.match_id = m.id
    AND p.user_id = p_user_id
    AND p.is_active = true
    AND m.status IN ('completed', 'cancelled', 'expired');

  -- 3. Verify User does NOT already have an active match
  SELECT match_id INTO v_active_match_id
  FROM public.one_vs_one_match_players
  WHERE user_id = p_user_id AND is_active = true
  LIMIT 1;

  IF v_active_match_id IS NOT NULL THEN
    RAISE EXCEPTION 'You already have an active 1v1 match in progress or waiting in queue.';
  END IF;

  -- 4. If paid entry, verify and lock wallet
  IF v_entry_amount_paise > 0 THEN
    SELECT * INTO v_wallet
    FROM public.player_wallets
    WHERE user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
      INSERT INTO public.player_wallets (user_id, available_balance_paise)
      VALUES (p_user_id, 0)
      RETURNING * INTO v_wallet;
    END IF;

    IF v_wallet.status != 'active' THEN
      RAISE EXCEPTION 'Your wallet is currently %. Please contact support to activate it.', v_wallet.status;
    END IF;

    IF v_wallet.available_balance_paise < v_entry_amount_paise THEN
      RAISE EXCEPTION 'Insufficient wallet balance (₹%) to join this 1v1 challenge. Current balance: ₹%. Please add money to your wallet.',
        v_entry_amount, (v_wallet.available_balance_paise::numeric / 100.0);
    END IF;
  END IF;

  -- 5. Attempt to lock an open waiting match for this card (created by another player)
  SELECT * INTO v_candidate_match
  FROM public.one_vs_one_matches
  WHERE card_id = p_card_id
    AND status = 'waiting'
    AND created_by != p_user_id
    AND expires_at > now()
  ORDER BY created_at ASC
  LIMIT 1
  FOR UPDATE SKIP LOCKED;

  -- 6A. Candidate found: Pair automatically (Player 2 Joins)
  IF v_candidate_match.id IS NOT NULL THEN
    v_match_id := v_candidate_match.id;

    IF v_entry_amount_paise > 0 THEN
      v_balance_before := v_wallet.available_balance_paise;
      v_balance_after := v_balance_before - v_entry_amount_paise;
      v_entry_idempotency_key := '1v1-entry-' || v_match_id::text || '-' || p_user_id::text;
      v_entry_tx_ref := 'TXN-1V1-ENTRY-' || to_char(now(), 'YYYYMMDD') || '-' || upper(substr(gen_random_uuid()::text, 1, 8));

      UPDATE public.player_wallets
      SET available_balance_paise = v_balance_after,
          total_spent_paise = total_spent_paise + v_entry_amount_paise,
          version = version + 1,
          updated_at = now()
      WHERE id = v_wallet.id;

      INSERT INTO public.wallet_transactions (
        transaction_ref,
        wallet_id,
        user_id,
        transaction_type,
        amount_paise,
        amount_inr,
        status,
        reference_type,
        reference_id,
        description,
        idempotency_key,
        balance_after_paise
      ) VALUES (
        v_entry_tx_ref,
        v_wallet.id,
        p_user_id,
        'ONE_VS_ONE_ENTRY_FEE',
        v_entry_amount_paise,
        v_entry_amount,
        'completed',
        'one_vs_one_match',
        v_match_id::text,
        '1 VS 1 Match Entry (' || v_card.name || ')',
        v_entry_idempotency_key,
        v_balance_after
      );
    END IF;

    UPDATE public.one_vs_one_matches
    SET status = 'matched',
        matched_at = now(),
        updated_at = now()
    WHERE id = v_match_id;

    INSERT INTO public.one_vs_one_match_players (
      match_id,
      user_id,
      player_position,
      ready_status,
      is_active
    ) VALUES (
      v_match_id,
      p_user_id,
      2,
      'pending',
      true
    );

    INSERT INTO public.one_vs_one_events (
      match_id,
      actor_id,
      event_type,
      event_payload
    ) VALUES (
      v_match_id,
      p_user_id,
      'opponent_matched',
      jsonb_build_object(
        'player2_id', p_user_id,
        'matched_at', now(),
        'card_id', p_card_id,
        'entry_amount', v_entry_amount
      )
    );

    v_result := jsonb_build_object(
      'success', true,
      'is_matched', true,
      'match_id', v_match_id,
      'match_code', v_candidate_match.match_code,
      'player_position', 2,
      'status', 'matched',
      'available_balance_inr', (COALESCE(v_balance_after, COALESCE(v_wallet.available_balance_paise, 0))::numeric / 100.0)
    );
    RETURN v_result;

  -- 6B. No candidate found: Create new waiting room (Player 1 Enters Queue)
  ELSE
    v_match_code := '1V1-' || upper(substr(md5(gen_random_uuid()::text), 1, 4)) || '-' || upper(substr(md5(gen_random_uuid()::text), 5, 4));

    INSERT INTO public.one_vs_one_matches (
      match_code,
      card_id,
      status,
      match_mode,
      created_by,
      expires_at
    ) VALUES (
      v_match_code,
      p_card_id,
      'waiting',
      v_match_mode,
      p_user_id,
      now() + interval '10 minutes'
    )
    RETURNING id INTO v_match_id;

    IF v_entry_amount_paise > 0 THEN
      v_balance_before := v_wallet.available_balance_paise;
      v_balance_after := v_balance_before - v_entry_amount_paise;
      v_entry_idempotency_key := '1v1-entry-' || v_match_id::text || '-' || p_user_id::text;
      v_entry_tx_ref := 'TXN-1V1-ENTRY-' || to_char(now(), 'YYYYMMDD') || '-' || upper(substr(gen_random_uuid()::text, 1, 8));

      UPDATE public.player_wallets
      SET available_balance_paise = v_balance_after,
          total_spent_paise = total_spent_paise + v_entry_amount_paise,
          version = version + 1,
          updated_at = now()
      WHERE id = v_wallet.id;

      INSERT INTO public.wallet_transactions (
        transaction_ref,
        wallet_id,
        user_id,
        transaction_type,
        amount_paise,
        amount_inr,
        status,
        reference_type,
        reference_id,
        description,
        idempotency_key,
        balance_after_paise
      ) VALUES (
        v_entry_tx_ref,
        v_wallet.id,
        p_user_id,
        'ONE_VS_ONE_ENTRY_FEE',
        v_entry_amount_paise,
        v_entry_amount,
        'completed',
        'one_vs_one_match',
        v_match_id::text,
        '1 VS 1 Match Entry (' || v_card.name || ')',
        v_entry_idempotency_key,
        v_balance_after
      );
    END IF;

    INSERT INTO public.one_vs_one_match_players (
      match_id,
      user_id,
      player_position,
      ready_status,
      is_active
    ) VALUES (
      v_match_id,
      p_user_id,
      1,
      'pending',
      true
    );

    INSERT INTO public.one_vs_one_events (
      match_id,
      actor_id,
      event_type,
      event_payload
    ) VALUES (
      v_match_id,
      p_user_id,
      'match_created',
      jsonb_build_object(
        'match_code', v_match_code,
        'card_id', p_card_id,
        'created_at', now(),
        'entry_amount', v_entry_amount
      )
    );

    v_result := jsonb_build_object(
      'success', true,
      'is_matched', false,
      'match_id', v_match_id,
      'match_code', v_match_code,
      'player_position', 1,
      'status', 'waiting',
      'available_balance_inr', (COALESCE(v_balance_after, COALESCE(v_wallet.available_balance_paise, 0))::numeric / 100.0)
    );
    RETURN v_result;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.join_or_create_one_vs_one_match(UUID, UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.join_or_create_one_vs_one_match(UUID, UUID, TEXT) TO authenticated;

-- ----------------------------------------------------------------------------
-- 5. Fix join_waiting_match_by_code (Auth + Pre-Check Expiry Cleanup)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.join_waiting_match_by_code(
  p_match_code TEXT,
  p_user_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_is_service BOOLEAN := (COALESCE(auth.role(), '') = 'service_role' OR current_user = 'postgres');
  v_clean_code TEXT;
  v_match RECORD;
  v_wallet RECORD;
  v_active_match_id UUID;
  v_entry_amount NUMERIC(10, 2);
  v_entry_amount_paise BIGINT;
  v_balance_before BIGINT;
  v_balance_after BIGINT;
  v_entry_tx_ref TEXT;
  v_entry_idempotency_key TEXT;
BEGIN
  IF NOT v_is_service THEN
    IF v_caller_id IS NULL OR v_caller_id != p_user_id THEN
      RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Caller identity mismatch.');
    END IF;
  END IF;

  IF p_match_code IS NULL OR trim(p_match_code) = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid match code.');
  END IF;

  v_clean_code := upper(trim(p_match_code));

  -- Expire any stale waiting queues held by caller BEFORE active-match check
  PERFORM public.expire_stale_waiting_one_vs_one_matches(p_user_id, NULL);

  UPDATE public.one_vs_one_match_players p
  SET is_active = false
  FROM public.one_vs_one_matches m
  WHERE p.match_id = m.id
    AND p.user_id = p_user_id
    AND p.is_active = true
    AND m.status IN ('completed', 'cancelled', 'expired');

  -- 1. Check if user already has an active match in progress or waiting
  SELECT match_id INTO v_active_match_id
  FROM public.one_vs_one_match_players
  WHERE user_id = p_user_id AND is_active = true
  LIMIT 1;

  IF v_active_match_id IS NOT NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'You already have an active 1v1 match in progress or waiting in queue.');
  END IF;

  -- 2. Lock target waiting match FOR UPDATE to eliminate pairing race conditions
  SELECT m.*, c.entry_amount, c.name as card_name
  INTO v_match
  FROM public.one_vs_one_matches m
  JOIN public.one_vs_one_cards c ON c.id = m.card_id
  WHERE upper(m.match_code) = v_clean_code
    AND m.status = 'waiting'
    AND m.expires_at > now()
  FOR UPDATE OF m;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Match not found, expired, or already matched with another opponent.');
  END IF;

  -- 3. Prevent creator from joining their own match as Player 2
  IF v_match.created_by = p_user_id THEN
    RETURN jsonb_build_object('success', false, 'error', 'You are the creator of this match. Waiting for an opponent to join.');
  END IF;

  v_entry_amount := COALESCE(v_match.entry_amount, 0);
  v_entry_amount_paise := round(v_entry_amount * 100)::bigint;

  -- 4. If paid entry, verify and row-lock Player 2's wallet
  IF v_entry_amount_paise > 0 THEN
    SELECT * INTO v_wallet
    FROM public.player_wallets
    WHERE user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
      INSERT INTO public.player_wallets (user_id, available_balance_paise)
      VALUES (p_user_id, 0)
      RETURNING * INTO v_wallet;
    END IF;

    IF v_wallet.status != 'active' THEN
      RETURN jsonb_build_object('success', false, 'error', 'Your wallet is currently ' || v_wallet.status || '. Please contact support.');
    END IF;

    IF v_wallet.available_balance_paise < v_entry_amount_paise THEN
      RETURN jsonb_build_object(
        'success', false,
        'error', 'Insufficient wallet balance (₹' || to_char(v_entry_amount, 'FM999990.00') || ') to join this match. Your balance: ₹' || to_char((v_wallet.available_balance_paise::numeric / 100.0), 'FM999990.00') || '. Please add money to your wallet.'
      );
    END IF;

    v_balance_before := v_wallet.available_balance_paise;
    v_balance_after := v_balance_before - v_entry_amount_paise;
    v_entry_idempotency_key := '1v1-entry-' || v_match.id::text || '-' || p_user_id::text;
    v_entry_tx_ref := 'TXN-1V1-ENTRY-' || to_char(now(), 'YYYYMMDD') || '-' || upper(substr(gen_random_uuid()::text, 1, 8));

    UPDATE public.player_wallets
    SET available_balance_paise = v_balance_after,
        total_spent_paise = total_spent_paise + v_entry_amount_paise,
        version = version + 1,
        updated_at = now()
    WHERE id = v_wallet.id;

    INSERT INTO public.wallet_transactions (
      transaction_ref,
      wallet_id,
      user_id,
      transaction_type,
      amount_paise,
      amount_inr,
      status,
      reference_type,
      reference_id,
      description,
      idempotency_key,
      balance_after_paise
    ) VALUES (
      v_entry_tx_ref,
      v_wallet.id,
      p_user_id,
      'ONE_VS_ONE_ENTRY_FEE',
      v_entry_amount_paise,
      v_entry_amount,
      'completed',
      'one_vs_one_match',
      v_match.id::text,
      '1 VS 1 Match Entry (' || v_match.card_name || ')',
      v_entry_idempotency_key,
      v_balance_after
    );
  END IF;

  UPDATE public.one_vs_one_matches
  SET status = 'matched',
      matched_at = now(),
      updated_at = now()
  WHERE id = v_match.id;

  INSERT INTO public.one_vs_one_match_players (
    match_id,
    user_id,
    player_position,
    ready_status,
    is_active
  ) VALUES (
    v_match.id,
    p_user_id,
    2,
    'pending',
    true
  );

  INSERT INTO public.one_vs_one_events (
    match_id,
    actor_id,
    event_type,
    event_payload
  ) VALUES (
    v_match.id,
    p_user_id,
    'opponent_matched',
    jsonb_build_object(
      'player2_id', p_user_id,
      'matched_at', now(),
      'joined_via_code', v_clean_code,
      'entry_amount', v_entry_amount
    )
  );

  RETURN jsonb_build_object(
    'success', true,
    'match_id', v_match.id,
    'match_code', v_match.match_code,
    'player_position', 2,
    'status', 'matched',
    'available_balance_inr', (COALESCE(v_balance_after, COALESCE(v_wallet.available_balance_paise, 0))::numeric / 100.0)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.join_waiting_match_by_code(TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.join_waiting_match_by_code(TEXT, UUID) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 6. Harden cancel_waiting_one_vs_one_match, submit_one_vs_one_room,
--    confirm_one_vs_one_ready, submit_one_vs_one_result, dispute_one_vs_one_match
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cancel_waiting_one_vs_one_match(
  p_match_id UUID,
  p_user_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_is_service BOOLEAN := (COALESCE(auth.role(), '') = 'service_role' OR current_user = 'postgres');
  v_match RECORD;
  v_refund_res JSONB;
BEGIN
  IF NOT v_is_service THEN
    IF v_caller_id IS NULL OR v_caller_id != p_user_id THEN
      RAISE EXCEPTION 'Unauthorized: Caller identity mismatch.';
    END IF;
  END IF;

  SELECT * INTO v_match
  FROM public.one_vs_one_matches
  WHERE id = p_match_id AND created_by = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Match not found or you are not authorized to cancel it.';
  END IF;

  IF v_match.status != 'waiting' THEN
    RAISE EXCEPTION 'Cannot cancel match because it is no longer waiting for players (Current status: %)', v_match.status;
  END IF;

  UPDATE public.one_vs_one_matches
  SET status = 'cancelled',
      cancelled_at = now(),
      updated_at = now()
  WHERE id = p_match_id;

  UPDATE public.one_vs_one_match_players
  SET is_active = false
  WHERE match_id = p_match_id;

  SELECT public.refund_one_vs_one_entry(p_match_id, p_user_id, 'Host Cancelled Queue') INTO v_refund_res;

  INSERT INTO public.one_vs_one_events (
    match_id,
    actor_id,
    event_type,
    event_payload
  ) VALUES (
    p_match_id,
    p_user_id,
    'match_cancelled_by_creator',
    jsonb_build_object('cancelled_at', now(), 'refund', v_refund_res)
  );

  RETURN jsonb_build_object('success', true, 'refund', v_refund_res);
END;
$$;

REVOKE ALL ON FUNCTION public.cancel_waiting_one_vs_one_match(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_waiting_one_vs_one_match(UUID, UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.submit_one_vs_one_room(
  p_match_id UUID,
  p_user_id UUID,
  p_room_id TEXT,
  p_room_password TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_is_service BOOLEAN := (COALESCE(auth.role(), '') = 'service_role' OR current_user = 'postgres');
  v_player RECORD;
  v_match RECORD;
BEGIN
  IF NOT v_is_service THEN
    IF v_caller_id IS NULL OR v_caller_id != p_user_id THEN
      RAISE EXCEPTION 'Unauthorized: Caller identity mismatch.';
    END IF;
  END IF;

  SELECT * INTO v_player
  FROM public.one_vs_one_match_players
  WHERE match_id = p_match_id AND user_id = p_user_id AND player_position = 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Only Player 1 is authorized to create and submit room credentials.';
  END IF;

  SELECT * INTO v_match
  FROM public.one_vs_one_matches
  WHERE id = p_match_id
  FOR UPDATE;

  IF v_match.status NOT IN ('matched', 'room_submitted') THEN
    RAISE EXCEPTION 'Cannot submit room credentials for a match with status: %', v_match.status;
  END IF;

  IF p_room_id IS NULL OR trim(p_room_id) = '' THEN
    RAISE EXCEPTION 'eFootball Room ID cannot be empty.';
  END IF;

  UPDATE public.one_vs_one_matches
  SET room_id = trim(p_room_id),
      room_password = trim(COALESCE(p_room_password, '')),
      room_submitted_by = p_user_id,
      room_submitted_at = now(),
      status = 'room_submitted',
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
    'room_submitted',
    jsonb_build_object('room_id', trim(p_room_id), 'submitted_at', now())
  );

  RETURN jsonb_build_object('success', true);
END;
$$;

REVOKE ALL ON FUNCTION public.submit_one_vs_one_room(UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_one_vs_one_room(UUID, UUID, TEXT, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.confirm_one_vs_one_ready(
  p_match_id UUID,
  p_user_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_is_service BOOLEAN := (COALESCE(auth.role(), '') = 'service_role' OR current_user = 'postgres');
  v_player RECORD;
  v_match RECORD;
  v_all_ready BOOLEAN;
BEGIN
  IF NOT v_is_service THEN
    IF v_caller_id IS NULL OR v_caller_id != p_user_id THEN
      RAISE EXCEPTION 'Unauthorized: Caller identity mismatch.';
    END IF;
  END IF;

  -- Lock match row FIRST to serialize concurrent readiness updates
  SELECT * INTO v_match
  FROM public.one_vs_one_matches
  WHERE id = p_match_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Match not found.';
  END IF;

  SELECT * INTO v_player
  FROM public.one_vs_one_match_players
  WHERE match_id = p_match_id AND user_id = p_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Unauthorized: You are not a registered participant in this match.';
  END IF;

  IF v_match.status NOT IN ('room_submitted', 'ready') THEN
    RAISE EXCEPTION 'Cannot confirm readiness: Room details have not been submitted or match already started.';
  END IF;

  UPDATE public.one_vs_one_match_players
  SET ready_status = 'ready',
      ready_at = COALESCE(ready_at, now())
  WHERE match_id = p_match_id AND user_id = p_user_id;

  SELECT (count(*) = 2) INTO v_all_ready
  FROM public.one_vs_one_match_players
  WHERE match_id = p_match_id AND ready_status = 'ready';

  IF v_all_ready THEN
    UPDATE public.one_vs_one_matches
    SET status = 'in_progress',
        started_at = COALESCE(started_at, now()),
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
      'match_started',
      jsonb_build_object('started_at', now())
    );

    RETURN jsonb_build_object('success', true, 'status', 'in_progress', 'both_ready', true);
  ELSE
    UPDATE public.one_vs_one_matches
    SET status = 'ready',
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
      'player_ready',
      jsonb_build_object('player_id', p_user_id, 'ready_at', now())
    );

    RETURN jsonb_build_object('success', true, 'status', 'ready', 'both_ready', false);
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.confirm_one_vs_one_ready(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.confirm_one_vs_one_ready(UUID, UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.submit_one_vs_one_result(
  p_match_id UUID,
  p_user_id UUID,
  p_claimed_winner_id UUID DEFAULT NULL,
  p_p1_score INTEGER DEFAULT 0,
  p_p2_score INTEGER DEFAULT 0,
  p_screenshot_url TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_is_service BOOLEAN := (COALESCE(auth.role(), '') = 'service_role' OR current_user = 'postgres');
  v_player RECORD;
  v_match RECORD;
BEGIN
  IF NOT v_is_service THEN
    IF v_caller_id IS NULL OR v_caller_id != p_user_id THEN
      RAISE EXCEPTION 'Unauthorized: Caller identity mismatch.';
    END IF;
  END IF;

  IF p_p1_score < 0 OR p_p2_score < 0 THEN
    RAISE EXCEPTION 'Scores must be non-negative.';
  END IF;

  SELECT * INTO v_match
  FROM public.one_vs_one_matches
  WHERE id = p_match_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Match not found.';
  END IF;

  SELECT * INTO v_player
  FROM public.one_vs_one_match_players
  WHERE match_id = p_match_id AND user_id = p_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Unauthorized: You are not a registered participant in this match.';
  END IF;

  IF v_match.status NOT IN ('in_progress', 'ready', 'room_submitted') THEN
    RAISE EXCEPTION 'Cannot submit score for match in current status: %', v_match.status;
  END IF;

  INSERT INTO public.one_vs_one_results (
    match_id,
    submitted_by,
    claimed_winner_id,
    player_one_score,
    player_two_score,
    screenshot_url,
    status
  ) VALUES (
    p_match_id,
    p_user_id,
    p_claimed_winner_id,
    p_p1_score,
    p_p2_score,
    p_screenshot_url,
    'submitted'
  )
  ON CONFLICT (match_id) DO UPDATE SET
    submitted_by = EXCLUDED.submitted_by,
    claimed_winner_id = EXCLUDED.claimed_winner_id,
    player_one_score = EXCLUDED.player_one_score,
    player_two_score = EXCLUDED.player_two_score,
    screenshot_url = COALESCE(EXCLUDED.screenshot_url, one_vs_one_results.screenshot_url),
    status = 'submitted',
    updated_at = now();

  UPDATE public.one_vs_one_matches
  SET status = 'result_submitted',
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
    'result_submitted',
    jsonb_build_object(
      'submitted_by', p_user_id,
      'claimed_winner_id', p_claimed_winner_id,
      'score', p_p1_score || '-' || p_p2_score
    )
  );

  RETURN jsonb_build_object('success', true);
END;
$$;

REVOKE ALL ON FUNCTION public.submit_one_vs_one_result(UUID, UUID, UUID, INTEGER, INTEGER, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_one_vs_one_result(UUID, UUID, UUID, INTEGER, INTEGER, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.dispute_one_vs_one_match(
  p_match_id UUID,
  p_user_id UUID,
  p_reason TEXT,
  p_description TEXT,
  p_evidence_url TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_is_service BOOLEAN := (COALESCE(auth.role(), '') = 'service_role' OR current_user = 'postgres');
  v_player RECORD;
  v_match RECORD;
BEGIN
  IF NOT v_is_service THEN
    IF v_caller_id IS NULL OR v_caller_id != p_user_id THEN
      RAISE EXCEPTION 'Unauthorized: Caller identity mismatch.';
    END IF;
  END IF;

  SELECT * INTO v_match
  FROM public.one_vs_one_matches
  WHERE id = p_match_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Match not found.';
  END IF;

  SELECT * INTO v_player
  FROM public.one_vs_one_match_players
  WHERE match_id = p_match_id AND user_id = p_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Unauthorized: You are not a registered participant in this match.';
  END IF;

  IF v_match.status NOT IN ('in_progress', 'result_submitted', 'ready', 'room_submitted') THEN
    RAISE EXCEPTION 'Cannot file dispute for match in status: %', v_match.status;
  END IF;

  INSERT INTO public.one_vs_one_disputes (
    match_id,
    submitted_by,
    reason,
    description,
    evidence_url,
    status
  ) VALUES (
    p_match_id,
    p_user_id,
    trim(p_reason),
    trim(p_description),
    p_evidence_url,
    'open'
  );

  UPDATE public.one_vs_one_results
  SET status = 'disputed',
      updated_at = now()
  WHERE match_id = p_match_id AND status = 'submitted';

  UPDATE public.one_vs_one_matches
  SET status = 'disputed',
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
    'dispute_filed',
    jsonb_build_object('disputed_by', p_user_id, 'reason', trim(p_reason))
  );

  RETURN jsonb_build_object('success', true);
END;
$$;

REVOKE ALL ON FUNCTION public.dispute_one_vs_one_match(UUID, UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dispute_one_vs_one_match(UUID, UUID, TEXT, TEXT, TEXT) TO authenticated;

-- ----------------------------------------------------------------------------
-- 7. Fix settle_one_vs_one_match (Auth Guard + Draw Entry Fee Refund)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.settle_one_vs_one_match(
  p_match_id UUID,
  p_admin_id UUID DEFAULT NULL,
  p_allow_real_credit BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_is_service BOOLEAN := (COALESCE(auth.role(), '') = 'service_role' OR current_user = 'postgres');
  v_is_admin BOOLEAN := public.is_admin();
  v_match RECORD;
  v_result RECORD;
  v_card RECORD;
  v_winner_id UUID;
  v_amount_inr NUMERIC(10, 2);
  v_amount_paise BIGINT;
  v_existing_settlement RECORD;
  v_settlement_id UUID;
  v_settlement_ref TEXT;
  v_idempotency_key TEXT;
  v_is_dry_run BOOLEAN := FALSE;
  v_wallet RECORD;
  v_balance_before BIGINT := 0;
  v_balance_after BIGINT := 0;
  v_tx_id UUID := NULL;
  v_tx_ref TEXT := NULL;
  v_p RECORD;
BEGIN
  -- 0. Authorization guard: must be service_role, admin, or match participant (and only admins can override real credit)
  IF NOT v_is_service AND NOT v_is_admin THEN
    IF v_caller_id IS NULL THEN
      RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Sign in required.');
    END IF;
    IF p_allow_real_credit THEN
      RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Only administrators can force real-credit settlement.');
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.one_vs_one_match_players
      WHERE match_id = p_match_id AND user_id = v_caller_id
    ) THEN
      RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Caller is not a participant of this match.');
    END IF;
  END IF;

  -- 1. Lock match for settlement
  SELECT * INTO v_match
  FROM public.one_vs_one_matches
  WHERE id = p_match_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Match not found.');
  END IF;

  IF v_match.status != 'completed' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Match is not in completed state (Current: ' || v_match.status || ').');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.one_vs_one_disputes
    WHERE match_id = p_match_id AND status IN ('open', 'under_review')
  ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Cannot settle match with an unresolved dispute.');
  END IF;

  SELECT * INTO v_result
  FROM public.one_vs_one_results
  WHERE match_id = p_match_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'No result record found for match.');
  END IF;

  IF v_result.status NOT IN ('confirmed', 'verified') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Match result has not been confirmed or verified.');
  END IF;

  SELECT * INTO v_card
  FROM public.one_vs_one_cards
  WHERE id = v_match.card_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Challenge card configuration not found.');
  END IF;

  SELECT * INTO v_existing_settlement
  FROM public.one_vs_one_settlements
  WHERE match_id = p_match_id
  FOR UPDATE;

  IF FOUND AND v_existing_settlement.status = 'completed' THEN
    RETURN jsonb_build_object(
      'success', true,
      'already_settled', true,
      'settlement_id', v_existing_settlement.id,
      'settlement_ref', v_existing_settlement.settlement_ref,
      'status', 'completed',
      'amount_inr', v_existing_settlement.amount_inr
    );
  END IF;

  v_winner_id := v_result.claimed_winner_id;

  IF v_result.player_one_score = v_result.player_two_score AND v_winner_id IS NULL THEN
    v_amount_inr := 0.00;
    v_amount_paise := 0;
  ELSE
    v_amount_inr := COALESCE(v_card.advertised_payout, 0.00);
    v_amount_paise := round(v_amount_inr * 100)::bigint;
  END IF;

  IF v_match.match_mode = 'real' OR p_allow_real_credit = TRUE THEN
    v_is_dry_run := FALSE;
  ELSE
    v_is_dry_run := TRUE;
  END IF;

  v_settlement_ref := 'SETTLE-1V1-' || to_char(now(), 'YYYYMMDD') || '-' || upper(substr(gen_random_uuid()::text, 1, 8));
  v_idempotency_key := 'settle-1v1-' || p_match_id::text;

  IF v_is_dry_run THEN
    INSERT INTO public.one_vs_one_settlements (
      settlement_ref,
      match_id,
      winner_id,
      card_id,
      amount_paise,
      amount_inr,
      mode,
      status,
      idempotency_key,
      settled_at,
      metadata
    ) VALUES (
      v_settlement_ref,
      p_match_id,
      v_winner_id,
      v_match.card_id,
      v_amount_paise,
      v_amount_inr,
      'dry_run',
      'completed',
      v_idempotency_key,
      now(),
      jsonb_build_object(
        'simulated', true,
        'card_name', v_card.name,
        'note', 'Simulated dry-run settlement.'
      )
    )
    ON CONFLICT (match_id) DO UPDATE SET
      settlement_ref = EXCLUDED.settlement_ref,
      winner_id = EXCLUDED.winner_id,
      amount_paise = EXCLUDED.amount_paise,
      amount_inr = EXCLUDED.amount_inr,
      mode = 'dry_run',
      status = 'completed',
      settled_at = now(),
      metadata = EXCLUDED.metadata,
      updated_at = now()
    RETURNING id INTO v_settlement_id;

    IF v_winner_id IS NOT NULL AND v_amount_inr > 0 THEN
      INSERT INTO public.player_notifications (
        user_id,
        title,
        message,
        type,
        action_url
      ) VALUES (
        v_winner_id,
        '1 VS 1 Arena Match Settled! 🏆',
        'Congratulations! Your 1v1 match (' || v_match.match_code || ') has been settled with a simulated payout of ₹' || v_amount_inr || '.',
        'financial',
        '/dashboard/matches'
      );
    END IF;
  ELSE
    -- Draw in real mode: refund both players' entry fees and record completed settlement
    IF v_winner_id IS NULL THEN
      FOR v_p IN (
        SELECT user_id FROM public.one_vs_one_match_players WHERE match_id = p_match_id
      ) LOOP
        PERFORM public.refund_one_vs_one_entry(p_match_id, v_p.user_id, 'Match Drawn');
      END LOOP;

      INSERT INTO public.one_vs_one_settlements (
        settlement_ref,
        match_id,
        winner_id,
        card_id,
        amount_paise,
        amount_inr,
        mode,
        status,
        idempotency_key,
        settled_at,
        metadata
      ) VALUES (
        v_settlement_ref,
        p_match_id,
        NULL,
        v_match.card_id,
        0,
        0.00,
        'real',
        'completed',
        v_idempotency_key,
        now(),
        jsonb_build_object(
          'draw_refund', true,
          'card_name', v_card.name
        )
      )
      ON CONFLICT (match_id) DO UPDATE SET
        settlement_ref = EXCLUDED.settlement_ref,
        winner_id = NULL,
        amount_paise = 0,
        amount_inr = 0.00,
        mode = 'real',
        status = 'completed',
        settled_at = now(),
        metadata = EXCLUDED.metadata,
        updated_at = now()
      RETURNING id INTO v_settlement_id;
    ELSIF v_amount_paise > 0 THEN
      SELECT * INTO v_wallet
      FROM public.player_wallets
      WHERE user_id = v_winner_id
      FOR UPDATE;

      IF NOT FOUND THEN
        INSERT INTO public.player_wallets (user_id, available_balance_paise)
        VALUES (v_winner_id, 0)
        RETURNING * INTO v_wallet;
      END IF;

      v_balance_before := v_wallet.available_balance_paise;
      v_balance_after := v_balance_before + v_amount_paise;
      v_tx_ref := 'TXN-1V1-WIN-' || to_char(now(), 'YYYYMMDD') || '-' || upper(substr(gen_random_uuid()::text, 1, 8));

      UPDATE public.player_wallets
      SET available_balance_paise = v_balance_after,
          total_earnings_paise = total_earnings_paise + v_amount_paise,
          version = version + 1,
          updated_at = now()
      WHERE id = v_wallet.id;

      INSERT INTO public.wallet_transactions (
        transaction_ref,
        wallet_id,
        user_id,
        transaction_type,
        amount_paise,
        amount_inr,
        status,
        reference_type,
        reference_id,
        description,
        idempotency_key,
        balance_after_paise
      ) VALUES (
        v_tx_ref,
        v_wallet.id,
        v_winner_id,
        'ONE_VS_ONE_PRIZE',
        v_amount_paise,
        v_amount_inr,
        'completed',
        'one_vs_one_match',
        p_match_id::text,
        '1 VS 1 Match Victory (' || v_card.name || ')',
        '1v1-win-' || p_match_id::text || '-' || v_winner_id::text,
        v_balance_after
      ) RETURNING id INTO v_tx_id;

      INSERT INTO public.one_vs_one_settlements (
        settlement_ref,
        match_id,
        winner_id,
        card_id,
        amount_paise,
        amount_inr,
        mode,
        status,
        wallet_transaction_id,
        idempotency_key,
        settled_at,
        metadata
      ) VALUES (
        v_settlement_ref,
        p_match_id,
        v_winner_id,
        v_match.card_id,
        v_amount_paise,
        v_amount_inr,
        'real',
        'completed',
        v_tx_id,
        v_idempotency_key,
        now(),
        jsonb_build_object(
          'card_name', v_card.name,
          'wallet_id', v_wallet.id,
          'transaction_ref', v_tx_ref,
          'balance_before', v_balance_before,
          'balance_after', v_balance_after
        )
      )
      ON CONFLICT (match_id) DO UPDATE SET
        settlement_ref = EXCLUDED.settlement_ref,
        winner_id = EXCLUDED.winner_id,
        amount_paise = EXCLUDED.amount_paise,
        amount_inr = EXCLUDED.amount_inr,
        mode = 'real',
        status = 'completed',
        wallet_transaction_id = EXCLUDED.wallet_transaction_id,
        settled_at = now(),
        metadata = EXCLUDED.metadata,
        updated_at = now()
      RETURNING id INTO v_settlement_id;

      INSERT INTO public.player_notifications (
        user_id,
        title,
        message,
        type,
        action_url
      ) VALUES (
        v_winner_id,
        '1 VS 1 Prize Credited! 🏆',
        '₹' || v_amount_inr || ' has been credited to your wallet for winning 1 VS 1 match ' || v_match.match_code || '.',
        'financial',
        '/dashboard/wallet'
      );
    END IF;
  END IF;

  INSERT INTO public.one_vs_one_events (
    match_id,
    actor_id,
    event_type,
    event_payload
  ) VALUES (
    p_match_id,
    COALESCE(p_admin_id, v_winner_id),
    'settlement_completed',
    jsonb_build_object(
      'settlement_id', v_settlement_id,
      'settlement_ref', v_settlement_ref,
      'winner_id', v_winner_id,
      'amount_inr', v_amount_inr,
      'is_dry_run', v_is_dry_run,
      'wallet_transaction_id', v_tx_id
    )
  );

  RETURN jsonb_build_object(
    'success', true,
    'status', 'completed',
    'settlement_id', v_settlement_id,
    'settlement_ref', v_settlement_ref,
    'winner_id', v_winner_id,
    'amount_inr', v_amount_inr,
    'is_dry_run', v_is_dry_run,
    'wallet_transaction_id', v_tx_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.settle_one_vs_one_match(UUID, UUID, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.settle_one_vs_one_match(UUID, UUID, BOOLEAN) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 8. Fix confirm_one_vs_one_result (Single 3-arg Signature + Auth + Row Lock)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.confirm_one_vs_one_result(
  p_match_id UUID,
  p_user_id UUID,
  p_opponent_screenshot_url TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_is_service BOOLEAN := (COALESCE(auth.role(), '') = 'service_role' OR current_user = 'postgres');
  v_player RECORD;
  v_match RECORD;
  v_result RECORD;
  v_settle_res JSONB;
BEGIN
  IF NOT v_is_service THEN
    IF v_caller_id IS NULL OR v_caller_id != p_user_id THEN
      RAISE EXCEPTION 'Unauthorized: Caller identity mismatch.';
    END IF;
  END IF;

  SELECT * INTO v_match
  FROM public.one_vs_one_matches
  WHERE id = p_match_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Match not found.';
  END IF;

  IF v_match.status != 'result_submitted' THEN
    RAISE EXCEPTION 'Match result cannot be confirmed in current status: %', v_match.status;
  END IF;

  SELECT * INTO v_player
  FROM public.one_vs_one_match_players
  WHERE match_id = p_match_id AND user_id = p_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Unauthorized: You are not a registered participant in this match.';
  END IF;

  SELECT * INTO v_result
  FROM public.one_vs_one_results
  WHERE match_id = p_match_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No result has been submitted yet to confirm.';
  END IF;

  IF v_result.submitted_by = p_user_id THEN
    RAISE EXCEPTION 'You cannot confirm your own score submission; the opponent must confirm.';
  END IF;

  UPDATE public.one_vs_one_results
  SET status = 'confirmed',
      opponent_confirmed_at = now(),
      opponent_screenshot_url = COALESCE(p_opponent_screenshot_url, opponent_screenshot_url),
      updated_at = now()
  WHERE match_id = p_match_id;

  UPDATE public.one_vs_one_matches
  SET status = 'completed',
      completed_at = now(),
      updated_at = now()
  WHERE id = p_match_id;

  UPDATE public.one_vs_one_match_players
  SET is_active = false
  WHERE match_id = p_match_id;

  INSERT INTO public.one_vs_one_events (
    match_id,
    actor_id,
    event_type,
    event_payload
  ) VALUES (
    p_match_id,
    p_user_id,
    'result_confirmed',
    jsonb_build_object(
      'confirmed_by', p_user_id,
      'opponent_screenshot_url', p_opponent_screenshot_url,
      'confirmed_at', now()
    )
  );

  v_settle_res := public.settle_one_vs_one_match(p_match_id, NULL, FALSE);

  RETURN jsonb_build_object(
    'success', true,
    'status', 'completed',
    'settlement', v_settle_res
  );
END;
$$;

REVOKE ALL ON FUNCTION public.confirm_one_vs_one_result(UUID, UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.confirm_one_vs_one_result(UUID, UUID, TEXT) TO authenticated;

-- ----------------------------------------------------------------------------
-- 9. Fix admin_resolve_one_vs_one_dispute (Upsert Result if Missing + Winner Guard)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_resolve_one_vs_one_dispute(
  p_dispute_id UUID,
  p_admin_id UUID DEFAULT NULL,
  p_winner_id UUID DEFAULT NULL,
  p_admin_notes TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_admin_id UUID;
  v_dispute RECORD;
  v_match RECORD;
  v_settle_res JSONB;
BEGIN
  v_admin_id := auth.uid();
  IF v_admin_id IS NULL THEN
    IF p_admin_id IS NOT NULL AND (auth.role() = 'service_role' OR current_user = 'postgres') THEN
      v_admin_id := p_admin_id;
    ELSE
      RAISE EXCEPTION 'Unauthorized: Sign in required';
    END IF;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.admin_users
    WHERE id = v_admin_id AND is_active = true AND role IN ('super_admin', 'admin', 'moderator')
  ) AND NOT public.is_admin() THEN
    RAISE EXCEPTION 'Unauthorized: Administrator privileges required to resolve disputes.';
  END IF;

  SELECT * INTO v_dispute
  FROM public.one_vs_one_disputes
  WHERE id = p_dispute_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Dispute not found.';
  END IF;

  IF v_dispute.status = 'resolved' THEN
    RETURN jsonb_build_object('success', false, 'message', 'Dispute has already been resolved.');
  END IF;

  SELECT * INTO v_match
  FROM public.one_vs_one_matches
  WHERE id = v_dispute.match_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Associated match not found.';
  END IF;

  -- Validate p_winner_id is a participant of this match (or NULL for draw)
  IF p_winner_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.one_vs_one_match_players
    WHERE match_id = v_dispute.match_id AND user_id = p_winner_id
  ) THEN
    RAISE EXCEPTION 'Invalid winner selection: Selected user is not a participant of this match.';
  END IF;

  UPDATE public.one_vs_one_disputes
  SET status = 'resolved',
      admin_notes = p_admin_notes,
      resolved_by = v_admin_id,
      resolved_at = now(),
      updated_at = now()
  WHERE id = p_dispute_id;

  -- Upsert result so dispute resolution succeeds even if no result row existed prior
  INSERT INTO public.one_vs_one_results (
    match_id,
    submitted_by,
    claimed_winner_id,
    player_one_score,
    player_two_score,
    status,
    verified_by,
    verified_at
  ) VALUES (
    v_dispute.match_id,
    v_dispute.submitted_by,
    p_winner_id,
    0,
    0,
    'verified',
    v_admin_id,
    now()
  )
  ON CONFLICT (match_id) DO UPDATE SET
    status = 'verified',
    claimed_winner_id = p_winner_id,
    verified_by = v_admin_id,
    verified_at = now(),
    updated_at = now();

  UPDATE public.one_vs_one_matches
  SET status = 'completed',
      completed_at = now(),
      updated_at = now()
  WHERE id = v_dispute.match_id;

  UPDATE public.one_vs_one_match_players
  SET is_active = false
  WHERE match_id = v_dispute.match_id;

  INSERT INTO public.one_vs_one_events (
    match_id,
    actor_id,
    event_type,
    event_payload
  ) VALUES (
    v_dispute.match_id,
    v_admin_id,
    'dispute_resolved',
    jsonb_build_object(
      'resolved_by', v_admin_id,
      'winner_id', p_winner_id,
      'notes', p_admin_notes
    )
  );

  v_settle_res := public.settle_one_vs_one_match(v_dispute.match_id, v_admin_id, FALSE);

  RETURN jsonb_build_object('success', true, 'settlement', v_settle_res);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_resolve_one_vs_one_dispute(UUID, UUID, UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_resolve_one_vs_one_dispute(UUID, UUID, UUID, TEXT) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 10. Harden admin_retry_one_vs_one_settlement & admin_manual_settlement_correction
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_retry_one_vs_one_settlement(
  p_settlement_id UUID,
  p_admin_id UUID,
  p_reason TEXT,
  p_allow_real_credit BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_admin_id UUID := auth.uid();
  v_is_service BOOLEAN := (COALESCE(auth.role(), '') = 'service_role' OR current_user = 'postgres');
  v_settlement RECORD;
  v_res JSONB;
BEGIN
  IF v_admin_id IS NULL THEN
    IF v_is_service THEN
      v_admin_id := p_admin_id;
    ELSE
      RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Sign in required.');
    END IF;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.admin_users
    WHERE id = v_admin_id AND is_active = true AND role IN ('super_admin', 'admin')
  ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Requires administrator privileges.');
  END IF;

  IF p_reason IS NULL OR trim(p_reason) = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Reason is required for retrying settlement.');
  END IF;

  SELECT * INTO v_settlement
  FROM public.one_vs_one_settlements
  WHERE id = p_settlement_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Settlement record not found.');
  END IF;

  IF v_settlement.status = 'completed' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Cannot retry: settlement is already completed.');
  END IF;

  UPDATE public.one_vs_one_settlements
  SET retry_count = retry_count + 1,
      status = 'processing',
      updated_at = now()
  WHERE id = p_settlement_id;

  v_res := public.settle_one_vs_one_match(v_settlement.match_id, v_admin_id, p_allow_real_credit);

  INSERT INTO public.financial_audit_logs (
    actor_id,
    action,
    target_type,
    target_id,
    previous_state,
    new_state,
    metadata
  ) VALUES (
    v_admin_id,
    'ONE_VS_ONE_SETTLEMENT_RETRY',
    'one_vs_one_settlement',
    p_settlement_id::text,
    jsonb_build_object('status', v_settlement.status, 'failure_reason', v_settlement.failure_reason, 'retry_count', v_settlement.retry_count),
    v_res,
    jsonb_build_object('reason', p_reason, 'retried_by', v_admin_id)
  );

  RETURN v_res;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_retry_one_vs_one_settlement(UUID, UUID, TEXT, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_retry_one_vs_one_settlement(UUID, UUID, TEXT, BOOLEAN) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.admin_manual_settlement_correction(
  p_settlement_id UUID,
  p_admin_id UUID,
  p_action TEXT,
  p_new_winner_id UUID DEFAULT NULL,
  p_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_admin_id UUID := auth.uid();
  v_is_service BOOLEAN := (COALESCE(auth.role(), '') = 'service_role' OR current_user = 'postgres');
  v_settlement RECORD;
  v_old_state JSONB;
  v_new_state JSONB;
BEGIN
  IF v_admin_id IS NULL THEN
    IF v_is_service THEN
      v_admin_id := p_admin_id;
    ELSE
      RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Sign in required.');
    END IF;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.admin_users
    WHERE id = v_admin_id AND is_active = true AND role IN ('super_admin', 'admin')
  ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Requires administrator privileges.');
  END IF;

  IF p_reason IS NULL OR length(trim(p_reason)) < 5 THEN
    RETURN jsonb_build_object('success', false, 'error', 'A clear reason (at least 5 characters) is required for financial correction.');
  END IF;

  SELECT * INTO v_settlement
  FROM public.one_vs_one_settlements
  WHERE id = p_settlement_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Settlement record not found.');
  END IF;

  v_old_state := jsonb_build_object(
    'status', v_settlement.status,
    'winner_id', v_settlement.winner_id,
    'amount_inr', v_settlement.amount_inr
  );

  IF p_action = 'cancel' THEN
    UPDATE public.one_vs_one_settlements
    SET status = 'cancelled',
        failure_reason = 'Cancelled by administrator: ' || p_reason,
        updated_at = now()
    WHERE id = p_settlement_id;
  ELSIF p_action = 'mark_completed' THEN
    UPDATE public.one_vs_one_settlements
    SET status = 'completed',
        settled_at = now(),
        failure_reason = NULL,
        updated_at = now()
    WHERE id = p_settlement_id;
  ELSIF p_action = 'reassign_winner' THEN
    IF p_new_winner_id IS NULL THEN
      RETURN jsonb_build_object('success', false, 'error', 'New winner ID required.');
    END IF;

    UPDATE public.one_vs_one_settlements
    SET winner_id = p_new_winner_id,
        status = 'under_review',
        failure_reason = 'Winner reassigned by administrator: ' || p_reason,
        updated_at = now()
    WHERE id = p_settlement_id;
  ELSE
    RETURN jsonb_build_object('success', false, 'error', 'Invalid action. Supported: cancel, mark_completed, reassign_winner.');
  END IF;

  v_new_state := jsonb_build_object(
    'action', p_action,
    'reason', p_reason,
    'corrected_by', v_admin_id,
    'timestamp', now()
  );

  INSERT INTO public.financial_audit_logs (
    actor_id,
    action,
    target_type,
    target_id,
    previous_state,
    new_state,
    metadata
  ) VALUES (
    v_admin_id,
    'ONE_VS_ONE_MANUAL_SETTLEMENT_CORRECTION',
    'one_vs_one_settlement',
    p_settlement_id::text,
    v_old_state,
    v_new_state,
    jsonb_build_object('reason', p_reason, 'admin_id', v_admin_id)
  );

  RETURN jsonb_build_object('success', true, 'action', p_action);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_manual_settlement_correction(UUID, UUID, TEXT, UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_manual_settlement_correction(UUID, UUID, TEXT, UUID, TEXT) TO authenticated, service_role;
