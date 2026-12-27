-- ============================================================================
-- FIX ADMIN FORCE SUBMIT / FORCE COMPLETE 1v1 WALLET PRIZE SETTLEMENT
-- Migration: 20261227070000_fix_force_submit_one_vs_one_settlement.sql
-- Version strictly > 20261227062301.
-- Fixes:
--   1. Harden settle_one_vs_one_match:
--      - Validate winner is a registered participant of p_match_id
--      - Prevent duplicate credit even if settlement row was missing/pending by
--        checking wallet_transactions for an existing unreversed ONE_VS_ONE_PRIZE
--      - Return transaction_ref, wallet_transaction_id, settlement_ref, winner_id,
--        and amount_inr consistently (on both new and already_settled calls)
--   2. Update admin_manage_one_vs_one_match:
--      - Reject disputed / cancelled / expired / void matches from Force Complete
--      - Derive authoritative winner from scores on Force Complete (never trust
--        a tampered or mismatched winner_id or client prize amount)
--      - Make Force Complete / pre-settlement finalization + settle_one_vs_one_match
--        atomic inside a PL/pgSQL subtransaction so settlement failures roll back
--        match completion and return SETTLEMENT_FAILED cleanly
--      - Make repeated or concurrent Force Complete idempotent (no double credit)
--   3. Add admin_recover_one_vs_one_settlement:
--      - Safe, idempotent recovery RPC (super_admin / finance_admin only) for
--        eligible previously completed matches missing wallet prize settlement
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. HARDEN public.settle_one_vs_one_match
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.settle_one_vs_one_match(
  p_match_id uuid,
  p_admin_id uuid DEFAULT NULL::uuid,
  p_allow_real_credit boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id UUID := auth.uid();
  v_is_service BOOLEAN := (COALESCE(auth.role(), '') = 'service_role' OR current_user = 'postgres');
  v_is_admin BOOLEAN := public.is_admin();
  v_admin_actor_id UUID := NULL;
  v_admin_role TEXT := NULL;
  v_match RECORD;
  v_result RECORD;
  v_card RECORD;
  v_winner_id UUID;
  v_amount_inr NUMERIC(10, 2);
  v_amount_paise BIGINT;
  v_existing_settlement RECORD;
  v_existing_prize_tx RECORD;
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
  -- 0. Authorization guard: service_role, postgres internal sub-call, admin/finance_admin, or match participant (non-override only)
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

  IF p_admin_id IS NOT NULL AND (v_is_service OR v_is_admin) THEN
    SELECT admin_id, admin_role INTO v_admin_actor_id, v_admin_role
    FROM public._resolve_acting_admin(p_admin_id, ARRAY['super_admin', 'admin', 'moderator', 'finance_admin']);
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

  -- Lock any existing settlement row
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
      'winner_id', v_existing_settlement.winner_id,
      'amount_inr', v_existing_settlement.amount_inr,
      'is_dry_run', (v_existing_settlement.mode <> 'real'),
      'wallet_transaction_id', v_existing_settlement.wallet_transaction_id,
      'transaction_ref', v_existing_settlement.metadata ->> 'transaction_ref'
    );
  END IF;

  v_winner_id := v_result.claimed_winner_id;

  -- Verify authoritative winner is an actual match participant when non-null
  IF v_winner_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.one_vs_one_match_players
    WHERE match_id = p_match_id AND user_id = v_winner_id
  ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid winner: Winner is not a registered participant in this match.');
  END IF;

  -- Always calculate payout strictly from authoritative DB challenge card configuration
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
      settlement_ref, match_id, winner_id, card_id, amount_paise, amount_inr,
      mode, status, idempotency_key, settled_at, metadata
    ) VALUES (
      v_settlement_ref, p_match_id, v_winner_id, v_match.card_id, v_amount_paise, v_amount_inr,
      'dry_run', 'completed', v_idempotency_key, now(),
      jsonb_build_object('simulated', true, 'card_name', v_card.name, 'note', 'Simulated dry-run settlement.')
    )
    ON CONFLICT (match_id) DO UPDATE SET
      settlement_ref = EXCLUDED.settlement_ref,
      winner_id = EXCLUDED.winner_id,
      amount_paise = EXCLUDED.amount_paise,
      amount_inr = EXCLUDED.amount_inr,
      mode = 'dry_run',
      status = 'completed',
      failure_reason = NULL,
      settled_at = now(),
      metadata = EXCLUDED.metadata,
      updated_at = now()
    RETURNING id INTO v_settlement_id;

    IF v_winner_id IS NOT NULL AND v_amount_inr > 0 THEN
      INSERT INTO public.player_notifications (user_id, title, message, type, action_url)
      VALUES (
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
        settlement_ref, match_id, winner_id, card_id, amount_paise, amount_inr,
        mode, status, idempotency_key, settled_at, metadata
      ) VALUES (
        v_settlement_ref, p_match_id, NULL, v_match.card_id, 0, 0.00,
        'real', 'completed', v_idempotency_key, now(),
        jsonb_build_object('draw_refund', true, 'card_name', v_card.name)
      )
      ON CONFLICT (match_id) DO UPDATE SET
        settlement_ref = EXCLUDED.settlement_ref,
        winner_id = NULL,
        amount_paise = 0,
        amount_inr = 0.00,
        mode = 'real',
        status = 'completed',
        failure_reason = NULL,
        settled_at = now(),
        metadata = EXCLUDED.metadata,
        updated_at = now()
      RETURNING id INTO v_settlement_id;
    ELSIF v_amount_paise > 0 THEN
      -- Secondary ledger guard: check if an unreversed ONE_VS_ONE_PRIZE tx already exists for this match
      SELECT wt.* INTO v_existing_prize_tx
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

      IF FOUND THEN
        v_tx_id := v_existing_prize_tx.id;
        v_tx_ref := v_existing_prize_tx.transaction_ref;

        INSERT INTO public.one_vs_one_settlements (
          settlement_ref, match_id, winner_id, card_id, amount_paise, amount_inr,
          mode, status, wallet_transaction_id, idempotency_key, settled_at, metadata
        ) VALUES (
          v_settlement_ref, p_match_id, v_existing_prize_tx.user_id, v_match.card_id,
          v_existing_prize_tx.amount_paise, v_existing_prize_tx.amount_inr,
          'real', 'completed', v_tx_id, v_idempotency_key, now(),
          jsonb_build_object(
            'card_name', v_card.name,
            'wallet_id', v_existing_prize_tx.wallet_id,
            'transaction_ref', v_tx_ref,
            'recovered_existing_tx', true
          )
        )
        ON CONFLICT (match_id) DO UPDATE SET
          winner_id = EXCLUDED.winner_id,
          amount_paise = EXCLUDED.amount_paise,
          amount_inr = EXCLUDED.amount_inr,
          mode = 'real',
          status = 'completed',
          wallet_transaction_id = COALESCE(one_vs_one_settlements.wallet_transaction_id, EXCLUDED.wallet_transaction_id),
          failure_reason = NULL,
          settled_at = COALESCE(one_vs_one_settlements.settled_at, now()),
          metadata = one_vs_one_settlements.metadata || EXCLUDED.metadata,
          updated_at = now()
        RETURNING id, settlement_ref INTO v_settlement_id, v_settlement_ref;

        RETURN jsonb_build_object(
          'success', true,
          'already_settled', true,
          'settlement_id', v_settlement_id,
          'settlement_ref', v_settlement_ref,
          'status', 'completed',
          'winner_id', v_existing_prize_tx.user_id,
          'amount_inr', v_existing_prize_tx.amount_inr,
          'is_dry_run', false,
          'wallet_transaction_id', v_tx_id,
          'transaction_ref', v_tx_ref
        );
      END IF;

      -- Lock winner wallet row & credit prize atomically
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
        balance_after_paise,
        created_by,
        metadata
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
        v_balance_after,
        COALESCE(v_admin_actor_id, v_winner_id),
        jsonb_build_object(
          'match_code', v_match.match_code,
          'card_name', v_card.name,
          'settled_by_admin', v_admin_actor_id,
          'settlement_ref', v_settlement_ref
        )
      ) RETURNING id INTO v_tx_id;

      INSERT INTO public.one_vs_one_settlements (
        settlement_ref, match_id, winner_id, card_id, amount_paise, amount_inr,
        mode, status, wallet_transaction_id, idempotency_key, settled_at, metadata
      ) VALUES (
        v_settlement_ref, p_match_id, v_winner_id, v_match.card_id, v_amount_paise, v_amount_inr,
        'real', 'completed', v_tx_id, v_idempotency_key, now(),
        jsonb_build_object(
          'card_name', v_card.name,
          'wallet_id', v_wallet.id,
          'transaction_ref', v_tx_ref,
          'balance_before', v_balance_before,
          'balance_after', v_balance_after,
          'settled_by_admin', v_admin_actor_id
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
        failure_reason = NULL,
        settled_at = now(),
        metadata = EXCLUDED.metadata,
        updated_at = now()
      RETURNING id INTO v_settlement_id;

      INSERT INTO public.player_notifications (user_id, title, message, type, action_url)
      VALUES (
        v_winner_id,
        '1 VS 1 Prize Credited! 🏆',
        '₹' || v_amount_inr || ' has been credited to your wallet for winning 1 VS 1 match ' || v_match.match_code || '.',
        'financial',
        '/dashboard/wallet'
      );
    ELSE
      -- 0 prize configured card settlement record
      INSERT INTO public.one_vs_one_settlements (
        settlement_ref, match_id, winner_id, card_id, amount_paise, amount_inr,
        mode, status, idempotency_key, settled_at, metadata
      ) VALUES (
        v_settlement_ref, p_match_id, v_winner_id, v_match.card_id, 0, 0.00,
        'real', 'completed', v_idempotency_key, now(),
        jsonb_build_object('card_name', v_card.name, 'zero_payout_card', true)
      )
      ON CONFLICT (match_id) DO UPDATE SET
        settlement_ref = EXCLUDED.settlement_ref,
        winner_id = EXCLUDED.winner_id,
        amount_paise = 0,
        amount_inr = 0.00,
        mode = 'real',
        status = 'completed',
        failure_reason = NULL,
        settled_at = now(),
        metadata = EXCLUDED.metadata,
        updated_at = now()
      RETURNING id INTO v_settlement_id;
    END IF;
  END IF;

  INSERT INTO public.one_vs_one_events (match_id, actor_id, event_type, event_payload)
  VALUES (
    p_match_id,
    COALESCE(v_admin_actor_id, v_winner_id),
    'settlement_completed',
    jsonb_build_object(
      'settlement_id', v_settlement_id,
      'settlement_ref', v_settlement_ref,
      'winner_id', v_winner_id,
      'amount_inr', v_amount_inr,
      'is_dry_run', v_is_dry_run,
      'wallet_transaction_id', v_tx_id,
      'transaction_ref', v_tx_ref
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
    'wallet_transaction_id', v_tx_id,
    'transaction_ref', v_tx_ref
  );
END;
$function$;

-- ----------------------------------------------------------------------------
-- 2. UPDATE public.admin_manage_one_vs_one_match (ATOMIC FORCE COMPLETE SETTLEMENT)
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
  v_should_atomic_settle boolean := false;
  v_settle_res jsonb := NULL;
  v_err_msg text;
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
      RETURN jsonb_build_object(
        'success', true,
        'idempotent', true,
        'audit_id', v_existing_audit.id,
        'new_values', v_existing_audit.new_values
      );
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
    IF v_p1.id IS NULL OR v_p2.id IS NULL THEN
      RETURN jsonb_build_object('success', false, 'error', 'Both participants must be registered before finalizing scores.');
    END IF;

    IF p_operation = 'force_complete' THEN
      IF v_match.status IN ('cancelled', 'expired', 'void') THEN
        RETURN jsonb_build_object('success', false, 'code', 'INELIGIBLE_MATCH', 'error', 'Cancelled, expired, or void matches cannot be force-completed or credited.');
      END IF;
      IF v_match.status = 'disputed' OR EXISTS (
        SELECT 1 FROM public.one_vs_one_disputes WHERE match_id = p_match_id AND status IN ('open', 'under_review')
      ) THEN
        RETURN jsonb_build_object('success', false, 'code', 'MATCH_DISPUTED', 'error', 'Disputed matches must be settled through Dispute Resolution after reviewing evidence.');
      END IF;
    END IF;

    v_score_1 := p_player_one_score;
    v_score_2 := p_player_two_score;

    IF p_winner_id IS NOT NULL AND p_winner_id NOT IN (v_p1.user_id, v_p2.user_id) THEN
      RETURN jsonb_build_object('success', false, 'code', 'INVALID_WINNER', 'error', 'Selected winner is not a participant of this 1v1 match.');
    END IF;

    -- Derive authoritative winner from scores; on Force Complete, never allow client winner_id to contradict scores
    IF v_score_1 > v_score_2 THEN
      IF p_operation = 'force_complete' AND p_winner_id IS NOT NULL AND p_winner_id IS DISTINCT FROM v_p1.user_id THEN
        RETURN jsonb_build_object('success', false, 'code', 'WINNER_SCORE_MISMATCH', 'error', 'Authoritative score indicates Player 1 won; client winner mismatch rejected.');
      END IF;
      v_effective_winner := CASE WHEN p_operation = 'override_result' AND p_winner_id IS NOT NULL THEN p_winner_id ELSE v_p1.user_id END;
    ELSIF v_score_2 > v_score_1 THEN
      IF p_operation = 'force_complete' AND p_winner_id IS NOT NULL AND p_winner_id IS DISTINCT FROM v_p2.user_id THEN
        RETURN jsonb_build_object('success', false, 'code', 'WINNER_SCORE_MISMATCH', 'error', 'Authoritative score indicates Player 2 won; client winner mismatch rejected.');
      END IF;
      v_effective_winner := CASE WHEN p_operation = 'override_result' AND p_winner_id IS NOT NULL THEN p_winner_id ELSE v_p2.user_id END;
    ELSE
      IF p_operation = 'force_complete' AND p_winner_id IS NOT NULL THEN
        RETURN jsonb_build_object('success', false, 'code', 'WINNER_SCORE_MISMATCH', 'error', 'Tied score during Force Complete must be settled as a draw.');
      END IF;
      v_effective_winner := p_winner_id;
    END IF;

    -- Idempotent protection if Force Complete is retried or called concurrently after settlement succeeded
    IF p_operation = 'force_complete' AND v_match.status = 'completed' AND v_settlement.id IS NOT NULL AND v_settlement.status = 'completed' THEN
      IF v_settlement.winner_id IS NOT DISTINCT FROM v_effective_winner THEN
        RETURN jsonb_build_object(
          'success', true,
          'already_settled', true,
          'match_id', p_match_id,
          'status', v_match.status,
          'version', v_match.version,
          'winner_id', v_settlement.winner_id,
          'financial_reconciliation_required', false,
          'settlement', jsonb_build_object(
            'success', true,
            'already_settled', true,
            'settlement_id', v_settlement.id,
            'settlement_ref', v_settlement.settlement_ref,
            'status', v_settlement.status,
            'winner_id', v_settlement.winner_id,
            'amount_inr', v_settlement.amount_inr,
            'is_dry_run', (v_settlement.mode <> 'real'),
            'wallet_transaction_id', v_settlement.wallet_transaction_id,
            'transaction_ref', v_settlement.metadata ->> 'transaction_ref'
          )
        );
      ELSE
        RETURN jsonb_build_object(
          'success', false,
          'code', 'ALREADY_SETTLED_DIFFERENT_WINNER',
          'error', 'Match is already completed and settled for a different winner. Use Override Result + Financial Reconciliation.'
        );
      END IF;
    END IF;

    v_new_status := 'completed';

    IF v_settlement.id IS NOT NULL AND v_settlement.status = 'completed' THEN
      IF v_settlement.winner_id IS DISTINCT FROM v_effective_winner THEN
        v_needs_fin_reconcile := true;
      ELSE
        v_settle_res := jsonb_build_object(
          'success', true,
          'already_settled', true,
          'settlement_id', v_settlement.id,
          'settlement_ref', v_settlement.settlement_ref,
          'status', v_settlement.status,
          'winner_id', v_settlement.winner_id,
          'amount_inr', v_settlement.amount_inr,
          'is_dry_run', (v_settlement.mode <> 'real'),
          'wallet_transaction_id', v_settlement.wallet_transaction_id,
          'transaction_ref', v_settlement.metadata ->> 'transaction_ref'
        );
      END IF;
    ELSE
      -- Match is NOT yet settled: atomically settle within subtransaction unless match has open dispute / cancelled
      IF v_match.status NOT IN ('disputed', 'cancelled', 'expired', 'void')
         AND NOT EXISTS (SELECT 1 FROM public.one_vs_one_disputes WHERE match_id = p_match_id AND status IN ('open', 'under_review')) THEN
        v_should_atomic_settle := true;
      END IF;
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

  -- Execute finalization + atomic settlement inside subtransaction so any settlement failure rolls back completion
  BEGIN
    IF p_operation IN ('edit_scores', 'override_result', 'force_complete') THEN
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

      UPDATE public.one_vs_one_match_players SET is_active = false WHERE match_id = p_match_id;
    END IF;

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

    IF v_should_atomic_settle THEN
      v_settle_res := public.settle_one_vs_one_match(
        p_match_id,
        v_admin_id,
        (v_match.match_mode = 'real')
      );

      IF COALESCE((v_settle_res ->> 'success')::boolean, false) IS NOT TRUE THEN
        RAISE EXCEPTION 'SETTLEMENT_FAILED:%', COALESCE(v_settle_res ->> 'error', 'Settlement RPC rejected payout.');
      END IF;
    ELSIF v_needs_fin_reconcile AND v_settlement.id IS NOT NULL THEN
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
      'financial_reconciliation_required', v_needs_fin_reconcile,
      'settlement', v_settle_res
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
      jsonb_build_object(
        'financial_reconciliation_required', v_needs_fin_reconcile,
        'match_mode', v_match.match_mode,
        'settled', COALESCE((v_settle_res ->> 'success')::boolean, false),
        'settlement_ref', v_settle_res ->> 'settlement_ref',
        'transaction_ref', v_settle_res ->> 'transaction_ref',
        'amount_inr', v_settle_res -> 'amount_inr',
        'winner_id', v_effective_winner
      ),
      NULLIF(trim(COALESCE(p_idempotency_key, '')), '')
    );

    INSERT INTO public.admin_audit_logs (
      admin_id, action, entity_type, details, previous_values, new_values, reason, status
    ) VALUES (
      v_admin_id, 'ONE_VS_ONE_' || upper(p_operation), 'one_vs_one_matches',
      jsonb_build_object(
        'match_id', p_match_id,
        'match_code', v_match.match_code,
        'admin_role', v_admin_role,
        'settlement_ref', v_settle_res ->> 'settlement_ref',
        'transaction_ref', v_settle_res ->> 'transaction_ref'
      ),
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
  EXCEPTION
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_err_msg = MESSAGE_TEXT;
      RETURN jsonb_build_object(
        'success', false,
        'code', 'SETTLEMENT_FAILED',
        'error', 'Match finalization failed: Winner''s prize could not be credited. Please retry or investigate the settlement.',
        'detail', v_err_msg
      );
  END;

  RETURN jsonb_build_object(
    'success', true,
    'match_id', p_match_id,
    'status', v_new_status,
    'version', v_new_version,
    'winner_id', v_effective_winner,
    'financial_reconciliation_required', v_needs_fin_reconcile,
    'settlement', v_settle_res
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_manage_one_vs_one_match(uuid, uuid, text, integer, integer, integer, uuid, boolean, boolean, uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_manage_one_vs_one_match(uuid, uuid, text, integer, integer, integer, uuid, boolean, boolean, uuid, uuid, text, text) TO service_role;

-- ----------------------------------------------------------------------------
-- 3. SAFE RECOVERY RPC FOR ELIGIBLE UNPAID COMPLETED MATCHES
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.admin_recover_one_vs_one_settlement(
  p_admin_id uuid,
  p_match_id uuid,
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
  v_settlement RECORD;
  v_p1 RECORD;
  v_p2 RECORD;
  v_expected_winner uuid;
  v_settle_res jsonb;
  v_existing_audit RECORD;
BEGIN
  SELECT admin_id, admin_role INTO v_admin_id, v_admin_role
  FROM public._resolve_acting_admin(p_admin_id, ARRAY['super_admin', 'finance_admin']);

  IF length(v_clean_reason) < 5 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Recovery reason (minimum 5 characters) is required.');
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

  IF v_match.status <> 'completed' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Only completed matches can recover missing settlement.');
  END IF;

  IF v_match.match_mode <> 'real' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Recovery is only applicable to real-mode paid matches.');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.one_vs_one_disputes WHERE match_id = p_match_id AND status IN ('open', 'under_review')
  ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Cannot recover payout while an open dispute exists.');
  END IF;

  SELECT * INTO v_result FROM public.one_vs_one_results WHERE match_id = p_match_id FOR UPDATE;
  IF NOT FOUND OR v_result.status NOT IN ('confirmed', 'verified') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Match lacks a confirmed or verified result record; ineligible for automatic recovery.');
  END IF;

  SELECT * INTO v_p1 FROM public.one_vs_one_match_players WHERE match_id = p_match_id AND player_position = 1;
  SELECT * INTO v_p2 FROM public.one_vs_one_match_players WHERE match_id = p_match_id AND player_position = 2;
  IF v_p1.id IS NULL OR v_p2.id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Match lacks both participant records.');
  END IF;

  IF v_result.player_one_score > v_result.player_two_score THEN
    v_expected_winner := v_p1.user_id;
  ELSIF v_result.player_two_score > v_result.player_one_score THEN
    v_expected_winner := v_p2.user_id;
  ELSE
    v_expected_winner := NULL;
  END IF;

  IF v_result.claimed_winner_id IS DISTINCT FROM v_expected_winner THEN
    RETURN jsonb_build_object('success', false, 'error', 'Recorded winner does not match submitted scores; resolve discrepancy manually.');
  END IF;

  SELECT * INTO v_settlement FROM public.one_vs_one_settlements WHERE match_id = p_match_id FOR UPDATE;
  IF FOUND AND v_settlement.status = 'completed' THEN
    RETURN jsonb_build_object(
      'success', true,
      'already_settled', true,
      'settlement_id', v_settlement.id,
      'settlement_ref', v_settlement.settlement_ref,
      'winner_id', v_settlement.winner_id,
      'amount_inr', v_settlement.amount_inr,
      'wallet_transaction_id', v_settlement.wallet_transaction_id,
      'transaction_ref', v_settlement.metadata ->> 'transaction_ref'
    );
  END IF;

  v_settle_res := public.settle_one_vs_one_match(p_match_id, v_admin_id, true);
  IF COALESCE((v_settle_res ->> 'success')::boolean, false) IS NOT TRUE THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'SETTLEMENT_FAILED',
      'error', COALESCE(v_settle_res ->> 'error', 'Recovery settlement failed.')
    );
  END IF;

  INSERT INTO public.financial_audit_logs (actor_id, action, target_type, target_id, previous_state, new_state, metadata)
  VALUES (
    v_admin_id,
    'ONE_VS_ONE_UNPAID_SETTLEMENT_RECOVERED',
    'one_vs_one_matches',
    p_match_id::text,
    jsonb_build_object('settlement', CASE WHEN v_settlement.id IS NOT NULL THEN to_jsonb(v_settlement) ELSE NULL END),
    v_settle_res,
    jsonb_build_object('reason', v_clean_reason, 'admin_role', v_admin_role, 'match_code', v_match.match_code)
  );

  INSERT INTO public.match_admin_audit_logs (
    match_engine, match_id, admin_id, admin_role, action, reason, previous_values, new_values, financial_impact, idempotency_key
  ) VALUES (
    'one_vs_one',
    p_match_id,
    v_admin_id,
    v_admin_role,
    'ONE_VS_ONE_UNPAID_SETTLEMENT_RECOVERED',
    v_clean_reason,
    jsonb_build_object('settlement_status', COALESCE(v_settlement.status, 'missing')),
    v_settle_res,
    jsonb_build_object('recovered', true, 'settlement_ref', v_settle_res ->> 'settlement_ref', 'transaction_ref', v_settle_res ->> 'transaction_ref', 'amount_inr', v_settle_res -> 'amount_inr'),
    NULLIF(trim(COALESCE(p_idempotency_key, '')), '')
  ) ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

  RETURN jsonb_build_object(
    'success', true,
    'match_id', p_match_id,
    'match_code', v_match.match_code,
    'settlement', v_settle_res
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_recover_one_vs_one_settlement(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_recover_one_vs_one_settlement(uuid, uuid, text, text) TO service_role;
