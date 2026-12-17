import type { Profile, Tournament, Participant, Match, RegistrationStatus } from '@/types/database';
import { normalizeEfootballId, isValidEfootballId } from '@/lib/validations/efootball';
import {
  ACTIVE_TOURNAMENT_MATCH_STATUSES,
  COMPLETED_TOURNAMENT_MATCH_STATUSES,
  isCompletedMatchStatus,
  isLiveMatchStatus,
} from '@/lib/matchClassification';

export {
  ACTIVE_TOURNAMENT_MATCH_STATUSES,
  COMPLETED_TOURNAMENT_MATCH_STATUSES,
  isCompletedMatchStatus,
  isLiveMatchStatus,
};

export interface ServiceResult<T> {
  data: T;
  error: string | null;
}

export interface PlayerOverviewStats {
  registeredTournamentsCount: number;
  activeTournamentsCount: number;
  upcomingMatchesCount: number;
  liveMatchesCount: number;
  matchesPlayedCount: number;
  matchesWonCount: number;
  matchesDrawnCount: number;
  matchesLostCount: number;
  winRate: number;
}

export interface PlayerTournamentItem {
  participantId: string;
  tournamentId: string;
  tournamentName: string;
  description: string | null;
  bannerImage: string | null;
  format: string;
  status: string;
  startDate: string | null;
  endDate: string | null;
  participantStatus: string;
  seedNumber: number | null;
  registeredAt: string;
  maxParticipants: number;
  groupName?: string | null;
  matchesPlayed?: number;
  matchesWon?: number;
}

export interface PlayerMatchItem {
  id: string;
  tournamentId: string;
  tournamentName: string;
  roundName: string;
  roundNumber: number;
  matchday?: number | null;
  matchPosition: number | null;
  scheduledTime: string | null;
  actualStartTime?: string | null;
  completionDeadline?: string | null;
  submissionDeadline?: string | null;
  checkinDeadline?: string | null;
  gracePeriodMinutes?: number;
  userParticipantId?: string | null;
  opponentParticipantId?: string | null;
  userStartedAt?: string | null;
  opponentStartedAt?: string | null;
  walkoverRequestedBy?: string | null;
  walkoverRequestedAt?: string | null;
  forfeitReason?: string | null;
  status: string;
  isLive: boolean;
  userSide: 'home' | 'away'; // 'home' = participant_a, 'away' = participant_b
  userScore: number;
  opponentScore: number;
  userPenalties: number | null;
  opponentPenalties: number | null;
  opponentUsername: string;
  opponentDisplayName: string | null;
  opponentWhatsappNumber: string | null;
  opponentWhatsappVerified: boolean;
  result: 'win' | 'loss' | 'draw' | null;
  decidedBy: string | null;
  liveRoomName: string | null;
  userSubmission?: {
    myScore: number;
    opponentScore: number;
    screenshotUrl?: string | null;
    createdAt: string;
  } | null;
  opponentSubmission?: {
    myScore: number;
    opponentScore: number;
    screenshotUrl?: string | null;
    createdAt: string;
  } | null;
  createdAt: string;
  updatedAt?: string | null;
  opponentEfootballId?: string | null;
  opponentAvatarUrl?: string | null;
  tournamentFormat?: string | null;
  prizePoolInr?: number | null;
  rewardInr?: number | null;
}

type AnySupabaseClient = any;

interface CacheEntry<T> {
  data: T;
  timestamp: number;
}

// In-memory server-side TTL caches to achieve instant dashboard tab switching
const profileCache = new Map<string, CacheEntry<Profile | null>>();
const tournamentsCache = new Map<string, CacheEntry<ServiceResult<PlayerTournamentItem[]>>>();
const matchesCache = new Map<string, CacheEntry<ServiceResult<PlayerMatchItem[]>>>();

const PROFILE_CACHE_TTL_MS = 60 * 1000; // 60s
const TOURNAMENTS_CACHE_TTL_MS = 30 * 1000; // 30s
const MATCHES_CACHE_TTL_MS = 20 * 1000; // 20s

export function invalidatePlayerDashboardCache(userId?: string) {
  if (userId) {
    profileCache.delete(userId);
    tournamentsCache.delete(userId);
    // clear matches keys starting with userId
    for (const key of matchesCache.keys()) {
      if (key.startsWith(userId)) matchesCache.delete(key);
    }
  } else {
    profileCache.clear();
    tournamentsCache.clear();
    matchesCache.clear();
  }
}

/**
 * Fetch a player's profile data with resilient in-memory TTL caching
 */
