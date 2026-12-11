'use server';

import { createClient } from '@/lib/supabase/server';
import { revalidatePath } from 'next/cache';
import { profileUpdateSchema, type ProfileUpdateInput } from '@/lib/validations';
import { selfRegisterTournament } from '@/services/playerDashboardService';
import { checkUserCapabilityAllowed } from '@/services/userRestrictionService';
import { invalidateWalletCache } from '@/services/walletService';

export type ActionResponse = {
  success: boolean;
  message: string;
  data?: any;
};

/**
 * Register the authenticated user for an open tournament
 */
export async function registerForTournamentAction(
  tournamentId: string,
  options?: { rulesAccepted?: boolean; accessCode?: string } | boolean
): Promise<ActionResponse> {
  try {
    const supabase = await createClient();
    const { data: { user }, error: authErr } = await supabase.auth.getUser();

    if (authErr || !user) {
      return {
        success: false,
        message: 'You must be signed in to register for tournaments.',
      };
    }

    const { data: tourneyInfo } = await (supabase.from('tournaments') as any)
      .select('is_paid, entry_fee_paise')
      .eq('id', tournamentId)
      .maybeSingle();
    const isPaidTourney = Boolean(tourneyInfo?.is_paid && Number(tourneyInfo?.entry_fee_paise || 0) > 0);
    const cap = await checkUserCapabilityAllowed(user.id, 'tournament', { isPaidOperation: isPaidTourney });
    if (!cap.allowed) {
      return { success: false, message: cap.reason || 'Tournament registration is currently restricted.' };
    }

    const rulesAccepted = typeof options === 'boolean' ? options : (options?.rulesAccepted ?? true);
    const accessCode = typeof options === 'object' && options !== null ? options.accessCode : undefined;

    const result = await selfRegisterTournament(supabase, user.id, tournamentId, { 
      rulesAccepted,
      accessCode,
    });

    if (result.success) {
      invalidateWalletCache(user.id);
      revalidatePath(`/tournaments/${tournamentId}`);
      revalidatePath(`/t/${tournamentId}`);
      revalidatePath('/dashboard');
      revalidatePath('/dashboard/tournaments');
      revalidatePath('/dashboard/wallet');
      revalidatePath('/tournaments');
    }

    return {
      success: result.success,
      message: result.message,
      data: {
        participantId: result.participantId,
        isPaid: result.isPaid,
        registrationId: result.registrationId,
        status: result.status,
        amountPaise: result.amountPaise,
        entryFeeINR: result.entryFeeINR,
        currency: result.currency,
        paymentMethod: result.paymentMethod,
        balanceAfterInr: result.balanceAfterInr,
        shortfallInr: result.shortfallInr,
        availableBalanceInr: result.availableBalanceInr,
        code: result.code,
      },
    };
  } catch (err: any) {
    console.error('Error in registerForTournamentAction:', err);
    return {
      success: false,
      message: err.message || 'An unexpected error occurred during registration.',
    };
  }
}

/**
 * Cancel own registration before tournament starts with atomic wallet entry fee refund
 */
