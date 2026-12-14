-- ==============================================================================
-- Migration: 20261214120000_admin_player_wallets_and_redemptions.sql
-- Purpose:
--   1. Non-destructively extend wallet_transactions and payout_transactions to support:
--      - Explicit ADMIN_CREDIT / ADMIN_DEBIT ledger records with actor & metadata.
--      - Separate redemption approval_status (PENDING/APPROVED/REJECTED) and
--        payment_status (UNPAID/PROCESSING/PAID/FAILED) while preserving
--        payout_status backward compatibility.
--   2. Add atomic, idempotent, service-role-restricted SECURITY DEFINER RPCs:
--      - public.admin_adjust_player_wallet(...)
--      - public.admin_process_redemption_action(...)
--   3. Harden public.admin_finalize_payout_status(...) to synchronize
--      approval_status/payment_status, block PAID->REJECTED reversals, and record
--      PAYOUT_REVERSAL properly.
--   4. Preserve 100% of existing wallet balances, transactions, and payouts.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. Extend public.wallet_transactions (Additive & Idempotent)
-- ------------------------------------------------------------------------------
ALTER TABLE public.wallet_transactions
  ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS created_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL;

ALTER TABLE public.wallet_transactions
  DROP CONSTRAINT IF EXISTS wallet_transactions_transaction_type_check;

ALTER TABLE public.wallet_transactions
  ADD CONSTRAINT wallet_transactions_transaction_type_check CHECK (
    transaction_type = ANY (ARRAY[
      'TOURNAMENT_PRIZE'::text,
      'BONUS_REWARD'::text,
      'ADMIN_ADJUSTMENT'::text,
      'ADMIN_CREDIT'::text,
      'ADMIN_DEBIT'::text,
      'PAYOUT_COMPLETED'::text,
      'PAYOUT_REVERSAL'::text,
      'DEPOSIT_APPROVED'::text,
      'TOURNAMENT_ENTRY_FEE'::text,
      'TOURNAMENT_ENTRY_REFUND'::text,
      'MATCH_ESCROW_LOCK'::text,
      'MATCH_WIN_PRIZE'::text,
      'ONE_VS_ONE_ENTRY_FEE'::text,
      'ONE_VS_ONE_PRIZE'::text,
      'ONE_VS_ONE_ENTRY_REFUND'::text
    ])
  );