export async function getPlayerProfile(
  supabase: AnySupabaseClient,
  userId: string,
  fallbackUser?: any
): Promise<Profile | null> {
  // Check in-memory cache first
  const cached = profileCache.get(userId);
  if (cached && Date.now() - cached.timestamp < PROFILE_CACHE_TTL_MS) {
    return cached.data;
  }

  try {
    const { data, error } = await supabase
      .from('profiles')
      .select(
        'id, display_name, email, avatar_url, efootball_id, efootball_id_verified, efootball_verification_status, efootball_rejection_reason, whatsapp_number, whatsapp_verified, whatsapp_verification_status, whatsapp_verification_requested_at, whatsapp_verified_at, whatsapp_verified_by, whatsapp_rejection_reason, account_status, suspension_reason, suspended_at, suspended_by, created_at, updated_at'
      )
      .eq('id', userId)
      .maybeSingle();

    if (!error && data) {
      const profileData = data as Profile;
      const isEfFormatValid = isValidEfootballId(profileData.efootball_id);
      const resolved = {
        ...profileData,
        efootball_id_verified: isEfFormatValid || profileData.efootball_id_verified,
        efootball_verification_status: isEfFormatValid ? 'verified' : profileData.efootball_verification_status,
      };
      profileCache.set(userId, { data: resolved, timestamp: Date.now() });
      return resolved;
    }

    if (error) {
      console.warn('Profiles table notice (using auth metadata fallback):', error.message);
    }

    // Graceful fallback to Supabase Auth user_metadata if profiles table is not yet migrated
    if (fallbackUser) {
      const meta = fallbackUser.user_metadata || {};
      const efId = meta.efootball_id || '';
      const isEfFormatValid = isValidEfootballId(efId);
      return {
        id: userId,
        email: fallbackUser.email || null,
        display_name: meta.full_name || meta.name || (fallbackUser.email ? fallbackUser.email.split('@')[0] : 'Competitor'),
        efootball_id: efId,
        efootball_id_verified: isEfFormatValid,
        efootball_verification_status: isEfFormatValid ? 'verified' : 'pending',
        efootball_rejection_reason: null,
        whatsapp_number: meta.whatsapp_number || '',
        whatsapp_verified: meta.whatsapp_verified === true,
        whatsapp_verification_status: meta.whatsapp_verification_status || 'not_submitted',
        whatsapp_verification_requested_at: meta.whatsapp_verification_requested_at || null,
        whatsapp_verified_at: meta.whatsapp_verified_at || null,
        whatsapp_verified_by: meta.whatsapp_verified_by || null,
        whatsapp_rejection_reason: meta.whatsapp_rejection_reason || null,
        account_status: 'active',
        suspension_reason: null,
        suspended_at: null,
        suspended_by: null,
        admin_notes: null,
        verification_revoked_at: null,
        verification_revoked_by: null,
        verification_revocation_reason: null,
        avatar_url: meta.avatar_url || '/avatars/default-avatar.svg',
        avatar_id: meta.avatar_id || null,
        created_at: fallbackUser.created_at || new Date().toISOString(),
        updated_at: fallbackUser.updated_at || new Date().toISOString(),
      };
    }

    return null;
  } catch (err) {
    console.warn('Unexpected error in getPlayerProfile, using fallback if available:', err);
    if (fallbackUser) {
      const meta = fallbackUser.user_metadata || {};
      return {
        id: userId,
        email: fallbackUser.email || null,
        display_name: meta.full_name || meta.name || 'Competitor',
        efootball_id: meta.efootball_id || '',
        efootball_id_verified: false,
        efootball_verification_status: 'pending',
        efootball_rejection_reason: null,
        whatsapp_number: meta.whatsapp_number || '',
        whatsapp_verified: false,
        whatsapp_verification_status: 'not_submitted',
        whatsapp_verification_requested_at: null,
        whatsapp_verified_at: null,
        whatsapp_verified_by: null,
        whatsapp_rejection_reason: null,
        account_status: 'active',
        suspension_reason: null,
        suspended_at: null,
        suspended_by: null,
        admin_notes: null,
        verification_revoked_at: null,
        verification_revoked_by: null,
        verification_revocation_reason: null,
        avatar_url: meta.avatar_url || '/avatars/default-avatar.svg',
        avatar_id: meta.avatar_id || null,
        created_at: fallbackUser.created_at || new Date().toISOString(),
        updated_at: fallbackUser.updated_at || new Date().toISOString(),
      };
    }
    return null;
  }
}

/**
 * Fetch all tournaments in which this player is registered
 * Real Supabase query: Resolves tournaments, group allocations, and match counts.
 */
export async function getPlayerTournaments(
  supabase: AnySupabaseClient,
  userId: string
): Promise<ServiceResult<PlayerTournamentItem[]>> {
  const cached = tournamentsCache.get(userId);
  if (cached && Date.now() - cached.timestamp < TOURNAMENTS_CACHE_TTL_MS) {
    return cached.data;
  }

  try {
    // 1. Fetch user's verified participant records
    const { data: participants, error: pErr } = await supabase
      .from('participants')
      .select('id, tournament_id, username, seed_number, status, created_at')
      .eq('user_id', userId)
      .order('created_at', { ascending: false });

    if (pErr) {
      console.error('Error querying participants for user:', pErr);
      return { data: [], error: 'Failed to load tournament registrations from database.' };
    }

    if (!participants || participants.length === 0) {
      return { data: [], error: null };
    }

    const tournamentIds = participants.map((p: any) => p.tournament_id);
    const participantIds = participants.map((p: any) => p.id);

    // 2. Fetch tournament details in parallel with group participation
    const [tournamentsRes, groupPartsRes] = await Promise.all([
      supabase
        .from('tournaments')
        .select('id, name, description, banner_image, format, status, start_date, end_date, max_participants')
        .in('id', tournamentIds),
      supabase
        .from('group_participants')
        .select('participant_id, group_id, groups(id, name)')
        .in('participant_id', participantIds),
    ]);

    if (tournamentsRes.error || !tournamentsRes.data) {
      console.error('Error querying tournaments:', tournamentsRes.error);
      return { data: [], error: 'Failed to load tournament details.' };
    }

    const tournamentMap = new Map<string, any>();
    tournamentsRes.data.forEach((t: any) => tournamentMap.set(t.id, t));

    // Map group names by participant_id
    const groupMap = new Map<string, string>();
    if (groupPartsRes.data) {
      groupPartsRes.data.forEach((gp: any) => {
        if (gp.groups && gp.groups.name) {
          groupMap.set(gp.participant_id, gp.groups.name);
        }
      });
    }

    // 3. Assemble tournament items
    const items: PlayerTournamentItem[] = participants.map((p: any) => {
      const tourney = tournamentMap.get(p.tournament_id) || {};
      const groupName = groupMap.get(p.id) || null;

      return {
        participantId: p.id,
        tournamentId: p.tournament_id,
        tournamentName: tourney.name || 'Unknown Tournament',
        description: tourney.description || null,
        bannerImage: tourney.banner_image || null,
        format: tourney.format || 'knockout',
        status: tourney.status || 'registration',
        startDate: tourney.start_date || null,
        endDate: tourney.end_date || null,
        participantStatus: p.status,
        seedNumber: p.seed_number,
        registeredAt: p.created_at,
        maxParticipants: tourney.max_participants || 32,
        groupName,
      };
    });

    const result: ServiceResult<PlayerTournamentItem[]> = { data: items, error: null };
    tournamentsCache.set(userId, { data: result, timestamp: Date.now() });
    return result;
  } catch (err: any) {
    console.error('Unexpected error in getPlayerTournaments:', err);
    return { data: [], error: err.message || 'An unexpected error occurred loading your tournaments.' };
  }
}

export interface PlayerMatchesOptions {
  activeLimit?: number;
  completedLimit?: number;
  scope?: 'all' | 'active' | 'history';
  bypassCache?: boolean;
}

/**
 * Fetch matches involving this player across registered tournaments.
 * Supports database-level scoping ('active' | 'history' | 'all'),
 * bounded ordering, data ownership isolation, and opponent privacy guards.
 */
