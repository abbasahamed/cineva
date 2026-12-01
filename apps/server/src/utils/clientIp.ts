import { Request } from 'express';
import { isIP } from 'net';

/**
 * Trust forwarded client identity only from an explicitly configured proxy socket.
 * Set TRUSTED_PROXY_IPS to the proxy's direct peer address (for local cloudflared,
 * usually 127.0.0.1 and/or ::1) only when that listener is proxy-only.
 */
export function getClientIp(req: Request): string {
  const peer = req.socket.remoteAddress || req.ip || '';
  const cfConnectingIp = req.headers['cf-connecting-ip'];
  const trustedPeers = (process.env.TRUSTED_PROXY_IPS || '').split(',').map((ip) => ip.trim()).filter(Boolean);
  if (trustedPeers.includes(peer) && cfConnectingIp) {
    const rawIp = Array.isArray(cfConnectingIp) ? cfConnectingIp[0] : cfConnectingIp;
    const clientIp = String(rawIp).trim();
    if (isIP(clientIp)) return clientIp;
  }
  return peer || 'unknown';
}
