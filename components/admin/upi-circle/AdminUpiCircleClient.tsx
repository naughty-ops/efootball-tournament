'use client';

import React, { useState, useEffect, useCallback, useRef, useTransition } from 'react';
import {
  QrCode,
  RefreshCw,
  ShieldCheck,
  AlertTriangle,
  Plus,
  Pause,
  Play,
  ArrowRight,
  Sliders,
  BarChart3,
  Wrench,
  Search,
  Download,
  CheckCircle2,
  XCircle,
  Eye,
  Trash2,
  RotateCcw,
  Archive,
  Bell,
  Copy,
  Check,
  Loader2,
  OctagonAlert,
  ChevronRight,
  SkipForward,
  History,
  X,
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { createClient } from '@/lib/supabase/client';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  fetchUpiCircleBundleAction,
  upiCircleOperationAction,
} from '@/app/actions/upiCircleActions';
import {
  adminApproveDepositAction,
  adminRejectDepositAction,
} from '@/app/actions/walletActions';
import type { UpiCircleDashboardBundle } from '@/services/upiCircleService';
import type {
  UpiAccountRecord,
  UpiAnalyticsTimeframe,
  UpiRotationMode,
} from '@/types/upiCircle';
import type { WalletDepositRecord } from '@/types/wallet';
import { formatDate } from '@/lib/utils';
import UpiCircleAnalyticsPanel from './UpiCircleAnalyticsPanel';
import UpiCircleRecoveryPanel from './UpiCircleRecoveryPanel';
import UpiCircleFleetModal from './UpiCircleFleetModal';

interface AdminUpiCircleClientProps {
  initialBundle: UpiCircleDashboardBundle;
}

type CircleTab = 'overview' | 'fleet' | 'transactions' | 'analytics' | 'settings' | 'recovery';

