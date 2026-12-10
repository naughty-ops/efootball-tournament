'use client';

import React, { useState, useTransition } from 'react';
import {
  ShieldAlert,
  RotateCcw,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  Search,
  Wrench,
} from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  previewUpiRecoveryActionAction,
  upiCircleOperationAction,
} from '@/app/actions/upiCircleActions';
import type {
  UpiAccountRecord,
  UpiRecoveryActionType,
  UpiRecoveryPreview,
} from '@/types/upiCircle';

interface UpiCircleRecoveryPanelProps {
  accounts: UpiAccountRecord[];
  onRecovered: () => void;
}

const RECOVERY_OPS: Array<{
  action: UpiRecoveryActionType;
  label: string;
  desc: string;
  needsAccount?: boolean;
  readOnly?: boolean;
}> = [
  {
    action: 'reset_account_capacity',
    label: 'Reset One Account Capacity',
    desc: 'Reset active cycle count to 0 while keeping historical deposits intact.',
    needsAccount: true,
  },
  {
    action: 'reset_exhausted_account',
    label: 'Reset Exhausted Account',
    desc: 'Re-queue a completed or exhausted account with fresh capacity.',
    needsAccount: true,
  },
  {
    action: 'reset_all_eligible_accounts',
    label: 'Reset All Eligible Accounts',
    desc: 'Bulk reset current cycle counters across eligible accounts (audited).',
  },
  {
    action: 'rebuild_queue',
    label: 'Rebuild Rotation Queue',
    desc: 'Re-index queue_order cleanly by active state and priority.',
  },
  {
    action: 'recalculate_counters',
    label: 'Recalculate Approved Counts',
    desc: 'Recompute account lifetime counts from approved wallet_deposits.',
  },
  {
    action: 'reconcile_totals',
    label: 'Reconcile Collection Totals',
    desc: 'Recompute total approved INR collection per UPI account from ledger.',
  },
  {
    action: 'repair_states',
    label: 'Repair Inconsistent States',
    desc: 'Sync lifecycle states for over-limit accounts & expire stale sessions.',
  },
  {
    action: 'recover_interrupted_rotation',
    label: 'Recover Interrupted Rotation',
    desc: 'Activate next eligible QR safely if rotation stalled with 0 active.',
  },
  {
    action: 'verify_wallet_consistency',
    label: 'Verify Wallet & Deposit Integrity',
    desc: 'Read-only check confirming every approved deposit has matching wallet tx.',
    readOnly: true,
  },
];

