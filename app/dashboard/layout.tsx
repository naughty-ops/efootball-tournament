import React from 'react';
import { redirect } from 'next/navigation';
import { createClient, getAuthenticatedUser } from '@/lib/supabase/server';
import { getPlayerProfile } from '@/services/playerDashboardService';
import PlayerDashboardHeader from './PlayerDashboardHeader';
import PublicFooter from '@/components/public/PublicFooter';
import { ThemeSideAngles, ThemeAmbientGlow } from '@/components/shared/ThemeDecorations';

export default async function PlayerDashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const user = await getAuthenticatedUser();

  if (!user) {
    redirect('/auth/login?error=unauthorized');
  }

  const supabase = await createClient();

  // Enforce: Administrators have no user dashboard; route exclusively to /admin/dashboard
  const { data: adminRecord } = await (supabase.from('admin_users') as any)
    .select('role')
    .eq('id', user.id)
    .eq('is_active', true)
    .maybeSingle();

  if (adminRecord && adminRecord.role) {
    redirect('/admin/dashboard');
  }

  const profile = await getPlayerProfile(supabase, user.id, user).catch(() => null);

  if (profile) {
    const pAny = profile as Record<string, any>;
    const expired =
      Boolean(pAny.restriction_expires_at) &&
      new Date(pAny.restriction_expires_at).getTime() <= Date.now();
    const loginBlocked =
      pAny.account_status === 'disabled' ||
      (!expired && (pAny.account_status === 'suspended' || Boolean(pAny.login_disabled)));
    if (loginBlocked) {
      redirect('/auth/login?error=account_restricted');
    }
  }

  const fullName = profile?.display_name || user.user_metadata?.full_name || 'Player';
  const email = user.email || '';
  const efootballId = profile?.efootball_id || user.user_metadata?.efootball_id;
  const isVerified = profile?.efootball_id_verified === true;

  return (
    <div className="min-h-screen bg-[#08088F] text-white flex flex-col selection:bg-[#FFFF00] selection:text-[#08088F] relative overflow-x-hidden w-full">
      {/* Stadium Ambient Lighting Atmosphere */}
      <ThemeAmbientGlow />

      {/* Decorative Yellow Angles matching public site */}
      <ThemeSideAngles />

      {/* Persistent Shell Navigation Header: Never unmounts or flickers across tab switches */}
      <PlayerDashboardHeader
        userId={user.id}
        userEmail={email}
        displayName={fullName}
        efootballId={efootballId !== 'Not Set' ? efootballId : undefined}
        isVerified={isVerified}
        avatarUrl={profile?.avatar_url || '/avatars/default-avatar.svg'}
      />

      {/* Main Dynamic Viewport */}
      <div className="flex-1 w-full relative z-20 app-view-transition">
        {children}
      </div>

      {/* Official eFootball Platform Footer */}
      <PublicFooter />
    </div>
  );
}