function fmtInr(val: number): string {
  return `₹${Number(val || 0).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export default function AdminUpiCircleClient({ initialBundle }: AdminUpiCircleClientProps) {
  const [bundle, setBundle] = useState<UpiCircleDashboardBundle>(initialBundle);
  const [activeTab, setActiveTab] = useState<CircleTab>('overview');
  const [realtimeStatus, setRealtimeStatus] = useState<'connecting' | 'live' | 'error'>('connecting');
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [isPending, startTransition] = useTransition();

  // Analytics & transaction filters
  const [timeframe, setTimeframe] = useState<UpiAnalyticsTimeframe>('this_month');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [depositStatus, setDepositStatus] = useState('all');
  const [depositAccountId, setDepositAccountId] = useState('all');
  const [depositSearch, setDepositSearch] = useState('');
  const [depositAmountMin, setDepositAmountMin] = useState('');
  const [depositAmountMax, setDepositAmountMax] = useState('');
  const [depositPage, setDepositPage] = useState(1);

  // Modals & Drawers
  const [fleetModalOpen, setFleetModalOpen] = useState(false);
  const [editingAccount, setEditingAccount] = useState<UpiAccountRecord | null>(null);
  const [previewQrAccount, setPreviewQrAccount] = useState<UpiAccountRecord | null>(null);
  const [proofUrl, setProofUrl] = useState<string | null>(null);
  const [approvingDep, setApprovingDep] = useState<WalletDepositRecord | null>(null);
  const [rejectingDep, setRejectingDep] = useState<WalletDepositRecord | null>(null);
  const [adminNotes, setAdminNotes] = useState('');
  const [rejectReason, setRejectReason] = useState('');
  const [switchModalOpen, setSwitchModalOpen] = useState(false);
  const [limitPromptAccount, setLimitPromptAccount] = useState<UpiAccountRecord | null>(null);
  const [newLimitInput, setNewLimitInput] = useState('17');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Settings form state
  const [settingsForm, setSettingsForm] = useState(initialBundle.settings);
  useEffect(() => {
    setSettingsForm(bundle.settings);
  }, [bundle.settings]);

  const refreshBundle = useCallback(async () => {
    const res = await fetchUpiCircleBundleAction({
      timeframe,
      customFrom: customFrom || null,
      customTo: customTo || null,
      depositStatus,
      depositAccountId,
      depositSearch,
      depositAmountMin: depositAmountMin ? Number(depositAmountMin) : null,
      depositAmountMax: depositAmountMax ? Number(depositAmountMax) : null,
      depositPage,
      depositPageSize: 25,
    });
    if (res.success && res.data) {
      setBundle(res.data);
    }
  }, [
    timeframe,
    customFrom,
    customTo,
    depositStatus,
    depositAccountId,
    depositSearch,
    depositAmountMin,
    depositAmountMax,
    depositPage,
  ]);

  // Refetch when filters change
  useEffect(() => {
    void refreshBundle();
  }, [refreshBundle]);

  // Supabase Realtime Subscription with debounce and clean unsubscribe
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!bundle.schemaReady) return;
    const supabase = createClient();

    const scheduleRefresh = () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(() => {
        void refreshBundle();
      }, 350);
    };

    const channel = supabase
      .channel('upi-circle-admin-live')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'upi_accounts' }, scheduleRefresh)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'upi_circle_settings' }, scheduleRefresh)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'upi_rotation_events' }, scheduleRefresh)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'upi_admin_alerts' }, scheduleRefresh)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'wallet_deposits' }, scheduleRefresh)
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') setRealtimeStatus('live');
        else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') setRealtimeStatus('error');
      });

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      void supabase.removeChannel(channel);
    };
  }, [bundle.schemaReady, refreshBundle]);

  const handleCopy = (val: string) => {
    navigator.clipboard.writeText(val);
    setCopiedId(val);
    setTimeout(() => setCopiedId(null), 1800);
  };

  const runOp = (
    operation: string,
    payload: Record<string, any>,
    successMsg: string,
    confirmText?: string
  ) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setFeedback(null);
    startTransition(async () => {
      const res = await upiCircleOperationAction(operation, payload);
      if (!res.success) {
        setFeedback({ type: 'error', text: res.error || 'Operation failed.' });
        return;
      }
      setFeedback({ type: 'success', text: successMsg });
      await refreshBundle();
    });
  };

  const handleApproveDeposit = () => {
    if (!approvingDep) return;
    setFeedback(null);
    startTransition(async () => {
      const res = await adminApproveDepositAction({
        depositId: approvingDep.id,
        adminNotes: adminNotes.trim() || undefined,
      });
      if (!res.success) {
        setFeedback({ type: 'error', text: res.error || 'Approval failed.' });
        return;
      }
      setFeedback({
        type: 'success',
        text: res.data?.rotationTriggered
          ? `Deposit ₹${approvingDep.amountInr} approved & QR limit reached — automatically rotated to next UPI account!`
          : `Deposit ₹${approvingDep.amountInr} approved & wallet credited.`,
      });
      setApprovingDep(null);
      setAdminNotes('');
      await refreshBundle();
    });
  };

  const handleRejectDeposit = () => {
    if (!rejectingDep || rejectReason.trim().length < 3) return;
    setFeedback(null);
    startTransition(async () => {
      const res = await adminRejectDepositAction({
        depositId: rejectingDep.id,
        rejectionReason: rejectReason.trim(),
      });
      if (!res.success) {
        setFeedback({ type: 'error', text: res.error || 'Rejection failed.' });
        return;
      }
      setFeedback({ type: 'success', text: `Deposit ${rejectingDep.depositReference} rejected.` });
      setRejectingDep(null);
      setRejectReason('');
      await refreshBundle();
    });
  };

  const handleExportCsv = () => {
    const header = ['Deposit Ref', 'Player', 'Amount (INR)', 'UTR', 'Status', 'Assigned Account', 'Assigned UPI ID', 'Created At', 'Approved At'];
    const rows = bundle.deposits.map((d) => [
      d.depositReference,
      (d.userName || '').replace(/,/g, ' '),
      String(d.amountInr),
      d.utrReference,
      d.status,
      (d.assignedAccountName || '').replace(/,/g, ' '),
      d.assignedUpiId || '',
      d.createdAt,
      d.approvedAt || '',
    ]);
    const csv = [header.join(','), ...rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(','))].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `upi-circle-transactions-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // Detect duplicate UTR occurrences across loaded list
  const utrFrequency = new Map<string, number>();
  for (const d of bundle.deposits) {
    const k = (d.utrReference || '').trim().toUpperCase();
    utrFrequency.set(k, (utrFrequency.get(k) || 0) + 1);
  }

  const activeAcc = bundle.activeAccount;
  const activePct = activeAcc
    ? Math.min(100, Math.round((activeAcc.verifiedTransactionsCount / Math.max(1, activeAcc.maxSuccessfulTransactions)) * 100))
    : 0;
  const unackAlerts = bundle.alerts.filter((a) => !a.isAcknowledged);

  return (
    <div className="space-y-6 pb-16 min-w-0">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider bg-[#FFFF00]/15 text-[#FFFF00] border border-[#FFFF00]/30">
              Enterprise Payment Rotation
            </span>
            <span
              className={`px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider flex items-center gap-1.5 border ${
                realtimeStatus === 'live'
                  ? 'bg-[#00E676]/15 text-[#00E676] border-[#00E676]/30'
                  : 'bg-amber-500/15 text-amber-300 border-amber-400/30'
              }`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${realtimeStatus === 'live' ? 'bg-[#00E676] animate-pulse' : 'bg-amber-400'}`} />
              {realtimeStatus === 'live' ? 'Realtime Sync Active' : 'Manual / Syncing'}
            </span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-black text-white font-display uppercase tracking-wide mt-1">
            Ultra Advanced UPI Circle
          </h1>
          <p className="text-xs sm:text-sm text-white/60">
            Automated 17-transfer QR rotation, session locking, collection analytics, smart alerts, and atomic ledger verification.
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap shrink-0">
          <Button
            type="button"
            variant="outline"
            onClick={() => void refreshBundle()}
            disabled={isPending}
            className="border-white/20 text-white hover:bg-white/10 text-xs font-bold rounded-xl h-10 px-4 gap-1.5 cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isPending ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </Button>
          <Button
            type="button"
            onClick={() => {
              setEditingAccount(null);
              setFleetModalOpen(true);
            }}
            className="bg-[#FFFF00] hover:bg-[#E6E600] text-[#08088F] font-black text-xs uppercase tracking-wider rounded-xl h-10 px-4 gap-1.5 shadow-lg cursor-pointer"
          >
            <Plus className="h-4 w-4" />
            <span>Add UPI Account</span>
          </Button>
        </div>
      </div>

      {/* Schema Not Applied Banner */}
      {!bundle.schemaReady && (
        <div className="p-4 rounded-2xl bg-amber-500/15 border border-amber-400/40 text-amber-100 text-xs flex items-start gap-3">
          <AlertTriangle className="h-5 w-5 text-amber-300 shrink-0 mt-0.5" />
          <div>
            <strong className="text-white block">Database Migration Pending</strong>
            Run <code className="font-mono text-[#FFFF00]">20261210150000_ultra_advanced_upi_circle.sql</code> in Supabase to initialize `upi_accounts`, `upi_circle_settings`, `upi_payment_sessions`, and `upi_admin_alerts`. Existing deposit data remains unaffected.
          </div>
        </div>
      )}

      {/* Feedback Strip */}
      {feedback && (
        <div
          className={`p-3.5 rounded-2xl text-xs font-bold flex items-center justify-between gap-2 ${
            feedback.type === 'success'
              ? 'bg-emerald-500/15 border border-emerald-400/40 text-emerald-200'
              : 'bg-red-500/15 border border-red-400/40 text-red-200'
          }`}
        >
          <span>{feedback.text}</span>
          <button onClick={() => setFeedback(null)} className="text-white/60 hover:text-white cursor-pointer">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Unacknowledged Smart Alerts */}
      {unackAlerts.length > 0 && (
        <div className="space-y-2">
          {unackAlerts.slice(0, 3).map((alert) => (
            <div
              key={alert.id}
              className={`p-3 rounded-2xl border text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2 ${
                alert.severity === 'critical'
                  ? 'bg-red-500/15 border-red-400/50 text-red-100'
                  : alert.severity === 'warning'
                  ? 'bg-amber-500/15 border-amber-400/40 text-amber-100'
                  : 'bg-sky-500/15 border-sky-400/40 text-sky-100'
              }`}
            >
              <div className="flex items-start gap-2.5">
                <Bell className="h-4 w-4 shrink-0 mt-0.5" />
                <div>
                  <span className="font-black uppercase tracking-wider">{alert.title}</span>
                  <p className="text-[11px] opacity-85">{alert.message}</p>
                </div>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => runOp('acknowledge_alert', { alert_id: alert.id }, 'Alert acknowledged.')}
                className="border-white/25 text-white hover:bg-white/15 text-[11px] h-8 rounded-xl shrink-0 cursor-pointer"
              >
                Acknowledge
              </Button>
            </div>
          ))}
        </div>
      )}

      {/* Emergency Pause Banner */}
      {bundle.settings.emergencyPaused && (
        <div className="p-4 rounded-2xl bg-red-600/20 border-2 border-red-500/60 text-red-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <OctagonAlert className="h-6 w-6 text-red-400 shrink-0" />
            <div>
              <div className="text-sm font-black uppercase text-white">Emergency Collection Pause Active</div>
              <div className="text-xs text-red-200">{bundle.settings.emergencyPauseReason || 'All new customer Add Money sessions are halted.'}</div>
            </div>
          </div>
          <Button
            type="button"
            onClick={() =>
              runOp(
                'update_settings',
                { emergency_paused: false, emergency_pause_reason: null, reason: 'Emergency collection resumed by admin' },
                'UPI collections resumed.'
              )
            }
            className="bg-[#00C853] hover:bg-[#00B048] text-[#08088F] font-black text-xs uppercase rounded-xl h-9 px-4 cursor-pointer shrink-0"
          >
            Resume Collections
          </Button>
        </div>
      )}

      {/* Navigation Tabs */}
      <div className="flex items-center gap-2 overflow-x-auto pb-1 scrollbar-none border-b border-white/10">
        {(
          [
            { id: 'overview', label: 'Live Overview & QR', icon: QrCode },
            { id: 'fleet', label: `Fleet & Queue (${bundle.accounts.length})`, icon: ShieldCheck },
            { id: 'transactions', label: `Transactions (${bundle.depositsTotalCount})`, icon: History },
            { id: 'analytics', label: 'Analytics', icon: BarChart3 },
            { id: 'settings', label: 'Rotation Rules', icon: Sliders },
            { id: 'recovery', label: 'Reset & Recovery', icon: Wrench },
          ] as const
        ).map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`flex items-center gap-2 px-3.5 py-2.5 rounded-xl text-xs font-bold uppercase tracking-wider whitespace-nowrap cursor-pointer transition-all shrink-0 ${
                active
                  ? 'bg-[#FFFF00] text-[#08088F] font-black shadow-md'
                  : 'bg-white/5 hover:bg-white/10 text-white/70 hover:text-white'
              }`}
            >
              <Icon className="h-4 w-4" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* TAB 1: LIVE OVERVIEW & ACTIVE QR PANEL */}
      {activeTab === 'overview' && (
        <div className="space-y-6 animate-in fade-in duration-200">
          {/* KPIs */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
            <Card className="bg-[#0A0A7A] border border-white/20 rounded-2xl">
              <CardContent className="p-3.5">
                <span className="text-[10px] font-black uppercase text-white/60">Fleet Accounts</span>
                <div className="text-xl font-black font-display text-white mt-0.5">{bundle.kpis.totalAccounts}</div>
                <p className="text-[10px] text-white/50">
                  {bundle.kpis.activeAccounts} active · {bundle.kpis.queuedAccounts} queued · {bundle.kpis.exhaustedAccounts + bundle.kpis.completedAccounts} done
                </p>
              </CardContent>
            </Card>
            <Card className="bg-[#0A0A7A] border border-[#00E676]/40 rounded-2xl">
              <CardContent className="p-3.5">
                <span className="text-[10px] font-black uppercase text-[#00E676]">Today Collection</span>
                <div className="text-xl font-black font-display text-white mt-0.5">{fmtInr(bundle.kpis.todayCollectionInr)}</div>
                <p className="text-[10px] text-white/60">{bundle.kpis.todaySuccessfulTransfers} approved today · Yest {fmtInr(bundle.kpis.yesterdayCollectionInr)}</p>
              </CardContent>
            </Card>
            <Card className="bg-[#0A0A7A] border border-sky-400/40 rounded-2xl">
              <CardContent className="p-3.5">
                <span className="text-[10px] font-black uppercase text-sky-300">Week / Month</span>
                <div className="text-xl font-black font-display text-white mt-0.5">{fmtInr(bundle.kpis.monthCollectionInr)}</div>
                <p className="text-[10px] text-white/60">7d: {fmtInr(bundle.kpis.weekCollectionInr)}</p>
              </CardContent>
            </Card>
            <Card className="bg-[#0A0A7A] border border-[#FFFF00]/40 rounded-2xl">
              <CardContent className="p-3.5">
                <span className="text-[10px] font-black uppercase text-[#FFFF00]">Lifetime Approved</span>
                <div className="text-xl font-black font-display text-white mt-0.5">{fmtInr(bundle.kpis.lifetimeCollectionInr)}</div>
                <p className="text-[10px] text-white/60">Pending: {fmtInr(bundle.kpis.pendingDepositAmountInr)} ({bundle.kpis.pendingDepositCount})</p>
              </CardContent>
            </Card>
            <Card className="bg-[#0A0A7A] border border-white/20 rounded-2xl col-span-2 sm:col-span-1">
              <CardContent className="p-3.5">
                <span className="text-[10px] font-black uppercase text-rose-300">Active Remaining</span>
                <div className="text-xl font-black font-display text-white mt-0.5">
                  {activeAcc ? `${activeAcc.remainingCapacity} / ${activeAcc.maxSuccessfulTransactions}` : '0'}
                </div>
                <p className="text-[10px] text-white/50">Rejected: {fmtInr(bundle.kpis.rejectedDepositAmountInr)} ({bundle.kpis.rejectedDepositCount})</p>
              </CardContent>
            </Card>
          </div>

          {/* Live Active QR Panel + Quick Actions */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
            <Card className="bg-[#0A0A7A] border border-[#00E676]/40 rounded-2xl lg:col-span-2">
              <CardHeader className="pb-3 border-b border-white/10">
                <CardTitle className="text-sm font-black uppercase tracking-wider text-white flex items-center justify-between gap-2">
                  <span className="flex items-center gap-2">
                    <QrCode className="h-4 w-4 text-[#00E676]" />
                    <span>Live Active QR Panel</span>
                  </span>
                  {activeAcc && (
                    <span className="text-[10px] font-mono px-2.5 py-0.5 rounded-full bg-[#00E676]/20 text-[#00E676]">
                      {activeAcc.accountCode} · ACTIVE
                    </span>
                  )}
                </CardTitle>
              </CardHeader>
              <CardContent className="p-5">
                {activeAcc ? (
                  <div className="flex flex-col md:flex-row gap-5 items-center md:items-start">
                    <div
                      onClick={() => setPreviewQrAccount(activeAcc)}
                      className="bg-white p-3 rounded-2xl shadow-xl cursor-pointer hover:scale-[1.02] transition-transform shrink-0"
                      title="Click to enlarge QR"
                    >
                      {activeAcc.qrCodeUrl ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={activeAcc.qrCodeUrl} alt={activeAcc.displayName} className="w-36 h-36 object-contain" />
                      ) : (
                        <QRCodeSVG
                          value={`upi://pay?pa=${activeAcc.upiId}&pn=${encodeURIComponent(activeAcc.accountHolderName)}&cu=INR`}
                          size={144}
                        />
                      )}
                    </div>

                    <div className="flex-1 w-full space-y-3 min-w-0">
                      <div>
                        <div className="text-lg font-black text-white">{activeAcc.displayName}</div>
                        <div className="text-xs text-white/60">{activeAcc.accountHolderName}</div>
                        <div className="flex items-center gap-2 mt-1.5">
                          <code className="text-xs font-mono bg-[#05054B] px-2.5 py-1 rounded-lg border border-white/15 text-[#FFFF00]">
                            {activeAcc.upiId}
                          </code>
                          <button
                            type="button"
                            onClick={() => handleCopy(activeAcc.upiId)}
                            className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white cursor-pointer"
                          >
                            {copiedId === activeAcc.upiId ? <Check className="h-3.5 w-3.5 text-[#00E676]" /> : <Copy className="h-3.5 w-3.5" />}
                          </button>
                        </div>
                      </div>

                      {/* Capacity Bar */}
                      <div className="space-y-1.5">
                        <div className="flex justify-between text-xs font-bold">
                          <span className="text-white/75">
                            Cycle Approved: <strong className="text-white">{activeAcc.verifiedTransactionsCount} / {activeAcc.maxSuccessfulTransactions}</strong>
                          </span>
                          <span className="text-[#00E676]">{activeAcc.remainingCapacity} remaining ({activePct}%)</span>
                        </div>
                        <div className="h-2.5 rounded-full bg-[#05054B] overflow-hidden border border-white/10">
                          <div
                            className={`h-full transition-all duration-500 ${
                              activePct >= 90 ? 'bg-rose-500' : activePct >= 75 ? 'bg-amber-400' : 'bg-[#00E676]'
                            }`}
                            style={{ width: `${activePct}%` }}
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-3 text-xs pt-1">
                        <div className="p-2.5 rounded-xl bg-[#060645] border border-white/10">
                          <span className="text-[10px] text-white/50 block">Last Approved Payment</span>
                          <span className="font-bold text-white">{activeAcc.lastPaymentAt ? formatDate(activeAcc.lastPaymentAt) : 'None in cycle'}</span>
                        </div>
                        <div className="p-2.5 rounded-xl bg-[#060645] border border-white/10">
                          <span className="text-[10px] text-white/50 block">Next in Queue</span>
                          <span className="font-bold text-[#FFFF00] truncate block">
                            {bundle.nextQueuedAccount ? `${bundle.nextQueuedAccount.displayName} (${bundle.nextQueuedAccount.accountCode})` : 'None available'}
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="py-10 text-center space-y-3">
                    <AlertTriangle className="h-10 w-10 text-amber-400 mx-auto" />
                    <div className="text-sm font-black text-white">No Active UPI Account Selected</div>
                    <p className="text-xs text-white/60">Activate a queued account or add a new UPI QR to resume customer deposits.</p>
                  </div>
                )}
              </CardContent>
            </Card>

            {/* Quick Actions */}
            <Card className="bg-[#0A0A7A] border border-white/20 rounded-2xl">
              <CardHeader className="pb-3 border-b border-white/10">
                <CardTitle className="text-sm font-black uppercase tracking-wider text-white">Quick Control Actions</CardTitle>
              </CardHeader>
              <CardContent className="p-4 space-y-2">
                <Button
                  type="button"
                  disabled={isPending || !bundle.nextQueuedAccount}
                  onClick={() =>
                    runOp(
                      'rotate_immediately',
                      { reason: 'Admin quick action: Rotate immediately' },
                      'Rotated to next eligible UPI QR.',
                      `Rotate immediately from ${activeAcc?.displayName || 'current'} to ${bundle.nextQueuedAccount?.displayName}?`
                    )
                  }
                  className="w-full justify-between bg-[#FFFF00] hover:bg-[#E6E600] text-[#08088F] font-black text-xs rounded-xl h-10 px-4 cursor-pointer"
                >
                  <span>Activate Next QR</span>
                  <ArrowRight className="h-4 w-4" />
                </Button>

                <Button
                  type="button"
                  variant="outline"
                  disabled={isPending}
                  onClick={() => setSwitchModalOpen(true)}
                  className="w-full justify-between border-white/20 text-white hover:bg-white/10 text-xs font-bold rounded-xl h-9 px-4 cursor-pointer"
                >
                  <span>Switch Active Account</span>
                  <ChevronRight className="h-4 w-4" />
                </Button>

                <Button
                  type="button"
                  variant="outline"
                  disabled={isPending || !activeAcc}
                  onClick={() => {
                    if (!activeAcc) return;
                    setLimitPromptAccount(activeAcc);
                    setNewLimitInput(String(activeAcc.maxSuccessfulTransactions));
                  }}
                  className="w-full justify-between border-white/20 text-white hover:bg-white/10 text-xs font-bold rounded-xl h-9 px-4 cursor-pointer"
                >
                  <span>Change Active Limit</span>
                  <Sliders className="h-3.5 w-3.5" />
                </Button>

                <Button
                  type="button"
                  variant="outline"
                  disabled={isPending || !activeAcc}
                  onClick={() =>
                    activeAcc &&
                    runOp(
                      'reset_account_capacity',
                      { account_id: activeAcc.id, reason: 'Admin quick reset active capacity' },
                      `Reset cycle counter for ${activeAcc.displayName}.`,
                      `Reset active counter for ${activeAcc.displayName} back to 0? Historical transactions remain preserved.`
                    )
                  }
                  className="w-full justify-between border-white/20 text-white hover:bg-white/10 text-xs font-bold rounded-xl h-9 px-4 cursor-pointer"
                >
                  <span>Reset Active Capacity</span>
                  <RotateCcw className="h-3.5 w-3.5" />
                </Button>

                <Button
                  type="button"
                  variant="outline"
                  disabled={isPending || !activeAcc}
                  onClick={() =>
                    activeAcc &&
                    runOp(
                      'set_status',
                      { account_id: activeAcc.id, status: 'disabled', reason: 'Admin quick disable active account' },
                      `Disabled ${activeAcc.displayName}.`,
                      `Disable ${activeAcc.displayName}? Auto-rotation will switch to next eligible QR if enabled.`
                    )
                  }
                  className="w-full justify-between border-amber-400/40 text-amber-200 hover:bg-amber-500/15 text-xs font-bold rounded-xl h-9 px-4 cursor-pointer"
                >
                  <span>Disable Active Account</span>
                  <Pause className="h-3.5 w-3.5" />
                </Button>

                <Button
                  type="button"
                  disabled={isPending}
                  onClick={() =>
                    runOp(
                      'update_settings',
                      {
                        emergency_paused: !bundle.settings.emergencyPaused,
                        emergency_pause_reason: !bundle.settings.emergencyPaused
                          ? 'Emergency collection stop triggered by admin'
                          : null,
                        reason: !bundle.settings.emergencyPaused ? 'Emergency Stop' : 'Emergency Resume',
                      },
                      !bundle.settings.emergencyPaused ? 'Emergency collection stop activated.' : 'Collections resumed.',
                      !bundle.settings.emergencyPaused
                        ? 'Trigger EMERGENCY STOP? All new Add Money QR assignments will pause immediately.'
                        : 'Resume global UPI collections?'
                    )
                  }
                  className={`w-full justify-between font-black text-xs rounded-xl h-10 px-4 cursor-pointer ${
                    bundle.settings.emergencyPaused
                      ? 'bg-[#00C853] hover:bg-[#00B048] text-[#08088F]'
                      : 'bg-red-600 hover:bg-red-700 text-white'
                  }`}
                >
                  <span>{bundle.settings.emergencyPaused ? 'Resume Collections' : 'Emergency Stop'}</span>
                  <OctagonAlert className="h-4 w-4" />
                </Button>
              </CardContent>
            </Card>
          </div>
        </div>
      )}

      {/* TAB 2: FLEET & QUEUE MANAGEMENT */}
      {activeTab === 'fleet' && (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4 animate-in fade-in duration-200">
          {bundle.accounts.map((acc) => {
            const pct = Math.min(100, Math.round((acc.verifiedTransactionsCount / Math.max(1, acc.maxSuccessfulTransactions)) * 100));
            return (
              <Card
                key={acc.id}
                className={`bg-[#0A0A7A] rounded-2xl border transition-all ${
                  acc.isActive
                    ? 'border-[#00E676] ring-1 ring-[#00E676]/40'
                    : acc.isArchived
                    ? 'border-white/10 opacity-65'
                    : 'border-white/20'
                }`}
              >
                <CardContent className="p-4 space-y-3.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-[10px] font-mono text-[#FFFF00] bg-[#05054B] px-2 py-0.5 rounded border border-white/10">
                          #{acc.queueOrder} · {acc.accountCode}
                        </span>
                        <span
                          className={`text-[10px] font-black uppercase px-2 py-0.5 rounded-full ${
                            acc.status === 'active'
                              ? 'bg-[#00E676]/20 text-[#00E676]'
                              : acc.status === 'queued'
                              ? 'bg-sky-500/20 text-sky-300'
                              : acc.status === 'completed'
                              ? 'bg-[#FFFF00]/20 text-[#FFFF00]'
                              : acc.status === 'exhausted'
                              ? 'bg-amber-500/20 text-amber-300'
                              : 'bg-red-500/20 text-red-300'
                          }`}
                        >
                          {acc.isArchived ? 'ARCHIVED' : acc.status}
                        </span>
                      </div>
                      <h3 className="text-base font-black text-white truncate mt-1">{acc.displayName}</h3>
                      <p className="text-[11px] font-mono text-white/60 truncate">{acc.upiId}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setPreviewQrAccount(acc)}
                      className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-white shrink-0 cursor-pointer"
                      title="Preview QR"
                    >
                      <QrCode className="h-4 w-4 text-[#FFFF00]" />
                    </button>
                  </div>

                  {/* Capacity progress */}
                  <div className="space-y-1">
                    <div className="flex justify-between text-[11px]">
                      <span className="text-white/65">
                        Cycle: <strong className="text-white">{acc.verifiedTransactionsCount}/{acc.maxSuccessfulTransactions}</strong>
                      </span>
                      <span className="text-[#00E676] font-bold">{acc.remainingCapacity} left</span>
                    </div>
                    <div className="h-2 rounded-full bg-[#05054B] overflow-hidden">
                      <div className="h-full bg-[#00E676] transition-all" style={{ width: `${pct}%` }} />
                    </div>
                  </div>

                  <div className="grid grid-cols-3 gap-2 text-[11px] bg-[#060645] p-2.5 rounded-xl border border-white/10">
                    <div>
                      <span className="text-white/50 block text-[9px] uppercase">Lifetime</span>
                      <span className="font-bold text-white">{acc.totalVerifiedCount} tx</span>
                    </div>
                    <div>
                      <span className="text-white/50 block text-[9px] uppercase">Collected</span>
                      <span className="font-bold text-[#00E676]">₹{Math.round(acc.totalApprovedAmountInr)}</span>
                    </div>
                    <div>
                      <span className="text-white/50 block text-[9px] uppercase">Priority</span>
                      <span className="font-bold text-white">P{acc.priority}</span>
                    </div>
                  </div>

                  {/* Fleet Row Controls */}
                  <div className="flex items-center gap-1.5 flex-wrap pt-1 border-t border-white/10">
                    {!acc.isActive && !acc.isArchived && (
                      <Button
                        type="button"
                        size="sm"
                        onClick={() =>
                          runOp(
                            'switch_account',
                            { target_account_id: acc.id, reason: `Manual activation of ${acc.displayName}` },
                            `${acc.displayName} is now ACTIVE.`,
                            `Activate ${acc.displayName} (${acc.upiId}) now?`
                          )
                        }
                        className="h-7 px-2.5 text-[10px] font-black bg-[#00C853] hover:bg-[#00B048] text-[#08088F] rounded-lg cursor-pointer"
                      >
                        Activate
                      </Button>
                    )}

                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setEditingAccount(acc);
                        setFleetModalOpen(true);
                      }}
                      className="h-7 px-2.5 text-[10px] border-white/20 text-white hover:bg-white/10 rounded-lg cursor-pointer"
                    >
                      Edit
                    </Button>

                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        runOp(
                          'set_status',
                          {
                            account_id: acc.id,
                            status: acc.status === 'paused' ? 'queued' : 'paused',
                            reason: acc.status === 'paused' ? 'Resumed to queue' : 'Temporarily paused',
                          },
                          `${acc.displayName} status updated.`
                        )
                      }
                      className="h-7 px-2.5 text-[10px] border-white/20 text-white hover:bg-white/10 rounded-lg cursor-pointer"
                    >
                      {acc.status === 'paused' ? 'Resume' : 'Pause'}
                    </Button>

                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        runOp('move_to_end', { account_id: acc.id }, `Moved ${acc.displayName} to end of queue.`)
                      }
                      className="h-7 px-2.5 text-[10px] border-white/20 text-white hover:bg-white/10 rounded-lg cursor-pointer"
                    >
                      End of Queue
                    </Button>

                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        runOp(
                          'reset_account_capacity',
                          { account_id: acc.id, reason: `Reset capacity for ${acc.displayName}` },
                          `Cycle capacity reset for ${acc.displayName}.`,
                          `Reset cycle counter for ${acc.displayName} to 0/${acc.maxSuccessfulTransactions}?`
                        )
                      }
                      className="h-7 px-2.5 text-[10px] border-white/20 text-[#FFFF00] hover:bg-white/10 rounded-lg cursor-pointer"
                    >
                      Reset Cap
                    </Button>

                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        runOp(
                          'set_status',
                          { account_id: acc.id, status: acc.status === 'disabled' ? 'queued' : 'disabled', reason: 'Admin toggle' },
                          `${acc.displayName} updated.`
                        )
                      }
                      className="h-7 px-2.5 text-[10px] border-white/20 text-amber-300 hover:bg-white/10 rounded-lg cursor-pointer"
                    >
                      {acc.status === 'disabled' ? 'Enable' : 'Disable'}
                    </Button>

                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        runOp(
                          'set_status',
                          { account_id: acc.id, is_archived: !acc.isArchived, status: acc.isArchived ? 'queued' : 'disabled', reason: 'Archive toggle' },
                          acc.isArchived ? 'Account restored.' : 'Account archived.'
                        )
                      }
                      className="h-7 px-2.5 text-[10px] border-white/20 text-white/70 hover:bg-white/10 rounded-lg cursor-pointer"
                      title={acc.isArchived ? 'Restore' : 'Archive'}
                    >
                      <Archive className="h-3 w-3" />
                    </Button>

                    {!acc.isActive && acc.totalVerifiedCount === 0 && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          runOp(
                            'delete_unused_account',
                            { account_id: acc.id, reason: 'Deleted unused account' },
                            'Unused account deleted.',
                            `Permanently delete unused account ${acc.displayName}? Fails safely if referenced by any historical deposit.`
                          )
                        }
                        className="h-7 px-2 text-[10px] border-red-400/40 text-red-300 hover:bg-red-500/20 rounded-lg cursor-pointer"
                        title="Delete Unused"
                      >
                        <Trash2 className="h-3 w-3" />
                      </Button>
                    )}
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {/* TAB 3: TRANSACTIONS MANAGEMENT */}
      {activeTab === 'transactions' && (
        <div className="space-y-4 animate-in fade-in duration-200">
          <Card className="bg-[#0A0A7A] border border-white/20 rounded-2xl p-4 space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5">
              <div className="relative lg:col-span-2">
                <Search className="h-4 w-4 absolute left-3 top-1/2 -translate-y-1/2 text-white/40" />
                <Input
                  value={depositSearch}
                  onChange={(e) => {
                    setDepositSearch(e.target.value);
                    setDepositPage(1);
                  }}
                  placeholder="UTR, Deposit Ref, or Assigned UPI..."
                  className="pl-9 bg-[#05054B] border-white/20 text-white text-xs h-10 rounded-xl"
                />
              </div>

              <select
                value={depositAccountId}
                onChange={(e) => {
                  setDepositAccountId(e.target.value);
                  setDepositPage(1);
                }}
                className="h-10 px-3 rounded-xl bg-[#05054B] border border-white/20 text-white text-xs"
              >
                <option value="all">All UPI Accounts</option>
                {bundle.accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.accountCode} · {a.displayName}
                  </option>
                ))}
              </select>

              <select
                value={depositStatus}
                onChange={(e) => {
                  setDepositStatus(e.target.value);
                  setDepositPage(1);
                }}
                className="h-10 px-3 rounded-xl bg-[#05054B] border border-white/20 text-white text-xs"
              >
                <option value="all">All Statuses</option>
                <option value="under_review">Under Review</option>
                <option value="pending">Pending</option>
                <option value="approved">Approved</option>
                <option value="rejected">Rejected</option>
                <option value="expired">Expired</option>
                <option value="cancelled">Cancelled</option>
              </select>

              <div className="grid grid-cols-2 gap-1.5">
                <Input
                  type="number"
                  placeholder="Min ₹"
                  value={depositAmountMin}
                  onChange={(e) => setDepositAmountMin(e.target.value)}
                  className="bg-[#05054B] border-white/20 text-white text-xs h-10 rounded-xl"
                />
                <Input
                  type="number"
                  placeholder="Max ₹"
                  value={depositAmountMax}
                  onChange={(e) => setDepositAmountMax(e.target.value)}
                  className="bg-[#05054B] border-white/20 text-white text-xs h-10 rounded-xl"
                />
              </div>

              <Button
                type="button"
                variant="outline"
                onClick={handleExportCsv}
                className="border-white/20 text-white hover:bg-white/10 text-xs font-bold h-10 rounded-xl gap-1.5 cursor-pointer"
              >
                <Download className="h-4 w-4 text-[#FFFF00]" />
                <span>Export CSV</span>
              </Button>
            </div>
          </Card>

          <Card className="bg-[#0A0A7A] border border-white/20 rounded-2xl overflow-hidden">
            <div className="w-full overflow-x-auto">
              <table className="w-full min-w-[880px] text-xs text-left">
                <thead className="bg-[#060645] text-[10px] uppercase tracking-wider text-white/60 border-b border-white/10">
                  <tr>
                    <th className="py-3 px-4">Ref / Time</th>
                    <th className="py-3 px-3">Customer</th>
                    <th className="py-3 px-3">Amount</th>
                    <th className="py-3 px-3">UTR & Warnings</th>
                    <th className="py-3 px-3">Assigned QR Account</th>
                    <th className="py-3 px-3">Proof</th>
                    <th className="py-3 px-3">Status</th>
                    <th className="py-3 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/10">
                  {bundle.deposits.map((dep) => {
                    const isDup = (utrFrequency.get((dep.utrReference || '').trim().toUpperCase()) || 0) > 1;
                    return (
                      <tr key={dep.id} className="hover:bg-white/5 transition-colors">
                        <td className="py-3 px-4">
                          <div className="font-mono font-bold text-white">{dep.depositReference}</div>
                          <div className="text-[10px] text-white/50">{formatDate(dep.createdAt)}</div>
                        </td>
                        <td className="py-3 px-3 font-bold text-white">{dep.userName || 'Player'}</td>
                        <td className="py-3 px-3 font-black text-[#00E676]">{fmtInr(dep.amountInr)}</td>
                        <td className="py-3 px-3">
                          <div className="font-mono text-white font-bold">{dep.utrReference}</div>
                          {isDup && (
                            <span className="inline-flex items-center gap-1 text-[9px] font-black uppercase text-red-300 bg-red-500/20 px-1.5 py-0.5 rounded mt-0.5">
                              Duplicate UTR Alert
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-3">
                          <div className="font-bold text-white text-[11px]">{dep.assignedAccountName || 'Legacy Default'}</div>
                          <div className="text-[10px] font-mono text-white/50">{dep.assignedUpiId || 'site_settings'}</div>
                        </td>
                        <td className="py-3 px-3">
                          {dep.proofSignedUrl ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => setProofUrl(dep.proofSignedUrl!)}
                              className="h-7 px-2.5 text-[10px] border-white/20 text-white hover:bg-white/10 rounded-lg gap-1 cursor-pointer"
                            >
                              <Eye className="h-3 w-3 text-[#FFFF00]" />
                              <span>View</span>
                            </Button>
                          ) : (
                            <span className="text-white/40">—</span>
                          )}
                        </td>
                        <td className="py-3 px-3">
                          <span
                            className={`text-[10px] font-black uppercase px-2 py-0.5 rounded-full ${
                              dep.status === 'approved'
                                ? 'bg-[#00E676]/20 text-[#00E676]'
                                : dep.status === 'under_review' || dep.status === 'pending'
                                ? 'bg-amber-500/20 text-amber-300'
                                : 'bg-red-500/20 text-red-300'
                            }`}
                          >
                            {dep.status}
                          </span>
                          {dep.rejectionReason && (
                            <div className="text-[10px] text-red-300/80 max-w-[160px] truncate mt-0.5">{dep.rejectionReason}</div>
                          )}
                        </td>
                        <td className="py-3 px-4 text-right">
                          {dep.status === 'under_review' || dep.status === 'pending' ? (
                            <div className="inline-flex items-center gap-1.5">
                              <Button
                                type="button"
                                size="sm"
                                onClick={() => setApprovingDep(dep)}
                                className="h-7 px-2.5 text-[10px] font-black bg-[#00C853] hover:bg-[#00B048] text-[#08088F] rounded-lg cursor-pointer"
                              >
                                Approve
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                onClick={() => setRejectingDep(dep)}
                                className="h-7 px-2.5 text-[10px] font-bold border-red-400/50 text-red-300 hover:bg-red-500/20 rounded-lg cursor-pointer"
                              >
                                Reject
                              </Button>
                            </div>
                          ) : (
                            <span className="text-[10px] text-white/50">
                              {dep.reviewedByName ? `By ${dep.reviewedByName}` : 'Processed'}
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                  {bundle.deposits.length === 0 && (
                    <tr>
                      <td colSpan={8} className="py-10 text-center text-white/50">
                        No UPI transactions match your filters.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            {bundle.depositsTotalCount > 25 && (
              <div className="p-3 border-t border-white/10 flex items-center justify-between text-xs text-white/70">
                <span>
                  Page {depositPage} of {Math.ceil(bundle.depositsTotalCount / 25)} ({bundle.depositsTotalCount} total)
                </span>
                <div className="flex gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={depositPage <= 1}
                    onClick={() => setDepositPage((p) => Math.max(1, p - 1))}
                    className="h-8 border-white/20 text-white rounded-lg text-xs"
                  >
                    Previous
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={depositPage >= Math.ceil(bundle.depositsTotalCount / 25)}
                    onClick={() => setDepositPage((p) => p + 1)}
                    className="h-8 border-white/20 text-white rounded-lg text-xs"
                  >
                    Next
                  </Button>
                </div>
              </div>
            )}
          </Card>
        </div>
      )}

      {/* TAB 4: ANALYTICS & ACCOUNT PERFORMANCE */}
      {activeTab === 'analytics' && (
        <UpiCircleAnalyticsPanel
          analytics={bundle.analytics}
          timeframe={timeframe}
          customFrom={customFrom}
          customTo={customTo}
          loading={isPending}
          onTimeframeChange={(tf) => setTimeframe(tf)}
          onCustomRangeChange={(f, t) => {
            setCustomFrom(f);
            setCustomTo(t);
          }}
        />
      )}

      {/* TAB 5: ROTATION SETTINGS & EVENT AUDIT */}
      {activeTab === 'settings' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 animate-in fade-in duration-200">
          <Card className="bg-[#0A0A7A] border border-white/20 rounded-2xl">
            <CardHeader className="pb-3 border-b border-white/10">
              <CardTitle className="text-sm font-black uppercase tracking-wider text-white">
                Rotation Policy & Queue Controls
              </CardTitle>
            </CardHeader>
            <CardContent className="p-5 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div className="space-y-1">
                  <label className="text-[11px] font-bold uppercase text-white/75">Rotation Strategy</label>
                  <select
                    value={settingsForm.rotationMode}
                    onChange={(e) =>
                      setSettingsForm({ ...settingsForm, rotationMode: e.target.value as UpiRotationMode })
                    }
                    className="w-full h-10 px-3 rounded-xl bg-[#05054B] border border-white/20 text-white text-xs"
                  >
                    <option value="automatic">Automatic (Queue Order)</option>
                    <option value="sequential">Sequential Wrap-Around</option>
                    <option value="priority">Priority Based</option>
                    <option value="capacity">Capacity Based (Most Remaining)</option>
                    <option value="manual">Manual Only</option>
                  </select>
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] font-bold uppercase text-white/75">Default Tx Limit (17)</label>
                  <Input
                    type="number"
                    min={1}
                    max={1000}
                    value={settingsForm.defaultTransactionLimit}
                    onChange={(e) =>
                      setSettingsForm({ ...settingsForm, defaultTransactionLimit: Number(e.target.value) || 17 })
                    }
                    className="bg-[#05054B] border-white/20 text-white font-mono text-xs h-10 rounded-xl"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] font-bold uppercase text-white/75">Pause Between Rotations (Sec)</label>
                  <Input
                    type="number"
                    min={0}
                    max={3600}
                    value={settingsForm.pauseBetweenRotationsSeconds}
                    onChange={(e) =>
                      setSettingsForm({ ...settingsForm, pauseBetweenRotationsSeconds: Number(e.target.value) || 0 })
                    }
                    className="bg-[#05054B] border-white/20 text-white font-mono text-xs h-10 rounded-xl"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] font-bold uppercase text-white/75">Session Expiry (Minutes)</label>
                  <Input
                    type="number"
                    min={5}
                    max={1440}
                    value={settingsForm.sessionExpiryMinutes}
                    onChange={(e) =>
                      setSettingsForm({ ...settingsForm, sessionExpiryMinutes: Number(e.target.value) || 20 })
                    }
                    className="bg-[#05054B] border-white/20 text-white font-mono text-xs h-10 rounded-xl"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-[11px] font-bold uppercase text-white/75">Max Active Accounts</label>
                  <Input
                    type="number"
                    min={1}
                    max={10}
                    value={settingsForm.maxActiveAccounts}
                    onChange={(e) =>
                      setSettingsForm({ ...settingsForm, maxActiveAccounts: Number(e.target.value) || 1 })
                    }
                    className="bg-[#05054B] border-white/20 text-white font-mono text-xs h-10 rounded-xl"
                  />
                </div>
              </div>

              <div className="space-y-2 pt-2">
                {[
                  { key: 'globalUpiEnabled', label: 'Global UPI Payment Availability' },
                  { key: 'autoActivate', label: 'Auto-Activate Next Eligible Account' },
                  { key: 'skipUnavailable', label: 'Skip Paused / Disabled Accounts' },
                ].map((toggle) => (
                  <label key={toggle.key} className="flex items-center justify-between p-3 rounded-xl bg-[#060645] border border-white/10 text-xs cursor-pointer">
                    <span className="font-bold text-white">{toggle.label}</span>
                    <input
                      type="checkbox"
                      checked={Boolean((settingsForm as any)[toggle.key])}
                      onChange={(e) =>
                        setSettingsForm({ ...settingsForm, [toggle.key]: e.target.checked })
                      }
                      className="h-4 w-4 accent-[#FFFF00]"
                    />
                  </label>
                ))}
              </div>

              <div className="flex items-center justify-between gap-2 pt-2 flex-wrap">
                <Button
                  type="button"
                  variant="outline"
                  disabled={isPending}
                  onClick={() =>
                    runOp(
                      'skip_next_account',
                      { reason: 'Admin skipped next queued account' },
                      'Skipped next account in rotation queue.'
                    )
                  }
                  className="border-white/20 text-white hover:bg-white/10 text-xs font-bold h-10 rounded-xl gap-1.5 cursor-pointer"
                >
                  <SkipForward className="h-4 w-4 text-[#FFFF00]" />
                  <span>Skip Next Account</span>
                </Button>

                <Button
                  type="button"
                  disabled={isPending}
                  onClick={() =>
                    runOp(
                      'update_settings',
                      {
                        default_transaction_limit: settingsForm.defaultTransactionLimit,
                        rotation_mode: settingsForm.rotationMode,
                        auto_activate: settingsForm.autoActivate,
                        skip_unavailable: settingsForm.skipUnavailable,
                        pause_between_rotations_seconds: settingsForm.pauseBetweenRotationsSeconds,
                        max_active_accounts: settingsForm.maxActiveAccounts,
                        global_upi_enabled: settingsForm.globalUpiEnabled,
                        session_expiry_minutes: settingsForm.sessionExpiryMinutes,
                        reason: 'Updated UPI Circle rotation policy',
                      },
                      'UPI Circle policy settings saved.'
                    )
                  }
                  className="bg-[#FFFF00] hover:bg-[#E6E600] text-[#08088F] font-black text-xs uppercase rounded-xl h-10 px-5 cursor-pointer"
                >
                  Save Rotation Policy
                </Button>
              </div>
            </CardContent>
          </Card>

          <Card className="bg-[#0A0A7A] border border-white/20 rounded-2xl overflow-hidden">
            <CardHeader className="pb-3 border-b border-white/10">
              <CardTitle className="text-sm font-black uppercase tracking-wider text-white">
                Immutable Rotation Event Audit Log
              </CardTitle>
            </CardHeader>
            <div className="max-h-[460px] overflow-y-auto divide-y divide-white/10">
              {bundle.rotationEvents.map((ev) => (
                <div key={ev.id} className="p-3.5 text-xs space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-black uppercase text-[#FFFF00] text-[10px]">
                      {ev.triggerType.replace(/_/g, ' ')}
                    </span>
                    <span className="text-[10px] text-white/50">{formatDate(ev.createdAt)}</span>
                  </div>
                  <div className="text-white font-semibold">
                    {ev.fromAccountName ? `${ev.fromAccountName} → ` : ''}
                    {ev.toAccountName || 'Paused / None'}
                  </div>
                  {ev.notes && <p className="text-[11px] text-white/65">{ev.notes}</p>}
                </div>
              ))}
              {bundle.rotationEvents.length === 0 && (
                <div className="p-8 text-center text-xs text-white/50">No rotation events recorded yet.</div>
              )}
            </div>
          </Card>
        </div>
      )}

      {/* TAB 6: RESET & RECOVERY CENTER */}
      {activeTab === 'recovery' && (
        <UpiCircleRecoveryPanel accounts={bundle.accounts} onRecovered={() => void refreshBundle()} />
      )}

      {/* FLEET CREATE / EDIT MODAL */}
      {fleetModalOpen && (
        <UpiCircleFleetModal
          account={editingAccount}
          defaultLimit={bundle.settings.defaultTransactionLimit}
          onClose={() => {
            setFleetModalOpen(false);
            setEditingAccount(null);
          }}
          onSaved={() => void refreshBundle()}
        />
      )}

      {/* SWITCH ACCOUNT MODAL */}
      {switchModalOpen && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md">
          <div className="max-w-md w-full bg-[#0A0A7A] border border-white/20 rounded-2xl p-5 text-white space-y-4">
            <div className="flex items-center justify-between pb-2 border-b border-white/10">
              <h3 className="text-sm font-black uppercase tracking-wider">Switch Active UPI Account</h3>
              <button onClick={() => setSwitchModalOpen(false)} className="text-white/60 hover:text-white cursor-pointer">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-2 max-h-80 overflow-y-auto">
              {bundle.accounts
                .filter((a) => !a.isArchived && !a.isActive && !['disabled', 'maintenance'].includes(a.status))
                .map((acc) => (
                  <button
                    key={acc.id}
                    type="button"
                    onClick={() => {
                      setSwitchModalOpen(false);
                      runOp(
                        'switch_account',
                        { target_account_id: acc.id, reason: 'Manual switch from Quick Control' },
                        `Switched active QR to ${acc.displayName}.`
                      );
                    }}
                    className="w-full p-3 rounded-xl bg-[#060645] hover:bg-[#1212A5] border border-white/15 flex items-center justify-between text-left cursor-pointer"
                  >
                    <div>
                      <div className="text-xs font-black text-white">{acc.displayName}</div>
                      <div className="text-[10px] font-mono text-white/60">{acc.upiId} · {acc.remainingCapacity} left</div>
                    </div>
                    <Play className="h-4 w-4 text-[#00E676]" />
                  </button>
                ))}
            </div>
          </div>
        </div>
      )}

      {/* CHANGE ACTIVE LIMIT MODAL */}
      {limitPromptAccount && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md">
          <div className="max-w-sm w-full bg-[#0A0A7A] border border-white/20 rounded-2xl p-5 text-white space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-black uppercase">Change Transfer Limit</h3>
              <button onClick={() => setLimitPromptAccount(null)} className="text-white/60 hover:text-white cursor-pointer">
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="text-xs text-white/70">Set cycle transfer limit for <strong>{limitPromptAccount.displayName}</strong>:</p>
            <Input
              type="number"
              min={1}
              max={1000}
              value={newLimitInput}
              onChange={(e) => setNewLimitInput(e.target.value)}
              className="bg-[#05054B] border-white/20 text-white font-mono h-10 rounded-xl"
            />
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setLimitPromptAccount(null)} className="border-white/20 text-white text-xs rounded-xl">
                Cancel
              </Button>
              <Button
                onClick={() => {
                  const lim = Math.max(1, parseInt(newLimitInput, 10) || 17);
                  const target = limitPromptAccount;
                  setLimitPromptAccount(null);
                  runOp(
                    'update_account',
                    { account_id: target.id, max_successful_transactions: lim },
                    `Updated ${target.displayName} limit to ${lim}.`
                  );
                }}
                className="bg-[#FFFF00] text-[#08088F] font-black text-xs rounded-xl cursor-pointer"
              >
                Update Limit
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* QR PREVIEW MODAL */}
      {previewQrAccount && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/85 backdrop-blur-md">
          <div className="max-w-sm w-full bg-[#0A0A7A] border border-white/20 rounded-2xl p-5 text-white space-y-4 text-center">
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-black uppercase">{previewQrAccount.displayName}</h4>
              <button onClick={() => setPreviewQrAccount(null)} className="text-white/60 hover:text-white cursor-pointer">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="bg-white p-4 rounded-2xl inline-block mx-auto">
              {previewQrAccount.qrCodeUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={previewQrAccount.qrCodeUrl} alt={previewQrAccount.displayName} className="w-52 h-52 object-contain" />
              ) : (
                <QRCodeSVG
                  value={`upi://pay?pa=${previewQrAccount.upiId}&pn=${encodeURIComponent(previewQrAccount.accountHolderName)}&cu=INR`}
                  size={200}
                />
              )}
            </div>
            <div className="text-xs font-mono text-[#FFFF00]">{previewQrAccount.upiId}</div>
          </div>
        </div>
      )}

      {/* APPROVE DEPOSIT MODAL */}
      {approvingDep && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md">
          <div className="max-w-md w-full bg-[#0A0A7A] border-2 border-[#00C853]/50 rounded-2xl p-5 text-white space-y-4">
            <div className="flex items-center justify-between pb-2 border-b border-white/10">
              <h3 className="text-sm font-black uppercase flex items-center gap-2">
                <CheckCircle2 className="h-4 w-4 text-[#00E676]" />
                <span>Approve UPI Deposit</span>
              </h3>
              <button onClick={() => setApprovingDep(null)} className="text-white/60 hover:text-white cursor-pointer">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-3.5 rounded-xl bg-[#060645] border border-white/10 space-y-1.5 text-xs">
              <div className="flex justify-between"><span className="text-white/50">Customer:</span><span className="font-bold">{approvingDep.userName}</span></div>
              <div className="flex justify-between"><span className="text-white/50">Assigned Account:</span><span className="font-bold text-[#FFFF00]">{approvingDep.assignedAccountName || 'Default'}</span></div>
              <div className="flex justify-between"><span className="text-white/50">Assigned UPI:</span><span className="font-mono">{approvingDep.assignedUpiId || '—'}</span></div>
              <div className="flex justify-between"><span className="text-white/50">UTR:</span><span className="font-mono font-bold text-[#FFFF00]">{approvingDep.utrReference}</span></div>
              <div className="flex justify-between pt-2 border-t border-white/10"><span className="text-white/70">Credit Amount:</span><span className="text-lg font-black text-[#00E676]">{fmtInr(approvingDep.amountInr)}</span></div>
            </div>
            <Input
              value={adminNotes}
              onChange={(e) => setAdminNotes(e.target.value)}
              placeholder="Optional verification note..."
              className="bg-[#05054B] border-white/20 text-white text-xs h-10 rounded-xl"
            />
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setApprovingDep(null)} className="border-white/20 text-white text-xs rounded-xl">
                Cancel
              </Button>
              <Button disabled={isPending} onClick={handleApproveDeposit} className="bg-[#00C853] hover:bg-[#00B048] text-[#08088F] font-black text-xs rounded-xl cursor-pointer">
                {isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Approve & Credit'}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* REJECT DEPOSIT MODAL */}
      {rejectingDep && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md">
          <div className="max-w-md w-full bg-[#0A0A7A] border-2 border-red-500/50 rounded-2xl p-5 text-white space-y-4">
            <div className="flex items-center justify-between pb-2 border-b border-white/10">
              <h3 className="text-sm font-black uppercase flex items-center gap-2">
                <XCircle className="h-4 w-4 text-red-400" />
                <span>Reject Deposit</span>
              </h3>
              <button onClick={() => setRejectingDep(null)} className="text-white/60 hover:text-white cursor-pointer">
                <X className="h-4 w-4" />
              </button>
            </div>
            <textarea
              rows={3}
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              placeholder="Mandatory rejection reason (visible to customer)..."
              className="w-full p-3 rounded-xl bg-[#05054B] border border-white/20 text-white text-xs"
            />
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setRejectingDep(null)} className="border-white/20 text-white text-xs rounded-xl">
                Cancel
              </Button>
              <Button disabled={isPending || rejectReason.trim().length < 3} onClick={handleRejectDeposit} className="bg-red-600 hover:bg-red-700 text-white font-black text-xs rounded-xl cursor-pointer">
                {isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Confirm Rejection'}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* SCREENSHOT PROOF LIGHTBOX */}
      {proofUrl && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/85 backdrop-blur-md">
          <div className="max-w-lg w-full bg-[#0A0A7A] border border-white/20 rounded-2xl p-4 space-y-3 text-white">
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-black uppercase">Payment Screenshot Proof</h4>
              <button onClick={() => setProofUrl(null)} className="text-white/60 hover:text-white cursor-pointer">
                <X className="h-4 w-4" />
              </button>
            </div>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={proofUrl} alt="Payment proof" className="max-h-[70vh] mx-auto rounded-xl object-contain" />
          </div>
        </div>
      )}
    </div>
  );
}
