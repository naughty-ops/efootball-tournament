'use client';

import React, { useState, useEffect, useCallback } from 'react';
import Image from 'next/image';
import { createPortal } from 'react-dom';
import {
  Share2,
  Download,
  Copy,
  Check,
  X,
  Image as ImageIcon,
  Loader2,
  RefreshCw,
  AlertCircle,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import type { BracketOverview } from '@/services/bracketService';
import {
  generateBracketImageResult,
  type GeneratedBracketImage,
} from '@/lib/bracket/bracketImageGenerator';
import { cn } from '@/lib/utils';

interface BracketImageShareModalProps {
  isOpen: boolean;
  onClose: () => void;
  bracket: BracketOverview | null;
}

export function BracketImageShareModal({
  isOpen,
  onClose,
  bracket,
}: BracketImageShareModalProps) {
  const [imageResult, setImageResult] = useState<GeneratedBracketImage | null>(null);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedImage, setCopiedImage] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const publicUrl =
    typeof window !== 'undefined' && bracket?.tournament?.id
      ? `${window.location.origin}/t/${bracket.tournament.id}`
      : bracket?.tournament?.id
      ? `https://www.e-football.in/t/${bracket.tournament.id}`
      : undefined;

  const buildImage = useCallback(async () => {
    if (!bracket) return;
    setGenerating(true);
    setError(null);
    setStatusMessage(null);
    try {
      const result = await generateBracketImageResult(bracket, publicUrl);
      setImageResult(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to generate bracket image.';
      setError(msg);
    } finally {
      setGenerating(false);
    }
  }, [bracket, publicUrl]);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const timer = setTimeout(() => {
      if (!cancelled) {
        void buildImage();
      }
    }, 0);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [isOpen, buildImage, onClose]);

  if (!isOpen || typeof document === 'undefined') return null;

  const handleDownload = () => {
    if (!imageResult) return;
    const link = document.createElement('a');
    link.href = imageResult.dataUrl;
    link.download = imageResult.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setStatusMessage('Bracket PNG downloaded!');
  };

  const handleCopyImage = async () => {
    if (!imageResult) return;
    try {
      if (
        typeof navigator !== 'undefined' &&
        navigator.clipboard &&
        typeof navigator.clipboard.write === 'function' &&
        typeof ClipboardItem !== 'undefined'
      ) {
        await navigator.clipboard.write([
          new ClipboardItem({ 'image/png': imageResult.blob }),
        ]);
        setCopiedImage(true);
        setStatusMessage('Bracket image copied to clipboard!');
        setTimeout(() => setCopiedImage(false), 2500);
        return;
      }
      setStatusMessage('Direct image copy is unavailable in this browser. Use Download PNG instead.');
    } catch {
      setStatusMessage('Clipboard permission denied. Use Download PNG instead.');
    }
  };

  const handleNativeShareImage = async () => {
    if (!imageResult || !bracket) return;
    const title = `${bracket.tournament.name} — Playoff Bracket`;
    const text = `Check out the live playoff bracket for ${bracket.tournament.name}!`;

    try {
      const file = new File([imageResult.blob], imageResult.filename, {
        type: 'image/png',
      });

      if (
        typeof navigator !== 'undefined' &&
        typeof navigator.canShare === 'function' &&
        navigator.canShare({ files: [file] }) &&
        typeof navigator.share === 'function'
      ) {
        await navigator.share({
          files: [file],
          title,
          text,
        });
        return;
      }

      if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
        await navigator.share({
          title,
          text,
          url: publicUrl,
        });
        return;
      }

      handleDownload();
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') return;
      handleDownload();
    }
  };

  const canUseWebShare = typeof navigator !== 'undefined' && 'share' in navigator;

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Share Playoff Bracket Image"
      data-swipe-ignore="true"
      className="fixed inset-0 z-[99999] flex items-center justify-center p-3 sm:p-4 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))]"
    >
      <div
        className="fixed inset-0 bg-black/70 backdrop-blur-xs animate-in fade-in duration-200"
        onClick={onClose}
      />

      <div className="relative z-10 w-full max-w-3xl max-h-[92dvh] overflow-y-auto rounded-3xl border border-white/20 bg-[#0A0A7A] text-white p-4 sm:p-6 shadow-2xl space-y-4 animate-in zoom-in-95 duration-200">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-white/15 pb-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="h-10 w-10 rounded-2xl bg-[#FFFF00] text-[#08088F] flex items-center justify-center shrink-0 shadow-md">
              <ImageIcon className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-base sm:text-lg font-black uppercase tracking-tight text-white">
                  Share Playoff Bracket Image
                </h3>
                <Badge className="bg-[#3434FF] text-[#FFFF00] border border-white/15 text-[9px] font-black uppercase">
                  HD PNG
                </Badge>
              </div>
              <p className="text-xs text-[#D9DCFF]/80 font-semibold truncate">
                {bracket?.tournament.name || 'Tournament Playoff Bracket'}
              </p>
            </div>
          </div>

          <button
            type="button"
            aria-label="Close modal"
            onClick={onClose}
            className="text-white/60 hover:text-white p-2 rounded-xl hover:bg-white/10 transition-colors shrink-0 cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Image Preview Canvas Area */}
        <div className="rounded-2xl border border-white/15 bg-[#06064A] p-3 sm:p-4 flex flex-col items-center justify-center min-h-[220px]">
          {generating ? (
            <div className="py-12 flex flex-col items-center gap-3 text-center">
              <Loader2 className="h-8 w-8 animate-spin text-[#FFFF00]" />
              <p className="text-xs font-black uppercase tracking-wider text-[#D9DCFF]">
                Rendering HD Playoff Bracket Poster...
              </p>
            </div>
          ) : error ? (
            <div className="py-8 flex flex-col items-center gap-3 text-center max-w-sm">
              <AlertCircle className="h-8 w-8 text-[#FF168B]" />
              <p className="text-xs font-bold text-[#FF168B]">{error}</p>
              <Button
                size="sm"
                onClick={buildImage}
                className="bg-[#FFFF00] text-[#08088F] font-black rounded-xl gap-1.5"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>Retry</span>
              </Button>
            </div>
          ) : imageResult ? (
            <div className="w-full flex flex-col items-center gap-2">
              <Image
                src={imageResult.dataUrl}
                alt={`${bracket?.tournament.name || 'Playoff'} bracket preview`}
                width={imageResult.width * 2}
                height={imageResult.height * 2}
                unoptimized
                className="max-h-[52dvh] w-auto max-w-full h-auto rounded-xl border border-white/20 shadow-xl object-contain"
              />
              <span className="text-[10px] font-semibold text-[#D9DCFF]/70">
                Resolution: {imageResult.width * 2} × {imageResult.height * 2} px (PNG)
              </span>
            </div>
          ) : null}
        </div>

        {statusMessage && (
          <div className="px-3 py-2 rounded-xl bg-emerald-500/20 border border-emerald-400/40 text-emerald-200 text-xs font-bold text-center">
            {statusMessage}
          </div>
        )}

        {/* Action Buttons */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1">
          <Button
            type="button"
            disabled={!imageResult || generating}
            onClick={handleDownload}
            className="h-10 rounded-xl font-black text-xs bg-[#FFFF00] hover:bg-[#FFFF00]/90 text-[#08088F] gap-2 shadow-md"
          >
            <Download className="h-4 w-4 shrink-0" />
            <span>Download PNG</span>
          </Button>

          <Button
            type="button"
            variant="outline"
            disabled={!imageResult || generating}
            onClick={handleCopyImage}
            className={cn(
              'h-10 rounded-xl font-black text-xs border-white/25 bg-[#1212B8] hover:bg-[#3434FF] text-white gap-2',
              copiedImage && 'border-emerald-400 bg-emerald-600 text-white'
            )}
          >
            {copiedImage ? <Check className="h-4 w-4 shrink-0" /> : <Copy className="h-4 w-4 shrink-0" />}
            <span>{copiedImage ? 'Image Copied!' : 'Copy Image'}</span>
          </Button>

          {canUseWebShare ? (
            <Button
              type="button"
              disabled={!imageResult || generating}
              onClick={handleNativeShareImage}
              className="h-10 rounded-xl font-black text-xs bg-[#3434FF] hover:bg-[#3434FF]/85 text-white border border-white/20 gap-2 shadow-md"
            >
              <Share2 className="h-4 w-4 shrink-0" />
              <span>Share Image</span>
            </Button>
          ) : (
            <Button
              type="button"
              variant="outline"
              disabled={generating}
              onClick={buildImage}
              className="h-10 rounded-xl font-black text-xs border-white/25 bg-white/10 hover:bg-white/20 text-white gap-2"
            >
              <RefreshCw className="h-4 w-4 shrink-0" />
              <span>Refresh Preview</span>
            </Button>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
