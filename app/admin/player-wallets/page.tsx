import React from 'react';
import { notFound } from 'next/navigation';
import { requireFinancialAdmin } from '@/lib/auth/server';
import { getAdminPlayerWalletsDirectory } from '@/services/adminWalletRedemptionService';
import AdminPlayerWalletsDesk from '@/components/admin/wallets/AdminPlayerWalletsDesk';
import type { Metadata } from 'next';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Player Wallets | eFootball Admin',
  description: 'Manage player wallet balances, inspect transaction histories, and issue verified manual credits or debits.',
};

export default async function AdminPlayerWalletsPage() {
  let adminUserId = '';
  try {
    const auth = await requireFinancialAdmin();
    adminUserId = auth.user.id;
  } catch {
    notFound();
  }

  const overview = await getAdminPlayerWalletsDirectory();

  return (
    <div className="space-y-6">
      <AdminPlayerWalletsDesk initialOverview={overview} currentAdminId={adminUserId} />
    </div>
  );
}
