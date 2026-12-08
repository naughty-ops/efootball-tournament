-- ==============================================================================
-- Migration: 20261207000000_harden_redemption_and_overdue_rpc_security.sql
-- Description:
--   1. Harden public.request_wallet_redemption:
--      - Set safe search_path = pg_catalog, public, pg_temp.
--      - Enforce trusted service_role-only internal authorization and revoke
--        EXECUTE from PUBLIC, anon, and authenticated.
--      - Enforce min ₹10, finite numeric validation (reject NaN/Infinity),
--        max 2 decimal places, wallet status = 'active', and exact NUMERIC
--        comparison against actual available_balance_paise before BIGINT cast
--        (bounded by actual wallet balance and NUMERIC(10,2) DB storage type;
--        no arbitrary business ceiling).
--      - Propagate identical normalized v_amount_paise & v_normalized_inr across
--        player_wallets, payout_transactions, support_tickets, ticket_messages,
--        ticket_audit_logs, and return JSON.
--   2. Harden public.evaluate_overdue_matches:
--      - Set safe search_path = pg_catalog, public, pg_temp.
--      - Enforce trusted service_role-only internal authorization and revoke
--        EXECUTE from PUBLIC, anon, and authenticated.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. Harden public.request_wallet_redemption
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.request_wallet_redemption(
  p_user_id uuid,
  p_amount_inr numeric,
  p_payment_method_id uuid DEFAULT NULL::uuid,
  p_upi_id text DEFAULT NULL::text,
  p_notes text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_is_service_role BOOLEAN := (
    COALESCE(auth.role(), '') = 'service_role'
    OR COALESCE(auth.jwt() ->> 'role', '') = 'service_role'
  );
  v_wallet RECORD;
  v_requested_paise_numeric NUMERIC;
  v_amount_paise BIGINT;
  v_normalized_inr NUMERIC(10, 2);
  v_pm_id UUID := p_payment_method_id;
  v_pm_type TEXT := 'upi';
  v_destination_details TEXT := '';
  v_payout_ref TEXT;
  v_ticket_num TEXT;
  v_payout_id UUID;
  v_ticket_id UUID;
  v_player_name TEXT := 'Player';
  v_player_email TEXT := '';
  v_new_available NUMERIC;
BEGIN
  -- 0. Internal Authorization Guard: trusted server-side service_role only
  IF NOT v_is_service_role THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Unauthorized: Trusted server-side service_role execution required.'
    );
  END IF;

  IF p_user_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'User ID is required.');
  END IF;

  -- 1. Validate Amount: finite numeric, minimum ₹10, max 2 decimal places
  IF p_amount_inr IS NULL
    OR p_amount_inr::text IN ('NaN', 'Infinity', '-Infinity')
    OR NOT (p_amount_inr < 'Infinity'::numeric)
    OR p_amount_inr < 10 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Minimum redemption amount is ₹10.');
  END IF;

  IF p_amount_inr <> ROUND(p_amount_inr, 2) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Redemption amount cannot have more than 2 decimal places.');
  END IF;

  v_requested_paise_numeric := ROUND(p_amount_inr, 2) * 100;

  -- 2. Fetch User Profile
  SELECT coalesce(display_name, 'Player')
  INTO v_player_name
  FROM public.profiles
  WHERE id = p_user_id;

  SELECT email
  INTO v_player_email
  FROM auth.users
  WHERE id = p_user_id;

  IF v_player_email IS NULL THEN
    v_player_email := 'player@arena.internal';
  END IF;

  -- 3. Fetch & Lock Wallet; enforce actual available balance & DB column precision safely
  SELECT *
  INTO v_wallet
  FROM public.player_wallets
  WHERE user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Wallet not found.');
  END IF;

  IF v_wallet.status IS DISTINCT FROM 'active' THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Wallet is currently ' || COALESCE(v_wallet.status, 'restricted') || '. Redemption is disabled.'
    );
  END IF;

  IF v_requested_paise_numeric > v_wallet.available_balance_paise::NUMERIC THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Insufficient available balance. You have ₹' || (v_wallet.available_balance_paise / 100.0)::text || ' available.'
    );
  END IF;

  IF v_requested_paise_numeric > 9999999999::NUMERIC THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Redemption amount exceeds supported database numeric precision.'
    );
  END IF;

  v_amount_paise := v_requested_paise_numeric::BIGINT;
  v_normalized_inr := (v_amount_paise::NUMERIC / 100.0)::NUMERIC(10, 2);

  -- 4. Resolve Payment Method (strictly scoped to p_user_id)
  IF v_pm_id IS NOT NULL THEN
    SELECT payment_method_type, coalesce(upi_id, masked_account_number, 'Configured Account')
    INTO v_pm_type, v_destination_details
    FROM public.player_payment_methods
    WHERE id = v_pm_id AND user_id = p_user_id;
  END IF;

  IF (v_destination_details IS NULL OR v_destination_details = '') AND p_upi_id IS NOT NULL AND trim(p_upi_id) <> '' THEN
    v_pm_type := 'upi';
    v_destination_details := trim(p_upi_id);

    -- Auto-save as payment method if user has none
    INSERT INTO public.player_payment_methods (
      user_id,
      payment_method_type,
      upi_id,
      is_preferred
    ) VALUES (
      p_user_id,
      'upi',
      trim(p_upi_id),
      true
    )
    ON CONFLICT DO NOTHING
    RETURNING id INTO v_pm_id;
  END IF;

  IF v_destination_details IS NULL OR v_destination_details = '' THEN
    -- Fall back to preferred payment method
    SELECT id, payment_method_type, coalesce(upi_id, masked_account_number, 'Configured Account')
    INTO v_pm_id, v_pm_type, v_destination_details
    FROM public.player_payment_methods
    WHERE user_id = p_user_id AND is_preferred = true
    LIMIT 1;

    IF NOT FOUND THEN
      SELECT id, payment_method_type, coalesce(upi_id, masked_account_number, 'Configured Account')
      INTO v_pm_id, v_pm_type, v_destination_details
      FROM public.player_payment_methods
      WHERE user_id = p_user_id
      LIMIT 1;
    END IF;
  END IF;

  IF v_destination_details IS NULL OR v_destination_details = '' THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Please provide a valid UPI ID or add a payout payment method.'
    );
  END IF;

  -- 5. Generate References
  v_payout_ref := 'PO-RDM-' || to_char(now(), 'YYYYMMDD') || '-' || upper(substring(md5(random()::text) from 1 for 5));
  v_ticket_num := 'TKT-RDM-' || to_char(now(), 'YYYYMMDD') || '-' || upper(substring(md5(random()::text) from 1 for 4));

  -- 6. Lock Balance in Wallet (atomic guard preventing negative balance)
  UPDATE public.player_wallets
  SET
    available_balance_paise = available_balance_paise - v_amount_paise,
    locked_balance_paise = locked_balance_paise + v_amount_paise,
    updated_at = now()
  WHERE user_id = p_user_id AND available_balance_paise >= v_amount_paise
  RETURNING (available_balance_paise / 100.0) INTO v_new_available;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Balance update failed. Please retry.');
  END IF;

  -- 7. Insert Payout Transaction
  INSERT INTO public.payout_transactions (
    payout_reference,
    player_id,
    amount_paise,
    amount_inr,
    payment_method_id,
    payment_method_type,
    payout_status,
    eligible_at,
    deadline_at,
    user_notes
  ) VALUES (
    v_payout_ref,
    p_user_id,
    v_amount_paise,
    v_normalized_inr,
    v_pm_id,
    v_pm_type,
    'PENDING',
    now(),
    now() + interval '24 hours',
    p_notes
  ) RETURNING id INTO v_payout_id;

  -- 8. Insert Support Ticket
  INSERT INTO public.support_tickets (
    ticket_number,
    user_id,
    player_name,
    player_email,
    category,
    subject,
    description,
    priority,
    status,
    expected_payout,
    settlement_reference,
    payout_transaction_id
  ) VALUES (
    v_ticket_num,
    p_user_id,
    v_player_name,
    v_player_email,
    'redemption_request',
    'Redeem Request: ₹' || v_normalized_inr::text || ' via ' || upper(v_pm_type),
    'Player requested wallet redemption of ₹' || v_normalized_inr::text || E'\n' ||
    'Payout Reference: ' || v_payout_ref || E'\n' ||
    'Destination: ' || v_destination_details || E'\n' ||
    'Status: Awaiting administrator payout disbursement (24h SLA).' ||
    CASE WHEN p_notes IS NOT NULL AND p_notes <> '' THEN E'\nPlayer Note: ' || p_notes ELSE '' END,
    'high',
    'pending_review',
    v_normalized_inr,
    v_payout_ref,
    v_payout_id
  ) RETURNING id INTO v_ticket_id;

  -- 9. Link Ticket to Payout Transaction
  UPDATE public.payout_transactions
  SET ticket_id = v_ticket_id
  WHERE id = v_payout_id;

  -- 10. Insert Initial Ticket Message
  INSERT INTO public.ticket_messages (
    ticket_id,
    sender_id,
    sender_role,
    sender_name,
    message
  ) VALUES (
    v_ticket_id,
    p_user_id,
    'player',
    v_player_name,
    'Redemption request of ₹' || v_normalized_inr::text || ' submitted.' || E'\n' ||
    'Destination: ' || v_destination_details || ' (' || upper(v_pm_type) || ')' || E'\n' ||
    'Payout Reference: ' || v_payout_ref || E'\n' ||
    'Your payout will be processed to this destination by our finance desk within 24 hours.'
  );

  -- 11. Insert Audit Log
  INSERT INTO public.ticket_audit_logs (
    ticket_id,
    action,
    explanation,
    admin_name
  ) VALUES (
    v_ticket_id,
    'ticket_created',
    'Wallet balance redemption request ticket created for ₹' || v_normalized_inr::text || ' (Payout Ref: ' || v_payout_ref || ')',
    v_player_name
  );

  RETURN jsonb_build_object(
    'success', true,
    'ticketId', v_ticket_id,
    'ticketNumber', v_ticket_num,
    'payoutReference', v_payout_ref,
    'amountInr', v_normalized_inr,
    'destination', v_destination_details,
    'newAvailableBalanceInr', v_new_available
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.request_wallet_redemption(uuid, numeric, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.request_wallet_redemption(uuid, numeric, uuid, text, text) TO service_role;

-- ------------------------------------------------------------------------------
-- 2. Harden public.evaluate_overdue_matches
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.evaluate_overdue_matches(
  p_tournament_id uuid DEFAULT NULL::uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_r RECORD;
  v_now TIMESTAMPTZ := now();
  v_both_noshow_count INT := 0;
  v_overdue_live_count INT := 0;
  v_is_service_role BOOLEAN;
BEGIN
  -- Internal authorization guard: trusted server-side service_role only
  v_is_service_role := (
    COALESCE(auth.role(), '') = 'service_role'
    OR COALESCE(auth.jwt() ->> 'role', '') = 'service_role'
  );

  IF NOT v_is_service_role THEN
    RAISE EXCEPTION 'Unauthorized: Trusted server-side service_role execution required';
  END IF;

  FOR v_r IN
    SELECT m.id, m.tournament_id, m.scheduled_time, m.checkin_deadline, m.grace_period_minutes
    FROM public.matches m
    WHERE (p_tournament_id IS NULL OR m.tournament_id = p_tournament_id)
      AND m.status IN ('scheduled', 'ready')
      AND m.player_a_started_at IS NULL
      AND m.player_b_started_at IS NULL
      AND (
        (m.checkin_deadline IS NOT NULL AND v_now > m.checkin_deadline)
        OR (m.scheduled_time IS NOT NULL AND v_now > (m.scheduled_time + (COALESCE(m.grace_period_minutes, 15) || ' minutes')::interval))
      )
  LOOP
    UPDATE public.matches
    SET status = 'under_review',
        forfeit_reason = 'Both players failed to check in within the grace period',
        updated_at = v_now
    WHERE id = v_r.id;

    INSERT INTO public.match_activity_logs (
      match_id,
      tournament_id,
      actor_role,
      action,
      details
    ) VALUES (
      v_r.id,
      v_r.tournament_id,
      'system',
      'deadline_expired_both_noshow',
      jsonb_build_object('evaluated_at', v_now)
    );

    v_both_noshow_count := v_both_noshow_count + 1;
  END LOOP;

  FOR v_r IN
    SELECT m.id, m.tournament_id, m.completion_deadline
    FROM public.matches m
    WHERE (p_tournament_id IS NULL OR m.tournament_id = p_tournament_id)
      AND m.status = 'live'
      AND m.completion_deadline IS NOT NULL
      AND v_now > m.completion_deadline
  LOOP
    UPDATE public.matches
    SET status = 'under_review',
        forfeit_reason = 'Match exceeded completion deadline without reported score',
        updated_at = v_now
    WHERE id = v_r.id;

    INSERT INTO public.match_activity_logs (
      match_id,
      tournament_id,
      actor_role,
      action,
      details
    ) VALUES (
      v_r.id,
      v_r.tournament_id,
      'system',
      'completion_deadline_exceeded',
      jsonb_build_object('completion_deadline', v_r.completion_deadline, 'evaluated_at', v_now)
    );

    v_overdue_live_count := v_overdue_live_count + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'success', true,
    'both_noshow_flagged', v_both_noshow_count,
    'overdue_live_flagged', v_overdue_live_count,
    'evaluated_at', v_now
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.evaluate_overdue_matches(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.evaluate_overdue_matches(uuid) TO service_role;