export default function UpiCircleRecoveryPanel({
  accounts,
  onRecovered,
}: UpiCircleRecoveryPanelProps) {
  const [selectedAction, setSelectedAction] = useState<UpiRecoveryActionType>('verify_wallet_consistency');
  const [targetAccountId, setTargetAccountId] = useState<string>(accounts[0]?.id || '');
  const [reason, setReason] = useState('');
  const [preview, setPreview] = useState<UpiRecoveryPreview | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [isPending, startTransition] = useTransition();

  const currentMeta = RECOVERY_OPS.find((o) => o.action === selectedAction)!;

  const handlePreview = () => {
    setFeedback(null);
    startTransition(async () => {
      const res = await previewUpiRecoveryActionAction(
        selectedAction,
        currentMeta.needsAccount ? targetAccountId : null
      );
      if (!res.success || !res.data) {
        setFeedback({ type: 'error', text: res.error || 'Failed to run preview.' });
        return;
      }
      setPreview(res.data);
    });
  };

  const handleExecute = () => {
    if (!preview) return;
    if (currentMeta.readOnly) {
      setFeedback({ type: 'success', text: preview.expectedOutcome });
      return;
    }
    if (reason.trim().length < 5) {
      setFeedback({ type: 'error', text: 'Please enter an audit reason (min 5 characters) before executing.' });
      return;
    }

    setFeedback(null);
    startTransition(async () => {
      const res = await upiCircleOperationAction(selectedAction, {
        account_id: currentMeta.needsAccount ? targetAccountId : undefined,
        reason: reason.trim(),
      });
      if (!res.success) {
        setFeedback({ type: 'error', text: res.error || 'Recovery execution failed.' });
        return;
      }
      setFeedback({
        type: 'success',
        text: `${preview.title} completed cleanly and recorded in financial audit logs.`,
      });
      setPreview(null);
      setReason('');
      onRecovered();
    });
  };

  return (
    <div className="space-y-5 animate-in fade-in duration-200">
      <div className="p-4 rounded-2xl bg-amber-500/10 border border-amber-400/30 text-amber-100 text-xs flex items-start gap-2.5">
        <ShieldAlert className="h-5 w-5 text-amber-300 shrink-0 mt-0.5" />
        <div>
          <strong className="text-white block">Non-Destructive Reset & Recovery Guarantee</strong>
          Resetting cycle counters or rebuilding queues never deletes historical deposits, UTRs, or ledger transactions. Every operation requires a preview, displays affected records, and logs before/after audit state.
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        {/* Operations Picker */}
        <Card className="bg-[#0A0A7A] border border-white/20 rounded-2xl lg:col-span-1">
          <CardHeader className="pb-3 border-b border-white/10">
            <CardTitle className="text-sm font-black uppercase tracking-wider text-white flex items-center gap-2">
              <Wrench className="h-4 w-4 text-[#FFFF00]" />
              <span>Recovery Operations</span>
            </CardTitle>
          </CardHeader>
          <CardContent className="p-3 space-y-1.5">
            {RECOVERY_OPS.map((op) => (
              <button
                key={op.action}
                type="button"
                onClick={() => {
                  setSelectedAction(op.action);
                  setPreview(null);
                  setFeedback(null);
                }}
                className={`w-full text-left p-3 rounded-xl transition-all cursor-pointer border ${
                  selectedAction === op.action
                    ? 'bg-[#FFFF00]/15 border-[#FFFF00] text-white'
                    : 'bg-white/5 border-transparent hover:bg-white/10 text-white/75'
                }`}
              >
                <div className="text-xs font-black">{op.label}</div>
                <div className="text-[10px] text-white/60 mt-0.5">{op.desc}</div>
              </button>
            ))}
          </CardContent>
        </Card>

        {/* Preview & Confirmation Console */}
        <Card className="bg-[#0A0A7A] border border-white/20 rounded-2xl lg:col-span-2">
          <CardHeader className="pb-3 border-b border-white/10">
            <CardTitle className="text-sm font-black uppercase tracking-wider text-white flex items-center gap-2">
              <RotateCcw className="h-4 w-4 text-[#00E676]" />
              <span>{currentMeta.label}</span>
            </CardTitle>
          </CardHeader>
          <CardContent className="p-5 space-y-4">
            <p className="text-xs text-white/75">{currentMeta.desc}</p>

            {currentMeta.needsAccount && (
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-white/80 uppercase tracking-wider">
                  Target UPI Account
                </label>
                <select
                  value={targetAccountId}
                  onChange={(e) => {
                    setTargetAccountId(e.target.value);
                    setPreview(null);
                  }}
                  className="w-full h-10 px-3 rounded-xl bg-[#05054B] border border-white/20 text-white text-xs"
                >
                  <option value="">Select UPI Account...</option>
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.accountCode} · {a.displayName} ({a.verifiedTransactionsCount}/{a.maxSuccessfulTransactions} · {a.status})
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="flex items-center gap-3 flex-wrap">
              <Button
                type="button"
                onClick={handlePreview}
                disabled={isPending || (currentMeta.needsAccount && !targetAccountId)}
                className="bg-[#3434FF] hover:bg-[#4848FF] text-white font-black text-xs uppercase tracking-wider rounded-xl h-10 px-5 gap-2 cursor-pointer"
              >
                {isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
                <span>Run Dry-Run Preview</span>
              </Button>
            </div>

            {preview && (
              <div className="p-4 rounded-2xl bg-[#060645] border border-white/15 space-y-3 animate-in fade-in">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-black uppercase text-[#FFFF00]">
                    Affected Records: {preview.affectedCount}
                  </span>
                  <span className="text-[11px] text-[#00E676] font-bold">Dry-Run Verified</span>
                </div>

                <p className="text-xs text-white/85">{preview.expectedOutcome}</p>

                {preview.warnings.length > 0 && (
                  <div className="p-2.5 rounded-xl bg-amber-500/15 border border-amber-400/30 text-amber-200 text-xs flex items-center gap-2">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <span>{preview.warnings.join(' ')}</span>
                  </div>
                )}

                {preview.affectedRecords.length > 0 && (
                  <div className="max-h-48 overflow-y-auto rounded-xl bg-black/30 p-3 text-[11px] font-mono text-white/80 space-y-1">
                    {preview.affectedRecords.map((rec, i) => (
                      <div key={i} className="truncate">
                        {JSON.stringify(rec)}
                      </div>
                    ))}
                  </div>
                )}

                {!currentMeta.readOnly && (
                  <div className="space-y-3 pt-2 border-t border-white/10">
                    <div className="space-y-1.5">
                      <label className="text-[11px] font-bold uppercase tracking-wider text-white/80">
                        Operational Reason (Logged Permanently) *
                      </label>
                      <Input
                        value={reason}
                        onChange={(e) => setReason(e.target.value)}
                        placeholder="e.g. Monthly cycle reset after bank reconciliation"
                        className="bg-[#05054B] border-white/20 text-white text-xs h-10 rounded-xl"
                      />
                    </div>
                    <Button
                      type="button"
                      onClick={handleExecute}
                      disabled={isPending || reason.trim().length < 5}
                      className="bg-[#00C853] hover:bg-[#00B048] text-[#08088F] font-black text-xs uppercase tracking-wider rounded-xl h-10 px-5 gap-2 cursor-pointer"
                    >
                      {isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                      <span>Confirm & Execute Recovery</span>
                    </Button>
                  </div>
                )}
              </div>
            )}

            {feedback && (
              <div
                className={`p-3 rounded-xl text-xs font-bold flex items-center gap-2 ${
                  feedback.type === 'success'
                    ? 'bg-emerald-500/15 border border-emerald-400/40 text-emerald-200'
                    : 'bg-red-500/15 border border-red-400/40 text-red-200'
                }`}
              >
                {feedback.type === 'success' ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                ) : (
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                )}
                <span>{feedback.text}</span>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
