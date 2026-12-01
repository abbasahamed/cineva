import { CONFIG } from '../config.js';
import { isPrivateLanIPv4 } from '../services/networkDiscovery.js';

export function isAllowedOrigin(origin: string | undefined, activeTunnelUrl?: string | null): boolean {
  if (!origin) return true;

  try {
    const parsed = new URL(origin);
    if (activeTunnelUrl && parsed.origin === new URL(activeTunnelUrl).origin) return true;

    const port = parsed.port ? parseInt(parsed.port, 10) : (parsed.protocol === 'https:' ? 443 : 80);
    const serverPort = CONFIG.PORT || 4000;
    const isExpectedPort = port === serverPort || (CONFIG.NODE_ENV !== 'production' && (port === 5173 || port === 4173));
    if (isPrivateLanIPv4(parsed.hostname) && isExpectedPort) return true;

    if (CONFIG.NODE_ENV !== 'production' &&
        (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') &&
        (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
      return true;
    }
  } catch {
    return false;
  }

  return CONFIG.ALLOWED_ORIGINS.some((allowed) => {
    try {
      return new URL(allowed).origin === origin;
    } catch {
      return allowed === origin;
    }
  });
}
