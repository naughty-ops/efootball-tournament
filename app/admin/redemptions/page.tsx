import React from 'react';
import { notFound } from 'next/navigation';
import { requireFinancialAdmin } from '@/lib/auth/server';
import { getAdminRedemptionsDirectory } from '@/services/adminWalletRedemptionService';
import AdminRedemptionsDesk from '@/components/admin/redemptions/AdminRedemptionsDesk';
import type { Metadata } from 'next';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Redemptions | eFootball Admin',
  description: 'Review, approve, reject, and track payment settlement for player wallet redemption requests.',
};

export default async function AdminRedemptionsPage() {
  try {
    await requireFinancialAdmin();
  } catch {
    notFound();
  }

  const directory = await getAdminRedemptionsDirectory();

  return (
    <div className="space-y-6">
      <AdminRedemptionsDesk initialDirectory={directory} />
    </div>
  );
}
