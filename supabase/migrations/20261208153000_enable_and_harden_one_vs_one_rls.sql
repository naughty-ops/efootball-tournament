-- ==============================================================================
-- Migration: 20261208153000_enable_and_harden_one_vs_one_rls.sql
-- Description:
--   Remediates disabled Row Level Security (relrowsecurity = false) across all
--   seven 1v1 Arena tables while preventing policy recursion, closing anonymous
--   access, restricting direct writes to trusted RPCs/service_role, preserving
--   legitimate player, moderator/admin, and Supabase Realtime access.
--
-- Affected Tables:
--   1. public.one_vs_one_cards
--   2. public.one_vs_one_matches
--   3. public.one_vs_one_match_players
--   4. public.one_vs_one_results
--   5. public.one_vs_one_disputes
--   6. public.one_vs_one_events
--   7. public.one_vs_one_eligibility_records
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. Non-recursive participant membership helper for RLS policies
--    Replaces self-referential subqueries on one_vs_one_match_players that
--    would trigger SQLSTATE 42P17 infinite recursion once RLS is enabled.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_one_vs_one_match_participant(p_match_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
  SELECT (SELECT auth.uid()) IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.one_vs_one_match_players mp
      WHERE mp.match_id = p_match_id
        AND mp.user_id = (SELECT auth.uid())
    );
$$;

