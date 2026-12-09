import React from 'react';
import { requireFinancialAdmin } from '@/lib/auth/server';
import {
  getAdminFinancialDashboardBundle,
  getGlobalFinancialControls,
  getWalletDiscrepanciesList,
  listAdminApprovalRequests,
  listRecoverySnapshots,
} from '@/services/adminFinancialControlService';
import AdminFinancialControlCenter from '@/components/admin/finance/AdminFinancialControlCenter';
import type { Metadata } from 'next';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Financial Control Center | eFootball Admin',
  description: 'Verified ledger analytics, wallet discrepancy checks, dual-control approvals, global switches, and safe recovery.',
};

export default async function AdminFinancePage() {
  const { user, role } = await requireFinancialAdmin();
  const isSuperAdmin = role === 'super_admin';

  const [bundle, discrepancies, approvals, globalControls, snapshots] = await Promise.all([
    getAdminFinancialDashboardBundle(user.id, {
      timeframe: 'current_month',
      granularity: 'daily',
    }),
    getWalletDiscrepanciesList(user.id),
    listAdminApprovalRequests(),
    getGlobalFinancialControls(),
    isSuperAdmin ? listRecoverySnapshots() : Promise.resolve([]),
  ]);

  return (
    <AdminFinancialControlCenter
      currentAdminId={user.id}
      isSuperAdmin={isSuperAdmin}
      initialBundle={bundle}
      initialDiscrepancies={discrepancies}
      initialApprovals={approvals}
      initialGlobalControls={globalControls}
      initialSnapshots={snapshots}
    />
  );
}
