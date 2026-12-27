import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Load .env.local if present without requiring third-party dotenv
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

import { createAdminClient } from '../lib/supabase/admin';
import { requireAllowedAdminRoles, type AdminRole } from '../lib/auth/server';
import {
  ACTIVE_ONE_VS_ONE_ROOM_STATUSES,
  buildUnifiedAdminOverview,
  getAdminOneVsOneControlData,
} from '../services/oneVsOneService';
import type { OneVsOneMatchDetail, OneVsOneMatchStatus } from '../types/oneVsOne';

function makeSyntheticMatch(
  id: string,
  status: OneVsOneMatchStatus,
  options?: { playerCount?: number; roomId?: string | null; code?: string }
): OneVsOneMatchDetail {
  const playerCount = options?.playerCount ?? 2;
  const players = Array.from({ length: playerCount }, (_, idx) => ({
    id: `${id}-p${idx + 1}`,
    match_id: id,
    user_id: `00000000-0000-0000-0000-00000000000${idx + 1}`,
    player_position: (idx + 1) as 1 | 2,
    ready_status: 'ready' as const,
    is_active: true,
    joined_at: new Date().toISOString(),
    ready_at: new Date().toISOString(),
    room_viewed_at: null,
    profile: {
      id: `00000000-0000-0000-0000-00000000000${idx + 1}`,
      display_name: `QA Player ${idx + 1}`,
      efootball_id: `QA-${idx + 1}`,
      avatar_url: null,
    },
  }));

  return {
    id,
    match_code: options?.code || `1V1-${id.slice(0, 4).toUpperCase()}`,
    card_id: '00000000-0000-0000-0000-000000000010',
    status,
    match_mode: 'real',
    room_id: options?.roomId ?? null,
    room_password: null,
    room_submitted_by: null,
    room_submitted_at: null,
    created_by: '00000000-0000-0000-0000-000000000001',
    matched_at: new Date().toISOString(),
    started_at: new Date().toISOString(),
    completed_at: status === 'completed' ? new Date().toISOString() : null,
    expires_at: new Date(Date.now() + 600_000).toISOString(),
    cancelled_at: status === 'cancelled' ? new Date().toISOString() : null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    players,
    card: {
      id: '00000000-0000-0000-0000-000000000010',
      name: 'Starter Duel',
      entry_amount: 50,
      advertised_payout: 90,
      status: 'active',
      display_order: 1,
      max_concurrent_matches: 10,
      max_daily_matches: 20,
      availability_start: null,
      availability_end: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
  };
}

function setTestAuth(role: AdminRole | null, email: string) {
  process.env.TEST_AUTH_USER_ID = '00000000-0000-0000-0000-000000000099';
  process.env.TEST_AUTH_USER_EMAIL = email;
  if (role) {
    process.env.TEST_AUTH_ADMIN_ROLE = role;
  } else {
    delete process.env.TEST_AUTH_ADMIN_ROLE;
  }
}

async function run() {
  console.log('================================================================');
  console.log('   1 VS 1 ARENA CONTROL CENTER — LIVE & UNIT REGRESSION TESTS   ');
  console.log('================================================================\n');

  // 1. Live read-only Supabase control data test (no PostgREST PGRST200 error, counter == list)
  const adminClient = createAdminClient();
  const controlData = await getAdminOneVsOneControlData(adminClient, { terminalLimit: 100 });

  assert.equal(controlData.matchesLoadError, null, `Unexpected matchesLoadError: ${controlData.matchesLoadError}`);
  assert.equal(controlData.disputesLoadError, null, `Unexpected disputesLoadError: ${controlData.disputesLoadError}`);
  assert.equal(controlData.diagnosticWarning, null, `Unexpected diagnosticWarning: ${controlData.diagnosticWarning}`);
  assert.ok(controlData.matches.length > 0, 'Expected existing 1v1 matches from Supabase');

  const activeSet = new Set<string>(ACTIVE_ONE_VS_ONE_ROOM_STATUSES);
  const retrievedActive = controlData.matches.filter(
    (m) => activeSet.has(m.status) && Array.isArray(m.players) && m.players.length > 0
  );
  assert.equal(
    controlData.overview.activeMatches,
    retrievedActive.length,
    `Overview activeMatches (${controlData.overview.activeMatches}) must equal retrievable active fixtures (${retrievedActive.length})`
  );
  assert.ok(retrievedActive.length >= 1, 'Expected at least 1 active 1v1 room in database');

  for (const activeMatch of retrievedActive) {
    assert.ok(activeMatch.match_code, 'Active match missing match_code');
    assert.ok(activeMatch.card, `Active match ${activeMatch.match_code} missing card details`);
    assert.ok(activeMatch.players.length >= 1, `Active match ${activeMatch.match_code} missing players`);
    assert.ok(activeMatch.players.some((p) => Boolean(p.profile)), `Active match ${activeMatch.match_code} missing player profile enrichment`);
    assert.ok(activeMatch.last_activity_at, `Active match ${activeMatch.match_code} missing last_activity_at`);
  }
  console.log(
    `✓ 1. Live Supabase control data verified (activeMatches=${controlData.overview.activeMatches}, totalLoaded=${controlData.matches.length}, openDisputes=${controlData.openDisputes.length}, 0 PostgREST errors).`
  );

  // 2. Unit test: One active room
  const singleActiveOverview = buildUnifiedAdminOverview({
    nonTerminalMatches: [makeSyntheticMatch('single-1', 'room_submitted', { roomId: 'ROOM-101' })],
    totalMatchesCount: 1,
    completedMatchesCount: 0,
    cancelledMatchesCount: 0,
    activeCardsCount: 3,
  });
  assert.equal(singleActiveOverview.activeMatches, 1);

  // 3. Unit test: Multiple active rooms across statuses + orphaned room excluded
  const multiActiveOverview = buildUnifiedAdminOverview({
    nonTerminalMatches: [
      makeSyntheticMatch('m-matched', 'matched'),
      makeSyntheticMatch('m-room', 'room_submitted', { roomId: 'R-201' }),
      makeSyntheticMatch('m-ready', 'ready', { roomId: 'R-202' }),
      makeSyntheticMatch('m-live', 'in_progress', { roomId: 'R-203' }),
      makeSyntheticMatch('m-res', 'result_submitted', { roomId: 'R-204' }),
      makeSyntheticMatch('m-paused', 'paused', { roomId: 'R-205' }),
      makeSyntheticMatch('m-orphan', 'in_progress', { playerCount: 0, roomId: 'ORPHAN' }),
      makeSyntheticMatch('m-wait', 'waiting', { playerCount: 1 }),
      makeSyntheticMatch('m-disp', 'disputed'),
    ],
    totalMatchesCount: 9,
    completedMatchesCount: 0,
    cancelledMatchesCount: 0,
    activeCardsCount: 3,
  });
  assert.equal(multiActiveOverview.activeMatches, 6, 'Should count all 6 paired active statuses and exclude orphaned room');
  assert.equal(multiActiveOverview.waitingMatches, 1);
  assert.equal(multiActiveOverview.disputedMatches, 1);

  // 4. Unit test: Empty state (No matches)
  const emptyOverview = buildUnifiedAdminOverview({
    nonTerminalMatches: [],
    totalMatchesCount: 0,
    completedMatchesCount: 0,
    cancelledMatchesCount: 0,
    activeCardsCount: 3,
  });
  assert.equal(emptyOverview.activeMatches, 0);
  assert.equal(emptyOverview.totalMatches, 0);
  console.log('✓ 2-4. Unified counter unit tests (1 active, multi active, waiting, disputed, orphan guard, empty) passed.');

  // 5. RBAC verification (allowed vs unauthorized roles)
  for (const allowedRole of ['super_admin', 'admin', 'moderator', 'finance_admin'] as AdminRole[]) {
    setTestAuth(allowedRole, `${allowedRole}@e-football.in`);
    const res = await requireAllowedAdminRoles(['super_admin', 'admin', 'moderator', 'finance_admin']);
    assert.equal(res.role, allowedRole);
  }
  for (const denied of [
    { role: null as AdminRole | null, email: 'none', label: 'Unauthenticated Guest' },
    { role: null as AdminRole | null, email: 'player@e-football.in', label: 'Normal Player' },
    { role: 'streamer' as AdminRole, email: 'streamer@e-football.in', label: 'Streamer' },
    { role: 'support_admin' as AdminRole, email: 'support@e-football.in', label: 'Support Admin' },
  ]) {
    setTestAuth(denied.role, denied.email);
    await assert.rejects(
      () => requireAllowedAdminRoles(['super_admin', 'admin', 'moderator', 'finance_admin']),
      /Authentication required|Unauthorized/i,
      `${denied.label} must not access 1v1 Admin Control Center`
    );
  }
  console.log('✓ 5. RBAC & unauthorized user access gates verified.');

  // 6. Codebase & UI Invariants (No invalid profile:profiles PostgREST embeds, full details, Realtime, Authority Modal)
  const pageSrc = fs.readFileSync(path.join(process.cwd(), 'app/admin/one-vs-one/page.tsx'), 'utf8');
  assert.ok(!pageSrc.includes('profile:profiles'), 'app/admin/one-vs-one/page.tsx must not use invalid profile:profiles embed');
  assert.ok(pageSrc.includes('getAdminOrAuthClient'), 'Page must use server-authorized getAdminOrAuthClient after RBAC check');
  assert.ok(pageSrc.includes('getAdminOneVsOneControlData'), 'Page must use unified getAdminOneVsOneControlData loader');

  const deskSrc = fs.readFileSync(
    path.join(process.cwd(), 'components/admin/one-vs-one/AdminOneVsOneDesk.tsx'),
    'utf8'
  );
  for (const requiredMarker of [
    'ACTIVE_ROOM_STATUS_SET',
    'Live Monitor Diagnostic Warning',
    'Match ID:',
    'Room ID:',
    'Player 1',
    'Player 2',
    'Entry ₹',
    'Prize ₹',
    'Created:',
    'Last Activity:',
    'Manage Authority',
    'OneVsOneMatchAuthorityModal',
    "table: 'one_vs_one_matches'",
    "table: 'one_vs_one_match_players'",
    "table: 'one_vs_one_results'",
    "table: 'one_vs_one_disputes'",
    "table: 'one_vs_one_settlements'",
  ]) {
    assert.ok(deskSrc.includes(requiredMarker), `AdminOneVsOneDesk.tsx missing required element: ${requiredMarker}`);
  }
  console.log('✓ 6. UI fixture telemetry, diagnostic warning, Realtime subscriptions, and Authority controls verified.');

  console.log('\n✅ ALL 1 VS 1 ARENA CONTROL CENTER TESTS PASSED!');
}

run().catch((err) => {
  console.error('❌ TEST FAILED:', err);
  process.exit(1);
});
