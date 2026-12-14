'use client';

import React, { useState, useMemo, useTransition } from 'react';
import {
  Wallet,
  Search,
  RefreshCw,
  PlusCircle,
  MinusCircle,
  CheckCircle2,
  AlertTriangle,
  History,
  ShieldCheck,
  X,
  Loader2,
  User,
  Lock,
  ArrowUpRight,
  ArrowDownRight,
} from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import {
  adminAdjustPlayerWalletAction,
  getAdminPlayerWalletDetailAction,
  getAdminPlayerWalletsAction,
} from '@/app/actions/adminWalletRedemptionActions';
import type {
  AdminPlayerWalletDetail,
  AdminPlayerWalletRow,
  AdminPlayerWalletsOverview,
} from '@/services/adminWalletRedemptionService';
import { formatDate } from '@/lib/utils';

interface AdminPlayerWalletsDeskProps {
  initialOverview: AdminPlayerWalletsOverview;
  currentAdminId: string;
}

function formatInrFromPaise(paise: number): string {
  return `₹${(paise / 100).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export default function AdminPlayerWalletsDesk({
  initialOverview,
  currentAdminId,
}: AdminPlayerWalletsDeskProps) {
  const [players, setPlayers] = useState<AdminPlayerWalletRow[]>(initialOverview.players);
  const [summary, setSummary] = useState(initialOverview.summary);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'with_balance' | 'active' | 'restricted'>('all');
  const [isRefreshing, startRefresh] = useTransition();

  // Detail modal / drawer state
  const [selectedDetail, setSelectedDetail] = useState<AdminPlayerWalletDetail | null>(null);
  const [loadingDetailUserId, setLoadingDetailUserId] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<'adjust' | 'transactions' | 'audit'>('adjust');

  // Adjustment form state
  const [direction, setDirection] = useState<'credit' | 'debit'>('credit');
  const [amountInput, setAmountInput] = useState('');
  const [reasonInput, setReasonInput] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  // Explicit confirmation & receipt state
  const [pendingConfirm, setPendingConfirm] = useState<{
    direction: 'credit' | 'debit';
    amountPaise: number;
    amountInr: number;
    reason: string;
    previousBalancePaise: number;
    projectedBalancePaise: number;
    idempotencyKey: string;
  } | null>(null);
  const [submittingAdj, setSubmittingAdj] = useState(false);
  const [receipt, setReceipt] = useState<{
    transactionRef: string;
    transactionType: string;
    amountPaise: number;
    balanceBeforePaise: number;
    balanceAfterPaise: number;
    reason: string;
    adminId: string;
    timestamp: string;
    idempotent: boolean;
  } | null>(null);

  const filteredPlayers = useMemo(() => {
    const q = search.trim().toLowerCase();
    return players.filter((p) => {
      if (statusFilter === 'active' && p.walletStatus !== 'active') return false;
      if (statusFilter === 'restricted' && p.walletStatus === 'active') return false;
      if (statusFilter === 'with_balance' && p.availableBalancePaise <= 0 && p.lockedBalancePaise <= 0) {
        return false;
      }
      if (!q) return true;
      return (
        p.displayName.toLowerCase().includes(q) ||
        (p.email && p.email.toLowerCase().includes(q)) ||
        (p.efootballId && p.efootballId.toLowerCase().includes(q)) ||
        p.userId.toLowerCase().includes(q)
      );
    });
  }, [players, search, statusFilter]);

  const reloadDirectory = () => {
    startRefresh(async () => {
      const res = await getAdminPlayerWalletsAction();
      if (res.success && res.data) {
        setPlayers(res.data.players);
        setSummary(res.data.summary);
      }
    });
  };

  const openPlayerWallet = async (userId: string) => {
    setLoadingDetailUserId(userId);
    setFormError(null);
    setPendingConfirm(null);
    setReceipt(null);
    setAmountInput('');
    setReasonInput('');
    setDirection('credit');
    setDetailTab('adjust');

    const res = await getAdminPlayerWalletDetailAction(userId);
    setLoadingDetailUserId(null);
    if (res.success && res.data) {
      setSelectedDetail(res.data);
    } else {
      alert(res.error || 'Failed to load player wallet details.');
    }
  };

  const handlePrepareConfirmation = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedDetail) return;
    setFormError(null);
    setReceipt(null);

    const rawAmt = amountInput.trim();
    if (!/^\d+(?:\.\d{1,2})?$/.test(rawAmt)) {
      setFormError('Enter a valid positive amount with up to 2 decimal places.');
      return;
    }

    const amtInr = Number(rawAmt);
    if (!Number.isFinite(amtInr) || amtInr <= 0) {
      setFormError('Adjustment amount must be greater than ₹0.');
      return;
    }

    const amountPaise = Math.round(amtInr * 100);
    if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0 || amountPaise > 9999999999) {
      setFormError('Amount exceeds maximum precision bounds.');
      return;
    }

    const cleanReason = reasonInput.trim();
    if (cleanReason.length < 3) {
      setFormError('Mandatory reason is required (minimum 3 characters).');
      return;
    }

    const prevPaise = selectedDetail.player.availableBalancePaise;
    if (direction === 'debit' && amountPaise > prevPaise) {
      setFormError(
        `Insufficient wallet balance. Available is ${formatInrFromPaise(prevPaise)}, cannot debit ${formatInrFromPaise(amountPaise)}.`
      );
      return;
    }

    const projected = direction === 'credit' ? prevPaise + amountPaise : prevPaise - amountPaise;
    const idempotencyKey = `adm-pw-${currentAdminId.slice(0, 8)}-${selectedDetail.player.userId.slice(0, 8)}-${crypto.randomUUID()}`;

    setPendingConfirm({
      direction,
      amountPaise,
      amountInr: amountPaise / 100,
      reason: cleanReason,
      previousBalancePaise: prevPaise,
      projectedBalancePaise: projected,
      idempotencyKey,
    });
  };

  const handleExecuteConfirmedAdjustment = async () => {
    if (!selectedDetail || !pendingConfirm || submittingAdj) return;
    setSubmittingAdj(true);
    setFormError(null);

    try {
      const res = await adminAdjustPlayerWalletAction({
        targetUserId: selectedDetail.player.userId,
        direction: pendingConfirm.direction,
        amountInr: pendingConfirm.amountInr,
        reason: pendingConfirm.reason,
        idempotencyKey: pendingConfirm.idempotencyKey,
      });

      if (!res.success) {
        setFormError(res.error || 'Wallet adjustment failed.');
        return;
      }

      setReceipt({
        transactionRef: res.transactionRef,
        transactionType: res.transactionType,
        amountPaise: res.amountPaise,
        balanceBeforePaise: res.balanceBeforePaise,
        balanceAfterPaise: res.balanceAfterPaise,
        reason: res.reason,
        adminId: res.adminId,
        timestamp: res.timestamp,
        idempotent: res.idempotent,
      });
      setPendingConfirm(null);
      setAmountInput('');
      setReasonInput('');

      // Refresh both player detail and master directory
      const [detailRes, listRes] = await Promise.all([
        getAdminPlayerWalletDetailAction(selectedDetail.player.userId),
        getAdminPlayerWalletsAction(),
      ]);
      if (detailRes.success && detailRes.data) {
        setSelectedDetail(detailRes.data);
      }
      if (listRes.success && listRes.data) {
        setPlayers(listRes.data.players);
        setSummary(listRes.data.summary);
      }
    } finally {
      setSubmittingAdj(false);
    }
  };

  return (
    <div className="space-y-6 text-white">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-[#1010C5] border border-white/15 rounded-3xl p-5 sm:p-6 shadow-xl">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Badge className="bg-[#FFFF00] text-[#08088F] font-black text-[10px] uppercase tracking-wider px-3 py-0.5 rounded-full">
              Finance Control
            </Badge>
            <span className="text-[11px] font-bold text-[#D9DCFF]/80 uppercase tracking-wider">
              Atomic Wallet Ledger
            </span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-black font-display uppercase tracking-tight text-white">
            Player Wallets
          </h1>
          <p className="text-xs sm:text-sm text-[#D9DCFF]/85">
            Inspect player balances, audit transaction ledgers, and execute verified manual Credit / Debit adjustments.
          </p>
        </div>

        <Button
          onClick={reloadDirectory}
          disabled={isRefreshing}
          className="bg-[#FFFF00] hover:bg-yellow-300 text-[#08088F] font-black text-xs uppercase rounded-2xl h-10 px-4 gap-2 self-start sm:self-center shrink-0 cursor-pointer"
        >
          <RefreshCw className={`h-4 w-4 ${isRefreshing ? 'animate-spin' : ''}`} />
          <span>Refresh Wallets</span>
        </Button>
      </div>

      {/* KPI Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <Card className="bg-[#1010C5] border-white/15 rounded-2xl text-white shadow-lg">
          <CardContent className="p-4 space-y-1">
            <div className="flex items-center justify-between text-xs text-[#D9DCFF]/80 font-bold uppercase">
              <span>Registered Players</span>
              <User className="h-4 w-4 text-[#FFFF00]" />
            </div>
            <p className="text-2xl font-black font-mono text-white">{summary.totalPlayers}</p>
            <p className="text-[11px] text-[#D9DCFF]/70">{summary.walletsWithBalance} with active balance</p>
          </CardContent>
        </Card>

        <Card className="bg-[#1010C5] border-white/15 rounded-2xl text-white shadow-lg">
          <CardContent className="p-4 space-y-1">
            <div className="flex items-center justify-between text-xs text-[#D9DCFF]/80 font-bold uppercase">
              <span>Total Available Liability</span>
              <Wallet className="h-4 w-4 text-emerald-400" />
            </div>
            <p className="text-2xl font-black font-mono text-emerald-300">
              {formatInrFromPaise(summary.totalAvailablePaise)}
            </p>
            <p className="text-[11px] text-[#D9DCFF]/70">Spendable &amp; redeemable player funds</p>
          </CardContent>
        </Card>

        <Card className="bg-[#1010C5] border-white/15 rounded-2xl text-white shadow-lg">
          <CardContent className="p-4 space-y-1">
            <div className="flex items-center justify-between text-xs text-[#D9DCFF]/80 font-bold uppercase">
              <span>Total Locked Funds</span>
              <Lock className="h-4 w-4 text-amber-300" />
            </div>
            <p className="text-2xl font-black font-mono text-amber-300">
              {formatInrFromPaise(summary.totalLockedPaise)}
            </p>
            <p className="text-[11px] text-[#D9DCFF]/70">Escrowed / pending redemptions</p>
          </CardContent>
        </Card>

        <Card className="bg-[#1010C5] border-white/15 rounded-2xl text-white shadow-lg">
          <CardContent className="p-4 space-y-1">
            <div className="flex items-center justify-between text-xs text-[#D9DCFF]/80 font-bold uppercase">
              <span>Restricted Wallets</span>
              <ShieldCheck className="h-4 w-4 text-rose-300" />
            </div>
            <p className="text-2xl font-black font-mono text-white">{summary.restrictedWallets}</p>
            <p className="text-[11px] text-[#D9DCFF]/70">Frozen or suspended wallets</p>
          </CardContent>
        </Card>
      </div>

      {/* Filters & Search */}
      <Card className="bg-[#1010C5] border-white/15 rounded-3xl text-white shadow-xl">
        <CardContent className="p-4 sm:p-5 space-y-4">
          <div className="flex flex-col md:flex-row gap-3 md:items-center justify-between">
            <div className="relative flex-1 max-w-md">
              <Search className="h-4 w-4 text-white/50 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search by username, email, or eFootball ID..."
                className="pl-10 bg-[#08088F] border-white/20 text-white placeholder:text-white/50 rounded-2xl h-10 text-xs"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {(['all', 'with_balance', 'active', 'restricted'] as const).map((tab) => (
                <Button
                  key={tab}
                  size="sm"
                  variant="ghost"
                  onClick={() => setStatusFilter(tab)}
                  className={`rounded-full text-xs font-black uppercase px-3.5 h-8 cursor-pointer ${
                    statusFilter === tab
                      ? 'bg-[#FFFF00] text-[#08088F]'
                      : 'bg-[#08088F] text-[#D9DCFF] border border-white/15 hover:bg-white/10'
                  }`}
                >
                  {tab === 'all'
                    ? 'All Players'
                    : tab === 'with_balance'
                    ? 'With Balance'
                    : tab === 'active'
                    ? 'Active'
                    : 'Restricted'}
                </Button>
              ))}
            </div>
          </div>

          {/* Desktop Table */}
          <div className="hidden md:block overflow-x-auto rounded-2xl border border-white/10">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#08088F] text-[#FFFF00] uppercase text-[10px] font-black tracking-wider">
                <tr>
                  <th className="py-3 px-4">Player</th>
                  <th className="py-3 px-4">eFootball ID</th>
                  <th className="py-3 px-4">Available</th>
                  <th className="py-3 px-4">Locked</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4">Last Updated</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/10 bg-[#0B0B9A]">
                {filteredPlayers.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-10 text-center text-[#D9DCFF]/70">
                      No player wallets match your search/filter.
                    </td>
                  </tr>
                ) : (
                  filteredPlayers.map((p) => (
                    <tr key={p.userId} className="hover:bg-white/5 transition-colors">
                      <td className="py-3 px-4">
                        <div className="font-bold text-white">{p.displayName}</div>
                        <div className="text-[11px] text-[#D9DCFF]/70">{p.email || p.userId.slice(0, 8)}</div>
                      </td>
                      <td className="py-3 px-4 font-mono text-[#D9DCFF]">
                        {p.efootballId || '—'}
                      </td>
                      <td className="py-3 px-4 font-mono font-black text-emerald-300">
                        {formatInrFromPaise(p.availableBalancePaise)}
                      </td>
                      <td className="py-3 px-4 font-mono font-bold text-amber-300">
                        <div>{formatInrFromPaise(p.lockedBalancePaise)}</div>
                        {p.openRedemptionsCount > 0 && (
                          <div className="text-[10px] text-[#D9DCFF]/75 font-sans">
                            {p.openRedemptionsCount} open redeem{p.openRedemptionsCount > 1 ? 's' : ''}
                            {p.lockedBalancePaise === p.openRedemptionsPaise ? ' (Matched)' : ' (Check)'}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        <Badge
                          className={`text-[10px] font-black uppercase rounded-full border-0 ${
                            p.walletStatus === 'active'
                              ? 'bg-emerald-500/20 text-emerald-300'
                              : 'bg-rose-500/20 text-rose-300'
                          }`}
                        >
                          {p.walletStatus}
                        </Badge>
                      </td>
                      <td className="py-3 px-4 text-[#D9DCFF]/75">
                        {p.updatedAt ? formatDate(p.updatedAt) : 'Not initialized'}
                      </td>
                      <td className="py-3 px-4 text-right">
                        <Button
                          size="sm"
                          onClick={() => openPlayerWallet(p.userId)}
                          disabled={loadingDetailUserId === p.userId}
                          className="bg-[#FFFF00] hover:bg-yellow-300 text-[#08088F] font-black text-[11px] uppercase rounded-xl h-8 px-3 cursor-pointer"
                        >
                          {loadingDetailUserId === p.userId ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            'Manage & Adjust'
                          )}
                        </Button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {/* Mobile Cards */}
          <div className="md:hidden space-y-3">
            {filteredPlayers.length === 0 ? (
              <p className="py-8 text-center text-xs text-[#D9DCFF]/70">
                No player wallets match your filter.
              </p>
            ) : (
              filteredPlayers.map((p) => (
                <div
                  key={p.userId}
                  className="p-4 rounded-2xl bg-[#08088F] border border-white/15 space-y-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-black text-white text-sm truncate">{p.displayName}</div>
                      <div className="text-[11px] text-[#D9DCFF]/75 truncate">{p.email || 'No email'}</div>
                      <div className="text-[11px] font-mono text-[#FFFF00]/90 mt-0.5">
                        {p.efootballId || 'No eFootball ID'}
                      </div>
                    </div>
                    <Badge
                      className={`text-[10px] font-black uppercase rounded-full shrink-0 border-0 ${
                        p.walletStatus === 'active'
                          ? 'bg-emerald-500/20 text-emerald-300'
                          : 'bg-rose-500/20 text-rose-300'
                      }`}
                    >
                      {p.walletStatus}
                    </Badge>
                  </div>

                  <div className="grid grid-cols-2 gap-2 text-xs bg-[#1010C5] p-3 rounded-xl border border-white/10">
                    <div>
                      <span className="text-[10px] uppercase text-[#D9DCFF]/70 block">Available</span>
                      <span className="font-mono font-black text-emerald-300">
                        {formatInrFromPaise(p.availableBalancePaise)}
                      </span>
                    </div>
                    <div>
                      <span className="text-[10px] uppercase text-[#D9DCFF]/70 block">Locked</span>
                      <span className="font-mono font-bold text-amber-300">
                        {formatInrFromPaise(p.lockedBalancePaise)}
                      </span>
                    </div>
                  </div>

                  <Button
                    size="sm"
                    onClick={() => openPlayerWallet(p.userId)}
                    disabled={loadingDetailUserId === p.userId}
                    className="w-full bg-[#FFFF00] hover:bg-yellow-300 text-[#08088F] font-black text-xs uppercase rounded-xl h-9 cursor-pointer"
                  >
                    {loadingDetailUserId === p.userId ? 'Loading...' : 'Manage Wallet & Ledger'}
                  </Button>
                </div>
              ))
            )}
          </div>
        </CardContent>
      </Card>

      {/* Player Wallet Management & Adjustment Modal */}
      {selectedDetail && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-xs p-3 sm:p-5"
          onClick={() => !submittingAdj && setSelectedDetail(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-[#0B0B8B] border border-white/20 rounded-3xl w-full max-w-3xl max-h-[92dvh] overflow-y-auto shadow-2xl p-5 sm:p-6 space-y-5 text-white"
          >
            {/* Modal Header */}
            <div className="flex items-start justify-between gap-3 border-b border-white/15 pb-4">
              <div>
                <h2 className="text-xl font-black font-display uppercase text-white">
                  {selectedDetail.player.displayName}
                </h2>
                <p className="text-xs text-[#D9DCFF]/80">
                  {selectedDetail.player.email || 'No email'} &bull;{' '}
                  <span className="font-mono text-[#FFFF00]">
                    {selectedDetail.player.efootballId || 'No eFootball ID'}
                  </span>
                </p>
                <p className="text-[10px] font-mono text-white/50 mt-0.5">
                  User ID: {selectedDetail.player.userId}
                </p>
              </div>
              <Button
                size="icon"
                variant="ghost"
                onClick={() => !submittingAdj && setSelectedDetail(null)}
                className="text-white/70 hover:text-white hover:bg-white/10 rounded-xl"
              >
                <X className="h-5 w-5" />
              </Button>
            </div>

            {/* Balance Breakdown */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="p-3.5 rounded-2xl bg-[#1010C5] border border-white/15">
                <span className="text-[10px] uppercase font-bold text-[#D9DCFF]/70 block">Available</span>
                <span className="text-lg font-black font-mono text-emerald-300">
                  {formatInrFromPaise(selectedDetail.player.availableBalancePaise)}
                </span>
              </div>
              <div className="p-3.5 rounded-2xl bg-[#1010C5] border border-white/15">
                <span className="text-[10px] uppercase font-bold text-[#D9DCFF]/70 block">Locked (Redemptions)</span>
                <span className="text-lg font-black font-mono text-amber-300">
                  {formatInrFromPaise(selectedDetail.player.lockedBalancePaise)}
                </span>
                {selectedDetail.player.openRedemptionsCount > 0 && (
                  <span className="text-[10px] text-[#D9DCFF]/75 block mt-0.5">
                    {selectedDetail.player.openRedemptionsCount} open ({formatInrFromPaise(selectedDetail.player.openRedemptionsPaise)})
                  </span>
                )}
              </div>
              <div className="p-3.5 rounded-2xl bg-[#1010C5] border border-white/15">
                <span className="text-[10px] uppercase font-bold text-[#D9DCFF]/70 block">Total Deposited</span>
                <span className="text-lg font-black font-mono text-white">
                  {formatInrFromPaise(selectedDetail.player.totalDepositedPaise)}
                </span>
              </div>
              <div className="p-3.5 rounded-2xl bg-[#1010C5] border border-white/15">
                <span className="text-[10px] uppercase font-bold text-[#D9DCFF]/70 block">Total Spent</span>
                <span className="text-lg font-black font-mono text-white">
                  {formatInrFromPaise(selectedDetail.player.totalSpentPaise)}
                </span>
              </div>
            </div>

            {/* Detail Sub-tabs */}
            <div className="flex flex-wrap gap-2 border-b border-white/15 pb-3">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setDetailTab('adjust')}
                className={`rounded-full text-xs font-black uppercase px-4 h-8 cursor-pointer ${
                  detailTab === 'adjust' ? 'bg-[#FFFF00] text-[#08088F]' : 'bg-[#1010C5] text-[#D9DCFF]'
                }`}
              >
                Credit / Debit Wallet
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setDetailTab('transactions')}
                className={`rounded-full text-xs font-black uppercase px-4 h-8 cursor-pointer ${
                  detailTab === 'transactions' ? 'bg-[#FFFF00] text-[#08088F]' : 'bg-[#1010C5] text-[#D9DCFF]'
                }`}
              >
                Transaction History ({selectedDetail.transactions.length})
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setDetailTab('audit')}
                className={`rounded-full text-xs font-black uppercase px-4 h-8 cursor-pointer ${
                  detailTab === 'audit' ? 'bg-[#FFFF00] text-[#08088F]' : 'bg-[#1010C5] text-[#D9DCFF]'
                }`}
              >
                Admin Audit ({selectedDetail.auditLogs.length})
              </Button>
            </div>

            {/* Tab 1: Adjustment Form */}
            {detailTab === 'adjust' && (
              <div className="space-y-4">
                {receipt && (
                  <div className="p-4 rounded-2xl bg-emerald-500/15 border border-emerald-400/40 space-y-2 text-xs">
                    <div className="flex items-center gap-2 font-black text-emerald-300 uppercase">
                      <CheckCircle2 className="h-4 w-4" />
                      <span>
                        Wallet Adjustment Recorded ({receipt.transactionType})
                        {receipt.idempotent ? ' — Idempotent Replay' : ''}
                      </span>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 font-mono">
                      <div>
                        <span className="text-white/60 block text-[10px]">Previous Balance</span>
                        <strong>{formatInrFromPaise(receipt.balanceBeforePaise)}</strong>
                      </div>
                      <div>
                        <span className="text-white/60 block text-[10px]">Adjustment Amount</span>
                        <strong>
                          {receipt.transactionType === 'ADMIN_CREDIT' ? '+' : '-'}
                          {formatInrFromPaise(receipt.amountPaise)}
                        </strong>
                      </div>
                      <div>
                        <span className="text-white/60 block text-[10px]">Updated Balance</span>
                        <strong className="text-[#FFFF00]">{formatInrFromPaise(receipt.balanceAfterPaise)}</strong>
                      </div>
                    </div>
                    <div className="text-[11px] text-white/80 space-y-0.5 pt-1 border-t border-emerald-400/20">
                      <div>Ref: <span className="font-mono">{receipt.transactionRef}</span></div>
                      <div>Reason: {receipt.reason}</div>
                      <div>Admin ID: <span className="font-mono">{receipt.adminId}</span> &bull; {formatDate(receipt.timestamp)}</div>
                    </div>
                  </div>
                )}

                {formError && (
                  <div className="p-3.5 rounded-2xl bg-rose-500/20 border border-rose-400/40 text-xs font-bold text-rose-200 flex items-center gap-2">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <span>{formError}</span>
                  </div>
                )}

                {pendingConfirm ? (
                  <div className="p-5 rounded-2xl bg-[#1010C5] border-2 border-[#FFFF00]/60 space-y-4">
                    <div className="flex items-center gap-2 text-[#FFFF00] font-black text-sm uppercase">
                      <AlertTriangle className="h-5 w-5" />
                      <span>Confirm Wallet {pendingConfirm.direction === 'credit' ? 'Credit' : 'Debit'}</span>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 p-3.5 rounded-xl bg-[#08088F] border border-white/15 text-xs font-mono">
                      <div>
                        <span className="text-white/60 text-[10px] uppercase block">Previous Balance</span>
                        <span className="text-sm font-black text-white">
                          {formatInrFromPaise(pendingConfirm.previousBalancePaise)}
                        </span>
                      </div>
                      <div>
                        <span className="text-white/60 text-[10px] uppercase block">Adjustment</span>
                        <span
                          className={`text-sm font-black ${
                            pendingConfirm.direction === 'credit' ? 'text-emerald-300' : 'text-rose-300'
                          }`}
                        >
                          {pendingConfirm.direction === 'credit' ? '+' : '-'}
                          {formatInrFromPaise(pendingConfirm.amountPaise)}
                        </span>
                      </div>
                      <div>
                        <span className="text-white/60 text-[10px] uppercase block">Updated Balance</span>
                        <span className="text-sm font-black text-[#FFFF00]">
                          {formatInrFromPaise(pendingConfirm.projectedBalancePaise)}
                        </span>
                      </div>
                    </div>
                    <div className="text-xs text-[#D9DCFF] space-y-1">
                      <div><strong>Transaction Type:</strong> {pendingConfirm.direction === 'credit' ? 'ADMIN_CREDIT' : 'ADMIN_DEBIT'}</div>
                      <div><strong>Reason:</strong> {pendingConfirm.reason}</div>
                      <div><strong>Admin ID:</strong> <span className="font-mono">{currentAdminId}</span></div>
                    </div>
                    <div className="flex flex-col-reverse sm:flex-row gap-2.5 pt-2">
                      <Button
                        type="button"
                        variant="outline"
                        disabled={submittingAdj}
                        onClick={() => setPendingConfirm(null)}
                        className="flex-1 rounded-xl border-white/30 text-white hover:bg-white/10 h-10 text-xs font-black uppercase cursor-pointer"
                      >
                        Cancel &amp; Edit
                      </Button>
                      <Button
                        type="button"
                        disabled={submittingAdj}
                        onClick={handleExecuteConfirmedAdjustment}
                        className="flex-1 rounded-xl bg-[#FFFF00] hover:bg-yellow-300 text-[#08088F] h-10 text-xs font-black uppercase cursor-pointer"
                      >
                        {submittingAdj ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          `Confirm ${pendingConfirm.direction.toUpperCase()}`
                        )}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <form onSubmit={handlePrepareConfirmation} className="p-4 sm:p-5 rounded-2xl bg-[#1010C5] border border-white/15 space-y-4">
                    <div className="grid grid-cols-2 gap-2.5">
                      <Button
                        type="button"
                        onClick={() => setDirection('credit')}
                        className={`h-10 rounded-xl font-black text-xs uppercase gap-1.5 cursor-pointer ${
                          direction === 'credit'
                            ? 'bg-emerald-500 hover:bg-emerald-400 text-slate-950'
                            : 'bg-[#08088F] text-white/75 border border-white/15 hover:bg-white/10'
                        }`}
                      >
                        <PlusCircle className="h-4 w-4" />
                        <span>Credit (+)</span>
                      </Button>
                      <Button
                        type="button"
                        onClick={() => setDirection('debit')}
                        className={`h-10 rounded-xl font-black text-xs uppercase gap-1.5 cursor-pointer ${
                          direction === 'debit'
                            ? 'bg-rose-500 hover:bg-rose-400 text-white'
                            : 'bg-[#08088F] text-white/75 border border-white/15 hover:bg-white/10'
                        }`}
                      >
                        <MinusCircle className="h-4 w-4" />
                        <span>Debit (-)</span>
                      </Button>
                    </div>

                    <div className="space-y-1.5">
                      <label className="text-[11px] font-black uppercase text-[#D9DCFF]">
                        Adjustment Amount (₹ INR)
                      </label>
                      <Input
                        type="number"
                        step="0.01"
                        min="0.01"
                        required
                        value={amountInput}
                        onChange={(e) => setAmountInput(e.target.value)}
                        placeholder="e.g. 100.00"
                        className="bg-[#08088F] border-white/20 text-white font-mono h-10 rounded-xl"
                      />
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {[10, 50, 100, 250, 500].map((preset) => (
                          <button
                            key={preset}
                            type="button"
                            onClick={() => setAmountInput(String(preset))}
                            className="px-2.5 py-1 rounded-lg bg-[#08088F] border border-white/15 text-[10px] font-mono font-bold text-[#FFFF00] hover:bg-white/10 cursor-pointer"
                          >
                            ₹{preset}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <label className="text-[11px] font-black uppercase text-[#D9DCFF]">
                        Mandatory Adjustment Reason
                      </label>
                      <Input
                        type="text"
                        required
                        minLength={3}
                        value={reasonInput}
                        onChange={(e) => setReasonInput(e.target.value)}
                        placeholder="e.g. Manual tournament bonus / erroneous deposit reversal"
                        className="bg-[#08088F] border-white/20 text-white h-10 rounded-xl text-xs"
                      />
                    </div>

                    <Button
                      type="submit"
                      className="w-full bg-[#FFFF00] hover:bg-yellow-300 text-[#08088F] font-black text-xs uppercase rounded-xl h-11 cursor-pointer"
                    >
                      Review &amp; Confirm Adjustment
                    </Button>
                  </form>
                )}
              </div>
            )}

            {/* Tab 2: Transaction History */}
            {detailTab === 'transactions' && (
              <div className="space-y-2 max-h-80 overflow-y-auto pr-1">
                {selectedDetail.transactions.length === 0 ? (
                  <p className="py-8 text-center text-xs text-[#D9DCFF]/70">No wallet transactions recorded yet.</p>
                ) : (
                  selectedDetail.transactions.map((tx) => {
                    const isOutflow =
                      tx.transactionType.includes('DEBIT') ||
                      tx.transactionType.includes('ENTRY_FEE') ||
                      tx.transactionType === 'PAYOUT_COMPLETED' ||
                      tx.transactionType === 'MATCH_ESCROW_LOCK';
                    return (
                      <div
                        key={tx.id}
                        className="p-3 rounded-2xl bg-[#1010C5] border border-white/10 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                      >
                        <div className="space-y-0.5 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-mono font-bold text-white">{tx.transactionRef}</span>
                            <Badge className="bg-[#08088F] text-[#FFFF00] border border-white/15 text-[10px]">
                              {tx.transactionType}
                            </Badge>
                          </div>
                          <p className="text-[#D9DCFF]/85 break-words">{tx.description}</p>
                          <p className="text-[10px] text-white/50">
                            {formatDate(tx.createdAt)}
                            {tx.createdBy ? ` • Actor: ${tx.createdBy}` : ''}
                          </p>
                        </div>
                        <div className="text-left sm:text-right shrink-0 font-mono">
                          <div
                            className={`font-black flex sm:justify-end items-center gap-1 ${
                              isOutflow ? 'text-rose-300' : 'text-emerald-300'
                            }`}
                          >
                            {isOutflow ? (
                              <ArrowDownRight className="h-3.5 w-3.5" />
                            ) : (
                              <ArrowUpRight className="h-3.5 w-3.5" />
                            )}
                            <span>{formatInrFromPaise(tx.amountPaise)}</span>
                          </div>
                          {tx.balanceAfterPaise !== null && (
                            <span className="text-[10px] text-[#D9DCFF]/70 block">
                              Bal after: {formatInrFromPaise(tx.balanceAfterPaise)}
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )}

            {/* Tab 3: Admin Audit Trail */}
            {detailTab === 'audit' && (
              <div className="space-y-2 max-h-80 overflow-y-auto pr-1">
                {selectedDetail.auditLogs.length === 0 ? (
                  <p className="py-8 text-center text-xs text-[#D9DCFF]/70">No manual wallet adjustment audit logs yet.</p>
                ) : (
                  selectedDetail.auditLogs.map((a) => (
                    <div
                      key={a.id}
                      className="p-3 rounded-2xl bg-[#1010C5] border border-white/10 space-y-1 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <Badge className="bg-[#FFFF00] text-[#08088F] font-black text-[10px] uppercase">
                          {a.action}
                        </Badge>
                        <span className="text-[10px] text-[#D9DCFF]/70">{formatDate(a.createdAt)}</span>
                      </div>
                      <p className="text-white font-semibold">{a.reason || 'No reason'}</p>
                      <p className="text-[10px] font-mono text-white/60">Admin ID: {a.adminId}</p>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
