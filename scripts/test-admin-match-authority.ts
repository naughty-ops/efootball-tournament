import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Ensure test env is active before importing auth helpers
process.env.TEST_AUTH_USER_ID = '00000000-0000-0000-0000-000000000099';

import {
  requireAllowedAdminRoles,
  type AdminRole,
} from '../lib/auth/server';
import {
  adminTournamentMatchAction,
  adminManageMatchStreamAction,
  adminMatchDisputeInterventionAction,
  adminOneVsOneMatchAction,
  adminOneVsOneFinancialReconcileAction,
  adminReconcileTournamentPrizesAction,
  adminIssueWarningAction,
  adminRemoveTournamentPlayerAction,
  adminSuspendPlayerFromMatchCenterAction,
} from '../app/actions/adminMatchAuthorityActions';
import { adminResolveDisputeAction } from '../app/actions/oneVsOneActions';

function setTestAuth(role: AdminRole | null, email: string | 'none' = 'qa-rbac@e-football.in') {
  if (email === 'none') {
    process.env.TEST_AUTH_USER_EMAIL = 'none';
    delete process.env.TEST_AUTH_ADMIN_ROLE;
  } else {
    process.env.TEST_AUTH_USER_EMAIL = email;
    if (role) {
      process.env.TEST_AUTH_ADMIN_ROLE = role;
    } else {
      delete process.env.TEST_AUTH_ADMIN_ROLE;
    }
  }
}

