-- ==============================================================================
-- Migration: 20261217223500_harden_payout_rejected_direct_to_wallet.sql
-- Purpose: Ensure rejecting or failing any payout in admin_finalize_payout_status:
--   1. Atomically & idempotently credits available_balance_paise directly
--      (unlocking locked_balance_paise only for wallet redemptions, never touching
--       unrelated locked funds when rejecting direct tournament prize payouts).
--   2. Records canonical PAYOUT_REVERSAL wallet ledger entry with balance_after_paise,
--      created_by, and structured metadata before mutating wallet balance.
--   3. Blocks duplicate refunds and post-terminal transitions (PAID/REJECTED/FAILED).
--   4. Syncs approval_status, payment_status, rejected_by, rejected_at, support_tickets,
--      financial_audit_logs, admin_audit_logs, and player_notifications.
--   5. Restricts EXECUTE strictly to service_role (never PUBLIC, anon, authenticated).
-- ==============================================================================

DROP FUNCTION IF EXISTS public.admin_finalize_payout_status(uuid, text, text, text, text, text);

CREATE OR REPLACE FUNCTION public.admin_finalize_payout_status(
  p_payout_id uuid,
  p_new_status text,
  p_utr_reference text DEFAULT NULL::text,
  p_failure_reason text DEFAULT NULL::text,
  p_receipt_url text DEFAULT NULL::text,
  p_admin_notes text DEFAULT NULL::text,
  p_admin_id uuid DEFAULT NULL::uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_is_service_role BOOLEAN := (
    COALESCE(auth.role(), '') = 'service_role'
    OR current_user = 'postgres'
    OR COALESCE(auth.jwt() ->> 'role', '') = 'service_role'
  );
  v_admin_id UUID;
  v_admin_role TEXT;
  v_payout RECORD;
  v_wallet RECORD;
  v_amount_paise BIGINT;
  v_amount_inr NUMERIC;
  v_player_id UUID;
  v_ticket_id UUID;
  v_date_str TEXT;
  v_tx_ref TEXT;
  v_tx_id UUID;
  v_now TIMESTAMPTZ := clock_timestamp();
  v_deduct_locked BIGINT := 0;
  v_balance_before BIGINT := 0;
  v_balance_after BIGINT := 0;
  v_tournament_name TEXT := 'Tournament';
  v_clean_utr TEXT := pg_catalog.btrim(COALESCE(p_utr_reference, ''));
  v_clean_reason TEXT := pg_catalog.btrim(COALESCE(p_failure_reason, ''));
  v_clean_notes TEXT := pg_catalog.btrim(COALESCE(p_admin_notes, ''));
BEGIN
  -- 1. Enforce trusted caller & financial admin role
  IF v_is_service_role THEN
    IF p_admin_id IS NOT NULL THEN
      v_admin_id := p_admin_id;
    ELSE
      SELECT id INTO v_admin_id
      FROM public.admin_users
      WHERE is_active = true
        AND role IN ('super_admin', 'finance_admin')
      ORDER BY created_at ASC
      LIMIT 1;
    END IF;
  ELSE
    v_admin_id := auth.uid();
    IF v_admin_id IS NULL THEN
      RAISE EXCEPTION 'Unauthorized: Sign in required';
    END IF;
  END IF;

  SELECT role INTO v_admin_role
  FROM public.admin_users
  WHERE id = v_admin_id
    AND is_active = true
    AND role IN ('super_admin', 'finance_admin');

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Unauthorized: Active Finance Admin or Super Admin privileges required';
  END IF;

  -- 2. Validate requested target status
  IF p_new_status NOT IN ('PAID', 'REJECTED', 'FAILED', 'PROCESSING', 'APPROVED') THEN
    RAISE EXCEPTION 'Invalid payout status: %', p_new_status;
  END IF;

  -- 3. Lock Payout Row
  SELECT * INTO v_payout
  FROM public.payout_transactions
  WHERE id = p_payout_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payout transaction % not found', p_payout_id;
  END IF;

  -- 4. Guard terminal transitions to prevent double payout or double wallet refund
  IF v_payout.payout_status IN ('PAID', 'REJECTED', 'FAILED') THEN
    IF v_payout.payout_status = p_new_status THEN
      RETURN jsonb_build_object(
        'success', true,
        'idempotent', true,
        'message', 'Payout is already in requested state.',
        'payout_id', p_payout_id,
        'new_status', v_payout.payout_status
      );
    END IF;
    RAISE EXCEPTION 'Cannot transition payout from terminal status % to %.', v_payout.payout_status, p_new_status;
  END IF;

  v_player_id := v_payout.player_id;
  v_amount_paise := v_payout.amount_paise;
  v_amount_inr := v_payout.amount_inr;
  v_ticket_id := v_payout.ticket_id;

  IF v_payout.prize_distribution_id IS NOT NULL THEN
    SELECT t.name INTO v_tournament_name
    FROM public.prize_distributions pd
    JOIN public.tournaments t ON t.id = pd.tournament_id
    WHERE pd.id = v_payout.prize_distribution_id;
    v_tournament_name := COALESCE(v_tournament_name, 'Tournament Prize');
  ELSE
    v_tournament_name := 'Wallet Redemption';
  END IF;

  -- 5. Lock Player Wallet (create if missing for direct prize payout rejections)
  SELECT * INTO v_wallet
  FROM public.player_wallets
  WHERE user_id = v_player_id
  FOR UPDATE;

  IF NOT FOUND THEN
    INSERT INTO public.player_wallets (user_id, available_balance_paise)
    VALUES (v_player_id, 0)
    RETURNING * INTO v_wallet;
  END IF;

  v_date_str := pg_catalog.to_char(v_now, 'YYYYMMDD');
  v_balance_before := v_wallet.available_balance_paise;

  -- Only wallet redemptions (prize_distribution_id IS NULL) hold locked_balance_paise
  IF v_payout.prize_distribution_id IS NULL THEN
    v_deduct_locked := LEAST(v_wallet.locked_balance_paise, v_amount_paise);
  ELSE
    v_deduct_locked := 0;
  END IF;

  -- 6. Execute State Transition
  IF p_new_status = 'PAID' THEN
    IF pg_catalog.char_length(v_clean_utr) < 4 THEN
      RAISE EXCEPTION 'A valid UTR / Payment Reference (minimum 4 characters) is required to mark payout as PAID.';
    END IF;

    v_tx_ref := 'TX-PAY-' || v_date_str || '-' || pg_catalog.upper(pg_catalog.substr(v_payout.id::text, 1, 8));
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
      metadata,
      created_at
    ) VALUES (
      v_tx_ref,
      v_wallet.id,
      v_player_id,
      'PAYOUT_COMPLETED',
      v_amount_paise,
      v_amount_inr,
      'completed',
      'payout',
      p_payout_id::text,
      'Payout Disbursed (' || v_payout.payout_reference || ') - UTR: ' || v_clean_utr,
      'payout-paid-' || p_payout_id::text,
      v_balance_before,
      v_admin_id,
      jsonb_build_object(
        'payout_id', p_payout_id,
        'payout_reference', v_payout.payout_reference,
        'utr_reference', v_clean_utr,
        'admin_id', v_admin_id
      ),
      v_now
    )
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id INTO v_tx_id;

    IF v_tx_id IS NOT NULL AND v_deduct_locked > 0 THEN
      UPDATE public.player_wallets
      SET locked_balance_paise = GREATEST(0, locked_balance_paise - v_deduct_locked),
          version = version + 1,
          updated_at = v_now
      WHERE id = v_wallet.id;
    END IF;

    UPDATE public.payout_transactions
    SET payout_status = 'PAID',
        approval_status = 'APPROVED',
        payment_status = 'PAID',
        approved_by = COALESCE(approved_by, v_admin_id),
        approved_at = COALESCE(approved_at, v_now),
        processed_by = v_admin_id,
        paid_at = v_now,
        utr_reference = COALESCE(NULLIF(v_clean_utr, ''), utr_reference),
        receipt_url = COALESCE(NULLIF(pg_catalog.btrim(COALESCE(p_receipt_url, '')), ''), receipt_url),
        admin_notes = COALESCE(NULLIF(v_clean_notes, ''), admin_notes),
        updated_at = v_now
    WHERE id = p_payout_id;

    UPDATE public.support_tickets
    SET status = 'resolved',
        resolution_notes = 'Payout disbursed successfully. UTR: ' || v_clean_utr,
        resolved_by = v_admin_id,
        resolved_at = v_now,
        updated_at = v_now
    WHERE (id = v_ticket_id OR payout_transaction_id = p_payout_id)
      AND status <> 'resolved';

    INSERT INTO public.player_notifications (
      user_id, title, message, type, action_url, created_at
    ) VALUES (
      v_player_id,
      'Prize Payout Completed! 💸',
      'Your payout of ₹' || v_amount_inr::text || ' (' || v_tournament_name || ') has been successfully transferred (UTR: ' || v_clean_utr || ').',
      'financial',
      '/dashboard/wallet',
      v_now
    );

  ELSIF p_new_status IN ('REJECTED', 'FAILED') THEN
    IF pg_catalog.char_length(v_clean_reason) < 3 THEN
      RAISE EXCEPTION 'A mandatory explanation reason (minimum 3 characters) is required when rejecting or failing a payout.';
    END IF;

    v_balance_after := v_balance_before + v_amount_paise;
    v_tx_ref := 'TX-PO-REV-' || v_date_str || '-' || pg_catalog.upper(pg_catalog.substr(v_payout.id::text, 1, 8));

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
      metadata,
      created_at
    ) VALUES (
      v_tx_ref,
      v_wallet.id,
      v_player_id,
      'PAYOUT_REVERSAL',
      v_amount_paise,
      v_amount_inr,
      'completed',
      'payout',
      p_payout_id::text,
      CASE
        WHEN p_new_status = 'REJECTED'
          THEN 'Payout Rejected (' || v_payout.payout_reference || '): ' || v_clean_reason
        ELSE 'Payout Failed (' || v_payout.payout_reference || '): ' || v_clean_reason
      END,
      'payout-refund-' || p_payout_id::text,
      v_balance_after,
      v_admin_id,
      jsonb_build_object(
        'payout_id', p_payout_id,
        'payout_reference', v_payout.payout_reference,
        'status', p_new_status,
        'reason', v_clean_reason,
        'admin_id', v_admin_id,
        'source', CASE WHEN v_payout.prize_distribution_id IS NULL THEN 'wallet_redemption' ELSE 'prize_payout' END
      ),
      v_now
    )
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id INTO v_tx_id;

    -- Credit available wallet balance atomically only when ledger entry is newly inserted
    IF v_tx_id IS NOT NULL THEN
      UPDATE public.player_wallets
      SET locked_balance_paise = GREATEST(0, locked_balance_paise - v_deduct_locked),
          available_balance_paise = v_balance_after,
          version = version + 1,
          updated_at = v_now
      WHERE id = v_wallet.id;
    END IF;

    UPDATE public.payout_transactions
    SET payout_status = p_new_status,
        approval_status = 'REJECTED',
        payment_status = CASE WHEN p_new_status = 'FAILED' THEN 'FAILED' ELSE 'UNPAID' END,
        failure_reason = v_clean_reason,
        rejected_by = v_admin_id,
        rejected_at = v_now,
        processed_by = v_admin_id,
        admin_notes = COALESCE(NULLIF(v_clean_notes, ''), admin_notes),
        updated_at = v_now
    WHERE id = p_payout_id;

    UPDATE public.support_tickets
    SET status = 'rejected',
        rejection_reason = v_clean_reason,
        resolved_by = v_admin_id,
        resolved_at = v_now,
        updated_at = v_now
    WHERE (id = v_ticket_id OR payout_transaction_id = p_payout_id)
      AND status <> 'rejected';

    INSERT INTO public.player_notifications (
      user_id, title, message, type, action_url, created_at
    ) VALUES (
      v_player_id,
      CASE
        WHEN p_new_status = 'REJECTED' THEN 'Payout Rejected — Returned to Wallet'
        ELSE 'Payout Failed — Returned to Wallet'
      END,
      pg_catalog.format(
        'Your payout (%s) of ₹%s could not be completed. Reason: %s. ₹%s has been returned directly to your available wallet balance.',
        v_payout.payout_reference,
        v_amount_inr::text,
        v_clean_reason,
        v_amount_inr::text
      ),
      'financial',
      '/dashboard/wallet',
      v_now
    );

  ELSIF p_new_status = 'PROCESSING' THEN
    UPDATE public.payout_transactions
    SET payout_status = 'PROCESSING',
        approval_status = 'APPROVED',
        payment_status = 'PROCESSING',
        approved_by = COALESCE(approved_by, v_admin_id),
        approved_at = COALESCE(approved_at, v_now),
        processed_by = v_admin_id,
        admin_notes = COALESCE(NULLIF(v_clean_notes, ''), admin_notes),
        updated_at = v_now
    WHERE id = p_payout_id;

    INSERT INTO public.player_notifications (
      user_id, title, message, type, action_url, created_at
    ) VALUES (
      v_player_id,
      'Payout Processing Initiated',
      'Your payout of ₹' || v_amount_inr::text || ' is currently being disbursed by our finance team.',
      'financial',
      '/dashboard/wallet',
      v_now
    );

  ELSIF p_new_status = 'APPROVED' THEN
    UPDATE public.payout_transactions
    SET payout_status = 'APPROVED',
        approval_status = 'APPROVED',
        payment_status = 'UNPAID',
        approved_by = COALESCE(approved_by, v_admin_id),
        approved_at = COALESCE(approved_at, v_now),
        processed_by = v_admin_id,
        admin_notes = COALESCE(NULLIF(v_clean_notes, ''), admin_notes),
        updated_at = v_now
    WHERE id = p_payout_id;
  END IF;

  -- 7. Record immutable audit logs
  INSERT INTO public.financial_audit_logs (
    actor_id, action, target_type, target_id, previous_state, new_state, metadata, created_at
  ) VALUES (
    v_admin_id,
    'UPDATE_PAYOUT_STATUS_' || p_new_status,
    'payout_transactions',
    p_payout_id::text,
    jsonb_build_object('status', v_payout.payout_status, 'available_balance_paise', v_balance_before),
    jsonb_build_object(
      'status', p_new_status,
      'utr', NULLIF(v_clean_utr, ''),
      'available_balance_paise', CASE WHEN p_new_status IN ('REJECTED', 'FAILED') AND v_tx_id IS NOT NULL THEN v_balance_after ELSE v_balance_before END
    ),
    jsonb_build_object(
      'payout_reference', v_payout.payout_reference,
      'utr_reference', NULLIF(v_clean_utr, ''),
      'failure_reason', NULLIF(v_clean_reason, ''),
      'admin_notes', NULLIF(v_clean_notes, '')
    ),
    v_now
  );

  INSERT INTO public.admin_audit_logs (
    admin_id, target_user_id, action, entity_type, details, previous_values, new_values, reason, status, created_at
  ) VALUES (
    v_admin_id,
    v_player_id,
    'PAYOUT_' || p_new_status,
    'payout_transactions',
    jsonb_build_object('payout_id', p_payout_id, 'payout_reference', v_payout.payout_reference, 'amount_paise', v_amount_paise, 'admin_role', v_admin_role),
    jsonb_build_object('payout_status', v_payout.payout_status),
    jsonb_build_object('payout_status', p_new_status),
    COALESCE(NULLIF(v_clean_reason, ''), NULLIF(v_clean_notes, ''), 'Payout updated to ' || p_new_status),
    'success',
    v_now
  );

  RETURN jsonb_build_object(
    'success', true,
    'message', 'Payout status successfully updated to ' || p_new_status,
    'payout_id', p_payout_id,
    'new_status', p_new_status,
    'returned_to_wallet_paise', CASE WHEN p_new_status IN ('REJECTED', 'FAILED') THEN v_amount_paise ELSE 0 END
  );
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.admin_finalize_payout_status(uuid, text, text, text, text, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_finalize_payout_status(uuid, text, text, text, text, text, uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