export async function getPlayerMatches(
  supabase: AnySupabaseClient,
  userId: string,
  options?: PlayerMatchesOptions
): Promise<ServiceResult<PlayerMatchItem[]>> {
  const scope = options?.scope || 'all';
  const cacheKey = `${userId}:${scope}:${options?.activeLimit || 'all'}:${options?.completedLimit || 'all'}`;
  if (!options?.bypassCache) {
    const cached = matchesCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < MATCHES_CACHE_TTL_MS) {
      return cached.data;
    }
  }

  try {
    // 1. Get all participant records for this user
    const { data: userParticipants, error: pErr } = await supabase
      .from('participants')
      .select('id, tournament_id')
      .eq('user_id', userId);

    if (pErr) {
      console.error('Error fetching participant IDs for user matches:', pErr);
      return { data: [], error: 'Failed to load player matches from database.' };
    }

    if (!userParticipants || userParticipants.length === 0) {
      return { data: [], error: null };
    }

    const participantIds: string[] = userParticipants.map((p: any) => p.id);
    const userParticipantSet = new Set(participantIds);

    // 2. Fetch matches using database-level status filtering and ordering
    const matchSelectFields = `
      id,
      round_id,
      tournament_id,
      group_id,
      match_position,
      participant_a,
      participant_b,
      scheduled_time,
      actual_start_time,
      completion_deadline,
      submission_deadline,
      checkin_deadline,
      grace_period_minutes,
      player_a_started_at,
      player_b_started_at,
      forfeit_reason,
      walkover_requested_by,
      walkover_requested_at,
      matchday,
      status,
      score_a,
      score_b,
      decided_by,
      penalty_score_a,
      penalty_score_b,
      winner_id,
      live_room_name,
      created_at,
      updated_at,
      tournaments:tournament_id (id, name, format, status, prize_pool_paise),
      rounds:round_id (id, name, round_number),
      part_a:participant_a (id, user_id, username, real_name),
      part_b:participant_b (id, user_id, username, real_name)
    `;

    const orFilter = `participant_a.in.(${participantIds.join(',')}),participant_b.in.(${participantIds.join(',')})`;
    const activeLimit = options?.activeLimit ?? 50;
    const completedLimit = options?.completedLimit ?? 50;

    let rawMatches: any[] = [];

    // Execute scoped database-level filtered queries
    try {
      const baseQuery = supabase.from('matches').select(matchSelectFields).or(orFilter);

      if (typeof baseQuery.in === 'function') {
        const queries: Promise<any>[] = [];

        if (scope === 'all' || scope === 'active') {
          queries.push(
            supabase
              .from('matches')
              .select(matchSelectFields)
              .or(orFilter)
              .in('status', [...ACTIVE_TOURNAMENT_MATCH_STATUSES])
              .order('scheduled_time', { ascending: true, nullsFirst: false })
              .order('created_at', { ascending: false })
              .limit(activeLimit)
          );
        }

        if (scope === 'all' || scope === 'history') {
          queries.push(
            supabase
              .from('matches')
              .select(matchSelectFields)
              .or(orFilter)
              .in('status', [...COMPLETED_TOURNAMENT_MATCH_STATUSES])
              .order('updated_at', { ascending: false, nullsFirst: false })
              .order('created_at', { ascending: false })
              .limit(completedLimit)
          );
        }

        const results = await Promise.all(queries);
        const firstErr = results.find((r) => r?.error)?.error;
        if (firstErr) {
          console.error('Error fetching matches query:', firstErr);
          return { data: [], error: 'Failed to retrieve match records.' };
        }

        const map = new Map<string, any>();
        results.forEach((res) => {
          (res?.data || []).forEach((m: any) => {
            if (m?.id && !map.has(m.id)) {
              map.set(m.id, m);
            }
          });
        });
        rawMatches = Array.from(map.values());
      } else {
        // Fallback for simple mock clients with just .or().limit()
        const fallbackRes = await baseQuery.limit(100);
        if (fallbackRes.error) {
          return { data: [], error: 'Failed to retrieve match records.' };
        }
        rawMatches = fallbackRes.data || [];
      }
    } catch (e: any) {
      console.error('Error in matches query execution:', e);
      return { data: [], error: 'Failed to retrieve match records.' };
    }

    if (scope === 'active') {
      rawMatches = rawMatches.filter((m: any) => !isCompletedMatchStatus(m?.status));
    } else if (scope === 'history') {
      rawMatches = rawMatches.filter((m: any) => isCompletedMatchStatus(m?.status));
    }

    if (!rawMatches || rawMatches.length === 0) {
      return { data: [], error: null };
    }

    // 3. Derive IDs for concurrent secondary lookups
    const roundIds = Array.from(new Set(rawMatches.map((m: any) => m.round_id).filter(Boolean)));
    const tournamentIds = Array.from(new Set(rawMatches.map((m: any) => m.tournament_id).filter(Boolean)));
    const matchIds = rawMatches.map((m: any) => m.id);
    const opponentIds = Array.from(
      new Set(
        rawMatches
          .flatMap((m: any) => [m.participant_a, m.participant_b])
          .filter((id: string | null) => id && !userParticipantSet.has(id))
      )
    );

    interface OpponentDetail {
      username: string;
      displayName: string;
      efootballId: string | null;
      avatarUrl: string | null;
      whatsappNumber: string | null;
      whatsappVerified: boolean;
    }

    const opponentMap = new Map<string, OpponentDetail>();
    const roundMap = new Map<string, { name: string; round_number: number; tournament_id: string }>();
    const tournamentMap = new Map<string, { name: string; format?: string | null; prizePoolPaise?: number | null }>();
    const rewardMap = new Map<string, number>();
    const submissionMap = new Map<string, any[]>();

    // Pre-populate tournament, round, and opponent maps from embedded PostgREST relations
    rawMatches.forEach((m: any) => {
      if (m.tournaments && m.tournaments.name) {
        tournamentMap.set(m.tournament_id, {
          name: m.tournaments.name,
          format: m.tournaments.format || null,
          prizePoolPaise: m.tournaments.prize_pool_paise ?? null,
        });
      }
      if (m.rounds && m.rounds.name) {
        roundMap.set(m.round_id, m.rounds);
      }
    });

    const missingRoundIds = roundIds.filter((id) => !roundMap.has(id));

    const fetchRounds = async () => {
      if (missingRoundIds.length === 0) return;
      try {
        const q = supabase?.from?.('rounds');
        if (q && typeof q.select === 'function') {
          const { data: rounds } = await q
            .select('id, name, round_number, tournament_id')
            .in('id', missingRoundIds);
          if (rounds) {
            rounds.forEach((r: any) => roundMap.set(r.id, r));
          }
        }
      } catch (err) {
        console.warn('Rounds lookup warning in player dashboard:', err);
      }
    };

    const fetchSubmissions = async () => {
      if (matchIds.length === 0) return;
      try {
        const q = (supabase as any)?.from?.('match_submissions');
        if (q && typeof q.select === 'function') {
          const { data: subData } = await q
            .select('match_id, participant_id, my_score, opponent_score, screenshot_url, created_at')
            .in('match_id', matchIds);
          if (subData) {
            subData.forEach((s: any) => {
              const list = submissionMap.get(s.match_id) || [];
              list.push(s);
              submissionMap.set(s.match_id, list);
            });
          }
        }
      } catch (subErr) {
        console.warn('match_submissions fetch warning in player dashboard:', subErr);
      }
    };

    const fetchOpponents = async () => {
      if (opponentIds.length === 0) return;

      let elevatedClient: any = null;
      try {
        const { createAdminClient } = await import('@/lib/supabase/admin');
        elevatedClient = createAdminClient();
      } catch {
        try {
          const { createAdminClient } = await import('@/lib/supabase/server');
          elevatedClient = createAdminClient();
        } catch {
          // Fallback to passed client if service role is unavailable
        }
      }

      const clientToUse = elevatedClient || supabase;

      // Check if opponents are already embedded via participant relations
      const embeddedOpponentMap = new Map<string, any>();
      rawMatches.forEach((m: any) => {
        if (m.participant_a && !userParticipantSet.has(m.participant_a) && m.part_a) {
          embeddedOpponentMap.set(m.participant_a, m.part_a);
        }
        if (m.participant_b && !userParticipantSet.has(m.participant_b) && m.part_b) {
          embeddedOpponentMap.set(m.participant_b, m.part_b);
        }
      });

      const missingOpponentIds = opponentIds.filter((id) => !embeddedOpponentMap.has(id));
      let tableOpponents: any[] = Array.from(embeddedOpponentMap.values());

      if (missingOpponentIds.length > 0) {
        try {
          const { data: missingParts, error: partErr } = await clientToUse
            .from('participants')
            .select('id, user_id, username, real_name, contact_info')
            .in('id', missingOpponentIds);

          if (!partErr && missingParts && missingParts.length > 0) {
            tableOpponents = [...tableOpponents, ...missingParts];
          }
        } catch (partErr) {
          console.warn('Opponents fetch notice in player dashboard:', partErr);
        }
      }

      try {
        if (tableOpponents && tableOpponents.length > 0) {
          const userIds = Array.from(new Set(tableOpponents.map((o: any) => o.user_id).filter(Boolean)));
          const unlinkedNames = Array.from(
            new Set(
              tableOpponents
                .filter((o: any) => !o.user_id)
                .flatMap((o: any) => [o.username, o.real_name])
                .map((n: any) => (typeof n === 'string' ? n.trim() : ''))
                .filter((n: string) => n.length > 0)
            )
          );

          const profileMapById = new Map<string, any>();
          const profileMapByEfootball = new Map<string, any>();
          const profileMapByName = new Map<string, any>();

          // Execute userIds and unlinkedNames lookups concurrently
          const profileLookups: Promise<void>[] = [];

          if (userIds.length > 0) {
            profileLookups.push(
              (async () => {
                try {
                  const q = clientToUse.from('profiles');
                  if (q && typeof q.select === 'function') {
                    const { data: profiles } = await q
                      .select('id, display_name, efootball_id, avatar_url, whatsapp_number, whatsapp_verified, whatsapp_verification_status')
                      .in('id', userIds);
                    if (profiles) {
                      profiles.forEach((p: any) => {
                        if (p.id) profileMapById.set(p.id, p);
                        if (p.efootball_id) profileMapByEfootball.set(p.efootball_id.toLowerCase().trim(), p);
                        if (p.display_name) profileMapByName.set(p.display_name.toLowerCase().trim(), p);
                      });
                    }
                  }
                } catch (err) {
                  console.warn('Profiles query by userIds notice in player dashboard:', err);
                }
              })()
            );
          }

          if (unlinkedNames.length > 0) {
            profileLookups.push(
              (async () => {
                try {
                  const q = clientToUse.from('profiles');
                  if (q && typeof q.select === 'function') {
                    const { data: namedProfiles } = await q
                      .select('id, display_name, efootball_id, avatar_url, whatsapp_number, whatsapp_verified, whatsapp_verification_status')
                      .in('display_name', unlinkedNames);
                    if (namedProfiles) {
                      namedProfiles.forEach((p: any) => {
                        if (p.id && !profileMapById.has(p.id)) profileMapById.set(p.id, p);
                        if (p.efootball_id) profileMapByEfootball.set(p.efootball_id.toLowerCase().trim(), p);
                        if (p.display_name) profileMapByName.set(p.display_name.toLowerCase().trim(), p);
                      });
                    }
                  }
                } catch (err) {
                  console.warn('Named profiles query notice in player dashboard:', err);
                }
              })()
            );
          }

          if (profileLookups.length > 0) {
            await Promise.all(profileLookups);
          }

          const extractValidPhoneNumber = (val: string | null | undefined): string | null => {
            if (!val) return null;
            const trimmed = val.trim();
            if (trimmed.includes('@')) return null; // Email, not phone
            const digits = trimmed.replace(/[^0-9]/g, '');
            if (digits.length >= 7 && digits.length <= 15) {
              return trimmed;
            }
            return null;
          };

          tableOpponents.forEach((o: any) => {
            const rawUsername = o.username ? o.username.toLowerCase().trim() : '';
            const rawRealName = o.real_name ? o.real_name.toLowerCase().trim() : '';

            const prof =
              (o.user_id ? profileMapById.get(o.user_id) : null) ||
              (rawUsername ? profileMapByEfootball.get(rawUsername) : null) ||
              (rawUsername ? profileMapByName.get(rawUsername) : null) ||
              (rawRealName ? profileMapByName.get(rawRealName) : null) ||
              null;

            const fallbackDisplayName = o.real_name || o.username || 'Opponent';
            const displayName = prof?.display_name || fallbackDisplayName;

            const profWa = extractValidPhoneNumber(prof?.whatsapp_number);
            const partWa = extractValidPhoneNumber(o.contact_info);
            const whatsappNumber = profWa || partWa || null;

            const whatsappVerified = Boolean(
              prof?.whatsapp_verified === true ||
              prof?.whatsapp_verification_status === 'verified' ||
              (whatsappNumber && prof?.whatsapp_verification_status !== 'rejected') ||
              (partWa && !prof)
            );

            opponentMap.set(o.id, {
              username: o.username || 'Opponent',
              displayName,
              efootballId: prof?.efootball_id || null,
              avatarUrl: prof?.avatar_url || null,
              whatsappNumber,
              whatsappVerified,
            });
          });
        } else {
          // Graceful fallback to public view
          const { data: safeOpponents } = await supabase
            .from('tournament_participants_public')
            .select('id, username')
            .in('id', opponentIds);

          (safeOpponents || []).forEach((o: any) => {
            opponentMap.set(o.id, {
              username: o.username || 'Opponent',
              displayName: o.username || 'Opponent',
              efootballId: null,
              avatarUrl: null,
              whatsappNumber: null,
              whatsappVerified: false,
            });
          });
        }
      } catch {
        const { data: safeOpponents } = await supabase
          .from('tournament_participants_public')
          .select('id, username')
          .in('id', opponentIds);

        (safeOpponents || []).forEach((o: any) => {
          opponentMap.set(o.id, {
            username: o.username || 'Opponent',
            displayName: o.username || 'Opponent',
            efootballId: null,
            avatarUrl: null,
            whatsappNumber: null,
            whatsappVerified: false,
          });
        });
      }
    };

    // Execute rounds, submissions, and opponents concurrently
    await Promise.all([
      fetchRounds(),
      fetchSubmissions(),
      fetchOpponents(),
    ]);

    // Ensure any tournament IDs not yet resolved via embedded joins are fetched
    const allTournamentIds = Array.from(
      new Set([
        ...tournamentIds,
        ...Array.from(roundMap.values()).map((r) => r.tournament_id).filter(Boolean),
      ])
    );
    const missingTournamentIds = allTournamentIds.filter((id) => !tournamentMap.has(id));
    if (missingTournamentIds.length > 0) {
      try {
        const q = supabase?.from?.('tournaments');
        if (q && typeof q.select === 'function') {
          const { data: tournaments } = await q
            .select('id, name, format, prize_pool_paise')
            .in('id', missingTournamentIds);
          if (tournaments) {
            tournaments.forEach((t: any) =>
              tournamentMap.set(t.id, {
                name: t.name,
                format: t.format || null,
                prizePoolPaise: t.prize_pool_paise ?? null,
              })
            );
          }
        }
      } catch (err) {
        console.warn('Tournaments lookup warning in player dashboard:', err);
      }
    }

    // Fetch player's awarded prize distributions for these tournaments (when loading history/all)
    if (allTournamentIds.length > 0 && (scope === 'history' || scope === 'all')) {
      try {
        const q = (supabase as any)?.from?.('prize_distributions');
        if (q && typeof q.select === 'function') {
          const eqQuery = q
            .select('tournament_id, prize_amount_inr, prize_amount_paise, status')
            .eq('player_id', userId);
          if (eqQuery && typeof eqQuery.in === 'function') {
            const { data: prizes } = await eqQuery.in('tournament_id', allTournamentIds);
            if (Array.isArray(prizes)) {
              prizes.forEach((pr: any) => {
                if (pr?.status === 'cancelled' || !pr?.tournament_id) return;
                const amountInr =
                  pr.prize_amount_inr !== null && pr.prize_amount_inr !== undefined
                    ? Number(pr.prize_amount_inr)
                    : pr.prize_amount_paise
                    ? Number(pr.prize_amount_paise) / 100
                    : 0;
                if (amountInr > 0) {
                  rewardMap.set(pr.tournament_id, (rewardMap.get(pr.tournament_id) || 0) + amountInr);
                }
              });
            }
          }
        }
      } catch {
        // Optional prize metadata — safe to ignore in mock clients
      }
    }

    // 4. Map each match into PlayerMatchItem with authoritative result and side
    const mappedMatches: PlayerMatchItem[] = rawMatches.map((m: any) => {
      const isUserParticipantA = userParticipantSet.has(m.participant_a);
      const userParticipantId = isUserParticipantA ? m.participant_a : m.participant_b;
      const opponentId = isUserParticipantA ? m.participant_b : m.participant_a;

      const oppDetail = opponentId ? opponentMap.get(opponentId) : undefined;
      const opponentUsername = oppDetail ? oppDetail.username : (opponentId ? 'Opponent' : 'TBD / Bye');
      const opponentDisplayName = oppDetail ? oppDetail.displayName : opponentUsername;
      const opponentWhatsappNumber = oppDetail?.whatsappNumber || null;
      const opponentWhatsappVerified = Boolean(oppDetail?.whatsappVerified);

      const roundData = roundMap.get(m.round_id);
      const resolvedTournamentId = m.tournament_id || roundData?.tournament_id || '';
      const tourneyMeta = resolvedTournamentId ? tournamentMap.get(resolvedTournamentId) : undefined;
      const tournamentName = tourneyMeta?.name || 'Tournament';

      const userSide: 'home' | 'away' = isUserParticipantA ? 'home' : 'away';
      const userScore = isUserParticipantA ? (m.score_a ?? 0) : (m.score_b ?? 0);
      const opponentScore = isUserParticipantA ? (m.score_b ?? 0) : (m.score_a ?? 0);
      const userPenalties = isUserParticipantA ? m.penalty_score_a : m.penalty_score_b;
      const opponentPenalties = isUserParticipantA ? m.penalty_score_b : m.penalty_score_a;

      // Authoritative result calculation:
      let result: 'win' | 'loss' | 'draw' | null = null;
      if (isCompletedMatchStatus(m.status)) {
        if (m.winner_id) {
          result = m.winner_id === userParticipantId ? 'win' : 'loss';
        } else if (userScore > opponentScore) {
          result = 'win';
        } else if (userScore < opponentScore) {
          result = 'loss';
        } else {
          // Both scores equal: draw (distinguished from penalty shootouts by decided_by)
          result = 'draw';
        }
      }

      const userStartedAt = isUserParticipantA ? m.player_a_started_at : m.player_b_started_at;
      const opponentStartedAt = isUserParticipantA ? m.player_b_started_at : m.player_a_started_at;

      const matchSubs = submissionMap.get(m.id) || [];
      const userSub = matchSubs.find((s: any) => s.participant_id === userParticipantId);
      const oppSub = matchSubs.find((s: any) => s.participant_id === opponentId);

      const userSubmission = userSub
        ? {
            myScore: userSub.my_score,
            opponentScore: userSub.opponent_score,
            screenshotUrl: userSub.screenshot_url,
            createdAt: userSub.created_at,
          }
        : null;

      const opponentSubmission = oppSub
        ? {
            myScore: oppSub.my_score,
            opponentScore: oppSub.opponent_score,
            screenshotUrl: oppSub.screenshot_url,
            createdAt: oppSub.created_at,
          }
        : null;

      return {
        id: m.id,
        tournamentId: m.tournament_id || roundData?.tournament_id || '',
        tournamentName,
        roundName: roundData?.name || `Round ${roundData?.round_number || 1}`,
        roundNumber: roundData?.round_number || 1,
        matchday: m.matchday ?? null,
        matchPosition: m.match_position ?? null,
        scheduledTime: m.scheduled_time,
        actualStartTime: m.actual_start_time,
        completionDeadline: m.completion_deadline,
        submissionDeadline: m.submission_deadline || m.completion_deadline,
        checkinDeadline: m.checkin_deadline,
        gracePeriodMinutes: m.grace_period_minutes ?? 15,
        userParticipantId,
        opponentParticipantId: opponentId,
        userStartedAt,
        opponentStartedAt,
        walkoverRequestedBy: m.walkover_requested_by,
        walkoverRequestedAt: m.walkover_requested_at,
        forfeitReason: m.forfeit_reason,
        status: m.status,
        isLive: ['live', 'in_progress', 'waiting_for_players', 'awaiting_result', 'result_verification'].includes(
          (m.status || '').toLowerCase()
        ),
        userSide,
        userScore,
        opponentScore,
        userPenalties,
        opponentPenalties,
        opponentUsername,
        opponentDisplayName,
        opponentEfootballId: oppDetail?.efootballId || null,
        opponentAvatarUrl: oppDetail?.avatarUrl || null,
        opponentWhatsappNumber,
        opponentWhatsappVerified,
        result,
        decidedBy: m.decided_by,
        liveRoomName: m.live_room_name,
        userSubmission,
        opponentSubmission,
        createdAt: m.created_at,
        updatedAt: m.updated_at || null,
        tournamentFormat: tourneyMeta?.format || null,
        prizePoolInr: tourneyMeta?.prizePoolPaise ? Math.round(Number(tourneyMeta.prizePoolPaise) / 100) : null,
        rewardInr: result === 'win' && resolvedTournamentId ? (rewardMap.get(resolvedTournamentId) ?? null) : null,
      };
    });

    // 5. Intelligent multi-tier sorting:
    // Live matches first -> Upcoming matches by scheduled_time ASC -> Completed matches reverse-chronologically DESC
    const liveMatches = mappedMatches.filter((m) => m.isLive);
    const upcomingMatches = mappedMatches
      .filter((m) => !m.isLive && !isCompletedMatchStatus(m.status))
      .sort((a, b) => {
        if (a.scheduledTime && b.scheduledTime) {
          return new Date(a.scheduledTime).getTime() - new Date(b.scheduledTime).getTime();
        }
        if (a.scheduledTime) return -1;
        if (b.scheduledTime) return 1;
        return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
      });

    const completedMatches = mappedMatches
      .filter((m) => isCompletedMatchStatus(m.status))
      .sort((a, b) => {
        const aTs = a.updatedAt || a.scheduledTime || a.createdAt;
        const bTs = b.updatedAt || b.scheduledTime || b.createdAt;
        return new Date(bTs).getTime() - new Date(aTs).getTime();
      });

    const result: ServiceResult<PlayerMatchItem[]> = {
      data: [...liveMatches, ...upcomingMatches, ...completedMatches],
      error: null,
    };
    matchesCache.set(cacheKey, { data: result, timestamp: Date.now() });
    return result;
  } catch (err: any) {
    console.error('Unexpected error in getPlayerMatches:', err);
    return { data: [], error: err.message || 'An unexpected error occurred loading your matches.' };
  }
}

