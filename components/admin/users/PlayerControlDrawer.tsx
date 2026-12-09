'use client';

import React, { useState, useTransition } from 'react';
import {
  X,
  ShieldAlert,
  Wallet,
  Lock,
  Unlock,
  CheckCircle2,
  AlertTriangle,
  History,
  DollarSign,
  Ban,
  Clock,
  Loader2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import type { PlayerFinancialProfileDetail } from '@/types/adminControls';
import { updateUserRestrictionsAction } from '@/app/actions/adminUserControlActions';
import {
  executeOrQueueWalletAdjustmentAction,
  updatePlayerWalletControlsAction,
} from '@/app/actions/adminFinancialActions';
import { formatDate } from '@/lib/utils';

interface PlayerControlDrawerProps {
  detail: PlayerFinancialProfileDetail;
  canManageWallet: boolean;
  onClose: () => void;
  onRefresh: () => void;
}

export default function PlayerControlDrawer({
  detail,
  canManageWallet,
  onClose,
  onRefresh,
}: PlayerControlDrawerProps) {
  const { user, transactions, deposits, payouts, restrictionHistory, discrepancy } = detail;
  const [tab, setTab] = useState<'restrictions' | 'wallet' | 'ledger' | 'history'>('restrictions');
  const [isPending, startTransition] = useTransition();
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; msg: string } | null>(null);

  // Account restrictions form state
  const [accountStatus, setAccountStatus] = useState<'active' | 'suspended' | 'disabled'>(user.accountStatus);
  const [loginDisabled, setLoginDisabled] = useState(user.loginDisabled);
  const [tournamentDisabled, setTournamentDisabled] = useState(user.tournamentAccessDisabled);
  const [oneVsOneDisabled, setOneVsOneDisabled] = useState(user.oneVsOneDisabled);
  const [chatDisabled, setChatDisabled] = useState(user.chatDisabled);
  const [depositsDisabled, setDepositsDisabled] = useState(user.depositsDisabled);
  const [withdrawalsDisabled, setWithdrawalsDisabled] = useState(user.withdrawalsDisabled);
  const [expiryHours, setExpiryHours] = useState<string>('');
  const [restrictionReason, setRestrictionReason] = useState(user.restrictionReason || '');
  const [adminNotes, setAdminNotes] = useState(user.adminNotes || '');

  // Wallet adjustment form state
  const [adjDirection, setAdjDirection] = useState<'credit' | 'debit'>('credit');
  const [adjAmountInr, setAdjAmountInr] = useState('');
  const [adjReason, setAdjReason] = useState('');

  // Wallet status & limits form state
  const [walletStatus, setWalletStatus] = useState<'active' | 'frozen' | 'suspended'>(user.walletStatus);
  const [dailyDepLimit, setDailyDepLimit] = useState(
    user.dailyDepositLimitPaise !== null ? String(user.dailyDepositLimitPaise / 100) : ''
  );
  const [monthlyDepLimit, setMonthlyDepLimit] = useState(
    user.monthlyDepositLimitPaise !== null ? String(user.monthlyDepositLimitPaise / 100) : ''
  );
  const [dailyWdLimit, setDailyWdLimit] = useState(
    user.dailyWithdrawalLimitPaise !== null ? String(user.dailyWithdrawalLimitPaise / 100) : ''
  );
  const [monthlyWdLimit, setMonthlyWdLimit] = useState(
    user.monthlyWithdrawalLimitPaise !== null ? String(user.monthlyWithdrawalLimitPaise / 100) : ''
  );
  const [walletCtrlReason, setWalletCtrlReason] = useState('');

  const handleSaveRestrictions = (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    const hrs = Number(expiryHours);
    const expiresAt =
      expiryHours.trim() && Number.isFinite(hrs) && hrs > 0
        ? new Date(Date.now() + hrs * 3600_000).toISOString()
        : null;

    startTransition(async () => {
      const res = await updateUserRestrictionsAction({
        userId: user.userId,
        accountStatus,
        loginDisabled,
        tournamentAccessDisabled: tournamentDisabled,
        oneVsOneDisabled,
        depositsDisabled,
        withdrawalsDisabled,
        chatDisabled,
        expiresAt,
        reason: restrictionReason.trim(),
        adminNotes: adminNotes.trim(),
      });
      if (!res.success) {
        setFeedback({ type: 'error', msg: res.error || 'Failed to update restrictions.' });
        return;
      }
      setFeedback({ type: 'success', msg: 'Account restrictions updated and logged cleanly.' });
      onRefresh();
    });
  };

  const handleWalletAdjustment = (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    const amountInr = Number(adjAmountInr);
    if (!Number.isFinite(amountInr) || amountInr <= 0) {
      setFeedback({ type: 'error', msg: 'Enter a valid positive adjustment amount.' });
      return;
    }

    startTransition(async () => {
      const res = await executeOrQueueWalletAdjustmentAction({
        userId: user.userId,
        direction: adjDirection,
        amountInr,
        reason: adjReason.trim(),
      });
      if (!res.success) {
        setFeedback({ type: 'error', msg: res.error || 'Adjustment failed.' });
        return;
      }
      setFeedback({
        type: 'success',
        msg: res.queuedForApproval
          ? res.message || 'Queued for two-person approval.'
          : `Wallet ${adjDirection}ed successfully (${res.transactionRef}).`,
      });
      setAdjAmountInr('');
      setAdjReason('');
      onRefresh();
    });
  };

  const handleSaveWalletControls = (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    const parseOpt = (v: string) => (v.trim() === '' ? null : Number(v));

    startTransition(async () => {
      const res = await updatePlayerWalletControlsAction({
        userId: user.userId,
        status: walletStatus,
        depositsDisabled,
        withdrawalsDisabled,
        dailyDepositLimitInr: parseOpt(dailyDepLimit),
        monthlyDepositLimitInr: parseOpt(monthlyDepLimit),
        dailyWithdrawalLimitInr: parseOpt(dailyWdLimit),
        monthlyWithdrawalLimitInr: parseOpt(monthlyWdLimit),
        reason: walletCtrlReason.trim() || 'Administrator updated wallet limits & status',
      });
      if (!res.success) {
        setFeedback({ type: 'error', msg: res.error || 'Failed to update wallet controls.' });
        return;
      }
      setFeedback({ type: 'success', msg: 'Wallet freeze/limit controls updated.' });
      onRefresh();
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/70 backdrop-blur-xs">
      <div className="w-full max-w-2xl bg-[#070758] border-l border-white/20 text-white h-dvh flex flex-col shadow-2xl overflow-hidden">
        {/* Drawer Header */}
        <div className="p-4 sm:p-5 border-b border-white/15 bg-[#08088F] flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-black font-display uppercase tracking-wide text-white truncate">
                {user.displayName}
              </h2>
              <Badge
                className={`text-[10px] font-black uppercase ${
                  user.accountStatus === 'active'
                    ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                    : 'bg-pink-500/20 text-pink-300 border-pink-500/40'
                }`}
              >
                {user.accountStatus}
              </Badge>
              {canManageWallet && (
                <Badge
                  className={`text-[10px] font-black uppercase ${
                    user.walletStatus === 'active'
                      ? 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40'
                      : 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                  }`}
                >
                  Wallet: {user.walletStatus}
                </Badge>
              )}
            </div>
            <p className="text-xs text-white/70 truncate mt-1">
              {user.email || 'No email'} {user.efootballId ? `• eFootball ID: ${user.efootballId}` : ''}
            </p>
            <p className="text-[10px] font-mono text-white/45 mt-0.5 truncate">{user.userId}</p>
          </div>
          <Button
            variant="ghost"
            size="icon"
            onClick={onClose}
            className="text-white/80 hover:text-white hover:bg-white/10 rounded-xl shrink-0"
            aria-label="Close player drawer"
          >
            <X className="h-5 w-5" />
          </Button>
        </div>

        {/* Summary KPI Bar */}
        {canManageWallet && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 p-3 sm:p-4 bg-black/25 border-b border-white/10 text-xs">
            <div className="p-2.5 rounded-xl bg-[#0A0A7A] border border-white/10">
              <div className="text-[10px] uppercase text-white/60 font-bold">Available</div>
              <div className="text-sm font-black text-[#FFFF00] font-display">
                ₹{(user.availableBalancePaise / 100).toLocaleString('en-IN')}
              </div>
            </div>
            <div className="p-2.5 rounded-xl bg-[#0A0A7A] border border-white/10">
              <div className="text-[10px] uppercase text-white/60 font-bold">Reserved (Locked)</div>
              <div className="text-sm font-black text-amber-300 font-display">
                ₹{(user.lockedBalancePaise / 100).toLocaleString('en-IN')}
              </div>
            </div>
            <div className="p-2.5 rounded-xl bg-[#0A0A7A] border border-white/10">
              <div className="text-[10px] uppercase text-white/60 font-bold">Total Deposited</div>
              <div className="text-sm font-black text-cyan-300 font-display">
                ₹{(user.totalDepositedPaise / 100).toLocaleString('en-IN')}
              </div>
            </div>
            <div className="p-2.5 rounded-xl bg-[#0A0A7A] border border-white/10">
              <div className="text-[10px] uppercase text-white/60 font-bold">Total Spent</div>
              <div className="text-sm font-black text-white font-display">
                ₹{(user.totalSpentPaise / 100).toLocaleString('en-IN')}
              </div>
            </div>
          </div>
        )}

        {/* Tabs */}
        <div className="flex overflow-x-auto border-b border-white/15 bg-[#08086E] px-3 pt-2 gap-1.5 shrink-0">
          {[
            { id: 'restrictions', label: 'Account Controls' },
            ...(canManageWallet
              ? [
                  { id: 'wallet', label: 'Wallet & Limits' },
                  { id: 'ledger', label: `Ledger (${transactions.length})` },
                ]
              : []),
            { id: 'history', label: `History (${restrictionHistory.length})` },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => {
                setTab(t.id as any);
                setFeedback(null);
              }}
              className={`px-3 py-2 text-xs font-black uppercase tracking-wider rounded-t-xl border-b-2 whitespace-nowrap transition cursor-pointer ${
                tab === t.id
                  ? 'border-[#FFFF00] text-[#FFFF00] bg-white/10'
                  : 'border-transparent text-white/65 hover:text-white'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-5">
          {feedback && (
            <div
              className={`rounded-xl p-3 text-xs font-bold flex items-center gap-2 border ${
                feedback.type === 'success'
                  ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                  : 'bg-pink-500/15 border-pink-500/40 text-pink-200'
              }`}
            >
              {feedback.type === 'success' ? (
                <CheckCircle2 className="h-4 w-4 shrink-0" />
              ) : (
                <AlertTriangle className="h-4 w-4 shrink-0" />
              )}
              <span>{feedback.msg}</span>
            </div>
          )}

          {canManageWallet && discrepancy?.hasDiscrepancy && (
            <div className="rounded-xl p-3 bg-amber-500/15 border border-amber-400/40 text-amber-200 text-xs space-y-1">
              <div className="font-black uppercase flex items-center gap-1.5">
                <AlertTriangle className="h-4 w-4 text-amber-300" />
                Wallet Counter Variance Detected
              </div>
              <div className="text-[11px] opacity-90">
                Locked delta: ₹{(discrepancy.lockedDeltaPaise / 100).toFixed(2)} | Deposited offset: ₹
                {(discrepancy.depositedDeltaPaise / 100).toFixed(2)} | Spent delta: ₹
                {(discrepancy.spentDeltaPaise / 100).toFixed(2)}
              </div>
            </div>
          )}

          {tab === 'restrictions' && (
            <form onSubmit={handleSaveRestrictions} className="space-y-4">
              <div className="space-y-1.5">
                <label className="text-xs font-black uppercase text-white/80">Account Lifecycle Status</label>
                <div className="grid grid-cols-3 gap-2">
                  {(['active', 'suspended', 'disabled'] as const).map((st) => (
                    <button
                      key={st}
                      type="button"
                      onClick={() => setAccountStatus(st)}
                      className={`py-2 px-3 rounded-xl border text-xs font-black uppercase transition cursor-pointer ${
                        accountStatus === st
                          ? st === 'active'
                            ? 'bg-emerald-500/25 border-emerald-400 text-emerald-200'
                            : 'bg-pink-500/25 border-pink-400 text-pink-200'
                          : 'bg-black/25 border-white/15 text-white/65 hover:text-white'
                      }`}
                    >
                      {st}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-2">
                <label className="text-xs font-black uppercase text-white/80">Granular Access Switches</label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {[
                    { label: 'Disable Login Access', val: loginDisabled, set: setLoginDisabled, show: true },
                    { label: 'Disable Tournaments', val: tournamentDisabled, set: setTournamentDisabled, show: true },
                    { label: 'Disable 1v1 Matchmaking', val: oneVsOneDisabled, set: setOneVsOneDisabled, show: true },
                    { label: 'Disable Support / Dispute Chat', val: chatDisabled, set: setChatDisabled, show: true },
                    { label: 'Disable Deposits', val: depositsDisabled, set: setDepositsDisabled, show: canManageWallet },
                    { label: 'Disable Withdrawals', val: withdrawalsDisabled, set: setWithdrawalsDisabled, show: canManageWallet },
                  ]
                    .filter((item) => item.show)
                    .map((item) => (
                      <label
                        key={item.label}
                        className={`flex items-center justify-between gap-3 p-3 rounded-xl border cursor-pointer transition ${
                          item.val ? 'bg-pink-500/15 border-pink-400/50' : 'bg-black/25 border-white/15'
                        }`}
                      >
                        <span className="text-xs font-bold">{item.label}</span>
                        <input
                          type="checkbox"
                          checked={item.val}
                          onChange={(e) => item.set(e.target.checked)}
                          className="h-4 w-4 accent-[#FFFF00]"
                        />
                      </label>
                    ))}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-white/80 flex items-center gap-1.5">
                    <Clock className="h-3.5 w-3.5 text-[#FFFF00]" />
                    Temporary Expiry (hours, blank = permanent)
                  </label>
                  <Input
                    type="number"
                    min="1"
                    placeholder="e.g. 24 or 72"
                    value={expiryHours}
                    onChange={(e) => setExpiryHours(e.target.value)}
                    className="h-9 bg-black/30 border-white/20 text-white text-xs"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-bold text-white/80">Mandatory Audit Reason</label>
                  <Input
                    required
                    placeholder="Minimum 3 characters..."
                    value={restrictionReason}
                    onChange={(e) => setRestrictionReason(e.target.value)}
                    className="h-9 bg-black/30 border-white/20 text-white text-xs"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-white/80">Internal Admin Notes</label>
                <textarea
                  rows={2}
                  value={adminNotes}
                  onChange={(e) => setAdminNotes(e.target.value)}
                  placeholder="Optional internal compliance notes..."
                  className="w-full rounded-xl bg-black/30 border border-white/20 p-2.5 text-xs text-white placeholder:text-white/40 focus:border-[#FFFF00] outline-none"
                />
              </div>

              <Button
                type="submit"
                disabled={isPending}
                className="w-full bg-[#FFFF00] hover:bg-[#E6E600] text-[#08088F] font-black text-xs uppercase rounded-xl h-10 cursor-pointer"
              >
                {isPending ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <ShieldAlert className="h-4 w-4 mr-2" />}
                Apply Account Restrictions
              </Button>
            </form>
          )}

          {tab === 'wallet' && canManageWallet && (
            <div className="space-y-6">
              {/* Credit / Debit Form */}
              <form
                onSubmit={handleWalletAdjustment}
                className="p-4 rounded-2xl bg-[#0A0A7A] border border-white/15 space-y-3"
              >
                <h3 className="text-xs font-black uppercase text-[#FFFF00] flex items-center gap-1.5">
                  <DollarSign className="h-4 w-4" />
                  Atomic Wallet Credit / Debit
                </h3>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setAdjDirection('credit')}
                    className={`py-2 rounded-xl text-xs font-black uppercase border cursor-pointer ${
                      adjDirection === 'credit'
                        ? 'bg-emerald-500/25 border-emerald-400 text-emerald-200'
                        : 'bg-black/25 border-white/15 text-white/65'
                    }`}
                  >
                    + Credit Player
                  </button>
                  <button
                    type="button"
                    onClick={() => setAdjDirection('debit')}
                    className={`py-2 rounded-xl text-xs font-black uppercase border cursor-pointer ${
                      adjDirection === 'debit'
                        ? 'bg-pink-500/25 border-pink-400 text-pink-200'
                        : 'bg-black/25 border-white/15 text-white/65'
                    }`}
                  >
                    - Debit Player
                  </button>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <Input
                    type="number"
                    step="0.01"
                    min="0.01"
                    required
                    placeholder="Amount in INR (e.g. 100.00)"
                    value={adjAmountInr}
                    onChange={(e) => setAdjAmountInr(e.target.value)}
                    className="h-9 bg-black/30 border-white/20 text-white text-xs"
                  />
                  <Input
                    required
                    placeholder="Audit reason (min 5 chars)"
                    value={adjReason}
                    onChange={(e) => setAdjReason(e.target.value)}
                    className="h-9 bg-black/30 border-white/20 text-white text-xs"
                  />
                </div>
                <p className="text-[10px] text-white/60">
                  Adjustments at or above the platform two-person threshold automatically route to the Dual-Approval queue.
                </p>
                <Button
                  type="submit"
                  disabled={isPending}
                  className="w-full bg-[#FFFF00] hover:bg-[#E6E600] text-[#08088F] font-black text-xs uppercase rounded-xl h-9 cursor-pointer"
                >
                  Execute Atomic Adjustment
                </Button>
              </form>

              {/* Freeze & Limit Controls */}
              <form
                onSubmit={handleSaveWalletControls}
                className="p-4 rounded-2xl bg-[#0A0A7A] border border-white/15 space-y-3"
              >
                <h3 className="text-xs font-black uppercase text-white flex items-center gap-1.5">
                  {walletStatus === 'active' ? (
                    <Unlock className="h-4 w-4 text-emerald-400" />
                  ) : (
                    <Lock className="h-4 w-4 text-pink-400" />
                  )}
                  Wallet Freeze &amp; Daily/Monthly Limits
                </h3>
                <div className="grid grid-cols-3 gap-2">
                  {(['active', 'frozen', 'suspended'] as const).map((st) => (
                    <button
                      key={st}
                      type="button"
                      onClick={() => setWalletStatus(st)}
                      className={`py-2 rounded-xl text-xs font-black uppercase border cursor-pointer ${
                        walletStatus === st
                          ? 'bg-[#FFFF00] text-[#08088F] border-[#FFFF00]'
                          : 'bg-black/25 border-white/15 text-white/70'
                      }`}
                    >
                      {st}
                    </button>
                  ))}
                </div>
                <div className="grid grid-cols-2 gap-2.5 text-xs">
                  <div>
                    <label className="text-[10px] text-white/60">Daily Deposit Limit (INR)</label>
                    <Input
                      type="number"
                      min="0"
                      placeholder="Default"
                      value={dailyDepLimit}
                      onChange={(e) => setDailyDepLimit(e.target.value)}
                      className="h-8 bg-black/30 border-white/20 text-white text-xs mt-1"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] text-white/60">Monthly Deposit Limit (INR)</label>
                    <Input
                      type="number"
                      min="0"
                      placeholder="Default"
                      value={monthlyDepLimit}
                      onChange={(e) => setMonthlyDepLimit(e.target.value)}
                      className="h-8 bg-black/30 border-white/20 text-white text-xs mt-1"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] text-white/60">Daily Withdrawal Limit (INR)</label>
                    <Input
                      type="number"
                      min="0"
                      placeholder="Default"
                      value={dailyWdLimit}
                      onChange={(e) => setDailyWdLimit(e.target.value)}
                      className="h-8 bg-black/30 border-white/20 text-white text-xs mt-1"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] text-white/60">Monthly Withdrawal Limit (INR)</label>
                    <Input
                      type="number"
                      min="0"
                      placeholder="Default"
                      value={monthlyWdLimit}
                      onChange={(e) => setMonthlyWdLimit(e.target.value)}
                      className="h-8 bg-black/30 border-white/20 text-white text-xs mt-1"
                    />
                  </div>
                </div>
                <Input
                  required
                  placeholder="Reason for wallet freeze/limit update..."
                  value={walletCtrlReason}
                  onChange={(e) => setWalletCtrlReason(e.target.value)}
                  className="h-9 bg-black/30 border-white/20 text-white text-xs"
                />
                <Button
                  type="submit"
                  disabled={isPending}
                  variant="outline"
                  className="w-full border-white/25 bg-white/10 hover:bg-white/20 text-white font-black text-xs uppercase rounded-xl h-9 cursor-pointer"
                >
                  Save Wallet Freeze &amp; Limits
                </Button>
              </form>
            </div>
          )}

          {tab === 'ledger' && canManageWallet && (
            <div className="space-y-4">
              <div className="text-xs font-black uppercase text-white/80">
                Recent Wallet Transactions ({transactions.length})
              </div>
              <div className="space-y-2">
                {transactions.length === 0 ? (
                  <p className="text-xs text-white/50">No wallet transactions recorded yet.</p>
                ) : (
                  transactions.map((t) => (
                    <div
                      key={t.id}
                      className="p-3 rounded-xl bg-black/25 border border-white/10 flex items-center justify-between gap-3 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="font-bold text-white truncate">{t.transactionType}</div>
                        <div className="text-[11px] text-white/60 truncate">{t.description || t.transactionRef}</div>
                        <div className="text-[10px] text-white/40">{formatDate(t.createdAt)}</div>
                      </div>
                      <div className="text-right shrink-0">
                        <div className="font-black text-[#FFFF00]">₹{(t.amountPaise / 100).toFixed(2)}</div>
                        {t.balanceAfterPaise !== null && (
                          <div className="text-[10px] text-white/50">Bal: ₹{(t.balanceAfterPaise / 100).toFixed(2)}</div>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>

              <div className="text-xs font-black uppercase text-white/80 pt-2">
                Deposits ({deposits.length}) &amp; Payouts ({payouts.length})
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                {deposits.slice(0, 6).map((d) => (
                  <div key={d.id} className="p-2.5 rounded-xl bg-black/25 border border-white/10">
                    <div className="font-bold text-cyan-300">DEP ₹{(d.amountPaise / 100).toFixed(0)} • {d.status}</div>
                    <div className="text-[10px] text-white/55 truncate">UTR: {d.utrReference}</div>
                  </div>
                ))}
                {payouts.slice(0, 6).map((p) => (
                  <div key={p.id} className="p-2.5 rounded-xl bg-black/25 border border-white/10">
                    <div className="font-bold text-amber-300">PO ₹{(p.amountPaise / 100).toFixed(0)} • {p.payoutStatus}</div>
                    <div className="text-[10px] text-white/55 truncate">{p.payoutReference}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'history' && (
            <div className="space-y-2.5">
              <div className="text-xs font-black uppercase text-white/80 flex items-center gap-1.5">
                <History className="h-4 w-4 text-[#FFFF00]" />
                Immutable Restriction &amp; Compliance History
              </div>
              {restrictionHistory.length === 0 ? (
                <p className="text-xs text-white/55 py-4">No restriction history logged for this account.</p>
              ) : (
                restrictionHistory.map((h) => (
                  <div key={h.id} className="p-3 rounded-xl bg-black/25 border border-white/10 text-xs space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <Badge className="bg-[#1818D4] text-[#FFFF00] text-[10px] font-black">{h.actionType}</Badge>
                      <span className="text-[10px] text-white/50">{formatDate(h.createdAt)}</span>
                    </div>
                    <p className="text-white font-medium">{h.reason}</p>
                    {h.expiresAt && (
                      <p className="text-[10px] text-amber-300">Expires: {formatDate(h.expiresAt)}</p>
                    )}
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
