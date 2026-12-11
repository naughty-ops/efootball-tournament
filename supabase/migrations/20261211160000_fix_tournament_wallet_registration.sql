-- ============================================================================
-- MIGRATION: 20261211160000_fix_tournament_wallet_registration.sql
-- Purpose:
--   Fix critical bug preventing players with sufficient wallet balance from
--   registering (especially re-registering after withdrawal or prior pending
--   attempts) on paid tournaments such as THE CHAMPIONSHIP:
--   1. Replace static per-user-tournament idempotency key
--      ('tourney-wallet-entry-<tourn>-<user>') with a per-entry unique
--      idempotency key guarded by pg_advisory_xact_lock + participants check
--      so repeated clicks / network retries / concurrent calls are idempotent
--      without blocking re-registration after a legitimate withdrawal.
--   2. Supersede any stale pending_payment / legacy rows in
--      tournament_registrations before writing the confirmed registration row
--      so idx_active_tournament_registration / idx_active_whatsapp_registration
--      partial unique indexes never fail with 23505.
--   3. Update cancel_tournament_registration_with_wallet_refund to key each
--      refund off v_entry_tx.id (while honoring legacy refund keys for past
--      refunds) so multi-cycle withdraw -> re-join -> withdraw refunds safely.
--   4. Work cleanly both on current production schema (without requiring
--      pending 20261209120000 columns) and when get_effective_user_restrictions()
--      is present.
-- ============================================================================

DROP FUNCTION IF EXISTS public.register_tournament_with_wallet(UUID, UUID, BOOLEAN, TEXT);