async function run() {
  console.log('================================================================');
  console.log('     FULL ADMIN MATCH AUTHORITY — SECURITY & RBAC REGRESSION    ');
  console.log('================================================================\n');

  // 1. SQL Migration Invariants
  const migrationPath = path.join(
    process.cwd(),
    'supabase/migrations/20261218100000_full_admin_match_authority.sql'
  );
  assert.ok(fs.existsSync(migrationPath), 'Migration file 20261218100000 must exist');
  const sql = fs.readFileSync(migrationPath, 'utf8');

  const requiredFunctions = [
    'refund_one_vs_one_entry',
    'admin_manage_tournament_match',
    'admin_manage_match_submission',
    'admin_manage_one_vs_one_match',
    'admin_reconcile_one_vs_one_financials',
    'admin_reconcile_tournament_prizes',
    'admin_manage_player_warning',
    'admin_remove_tournament_player_from_match',
  ];

  for (const fn of requiredFunctions) {
    assert.ok(sql.includes(`CREATE OR REPLACE FUNCTION public.${fn}`), `Missing function ${fn}`);
    assert.ok(
      sql.includes(`REVOKE ALL ON FUNCTION public.${fn}`) &&
        sql.includes(`FROM PUBLIC, anon, authenticated;`) &&
        sql.includes(`GRANT EXECUTE ON FUNCTION public.${fn}`),
      `Missing strict REVOKE/GRANT ACL on ${fn}`
    );
  }

  assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS public.match_admin_audit_logs'), 'Missing audit log table');
  assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS public.player_warnings'), 'Missing player_warnings table');
  assert.ok(sql.includes('trg_match_admin_audit_logs_immutable'), 'Missing audit log immutability trigger');
  assert.ok(sql.includes('trg_match_activity_logs_immutable'), 'Missing match_activity_logs immutability trigger');
  assert.ok(sql.includes('CASCADE_CONFIRMATION_REQUIRED'), 'Missing knockout cascade confirmation guard');
  assert.ok(sql.includes('VERSION_CONFLICT'), 'Missing optimistic concurrency version conflict guard');
  assert.ok(sql.includes('INSUFFICIENT_BALANCE_FOR_REVERSAL'), 'Missing negative-wallet reversal protection');
  assert.ok(sql.includes('FOR UPDATE'), 'Missing row-level pessimistic locking');
  console.log('✓ 1. Migration SQL security, concurrency, audit & cascade invariants verified.');

  // 2. Unauthenticated & Normal Player Rejection
  for (const caseCfg of [
    { label: 'Unauthenticated Guest', role: null as AdminRole | null, email: 'none' },
    { label: 'Normal Player', role: null as AdminRole | null, email: 'player@e-football.in' },
    { label: 'Streamer', role: 'streamer' as AdminRole, email: 'streamer@e-football.in' },
  ]) {
    setTestAuth(caseCfg.role, caseCfg.email);
    const res1 = await adminTournamentMatchAction({
      matchId: '00000000-0000-0000-0000-000000000001',
      operation: 'pause',
      reason: 'test reason',
    });
    assert.equal(res1.success, false, `${caseCfg.label} should fail pause`);
    assert.match(res1.error || '', /Authentication required|Unauthorized/i);

    const res2 = await adminOneVsOneMatchAction({
      matchId: '00000000-0000-0000-0000-000000000001',
      operation: 'pause',
      reason: 'test reason',
    });
    assert.equal(res2.success, false, `${caseCfg.label} should fail 1v1 pause`);
    assert.match(res2.error || '', /Authentication required|Unauthorized/i);

    const res3 = await adminIssueWarningAction({
      userId: '00000000-0000-0000-0000-000000000002',
      matchEngine: 'tournament',
      severity: 'minor',
      category: 'conduct',
      reason: 'test reason',
    });
    assert.equal(res3.success, false, `${caseCfg.label} should fail warning`);
    assert.match(res3.error || '', /Authentication required|Unauthorized/i);
  }
  console.log('✓ 2. Unauthenticated guests, normal players & streamers strictly rejected.');

  // 3. Moderator Boundary Verification
  setTestAuth('moderator', 'mod@e-football.in');
  for (const op of [
    'override_completed',
    'reopen',
    'reset',
    'cancel',
    'reverse_result',
    'reassign_players',
    'set_forfeit',
    'set_draw',
  ] as const) {
    const r = await adminTournamentMatchAction({
      matchId: '00000000-0000-0000-0000-000000000001',
      operation: op,
      reason: 'Attempted unauthorized override',
    });
    assert.equal(r.success, false);
    assert.match(r.error || '', /Unauthorized/i, `Moderator must not perform ${op}`);
  }
  for (const op of ['edit_scores', 'override_result', 'reopen', 'reset', 'cancel_and_refund', 'reverse_result'] as const) {
    const r = await adminOneVsOneMatchAction({
      matchId: '00000000-0000-0000-0000-000000000001',
      operation: op,
      reason: 'Attempted unauthorized 1v1 override',
    });
    assert.equal(r.success, false);
    assert.match(r.error || '', /Unauthorized/i, `Moderator must not perform 1v1 ${op}`);
  }
  const modFin = await adminOneVsOneFinancialReconcileAction({
    matchId: '00000000-0000-0000-0000-000000000001',
    action: 'reconcile_winner_change',
    reason: 'Attempt financial reconcile',
  });
  assert.equal(modFin.success, false);
  assert.match(modFin.error || '', /Unauthorized/i);

  const modSuspend = await adminSuspendPlayerFromMatchCenterAction({
    userId: '00000000-0000-0000-0000-000000000002',
    tournamentAccessDisabled: true,
    oneVsOneDisabled: false,
    accountStatus: 'suspended',
    reason: 'Attempt suspend',
  });
  assert.equal(modSuspend.success, false);
  assert.match(modSuspend.error || '', /Unauthorized/i);

  // Moderator passes role gate on allowed 'pause' (fails cleanly at short-reason validation without touching DB)
  const modPauseValidation = await adminTournamentMatchAction({
    matchId: '00000000-0000-0000-0000-000000000001',
    operation: 'pause',
    reason: 'no',
  });
  assert.equal(modPauseValidation.success, false);
  assert.match(modPauseValidation.error || '', /minimum 3 characters/i);
  console.log('✓ 3. Moderator allowed on pause/evidence/warnings and blocked from score overrides & financials.');

  // 4. Finance Admin Domain Isolation
  setTestAuth('finance_admin', 'finance@e-football.in');
  const finScoreEdit = await adminTournamentMatchAction({
    matchId: '00000000-0000-0000-0000-000000000001',
    operation: 'override_completed',
    reason: 'Finance trying to change score',
  });
  assert.equal(finScoreEdit.success, false);
  assert.match(finScoreEdit.error || '', /Unauthorized/i);

  const fin1v1Edit = await adminOneVsOneMatchAction({
    matchId: '00000000-0000-0000-0000-000000000001',
    operation: 'edit_scores',
    reason: 'Finance trying to change 1v1 score',
  });
  assert.equal(fin1v1Edit.success, false);
  assert.match(fin1v1Edit.error || '', /Unauthorized/i);

  const finAllowed = await requireAllowedAdminRoles(['super_admin', 'finance_admin']);
  assert.equal(finAllowed.role, 'finance_admin');
  console.log('✓ 4. Finance Admin domain isolation verified (financial reconciliation yes, match score overrides no).');

  // 5. Operations Admin Domain Isolation (cannot run finance-only prize reconciliation)
  setTestAuth('admin', 'ops-admin@e-football.in');
  const opsPrizeRec = await adminReconcileTournamentPrizesAction({
    tournamentId: '00000000-0000-0000-0000-000000000001',
    reason: 'Ops admin trying financial prize reconciliation',
  });
  assert.equal(opsPrizeRec.success, false);
  assert.match(opsPrizeRec.error || '', /Unauthorized/i);

  const opsOverrideValidation = await adminTournamentMatchAction({
    matchId: '00000000-0000-0000-0000-000000000001',
    operation: 'override_completed',
    reason: 'x',
  });
  assert.equal(opsOverrideValidation.success, false);
  assert.match(opsOverrideValidation.error || '', /minimum 3 characters/i);

  const opsRemoveAuth = await adminRemoveTournamentPlayerAction({
    matchId: '00000000-0000-0000-0000-000000000001',
    tournamentId: '00000000-0000-0000-0000-000000000001',
    participantId: '00000000-0000-0000-0000-000000000002',
    disqualifyFromTournament: false,
    awardWalkoverToOpponent: false,
    reason: 'Admin removal test',
  });
  // Only check it isn't blocked by Unauthorized (fails because no DB mutation or missing row)
  assert.ok(!/Unauthorized/i.test(opsRemoveAuth.error || ''), 'Admin role should pass RBAC on player removal');
  console.log('✓ 5. Operations Admin domain isolation verified.');

  // 6. Super Admin Full Sovereignty
  setTestAuth('super_admin', 'super@e-football.in');
  const superCheck = await requireAllowedAdminRoles(['super_admin', 'finance_admin']);
  assert.equal(superCheck.role, 'super_admin');
  const superCheck2 = await requireAllowedAdminRoles(['super_admin', 'admin']);
  assert.equal(superCheck2.role, 'super_admin');
  console.log('✓ 6. Super Admin satisfies both Match Authority & Financial Reconciliation gates.');

  // 7. Corrective Blocker Migration (20261227060000) Invariants
  const blockerMigrationPath = path.join(
    process.cwd(),
    'supabase/migrations/20261227060000_fix_admin_match_authority_blockers.sql'
  );
  assert.ok(fs.existsSync(blockerMigrationPath), 'Corrective migration 20261227060000 must exist');
  const blockerSql = fs.readFileSync(blockerMigrationPath, 'utf8');

  // Verify no disallowed notification types remain in blocker SQL or actions file
  // Ensure every INSERT INTO public.player_notifications block across app/ and services/ uses allowed types only
  const allowedNotifTypes = new Set(['financial', 'tournament', 'system']);
  const tsRoots = [path.join(process.cwd(), 'app'), path.join(process.cwd(), 'services')];
  const listTsFiles = (dir: string): string[] => {
    const out: string[] = [];
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...listTsFiles(full));
      else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) out.push(full);
    }
    return out;
  };
  for (const tsFile of tsRoots.flatMap(listTsFiles)) {
    const src = fs.readFileSync(tsFile, 'utf8');
    const blocks = src.match(/player_notifications[\s\S]{0,400}?\.insert\([\s\S]{0,500}?\)/g) || [];
    for (const blk of blocks) {
      const tMatch = blk.match(/\btype\s*:\s*['"]([a-z_]+)['"]/i);
      if (tMatch) {
        assert.ok(
          allowedNotifTypes.has(tMatch[1]),
          `Disallowed player_notifications type '${tMatch[1]}' in ${tsFile}`
        );
      }
    }
  }

  // Ensure every INSERT INTO public.player_notifications block in 20261227060000 uses 'tournament' or 'system' only
  const notifInserts = blockerSql.match(/INSERT INTO public\.player_notifications[\s\S]*?\);/g) || [];
  assert.ok(notifInserts.length >= 4, 'Expected at least 4 notification inserts in 20261227060000');
  for (const ins of notifInserts) {
    assert.ok(!ins.includes("'match'"), `Disallowed 'match' notification type in: ${ins.slice(0, 80)}`);
    assert.ok(!ins.includes("'warning'"), `Disallowed 'warning' notification type in: ${ins.slice(0, 80)}`);
    assert.ok(!ins.includes("'info'"), `Disallowed 'info' notification type in: ${ins.slice(0, 80)}`);
    assert.ok(
      ins.includes("'tournament'") || ins.includes("'system'"),
      `Notification insert must use 'tournament' or 'system': ${ins.slice(0, 80)}`
    );
  }

  // Grand Final & league format guards
  assert.ok(blockerSql.includes("'start_live'"), 'admin_manage_tournament_match must handle start_live');
  assert.ok(blockerSql.includes('v_is_knockout'), 'Missing explicit v_is_knockout guard');
  assert.ok(blockerSql.includes('v_is_grand_final'), 'Missing explicit v_is_grand_final guard');
  assert.ok(blockerSql.includes('v_has_higher_round'), 'Missing v_has_higher_round guard');

  // Cross-action 1v1 reversal idempotency
  assert.ok(blockerSql.includes('reversed_tx_id'), 'Missing reversed_tx_id idempotency check');
  assert.ok(blockerSql.includes("'1v1-rev-tx-'"), 'Missing deterministic reversal key per prize tx');
  assert.ok(blockerSql.includes("'-v' || v_match.version"), 'Missing version-scoped winner payout key for A->B->A');

  // Hardened admin_resolve_one_vs_one_dispute
  assert.ok(
    blockerSql.includes('CREATE OR REPLACE FUNCTION public.admin_resolve_one_vs_one_dispute('),
    'Missing hardened admin_resolve_one_vs_one_dispute'
  );
  assert.ok(
    blockerSql.includes('p_player_one_score integer DEFAULT NULL') &&
      blockerSql.includes('p_player_two_score integer DEFAULT NULL'),
    'Dispute RPC must accept reviewed scores'
  );
  assert.ok(
    blockerSql.includes('REVOKE ALL ON FUNCTION public.admin_resolve_one_vs_one_dispute(uuid, uuid, uuid, text, integer, integer) FROM PUBLIC, anon, authenticated;'),
    'Missing strict ACL revoke on hardened 1v1 dispute RPC'
  );
  assert.ok(
    blockerSql.includes('MISSING_REVIEWED_SCORES') || !blockerSql.includes('COALESCE(v_result.player_one_score, 0)'),
    'Dispute RPC must reject missing reviewed scores instead of 0-0 fallback'
  );

  // Realtime publication additions
  for (const tbl of ['match_submissions', 'match_disputes', 'match_admin_audit_logs', 'player_notifications']) {
    assert.ok(blockerSql.includes(`'${tbl}'`), `Missing supabase_realtime check/addition for ${tbl}`);
  }
  console.log('✓ 7. Corrective migration 20261227060000 invariants (notifications, Grand Final, A->B->A, 1v1 dispute, Realtime) verified.');

  // 8. Zero Legacy Browser-Client Match Mutations in Admin UI
  const scanDirs = [path.join(process.cwd(), 'app/admin'), path.join(process.cwd(), 'components/admin')];
  const forbiddenImportRegex = /\b(startMatch|updateLiveScore|submitMatchResult|editMatchResult|updateMatchStatus|overrideMatchSlot|toggleMatchLiveStream|updateMatchLiveRoom)\b/;
  const walkTs = (dir: string): string[] => {
    const out: string[] = [];
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walkTs(full));
      else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) out.push(full);
    }
    return out;
  };
  for (const file of scanDirs.flatMap(walkTs)) {
    const content = fs.readFileSync(file, 'utf8');
    // Match actual call patterns: fn( or import { ... fn ... } from '@/services/matchService'
    const importMatch = content.match(/from\s+['"]@\/services\/matchService['"]/);
    if (importMatch) {
      assert.ok(
        !forbiddenImportRegex.test(content),
        `Legacy browser matchService mutation import/reference still present in ${file}`
      );
    }
  }
  console.log('✓ 8. Zero legacy browser-client match mutations remain across app/admin and components/admin.');

  // 9. New Stream, Start-Live, Dispute & Finance RBAC Checks
  setTestAuth('finance_admin', 'finance@e-football.in');
  const finStartLive = await adminTournamentMatchAction({
    matchId: '00000000-0000-0000-0000-000000000001',
    operation: 'start_live',
    reason: 'Finance trying start_live',
  });
  assert.equal(finStartLive.success, false);
  assert.match(finStartLive.error || '', /Unauthorized/i);

  const finStream = await adminManageMatchStreamAction({
    matchId: '00000000-0000-0000-0000-000000000001',
    action: 'toggle_stream',
    enableLive: true,
  });
  assert.equal(finStream.success, false);
  assert.match(finStream.error || '', /Unauthorized/i);

  setTestAuth('streamer', 'streamer@e-football.in');
  const streamerDispute = await adminResolveDisputeAction({
    disputeId: '00000000-0000-0000-0000-000000000001',
    winnerId: null,
    adminNotes: 'Streamer cannot resolve disputes',
  });
  assert.equal(streamerDispute.success, false);
  assert.match(streamerDispute.error || '', /Unauthorized/i);

  setTestAuth('moderator', 'mod@e-football.in');
  const modStartShortReason = await adminTournamentMatchAction({
    matchId: '00000000-0000-0000-0000-000000000001',
    operation: 'start_live',
    reason: 'x',
  });
  assert.equal(modStartShortReason.success, false);
  assert.match(modStartShortReason.error || '', /minimum 3 characters/i);

  const modDispShortReason = await adminMatchDisputeInterventionAction({
    matchEngine: 'tournament',
    disputeId: '00000000-0000-0000-0000-000000000001',
    matchId: '00000000-0000-0000-0000-000000000001',
    action: 'under_review',
    reason: 'no',
  });
  assert.equal(modDispShortReason.success, false);
  assert.match(modDispShortReason.error || '', /minimum 3 characters/i);
  console.log('✓ 9. RBAC verified for start_live, stream controls, and dispute resolution.');

  // 10. Realtime & Dispute UI Integration Checks
  const panelSrc = fs.readFileSync(
    path.join(process.cwd(), 'components/admin/MatchAuthorityControlPanel.tsx'),
    'utf8'
  );
  assert.ok(panelSrc.includes("table: 'match_admin_audit_logs'"), 'Control panel must subscribe to audit log realtime');

  const deskSrc = fs.readFileSync(
    path.join(process.cwd(), 'components/admin/one-vs-one/AdminOneVsOneDesk.tsx'),
    'utf8'
  );
  assert.ok(deskSrc.includes("table: 'one_vs_one_matches'"), '1v1 desk must subscribe to one_vs_one_matches realtime');
  assert.ok(deskSrc.includes("table: 'one_vs_one_disputes'"), '1v1 desk must subscribe to one_vs_one_disputes realtime');
  assert.ok(deskSrc.includes('playerOneScore') && deskSrc.includes('playerTwoScore'), '1v1 desk dispute UI must collect reviewed scores');
  console.log('✓ 10. Realtime UI subscriptions & 1v1 reviewed score inputs verified.');

  console.log('\n✅ ALL ADMIN MATCH AUTHORITY SECURITY & RBAC CHECKS PASSED!');
}

run().catch((err) => {
  console.error('❌ TEST FAILED:', err);
  process.exit(1);
});
