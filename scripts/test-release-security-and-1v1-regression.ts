import * as fs from 'node:fs';
import { hasRequiredAdminRole, ADMIN_ROLE_RANK } from '../lib/auth/server';
import {
  validateRedemptionAmountInr,
  MIN_REDEMPTION_INR,
} from '../lib/wallet/redemption';

interface TestCase {
  name: string;
  passed: boolean;
  detail: string;
}

const results: TestCase[] = [];

function check(name: string, passed: boolean, detail: string) {
  results.push({ name, passed, detail });
  console.log(`${passed ? '✅ PASS' : '❌ FAIL'}: ${name}${passed ? '' : ` — ${detail}`}`);
}

function readSource(relPath: string): string {
  return fs.readFileSync(relPath, 'utf8');
}

function runSuite() {
  console.log('================================================================');
  console.log('RELEASE SECURITY & 1V1 REGRESSION VERIFICATION (NON-MUTATING)');
  console.log('================================================================\n');

  // --------------------------------------------------------------------------
  // 1. Server Action Security Regression Checks (Fixes Applied Pre-Release)
  // --------------------------------------------------------------------------
  const oneVsOneActions = readSource('app/actions/oneVsOneActions.ts');
  const mediaActions = readSource('app/actions/mediaActions.ts');
  const matchSchedulingActions = readSource('app/actions/matchSchedulingActions.ts');
  const walletActions = readSource('app/actions/walletActions.ts');

  const signedUrlBlock = oneVsOneActions.slice(
    oneVsOneActions.indexOf('export async function getOneVsOneSignedUrlAction'),
    oneVsOneActions.indexOf('export async function disputeMatchResultAction')
  );
  check(
    'SEC-1: getOneVsOneSignedUrlAction requires authentication and checks traversal',
    signedUrlBlock.includes('getAuthenticatedUser()') &&
      signedUrlBlock.includes("normalizedPath.includes('..')") &&
      signedUrlBlock.includes("normalizedPath.startsWith('/')"),
    'Missing auth or traversal checks in getOneVsOneSignedUrlAction'
  );
  check(
    'SEC-2: getOneVsOneSignedUrlAction enforces participant/owner scoping for non-admins',
    signedUrlBlock.includes('if (!isAdmin)') &&
      signedUrlBlock.includes('one_vs_one_match_players') &&
      signedUrlBlock.includes("subFolder === 'credit_tickets' && !fileName.startsWith(`${user.id}_`)"),
    'Missing match participant or credit ticket owner scoping'
  );

  const privateEvidenceBlock = mediaActions.slice(
    mediaActions.indexOf('export async function getPrivateEvidenceUrlAction')
  );
  check(
    'SEC-3: getPrivateEvidenceUrlAction enforces admin or media_assets ownership',
    privateEvidenceBlock.includes('getAuthenticatedUser()') &&
      privateEvidenceBlock.includes('if (!isAdmin)') &&
      privateEvidenceBlock.includes("from('media_assets')") &&
      privateEvidenceBlock.includes('asset.owner_id !== user.id'),
    'Missing admin/owner check in getPrivateEvidenceUrlAction'
  );

  const timeoutBlock = matchSchedulingActions.slice(
    matchSchedulingActions.indexOf('export async function checkMatchTimeoutAction'),
    matchSchedulingActions.indexOf('export async function evaluateOverdueMatchesAction')
  );
  const overdueBlock = matchSchedulingActions.slice(
    matchSchedulingActions.indexOf('export async function evaluateOverdueMatchesAction')
  );
  check(
    'SEC-4: checkMatchTimeoutAction enforces authentication and participant/admin membership',
    timeoutBlock.includes('getAuthenticatedUser()') &&
      timeoutBlock.includes('if (!isAdmin)') &&
      timeoutBlock.includes("from('participants')"),
    'Missing auth or participant guard in checkMatchTimeoutAction'
  );
  check(
    'SEC-5: evaluateOverdueMatchesAction enforces requireAdmin("moderator") and fails closed via createAdminClient()',
    overdueBlock.includes("requireAdmin('moderator')") &&
      overdueBlock.includes('createAdminClient()') &&
      !overdueBlock.includes('getAdminOrAuthClient') &&
      matchSchedulingActions.includes("import { createAdminClient } from '@/lib/supabase/admin'"),
    'Missing requireAdmin or fail-closed createAdminClient() in evaluateOverdueMatchesAction'
  );

  // --------------------------------------------------------------------------
  // 1b. Wallet Redemption Precision, Bounds & SQL Hardening Checks
  // --------------------------------------------------------------------------
  const rValidInt = validateRedemptionAmountInr(10);
  const rValidDec = validateRedemptionAmountInr(19.99);
  const rValidAbove1Cr = validateRedemptionAmountInr(15_000_000);
  const rValidMaxDb = validateRedemptionAmountInr(99_999_999.99);
  const rBelowMin = validateRedemptionAmountInr(9.99);
  const rZero = validateRedemptionAmountInr(0);
  const rNegative = validateRedemptionAmountInr(-50);
  const rAboveDbCol = validateRedemptionAmountInr(100_000_000);
  const rThreeDecimals = validateRedemptionAmountInr(10.555);
  const rFloatTiny = validateRedemptionAmountInr(10.001);
  const rNaN = validateRedemptionAmountInr(Number.NaN);
  const rInf = validateRedemptionAmountInr(Number.POSITIVE_INFINITY);

  check(
    'FIN-1: validateRedemptionAmountInr accepts valid <=2 decimal INR (including >₹1Cr) without arbitrary business cap',
    rValidInt.valid &&
      rValidInt.amountPaise === 1000 &&
      rValidDec.valid &&
      rValidDec.amountPaise === 1999 &&
      rValidDec.normalizedInr === 19.99 &&
      rValidAbove1Cr.valid &&
      rValidAbove1Cr.amountPaise === 1_500_000_000 &&
      rValidMaxDb.valid &&
      MIN_REDEMPTION_INR === 10,
    'Valid redemption amounts failed normalization or were blocked by an arbitrary cap'
  );
  check(
    'FIN-2: validateRedemptionAmountInr rejects <₹10, zero, negative, >2 decimal places, NaN, Infinity, and NUMERIC(10,2) overflow',
    !rBelowMin.valid &&
      !rZero.valid &&
      !rNegative.valid &&
      !rAboveDbCol.valid &&
      !rThreeDecimals.valid &&
      !rFloatTiny.valid &&
      !rNaN.valid &&
      !rInf.valid,
    'Invalid redemption amount was not rejected'
  );

  const walletServiceSrc = readSource('services/walletService.ts');
  const migHardening = readSource('supabase/migrations/20261207000000_harden_redemption_and_overdue_rpc_security.sql');
  check(
    'FIN-3: walletActions & walletService validate and normalize redemption INR before RPC invocation',
    walletActions.includes('validateRedemptionAmountInr') &&
      walletServiceSrc.includes('validateRedemptionAmountInr') &&
      walletServiceSrc.includes('p_amount_inr: amountCheck.normalizedInr'),
    'Redemption validation missing in action/service layer'
  );
  check(
    'DB-SEC-1: Hardening migration secures request_wallet_redemption & evaluate_overdue_matches (service_role only, no ₹1Cr cap)',
    migHardening.includes("COALESCE(auth.role(), '') = 'service_role'") &&
      migHardening.includes("COALESCE(auth.jwt() ->> 'role', '') = 'service_role'") &&
      migHardening.includes("SET search_path TO 'pg_catalog', 'public', 'pg_temp'") &&
      migHardening.includes('p_amount_inr <> ROUND(p_amount_inr, 2)') &&
      !migHardening.includes('10000000') &&
      migHardening.includes('NUMERIC(10, 2)') &&
      migHardening.includes('v_requested_paise_numeric > v_wallet.available_balance_paise::NUMERIC') &&
      migHardening.includes('IF NOT v_is_service_role THEN') &&
      migHardening.includes('REVOKE ALL ON FUNCTION public.request_wallet_redemption(uuid, numeric, uuid, text, text) FROM PUBLIC, anon, authenticated;') &&
      migHardening.includes('GRANT EXECUTE ON FUNCTION public.request_wallet_redemption(uuid, numeric, uuid, text, text) TO service_role;') &&
      migHardening.includes('REVOKE ALL ON FUNCTION public.evaluate_overdue_matches(uuid) FROM PUBLIC, anon, authenticated;') &&
      migHardening.includes('GRANT EXECUTE ON FUNCTION public.evaluate_overdue_matches(uuid) TO service_role;'),
    'Hardening migration missing required SQL guards, precision safety, or privilege restrictions'
  );

  const adminFinanceChecks = [
    'adminDistributePrizesAction',
    'adminUpdatePayoutStatusAction',
    'updateWalletPaymentSettingsAction',
    'uploadAdminQrCodeAction',
    'adminApproveDepositAction',
    'adminRejectDepositAction',
  ];
  const allAdminFinanceGuarded = adminFinanceChecks.every((fn) => {
    const start = walletActions.indexOf(`export async function ${fn}`);
    const slice = walletActions.slice(start, start + 600);
    return slice.includes('requireFinancialAdmin()');
  });
  check(
    'SEC-6: All admin financial server actions strictly call requireFinancialAdmin()',
    allAdminFinanceGuarded,
    'At least one admin wallet action lacks requireFinancialAdmin()'
  );

  // --------------------------------------------------------------------------
  // 2. Enterprise RBAC Matrix & Role Isolation Invariants
  // --------------------------------------------------------------------------
  check(
    'RBAC-1: Strict rank ordering matches server.ts (streamer < moderator < support < finance < admin < super_admin)',
    ADMIN_ROLE_RANK.streamer < ADMIN_ROLE_RANK.moderator &&
      ADMIN_ROLE_RANK.moderator < ADMIN_ROLE_RANK.support_admin &&
      ADMIN_ROLE_RANK.support_admin < ADMIN_ROLE_RANK.finance_admin &&
      ADMIN_ROLE_RANK.finance_admin < ADMIN_ROLE_RANK.admin &&
      ADMIN_ROLE_RANK.admin < ADMIN_ROLE_RANK.super_admin,
    'Unexpected ADMIN_ROLE_RANK ordering'
  );
  check(
    'RBAC-2: Domain isolation enforces admin != finance_admin/support_admin and vice versa',
    !hasRequiredAdminRole('admin', 'finance_admin') &&
      !hasRequiredAdminRole('admin', 'support_admin') &&
      !hasRequiredAdminRole('finance_admin', 'admin') &&
      !hasRequiredAdminRole('finance_admin', 'support_admin') &&
      !hasRequiredAdminRole('support_admin', 'admin') &&
      !hasRequiredAdminRole('support_admin', 'finance_admin') &&
      hasRequiredAdminRole('support_admin', 'moderator') &&
      hasRequiredAdminRole('super_admin', 'finance_admin') &&
      hasRequiredAdminRole('super_admin', 'support_admin'),
    'Role isolation failure in hasRequiredAdminRole'
  );

  // --------------------------------------------------------------------------
  // 3. 15 1v1 Lifecycle, Wallet Escrow, Realtime & UI UX Invariants
  // --------------------------------------------------------------------------
  const mig1v1 = readSource('supabase/migrations/20261205000000_fix_one_vs_one_bugs.sql');
  const cardGrid = readSource('components/one-vs-one/OneVsOneCardGrid.tsx');
  const historySec = readSource('components/one-vs-one/OneVsOneHistorySection.tsx');
  const arenaView = readSource('components/one-vs-one/OneVsOneArenaView.tsx');
  const realtimeHook = readSource('hooks/useRealtimeOneVsOneMatch.ts');

  const migrationRpcs = [
    'expire_stale_waiting_one_vs_one_matches',
    'join_or_create_one_vs_one_match',
    'join_waiting_match_by_code',
    'cancel_waiting_one_vs_one_match',
    'submit_one_vs_one_room',
    'confirm_one_vs_one_ready',
    'submit_one_vs_one_result',
    'confirm_one_vs_one_result',
    'dispute_one_vs_one_match',
    'settle_one_vs_one_match',
    'admin_resolve_one_vs_one_dispute',
    'admin_retry_one_vs_one_settlement',
    'admin_manual_settlement_correction',
  ];
  check(
    '1V1-1: Migration defines all 13 hardened 1v1 RPCs and drops legacy 2-arg confirm overload',
    migrationRpcs.every((fn) => mig1v1.includes(`FUNCTION public.${fn}`)) &&
      mig1v1.includes('DROP FUNCTION IF EXISTS public.confirm_one_vs_one_result(UUID, UUID)'),
    'Missing expected 1v1 RPC or overload cleanup in migration'
  );
  check(
    '1V1-2: Idempotent entry/win/settlement keys, refund delegation & RLS waiting queue visibility enforced',
    mig1v1.includes('1v1-entry-') &&
      mig1v1.includes('settle-1v1-') &&
      mig1v1.includes('1v1-win-') &&
      mig1v1.includes('public.refund_one_vs_one_entry') &&
      mig1v1.includes("status = 'waiting'"),
    'Missing idempotency key, refund call, or waiting RLS policy in migration'
  );
  check(
    '1V1-3: Horizontal challenge tier scroll prevents vertical/page swipe conflict',
    cardGrid.includes('data-swipe-ignore="true"') &&
      cardGrid.includes("touchAction: 'pan-x pan-y'") &&
      cardGrid.includes('overscroll-x-contain') &&
      cardGrid.includes('snap-x snap-proximity'),
    'Horizontal scroll protection missing in OneVsOneCardGrid'
  );
  check(
    '1V1-4: Active matchmaking state survives refresh and allows cancel/resume from cards & lobby',
    cardGrid.includes('activeMatch') &&
      cardGrid.includes('onResumeActiveMatch') &&
      cardGrid.includes('handleCancelActiveQueue') &&
      arenaView.includes('ownWaitingMatch') &&
      arenaView.includes('totalAvailableCount'),
    'Active matchmaking banner/resume/cancel wiring missing'
  );
  check(
    '1V1-5: 1v1 History section renders tabs, stats summary, and concluded/archived filters',
    historySec.includes("'all' | 'wins' | 'losses' | 'draws' | 'archived'") &&
      historySec.includes('showStatsSummary') &&
      arenaView.includes("setArenaModeTab('history')"),
    '1v1 History section filters or Arena tab wiring missing'
  );
  check(
    '1V1-6: Realtime match hook subscribes to matches, players, results, disputes with exponential backoff',
    realtimeHook.includes("table: 'one_vs_one_matches'") &&
      realtimeHook.includes("table: 'one_vs_one_match_players'") &&
      realtimeHook.includes("table: 'one_vs_one_results'") &&
      realtimeHook.includes("table: 'one_vs_one_disputes'") &&
      realtimeHook.includes('Math.min(2000 * Math.pow(1.5, retryCountRef.current), 15000)'),
    'Realtime hook subscriptions or backoff missing'
  );

  const mig1v1Rls = readSource('supabase/migrations/20261208153000_enable_and_harden_one_vs_one_rls.sql');
  const sevenTables = [
    'one_vs_one_cards',
    'one_vs_one_matches',
    'one_vs_one_match_players',
    'one_vs_one_results',
    'one_vs_one_disputes',
    'one_vs_one_events',
    'one_vs_one_eligibility_records',
  ];
  check(
    'DB-SEC-2: 1v1 RLS migration enables RLS and revokes anon/PUBLIC access across all 7 tables',
    sevenTables.every(
      (tbl) =>
        mig1v1Rls.includes(`ALTER TABLE public.${tbl} ENABLE ROW LEVEL SECURITY;`) &&
        mig1v1Rls.includes(`REVOKE ALL ON TABLE public.${tbl} FROM PUBLIC, anon, authenticated;`)
    ) &&
      ['one_vs_one_matches', 'one_vs_one_match_players', 'one_vs_one_results', 'one_vs_one_disputes', 'one_vs_one_events'].every(
        (tbl) =>
          mig1v1Rls.includes(`GRANT SELECT ON TABLE public.${tbl} TO authenticated;`) &&
          !mig1v1Rls.includes(`GRANT INSERT ON TABLE public.${tbl} TO authenticated`)
      ),
    'Missing ENABLE ROW LEVEL SECURITY or least-privilege grants for one or more 1v1 tables'
  );
  check(
    'DB-SEC-3: 1v1 RLS migration prevents policy recursion, uses fixed search_path, and preserves upsert/card RBAC',
    mig1v1Rls.includes('CREATE OR REPLACE FUNCTION public.is_one_vs_one_match_participant(p_match_id uuid)') &&
      mig1v1Rls.includes("SET search_path TO 'pg_catalog', 'public', 'pg_temp'") &&
      mig1v1Rls.includes('REVOKE ALL ON FUNCTION public.is_one_vs_one_match_participant(uuid) FROM PUBLIC, anon;') &&
      mig1v1Rls.includes('public.is_one_vs_one_match_participant(match_id)') &&
      !mig1v1Rls.includes('FROM public.one_vs_one_match_players p2') &&
      mig1v1Rls.includes('FOR UPDATE') &&
      mig1v1Rls.includes('public.is_tournament_admin()') &&
      mig1v1Rls.includes("public.has_admin_role('moderator'::public.admin_role)"),
    'Non-recursive participant helper, search_path, eligibility update, or admin RBAC check missing'
  );

  // Summary
  console.log('\n================================================================');
  const passedCount = results.filter((r) => r.passed).length;
  const failedCount = results.length - passedCount;
  console.log(`TOTAL CHECKS: ${results.length} | PASSED: ${passedCount} | FAILED: ${failedCount}`);
  console.log('================================================================');
  if (failedCount > 0) {
    process.exit(1);
  }
}

runSuite();
