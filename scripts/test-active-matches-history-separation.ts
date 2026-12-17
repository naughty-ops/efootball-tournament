import fs from 'node:fs';
import path from 'node:path';
import {
  getPlayerActiveMatches,
  getPlayerMatchHistory,
  invalidatePlayerDashboardCache,
  isCompletedMatchStatus,
  ACTIVE_TOURNAMENT_MATCH_STATUSES,
  COMPLETED_TOURNAMENT_MATCH_STATUSES,
} from '../services/playerDashboardService';

function assert(condition: boolean, message: string) {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
  console.log(`✓ ${message}`);
}

interface MockDbState {
  matches: any[];
  participants: any[];
  profiles: any[];
  rounds: any[];
  tournaments: any[];
  prizeDistributions: any[];
  capturedStatusInFilters: Array<{ scopeValues: string[] }>;
}

function createStatefulMockSupabase(state: MockDbState) {
  return {
    from: (table: string) => {
      if (table === 'participants') {
        return {
          select: () => ({
            eq: (_col: string, val: string) =>
              Promise.resolve({
                data: state.participants.filter((p) => p.user_id === val),
                error: null,
              }),
            in: (_col: string, vals: string[]) =>
              Promise.resolve({
                data: state.participants.filter((p) => vals.includes(p.id)),
                error: null,
              }),
          }),
        };
      }

      if (table === 'matches') {
        return {
          select: () => ({
            or: (orExpr: string) => {
              const idMatches = Array.from(
                new Set(orExpr.match(/[a-zA-Z0-9_-]+(?=[,)])/g) || [])
              );
              const userFiltered = state.matches.filter(
                (m) => idMatches.includes(m.participant_a) || idMatches.includes(m.participant_b)
              );

              return {
                in: (col: string, vals: string[]) => {
                  if (col === 'status') {
                    state.capturedStatusInFilters.push({ scopeValues: vals });
                  }
                  const statusFiltered = userFiltered.filter((m) => vals.includes(m.status));
                  return {
                    order: () => ({
                      order: () => ({
                        limit: (lim: number) =>
                          Promise.resolve({
                            data: statusFiltered.slice(0, lim),
                            error: null,
                          }),
                      }),
                    }),
                  };
                },
              };
            },
          }),
        };
      }

      if (table === 'rounds') {
        return {
          select: () => ({
            in: (_col: string, vals: string[]) =>
              Promise.resolve({
                data: state.rounds.filter((r) => vals.includes(r.id)),
                error: null,
              }),
          }),
        };
      }

      if (table === 'tournaments') {
        return {
          select: () => ({
            in: (_col: string, vals: string[]) =>
              Promise.resolve({
                data: state.tournaments.filter((t) => vals.includes(t.id)),
                error: null,
              }),
          }),
        };
      }

      if (table === 'profiles') {
        return {
          select: () => ({
            in: (_col: string, vals: string[]) =>
              Promise.resolve({
                data: state.profiles.filter((p) => vals.includes(p.id) || vals.includes(p.display_name)),
                error: null,
              }),
          }),
        };
      }

      if (table === 'prize_distributions') {
        return {
          select: () => ({
            eq: (_col: string, userId: string) => ({
              in: (_tCol: string, tournamentIds: string[]) =>
                Promise.resolve({
                  data: state.prizeDistributions.filter(
                    (pr) => pr.player_id === userId && tournamentIds.includes(pr.tournament_id)
                  ),
                  error: null,
                }),
            }),
          }),
        };
      }

      if (table === 'match_submissions') {
        return {
          select: () => ({
            in: () => Promise.resolve({ data: [], error: null }),
          }),
        };
      }

      return {
        select: () => ({
          in: () => Promise.resolve({ data: [], error: null }),
        }),
      };
    },
  };
}

