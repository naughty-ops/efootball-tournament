'use client';

import React, { useState, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { QRCodeSVG } from 'qrcode.react';
import {
  Share2,
  Copy,
  Check,
  Download,
  QrCode,
  Globe,
  X,
  ExternalLink,
  Image as ImageIcon,
  Loader2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import { isKnockoutRoundName, type BracketOverview } from '@/services/bracketService';
import { BracketImageShareModal } from '@/components/tournament/BracketImageShareModal';

interface ShareModalProps {
  isOpen: boolean;
  onClose: () => void;
  tournamentId: string;
  tournamentName: string;
  hasBracket?: boolean;
  bracket?: BracketOverview | null;
  onRequestBracket?: () => Promise<BracketOverview | null>;
}

export function ShareModal({
  isOpen,
  onClose,
  tournamentId,
  tournamentName,
  hasBracket = false,
  bracket = null,
  onRequestBracket,
}: ShareModalProps) {
  const [copied, setCopied] = useState(false);
  const [loadingBracket, setLoadingBracket] = useState(false);
  const [fetchedBracket, setFetchedBracket] = useState<BracketOverview | null>(null);
  const [isBracketImageOpen, setIsBracketImageOpen] = useState(false);
  const [bracketNotice, setBracketNotice] = useState<string | null>(null);
  const qrRef = useRef<HTMLDivElement>(null);

  const activeBracket = bracket || fetchedBracket;

  const handleOpenBracketImage = async () => {
    setBracketNotice(null);
    let targetBracket = activeBracket;
    if (!targetBracket && onRequestBracket) {
      setLoadingBracket(true);
      try {
        targetBracket = await onRequestBracket();
        setFetchedBracket(targetBracket);
      } finally {
        setLoadingBracket(false);
      }
    }

    const hasKnockoutRounds =
      targetBracket?.rounds?.some((r) => isKnockoutRoundName(r.name)) ?? false;

    if (!targetBracket || !hasKnockoutRounds || targetBracket.status === 'Not Generated') {
      setBracketNotice('Playoff bracket fixtures have not been generated yet.');
      return;
    }

    setIsBracketImageOpen(true);
  };

  useEffect(() => {
    if (!isOpen) {
      document.body.style.overflow = '';
      return;
    }
    document.body.style.overflow = 'hidden';
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = '';
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [isOpen, onClose]);

  if (!isOpen || typeof document === 'undefined') return null;

  // Generate dynamic public URL (works locally, preview, and production)
  const getPublicUrl = () => {
    if (typeof window !== 'undefined') {
      return `${window.location.origin}/t/${tournamentId}`;
    }
    const domain = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';
    return `${domain}/t/${tournamentId}`;
  };

  const publicUrl = getPublicUrl();

  const handleCopyLink = async () => {
    try {
      await navigator.clipboard.writeText(publicUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch (err) {
      console.error('Failed to copy link:', err);
    }
  };

  const handleDownloadQR = () => {
    if (!qrRef.current) return;
    const svgElement = qrRef.current.querySelector('svg');
    if (!svgElement) return;

    const svgData = new XMLSerializer().serializeToString(svgElement);
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    const img = new Image();

    img.onload = () => {
      canvas.width = img.width + 40;
      canvas.height = img.height + 40;
      if (ctx) {
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 20, 20);
        const pngFile = canvas.toDataURL('image/png');
        const downloadLink = document.createElement('a');
        const safeName = tournamentName.replace(/[^a-zA-Z0-9]/g, '_');
        downloadLink.download = `${safeName}_QR.png`;
        downloadLink.href = pngFile;
        downloadLink.click();
      }
    };

    img.src = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svgData)));
  };

  const handleNativeShare = async () => {
    if (typeof navigator !== 'undefined' && 'share' in navigator) {
      try {
        await navigator.share({
          title: tournamentName,
          text: `Follow live matches and results for ${tournamentName} on eFootball Tournament Platform!`,
          url: publicUrl,
        });
      } catch (err) {
        console.log('User cancelled share', err);
      }
    } else {
      handleCopyLink();
    }
  };

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-[99999] flex items-center justify-center p-3 sm:p-4 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))]"
    >
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-black/60 backdrop-blur-xs animate-in fade-in duration-200"
        onClick={onClose}
      />

      {/* Modal Card */}
      <div className="relative w-full max-w-md max-h-[90dvh] overflow-y-auto bg-white border border-slate-200 rounded-3xl p-5 sm:p-6 shadow-2xl z-10 space-y-5 animate-in zoom-in-95 duration-200">
        {/* Header */}
        <div className="flex items-start justify-between gap-2 border-b border-slate-100 pb-3">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded-2xl bg-[#0B3323] text-emerald-400 flex items-center justify-center shrink-0 shadow-xs">
              <Share2 className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <h3 className="text-base font-black text-[#0B3323] tracking-tight">
                Share Public Tournament
              </h3>
              <p className="text-xs text-slate-500 font-semibold truncate max-w-[200px] sm:max-w-[240px]">
                {tournamentName}
              </p>
            </div>
          </div>

          <button
            type="button"
            aria-label="Close modal"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-700 p-2 rounded-xl hover:bg-slate-100 transition-colors shrink-0 cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Public URL Box */}
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <label className="text-[11px] font-extrabold uppercase text-[#0B3323] tracking-wider block">
              Permanent Public URL
            </label>
            <Badge className="bg-emerald-600 text-white font-bold text-[9px] uppercase border-0 whitespace-nowrap shrink-0">
              PUBLIC READ-ONLY
            </Badge>
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 p-1.5 bg-slate-50 rounded-2xl border border-slate-200">
            <input
              type="text"
              readOnly
              value={publicUrl}
              className="flex-1 bg-transparent px-3 py-1 text-xs font-mono text-[#0B3323] outline-none truncate"
            />
            <Button
              size="sm"
              onClick={handleCopyLink}
              className={cn(
                'h-8 px-3 text-xs font-bold gap-1.5 rounded-xl transition-all shadow-2xs shrink-0 justify-center',
                copied
                  ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                  : 'bg-[#0B3323] hover:bg-[#0B3323]/90 text-white'
              )}
            >
              {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              <span>{copied ? 'Copied!' : 'Copy Link'}</span>
            </Button>
          </div>
        </div>

        {/* QR Code Section */}
        <Card className="p-4 bg-gradient-to-b from-[#F4F8F5] to-white border border-slate-200 rounded-2xl flex flex-col items-center justify-center space-y-3">
          <div className="flex items-center gap-1.5 text-xs font-black text-[#0B3323] uppercase tracking-wider">
            <QrCode className="h-4 w-4 text-emerald-600" />
            <span>Tournament QR Code</span>
          </div>

          <div ref={qrRef} className="p-3 bg-white rounded-2xl border border-slate-200 shadow-xs">
            <QRCodeSVG
              value={publicUrl}
              size={160}
              bgColor="#FFFFFF"
              fgColor="#0B3323"
              level="H"
              includeMargin={false}
            />
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 w-full pt-1">
            <Button
              variant="outline"
              size="sm"
              onClick={handleDownloadQR}
              className="w-full sm:flex-1 h-8 text-xs font-bold gap-1.5 border-slate-300 text-[#0B3323] rounded-xl hover:bg-emerald-50 justify-center"
            >
              <Download className="h-3.5 w-3.5 text-emerald-600" />
              <span>Download QR</span>
            </Button>

            {typeof navigator !== 'undefined' && 'share' in navigator && (
              <Button
                size="sm"
                onClick={handleNativeShare}
                className="w-full sm:flex-1 h-8 text-xs font-bold gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl shadow-2xs justify-center"
              >
                <Share2 className="h-3.5 w-3.5" />
                <span>Share App</span>
              </Button>
            )}
          </div>
        </Card>

        {/* Playoff Bracket Image Export */}
        {hasBracket && (
          <div className="rounded-2xl border border-[#3434FF]/25 bg-[#08088F]/5 p-3.5 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-xs font-black text-[#08088F] uppercase tracking-wider">
                  Playoff Bracket Poster
                </p>
                <p className="text-[11px] text-slate-600 font-medium">
                  Export full symmetrical knockout tree as an HD PNG image.
                </p>
              </div>
              <Badge className="bg-[#08088F] text-[#FFFF00] font-black text-[9px] uppercase border-0 shrink-0">
                IMAGE
              </Badge>
            </div>

            <Button
              type="button"
              size="sm"
              disabled={loadingBracket}
              onClick={handleOpenBracketImage}
              className="w-full h-9 text-xs font-black gap-2 bg-[#08088F] hover:bg-[#1212B8] text-[#FFFF00] rounded-xl shadow-xs justify-center"
            >
              {loadingBracket ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ImageIcon className="h-3.5 w-3.5" />
              )}
              <span>{loadingBracket ? 'Loading Bracket...' : 'Share Playoff Bracket Image'}</span>
            </Button>

            {bracketNotice && (
              <p className="text-[11px] font-semibold text-amber-700 text-center">
                {bracketNotice}
              </p>
            )}
          </div>
        )}

        {/* Public Access Note */}
        <div className="flex items-center justify-between px-3 py-2 bg-emerald-50/70 border border-emerald-200 rounded-xl text-[11px] text-emerald-950 font-semibold">
          <span className="flex items-center gap-1.5">
            <Globe className="h-3.5 w-3.5 text-emerald-600 shrink-0" />
            <span>Anyone with this link can view matches & bracket.</span>
          </span>
          <a
            href={publicUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="text-emerald-700 hover:text-emerald-900 font-extrabold flex items-center gap-1 hover:underline shrink-0"
          >
            <span>Preview</span>
            <ExternalLink className="h-3 w-3" />
          </a>
        </div>
      </div>

      <BracketImageShareModal
        isOpen={isBracketImageOpen}
        onClose={() => setIsBracketImageOpen(false)}
        bracket={activeBracket}
      />
    </div>,
    document.body
  );
}
