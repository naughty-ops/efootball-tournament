'use client';

import React, { useState } from 'react';
import AdminSidebar from '@/components/admin/AdminSidebar';
import AdminTopNav from '@/components/admin/AdminTopNav';

export default function AdminLayoutClient({
  children,
  adminEmail,
  adminRole = null,
  unresolvedTicketCount = 0,
  hasUrgentTickets = false,
}: {
  children: React.ReactNode;
  adminEmail?: string | null;
  adminRole?: string | null;
  unresolvedTicketCount?: number;
  hasUrgentTickets?: boolean;
}) {
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);

  return (
    <div className="min-h-dvh flex bg-[#0B0B7A] text-white overflow-x-hidden">
      {/* Desktop & Mobile Admin Sidebar */}
      <AdminSidebar
        isOpen={mobileSidebarOpen}
        onClose={() => setMobileSidebarOpen(false)}
        unresolvedTicketCount={unresolvedTicketCount}
        hasUrgentTickets={hasUrgentTickets}
        adminRole={adminRole}
      />

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Navigation */}
        <AdminTopNav adminEmail={adminEmail} onMenuClick={() => setMobileSidebarOpen(true)} />

        {/* Content Body */}
        <main className="flex-1 min-w-0 p-3 sm:p-6 md:p-8 overflow-y-auto overflow-x-hidden pb-[max(1rem,env(safe-area-inset-bottom,0px))]">
          <div className="max-w-7xl mx-auto min-w-0">{children}</div>
        </main>
      </div>
    </div>
  );
}
