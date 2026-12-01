import React, { useState, useEffect } from 'react';
import { X, Copy, Check, Share2, Globe, AlertCircle, Sparkles } from 'lucide-react';
import { useToast } from './Toast.js';
import {
  copyToClipboard,
  isPrivateAddress,
  getRoomInviteUrl,
  copyFromPromise,
  shareRoomInviteOnWhatsApp,
} from '../utils/inviteUtils.js';
import { getNetworkSystemInfo, PublicUrlInfo } from '../services/api.js';

interface ShareModalProps {
  isOpen: boolean;
  roomCode: string;
  roomName: string;
  onClose: () => void;
}

export const ShareModal: React.FC<ShareModalProps> = ({
  isOpen,
  roomCode,
  onClose,
}) => {
  const { showToast } = useToast();
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);

  const [netInfo, setNetInfo] = useState<PublicUrlInfo | null>(null);
  const [universalUrl, setUniversalUrl] = useState<string>('');
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    if (!isOpen || !roomCode) return;
    let cancelled = false;
    setIsLoading(true);

    const loadUniversalLink = async () => {
      try {
        const [info, invite] = await Promise.all([
          getNetworkSystemInfo(),
          getRoomInviteUrl(roomCode, { forceRefresh: true, maxWaitMs: 0 }),
        ]);
        if (cancelled) return;
        setNetInfo(info);

        setUniversalUrl(invite && !isPrivateAddress(invite) ? invite : '');
      } catch (err: any) {
        console.debug('Failed loading network info for ShareModal:', err?.message);
        if (!cancelled) {
          setNetInfo(null);
          setUniversalUrl('');
        }
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };

    loadUniversalLink();
    const interval = setInterval(loadUniversalLink, 5000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [isOpen, roomCode]);

  if (!isOpen) return null;

  const isTunnelLive = Boolean(universalUrl && netInfo?.tunnelActive && netInfo?.tunnelStatus === 'connected');
  const isInviteAvailable = Boolean(universalUrl && !isPrivateAddress(universalUrl));
  const isTunnelStarting = Boolean(netInfo?.tunnelStatus === 'starting' || (isLoading && !universalUrl));

  const handleCopyLink = async () => {
    try {
      const urlPromise = getRoomInviteUrl(roomCode, { forceRefresh: true }).then((url) => {
        if (isPrivateAddress(url) || !url.startsWith('https://')) throw new Error('Public invite link is not ready yet');
        return url;
      });
      const ok = await copyFromPromise(urlPromise);
      const currentUrl = await urlPromise;
      if (ok) {
        setUniversalUrl(currentUrl);
        setCopiedLink(true);
        showToast('Invite link copied to clipboard', 'success');
        setTimeout(() => setCopiedLink(false), 2000);
      } else {
        showToast('Failed to copy to clipboard', 'error');
      }
    } catch (err: any) {
      showToast(err?.message || 'Public invite link is not ready yet', 'error');
    }
  };

  const handleCopyCode = async () => {
    const ok = await copyToClipboard(roomCode);
    if (ok) {
      setCopiedCode(true);
      showToast('Room code copied to clipboard', 'success');
      setTimeout(() => setCopiedCode(false), 2000);
    }
  };

  const handleWhatsAppShare = async () => {
    try {
      const currentUrl = await shareRoomInviteOnWhatsApp(roomCode);
      if (!currentUrl) {
        showToast('Popup blocked: please allow popups to open WhatsApp.', 'error');
        return;
      }
      setUniversalUrl(currentUrl);
      showToast('Opening WhatsApp...', 'success');
    } catch (err: any) {
      showToast(err?.message || 'Public invite link is not ready yet', 'error');
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/65 backdrop-blur-md animate-fadeIn"
    >
      <div className="relative w-full max-w-lg bg-[#0e111d]/90 backdrop-blur-2xl border border-white/[0.15] rounded-3xl shadow-[inset_0_1.2px_1px_0_rgba(255,255,255,0.32),inset_0_-1px_0_rgba(0,0,0,0.5),0_24px_60px_-12px_rgba(0,0,0,0.85)] p-6 sm:p-7 overflow-hidden animate-scaleUp">
        {/* Ambient Top Glow */}
        <div className="absolute top-0 left-0 right-0 h-[1px] bg-gradient-to-r from-transparent via-white/40 to-transparent pointer-events-none" />
        <div className="absolute -top-24 -left-24 w-48 h-48 rounded-full bg-indigo-500/15 blur-3xl pointer-events-none" />
        <div className="absolute -bottom-24 -right-24 w-48 h-48 rounded-full bg-violet-500/15 blur-3xl pointer-events-none" />

        {/* Header */}
        <div className="relative flex items-center justify-between pb-4 border-b border-white/[0.10] mb-5">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-gradient-to-br from-indigo-500/25 to-violet-500/15 border border-white/20 flex items-center justify-center text-indigo-300 shadow-[inset_0_1px_1px_rgba(255,255,255,0.35),0_4px_14px_rgba(99,102,241,0.25)]">
              <Share2 className="w-4.5 h-4.5" />
            </div>
            <div>
              <h3 className="font-semibold text-base text-slate-100 tracking-tight">Invite to Watch</h3>
              <p className="text-xs text-slate-300/80">Share with friends on any device or network</p>
            </div>
          </div>
          <button
            onClick={onClose}
            aria-label="Close modal"
            className="w-8 h-8 rounded-full bg-white/[0.06] hover:bg-white/[0.14] border border-white/[0.12] text-slate-300 hover:text-white transition-all flex items-center justify-center active:scale-95 shadow-[inset_0_1px_0_rgba(255,255,255,0.1)]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Universal Link Experience */}
        <div className="space-y-4 animate-fadeIn">
          {isInviteAvailable ? (
            <div>
              <div className="flex items-center justify-between mb-2">
                <label className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider flex items-center gap-1.5">
                  <Globe className="w-3.5 h-3.5 text-indigo-400" />
                  Universal Invite Link
                </label>
                <span className="text-[10px] px-2.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 flex items-center gap-1 font-medium">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                  {isTunnelLive ? 'Live HTTPS' : 'HTTPS link'}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  readOnly
                  value={universalUrl}
                  className="flex-1 px-3.5 py-2.5 rounded-xl glass-input text-xs font-mono text-slate-200 select-all focus:outline-none"
                />
                <button
                  type="button"
                  onClick={handleCopyLink}
                  className="flex items-center gap-1.5 px-4 py-2.5 rounded-xl glass-btn-primary text-white text-xs font-medium transition-all shadow-sm active:scale-95 shrink-0"
                >
                  {copiedLink ? <Check className="w-3.5 h-3.5 text-emerald-300" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedLink ? 'Copied' : 'Copy Link'}</span>
                </button>
              </div>
            </div>
          ) : isTunnelStarting ? (
            <div className="p-4 rounded-2xl bg-amber-500/10 border border-amber-500/20 text-xs text-amber-200/90 flex items-start gap-2.5">
              <AlertCircle className="w-4 h-4 text-amber-300 shrink-0 mt-0.5 animate-pulse" />
              <div>
                <strong className="text-white block font-medium mb-0.5">Public sharing is connecting…</strong>
                <span>Preparing secure universal link. Guests can join directly once the connection initializes.</span>
              </div>
            </div>
          ) : (
            <div className="p-4 rounded-2xl bg-rose-500/10 border border-rose-500/20 text-xs text-rose-200/90 flex items-start gap-2.5">
              <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <div>
                <strong className="text-white block font-medium mb-0.5">Public sharing is offline</strong>
                <span>
                  {netInfo?.tunnelError || "Public tunnel is not active. Run 'npm run start:share' on the host machine to enable remote access."}
                </span>
              </div>
            </div>
          )}

          {/* Simple explanation banner */}
          <div className="p-3 rounded-2xl bg-indigo-500/10 border border-indigo-500/20 text-xs text-indigo-200/90 leading-relaxed flex items-center gap-2.5">
            <Sparkles className="w-4 h-4 text-indigo-300 shrink-0" />
            <p className="text-[11.5px] leading-snug">
              Works on Wi-Fi and mobile data. No additional app installation required.
            </p>
          </div>
        </div>

        {/* Room Code & WhatsApp Action Footer */}
        <div className="mt-5 pt-4 border-t border-white/[0.08] flex items-center justify-between">
          <div>
            <div className="text-[10px] text-slate-400 uppercase tracking-wider font-semibold">Room Code</div>
            <div className="font-mono font-bold text-lg text-brand-300 tracking-wider">{roomCode}</div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleCopyCode}
              className="flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.08] text-slate-200 text-xs font-medium transition-all active:scale-95"
            >
              {copiedCode ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedCode ? 'Copied' : 'Copy Code'}</span>
            </button>
            <button
              type="button"
              onClick={handleWhatsAppShare}
              disabled={!isInviteAvailable}
              className={`flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl text-xs font-semibold transition-all active:scale-95 shadow-sm ${
                isInviteAvailable ? 'opacity-100' : 'opacity-50 cursor-not-allowed'
              }`}
              style={{ background: '#25D366', color: '#072412' }}
            >
              <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor">
                <path d="M12.04 2c-5.46 0-9.91 4.45-9.91 9.91 0 1.75.46 3.45 1.32 4.95L2.05 22l5.25-1.38c1.45.79 3.08 1.21 4.74 1.21 5.46 0 9.91-4.45 9.91-9.91 0-2.65-1.03-5.14-2.9-7.01A9.816 9.816 0 0012.04 2zm.01 1.67c4.54 0 8.24 3.7 8.24 8.24 0 2.2-.86 4.28-2.42 5.84-1.56 1.56-3.64 2.41-5.84 2.41-1.49 0-2.95-.39-4.23-1.15l-.3-.18-3.13.82.83-3.05-.2-.31a8.196 8.196 0 01-1.26-4.38c0-4.54 3.7-8.24 8.24-8.24zm4.52 11.66c-.25-.13-1.47-.72-1.7-.81-.23-.08-.39-.13-.56.13-.17.25-.64.81-.79.97-.14.17-.29.19-.54.06-.25-.13-1.06-.39-2.03-1.25-.75-.67-1.26-1.5-1.41-1.75-.14-.25-.02-.39.11-.51.11-.11.25-.29.37-.44.13-.14.17-.25.25-.42.08-.17.04-.31-.02-.44-.06-.13-.56-1.35-.77-1.85-.2-.49-.41-.42-.56-.43h-.48c-.17 0-.44.06-.67.31-.23.25-.88.86-.88 2.1 0 1.24.9 2.44 1.03 2.61.13.17 1.78 2.72 4.31 3.81.6.26 1.07.42 1.44.54.61.19 1.16.17 1.6.1.49-.07 1.47-.6 1.68-1.18.21-.58.21-1.08.15-1.18-.06-.1-.23-.17-.48-.29z" />
              </svg>
              <span>WhatsApp</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