export async function cancelRegistrationAction(tournamentId: string): Promise<ActionResponse> {
  try {
    const supabase = await createClient();
    const { data: { user }, error: authErr } = await supabase.auth.getUser();

    if (authErr || !user) {
      return {
        success: false,
        message: 'You must be signed in to manage registrations.',
      };
    }

    // Primary: Call atomic database RPC with automatic wallet refund
    try {
      const { data: rpcData, error: rpcErr } = await (supabase.rpc as any)(
        'cancel_tournament_registration_with_wallet_refund',
        {
          p_tournament_id: tournamentId,
          p_user_id: user.id,
        }
      );

      if (!rpcErr && rpcData && typeof rpcData === 'object') {
        const res = rpcData as Record<string, any>;
        if (res.success) {
          invalidateWalletCache(user.id);
          revalidatePath(`/tournaments/${tournamentId}`);
          revalidatePath(`/t/${tournamentId}`);
          revalidatePath('/dashboard');
          revalidatePath('/dashboard/tournaments');
          revalidatePath('/dashboard/wallet');
          revalidatePath('/tournaments');
          revalidatePath('/admin/tournaments');
          revalidatePath('/admin/participants');

          return {
            success: true,
            message: res.message || 'Registration successfully withdrawn.',
            data: {
              refunded: Boolean(res.refunded),
              refundAmountInr: res.refund_amount_inr,
              balanceAfterInr: res.balance_after_inr,
            },
          };
        } else {
          return {
            success: false,
            message: res.message || 'Failed to cancel registration.',
          };
        }
      }
      if (rpcErr) {
        return {
          success: false,
          message: rpcErr.message || 'Failed to cancel registration safely.',
        };
      }
    } catch (err: any) {
      return {
        success: false,
        message: err?.message || 'Failed to execute atomic registration cancellation.',
      };
    }

    return {
      success: false,
      message: 'Registration cancellation service is temporarily unavailable. Please try again.',
    };
  } catch (err: any) {
    console.error('Error in cancelRegistrationAction:', err);
    return {
      success: false,
      message: err.message || 'An unexpected error occurred.',
    };
  }
}

/**
 * Updates player profile details (Full Name, eFootball ID, WhatsApp Number).
 * Persists changes to Supabase Auth metadata and profiles table.
 */
export async function updatePlayerProfileAction(
  input: { fullName?: string; efootballId?: string; whatsappNumber?: string; avatarUrl?: string | null; avatarId?: string | null }
): Promise<ActionResponse> {
  try {
    const supabase = await createClient();
    const { data: { user }, error: authErr } = await supabase.auth.getUser();

    if (authErr || !user) {
      return {
        success: false,
        message: 'You must be signed in to update your profile.',
      };
    }

    const currentMeta = user.user_metadata || {};
    const fullNameToValidate = input.fullName !== undefined ? input.fullName.trim() : (currentMeta.full_name || 'Player');
    const efootballIdToValidate = input.efootballId !== undefined ? input.efootballId.trim() : (currentMeta.efootball_id || '');
    const whatsappNumberToValidate = input.whatsappNumber !== undefined ? input.whatsappNumber.trim() : (currentMeta.whatsapp_number || '');

    // Validate using profileUpdateSchema
    const parseResult = profileUpdateSchema.safeParse({
      fullName: fullNameToValidate,
      efootballId: efootballIdToValidate,
      whatsappNumber: whatsappNumberToValidate,
    });

    if (!parseResult.success) {
      const firstIssue = parseResult.error.issues[0];
      return {
        success: false,
        message: firstIssue?.message || 'Invalid profile information. Please check your inputs.',
      };
    }

    const { fullName: validatedName, efootballId: validatedEfootballId, whatsappNumber: validatedWhatsapp } = parseResult.data;

    const whatsappChanged = validatedWhatsapp !== currentMeta.whatsapp_number;
    const nowIso = new Date().toISOString();

    let safeAvatarUrl: string | undefined = undefined;
    if (input.avatarUrl !== undefined && input.avatarUrl !== null && input.avatarUrl.trim() !== '') {
      const trimmedAvatar = input.avatarUrl.trim();
      const isSafeRelative = /^\/[a-zA-Z0-9_\-./]+$/.test(trimmedAvatar) && !trimmedAvatar.startsWith('//');
      let isSafeHttps = false;
      try {
        const parsed = new URL(trimmedAvatar);
        isSafeHttps = parsed.protocol === 'https:';
      } catch {
        isSafeHttps = false;
      }
      if (!isSafeRelative && !isSafeHttps) {
        return {
          success: false,
          message: 'Invalid avatar URL format.',
        };
      }
      safeAvatarUrl = trimmedAvatar;
    }

    const updatedMetadata = {
      ...currentMeta,
      full_name: validatedName,
      name: validatedName,
      efootball_id: validatedEfootballId,
      efootball_id_verified: true, // eid verified by format
      efootball_verification_status: 'verified',
      whatsapp_number: validatedWhatsapp,
      ...(safeAvatarUrl !== undefined ? { avatar_url: safeAvatarUrl } : {}),
      ...(whatsappChanged ? {
        whatsapp_verified: false,
        whatsapp_verification_status: 'not_submitted',
        whatsapp_verification_requested_at: null,
      } : {}),
      updated_at: nowIso,
    };

    // 1. Update Supabase Auth user metadata
    const { error: updateAuthErr } = await supabase.auth.updateUser({
      data: updatedMetadata,
    });

    if (updateAuthErr) {
      console.error('Error updating user metadata:', updateAuthErr);
      return {
        success: false,
        message: updateAuthErr.message || 'Failed to update profile.',
      };
    }

    // 2. Update profiles table if available
    try {
      await (supabase.from('profiles') as any).upsert({
        id: user.id,
        email: user.email,
        display_name: validatedName,
        efootball_id: validatedEfootballId,
        efootball_id_verified: true,
        efootball_verification_status: 'verified',
        whatsapp_number: validatedWhatsapp,
        ...(safeAvatarUrl !== undefined ? { avatar_url: safeAvatarUrl } : {}),
        ...(input.avatarId !== undefined ? { avatar_id: input.avatarId } : {}),
        ...(whatsappChanged ? {
          whatsapp_verified: false,
          whatsapp_verification_status: 'not_submitted',
        } : {}),
        updated_at: nowIso,
      }, { onConflict: 'id' });
    } catch {
      // Non-fatal if profiles table migration not yet run
    }

    revalidatePath('/dashboard/profile');
    revalidatePath('/dashboard');
    revalidatePath('/admin/dashboard');

    return {
      success: true,
      message: 'Profile details saved successfully!',
      data: {
        profile: {
          display_name: validatedName,
          efootball_id: validatedEfootballId,
          efootball_id_verified: true,
          efootball_verification_status: 'verified',
          whatsapp_number: validatedWhatsapp,
          whatsapp_verified: whatsappChanged ? false : (currentMeta.whatsapp_verified === true),
          whatsapp_verification_status: whatsappChanged ? 'not_submitted' : (currentMeta.whatsapp_verification_status || 'not_submitted'),
        },
      },
    };
  } catch (err: any) {
    console.error('Error in updatePlayerProfileAction:', err);
    return {
      success: false,
      message: err.message || 'An unexpected error occurred while saving profile.',
    };
  }
}