CREATE OR REPLACE FUNCTION public.register_tournament_with_wallet(
  p_tournament_id UUID,
  p_user_id UUID,
  p_rules_accepted BOOLEAN DEFAULT TRUE,
  p_access_code TEXT DEFAULT NULL::TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, pg_temp
AS $function$
DECLARE
  v_caller_id UUID;
  v_is_service_role BOOLEAN := FALSE;
  v_is_tournament_admin BOOLEAN := FALSE;
  v_profile RECORD;
  v_restrictions JSONB := NULL;
  v_global JSONB := '{}'::jsonb;
  v_account_status TEXT := 'active';
  v_tournament_access_disabled BOOLEAN := FALSE;
  v_tourney RECORD;
  v_player_name TEXT;
  v_participant_count INTEGER := 0;
  v_participant_id UUID;
  v_registration_id UUID;
  v_is_paid BOOLEAN := FALSE;
  v_wallet RECORD;
  v_balance_before BIGINT := 0;
  v_balance_after BIGINT := 0;
  v_entry_tx_ref TEXT;
  v_entry_tx_id UUID;
  v_idempotency_key TEXT;
BEGIN
  v_caller_id := auth.uid();
  v_is_service_role := (
    COALESCE(auth.role(), '') = 'service_role'
    OR current_user = 'postgres'
    OR COALESCE(auth.jwt() ->> 'role', '') = 'service_role'
  );
  v_is_tournament_admin := public.is_tournament_admin();

  -- Step 1: Authentication & caller identity verification
  IF NOT v_is_service_role THEN
    IF v_caller_id IS NULL THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'code', 'UNAUTHENTICATED',
        'message', 'Authentication required. Please sign in to register.'
      );
    END IF;

    IF v_caller_id != p_user_id AND NOT v_is_tournament_admin THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'code', 'FORBIDDEN',
        'message', 'Unauthorized: Cannot register on behalf of another player.'
      );
    END IF;
  END IF;

  -- Step 2: Validate rules acceptance
  IF NOT COALESCE(p_rules_accepted, FALSE) THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'code', 'RULES_NOT_ACCEPTED',
      'message', 'You must accept the tournament rules to register.'
    );
  END IF;

  -- Step 3: Serialize concurrent/double-click registration attempts for same user & tournament
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('tourney-reg:' || p_tournament_id::text || ':' || p_user_id::text)
  );

  -- Step 4: Validate player profile
  SELECT * INTO v_profile
  FROM public.profiles
  WHERE id = p_user_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'code', 'PROFILE_NOT_FOUND',
      'message', 'Player profile not found. Please complete your registration details.'
    );
  END IF;

  -- Check extended restrictions if migration 20261209120000 is deployed; otherwise use profiles + site_settings safely
  IF pg_catalog.to_regprocedure('public.get_effective_user_restrictions(uuid)') IS NOT NULL THEN
    EXECUTE 'SELECT public.get_effective_user_restrictions($1)'
      INTO v_restrictions
      USING p_user_id;
    v_global := COALESCE(v_restrictions -> 'global_controls', '{}'::jsonb);
    v_account_status := COALESCE(v_restrictions ->> 'account_status', v_profile.account_status, 'active');
    v_tournament_access_disabled := COALESCE((v_restrictions ->> 'tournament_access_disabled')::boolean, FALSE);
  ELSE
    v_account_status := COALESCE(v_profile.account_status, 'active');
    SELECT COALESCE(value, '{}'::jsonb)
    INTO v_global
    FROM public.site_settings
    WHERE key = 'global_financial_controls';
    v_global := COALESCE(v_global, '{}'::jsonb);
  END IF;

  IF v_account_status != 'active' THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'code', 'ACCOUNT_RESTRICTED',
      'message', pg_catalog.format('Your account is currently %s. Registration is restricted.', v_account_status)
    );
  END IF;

  IF v_tournament_access_disabled THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'code', 'TOURNAMENT_ACCESS_RESTRICTED',
      'message', 'Tournament registration access has been restricted on your account.'
    );
  END IF;

  -- Step 5: Validate WhatsApp verification
  IF NOT (COALESCE(v_profile.whatsapp_verified, FALSE) = TRUE OR v_profile.whatsapp_verification_status = 'verified') THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'code', 'WHATSAPP_NOT_VERIFIED',
      'message', 'WhatsApp verification required. Please verify your WhatsApp number on your profile before registering.'
    );
  END IF;

  -- Step 6: Validate eFootball ID / player display name
  v_player_name := pg_catalog.btrim(COALESCE(v_profile.efootball_id, v_profile.display_name, ''));
  IF v_player_name = '' THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'code', 'EFOOTBALL_ID_MISSING',
      'message', 'Please update your profile with a valid eFootball ID before registering.'
    );
  END IF;

  IF pg_catalog.btrim(COALESCE(v_profile.display_name, '')) != '' THEN
    v_player_name := pg_catalog.btrim(v_profile.display_name);
  END IF;

  -- Step 7: Lock tournament row FOR UPDATE (authoritative source of entry fee & capacity)
  SELECT
    id,
    name,
    status,
    max_participants,
    is_paid,
    entry_fee_paise,
    currency,
    is_private,
    access_code_hash,
    registration_deadline,
    confirmed_slots_count,
    reserved_slots_count
  INTO v_tourney
  FROM public.tournaments
  WHERE id = p_tournament_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'code', 'TOURNAMENT_NOT_FOUND',
      'message', 'Tournament not found.'
    );
  END IF;

  -- Step 8: Validate registration status & deadline
  IF v_tourney.status != 'registration' THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'code', 'REGISTRATION_CLOSED',
      'message', 'Tournament registration is currently closed.'
    );
  END IF;

  IF v_tourney.registration_deadline IS NOT NULL AND NOW() > v_tourney.registration_deadline THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'code', 'REGISTRATION_DEADLINE_PASSED',
      'message', 'Tournament registration is currently closed.'
    );
  END IF;

  -- Step 9: Validate global financial freezes for paid tournaments
  v_is_paid := COALESCE(v_tourney.is_paid, FALSE) AND (COALESCE(v_tourney.entry_fee_paise, 0) > 0);
  IF v_is_paid THEN
    IF COALESCE((v_global ->> 'emergency_transaction_freeze')::boolean, FALSE) THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'code', 'EMERGENCY_FREEZE',
        'message', 'Wallet payments are temporarily frozen platform-wide.'
      );
    END IF;
    IF COALESCE((v_global ->> 'wallet_maintenance_mode')::boolean, FALSE) THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'code', 'MAINTENANCE_MODE',
        'message', 'Wallet maintenance mode is currently active.'
      );
    END IF;
    IF COALESCE((v_global ->> 'tournament_payments_suspended')::boolean, FALSE) THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'code', 'TOURNAMENT_PAYMENTS_SUSPENDED',
        'message', 'Paid tournament registrations are temporarily suspended.'
      );
    END IF;
  END IF;

  -- Step 10: Validate private tournament access code
  IF COALESCE(v_tourney.is_private, FALSE) IS TRUE THEN
    IF p_access_code IS NULL OR pg_catalog.btrim(p_access_code) = '' THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'code', 'ACCESS_CODE_REQUIRED',
        'message', 'This is a private tournament. A valid access code is required.'
      );
    END IF;

    IF v_tourney.access_code_hash IS NULL OR pg_catalog.btrim(v_tourney.access_code_hash) = '' THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'code', 'ACCESS_CODE_NOT_CONFIGURED',
        'message', 'Private tournament access is currently unavailable.'
      );
    END IF;

    IF NOT (
      v_tourney.access_code_hash = pg_catalog.btrim(p_access_code)
      OR (
        (v_tourney.access_code_hash LIKE '$2%' OR v_tourney.access_code_hash LIKE '$2a$%' OR v_tourney.access_code_hash LIKE '$2b$%')
        AND extensions.crypt(pg_catalog.btrim(p_access_code), v_tourney.access_code_hash) = v_tourney.access_code_hash
      )
    ) THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'code', 'INVALID_ACCESS_CODE',
        'message', 'Invalid tournament access code.'
      );
    END IF;
  END IF;

  -- Step 11: Check duplicate registration BEFORE capacity/wallet mutation (idempotent against retries/double-clicks)
  IF EXISTS (
    SELECT 1
    FROM public.participants
    WHERE tournament_id = p_tournament_id
      AND user_id = p_user_id
  ) THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'code', 'ALREADY_REGISTERED',
      'message', 'You are already registered for this tournament.'
    );
  END IF;

  -- Step 12: Check participant capacity under lock
  SELECT COUNT(*)
  INTO v_participant_count
  FROM public.participants
  WHERE tournament_id = p_tournament_id;

  IF v_participant_count >= COALESCE(v_tourney.max_participants, 32) THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'code', 'CAPACITY_FULL',
      'message', 'Tournament capacity is full. No more slots available.'
    );
  END IF;

  -- Step 13: Check username collision
  IF EXISTS (
    SELECT 1
    FROM public.participants
    WHERE tournament_id = p_tournament_id
      AND pg_catalog.lower(pg_catalog.btrim(username)) = pg_catalog.lower(pg_catalog.btrim(v_player_name))
  ) THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'code', 'USERNAME_COLLISION',
      'message', 'This eFootball ID is already registered in this tournament.'
    );
  END IF;

  -- Step 14: Wallet-only balance validation & atomic deduction for paid tournaments
  IF v_is_paid THEN
    SELECT *
    INTO v_wallet
    FROM public.player_wallets
    WHERE user_id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
      INSERT INTO public.player_wallets (
        user_id,
        available_balance_paise,
        locked_balance_paise,
        total_deposited_paise,
        total_spent_paise,
        status
      ) VALUES (
        p_user_id,
        0,
        0,
        0,
        0,
        'active'
      )
      RETURNING * INTO v_wallet;
    END IF;

    IF v_wallet.status != 'active' THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'code', 'WALLET_RESTRICTED',
        'message', pg_catalog.format('Your wallet is %s. Please contact support.', v_wallet.status)
      );
    END IF;

    IF v_wallet.available_balance_paise < v_tourney.entry_fee_paise THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'code', 'INSUFFICIENT_WALLET_BALANCE',
        'available_balance_paise', v_wallet.available_balance_paise,
        'available_balance_inr', pg_catalog.round(v_wallet.available_balance_paise::numeric / 100, 2),
        'entry_fee_paise', v_tourney.entry_fee_paise,
        'entry_fee_inr', pg_catalog.round(v_tourney.entry_fee_paise::numeric / 100, 2),
        'shortfall_paise', v_tourney.entry_fee_paise - v_wallet.available_balance_paise,
        'shortfall_inr', pg_catalog.round((v_tourney.entry_fee_paise - v_wallet.available_balance_paise)::numeric / 100, 2),
        'message', 'Insufficient wallet balance. Please add funds.'
      );
    END IF;

    v_balance_before := v_wallet.available_balance_paise;
    v_balance_after := v_balance_before - v_tourney.entry_fee_paise;
    IF v_balance_after < 0 THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'code', 'INSUFFICIENT_WALLET_BALANCE',
        'message', 'Insufficient wallet balance. Please add funds.'
      );
    END IF;

    -- Unique idempotency key per entry cycle (duplicate/concurrent attempts blocked above via advisory lock + participants check)
    v_idempotency_key := 'tourney-wallet-entry-' || p_tournament_id::text || '-' || p_user_id::text || '-' || gen_random_uuid()::text;
    v_entry_tx_ref := 'TXN-TRN-ENTRY-' || pg_catalog.to_char(NOW(), 'YYYYMMDD') || '-' || pg_catalog.upper(pg_catalog.substr(gen_random_uuid()::text, 1, 8));

    UPDATE public.player_wallets
    SET available_balance_paise = v_balance_after,
        total_spent_paise = total_spent_paise + v_tourney.entry_fee_paise,
        version = version + 1,
        updated_at = NOW()
    WHERE id = v_wallet.id
      AND available_balance_paise >= v_tourney.entry_fee_paise;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Wallet balance changed concurrently; rolling back registration';
    END IF;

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
      tournament_id,
      description,
      idempotency_key,
      balance_after_paise,
      created_at
    ) VALUES (
      v_entry_tx_ref,
      v_wallet.id,
      p_user_id,
      'TOURNAMENT_ENTRY_FEE',
      v_tourney.entry_fee_paise,
      pg_catalog.round(v_tourney.entry_fee_paise::numeric / 100, 2),
      'completed',
      'tournament_entry',
      p_tournament_id::text,
      p_tournament_id,
      'Tournament Entry Fee: ' || v_tourney.name,
      v_idempotency_key,
      v_balance_after,
      NOW()
    )
    RETURNING id INTO v_entry_tx_id;

    INSERT INTO public.financial_audit_logs (
      actor_id,
      action,
      target_type,
      target_id,
      previous_state,
      new_state,
      metadata
    ) VALUES (
      COALESCE(v_caller_id, p_user_id),
      'TOURNAMENT_ENTRY_FEE',
      'wallet_transaction',
      v_entry_tx_id::text,
      jsonb_build_object('available_balance_paise', v_balance_before),
      jsonb_build_object('available_balance_paise', v_balance_after, 'entry_fee_paise', v_tourney.entry_fee_paise),
      jsonb_build_object('tournament_id', p_tournament_id, 'user_id', p_user_id)
    );
  END IF;

  -- Step 15: Enroll into public.participants (any failure here rolls back wallet deduction atomically)
  INSERT INTO public.participants (
    tournament_id,
    user_id,
    username,
    real_name,
    contact_info,
    status,
    terms_accepted,
    terms_accepted_at,
    rules_version,
    created_at,
    updated_at
  ) VALUES (
    p_tournament_id,
    p_user_id,
    v_player_name,
    v_player_name,
    NULLIF(pg_catalog.btrim(v_profile.whatsapp_number), ''),
    'active',
    TRUE,
    NOW(),
    '1.0',
    NOW(),
    NOW()
  )
  RETURNING id INTO v_participant_id;

  -- Step 16: Clear any stale legacy pending/active registration rows so partial unique indexes never conflict,
  -- then update the newest row or insert a confirmed wallet/free registration record.
  UPDATE public.tournament_registrations
  SET status = 'cancelled',
      notes = COALESCE(NULLIF(notes, ''), 'Superseded by instant wallet registration'),
      updated_at = NOW()
  WHERE tournament_id = p_tournament_id
    AND user_id = p_user_id
    AND status IN ('pending_payment', 'payment_submitted', 'under_verification', 'approved', 'confirmed');

  SELECT id
  INTO v_registration_id
  FROM public.tournament_registrations
  WHERE tournament_id = p_tournament_id
    AND user_id = p_user_id
  ORDER BY created_at DESC
  LIMIT 1;

  IF v_registration_id IS NOT NULL THEN
    UPDATE public.tournament_registrations
    SET participant_id = v_participant_id,
        status = 'confirmed',
        amount_paise = COALESCE(v_tourney.entry_fee_paise, 0),
        currency = COALESCE(v_tourney.currency, 'INR'),
        payment_method = CASE WHEN v_is_paid THEN 'wallet' ELSE 'free' END,
        terms_accepted = TRUE,
        terms_accepted_at = NOW(),
        confirmed_at = NOW(),
        updated_at = NOW()
    WHERE id = v_registration_id;
  ELSE
    INSERT INTO public.tournament_registrations (
      tournament_id,
      user_id,
      participant_id,
      status,
      amount_paise,
      currency,
      payment_method,
      terms_accepted,
      terms_accepted_at,
      confirmed_at,
      rules_version,
      created_at,
      updated_at
    ) VALUES (
      p_tournament_id,
      p_user_id,
      v_participant_id,
      'confirmed',
      COALESCE(v_tourney.entry_fee_paise, 0),
      COALESCE(v_tourney.currency, 'INR'),
      CASE WHEN v_is_paid THEN 'wallet' ELSE 'free' END,
      TRUE,
      NOW(),
      NOW(),
      '1.0',
      NOW(),
      NOW()
    )
    RETURNING id INTO v_registration_id;
  END IF;

  -- Step 17: Update tournament confirmed slots counter
  UPDATE public.tournaments
  SET confirmed_slots_count = v_participant_count + 1,
      updated_at = NOW()
  WHERE id = p_tournament_id;

  RETURN jsonb_build_object(
    'success', TRUE,
    'is_paid', v_is_paid,
    'payment_method', CASE WHEN v_is_paid THEN 'wallet' ELSE 'free' END,
    'participant_id', v_participant_id,
    'registration_id', v_registration_id,
    'amount_paise', COALESCE(v_tourney.entry_fee_paise, 0),
    'entry_fee_inr', pg_catalog.round(COALESCE(v_tourney.entry_fee_paise, 0)::numeric / 100, 2),
    'balance_after_paise', CASE WHEN v_is_paid THEN v_balance_after ELSE NULL END,
    'balance_after_inr', CASE WHEN v_is_paid THEN pg_catalog.round(v_balance_after::numeric / 100, 2) ELSE NULL END,
    'message', CASE
      WHEN v_is_paid THEN 'Registration successful! Your wallet has been charged.'
      ELSE 'Registration confirmed! Welcome to the tournament.'
    END
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.register_tournament_with_wallet(UUID, UUID, BOOLEAN, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.register_tournament_with_wallet(UUID, UUID, BOOLEAN, TEXT) TO authenticated, service_role;

-- Update cancellation refund RPC so multi-cycle withdraw -> re-join -> withdraw always refunds safely
-- without colliding on legacy per-user-tournament refund keys.
CREATE OR REPLACE FUNCTION public.cancel_tournament_registration_with_wallet_refund(
  p_tournament_id UUID,
  p_user_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_caller_id UUID;
  v_is_service_role BOOLEAN := FALSE;
  v_is_tournament_admin BOOLEAN := FALSE;
  v_tourney RECORD;
  v_participant RECORD;
  v_entry_tx RECORD;
  v_wallet RECORD;
  v_refund_amount_paise BIGINT := 0;
  v_refund_tx_ref TEXT;
  v_refund_tx_id UUID;
  v_refund_idempotency_key TEXT;
  v_legacy_refund_key TEXT;
  v_balance_before BIGINT := 0;
  v_balance_after BIGINT := 0;
  v_was_refunded BOOLEAN := FALSE;
BEGIN
  v_caller_id := auth.uid();
  v_is_service_role := (
    COALESCE(auth.role(), '') = 'service_role'
    OR current_user = 'postgres'
    OR COALESCE(auth.jwt() ->> 'role', '') = 'service_role'
  );
  v_is_tournament_admin := public.is_tournament_admin();

  IF NOT v_is_service_role THEN
    IF v_caller_id IS NULL THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Authentication required.');
    END IF;
    IF v_caller_id != p_user_id AND NOT v_is_tournament_admin THEN
      RETURN jsonb_build_object('success', FALSE, 'message', 'Unauthorized to cancel this registration.');
    END IF;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('tourney-reg:' || p_tournament_id::text || ':' || p_user_id::text)
  );

  SELECT id, name, status, confirmed_slots_count
  INTO v_tourney
  FROM public.tournaments
  WHERE id = p_tournament_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'Tournament not found.');
  END IF;

  IF v_tourney.status != 'registration' THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'message', 'Registration cannot be cancelled once the tournament has begun or closed.'
    );
  END IF;

  SELECT id
  INTO v_participant
  FROM public.participants
  WHERE tournament_id = p_tournament_id
    AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', FALSE, 'message', 'No active participant record found.');
  END IF;

  SELECT *
  INTO v_entry_tx
  FROM public.wallet_transactions
  WHERE user_id = p_user_id
    AND tournament_id = p_tournament_id
    AND transaction_type = 'TOURNAMENT_ENTRY_FEE'
    AND status = 'completed'
  ORDER BY created_at DESC
  LIMIT 1;

  IF FOUND AND v_entry_tx.amount_paise > 0 THEN
    v_refund_amount_paise := v_entry_tx.amount_paise;
    v_refund_idempotency_key := 'tourney-wallet-refund-' || v_entry_tx.id::text;
    v_legacy_refund_key := 'tourney-wallet-refund-' || p_tournament_id::text || '-' || p_user_id::text;

    IF NOT EXISTS (
      SELECT 1
      FROM public.wallet_transactions wt
      WHERE wt.idempotency_key = v_refund_idempotency_key
         OR (
           wt.idempotency_key = v_legacy_refund_key
           AND wt.created_at >= v_entry_tx.created_at
         )
    ) THEN
      SELECT *
      INTO v_wallet
      FROM public.player_wallets
      WHERE user_id = p_user_id
      FOR UPDATE;

      IF FOUND THEN
        v_balance_before := v_wallet.available_balance_paise;
        v_balance_after := v_balance_before + v_refund_amount_paise;
        v_refund_tx_ref := 'TXN-TRN-REF-' || pg_catalog.to_char(NOW(), 'YYYYMMDD') || '-' || pg_catalog.upper(pg_catalog.substr(gen_random_uuid()::text, 1, 8));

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
          tournament_id,
          description,
          idempotency_key,
          balance_after_paise,
          created_at
        ) VALUES (
          v_refund_tx_ref,
          v_wallet.id,
          p_user_id,
          'TOURNAMENT_ENTRY_REFUND',
          v_refund_amount_paise,
          pg_catalog.round(v_refund_amount_paise::numeric / 100, 2),
          'completed',
          'tournament_entry',
          p_tournament_id::text,
          p_tournament_id,
          'Refund for Tournament Entry: ' || v_tourney.name,
          v_refund_idempotency_key,
          v_balance_after,
          NOW()
        )
        ON CONFLICT (idempotency_key) DO NOTHING
        RETURNING id INTO v_refund_tx_id;

        IF v_refund_tx_id IS NOT NULL THEN
          UPDATE public.player_wallets
          SET available_balance_paise = v_balance_after,
              total_spent_paise = GREATEST(0, total_spent_paise - v_refund_amount_paise),
              version = version + 1,
              updated_at = NOW()
          WHERE id = v_wallet.id;

          INSERT INTO public.financial_audit_logs (
            actor_id,
            action,
            target_type,
            target_id,
            previous_state,
            new_state,
            metadata
          ) VALUES (
            COALESCE(v_caller_id, p_user_id),
            'TOURNAMENT_ENTRY_REFUND',
            'wallet_transaction',
            v_refund_tx_id::text,
            jsonb_build_object('available_balance_paise', v_balance_before),
            jsonb_build_object('available_balance_paise', v_balance_after, 'refund_amount_paise', v_refund_amount_paise),
            jsonb_build_object('tournament_id', p_tournament_id, 'entry_tx_id', v_entry_tx.id)
          );

          v_was_refunded := TRUE;
        END IF;
      END IF;
    END IF;
  END IF;

  DELETE FROM public.participants
  WHERE tournament_id = p_tournament_id
    AND user_id = p_user_id;

  UPDATE public.tournament_registrations
  SET status = 'cancelled',
      updated_at = NOW()
  WHERE tournament_id = p_tournament_id
    AND user_id = p_user_id;

  UPDATE public.tournaments
  SET confirmed_slots_count = GREATEST(0, (SELECT COUNT(*) FROM public.participants WHERE tournament_id = p_tournament_id)),
      updated_at = NOW()
  WHERE id = p_tournament_id;

  RETURN jsonb_build_object(
    'success', TRUE,
    'refunded', v_was_refunded,
    'refund_amount_paise', v_refund_amount_paise,
    'refund_amount_inr', pg_catalog.round(v_refund_amount_paise::numeric / 100, 2),
    'balance_after_paise', CASE WHEN v_was_refunded THEN v_balance_after ELSE NULL END,
    'balance_after_inr', CASE WHEN v_was_refunded THEN pg_catalog.round(v_balance_after::numeric / 100, 2) ELSE NULL END,
    'message', CASE
      WHEN v_was_refunded THEN pg_catalog.format('Registration cancelled and ₹%s refunded to your wallet.', pg_catalog.round(v_refund_amount_paise::numeric / 100, 2)::text)
      ELSE 'Registration successfully withdrawn.'
    END
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.cancel_tournament_registration_with_wallet_refund(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_tournament_registration_with_wallet_refund(UUID, UUID) TO authenticated, service_role;
