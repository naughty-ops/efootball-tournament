import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/server';
import { checkRateLimitAsync, getClientIp, RATE_LIMIT_RULES, createRateLimitErrorResponse } from '@/lib/rateLimit';
import { selfRegisterTournament } from '@/services/playerDashboardService';
import { checkUserCapabilityAllowed } from '@/services/userRestrictionService';
import { invalidateWalletCache } from '@/services/walletService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const registerSchema = z.object({
  tournamentId: z.string().uuid({ message: 'Invalid tournament ID format.' }),
  rulesAccepted: z.boolean().optional(),
  accessCode: z.string().optional(),
});

/**
 * POST /api/registrations
 * 
 * Authenticated endpoint for tournament registration.
 * Clean, direct registration workflow validating:
 * - Authentication
 * - Active player profile
 * - Verified eFootball ID
 * - WhatsApp verification
 * - Rules acceptance
 * - Available tournament capacity
 * - Duplicate registration prevention
 */
export async function POST(request: NextRequest) {
  // 1. Rate limiting (distributed with fallback)
  const ip = getClientIp(request);
  const rateLimitResult = await checkRateLimitAsync(`registration_${ip}`, RATE_LIMIT_RULES.api);
  if (!rateLimitResult.success) {
    return createRateLimitErrorResponse(rateLimitResult);
  }

  try {
    // 2. Authenticate user session
    const supabase = await createClient();
    const {
      data: { user },
      error: authErr,
    } = await supabase.auth.getUser();

    if (authErr || !user) {
      return NextResponse.json(
        { error: 'Authentication required. Please sign in to register for tournaments.' },
        { status: 401 }
      );
    }

    // 3. Validate request body
    const body = await request.json().catch(() => ({}));
    const parseResult = registerSchema.safeParse(body);
    if (!parseResult.success) {
      const msg = parseResult.error.issues[0]?.message || 'Invalid request body.';
      return NextResponse.json({ error: msg }, { status: 400 });
    }

    const { tournamentId, rulesAccepted, accessCode } = parseResult.data;

    // 4. Verify tournament capability and perform wallet-only tournament registration
    const { data: tourneyInfo } = await (supabase.from('tournaments') as any)
      .select('is_paid, entry_fee_paise')
      .eq('id', tournamentId)
      .maybeSingle();
    const isPaidTourney = Boolean(tourneyInfo?.is_paid && Number(tourneyInfo?.entry_fee_paise || 0) > 0);
    const cap = await checkUserCapabilityAllowed(user.id, 'tournament', { isPaidOperation: isPaidTourney });
    if (!cap.allowed) {
      return NextResponse.json(
        { error: cap.reason || 'Tournament registration is currently restricted.', code: cap.code },
        { status: 403 }
      );
    }

    const result = await selfRegisterTournament(supabase, user.id, tournamentId, {
      rulesAccepted: rulesAccepted ?? true,
      accessCode,
    });

    if (!result.success) {
      const msg = result.message || 'Registration failed.';
      const status =
        result.code === 'ALREADY_REGISTERED' ||
        result.code === 'CAPACITY_FULL' ||
        msg.includes('already registered') ||
        msg.includes('full')
          ? 409
          : 400;
      return NextResponse.json({ error: msg, code: result.code }, { status });
    }

    invalidateWalletCache(user.id);

    return NextResponse.json({
      success: true,
      message: result.message,
      participantId: result.participantId,
      isPaid: result.isPaid,
      registrationId: result.registrationId,
      status: result.status,
      amountPaise: result.amountPaise,
      entryFeeINR: result.entryFeeINR,
      currency: result.currency,
      paymentMethod: result.paymentMethod,
      balanceAfterInr: result.balanceAfterInr,
    });
  } catch (error: unknown) {
    console.error('Registration API error:', error);
    const message = error instanceof Error ? error.message : 'Internal server error during registration.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
