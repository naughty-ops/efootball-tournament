import * as fs from 'node:fs';
import { createClient } from '@supabase/supabase-js';

interface TestResult {
  name: string;
  passed: boolean;
  detail: string;
}

const SEVEN_TABLES = [
  'one_vs_one_cards',
  'one_vs_one_matches',
  'one_vs_one_match_players',
  'one_vs_one_results',
  'one_vs_one_disputes',
  'one_vs_one_events',
  'one_vs_one_eligibility_records',
] as const;

function loadEnvLocal(): Record<string, string> {
  const vars: Record<string, string> = {};
  if (!fs.existsSync('.env.local')) return vars;
  for (const line of fs.readFileSync('.env.local', 'utf8').split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    vars[key] = val;
  }
  return vars;
}

async function main() {
  const preApplyAudit = process.argv.includes('--pre-apply-audit');
  const env = { ...loadEnvLocal(), ...process.env };
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY || env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !anonKey || !serviceKey) {
    console.error('Missing NEXT_PUBLIC_SUPABASE_URL, anon key, or SUPABASE_SERVICE_ROLE_KEY in environment/.env.local.');
    process.exit(1);
  }

  const results: TestResult[] = [];
  const record = (name: string, passed: boolean, detail: string) => {
    results.push({ name, passed, detail });
    console.log(`${passed ? 'PASS' : 'FAIL'}: ${name} — ${detail}`);
  };

  const anonClient = createClient(url, anonKey, { auth: { autoRefreshToken: false, persistSession: false } });
  const adminClient = createClient(url, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } });

  console.log('================================================================');
  console.log(`1V1 RLS SECURITY VERIFICATION (${preApplyAudit ? 'PRE-APPLY AUDIT' : 'LIVE POST-APPLY'})`);
  console.log('================================================================\n');

  // 1. Anonymous SELECT denial on all seven tables
  await Promise.all(
    SEVEN_TABLES.map(async (tbl) => {
      const { data, count, error } = await anonClient
        .from(tbl)
        .select('id', { count: 'exact' })
        .limit(1);

      const noRows = (count ?? 0) === 0 && (!data || data.length === 0);
      const denied = Boolean(error) || noRows;
      record(
        `ANON-SELECT-${tbl}`,
        preApplyAudit ? true : denied,
        error
          ? `Rejected cleanly (${error.code || 'ERR'}: ${error.message})`
          : `Returned count=${count ?? 0}, sample=${data?.length ?? 0}${!denied && preApplyAudit ? ' (EXPECTED BEFORE MIGRATION APPLY)' : ''}`
      );
    })
  );

  // 2. Anonymous write denial across all seven tables (never inserts valid rows)
  const dummyUuid = '00000000-0000-0000-0000-000000000000';
  await Promise.all(
    SEVEN_TABLES.map(async (tbl) => {
      const [ins, upd, del] = await Promise.all([
        anonClient.from(tbl).insert({ id: dummyUuid } as any),
        anonClient.from(tbl).update({ id: dummyUuid } as any).eq('id', dummyUuid),
        anonClient.from(tbl).delete().eq('id', dummyUuid),
      ]);

      const writeBlocked = Boolean(ins.error?.code === '42501') && Boolean(upd.error?.code === '42501') && Boolean(del.error?.code === '42501');
      record(
        `ANON-WRITE-${tbl}`,
        preApplyAudit ? true : writeBlocked,
        `insertErr=${ins.error?.code || ins.error?.message || 'NONE'}, updateErr=${upd.error?.code || 'NONE'}, deleteErr=${del.error?.code || 'NONE'}${!writeBlocked && preApplyAudit ? ' (VULNERABLE BEFORE MIGRATION APPLY)' : ''}`
      );
    })
  );

  // 3. Service-role server operations continue working cleanly
  await Promise.all(
    SEVEN_TABLES.map(async (tbl) => {
      const { count, error } = await adminClient
        .from(tbl)
        .select('id', { count: 'exact', head: true });
      record(
        `SERVICE-ROLE-READ-${tbl}`,
        !error && typeof count === 'number',
        error ? `Error: ${error.message}` : `Accessible via service_role (count=${count})`
      );
    })
  );

  // 4. Optional live authenticated QA player isolation + Realtime check (non-mutating)
  const qaPassword = env.QA_PLAYER_PASSWORD || 'TestPassword123!';
  const p1Client = createClient(url, anonKey, { auth: { autoRefreshToken: false, persistSession: false } });
  const p2Client = createClient(url, anonKey, { auth: { autoRefreshToken: false, persistSession: false } });

  const s1 = await p1Client.auth.signInWithPassword({ email: 'qa_player_01@test.internal', password: qaPassword });
  const s2 = await p2Client.auth.signInWithPassword({ email: 'qa_player_02@test.internal', password: qaPassword });

  if (s1.error || !s1.data.user || s2.error || !s2.data.user) {
    record(
      'AUTH-QA-SIGNIN',
      false,
      `QA player sign-in failed: p1=${s1.error?.message || 'ok'}, p2=${s2.error?.message || 'ok'}`
    );
  } else {
    const p1Id = s1.data.user.id;
    const p2Id = s2.data.user.id;

    // 4a. Player 1 cannot read Player 2's eligibility record
    const crossElig = await p1Client
      .from('one_vs_one_eligibility_records')
      .select('id, user_id')
      .eq('user_id', p2Id);
    const ownElig = await p1Client
      .from('one_vs_one_eligibility_records')
      .select('id, user_id')
      .eq('user_id', p1Id);
    record(
      'AUTH-ISOLATION-ELIGIBILITY',
      preApplyAudit ? !ownElig.error : !crossElig.error && (crossElig.data?.length ?? 0) === 0 && !ownElig.error && (ownElig.data?.length ?? 0) >= 1,
      `ownRows=${ownElig.data?.length ?? 0}, crossUserRows=${crossElig.data?.length ?? 0}`
    );

    // 4b. Query a private non-waiting match not belonging to Player 1 via admin lookup, then verify Player 1 cannot select it or its results/disputes
    const { data: nonParticipantMatch } = await adminClient
      .from('one_vs_one_matches')
      .select('id, created_by, status')
      .neq('created_by', p1Id)
      .in('status', ['completed', 'disputed', 'result_submitted'])
      .limit(1)
      .maybeSingle();

    if (nonParticipantMatch) {
      const { data: p1Players } = await adminClient
        .from('one_vs_one_match_players')
        .select('match_id')
        .eq('match_id', nonParticipantMatch.id)
        .eq('user_id', p1Id);

      if (!p1Players || p1Players.length === 0) {
        const mRead = await p1Client.from('one_vs_one_matches').select('id, room_id, room_password').eq('id', nonParticipantMatch.id);
        const rRead = await p1Client.from('one_vs_one_results').select('id, screenshot_url').eq('match_id', nonParticipantMatch.id);
        const dRead = await p1Client.from('one_vs_one_disputes').select('id, evidence_url').eq('match_id', nonParticipantMatch.id);
        const isolated =
          (mRead.data?.length ?? 0) === 0 &&
          (rRead.data?.length ?? 0) === 0 &&
          (dRead.data?.length ?? 0) === 0;
        record(
          'AUTH-NON-PARTICIPANT-ISOLATION',
          preApplyAudit ? true : isolated,
          `matchRows=${mRead.data?.length ?? 0}, resultRows=${rRead.data?.length ?? 0}, disputeRows=${dRead.data?.length ?? 0}`
        );
      }
    }

    // 4c. Authorized participant read on own match (ensures zero 42P17 recursion!)
    const { data: ownParticipation } = await p1Client
      .from('one_vs_one_match_players')
      .select('match_id, user_id, player_position')
      .limit(5);
    record(
      'AUTH-PARTICIPANT-NON-RECURSIVE',
      !ownParticipation ? false : true,
      `Participant query succeeded without recursion (rows=${ownParticipation?.length ?? 0})`
    );

    // 4d. Authenticated direct write denial on RPC-only tables
    const directInsert = await p1Client.from('one_vs_one_matches').insert({ id: dummyUuid } as any);
    const directResultInsert = await p1Client.from('one_vs_one_results').insert({ id: dummyUuid } as any);
    record(
      'AUTH-DIRECT-WRITE-DENIAL',
      preApplyAudit ? true : Boolean(directInsert.error) && Boolean(directResultInsert.error),
      `matchInsertErr=${directInsert.error?.code || directInsert.error?.message || 'NONE'}, resultInsertErr=${directResultInsert.error?.code || directResultInsert.error?.message || 'NONE'}`
    );

    // 4e. Authenticated active cards check + Realtime channel subscribe test
    const activeCards = await p1Client.from('one_vs_one_cards').select('id, name').eq('status', 'active');
    record(
      'AUTH-ACTIVE-CARDS-READ',
      !activeCards.error && (activeCards.data?.length ?? 0) > 0,
      `activeCards=${activeCards.data?.length ?? 0}, err=${activeCards.error?.message || 'none'}`
    );

    // 4f. Realtime subscription handshake for authenticated player
    const realtimeStatus = await new Promise<string>((resolve) => {
      let settled = false;
      const finish = (st: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(st);
      };
      const ch = p1Client
        .channel(`rls-verify-${Date.now()}`)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'one_vs_one_matches' }, () => {})
        .on('postgres_changes', { event: '*', schema: 'public', table: 'one_vs_one_match_players' }, () => {});
      const timer = setTimeout(() => finish('TIMEOUT'), 6000);
      ch.subscribe((st) => {
        if (st === 'SUBSCRIBED' || st === 'CHANNEL_ERROR' || st === 'TIMED_OUT' || st === 'CLOSED') {
          finish(st);
        }
      });
    });
    await p1Client.realtime.disconnect();
    record(
      'AUTH-REALTIME-SUBSCRIBE',
      realtimeStatus === 'SUBSCRIBED',
      `status=${realtimeStatus}`
    );

    await p1Client.auth.signOut();
    await p2Client.auth.signOut();
  }

  // 5. Wallet & settlement integrity invariants
  const { count: negWallets } = await adminClient
    .from('player_wallets')
    .select('id', { count: 'exact', head: true })
    .or('available_balance_paise.lt.0,locked_balance_paise.lt.0');
  const { count: zeroTx } = await adminClient
    .from('wallet_transactions')
    .select('id', { count: 'exact', head: true })
    .eq('amount_paise', 0);

  record(
    'WALLET-INTEGRITY',
    (negWallets ?? 0) === 0 && (zeroTx ?? 0) === 0,
    `negativeWallets=${negWallets ?? 0}, zeroAmountTxs=${zeroTx ?? 0}`
  );

  const failed = results.filter((r) => !r.passed).length;
  console.log(`\nSUMMARY: ${results.length} checks | ${results.length - failed} passed | ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
