import { describe, expect, it } from 'vitest';
import { advanceTunnelReadiness, getVerifiedTunnelUrl } from '../../../../scripts/tunnel-readiness.mjs';

describe('share startup tunnel readiness', () => {
  it('rejects pending, failed, and inconsistent tunnel responses', () => {
    expect(getVerifiedTunnelUrl({
      publicUrl: 'https://api.trycloudflare.com',
      tunnelStatus: 'connected',
      tunnelActive: true,
    })).toBeNull();
    expect(getVerifiedTunnelUrl({
      publicUrl: null,
      tunnelStatus: 'error',
      tunnelActive: false,
    })).toBeNull();
    expect(getVerifiedTunnelUrl({
      publicUrl: 'https://fallback.run.pinggy-free.link',
      tunnelStatus: 'connected',
      tunnelActive: false,
    })).toBeNull();
  });

  it('announces only a stable, verified final provider URL', () => {
    const cloudflare = advanceTunnelReadiness(null, 0, {
      publicUrl: 'https://old-cloudflare-tunnel.trycloudflare.com',
      tunnelStatus: 'connected',
      tunnelActive: true,
    });
    expect(cloudflare.readyUrl).toBeNull();

    const firstPinggy = advanceTunnelReadiness(cloudflare.previousUrl, cloudflare.confirmations, {
      publicUrl: 'https://current-fallback.run.pinggy-free.link',
      tunnelStatus: 'connected',
      tunnelActive: true,
    });
    expect(firstPinggy.readyUrl).toBeNull();

    const confirmedPinggy = advanceTunnelReadiness(firstPinggy.previousUrl, firstPinggy.confirmations, {
      publicUrl: 'https://current-fallback.run.pinggy-free.link',
      tunnelStatus: 'connected',
      tunnelActive: true,
    });
    expect(confirmedPinggy.readyUrl).toBe('https://current-fallback.run.pinggy-free.link');
  });
});
