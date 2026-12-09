import React from 'react';
import { hasRequiredAdminRole, requireAdmin } from '@/lib/auth/server';
import { getAdminUsersControlDirectory } from '@/services/adminFinancialControlService';
import AdminUserControlCenter from '@/components/admin/users/AdminUserControlCenter';
import type { Metadata } from 'next';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Player & Wallet Controls | eFootball Admin',
  description: 'Manage player account restrictions, temporary/permanent bans, login blocks, and wallet controls.',
};

export default async function AdminUsersPage() {
  const { role } = await requireAdmin('moderator');
  const canManageWallet = hasRequiredAdminRole(role, 'finance_admin');
  const rows = await getAdminUsersControlDirectory();

  const initialUsers = canManageWallet
    ? rows
    : rows.map((r) => ({
        ...r,
        availableBalancePaise: 0,
        lockedBalancePaise: 0,
        totalDepositedPaise: 0,
        totalSpentPaise: 0,
        totalEarningsPaise: 0,
        dailyDepositLimitPaise: null,
        monthlyDepositLimitPaise: null,
        dailyWithdrawalLimitPaise: null,
        monthlyWithdrawalLimitPaise: null,
      }));

  return <AdminUserControlCenter initialUsers={initialUsers} canManageWallet={canManageWallet} />;
}
