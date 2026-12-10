import React from 'react';
import { requireFinancialAdmin } from '@/lib/auth/server';
import { getUpiCircleDashboardBundle } from '@/services/upiCircleService';
import AdminUpiCircleClient from '@/components/admin/upi-circle/AdminUpiCircleClient';
import type { Metadata } from 'next';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'UPI Circle Control Center | eFootball Admin',
  description:
    'Enterprise UPI QR rotation, customer session locking, collection analytics, smart alerts, and recovery desk.',
};

export default async function AdminUpiCirclePage() {
  await requireFinancialAdmin();
  const bundle = await getUpiCircleDashboardBundle({
    timeframe: 'this_month',
    depositPage: 1,
    depositPageSize: 25,
  });

  return <AdminUpiCircleClient initialBundle={bundle} />;
}
