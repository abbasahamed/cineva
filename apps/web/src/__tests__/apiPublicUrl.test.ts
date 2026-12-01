import { afterEach, describe, expect, it, vi } from 'vitest';
import { getPublicUrl } from '../services/api.js';

describe('public URL API trust', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('does not expose an inactive Quick Tunnel URL as shareable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        publicUrl: 'https://obsolete.trycloudflare.com',
        tunnelStatus: 'disconnected',
        tunnelActive: false,
        lanUrl: null,
        tunnelError: null,
      }),
    }));

    await expect(getPublicUrl()).resolves.toBeNull();

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        publicUrl: 'https://api.trycloudflare.com',
        tunnelStatus: 'connected',
        tunnelActive: true,
        lanUrl: null,
        tunnelError: null,
      }),
    }));
    await expect(getPublicUrl()).resolves.toBeNull();

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        publicUrl: 'https://pending-fallback.run.pinggy-free.link',
        tunnelStatus: 'starting',
        tunnelActive: false,
        lanUrl: null,
        tunnelError: null,
      }),
    }));
    await expect(getPublicUrl()).resolves.toBeNull();
  });

  it('preserves an active Quick Tunnel URL and a configured permanent HTTPS origin', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        publicUrl: 'https://current-tunnel.trycloudflare.com',
        tunnelStatus: 'connected',
        tunnelActive: true,
        lanUrl: null,
        tunnelError: null,
      }),
    }));
    await expect(getPublicUrl()).resolves.toBe('https://current-tunnel.trycloudflare.com');

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        publicUrl: 'https://cineva.example',
        tunnelStatus: 'disconnected',
        tunnelActive: false,
        lanUrl: null,
        tunnelError: null,
      }),
    }));
    await expect(getPublicUrl()).resolves.toBe('https://cineva.example');
  });
});
