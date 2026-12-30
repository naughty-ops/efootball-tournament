import * as fs from 'node:fs';
import * as path from 'node:path';
import { createClient } from '@supabase/supabase-js';

function loadEnvLocal() {
  const envPath = path.resolve(process.cwd(), '.env.local');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf-8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}

loadEnvLocal();

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
const anonKey =
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || '';
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

if (!supabaseUrl || !anonKey || !serviceKey) {
  console.error('Missing Supabase URL, anon key, or service role key.');
  process.exit(1);
}

const adminClient = createClient(supabaseUrl, serviceKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

let passed = 0;
let failed = 0;

function assert(cond: boolean, name: string, detail?: string) {
  if (cond) {
    console.log(`  PASS: ${name}${detail ? ` (${detail})` : ''}`);
    passed++;
  } else {
    console.error(`  FAIL: ${name}${detail ? ` (${detail})` : ''}`);
    failed++;
  }
}

function waitFor<T>(
  predicate: () => T | null | undefined,
  timeoutMs = 8000,
  label = 'condition'
): Promise<T> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      const val = predicate();
      if (val) {
        clearInterval(timer);
        resolve(val);
        return;
      }
      if (Date.now() - start >= timeoutMs) {
        clearInterval(timer);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`));
      }
    }, 50);
  });
}

async function main() {
  console.log('================================================================');
  console.log('1V1 ROOM ID & REALTIME AUTO-REFRESH VERIFICATION');
  console.log('================================================================\n');

  // 1. Static architecture assertions
  const hookSrc = fs.readFileSync('hooks/useRealtimeOneVsOneMatch.ts', 'utf8');
  const arenaSrc = fs.readFileSync('components/one-vs-one/OneVsOneArenaView.tsx', 'utf8');
  const roomSrc = fs.readFileSync('components/one-vs-one/OneVsOneMatchRoom.tsx', 'utf8');
  const keysSrc = fs.readFileSync('lib/query/queryKeys.ts', 'utf8');

  assert(
    keysSrc.includes('activeMatch:') && arenaSrc.includes('useQuery<OneVsOneMatchDetail | null>') && arenaSrc.includes('queryClient.setQueryData'),
    'TanStack Query activeMatch cache + queryKey integration present'
  );
  assert(
    hookSrc.includes("'SUBSCRIBED'") &&
      hookSrc.includes("'CHANNEL_ERROR'") &&
      hookSrc.includes("'TIMED_OUT'") &&
      hookSrc.includes('onMatchRowUpdate') &&
      hookSrc.includes('refreshNow'),
    'Realtime hook handles SUBSCRIBED, CHANNEL_ERROR, TIMED_OUT, payload patching, and manual refresh'
  );
  assert(
    roomSrc.includes('Waiting for Room ID') &&
      roomSrc.includes('Room ID Received') &&
      roomSrc.includes('Room Details Updated') &&
      roomSrc.includes('Refresh Room'),
    'Match room UI renders clear Room ID statuses and fallback Refresh button'
  );

  const ts = Date.now();
  const pw = `TmpRt_${ts}!99`;
  const p1Email = `tmp_rt_p1_${ts}@test.internal`;
  const p2Email = `tmp_rt_p2_${ts}@test.internal`;

  let p1Id: string | null = null;
  let p2Id: string | null = null;
  let matchId: string | null = null;

  const p1Client = createClient(supabaseUrl, anonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const p2Client = createClient(supabaseUrl, anonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const anonClient = createClient(supabaseUrl, anonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  try {
    // 2. Provision two ephemeral users + matched free-mode 1v1 fixture (no wallet changes)
    const { data: u1, error: u1Err } = await adminClient.auth.admin.createUser({
      email: p1Email,
      password: pw,
      email_confirm: true,
      user_metadata: { full_name: `TmpRT1_${ts}`, efootball_id: `TMP1-${ts}` },
    });
    if (u1Err || !u1.user) throw u1Err || new Error('Failed to create ephemeral P1');
    p1Id = u1.user.id;

    const { data: u2, error: u2Err } = await adminClient.auth.admin.createUser({
      email: p2Email,
      password: pw,
      email_confirm: true,
      user_metadata: { full_name: `TmpRT2_${ts}`, efootball_id: `TMP2-${ts}` },
    });
    if (u2Err || !u2.user) throw u2Err || new Error('Failed to create ephemeral P2');
    p2Id = u2.user.id;

    const { data: card } = await adminClient
      .from('one_vs_one_cards')
      .select('id')
      .eq('status', 'active')
      .limit(1)
      .single();

    if (!card?.id) throw new Error('No active 1v1 card available');

    const { data: matchRow, error: matchErr } = await adminClient
      .from('one_vs_one_matches')
      .insert({
        match_code: `TMP-RT-${String(ts).slice(-6)}`,
        card_id: card.id,
        status: 'matched',
        match_mode: 'free',
        created_by: p1Id,
        matched_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      })
      .select('id')
      .single();

    if (matchErr || !matchRow) throw matchErr || new Error('Failed to insert ephemeral match');
    matchId = matchRow.id;

    const { error: mpErr } = await adminClient.from('one_vs_one_match_players').insert([
      { match_id: matchId, user_id: p1Id, player_position: 1, ready_status: 'pending', is_active: true },
      { match_id: matchId, user_id: p2Id, player_position: 2, ready_status: 'pending', is_active: true },
    ]);
    if (mpErr) throw mpErr;

    const [s1, s2] = await Promise.all([
      p1Client.auth.signInWithPassword({ email: p1Email, password: pw }),
      p2Client.auth.signInWithPassword({ email: p2Email, password: pw }),
    ]);
    if (s1.error || s2.error) throw s1.error || s2.error;

    // 3. Subscribe both players to Realtime on one_vs_one_matches for this matchId
    const p1Events: any[] = [];
    const p2Events: any[] = [];
    let p1Sub = false;
    let p2Sub = false;

    const p1Chan = p1Client
      .channel(`test:p1:${matchId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'one_vs_one_matches', filter: `id=eq.${matchId}` },
        (payload) => p1Events.push(payload.new)
      )
      .subscribe((st) => {
        if (st === 'SUBSCRIBED') p1Sub = true;
      });

    let p2Chan = p2Client
      .channel(`test:p2:${matchId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'one_vs_one_matches', filter: `id=eq.${matchId}` },
        (payload) => p2Events.push(payload.new)
      )
      .subscribe((st) => {
        if (st === 'SUBSCRIBED') p2Sub = true;
      });

    await waitFor(() => (p1Sub && p2Sub ? true : null), 10000, 'Realtime SUBSCRIBED for both players');
    assert(true, 'Both players reached Realtime SUBSCRIBED state');

    // 4. Test Room ID Creation by Player 1 (submit_one_vs_one_room)
    const { error: createRoomErr } = await p1Client.rpc('submit_one_vs_one_room', {
      p_match_id: matchId,
      p_user_id: p1Id,
      p_room_id: '88776655',
      p_room_password: '4321',
    });
    assert(!createRoomErr, 'Player 1 submitted initial Room ID & Password via RPC', createRoomErr?.message);

    const [p1GotCreate, p2GotCreate] = await Promise.all([
      waitFor(() => p1Events.find((e) => e?.room_id === '88776655'), 8000, 'P1 receive initial room_id'),
      waitFor(() => p2Events.find((e) => e?.room_id === '88776655'), 8000, 'P2 receive initial room_id'),
    ]);
    assert(
      p1GotCreate.room_password === '4321' && p2GotCreate.room_password === '4321',
      'Both players received created Room ID (88776655) & Password (4321) via Realtime'
    );

    // 5. Test Room ID Update by Player 1 (edit while room_submitted)
    const { error: editRoomErr } = await p1Client.rpc('submit_one_vs_one_room', {
      p_match_id: matchId,
      p_user_id: p1Id,
      p_room_id: '99887766',
      p_room_password: '5678',
    });
    assert(!editRoomErr, 'Player 1 updated Room ID & Password via RPC', editRoomErr?.message);

    const [p1GotEdit, p2GotEdit] = await Promise.all([
      waitFor(() => p1Events.find((e) => e?.room_id === '99887766'), 8000, 'P1 receive updated room_id'),
      waitFor(() => p2Events.find((e) => e?.room_id === '99887766'), 8000, 'P2 receive updated room_id'),
    ]);
    assert(
      p1GotEdit.room_password === '5678' && p2GotEdit.room_password === '5678',
      'Both players received edited Room ID (99887766) & Password (5678) via Realtime'
    );

    // 6. Test Admin Update to Room ID & Password
    const { error: adminUpdErr } = await adminClient
      .from('one_vs_one_matches')
      .update({
        room_id: '11223344',
        room_password: '9999',
        updated_at: new Date().toISOString(),
      })
      .eq('id', matchId);
    assert(!adminUpdErr, 'Admin updated Room ID & Password', adminUpdErr?.message);

    const [p1GotAdmin, p2GotAdmin] = await Promise.all([
      waitFor(() => p1Events.find((e) => e?.room_id === '11223344'), 8000, 'P1 receive admin room_id'),
      waitFor(() => p2Events.find((e) => e?.room_id === '11223344'), 8000, 'P2 receive admin room_id'),
    ]);
    assert(
      p1GotAdmin.room_password === '9999' && p2GotAdmin.room_password === '9999',
      'Both players received Admin Room ID (11223344) & Password (9999) via Realtime'
    );

    // 7. Test RLS privacy: anonymous client cannot read match or room credentials
    const { data: anonRead } = await anonClient
      .from('one_vs_one_matches')
      .select('id, room_id, room_password')
      .eq('id', matchId);
    assert(!anonRead || anonRead.length === 0, 'Anonymous client cannot read 1v1 room credentials');

    // 8. Test disconnect -> miss update -> reconnect reconciliation + subsequent live event
    await p2Client.removeChannel(p2Chan);
    p2Sub = false;

    await adminClient
      .from('one_vs_one_matches')
      .update({
        room_id: '55443322',
        room_password: '0000',
        updated_at: new Date().toISOString(),
      })
      .eq('id', matchId);

    // Reconnect P2 channel and run catch-up fetch
    p2Chan = p2Client
      .channel(`test:p2:reconnected:${matchId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'one_vs_one_matches', filter: `id=eq.${matchId}` },
        (payload) => p2Events.push(payload.new)
      )
      .subscribe((st) => {
        if (st === 'SUBSCRIBED') p2Sub = true;
      });
    await waitFor(() => (p2Sub ? true : null), 10000, 'P2 reconnected SUBSCRIBED');

    const { data: p2Reconciled } = await p2Client
      .from('one_vs_one_matches')
      .select('room_id, room_password')
      .eq('id', matchId)
      .single();
    assert(
      p2Reconciled?.room_id === '55443322' && p2Reconciled?.room_password === '0000',
      'Reconnected Player 2 reconciled missed room update (55443322 / 0000)'
    );

    // Cleanup channels before deleting fixture
    await Promise.all([
      p1Client.removeChannel(p1Chan),
      p2Client.removeChannel(p2Chan),
    ]);
  } finally {
    if (matchId) {
      await adminClient.from('one_vs_one_matches').delete().eq('id', matchId);
    }
    if (p1Id) {
      await adminClient.auth.admin.deleteUser(p1Id);
    }
    if (p2Id) {
      await adminClient.auth.admin.deleteUser(p2Id);
    }
  }

  console.log(`\nSUMMARY: ${passed} PASSED, ${failed} FAILED`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