REVOKE ALL ON FUNCTION public.is_one_vs_one_match_participant(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_one_vs_one_match_participant(uuid) TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 2. Enable Row Level Security on all seven 1v1 tables
-- ------------------------------------------------------------------------------
ALTER TABLE public.one_vs_one_cards ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.one_vs_one_matches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.one_vs_one_match_players ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.one_vs_one_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.one_vs_one_disputes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.one_vs_one_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.one_vs_one_eligibility_records ENABLE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------------------
-- 3. Harden table privileges (deny anon completely; least-privilege authenticated)
-- ------------------------------------------------------------------------------
REVOKE ALL ON TABLE public.one_vs_one_cards FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.one_vs_one_cards TO authenticated;

REVOKE ALL ON TABLE public.one_vs_one_matches FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.one_vs_one_matches TO authenticated;

REVOKE ALL ON TABLE public.one_vs_one_match_players FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.one_vs_one_match_players TO authenticated;

REVOKE ALL ON TABLE public.one_vs_one_results FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.one_vs_one_results TO authenticated;

REVOKE ALL ON TABLE public.one_vs_one_disputes FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.one_vs_one_disputes TO authenticated;

REVOKE ALL ON TABLE public.one_vs_one_events FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.one_vs_one_events TO authenticated;

REVOKE ALL ON TABLE public.one_vs_one_eligibility_records FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.one_vs_one_eligibility_records TO authenticated;

-- ------------------------------------------------------------------------------
-- 4. Recreate non-recursive, authenticated-only RLS policies
-- ------------------------------------------------------------------------------

-- 4.1 one_vs_one_cards
DROP POLICY IF EXISTS "Public can view active cards" ON public.one_vs_one_cards;
DROP POLICY IF EXISTS "Admins can manage cards" ON public.one_vs_one_cards;
DROP POLICY IF EXISTS "Authenticated users view active cards or moderators" ON public.one_vs_one_cards;
DROP POLICY IF EXISTS "Tournament admins insert 1v1 cards" ON public.one_vs_one_cards;
DROP POLICY IF EXISTS "Tournament admins update 1v1 cards" ON public.one_vs_one_cards;
DROP POLICY IF EXISTS "Tournament admins delete 1v1 cards" ON public.one_vs_one_cards;

CREATE POLICY "Authenticated users view active cards or moderators"
  ON public.one_vs_one_cards
  FOR SELECT
  TO authenticated
  USING (
    (status = 'active'::text)
    OR public.has_admin_role('moderator'::public.admin_role)
  );

CREATE POLICY "Tournament admins insert 1v1 cards"
  ON public.one_vs_one_cards
  FOR INSERT
  TO authenticated
  WITH CHECK (public.is_tournament_admin());

CREATE POLICY "Tournament admins update 1v1 cards"
  ON public.one_vs_one_cards
  FOR UPDATE
  TO authenticated
  USING (public.is_tournament_admin())
  WITH CHECK (public.is_tournament_admin());

CREATE POLICY "Tournament admins delete 1v1 cards"
  ON public.one_vs_one_cards
  FOR DELETE
  TO authenticated
  USING (public.is_tournament_admin());

-- 4.2 one_vs_one_matches
DROP POLICY IF EXISTS "Participants and admins can view matches" ON public.one_vs_one_matches;
DROP POLICY IF EXISTS "Participants and moderators view 1v1 matches" ON public.one_vs_one_matches;

CREATE POLICY "Participants and moderators view 1v1 matches"
  ON public.one_vs_one_matches
  FOR SELECT
  TO authenticated
  USING (
    (created_by = (SELECT auth.uid()))
    OR (
      status = 'waiting'::text
      AND expires_at > now()
      AND room_id IS NULL
      AND room_password IS NULL
    )
    OR public.is_one_vs_one_match_participant(id)
    OR public.has_admin_role('moderator'::public.admin_role)
  );

-- 4.3 one_vs_one_match_players (non-recursive)
DROP POLICY IF EXISTS "Participants and admins can view match players" ON public.one_vs_one_match_players;
DROP POLICY IF EXISTS "Participants and moderators view 1v1 match players" ON public.one_vs_one_match_players;

CREATE POLICY "Participants and moderators view 1v1 match players"
  ON public.one_vs_one_match_players
  FOR SELECT
  TO authenticated
  USING (
    (user_id = (SELECT auth.uid()))
    OR public.is_one_vs_one_match_participant(match_id)
    OR public.has_admin_role('moderator'::public.admin_role)
  );

-- 4.4 one_vs_one_results
DROP POLICY IF EXISTS "Participants and admins view results" ON public.one_vs_one_results;
DROP POLICY IF EXISTS "Participants and moderators view 1v1 results" ON public.one_vs_one_results;

CREATE POLICY "Participants and moderators view 1v1 results"
  ON public.one_vs_one_results
  FOR SELECT
  TO authenticated
  USING (
    (submitted_by = (SELECT auth.uid()))
    OR public.is_one_vs_one_match_participant(match_id)
    OR public.has_admin_role('moderator'::public.admin_role)
  );

-- 4.5 one_vs_one_disputes
DROP POLICY IF EXISTS "Participants and admins view disputes" ON public.one_vs_one_disputes;
DROP POLICY IF EXISTS "Participants and moderators view 1v1 disputes" ON public.one_vs_one_disputes;

CREATE POLICY "Participants and moderators view 1v1 disputes"
  ON public.one_vs_one_disputes
  FOR SELECT
  TO authenticated
  USING (
    (submitted_by = (SELECT auth.uid()))
    OR public.is_one_vs_one_match_participant(match_id)
    OR public.has_admin_role('moderator'::public.admin_role)
  );

-- 4.6 one_vs_one_events
DROP POLICY IF EXISTS "Participants and admins view events" ON public.one_vs_one_events;
DROP POLICY IF EXISTS "Participants and moderators view 1v1 events" ON public.one_vs_one_events;

CREATE POLICY "Participants and moderators view 1v1 events"
  ON public.one_vs_one_events
  FOR SELECT
  TO authenticated
  USING (
    (actor_id = (SELECT auth.uid()))
    OR public.is_one_vs_one_match_participant(match_id)
    OR public.has_admin_role('moderator'::public.admin_role)
  );

-- 4.7 one_vs_one_eligibility_records
DROP POLICY IF EXISTS "Users view own eligibility" ON public.one_vs_one_eligibility_records;
DROP POLICY IF EXISTS "Users insert own eligibility" ON public.one_vs_one_eligibility_records;
DROP POLICY IF EXISTS "Users view own eligibility or moderators" ON public.one_vs_one_eligibility_records;
DROP POLICY IF EXISTS "Users update own eligibility" ON public.one_vs_one_eligibility_records;

CREATE POLICY "Users view own eligibility or moderators"
  ON public.one_vs_one_eligibility_records
  FOR SELECT
  TO authenticated
  USING (
    (user_id = (SELECT auth.uid()))
    OR public.has_admin_role('moderator'::public.admin_role)
  );

CREATE POLICY "Users insert own eligibility"
  ON public.one_vs_one_eligibility_records
  FOR INSERT
  TO authenticated
  WITH CHECK (user_id = (SELECT auth.uid()));

CREATE POLICY "Users update own eligibility"
  ON public.one_vs_one_eligibility_records
  FOR UPDATE
  TO authenticated
  USING (user_id = (SELECT auth.uid()))
  WITH CHECK (user_id = (SELECT auth.uid()));
