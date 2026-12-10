'use client';

import React, { useState, useTransition } from 'react';
import { X, Upload, Loader2, QrCode, ShieldCheck, AlertCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { upiCircleOperationAction, uploadUpiAccountQrAction } from '@/app/actions/upiCircleActions';
import type { UpiAccountRecord, UpiAccountStatus } from '@/types/upiCircle';

interface UpiCircleFleetModalProps {
  account: UpiAccountRecord | null;
  defaultLimit: number;
  onClose: () => void;
  onSaved: () => void;
}

export default function UpiCircleFleetModal({
  account,
  defaultLimit,
  onClose,
  onSaved,
}: UpiCircleFleetModalProps) {
  const isEdit = Boolean(account);
  const [displayName, setDisplayName] = useState(account?.displayName || '');
  const [upiId, setUpiId] = useState(account?.upiId || '');
  const [holderName, setHolderName] = useState(account?.accountHolderName || '');
  const [phone, setPhone] = useState(account?.phoneNumber || '');
  const [qrUrl, setQrUrl] = useState(account?.qrCodeUrl || '');
  const [maxLimit, setMaxLimit] = useState(String(account?.maxSuccessfulTransactions ?? defaultLimit ?? 17));
  const [priority, setPriority] = useState(String(account?.priority ?? 100));
  const [queueOrder, setQueueOrder] = useState(String(account?.queueOrder ?? 1));
  const [status, setStatus] = useState<UpiAccountStatus>(account?.status || 'queued');
  const [notes, setNotes] = useState(account?.notes || '');
  const [scheduledActivateAt, setScheduledActivateAt] = useState(
    account?.scheduledActivateAt ? account.scheduledActivateAt.slice(0, 16) : ''
  );
  const [uploadingQr, setUploadingQr] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const handleQrUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadingQr(true);
    setError(null);
    try {
      const fd = new FormData();
      fd.append('file', file);
      if (account?.id) fd.append('accountId', account.id);
      const res = await uploadUpiAccountQrAction(fd);
      if (!res.success || !res.data?.publicUrl) {
        setError(res.error || 'Failed to upload QR image.');
      } else {
        setQrUrl(res.data.publicUrl);
      }
    } catch (err: any) {
      setError(err?.message || 'Upload error.');
    } finally {
      setUploadingQr(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const parsedLimit = Math.max(1, parseInt(maxLimit, 10) || 17);
    const parsedPriority = parseInt(priority, 10) || 100;
    const parsedOrder = parseInt(queueOrder, 10) || 1;

    if (!upiId.includes('@')) {
      setError('Please enter a valid UPI ID (e.g. handle@bank).');
      return;
    }

    startTransition(async () => {
      const payload = {
        account_id: account?.id,
        display_name: displayName.trim() || holderName.trim(),
        upi_id: upiId.trim(),
        account_holder_name: holderName.trim(),
        phone_number: phone.trim() || null,
        qr_code_url: qrUrl.trim() || null,
        max_successful_transactions: parsedLimit,
        priority: parsedPriority,
        queue_order: parsedOrder,
        status: isEdit ? undefined : status,
        scheduled_activate_at: scheduledActivateAt ? new Date(scheduledActivateAt).toISOString() : null,
        notes: notes.trim() || null,
      };

      const res = await upiCircleOperationAction(isEdit ? 'update_account' : 'create_account', payload);
      if (!res.success) {
        setError(res.error || 'Failed to save UPI account.');
        return;
      }
      onSaved();
      onClose();
    });
  };

  return (
    <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/80 backdrop-blur-md">
      <div className="relative max-w-xl w-full max-h-[90dvh] overflow-y-auto bg-[#0A0A7A] border border-white/20 rounded-3xl p-5 sm:p-6 shadow-2xl text-white space-y-5">
        <div className="flex items-center justify-between pb-3 border-b border-white/10">
          <div className="flex items-center gap-2.5">
            <div className="h-9 w-9 rounded-xl bg-[#FFFF00]/15 border border-[#FFFF00]/40 flex items-center justify-center text-[#FFFF00]">
              <QrCode className="h-5 w-5" />
            </div>
            <div>
              <h3 className="text-base font-black font-display uppercase tracking-wider">
                {isEdit ? `Edit ${account?.accountCode}` : 'Add New UPI Account'}
              </h3>
              <p className="text-[11px] text-white/60">Configure QR asset, transfer limit, and queue priority</p>
            </div>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-white/10 text-white/60 hover:text-white cursor-pointer">
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <div className="space-y-1">
              <label className="text-[11px] font-bold uppercase tracking-wider text-white/75">Display Name *</label>
              <Input
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="e.g. HDFC Primary QR 02"
                required
                className="bg-[#05054B] border-white/20 text-white text-xs h-10 rounded-xl"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[11px] font-bold uppercase tracking-wider text-white/75">Account Holder *</label>
              <Input
                value={holderName}
                onChange={(e) => setHolderName(e.target.value)}
                placeholder="Legal banking name"
                required
                className="bg-[#05054B] border-white/20 text-white text-xs h-10 rounded-xl"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[11px] font-bold uppercase tracking-wider text-white/75">UPI ID *</label>
              <Input
                value={upiId}
                onChange={(e) => setUpiId(e.target.value)}
                placeholder="merchant@okhdfcbank"
                required
                className="bg-[#05054B] border-white/20 text-white font-mono text-xs h-10 rounded-xl"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[11px] font-bold uppercase tracking-wider text-white/75">Phone / GPay Number</label>
              <Input
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="9207516227"
                className="bg-[#05054B] border-white/20 text-white font-mono text-xs h-10 rounded-xl"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[11px] font-bold uppercase tracking-wider text-white/75">
                Transfer Limit (Default 17)
              </label>
              <Input
                type="number"
                min={1}
                max={1000}
                value={maxLimit}
                onChange={(e) => setMaxLimit(e.target.value)}
                required
                className="bg-[#05054B] border-white/20 text-white font-mono text-xs h-10 rounded-xl"
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <label className="text-[11px] font-bold uppercase tracking-wider text-white/75">Priority (1=Top)</label>
                <Input
                  type="number"
                  min={1}
                  max={999}
                  value={priority}
                  onChange={(e) => setPriority(e.target.value)}
                  className="bg-[#05054B] border-white/20 text-white font-mono text-xs h-10 rounded-xl"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[11px] font-bold uppercase tracking-wider text-white/75">Queue Order</label>
                <Input
                  type="number"
                  min={1}
                  value={queueOrder}
                  onChange={(e) => setQueueOrder(e.target.value)}
                  className="bg-[#05054B] border-white/20 text-white font-mono text-xs h-10 rounded-xl"
                />
              </div>
            </div>

            {!isEdit && (
              <div className="space-y-1">
                <label className="text-[11px] font-bold uppercase tracking-wider text-white/75">Initial Lifecycle</label>
                <select
                  value={status}
                  onChange={(e) => setStatus(e.target.value as UpiAccountStatus)}
                  className="w-full h-10 px-3 rounded-xl bg-[#05054B] border border-white/20 text-white text-xs"
                >
                  <option value="queued">Queued (Ready in Queue)</option>
                  <option value="draft">Draft</option>
                  <option value="paused">Paused</option>
                </select>
              </div>
            )}

            <div className="space-y-1">
              <label className="text-[11px] font-bold uppercase tracking-wider text-white/75">Scheduled Activate (Optional)</label>
              <Input
                type="datetime-local"
                value={scheduledActivateAt}
                onChange={(e) => setScheduledActivateAt(e.target.value)}
                className="bg-[#05054B] border-white/20 text-white text-xs h-10 rounded-xl"
              />
            </div>
          </div>

          {/* QR Image Upload */}
          <div className="p-3.5 rounded-2xl bg-[#060645] border border-white/15 flex flex-col sm:flex-row items-center gap-4">
            <div className="h-24 w-24 rounded-xl bg-white p-1.5 flex items-center justify-center shrink-0">
              {qrUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={qrUrl} alt="QR preview" className="h-full w-full object-contain rounded" />
              ) : (
                <QrCode className="h-10 w-10 text-slate-400" />
              )}
            </div>
            <div className="flex-1 space-y-2 w-full">
              <label className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-bold cursor-pointer border border-white/15">
                {uploadingQr ? <Loader2 className="h-4 w-4 animate-spin text-[#FFFF00]" /> : <Upload className="h-4 w-4 text-[#FFFF00]" />}
                <span>{uploadingQr ? 'Uploading QR...' : qrUrl ? 'Replace QR Image' : 'Upload QR Image'}</span>
                <input type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" onChange={handleQrUpload} className="hidden" />
              </label>
              <Input
                value={qrUrl}
                onChange={(e) => setQrUrl(e.target.value)}
                placeholder="Or paste CDN QR URL (auto-generated intent QR if empty)"
                className="bg-[#05054B] border-white/20 text-white font-mono text-[11px] h-9 rounded-xl"
              />
            </div>
          </div>

          <div className="space-y-1">
            <label className="text-[11px] font-bold uppercase tracking-wider text-white/75">Internal Notes</label>
            <Input
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="e.g. Monthly bank statement rotation slot #2"
              className="bg-[#05054B] border-white/20 text-white text-xs h-10 rounded-xl"
            />
          </div>

          {error && (
            <div className="p-3 rounded-xl bg-red-500/15 border border-red-400/40 text-red-200 text-xs flex items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={onClose} className="border-white/20 text-white text-xs rounded-xl h-10 px-4">
              Cancel
            </Button>
            <Button type="submit" disabled={isPending || uploadingQr} className="bg-[#FFFF00] hover:bg-[#E6E600] text-[#08088F] font-black text-xs uppercase tracking-wider rounded-xl h-10 px-5 gap-1.5 cursor-pointer">
              {isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />}
              <span>{isEdit ? 'Save Account Changes' : 'Create UPI Account'}</span>
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
