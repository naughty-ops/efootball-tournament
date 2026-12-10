-- ==============================================================================
-- Migration: 20261210150000_ultra_advanced_upi_circle.sql
-- Module: Ultra Advanced UPI Circle — Enterprise QR Rotation, Session Engine,
--         Smart Alerts, Financial Analytics & Recovery System
-- Compatibility:
--   - Reconciles & supersedes unapplied 20261118030000 draft cleanly.
--   - Preserves all existing player_wallets, wallet_deposits, wallet_transactions,
--     financial_audit_logs, player_notifications, and site_settings data.
--   - Enforces SECURITY DEFINER + search_path = 'pg_catalog', 'public', 'pg_temp',
--     strict RBAC, pg_advisory_xact_lock, and immutable audit triggers.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. public.upi_accounts (Master UPI Fleet Table)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.upi_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_code text UNIQUE,
  display_name text,
  upi_id text NOT NULL,
  account_holder_name text NOT NULL,
  phone_number text,
  qr_code_url text,
  status text NOT NULL DEFAULT 'queued',
  max_successful_transactions integer NOT NULL DEFAULT 17 CHECK (max_successful_transactions > 0),
  verified_transactions_count integer NOT NULL DEFAULT 0 CHECK (verified_transactions_count >= 0),
  total_verified_count integer NOT NULL DEFAULT 0 CHECK (total_verified_count >= 0),
  total_approved_amount_paise bigint NOT NULL DEFAULT 0 CHECK (total_approved_amount_paise >= 0),
  cycle_approved_amount_paise bigint NOT NULL DEFAULT 0 CHECK (cycle_approved_amount_paise >= 0),
  rotation_count integer NOT NULL DEFAULT 0 CHECK (rotation_count >= 0),
  is_active boolean NOT NULL DEFAULT false,
  is_enabled boolean NOT NULL DEFAULT true,
  priority integer NOT NULL DEFAULT 100,
  queue_order integer NOT NULL DEFAULT 0,
  scheduled_activate_at timestamptz,
  hold_until timestamptz,
  first_activated_at timestamptz,
  last_activated_at timestamptz,
  last_rotated_at timestamptz,
  last_payment_at timestamptz,
  total_active_seconds bigint NOT NULL DEFAULT 0 CHECK (total_active_seconds >= 0),
  is_archived boolean NOT NULL DEFAULT false,
  notes text,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- If upi_accounts pre-existed from an earlier draft, add any missing enterprise columns safely
ALTER TABLE public.upi_accounts
  ADD COLUMN IF NOT EXISTS account_code text,
  ADD COLUMN IF NOT EXISTS display_name text,
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'queued',
  ADD COLUMN IF NOT EXISTS total_approved_amount_paise bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS cycle_approved_amount_paise bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rotation_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS priority integer NOT NULL DEFAULT 100,
  ADD COLUMN IF NOT EXISTS scheduled_activate_at timestamptz,
  ADD COLUMN IF NOT EXISTS hold_until timestamptz,
  ADD COLUMN IF NOT EXISTS first_activated_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_payment_at timestamptz,
  ADD COLUMN IF NOT EXISTS total_active_seconds bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS is_archived boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL;

ALTER TABLE public.upi_accounts
  ALTER COLUMN max_successful_transactions SET DEFAULT 17;

