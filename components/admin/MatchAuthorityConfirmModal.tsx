'use client';

import React, { useState, useEffect } from 'react';
import { AlertTriangle, ShieldAlert, X, Loader2, ArrowRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

export interface DiffRow {
  label: string;
  before: string;
  after: string;
}

interface MatchAuthorityConfirmModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (reason: string, cascadeConfirmed: boolean) => Promise<void>;
  title: string;
  subtitle?: string;
  severity?: 'normal' | 'warning' | 'destructive';
  diffRows?: DiffRow[];
  affectedMatches?: Array<{
    id: string;
    match_position?: number;
    status?: string;
    score_a?: number;
    score_b?: number;
  }>;
  financialWarning?: string | null;
  requirePhrase?: string | null;
  defaultReason?: string;
  minReasonLength?: number;
  confirmLabel?: string;
  isLoading?: boolean;
  externalError?: string | null;
}

export function MatchAuthorityConfirmModal({
  isOpen,
  onClose,
  onConfirm,
  title,
  subtitle,
  severity = 'warning',
  diffRows = [],
  affectedMatches = [],
  financialWarning = null,
  requirePhrase = null,
  defaultReason = '',
  minReasonLength = 5,
  confirmLabel = 'Confirm Action',
  isLoading = false,
  externalError = null,
}: MatchAuthorityConfirmModalProps) {
  const [reason, setReason] = useState(defaultReason);
  const [phraseInput, setPhraseInput] = useState('');
  const [cascadeChecked, setCascadeChecked] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      setReason(defaultReason);
      setPhraseInput('');
      setCascadeChecked(false);
      setLocalError(null);
    }
  }, [isOpen, defaultReason]);

  if (!isOpen) return null;

  const needsCascadeAck = affectedMatches.length > 0;
  const trimmedReason = reason.trim();
  const phraseValid = !requirePhrase || phraseInput.trim().toUpperCase() === requirePhrase.toUpperCase();
  const canSubmit =
    trimmedReason.length >= minReasonLength &&
    phraseValid &&
    (!needsCascadeAck || cascadeChecked) &&
    !isLoading;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (trimmedReason.length < minReasonLength) {
      setLocalError(`Reason must be at least ${minReasonLength} characters.`);
      return;
    }
    if (!phraseValid) {
      setLocalError(`Please type "${requirePhrase}" exactly to confirm.`);
      return;
    }
    if (needsCascadeAck && !cascadeChecked) {
      setLocalError('You must acknowledge downstream bracket recalculation to continue.');
      return;
    }
    setLocalError(null);
    await onConfirm(trimmedReason, needsCascadeAck ? cascadeChecked : false);
  };

  const accentBorder =
    severity === 'destructive'
      ? 'border-red-500/40 bg-red-950/30'
      : severity === 'warning'
      ? 'border-amber-500/40 bg-amber-950/20'
      : 'border-blue-500/40 bg-blue-950/20';

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-[100000] flex items-center justify-center p-3 sm:p-4 bg-black/80 backdrop-blur-sm"
    >
      <div className="relative w-full max-w-lg max-h-[92dvh] overflow-y-auto rounded-3xl border border-white/15 bg-[#08081F] text-white shadow-2xl p-5 sm:p-6 space-y-4">
        <div className="flex items-start justify-between gap-3 border-b border-white/10 pb-3">
          <div className="flex items-center gap-3 min-w-0">
            <div
              className={`h-10 w-10 shrink-0 rounded-xl flex items-center justify-center border ${accentBorder}`}
            >
              {severity === 'destructive' ? (
                <ShieldAlert className="h-5 w-5 text-red-400" />
              ) : (
                <AlertTriangle className="h-5 w-5 text-[#FFFF00]" />
              )}
            </div>
            <div className="min-w-0">
              <h3 className="text-base font-black uppercase tracking-wide text-white truncate">
                {title}
              </h3>
              {subtitle && <p className="text-xs text-white/60 mt-0.5">{subtitle}</p>}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isLoading}
            className="text-white/50 hover:text-white p-1 rounded-lg cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Before -> After Diff Preview */}
        {diffRows.length > 0 && (
          <div className="rounded-2xl border border-white/10 bg-white/5 p-3.5 space-y-2">
            <span className="text-[10px] font-black uppercase tracking-wider text-white/50 block">
              State Change Preview (Preserved in Audit History)
            </span>
            <div className="space-y-1.5">
              {diffRows.map((row, idx) => (
                <div
                  key={idx}
                  className="flex flex-wrap items-center justify-between gap-2 text-xs bg-black/30 rounded-xl px-3 py-2"
                >
                  <span className="font-bold text-white/70">{row.label}</span>
                  <div className="flex items-center gap-2 font-mono">
                    <span className="text-red-300/90 line-through">{row.before}</span>
                    <ArrowRight className="h-3.5 w-3.5 text-white/40 shrink-0" />
                    <span className="text-[#00E676] font-bold">{row.after}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Downstream Knockout Cascade Impact */}
        {needsCascadeAck && (
          <div className="rounded-2xl border border-amber-500/40 bg-amber-500/10 p-3.5 space-y-2">
            <div className="flex items-center gap-2 text-xs font-black uppercase text-amber-300">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>Downstream Bracket Cascade Detected ({affectedMatches.length} match(es))</span>
            </div>
            <p className="text-xs text-amber-100/80 leading-relaxed">
              Downstream matches already contain results or scores. Proceeding will recalculate
              advancing slots, clear impacted later-round results, unlock affected predictions, and
              restore eliminated players so the bracket remains consistent.
            </p>
            <div className="max-h-28 overflow-y-auto space-y-1 text-[11px] font-mono text-amber-200/90 bg-black/30 rounded-xl p-2">
              {affectedMatches.map((am) => (
                <div key={am.id} className="flex items-center justify-between gap-2">
                  <span>Match #{am.match_position ?? '?'} ({am.id.slice(0, 8)})</span>
                  <span>
                    {am.status} ({am.score_a ?? 0}-{am.score_b ?? 0})
                  </span>
                </div>
              ))}
            </div>
            <label className="flex items-start gap-2 pt-1 cursor-pointer text-xs text-amber-100">
              <input
                type="checkbox"
                checked={cascadeChecked}
                onChange={(e) => setCascadeChecked(e.target.checked)}
                className="mt-0.5 rounded border-amber-400"
              />
              <span>
                I confirm resetting impacted downstream matches to maintain bracket integrity.
              </span>
            </label>
          </div>
        )}

        {/* Financial Warning */}
        {financialWarning && (
          <div className="rounded-2xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200 flex items-start gap-2">
            <ShieldAlert className="h-4 w-4 text-rose-400 shrink-0 mt-0.5" />
            <span>{financialWarning}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-3">
          <div>
            <label className="text-[11px] font-bold uppercase tracking-wider text-white/70 block mb-1.5">
              Mandatory Audit Reason *
            </label>
            <textarea
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Explain why this match override/action is being performed..."
              disabled={isLoading}
              className="w-full rounded-xl border border-white/15 bg-white/5 px-3 py-2 text-xs text-white placeholder:text-white/35 focus:outline-none focus:ring-2 focus:ring-[#FFFF00]/50"
            />
          </div>

          {requirePhrase && (
            <div>
              <label className="text-[11px] font-bold uppercase tracking-wider text-red-300 block mb-1.5">
                Type <span className="font-mono text-[#FFFF00]">{requirePhrase}</span> to authorize *
              </label>
              <Input
                value={phraseInput}
                onChange={(e) => setPhraseInput(e.target.value)}
                placeholder={requirePhrase}
                disabled={isLoading}
                className="bg-white/5 border-red-400/40 text-white font-mono text-xs"
              />
            </div>
          )}

          {(localError || externalError) && (
            <div className="rounded-xl border border-red-500/40 bg-red-500/15 px-3 py-2 text-xs text-red-200 font-semibold">
              {localError || externalError}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-white/10">
            <Button
              type="button"
              variant="ghost"
              onClick={onClose}
              disabled={isLoading}
              className="rounded-full text-xs text-white/70 hover:text-white hover:bg-white/10"
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={!canSubmit}
              className={`rounded-full text-xs font-black uppercase px-5 cursor-pointer ${
                severity === 'destructive'
                  ? 'bg-red-600 hover:bg-red-700 text-white'
                  : 'bg-[#FFFF00] hover:bg-yellow-300 text-[#050515]'
              }`}
            >
              {isLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : confirmLabel}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
