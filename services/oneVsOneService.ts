import type {
  OneVsOneCard,
  OneVsOneMatchDetail,
  OneVsOnePlayerInfo,
  OneVsOneResult,
  OneVsOneDispute,
  OneVsOneSettlement,
  OneVsOneArenaStats,
  AvailableWaitingMatch,
} from '@/types/oneVsOne';

type AnySupabaseClient = any;

export interface ServiceResult<T> {
  data: T;
  error: string | null;
}

/**
 * Normalizes and validates WhatsApp contact availability identically to tournament matches.
 */
function resolveProfileWhatsAppFields(prof: any): {
  whatsapp_number: string | null;
  whatsapp_verified: boolean;
} {
  const raw = typeof prof?.whatsapp_number === 'string' ? prof.whatsapp_number.trim() : '';
  const digits = raw && !raw.includes('@') ? raw.replace(/[^0-9]/g, '') : '';
  const whatsapp_number = digits.length >= 7 && digits.length <= 15 ? raw : null;
  const whatsapp_verified = Boolean(
    prof?.whatsapp_verified === true ||
      prof?.whatsapp_verification_status === 'verified' ||
      (whatsapp_number && prof?.whatsapp_verification_status !== 'rejected')
  );
  return { whatsapp_number, whatsapp_verified };
}

/**
 * Fetches all currently active challenge cards for players to choose from.
 */
export async function getActiveOneVsOneCards(
  supabase: AnySupabaseClient
): Promise<ServiceResult<OneVsOneCard[]>> {
  try {
    const { data, error } = await supabase
      .from('one_vs_one_cards')
      .select('*')
      .eq('status', 'active')
      .order('display_order', { ascending: true });

    if (error) {
      console.error('[getActiveOneVsOneCards] Error:', error);
      return { data: [], error: error.message };
    }

    // Query active match counts across all active cards using adminClient to bypass player-level RLS
    const countsByCard: Record<string, { total: number; waiting: number; inProgress: number }> = {};
    try {
      const { createAdminClient } = await import('@/lib/supabase/admin');
      const adminClient = createAdminClient();
      const { data: activeMatches, error: matchErr } = await (adminClient.from('one_vs_one_matches') as any)
        .select('card_id, status, expires_at')
        .in('status', ['waiting', 'matched', 'room_submitted', 'ready', 'in_progress', 'result_submitted']);

      if (!matchErr && activeMatches && Array.isArray(activeMatches)) {
        const nowMs = Date.now();
        for (const m of activeMatches as Array<{ card_id: string; status: string; expires_at?: string | null }>) {
          if (!m.card_id) continue;
          // Exclude stale expired waiting queues from live card counters
          if (m.status === 'waiting' && m.expires_at && new Date(m.expires_at).getTime() <= nowMs) {
            continue;
          }
          if (!countsByCard[m.card_id]) {
            countsByCard[m.card_id] = { total: 0, waiting: 0, inProgress: 0 };
          }
          countsByCard[m.card_id].total += 1;
          if (m.status === 'waiting') {
            countsByCard[m.card_id].waiting += 1;
          } else {
            countsByCard[m.card_id].inProgress += 1;
          }
        }
      }
    } catch (countErr) {
      console.warn('[getActiveOneVsOneCards] Failed to aggregate active matches:', countErr);
    }

    const formatted: OneVsOneCard[] = (data || []).map((c: any) => ({
      id: c.id,
      name: c.name,
      entry_amount: Number(c.entry_amount),
      advertised_payout: Number(c.advertised_payout),
      status: c.status,
      display_order: c.display_order,
      max_concurrent_matches: c.max_concurrent_matches,
      max_daily_matches: c.max_daily_matches,
      availability_start: c.availability_start,
      availability_end: c.availability_end,
      created_at: c.created_at,
      updated_at: c.updated_at,
      active_matches_count: countsByCard[c.id]?.total ?? 0,
      waiting_players_count: countsByCard[c.id]?.waiting ?? 0,
      in_progress_matches_count: countsByCard[c.id]?.inProgress ?? 0,
    }));

    return { data: formatted, error: null };
  } catch (err: any) {
    return { data: [], error: err.message || 'Failed to fetch cards' };
  }
}

/**
 * Checks if an authenticated user has confirmed the 1v1 Arena Age & Eligibility Acknowledgement.
 */
export async function checkUserEligibility(
  supabase: AnySupabaseClient,
  userId: string,
  policyVersion: string = 'v1.0'
): Promise<boolean> {
  try {
    const { data } = await supabase
      .from('one_vs_one_eligibility_records')
      .select('id')
      .eq('user_id', userId)
      .eq('policy_version', policyVersion)
      .maybeSingle();

    return !!data;
  } catch {
    return false;
  }
}

/**
 * Records an age & eligibility acknowledgement for a player.
 */
export async function saveUserEligibility(
  supabase: AnySupabaseClient,
  userId: string,
  policyVersion: string = 'v1.0',
  jurisdiction: string = 'IN'
): Promise<{ success: boolean; error?: string }> {
  try {
    const { error } = await supabase
      .from('one_vs_one_eligibility_records')
      .upsert(
        {
          user_id: userId,
          policy_version: policyVersion,
          jurisdiction,
          eligibility_status: 'acknowledged',
          acknowledgement_timestamp: new Date().toISOString(),
        },
        { onConflict: 'user_id,policy_version' }
      );

    if (error) {
      return { success: false, error: error.message };
    }
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message || 'Failed to record acknowledgement' };
  }
}

/**
 * Retrieves the currently active match for a user, if one exists (waiting, matched, ready, in_progress, result_submitted).
 */