-- Replace old hard single-active unique index with dynamic max_active_accounts trigger guard
DROP INDEX IF EXISTS public.uidx_upi_accounts_single_active;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'upi_accounts_status_check') THEN
    ALTER TABLE public.upi_accounts
      ADD CONSTRAINT upi_accounts_status_check CHECK (
        status IN ('draft', 'queued', 'active', 'exhausted', 'completed', 'paused', 'disabled', 'maintenance')
      );
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'upi_accounts_account_code_key') THEN
    ALTER TABLE public.upi_accounts
      ADD CONSTRAINT upi_accounts_account_code_key UNIQUE (account_code);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_upi_accounts_queue_priority
  ON public.upi_accounts (priority ASC, queue_order ASC, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_upi_accounts_status_active
  ON public.upi_accounts (status, is_active, is_enabled, is_archived);

-- ------------------------------------------------------------------------------
-- 2. public.upi_circle_settings (Singleton Operational Policy)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.upi_circle_settings (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  default_transaction_limit integer NOT NULL DEFAULT 17 CHECK (default_transaction_limit > 0),
  rotation_mode text NOT NULL DEFAULT 'automatic' CHECK (
    rotation_mode IN ('sequential', 'priority', 'manual', 'automatic', 'capacity')
  ),
  auto_activate boolean NOT NULL DEFAULT true,
  skip_unavailable boolean NOT NULL DEFAULT true,
  pause_between_rotations_seconds integer NOT NULL DEFAULT 0 CHECK (pause_between_rotations_seconds >= 0),
  rotation_cooldown_until timestamptz,
  max_active_accounts integer NOT NULL DEFAULT 1 CHECK (max_active_accounts >= 1 AND max_active_accounts <= 10),
  global_upi_enabled boolean NOT NULL DEFAULT true,
  emergency_paused boolean NOT NULL DEFAULT false,
  emergency_pause_reason text,
  session_expiry_minutes integer NOT NULL DEFAULT 20 CHECK (session_expiry_minutes >= 5 AND session_expiry_minutes <= 1440),
  next_forced_account_id uuid REFERENCES public.upi_accounts(id) ON DELETE SET NULL,
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.upi_circle_settings (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;

-- Trigger: Keep upi_accounts status/is_active/total_active_seconds & max_active_accounts synchronized
CREATE OR REPLACE FUNCTION public.trg_upi_accounts_lifecycle_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_max_active integer := 1;
  v_active_cnt integer := 0;
BEGIN
  IF NEW.status = 'active' THEN
    NEW.is_active := true;
    NEW.is_enabled := true;
    IF NEW.first_activated_at IS NULL THEN
      NEW.first_activated_at := now();
    END IF;
    IF NEW.last_activated_at IS NULL OR (TG_OP = 'UPDATE' AND OLD.status <> 'active') THEN
      NEW.last_activated_at := now();
    END IF;
  ELSE
    IF TG_OP = 'UPDATE' AND OLD.is_active = true AND OLD.last_activated_at IS NOT NULL THEN
      NEW.total_active_seconds := COALESCE(OLD.total_active_seconds, 0)
        + GREATEST(0, EXTRACT(EPOCH FROM (now() - OLD.last_activated_at))::bigint);
    END IF;
    NEW.is_active := false;
    NEW.is_enabled := (NEW.status NOT IN ('disabled', 'maintenance', 'draft') AND COALESCE(NEW.is_archived, false) = false);
  END IF;

  IF COALESCE(NEW.display_name, '') = '' THEN
    NEW.display_name := NEW.account_holder_name;
  END IF;

  IF COALESCE(NEW.account_code, '') = '' THEN
    NEW.account_code := 'UPI-' || upper(substr(replace(NEW.id::text, '-', ''), 1, 6));
  END IF;

  IF NEW.is_active = true THEN
    SELECT COALESCE(max_active_accounts, 1) INTO v_max_active
    FROM public.upi_circle_settings WHERE id = 1;

    SELECT count(*) INTO v_active_cnt
    FROM public.upi_accounts
    WHERE is_active = true AND id <> NEW.id;

    IF (v_active_cnt + 1) > COALESCE(v_max_active, 1) THEN
      RAISE EXCEPTION 'UPI Circle Concurrency Violation: Active UPI account limit (%) reached.', v_max_active;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_upi_accounts_lifecycle_guard ON public.upi_accounts;
CREATE TRIGGER trg_upi_accounts_lifecycle_guard
  BEFORE INSERT OR UPDATE ON public.upi_accounts
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_upi_accounts_lifecycle_guard();

-- ------------------------------------------------------------------------------
-- 3. public.upi_payment_sessions (Locked QR Assignment Per Deposit Session)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.upi_payment_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_ref text NOT NULL UNIQUE,
  deposit_reference text NOT NULL UNIQUE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  wallet_id uuid NOT NULL REFERENCES public.player_wallets(id) ON DELETE RESTRICT,
  amount_inr numeric(12, 2),
  amount_paise bigint,
  upi_account_id uuid NOT NULL REFERENCES public.upi_accounts(id) ON DELETE RESTRICT,
  assigned_upi_id text NOT NULL,
  assigned_account_name text NOT NULL,
  assigned_holder_name text NOT NULL,
  assigned_phone_number text,
  assigned_qr_url text,
  assigned_account_code text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'submitted', 'expired', 'cancelled')),
  expires_at timestamptz NOT NULL,
  submitted_deposit_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_upi_payment_sessions_user_status
  ON public.upi_payment_sessions (user_id, status, expires_at DESC);

CREATE INDEX IF NOT EXISTS idx_upi_payment_sessions_account
  ON public.upi_payment_sessions (upi_account_id, created_at DESC);

-- ------------------------------------------------------------------------------
-- 4. Extend public.wallet_deposits with Session & Assigned QR Snapshot Columns
-- ------------------------------------------------------------------------------
ALTER TABLE public.wallet_deposits
  ADD COLUMN IF NOT EXISTS upi_account_id uuid REFERENCES public.upi_accounts(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS session_id uuid REFERENCES public.upi_payment_sessions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS assigned_upi_id text,
  ADD COLUMN IF NOT EXISTS assigned_account_name text,
  ADD COLUMN IF NOT EXISTS assigned_holder_name text,
  ADD COLUMN IF NOT EXISTS assigned_qr_url text,
  ADD COLUMN IF NOT EXISTS assigned_account_code text,
  ADD COLUMN IF NOT EXISTS expires_at timestamptz;

ALTER TABLE public.wallet_deposits
  DROP CONSTRAINT IF EXISTS wallet_deposits_status_check;

ALTER TABLE public.wallet_deposits
  ADD CONSTRAINT wallet_deposits_status_check CHECK (
    status IN ('pending', 'under_review', 'approved', 'rejected', 'expired', 'cancelled')
  );

CREATE INDEX IF NOT EXISTS idx_wallet_deposits_upi_account_status
  ON public.wallet_deposits (upi_account_id, status, approved_at DESC);

CREATE INDEX IF NOT EXISTS idx_wallet_deposits_approved_at
  ON public.wallet_deposits (approved_at DESC)
  WHERE status = 'approved';

CREATE INDEX IF NOT EXISTS idx_wallet_deposits_utr_upper
  ON public.wallet_deposits (upper(utr_reference));

-- ------------------------------------------------------------------------------
-- 5. Immutable History & Alert Tables
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.upi_rotation_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  from_upi_account_id uuid REFERENCES public.upi_accounts(id) ON DELETE SET NULL,
  to_upi_account_id uuid REFERENCES public.upi_accounts(id) ON DELETE SET NULL,
  trigger_type text NOT NULL CHECK (trigger_type IN (
    'automatic_limit_reached',
    'manual_admin_switch',
    'account_disabled',
    'account_paused',
    'initial_activation',
    'queue_exhausted_paused',
    'scheduled_activation',
    'emergency_pause',
    'emergency_resume',
    'capacity_reset',
    'recovery_rebuild'
  )),
  rotation_mode text,
  verified_payments_at_rotation integer NOT NULL DEFAULT 0,
  configured_limit integer NOT NULL DEFAULT 17,
  triggered_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  deposit_id_trigger uuid REFERENCES public.wallet_deposits(id) ON DELETE SET NULL,
  previous_state jsonb,
  new_state jsonb,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.upi_rotation_events
  ADD COLUMN IF NOT EXISTS rotation_mode text,
  ADD COLUMN IF NOT EXISTS previous_state jsonb,
  ADD COLUMN IF NOT EXISTS new_state jsonb;

ALTER TABLE public.upi_rotation_events
  DROP CONSTRAINT IF EXISTS upi_rotation_events_trigger_type_check;

ALTER TABLE public.upi_rotation_events
  ADD CONSTRAINT upi_rotation_events_trigger_type_check CHECK (trigger_type IN (
    'automatic_limit_reached',
    'manual_admin_switch',
    'account_disabled',
    'account_paused',
    'initial_activation',
    'queue_exhausted_paused',
    'scheduled_activation',
    'emergency_pause',
    'emergency_resume',
    'capacity_reset',
    'recovery_rebuild'
  ));

CREATE INDEX IF NOT EXISTS idx_upi_rotation_events_created
  ON public.upi_rotation_events (created_at DESC);

CREATE TABLE IF NOT EXISTS public.upi_payment_audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deposit_id uuid REFERENCES public.wallet_deposits(id) ON DELETE RESTRICT,
  upi_account_id uuid REFERENCES public.upi_accounts(id) ON DELETE RESTRICT,
  session_id uuid REFERENCES public.upi_payment_sessions(id) ON DELETE SET NULL,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  utr_reference text NOT NULL,
  amount_inr numeric(12, 2) NOT NULL,
  amount_paise bigint NOT NULL DEFAULT 0,
  verification_status text NOT NULL CHECK (
    verification_status IN ('approved', 'rejected', 'expired', 'cancelled', 'duplicate_utr_attempt')
  ),
  verified_by uuid REFERENCES auth.users(id) ON DELETE RESTRICT,
  verified_at timestamptz NOT NULL DEFAULT now(),
  rotation_triggered boolean NOT NULL DEFAULT false,
  rotation_event_id uuid REFERENCES public.upi_rotation_events(id) ON DELETE SET NULL,
  details jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.upi_payment_audit_logs
  ALTER COLUMN deposit_id DROP NOT NULL,
  ALTER COLUMN upi_account_id DROP NOT NULL,
  ALTER COLUMN verified_by DROP NOT NULL;

ALTER TABLE public.upi_payment_audit_logs
  ADD COLUMN IF NOT EXISTS session_id uuid REFERENCES public.upi_payment_sessions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS amount_paise bigint NOT NULL DEFAULT 0;

ALTER TABLE public.upi_payment_audit_logs
  DROP CONSTRAINT IF EXISTS upi_payment_audit_logs_verification_status_check;

ALTER TABLE public.upi_payment_audit_logs
  ADD CONSTRAINT upi_payment_audit_logs_verification_status_check CHECK (
    verification_status IN ('approved', 'rejected', 'expired', 'cancelled', 'duplicate_utr_attempt')
  );

CREATE INDEX IF NOT EXISTS idx_upi_payment_audit_logs_deposit
  ON public.upi_payment_audit_logs (deposit_id);

CREATE INDEX IF NOT EXISTS idx_upi_payment_audit_logs_account
  ON public.upi_payment_audit_logs (upi_account_id, verified_at DESC);

CREATE INDEX IF NOT EXISTS idx_upi_payment_audit_logs_utr
  ON public.upi_payment_audit_logs (utr_reference);

CREATE TABLE IF NOT EXISTS public.upi_admin_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  alert_type text NOT NULL CHECK (alert_type IN (
    'capacity_75',
    'capacity_90',
    'capacity_100',
    'auto_rotated',
    'no_eligible_qr',
    'collection_paused',
    'account_disabled',
    'duplicate_utr_spike',
    'high_pending_volume',
    'rotation_failure'
  )),
  severity text NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warning', 'critical')),
  upi_account_id uuid REFERENCES public.upi_accounts(id) ON DELETE SET NULL,
  deposit_id uuid REFERENCES public.wallet_deposits(id) ON DELETE SET NULL,
  title text NOT NULL,
  message text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_acknowledged boolean NOT NULL DEFAULT false,
  acknowledged_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  acknowledged_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_upi_admin_alerts_ack_created
  ON public.upi_admin_alerts (is_acknowledged, created_at DESC);

-- Immutability triggers on audit tables
CREATE OR REPLACE FUNCTION public.trg_enforce_audit_log_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'pg_temp'
AS $$
BEGIN
  RAISE EXCEPTION 'Security Violation: Audit log entries are strictly append-only and immutable.';
END;
$$;

REVOKE TRUNCATE, UPDATE, DELETE ON TABLE public.upi_rotation_events FROM PUBLIC, anon, authenticated;
REVOKE TRUNCATE, UPDATE, DELETE ON TABLE public.upi_payment_audit_logs FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_upi_rotation_events_immutable ON public.upi_rotation_events;
CREATE TRIGGER trg_upi_rotation_events_immutable
  BEFORE UPDATE OR DELETE ON public.upi_rotation_events
  FOR EACH ROW EXECUTE FUNCTION public.trg_enforce_audit_log_immutability();

DROP TRIGGER IF EXISTS trg_upi_rotation_events_truncate ON public.upi_rotation_events;
CREATE TRIGGER trg_upi_rotation_events_truncate
  BEFORE TRUNCATE ON public.upi_rotation_events
  FOR EACH STATEMENT EXECUTE FUNCTION public.trg_enforce_audit_log_immutability();

DROP TRIGGER IF EXISTS trg_upi_payment_audit_logs_immutable ON public.upi_payment_audit_logs;
CREATE TRIGGER trg_upi_payment_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON public.upi_payment_audit_logs
  FOR EACH ROW EXECUTE FUNCTION public.trg_enforce_audit_log_immutability();

DROP TRIGGER IF EXISTS trg_upi_payment_audit_logs_truncate ON public.upi_payment_audit_logs;
CREATE TRIGGER trg_upi_payment_audit_logs_truncate
  BEFORE TRUNCATE ON public.upi_payment_audit_logs
  FOR EACH STATEMENT EXECUTE FUNCTION public.trg_enforce_audit_log_immutability();

-- Historical delete protection on upi_accounts
CREATE OR REPLACE FUNCTION public.trg_protect_upi_account_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.wallet_deposits WHERE upi_account_id = OLD.id)
     OR EXISTS (SELECT 1 FROM public.upi_payment_sessions WHERE upi_account_id = OLD.id)
     OR EXISTS (SELECT 1 FROM public.upi_payment_audit_logs WHERE upi_account_id = OLD.id) THEN
    RAISE EXCEPTION 'Historical Protection: Cannot delete UPI account with deposit, session, or audit history. Disable or archive it instead.';
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_upi_account_delete ON public.upi_accounts;
CREATE TRIGGER trg_protect_upi_account_delete
  BEFORE DELETE ON public.upi_accounts
  FOR EACH ROW EXECUTE FUNCTION public.trg_protect_upi_account_delete();

-- ------------------------------------------------------------------------------
-- 6. Strict RLS & Privileges
-- ------------------------------------------------------------------------------
ALTER TABLE public.upi_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.upi_circle_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.upi_payment_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.upi_rotation_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.upi_payment_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.upi_admin_alerts ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.upi_accounts FROM PUBLIC, anon;
GRANT SELECT ON TABLE public.upi_accounts TO authenticated;
GRANT ALL ON TABLE public.upi_accounts TO service_role;

REVOKE ALL ON TABLE public.upi_circle_settings FROM PUBLIC, anon;
GRANT SELECT ON TABLE public.upi_circle_settings TO authenticated;
GRANT ALL ON TABLE public.upi_circle_settings TO service_role;

REVOKE ALL ON TABLE public.upi_payment_sessions FROM PUBLIC, anon;
GRANT SELECT ON TABLE public.upi_payment_sessions TO authenticated;
GRANT ALL ON TABLE public.upi_payment_sessions TO service_role;

REVOKE ALL ON TABLE public.upi_rotation_events FROM PUBLIC, anon;
GRANT SELECT ON TABLE public.upi_rotation_events TO authenticated;
GRANT ALL ON TABLE public.upi_rotation_events TO service_role;

REVOKE ALL ON TABLE public.upi_payment_audit_logs FROM PUBLIC, anon;
GRANT SELECT ON TABLE public.upi_payment_audit_logs TO authenticated;
GRANT ALL ON TABLE public.upi_payment_audit_logs TO service_role;

REVOKE ALL ON TABLE public.upi_admin_alerts FROM PUBLIC, anon;
GRANT SELECT, UPDATE ON TABLE public.upi_admin_alerts TO authenticated;
GRANT ALL ON TABLE public.upi_admin_alerts TO service_role;

-- Policies
DROP POLICY IF EXISTS "Financial admins can view upi accounts" ON public.upi_accounts;
DROP POLICY IF EXISTS "Financial admins can insert upi accounts" ON public.upi_accounts;
DROP POLICY IF EXISTS "Financial admins can update upi accounts" ON public.upi_accounts;
DROP POLICY IF EXISTS "Financial admins can delete upi accounts" ON public.upi_accounts;
CREATE POLICY "Financial admins can manage upi accounts"
  ON public.upi_accounts FOR ALL TO authenticated
  USING (public.is_financial_admin())
  WITH CHECK (public.is_financial_admin());

DROP POLICY IF EXISTS "Financial admins manage upi circle settings" ON public.upi_circle_settings;
CREATE POLICY "Financial admins manage upi circle settings"
  ON public.upi_circle_settings FOR ALL TO authenticated
  USING (public.is_financial_admin())
  WITH CHECK (public.is_financial_admin());

DROP POLICY IF EXISTS "Users read own upi sessions" ON public.upi_payment_sessions;
CREATE POLICY "Users read own upi sessions"
  ON public.upi_payment_sessions FOR SELECT TO authenticated
  USING (auth.uid() = user_id OR public.is_financial_admin());

DROP POLICY IF EXISTS "Financial admins can view upi rotation events" ON public.upi_rotation_events;
DROP POLICY IF EXISTS "Admins or service can insert rotation events" ON public.upi_rotation_events;
CREATE POLICY "Financial admins view upi rotation events"
  ON public.upi_rotation_events FOR SELECT TO authenticated
  USING (public.is_financial_admin());

DROP POLICY IF EXISTS "Financial admins can view upi payment audit logs" ON public.upi_payment_audit_logs;
DROP POLICY IF EXISTS "Admins or service can insert upi payment audit logs" ON public.upi_payment_audit_logs;
CREATE POLICY "Financial admins view upi payment audit logs"
  ON public.upi_payment_audit_logs FOR SELECT TO authenticated
  USING (public.is_financial_admin());

DROP POLICY IF EXISTS "Financial admins manage upi alerts" ON public.upi_admin_alerts;
CREATE POLICY "Financial admins manage upi alerts"
  ON public.upi_admin_alerts FOR ALL TO authenticated
  USING (public.is_financial_admin())
  WITH CHECK (public.is_financial_admin());

-- Ensure wallet_deposits policies grant SELECT to financial admins as well (using is_financial_admin())
DROP POLICY IF EXISTS "Users can view own deposits" ON public.wallet_deposits;
CREATE POLICY "Users can view own deposits"
  ON public.wallet_deposits FOR SELECT TO authenticated
  USING (auth.uid() = user_id OR public.is_financial_admin());

-- ------------------------------------------------------------------------------
-- 7. Seed Default Account from existing site_settings (if upi_accounts is empty)
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_settings jsonb;
  v_upi_id text;
  v_name text;
  v_phone text;
  v_qr_url text;
  v_count integer;
BEGIN
  SELECT count(*) INTO v_count FROM public.upi_accounts;
  IF v_count = 0 THEN
    SELECT value INTO v_settings
    FROM public.site_settings
    WHERE key = 'wallet_payment_settings';

    IF v_settings IS NOT NULL THEN
      v_upi_id := trim(COALESCE(v_settings->>'upi_id', ''));
      v_name := trim(COALESCE(v_settings->>'account_holder_name', 'eFootball Financial Desk'));
      v_phone := trim(COALESCE(v_settings->>'upi_phone_number', ''));
      v_qr_url := trim(COALESCE(v_settings->>'upi_qr_image_url', ''));

      IF length(v_upi_id) > 3 AND v_upi_id LIKE '%@%' THEN
        INSERT INTO public.upi_accounts (
          account_code,
          display_name,
          upi_id,
          account_holder_name,
          phone_number,
          qr_code_url,
          status,
          max_successful_transactions,
          verified_transactions_count,
          total_verified_count,
          total_approved_amount_paise,
          cycle_approved_amount_paise,
          is_active,
          is_enabled,
          priority,
          queue_order,
          notes,
          first_activated_at,
          last_activated_at
        ) VALUES (
          'UPI-001',
          'Primary Collection QR',
          v_upi_id,
          v_name,
          NULLIF(v_phone, ''),
          NULLIF(v_qr_url, ''),
          'active',
          17,
          0,
          0,
          0,
          0,
          true,
          true,
          1,
          1,
          'Initial active account seeded from wallet_payment_settings',
          now(),
          now()
        );
      END IF;
    END IF;
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 8. Internal Helper Functions
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._sync_wallet_payment_settings_from_upi(p_upi public.upi_accounts)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_existing jsonb;
BEGIN
  IF p_upi.id IS NULL THEN
    RETURN;
  END IF;

  SELECT value INTO v_existing
  FROM public.site_settings
  WHERE key = 'wallet_payment_settings';

  v_existing := COALESCE(v_existing, '{}'::jsonb);

  INSERT INTO public.site_settings (key, value, updated_at)
  VALUES (
    'wallet_payment_settings',
    v_existing || jsonb_build_object(
      'upi_id', p_upi.upi_id,
      'account_holder_name', p_upi.account_holder_name,
      'upi_phone_number', COALESCE(p_upi.phone_number, ''),
      'upi_qr_image_url', COALESCE(p_upi.qr_code_url, '')
    ),
    now()
  )
  ON CONFLICT (key) DO UPDATE SET
    value = EXCLUDED.value,
    updated_at = now();
END;
$$;

REVOKE ALL ON FUNCTION public._sync_wallet_payment_settings_from_upi(public.upi_accounts) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public._pick_next_eligible_upi_account(
  p_exclude_id uuid DEFAULT NULL,
  p_after_queue_order integer DEFAULT NULL
)
RETURNS public.upi_accounts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_settings public.upi_circle_settings%ROWTYPE;
  v_candidate public.upi_accounts%ROWTYPE;
BEGIN
  SELECT * INTO v_settings FROM public.upi_circle_settings WHERE id = 1;

  -- Check scheduled activations ready right now (if any queued account reached scheduled_activate_at)
  SELECT * INTO v_candidate
  FROM public.upi_accounts
  WHERE is_archived = false
    AND status = 'queued'
    AND is_enabled = true
    AND (p_exclude_id IS NULL OR id <> p_exclude_id)
    AND scheduled_activate_at IS NOT NULL
    AND scheduled_activate_at <= now()
    AND (hold_until IS NULL OR hold_until <= now())
    AND verified_transactions_count < max_successful_transactions
  ORDER BY scheduled_activate_at ASC, priority ASC, queue_order ASC
  LIMIT 1
  FOR UPDATE;

  IF FOUND THEN
    RETURN v_candidate;
  END IF;

  -- Check forced next account (if configured and eligible)
  IF v_settings.next_forced_account_id IS NOT NULL
     AND (p_exclude_id IS NULL OR v_settings.next_forced_account_id <> p_exclude_id) THEN
    SELECT * INTO v_candidate
    FROM public.upi_accounts
    WHERE id = v_settings.next_forced_account_id
      AND is_archived = false
      AND status IN ('queued', 'paused')
      AND (hold_until IS NULL OR hold_until <= now())
      AND verified_transactions_count < max_successful_transactions
    LIMIT 1
    FOR UPDATE;

    IF FOUND THEN
      UPDATE public.upi_circle_settings
      SET next_forced_account_id = NULL, updated_at = now()
      WHERE id = 1;
      RETURN v_candidate;
    END IF;
  END IF;

  -- Strategy-based selection among queued eligible accounts
  IF v_settings.rotation_mode = 'priority' THEN
    SELECT * INTO v_candidate
    FROM public.upi_accounts
    WHERE is_archived = false
      AND status = 'queued'
      AND is_enabled = true
      AND (p_exclude_id IS NULL OR id <> p_exclude_id)
      AND (hold_until IS NULL OR hold_until <= now())
      AND verified_transactions_count < max_successful_transactions
    ORDER BY priority ASC, queue_order ASC, created_at ASC
    LIMIT 1
    FOR UPDATE;
  ELSIF v_settings.rotation_mode = 'capacity' THEN
    SELECT * INTO v_candidate
    FROM public.upi_accounts
    WHERE is_archived = false
      AND status = 'queued'
      AND is_enabled = true
      AND (p_exclude_id IS NULL OR id <> p_exclude_id)
      AND (hold_until IS NULL OR hold_until <= now())
      AND verified_transactions_count < max_successful_transactions
    ORDER BY (max_successful_transactions - verified_transactions_count) DESC, priority ASC, queue_order ASC, created_at ASC
    LIMIT 1
    FOR UPDATE;
  ELSE
    -- sequential / automatic: prefer forward in queue_order first, else wrap to head of queue
    IF p_after_queue_order IS NOT NULL THEN
      SELECT * INTO v_candidate
      FROM public.upi_accounts
      WHERE is_archived = false
        AND status = 'queued'
        AND is_enabled = true
        AND (p_exclude_id IS NULL OR id <> p_exclude_id)
        AND (hold_until IS NULL OR hold_until <= now())
        AND verified_transactions_count < max_successful_transactions
        AND queue_order > p_after_queue_order
      ORDER BY queue_order ASC, priority ASC, created_at ASC
      LIMIT 1
      FOR UPDATE;
    END IF;

    IF v_candidate.id IS NULL THEN
      SELECT * INTO v_candidate
      FROM public.upi_accounts
      WHERE is_archived = false
        AND status = 'queued'
        AND is_enabled = true
        AND (p_exclude_id IS NULL OR id <> p_exclude_id)
        AND (hold_until IS NULL OR hold_until <= now())
        AND verified_transactions_count < max_successful_transactions
      ORDER BY queue_order ASC, priority ASC, created_at ASC
      LIMIT 1
      FOR UPDATE;
    END IF;
  END IF;

  RETURN v_candidate;
END;
$$;

REVOKE ALL ON FUNCTION public._pick_next_eligible_upi_account(uuid, integer) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public._expire_stale_upi_sessions_internal(p_user_id uuid DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_cnt integer := 0;
BEGIN
  UPDATE public.upi_payment_sessions
  SET status = 'expired',
      updated_at = now()
  WHERE status = 'active'
    AND expires_at <= now()
    AND (p_user_id IS NULL OR user_id = p_user_id);

  GET DIAGNOSTICS v_cnt = ROW_COUNT;
  RETURN v_cnt;
END;
$$;

REVOKE ALL ON FUNCTION public._expire_stale_upi_sessions_internal(uuid) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------------------------
-- 9. Public / Customer RPCs
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_active_upi_account()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_settings public.upi_circle_settings%ROWTYPE;
  v_account public.upi_accounts%ROWTYPE;
  v_legacy jsonb;
BEGIN
  SELECT * INTO v_settings FROM public.upi_circle_settings WHERE id = 1;

  IF NOT v_settings.global_upi_enabled OR v_settings.emergency_paused THEN
    RETURN jsonb_build_object(
      'success', true,
      'has_active_account', false,
      'account', null,
      'global_available', false,
      'message', COALESCE(v_settings.emergency_pause_reason, 'UPI deposits are temporarily paused for maintenance. Please try again shortly.')
    );
  END IF;

  IF v_settings.rotation_cooldown_until IS NOT NULL AND v_settings.rotation_cooldown_until > now() THEN
    RETURN jsonb_build_object(
      'success', true,
      'has_active_account', false,
      'account', null,
      'global_available', false,
      'cooldown_until', v_settings.rotation_cooldown_until,
      'message', 'UPI QR rotation cooling down briefly. Please retry in a few seconds.'
    );
  END IF;

  -- Pick an active account with remaining capacity
  SELECT * INTO v_account
  FROM public.upi_accounts
  WHERE status = 'active'
    AND is_active = true
    AND is_archived = false
    AND (hold_until IS NULL OR hold_until <= now())
    AND verified_transactions_count < max_successful_transactions
  ORDER BY last_activated_at ASC NULLS FIRST, priority ASC
  LIMIT 1;

  IF NOT FOUND THEN
    -- Check if legacy site_settings fallback applies when zero upi_accounts exist
    IF NOT EXISTS (SELECT 1 FROM public.upi_accounts WHERE is_archived = false) THEN
      SELECT value INTO v_legacy FROM public.site_settings WHERE key = 'wallet_payment_settings';
      IF v_legacy IS NOT NULL AND length(trim(COALESCE(v_legacy->>'upi_id', ''))) > 3 THEN
        RETURN jsonb_build_object(
          'success', true,
          'has_active_account', true,
          'global_available', true,
          'account', jsonb_build_object(
            'id', null,
            'upi_id', v_legacy->>'upi_id',
            'account_holder_name', COALESCE(v_legacy->>'account_holder_name', 'eFootball Tournament Admin'),
            'phone_number', v_legacy->>'upi_phone_number',
            'qr_code_url', v_legacy->>'upi_qr_image_url'
          )
        );
      END IF;
    END IF;

    RETURN jsonb_build_object(
      'success', true,
      'has_active_account', false,
      'global_available', true,
      'account', null,
      'message', 'Payment processing is temporarily paused while the next QR account activates. Please try again shortly.'
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'has_active_account', true,
    'global_available', true,
    'session_expiry_minutes', v_settings.session_expiry_minutes,
    'account', jsonb_build_object(
      'id', v_account.id,
      'account_code', v_account.account_code,
      'display_name', COALESCE(v_account.display_name, v_account.account_holder_name),
      'upi_id', v_account.upi_id,
      'account_holder_name', v_account.account_holder_name,
      'phone_number', v_account.phone_number,
      'qr_code_url', v_account.qr_code_url
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_active_upi_account() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_active_upi_account() TO authenticated, service_role;

-- Customer Payment Session Assignment RPC
CREATE OR REPLACE FUNCTION public.create_upi_payment_session(
  p_user_id uuid,
  p_wallet_id uuid,
  p_amount_inr numeric DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_caller_id uuid := auth.uid();
  v_is_service boolean := (
    COALESCE(auth.role(), '') = 'service_role'
    OR COALESCE(auth.jwt() ->> 'role', '') = 'service_role'
  );
  v_settings public.upi_circle_settings%ROWTYPE;
  v_session public.upi_payment_sessions%ROWTYPE;
  v_account public.upi_accounts%ROWTYPE;
  v_next public.upi_accounts%ROWTYPE;
  v_wallet public.player_wallets%ROWTYPE;
  v_session_ref text;
  v_deposit_ref text;
  v_date_str text := to_char(now(), 'YYYYMMDD');
  v_expires_at timestamptz;
BEGIN
  IF NOT v_is_service THEN
    IF v_caller_id IS NULL THEN
      RETURN jsonb_build_object('success', false, 'code', 'AUTH_REQUIRED', 'error', 'Authentication required.');
    END IF;
    IF v_caller_id <> p_user_id THEN
      RETURN jsonb_build_object('success', false, 'code', 'FORBIDDEN', 'error', 'Cannot create payment session for another user.');
    END IF;
  END IF;

  SELECT * INTO v_wallet FROM public.player_wallets WHERE id = p_wallet_id AND user_id = p_user_id;
  IF NOT FOUND OR v_wallet.status <> 'active' THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_WALLET', 'error', 'Active player wallet not found.');
  END IF;

  IF p_amount_inr IS NOT NULL AND (p_amount_inr < 10 OR p_amount_inr > 2000) THEN
    RETURN jsonb_build_object('success', false, 'code', 'AMOUNT_OUT_OF_RANGE', 'error', 'Deposit amount must be between ₹10 and ₹2000.');
  END IF;

  -- Expire any stale sessions for this user first
  PERFORM public._expire_stale_upi_sessions_internal(p_user_id);

  SELECT * INTO v_settings FROM public.upi_circle_settings WHERE id = 1;

  IF NOT v_settings.global_upi_enabled OR v_settings.emergency_paused THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'UPI_UNAVAILABLE',
      'error', COALESCE(v_settings.emergency_pause_reason, 'UPI collections are temporarily paused by administrators.')
    );
  END IF;

  IF v_settings.rotation_cooldown_until IS NOT NULL AND v_settings.rotation_cooldown_until > now() THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'ROTATION_COOLDOWN',
      'error', 'UPI QR rotation is initializing. Please wait a few seconds and try again.'
    );
  END IF;

  -- Return existing active unexpired session so customer QR & deposit ref remain stable
  SELECT * INTO v_session
  FROM public.upi_payment_sessions
  WHERE user_id = p_user_id
    AND status = 'active'
    AND expires_at > now()
  ORDER BY created_at DESC
  LIMIT 1
  FOR UPDATE;

  IF FOUND THEN
    IF p_amount_inr IS NOT NULL THEN
      UPDATE public.upi_payment_sessions
      SET amount_inr = p_amount_inr,
          amount_paise = round(p_amount_inr * 100)::bigint,
          updated_at = now()
      WHERE id = v_session.id;
      v_session.amount_inr := p_amount_inr;
      v_session.amount_paise := round(p_amount_inr * 100)::bigint;
    END IF;

    RETURN jsonb_build_object(
      'success', true,
      'resumed', true,
      'session', jsonb_build_object(
        'id', v_session.id,
        'session_ref', v_session.session_ref,
        'deposit_reference', v_session.deposit_reference,
        'upi_account_id', v_session.upi_account_id,
        'assigned_upi_id', v_session.assigned_upi_id,
        'assigned_account_name', v_session.assigned_account_name,
        'assigned_holder_name', v_session.assigned_holder_name,
        'assigned_phone_number', v_session.assigned_phone_number,
        'assigned_qr_url', v_session.assigned_qr_url,
        'assigned_account_code', v_session.assigned_account_code,
        'expires_at', v_session.expires_at,
        'amount_inr', v_session.amount_inr
      )
    );
  END IF;

  -- Advisory lock while selecting/auto-activating an eligible active QR
  PERFORM pg_advisory_xact_lock(hashtext('upi_circle_rotation_lock'));

  -- Pick eligible active account with capacity remaining
  SELECT * INTO v_account
  FROM public.upi_accounts
  WHERE status = 'active'
    AND is_active = true
    AND is_archived = false
    AND (hold_until IS NULL OR hold_until <= now())
    AND verified_transactions_count < max_successful_transactions
  ORDER BY verified_transactions_count ASC, last_activated_at ASC
  LIMIT 1;

  -- Auto-activate next queued account if none active & auto_activate is on
  IF v_account.id IS NULL AND v_settings.auto_activate AND v_settings.rotation_mode <> 'manual' THEN
    v_next := public._pick_next_eligible_upi_account(NULL, NULL);
    IF v_next.id IS NOT NULL THEN
      UPDATE public.upi_accounts
      SET status = 'active',
          verified_transactions_count = 0,
          cycle_approved_amount_paise = 0,
          first_activated_at = COALESCE(first_activated_at, now()),
          last_activated_at = now(),
          updated_at = now()
      WHERE id = v_next.id
      RETURNING * INTO v_account;

      PERFORM public._sync_wallet_payment_settings_from_upi(v_account);

      INSERT INTO public.upi_rotation_events (
        from_upi_account_id, to_upi_account_id, trigger_type, rotation_mode,
        verified_payments_at_rotation, configured_limit, notes
      ) VALUES (
        NULL, v_account.id, 'initial_activation', v_settings.rotation_mode,
        0, v_account.max_successful_transactions,
        'Auto-activated queued account ' || v_account.account_holder_name || ' for customer payment session'
      );
    END IF;
  END IF;

  IF v_account.id IS NULL THEN
    -- Log critical alert once per 10 minutes if no eligible QR available
    IF NOT EXISTS (
      SELECT 1 FROM public.upi_admin_alerts
      WHERE alert_type = 'no_eligible_qr'
        AND created_at > now() - interval '10 minutes'
    ) THEN
      INSERT INTO public.upi_admin_alerts (alert_type, severity, title, message)
      VALUES (
        'no_eligible_qr',
        'critical',
        'No Eligible UPI QR Available',
        'A customer attempted to open Add Money, but no active or queued UPI account has remaining capacity.'
      );
    END IF;

    RETURN jsonb_build_object(
      'success', false,
      'code', 'NO_ELIGIBLE_UPI',
      'error', 'UPI payment collection is temporarily unavailable. Please try again shortly.'
    );
  END IF;

  v_session_ref := 'SES-' || v_date_str || '-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
  v_deposit_ref := 'DEP-' || v_date_str || '-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
  v_expires_at := now() + make_interval(mins => COALESCE(v_settings.session_expiry_minutes, 20));

  INSERT INTO public.upi_payment_sessions (
    session_ref,
    deposit_reference,
    user_id,
    wallet_id,
    amount_inr,
    amount_paise,
    upi_account_id,
    assigned_upi_id,
    assigned_account_name,
    assigned_holder_name,
    assigned_phone_number,
    assigned_qr_url,
    assigned_account_code,
    status,
    expires_at,
    created_at,
    updated_at
  ) VALUES (
    v_session_ref,
    v_deposit_ref,
    p_user_id,
    p_wallet_id,
    p_amount_inr,
    CASE WHEN p_amount_inr IS NOT NULL THEN round(p_amount_inr * 100)::bigint ELSE NULL END,
    v_account.id,
    v_account.upi_id,
    COALESCE(v_account.display_name, v_account.account_holder_name),
    v_account.account_holder_name,
    v_account.phone_number,
    v_account.qr_code_url,
    v_account.account_code,
    'active',
    v_expires_at,
    now(),
    now()
  )
  RETURNING * INTO v_session;

  RETURN jsonb_build_object(
    'success', true,
    'resumed', false,
    'session', jsonb_build_object(
      'id', v_session.id,
      'session_ref', v_session.session_ref,
      'deposit_reference', v_session.deposit_reference,
      'upi_account_id', v_session.upi_account_id,
      'assigned_upi_id', v_session.assigned_upi_id,
      'assigned_account_name', v_session.assigned_account_name,
      'assigned_holder_name', v_session.assigned_holder_name,
      'assigned_phone_number', v_session.assigned_phone_number,
      'assigned_qr_url', v_session.assigned_qr_url,
      'assigned_account_code', v_session.assigned_account_code,
      'expires_at', v_session.expires_at,
      'amount_inr', v_session.amount_inr
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.create_upi_payment_session(uuid, uuid, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_upi_payment_session(uuid, uuid, numeric) TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 10. Upgraded submit_wallet_deposit_request (Session-Locked & UTR Audited)
-- ------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.submit_wallet_deposit_request(uuid, uuid, numeric, bigint, text, text, text, text, text);

CREATE OR REPLACE FUNCTION public.submit_wallet_deposit_request(
  p_user_id                    uuid,
  p_wallet_id                  uuid,
  p_amount_inr                 numeric,
  p_amount_paise               bigint,
  p_deposit_reference          text,
  p_utr_reference              text,
  p_proof_image_path           text,
  p_proof_cloudinary_public_id text DEFAULT NULL,
  p_player_notes               text DEFAULT NULL,
  p_session_id                 uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_caller_id           uuid := auth.uid();
  v_is_service          boolean := (
    COALESCE(auth.role(), '') = 'service_role'
    OR COALESCE(auth.jwt() ->> 'role', '') = 'service_role'
  );
  v_effective_user_id   uuid;
  v_deposit_id          uuid;
  v_deposit_ref         text := trim(COALESCE(p_deposit_reference, ''));
  v_clean_utr           text := upper(trim(COALESCE(p_utr_reference, '')));
  v_clean_proof         text := trim(COALESCE(p_proof_image_path, ''));
  v_clean_cld_id        text := trim(COALESCE(p_proof_cloudinary_public_id, ''));
  v_safe_uid_hyphen     text;
  v_safe_uid_no_hyphen  text;
  v_session             public.upi_payment_sessions%ROWTYPE;
  v_upi                 public.upi_accounts%ROWTYPE;
  v_settings            public.upi_circle_settings%ROWTYPE;
  v_upi_id              text;
  v_acc_name            text;
  v_holder_name         text;
  v_qr_url              text;
  v_acc_code            text;
  v_upi_account_id      uuid;
  v_expires_at          timestamptz;
  v_dup_attempts        integer := 0;
  v_pending_cnt         integer := 0;
BEGIN
  IF v_is_service THEN
    v_effective_user_id := p_user_id;
  ELSE
    IF v_caller_id IS NULL THEN
      RETURN jsonb_build_object('success', false, 'code', 'AUTH_REQUIRED', 'error', 'Authentication required. Please sign in and try again.');
    END IF;
    IF v_caller_id <> p_user_id THEN
      RETURN jsonb_build_object('success', false, 'code', 'FORBIDDEN', 'error', 'You can only submit deposits for your own account.');
    END IF;
    v_effective_user_id := v_caller_id;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.player_wallets
    WHERE id = p_wallet_id AND user_id = v_effective_user_id AND status = 'active'
  ) THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_WALLET', 'error', 'Active wallet not found or does not belong to your account.');
  END IF;

  IF p_amount_inr IS NULL OR p_amount_inr < 10 OR p_amount_inr > 2000 THEN
    RETURN jsonb_build_object('success', false, 'code', 'AMOUNT_OUT_OF_RANGE', 'error', 'Deposit amount must be between ₹10 and ₹2000.');
  END IF;

  IF p_amount_paise IS NULL OR p_amount_paise <> round(p_amount_inr * 100)::bigint THEN
    RETURN jsonb_build_object('success', false, 'code', 'AMOUNT_MISMATCH', 'error', 'Amount values in paise and INR are inconsistent.');
  END IF;

  IF length(v_clean_utr) < 6 OR length(v_clean_utr) > 30 THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_UTR', 'error', 'Please enter a valid 6 to 30 character UTR / Transaction Reference ID.');
  END IF;

  IF v_clean_proof = '' THEN
    RETURN jsonb_build_object('success', false, 'code', 'PROOF_REQUIRED', 'error', 'Payment screenshot proof is required.');
  END IF;

  IF v_clean_cld_id <> '' THEN
    v_safe_uid_hyphen := v_effective_user_id::text;
    v_safe_uid_no_hyphen := replace(v_effective_user_id::text, '-', '');

    IF NOT (
      v_clean_cld_id LIKE 'efootball/payment-proofs/' || v_safe_uid_hyphen || '/%'
      OR v_clean_cld_id LIKE 'efootball/payment-proofs/' || v_safe_uid_no_hyphen || '/%'
    ) THEN
      RETURN jsonb_build_object('success', false, 'code', 'INVALID_PROOF_OWNERSHIP', 'error', 'Payment proof screenshot reference does not belong to your account.');
    END IF;
  END IF;

  -- Check Duplicate UTR (and log duplicate attempt + anomaly alert)
  IF EXISTS (
    SELECT 1 FROM public.wallet_deposits
    WHERE upper(utr_reference) = v_clean_utr
      AND status IN ('under_review', 'approved', 'pending')
  ) THEN
    INSERT INTO public.upi_payment_audit_logs (
      user_id, utr_reference, amount_inr, amount_paise, verification_status,
      details, created_at
    ) VALUES (
      v_effective_user_id, v_clean_utr, p_amount_inr, p_amount_paise, 'duplicate_utr_attempt',
      jsonb_build_object('session_id', p_session_id, 'reason', 'UTR already exists in pending/under_review/approved'),
      now()
    );

    SELECT count(*) INTO v_dup_attempts
    FROM public.upi_payment_audit_logs
    WHERE verification_status = 'duplicate_utr_attempt'
      AND created_at > now() - interval '1 hour';

    IF v_dup_attempts >= 2 AND NOT EXISTS (
      SELECT 1 FROM public.upi_admin_alerts
      WHERE alert_type = 'duplicate_utr_spike' AND created_at > now() - interval '30 minutes'
    ) THEN
      INSERT INTO public.upi_admin_alerts (alert_type, severity, title, message, metadata)
      VALUES (
        'duplicate_utr_spike',
        'warning',
        'Duplicate UTR Attempts Detected',
        v_dup_attempts::text || ' duplicate UTR submission attempts occurred within the last hour (Latest: ' || v_clean_utr || ').',
        jsonb_build_object('recent_attempts', v_dup_attempts, 'latest_utr', v_clean_utr)
      );
    END IF;

    RETURN jsonb_build_object(
      'success', false,
      'code', 'DUPLICATE_UTR',
      'error', 'This UTR / Transaction Reference ID has already been submitted. Duplicate submissions are not allowed.'
    );
  END IF;

  -- Resolve UPI assignment from locked Session OR active eligible UPI account
  IF p_session_id IS NOT NULL THEN
    SELECT * INTO v_session
    FROM public.upi_payment_sessions
    WHERE id = p_session_id AND user_id = v_effective_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', false, 'code', 'INVALID_SESSION', 'error', 'Payment session not found. Please start a fresh deposit.');
    END IF;

    IF v_session.status = 'expired' OR v_session.expires_at <= now() THEN
      UPDATE public.upi_payment_sessions SET status = 'expired', updated_at = now() WHERE id = v_session.id;
      RETURN jsonb_build_object('success', false, 'code', 'SESSION_EXPIRED', 'error', 'Your payment session has expired. Please request a fresh QR session.');
    END IF;

    IF v_session.status <> 'active' THEN
      RETURN jsonb_build_object('success', false, 'code', 'SESSION_ALREADY_USED', 'error', 'This payment session was already used. Please open a new payment session.');
    END IF;

    v_upi_account_id := v_session.upi_account_id;
    v_upi_id := v_session.assigned_upi_id;
    v_acc_name := v_session.assigned_account_name;
    v_holder_name := v_session.assigned_holder_name;
    v_qr_url := v_session.assigned_qr_url;
    v_acc_code := v_session.assigned_account_code;
    v_deposit_ref := COALESCE(NULLIF(v_session.deposit_reference, ''), v_deposit_ref);
    v_expires_at := v_session.expires_at;
  ELSE
    SELECT * INTO v_settings FROM public.upi_circle_settings WHERE id = 1;
    IF NOT v_settings.global_upi_enabled OR v_settings.emergency_paused THEN
      RETURN jsonb_build_object('success', false, 'code', 'UPI_UNAVAILABLE', 'error', 'UPI collections are temporarily paused.');
    END IF;

    SELECT * INTO v_upi
    FROM public.upi_accounts
    WHERE status = 'active' AND is_active = true AND is_archived = false
    ORDER BY verified_transactions_count ASC
    LIMIT 1;

    IF FOUND THEN
      v_upi_account_id := v_upi.id;
      v_upi_id := v_upi.upi_id;
      v_acc_name := COALESCE(v_upi.display_name, v_upi.account_holder_name);
      v_holder_name := v_upi.account_holder_name;
      v_qr_url := v_upi.qr_code_url;
      v_acc_code := v_upi.account_code;
    END IF;
  END IF;

  INSERT INTO public.wallet_deposits (
    deposit_reference,
    user_id,
    wallet_id,
    amount_paise,
    amount_inr,
    status,
    payment_method,
    utr_reference,
    proof_image_path,
    proof_cloudinary_public_id,
    proof_asset_type,
    admin_notes,
    upi_account_id,
    session_id,
    assigned_upi_id,
    assigned_account_name,
    assigned_holder_name,
    assigned_qr_url,
    assigned_account_code,
    expires_at,
    created_at,
    updated_at
  ) VALUES (
    v_deposit_ref,
    v_effective_user_id,
    p_wallet_id,
    p_amount_paise,
    p_amount_inr,
    'under_review',
    'upi_qr',
    v_clean_utr,
    v_clean_proof,
    NULLIF(v_clean_cld_id, ''),
    CASE WHEN v_clean_cld_id <> '' THEN 'cloudinary' ELSE 'supabase' END,
    NULLIF(trim(COALESCE(p_player_notes, '')), ''),
    v_upi_account_id,
    p_session_id,
    v_upi_id,
    v_acc_name,
    v_holder_name,
    v_qr_url,
    v_acc_code,
    v_expires_at,
    now(),
    now()
  )
  RETURNING id INTO v_deposit_id;

  IF p_session_id IS NOT NULL THEN
    UPDATE public.upi_payment_sessions
    SET status = 'submitted',
        amount_inr = p_amount_inr,
        amount_paise = p_amount_paise,
        submitted_deposit_id = v_deposit_id,
        updated_at = now()
    WHERE id = p_session_id;
  END IF;

  -- Smart alert: High Pending Deposit Volume (>= 10 unreviewed)
  SELECT count(*) INTO v_pending_cnt
  FROM public.wallet_deposits
  WHERE status IN ('pending', 'under_review');

  IF v_pending_cnt >= 10 AND NOT EXISTS (
    SELECT 1 FROM public.upi_admin_alerts
    WHERE alert_type = 'high_pending_volume' AND created_at > now() - interval '30 minutes'
  ) THEN
    INSERT INTO public.upi_admin_alerts (alert_type, severity, deposit_id, title, message, metadata)
    VALUES (
      'high_pending_volume',
      'warning',
      v_deposit_id,
      'High Pending Deposit Queue',
      v_pending_cnt::text || ' deposits are currently awaiting verification.',
      jsonb_build_object('pending_count', v_pending_cnt)
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'deposit_id', v_deposit_id,
    'deposit_reference', v_deposit_ref,
    'upi_account_id', v_upi_account_id,
    'assigned_upi_id', v_upi_id,
    'assigned_account_name', v_acc_name
  );

EXCEPTION
  WHEN unique_violation THEN
    RETURN jsonb_build_object('success', false, 'code', 'DUPLICATE_UTR', 'error', 'This UTR / Transaction Reference ID has already been submitted.');
END;
$$;

REVOKE ALL ON FUNCTION public.submit_wallet_deposit_request(uuid, uuid, numeric, bigint, text, text, text, text, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_wallet_deposit_request(uuid, uuid, numeric, bigint, text, text, text, text, text, uuid) TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 11. Atomic Approval RPC with Rotation, Threshold Alerts & Financial Safety
-- ------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.admin_approve_wallet_deposit(uuid, uuid, text);

CREATE OR REPLACE FUNCTION public.admin_approve_wallet_deposit(
  p_deposit_id  uuid,
  p_admin_id    uuid DEFAULT NULL,
  p_admin_notes text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_caller_id         uuid := auth.uid();
  v_is_service        boolean := (
    COALESCE(auth.role(), '') = 'service_role'
    OR COALESCE(auth.jwt() ->> 'role', '') = 'service_role'
  );
  v_acting_admin_id   uuid;
  v_deposit           public.wallet_deposits%ROWTYPE;
  v_wallet            public.player_wallets%ROWTYPE;
  v_settings          public.upi_circle_settings%ROWTYPE;
  v_upi               public.upi_accounts%ROWTYPE;
  v_next              public.upi_accounts%ROWTYPE;
  v_balance_before    bigint;
  v_balance_after     bigint;
  v_tx_ref            text;
  v_date_str          text := to_char(now(), 'YYYYMMDD');
  v_old_cycle         integer := 0;
  v_new_cycle         integer := 0;
  v_new_total         integer := 0;
  v_old_pct           numeric := 0;
  v_new_pct           numeric := 0;
  v_rotation_triggered boolean := false;
  v_rotation_event_id uuid := NULL;
BEGIN
  IF v_is_service THEN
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
    RETURN jsonb_build_object('success', false, 'code', 'FORBIDDEN', 'error', 'Unauthorized: Requires financial administrator privileges (super_admin or finance_admin).');
  END IF;

  -- Lock deposit row
  SELECT * INTO v_deposit FROM public.wallet_deposits WHERE id = p_deposit_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Deposit request not found.');
  END IF;

  IF v_deposit.status NOT IN ('pending', 'under_review') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Deposit request is already processed. Current status: ' || v_deposit.status);
  END IF;

  IF v_deposit.amount_paise <> round(v_deposit.amount_inr * 100)::bigint THEN
    RETURN jsonb_build_object('success', false, 'error', 'Financial anomaly detected: deposit amount paise/INR mismatch.');
  END IF;

  -- Lock player wallet
  SELECT * INTO v_wallet FROM public.player_wallets WHERE id = v_deposit.wallet_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Target player wallet not found.');
  END IF;

  IF v_wallet.status <> 'active' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Player wallet is not active (status: ' || v_wallet.status || ').');
  END IF;

  -- Credit wallet atomically (with idempotency key protection)
  v_balance_before := v_wallet.available_balance_paise;
  v_balance_after := v_balance_before + v_deposit.amount_paise;

  UPDATE public.player_wallets
  SET available_balance_paise = v_balance_after,
      total_deposited_paise = total_deposited_paise + v_deposit.amount_paise,
      version = version + 1,
      updated_at = now()
  WHERE id = v_wallet.id;

  v_tx_ref := 'TX-DEP-' || v_date_str || '-' || upper(substr(p_deposit_id::text, 1, 8));

  INSERT INTO public.wallet_transactions (
    transaction_ref, wallet_id, user_id, transaction_type, amount_paise, amount_inr,
    balance_after_paise, status, reference_type, reference_id, description, idempotency_key, created_at
  ) VALUES (
    v_tx_ref, v_wallet.id, v_deposit.user_id, 'DEPOSIT_APPROVED', v_deposit.amount_paise, v_deposit.amount_inr,
    v_balance_after, 'completed', 'deposit', p_deposit_id::text,
    'UPI Deposit Approved (UTR: ' || v_deposit.utr_reference || ')',
    'dep-apprv-' || p_deposit_id::text,
    now()
  );

  -- Evaluate assigned UPI account counters & atomic rotation
  IF v_deposit.upi_account_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('upi_circle_rotation_lock'));
    SELECT * INTO v_settings FROM public.upi_circle_settings WHERE id = 1 FOR UPDATE;
    SELECT * INTO v_upi FROM public.upi_accounts WHERE id = v_deposit.upi_account_id FOR UPDATE;

    IF FOUND THEN
      v_old_cycle := v_upi.verified_transactions_count;
      v_new_cycle := v_old_cycle + 1;
      v_new_total := v_upi.total_verified_count + 1;

      v_old_pct := (v_old_cycle::numeric / GREATEST(v_upi.max_successful_transactions, 1)::numeric) * 100;
      v_new_pct := (v_new_cycle::numeric / GREATEST(v_upi.max_successful_transactions, 1)::numeric) * 100;

      IF v_old_pct < 75 AND v_new_pct >= 75 AND v_new_pct < 90 THEN
        INSERT INTO public.upi_admin_alerts (alert_type, severity, upi_account_id, deposit_id, title, message, metadata)
        VALUES (
          'capacity_75', 'info', v_upi.id, p_deposit_id,
          COALESCE(v_upi.display_name, v_upi.account_holder_name) || ' reached 75% capacity',
          v_new_cycle || ' / ' || v_upi.max_successful_transactions || ' approved transfers completed.',
          jsonb_build_object('count', v_new_cycle, 'limit', v_upi.max_successful_transactions)
        );
      ELSIF v_old_pct < 90 AND v_new_pct >= 90 AND v_new_cycle < v_upi.max_successful_transactions THEN
        INSERT INTO public.upi_admin_alerts (alert_type, severity, upi_account_id, deposit_id, title, message, metadata)
        VALUES (
          'capacity_90', 'warning', v_upi.id, p_deposit_id,
          COALESCE(v_upi.display_name, v_upi.account_holder_name) || ' reached 90% capacity',
          v_new_cycle || ' / ' || v_upi.max_successful_transactions || ' approved transfers completed. Prepare next QR.',
          jsonb_build_object('count', v_new_cycle, 'limit', v_upi.max_successful_transactions)
        );
      END IF;

      -- Check if account reached its cycle limit and was active
      IF v_new_cycle >= v_upi.max_successful_transactions AND v_upi.is_active = true THEN
        INSERT INTO public.upi_admin_alerts (alert_type, severity, upi_account_id, deposit_id, title, message, metadata)
        VALUES (
          'capacity_100', 'warning', v_upi.id, p_deposit_id,
          COALESCE(v_upi.display_name, v_upi.account_holder_name) || ' reached 100% capacity',
          'Completed all ' || v_upi.max_successful_transactions || ' approved transfers.',
          jsonb_build_object('count', v_new_cycle, 'limit', v_upi.max_successful_transactions)
        );

        IF v_settings.auto_activate AND v_settings.rotation_mode <> 'manual' AND v_settings.global_upi_enabled AND NOT v_settings.emergency_paused THEN
          v_next := public._pick_next_eligible_upi_account(v_upi.id, v_upi.queue_order);
        END IF;

        IF v_next.id IS NOT NULL THEN
          -- Mark exhausted/completed account inactive (preserve cycle count for analytics)
          UPDATE public.upi_accounts
          SET status = 'completed',
              is_active = false,
              verified_transactions_count = v_new_cycle,
              total_verified_count = v_new_total,
              cycle_approved_amount_paise = cycle_approved_amount_paise + v_deposit.amount_paise,
              total_approved_amount_paise = total_approved_amount_paise + v_deposit.amount_paise,
              rotation_count = rotation_count + 1,
              last_payment_at = now(),
              last_rotated_at = now(),
              updated_at = now()
          WHERE id = v_upi.id;

          -- Activate next queued account with fresh cycle counter 0
          UPDATE public.upi_accounts
          SET status = 'active',
              is_active = true,
              is_enabled = true,
              verified_transactions_count = 0,
              cycle_approved_amount_paise = 0,
              first_activated_at = COALESCE(first_activated_at, now()),
              last_activated_at = now(),
              updated_at = now()
          WHERE id = v_next.id
          RETURNING * INTO v_next;

          IF v_settings.pause_between_rotations_seconds > 0 THEN
            UPDATE public.upi_circle_settings
            SET rotation_cooldown_until = now() + make_interval(secs => v_settings.pause_between_rotations_seconds),
                updated_at = now()
            WHERE id = 1;
          END IF;

          PERFORM public._sync_wallet_payment_settings_from_upi(v_next);
          v_rotation_triggered := true;

          INSERT INTO public.upi_rotation_events (
            from_upi_account_id, to_upi_account_id, trigger_type, rotation_mode,
            verified_payments_at_rotation, configured_limit, triggered_by, deposit_id_trigger,
            notes, created_at
          ) VALUES (
            v_upi.id, v_next.id, 'automatic_limit_reached', v_settings.rotation_mode,
            v_new_cycle, v_upi.max_successful_transactions, v_acting_admin_id, p_deposit_id,
            'Limit of ' || v_upi.max_successful_transactions || ' approved transfers reached. Rotated to ' || COALESCE(v_next.display_name, v_next.account_holder_name),
            now()
          ) RETURNING id INTO v_rotation_event_id;

          INSERT INTO public.upi_admin_alerts (alert_type, severity, upi_account_id, deposit_id, title, message, metadata)
          VALUES (
            'auto_rotated', 'info', v_next.id, p_deposit_id,
            'Automatic QR Rotation Completed',
            COALESCE(v_upi.display_name, v_upi.account_holder_name) || ' completed ' || v_upi.max_successful_transactions || ' transfers. Activated ' || COALESCE(v_next.display_name, v_next.account_holder_name) || '.',
            jsonb_build_object('from_id', v_upi.id, 'to_id', v_next.id, 'rotation_event_id', v_rotation_event_id)
          );
        ELSE
          -- Queue exhausted or manual hold: mark exhausted and inactive
          UPDATE public.upi_accounts
          SET status = 'exhausted',
              is_active = false,
              verified_transactions_count = v_new_cycle,
              total_verified_count = v_new_total,
              cycle_approved_amount_paise = cycle_approved_amount_paise + v_deposit.amount_paise,
              total_approved_amount_paise = total_approved_amount_paise + v_deposit.amount_paise,
              rotation_count = rotation_count + 1,
              last_payment_at = now(),
              last_rotated_at = now(),
              updated_at = now()
          WHERE id = v_upi.id;

          v_rotation_triggered := true;

          INSERT INTO public.upi_rotation_events (
            from_upi_account_id, to_upi_account_id, trigger_type, rotation_mode,
            verified_payments_at_rotation, configured_limit, triggered_by, deposit_id_trigger,
            notes, created_at
          ) VALUES (
            v_upi.id, NULL, 'queue_exhausted_paused', v_settings.rotation_mode,
            v_new_cycle, v_upi.max_successful_transactions, v_acting_admin_id, p_deposit_id,
            'Queue exhausted or manual mode active after limit reached. No eligible next account activated.',
            now()
          ) RETURNING id INTO v_rotation_event_id;

          INSERT INTO public.upi_admin_alerts (alert_type, severity, upi_account_id, deposit_id, title, message)
          VALUES (
            'no_eligible_qr', 'critical', v_upi.id, p_deposit_id,
            'No Eligible Next UPI QR in Queue',
            COALESCE(v_upi.display_name, v_upi.account_holder_name) || ' hit limit ' || v_upi.max_successful_transactions || ' and no eligible queued QR was found.'
          );
        END IF;
      ELSE
        -- Standard increment without rotation
        UPDATE public.upi_accounts
        SET verified_transactions_count = v_new_cycle,
            total_verified_count = v_new_total,
            cycle_approved_amount_paise = cycle_approved_amount_paise + v_deposit.amount_paise,
            total_approved_amount_paise = total_approved_amount_paise + v_deposit.amount_paise,
            last_payment_at = now(),
            updated_at = now()
        WHERE id = v_upi.id;
      END IF;

      INSERT INTO public.upi_payment_audit_logs (
        deposit_id, upi_account_id, session_id, user_id, utr_reference, amount_inr, amount_paise,
        verification_status, verified_by, verified_at, rotation_triggered, rotation_event_id, details, created_at
      ) VALUES (
        p_deposit_id, v_upi.id, v_deposit.session_id, v_deposit.user_id, v_deposit.utr_reference, v_deposit.amount_inr, v_deposit.amount_paise,
        'approved', v_acting_admin_id, now(), v_rotation_triggered, v_rotation_event_id,
        jsonb_build_object(
          'cycle_count_before', v_old_cycle,
          'cycle_count_after', v_new_cycle,
          'max_limit', v_upi.max_successful_transactions,
          'assigned_upi_id', v_deposit.assigned_upi_id
        ),
        now()
      );
    END IF;
  END IF;

  -- Finalize deposit row
  UPDATE public.wallet_deposits
  SET status = 'approved',
      reviewed_by = v_acting_admin_id,
      reviewed_at = now(),
      approved_at = now(),
      admin_notes = NULLIF(trim(COALESCE(p_admin_notes, '')), ''),
      updated_at = now()
  WHERE id = p_deposit_id;

  -- Notify customer
  INSERT INTO public.player_notifications (
    user_id, title, message, type, action_url, created_at
  ) VALUES (
    v_deposit.user_id,
    'Wallet Credited Successfully',
    '₹' || v_deposit.amount_inr::text || ' has been successfully credited to your wallet.',
    'financial',
    '/dashboard/wallet?tab=deposits',
    now()
  );

  -- Financial audit log
  INSERT INTO public.financial_audit_logs (
    actor_id, action, target_type, target_id, previous_state, new_state, metadata, created_at
  ) VALUES (
    v_acting_admin_id, 'APPROVE_WALLET_DEPOSIT', 'wallet_deposits', p_deposit_id::text,
    jsonb_build_object('status', v_deposit.status, 'available_balance_paise', v_balance_before),
    jsonb_build_object('status', 'approved', 'available_balance_paise', v_balance_after),
    jsonb_build_object(
      'utr', v_deposit.utr_reference,
      'amount_inr', v_deposit.amount_inr,
      'upi_account_id', v_deposit.upi_account_id,
      'rotation_triggered', v_rotation_triggered,
      'rotation_event_id', v_rotation_event_id
    ),
    now()
  );

  RETURN jsonb_build_object(
    'success', true,
    'deposit_id', p_deposit_id,
    'amount_inr', v_deposit.amount_inr,
    'new_balance_paise', v_balance_after,
    'transaction_ref', v_tx_ref,
    'rotation_triggered', v_rotation_triggered,
    'rotation_event_id', v_rotation_event_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_approve_wallet_deposit(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_approve_wallet_deposit(uuid, uuid, text) TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 12. Rejection RPC (Also records upi_payment_audit_logs, NEVER increments UPI counter)
-- ------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.admin_reject_wallet_deposit(uuid, uuid, text);

CREATE OR REPLACE FUNCTION public.admin_reject_wallet_deposit(
  p_deposit_id       uuid,
  p_admin_id         uuid DEFAULT NULL,
  p_rejection_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_caller_id       uuid := auth.uid();
  v_is_service      boolean := (
    COALESCE(auth.role(), '') = 'service_role'
    OR COALESCE(auth.jwt() ->> 'role', '') = 'service_role'
  );
  v_acting_admin_id uuid;
  v_deposit         public.wallet_deposits%ROWTYPE;
  v_reason          text := trim(COALESCE(p_rejection_reason, ''));
BEGIN
  IF v_is_service THEN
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

  IF length(v_reason) < 3 THEN
    RETURN jsonb_build_object('success', false, 'error', 'A valid rejection explanation reason is required (minimum 3 characters).');
  END IF;

  SELECT * INTO v_deposit FROM public.wallet_deposits WHERE id = p_deposit_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Deposit request not found.');
  END IF;

  IF v_deposit.status NOT IN ('pending', 'under_review') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Deposit request is already processed. Current status: ' || v_deposit.status);
  END IF;

  UPDATE public.wallet_deposits
  SET status = 'rejected',
      rejection_reason = v_reason,
      reviewed_by = v_acting_admin_id,
      reviewed_at = now(),
      updated_at = now()
  WHERE id = p_deposit_id;

  IF v_deposit.upi_account_id IS NOT NULL THEN
    INSERT INTO public.upi_payment_audit_logs (
      deposit_id, upi_account_id, session_id, user_id, utr_reference, amount_inr, amount_paise,
      verification_status, verified_by, verified_at, rotation_triggered, details, created_at
    ) VALUES (
      p_deposit_id, v_deposit.upi_account_id, v_deposit.session_id, v_deposit.user_id, v_deposit.utr_reference, v_deposit.amount_inr, v_deposit.amount_paise,
      'rejected', v_acting_admin_id, now(), false,
      jsonb_build_object('rejection_reason', v_reason),
      now()
    );
  END IF;

  INSERT INTO public.player_notifications (
    user_id, title, message, type, action_url, created_at
  ) VALUES (
    v_deposit.user_id,
    'Deposit Request Rejected',
    'Your deposit request for ₹' || v_deposit.amount_inr::text || ' was rejected. Reason: ' || v_reason,
    'financial',
    '/dashboard/wallet?tab=deposits',
    now()
  );

  INSERT INTO public.financial_audit_logs (
    actor_id, action, target_type, target_id, previous_state, new_state, metadata, created_at
  ) VALUES (
    v_acting_admin_id, 'REJECT_WALLET_DEPOSIT', 'wallet_deposits', p_deposit_id::text,
    jsonb_build_object('status', v_deposit.status),
    jsonb_build_object('status', 'rejected', 'rejection_reason', v_reason),
    jsonb_build_object('utr', v_deposit.utr_reference, 'amount_inr', v_deposit.amount_inr, 'upi_account_id', v_deposit.upi_account_id),
    now()
  );

  RETURN jsonb_build_object('success', true, 'deposit_id', p_deposit_id, 'rejection_reason', v_reason);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_reject_wallet_deposit(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_reject_wallet_deposit(uuid, uuid, text) TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 13. Comprehensive Admin Fleet, Rotation, Settings & Recovery RPC
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_upi_circle_operation(
  p_operation text,
  p_payload   jsonb DEFAULT '{}'::jsonb,
  p_admin_id  uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_caller_id       uuid := auth.uid();
  v_is_service      boolean := (
    COALESCE(auth.role(), '') = 'service_role'
    OR COALESCE(auth.jwt() ->> 'role', '') = 'service_role'
  );
  v_admin_id        uuid;
  v_admin_role      text;
  v_settings        public.upi_circle_settings%ROWTYPE;
  v_target          public.upi_accounts%ROWTYPE;
  v_current         public.upi_accounts%ROWTYPE;
  v_next            public.upi_accounts%ROWTYPE;
  v_account_id      uuid;
  v_reason          text := COALESCE(NULLIF(trim(p_payload->>'reason'), ''), 'Admin UPI Circle operation');
  v_before          jsonb;
  v_after           jsonb;
  v_max_order       integer := 0;
  v_count           integer := 0;
  v_event_id        uuid;
  v_rec             RECORD;
BEGIN
  IF v_is_service THEN
    IF p_admin_id IS NULL THEN
      RETURN jsonb_build_object('success', false, 'error', 'Administrator ID is required.');
    END IF;
    v_admin_id := p_admin_id;
  ELSE
    IF v_caller_id IS NULL THEN
      RETURN jsonb_build_object('success', false, 'code', 'AUTH_REQUIRED', 'error', 'Authentication required.');
    END IF;
    v_admin_id := v_caller_id;
  END IF;

  SELECT role INTO v_admin_role
  FROM public.admin_users
  WHERE id = v_admin_id AND is_active = true AND role IN ('super_admin', 'finance_admin');

  IF v_admin_role IS NULL THEN
    RETURN jsonb_build_object('success', false, 'code', 'FORBIDDEN', 'error', 'Unauthorized: Requires active super_admin or finance_admin privileges.');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('upi_circle_rotation_lock'));
  SELECT * INTO v_settings FROM public.upi_circle_settings WHERE id = 1 FOR UPDATE;

  -- A. Create Account
  IF p_operation = 'create_account' THEN
    SELECT COALESCE(MAX(queue_order), 0) INTO v_max_order FROM public.upi_accounts;
    INSERT INTO public.upi_accounts (
      account_code, display_name, upi_id, account_holder_name, phone_number, qr_code_url,
      status, max_successful_transactions, priority, queue_order, notes, scheduled_activate_at, created_by
    ) VALUES (
      NULLIF(trim(COALESCE(p_payload->>'account_code', '')), ''),
      trim(COALESCE(p_payload->>'display_name', p_payload->>'account_holder_name')),
      trim(p_payload->>'upi_id'),
      trim(p_payload->>'account_holder_name'),
      NULLIF(trim(COALESCE(p_payload->>'phone_number', '')), ''),
      NULLIF(trim(COALESCE(p_payload->>'qr_code_url', '')), ''),
      COALESCE(NULLIF(trim(p_payload->>'status'), ''), 'queued'),
      COALESCE((p_payload->>'max_successful_transactions')::integer, v_settings.default_transaction_limit, 17),
      COALESCE((p_payload->>'priority')::integer, 100),
      COALESCE((p_payload->>'queue_order')::integer, v_max_order + 1),
      NULLIF(trim(COALESCE(p_payload->>'notes', '')), ''),
      (p_payload->>'scheduled_activate_at')::timestamptz,
      v_admin_id
    )
    RETURNING * INTO v_target;

    INSERT INTO public.financial_audit_logs (actor_id, action, target_type, target_id, new_state)
    VALUES (v_admin_id, 'UPI_CREATE_ACCOUNT', 'upi_accounts', v_target.id::text, to_jsonb(v_target));

    RETURN jsonb_build_object('success', true, 'account', to_jsonb(v_target));

  -- B. Edit / Update Account Details
  ELSIF p_operation = 'update_account' THEN
    v_account_id := (p_payload->>'account_id')::uuid;
    SELECT * INTO v_target FROM public.upi_accounts WHERE id = v_account_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', false, 'error', 'UPI account not found.');
    END IF;
    v_before := to_jsonb(v_target);

    UPDATE public.upi_accounts
    SET display_name = COALESCE(NULLIF(trim(p_payload->>'display_name'), ''), display_name),
        upi_id = COALESCE(NULLIF(trim(p_payload->>'upi_id'), ''), upi_id),
        account_holder_name = COALESCE(NULLIF(trim(p_payload->>'account_holder_name'), ''), account_holder_name),
        phone_number = CASE WHEN p_payload ? 'phone_number' THEN NULLIF(trim(COALESCE(p_payload->>'phone_number', '')), '') ELSE phone_number END,
        qr_code_url = CASE WHEN p_payload ? 'qr_code_url' THEN NULLIF(trim(COALESCE(p_payload->>'qr_code_url', '')), '') ELSE qr_code_url END,
        max_successful_transactions = COALESCE((p_payload->>'max_successful_transactions')::integer, max_successful_transactions),
        priority = COALESCE((p_payload->>'priority')::integer, priority),
        queue_order = COALESCE((p_payload->>'queue_order')::integer, queue_order),
        notes = CASE WHEN p_payload ? 'notes' THEN NULLIF(trim(COALESCE(p_payload->>'notes', '')), '') ELSE notes END,
        scheduled_activate_at = CASE WHEN p_payload ? 'scheduled_activate_at' THEN (p_payload->>'scheduled_activate_at')::timestamptz ELSE scheduled_activate_at END,
        hold_until = CASE WHEN p_payload ? 'hold_until' THEN (p_payload->>'hold_until')::timestamptz ELSE hold_until END,
        updated_at = now()
    WHERE id = v_account_id
    RETURNING * INTO v_target;

    IF v_target.is_active THEN
      PERFORM public._sync_wallet_payment_settings_from_upi(v_target);
    END IF;

    INSERT INTO public.financial_audit_logs (actor_id, action, target_type, target_id, previous_state, new_state)
    VALUES (v_admin_id, 'UPI_UPDATE_ACCOUNT', 'upi_accounts', v_account_id::text, v_before, to_jsonb(v_target));

    RETURN jsonb_build_object('success', true, 'account', to_jsonb(v_target));

  -- C. Set Account Lifecycle Status (pause, disable, maintenance, queued, archive, restore)
  ELSIF p_operation = 'set_status' THEN
    v_account_id := (p_payload->>'account_id')::uuid;
    SELECT * INTO v_target FROM public.upi_accounts WHERE id = v_account_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', false, 'error', 'UPI account not found.');
    END IF;
    v_before := to_jsonb(v_target);

    IF (p_payload->>'status') = 'active' THEN
      RETURN public.admin_upi_circle_operation('switch_account', jsonb_build_object('target_account_id', v_account_id, 'reason', v_reason), v_admin_id);
    END IF;

    UPDATE public.upi_accounts
    SET status = COALESCE(NULLIF(trim(p_payload->>'status'), ''), status),
        is_archived = COALESCE((p_payload->>'is_archived')::boolean, is_archived),
        hold_until = CASE WHEN (p_payload->>'status') = 'paused' AND p_payload ? 'hold_until' THEN (p_payload->>'hold_until')::timestamptz ELSE NULL END,
        updated_at = now()
    WHERE id = v_account_id
    RETURNING * INTO v_target;

    -- If disabling/pausing active account and skip_unavailable + auto_activate, rotate immediately
    IF v_before->>'is_active' = 'true' AND v_target.is_active = false THEN
      IF (p_payload->>'status') = 'disabled' THEN
        INSERT INTO public.upi_admin_alerts (alert_type, severity, upi_account_id, title, message)
        VALUES ('account_disabled', 'warning', v_target.id, COALESCE(v_target.display_name, v_target.account_holder_name) || ' Disabled', v_reason);
      END IF;

      IF v_settings.skip_unavailable AND v_settings.auto_activate AND v_settings.rotation_mode <> 'manual' THEN
        v_next := public._pick_next_eligible_upi_account(v_target.id, v_target.queue_order);
        IF v_next.id IS NOT NULL THEN
          UPDATE public.upi_accounts
          SET status = 'active', verified_transactions_count = 0, cycle_approved_amount_paise = 0, last_activated_at = now(), updated_at = now()
          WHERE id = v_next.id
          RETURNING * INTO v_next;
          PERFORM public._sync_wallet_payment_settings_from_upi(v_next);

          INSERT INTO public.upi_rotation_events (from_upi_account_id, to_upi_account_id, trigger_type, rotation_mode, verified_payments_at_rotation, configured_limit, triggered_by, notes)
          VALUES (v_target.id, v_next.id, CASE WHEN v_target.status = 'disabled' THEN 'account_disabled' ELSE 'account_paused' END, v_settings.rotation_mode, v_target.verified_transactions_count, v_target.max_successful_transactions, v_admin_id, v_reason);
        END IF;
      END IF;
    END IF;

    INSERT INTO public.financial_audit_logs (actor_id, action, target_type, target_id, previous_state, new_state, metadata)
    VALUES (v_admin_id, 'UPI_SET_STATUS', 'upi_accounts', v_account_id::text, v_before, to_jsonb(v_target), jsonb_build_object('reason', v_reason));

    RETURN jsonb_build_object('success', true, 'account', to_jsonb(v_target));

  -- D. Switch Active Account / Activate Target Account
  ELSIF p_operation = 'switch_account' THEN
    v_account_id := (p_payload->>'target_account_id')::uuid;
    SELECT * INTO v_target FROM public.upi_accounts WHERE id = v_account_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', false, 'error', 'Target UPI account not found.');
    END IF;
    IF v_target.is_archived OR v_target.status IN ('disabled', 'maintenance') THEN
      RETURN jsonb_build_object('success', false, 'error', 'Cannot activate a disabled, maintenance, or archived account. Restore/enable it first.');
    END IF;
    IF v_target.is_active THEN
      RETURN jsonb_build_object('success', false, 'error', 'Account is already active.');
    END IF;

    -- Deactivate current active if at max_active_accounts limit
    SELECT count(*) INTO v_count FROM public.upi_accounts WHERE is_active = true;
    IF v_count >= v_settings.max_active_accounts THEN
      SELECT * INTO v_current FROM public.upi_accounts WHERE is_active = true ORDER BY last_activated_at ASC LIMIT 1 FOR UPDATE;
      IF FOUND THEN
        UPDATE public.upi_accounts
        SET status = CASE WHEN verified_transactions_count >= max_successful_transactions THEN 'completed' ELSE 'queued' END,
            last_rotated_at = now(),
            rotation_count = rotation_count + 1,
            updated_at = now()
        WHERE id = v_current.id;
      END IF;
    END IF;

    -- If target was exhausted/completed, reset its current cycle counter when re-activated unless explicitly preserved
    UPDATE public.upi_accounts
    SET status = 'active',
        is_archived = false,
        hold_until = NULL,
        verified_transactions_count = CASE WHEN status IN ('completed', 'exhausted') THEN 0 ELSE verified_transactions_count END,
        cycle_approved_amount_paise = CASE WHEN status IN ('completed', 'exhausted') THEN 0 ELSE cycle_approved_amount_paise END,
        last_activated_at = now(),
        updated_at = now()
    WHERE id = v_target.id
    RETURNING * INTO v_target;

    PERFORM public._sync_wallet_payment_settings_from_upi(v_target);

    INSERT INTO public.upi_rotation_events (
      from_upi_account_id, to_upi_account_id, trigger_type, rotation_mode,
      verified_payments_at_rotation, configured_limit, triggered_by, notes
    ) VALUES (
      v_current.id, v_target.id, 'manual_admin_switch', v_settings.rotation_mode,
      COALESCE(v_current.verified_transactions_count, 0), COALESCE(v_current.max_successful_transactions, v_settings.default_transaction_limit),
      v_admin_id, v_reason
    ) RETURNING id INTO v_event_id;

    INSERT INTO public.financial_audit_logs (actor_id, action, target_type, target_id, previous_state, new_state, metadata)
    VALUES (v_admin_id, 'UPI_SWITCH_ACCOUNT', 'upi_accounts', v_target.id::text, to_jsonb(v_current), to_jsonb(v_target), jsonb_build_object('reason', v_reason, 'rotation_event_id', v_event_id));

    RETURN jsonb_build_object('success', true, 'activated_account', to_jsonb(v_target), 'rotation_event_id', v_event_id);

  -- E. Rotate Immediately (Activate Next Eligible QR in Queue)
  ELSIF p_operation = 'rotate_immediately' THEN
    SELECT * INTO v_current FROM public.upi_accounts WHERE is_active = true ORDER BY last_activated_at ASC LIMIT 1 FOR UPDATE;
    v_next := public._pick_next_eligible_upi_account(v_current.id, v_current.queue_order);
    IF v_next.id IS NULL THEN
      RETURN jsonb_build_object('success', false, 'error', 'No eligible queued UPI account available to rotate to.');
    END IF;
    RETURN public.admin_upi_circle_operation('switch_account', jsonb_build_object('target_account_id', v_next.id, 'reason', v_reason), v_admin_id);

  -- F. Skip Next Account (Move first queued account after active or mark next_forced_account_id)
  ELSIF p_operation = 'skip_next_account' THEN
    SELECT * INTO v_current FROM public.upi_accounts WHERE is_active = true LIMIT 1;
    v_next := public._pick_next_eligible_upi_account(v_current.id, v_current.queue_order);
    IF v_next.id IS NULL THEN
      RETURN jsonb_build_object('success', false, 'error', 'No next account in queue to skip.');
    END IF;

    SELECT COALESCE(MAX(queue_order), 0) INTO v_max_order FROM public.upi_accounts;
    UPDATE public.upi_accounts
    SET queue_order = v_max_order + 1, updated_at = now()
    WHERE id = v_next.id;

    UPDATE public.upi_circle_settings
    SET next_forced_account_id = NULL, updated_at = now()
    WHERE id = 1;

    INSERT INTO public.financial_audit_logs (actor_id, action, target_type, target_id, metadata)
    VALUES (v_admin_id, 'UPI_SKIP_NEXT_ACCOUNT', 'upi_accounts', v_next.id::text, jsonb_build_object('new_queue_order', v_max_order + 1, 'reason', v_reason));

    RETURN jsonb_build_object('success', true, 'skipped_account_id', v_next.id);

  -- G. Move Account to End of Queue
  ELSIF p_operation = 'move_to_end' THEN
    v_account_id := (p_payload->>'account_id')::uuid;
    SELECT COALESCE(MAX(queue_order), 0) INTO v_max_order FROM public.upi_accounts;
    UPDATE public.upi_accounts SET queue_order = v_max_order + 1, updated_at = now() WHERE id = v_account_id RETURNING * INTO v_target;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', false, 'error', 'Account not found.');
    END IF;

    INSERT INTO public.financial_audit_logs (actor_id, action, target_type, target_id, metadata)
    VALUES (v_admin_id, 'UPI_MOVE_TO_END', 'upi_accounts', v_account_id::text, jsonb_build_object('queue_order', v_max_order + 1));

    RETURN jsonb_build_object('success', true, 'account', to_jsonb(v_target));

  -- H. Reset One Account Capacity (Preserves historical deposits/audit logs!)
  ELSIF p_operation IN ('reset_account_capacity', 'reset_exhausted_account') THEN
    v_account_id := (p_payload->>'account_id')::uuid;
    SELECT * INTO v_target FROM public.upi_accounts WHERE id = v_account_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', false, 'error', 'Account not found.');
    END IF;
    v_before := to_jsonb(v_target);

    UPDATE public.upi_accounts
    SET verified_transactions_count = 0,
        cycle_approved_amount_paise = 0,
        status = CASE WHEN is_active THEN 'active' WHEN status IN ('completed', 'exhausted') THEN 'queued' ELSE status END,
        updated_at = now()
    WHERE id = v_account_id
    RETURNING * INTO v_target;

    INSERT INTO public.upi_rotation_events (
      to_upi_account_id, trigger_type, rotation_mode, verified_payments_at_rotation, configured_limit, triggered_by, previous_state, new_state, notes
    ) VALUES (
      v_account_id, 'capacity_reset', v_settings.rotation_mode, (v_before->>'verified_transactions_count')::integer, v_target.max_successful_transactions,
      v_admin_id, v_before, to_jsonb(v_target), v_reason
    );

    INSERT INTO public.financial_audit_logs (actor_id, action, target_type, target_id, previous_state, new_state, metadata)
    VALUES (v_admin_id, 'UPI_RESET_CAPACITY', 'upi_accounts', v_account_id::text, v_before, to_jsonb(v_target), jsonb_build_object('reason', v_reason));

    RETURN jsonb_build_object('success', true, 'account', to_jsonb(v_target));

  -- I. Reset All Eligible Accounts Capacity
  ELSIF p_operation = 'reset_all_eligible_accounts' THEN
    SELECT jsonb_agg(jsonb_build_object('id', id, 'count', verified_transactions_count, 'status', status)) INTO v_before
    FROM public.upi_accounts WHERE is_archived = false AND status NOT IN ('disabled', 'maintenance', 'draft');

    UPDATE public.upi_accounts
    SET verified_transactions_count = 0,
        cycle_approved_amount_paise = 0,
        status = CASE WHEN is_active THEN 'active' WHEN status IN ('completed', 'exhausted') THEN 'queued' ELSE status END,
        updated_at = now()
    WHERE is_archived = false AND status NOT IN ('disabled', 'maintenance', 'draft');
    GET DIAGNOSTICS v_count = ROW_COUNT;

    INSERT INTO public.upi_rotation_events (trigger_type, rotation_mode, triggered_by, previous_state, notes)
    VALUES ('capacity_reset', v_settings.rotation_mode, v_admin_id, v_before, 'Bulk capacity reset (' || v_count || ' accounts): ' || v_reason);

    INSERT INTO public.financial_audit_logs (actor_id, action, target_type, target_id, previous_state, metadata)
    VALUES (v_admin_id, 'UPI_RESET_ALL_CAPACITY', 'upi_accounts', 'all', v_before, jsonb_build_object('affected', v_count, 'reason', v_reason));

    RETURN jsonb_build_object('success', true, 'affected', v_count);

  -- J. Rebuild Rotation Queue Order sequentially
  ELSIF p_operation = 'rebuild_queue' THEN
    v_count := 0;
    FOR v_rec IN
      SELECT id FROM public.upi_accounts
      WHERE is_archived = false
      ORDER BY is_active DESC, priority ASC, queue_order ASC, created_at ASC
    LOOP
      v_count := v_count + 1;
      UPDATE public.upi_accounts SET queue_order = v_count, updated_at = now() WHERE id = v_rec.id;
    END LOOP;

    INSERT INTO public.upi_rotation_events (trigger_type, rotation_mode, triggered_by, notes)
    VALUES ('recovery_rebuild', v_settings.rotation_mode, v_admin_id, 'Rebuilt queue order for ' || v_count || ' accounts: ' || v_reason);

    RETURN jsonb_build_object('success', true, 'reordered', v_count);

  -- K. Recalculate Counters & Totals from Authoritative Approved Deposits
  ELSIF p_operation IN ('recalculate_counters', 'reconcile_totals') THEN
    FOR v_rec IN SELECT id FROM public.upi_accounts LOOP
      UPDATE public.upi_accounts ua
      SET total_verified_count = COALESCE(agg.cnt, 0),
          total_approved_amount_paise = COALESCE(agg.sum_paise, 0),
          last_payment_at = COALESCE(agg.last_paid, ua.last_payment_at),
          updated_at = now()
      FROM (
        SELECT count(*)::integer AS cnt,
               COALESCE(sum(amount_paise), 0)::bigint AS sum_paise,
               max(approved_at) AS last_paid
        FROM public.wallet_deposits
        WHERE upi_account_id = v_rec.id AND status = 'approved'
      ) agg
      WHERE ua.id = v_rec.id;
    END LOOP;

    INSERT INTO public.financial_audit_logs (actor_id, action, target_type, target_id, metadata)
    VALUES (v_admin_id, 'UPI_RECONCILE_TOTALS', 'upi_accounts', 'all', jsonb_build_object('reason', v_reason));

    RETURN jsonb_build_object('success', true, 'message', 'Account lifetime counts and collection totals reconciled from approved wallet_deposits.');

  -- L. Repair Inconsistent Account States / Interrupted Rotations
  ELSIF p_operation IN ('repair_states', 'recover_interrupted_rotation') THEN
    PERFORM public._expire_stale_upi_sessions_internal(NULL);

    -- Mark accounts at >= limit as completed/exhausted if inactive
    UPDATE public.upi_accounts
    SET status = CASE WHEN is_active THEN 'exhausted' ELSE 'completed' END,
        is_active = false,
        updated_at = now()
    WHERE verified_transactions_count >= max_successful_transactions
      AND status IN ('active', 'queued');

    -- Ensure at least 1 active account if auto_activate + global enabled + none active
    SELECT count(*) INTO v_count FROM public.upi_accounts WHERE is_active = true AND status = 'active';
    IF v_count = 0 AND v_settings.global_upi_enabled AND NOT v_settings.emergency_paused THEN
      v_next := public._pick_next_eligible_upi_account(NULL, NULL);
      IF v_next.id IS NOT NULL THEN
        UPDATE public.upi_accounts
        SET status = 'active', verified_transactions_count = 0, cycle_approved_amount_paise = 0, last_activated_at = now(), updated_at = now()
        WHERE id = v_next.id RETURNING * INTO v_next;
        PERFORM public._sync_wallet_payment_settings_from_upi(v_next);
      END IF;
    END IF;

    INSERT INTO public.upi_rotation_events (to_upi_account_id, trigger_type, rotation_mode, triggered_by, notes)
    VALUES (v_next.id, 'recovery_rebuild', v_settings.rotation_mode, v_admin_id, 'Repaired account states & recovered rotation: ' || v_reason);

    RETURN jsonb_build_object('success', true, 'activated_account_id', v_next.id);

  -- M. Delete Unused Account (Trigger prevents delete if historical deposits/sessions exist)
  ELSIF p_operation = 'delete_unused_account' THEN
    v_account_id := (p_payload->>'account_id')::uuid;
    SELECT * INTO v_target FROM public.upi_accounts WHERE id = v_account_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', false, 'error', 'Account not found.');
    END IF;
    IF v_target.is_active THEN
      RETURN jsonb_build_object('success', false, 'error', 'Deactivate the account before deleting.');
    END IF;
    DELETE FROM public.upi_accounts WHERE id = v_account_id;
    INSERT INTO public.financial_audit_logs (actor_id, action, target_type, target_id, previous_state, metadata)
    VALUES (v_admin_id, 'UPI_DELETE_ACCOUNT', 'upi_accounts', v_account_id::text, to_jsonb(v_target), jsonb_build_object('reason', v_reason));
    RETURN jsonb_build_object('success', true, 'deleted_id', v_account_id);

  -- N. Update Circle Settings / Emergency Pause & Resume
  ELSIF p_operation = 'update_settings' THEN
    v_before := to_jsonb(v_settings);
    UPDATE public.upi_circle_settings
    SET default_transaction_limit = COALESCE((p_payload->>'default_transaction_limit')::integer, default_transaction_limit),
        rotation_mode = COALESCE(NULLIF(trim(p_payload->>'rotation_mode'), ''), rotation_mode),
        auto_activate = COALESCE((p_payload->>'auto_activate')::boolean, auto_activate),
        skip_unavailable = COALESCE((p_payload->>'skip_unavailable')::boolean, skip_unavailable),
        pause_between_rotations_seconds = COALESCE((p_payload->>'pause_between_rotations_seconds')::integer, pause_between_rotations_seconds),
        max_active_accounts = COALESCE((p_payload->>'max_active_accounts')::integer, max_active_accounts),
        global_upi_enabled = COALESCE((p_payload->>'global_upi_enabled')::boolean, global_upi_enabled),
        emergency_paused = COALESCE((p_payload->>'emergency_paused')::boolean, emergency_paused),
        emergency_pause_reason = CASE WHEN p_payload ? 'emergency_pause_reason' THEN NULLIF(trim(COALESCE(p_payload->>'emergency_pause_reason', '')), '') ELSE emergency_pause_reason END,
        session_expiry_minutes = COALESCE((p_payload->>'session_expiry_minutes')::integer, session_expiry_minutes),
        updated_by = v_admin_id,
        updated_at = now()
    WHERE id = 1
    RETURNING * INTO v_settings;

    IF (v_before->>'emergency_paused')::boolean IS DISTINCT FROM v_settings.emergency_paused THEN
      INSERT INTO public.upi_rotation_events (trigger_type, rotation_mode, triggered_by, notes)
      VALUES (
        CASE WHEN v_settings.emergency_paused THEN 'emergency_pause' ELSE 'emergency_resume' END,
        v_settings.rotation_mode, v_admin_id, v_reason
      );

      IF v_settings.emergency_paused THEN
        INSERT INTO public.upi_admin_alerts (alert_type, severity, title, message)
        VALUES ('collection_paused', 'critical', 'Emergency Collection Pause Activated', v_reason);
      END IF;
    END IF;

    INSERT INTO public.financial_audit_logs (actor_id, action, target_type, target_id, previous_state, new_state)
    VALUES (v_admin_id, 'UPI_UPDATE_SETTINGS', 'upi_circle_settings', '1', v_before, to_jsonb(v_settings));

    RETURN jsonb_build_object('success', true, 'settings', to_jsonb(v_settings));

  -- O. Acknowledge Alert
  ELSIF p_operation = 'acknowledge_alert' THEN
    UPDATE public.upi_admin_alerts
    SET is_acknowledged = true,
        acknowledged_by = v_admin_id,
        acknowledged_at = now()
    WHERE id = (p_payload->>'alert_id')::uuid;
    RETURN jsonb_build_object('success', true);

  ELSE
    RETURN jsonb_build_object('success', false, 'error', 'Unsupported UPI Circle operation: ' || COALESCE(p_operation, 'null'));
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_upi_circle_operation(text, jsonb, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_upi_circle_operation(text, jsonb, uuid) TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 14. Enable Realtime Publication Safely (Skip if already in publication)
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_tbl text;
  v_tables text[] := ARRAY['upi_accounts', 'upi_circle_settings', 'upi_rotation_events', 'upi_admin_alerts', 'wallet_deposits'];
BEGIN
  FOREACH v_tbl IN ARRAY v_tables LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = v_tbl
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', v_tbl);
    END IF;
  END LOOP;
END $$;