/**
 * Fetches ONLY active tournament matches (pending, scheduled, ready, live, awaiting result, disputed)
 * filtered at the database level so completed matches never appear in Active Matches.
 */
export async function getPlayerActiveMatches(
  supabase: AnySupabaseClient,
  userId: string,
  options?: { limit?: number; bypassCache?: boolean }
): Promise<ServiceResult<PlayerMatchItem[]>> {
  return getPlayerMatches(supabase, userId, {
    activeLimit: options?.limit ?? 50,
    scope: 'active',
    bypassCache: options?.bypassCache,
  });
}

/**
 * Fetches ONLY completed/concluded tournament matches for the Match History section
 * filtered at the database level.
 */
export async function getPlayerMatchHistory(
  supabase: AnySupabaseClient,
  userId: string,
  options?: { limit?: number; bypassCache?: boolean }
): Promise<ServiceResult<PlayerMatchItem[]>> {
  return getPlayerMatches(supabase, userId, {
    completedLimit: options?.limit ?? 50,
    scope: 'history',
    bypassCache: options?.bypassCache,
  });
}

/**
 * Computes player overview stats from in-memory tournament and match lists.
 * Pure computation with 0 database round-trips.
 */
export function calculatePlayerOverviewStats(
  tournaments: PlayerTournamentItem[],
  matches: PlayerMatchItem[]
): PlayerOverviewStats {
  const registeredTournamentsCount = tournaments.length;
  const activeTournamentsCount = tournaments.filter(
    (t) => t.status === 'ongoing' || t.status === 'registration'
  ).length;

  const upcomingMatches = matches.filter(
    (m) => !m.isLive && !isCompletedMatchStatus(m.status)
  );
  const liveMatches = matches.filter((m) => m.isLive);
  const completedMatches = matches.filter((m) => isCompletedMatchStatus(m.status));

  let matchesWonCount = 0;
  let matchesDrawnCount = 0;
  let matchesLostCount = 0;

  completedMatches.forEach((m) => {
    if (m.result === 'win') {
      matchesWonCount++;
    } else if (m.result === 'draw') {
      matchesDrawnCount++;
    } else if (m.result === 'loss') {
      matchesLostCount++;
    }
  });

  const matchesPlayedCount = completedMatches.length;
  const winRate =
    matchesPlayedCount > 0
      ? Math.round((matchesWonCount / matchesPlayedCount) * 100)
      : 0;

  return {
    registeredTournamentsCount,
    activeTournamentsCount,
    upcomingMatchesCount: upcomingMatches.length,
    liveMatchesCount: liveMatches.length,
    matchesPlayedCount,
    matchesWonCount,
    matchesDrawnCount,
    matchesLostCount,
    winRate,
  };
}