async function runTests() {
  console.log('\n=== Active Matches vs Match History Regression Tests ===\n');

  const userA = 'user-alpha-111';
  const userB = 'user-bravo-222';
  const userC = 'user-charlie-333';
  const partA = 'part-alpha-111';
  const partB = 'part-bravo-222';
  const partC = 'part-charlie-333';

  const dbState: MockDbState = {
    capturedStatusInFilters: [],
    participants: [
      { id: partA, tournament_id: 'tourney-1', user_id: userA, username: 'AlphaEF', real_name: 'Alpha Player' },
      { id: partB, tournament_id: 'tourney-1', user_id: userB, username: 'BravoEF', real_name: 'Bravo Player' },
      { id: partC, tournament_id: 'tourney-1', user_id: userC, username: 'CharlieEF', real_name: 'Charlie Player' },
    ],
    profiles: [
      {
        id: userA,
        display_name: 'Alpha Pro',
        efootball_id: 'EFP-ALPHA-01',
        avatar_url: 'https://example.com/alpha.png',
        whatsapp_number: null,
        whatsapp_verified: false,
      },
      {
        id: userB,
        display_name: 'Bravo Striker',
        efootball_id: 'EFP-BRAVO-02',
        avatar_url: 'https://example.com/bravo.png',
        whatsapp_number: null,
        whatsapp_verified: false,
      },
    ],
    tournaments: [
      {
        id: 'tourney-1',
        name: 'Champions Cup S5',
        format: 'knockout',
        status: 'ongoing',
        prize_pool_paise: 100000,
      },
    ],
    rounds: [
      { id: 'round-qf', name: 'Quarter-Final', round_number: 1, tournament_id: 'tourney-1' },
    ],
    prizeDistributions: [
      {
        tournament_id: 'tourney-1',
        player_id: userA,
        prize_amount_inr: 500,
        prize_amount_paise: 50000,
        status: 'paid',
      },
    ],
    matches: [
      {
        id: 'm-pending',
        tournament_id: 'tourney-1',
        round_id: 'round-qf',
        participant_a: partA,
        participant_b: partB,
        status: 'pending',
        score_a: 0,
        score_b: 0,
        winner_id: null,
        decided_by: 'normal',
        scheduled_time: '2026-12-18T14:00:00Z',
        created_at: '2026-12-17T10:00:00Z',
        updated_at: '2026-12-17T10:00:00Z',
      },
      {
        id: 'm-ongoing',
        tournament_id: 'tourney-1',
        round_id: 'round-qf',
        participant_a: partA,
        participant_b: partB,
        status: 'awaiting_result',
        score_a: 0,
        score_b: 0,
        winner_id: null,
        decided_by: 'normal',
        scheduled_time: '2026-12-17T18:00:00Z',
        created_at: '2026-12-17T09:00:00Z',
        updated_at: '2026-12-17T18:05:00Z',
      },
      {
        id: 'm-already-completed',
        tournament_id: 'tourney-1',
        round_id: 'round-qf',
        participant_a: partA,
        participant_b: partB,
        status: 'completed',
        score_a: 3,
        score_b: 1,
        winner_id: partA,
        decided_by: 'normal',
        scheduled_time: '2026-12-16T18:00:00Z',
        created_at: '2026-12-16T10:00:00Z',
        updated_at: '2026-12-16T18:45:00Z',
      },
    ],
  };

  const mockSupabase = createStatefulMockSupabase(dbState);
  invalidatePlayerDashboardCache();

  // 1. DB-level filter isolation: active excludes completed, history includes completed only
  const activeA = await getPlayerActiveMatches(mockSupabase as any, userA, { bypassCache: true });
  const historyA = await getPlayerMatchHistory(mockSupabase as any, userA, { bypassCache: true });

  assert(dbState.capturedStatusInFilters.length === 2, 'Two DB-level status-filtered queries executed');
  assert(
    dbState.capturedStatusInFilters[0].scopeValues.every((s) =>
      (ACTIVE_TOURNAMENT_MATCH_STATUSES as readonly string[]).includes(s)
    ),
    'Active matches query strictly restricts DB status filter to active statuses'
  );
  assert(
    dbState.capturedStatusInFilters[1].scopeValues.every((s) =>
      (COMPLETED_TOURNAMENT_MATCH_STATUSES as readonly string[]).includes(s)
    ),
    'History query strictly restricts DB status filter to completed/concluded statuses'
  );

  assert(activeA.data.length === 2, `Pending + awaiting_result appear in Active Matches (got ${activeA.data.length})`);
  assert(
    activeA.data.every((m) => !isCompletedMatchStatus(m.status)) &&
      !activeA.data.some((m) => m.id === 'm-already-completed'),
    'Completed match is excluded from Active Matches'
  );
  assert(
    historyA.data.length === 1 && historyA.data[0].id === 'm-already-completed',
    'Completed match appears in Match History'
  );

  // 2. Verify rich Match History metadata
  const histItemA = historyA.data[0];
  assert(histItemA.opponentDisplayName === 'Bravo Striker', 'History includes opponent profile display name');
  assert(histItemA.opponentEfootballId === 'EFP-BRAVO-02', 'History includes opponent eFootball ID');
  assert(histItemA.opponentAvatarUrl === 'https://example.com/bravo.png', 'History includes opponent avatar');
  assert(histItemA.tournamentName === 'Champions Cup S5', 'History includes tournament name');
  assert(histItemA.userScore === 3 && histItemA.opponentScore === 1, 'History includes final score');
  assert(histItemA.result === 'win', 'History includes authoritative Win result for winner');
  assert(histItemA.updatedAt === '2026-12-16T18:45:00Z', 'History includes completion timestamp');
  assert(histItemA.rewardInr === 500, 'History includes tournament reward when awarded');

  // 3. Simulate match completion transition -> m-ongoing becomes 'completed'
  const target = dbState.matches.find((m) => m.id === 'm-ongoing')!;
  target.status = 'completed';
  target.score_a = 1;
  target.score_b = 2;
  target.winner_id = partB;
  target.updated_at = '2026-12-17T19:00:00Z';

  // Even without bypassCache once cache is invalidated (as score actions do):
  invalidatePlayerDashboardCache();
  const activeAAfter = await getPlayerActiveMatches(mockSupabase as any, userA);
  const historyAAfter = await getPlayerMatchHistory(mockSupabase as any, userA);
  const historyBAfter = await getPlayerMatchHistory(mockSupabase as any, userB);
  const historyCAfter = await getPlayerMatchHistory(mockSupabase as any, userC);

  assert(
    activeAAfter.data.length === 1 && activeAAfter.data[0].id === 'm-pending',
    'Once completed, match automatically disappears from Active Matches on reload/re-query'
  );
  assert(
    historyAAfter.data.length === 2 &&
      historyAAfter.data[0].id === 'm-ongoing' &&
      historyAAfter.data[0].result === 'loss',
    'Completed match appears first in Player A Match History as Loss (1-2)'
  );
  assert(
    historyBAfter.data.length === 2 &&
      historyBAfter.data[0].id === 'm-ongoing' &&
      historyBAfter.data[0].userScore === 2 &&
      historyBAfter.data[0].opponentScore === 1 &&
      historyBAfter.data[0].result === 'win',
    'Completed match also appears in Player B Match History with perspective-accurate Win (2-1)'
  );
  assert(
    historyCAfter.data.length === 0,
    'Unrelated Player C cannot see Player A/B completed match in their history'
  );

  // 4. Static integration checks
  const root = path.resolve(__dirname, '..');
  const clientSrc = fs.readFileSync(path.join(root, 'app/dashboard/matches/PlayerMatchesClient.tsx'), 'utf8');
  const tabStoreSrc = fs.readFileSync(path.join(root, 'lib/stores/useTabStateStore.ts'), 'utf8');
  const oneVsOneSrc = fs.readFileSync(path.join(root, 'services/oneVsOneService.ts'), 'utf8');
  const arenaViewSrc = fs.readFileSync(path.join(root, 'components/one-vs-one/OneVsOneArenaView.tsx'), 'utf8');
  const actionsSrc = fs.readFileSync(path.join(root, 'app/actions/matchSchedulingActions.ts'), 'utf8');

  assert(tabStoreSrc.includes("matchesFilter: 'active'"), 'Default matches filter tab is Active Matches (not All)');
  assert(clientSrc.includes('useRealtimeMatches('), 'PlayerMatchesClient subscribes to Supabase Realtime');
  assert(clientSrc.includes("id: 'history', label: 'Match History'"), 'Dedicated Match History tab exists');
  assert(
    clientSrc.includes('/api/dashboard/matches') && actionsSrc.includes('getMyTournamentMatchesSplitAction'),
    'Client syncs DB-filtered active & history lists'
  );
  assert(
    oneVsOneSrc.includes("one_vs_one_matches!inner(status)"),
    '1v1 active match query filters terminal statuses at DB level'
  );
  assert(
    arenaViewSrc.includes("table: 'one_vs_one_match_players'"),
    'OneVsOneArenaView subscribes to user-scoped Realtime updates for history & active state'
  );
  assert(
    actionsSrc.includes('invalidatePlayerDashboardCache()'),
    'Match scheduling/score actions invalidate server dashboard match cache on mutation'
  );

  console.log('\nALL ACTIVE MATCHES & HISTORY TESTS PASSED!\n');
}

runTests().catch((err) => {
  console.error('\nTEST FAILURE:', err);
  process.exit(1);
});