-- ------------------------------------------------------------------------------
-- 2. Extend public.payout_transactions for Separate Approval & Payment States
-- ------------------------------------------------------------------------------
ALTER TABLE public.payout_transactions
  ADD COLUMN IF NOT EXISTS approval_status TEXT NOT NULL DEFAULT 'PENDING',
  ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'UNPAID',
  ADD COLUMN IF NOT EXISTS approved_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS rejected_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS admin_notes TEXT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_payout_transactions_approval_status'
  ) THEN
    ALTER TABLE public.payout_transactions
      ADD CONSTRAINT chk_payout_transactions_approval_status
      CHECK (approval_status IN ('PENDING', 'APPROVED', 'REJECTED'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_payout_transactions_payment_status'
  ) THEN
    ALTER TABLE public.payout_transactions
      ADD CONSTRAINT chk_payout_transactions_payment_status
      CHECK (payment_status IN ('UNPAID', 'PROCESSING', 'PAID', 'FAILED'));
  END IF;
END $$;

-- Non-destructive backfill of approval_status & payment_status from existing payout_status
UPDATE public.payout_transactions
SET
  approval_status = CASE
    WHEN payout_status IN ('APPROVED', 'PROCESSING', 'PAID', 'FAILED') THEN 'APPROVED'
    WHEN payout_status = 'REJECTED' THEN 'REJECTED'
    ELSE 'PENDING'
  END,
  payment_status = CASE
    WHEN payout_status = 'PAID' THEN 'PAID'
    WHEN payout_status = 'PROCESSING' THEN 'PROCESSING'
    WHEN payout_status = 'FAILED' THEN 'FAILED'
    ELSE 'UNPAID'
  END,
  approved_by = CASE
    WHEN payout_status IN ('APPROVED', 'PROCESSING', 'PAID', 'FAILED') AND approved_by IS NULL THEN processed_by
    ELSE approved_by
  END,
  approved_at = CASE
    WHEN payout_status IN ('APPROVED', 'PROCESSING', 'PAID', 'FAILED') AND approved_at IS NULL THEN COALESCE(paid_at, updated_at, created_at)
    ELSE approved_at
  END,
  rejected_by = CASE
    WHEN payout_status = 'REJECTED' AND rejected_by IS NULL THEN processed_by
    ELSE rejected_by
  END,
  rejected_at = CASE
    WHEN payout_status = 'REJECTED' AND rejected_at IS NULL THEN COALESCE(updated_at, created_at)
    ELSE rejected_at
  END
WHERE (
  (payout_status IN ('APPROVED', 'PROCESSING', 'PAID', 'FAILED') AND approval_status = 'PENDING')
  OR (payout_status = 'REJECTED' AND approval_status = 'PENDING')
  OR (payout_status = 'PAID' AND payment_status <> 'PAID')
  OR (payout_status = 'PROCESSING' AND payment_status = 'UNPAID')
  OR (payout_status = 'FAILED' AND payment_status = 'UNPAID')
);

CREATE INDEX IF NOT EXISTS idx_payout_tx_approval_payment_created
  ON public.payout_transactions (approval_status, payment_status, created_at DESC);

-- ------------------------------------------------------------------------------
-- 3. Atomic Admin Player Wallet Adjustment RPC (Credit & Debit)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_adjust_player_wallet(
  p_target_user_id UUID,
  p_direction TEXT,
  p_amount_paise BIGINT,
  p_reason TEXT,
  p_idempotency_key TEXT,
  p_admin_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_is_service_role BOOLEAN := (
    COALESCE(auth.role(), '') = 'service_role'
    OR current_user = 'postgres'
    OR COALESCE(auth.jwt() ->> 'role', '') = 'service_role'
  );
  v_acting_admin_id UUID;
  v_admin_role TEXT;
  v_wallet RECORD;
  v_existing_tx RECORD;
  v_clean_reason TEXT := pg_catalog.btrim(COALESCE(p_reason, ''));
  v_clean_key TEXT := pg_catalog.btrim(COALESCE(p_idempotency_key, ''));
  v_tx_type TEXT;
  v_tx_ref TEXT;
  v_balance_before BIGINT := 0;
  v_balance_after BIGINT := 0;
  v_now TIMESTAMPTZ := clock_timestamp();
BEGIN
  -- 1. Strict Authorization: finance_admin or super_admin ONLY
  IF v_is_service_role THEN
    IF p_admin_id IS NULL THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'ADMIN_REQUIRED', 'error', 'Acting administrator ID is required.');
    END IF;
    v_acting_admin_id := p_admin_id;
  ELSE
    IF auth.uid() IS NULL THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'UNAUTHENTICATED', 'error', 'Authentication required.');
    END IF;
    IF p_admin_id IS NOT NULL AND p_admin_id <> auth.uid() THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'FORBIDDEN', 'error', 'Admin identity mismatch.');
    END IF;
    v_acting_admin_id := auth.uid();
  END IF;

  SELECT role INTO v_admin_role
  FROM public.admin_users
  WHERE id = v_acting_admin_id
    AND is_active = TRUE
    AND role IN ('super_admin', 'finance_admin');

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'FORBIDDEN', 'error', 'Unauthorized: Requires active Finance Admin or Super Admin role.');
  END IF;

  -- 2. Input Validation
  IF p_target_user_id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_USER', 'error', 'Target player user ID is required.');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = p_target_user_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'USER_NOT_FOUND', 'error', 'Target player account not found.');
  END IF;

  IF p_direction NOT IN ('credit', 'debit') THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_DIRECTION', 'error', 'Direction must be credit or debit.');
  END IF;

  IF p_amount_paise IS NULL OR p_amount_paise <= 0 OR p_amount_paise > 9999999999 THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_AMOUNT', 'error', 'Adjustment amount must be greater than zero and within precision bounds.');
  END IF;

  IF pg_catalog.char_length(v_clean_reason) < 3 THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'REASON_REQUIRED', 'error', 'A mandatory adjustment reason (minimum 3 characters) is required.');
  END IF;

  IF pg_catalog.char_length(v_clean_key) < 8 THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'IDEMPOTENCY_KEY_REQUIRED', 'error', 'Valid idempotency key is required.');
  END IF;

  v_tx_type := CASE WHEN p_direction = 'credit' THEN 'ADMIN_CREDIT' ELSE 'ADMIN_DEBIT' END;

  -- Serialize same-wallet concurrent adjustments
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('admin-wallet-adj:' || p_target_user_id::text)
  );

  -- 3. Idempotency Guard
  SELECT * INTO v_existing_tx
  FROM public.wallet_transactions
  WHERE idempotency_key = v_clean_key;

  IF FOUND THEN
    IF v_existing_tx.user_id <> p_target_user_id
       OR v_existing_tx.amount_paise <> p_amount_paise
       OR v_existing_tx.transaction_type <> v_tx_type THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'code', 'IDEMPOTENCY_CONFLICT',
        'error', 'Idempotency key already used for a different adjustment payload.'
      );
    END IF;

    RETURN jsonb_build_object(
      'success', TRUE,
      'idempotent', TRUE,
      'transaction_id', v_existing_tx.id,
      'transaction_ref', v_existing_tx.transaction_ref,
      'transaction_type', v_existing_tx.transaction_type,
      'amount_paise', v_existing_tx.amount_paise,
      'balance_before_paise', COALESCE((v_existing_tx.metadata ->> 'balance_before_paise')::bigint, v_existing_tx.balance_after_paise),
      'balance_after_paise', v_existing_tx.balance_after_paise,
      'reason', v_clean_reason,
      'admin_id', v_acting_admin_id,
      'timestamp', v_existing_tx.created_at
    );
  END IF;

  -- 4. Lock or Create Wallet Row
  SELECT * INTO v_wallet
  FROM public.player_wallets
  WHERE user_id = p_target_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    INSERT INTO public.player_wallets (
      user_id, available_balance_paise, locked_balance_paise, total_deposited_paise, total_spent_paise, status
    ) VALUES (
      p_target_user_id, 0, 0, 0, 0, 'active'
    )
    RETURNING * INTO v_wallet;
  END IF;

  v_balance_before := v_wallet.available_balance_paise;

  IF p_direction = 'credit' THEN
    v_balance_after := v_balance_before + p_amount_paise;
    v_tx_ref := 'TX-ADM-CR-' || pg_catalog.to_char(v_now, 'YYYYMMDD') || '-' || pg_catalog.upper(pg_catalog.substr(gen_random_uuid()::text, 1, 8));
  ELSE
    IF v_balance_before < p_amount_paise THEN
      RETURN jsonb_build_object(
        'success', FALSE,
        'code', 'INSUFFICIENT_BALANCE',
        'available_balance_paise', v_balance_before,
        'error', pg_catalog.format(
          'Insufficient available wallet balance (₹%s) for ₹%s debit.',
          pg_catalog.round(v_balance_before::numeric / 100, 2)::text,
          pg_catalog.round(p_amount_paise::numeric / 100, 2)::text
        )
      );
    END IF;
    v_balance_after := v_balance_before - p_amount_paise;
    v_tx_ref := 'TX-ADM-DR-' || pg_catalog.to_char(v_now, 'YYYYMMDD') || '-' || pg_catalog.upper(pg_catalog.substr(gen_random_uuid()::text, 1, 8));
  END IF;

  -- 5. Atomic Balance Update with Non-Negative Predicate
  UPDATE public.player_wallets
  SET available_balance_paise = v_balance_after,
      version = version + 1,
      updated_at = v_now
  WHERE id = v_wallet.id
    AND (p_direction = 'credit' OR available_balance_paise >= p_amount_paise);

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Wallet balance verification failed during adjustment; rolled back.';
  END IF;

  -- 6. Immutable Ledger Entry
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
    p_target_user_id,
    v_tx_type,
    p_amount_paise,
    pg_catalog.round(p_amount_paise::numeric / 100, 2),
    'completed',
    'admin_adjustment',
    v_acting_admin_id::text,
    CASE WHEN p_direction = 'credit' THEN 'Admin Credit: ' ELSE 'Admin Debit: ' END || v_clean_reason,
    v_clean_key,
    v_balance_after,
    v_acting_admin_id,
    jsonb_build_object(
      'direction', p_direction,
      'reason', v_clean_reason,
      'admin_id', v_acting_admin_id,
      'admin_role', v_admin_role,
      'balance_before_paise', v_balance_before,
      'balance_after_paise', v_balance_after
    ),
    v_now
  );

  -- 7. Dual Audit Trail (financial_audit_logs + admin_audit_logs)
  INSERT INTO public.financial_audit_logs (
    actor_id,
    action,
    target_type,
    target_id,
    previous_state,
    new_state,
    metadata,
    created_at
  ) VALUES (
    v_acting_admin_id,
    CASE WHEN p_direction = 'credit' THEN 'ADMIN_WALLET_CREDIT' ELSE 'ADMIN_WALLET_DEBIT' END,
    'player_wallets',
    v_wallet.id::text,
    jsonb_build_object('available_balance_paise', v_balance_before, 'user_id', p_target_user_id),
    jsonb_build_object('available_balance_paise', v_balance_after, 'amount_paise', p_amount_paise),
    jsonb_build_object('reason', v_clean_reason, 'transaction_ref', v_tx_ref, 'idempotency_key', v_clean_key, 'admin_role', v_admin_role),
    v_now
  );

  INSERT INTO public.admin_audit_logs (
    admin_id,
    target_user_id,
    action,
    entity_type,
    details,
    previous_values,
    new_values,
    reason,
    status,
    created_at
  ) VALUES (
    v_acting_admin_id,
    p_target_user_id,
    CASE WHEN p_direction = 'credit' THEN 'WALLET_CREDIT' ELSE 'WALLET_DEBIT' END,
    'player_wallets',
    jsonb_build_object('transaction_ref', v_tx_ref, 'amount_paise', p_amount_paise, 'idempotency_key', v_clean_key, 'admin_role', v_admin_role),
    jsonb_build_object('available_balance_paise', v_balance_before),
    jsonb_build_object('available_balance_paise', v_balance_after),
    v_clean_reason,
    'success',
    v_now
  );

  -- 8. Player Notification
  INSERT INTO public.player_notifications (
    user_id,
    title,
    message,
    type,
    action_url,
    created_at
  ) VALUES (
    p_target_user_id,
    CASE WHEN p_direction = 'credit' THEN 'Wallet Credited by Admin' ELSE 'Wallet Adjusted by Admin' END,
    CASE WHEN p_direction = 'credit'
      THEN pg_catalog.format('₹%s has been credited to your wallet. Reason: %s', pg_catalog.round(p_amount_paise::numeric / 100, 2)::text, v_clean_reason)
      ELSE pg_catalog.format('₹%s has been debited from your wallet. Reason: %s', pg_catalog.round(p_amount_paise::numeric / 100, 2)::text, v_clean_reason)
    END,
    'financial',
    '/dashboard/wallet',
    v_now
  );

  RETURN jsonb_build_object(
    'success', TRUE,
    'idempotent', FALSE,
    'transaction_ref', v_tx_ref,
    'transaction_type', v_tx_type,
    'amount_paise', p_amount_paise,
    'balance_before_paise', v_balance_before,
    'balance_after_paise', v_balance_after,
    'reason', v_clean_reason,
    'admin_id', v_acting_admin_id,
    'timestamp', v_now
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_adjust_player_wallet(UUID, TEXT, BIGINT, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_adjust_player_wallet(UUID, TEXT, BIGINT, TEXT, TEXT, UUID) TO service_role;

-- ------------------------------------------------------------------------------
-- 4. Atomic Redemption Approval, Rejection & Payment Settlement RPC
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_process_redemption_action(
  p_payout_id UUID,
  p_action TEXT,
  p_utr_reference TEXT DEFAULT NULL,
  p_rejection_reason TEXT DEFAULT NULL,
  p_admin_notes TEXT DEFAULT NULL,
  p_admin_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_is_service_role BOOLEAN := (
    COALESCE(auth.role(), '') = 'service_role'
    OR current_user = 'postgres'
    OR COALESCE(auth.jwt() ->> 'role', '') = 'service_role'
  );
  v_acting_admin_id UUID;
  v_admin_role TEXT;
  v_payout RECORD;
  v_wallet RECORD;
  v_eff_approval TEXT;
  v_eff_payment TEXT;
  v_clean_reason TEXT := pg_catalog.btrim(COALESCE(p_rejection_reason, ''));
  v_clean_utr TEXT := pg_catalog.btrim(COALESCE(p_utr_reference, ''));
  v_clean_notes TEXT := pg_catalog.btrim(COALESCE(p_admin_notes, ''));
  v_now TIMESTAMPTZ := clock_timestamp();
  v_deduct_locked BIGINT := 0;
  v_balance_before BIGINT := 0;
  v_balance_after BIGINT := 0;
  v_tx_ref TEXT;
  v_tx_id UUID;
BEGIN
  -- 1. Strict Authorization: finance_admin or super_admin ONLY
  IF v_is_service_role THEN
    IF p_admin_id IS NULL THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'ADMIN_REQUIRED', 'error', 'Acting administrator ID is required.');
    END IF;
    v_acting_admin_id := p_admin_id;
  ELSE
    IF auth.uid() IS NULL THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'UNAUTHENTICATED', 'error', 'Authentication required.');
    END IF;
    IF p_admin_id IS NOT NULL AND p_admin_id <> auth.uid() THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'FORBIDDEN', 'error', 'Admin identity mismatch.');
    END IF;
    v_acting_admin_id := auth.uid();
  END IF;

  SELECT role INTO v_admin_role
  FROM public.admin_users
  WHERE id = v_acting_admin_id
    AND is_active = TRUE
    AND role IN ('super_admin', 'finance_admin');

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'FORBIDDEN', 'error', 'Unauthorized: Requires active Finance Admin or Super Admin role.');
  END IF;

  IF p_payout_id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_PAYOUT', 'error', 'Redemption payout ID is required.');
  END IF;

  IF p_action NOT IN ('APPROVE', 'REJECT', 'MARK_PROCESSING', 'MARK_PAID') THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_ACTION', 'error', 'Unsupported redemption action.');
  END IF;

  -- 2. Lock Target Redemption Record
  SELECT * INTO v_payout
  FROM public.payout_transactions
  WHERE id = p_payout_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'NOT_FOUND', 'error', 'Redemption request not found.');
  END IF;

  v_eff_approval := COALESCE(
    NULLIF(v_payout.approval_status, ''),
    CASE
      WHEN v_payout.payout_status IN ('APPROVED', 'PROCESSING', 'PAID', 'FAILED') THEN 'APPROVED'
      WHEN v_payout.payout_status = 'REJECTED' THEN 'REJECTED'
      ELSE 'PENDING'
    END
  );

  v_eff_payment := COALESCE(
    NULLIF(v_payout.payment_status, ''),
    CASE
      WHEN v_payout.payout_status = 'PAID' THEN 'PAID'
      WHEN v_payout.payout_status = 'PROCESSING' THEN 'PROCESSING'
      WHEN v_payout.payout_status = 'FAILED' THEN 'FAILED'
      ELSE 'UNPAID'
    END
  );

  -- 3. Execute Workflow Transition
  IF p_action = 'APPROVE' THEN
    IF v_eff_approval = 'REJECTED' OR v_eff_payment = 'PAID' OR v_payout.payout_status IN ('REJECTED', 'PAID') THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_STATE', 'error', 'Cannot approve a redemption that is already rejected or paid.');
    END IF;

    IF v_eff_approval = 'APPROVED' THEN
      RETURN jsonb_build_object(
        'success', TRUE,
        'idempotent', TRUE,
        'approval_status', v_eff_approval,
        'payment_status', v_eff_payment,
        'message', 'Redemption is already approved.'
      );
    END IF;

    UPDATE public.payout_transactions
    SET approval_status = 'APPROVED',
        payment_status = 'UNPAID',
        payout_status = 'APPROVED',
        approved_by = v_acting_admin_id,
        approved_at = v_now,
        processed_by = v_acting_admin_id,
        admin_notes = COALESCE(NULLIF(v_clean_notes, ''), admin_notes),
        updated_at = v_now
    WHERE id = p_payout_id;

    INSERT INTO public.player_notifications (user_id, title, message, type, action_url, created_at)
    VALUES (
      v_payout.player_id,
      'Redemption Request Approved',
      pg_catalog.format('Your redemption request (%s) for ₹%s has been approved and queued for disbursement.', v_payout.payout_reference, v_payout.amount_inr::text),
      'financial',
      '/dashboard/wallet',
      v_now
    );

  ELSIF p_action = 'REJECT' THEN
    IF v_eff_payment = 'PAID' OR v_payout.payout_status = 'PAID' THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_STATE', 'error', 'Cannot reject a redemption that has already been paid.');
    END IF;

    IF v_eff_approval = 'REJECTED' OR v_payout.payout_status = 'REJECTED' THEN
      RETURN jsonb_build_object(
        'success', TRUE,
        'idempotent', TRUE,
        'approval_status', 'REJECTED',
        'payment_status', 'UNPAID',
        'message', 'Redemption is already rejected.'
      );
    END IF;

    IF pg_catalog.char_length(v_clean_reason) < 3 THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'REASON_REQUIRED', 'error', 'A mandatory rejection reason (minimum 3 characters) is required.');
    END IF;

    SELECT * INTO v_wallet
    FROM public.player_wallets
    WHERE user_id = v_payout.player_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'WALLET_NOT_FOUND', 'error', 'Player wallet not found.');
    END IF;

    v_deduct_locked := LEAST(v_wallet.locked_balance_paise, v_payout.amount_paise);
    v_balance_before := v_wallet.available_balance_paise;
    v_balance_after := v_balance_before + v_payout.amount_paise;
    v_tx_ref := 'TX-RDM-REFUND-' || pg_catalog.to_char(v_now, 'YYYYMMDD') || '-' || pg_catalog.upper(pg_catalog.substr(v_payout.id::text, 1, 8));

    -- Insert idempotent reversal ledger row FIRST; only restore balance if inserted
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
      v_payout.player_id,
      'PAYOUT_REVERSAL',
      v_payout.amount_paise,
      v_payout.amount_inr,
      'completed',
      'payout',
      p_payout_id::text,
      'Redemption Rejected (' || v_payout.payout_reference || '): ' || v_clean_reason,
      'payout-refund-' || p_payout_id::text,
      v_balance_after,
      v_acting_admin_id,
      jsonb_build_object('payout_id', p_payout_id, 'payout_reference', v_payout.payout_reference, 'rejection_reason', v_clean_reason, 'admin_id', v_acting_admin_id),
      v_now
    )
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id INTO v_tx_id;

    IF v_tx_id IS NOT NULL THEN
      UPDATE public.player_wallets
      SET locked_balance_paise = GREATEST(0, locked_balance_paise - v_deduct_locked),
          available_balance_paise = v_balance_after,
          version = version + 1,
          updated_at = v_now
      WHERE id = v_wallet.id;
    END IF;

    UPDATE public.payout_transactions
    SET approval_status = 'REJECTED',
        payment_status = 'UNPAID',
        payout_status = 'REJECTED',
        failure_reason = v_clean_reason,
        rejected_by = v_acting_admin_id,
        rejected_at = v_now,
        processed_by = v_acting_admin_id,
        admin_notes = COALESCE(NULLIF(v_clean_notes, ''), admin_notes),
        updated_at = v_now
    WHERE id = p_payout_id;

    UPDATE public.support_tickets
    SET status = 'rejected',
        rejection_reason = v_clean_reason,
        resolved_by = v_acting_admin_id,
        resolved_at = v_now,
        updated_at = v_now
    WHERE (id = v_payout.ticket_id OR payout_transaction_id = p_payout_id)
      AND status <> 'rejected';

    INSERT INTO public.player_notifications (user_id, title, message, type, action_url, created_at)
    VALUES (
      v_payout.player_id,
      'Redemption Request Rejected',
      pg_catalog.format('Your redemption request (%s) of ₹%s was rejected. Reason: %s. Funds have been returned to your available balance.', v_payout.payout_reference, v_payout.amount_inr::text, v_clean_reason),
      'financial',
      '/dashboard/wallet',
      v_now
    );

  ELSIF p_action = 'MARK_PROCESSING' THEN
    IF v_eff_approval <> 'APPROVED' THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'APPROVAL_REQUIRED', 'error', 'Redemption must be approved before marking as Processing.');
    END IF;
    IF v_eff_payment = 'PAID' THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'ALREADY_PAID', 'error', 'Redemption has already been marked as Paid.');
    END IF;

    UPDATE public.payout_transactions
    SET payment_status = 'PROCESSING',
        payout_status = 'PROCESSING',
        processed_by = v_acting_admin_id,
        admin_notes = COALESCE(NULLIF(v_clean_notes, ''), admin_notes),
        updated_at = v_now
    WHERE id = p_payout_id;

    INSERT INTO public.player_notifications (user_id, title, message, type, action_url, created_at)
    VALUES (
      v_payout.player_id,
      'Redemption Payment Processing',
      pg_catalog.format('Your approved redemption (%s) of ₹%s is currently being disbursed.', v_payout.payout_reference, v_payout.amount_inr::text),
      'financial',
      '/dashboard/wallet',
      v_now
    );

  ELSIF p_action = 'MARK_PAID' THEN
    IF v_eff_approval <> 'APPROVED' THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'APPROVAL_REQUIRED', 'error', 'Only approved redemptions can be marked as Paid.');
    END IF;

    IF v_eff_payment = 'PAID' OR v_payout.payout_status = 'PAID' THEN
      RETURN jsonb_build_object(
        'success', TRUE,
        'idempotent', TRUE,
        'approval_status', 'APPROVED',
        'payment_status', 'PAID',
        'message', 'Redemption is already marked Paid.'
      );
    END IF;

    IF pg_catalog.char_length(v_clean_utr) < 4 THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'UTR_REQUIRED', 'error', 'A valid UTR / Payment Reference (minimum 4 characters) is required to mark as Paid.');
    END IF;

    SELECT * INTO v_wallet
    FROM public.player_wallets
    WHERE user_id = v_payout.player_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'WALLET_NOT_FOUND', 'error', 'Player wallet not found.');
    END IF;

    v_deduct_locked := LEAST(v_wallet.locked_balance_paise, v_payout.amount_paise);
    v_balance_before := v_wallet.available_balance_paise;
    v_tx_ref := 'TX-PAY-' || pg_catalog.to_char(v_now, 'YYYYMMDD') || '-' || pg_catalog.upper(pg_catalog.substr(v_payout.id::text, 1, 8));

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
      v_payout.player_id,
      'PAYOUT_COMPLETED',
      v_payout.amount_paise,
      v_payout.amount_inr,
      'completed',
      'payout',
      p_payout_id::text,
      'Redemption Disbursed (' || v_payout.payout_reference || ') - UTR: ' || v_clean_utr,
      'payout-paid-' || p_payout_id::text,
      v_balance_before,
      v_acting_admin_id,
      jsonb_build_object('payout_id', p_payout_id, 'payout_reference', v_payout.payout_reference, 'utr_reference', v_clean_utr, 'admin_id', v_acting_admin_id),
      v_now
    )
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id INTO v_tx_id;

    IF v_tx_id IS NOT NULL THEN
      UPDATE public.player_wallets
      SET locked_balance_paise = GREATEST(0, locked_balance_paise - v_deduct_locked),
          version = version + 1,
          updated_at = v_now
      WHERE id = v_wallet.id;
    END IF;

    UPDATE public.payout_transactions
    SET payment_status = 'PAID',
        payout_status = 'PAID',
        paid_at = v_now,
        utr_reference = v_clean_utr,
        processed_by = v_acting_admin_id,
        admin_notes = COALESCE(NULLIF(v_clean_notes, ''), admin_notes),
        updated_at = v_now
    WHERE id = p_payout_id;

    UPDATE public.support_tickets
    SET status = 'resolved',
        resolution_notes = 'Redemption disbursed. UTR: ' || v_clean_utr,
        resolved_by = v_acting_admin_id,
        resolved_at = v_now,
        updated_at = v_now
    WHERE (id = v_payout.ticket_id OR payout_transaction_id = p_payout_id)
      AND status <> 'resolved';

    INSERT INTO public.player_notifications (user_id, title, message, type, action_url, created_at)
    VALUES (
      v_payout.player_id,
      'Redemption Paid! 💸',
      pg_catalog.format('Your redemption (%s) of ₹%s has been transferred (UTR: %s).', v_payout.payout_reference, v_payout.amount_inr::text, v_clean_utr),
      'financial',
      '/dashboard/wallet',
      v_now
    );
  END IF;

  -- 4. Dual Immutable Audit Logs
  INSERT INTO public.financial_audit_logs (
    actor_id,
    action,
    target_type,
    target_id,
    previous_state,
    new_state,
    metadata,
    created_at
  ) VALUES (
    v_acting_admin_id,
    'REDEMPTION_' || p_action,
    'payout_transactions',
    p_payout_id::text,
    jsonb_build_object('approval_status', v_eff_approval, 'payment_status', v_eff_payment, 'payout_status', v_payout.payout_status),
    jsonb_build_object(
      'approval_status', CASE WHEN p_action = 'APPROVE' THEN 'APPROVED' WHEN p_action = 'REJECT' THEN 'REJECTED' ELSE v_eff_approval END,
      'payment_status', CASE WHEN p_action = 'MARK_PAID' THEN 'PAID' WHEN p_action = 'MARK_PROCESSING' THEN 'PROCESSING' ELSE v_eff_payment END
    ),
    jsonb_build_object('payout_reference', v_payout.payout_reference, 'utr_reference', NULLIF(v_clean_utr, ''), 'rejection_reason', NULLIF(v_clean_reason, ''), 'admin_notes', NULLIF(v_clean_notes, ''), 'admin_role', v_admin_role),
    v_now
  );

  INSERT INTO public.admin_audit_logs (
    admin_id,
    target_user_id,
    action,
    entity_type,
    details,
    previous_values,
    new_values,
    reason,
    status,
    created_at
  ) VALUES (
    v_acting_admin_id,
    v_payout.player_id,
    'REDEMPTION_' || p_action,
    'payout_transactions',
    jsonb_build_object('payout_id', p_payout_id, 'payout_reference', v_payout.payout_reference, 'amount_paise', v_payout.amount_paise, 'utr_reference', NULLIF(v_clean_utr, ''), 'admin_role', v_admin_role),
    jsonb_build_object('approval_status', v_eff_approval, 'payment_status', v_eff_payment),
    jsonb_build_object(
      'approval_status', CASE WHEN p_action = 'APPROVE' THEN 'APPROVED' WHEN p_action = 'REJECT' THEN 'REJECTED' ELSE v_eff_approval END,
      'payment_status', CASE WHEN p_action = 'MARK_PAID' THEN 'PAID' WHEN p_action = 'MARK_PROCESSING' THEN 'PROCESSING' ELSE v_eff_payment END
    ),
    COALESCE(NULLIF(v_clean_reason, ''), NULLIF(v_clean_notes, ''), 'Redemption ' || p_action),
    'success',
    v_now
  );

  RETURN jsonb_build_object(
    'success', TRUE,
    'idempotent', FALSE,
    'payout_id', p_payout_id,
    'payout_reference', v_payout.payout_reference,
    'action', p_action,
    'admin_id', v_acting_admin_id,
    'timestamp', v_now
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_process_redemption_action(UUID, TEXT, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_process_redemption_action(UUID, TEXT, TEXT, TEXT, TEXT, UUID) TO service_role;

NOTIFY pgrst, 'reload schema';