/**
 * Aggregates statistics for the player overview cards.
 * Accepts optional preloaded datasets to eliminate duplicate database queries.
 */
export async function getPlayerOverviewStats(
  supabase: AnySupabaseClient,
  userId: string,
  preloadedTournaments?: PlayerTournamentItem[],
  preloadedMatches?: PlayerMatchItem[]
): Promise<PlayerOverviewStats> {
  const [tournamentsRes, matchesRes] = await Promise.all([
    preloadedTournaments ? { data: preloadedTournaments, error: null } : getPlayerTournaments(supabase, userId),
    preloadedMatches ? { data: preloadedMatches, error: null } : getPlayerMatches(supabase, userId),
  ]);

  return calculatePlayerOverviewStats(tournamentsRes.data || [], matchesRes.data || []);
}

/**
 * Check if the user is already registered for a specific tournament
 */
export async function checkUserTournamentRegistration(
  supabase: AnySupabaseClient,
  userId: string,
  tournamentId: string
): Promise<{ isRegistered: boolean; participant: Participant | null }> {
  try {
    const { data, error } = await supabase
      .from('participants')
      .select('*')
      .eq('tournament_id', tournamentId)
      .eq('user_id', userId)
      .maybeSingle();

    if (error || !data) {
      return { isRegistered: false, participant: null };
    }
    return { isRegistered: true, participant: data as Participant };
  } catch (err) {
    console.error('Error checking tournament registration:', err);
    return { isRegistered: false, participant: null };
  }
}

