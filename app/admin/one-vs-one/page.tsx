import React from 'react';
import { notFound } from 'next/navigation';
import { requireAllowedAdminRoles } from '@/lib/auth/server';
import { getAdminOrAuthClient } from '@/lib/supabase/server';
import AdminTopNav from '@/components/admin/AdminTopNav';
import AdminOneVsOneDesk from '@/components/admin/one-vs-one/AdminOneVsOneDesk';
import {
  getAdminOneVsOneControlData,
  getAllOneVsOneCardsForAdmin,
  getAllOneVsOneSettlementsForAdmin,
  getOneVsOneCreditRecoveryTickets,
  getUnpaidCompletedOneVsOneReconciliationReport,
} from '@/services/oneVsOneService';
import type { Metadata } from 'next';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: '1 VS 1 Arena Management | Admin Portal',
  description: 'Manage 1v1 challenge entry tiers, monitor live matchmaking queues, and resolve player match disputes.',
};

export default async function AdminOneVsOnePage() {
  let adminUser: any = null;
  try {
    const authResult = await requireAllowedAdminRoles([
      'super_admin',
      'admin',
      'moderator',
      'finance_admin',
    ]);
    adminUser = authResult.user;
  } catch {
    notFound();
  }

  // Server-authorized admin client so all allowed admin roles (including finance_admin)
  // retrieve complete fixtures and player profile metadata without RLS gaps.
  const adminClient = await getAdminOrAuthClient();

  const [controlData, cardsResult, settlementsResult, creditTicketsResult, unpaidReconciliationReport] = await Promise.all([
    getAdminOneVsOneControlData(adminClient, { terminalLimit: 100 }),
    getAllOneVsOneCardsForAdmin(adminClient),
    getAllOneVsOneSettlementsForAdmin(adminClient, { limit: 100 }),
    getOneVsOneCreditRecoveryTickets(adminClient),
    getUnpaidCompletedOneVsOneReconciliationReport(adminClient),
  ]);

  const cards = cardsResult.data || [];
  const settlements = settlementsResult.data || [];
  const creditTickets = creditTicketsResult.data || [];

  return (
    <div className="min-h-screen bg-[#050515] text-white">
      <AdminTopNav adminEmail={adminUser?.email} />

      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8 space-y-6">
        <div>
          <h1 className="text-2xl sm:text-3xl font-black font-display uppercase tracking-wider text-white">
            1 VS 1 Arena Control Center
          </h1>
          <p className="text-xs sm:text-sm text-white/60 mt-1 max-w-2xl">
            Live fixture monitoring, dynamic entry card configuration, settlement recovery desk, and dispute resolution.
          </p>
        </div>

        <AdminOneVsOneDesk
          overview={controlData.overview}
          cards={cards}
          recentMatches={controlData.matches}
          openDisputes={controlData.openDisputes}
          settlements={settlements}
          creditTickets={creditTickets}
          unpaidReconciliationReport={unpaidReconciliationReport}
          matchesLoadError={controlData.matchesLoadError}
          diagnosticWarning={controlData.diagnosticWarning}
        />
      </main>
    </div>
  );
}
