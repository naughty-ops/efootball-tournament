'use client';

import React, { useState, useMemo, useTransition } from 'react';
import {
  Banknote,
  Search,
  RefreshCw,
  CheckCircle2,
  XCircle,
  Clock,
  AlertTriangle,
  Copy,
  Check,
  Eye,
  Send,
  Loader2,
  X,
  Hourglass,
  ShieldCheck,
} from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import {
  adminProcessRedemptionAction,
  getAdminRedemptionsAction,
} from '@/app/actions/adminWalletRedemptionActions';
import type {
  AdminRedemptionItem,
  AdminRedemptionsDirectory,
  AdminRedemptionsSummary,
} from '@/services/adminWalletRedemptionService';
import { formatDate } from '@/lib/utils';

interface AdminRedemptionsDeskProps {
  initialDirectory: AdminRedemptionsDirectory;
}

function formatInrFromPaise(paise: number): string {
  return `₹${(paise / 100).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export default function AdminRedemptionsDesk({
  initialDirectory,
}: AdminRedemptionsDeskProps) {
  const [redemptions, setRedemptions] = useState<AdminRedemptionItem[]>(initialDirectory.redemptions);
  const [summary, setSummary] = useState<AdminRedemptionsSummary>(initialDirectory.summary);
  const [filter, setFilter] = useState<'all' | 'pending' | 'approved' | 'rejected' | 'completed'>('all');
  const [search, setSearch] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [isRefreshing, startRefresh] = useTransition();

  // Modal state
  const [selectedItem, setSelectedItem] = useState<AdminRedemptionItem | null>(null);
  const [modalMode, setModalMode] = useState<'details' | 'approve' | 'reject' | 'mark_paid' | null>(null);
  const [utrInput, setUtrInput] = useState('');
  const [rejectionReason, setRejectionReason] = useState('');
  const [adminNotes, setAdminNotes] = useState('');
  const [actionLoading, setActionLoading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return redemptions.filter((item) => {
      if (filter === 'pending' && item.approvalStatus !== 'PENDING') return false;
      if (filter === 'approved' && !(item.approvalStatus === 'APPROVED' && item.paymentStatus !== 'PAID')) {
        return false;
      }
      if (filter === 'rejected' && item.approvalStatus !== 'REJECTED') return false;
      if (filter === 'completed' && item.paymentStatus !== 'PAID') return false;

      if (!q) return true;
      return (
        item.payoutReference.toLowerCase().includes(q) ||
        item.playerName.toLowerCase().includes(q) ||
        (item.playerEmail && item.playerEmail.toLowerCase().includes(q)) ||
        (item.efootballId && item.efootballId.toLowerCase().includes(q)) ||
        (item.upiId && item.upiId.toLowerCase().includes(q)) ||
        (item.utrReference && item.utrReference.toLowerCase().includes(q))
      );
    });
  }, [redemptions, filter, search]);

  const reloadList = () => {
    startRefresh(async () => {
      const res = await getAdminRedemptionsAction();
      if (res.success && res.data) {
        setRedemptions(res.data.redemptions);
        setSummary(res.data.summary);
      }
    });
  };

  const copyText = (val: string, key: string) => {
    if (navigator?.clipboard) {
      navigator.clipboard.writeText(val);
      setCopiedId(key);
      setTimeout(() => setCopiedId(null), 1800);
    }
  };

  const openModal = (item: AdminRedemptionItem, mode: 'details' | 'approve' | 'reject' | 'mark_paid') => {
    setSelectedItem(item);
    setModalMode(mode);
    setUtrInput(item.utrReference || '');
    setRejectionReason('');
    setAdminNotes(item.adminNotes || '');
    setActionError(null);
  };

  const handleConfirmAction = async () => {
    if (!selectedItem || !modalMode || modalMode === 'details' || actionLoading) return;
    setActionError(null);

    if (modalMode === 'reject' && rejectionReason.trim().length < 3) {
      setActionError('A mandatory rejection reason (minimum 3 characters) is required.');
      return;
    }
    if (modalMode === 'mark_paid' && utrInput.trim().length < 4) {
      setActionError('A valid UTR / Payment Reference (minimum 4 characters) is required.');
      return;
    }

    const mappedAction =
      modalMode === 'approve'
        ? 'APPROVE'
        : modalMode === 'reject'
        ? 'REJECT'
        : 'MARK_PAID';

    setActionLoading(true);
    try {
      const res = await adminProcessRedemptionAction({
        payoutId: selectedItem.id,
        action: mappedAction,
        utrReference: modalMode === 'mark_paid' ? utrInput.trim() : undefined,
        rejectionReason: modalMode === 'reject' ? rejectionReason.trim() : undefined,
        adminNotes: adminNotes.trim() || undefined,
      });

      if (!res.success) {
        setActionError(res.error || 'Failed to update redemption.');
        return;
      }

      setFeedback(
        `Redemption ${selectedItem.payoutReference} updated (${mappedAction.replace('_', ' ')}).`
      );
      setSelectedItem(null);
      setModalMode(null);

      const listRes = await getAdminRedemptionsAction();
      if (listRes.success && listRes.data) {
        setRedemptions(listRes.data.redemptions);
        setSummary(listRes.data.summary);
      }
    } finally {
      setActionLoading(false);
    }
  };

  const handleMarkProcessing = async (item: AdminRedemptionItem) => {
    setActionLoading(true);
    setFeedback(null);
    try {
      const res = await adminProcessRedemptionAction({
        payoutId: item.id,
        action: 'MARK_PROCESSING',
      });
      if (!res.success) {
        alert(res.error || 'Unable to mark processing.');
        return;
      }
      setFeedback(`Redemption ${item.payoutReference} marked as Payment Processing.`);
      const listRes = await getAdminRedemptionsAction();
      if (listRes.success && listRes.data) {
        setRedemptions(listRes.data.redemptions);
        setSummary(listRes.data.summary);
      }
    } finally {
      setActionLoading(false);
    }
  };

  const approvalBadge = (status: string) => {
    if (status === 'APPROVED') {
      return <Badge className="bg-sky-500/20 text-sky-300 border-0 text-[10px] font-black uppercase">Approved</Badge>;
    }
    if (status === 'REJECTED') {
      return <Badge className="bg-rose-500/20 text-rose-300 border-0 text-[10px] font-black uppercase">Rejected</Badge>;
    }
    return <Badge className="bg-amber-500/20 text-amber-300 border-0 text-[10px] font-black uppercase">Pending</Badge>;
  };

  const paymentBadge = (status: string) => {
    if (status === 'PAID') {
      return <Badge className="bg-emerald-500/20 text-emerald-300 border-0 text-[10px] font-black uppercase">Paid</Badge>;
    }
    if (status === 'PROCESSING') {
      return <Badge className="bg-indigo-400/25 text-indigo-200 border-0 text-[10px] font-black uppercase">Processing</Badge>;
    }
    if (status === 'FAILED') {
      return <Badge className="bg-rose-500/20 text-rose-300 border-0 text-[10px] font-black uppercase">Failed</Badge>;
    }
    return <Badge className="bg-white/10 text-white/75 border-0 text-[10px] font-black uppercase">Unpaid</Badge>;
  };

  return (
    <div className="space-y-6 text-white">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-[#1010C5] border border-white/15 rounded-3xl p-5 sm:p-6 shadow-xl">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Badge className="bg-[#FFFF00] text-[#08088F] font-black text-[10px] uppercase tracking-wider px-3 py-0.5 rounded-full">
              Disbursement Queue
            </Badge>
            <span className="text-[11px] font-bold text-[#D9DCFF]/80 uppercase tracking-wider">
              Wallet Redemptions
            </span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-black font-display uppercase tracking-tight text-white">
            Redemptions
          </h1>
          <p className="text-xs sm:text-sm text-[#D9DCFF]/85">
            Review player wallet redemption requests with independent Approval and Payment settlement tracking.
          </p>
        </div>

        <Button
          onClick={reloadList}
          disabled={isRefreshing}
          className="bg-[#FFFF00] hover:bg-yellow-300 text-[#08088F] font-black text-xs uppercase rounded-2xl h-10 px-4 gap-2 self-start sm:self-center shrink-0 cursor-pointer"
        >
          <RefreshCw className={`h-4 w-4 ${isRefreshing ? 'animate-spin' : ''}`} />
          <span>Refresh Queue</span>
        </Button>
      </div>

      {feedback && (
        <div className="p-4 rounded-2xl bg-emerald-500/15 border border-emerald-400/40 text-emerald-200 text-xs font-bold flex items-center justify-between">
          <span>{feedback}</span>
          <button onClick={() => setFeedback(null)} className="underline ml-4 cursor-pointer">
            Dismiss
          </button>
        </div>
      )}

      {/* Summary KPIs */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <Card className="bg-[#1010C5] border-white/15 rounded-2xl text-white shadow-lg">
          <CardContent className="p-4 space-y-1">
            <div className="flex items-center justify-between text-xs text-[#D9DCFF]/80 font-bold uppercase">
              <span>Pending Approval</span>
              <Clock className="h-4 w-4 text-amber-300" />
            </div>
            <p className="text-2xl font-black font-mono text-amber-300">
              {formatInrFromPaise(summary.pendingAmountPaise)}
            </p>
            <p className="text-[11px] text-[#D9DCFF]/70">{summary.pendingCount} request(s)</p>
          </CardContent>
        </Card>

        <Card className="bg-[#1010C5] border-white/15 rounded-2xl text-white shadow-lg">
          <CardContent className="p-4 space-y-1">
            <div className="flex items-center justify-between text-xs text-[#D9DCFF]/80 font-bold uppercase">
              <span>Approved (Unpaid)</span>
              <ShieldCheck className="h-4 w-4 text-sky-300" />
            </div>
            <p className="text-2xl font-black font-mono text-sky-300">
              {formatInrFromPaise(summary.approvedAmountPaise)}
            </p>
            <p className="text-[11px] text-[#D9DCFF]/70">{summary.approvedCount} awaiting transfer</p>
          </CardContent>
        </Card>

        <Card className="bg-[#1010C5] border-white/15 rounded-2xl text-white shadow-lg">
          <CardContent className="p-4 space-y-1">
            <div className="flex items-center justify-between text-xs text-[#D9DCFF]/80 font-bold uppercase">
              <span>Rejected / Refunded</span>
              <XCircle className="h-4 w-4 text-rose-300" />
            </div>
            <p className="text-2xl font-black font-mono text-rose-300">
              {formatInrFromPaise(summary.rejectedAmountPaise)}
            </p>
            <p className="text-[11px] text-[#D9DCFF]/70">{summary.rejectedCount} returned to wallets</p>
          </CardContent>
        </Card>

        <Card className="bg-[#1010C5] border-white/15 rounded-2xl text-white shadow-lg">
          <CardContent className="p-4 space-y-1">
            <div className="flex items-center justify-between text-xs text-[#D9DCFF]/80 font-bold uppercase">
              <span>Total Paid</span>
              <Banknote className="h-4 w-4 text-emerald-300" />
            </div>
            <p className="text-2xl font-black font-mono text-emerald-300">
              {formatInrFromPaise(summary.paidAmountPaise)}
            </p>
            <p className="text-[11px] text-[#D9DCFF]/70">{summary.paidCount} completed payouts</p>
          </CardContent>
        </Card>
      </div>

      {/* Filters & List */}
      <Card className="bg-[#1010C5] border-white/15 rounded-3xl text-white shadow-xl">
        <CardContent className="p-4 sm:p-5 space-y-4">
          <div className="flex flex-col md:flex-row gap-3 md:items-center justify-between">
            <div className="relative flex-1 max-w-md">
              <Search className="h-4 w-4 text-white/50 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search reference, player, UPI ID, or UTR..."
                className="pl-10 bg-[#08088F] border-white/20 text-white placeholder:text-white/50 rounded-2xl h-10 text-xs"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {(['all', 'pending', 'approved', 'rejected', 'completed'] as const).map((tab) => (
                <Button
                  key={tab}
                  size="sm"
                  variant="ghost"
                  onClick={() => setFilter(tab)}
                  className={`rounded-full text-xs font-black uppercase px-3.5 h-8 cursor-pointer ${
                    filter === tab
                      ? 'bg-[#FFFF00] text-[#08088F]'
                      : 'bg-[#08088F] text-[#D9DCFF] border border-white/15 hover:bg-white/10'
                  }`}
                >
                  {tab === 'completed' ? 'Completed' : tab}
                </Button>
              ))}
            </div>
          </div>

          {/* Desktop Table */}
          <div className="hidden lg:block overflow-x-auto rounded-2xl border border-white/10">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#08088F] text-[#FFFF00] uppercase text-[10px] font-black tracking-wider">
                <tr>
                  <th className="py-3 px-4">Reference &amp; Date</th>
                  <th className="py-3 px-4">Player</th>
                  <th className="py-3 px-4">Amount</th>
                  <th className="py-3 px-4">Destination (UPI / Bank)</th>
                  <th className="py-3 px-4">Approval</th>
                  <th className="py-3 px-4">Payment</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/10 bg-[#0B0B9A]">
                {filteredItems.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-10 text-center text-[#D9DCFF]/70">
                      No redemption requests found for this filter.
                    </td>
                  </tr>
                ) : (
                  filteredItems.map((item) => (
                    <tr key={item.id} className="hover:bg-white/5 transition-colors">
                      <td className="py-3 px-4">
                        <div className="font-mono font-black text-white">{item.payoutReference}</div>
                        <div className="text-[11px] text-[#D9DCFF]/70">{formatDate(item.createdAt)}</div>
                      </td>
                      <td className="py-3 px-4">
                        <div className="font-bold text-white">{item.playerName}</div>
                        <div className="text-[11px] text-[#D9DCFF]/75">{item.playerEmail || item.efootballId || '—'}</div>
                      </td>
                      <td className="py-3 px-4 font-mono font-black text-[#FFFF00]">
                        {formatInrFromPaise(item.amountPaise)}
                      </td>
                      <td className="py-3 px-4">
                        {item.upiId ? (
                          <button
                            type="button"
                            onClick={() => copyText(item.upiId!, item.id)}
                            className="inline-flex items-center gap-1.5 font-mono text-white hover:text-[#FFFF00] cursor-pointer"
                            title="Copy UPI ID"
                          >
                            <span>{item.upiId}</span>
                            {copiedId === item.id ? (
                              <Check className="h-3.5 w-3.5 text-emerald-300" />
                            ) : (
                              <Copy className="h-3.5 w-3.5 text-white/50" />
                            )}
                          </button>
                        ) : (
                          <span className="text-[#D9DCFF]/80 font-mono">{item.bankDetails || item.paymentMethodType}</span>
                        )}
                      </td>
                      <td className="py-3 px-4">{approvalBadge(item.approvalStatus)}</td>
                      <td className="py-3 px-4">
                        <div className="space-y-1">
                          {paymentBadge(item.paymentStatus)}
                          {item.utrReference && (
                            <div className="text-[10px] font-mono text-emerald-200/80">
                              UTR: {item.utrReference}
                            </div>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-4">
                        <div className="flex items-center justify-end gap-1.5 flex-wrap">
                          {item.approvalStatus === 'PENDING' && (
                            <>
                              <Button
                                size="sm"
                                onClick={() => openModal(item, 'approve')}
                                className="bg-sky-500 hover:bg-sky-400 text-slate-950 font-black text-[10px] uppercase rounded-lg h-7 px-2.5 cursor-pointer"
                              >
                                Approve
                              </Button>
                              <Button
                                size="sm"
                                onClick={() => openModal(item, 'reject')}
                                className="bg-rose-500 hover:bg-rose-400 text-white font-black text-[10px] uppercase rounded-lg h-7 px-2.5 cursor-pointer"
                              >
                                Reject
                              </Button>
                            </>
                          )}
                          {item.approvalStatus === 'APPROVED' && item.paymentStatus !== 'PAID' && (
                            <>
                              {item.paymentStatus !== 'PROCESSING' && (
                                <Button
                                  size="sm"
                                  disabled={actionLoading}
                                  onClick={() => handleMarkProcessing(item)}
                                  className="bg-indigo-400 hover:bg-indigo-300 text-slate-950 font-black text-[10px] uppercase rounded-lg h-7 px-2.5 cursor-pointer"
                                >
                                  Processing
                                </Button>
                              )}
                              <Button
                                size="sm"
                                onClick={() => openModal(item, 'mark_paid')}
                                className="bg-emerald-400 hover:bg-emerald-300 text-slate-950 font-black text-[10px] uppercase rounded-lg h-7 px-2.5 cursor-pointer"
                              >
                                Mark Paid
                              </Button>
                              <Button
                                size="sm"
                                onClick={() => openModal(item, 'reject')}
                                className="bg-rose-500/80 hover:bg-rose-500 text-white font-black text-[10px] uppercase rounded-lg h-7 px-2.5 cursor-pointer"
                              >
                                Reject
                              </Button>
                            </>
                          )}
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => openModal(item, 'details')}
                            className="border-white/25 text-white hover:bg-white/10 text-[10px] font-bold rounded-lg h-7 px-2.5 cursor-pointer"
                          >
                            <Eye className="h-3 w-3 mr-1" />
                            Details
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {/* Mobile / Tablet Cards */}
          <div className="lg:hidden space-y-3">
            {filteredItems.length === 0 ? (
              <p className="py-8 text-center text-xs text-[#D9DCFF]/70">No redemption requests found.</p>
            ) : (
              filteredItems.map((item) => (
                <div key={item.id} className="p-4 rounded-2xl bg-[#08088F] border border-white/15 space-y-3 text-xs">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="font-mono font-black text-white">{item.payoutReference}</div>
                      <div className="text-[11px] text-[#D9DCFF]/70">{formatDate(item.createdAt)}</div>
                    </div>
                    <span className="font-mono font-black text-base text-[#FFFF00]">
                      {formatInrFromPaise(item.amountPaise)}
                    </span>
                  </div>

                  <div className="space-y-1">
                    <div className="font-bold text-white">{item.playerName}</div>
                    <div className="text-[11px] text-[#D9DCFF]/75">{item.playerEmail || item.efootballId || '—'}</div>
                    <div className="font-mono text-[11px] text-white/90">
                      UPI/Method: {item.upiId || item.bankDetails || item.paymentMethodType}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-[10px] uppercase text-white/60">Approval:</span>
                    {approvalBadge(item.approvalStatus)}
                    <span className="text-[10px] uppercase text-white/60 ml-2">Payment:</span>
                    {paymentBadge(item.paymentStatus)}
                  </div>

                  <div className="flex flex-wrap gap-2 pt-1">
                    {item.approvalStatus === 'PENDING' && (
                      <>
                        <Button
                          size="sm"
                          onClick={() => openModal(item, 'approve')}
                          className="flex-1 bg-sky-500 text-slate-950 font-black text-[11px] uppercase rounded-xl h-8 cursor-pointer"
                        >
                          Approve
                        </Button>
                        <Button
                          size="sm"
                          onClick={() => openModal(item, 'reject')}
                          className="flex-1 bg-rose-500 text-white font-black text-[11px] uppercase rounded-xl h-8 cursor-pointer"
                        >
                          Reject
                        </Button>
                      </>
                    )}
                    {item.approvalStatus === 'APPROVED' && item.paymentStatus !== 'PAID' && (
                      <Button
                        size="sm"
                        onClick={() => openModal(item, 'mark_paid')}
                        className="flex-1 bg-emerald-400 text-slate-950 font-black text-[11px] uppercase rounded-xl h-8 cursor-pointer"
                      >
                        Mark Paid
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => openModal(item, 'details')}
                      className="border-white/25 text-white hover:bg-white/10 text-[11px] font-bold rounded-xl h-8 px-3 cursor-pointer"
                    >
                      Details
                    </Button>
                  </div>
                </div>
              ))
            )}
          </div>
        </CardContent>
      </Card>

      {/* Action / Detail Modal */}
      {selectedItem && modalMode && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-xs p-3 sm:p-5"
          onClick={() => !actionLoading && (setSelectedItem(null), setModalMode(null))}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-[#0B0B8B] border border-white/20 rounded-3xl w-full max-w-lg max-h-[90dvh] overflow-y-auto shadow-2xl p-5 sm:p-6 space-y-4 text-white"
          >
            <div className="flex items-start justify-between gap-2 border-b border-white/15 pb-3">
              <div>
                <h3 className="text-lg font-black font-display uppercase text-white">
                  {modalMode === 'approve'
                    ? 'Approve Redemption'
                    : modalMode === 'reject'
                    ? 'Reject & Refund Redemption'
                    : modalMode === 'mark_paid'
                    ? 'Mark Redemption Paid'
                    : 'Redemption Details'}
                </h3>
                <p className="text-xs font-mono text-[#FFFF00]">{selectedItem.payoutReference}</p>
              </div>
              <Button
                size="icon"
                variant="ghost"
                onClick={() => !actionLoading && (setSelectedItem(null), setModalMode(null))}
                className="text-white/70 hover:text-white rounded-xl"
              >
                <X className="h-5 w-5" />
              </Button>
            </div>

            <div className="p-4 rounded-2xl bg-[#1010C5] border border-white/15 text-xs space-y-1.5">
              <div className="flex justify-between">
                <span className="text-white/70">Player:</span>
                <strong>{selectedItem.playerName}</strong>
              </div>
              <div className="flex justify-between">
                <span className="text-white/70">Email / eFootball ID:</span>
                <span>{selectedItem.playerEmail || selectedItem.efootballId || '—'}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-white/70">Requested Amount:</span>
                <strong className="font-mono text-[#FFFF00]">{formatInrFromPaise(selectedItem.amountPaise)}</strong>
              </div>
              <div className="flex justify-between">
                <span className="text-white/70">UPI / Destination:</span>
                <span className="font-mono">{selectedItem.upiId || selectedItem.bankDetails || selectedItem.paymentMethodType}</span>
              </div>
              <div className="flex justify-between items-center pt-1">
                <span className="text-white/70">Approval Status:</span>
                {approvalBadge(selectedItem.approvalStatus)}
              </div>
              <div className="flex justify-between items-center">
                <span className="text-white/70">Payment Status:</span>
                {paymentBadge(selectedItem.paymentStatus)}
              </div>
              {selectedItem.utrReference && (
                <div className="flex justify-between pt-1">
                  <span className="text-white/70">UTR Reference:</span>
                  <span className="font-mono text-emerald-300">{selectedItem.utrReference}</span>
                </div>
              )}
              {selectedItem.failureReason && (
                <div className="pt-2 border-t border-white/10 text-rose-200">
                  <strong>Rejection Reason:</strong> {selectedItem.failureReason}
                </div>
              )}
              {selectedItem.approvedAt && (
                <div className="text-[11px] text-white/65 pt-1">
                  Approved: {formatDate(selectedItem.approvedAt)}
                </div>
              )}
              {selectedItem.paidAt && (
                <div className="text-[11px] text-emerald-200/80">
                  Paid: {formatDate(selectedItem.paidAt)}
                </div>
              )}
            </div>

            {actionError && (
              <div className="p-3 rounded-xl bg-rose-500/20 border border-rose-400/40 text-xs font-bold text-rose-200 flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>{actionError}</span>
              </div>
            )}

            {modalMode === 'mark_paid' && (
              <div className="space-y-1.5">
                <label className="text-[11px] font-black uppercase text-[#D9DCFF]">
                  Mandatory UTR / Bank Transaction Reference
                </label>
                <Input
                  value={utrInput}
                  onChange={(e) => setUtrInput(e.target.value)}
                  placeholder="Enter UPI / NEFT UTR reference"
                  className="bg-[#08088F] border-white/20 text-white font-mono h-10 rounded-xl"
                />
              </div>
            )}

            {modalMode === 'reject' && (
              <div className="space-y-2">
                <label className="text-[11px] font-black uppercase text-rose-200">
                  Mandatory Rejection Reason (Returns Locked Funds to Player Wallet)
                </label>
                <Input
                  value={rejectionReason}
                  onChange={(e) => setRejectionReason(e.target.value)}
                  placeholder="Explain why this redemption is rejected..."
                  className="bg-[#08088F] border-white/20 text-white h-10 rounded-xl text-xs"
                />
              </div>
            )}

            {modalMode !== 'details' && (
              <div className="space-y-1.5">
                <label className="text-[11px] font-black uppercase text-[#D9DCFF]">
                  Optional Admin Notes
                </label>
                <Input
                  value={adminNotes}
                  onChange={(e) => setAdminNotes(e.target.value)}
                  placeholder="Internal verification notes"
                  className="bg-[#08088F] border-white/20 text-white h-10 rounded-xl text-xs"
                />
              </div>
            )}

            <div className="flex flex-col-reverse sm:flex-row gap-2.5 pt-2">
              <Button
                type="button"
                variant="outline"
                disabled={actionLoading}
                onClick={() => (setSelectedItem(null), setModalMode(null))}
                className="flex-1 rounded-xl border-white/30 text-white hover:bg-white/10 h-10 text-xs font-black uppercase cursor-pointer"
              >
                {modalMode === 'details' ? 'Close' : 'Cancel'}
              </Button>
              {modalMode !== 'details' && (
                <Button
                  type="button"
                  disabled={actionLoading}
                  onClick={handleConfirmAction}
                  className={`flex-1 rounded-xl h-10 text-xs font-black uppercase cursor-pointer ${
                    modalMode === 'reject'
                      ? 'bg-rose-500 hover:bg-rose-400 text-white'
                      : modalMode === 'mark_paid'
                      ? 'bg-emerald-400 hover:bg-emerald-300 text-slate-950'
                      : 'bg-[#FFFF00] hover:bg-yellow-300 text-[#08088F]'
                  }`}
                >
                  {actionLoading ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : modalMode === 'approve' ? (
                    'Confirm Approval'
                  ) : modalMode === 'reject' ? (
                    'Confirm Rejection'
                  ) : (
                    'Confirm Paid'
                  )}
                </Button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
