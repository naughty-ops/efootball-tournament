import React from 'react';
import { ShieldCheck } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { AdminVerificationQueue } from '@/components/admin/AdminVerificationQueue';
import { requireAdmin } from '@/lib/auth/server';
import {
  getAdminVerificationQueueAction,
  getVerificationDashboardStatsAction,
} from '@/app/actions/verificationActions';
import type { Metadata } from 'next';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Member Verification Desk | eFootball Admin',
  description: 'Review player WhatsApp & eFootball ID verification submissions, audit histories, and compliance statuses.',
};

export default async function AdminVerificationPage() {
  await requireAdmin('moderator');

  const [queueRes, statsRes] = await Promise.all([
    getAdminVerificationQueueAction({
      tab: 'pending',
      sortBy: 'created_at_desc',
      page: 1,
      pageSize: 20,
    }).catch(() => null),
    getVerificationDashboardStatsAction().catch(() => null),
  ]);

  const initialItems = queueRes?.success && queueRes.data ? queueRes.data.items : [];
  const initialTotalCount = queueRes?.success && queueRes.data ? queueRes.data.totalCount : 0;
  const initialTotalPages = queueRes?.success && queueRes.data ? queueRes.data.totalPages : 1;
  const initialStats = statsRes?.success && statsRes.data ? statsRes.data : undefined;

  return (
    <div className="space-y-6 text-white">
      <div>
        <Badge className="bg-[#0A0A7A] text-[#FFFF00] border border-white/20 gap-1.5 py-1 px-3 rounded-full text-xs font-black uppercase tracking-wider mb-2">
          <ShieldCheck className="h-3.5 w-3.5 text-[#FFFF00]" />
          <span>Identity &amp; Compliance Queue</span>
        </Badge>
        <h1 className="text-2xl sm:text-3xl font-black text-white font-display uppercase tracking-wider">
          Member Verification Desk
        </h1>
        <p className="text-xs sm:text-sm text-white/70 mt-1">
          Verify WhatsApp and eFootball ID submissions, inspect member history, and enforce account verification compliance.
        </p>
      </div>

      <AdminVerificationQueue
        initialItems={initialItems}
        initialStats={initialStats}
        initialTotalPages={initialTotalPages}
        initialTotalCount={initialTotalCount}
      />
    </div>
  );
}
