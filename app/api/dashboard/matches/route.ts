import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { getPlayerActiveMatches, getPlayerMatchHistory } from '@/services/playerDashboardService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SECURITY_HEADERS = {
  'Cache-Control': 'private, no-store, must-revalidate',
  Pragma: 'no-cache',
  'X-Content-Type-Options': 'nosniff',
};

/**
 * GET /api/dashboard/matches
 *
 * Returns DB-filtered activeMatches and historyMatches for the currently authenticated user.
 * Runs directly on the Node API handler path to avoid proxy middleware double-auth overhead
 * when Realtime events trigger client refreshes.
 */
export async function GET() {
  try {
    const supabase = await createClient();

    let timedOut = false;
    let timeoutId: NodeJS.Timeout | null = null;
    const timeoutPromise = new Promise<{ data: { user: null }; error: Error }>((resolve) => {
      timeoutId = setTimeout(() => {
        timedOut = true;
        resolve({ data: { user: null }, error: new Error('Auth verification timeout') });
      }, 12000);
    });

    const {
      data: { user },
      error: authErr,
    } = await Promise.race([supabase.auth.getUser(), timeoutPromise]);
    if (timeoutId) clearTimeout(timeoutId);

    if (timedOut) {
      return NextResponse.json(
        { success: false, error: 'Authentication verification timed out. Please retry.' },
        { status: 504, headers: SECURITY_HEADERS }
      );
    }

    if (authErr || !user) {
      return NextResponse.json(
        { success: false, error: 'Authentication required.' },
        { status: 401, headers: SECURITY_HEADERS }
      );
    }

    const [activeRes, historyRes] = await Promise.all([
      getPlayerActiveMatches(supabase, user.id, { bypassCache: true }),
      getPlayerMatchHistory(supabase, user.id, { bypassCache: true }),
    ]);

    if (activeRes.error || historyRes.error) {
      return NextResponse.json(
        { success: false, error: activeRes.error || historyRes.error },
        { status: 500, headers: SECURITY_HEADERS }
      );
    }

    return NextResponse.json(
      {
        success: true,
        data: {
          activeMatches: activeRes.data || [],
          historyMatches: historyRes.data || [],
        },
      },
      { status: 200, headers: SECURITY_HEADERS }
    );
  } catch (err: any) {
    console.error('[GET /api/dashboard/matches] Unexpected error:', err);
    return NextResponse.json(
      { success: false, error: err?.message || 'Failed to load matches.' },
      { status: 500, headers: SECURITY_HEADERS }
    );
  }
}