/**
 * Get detailed user tournament registration and payment status
 */
export async function getUserTournamentRegistrationStatus(
  supabase: AnySupabaseClient,
  userId: string,
  tournamentId: string
): Promise<{
  isRegistered: boolean;
  participant: Participant | null;
  registration: any | null;
}> {
  try {
    const [partRes, regRes] = await Promise.all([
      supabase
        .from('participants')
        .select('*')
        .eq('tournament_id', tournamentId)
        .eq('user_id', userId)
        .maybeSingle(),
      supabase
        .from('tournament_registrations')
        .select('*')
        .eq('tournament_id', tournamentId)
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);

    const participant = partRes.data ? (partRes.data as Participant) : null;
    const registration = regRes.data || null;
    const isRegistered = Boolean(
      participant ||
        (registration && (registration.status === 'approved' || registration.status === 'confirmed'))
    );

    return {
      isRegistered,
      participant,
      registration,
    };
  } catch (err) {
    console.error('Error fetching user registration status:', err);
    return {
      isRegistered: false,
      participant: null,
      registration: null,
    };
  }
}

export interface PlayerPaymentRegistrationItem {
  id: string;
  tournamentId: string;
  tournamentName: string;
  bannerImage: string | null;
  status: RegistrationStatus;
  amountPaise: number;
  entryFeeINR: number;
  paymentReference: string | null;
  rejectionReason: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Fetch a player's pending, submitted, or recent payment registrations
 */
export async function getPlayerPaymentRegistrations(
  supabase: AnySupabaseClient,
  userId: string
): Promise<PlayerPaymentRegistrationItem[]> {
  try {
    const { data: regs, error } = await (supabase.from('tournament_registrations') as any)
      .select('id, tournament_id, status, amount_paise, payment_reference, rejection_reason, created_at, updated_at')
      .eq('user_id', userId)
      .in('status', ['pending_payment', 'payment_submitted', 'under_verification', 'rejected'])
      .order('created_at', { ascending: false });

    if (error || !regs || regs.length === 0) {
      return [];
    }

    const tournamentIds = Array.from(new Set(regs.map((r: any) => r.tournament_id)));
    const { data: tourneys } = await supabase
      .from('tournaments')
      .select('id, name, banner_image')
      .in('id', tournamentIds);

    const tourneyMap = new Map<string, { name: string; banner_image: string | null }>();
    if (tourneys) {
      tourneys.forEach((t: any) => tourneyMap.set(t.id, { name: t.name, banner_image: t.banner_image }));
    }

    return regs.map((r: any) => {
      const t = tourneyMap.get(r.tournament_id);
      return {
        id: r.id,
        tournamentId: r.tournament_id,
        tournamentName: t?.name || 'Tournament',
        bannerImage: t?.banner_image || null,
        status: r.status as RegistrationStatus,
        amountPaise: r.amount_paise || 0,
        entryFeeINR: Math.round((r.amount_paise || 0) / 100),
        paymentReference: r.payment_reference || null,
        rejectionReason: r.rejection_reason || null,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      };
    });
  } catch (err) {
    console.error('Error fetching player payment registrations:', err);
    return [];
  }
}

export interface SelfRegisterResult {
  success: boolean;
  message: string;
  participantId?: string;
  isPaid?: boolean;
  registrationId?: string;
  status?: string;
  amountPaise?: number;
  entryFeeINR?: number;
  currency?: string;
  code?: string;
  paymentMethod?: string;
  balanceAfterInr?: number;
  shortfallInr?: number;
  availableBalanceInr?: number;
}

export function normalizeTournamentRegistrationResult(res: Record<string, any>): SelfRegisterResult {
  const success = Boolean(res.success);
  const isPaid = Boolean(res.is_paid);
  const code = res.code as string | undefined;

  let message = res.message || (success ? 'Registration successful! Your wallet has been charged.' : 'Registration failed.');
  if (success && isPaid) {
    message = 'Registration successful! Your wallet has been charged.';
  } else if (!success) {
    if (code === 'INSUFFICIENT_WALLET_BALANCE') {
      message = 'Insufficient wallet balance. Please add funds.';
    } else if (code === 'ALREADY_REGISTERED') {
      message = 'You are already registered for this tournament.';
    } else if (code === 'REGISTRATION_CLOSED' || code === 'REGISTRATION_DEADLINE_PASSED') {
      message = 'Tournament registration is currently closed.';
    }
  }

  return {
    success,
    message,
    participantId: res.participant_id || undefined,
    isPaid: res.is_paid,
    registrationId: res.registration_id,
    status: res.status || (success ? 'confirmed' : undefined),
    amountPaise: res.amount_paise,
    entryFeeINR: res.entry_fee_inr,
    currency: res.currency || 'INR',
    code,
    paymentMethod: res.payment_method,
    balanceAfterInr: res.balance_after_inr,
    shortfallInr: res.shortfall_inr,
    availableBalanceInr: res.available_balance_inr,
  };
}

/**
 * Perform self-registration for an open tournament (Wallet-powered atomic debit or Free).
 * Never falls back to WhatsApp manual payments, UPI QR, or external payment gateways.
 */
export async function selfRegisterTournament(
  supabase: AnySupabaseClient,
  userId: string,
  tournamentId: string,
  options?: { rulesAccepted?: boolean; accessCode?: string }
): Promise<SelfRegisterResult> {
  // 0. Primary Atomic Path: Wallet-only registration RPC
  if (typeof (supabase as any)?.rpc === 'function') {
    try {
      const { data: rpcData, error: rpcErr } = await (supabase.rpc as any)(
        'register_tournament_with_wallet',
        {
          p_tournament_id: tournamentId,
          p_user_id: userId,
          p_rules_accepted: options?.rulesAccepted ?? true,
          p_access_code: options?.accessCode || null,
        }
      );

      if (!rpcErr && rpcData && typeof rpcData === 'object') {
        return normalizeTournamentRegistrationResult(rpcData as Record<string, any>);
      }

      if (rpcErr) {
        const msg = String(rpcErr.message || '');
        const isMissingFn = rpcErr.code === '42883' || rpcErr.code === 'PGRST202' || /could not find the function/i.test(msg);
        if (!isMissingFn) {
          return {
            success: false,
            message: msg || 'Registration could not be completed. Please try again.',
          };
        }
      }
    } catch (err: any) {
      return {
        success: false,
        message: err?.message || 'Registration service unavailable. Please try again.',
      };
    }

    // Fallback ONLY for test mocks where primary wallet RPC is absent:
    // Paid tournaments still MUST NOT use legacy WhatsApp manual or direct inserts.
    try {
      const { data: rpcData, error: rpcErr } = await (supabase.rpc as any)(
        'register_player_for_tournament',
        {
          p_tournament_id: tournamentId,
          p_user_id: userId,
          p_rules_accepted: options?.rulesAccepted ?? true,
          p_access_code: options?.accessCode || null,
        }
      );

      if (!rpcErr && rpcData && typeof rpcData === 'object') {
        return normalizeTournamentRegistrationResult(rpcData as Record<string, any>);
      }

      if (rpcErr) {
        const msg = String(rpcErr.message || '');
        const isMissingFn = rpcErr.code === '42883' || rpcErr.code === 'PGRST202' || /could not find the function/i.test(msg);
        if (!isMissingFn) {
          return {
            success: false,
            message: msg || 'Tournament registration failed.',
          };
        }
      }
    } catch (err: any) {
      return {
        success: false,
        message: err?.message || 'Tournament registration service error.',
      };
    }
  }

  // 1. Fetch user profile
  let profile = await getPlayerProfile(supabase, userId);
  if (!profile) {
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (user && user.id === userId) {
        profile = await getPlayerProfile(supabase, userId, user);
      }
    } catch {
      // Fallback auth error ignored
    }
  }
  if (!profile) {
    return { success: false, message: 'Profile not found. Please complete your registration details.' };
  }

  const effectiveStatus = profile.account_status || (profile as any).status;
  if (effectiveStatus && effectiveStatus !== 'active') {
    return { success: false, message: `Your account is currently ${effectiveStatus}. Registration is restricted.` };
  }

  // Ensure user has configured their eFootball ID
  const rawEfootballId = (profile.efootball_id || profile.display_name || '').trim();
  if (!rawEfootballId) {
    return { success: false, message: 'Please update your profile with a valid eFootball ID before registering.' };
  }

  // Ensure user has completed WhatsApp verification
  const isWhatsappVerified = Boolean(
    profile.whatsapp_verified === true || profile.whatsapp_verification_status === 'verified'
  );
  if (!isWhatsappVerified) {
    return {
      success: false,
      message: 'WhatsApp verification required. Please verify your WhatsApp number on your profile before registering.',
    };
  }

  // Ensure rules acceptance
  if (options && options.rulesAccepted === false) {
    return {
      success: false,
      message: 'You must accept the tournament rules to register.',
    };
  }

  const normalizedEfootballId = normalizeEfootballId(rawEfootballId);

  // 2. Fetch tournament details & verify status
  const { data: tourney, error: tErr } = await supabase
    .from('tournaments')
    .select('id, name, status, max_participants, is_paid, entry_fee_paise, currency')
    .eq('id', tournamentId)
    .maybeSingle();

  if (tErr || !tourney) {
    return { success: false, message: 'Tournament not found.' };
  }

  if (tourney.status !== 'registration') {
    return {
      success: false,
      code: 'REGISTRATION_CLOSED',
      message: 'Tournament registration is currently closed.',
    };
  }

  // 3. Verify capacity
  const { count, error: countErr } = await supabase
    .from('participants')
    .select('id', { count: 'exact', head: true })
    .eq('tournament_id', tournamentId);

  if (countErr) {
    return { success: false, message: 'Failed to check tournament capacity.' };
  }

  const currentCount = count || 0;
  if (currentCount >= (tourney.max_participants || 32)) {
    return {
      success: false,
      code: 'CAPACITY_FULL',
      message: 'Tournament capacity is full. No more slots available.',
    };
  }

  // 4. Verify user is not already registered in participants
  const { isRegistered } = await checkUserTournamentRegistration(supabase, userId, tournamentId);
  if (isRegistered) {
    return {
      success: false,
      code: 'ALREADY_REGISTERED',
      message: 'You are already registered for this tournament.',
    };
  }

  // 5. Verify no participant in this tournament has the same eFootball ID
  const { data: existingParticipantWithId } = await supabase
    .from('participants')
    .select('id')
    .eq('tournament_id', tournamentId)
    .ilike('username', normalizedEfootballId)
    .maybeSingle();

  if (existingParticipantWithId) {
    return { success: false, message: 'This eFootball ID is already registered in this tournament.' };
  }

  const isPaidTournament = Boolean(tourney.is_paid && (tourney.entry_fee_paise || 0) > 0);

  // Paid tournaments must ONLY deduct via atomic wallet RPC — never manual/WhatsApp/UPI fallback
  if (isPaidTournament) {
    return {
      success: false,
      code: 'WALLET_RPC_UNAVAILABLE',
      message: 'Wallet registration service is currently unavailable. Please try again shortly.',
    };
  }

  // --------------------------------------------------------------------------
  // BRANCH B: FREE TOURNAMENT (Instant Participant Enrollment)
  // --------------------------------------------------------------------------
  const playerName = profile.display_name?.trim() || normalizedEfootballId;
  const { data: newParticipant, error: insertErr } = await supabase
    .from('participants')
    .insert({
      tournament_id: tournamentId,
      user_id: userId,
      username: playerName,
      real_name: playerName,
      contact_info: profile.whatsapp_number?.trim() || null,
      status: 'active',
      terms_accepted: true,
      terms_accepted_at: new Date().toISOString(),
      rules_version: '1.0',
    })
    .select('id')
    .single();

  if (insertErr) {
    console.error('Registration insert error:', insertErr);
    if (insertErr.code === '23505') {
      return { success: false, message: 'You or this eFootball ID are already registered in this tournament.' };
    }
    return { success: false, message: insertErr.message || 'Failed to complete registration.' };
  }

  // Update tournament confirmed slots count & create registration record
  try {
    await Promise.all([
      supabase
        .from('tournaments')
        .update({
          confirmed_slots_count: currentCount + 1,
          updated_at: new Date().toISOString(),
        } as any)
        .eq('id', tournamentId),
      supabase
        .from('tournament_registrations')
        .insert({
          tournament_id: tournamentId,
          user_id: userId,
          participant_id: newParticipant?.id,
          status: 'confirmed',
          confirmed_at: new Date().toISOString(),
          terms_accepted: true,
          terms_accepted_at: new Date().toISOString(),
          rules_version: '1.0',
        } as any),
    ]);
  } catch (slotErr) {
    console.warn('Non-fatal error updating slot counters or registrations:', slotErr);
  }

  return {
    success: true,
    message: `Successfully registered for ${tourney.name}!`,
    participantId: newParticipant?.id,
    isPaid: false,
  };
}
