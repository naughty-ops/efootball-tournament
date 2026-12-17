-- ==============================================================================
-- Migration: 20261217211500_apply_admin_financial_and_user_control_rpcs.sql
-- Purpose: Safely apply sections 1-12 of 20261209120000_admin_financial_and_user_control_system.sql
--          to production without overwriting the 7 core financial RPCs (Section 13,
--          lines 1828-2974) that were already updated by newer migrations.
-- ==============================================================================

-- ==============================================================================
-- Migration: 20261209120000_admin_financial_and_user_control_system.sql
-- Module: Advanced Admin Financial Analytics, Wallet Controls, User Restrictions,
--         Two-Person Approval Workflow, Global Financial Controls & Recovery Center
-- Safety Guarantees:
--   - Strictly additive & non-destructive: preserves all player_wallets balances,
--     wallet_transactions history, deposits, payouts, tournaments, and 1v1 records.
--   - All new privileged RPCs are SECURITY DEFINER with fixed
--     search_path = 'pg_catalog', 'public', 'pg_temp', explicit role checks, and
--     EXECUTE granted strictly to service_role (never PUBLIC or anon).
--   - Admin audit logs and restriction history are immutable (append-only).
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. Extend public.player_wallets (Non-Destructive)
-- ------------------------------------------------------------------------------
ALTER TABLE public.player_wallets
  ADD COLUMN IF NOT EXISTS total_earnings_paise BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS deposits_disabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS withdrawals_disabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS daily_deposit_limit_paise BIGINT NULL,
  ADD COLUMN IF NOT EXISTS monthly_deposit_limit_paise BIGINT NULL,
  ADD COLUMN IF NOT EXISTS daily_withdrawal_limit_paise BIGINT NULL,
  ADD COLUMN IF NOT EXISTS monthly_withdrawal_limit_paise BIGINT NULL,
  ADD COLUMN IF NOT EXISTS freeze_reason TEXT NULL,
  ADD COLUMN IF NOT EXISTS frozen_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS frozen_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS restriction_expires_at TIMESTAMPTZ NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_player_wallets_earnings_non_negative') THEN
    ALTER TABLE public.player_wallets
      ADD CONSTRAINT chk_player_wallets_earnings_non_negative CHECK (total_earnings_paise >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_player_wallets_daily_dep_limit') THEN
    ALTER TABLE public.player_wallets
      ADD CONSTRAINT chk_player_wallets_daily_dep_limit CHECK (daily_deposit_limit_paise IS NULL OR daily_deposit_limit_paise >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_player_wallets_monthly_dep_limit') THEN
    ALTER TABLE public.player_wallets
      ADD CONSTRAINT chk_player_wallets_monthly_dep_limit CHECK (monthly_deposit_limit_paise IS NULL OR monthly_deposit_limit_paise >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_player_wallets_daily_wd_limit') THEN
    ALTER TABLE public.player_wallets
      ADD CONSTRAINT chk_player_wallets_daily_wd_limit CHECK (daily_withdrawal_limit_paise IS NULL OR daily_withdrawal_limit_paise >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_player_wallets_monthly_wd_limit') THEN
    ALTER TABLE public.player_wallets
      ADD CONSTRAINT chk_player_wallets_monthly_wd_limit CHECK (monthly_withdrawal_limit_paise IS NULL OR monthly_withdrawal_limit_paise >= 0);
  END IF;
END $$;

-- Safely backfill missing total_earnings_paise counter from completed prize records (does NOT alter available/locked balance)
UPDATE public.player_wallets pw
SET total_earnings_paise = sub.earned_paise
FROM (
  SELECT
    wallet_id,
    COALESCE(SUM(amount_paise), 0)::BIGINT AS earned_paise
  FROM public.wallet_transactions
  WHERE status = 'completed'
    AND transaction_type IN ('TOURNAMENT_PRIZE', 'ONE_VS_ONE_PRIZE', 'MATCH_WIN_PRIZE', 'BONUS_REWARD')
  GROUP BY wallet_id
) sub
WHERE pw.id = sub.wallet_id
  AND pw.total_earnings_paise = 0;

-- ------------------------------------------------------------------------------
-- 2. Extend public.wallet_transactions (Unambiguous Admin Credit/Debit & Metadata)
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
-- 3. Extend public.profiles with Granular Feature Restrictions & Expiry
-- ------------------------------------------------------------------------------
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS login_disabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS tournament_access_disabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS one_vs_one_disabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS deposits_disabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS withdrawals_disabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS chat_disabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS restriction_reason TEXT NULL,
  ADD COLUMN IF NOT EXISTS restriction_expires_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS restriction_updated_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS restriction_updated_at TIMESTAMPTZ NULL;

-- Prevent players from self-modifying admin/restriction columns via client PostgREST calls
CREATE OR REPLACE FUNCTION public.trg_protect_profile_admin_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_is_privileged BOOLEAN := (
    COALESCE(auth.role(), '') = 'service_role'
    OR current_user = 'postgres'
    OR COALESCE(auth.jwt() ->> 'role', '') = 'service_role'
    OR public.is_admin()
  );
BEGIN
  IF NOT v_is_privileged THEN
    IF (NEW.account_status IS DISTINCT FROM OLD.account_status)
      OR (NEW.suspension_reason IS DISTINCT FROM OLD.suspension_reason)
      OR (NEW.suspended_at IS DISTINCT FROM OLD.suspended_at)
      OR (NEW.suspended_by IS DISTINCT FROM OLD.suspended_by)
      OR (NEW.admin_notes IS DISTINCT FROM OLD.admin_notes)
      OR (NEW.login_disabled IS DISTINCT FROM OLD.login_disabled)
      OR (NEW.tournament_access_disabled IS DISTINCT FROM OLD.tournament_access_disabled)
      OR (NEW.one_vs_one_disabled IS DISTINCT FROM OLD.one_vs_one_disabled)
      OR (NEW.deposits_disabled IS DISTINCT FROM OLD.deposits_disabled)
      OR (NEW.withdrawals_disabled IS DISTINCT FROM OLD.withdrawals_disabled)
      OR (NEW.chat_disabled IS DISTINCT FROM OLD.chat_disabled)
      OR (NEW.restriction_reason IS DISTINCT FROM OLD.restriction_reason)
      OR (NEW.restriction_expires_at IS DISTINCT FROM OLD.restriction_expires_at)
      OR (NEW.restriction_updated_by IS DISTINCT FROM OLD.restriction_updated_by)
      OR (NEW.restriction_updated_at IS DISTINCT FROM OLD.restriction_updated_at)
    THEN
      RAISE EXCEPTION 'Access Denied: Players cannot modify account status or restriction fields.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_profile_admin_columns ON public.profiles;
CREATE TRIGGER trg_protect_profile_admin_columns
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_protect_profile_admin_columns();

-- ------------------------------------------------------------------------------
-- 4. Immutable Audit Helpers, Restriction History, Approvals & Recovery Snapshots
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_enforce_audit_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'pg_temp'
AS $$
BEGIN
  RAISE EXCEPTION 'Security Violation: Audit log records are strictly append-only and immutable.';
END;
$$;

REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.admin_audit_logs FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_admin_audit_logs_immutable ON public.admin_audit_logs;
CREATE TRIGGER trg_admin_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON public.admin_audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_enforce_audit_immutability();

DROP TRIGGER IF EXISTS trg_admin_audit_logs_no_truncate ON public.admin_audit_logs;
CREATE TRIGGER trg_admin_audit_logs_no_truncate
  BEFORE TRUNCATE ON public.admin_audit_logs
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.trg_enforce_audit_immutability();

CREATE TABLE IF NOT EXISTS public.user_restriction_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  admin_id UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  action_type TEXT NOT NULL CHECK (action_type = ANY (ARRAY[
    'SUSPEND', 'REACTIVATE', 'RESTRICT', 'UNRESTRICT', 'EXPIRE_RESTORE',
    'WALLET_FREEZE', 'WALLET_UNFREEZE', 'WALLET_LIMIT_UPDATE', 'BULK_RESTORE'
  ])),
  is_permanent BOOLEAN NOT NULL DEFAULT true,
  expires_at TIMESTAMPTZ NULL,
  reason TEXT NOT NULL,
  admin_notes TEXT NULL,
  previous_state JSONB NOT NULL DEFAULT '{}'::jsonb,
  new_state JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_user_restriction_history_user_created
  ON public.user_restriction_history (user_id, created_at DESC);

ALTER TABLE public.user_restriction_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.user_restriction_history FROM PUBLIC, anon;
GRANT SELECT ON TABLE public.user_restriction_history TO authenticated;
GRANT ALL ON TABLE public.user_restriction_history TO service_role;

DROP POLICY IF EXISTS "Admins can view restriction history" ON public.user_restriction_history;
CREATE POLICY "Admins can view restriction history"
  ON public.user_restriction_history
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

DROP TRIGGER IF EXISTS trg_user_restriction_history_immutable ON public.user_restriction_history;
CREATE TRIGGER trg_user_restriction_history_immutable
  BEFORE UPDATE OR DELETE ON public.user_restriction_history
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_enforce_audit_immutability();

CREATE TABLE IF NOT EXISTS public.admin_approval_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_ref TEXT NOT NULL UNIQUE,
  action_type TEXT NOT NULL CHECK (action_type = ANY (ARRAY[
    'WALLET_CREDIT', 'WALLET_DEBIT', 'BULK_WALLET_MAINTENANCE',
    'GLOBAL_FINANCIAL_CONTROLS', 'RECOVERY_RESET', 'REVERSE_ADJUSTMENT'
  ])),
  target_user_id UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  requester_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  requester_role TEXT NOT NULL,
  required_approver_scope TEXT NOT NULL CHECK (required_approver_scope IN ('financial', 'super_admin')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'executed', 'cancelled', 'expired')),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  dry_run_preview JSONB NOT NULL DEFAULT '{}'::jsonb,
  reason TEXT NOT NULL,
  approver_id UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  approver_role TEXT NULL,
  decision_notes TEXT NULL,
  decided_at TIMESTAMPTZ NULL,
  executed_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  executed_at TIMESTAMPTZ NULL,
  execution_result JSONB NULL,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '24 hours'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_approval_distinct_actors CHECK (approver_id IS NULL OR approver_id <> requester_id)
);

CREATE INDEX IF NOT EXISTS idx_admin_approval_requests_status_created
  ON public.admin_approval_requests (status, created_at DESC);

ALTER TABLE public.admin_approval_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.admin_approval_requests FROM PUBLIC, anon;
GRANT SELECT ON TABLE public.admin_approval_requests TO authenticated;
GRANT ALL ON TABLE public.admin_approval_requests TO service_role;

DROP POLICY IF EXISTS "Financial admins can view approval requests" ON public.admin_approval_requests;
CREATE POLICY "Financial admins can view approval requests"
  ON public.admin_approval_requests
  FOR SELECT
  TO authenticated
  USING (public.is_financial_admin());

CREATE TABLE IF NOT EXISTS public.admin_recovery_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  snapshot_ref TEXT NOT NULL UNIQUE,
  action_type TEXT NOT NULL,
  executed_by UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  approval_id UUID NULL REFERENCES public.admin_approval_requests(id) ON DELETE SET NULL,
  reason TEXT NOT NULL,
  before_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  after_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.admin_recovery_snapshots ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.admin_recovery_snapshots FROM PUBLIC, anon;
GRANT SELECT ON TABLE public.admin_recovery_snapshots TO authenticated;
GRANT ALL ON TABLE public.admin_recovery_snapshots TO service_role;

DROP POLICY IF EXISTS "Super admins can view recovery snapshots" ON public.admin_recovery_snapshots;
CREATE POLICY "Super admins can view recovery snapshots"
  ON public.admin_recovery_snapshots
  FOR SELECT
  TO authenticated
  USING (public.is_super_admin());

DROP TRIGGER IF EXISTS trg_admin_recovery_snapshots_immutable ON public.admin_recovery_snapshots;
CREATE TRIGGER trg_admin_recovery_snapshots_immutable
  BEFORE UPDATE OR DELETE ON public.admin_recovery_snapshots
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_enforce_audit_immutability();

-- ------------------------------------------------------------------------------
-- 5. Seed Default Global Financial Controls in public.site_settings
-- ------------------------------------------------------------------------------
INSERT INTO public.site_settings (key, value, updated_at)
VALUES (
  'global_financial_controls',
  jsonb_build_object(
    'deposits_suspended', false,
    'withdrawals_suspended', false,
    'tournament_payments_suspended', false,
    'one_vs_one_payments_suspended', false,
    'wallet_maintenance_mode', false,
    'emergency_transaction_freeze', false,
    'min_deposit_inr', 10,
    'max_deposit_inr', 2000,
    'min_redemption_inr', 10,
    'daily_deposit_limit_inr', 10000,
    'monthly_deposit_limit_inr', 100000,
    'daily_withdrawal_limit_inr', 25000,
    'monthly_withdrawal_limit_inr', 250000,
    'high_value_adjustment_threshold_inr', 5000,
    'suspension_banner_message', '',
    'notify_admins_on_change', true
  ),
  now()
)
ON CONFLICT (key) DO NOTHING;

-- ------------------------------------------------------------------------------
-- 6. Internal Authorization & Effective Restriction Helpers
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._resolve_acting_admin(
  p_admin_id UUID,
  p_allowed_roles TEXT[]
)
RETURNS TABLE(admin_id UUID, admin_role TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_caller_uid UUID := auth.uid();
  v_is_service BOOLEAN := (
    COALESCE(auth.role(), '') = 'service_role'
    OR current_user = 'postgres'
    OR COALESCE(auth.jwt() ->> 'role', '') = 'service_role'
  );
  v_target_admin UUID;
  v_role TEXT;
BEGIN
  IF v_is_service THEN
    IF p_admin_id IS NULL THEN
      RAISE EXCEPTION 'Unauthorized: Acting administrator ID is required.';
    END IF;
    v_target_admin := p_admin_id;
  ELSE
    IF v_caller_uid IS NULL THEN
      RAISE EXCEPTION 'Unauthorized: Authentication required.';
    END IF;
    v_target_admin := v_caller_uid;
  END IF;

  SELECT au.role::text
  INTO v_role
  FROM public.admin_users au
  WHERE au.id = v_target_admin
    AND au.is_active = true;

  IF v_role IS NULL OR NOT (v_role = ANY(p_allowed_roles)) THEN
    RAISE EXCEPTION 'Forbidden: Required role (%) not satisfied.', array_to_string(p_allowed_roles, ', ');
  END IF;

  RETURN QUERY SELECT v_target_admin, v_role;
END;
$$;

REVOKE EXECUTE ON FUNCTION public._resolve_acting_admin(UUID, TEXT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._resolve_acting_admin(UUID, TEXT[]) TO service_role;

CREATE OR REPLACE FUNCTION public.get_effective_user_restrictions(p_user_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_profile RECORD;
  v_wallet RECORD;
  v_global JSONB;
  v_profile_expired BOOLEAN := false;
  v_wallet_expired BOOLEAN := false;
BEGIN
  SELECT * INTO v_profile FROM public.profiles WHERE id = p_user_id;
  SELECT * INTO v_wallet FROM public.player_wallets WHERE user_id = p_user_id;
  SELECT value INTO v_global FROM public.site_settings WHERE key = 'global_financial_controls';

  IF v_global IS NULL THEN
    v_global := '{}'::jsonb;
  END IF;

  IF v_profile.restriction_expires_at IS NOT NULL AND v_profile.restriction_expires_at <= now() THEN
    v_profile_expired := true;
  END IF;

  IF v_wallet.restriction_expires_at IS NOT NULL AND v_wallet.restriction_expires_at <= now() THEN
    v_wallet_expired := true;
  END IF;

  RETURN jsonb_build_object(
    'account_status', CASE
      WHEN v_profile_expired AND COALESCE(v_profile.account_status, 'active') = 'suspended' THEN 'active'
      ELSE COALESCE(v_profile.account_status, 'active')
    END,
    'login_disabled', CASE WHEN v_profile_expired THEN false ELSE COALESCE(v_profile.login_disabled, false) END,
    'tournament_access_disabled', CASE WHEN v_profile_expired THEN false ELSE COALESCE(v_profile.tournament_access_disabled, false) END,
    'one_vs_one_disabled', CASE WHEN v_profile_expired THEN false ELSE COALESCE(v_profile.one_vs_one_disabled, false) END,
    'chat_disabled', CASE WHEN v_profile_expired THEN false ELSE COALESCE(v_profile.chat_disabled, false) END,
    'deposits_disabled', (
      (CASE WHEN v_profile_expired THEN false ELSE COALESCE(v_profile.deposits_disabled, false) END)
      OR (CASE WHEN v_wallet_expired THEN false ELSE COALESCE(v_wallet.deposits_disabled, false) END)
    ),
    'withdrawals_disabled', (
      (CASE WHEN v_profile_expired THEN false ELSE COALESCE(v_profile.withdrawals_disabled, false) END)
      OR (CASE WHEN v_wallet_expired THEN false ELSE COALESCE(v_wallet.withdrawals_disabled, false) END)
    ),
    'wallet_status', COALESCE(v_wallet.status, 'active'),
    'restriction_reason', COALESCE(v_profile.restriction_reason, v_profile.suspension_reason, v_wallet.freeze_reason),
    'restriction_expires_at', v_profile.restriction_expires_at,
    'global_controls', v_global
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_effective_user_restrictions(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_effective_user_restrictions(UUID) TO authenticated, service_role;

-- Update ticket_messages INSERT RLS policy so chat-restricted players cannot bypass action guard
DROP POLICY IF EXISTS "Ticket messages insert policy" ON public.ticket_messages;
CREATE POLICY "Ticket messages insert policy"
  ON public.ticket_messages
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_support_admin()
    OR (
      is_internal = false
      AND sender_role = 'player'::text
      AND NOT EXISTS (
        SELECT 1
        FROM public.profiles prof
        WHERE prof.id = auth.uid()
          AND (prof.restriction_expires_at IS NULL OR prof.restriction_expires_at > now())
          AND (COALESCE(prof.chat_disabled, false) = true OR COALESCE(prof.account_status, 'active') <> 'active')
      )
      AND (
        (ticket_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM public.support_tickets st WHERE st.id = ticket_messages.ticket_id AND st.user_id = auth.uid()
        ))
        OR (dispute_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM public.match_disputes md
          JOIN public.participants p ON (p.id = md.reporter_participant_id OR p.id = md.opponent_participant_id)
          WHERE md.id = ticket_messages.dispute_id AND p.user_id = auth.uid()
        ))
      )
    )
  );

-- ------------------------------------------------------------------------------
-- 7. Authoritative Financial Analytics & Reporting RPCs
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_get_financial_analytics(
  p_start_ts TIMESTAMPTZ,
  p_end_ts TIMESTAMPTZ,
  p_granularity TEXT DEFAULT 'daily',
  p_admin_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_admin_id UUID;
  v_gran TEXT := CASE WHEN p_granularity IN ('daily', 'weekly', 'monthly') THEN p_granularity ELSE 'daily' END;
  v_period_deposits_paise BIGINT := 0;
  v_period_deposits_cnt BIGINT := 0;
  v_period_pending_dep_paise BIGINT := 0;
  v_period_payouts_paid_paise BIGINT := 0;
  v_period_tournament_wallet_gross_paise BIGINT := 0;
  v_period_tournament_manual_gross_paise BIGINT := 0;
  v_period_tournament_refunds_paise BIGINT := 0;
  v_period_tournament_prizes_paise BIGINT := 0;
  v_period_1v1_settled_gross_paise BIGINT := 0;
  v_period_1v1_settled_payout_paise BIGINT := 0;
  v_period_1v1_refunds_paise BIGINT := 0;
  v_period_1v1_settled_cnt BIGINT := 0;
  v_period_bonus_paise BIGINT := 0;
  v_period_admin_credit_paise BIGINT := 0;
  v_period_admin_debit_paise BIGINT := 0;
  v_avail_liab_paise BIGINT := 0;
  v_locked_liab_paise BIGINT := 0;
  v_direct_prize_liab_paise BIGINT := 0;
  v_open_1v1_escrow_paise BIGINT := 0;
  v_series JSONB := '[]'::jsonb;
  v_tourney_gross BIGINT := 0;
  v_tourney_net BIGINT := 0;
  v_one_vs_one_commission BIGINT := 0;
  v_gross_collections BIGINT := 0;
  v_net_profit BIGINT := 0;
BEGIN
  SELECT admin_id INTO v_admin_id
  FROM public._resolve_acting_admin(p_admin_id, ARRAY['super_admin', 'finance_admin']);

  -- 1. Custodial Player Deposits (strictly NOT counted as platform revenue)
  SELECT COALESCE(SUM(amount_paise), 0), COUNT(*)
  INTO v_period_deposits_paise, v_period_deposits_cnt
  FROM public.wallet_deposits
  WHERE status = 'approved'
    AND COALESCE(approved_at, reviewed_at, created_at) >= p_start_ts
    AND COALESCE(approved_at, reviewed_at, created_at) < p_end_ts;

  SELECT COALESCE(SUM(amount_paise), 0)
  INTO v_period_pending_dep_paise
  FROM public.wallet_deposits
  WHERE status IN ('pending', 'under_review');

  SELECT COALESCE(SUM(amount_paise), 0)
  INTO v_period_payouts_paid_paise
  FROM public.payout_transactions
  WHERE payout_status = 'PAID'
    AND COALESCE(paid_at, updated_at, created_at) >= p_start_ts
    AND COALESCE(paid_at, updated_at, created_at) < p_end_ts;

  -- 2. Tournament Revenue (verified wallet entries + verified non-wallet registrations - refunds - prizes awarded)
  SELECT COALESCE(SUM(amount_paise), 0)
  INTO v_period_tournament_wallet_gross_paise
  FROM public.wallet_transactions
  WHERE status = 'completed'
    AND transaction_type = 'TOURNAMENT_ENTRY_FEE'
    AND created_at >= p_start_ts AND created_at < p_end_ts;

  SELECT COALESCE(SUM(COALESCE(verified_amount_paise, amount_paise)), 0)
  INTO v_period_tournament_manual_gross_paise
  FROM public.tournament_registrations
  WHERE status IN ('approved', 'confirmed')
    AND COALESCE(payment_method, 'free') NOT IN ('wallet', 'free')
    AND COALESCE(verified_at, confirmed_at, approved_at, created_at) >= p_start_ts
    AND COALESCE(verified_at, confirmed_at, approved_at, created_at) < p_end_ts;

  SELECT COALESCE(SUM(amount_paise), 0)
  INTO v_period_tournament_refunds_paise
  FROM public.wallet_transactions
  WHERE status = 'completed'
    AND transaction_type = 'TOURNAMENT_ENTRY_REFUND'
    AND created_at >= p_start_ts AND created_at < p_end_ts;

  SELECT COALESCE(SUM(prize_amount_paise), 0)
  INTO v_period_tournament_prizes_paise
  FROM public.prize_distributions
  WHERE status = 'awarded'
    AND COALESCE(approved_at, created_at) >= p_start_ts
    AND COALESCE(approved_at, created_at) < p_end_ts;

  -- 3. 1v1 Settled Real Revenue (prevents double counting; only completed non-draw real settlements realize commission)
  SELECT
    COUNT(*),
    COALESCE(SUM(round(c.entry_amount * 100)::bigint * 2), 0),
    COALESCE(SUM(s.amount_paise), 0)
  INTO v_period_1v1_settled_cnt, v_period_1v1_settled_gross_paise, v_period_1v1_settled_payout_paise
  FROM public.one_vs_one_settlements s
  JOIN public.one_vs_one_matches m ON m.id = s.match_id
  JOIN public.one_vs_one_cards c ON c.id = s.card_id
  WHERE s.mode = 'real'
    AND s.status = 'completed'
    AND m.match_mode = 'real'
    AND s.winner_id IS NOT NULL
    AND COALESCE(s.settled_at, s.created_at) >= p_start_ts
    AND COALESCE(s.settled_at, s.created_at) < p_end_ts;

  -- 1v1 Entry Refunds (strictly filtered by reference_type to exclude legacy payout refunds!)
  SELECT COALESCE(SUM(amount_paise), 0)
  INTO v_period_1v1_refunds_paise
  FROM public.wallet_transactions
  WHERE status = 'completed'
    AND transaction_type = 'ONE_VS_ONE_ENTRY_REFUND'
    AND reference_type = 'one_vs_one_match'
    AND created_at >= p_start_ts AND created_at < p_end_ts;

  -- 4. Bonuses & Admin Credits/Debits
  SELECT
    COALESCE(SUM(CASE WHEN transaction_type = 'BONUS_REWARD' THEN amount_paise ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN transaction_type = 'ADMIN_CREDIT' THEN amount_paise ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN transaction_type = 'ADMIN_DEBIT' THEN amount_paise ELSE 0 END), 0)
  INTO v_period_bonus_paise, v_period_admin_credit_paise, v_period_admin_debit_paise
  FROM public.wallet_transactions
  WHERE status = 'completed'
    AND transaction_type IN ('BONUS_REWARD', 'ADMIN_CREDIT', 'ADMIN_DEBIT')
    AND created_at >= p_start_ts AND created_at < p_end_ts;

  -- 5. Current Platform Liabilities Snapshot
  SELECT
    COALESCE(SUM(available_balance_paise), 0),
    COALESCE(SUM(locked_balance_paise), 0)
  INTO v_avail_liab_paise, v_locked_liab_paise
  FROM public.player_wallets;

  SELECT COALESCE(SUM(amount_paise), 0)
  INTO v_direct_prize_liab_paise
  FROM public.payout_transactions
  WHERE prize_distribution_id IS NOT NULL
    AND payout_status IN ('PENDING', 'PENDING_APPROVAL', 'APPROVED', 'PROCESSING');

  SELECT COALESCE(SUM(
    GREATEST(0, COALESCE(entry_sums.paid, 0) - COALESCE(refund_sums.refunded, 0))
  ), 0)
  INTO v_open_1v1_escrow_paise
  FROM public.one_vs_one_matches m
  LEFT JOIN (
    SELECT reference_id, SUM(amount_paise) AS paid
    FROM public.wallet_transactions
    WHERE transaction_type = 'ONE_VS_ONE_ENTRY_FEE' AND status = 'completed' AND reference_type = 'one_vs_one_match'
    GROUP BY reference_id
  ) entry_sums ON entry_sums.reference_id = m.id::text
  LEFT JOIN (
    SELECT reference_id, SUM(amount_paise) AS refunded
    FROM public.wallet_transactions
    WHERE transaction_type = 'ONE_VS_ONE_ENTRY_REFUND' AND status = 'completed' AND reference_type = 'one_vs_one_match'
    GROUP BY reference_id
  ) refund_sums ON refund_sums.reference_id = m.id::text
  WHERE m.match_mode = 'real'
    AND m.status IN ('waiting', 'matched', 'room_submitted', 'ready', 'in_progress', 'result_submitted', 'disputed');

  v_tourney_gross := v_period_tournament_wallet_gross_paise + v_period_tournament_manual_gross_paise;
  v_tourney_net := (v_tourney_gross - v_period_tournament_refunds_paise) - v_period_tournament_prizes_paise;
  v_one_vs_one_commission := v_period_1v1_settled_gross_paise - v_period_1v1_settled_payout_paise;
  v_gross_collections := (v_tourney_gross - v_period_tournament_refunds_paise) + v_period_1v1_settled_gross_paise;
  v_net_profit := v_tourney_net + v_one_vs_one_commission - (v_period_bonus_paise + v_period_admin_credit_paise - v_period_admin_debit_paise);

  -- 6. Time-Series Buckets
  WITH buckets AS (
    SELECT generate_series(
      date_trunc(CASE v_gran WHEN 'weekly' THEN 'week' WHEN 'monthly' THEN 'month' ELSE 'day' END, p_start_ts),
      date_trunc(CASE v_gran WHEN 'weekly' THEN 'week' WHEN 'monthly' THEN 'month' ELSE 'day' END, GREATEST(p_start_ts, p_end_ts - interval '1 second')),
      CASE v_gran WHEN 'weekly' THEN interval '1 week' WHEN 'monthly' THEN interval '1 month' ELSE interval '1 day' END
    ) AS bucket_start
  ),
  dep_b AS (
    SELECT date_trunc(CASE v_gran WHEN 'weekly' THEN 'week' WHEN 'monthly' THEN 'month' ELSE 'day' END, COALESCE(approved_at, reviewed_at, created_at)) AS b,
      COALESCE(SUM(amount_paise), 0) AS amt
    FROM public.wallet_deposits
    WHERE status = 'approved'
      AND COALESCE(approved_at, reviewed_at, created_at) >= p_start_ts
      AND COALESCE(approved_at, reviewed_at, created_at) < p_end_ts
    GROUP BY 1
  ),
  trn_b AS (
    SELECT date_trunc(CASE v_gran WHEN 'weekly' THEN 'week' WHEN 'monthly' THEN 'month' ELSE 'day' END, created_at) AS b,
      COALESCE(SUM(CASE WHEN transaction_type = 'TOURNAMENT_ENTRY_FEE' THEN amount_paise ELSE 0 END), 0)
      - COALESCE(SUM(CASE WHEN transaction_type = 'TOURNAMENT_ENTRY_REFUND' THEN amount_paise ELSE 0 END), 0) AS net_fee
    FROM public.wallet_transactions
    WHERE status = 'completed' AND transaction_type IN ('TOURNAMENT_ENTRY_FEE', 'TOURNAMENT_ENTRY_REFUND')
      AND created_at >= p_start_ts AND created_at < p_end_ts
    GROUP BY 1
  ),
  prz_b AS (
    SELECT date_trunc(CASE v_gran WHEN 'weekly' THEN 'week' WHEN 'monthly' THEN 'month' ELSE 'day' END, COALESCE(approved_at, created_at)) AS b,
      COALESCE(SUM(prize_amount_paise), 0) AS prize_paise
    FROM public.prize_distributions
    WHERE status = 'awarded' AND COALESCE(approved_at, created_at) >= p_start_ts AND COALESCE(approved_at, created_at) < p_end_ts
    GROUP BY 1
  ),
  ovo_b AS (
    SELECT date_trunc(CASE v_gran WHEN 'weekly' THEN 'week' WHEN 'monthly' THEN 'month' ELSE 'day' END, COALESCE(s.settled_at, s.created_at)) AS b,
      COALESCE(SUM(round(c.entry_amount * 100)::bigint * 2), 0) AS gross_paise,
      COALESCE(SUM(s.amount_paise), 0) AS payout_paise
    FROM public.one_vs_one_settlements s
    JOIN public.one_vs_one_matches m ON m.id = s.match_id
    JOIN public.one_vs_one_cards c ON c.id = s.card_id
    WHERE s.mode = 'real' AND s.status = 'completed' AND m.match_mode = 'real' AND s.winner_id IS NOT NULL
      AND COALESCE(s.settled_at, s.created_at) >= p_start_ts AND COALESCE(s.settled_at, s.created_at) < p_end_ts
    GROUP BY 1
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'bucket', to_char(bk.bucket_start AT TIME ZONE 'Asia/Kolkata', CASE v_gran WHEN 'monthly' THEN 'YYYY-MM' ELSE 'YYYY-MM-DD' END),
    'deposits_paise', COALESCE(dep_b.amt, 0),
    'tournament_gross_paise', COALESCE(trn_b.net_fee, 0),
    'tournament_prizes_paise', COALESCE(prz_b.prize_paise, 0),
    'one_vs_one_gross_paise', COALESCE(ovo_b.gross_paise, 0),
    'one_vs_one_commission_paise', COALESCE(ovo_b.gross_paise, 0) - COALESCE(ovo_b.payout_paise, 0),
    'net_profit_paise', (COALESCE(trn_b.net_fee, 0) - COALESCE(prz_b.prize_paise, 0)) + (COALESCE(ovo_b.gross_paise, 0) - COALESCE(ovo_b.payout_paise, 0))
  ) ORDER BY bk.bucket_start), '[]'::jsonb)
  INTO v_series
  FROM buckets bk
  LEFT JOIN dep_b ON dep_b.b = bk.bucket_start
  LEFT JOIN trn_b ON trn_b.b = bk.bucket_start
  LEFT JOIN prz_b ON prz_b.b = bk.bucket_start
  LEFT JOIN ovo_b ON ovo_b.b = bk.bucket_start;

  RETURN jsonb_build_object(
    'deposits_approved_paise', v_period_deposits_paise,
    'deposits_approved_count', v_period_deposits_cnt,
    'deposits_pending_paise', v_period_pending_dep_paise,
    'payouts_disbursed_paise', v_period_payouts_paid_paise,
    'tournament_gross_paise', v_tourney_gross,
    'tournament_refunds_paise', v_period_tournament_refunds_paise,
    'tournament_prizes_awarded_paise', v_period_tournament_prizes_paise,
    'tournament_net_revenue_paise', v_tourney_net,
    'one_vs_one_settled_count', v_period_1v1_settled_cnt,
    'one_vs_one_gross_paise', v_period_1v1_settled_gross_paise,
    'one_vs_one_winner_payouts_paise', v_period_1v1_settled_payout_paise,
    'one_vs_one_commission_paise', v_one_vs_one_commission,
    'one_vs_one_refunds_paise', v_period_1v1_refunds_paise,
    'bonus_reward_paise', v_period_bonus_paise,
    'admin_credit_paise', v_period_admin_credit_paise,
    'admin_debit_paise', v_period_admin_debit_paise,
    'gross_collections_paise', v_gross_collections,
    'net_revenue_profit_paise', v_net_profit,
    'liabilities', jsonb_build_object(
      'available_wallets_paise', v_avail_liab_paise,
      'locked_wallets_paise', v_locked_liab_paise,
      'direct_prize_payouts_pending_paise', v_direct_prize_liab_paise,
      'open_1v1_escrow_paise', v_open_1v1_escrow_paise,
      'total_platform_liabilities_paise', v_avail_liab_paise + v_locked_liab_paise + v_direct_prize_liab_paise + v_open_1v1_escrow_paise
    ),
    'series', v_series
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.admin_get_financial_analytics(TIMESTAMPTZ, TIMESTAMPTZ, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_financial_analytics(TIMESTAMPTZ, TIMESTAMPTZ, TEXT, UUID) TO service_role;

-- ------------------------------------------------------------------------------
-- 8. Wallet Discrepancy Detection & Atomic Admin Wallet Controls
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_detect_wallet_discrepancies(
  p_user_id UUID DEFAULT NULL,
  p_admin_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_admin_id UUID;
  v_rows JSONB;
BEGIN
  SELECT admin_id INTO v_admin_id
  FROM public._resolve_acting_admin(p_admin_id, ARRAY['super_admin', 'finance_admin']);

  WITH wallet_stats AS (
    SELECT
      pw.id AS wallet_id,
      pw.user_id,
      COALESCE(pr.display_name, pr.efootball_id, 'Player') AS player_name,
      pr.email AS player_email,
      pw.status AS wallet_status,
      pw.available_balance_paise,
      pw.locked_balance_paise,
      pw.total_deposited_paise,
      pw.total_spent_paise,
      pw.total_earnings_paise,
      COALESCE(dep_sum.approved_dep_paise, 0)::BIGINT AS expected_deposited_paise,
      COALESCE(tx_agg.net_spent_paise, 0)::BIGINT AS expected_spent_paise,
      COALESCE(tx_agg.earned_paise, 0)::BIGINT AS expected_earnings_paise,
      COALESCE(po_agg.locked_redemption_paise, 0)::BIGINT AS expected_locked_paise
    FROM public.player_wallets pw
    LEFT JOIN public.profiles pr ON pr.id = pw.user_id
    LEFT JOIN (
      SELECT user_id, SUM(amount_paise) AS approved_dep_paise
      FROM public.wallet_deposits
      WHERE status = 'approved'
      GROUP BY user_id
    ) dep_sum ON dep_sum.user_id = pw.user_id
    LEFT JOIN (
      SELECT
        wallet_id,
        GREATEST(0,
          COALESCE(SUM(CASE WHEN transaction_type IN ('TOURNAMENT_ENTRY_FEE', 'ONE_VS_ONE_ENTRY_FEE') AND status = 'completed' THEN amount_paise ELSE 0 END), 0)
          - COALESCE(SUM(CASE WHEN transaction_type IN ('TOURNAMENT_ENTRY_REFUND', 'ONE_VS_ONE_ENTRY_REFUND') AND reference_type <> 'payout' AND status = 'completed' THEN amount_paise ELSE 0 END), 0)
        ) AS net_spent_paise,
        COALESCE(SUM(CASE WHEN transaction_type IN ('TOURNAMENT_PRIZE', 'ONE_VS_ONE_PRIZE', 'MATCH_WIN_PRIZE', 'BONUS_REWARD') AND status = 'completed' THEN amount_paise ELSE 0 END), 0) AS earned_paise
      FROM public.wallet_transactions
      GROUP BY wallet_id
    ) tx_agg ON tx_agg.wallet_id = pw.id
    LEFT JOIN (
      SELECT player_id, SUM(amount_paise) AS locked_redemption_paise
      FROM public.payout_transactions
      WHERE prize_distribution_id IS NULL
        AND payout_status IN ('PENDING', 'PENDING_APPROVAL', 'APPROVED', 'PROCESSING')
      GROUP BY player_id
    ) po_agg ON po_agg.player_id = pw.user_id
    WHERE (p_user_id IS NULL OR pw.user_id = p_user_id)
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'wallet_id', ws.wallet_id,
    'user_id', ws.user_id,
    'player_name', ws.player_name,
    'player_email', ws.player_email,
    'wallet_status', ws.wallet_status,
    'available_balance_paise', ws.available_balance_paise,
    'locked_balance_paise', ws.locked_balance_paise,
    'expected_locked_paise', ws.expected_locked_paise,
    'locked_delta_paise', ws.locked_balance_paise - ws.expected_locked_paise,
    'total_deposited_paise', ws.total_deposited_paise,
    'expected_deposited_paise', ws.expected_deposited_paise,
    'deposited_delta_paise', ws.total_deposited_paise - ws.expected_deposited_paise,
    'total_spent_paise', ws.total_spent_paise,
    'expected_spent_paise', ws.expected_spent_paise,
    'spent_delta_paise', ws.total_spent_paise - ws.expected_spent_paise,
    'total_earnings_paise', ws.total_earnings_paise,
    'expected_earnings_paise', ws.expected_earnings_paise,
    'earnings_delta_paise', ws.total_earnings_paise - ws.expected_earnings_paise,
    'has_discrepancy', (
      ws.available_balance_paise < 0
      OR ws.locked_balance_paise < 0
      OR ws.locked_balance_paise <> ws.expected_locked_paise
      OR ws.total_deposited_paise <> ws.expected_deposited_paise
      OR ws.total_spent_paise <> ws.expected_spent_paise
      OR ws.total_earnings_paise <> ws.expected_earnings_paise
    )
  ) ORDER BY (
    CASE WHEN ws.locked_balance_paise <> ws.expected_locked_paise THEN 0 ELSE 1 END
  ), ABS(ws.total_deposited_paise - ws.expected_deposited_paise) DESC), '[]'::jsonb)
  INTO v_rows
  FROM wallet_stats ws;

  RETURN jsonb_build_object('success', true, 'wallets', v_rows);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.admin_detect_wallet_discrepancies(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_detect_wallet_discrepancies(UUID, UUID) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_execute_wallet_adjustment(
  p_user_id UUID,
  p_direction TEXT,
  p_amount_paise BIGINT,
  p_reason TEXT,
  p_idempotency_key TEXT,
  p_admin_id UUID DEFAULT NULL,
  p_approval_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_admin_id UUID;
  v_admin_role TEXT;
  v_wallet RECORD;
  v_existing_tx RECORD;
  v_clean_reason TEXT := trim(COALESCE(p_reason, ''));
  v_clean_key TEXT := trim(COALESCE(p_idempotency_key, ''));
  v_tx_type TEXT;
  v_tx_ref TEXT;
  v_balance_before BIGINT;
  v_balance_after BIGINT;
  v_global JSONB;
  v_threshold_paise BIGINT := 500000;
BEGIN
  SELECT admin_id, admin_role INTO v_admin_id, v_admin_role
  FROM public._resolve_acting_admin(p_admin_id, ARRAY['super_admin', 'finance_admin']);

  IF p_user_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Target user ID is required.');
  END IF;
  IF p_direction NOT IN ('credit', 'debit') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Adjustment direction must be credit or debit.');
  END IF;
  IF p_amount_paise IS NULL OR p_amount_paise <= 0 OR p_amount_paise > 9999999999 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Adjustment amount must be positive and within supported precision.');
  END IF;
  IF length(v_clean_reason) < 5 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Mandatory reason (minimum 5 characters) is required.');
  END IF;
  IF length(v_clean_key) < 8 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Valid idempotency key is required.');
  END IF;

  -- Check high-value two-person approval threshold if no approved request provided
  SELECT value INTO v_global FROM public.site_settings WHERE key = 'global_financial_controls';
  IF v_global IS NOT NULL AND (v_global ->> 'high_value_adjustment_threshold_inr') IS NOT NULL THEN
    v_threshold_paise := GREATEST(100, round(((v_global ->> 'high_value_adjustment_threshold_inr')::numeric) * 100)::bigint);
  END IF;

  IF p_amount_paise >= v_threshold_paise AND p_approval_id IS NULL THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'APPROVAL_REQUIRED',
      'error', 'Adjustments >= threshold require Two-Person Approval before execution.'
    );
  END IF;

  -- Idempotency check
  SELECT * INTO v_existing_tx
  FROM public.wallet_transactions
  WHERE idempotency_key = v_clean_key;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'success', true,
      'idempotent', true,
      'transaction_id', v_existing_tx.id,
      'transaction_ref', v_existing_tx.transaction_ref,
      'new_balance_paise', v_existing_tx.balance_after_paise
    );
  END IF;

  -- Lock or provision wallet
  SELECT * INTO v_wallet
  FROM public.player_wallets
  WHERE user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    INSERT INTO public.player_wallets (user_id, available_balance_paise)
    VALUES (p_user_id, 0)
    RETURNING * INTO v_wallet;
  END IF;

  v_balance_before := v_wallet.available_balance_paise;
  IF p_direction = 'credit' THEN
    v_tx_type := 'ADMIN_CREDIT';
    v_balance_after := v_balance_before + p_amount_paise;
    v_tx_ref := 'TX-ADM-CR-' || to_char(now(), 'YYYYMMDD') || '-' || upper(substr(gen_random_uuid()::text, 1, 8));
  ELSE
    IF v_balance_before < p_amount_paise THEN
      RETURN jsonb_build_object(
        'success', false,
        'error', format('Insufficient available balance (₹%s) for ₹%s debit.', ROUND(v_balance_before::numeric / 100, 2)::text, ROUND(p_amount_paise::numeric / 100, 2)::text)
      );
    END IF;
    v_tx_type := 'ADMIN_DEBIT';
    v_balance_after := v_balance_before - p_amount_paise;
    v_tx_ref := 'TX-ADM-DR-' || to_char(now(), 'YYYYMMDD') || '-' || upper(substr(gen_random_uuid()::text, 1, 8));
  END IF;

  UPDATE public.player_wallets
  SET available_balance_paise = v_balance_after,
      version = version + 1,
      updated_at = now()
  WHERE id = v_wallet.id;

  INSERT INTO public.wallet_transactions (
    transaction_ref, wallet_id, user_id, transaction_type, amount_paise, amount_inr,
    status, reference_type, reference_id, description, idempotency_key, balance_after_paise,
    created_by, metadata, created_at
  ) VALUES (
    v_tx_ref, v_wallet.id, p_user_id, v_tx_type, p_amount_paise, ROUND(p_amount_paise::numeric / 100, 2),
    'completed', 'admin_adjustment', COALESCE(p_approval_id::text, v_admin_id::text),
    CASE WHEN p_direction = 'credit' THEN 'Admin Credit: ' ELSE 'Admin Debit: ' END || v_clean_reason,
    v_clean_key, v_balance_after, v_admin_id,
    jsonb_build_object('direction', p_direction, 'reason', v_clean_reason, 'approval_id', p_approval_id, 'admin_role', v_admin_role),
    now()
  );

  INSERT INTO public.financial_audit_logs (
    actor_id, action, target_type, target_id, previous_state, new_state, metadata, created_at
  ) VALUES (
    v_admin_id,
    CASE WHEN p_direction = 'credit' THEN 'ADMIN_WALLET_CREDIT' ELSE 'ADMIN_WALLET_DEBIT' END,
    'player_wallets',
    v_wallet.id::text,
    jsonb_build_object('available_balance_paise', v_balance_before, 'user_id', p_user_id),
    jsonb_build_object('available_balance_paise', v_balance_after, 'amount_paise', p_amount_paise),
    jsonb_build_object('reason', v_clean_reason, 'transaction_ref', v_tx_ref, 'approval_id', p_approval_id),
    now()
  );

  INSERT INTO public.admin_audit_logs (
    admin_id, target_user_id, action, entity_type, details, previous_values, new_values, reason, status, created_at
  ) VALUES (
    v_admin_id, p_user_id,
    CASE WHEN p_direction = 'credit' THEN 'WALLET_CREDIT' ELSE 'WALLET_DEBIT' END,
    'player_wallets',
    jsonb_build_object('transaction_ref', v_tx_ref, 'approval_id', p_approval_id),
    jsonb_build_object('available_balance_paise', v_balance_before),
    jsonb_build_object('available_balance_paise', v_balance_after),
    v_clean_reason, 'success', now()
  );

  INSERT INTO public.player_notifications (user_id, title, message, type, action_url, created_at)
  VALUES (
    p_user_id,
    CASE WHEN p_direction = 'credit' THEN 'Wallet Credited by Admin' ELSE 'Wallet Adjusted by Admin' END,
    CASE WHEN p_direction = 'credit'
      THEN format('₹%s has been credited to your wallet. Note: %s', ROUND(p_amount_paise::numeric / 100, 2)::text, v_clean_reason)
      ELSE format('₹%s has been debited from your wallet. Note: %s', ROUND(p_amount_paise::numeric / 100, 2)::text, v_clean_reason)
    END,
    'financial', '/dashboard/wallet', now()
  );

  RETURN jsonb_build_object(
    'success', true,
    'transaction_ref', v_tx_ref,
    'balance_before_paise', v_balance_before,
    'new_balance_paise', v_balance_after
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.admin_execute_wallet_adjustment(UUID, TEXT, BIGINT, TEXT, TEXT, UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_execute_wallet_adjustment(UUID, TEXT, BIGINT, TEXT, TEXT, UUID, UUID) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_set_wallet_controls(
  p_user_id UUID,
  p_status TEXT,
  p_deposits_disabled BOOLEAN,
  p_withdrawals_disabled BOOLEAN,
  p_daily_deposit_limit_paise BIGINT DEFAULT NULL,
  p_monthly_deposit_limit_paise BIGINT DEFAULT NULL,
  p_daily_withdrawal_limit_paise BIGINT DEFAULT NULL,
  p_monthly_withdrawal_limit_paise BIGINT DEFAULT NULL,
  p_expires_at TIMESTAMPTZ DEFAULT NULL,
  p_reason TEXT DEFAULT '',
  p_admin_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_admin_id UUID;
  v_wallet RECORD;
  v_clean_reason TEXT := trim(COALESCE(p_reason, ''));
  v_prev JSONB;
  v_new JSONB;
BEGIN
  SELECT admin_id INTO v_admin_id
  FROM public._resolve_acting_admin(p_admin_id, ARRAY['super_admin', 'finance_admin']);

  IF p_status NOT IN ('active', 'frozen', 'suspended') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid wallet status.');
  END IF;
  IF length(v_clean_reason) < 3 THEN
    RETURN jsonb_build_object('success', false, 'error', 'A valid reason (minimum 3 characters) is required.');
  END IF;

  SELECT * INTO v_wallet FROM public.player_wallets WHERE user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO public.player_wallets (user_id, available_balance_paise)
    VALUES (p_user_id, 0)
    RETURNING * INTO v_wallet;
  END IF;

  v_prev := jsonb_build_object(
    'status', v_wallet.status,
    'deposits_disabled', v_wallet.deposits_disabled,
    'withdrawals_disabled', v_wallet.withdrawals_disabled,
    'daily_deposit_limit_paise', v_wallet.daily_deposit_limit_paise,
    'monthly_deposit_limit_paise', v_wallet.monthly_deposit_limit_paise,
    'daily_withdrawal_limit_paise', v_wallet.daily_withdrawal_limit_paise,
    'monthly_withdrawal_limit_paise', v_wallet.monthly_withdrawal_limit_paise,
    'restriction_expires_at', v_wallet.restriction_expires_at
  );

  UPDATE public.player_wallets
  SET
    status = p_status,
    deposits_disabled = COALESCE(p_deposits_disabled, false),
    withdrawals_disabled = COALESCE(p_withdrawals_disabled, false),
    daily_deposit_limit_paise = p_daily_deposit_limit_paise,
    monthly_deposit_limit_paise = p_monthly_deposit_limit_paise,
    daily_withdrawal_limit_paise = p_daily_withdrawal_limit_paise,
    monthly_withdrawal_limit_paise = p_monthly_withdrawal_limit_paise,
    freeze_reason = CASE WHEN p_status = 'active' THEN NULL ELSE v_clean_reason END,
    frozen_at = CASE WHEN p_status = 'active' THEN NULL ELSE COALESCE(v_wallet.frozen_at, now()) END,
    frozen_by = CASE WHEN p_status = 'active' THEN NULL ELSE v_admin_id END,
    restriction_expires_at = p_expires_at,
    updated_at = now()
  WHERE id = v_wallet.id;

  v_new := jsonb_build_object(
    'status', p_status,
    'deposits_disabled', COALESCE(p_deposits_disabled, false),
    'withdrawals_disabled', COALESCE(p_withdrawals_disabled, false),
    'daily_deposit_limit_paise', p_daily_deposit_limit_paise,
    'monthly_deposit_limit_paise', p_monthly_deposit_limit_paise,
    'daily_withdrawal_limit_paise', p_daily_withdrawal_limit_paise,
    'monthly_withdrawal_limit_paise', p_monthly_withdrawal_limit_paise,
    'restriction_expires_at', p_expires_at
  );

  INSERT INTO public.user_restriction_history (
    user_id, admin_id, action_type, is_permanent, expires_at, reason, previous_state, new_state
  ) VALUES (
    p_user_id, v_admin_id,
    CASE WHEN p_status = 'frozen' THEN 'WALLET_FREEZE' WHEN p_status = 'active' AND v_wallet.status <> 'active' THEN 'WALLET_UNFREEZE' ELSE 'WALLET_LIMIT_UPDATE' END,
    p_expires_at IS NULL, p_expires_at, v_clean_reason, v_prev, v_new
  );

  INSERT INTO public.financial_audit_logs (
    actor_id, action, target_type, target_id, previous_state, new_state, metadata
  ) VALUES (
    v_admin_id, 'UPDATE_WALLET_CONTROLS', 'player_wallets', v_wallet.id::text, v_prev, v_new, jsonb_build_object('reason', v_clean_reason, 'user_id', p_user_id)
  );

  INSERT INTO public.admin_audit_logs (
    admin_id, target_user_id, action, entity_type, previous_values, new_values, reason, status
  ) VALUES (
    v_admin_id, p_user_id, 'WALLET_CONTROLS_UPDATED', 'player_wallets', v_prev, v_new, v_clean_reason, 'success'
  );

  RETURN jsonb_build_object('success', true);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.admin_set_wallet_controls(UUID, TEXT, BOOLEAN, BOOLEAN, BIGINT, BIGINT, BIGINT, BIGINT, TIMESTAMPTZ, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_wallet_controls(UUID, TEXT, BOOLEAN, BOOLEAN, BIGINT, BIGINT, BIGINT, BIGINT, TIMESTAMPTZ, TEXT, UUID) TO service_role;

-- ------------------------------------------------------------------------------
-- 9. User Account & Feature Restrictions RPC (Non-Financial & Financial Separation)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_set_user_restrictions(
  p_user_id UUID,
  p_account_status TEXT,
  p_login_disabled BOOLEAN,
  p_tournament_access_disabled BOOLEAN,
  p_one_vs_one_disabled BOOLEAN,
  p_deposits_disabled BOOLEAN,
  p_withdrawals_disabled BOOLEAN,
  p_chat_disabled BOOLEAN,
  p_expires_at TIMESTAMPTZ DEFAULT NULL,
  p_reason TEXT DEFAULT '',
  p_admin_notes TEXT DEFAULT NULL,
  p_admin_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_admin_id UUID;
  v_admin_role TEXT;
  v_profile RECORD;
  v_clean_reason TEXT := trim(COALESCE(p_reason, ''));
  v_prev JSONB;
  v_new JSONB;
  v_dep_disabled BOOLEAN;
  v_wd_disabled BOOLEAN;
BEGIN
  SELECT admin_id, admin_role INTO v_admin_id, v_admin_role
  FROM public._resolve_acting_admin(p_admin_id, ARRAY['super_admin', 'admin', 'moderator', 'support_admin', 'finance_admin']);

  IF p_account_status NOT IN ('active', 'suspended', 'disabled') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid account status.');
  END IF;
  IF length(v_clean_reason) < 3 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Mandatory reason (minimum 3 characters) is required.');
  END IF;

  SELECT * INTO v_profile FROM public.profiles WHERE id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Player profile not found.');
  END IF;

  -- Domain Isolation: only super_admin or finance_admin may toggle financial deposit/withdrawal flags
  IF v_admin_role IN ('super_admin', 'finance_admin') THEN
    v_dep_disabled := COALESCE(p_deposits_disabled, false);
    v_wd_disabled := COALESCE(p_withdrawals_disabled, false);
  ELSE
    IF (p_deposits_disabled IS DISTINCT FROM v_profile.deposits_disabled)
       OR (p_withdrawals_disabled IS DISTINCT FROM v_profile.withdrawals_disabled) THEN
      RETURN jsonb_build_object('success', false, 'error', 'Forbidden: Only Financial Admins or Super Admins can modify deposit/withdrawal restrictions.');
    END IF;
    v_dep_disabled := v_profile.deposits_disabled;
    v_wd_disabled := v_profile.withdrawals_disabled;
  END IF;

  v_prev := jsonb_build_object(
    'account_status', v_profile.account_status,
    'login_disabled', v_profile.login_disabled,
    'tournament_access_disabled', v_profile.tournament_access_disabled,
    'one_vs_one_disabled', v_profile.one_vs_one_disabled,
    'deposits_disabled', v_profile.deposits_disabled,
    'withdrawals_disabled', v_profile.withdrawals_disabled,
    'chat_disabled', v_profile.chat_disabled,
    'restriction_expires_at', v_profile.restriction_expires_at
  );

  UPDATE public.profiles
  SET
    account_status = p_account_status,
    login_disabled = COALESCE(p_login_disabled, false),
    tournament_access_disabled = COALESCE(p_tournament_access_disabled, false),
    one_vs_one_disabled = COALESCE(p_one_vs_one_disabled, false),
    deposits_disabled = v_dep_disabled,
    withdrawals_disabled = v_wd_disabled,
    chat_disabled = COALESCE(p_chat_disabled, false),
    suspension_reason = CASE WHEN p_account_status = 'active' THEN NULL ELSE v_clean_reason END,
    suspended_at = CASE WHEN p_account_status = 'active' THEN NULL ELSE COALESCE(v_profile.suspended_at, now()) END,
    suspended_by = CASE WHEN p_account_status = 'active' THEN NULL ELSE v_admin_id END,
    restriction_reason = v_clean_reason,
    restriction_expires_at = p_expires_at,
    restriction_updated_by = v_admin_id,
    restriction_updated_at = now(),
    admin_notes = COALESCE(NULLIF(trim(COALESCE(p_admin_notes, '')), ''), v_profile.admin_notes),
    updated_at = now()
  WHERE id = p_user_id;

  -- Sync deposit/withdrawal toggles to player_wallets when changed by financial/super admin
  IF v_admin_role IN ('super_admin', 'finance_admin') THEN
    UPDATE public.player_wallets
    SET deposits_disabled = v_dep_disabled,
        withdrawals_disabled = v_wd_disabled,
        restriction_expires_at = p_expires_at,
        updated_at = now()
    WHERE user_id = p_user_id;
  END IF;

  v_new := jsonb_build_object(
    'account_status', p_account_status,
    'login_disabled', COALESCE(p_login_disabled, false),
    'tournament_access_disabled', COALESCE(p_tournament_access_disabled, false),
    'one_vs_one_disabled', COALESCE(p_one_vs_one_disabled, false),
    'deposits_disabled', v_dep_disabled,
    'withdrawals_disabled', v_wd_disabled,
    'chat_disabled', COALESCE(p_chat_disabled, false),
    'restriction_expires_at', p_expires_at
  );

  INSERT INTO public.user_restriction_history (
    user_id, admin_id, action_type, is_permanent, expires_at, reason, admin_notes, previous_state, new_state
  ) VALUES (
    p_user_id, v_admin_id,
    CASE
      WHEN p_account_status <> 'active' AND v_profile.account_status = 'active' THEN 'SUSPEND'
      WHEN p_account_status = 'active' AND v_profile.account_status <> 'active' THEN 'REACTIVATE'
      WHEN (p_login_disabled OR p_tournament_access_disabled OR p_one_vs_one_disabled OR v_dep_disabled OR v_wd_disabled OR p_chat_disabled) THEN 'RESTRICT'
      ELSE 'UNRESTRICT'
    END,
    p_expires_at IS NULL, p_expires_at, v_clean_reason, p_admin_notes, v_prev, v_new
  );

  INSERT INTO public.admin_audit_logs (
    admin_id, target_user_id, action, entity_type, previous_values, new_values, reason, status
  ) VALUES (
    v_admin_id, p_user_id, 'USER_RESTRICTIONS_UPDATED', 'profiles', v_prev, v_new, v_clean_reason, 'success'
  );

  RETURN jsonb_build_object('success', true);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.admin_set_user_restrictions(UUID, TEXT, BOOLEAN, BOOLEAN, BOOLEAN, BOOLEAN, BOOLEAN, BOOLEAN, TIMESTAMPTZ, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_user_restrictions(UUID, TEXT, BOOLEAN, BOOLEAN, BOOLEAN, BOOLEAN, BOOLEAN, BOOLEAN, TIMESTAMPTZ, TEXT, TEXT, UUID) TO service_role;

-- ------------------------------------------------------------------------------
-- 10. Global Financial Controls RPC
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_update_global_financial_controls(
  p_controls JSONB,
  p_reason TEXT,
  p_admin_id UUID DEFAULT NULL,
  p_approval_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_admin_id UUID;
  v_admin_role TEXT;
  v_prev JSONB;
  v_next JSONB;
  v_clean_reason TEXT := trim(COALESCE(p_reason, ''));
  v_adm RECORD;
BEGIN
  SELECT admin_id, admin_role INTO v_admin_id, v_admin_role
  FROM public._resolve_acting_admin(p_admin_id, ARRAY['super_admin', 'finance_admin']);

  IF length(v_clean_reason) < 3 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Reason is required for updating global financial controls.');
  END IF;

  SELECT value INTO v_prev FROM public.site_settings WHERE key = 'global_financial_controls';
  IF v_prev IS NULL THEN v_prev := '{}'::jsonb; END IF;

  -- Restrict Emergency Freeze & Maintenance Mode strictly to Super Admin (or approved dual-control)
  IF (
    ((p_controls ->> 'emergency_transaction_freeze')::boolean IS DISTINCT FROM COALESCE((v_prev ->> 'emergency_transaction_freeze')::boolean, false))
    OR ((p_controls ->> 'wallet_maintenance_mode')::boolean IS DISTINCT FROM COALESCE((v_prev ->> 'wallet_maintenance_mode')::boolean, false))
  ) AND v_admin_role <> 'super_admin' AND p_approval_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Only Super Admin (or approved Two-Person request) can toggle Emergency Freeze or Maintenance Mode.');
  END IF;

  v_next := v_prev || p_controls;

  INSERT INTO public.site_settings (key, value, updated_at)
  VALUES ('global_financial_controls', v_next, now())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();

  INSERT INTO public.financial_audit_logs (
    actor_id, action, target_type, target_id, previous_state, new_state, metadata
  ) VALUES (
    v_admin_id, 'UPDATE_GLOBAL_FINANCIAL_CONTROLS', 'site_settings', 'global_financial_controls',
    v_prev, v_next, jsonb_build_object('reason', v_clean_reason, 'approval_id', p_approval_id)
  );

  INSERT INTO public.admin_audit_logs (
    admin_id, action, entity_type, previous_values, new_values, reason, status
  ) VALUES (
    v_admin_id, 'GLOBAL_FINANCIAL_CONTROLS_UPDATED', 'site_settings', v_prev, v_next, v_clean_reason, 'success'
  );

  -- Notify active financial/super admins when enabled
  IF COALESCE((v_next ->> 'notify_admins_on_change')::boolean, true) THEN
    FOR v_adm IN
      SELECT id FROM public.admin_users WHERE is_active = true AND role IN ('super_admin', 'finance_admin')
    LOOP
      INSERT INTO public.player_notifications (user_id, title, message, type, action_url)
      VALUES (
        v_adm.id,
        'Global Financial Controls Updated',
        'Admin updated platform financial switches. Reason: ' || v_clean_reason,
        'financial',
        '/admin/finance'
      );
    END LOOP;
  END IF;

  RETURN jsonb_build_object('success', true, 'controls', v_next);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.admin_update_global_financial_controls(JSONB, TEXT, UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_update_global_financial_controls(JSONB, TEXT, UUID, UUID) TO service_role;

-- ------------------------------------------------------------------------------
-- 11. Reset & Recovery Center RPC (Super Admin Only, Dry-Run & Confirmation Phrase)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_reset_and_recovery_action(
  p_action TEXT,
  p_payload JSONB DEFAULT '{}'::jsonb,
  p_dry_run BOOLEAN DEFAULT true,
  p_confirmation_phrase TEXT DEFAULT NULL,
  p_reason TEXT DEFAULT '',
  p_admin_id UUID DEFAULT NULL,
  p_approval_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_admin_id UUID;
  v_clean_reason TEXT := trim(COALESCE(p_reason, ''));
  v_expected_phrase TEXT := 'CONFIRM-' || upper(replace(p_action, '_', '-'));
  v_snap_ref TEXT := 'SNAP-' || to_char(now(), 'YYYYMMDDHH24MISS') || '-' || upper(substr(gen_random_uuid()::text, 1, 6));
  v_before JSONB := '{}'::jsonb;
  v_summary JSONB := '{}'::jsonb;
  v_count INTEGER := 0;
  v_stale_hours INTEGER := GREATEST(1, COALESCE((p_payload ->> 'stale_hours')::integer, 72));
  v_rec RECORD;
  v_new_tx_ref TEXT;
  v_wallet RECORD;
  v_bal_after BIGINT;
  v_upi_exists BOOLEAN := false;
  v_sup_cnt INTEGER := 0;
BEGIN
  SELECT admin_id INTO v_admin_id
  FROM public._resolve_acting_admin(p_admin_id, ARRAY['super_admin']);

  IF length(v_clean_reason) < 5 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Mandatory explanation reason (min 5 chars) is required.');
  END IF;

  IF NOT p_dry_run THEN
    IF trim(COALESCE(p_confirmation_phrase, '')) <> v_expected_phrase THEN
      RETURN jsonb_build_object(
        'success', false,
        'error', format('Invalid confirmation phrase. Type exactly: %s', v_expected_phrase)
      );
    END IF;
    -- Enforce two-person approval if >= 2 active super_admins OR explicit co-signer approval requested
    SELECT count(*) INTO v_sup_cnt FROM public.admin_users WHERE is_active = true AND role = 'super_admin';
    IF v_sup_cnt >= 2 AND p_approval_id IS NULL THEN
      RETURN jsonb_build_object('success', false, 'error', 'Dual Super Admin approval is required before live recovery execution.');
    END IF;
  END IF;

  IF p_action = 'recalculate_wallet_stats' THEN
    WITH calc AS (
      SELECT
        pw.id, pw.user_id,
        pw.total_deposited_paise AS old_dep,
        pw.total_spent_paise AS old_spent,
        pw.total_earnings_paise AS old_earn,
        GREATEST(pw.total_deposited_paise, COALESCE(dep.dep_paise, 0))::BIGINT AS new_dep,
        GREATEST(0, COALESCE(tx.spent_paise, 0) - COALESCE(tx.refund_paise, 0))::BIGINT AS new_spent,
        COALESCE(tx.earn_paise, 0)::BIGINT AS new_earn
      FROM public.player_wallets pw
      LEFT JOIN (
        SELECT user_id, SUM(amount_paise) AS dep_paise FROM public.wallet_deposits WHERE status = 'approved' GROUP BY user_id
      ) dep ON dep.user_id = pw.user_id
      LEFT JOIN (
        SELECT wallet_id,
          SUM(CASE WHEN transaction_type IN ('TOURNAMENT_ENTRY_FEE','ONE_VS_ONE_ENTRY_FEE') AND status='completed' THEN amount_paise ELSE 0 END) AS spent_paise,
          SUM(CASE WHEN transaction_type IN ('TOURNAMENT_ENTRY_REFUND','ONE_VS_ONE_ENTRY_REFUND') AND reference_type<>'payout' AND status='completed' THEN amount_paise ELSE 0 END) AS refund_paise,
          SUM(CASE WHEN transaction_type IN ('TOURNAMENT_PRIZE','ONE_VS_ONE_PRIZE','MATCH_WIN_PRIZE','BONUS_REWARD') AND status='completed' THEN amount_paise ELSE 0 END) AS earn_paise
        FROM public.wallet_transactions GROUP BY wallet_id
      ) tx ON tx.wallet_id = pw.id
    )
    SELECT count(*), COALESCE(jsonb_agg(jsonb_build_object(
      'user_id', user_id, 'old_spent', old_spent, 'new_spent', new_spent, 'old_earnings', old_earn, 'new_earnings', new_earn
    )), '[]'::jsonb)
    INTO v_count, v_before
    FROM calc
    WHERE old_spent <> new_spent OR old_earn <> new_earn;

    v_summary := jsonb_build_object('affected_wallets', v_count, 'preview', v_before);

    IF NOT p_dry_run AND v_count > 0 THEN
      WITH calc AS (
        SELECT
          pw.id,
          GREATEST(0, COALESCE(tx.spent_paise, 0) - COALESCE(tx.refund_paise, 0))::BIGINT AS new_spent,
          COALESCE(tx.earn_paise, 0)::BIGINT AS new_earn
        FROM public.player_wallets pw
        LEFT JOIN (
          SELECT wallet_id,
            SUM(CASE WHEN transaction_type IN ('TOURNAMENT_ENTRY_FEE','ONE_VS_ONE_ENTRY_FEE') AND status='completed' THEN amount_paise ELSE 0 END) AS spent_paise,
            SUM(CASE WHEN transaction_type IN ('TOURNAMENT_ENTRY_REFUND','ONE_VS_ONE_ENTRY_REFUND') AND reference_type<>'payout' AND status='completed' THEN amount_paise ELSE 0 END) AS refund_paise,
            SUM(CASE WHEN transaction_type IN ('TOURNAMENT_PRIZE','ONE_VS_ONE_PRIZE','MATCH_WIN_PRIZE','BONUS_REWARD') AND status='completed' THEN amount_paise ELSE 0 END) AS earn_paise
          FROM public.wallet_transactions GROUP BY wallet_id
        ) tx ON tx.wallet_id = pw.id
      )
      UPDATE public.player_wallets pw
      SET total_spent_paise = calc.new_spent,
          total_earnings_paise = calc.new_earn,
          updated_at = now()
      FROM calc
      WHERE pw.id = calc.id AND (pw.total_spent_paise <> calc.new_spent OR pw.total_earnings_paise <> calc.new_earn);
    END IF;

  ELSIF p_action = 'reconcile_wallet_balances' THEN
    -- Safely reconciles locked_balance_paise ONLY against active wallet redemption payouts (never overwrites available_balance_paise!)
    WITH rec AS (
      SELECT
        pw.id, pw.user_id, pw.locked_balance_paise AS old_locked,
        COALESCE(SUM(pt.amount_paise), 0)::BIGINT AS expected_locked
      FROM public.player_wallets pw
      LEFT JOIN public.payout_transactions pt
        ON pt.player_id = pw.user_id AND pt.prize_distribution_id IS NULL
        AND pt.payout_status IN ('PENDING', 'PENDING_APPROVAL', 'APPROVED', 'PROCESSING')
      GROUP BY pw.id
    )
    SELECT count(*), COALESCE(jsonb_agg(jsonb_build_object(
      'user_id', user_id, 'old_locked_paise', old_locked, 'expected_locked_paise', expected_locked
    )), '[]'::jsonb)
    INTO v_count, v_before
    FROM rec WHERE old_locked <> expected_locked;

    v_summary := jsonb_build_object('mismatched_locked_wallets', v_count, 'preview', v_before);
    IF NOT p_dry_run AND v_count > 0 THEN
      WITH rec AS (
        SELECT pw.id, COALESCE(SUM(pt.amount_paise), 0)::BIGINT AS expected_locked
        FROM public.player_wallets pw
        LEFT JOIN public.payout_transactions pt
          ON pt.player_id = pw.user_id AND pt.prize_distribution_id IS NULL
          AND pt.payout_status IN ('PENDING', 'PENDING_APPROVAL', 'APPROVED', 'PROCESSING')
        GROUP BY pw.id
      )
      UPDATE public.player_wallets pw
      SET locked_balance_paise = rec.expected_locked, updated_at = now()
      FROM rec WHERE pw.id = rec.id AND pw.locked_balance_paise <> rec.expected_locked;
    END IF;

  ELSIF p_action = 'resolve_stale_deposits' THEN
    SELECT count(*), COALESCE(jsonb_agg(jsonb_build_object('id', id, 'deposit_reference', deposit_reference, 'amount_inr', amount_inr)), '[]'::jsonb)
    INTO v_count, v_before
    FROM public.wallet_deposits
    WHERE status IN ('pending', 'under_review')
      AND created_at < now() - make_interval(hours => v_stale_hours);

    v_summary := jsonb_build_object('stale_deposits_count', v_count, 'stale_hours', v_stale_hours, 'preview', v_before);
    IF NOT p_dry_run AND v_count > 0 THEN
      UPDATE public.wallet_deposits
      SET status = 'cancelled',
          rejection_reason = 'Resolved as stale by Super Admin: ' || v_clean_reason,
          reviewed_by = v_admin_id,
          reviewed_at = now(),
          updated_at = now()
      WHERE status IN ('pending', 'under_review')
        AND created_at < now() - make_interval(hours => v_stale_hours);
    END IF;

  ELSIF p_action = 'resolve_stale_payouts' THEN
    -- Only cancels stale PENDING wallet redemptions (prize_distribution_id IS NULL) and safely restores locked funds
    SELECT count(*), COALESCE(jsonb_agg(jsonb_build_object('id', id, 'payout_reference', payout_reference, 'amount_inr', amount_inr)), '[]'::jsonb)
    INTO v_count, v_before
    FROM public.payout_transactions
    WHERE payout_status = 'PENDING'
      AND prize_distribution_id IS NULL
      AND created_at < now() - make_interval(hours => v_stale_hours);

    v_summary := jsonb_build_object('stale_payouts_count', v_count, 'stale_hours', v_stale_hours, 'preview', v_before);
    IF NOT p_dry_run AND v_count > 0 THEN
      FOR v_rec IN
        SELECT * FROM public.payout_transactions
        WHERE payout_status = 'PENDING' AND prize_distribution_id IS NULL
          AND created_at < now() - make_interval(hours => v_stale_hours)
        FOR UPDATE
      LOOP
        SELECT * INTO v_wallet FROM public.player_wallets WHERE user_id = v_rec.player_id FOR UPDATE;
        IF FOUND THEN
          v_bal_after := v_wallet.available_balance_paise + v_rec.amount_paise;
          UPDATE public.player_wallets
          SET locked_balance_paise = GREATEST(0, locked_balance_paise - LEAST(locked_balance_paise, v_rec.amount_paise)),
              available_balance_paise = v_bal_after,
              updated_at = now()
          WHERE id = v_wallet.id;

          v_new_tx_ref := 'TX-PO-STALE-' || to_char(now(), 'YYYYMMDD') || '-' || upper(substr(v_rec.id::text, 1, 8));
          INSERT INTO public.wallet_transactions (
            transaction_ref, wallet_id, user_id, transaction_type, amount_paise, amount_inr,
            status, reference_type, reference_id, description, idempotency_key, balance_after_paise, created_by
          ) VALUES (
            v_new_tx_ref, v_wallet.id, v_rec.player_id, 'PAYOUT_REVERSAL', v_rec.amount_paise, v_rec.amount_inr,
            'completed', 'payout', v_rec.id::text,
            'Stale payout reversal: ' || v_clean_reason, 'stale-po-rev-' || v_rec.id::text, v_bal_after, v_admin_id
          ) ON CONFLICT (idempotency_key) DO NOTHING;
        END IF;

        UPDATE public.payout_transactions
        SET payout_status = 'FAILED',
            failure_reason = 'Stale payout resolved & refunded: ' || v_clean_reason,
            processed_by = v_admin_id,
            updated_at = now()
        WHERE id = v_rec.id;
      END LOOP;
    END IF;

  ELSIF p_action = 'reset_wallet_limits' THEN
    SELECT count(*) INTO v_count
    FROM public.player_wallets
    WHERE daily_deposit_limit_paise IS NOT NULL OR monthly_deposit_limit_paise IS NOT NULL
       OR daily_withdrawal_limit_paise IS NOT NULL OR monthly_withdrawal_limit_paise IS NOT NULL;
    v_summary := jsonb_build_object('wallets_with_custom_limits', v_count);
    IF NOT p_dry_run THEN
      UPDATE public.player_wallets
      SET daily_deposit_limit_paise = NULL, monthly_deposit_limit_paise = NULL,
          daily_withdrawal_limit_paise = NULL, monthly_withdrawal_limit_paise = NULL,
          updated_at = now()
      WHERE daily_deposit_limit_paise IS NOT NULL OR monthly_deposit_limit_paise IS NOT NULL
         OR daily_withdrawal_limit_paise IS NOT NULL OR monthly_withdrawal_limit_paise IS NOT NULL;
    END IF;

  ELSIF p_action = 'reset_upi_rotation' THEN
    SELECT EXISTS(SELECT 1 FROM pg_tables WHERE schemaname='public' AND tablename='upi_accounts') INTO v_upi_exists;
    SELECT value INTO v_before FROM public.site_settings WHERE key = 'wallet_payment_settings';
    v_summary := jsonb_build_object('has_upi_accounts_table', v_upi_exists, 'current_wallet_payment_settings', COALESCE(v_before, '{}'::jsonb));
    IF NOT p_dry_run THEN
      IF v_upi_exists THEN
        EXECUTE 'UPDATE public.upi_accounts SET verified_transactions_count = 0, updated_at = now()';
      END IF;
      INSERT INTO public.site_settings (key, value, updated_at)
      VALUES ('upi_rotation_state', jsonb_build_object('cycle_counter', 0, 'last_reset_at', now(), 'last_reset_by', v_admin_id, 'reason', v_clean_reason), now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
    END IF;

  ELSIF p_action = 'restore_eligible_restrictions' THEN
    SELECT count(*), COALESCE(jsonb_agg(jsonb_build_object('user_id', id, 'expired_at', restriction_expires_at)), '[]'::jsonb)
    INTO v_count, v_before
    FROM public.profiles
    WHERE restriction_expires_at IS NOT NULL AND restriction_expires_at <= now()
      AND (account_status <> 'active' OR login_disabled OR tournament_access_disabled OR one_vs_one_disabled OR deposits_disabled OR withdrawals_disabled OR chat_disabled);

    v_summary := jsonb_build_object('eligible_expired_accounts', v_count, 'preview', v_before);
    IF NOT p_dry_run AND v_count > 0 THEN
      FOR v_rec IN
        SELECT * FROM public.profiles
        WHERE restriction_expires_at IS NOT NULL AND restriction_expires_at <= now()
          AND (account_status <> 'active' OR login_disabled OR tournament_access_disabled OR one_vs_one_disabled OR deposits_disabled OR withdrawals_disabled OR chat_disabled)
        FOR UPDATE
      LOOP
        UPDATE public.profiles
        SET account_status = 'active', login_disabled = false, tournament_access_disabled = false,
            one_vs_one_disabled = false, deposits_disabled = false, withdrawals_disabled = false,
            chat_disabled = false, suspension_reason = NULL, suspended_at = NULL, suspended_by = NULL,
            restriction_reason = NULL, restriction_expires_at = NULL, restriction_updated_by = v_admin_id,
            restriction_updated_at = now(), updated_at = now()
        WHERE id = v_rec.id;

        UPDATE public.player_wallets
        SET status = 'active', deposits_disabled = false, withdrawals_disabled = false,
            freeze_reason = NULL, frozen_at = NULL, frozen_by = NULL, restriction_expires_at = NULL, updated_at = now()
        WHERE user_id = v_rec.id;

        INSERT INTO public.user_restriction_history (
          user_id, admin_id, action_type, is_permanent, reason, previous_state, new_state
        ) VALUES (
          v_rec.id, v_admin_id, 'EXPIRE_RESTORE', true, 'Expired restriction restored: ' || v_clean_reason,
          jsonb_build_object('account_status', v_rec.account_status, 'expired_at', v_rec.restriction_expires_at),
          jsonb_build_object('account_status', 'active')
        );
      END LOOP;
    END IF;

  ELSIF p_action = 'reverse_admin_adjustment' THEN
    SELECT wt.* INTO v_rec
    FROM public.wallet_transactions wt
    WHERE wt.id = (p_payload ->> 'transaction_id')::uuid
      AND wt.transaction_type IN ('ADMIN_CREDIT', 'ADMIN_DEBIT');
    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', false, 'error', 'Original ADMIN_CREDIT or ADMIN_DEBIT transaction not found.');
    END IF;
    v_summary := jsonb_build_object(
      'original_tx_ref', v_rec.transaction_ref,
      'original_type', v_rec.transaction_type,
      'amount_paise', v_rec.amount_paise,
      'user_id', v_rec.user_id,
      'compensating_direction', CASE WHEN v_rec.transaction_type = 'ADMIN_CREDIT' THEN 'debit' ELSE 'credit' END
    );
    IF NOT p_dry_run THEN
      RETURN public.admin_execute_wallet_adjustment(
        v_rec.user_id,
        CASE WHEN v_rec.transaction_type = 'ADMIN_CREDIT' THEN 'debit' ELSE 'credit' END,
        v_rec.amount_paise,
        'Compensating reversal of ' || v_rec.transaction_ref || ': ' || v_clean_reason,
        'rev-' || v_rec.id::text,
        v_admin_id,
        COALESCE(p_approval_id, gen_random_uuid())
      );
    END IF;

  ELSE
    RETURN jsonb_build_object('success', false, 'error', 'Unsupported recovery action: ' || p_action);
  END IF;

  IF NOT p_dry_run THEN
    INSERT INTO public.admin_recovery_snapshots (
      snapshot_ref, action_type, executed_by, approval_id, reason, before_snapshot, after_summary
    ) VALUES (
      v_snap_ref, p_action, v_admin_id, p_approval_id, v_clean_reason, COALESCE(v_before, '{}'::jsonb), v_summary
    );
    INSERT INTO public.financial_audit_logs (
      actor_id, action, target_type, target_id, previous_state, new_state, metadata
    ) VALUES (
      v_admin_id, 'RECOVERY_' || upper(p_action), 'system_recovery', v_snap_ref, COALESCE(v_before, '{}'::jsonb), v_summary, jsonb_build_object('reason', v_clean_reason)
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'dry_run', p_dry_run,
    'expected_confirmation_phrase', v_expected_phrase,
    'snapshot_ref', CASE WHEN p_dry_run THEN NULL ELSE v_snap_ref END,
    'summary', v_summary
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.admin_reset_and_recovery_action(TEXT, JSONB, BOOLEAN, TEXT, TEXT, UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_reset_and_recovery_action(TEXT, JSONB, BOOLEAN, TEXT, TEXT, UUID, UUID) TO service_role;

-- ------------------------------------------------------------------------------
-- 12. Two-Person Approval Workflow RPCs (Strict approver_id <> requester_id)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_create_approval_request(
  p_action_type TEXT,
  p_target_user_id UUID DEFAULT NULL,
  p_payload JSONB DEFAULT '{}'::jsonb,
  p_dry_run_preview JSONB DEFAULT '{}'::jsonb,
  p_reason TEXT DEFAULT '',
  p_admin_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_admin_id UUID;
  v_admin_role TEXT;
  v_scope TEXT;
  v_ref TEXT;
  v_id UUID;
BEGIN
  SELECT admin_id, admin_role INTO v_admin_id, v_admin_role
  FROM public._resolve_acting_admin(p_admin_id, ARRAY['super_admin', 'finance_admin']);

  IF length(trim(COALESCE(p_reason, ''))) < 5 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Reason (min 5 characters) is required for approval requests.');
  END IF;

  v_scope := CASE
    WHEN p_action_type IN ('RECOVERY_RESET', 'GLOBAL_FINANCIAL_CONTROLS') THEN 'super_admin'
    ELSE 'financial'
  END;
  v_ref := 'APR-' || to_char(now(), 'YYYYMMDD') || '-' || upper(substr(gen_random_uuid()::text, 1, 6));

  INSERT INTO public.admin_approval_requests (
    request_ref, action_type, target_user_id, requester_id, requester_role,
    required_approver_scope, status, payload, dry_run_preview, reason
  ) VALUES (
    v_ref, p_action_type, p_target_user_id, v_admin_id, v_admin_role,
    v_scope, 'pending', COALESCE(p_payload, '{}'::jsonb), COALESCE(p_dry_run_preview, '{}'::jsonb), trim(p_reason)
  ) RETURNING id INTO v_id;

  INSERT INTO public.admin_audit_logs (
    admin_id, target_user_id, action, entity_type, details, reason, status
  ) VALUES (
    v_admin_id, p_target_user_id, 'APPROVAL_REQUEST_CREATED', 'admin_approval_requests',
    jsonb_build_object('request_id', v_id, 'request_ref', v_ref, 'action_type', p_action_type),
    trim(p_reason), 'success'
  );

  RETURN jsonb_build_object('success', true, 'request_id', v_id, 'request_ref', v_ref);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.admin_create_approval_request(TEXT, UUID, JSONB, JSONB, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_create_approval_request(TEXT, UUID, JSONB, JSONB, TEXT, UUID) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_review_and_execute_approval(
  p_request_id UUID,
  p_decision TEXT,
  p_decision_notes TEXT DEFAULT NULL,
  p_confirmation_phrase TEXT DEFAULT NULL,
  p_admin_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_approver_id UUID;
  v_approver_role TEXT;
  v_req RECORD;
  v_exec_res JSONB := '{}'::jsonb;
  v_super_count INTEGER := 0;
BEGIN
  SELECT admin_id, admin_role INTO v_approver_id, v_approver_role
  FROM public._resolve_acting_admin(p_admin_id, ARRAY['super_admin', 'finance_admin']);

  IF p_decision NOT IN ('approve', 'reject') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Decision must be approve or reject.');
  END IF;

  SELECT * INTO v_req
  FROM public.admin_approval_requests
  WHERE id = p_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Approval request not found.');
  END IF;
  IF v_req.status <> 'pending' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Approval request is already ' || v_req.status || '.');
  END IF;
  IF v_req.expires_at <= now() THEN
    UPDATE public.admin_approval_requests SET status = 'expired' WHERE id = p_request_id;
    RETURN jsonb_build_object('success', false, 'error', 'Approval request has expired.');
  END IF;
  IF v_approver_id = v_req.requester_id THEN
    RETURN jsonb_build_object('success', false, 'error', 'Two-Person Rule Violation: Requester cannot approve their own request.');
  END IF;

  IF p_decision = 'approve' AND v_req.required_approver_scope = 'super_admin' THEN
    SELECT count(*) INTO v_super_count FROM public.admin_users WHERE is_active = true AND role = 'super_admin';
    -- Enforce strict super_admin when >= 2 super admins exist; if sole super_admin requested, require distinct finance_admin co-signer
    IF v_super_count >= 2 AND v_approver_role <> 'super_admin' THEN
      RETURN jsonb_build_object('success', false, 'error', 'Forbidden: Requires a second Super Admin to approve this operation.');
    END IF;
  END IF;

  IF p_decision = 'reject' THEN
    UPDATE public.admin_approval_requests
    SET status = 'rejected', approver_id = v_approver_id, approver_role = v_approver_role,
        decision_notes = p_decision_notes, decided_at = now()
    WHERE id = p_request_id;
    RETURN jsonb_build_object('success', true, 'status', 'rejected');
  END IF;

  -- Execute Approved Payload Atomically
  IF v_req.action_type IN ('WALLET_CREDIT', 'WALLET_DEBIT') THEN
    v_exec_res := public.admin_execute_wallet_adjustment(
      v_req.target_user_id,
      CASE WHEN v_req.action_type = 'WALLET_CREDIT' THEN 'credit' ELSE 'debit' END,
      (v_req.payload ->> 'amount_paise')::bigint,
      v_req.reason,
      'apr-' || v_req.id::text,
      v_approver_id,
      v_req.id
    );
  ELSIF v_req.action_type = 'GLOBAL_FINANCIAL_CONTROLS' THEN
    v_exec_res := public.admin_update_global_financial_controls(
      v_req.payload -> 'controls', v_req.reason, v_approver_id, v_req.id
    );
  ELSIF v_req.action_type = 'RECOVERY_RESET' THEN
    v_exec_res := public.admin_reset_and_recovery_action(
      v_req.payload ->> 'action',
      v_req.payload -> 'payload',
      false,
      p_confirmation_phrase,
      v_req.reason,
      v_req.requester_id,
      v_req.id
    );
  ELSE
    RETURN jsonb_build_object('success', false, 'error', 'Unsupported approved action type.');
  END IF;

  IF COALESCE((v_exec_res ->> 'success')::boolean, false) = false THEN
    RETURN v_exec_res;
  END IF;

  UPDATE public.admin_approval_requests
  SET status = 'executed', approver_id = v_approver_id, approver_role = v_approver_role,
      decision_notes = p_decision_notes, decided_at = now(),
      executed_by = v_approver_id, executed_at = now(), execution_result = v_exec_res
  WHERE id = p_request_id;

  RETURN jsonb_build_object('success', true, 'status', 'executed', 'execution_result', v_exec_res);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.admin_review_and_execute_approval(UUID, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_review_and_execute_approval(UUID, TEXT, TEXT, TEXT, UUID) TO service_role;


-- Ensure PostgREST refreshes schema cache immediately for newly added RPCs
NOTIFY pgrst, 'reload schema';