/**
 * In-session change password action with re-authentication
 */
export async function changePasswordAction(input: {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}): Promise<ActionResponse> {
  try {
    const supabase = await createClient();
    const { data: { user }, error: authErr } = await supabase.auth.getUser();

    if (authErr || !user || !user.email) {
      return { success: false, message: 'You must be signed in to change your password.' };
    }

    if (!input.currentPassword) {
      return { success: false, message: 'Current password is required.' };
    }

    if (!input.newPassword || input.newPassword.length < 8) {
      return { success: false, message: 'New password must be at least 8 characters long.' };
    }

    if (input.newPassword !== input.confirmPassword) {
      return { success: false, message: 'New passwords do not match.' };
    }

    if (input.currentPassword === input.newPassword) {
      return { success: false, message: 'New password must be different from your current password.' };
    }

    // Verify current password via re-authentication
    const { error: signInErr } = await supabase.auth.signInWithPassword({
      email: user.email,
      password: input.currentPassword,
    });

    if (signInErr) {
      return { success: false, message: 'Current password verification failed. Please check your current password.' };
    }

    // Update password
    const { error: updateErr } = await supabase.auth.updateUser({
      password: input.newPassword,
    });

    if (updateErr) {
      return { success: false, message: updateErr.message || 'Failed to update password.' };
    }

    return {
      success: true,
      message: 'Password changed successfully! Your account credentials have been updated.',
    };
  } catch (err: any) {
    console.error('Error in changePasswordAction:', err);
    return {
      success: false,
      message: err.message || 'An unexpected error occurred while updating password.',
    };
  }
}