export async function getUserActiveOneVsOneMatch(
  supabase: AnySupabaseClient,
  userId: string
): Promise<OneVsOneMatchDetail | null> {
  try {
    let queryClient = supabase;
    try {
      const { createAdminClient } = await import('@/lib/supabase/admin');
      queryClient = createAdminClient();
    } catch {
      queryClient = supabase;
    }

    // 1. Find active match player record, filtered at DB level to exclude completed/cancelled/expired matches
    const { data: playerRecord, error: playerErr } = await queryClient
      .from('one_vs_one_match_players')
      .select('match_id, player_position, ready_status, joined_at, ready_at, one_vs_one_matches!inner(status)')
      .eq('user_id', userId)
      .eq('is_active', true)
      .in('one_vs_one_matches.status', [
        'waiting',
        'matched',
        'room_submitted',
        'ready',
        'in_progress',
        'result_submitted',
        'disputed',
      ])
      .order('joined_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (playerErr || !playerRecord) {
      return null;
    }

    const matchId = playerRecord.match_id;

    // 2. Fetch full match details
    const { data: matchData, error: matchErr } = await queryClient
      .from('one_vs_one_matches')
      .select(`
        *,
        card:one_vs_one_cards(*)
      `)
      .eq('id', matchId)
      .maybeSingle();

    if (matchErr || !matchData) {
      return null;
    }

    // 2b. Self-heal stale expired waiting queues or terminal matches still marked active
    const isExpiredWaiting =
      matchData.status === 'waiting' &&
      matchData.expires_at &&
      new Date(matchData.expires_at).getTime() <= Date.now();
    const isTerminalStatus = ['cancelled', 'expired', 'completed'].includes(matchData.status);

    if (isExpiredWaiting || isTerminalStatus) {
      if (isExpiredWaiting) {
        await queryClient
          .from('one_vs_one_matches')
          .update({ status: 'expired', updated_at: new Date().toISOString() })
          .eq('id', matchId)
          .eq('status', 'waiting');
        try {
          await (queryClient.rpc as any)('refund_one_vs_one_entry', {
            p_match_id: matchId,
            p_user_id: matchData.created_by || userId,
            p_reason: 'Matchmaking Expired',
          });
        } catch (refundErr) {
          console.warn('[getUserActiveOneVsOneMatch] Refund on stale waiting expiry warning:', refundErr);
        }
      }
      await queryClient
        .from('one_vs_one_match_players')
        .update({ is_active: false })
        .eq('match_id', matchId);
      return null;
    }

    // 3. Fetch all players in this match
    const { data: playersData } = await queryClient
      .from('one_vs_one_match_players')
      .select('*')
      .eq('match_id', matchId)
      .order('player_position', { ascending: true });

    // 4. Fetch profiles for all players (participants of this match only)
    const userIds = (playersData || []).map((p: any) => p.user_id);
    const { data: profiles } = await queryClient
      .from('profiles')
      .select('id, display_name, efootball_id, avatar_url, whatsapp_number, whatsapp_verified, whatsapp_verification_status')
      .in('id', userIds);

    const profileMap = new Map(
      (profiles || []).map((p: any) => [
        p.id,
        {
          id: p.id,
          display_name: p.display_name,
          efootball_id: p.efootball_id,
          avatar_url: p.avatar_url,
          whatsapp_verification_status: p.whatsapp_verification_status ?? null,
          ...resolveProfileWhatsAppFields(p),
        },
      ])
    );

    const players: OneVsOnePlayerInfo[] = (playersData || []).map((p: any) => ({
      id: p.id,
      match_id: p.match_id,
      user_id: p.user_id,
      player_position: p.player_position as 1 | 2,
      ready_status: p.ready_status,
      is_active: p.is_active,
      joined_at: p.joined_at,
      ready_at: p.ready_at,
      room_viewed_at: p.room_viewed_at,
      profile: profileMap.get(p.user_id) || null,
    }));

    // 5. Fetch result if submitted
    const { data: resultData } = await queryClient
      .from('one_vs_one_results')
      .select('*')
      .eq('match_id', matchId)
      .maybeSingle();

    if (resultData) {
      if (resultData.screenshot_url) {
        try {
          const { data: sData } = await queryClient.storage
            .from('payment-proofs')
            .createSignedUrl(resultData.screenshot_url, 7200);
          if (sData?.signedUrl) {
            resultData.screenshot_signed_url = sData.signedUrl;
          }
        } catch (e) {
          console.warn('[getUserActiveOneVsOneMatch] Error signing screenshot_url:', e);
        }
      }
      if (resultData.opponent_screenshot_url) {
        try {
          const { data: sData } = await queryClient.storage
            .from('payment-proofs')
            .createSignedUrl(resultData.opponent_screenshot_url, 7200);
          if (sData?.signedUrl) {
            resultData.opponent_screenshot_signed_url = sData.signedUrl;
          }
        } catch (e) {
          console.warn('[getUserActiveOneVsOneMatch] Error signing opponent_screenshot_url:', e);
        }
      }
    }

    // 6. Fetch latest dispute if present
    const { data: disputeData } = await queryClient
      .from('one_vs_one_disputes')
      .select('*')
      .eq('match_id', matchId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (disputeData && disputeData.evidence_url) {
      try {
        const { data: sData } = await queryClient.storage
          .from('payment-proofs')
          .createSignedUrl(disputeData.evidence_url, 7200);
        if (sData?.signedUrl) {
          disputeData.evidence_signed_url = sData.signedUrl;
        }
      } catch (e) {
        console.warn('[getUserActiveOneVsOneMatch] Error signing dispute evidence_url:', e);
      }
    }

    // 7. Fetch settlement if exists
    const { data: settlementData } = await queryClient
      .from('one_vs_one_settlements')
      .select('*')
      .eq('match_id', matchId)
      .maybeSingle();

    const userPos = playerRecord.player_position as 1 | 2;
    const opponent = players.find((p) => p.user_id !== userId) || null;

    return {
      id: matchData.id,
      match_code: matchData.match_code,
      card_id: matchData.card_id,
      status: matchData.status,
      match_mode: matchData.match_mode,
      room_id: matchData.room_id,
      room_password: matchData.room_password,
      room_submitted_by: matchData.room_submitted_by,
      room_submitted_at: matchData.room_submitted_at,
      created_by: matchData.created_by,
      matched_at: matchData.matched_at,
      started_at: matchData.started_at,
      completed_at: matchData.completed_at,
      expires_at: matchData.expires_at,
      cancelled_at: matchData.cancelled_at,
      created_at: matchData.created_at,
      updated_at: matchData.updated_at,
      card: matchData.card
        ? {
            id: matchData.card.id,
            name: matchData.card.name,
            entry_amount: Number(matchData.card.entry_amount),
            advertised_payout: Number(matchData.card.advertised_payout),
            status: matchData.card.status,
            display_order: matchData.card.display_order,
            max_concurrent_matches: matchData.card.max_concurrent_matches,
            max_daily_matches: matchData.card.max_daily_matches,
            availability_start: matchData.card.availability_start,
            availability_end: matchData.card.availability_end,
            created_at: matchData.card.created_at,
            updated_at: matchData.card.updated_at,
          }
        : null,
      players,
      result: resultData || null,
      dispute: disputeData || null,
      settlement: settlementData || null,
      userPosition: userPos,
      opponent,
    };
  } catch (err) {
    console.error('[getUserActiveOneVsOneMatch] Error:', err);
    return null;
  }
}

/**
 * Retrieves match history for a player.
 */
export async function getUserOneVsOneMatchHistory(
  supabase: AnySupabaseClient,
  userId: string,
  limit: number = 20
): Promise<ServiceResult<OneVsOneMatchDetail[]>> {
  try {
    let queryClient = supabase;
    try {
      const { createAdminClient } = await import('@/lib/supabase/admin');
      queryClient = createAdminClient();
    } catch {
      queryClient = supabase;
    }

    const { data: playerMatches, error: pErr } = await queryClient
      .from('one_vs_one_match_players')
      .select('match_id, player_position, is_active')
      .eq('user_id', userId)
      .order('joined_at', { ascending: false })
      .limit(limit * 3);

    if (pErr || !playerMatches || playerMatches.length === 0) {
      return { data: [], error: pErr ? pErr.message : null };
    }

    const playerMatchMap = new Map<string, any>();
    playerMatches.forEach((pm: any) => {
      if (pm?.match_id && !playerMatchMap.has(pm.match_id)) {
        playerMatchMap.set(pm.match_id, pm);
      }
    });
    const matchIds = Array.from(playerMatchMap.keys());

    const { data: matchesData, error: mErr } = await queryClient
      .from('one_vs_one_matches')
      .select(`
        *,
        card:one_vs_one_cards(*),
        results:one_vs_one_results(*)
      `)
      .in('id', matchIds)
      .in('status', ['completed', 'disputed', 'cancelled', 'expired'])
      .order('completed_at', { ascending: false, nullsFirst: false })
      .order('created_at', { ascending: false })
      .limit(limit);

    if (mErr) {
      return { data: [], error: mErr.message };
    }

    // Keep terminal matches unconditionally, and disputed matches only once no longer active in room
    const filteredMatchesData = (matchesData || []).filter((m: any) => {
      if (m.status !== 'disputed') return true;
      const pm = playerMatchMap.get(m.id);
      return pm ? pm.is_active === false : true;
    });

    if (filteredMatchesData.length === 0) {
      return { data: [], error: null };
    }

    const resolvedMatchIds = filteredMatchesData.map((m: any) => m.id);

    // Generate signed URLs for match result screenshots in history
    await Promise.all(
      filteredMatchesData.map(async (m: any) => {
        const r = Array.isArray(m.results) ? m.results[0] : m.results;
        if (!r) return;
        if (r.screenshot_url) {
          try {
            const { data: sData } = await queryClient.storage
              .from('payment-proofs')
              .createSignedUrl(r.screenshot_url, 7200);
            if (sData?.signedUrl) r.screenshot_signed_url = sData.signedUrl;
          } catch {}
        }
        if (r.opponent_screenshot_url) {
          try {
            const { data: sData } = await queryClient.storage
              .from('payment-proofs')
              .createSignedUrl(r.opponent_screenshot_url, 7200);
            if (sData?.signedUrl) r.opponent_screenshot_signed_url = sData.signedUrl;
          } catch {}
        }
      })
    );

    // Fetch all players for these matches to resolve opponents
    const { data: allPlayers } = await queryClient
      .from('one_vs_one_match_players')
      .select('*')
      .in('match_id', resolvedMatchIds);

    const opponentUserIds = (allPlayers || [])
      .filter((p: any) => p.user_id !== userId)
      .map((p: any) => p.user_id);

    const { data: profiles } = opponentUserIds.length > 0
      ? await queryClient
          .from('profiles')
          .select('id, display_name, efootball_id, avatar_url, whatsapp_number, whatsapp_verified, whatsapp_verification_status')
          .in('id', opponentUserIds)
      : { data: [] };

    const profileMap = new Map(
      (profiles || []).map((p: any) => [
        p.id,
        {
          id: p.id,
          display_name: p.display_name,
          efootball_id: p.efootball_id,
          avatar_url: p.avatar_url,
          whatsapp_verification_status: p.whatsapp_verification_status ?? null,
          ...resolveProfileWhatsAppFields(p),
        },
      ])
    );

    // Fetch settlements for these matches
    const { data: settlementsData } = await queryClient
      .from('one_vs_one_settlements')
      .select('*')
      .in('match_id', resolvedMatchIds);

    const settlementMap = new Map((settlementsData || []).map((s: any) => [s.match_id, s]));

    const formatted: OneVsOneMatchDetail[] = filteredMatchesData.map((m: any) => {
      const pm = playerMatchMap.get(m.id);
      const mPlayers = (allPlayers || []).filter((p: any) => p.match_id === m.id);
      const opponentPlayer = mPlayers.find((p: any) => p.user_id !== userId);

      return {
        id: m.id,
        match_code: m.match_code,
        card_id: m.card_id,
        status: m.status,
        match_mode: m.match_mode,
        room_id: m.room_id,
        room_password: m.room_password,
        room_submitted_by: m.room_submitted_by,
        room_submitted_at: m.room_submitted_at,
        created_by: m.created_by,
        matched_at: m.matched_at,
        started_at: m.started_at,
        completed_at: m.completed_at,
        expires_at: m.expires_at,
        cancelled_at: m.cancelled_at,
        created_at: m.created_at,
        updated_at: m.updated_at,
        card: m.card
          ? {
              id: m.card.id,
              name: m.card.name,
              entry_amount: Number(m.card.entry_amount),
              advertised_payout: Number(m.card.advertised_payout),
              status: m.card.status,
              display_order: m.card.display_order,
              max_concurrent_matches: m.card.max_concurrent_matches,
              max_daily_matches: m.card.max_daily_matches,
              availability_start: m.card.availability_start,
              availability_end: m.card.availability_end,
              created_at: m.card.created_at,
              updated_at: m.card.updated_at,
            }
          : null,
        players: [],
        result: Array.isArray(m.results) ? m.results[0] : (m.results || null),
        settlement: settlementMap.get(m.id) || null,
        userPosition: (pm?.player_position as 1 | 2) || 1,
        opponent: opponentPlayer
          ? {
              id: opponentPlayer.id,
              match_id: opponentPlayer.match_id,
              user_id: opponentPlayer.user_id,
              player_position: opponentPlayer.player_position as 1 | 2,
              ready_status: opponentPlayer.ready_status,
              is_active: opponentPlayer.is_active,
              joined_at: opponentPlayer.joined_at,
              ready_at: opponentPlayer.ready_at,
              room_viewed_at: opponentPlayer.room_viewed_at,
              profile: profileMap.get(opponentPlayer.user_id) || null,
            }
          : null,
      };
    });

    return { data: formatted, error: null };
  } catch (err: any) {
    return { data: [], error: err.message || 'Failed to retrieve match history' };
  }
}

/**
 * Calculates user 1v1 win-loss statistics.
 */
export async function getUserArenaStats(
  supabase: AnySupabaseClient,
  userId: string
): Promise<OneVsOneArenaStats> {
  try {
    let queryClient = supabase;
    try {
      const { createAdminClient } = await import('@/lib/supabase/admin');
      queryClient = createAdminClient();
    } catch {
      queryClient = supabase;
    }

    const { data: results } = await queryClient
      .from('one_vs_one_results')
      .select('claimed_winner_id, status, match_id')
      .in('status', ['confirmed', 'verified']);

    if (!results || results.length === 0) {
      return { totalMatches: 0, wins: 0, losses: 0, draws: 0, winRate: 0 };
    }

    const matchIds = results.map((r: any) => r.match_id);
    const { data: userParticipated } = await queryClient
      .from('one_vs_one_match_players')
      .select('match_id')
      .eq('user_id', userId)
      .in('match_id', matchIds);

    const userMatchSet = new Set((userParticipated || []).map((p: any) => p.match_id));
    const userResults = results.filter((r: any) => userMatchSet.has(r.match_id));

    const totalMatches = userResults.length;
    let wins = 0;
    let losses = 0;
    let draws = 0;

    for (const r of userResults) {
      if (r.claimed_winner_id === userId) {
        wins++;
      } else if (r.claimed_winner_id === null) {
        draws++;
      } else {
        losses++;
      }
    }

    const winRate = totalMatches > 0 ? Math.round((wins / totalMatches) * 100) : 0;
    return { totalMatches, wins, losses, draws, winRate };
  } catch {
    return { totalMatches: 0, wins: 0, losses: 0, draws: 0, winRate: 0 };
  }
}

export const ACTIVE_ONE_VS_ONE_ROOM_STATUSES = [
  'matched',
  'room_submitted',
  'ready',
  'in_progress',
  'result_submitted',
  'paused',
] as const;

export const NON_TERMINAL_ONE_VS_ONE_STATUSES = [
  'waiting',
  'matched',
  'room_submitted',
  'ready',
  'in_progress',
  'result_submitted',
  'paused',
  'disputed',
] as const;

export const TERMINAL_ONE_VS_ONE_STATUSES = [
  'completed',
  'cancelled',
  'expired',
  'void',
] as const;

export interface AdminOneVsOneOverview {
  totalMatches: number;
  waitingMatches: number;
  activeMatches: number;
  completedMatches: number;
  disputedMatches: number;
  cancelledMatches: number;
  activeCardsCount: number;
}

export interface AdminOneVsOneControlData {
  overview: AdminOneVsOneOverview;
  matches: OneVsOneMatchDetail[];
  openDisputes: (OneVsOneDispute & { match?: OneVsOneMatchDetail })[];
  matchesLoadError: string | null;
  disputesLoadError: string | null;
  diagnosticWarning: string | null;
}

/**
 * Pure helper: derives unified Active Room / Arena overview counters directly from
 * valid retrievable match rows + exact aggregate totals so counters never count orphaned
 * rooms or drift from the fixture list.
 */
export function buildUnifiedAdminOverview(params: {
  nonTerminalMatches: OneVsOneMatchDetail[];
  totalMatchesCount: number;
  completedMatchesCount: number;
  cancelledMatchesCount: number;
  activeCardsCount: number;
}): AdminOneVsOneOverview {
  const activeSet = new Set<string>(ACTIVE_ONE_VS_ONE_ROOM_STATUSES);
  const validNonTerminal = params.nonTerminalMatches.filter((m) => Boolean(m && m.id));
  // Do not count a room unless it has an associated valid match record with at least 1 player
  const validActiveRooms = validNonTerminal.filter(
    (m) => activeSet.has(m.status) && Array.isArray(m.players) && m.players.length > 0
  );
  const waitingCount = validNonTerminal.filter((m) => m.status === 'waiting').length;
  const disputedCount = validNonTerminal.filter((m) => m.status === 'disputed').length;

  return {
    totalMatches: Math.max(params.totalMatchesCount, validNonTerminal.length),
    waitingMatches: waitingCount,
    activeMatches: validActiveRooms.length,
    completedMatches: params.completedMatchesCount,
    disputedMatches: disputedCount,
    cancelledMatches: params.cancelledMatchesCount,
    activeCardsCount: params.activeCardsCount,
  };
}

/**
 * Admin: Retrieves overview metrics for the 1 VS 1 Arena management dashboard.
 */
export async function getAdminArenaOverview(supabase: AnySupabaseClient): Promise<AdminOneVsOneOverview> {
  try {
    const [
      { count: totalMatches },
      { count: waitingMatches },
      { count: activeMatches },
      { count: completedMatches },
      { count: disputedMatches },
      { count: cancelledMatches },
      { count: activeCardsCount },
    ] = await Promise.all([
      supabase.from('one_vs_one_matches').select('*', { count: 'exact', head: true }),
      supabase.from('one_vs_one_matches').select('*', { count: 'exact', head: true }).eq('status', 'waiting'),
      supabase.from('one_vs_one_matches').select('*', { count: 'exact', head: true }).in('status', [...ACTIVE_ONE_VS_ONE_ROOM_STATUSES]),
      supabase.from('one_vs_one_matches').select('*', { count: 'exact', head: true }).eq('status', 'completed'),
      supabase.from('one_vs_one_matches').select('*', { count: 'exact', head: true }).eq('status', 'disputed'),
      supabase.from('one_vs_one_matches').select('*', { count: 'exact', head: true }).in('status', ['cancelled', 'expired', 'void']),
      supabase.from('one_vs_one_cards').select('*', { count: 'exact', head: true }).eq('status', 'active'),
    ]);

    return {
      totalMatches: totalMatches || 0,
      waitingMatches: waitingMatches || 0,
      activeMatches: activeMatches || 0,
      completedMatches: completedMatches || 0,
      disputedMatches: disputedMatches || 0,
      cancelledMatches: cancelledMatches || 0,
      activeCardsCount: activeCardsCount || 0,
    };
  } catch (err) {
    console.error('[getAdminArenaOverview] Error:', err);
    return {
      totalMatches: 0,
      waitingMatches: 0,
      activeMatches: 0,
      completedMatches: 0,
      disputedMatches: 0,
      cancelledMatches: 0,
      activeCardsCount: 0,
    };
  }
}

/**
 * Unified server-side Admin 1v1 Control Center loader.
 * - Loads ALL non-terminal matches (no arbitrary 50-row cutoff hiding active/disputed rooms)
 *   plus the latest 100 terminal fixtures.
 * - Avoids invalid PostgREST joins between one_vs_one_match_players and public.profiles
 *   (one_vs_one_match_players references auth.users, not public.profiles).
 * - Computes overview counters directly from the same retrieved match records.
 */
export async function getAdminOneVsOneControlData(
  adminClient: AnySupabaseClient,
  options?: { terminalLimit?: number }
): Promise<AdminOneVsOneControlData> {
  const signProofUrl = async (rawPath?: string | null): Promise<string | null> => {
    if (!rawPath) return null;
    if (rawPath.startsWith('http')) return rawPath;
    try {
      const { data } = await adminClient.storage.from('payment-proofs').createSignedUrl(rawPath, 7200);
      return data?.signedUrl || null;
    } catch {
      return null;
    }
  };

  const terminalLimit = options?.terminalLimit ?? 100;

  const [
    nonTerminalRes,
    terminalRes,
    disputesRes,
    totalCountRes,
    completedCountRes,
    cancelledCountRes,
    activeCardsCountRes,
    rawActiveCountRes,
  ] = await Promise.all([
    adminClient
      .from('one_vs_one_matches')
      .select(`
        *,
        card:one_vs_one_cards(*),
        players:one_vs_one_match_players(*),
        results:one_vs_one_results(*)
      `)
      .in('status', [...NON_TERMINAL_ONE_VS_ONE_STATUSES])
      .order('created_at', { ascending: false }),
    adminClient
      .from('one_vs_one_matches')
      .select(`
        *,
        card:one_vs_one_cards(*),
        players:one_vs_one_match_players(*),
        results:one_vs_one_results(*)
      `)
      .in('status', [...TERMINAL_ONE_VS_ONE_STATUSES])
      .order('created_at', { ascending: false })
      .limit(terminalLimit),
    adminClient
      .from('one_vs_one_disputes')
      .select(`
        *,
        match:one_vs_one_matches(
          *,
          card:one_vs_one_cards(*),
          players:one_vs_one_match_players(*),
          results:one_vs_one_results(*)
        )
      `)
      .in('status', ['open', 'under_review'])
      .order('created_at', { ascending: false }),
    adminClient.from('one_vs_one_matches').select('*', { count: 'exact', head: true }),
    adminClient.from('one_vs_one_matches').select('*', { count: 'exact', head: true }).eq('status', 'completed'),
    adminClient
      .from('one_vs_one_matches')
      .select('*', { count: 'exact', head: true })
      .in('status', ['cancelled', 'expired', 'void']),
    adminClient.from('one_vs_one_cards').select('*', { count: 'exact', head: true }).eq('status', 'active'),
    adminClient
      .from('one_vs_one_matches')
      .select('*', { count: 'exact', head: true })
      .in('status', [...ACTIVE_ONE_VS_ONE_ROOM_STATUSES]),
  ]);

  const matchesLoadError =
    nonTerminalRes.error?.message || terminalRes.error?.message || null;
  const disputesLoadError = disputesRes.error?.message || null;

  if (matchesLoadError) {
    console.error('[getAdminOneVsOneControlData] Match query error:', matchesLoadError);
  }
  if (disputesLoadError) {
    console.error('[getAdminOneVsOneControlData] Dispute query error:', disputesLoadError);
  }

  const rawMatchMap = new Map<string, any>();
  for (const row of [...(nonTerminalRes.data || []), ...(terminalRes.data || [])]) {
    if (row?.id && !rawMatchMap.has(row.id)) {
      rawMatchMap.set(row.id, row);
    }
  }

  const allRawMatches = Array.from(rawMatchMap.values());
  const allMatchIds = allRawMatches.map((m) => m.id);

  const userIds = new Set<string>();
  for (const m of allRawMatches) {
    if (m.created_by) userIds.add(m.created_by);
    for (const p of m.players || []) {
      if (p?.user_id) userIds.add(p.user_id);
    }
  }
  for (const d of disputesRes.data || []) {
    if (d?.submitted_by) userIds.add(d.submitted_by);
    for (const p of d?.match?.players || []) {
      if (p?.user_id) userIds.add(p.user_id);
    }
  }

  const [profilesRes, allDisputesRes, allSettlementsRes, latestEventsRes] = await Promise.all([
    userIds.size > 0
      ? adminClient
          .from('profiles')
          .select('id, display_name, efootball_id, avatar_url')
          .in('id', Array.from(userIds))
      : Promise.resolve({ data: [] as any[], error: null }),
    allMatchIds.length > 0
      ? adminClient
          .from('one_vs_one_disputes')
          .select('*')
          .in('match_id', allMatchIds)
          .order('created_at', { ascending: false })
      : Promise.resolve({ data: [] as any[], error: null }),
    allMatchIds.length > 0
      ? adminClient
          .from('one_vs_one_settlements')
          .select('*')
          .in('match_id', allMatchIds)
      : Promise.resolve({ data: [] as any[], error: null }),
    allMatchIds.length > 0
      ? adminClient
          .from('one_vs_one_events')
          .select('match_id, event_type, created_at')
          .in('match_id', allMatchIds)
          .order('created_at', { ascending: false })
          .limit(Math.max(200, allMatchIds.length * 4))
      : Promise.resolve({ data: [] as any[], error: null }),
  ]);

  const profileMap = new Map<string, any>((profilesRes.data || []).map((p: any) => [p.id, p]));
  const disputeByMatch = new Map<string, any>();
  for (const d of allDisputesRes.data || []) {
    if (d?.match_id && !disputeByMatch.has(d.match_id)) {
      disputeByMatch.set(d.match_id, d);
    }
  }
  const settlementByMatch = new Map<string, any>();
  for (const s of allSettlementsRes.data || []) {
    if (s?.match_id) {
      settlementByMatch.set(s.match_id, s);
    }
  }
  const latestEventByMatch = new Map<string, { event_type: string; created_at: string }>();
  for (const ev of latestEventsRes.data || []) {
    if (ev?.match_id && !latestEventByMatch.has(ev.match_id)) {
      latestEventByMatch.set(ev.match_id, {
        event_type: ev.event_type,
        created_at: ev.created_at,
      });
    }
  }

  const enrichMatch = async (m: any): Promise<OneVsOneMatchDetail> => {
    const rawRes = m.results ? (Array.isArray(m.results) ? m.results[0] : m.results) : null;
    const rawDispute = disputeByMatch.get(m.id) || null;
    const rawSettlement = settlementByMatch.get(m.id) || null;
    const latestEvent = latestEventByMatch.get(m.id) || null;

    let result: OneVsOneResult | null = null;
    if (rawRes) {
      const [p1Signed, p2Signed] = await Promise.all([
        signProofUrl(rawRes.screenshot_url),
        signProofUrl(rawRes.opponent_screenshot_url),
      ]);
      result = {
        ...rawRes,
        screenshot_signed_url: p1Signed,
        opponent_screenshot_signed_url: p2Signed,
      };
    }

    let dispute: OneVsOneDispute | null = null;
    if (rawDispute) {
      dispute = {
        ...rawDispute,
        evidence_signed_url: await signProofUrl(rawDispute.evidence_url),
      };
    }

    const players: OneVsOnePlayerInfo[] = (m.players || [])
      .slice()
      .sort((a: any, b: any) => (a.player_position || 99) - (b.player_position || 99))
      .map((p: any) => ({
        ...p,
        profile: profileMap.get(p.user_id) || null,
      }));

    return {
      ...m,
      card: m.card
        ? {
            ...m.card,
            entry_amount: Number(m.card.entry_amount),
            advertised_payout: Number(m.card.advertised_payout),
          }
        : null,
      players,
      result,
      dispute,
      settlement: rawSettlement
        ? {
            ...rawSettlement,
            amount_paise: Number(rawSettlement.amount_paise),
            amount_inr: Number(rawSettlement.amount_inr),
          }
        : null,
      last_activity_at: latestEvent?.created_at || m.last_admin_action_at || m.updated_at || m.created_at,
      last_event_type: latestEvent?.event_type || null,
    };
  };

  const priorityRank = (status: string): number => {
    switch (status) {
      case 'in_progress':
      case 'ready':
      case 'room_submitted':
      case 'result_submitted':
      case 'matched':
      case 'paused':
        return 0;
      case 'disputed':
        return 1;
      case 'waiting':
        return 2;
      default:
        return 3;
    }
  };

  const matches = (await Promise.all(allRawMatches.map(enrichMatch))).sort((a, b) => {
    const rankDiff = priorityRank(a.status) - priorityRank(b.status);
    if (rankDiff !== 0) return rankDiff;
    return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
  });

  const nonTerminalSet = new Set<string>(NON_TERMINAL_ONE_VS_ONE_STATUSES);
  const nonTerminalMatches = matches.filter((m) => nonTerminalSet.has(m.status));

  const overview = buildUnifiedAdminOverview({
    nonTerminalMatches,
    totalMatchesCount: totalCountRes.count || matches.length,
    completedMatchesCount: completedCountRes.count || 0,
    cancelledMatchesCount: cancelledCountRes.count || 0,
    activeCardsCount: activeCardsCountRes.count || 0,
  });

  const rawActiveDbCount = rawActiveCountRes.count || 0;
  let diagnosticWarning: string | null = null;
  if (matchesLoadError) {
    diagnosticWarning = `Failed to load 1v1 fixture details from database: ${matchesLoadError}`;
  } else if (rawActiveDbCount > 0 && overview.activeMatches < rawActiveDbCount) {
    diagnosticWarning = `Database reports ${rawActiveDbCount} active room record(s), but only ${overview.activeMatches} have associated player/fixture records. Check orphaned match records in Admin Diagnostics.`;
  }

  const openDisputes = await Promise.all(
    (disputesRes.data || []).map(async (d: any) => {
      const enrichedMatch = d.match ? await enrichMatch(d.match) : undefined;
      return {
        ...d,
        evidence_signed_url: await signProofUrl(d.evidence_url),
        match: enrichedMatch,
      };
    })
  );

  return {
    overview,
    matches,
    openDisputes,
    matchesLoadError,
    disputesLoadError,
    diagnosticWarning,
  };
}

export interface UnpaidOneVsOneMatchAuditItem {
  matchId: string;
  matchCode: string;
  matchMode: string;
  completedAt: string | null;
  createdAt: string;
  cardName: string;
  expectedPrizeInr: number;
  scoreP1: number | null;
  scoreP2: number | null;
  winnerId: string | null;
  winnerName: string | null;
  settlementStatus: string | null;
  settlementRef: string | null;
  prizeTxCount: number;
  entryTxCount: number;
  openDisputesCount: number;
  classification:
    | 'eligible_missing_payout'
    | 'eligible_missing_draw_settlement'
    | 'manual_review_no_result'
    | 'disputed_or_ineligible';
  classificationReason: string;
}

/**
 * Read-only audit: finds completed real-mode 1v1 matches whose settlement record or
 * ONE_VS_ONE_PRIZE ledger transaction is missing/incomplete. Never mutates balances.
 */
export async function getUnpaidCompletedOneVsOneReconciliationReport(
  adminClient: AnySupabaseClient
): Promise<UnpaidOneVsOneMatchAuditItem[]> {
  const { data: completedMatches, error } = await adminClient
    .from('one_vs_one_matches')
    .select(`
      id,
      match_code,
      status,
      match_mode,
      card_id,
      created_at,
      completed_at,
      card:one_vs_one_cards(id, name, advertised_payout),
      players:one_vs_one_match_players(id, user_id, player_position),
      results:one_vs_one_results(id, status, player_one_score, player_two_score, claimed_winner_id)
    `)
    .eq('status', 'completed')
    .eq('match_mode', 'real')
    .order('created_at', { ascending: false })
    .limit(200);

  if (error || !completedMatches || completedMatches.length === 0) {
    return [];
  }

  const matchIds = completedMatches.map((m: any) => m.id);
  const userIds = new Set<string>();
  for (const m of completedMatches) {
    for (const p of m.players || []) {
      if (p?.user_id) userIds.add(p.user_id);
    }
  }

  const [settlementsRes, txRes, disputesRes, profilesRes] = await Promise.all([
    adminClient.from('one_vs_one_settlements').select('*').in('match_id', matchIds),
    adminClient
      .from('wallet_transactions')
      .select('id, reference_id, transaction_type, status, amount_inr, user_id, metadata')
      .eq('reference_type', 'one_vs_one_match')
      .in('reference_id', matchIds)
      .eq('status', 'completed'),
    adminClient
      .from('one_vs_one_disputes')
      .select('match_id, status')
      .in('match_id', matchIds)
      .in('status', ['open', 'under_review']),
    userIds.size > 0
      ? adminClient.from('profiles').select('id, display_name').in('id', Array.from(userIds))
      : Promise.resolve({ data: [] as any[] }),
  ]);

  const settlementByMatch = new Map<string, any>(
    (settlementsRes.data || []).map((s: any) => [s.match_id, s])
  );
  const profileMap = new Map<string, string>(
    (profilesRes.data || []).map((p: any) => [p.id, p.display_name || p.id])
  );
  const disputesCountByMatch = new Map<string, number>();
  for (const d of disputesRes.data || []) {
    disputesCountByMatch.set(d.match_id, (disputesCountByMatch.get(d.match_id) || 0) + 1);
  }

  const txsByMatch = new Map<string, any[]>();
  for (const tx of txRes.data || []) {
    const arr = txsByMatch.get(tx.reference_id) || [];
    arr.push(tx);
    txsByMatch.set(tx.reference_id, arr);
  }

  const report: UnpaidOneVsOneMatchAuditItem[] = [];

  for (const m of completedMatches) {
    const settlement = settlementByMatch.get(m.id) || null;
    const txs = txsByMatch.get(m.id) || [];
    const reversedIds = new Set(
      txs
        .filter((t) => t.transaction_type === 'ADMIN_DEBIT' && t.metadata?.reversed_tx_id)
        .map((t) => String(t.metadata.reversed_tx_id))
    );
    const activePrizeTxs = txs.filter(
      (t) => t.transaction_type === 'ONE_VS_ONE_PRIZE' && !reversedIds.has(String(t.id))
    );
    const entryTxs = txs.filter((t) => t.transaction_type === 'ONE_VS_ONE_ENTRY_FEE');
    const refundTxs = txs.filter((t) => t.transaction_type === 'ONE_VS_ONE_ENTRY_REFUND');
    const openDisputesCount = disputesCountByMatch.get(m.id) || 0;

    const rawRes = m.results ? (Array.isArray(m.results) ? m.results[0] : m.results) : null;
    const isDraw =
      rawRes &&
      rawRes.player_one_score === rawRes.player_two_score &&
      !rawRes.claimed_winner_id;

    // Skip matches that already have a completed settlement matching their prize/refund state
    const settledCleanly =
      settlement?.status === 'completed' &&
      (isDraw ? refundTxs.length >= 1 : activePrizeTxs.length >= 1);

    if (settledCleanly) continue;

    const expectedPrizeInr = isDraw ? 0 : Number(m.card?.advertised_payout || 0);
    const p1 = (m.players || []).find((p: any) => p.player_position === 1);
    const p2 = (m.players || []).find((p: any) => p.player_position === 2);

    let classification: UnpaidOneVsOneMatchAuditItem['classification'] = 'manual_review_no_result';
    let classificationReason = 'Completed match lacks a verified/confirmed score record.';

    if (openDisputesCount > 0) {
      classification = 'disputed_or_ineligible';
      classificationReason = 'Open dispute exists; resolve dispute first.';
    } else if (!rawRes || !['confirmed', 'verified'].includes(rawRes.status)) {
      classification = 'manual_review_no_result';
      classificationReason = 'Missing confirmed/verified result record; ineligible for automatic credit.';
    } else if (!p1 || !p2) {
      classification = 'manual_review_no_result';
      classificationReason = 'Missing paired participants.';
    } else if (isDraw) {
      classification = 'eligible_missing_draw_settlement';
      classificationReason = 'Draw result completed without completed draw settlement / entry refund.';
    } else {
      const scoreWinner =
        rawRes.player_one_score > rawRes.player_two_score
          ? p1.user_id
          : rawRes.player_two_score > rawRes.player_one_score
          ? p2.user_id
          : null;
      if (scoreWinner && rawRes.claimed_winner_id === scoreWinner) {
        classification = 'eligible_missing_payout';
        classificationReason =
          activePrizeTxs.length === 0
            ? `Verified winner payout (₹${expectedPrizeInr}) not credited.`
            : 'Prize transaction exists but settlement row is missing/incomplete.';
      } else {
        classification = 'manual_review_no_result';
        classificationReason = 'Recorded winner does not align with match scores; requires manual review.';
      }
    }

    report.push({
      matchId: m.id,
      matchCode: m.match_code,
      matchMode: m.match_mode,
      completedAt: m.completed_at,
      createdAt: m.created_at,
      cardName: m.card?.name || 'Standard',
      expectedPrizeInr,
      scoreP1: rawRes?.player_one_score ?? null,
      scoreP2: rawRes?.player_two_score ?? null,
      winnerId: rawRes?.claimed_winner_id ?? null,
      winnerName: rawRes?.claimed_winner_id
        ? profileMap.get(rawRes.claimed_winner_id) || rawRes.claimed_winner_id
        : isDraw
        ? 'Draw'
        : null,
      settlementStatus: settlement?.status ?? null,
      settlementRef: settlement?.settlement_ref ?? null,
      prizeTxCount: activePrizeTxs.length,
      entryTxCount: entryTxs.length,
      openDisputesCount,
      classification,
      classificationReason,
    });
  }

  return report;
}

/**
 * Admin: Retrieves all cards with management details.
 */
export async function getAllOneVsOneCardsForAdmin(
  supabase: AnySupabaseClient
): Promise<ServiceResult<OneVsOneCard[]>> {
  try {
    const { data, error } = await supabase
      .from('one_vs_one_cards')
      .select('*')
      .order('display_order', { ascending: true });

    if (error) {
      return { data: [], error: error.message };
    }

    const formatted: OneVsOneCard[] = (data || []).map((c: any) => ({
      id: c.id,
      name: c.name,
      entry_amount: Number(c.entry_amount),
      advertised_payout: Number(c.advertised_payout),
      status: c.status,
      display_order: c.display_order,
      max_concurrent_matches: c.max_concurrent_matches,
      max_daily_matches: c.max_daily_matches,
      availability_start: c.availability_start,
      availability_end: c.availability_end,
      created_at: c.created_at,
      updated_at: c.updated_at,
    }));

    return { data: formatted, error: null };
  } catch (err: any) {
    return { data: [], error: err.message };
  }
}

/**
 * Fetches settlement details for a given match.
 */
export async function getOneVsOneSettlementByMatchId(
  supabase: AnySupabaseClient,
  matchId: string
): Promise<OneVsOneSettlement | null> {
  try {
    const { data, error } = await supabase
      .from('one_vs_one_settlements')
      .select(`
        *,
        card:one_vs_one_cards(name, advertised_payout),
        match:one_vs_one_matches(match_code, status, completed_at)
      `)
      .eq('match_id', matchId)
      .maybeSingle();

    if (error || !data) return null;

    return {
      id: data.id,
      settlement_ref: data.settlement_ref,
      match_id: data.match_id,
      winner_id: data.winner_id,
      card_id: data.card_id,
      amount_paise: Number(data.amount_paise),
      amount_inr: Number(data.amount_inr),
      currency: data.currency,
      mode: data.mode,
      status: data.status,
      wallet_transaction_id: data.wallet_transaction_id,
      idempotency_key: data.idempotency_key,
      failure_reason: data.failure_reason,
      retry_count: data.retry_count,
      settled_at: data.settled_at,
      metadata: data.metadata || {},
      created_at: data.created_at,
      updated_at: data.updated_at,
    };
  } catch {
    return null;
  }
}

/**
 * Admin: Fetches settlements with filtering and pagination.
 */
export async function getAllOneVsOneSettlementsForAdmin(
  supabase: AnySupabaseClient,
  options?: { status?: string; limit?: number }
): Promise<ServiceResult<OneVsOneSettlement[]>> {
  try {
    let query = supabase
      .from('one_vs_one_settlements')
      .select(`
        *,
        card:one_vs_one_cards(id, name, advertised_payout),
        match:one_vs_one_matches(id, match_code, status, completed_at)
      `)
      .order('created_at', { ascending: false })
      .limit(options?.limit || 100);

    if (options?.status && options.status !== 'all') {
      query = query.eq('status', options.status);
    }

    const { data, error } = await query;
    if (error) {
      return { data: [], error: error.message };
    }

    const winnerIds = (data || []).map((s: any) => s.winner_id).filter(Boolean);
    let profileMap = new Map();
    if (winnerIds.length > 0) {
      const { data: profiles } = await supabase
        .from('profiles')
        .select('id, display_name, efootball_id, avatar_url')
        .in('id', winnerIds);
      profileMap = new Map((profiles || []).map((p: any) => [p.id, p]));
    }

    const formatted: OneVsOneSettlement[] = (data || []).map((s: any) => ({
      id: s.id,
      settlement_ref: s.settlement_ref,
      match_id: s.match_id,
      winner_id: s.winner_id,
      card_id: s.card_id,
      amount_paise: Number(s.amount_paise),
      amount_inr: Number(s.amount_inr),
      currency: s.currency,
      mode: s.mode,
      status: s.status,
      wallet_transaction_id: s.wallet_transaction_id,
      idempotency_key: s.idempotency_key,
      failure_reason: s.failure_reason,
      retry_count: s.retry_count,
      settled_at: s.settled_at,
      metadata: s.metadata || {},
      created_at: s.created_at,
      updated_at: s.updated_at,
      winner_profile: s.winner_id ? profileMap.get(s.winner_id) || null : null,
      match: s.match || null,
    }));

    return { data: formatted, error: null };
  } catch (err: any) {
    return { data: [], error: err.message || 'Failed to fetch settlements' };
  }
}

/**
 * Fetches 1v1 Wallet Credit Recovery Tickets.
 */
export async function getOneVsOneCreditRecoveryTickets(
  supabase: AnySupabaseClient,
  userId?: string
): Promise<ServiceResult<any[]>> {
  try {
    let query = supabase
      .from('support_tickets')
      .select(`
        *,
        match:one_vs_one_matches!support_tickets_one_vs_one_match_id_fkey(id, match_code, status)
      `)
      .eq('category', 'wallet_credit')
      .order('created_at', { ascending: false });

    if (userId) {
      query = query.eq('user_id', userId);
    }

    const { data, error } = await query;
    if (error) {
      return { data: [], error: error.message };
    }

    const tickets = data || [];
    if (tickets.length > 0) {
      let storageClient = supabase;
      try {
        const { createAdminClient } = await import('@/lib/supabase/admin');
        storageClient = createAdminClient();
      } catch {
        storageClient = supabase;
      }

      await Promise.all(
        tickets.map(async (t: any) => {
          if (!t.evidence_url || t.evidence_url.startsWith('http')) return;
          try {
            const { data: sData } = await storageClient.storage
              .from('payment-proofs')
              .createSignedUrl(t.evidence_url, 7200);
            if (sData?.signedUrl) {
              t.evidence_signed_url = sData.signedUrl;
            }
          } catch {}
        })
      );
    }

    return { data: tickets, error: null };
  } catch (err: any) {
    return { data: [], error: err.message || 'Failed to fetch credit tickets' };
  }
}

/**
 * Fetches currently available waiting matches created by other players so players can browse and join.
 */
export async function getAvailableWaitingMatches(
  supabase: AnySupabaseClient,
  currentUserId?: string
): Promise<ServiceResult<AvailableWaitingMatch[]>> {
  try {
    let queryClient = supabase;
    try {
      const { createAdminClient } = await import('@/lib/supabase/admin');
      queryClient = createAdminClient();
    } catch {
      queryClient = supabase;
    }

    const nowIso = new Date().toISOString();
    let query = queryClient
      .from('one_vs_one_matches')
      .select(`
        id,
        match_code,
        card_id,
        created_by,
        created_at,
        expires_at,
        card:one_vs_one_cards(*)
      `)
      .eq('status', 'waiting')
      .gt('expires_at', nowIso)
      .order('created_at', { ascending: false })
      .limit(20);

    if (currentUserId) {
      query = query.neq('created_by', currentUserId);
    }

    const { data: matches, error } = await query;
    if (error) {
      console.error('[getAvailableWaitingMatches] Error:', error);
      return { data: [], error: error.message };
    }

    if (!matches || matches.length === 0) {
      return { data: [], error: null };
    }

    // Fetch creator profiles
    const creatorIds = Array.from(new Set(matches.map((m: any) => m.created_by).filter(Boolean)));
    const { data: profiles } = await queryClient
      .from('profiles')
      .select('id, display_name, avatar_url, efootball_id')
      .in('id', creatorIds);

    const profileMap = new Map<string, any>((profiles || []).map((p: any) => [p.id, p]));

    const formatted: AvailableWaitingMatch[] = matches.map((m: any) => {
      const p = profileMap.get(m.created_by);
      return {
        id: m.id,
        match_code: m.match_code,
        card_id: m.card_id,
        created_by: m.created_by,
        created_at: m.created_at,
        expires_at: m.expires_at,
        card: m.card
          ? {
              id: m.card.id,
              name: m.card.name,
              entry_amount: Number(m.card.entry_amount),
              advertised_payout: Number(m.card.advertised_payout),
              status: m.card.status,
              display_order: m.card.display_order,
              max_concurrent_matches: m.card.max_concurrent_matches,
              max_daily_matches: m.card.max_daily_matches,
              availability_start: m.card.availability_start,
              availability_end: m.card.availability_end,
              created_at: m.card.created_at,
              updated_at: m.card.updated_at,
            }
          : null,
        creator_profile: p
          ? {
              display_name: p.display_name,
              avatar_url: p.avatar_url,
              efootball_id: p.efootball_id,
            }
          : null,
      };
    });

    return { data: formatted, error: null };
  } catch (err: any) {
    return { data: [], error: err.message || 'Failed to fetch waiting matches' };
  }
}
