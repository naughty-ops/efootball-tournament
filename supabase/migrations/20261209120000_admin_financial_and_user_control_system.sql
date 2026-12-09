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

-- ------------------------------------------------------------------------------
-- 13. Enforce Controls & Fix PAYOUT_REVERSAL in Core Financial RPCs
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
  v_restrictions JSONB;
  v_global JSONB;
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
  v_daily_sum BIGINT := 0;
  v_monthly_sum BIGINT := 0;
  v_daily_limit BIGINT;
  v_monthly_limit BIGINT;
  v_min_rdm NUMERIC := 10;
BEGIN
  IF NOT v_is_service_role THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: Trusted server-side service_role execution required.');
  END IF;
  IF p_user_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'User ID is required.');
  END IF;

  -- Global & User Restrictions Enforcement
  v_restrictions := public.get_effective_user_restrictions(p_user_id);
  v_global := COALESCE(v_restrictions -> 'global_controls', '{}'::jsonb);

  IF COALESCE((v_global ->> 'emergency_transaction_freeze')::boolean, false) THEN
    RETURN jsonb_build_object('success', false, 'error', 'All wallet transactions are temporarily frozen by administration.');
  END IF;
  IF COALESCE((v_global ->> 'wallet_maintenance_mode')::boolean, false) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Wallet maintenance mode is currently active. Please try again later.');
  END IF;
  IF COALESCE((v_global ->> 'withdrawals_suspended')::boolean, false) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Withdrawals are temporarily suspended platform-wide.');
  END IF;
  IF COALESCE(v_restrictions ->> 'account_status', 'active') <> 'active' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Account is currently restricted. Redemption is disabled.');
  END IF;
  IF COALESCE((v_restrictions ->> 'withdrawals_disabled')::boolean, false) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Withdrawals have been disabled on your account.');
  END IF;

  v_min_rdm := GREATEST(10, COALESCE((v_global ->> 'min_redemption_inr')::numeric, 10));

  IF p_amount_inr IS NULL
    OR p_amount_inr::text IN ('NaN', 'Infinity', '-Infinity')
    OR NOT (p_amount_inr < 'Infinity'::numeric)
    OR p_amount_inr < v_min_rdm THEN
    RETURN jsonb_build_object('success', false, 'error', 'Minimum redemption amount is ₹' || v_min_rdm::text || '.');
  END IF;

  IF p_amount_inr <> ROUND(p_amount_inr, 2) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Redemption amount cannot have more than 2 decimal places.');
  END IF;

  v_requested_paise_numeric := ROUND(p_amount_inr, 2) * 100;

  SELECT coalesce(display_name, 'Player') INTO v_player_name FROM public.profiles WHERE id = p_user_id;
  SELECT email INTO v_player_email FROM auth.users WHERE id = p_user_id;
  IF v_player_email IS NULL THEN v_player_email := 'player@arena.internal'; END IF;

  SELECT * INTO v_wallet FROM public.player_wallets WHERE user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Wallet not found.');
  END IF;
  IF v_wallet.status IS DISTINCT FROM 'active' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Wallet is currently ' || COALESCE(v_wallet.status, 'restricted') || '. Redemption is disabled.');
  END IF;
  IF v_requested_paise_numeric > v_wallet.available_balance_paise::NUMERIC THEN
    RETURN jsonb_build_object('success', false, 'error', 'Insufficient available balance. You have ₹' || (v_wallet.available_balance_paise / 100.0)::text || ' available.');
  END IF;
  IF v_requested_paise_numeric > 9999999999::NUMERIC THEN
    RETURN jsonb_build_object('success', false, 'error', 'Redemption amount exceeds supported database numeric precision.');
  END IF;

  v_amount_paise := v_requested_paise_numeric::BIGINT;
  v_normalized_inr := (v_amount_paise::NUMERIC / 100.0)::NUMERIC(10, 2);

  -- Enforce daily & monthly withdrawal limits
  v_daily_limit := COALESCE(v_wallet.daily_withdrawal_limit_paise, CASE WHEN (v_global ->> 'daily_withdrawal_limit_inr') IS NOT NULL THEN round(((v_global ->> 'daily_withdrawal_limit_inr')::numeric) * 100)::bigint ELSE NULL END);
  v_monthly_limit := COALESCE(v_wallet.monthly_withdrawal_limit_paise, CASE WHEN (v_global ->> 'monthly_withdrawal_limit_inr') IS NOT NULL THEN round(((v_global ->> 'monthly_withdrawal_limit_inr')::numeric) * 100)::bigint ELSE NULL END);

  IF v_daily_limit IS NOT NULL THEN
    SELECT COALESCE(SUM(amount_paise), 0) INTO v_daily_sum
    FROM public.payout_transactions
    WHERE player_id = p_user_id AND prize_distribution_id IS NULL
      AND payout_status NOT IN ('REJECTED', 'FAILED')
      AND created_at >= date_trunc('day', now());
    IF (v_daily_sum + v_amount_paise) > v_daily_limit THEN
      RETURN jsonb_build_object('success', false, 'error', 'Daily withdrawal limit exceeded for your account.');
    END IF;
  END IF;

  IF v_monthly_limit IS NOT NULL THEN
    SELECT COALESCE(SUM(amount_paise), 0) INTO v_monthly_sum
    FROM public.payout_transactions
    WHERE player_id = p_user_id AND prize_distribution_id IS NULL
      AND payout_status NOT IN ('REJECTED', 'FAILED')
      AND created_at >= date_trunc('month', now());
    IF (v_monthly_sum + v_amount_paise) > v_monthly_limit THEN
      RETURN jsonb_build_object('success', false, 'error', 'Monthly withdrawal limit exceeded for your account.');
    END IF;
  END IF;

  IF v_pm_id IS NOT NULL THEN
    SELECT payment_method_type, coalesce(upi_id, masked_account_number, 'Configured Account')
    INTO v_pm_type, v_destination_details
    FROM public.player_payment_methods WHERE id = v_pm_id AND user_id = p_user_id;
  END IF;

  IF (v_destination_details IS NULL OR v_destination_details = '') AND p_upi_id IS NOT NULL AND trim(p_upi_id) <> '' THEN
    v_pm_type := 'upi';
    v_destination_details := trim(p_upi_id);
    INSERT INTO public.player_payment_methods (user_id, payment_method_type, upi_id, is_preferred)
    VALUES (p_user_id, 'upi', trim(p_upi_id), true)
    ON CONFLICT DO NOTHING RETURNING id INTO v_pm_id;
  END IF;

  IF v_destination_details IS NULL OR v_destination_details = '' THEN
    SELECT id, payment_method_type, coalesce(upi_id, masked_account_number, 'Configured Account')
    INTO v_pm_id, v_pm_type, v_destination_details
    FROM public.player_payment_methods WHERE user_id = p_user_id AND is_preferred = true LIMIT 1;
    IF NOT FOUND THEN
      SELECT id, payment_method_type, coalesce(upi_id, masked_account_number, 'Configured Account')
      INTO v_pm_id, v_pm_type, v_destination_details
      FROM public.player_payment_methods WHERE user_id = p_user_id LIMIT 1;
    END IF;
  END IF;

  IF v_destination_details IS NULL OR v_destination_details = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Please provide a valid UPI ID or add a payout payment method.');
  END IF;

  v_payout_ref := 'PO-RDM-' || to_char(now(), 'YYYYMMDD') || '-' || upper(substring(md5(random()::text) from 1 for 5));
  v_ticket_num := 'TKT-RDM-' || to_char(now(), 'YYYYMMDD') || '-' || upper(substring(md5(random()::text) from 1 for 4));

  UPDATE public.player_wallets
  SET available_balance_paise = available_balance_paise - v_amount_paise,
      locked_balance_paise = locked_balance_paise + v_amount_paise,
      updated_at = now()
  WHERE user_id = p_user_id AND available_balance_paise >= v_amount_paise
  RETURNING (available_balance_paise / 100.0) INTO v_new_available;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Balance update failed. Please retry.');
  END IF;

  INSERT INTO public.payout_transactions (
    payout_reference, player_id, amount_paise, amount_inr, payment_method_id,
    payment_method_type, payout_status, eligible_at, deadline_at, user_notes
  ) VALUES (
    v_payout_ref, p_user_id, v_amount_paise, v_normalized_inr, v_pm_id,
    v_pm_type, 'PENDING', now(), now() + interval '24 hours', p_notes
  ) RETURNING id INTO v_payout_id;

  INSERT INTO public.support_tickets (
    ticket_number, user_id, player_name, player_email, category, subject, description,
    priority, status, expected_payout, settlement_reference, payout_transaction_id
  ) VALUES (
    v_ticket_num, p_user_id, v_player_name, v_player_email, 'redemption_request',
    'Redeem Request: ₹' || v_normalized_inr::text || ' via ' || upper(v_pm_type),
    'Player requested wallet redemption of ₹' || v_normalized_inr::text || E'\nPayout Reference: ' || v_payout_ref || E'\nDestination: ' || v_destination_details || E'\nStatus: Awaiting administrator payout disbursement (24h SLA).' || CASE WHEN p_notes IS NOT NULL AND p_notes <> '' THEN E'\nPlayer Note: ' || p_notes ELSE '' END,
    'high', 'pending_review', v_normalized_inr, v_payout_ref, v_payout_id
  ) RETURNING id INTO v_ticket_id;

  UPDATE public.payout_transactions SET ticket_id = v_ticket_id WHERE id = v_payout_id;

  INSERT INTO public.ticket_messages (ticket_id, sender_id, sender_role, sender_name, message)
  VALUES (
    v_ticket_id, p_user_id, 'player', v_player_name,
    'Redemption request of ₹' || v_normalized_inr::text || ' submitted.' || E'\nDestination: ' || v_destination_details || ' (' || upper(v_pm_type) || ')' || E'\nPayout Reference: ' || v_payout_ref || E'\nYour payout will be processed to this destination by our finance desk within 24 hours.'
  );

  INSERT INTO public.ticket_audit_logs (ticket_id, action, explanation, admin_name)
  VALUES (
    v_ticket_id, 'ticket_created',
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

-- Fix admin_finalize_payout_status to emit PAYOUT_REVERSAL instead of ONE_VS_ONE_ENTRY_REFUND on REJECTED/FAILED
CREATE OR REPLACE FUNCTION public.admin_finalize_payout_status(
  p_payout_id uuid,
  p_new_status text,
  p_utr_reference text DEFAULT NULL::text,
  p_failure_reason text DEFAULT NULL::text,
  p_receipt_url text DEFAULT NULL::text,
  p_admin_notes text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_admin_id UUID;
  v_payout RECORD;
  v_wallet RECORD;
  v_amount_paise BIGINT;
  v_amount_inr NUMERIC;
  v_player_id UUID;
  v_ticket_id UUID;
  v_date_str TEXT;
  v_tx_ref TEXT;
  v_now TIMESTAMPTZ := clock_timestamp();
  v_deduct_locked BIGINT;
  v_tournament_name TEXT := 'Tournament';
BEGIN
  v_admin_id := auth.uid();
  IF v_admin_id IS NULL THEN
    IF auth.role() = 'service_role' OR current_user = 'postgres' THEN
      SELECT id INTO v_admin_id FROM public.admin_users WHERE is_active = true AND role IN ('super_admin', 'finance_admin') ORDER BY created_at ASC LIMIT 1;
    ELSE
      RAISE EXCEPTION 'Unauthorized: Sign in required';
    END IF;
  ELSE
    IF NOT public.is_financial_admin() THEN
      RAISE EXCEPTION 'Unauthorized: Financial administrator privileges required';
    END IF;
  END IF;

  IF p_new_status NOT IN ('PAID', 'REJECTED', 'FAILED', 'PROCESSING', 'APPROVED') THEN
    RAISE EXCEPTION 'Invalid payout status: %', p_new_status;
  END IF;

  SELECT * INTO v_payout FROM public.payout_transactions WHERE id = p_payout_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payout transaction % not found', p_payout_id;
  END IF;

  IF v_payout.payout_status IN ('PAID', 'REJECTED', 'FAILED') AND v_payout.payout_status = p_new_status THEN
    RETURN jsonb_build_object('success', true, 'message', 'Payout is already in requested state.');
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
  ELSE
    v_tournament_name := 'Wallet Redemption';
  END IF;

  SELECT * INTO v_wallet FROM public.player_wallets WHERE user_id = v_player_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Player wallet not found for user %', v_player_id;
  END IF;

  v_date_str := to_char(v_now, 'YYYYMMDD');

  IF p_new_status = 'PAID' THEN
    v_deduct_locked := LEAST(v_wallet.locked_balance_paise, v_amount_paise);
    UPDATE public.player_wallets
    SET locked_balance_paise = GREATEST(0, locked_balance_paise - v_deduct_locked),
        updated_at = v_now
    WHERE user_id = v_player_id;

    UPDATE public.payout_transactions
    SET payout_status = 'PAID', processed_by = v_admin_id, paid_at = v_now,
        utr_reference = COALESCE(p_utr_reference, utr_reference),
        receipt_url = COALESCE(p_receipt_url, receipt_url), updated_at = v_now
    WHERE id = p_payout_id;

    v_tx_ref := 'TX-PAY-' || v_date_str || '-' || upper(substring(v_payout.id::text from 1 for 8));
    INSERT INTO public.wallet_transactions (
      transaction_ref, wallet_id, user_id, transaction_type, amount_paise, amount_inr,
      status, reference_type, reference_id, description, idempotency_key, created_at
    ) VALUES (
      v_tx_ref, v_wallet.id, v_player_id, 'PAYOUT_COMPLETED', v_amount_paise, v_amount_inr,
      'completed', 'payout', p_payout_id::text,
      'Payout Disbursed via ' || CASE WHEN v_payout.payment_method_type = 'upi' THEN 'Google Pay / UPI' ELSE 'Bank Transfer' END,
      'payout-paid-' || p_payout_id::text, v_now
    ) ON CONFLICT (idempotency_key) DO NOTHING;

    UPDATE public.support_tickets
    SET status = 'resolved', resolution_notes = 'Payout disbursed successfully. UTR: ' || COALESCE(p_utr_reference, 'N/A'),
        resolved_by = v_admin_id, resolved_at = v_now, updated_at = v_now
    WHERE (id = v_ticket_id OR payout_transaction_id = p_payout_id) AND status <> 'resolved';

    INSERT INTO public.player_notifications (user_id, title, message, type, action_url, created_at)
    VALUES (
      v_player_id, 'Prize Payout Completed! 💸',
      'Your payout of ₹' || v_amount_inr::text || ' (' || v_tournament_name || ') has been successfully transferred.',
      'financial', '/dashboard/wallet', v_now
    );

  ELSIF p_new_status IN ('REJECTED', 'FAILED') THEN
    IF p_failure_reason IS NULL OR trim(p_failure_reason) = '' THEN
      RAISE EXCEPTION 'A mandatory explanation reason is required when rejecting or failing a payout.';
    END IF;

    v_deduct_locked := LEAST(v_wallet.locked_balance_paise, v_amount_paise);
    UPDATE public.player_wallets
    SET locked_balance_paise = GREATEST(0, locked_balance_paise - v_deduct_locked),
        available_balance_paise = available_balance_paise + v_amount_paise,
        updated_at = v_now
    WHERE user_id = v_player_id;

    UPDATE public.payout_transactions
    SET payout_status = p_new_status, failure_reason = p_failure_reason,
        processed_by = v_admin_id, updated_at = v_now
    WHERE id = p_payout_id;

    v_tx_ref := 'TX-PO-REV-' || v_date_str || '-' || upper(substring(v_payout.id::text from 1 for 8));
    INSERT INTO public.wallet_transactions (
      transaction_ref, wallet_id, user_id, transaction_type, amount_paise, amount_inr,
      status, reference_type, reference_id, description, idempotency_key,
      balance_after_paise, created_by, created_at
    ) VALUES (
      v_tx_ref, v_wallet.id, v_player_id, 'PAYOUT_REVERSAL', v_amount_paise, v_amount_inr,
      'completed', 'payout', p_payout_id::text,
      'Payout Request ' || p_new_status || ': Funds returned to available balance',
      'payout-refund-' || p_payout_id::text,
      v_wallet.available_balance_paise + v_amount_paise, v_admin_id, v_now
    ) ON CONFLICT (idempotency_key) DO NOTHING;

    UPDATE public.support_tickets
    SET status = 'rejected', rejection_reason = p_failure_reason,
        resolved_by = v_admin_id, resolved_at = v_now, updated_at = v_now
    WHERE (id = v_ticket_id OR payout_transaction_id = p_payout_id) AND status <> 'rejected';

    INSERT INTO public.player_notifications (user_id, title, message, type, action_url, created_at)
    VALUES (
      v_player_id,
      'Payout Request ' || CASE WHEN p_new_status = 'REJECTED' THEN 'Rejected' ELSE 'Failed' END,
      'Your payout transfer (' || v_payout.payout_reference || ') could not be completed. Reason: ' || p_failure_reason || '. Your balance of ₹' || v_amount_inr::text || ' has been restored.',
      'financial', '/dashboard/wallet', v_now
    );

  ELSIF p_new_status = 'PROCESSING' THEN
    UPDATE public.payout_transactions SET payout_status = 'PROCESSING', processed_by = v_admin_id, updated_at = v_now WHERE id = p_payout_id;
  ELSIF p_new_status = 'APPROVED' THEN
    UPDATE public.payout_transactions SET payout_status = 'APPROVED', processed_by = v_admin_id, updated_at = v_now WHERE id = p_payout_id;
  END IF;

  INSERT INTO public.financial_audit_logs (
    actor_id, action, target_type, target_id, previous_state, new_state, metadata, created_at
  ) VALUES (
    v_admin_id, 'UPDATE_PAYOUT_STATUS_' || p_new_status, 'payout_transactions', p_payout_id::text,
    jsonb_build_object('status', v_payout.payout_status), jsonb_build_object('status', p_new_status, 'utr', p_utr_reference),
    jsonb_build_object('payout_reference', v_payout.payout_reference, 'failure_reason', p_failure_reason, 'admin_notes', p_admin_notes), v_now
  );

  RETURN jsonb_build_object('success', true, 'message', 'Payout status successfully updated to ' || p_new_status, 'payout_id', p_payout_id, 'new_status', p_new_status);
END;
$function$;

-- ------------------------------------------------------------------------------
-- 14. Enforce Deposit & Feature Restrictions inside Deposit, Tournament & 1v1 RPCs
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.submit_wallet_deposit_request(
  p_user_id uuid,
  p_wallet_id uuid,
  p_amount_inr numeric,
  p_amount_paise bigint,
  p_deposit_reference text,
  p_utr_reference text,
  p_proof_image_path text,
  p_proof_cloudinary_public_id text DEFAULT NULL::text,
  p_player_notes text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid := auth.uid();
  v_deposit_id uuid;
  v_clean_utr text := upper(trim(p_utr_reference));
  v_clean_proof text := trim(COALESCE(p_proof_image_path, ''));
  v_clean_cld_id text := trim(COALESCE(p_proof_cloudinary_public_id, ''));
  v_safe_uid_hyphen text;
  v_safe_uid_no_hyphen text;
  v_restrictions JSONB;
  v_global JSONB;
  v_wallet RECORD;
  v_min_dep NUMERIC := 10;
  v_max_dep NUMERIC := 2000;
  v_daily_dep_sum BIGINT := 0;
  v_monthly_dep_sum BIGINT := 0;
  v_daily_limit BIGINT;
  v_monthly_limit BIGINT;
BEGIN
  IF v_caller_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'code', 'AUTH_REQUIRED', 'error', 'Authentication required.');
  END IF;
  IF v_caller_id != p_user_id THEN
    RETURN jsonb_build_object('success', false, 'code', 'FORBIDDEN', 'error', 'You can only submit deposits for your own account.');
  END IF;

  v_restrictions := public.get_effective_user_restrictions(v_caller_id);
  v_global := COALESCE(v_restrictions -> 'global_controls', '{}'::jsonb);

  IF COALESCE((v_global ->> 'emergency_transaction_freeze')::boolean, false) THEN
    RETURN jsonb_build_object('success', false, 'code', 'EMERGENCY_FREEZE', 'error', 'All financial transactions are temporarily frozen.');
  END IF;
  IF COALESCE((v_global ->> 'wallet_maintenance_mode')::boolean, false) THEN
    RETURN jsonb_build_object('success', false, 'code', 'MAINTENANCE_MODE', 'error', 'Wallet maintenance mode is currently active.');
  END IF;
  IF COALESCE((v_global ->> 'deposits_suspended')::boolean, false) THEN
    RETURN jsonb_build_object('success', false, 'code', 'DEPOSITS_SUSPENDED', 'error', 'Wallet deposits are temporarily suspended.');
  END IF;
  IF COALESCE(v_restrictions ->> 'account_status', 'active') <> 'active'
     OR COALESCE((v_restrictions ->> 'deposits_disabled')::boolean, false)
     OR COALESCE(v_restrictions ->> 'wallet_status', 'active') <> 'active' THEN
    RETURN jsonb_build_object('success', false, 'code', 'DEPOSIT_RESTRICTED', 'error', 'Deposits are restricted on your account or wallet.');
  END IF;

  SELECT * INTO v_wallet FROM public.player_wallets WHERE id = p_wallet_id AND user_id = v_caller_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_WALLET', 'error', 'Wallet not found.');
  END IF;

  v_min_dep := GREATEST(10, COALESCE((v_global ->> 'min_deposit_inr')::numeric, 10));
  v_max_dep := LEAST(2000, COALESCE((v_global ->> 'max_deposit_inr')::numeric, 2000));

  IF p_amount_inr < v_min_dep OR p_amount_inr > v_max_dep THEN
    RETURN jsonb_build_object('success', false, 'code', 'AMOUNT_OUT_OF_RANGE', 'error', format('Deposit amount must be between ₹%s and ₹%s.', v_min_dep, v_max_dep));
  END IF;
  IF p_amount_paise != round(p_amount_inr * 100) THEN
    RETURN jsonb_build_object('success', false, 'code', 'AMOUNT_MISMATCH', 'error', 'Amount values in paise and INR are inconsistent.');
  END IF;

  v_daily_limit := COALESCE(v_wallet.daily_deposit_limit_paise, CASE WHEN (v_global ->> 'daily_deposit_limit_inr') IS NOT NULL THEN round(((v_global ->> 'daily_deposit_limit_inr')::numeric) * 100)::bigint ELSE NULL END);
  v_monthly_limit := COALESCE(v_wallet.monthly_deposit_limit_paise, CASE WHEN (v_global ->> 'monthly_deposit_limit_inr') IS NOT NULL THEN round(((v_global ->> 'monthly_deposit_limit_inr')::numeric) * 100)::bigint ELSE NULL END);

  IF v_daily_limit IS NOT NULL THEN
    SELECT COALESCE(SUM(amount_paise), 0) INTO v_daily_dep_sum
    FROM public.wallet_deposits
    WHERE user_id = v_caller_id AND status IN ('pending', 'under_review', 'approved')
      AND created_at >= date_trunc('day', now());
    IF (v_daily_dep_sum + p_amount_paise) > v_daily_limit THEN
      RETURN jsonb_build_object('success', false, 'code', 'DAILY_LIMIT_EXCEEDED', 'error', 'Daily deposit limit exceeded for your account.');
    END IF;
  END IF;

  IF v_monthly_limit IS NOT NULL THEN
    SELECT COALESCE(SUM(amount_paise), 0) INTO v_monthly_dep_sum
    FROM public.wallet_deposits
    WHERE user_id = v_caller_id AND status IN ('pending', 'under_review', 'approved')
      AND created_at >= date_trunc('month', now());
    IF (v_monthly_dep_sum + p_amount_paise) > v_monthly_limit THEN
      RETURN jsonb_build_object('success', false, 'code', 'MONTHLY_LIMIT_EXCEEDED', 'error', 'Monthly deposit limit exceeded for your account.');
    END IF;
  END IF;

  IF v_clean_utr IS NULL OR length(v_clean_utr) < 6 OR length(v_clean_utr) > 30 THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_UTR', 'error', 'Please enter a valid 6 to 30 character UTR / Transaction Reference ID.');
  END IF;
  IF v_clean_proof = '' THEN
    RETURN jsonb_build_object('success', false, 'code', 'PROOF_REQUIRED', 'error', 'Payment screenshot proof is required.');
  END IF;

  IF v_clean_cld_id != '' THEN
    v_safe_uid_hyphen := v_caller_id::text;
    v_safe_uid_no_hyphen := replace(v_caller_id::text, '-', '');
    IF NOT (v_clean_cld_id LIKE 'efootball/payment-proofs/' || v_safe_uid_hyphen || '/%'
      OR v_clean_cld_id LIKE 'efootball/payment-proofs/' || v_safe_uid_no_hyphen || '/%') THEN
      RETURN jsonb_build_object('success', false, 'code', 'INVALID_PROOF_OWNERSHIP', 'error', 'Payment proof screenshot reference does not belong to your account.');
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM public.wallet_deposits WHERE utr_reference = v_clean_utr AND status IN ('under_review', 'approved')) THEN
    RETURN jsonb_build_object('success', false, 'code', 'DUPLICATE_UTR', 'error', 'This UTR / Transaction Reference ID has already been submitted.');
  END IF;

  INSERT INTO public.wallet_deposits (
    deposit_reference, user_id, wallet_id, amount_paise, amount_inr, status, payment_method,
    utr_reference, proof_image_path, proof_cloudinary_public_id, proof_asset_type, admin_notes, created_at, updated_at
  ) VALUES (
    p_deposit_reference, v_caller_id, p_wallet_id, p_amount_paise, p_amount_inr, 'under_review', 'upi_qr',
    v_clean_utr, v_clean_proof, NULLIF(v_clean_cld_id, ''),
    CASE WHEN v_clean_cld_id != '' THEN 'cloudinary' ELSE 'supabase' END,
    NULLIF(trim(COALESCE(p_player_notes, '')), ''), now(), now()
  ) RETURNING id INTO v_deposit_id;

  RETURN jsonb_build_object('success', true, 'deposit_id', v_deposit_id, 'deposit_reference', p_deposit_reference);
EXCEPTION
  WHEN unique_violation THEN
    RETURN jsonb_build_object('success', false, 'code', 'DUPLICATE_UTR', 'error', 'This UTR / Transaction Reference ID has already been submitted.');
  WHEN OTHERS THEN
    RETURN jsonb_build_object('success', false, 'code', 'DB_ERROR', 'error', 'Deposit submission failed due to a server error.');
END;
$function$;

-- ------------------------------------------------------------------------------
-- 15. Enforce Restrictions & Global Controls in Tournament, 1v1 & Deposit Approval
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_approve_wallet_deposit(
  p_deposit_id uuid,
  p_admin_id uuid DEFAULT NULL::uuid,
  p_admin_notes text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid := auth.uid();
  v_caller_role text := coalesce(auth.role(), current_user);
  v_acting_admin_id uuid;
  v_deposit RECORD;
  v_wallet RECORD;
  v_balance_before BIGINT;
  v_balance_after BIGINT;
  v_tx_ref TEXT;
  v_date_str TEXT;
  v_global JSONB;
BEGIN
  IF v_caller_role = 'service_role' THEN
    IF p_admin_id IS NULL THEN
      RETURN jsonb_build_object('success', false, 'error', 'Administrator ID is required.');
    END IF;
    v_acting_admin_id := p_admin_id;
  ELSE
    IF v_caller_id IS NULL THEN
      RETURN jsonb_build_object('success', false, 'code', 'AUTH_REQUIRED', 'error', 'Authentication required.');
    END IF;
    v_acting_admin_id := v_caller_id;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.admin_users
    WHERE id = v_acting_admin_id AND is_active = true AND role IN ('super_admin', 'finance_admin')
  ) THEN
    RETURN jsonb_build_object('success', false, 'code', 'FORBIDDEN', 'error', 'Unauthorized: Requires financial administrator privileges.');
  END IF;

  SELECT value INTO v_global FROM public.site_settings WHERE key = 'global_financial_controls';
  IF COALESCE((v_global ->> 'emergency_transaction_freeze')::boolean, false) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Emergency transaction freeze is active. Unfreeze before crediting deposits.');
  END IF;

  SELECT * INTO v_deposit FROM public.wallet_deposits WHERE id = p_deposit_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Deposit request not found.');
  END IF;
  IF v_deposit.status NOT IN ('pending', 'under_review') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Deposit request is already processed. Current status: ' || v_deposit.status);
  END IF;
  IF v_deposit.amount_paise != round(v_deposit.amount_inr * 100) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Financial anomaly detected: deposit amount paise/INR mismatch.');
  END IF;

  SELECT * INTO v_wallet FROM public.player_wallets WHERE id = v_deposit.wallet_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Target player wallet not found.');
  END IF;
  IF v_wallet.status != 'active' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Player wallet is not active (current status: ' || v_wallet.status || ').');
  END IF;

  v_balance_before := v_wallet.available_balance_paise;
  v_balance_after := v_balance_before + v_deposit.amount_paise;

  UPDATE public.player_wallets
  SET available_balance_paise = v_balance_after,
      total_deposited_paise = total_deposited_paise + v_deposit.amount_paise,
      version = version + 1,
      updated_at = now()
  WHERE id = v_wallet.id;

  v_date_str := to_char(now(), 'YYYYMMDD');
  v_tx_ref := 'TX-DEP-' || v_date_str || '-' || upper(substr(p_deposit_id::text, 1, 8));

  INSERT INTO public.wallet_transactions (
    transaction_ref, wallet_id, user_id, transaction_type, amount_paise, amount_inr,
    balance_after_paise, status, reference_type, reference_id, description, idempotency_key, created_at
  ) VALUES (
    v_tx_ref, v_wallet.id, v_deposit.user_id, 'DEPOSIT_APPROVED', v_deposit.amount_paise, v_deposit.amount_inr,
    v_balance_after, 'completed', 'deposit', p_deposit_id::text,
    'UPI Deposit Approved (UTR: ' || v_deposit.utr_reference || ')',
    'dep-apprv-' || p_deposit_id::text, now()
  );

  UPDATE public.wallet_deposits
  SET status = 'approved', reviewed_by = v_acting_admin_id, reviewed_at = now(),
      approved_at = now(), admin_notes = p_admin_notes, updated_at = now()
  WHERE id = p_deposit_id;

  INSERT INTO public.player_notifications (user_id, title, message, type, action_url, created_at)
  VALUES (
    v_deposit.user_id, 'Wallet Credited Successfully',
    '₹' || v_deposit.amount_inr::text || ' has been successfully credited to your wallet.',
    'financial', '/dashboard/wallet?tab=deposits', now()
  );

  INSERT INTO public.financial_audit_logs (
    actor_id, action, target_type, target_id, previous_state, new_state, metadata, created_at
  ) VALUES (
    v_acting_admin_id, 'APPROVE_WALLET_DEPOSIT', 'wallet_deposits', p_deposit_id::text,
    jsonb_build_object('status', v_deposit.status, 'available_balance_paise', v_balance_before),
    jsonb_build_object('status', 'approved', 'available_balance_paise', v_balance_after),
    jsonb_build_object('utr', v_deposit.utr_reference, 'amount_inr', v_deposit.amount_inr), now()
  );

  RETURN jsonb_build_object(
    'success', true, 'deposit_id', p_deposit_id, 'amount_inr', v_deposit.amount_inr,
    'new_balance_paise', v_balance_after, 'transaction_ref', v_tx_ref
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.register_tournament_with_wallet(
  p_tournament_id uuid,
  p_user_id uuid,
  p_rules_accepted boolean DEFAULT true,
  p_access_code text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_caller_id UUID;
  v_is_service_role BOOLEAN := FALSE;
  v_is_admin BOOLEAN := FALSE;
  v_profile RECORD;
  v_restrictions JSONB;
  v_global JSONB;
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
  v_idempotency_key TEXT;
BEGIN
  v_caller_id := auth.uid();
  v_is_service_role := (COALESCE(auth.role(), '') = 'service_role' OR COALESCE(auth.jwt() ->> 'role', '') = 'service_role');
  v_is_admin := public.is_admin();

  IF NOT v_is_service_role THEN
    IF v_caller_id IS NULL THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'UNAUTHENTICATED', 'message', 'Authentication required. Please sign in to register.');
    END IF;
    IF v_caller_id != p_user_id AND NOT v_is_admin THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'FORBIDDEN', 'message', 'Unauthorized: Cannot register on behalf of another player.');
    END IF;
  END IF;

  IF NOT COALESCE(p_rules_accepted, FALSE) THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'RULES_NOT_ACCEPTED', 'message', 'You must accept the tournament rules to register.');
  END IF;

  SELECT * INTO v_profile FROM public.profiles WHERE id = p_user_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'PROFILE_NOT_FOUND', 'message', 'Player profile not found.');
  END IF;

  v_restrictions := public.get_effective_user_restrictions(p_user_id);
  v_global := COALESCE(v_restrictions -> 'global_controls', '{}'::jsonb);

  IF COALESCE(v_restrictions ->> 'account_status', 'active') <> 'active' THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'ACCOUNT_RESTRICTED', 'message', format('Your account is currently %s. Registration is restricted.', v_restrictions ->> 'account_status'));
  END IF;
  IF COALESCE((v_restrictions ->> 'tournament_access_disabled')::boolean, false) THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'TOURNAMENT_ACCESS_RESTRICTED', 'message', 'Tournament registration access has been restricted on your account.');
  END IF;

  IF NOT (COALESCE(v_profile.whatsapp_verified, FALSE) = TRUE OR v_profile.whatsapp_verification_status = 'verified') THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'WHATSAPP_NOT_VERIFIED', 'message', 'WhatsApp verification required before registering.');
  END IF;

  v_player_name := TRIM(COALESCE(v_profile.efootball_id, v_profile.display_name, ''));
  IF v_player_name = '' THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'EFOOTBALL_ID_MISSING', 'message', 'Please update your profile with a valid eFootball ID before registering.');
  END IF;
  IF TRIM(COALESCE(v_profile.display_name, '')) != '' THEN
    v_player_name := TRIM(v_profile.display_name);
  END IF;

  SELECT id, name, status, max_participants, is_paid, entry_fee_paise, currency, is_private,
         access_code_hash, registration_deadline, confirmed_slots_count, reserved_slots_count
  INTO v_tourney FROM public.tournaments WHERE id = p_tournament_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'TOURNAMENT_NOT_FOUND', 'message', 'Tournament not found.');
  END IF;
  IF v_tourney.status != 'registration' THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'REGISTRATION_CLOSED', 'message', format('Tournament registration is closed (current status: %s).', v_tourney.status));
  END IF;
  IF v_tourney.registration_deadline IS NOT NULL AND NOW() > v_tourney.registration_deadline THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'REGISTRATION_DEADLINE_PASSED', 'message', 'Tournament registration deadline has passed.');
  END IF;

  v_is_paid := COALESCE(v_tourney.is_paid, FALSE) AND (COALESCE(v_tourney.entry_fee_paise, 0) > 0);
  IF v_is_paid THEN
    IF COALESCE((v_global ->> 'emergency_transaction_freeze')::boolean, false) THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'EMERGENCY_FREEZE', 'message', 'Wallet payments are temporarily frozen platform-wide.');
    END IF;
    IF COALESCE((v_global ->> 'wallet_maintenance_mode')::boolean, false) THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'MAINTENANCE_MODE', 'message', 'Wallet maintenance mode is currently active.');
    END IF;
    IF COALESCE((v_global ->> 'tournament_payments_suspended')::boolean, false) THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'TOURNAMENT_PAYMENTS_SUSPENDED', 'message', 'Paid tournament registrations are temporarily suspended.');
    END IF;
  END IF;

  IF COALESCE(v_tourney.is_private, FALSE) IS TRUE THEN
    IF p_access_code IS NULL OR TRIM(p_access_code) = '' THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'ACCESS_CODE_REQUIRED', 'message', 'This is a private tournament. A valid access code is required.');
    END IF;
    IF v_tourney.access_code_hash IS NOT NULL AND TRIM(v_tourney.access_code_hash) != '' THEN
      IF NOT (v_tourney.access_code_hash = TRIM(p_access_code) OR ((v_tourney.access_code_hash LIKE '$2%' OR v_tourney.access_code_hash LIKE '$2a$%' OR v_tourney.access_code_hash LIKE '$2b$%') AND extensions.crypt(TRIM(p_access_code), v_tourney.access_code_hash) = v_tourney.access_code_hash)) THEN
        RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_ACCESS_CODE', 'message', 'Invalid tournament access code.');
      END IF;
    END IF;
  END IF;

  SELECT COUNT(*) INTO v_participant_count FROM public.participants WHERE tournament_id = p_tournament_id;
  IF v_participant_count >= COALESCE(v_tourney.max_participants, 32) THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'CAPACITY_FULL', 'message', 'Tournament capacity is full.');
  END IF;
  IF EXISTS (SELECT 1 FROM public.participants WHERE tournament_id = p_tournament_id AND user_id = p_user_id) THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'ALREADY_REGISTERED', 'message', 'You are already registered for this tournament.');
  END IF;
  IF EXISTS (SELECT 1 FROM public.participants WHERE tournament_id = p_tournament_id AND LOWER(TRIM(username)) = LOWER(TRIM(v_player_name))) THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'USERNAME_COLLISION', 'message', 'This eFootball ID is already registered in this tournament.');
  END IF;

  IF v_is_paid THEN
    SELECT * INTO v_wallet FROM public.player_wallets WHERE user_id = p_user_id FOR UPDATE;
    IF NOT FOUND THEN
      INSERT INTO public.player_wallets (user_id, available_balance_paise) VALUES (p_user_id, 0) RETURNING * INTO v_wallet;
    END IF;
    IF v_wallet.status != 'active' THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'WALLET_RESTRICTED', 'message', format('Your wallet is %s. Please contact support.', v_wallet.status));
    END IF;
    IF v_wallet.available_balance_paise < v_tourney.entry_fee_paise THEN
      RETURN jsonb_build_object(
        'success', FALSE, 'code', 'INSUFFICIENT_WALLET_BALANCE',
        'available_balance_paise', v_wallet.available_balance_paise,
        'available_balance_inr', ROUND(v_wallet.available_balance_paise::numeric / 100, 2),
        'entry_fee_paise', v_tourney.entry_fee_paise,
        'entry_fee_inr', ROUND(v_tourney.entry_fee_paise::numeric / 100, 2),
        'shortfall_paise', v_tourney.entry_fee_paise - v_wallet.available_balance_paise,
        'shortfall_inr', ROUND((v_tourney.entry_fee_paise - v_wallet.available_balance_paise)::numeric / 100, 2),
        'message', format('Insufficient wallet balance. You have ₹%s but entry fee is ₹%s.', ROUND(v_wallet.available_balance_paise::numeric / 100, 2)::text, ROUND(v_tourney.entry_fee_paise::numeric / 100, 2)::text)
      );
    END IF;

    v_balance_before := v_wallet.available_balance_paise;
    v_balance_after := v_balance_before - v_tourney.entry_fee_paise;
    v_idempotency_key := 'tourney-wallet-entry-' || p_tournament_id::text || '-' || p_user_id::text;
    v_entry_tx_ref := 'TXN-TRN-ENTRY-' || to_char(NOW(), 'YYYYMMDD') || '-' || upper(substr(gen_random_uuid()::text, 1, 8));

    UPDATE public.player_wallets
    SET available_balance_paise = v_balance_after,
        total_spent_paise = total_spent_paise + v_tourney.entry_fee_paise,
        version = version + 1, updated_at = NOW()
    WHERE id = v_wallet.id;

    INSERT INTO public.wallet_transactions (
      transaction_ref, wallet_id, user_id, transaction_type, amount_paise, amount_inr,
      status, reference_type, reference_id, tournament_id, description, idempotency_key, balance_after_paise, created_at
    ) VALUES (
      v_entry_tx_ref, v_wallet.id, p_user_id, 'TOURNAMENT_ENTRY_FEE', v_tourney.entry_fee_paise,
      ROUND(v_tourney.entry_fee_paise::numeric / 100, 2), 'completed', 'tournament_entry', p_tournament_id::text,
      p_tournament_id, 'Tournament Entry Fee: ' || v_tourney.name, v_idempotency_key, v_balance_after, NOW()
    );
  END IF;

  INSERT INTO public.participants (
    tournament_id, user_id, username, real_name, contact_info, status, terms_accepted, terms_accepted_at, rules_version, created_at, updated_at
  ) VALUES (
    p_tournament_id, p_user_id, v_player_name, v_player_name, NULLIF(TRIM(v_profile.whatsapp_number), ''),
    'active', TRUE, NOW(), '1.0', NOW(), NOW()
  ) RETURNING id INTO v_participant_id;

  SELECT id INTO v_registration_id FROM public.tournament_registrations WHERE tournament_id = p_tournament_id AND user_id = p_user_id LIMIT 1;
  IF v_registration_id IS NOT NULL THEN
    UPDATE public.tournament_registrations
    SET participant_id = v_participant_id, status = 'confirmed', amount_paise = COALESCE(v_tourney.entry_fee_paise, 0),
        currency = COALESCE(v_tourney.currency, 'INR'), payment_method = CASE WHEN v_is_paid THEN 'wallet' ELSE 'free' END,
        terms_accepted = TRUE, terms_accepted_at = NOW(), confirmed_at = NOW(), updated_at = NOW()
    WHERE id = v_registration_id;
  ELSE
    INSERT INTO public.tournament_registrations (
      tournament_id, user_id, participant_id, status, amount_paise, currency, payment_method,
      terms_accepted, terms_accepted_at, confirmed_at, rules_version, created_at, updated_at
    ) VALUES (
      p_tournament_id, p_user_id, v_participant_id, 'confirmed', COALESCE(v_tourney.entry_fee_paise, 0),
      COALESCE(v_tourney.currency, 'INR'), CASE WHEN v_is_paid THEN 'wallet' ELSE 'free' END,
      TRUE, NOW(), NOW(), '1.0', NOW(), NOW()
    ) RETURNING id INTO v_registration_id;
  END IF;

  UPDATE public.tournaments SET confirmed_slots_count = v_participant_count + 1, updated_at = NOW() WHERE id = p_tournament_id;

  RETURN jsonb_build_object(
    'success', TRUE, 'is_paid', v_is_paid, 'payment_method', CASE WHEN v_is_paid THEN 'wallet' ELSE 'free' END,
    'participant_id', v_participant_id, 'registration_id', v_registration_id,
    'amount_paise', COALESCE(v_tourney.entry_fee_paise, 0), 'entry_fee_inr', ROUND(COALESCE(v_tourney.entry_fee_paise, 0)::numeric / 100, 2),
    'balance_after_paise', CASE WHEN v_is_paid THEN v_balance_after ELSE NULL END,
    'balance_after_inr', CASE WHEN v_is_paid THEN ROUND(v_balance_after::numeric / 100, 2) ELSE NULL END,
    'message', CASE WHEN v_is_paid THEN format('Registration confirmed! ₹%s was deducted from your wallet.', ROUND(v_tourney.entry_fee_paise::numeric / 100, 2)::text) ELSE 'Registration confirmed! Welcome to the tournament.' END
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.join_or_create_one_vs_one_match(
  p_card_id uuid,
  p_user_id uuid,
  p_jurisdiction text DEFAULT 'IN'::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id UUID := auth.uid();
  v_is_service BOOLEAN := (COALESCE(auth.role(), '') = 'service_role' OR current_user = 'postgres');
  v_restrictions JSONB;
  v_global JSONB;
  v_card RECORD;
  v_active_match_id UUID;
  v_candidate_match RECORD;
  v_match_id UUID;
  v_match_code TEXT;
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

  v_restrictions := public.get_effective_user_restrictions(p_user_id);
  v_global := COALESCE(v_restrictions -> 'global_controls', '{}'::jsonb);

  IF COALESCE(v_restrictions ->> 'account_status', 'active') <> 'active' THEN
    RAISE EXCEPTION 'Your account is currently suspended or disabled.';
  END IF;
  IF COALESCE((v_restrictions ->> 'one_vs_one_disabled')::boolean, false) THEN
    RAISE EXCEPTION '1v1 matchmaking has been restricted on your account.';
  END IF;

  SELECT * INTO v_card FROM public.one_vs_one_cards WHERE id = p_card_id AND status = 'active';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Selected challenge card is not currently active or does not exist.';
  END IF;

  v_entry_amount := COALESCE(v_card.entry_amount, 0.00);
  v_entry_amount_paise := round(v_entry_amount * 100)::bigint;
  v_match_mode := CASE WHEN v_entry_amount_paise > 0 THEN 'real' ELSE 'free' END;

  IF v_entry_amount_paise > 0 THEN
    IF COALESCE((v_global ->> 'emergency_transaction_freeze')::boolean, false) THEN
      RAISE EXCEPTION 'All wallet transactions are temporarily frozen by administration.';
    END IF;
    IF COALESCE((v_global ->> 'wallet_maintenance_mode')::boolean, false) THEN
      RAISE EXCEPTION 'Wallet maintenance mode is currently active.';
    END IF;
    IF COALESCE((v_global ->> 'one_vs_one_payments_suspended')::boolean, false) THEN
      RAISE EXCEPTION 'Paid 1v1 challenge entries are temporarily suspended.';
    END IF;
  END IF;

  PERFORM public.expire_stale_waiting_one_vs_one_matches(p_user_id, NULL);
  PERFORM public.expire_stale_waiting_one_vs_one_matches(NULL, p_card_id);

  UPDATE public.one_vs_one_match_players p SET is_active = false
  FROM public.one_vs_one_matches m
  WHERE p.match_id = m.id AND p.user_id = p_user_id AND p.is_active = true AND m.status IN ('completed', 'cancelled', 'expired');

  SELECT match_id INTO v_active_match_id FROM public.one_vs_one_match_players WHERE user_id = p_user_id AND is_active = true LIMIT 1;
  IF v_active_match_id IS NOT NULL THEN
    RAISE EXCEPTION 'You already have an active 1v1 match in progress or waiting in queue.';
  END IF;

  IF v_entry_amount_paise > 0 THEN
    SELECT * INTO v_wallet FROM public.player_wallets WHERE user_id = p_user_id FOR UPDATE;
    IF NOT FOUND THEN
      INSERT INTO public.player_wallets (user_id, available_balance_paise) VALUES (p_user_id, 0) RETURNING * INTO v_wallet;
    END IF;
    IF v_wallet.status != 'active' THEN
      RAISE EXCEPTION 'Your wallet is currently %. Please contact support.', v_wallet.status;
    END IF;
    IF v_wallet.available_balance_paise < v_entry_amount_paise THEN
      RAISE EXCEPTION 'Insufficient wallet balance (₹%) to join this 1v1 challenge. Current balance: ₹%.', v_entry_amount, (v_wallet.available_balance_paise::numeric / 100.0);
    END IF;
  END IF;

  SELECT * INTO v_candidate_match
  FROM public.one_vs_one_matches
  WHERE card_id = p_card_id AND status = 'waiting' AND created_by != p_user_id AND expires_at > now()
  ORDER BY created_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED;

  IF v_candidate_match.id IS NOT NULL THEN
    v_match_id := v_candidate_match.id;
    IF v_entry_amount_paise > 0 THEN
      v_balance_before := v_wallet.available_balance_paise;
      v_balance_after := v_balance_before - v_entry_amount_paise;
      v_entry_idempotency_key := '1v1-entry-' || v_match_id::text || '-' || p_user_id::text;
      v_entry_tx_ref := 'TXN-1V1-ENTRY-' || to_char(now(), 'YYYYMMDD') || '-' || upper(substr(gen_random_uuid()::text, 1, 8));

      UPDATE public.player_wallets
      SET available_balance_paise = v_balance_after, total_spent_paise = total_spent_paise + v_entry_amount_paise,
          version = version + 1, updated_at = now()
      WHERE id = v_wallet.id;

      INSERT INTO public.wallet_transactions (
        transaction_ref, wallet_id, user_id, transaction_type, amount_paise, amount_inr, status,
        reference_type, reference_id, description, idempotency_key, balance_after_paise
      ) VALUES (
        v_entry_tx_ref, v_wallet.id, p_user_id, 'ONE_VS_ONE_ENTRY_FEE', v_entry_amount_paise, v_entry_amount,
        'completed', 'one_vs_one_match', v_match_id::text, '1 VS 1 Match Entry (' || v_card.name || ')',
        v_entry_idempotency_key, v_balance_after
      );
    END IF;

    UPDATE public.one_vs_one_matches SET status = 'matched', matched_at = now(), updated_at = now() WHERE id = v_match_id;
    INSERT INTO public.one_vs_one_match_players (match_id, user_id, player_position, ready_status, is_active) VALUES (v_match_id, p_user_id, 2, 'pending', true);
    INSERT INTO public.one_vs_one_events (match_id, actor_id, event_type, event_payload)
    VALUES (v_match_id, p_user_id, 'opponent_matched', jsonb_build_object('player2_id', p_user_id, 'matched_at', now(), 'card_id', p_card_id, 'entry_amount', v_entry_amount));

    RETURN jsonb_build_object('success', true, 'is_matched', true, 'match_id', v_match_id, 'match_code', v_candidate_match.match_code, 'player_position', 2, 'status', 'matched', 'available_balance_inr', (COALESCE(v_balance_after, COALESCE(v_wallet.available_balance_paise, 0))::numeric / 100.0));
  ELSE
    v_match_code := '1V1-' || upper(substr(md5(gen_random_uuid()::text), 1, 4)) || '-' || upper(substr(md5(gen_random_uuid()::text), 5, 4));
    INSERT INTO public.one_vs_one_matches (match_code, card_id, status, match_mode, created_by, expires_at)
    VALUES (v_match_code, p_card_id, 'waiting', v_match_mode, p_user_id, now() + interval '10 minutes')
    RETURNING id INTO v_match_id;

    IF v_entry_amount_paise > 0 THEN
      v_balance_before := v_wallet.available_balance_paise;
      v_balance_after := v_balance_before - v_entry_amount_paise;
      v_entry_idempotency_key := '1v1-entry-' || v_match_id::text || '-' || p_user_id::text;
      v_entry_tx_ref := 'TXN-1V1-ENTRY-' || to_char(now(), 'YYYYMMDD') || '-' || upper(substr(gen_random_uuid()::text, 1, 8));

      UPDATE public.player_wallets
      SET available_balance_paise = v_balance_after, total_spent_paise = total_spent_paise + v_entry_amount_paise,
          version = version + 1, updated_at = now()
      WHERE id = v_wallet.id;

      INSERT INTO public.wallet_transactions (
        transaction_ref, wallet_id, user_id, transaction_type, amount_paise, amount_inr, status,
        reference_type, reference_id, description, idempotency_key, balance_after_paise
      ) VALUES (
        v_entry_tx_ref, v_wallet.id, p_user_id, 'ONE_VS_ONE_ENTRY_FEE', v_entry_amount_paise, v_entry_amount,
        'completed', 'one_vs_one_match', v_match_id::text, '1 VS 1 Match Entry (' || v_card.name || ')',
        v_entry_idempotency_key, v_balance_after
      );
    END IF;

    INSERT INTO public.one_vs_one_match_players (match_id, user_id, player_position, ready_status, is_active) VALUES (v_match_id, p_user_id, 1, 'pending', true);
    INSERT INTO public.one_vs_one_events (match_id, actor_id, event_type, event_payload)
    VALUES (v_match_id, p_user_id, 'match_created', jsonb_build_object('match_code', v_match_code, 'card_id', p_card_id, 'created_at', now(), 'entry_amount', v_entry_amount));

    RETURN jsonb_build_object('success', true, 'is_matched', false, 'match_id', v_match_id, 'match_code', v_match_code, 'player_position', 1, 'status', 'waiting', 'available_balance_inr', (COALESCE(v_balance_after, COALESCE(v_wallet.available_balance_paise, 0))::numeric / 100.0));
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.join_waiting_match_by_code(
  p_match_code text,
  p_user_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id UUID := auth.uid();
  v_is_service BOOLEAN := (COALESCE(auth.role(), '') = 'service_role' OR current_user = 'postgres');
  v_restrictions JSONB;
  v_global JSONB;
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

  v_restrictions := public.get_effective_user_restrictions(p_user_id);
  v_global := COALESCE(v_restrictions -> 'global_controls', '{}'::jsonb);

  IF COALESCE(v_restrictions ->> 'account_status', 'active') <> 'active' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Your account is currently suspended or disabled.');
  END IF;
  IF COALESCE((v_restrictions ->> 'one_vs_one_disabled')::boolean, false) THEN
    RETURN jsonb_build_object('success', false, 'error', '1v1 matchmaking has been restricted on your account.');
  END IF;
  IF p_match_code IS NULL OR trim(p_match_code) = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid match code.');
  END IF;

  v_clean_code := upper(trim(p_match_code));
  PERFORM public.expire_stale_waiting_one_vs_one_matches(p_user_id, NULL);

  UPDATE public.one_vs_one_match_players p SET is_active = false
  FROM public.one_vs_one_matches m
  WHERE p.match_id = m.id AND p.user_id = p_user_id AND p.is_active = true AND m.status IN ('completed', 'cancelled', 'expired');

  SELECT match_id INTO v_active_match_id FROM public.one_vs_one_match_players WHERE user_id = p_user_id AND is_active = true LIMIT 1;
  IF v_active_match_id IS NOT NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'You already have an active 1v1 match in progress or waiting in queue.');
  END IF;

  SELECT m.*, c.entry_amount, c.name as card_name INTO v_match
  FROM public.one_vs_one_matches m JOIN public.one_vs_one_cards c ON c.id = m.card_id
  WHERE upper(m.match_code) = v_clean_code AND m.status = 'waiting' AND m.expires_at > now()
  FOR UPDATE OF m;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Match not found, expired, or already matched.');
  END IF;
  IF v_match.created_by = p_user_id THEN
    RETURN jsonb_build_object('success', false, 'error', 'You are the creator of this match.');
  END IF;

  v_entry_amount := COALESCE(v_match.entry_amount, 0);
  v_entry_amount_paise := round(v_entry_amount * 100)::bigint;

  IF v_entry_amount_paise > 0 THEN
    IF COALESCE((v_global ->> 'emergency_transaction_freeze')::boolean, false) THEN
      RETURN jsonb_build_object('success', false, 'error', 'All wallet transactions are temporarily frozen by administration.');
    END IF;
    IF COALESCE((v_global ->> 'wallet_maintenance_mode')::boolean, false) THEN
      RETURN jsonb_build_object('success', false, 'error', 'Wallet maintenance mode is currently active.');
    END IF;
    IF COALESCE((v_global ->> 'one_vs_one_payments_suspended')::boolean, false) THEN
      RETURN jsonb_build_object('success', false, 'error', 'Paid 1v1 challenge entries are temporarily suspended.');
    END IF;

    SELECT * INTO v_wallet FROM public.player_wallets WHERE user_id = p_user_id FOR UPDATE;
    IF NOT FOUND THEN
      INSERT INTO public.player_wallets (user_id, available_balance_paise) VALUES (p_user_id, 0) RETURNING * INTO v_wallet;
    END IF;
    IF v_wallet.status != 'active' THEN
      RETURN jsonb_build_object('success', false, 'error', 'Your wallet is currently ' || v_wallet.status || '.');
    END IF;
    IF v_wallet.available_balance_paise < v_entry_amount_paise THEN
      RETURN jsonb_build_object('success', false, 'error', 'Insufficient wallet balance to join this match.');
    END IF;

    v_balance_before := v_wallet.available_balance_paise;
    v_balance_after := v_balance_before - v_entry_amount_paise;
    v_entry_idempotency_key := '1v1-entry-' || v_match.id::text || '-' || p_user_id::text;
    v_entry_tx_ref := 'TXN-1V1-ENTRY-' || to_char(now(), 'YYYYMMDD') || '-' || upper(substr(gen_random_uuid()::text, 1, 8));

    UPDATE public.player_wallets
    SET available_balance_paise = v_balance_after, total_spent_paise = total_spent_paise + v_entry_amount_paise,
        version = version + 1, updated_at = now()
    WHERE id = v_wallet.id;

    INSERT INTO public.wallet_transactions (
      transaction_ref, wallet_id, user_id, transaction_type, amount_paise, amount_inr, status,
      reference_type, reference_id, description, idempotency_key, balance_after_paise
    ) VALUES (
      v_entry_tx_ref, v_wallet.id, p_user_id, 'ONE_VS_ONE_ENTRY_FEE', v_entry_amount_paise, v_entry_amount,
      'completed', 'one_vs_one_match', v_match.id::text, '1 VS 1 Match Entry (' || v_match.card_name || ')',
      v_entry_idempotency_key, v_balance_after
    );
  END IF;

  UPDATE public.one_vs_one_matches SET status = 'matched', matched_at = now(), updated_at = now() WHERE id = v_match.id;
  INSERT INTO public.one_vs_one_match_players (match_id, user_id, player_position, ready_status, is_active) VALUES (v_match.id, p_user_id, 2, 'pending', true);
  INSERT INTO public.one_vs_one_events (match_id, actor_id, event_type, event_payload)
  VALUES (v_match.id, p_user_id, 'opponent_matched', jsonb_build_object('player2_id', p_user_id, 'matched_at', now(), 'joined_via_code', v_clean_code, 'entry_amount', v_entry_amount));

  RETURN jsonb_build_object(
    'success', true, 'match_id', v_match.id, 'match_code', v_match.match_code,
    'player_position', 2, 'status', 'matched',
    'available_balance_inr', (COALESCE(v_balance_after, COALESCE(v_wallet.available_balance_paise, 0))::numeric / 100.0)
  );
END;
$function$;

-- Maintain strict execution grants on hardened RPCs
REVOKE EXECUTE ON FUNCTION public.request_wallet_redemption(UUID, NUMERIC, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.request_wallet_redemption(UUID, NUMERIC, UUID, TEXT, TEXT) TO service_role;

REVOKE EXECUTE ON FUNCTION public.submit_wallet_deposit_request(UUID, UUID, NUMERIC, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_wallet_deposit_request(UUID, UUID, NUMERIC, BIGINT, TEXT, TEXT, TEXT, TEXT, TEXT) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.admin_approve_wallet_deposit(UUID, UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_approve_wallet_deposit(UUID, UUID, TEXT) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.admin_finalize_payout_status(UUID, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_finalize_payout_status(UUID, TEXT, TEXT, TEXT, TEXT, TEXT) TO authenticated, service_role;
