import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const envPath = path.join(process.cwd(), '.env.local');
if (fs.existsSync(envPath)) {
  for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
    if (!(key in process.env)) process.env[key] = val;
  }
}

process.env.TEST_AUTH_USER_ID = '00000000-0000-0000-0000-000000000099';

import { createAdminClient } from '../lib/supabase/admin';
import type { AdminRole } from '../lib/auth/server';
import {
  adminOneVsOneMatchAction,
  adminRecoverUnpaidOneVsOneSettlementAction,
} from '../app/actions/adminMatchAuthorityActions';
import { triggerManualMatchSettlementAction } from '../app/actions/oneVsOneActions';
import { getUnpaidCompletedOneVsOneReconciliationReport } from '../services/oneVsOneService';

function setTestAuth(role: AdminRole | null, email: string) {
  process.env.TEST_AUTH_USER_EMAIL = email;
  if (role) {
    process.env.TEST_AUTH_ADMIN_ROLE = role;
  } else {
    delete process.env.TEST_AUTH_ADMIN_ROLE;
  }
}

async function run() {
  console.log('================================================================');
  console.log('   ADMIN FORCE SUBMIT & 1v1 SETTLEMENT REGRESSION VERIFICATION  ');
  console.log('================================================================\n');

  // 1. SQL Migration 20261227070000 Invariants
  const migPath = path.join(
    process.cwd(),
    'supabase/migrations/20261227070000_fix_force_submit_one_vs_one_settlement.sql'
  );
  assert.ok(fs.existsSync(migPath), 'Migration 20261227070000 must exist');
  const sql = fs.readFileSync(migPath, 'utf8');

  for (const required of [
    'CREATE OR REPLACE FUNCTION public.settle_one_vs_one_match(',
    'Invalid winner: Winner is not a registered participant in this match.',
    'ONE_VS_ONE_PRIZE',
    "'recovered_existing_tx', true",
    'CREATE OR REPLACE FUNCTION public.admin_manage_one_vs_one_match(',
    "'INELIGIBLE_MATCH'",
    "'MATCH_DISPUTED'",
    "'INVALID_WINNER'",
    "'WINNER_SCORE_MISMATCH'",
    "'ALREADY_SETTLED_DIFFERENT_WINNER'",
    'SETTLEMENT_FAILED:%',
    "Match finalization failed: Winner''s prize could not be credited. Please retry or investigate the settlement.",
    'v_settle_res := public.settle_one_vs_one_match(',
    '(v_match.match_mode = \'real\')',
    'CREATE OR REPLACE FUNCTION public.admin_recover_one_vs_one_settlement(',
    'ONE_VS_ONE_UNPAID_SETTLEMENT_RECOVERED',
    'REVOKE ALL ON FUNCTION public.admin_recover_one_vs_one_settlement(uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;',
    'GRANT EXECUTE ON FUNCTION public.admin_recover_one_vs_one_settlement(uuid, uuid, text, text) TO service_role;',
    'REVOKE ALL ON FUNCTION public.admin_manage_one_vs_one_match(uuid, uuid, text, integer, integer, integer, uuid, boolean, boolean, uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;',
    'GRANT EXECUTE ON FUNCTION public.admin_manage_one_vs_one_match(uuid, uuid, text, integer, integer, integer, uuid, boolean, boolean, uuid, uuid, text, text) TO service_role;',
  ]) {
    assert.ok(sql.includes(required), `Migration missing invariant: ${required}`);
  }
  console.log('✓ 1. Atomic Force Submit settlement & recovery SQL invariants verified.');

  // 2. Read-only live reconciliation audit against Supabase production DB (post-recovery)
  const adminClient = createAdminClient();
  const report = await getUnpaidCompletedOneVsOneReconciliationReport(adminClient);
  const eligible = report.filter((r) => r.classification === 'eligible_missing_payout');
  assert.equal(eligible.length, 0, 'Expected 0 remaining eligible unpaid real-mode matches after recovery');
  assert.ok(!report.some((r) => r.matchCode === '1V1-04EA-383A'), '1V1-04EA-383A should now be cleanly settled and excluded');

  // Verify no-result legacy matches are NOT auto-marked eligible
  const legacyNoResult = report.filter((r) => r.classification === 'manual_review_no_result');
  assert.equal(legacyNoResult.length, 4, 'Expected the 4 legacy no-result completed matches to remain untouched');
  for (const row of legacyNoResult) {
    assert.notEqual(row.classification, 'eligible_missing_payout');
  }
  console.log(
    `✓ 2. Read-only post-recovery reconciliation audit verified (eligible_missing_payout=0, manual_review_no_result=${legacyNoResult.length}).`
  );

  // 3. Server Action RBAC & Validation Gates
  for (const denied of [
    { role: null as AdminRole | null, email: 'none', label: 'Unauthenticated Guest' },
    { role: null as AdminRole | null, email: 'player@e-football.in', label: 'Normal Player' },
    { role: 'moderator' as AdminRole, email: 'mod@e-football.in', label: 'Moderator' },
    { role: 'finance_admin' as AdminRole, email: 'finance@e-football.in', label: 'Finance Admin (for Force Complete)' },
    { role: 'streamer' as AdminRole, email: 'streamer@e-football.in', label: 'Streamer' },
  ]) {
    setTestAuth(denied.role, denied.email);
    const fcRes = await adminOneVsOneMatchAction({
      matchId: '00000000-0000-0000-0000-000000000001',
      operation: 'force_complete',
      playerOneScore: 2,
      playerTwoScore: 1,
      reason: 'Attempt unauthorized force complete',
    });
    assert.equal(fcRes.success, false, `${denied.label} must be rejected from force_complete`);
    assert.match(fcRes.error || '', /Authentication required|Unauthorized/i);
  }

  // Operations admin & moderator must be rejected from financial recovery RPCs
  for (const deniedFin of [
    { role: 'admin' as AdminRole, email: 'ops@e-football.in' },
    { role: 'moderator' as AdminRole, email: 'mod@e-football.in' },
    { role: null as AdminRole | null, email: 'player@e-football.in' },
  ]) {
    setTestAuth(deniedFin.role, deniedFin.email);
    const recRes = await adminRecoverUnpaidOneVsOneSettlementAction({
      matchId: '00000000-0000-0000-0000-000000000001',
      reason: 'Attempt unauthorized recovery',
    });
    assert.equal(recRes.success, false);
    assert.match(recRes.error || '', /Authentication required|Unauthorized/i);

    const manRes = await triggerManualMatchSettlementAction({
      matchId: '00000000-0000-0000-0000-000000000001',
      allowRealCredit: true,
    });
    assert.equal(manRes.success, false);
    assert.match(manRes.error || '', /Authentication required|Unauthorized/i);
  }

  // Finance Admin / Super Admin pass RBAC gate on recovery and fail at short reason (<5 chars)
  setTestAuth('finance_admin', 'finance@e-football.in');
  const finShortReason = await adminRecoverUnpaidOneVsOneSettlementAction({
    matchId: '00000000-0000-0000-0000-000000000001',
    reason: 'no',
  });
  assert.equal(finShortReason.success, false);
  assert.match(finShortReason.error || '', /minimum 5 characters/i);
  console.log('✓ 3. RBAC isolation for Force Complete and Unpaid Settlement Recovery verified.');

  // 4. UI & Action Integration Assertions
  const actionsSrc = fs.readFileSync(path.join(process.cwd(), 'app/actions/adminMatchAuthorityActions.ts'), 'utf8');
  assert.ok(actionsSrc.includes("Match finalization failed: Winner's prize could not be credited. Please retry or investigate the settlement."));
  assert.ok(actionsSrc.includes('adminRecoverUnpaidOneVsOneSettlementAction'));

  const modalSrc = fs.readFileSync(
    path.join(process.cwd(), 'components/admin/one-vs-one/OneVsOneMatchAuthorityModal.tsx'),
    'utf8'
  );
  for (const m of [
    'authoritativeWinnerId',
    'Force Complete & Settle',
    'Verified Wallet Settlement Confirmation',
    'Prize Credited:',
    'Settlement Status:',
    'Tx Ref:',
    'Settlement Ref:',
  ]) {
    assert.ok(modalSrc.includes(m), `OneVsOneMatchAuthorityModal.tsx missing UI element: ${m}`);
  }

  const deskSrc = fs.readFileSync(
    path.join(process.cwd(), 'components/admin/one-vs-one/AdminOneVsOneDesk.tsx'),
    'utf8'
  );
  for (const m of [
    'Completed Real-Mode Matches Missing Settlement Audit',
    'Recover Prize Payout',
    'Manual Review Only',
    'adminRecoverUnpaidOneVsOneSettlementAction',
  ]) {
    assert.ok(deskSrc.includes(m), `AdminOneVsOneDesk.tsx missing UI element: ${m}`);
  }
  console.log('✓ 4. Admin UI settlement confirmation card & unpaid reconciliation panel verified.');

  console.log('\n✅ ALL FORCE SUBMIT & SETTLEMENT VERIFICATION CHECKS PASSED!');
}

run().catch((err) => {
  console.error('❌ TEST FAILED:', err);
  process.exit(1);
});
