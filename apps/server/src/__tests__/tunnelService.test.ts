import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import http from 'http';
import https from 'https';
import dns from 'dns';
import { EventEmitter } from 'events';
import request from 'supertest';
import {
  parseCloudflareQuickTunnelUrl,
  parsePinggyTunnelUrl,
  tunnelService,
} from '../services/tunnelService.js';
import { app } from '../index.js';
import { CONFIG } from '../config.js';

function installManagedChild() {
  const child = new EventEmitter() as any;
  child.killed = false;
  child.kill = vi.fn();
  (tunnelService as any).managedChild = child;
  (tunnelService as any).metricsOwner = child;
  (tunnelService as any).stopping = false;
  return child;
}

describe('TunnelService & Public URL Single Source of Truth Suite', () => {
  let originalEnableTunnel = CONFIG.ENABLE_TUNNEL;
  let originalClientUrl = CONFIG.CLIENT_URL;

  beforeEach(() => {
    vi.restoreAllMocks();
    originalEnableTunnel = CONFIG.ENABLE_TUNNEL;
    originalClientUrl = CONFIG.CLIENT_URL;
    CONFIG.ENABLE_TUNNEL = false;
    CONFIG.CLIENT_URL = 'http://localhost:5173';
    vi.stubEnv('CINEVA_PUBLIC_URL', '');
    vi.stubEnv('CLOUDFLARE_TUNNEL_DOMAIN', '');
    tunnelService.stop();
    (tunnelService as any).managedChild = null;
    (tunnelService as any).fallbackTunnelChild = null;
    (tunnelService as any).metricsOwner = null;
    (tunnelService as any).stopping = false;
    (tunnelService as any).cloudflareBlocked = false;
    (tunnelService as any).restartPort = null;
    installManagedChild();
    vi.spyOn(tunnelService, 'isUrlLive').mockResolvedValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    tunnelService.stop();
    (tunnelService as any).managedChild = null;
    (tunnelService as any).fallbackTunnelChild = null;
    (tunnelService as any).metricsOwner = null;
    (tunnelService as any).stopping = false;
    (tunnelService as any).restartPort = null;
    CONFIG.ENABLE_TUNNEL = originalEnableTunnel;
    CONFIG.CLIENT_URL = originalClientUrl;
  });

  it('1 & 2. Discovers hostname from metrics endpoint and serves via /api/system/public-url', async () => {
    // Mock the quicktunnel metrics endpoint
    const mockHttp = vi.spyOn(http, 'get').mockImplementation((options: any, callback?: any) => {
      const res = new EventEmitter() as any;
      res.statusCode = 200;
      process.nextTick(() => {
        if (callback) callback(res);
        res.emit('data', JSON.stringify({ hostname: 'acceptance-withdrawal-acts-desktops.trycloudflare.com' }));
        res.emit('end');
      });
      const req = new EventEmitter() as any;
      req.destroy = vi.fn();
      return req;
    });

    const url = await tunnelService.discoverCloudflaredTunnel();
    expect(url).toBe('https://acceptance-withdrawal-acts-desktops.trycloudflare.com');
    expect(tunnelService.getStatus()).toBe('starting');
    expect(tunnelService.getActiveTunnelUrl()).toBeNull();
    await tunnelService.verifyActiveTunnel();
    expect(tunnelService.getStatus()).toBe('connected');
    expect(tunnelService.getActiveTunnelUrl()).toBe('https://acceptance-withdrawal-acts-desktops.trycloudflare.com');

    // Test public-url endpoint
    const res = await request(app).get('/api/system/public-url');
    expect(res.status).toBe(200);
    expect(res.body.publicUrl).toBe('https://acceptance-withdrawal-acts-desktops.trycloudflare.com');
    expect(res.body.tunnelStatus).toBe('connected');
    expect(res.body.tunnelActive).toBe(true);
    expect(res.body.tunnelError).toBeNull();
  });

  it('3. Invalidates active URL immediately when tunnel process exits', async () => {
    const child = (tunnelService as any).managedChild;
    tunnelService.setActiveTunnelUrl('https://cingular-teaching-midwest-phd.trycloudflare.com');
    await tunnelService.verifyActiveTunnel();
    expect(tunnelService.getActiveTunnelUrl()).toBe('https://cingular-teaching-midwest-phd.trycloudflare.com');
    expect(tunnelService.getStatus()).toBe('connected');

    // Stop / exit tunnel
    tunnelService.handleChildExit(0, 4000, child);

    expect(tunnelService.getActiveTunnelUrl()).toBeNull();
    expect(tunnelService.getStatus()).toBe('disconnected');

    const res = await request(app).get('/api/system/public-url');
    expect(res.body.publicUrl).toBeNull();
    expect(res.body.tunnelActive).toBe(false);
    expect(res.body.tunnelStatus).toBe('disconnected');
  });

  it('4 & 5. Tunnel restarts with a different hostname; old hostname is never returned', async () => {
    // 1st hostname
    tunnelService.setActiveTunnelUrl('https://first-test-hostname.trycloudflare.com');
    await tunnelService.verifyActiveTunnel();
    expect(tunnelService.getActiveTunnelUrl()).toBe('https://first-test-hostname.trycloudflare.com');

    // Tunnel stops
    tunnelService.stop();
    expect(tunnelService.getActiveTunnelUrl()).toBeNull();

    // 2nd hostname discovered
    installManagedChild();
    vi.spyOn(http, 'get').mockImplementation((options: any, callback?: any) => {
      const res = new EventEmitter() as any;
      res.statusCode = 200;
      process.nextTick(() => {
        if (callback) callback(res);
        res.emit('data', JSON.stringify({ hostname: 'second-fresh-hostname.trycloudflare.com' }));
        res.emit('end');
      });
      const req = new EventEmitter() as any;
      req.destroy = vi.fn();
      return req;
    });

    const freshUrl = await tunnelService.discoverCloudflaredTunnel();
    expect(freshUrl).toBe('https://second-fresh-hostname.trycloudflare.com');
    expect(freshUrl).not.toContain('first-test-hostname');
    await tunnelService.verifyActiveTunnel();

    const res = await request(app).get('/api/system/public-url');
    expect(res.body.publicUrl).toBe('https://second-fresh-hostname.trycloudflare.com');
    expect(res.body.publicUrl).not.toContain('first-test-hostname');
  });

  it('6. Handles unavailable metrics endpoint gracefully without throwing or crashing', async () => {
    vi.spyOn(http, 'get').mockImplementation((options: any, callback?: any) => {
      const req = new EventEmitter() as any;
      req.destroy = vi.fn();
      process.nextTick(() => {
        req.emit('error', new Error('ECONNREFUSED 127.0.0.1:20241'));
      });
      return req;
    });

    const url = await tunnelService.discoverCloudflaredTunnel();
    expect(url).toBeNull();
    expect(tunnelService.getActiveTunnelUrl()).toBeNull();

    const res = await request(app).get('/api/system/public-url');
    expect(res.status).toBe(200);
    expect(res.body.publicUrl).toBeNull();
    expect(res.body.tunnelActive).toBe(false);
  });

  it('7. Handles malformed JSON from metrics endpoint safely', async () => {
    vi.spyOn(http, 'get').mockImplementation((options: any, callback?: any) => {
      const res = new EventEmitter() as any;
      res.statusCode = 200;
      process.nextTick(() => {
        if (callback) callback(res);
        res.emit('data', '<!DOCTYPE html><html><body>Error</body></html>');
        res.emit('end');
      });
      const req = new EventEmitter() as any;
      req.destroy = vi.fn();
      return req;
    });

    const url = await tunnelService.discoverCloudflaredTunnel();
    expect(url).toBeNull();
    expect(tunnelService.getActiveTunnelUrl()).toBeNull();
  });

  it('8. Handles empty hostname from metrics endpoint safely', async () => {
    vi.spyOn(http, 'get').mockImplementation((options: any, callback?: any) => {
      const res = new EventEmitter() as any;
      res.statusCode = 200;
      process.nextTick(() => {
        if (callback) callback(res);
        res.emit('data', JSON.stringify({ hostname: '' }));
        res.emit('end');
      });
      const req = new EventEmitter() as any;
      req.destroy = vi.fn();
      return req;
    });

    const url = await tunnelService.discoverCloudflaredTunnel();
    expect(url).toBeNull();
    expect(tunnelService.getActiveTunnelUrl()).toBeNull();
  });

  it('9. Child process error marks status as error and preserves error details', () => {
    tunnelService.stop();
    expect(tunnelService.getStatus()).toBe('disconnected');

    const child = installManagedChild();
    tunnelService.handleChildError(new Error('cloudflared binary missing or crashed'), 4000, child);

    expect(tunnelService.getStatus()).toBe('error');
    expect(tunnelService.getLastTunnelError()).toContain('cloudflared binary missing or crashed');
    expect(tunnelService.getActiveTunnelUrl()).toBeNull();
  });

  it('starts the Pinggy fallback after a cloudflared failure', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const child = (tunnelService as any).managedChild;
    const fallback = vi.spyOn(tunnelService, 'ensureSshTunnelRunning').mockImplementation(() => {});

    tunnelService.handleChildError(new Error('Quick Tunnel request failed'), 4000, child);

    expect(fallback).toHaveBeenCalledOnce();
    expect(fallback).toHaveBeenCalledWith(4000);
    expect((tunnelService as any).cloudflareBlocked).toBe(true);
    expect(tunnelService.getActiveTunnelUrl()).toBeNull();
  });

  it('10. Duplicate startup attempts do not spawn duplicate processes if already running', () => {
    const mockChild = new EventEmitter() as any;
    // `killed` means a signal was sent, not that the process has exited.
    mockChild.killed = true;
    mockChild.kill = vi.fn();
    (tunnelService as any).managedChild = mockChild;

    // Calling ensureCloudflaredRunning when managed child is active returns early
    tunnelService.ensureCloudflaredRunning(4000);
    expect((tunnelService as any).managedChild).toBe(mockChild);
  });

  it('does not discover a hostname from an unrelated metrics listener without its managed child', async () => {
    (tunnelService as any).managedChild = null;
    tunnelService.setActiveTunnelUrl(null);
    const getSpy = vi.spyOn(http, 'get');

    await expect(tunnelService.discoverCloudflaredTunnel()).resolves.toBeNull();
    expect(getSpy).not.toHaveBeenCalled();
  });

  it('does not trust the metrics port until the managed child confirms that it bound it', async () => {
    (tunnelService as any).metricsOwner = null;
    const getSpy = vi.spyOn(http, 'get');

    await expect(tunnelService.discoverCloudflaredTunnel()).resolves.toBeNull();
    expect(getSpy).not.toHaveBeenCalled();
  });

  it('ignores exit events from an obsolete child after a replacement is active', async () => {
    const oldChild = new EventEmitter() as any;
    const activeChild = installManagedChild();
    tunnelService.setActiveTunnelUrl('https://current-tunnel.trycloudflare.com');
    await tunnelService.verifyActiveTunnel();

    tunnelService.handleChildExit(1, 4000, oldChild);

    expect((tunnelService as any).managedChild).toBe(activeChild);
    expect(tunnelService.getActiveTunnelUrl()).toBe('https://current-tunnel.trycloudflare.com');
    expect(tunnelService.getStatus()).toBe('connected');
  });

  it('keeps a verified fallback URL when the failed cloudflared child exits', async () => {
    const cloudflared = (tunnelService as any).managedChild;
    (tunnelService as any).fallbackTunnelChild = new EventEmitter() as any;
    tunnelService.setActiveTunnelUrl('https://fallback.pinggy.link');
    await tunnelService.verifyActiveTunnel();

    tunnelService.handleChildExit(1, 4000, cloudflared);

    expect(tunnelService.getActiveTunnelUrl()).toBe('https://fallback.pinggy.link');
    expect(tunnelService.getStatus()).toBe('connected');
  });

  it('does not restart on an unavailable edge and reports connected only after reachability returns', async () => {
    const child = (tunnelService as any).managedChild;
    tunnelService.setActiveTunnelUrl('https://edge-check.trycloudflare.com');
    const probe = vi.spyOn(tunnelService, 'isUrlLive').mockResolvedValue(false);

    await expect(tunnelService.verifyActiveTunnel()).resolves.toBe(false);
    expect(tunnelService.getStatus()).toBe('starting');
    expect(tunnelService.getActiveTunnelUrl()).toBeNull();
    expect(child.kill).not.toHaveBeenCalled();

    probe.mockResolvedValue(true);
    await expect(tunnelService.verifyActiveTunnel()).resolves.toBe(true);
    expect(tunnelService.getStatus()).toBe('connected');
  });

  it('does not use a stale request Host header when tunnel mode has no active URL', async () => {
    const originalEnableTunnel = CONFIG.ENABLE_TUNNEL;
    const originalClientUrl = CONFIG.CLIENT_URL;
    CONFIG.ENABLE_TUNNEL = true;
    CONFIG.CLIENT_URL = 'http://localhost:5173';
    vi.stubEnv('CINEVA_PUBLIC_URL', '');
    vi.stubEnv('CLOUDFLARE_TUNNEL_DOMAIN', '');
    (tunnelService as any).managedChild = null;
    tunnelService.setActiveTunnelUrl(null);

    try {
      const res = await request(app)
        .get('/api/system/public-url')
        .set('Host', 'obsolete-hostname.trycloudflare.com')
        .set('x-forwarded-proto', 'https');
      expect(res.status).toBe(200);
      expect(res.body.publicUrl).toBeNull();
      expect(res.body.tunnelActive).toBe(false);
    } finally {
      CONFIG.ENABLE_TUNNEL = originalEnableTunnel;
      CONFIG.CLIENT_URL = originalClientUrl;
      (tunnelService as any).managedChild = installManagedChild();
    }
  });

  it('does not derive the public URL from Host or forwarded-proto when tunnel mode is off', async () => {
    const originalEnableTunnel = CONFIG.ENABLE_TUNNEL;
    const originalClientUrl = CONFIG.CLIENT_URL;
    CONFIG.ENABLE_TUNNEL = false;
    CONFIG.CLIENT_URL = 'https://configured.example';
    vi.stubEnv('CINEVA_PUBLIC_URL', '');
    vi.stubEnv('CLOUDFLARE_TUNNEL_DOMAIN', '');
    tunnelService.setActiveTunnelUrl(null);

    try {
      const res = await request(app)
        .get('/api/system/public-url')
        .set('Host', 'attacker.example')
        .set('x-forwarded-proto', 'http');
      expect(res.status).toBe(200);
      expect(res.body.publicUrl).toBe('https://configured.example');
    } finally {
      CONFIG.ENABLE_TUNNEL = originalEnableTunnel;
      CONFIG.CLIENT_URL = originalClientUrl;
    }
  });

  it('rejects malformed, insecure, or private public tunnel URLs', () => {
    tunnelService.setActiveTunnelUrl('http://insecure.example');
    expect(tunnelService.getActiveTunnelUrl()).toBeNull();
    expect(tunnelService.getStatus()).toBe('disconnected');

    tunnelService.setActiveTunnelUrl('https://user:password@example.com/path');
    expect(tunnelService.getActiveTunnelUrl()).toBeNull();
    tunnelService.setActiveTunnelUrl('https://192.168.1.20');
    expect(tunnelService.getActiveTunnelUrl()).toBeNull();

    tunnelService.setActiveTunnelUrl('https://api.trycloudflare.com');
    expect(tunnelService.getActiveTunnelUrl()).toBeNull();
    expect(tunnelService.getStatus()).toBe('disconnected');
  });

  it('accepts only provider-shaped tunnel hostnames', () => {
    expect(parseCloudflareQuickTunnelUrl('https://acceptance-withdrawal-acts-desktops.trycloudflare.com'))
      .toBe('https://acceptance-withdrawal-acts-desktops.trycloudflare.com');
    expect(parseCloudflareQuickTunnelUrl('https://api.trycloudflare.com')).toBeNull();
    expect(parseCloudflareQuickTunnelUrl('https://trycloudflare.com')).toBeNull();
    expect(parsePinggyTunnelUrl('https://abc-123.run.pinggy-free.link'))
      .toBe('https://abc-123.run.pinggy-free.link');
    expect(parsePinggyTunnelUrl('https://free.pinggy.io')).toBeNull();
  });

  it('rejects api.trycloudflare.com returned by the cloudflared quicktunnel endpoint', async () => {
    vi.spyOn(http, 'get').mockImplementation((_options: any, callback?: any) => {
      const res = new EventEmitter() as any;
      res.statusCode = 200;
      process.nextTick(() => {
        callback?.(res);
        res.emit('data', JSON.stringify({ hostname: 'api.trycloudflare.com' }));
        res.emit('end');
      });
      const req = new EventEmitter() as any;
      req.destroy = vi.fn();
      return req;
    });

    await expect(tunnelService.discoverCloudflaredTunnel()).resolves.toBeNull();
    expect(tunnelService.getActiveTunnelUrl()).toBeNull();
    expect(tunnelService.getStatus()).toBe('disconnected');
  });

  it('ignores an old verification result after a replacement URL is discovered', async () => {
    let finishOld!: (live: boolean) => void;
    vi.spyOn(tunnelService, 'isUrlLive').mockImplementation((url) =>
      url?.includes('old') ? new Promise((resolve) => { finishOld = resolve; }) : Promise.resolve(true));
    tunnelService.setActiveTunnelUrl('https://old-tunnel.trycloudflare.com');
    const oldProbe = tunnelService.verifyActiveTunnel();
    tunnelService.setActiveTunnelUrl('https://new-tunnel.trycloudflare.com');
    await expect(tunnelService.verifyActiveTunnel()).resolves.toBe(true);
    finishOld(false);
    await expect(oldProbe).resolves.toBe(false);
    expect(tunnelService.getActiveTunnelUrl()).toBe('https://new-tunnel.trycloudflare.com');
    expect(tunnelService.getStatus()).toBe('connected');
  });

  it('does not let a delayed Cloudflare probe overwrite a verified Pinggy fallback', async () => {
    let finishCloudflare!: (live: boolean) => void;
    vi.spyOn(tunnelService, 'isUrlLive').mockImplementation((url) =>
      url?.includes('trycloudflare')
        ? new Promise((resolve) => { finishCloudflare = resolve; })
        : Promise.resolve(true));

    tunnelService.setActiveTunnelUrl('https://old-cloudflare-tunnel.trycloudflare.com');
    const staleProbe = tunnelService.verifyActiveTunnel();
    (tunnelService as any).cloudflareBlocked = true;
    (tunnelService as any).fallbackTunnelChild = new EventEmitter();
    tunnelService.setActiveTunnelUrl(null);
    tunnelService.setActiveTunnelUrl('https://current-fallback.run.pinggy-free.link');
    await expect(tunnelService.verifyActiveTunnel()).resolves.toBe(true);

    finishCloudflare(true);
    await expect(staleProbe).resolves.toBe(false);
    expect(tunnelService.getActiveTunnelUrl()).toBe('https://current-fallback.run.pinggy-free.link');
    expect(tunnelService.getStatus()).toBe('connected');
  });

  it('ignores an older failed probe for the same URL after a newer probe succeeds', async () => {
    let finishOld!: (live: boolean) => void;
    vi.spyOn(tunnelService, 'isUrlLive')
      .mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }))
      .mockResolvedValueOnce(true);
    tunnelService.setActiveTunnelUrl('https://same-tunnel.trycloudflare.com');
    const oldProbe = tunnelService.verifyActiveTunnel();
    await expect(tunnelService.verifyActiveTunnel()).resolves.toBe(true);
    finishOld(false);
    await expect(oldProbe).resolves.toBe(false);
    expect(tunnelService.getActiveTunnelUrl()).toBe('https://same-tunnel.trycloudflare.com');
    expect(tunnelService.getStatus()).toBe('connected');
  });

  it('does not publish a URL after shutdown while its probe is pending', async () => {
    let finish!: (live: boolean) => void;
    vi.spyOn(tunnelService, 'isUrlLive').mockImplementation(() =>
      new Promise((resolve) => { finish = resolve; }));
    tunnelService.setActiveTunnelUrl('https://late-tunnel.trycloudflare.com');
    const probe = tunnelService.verifyActiveTunnel();
    tunnelService.stop();
    finish(true);
    await expect(probe).resolves.toBe(false);
    expect(tunnelService.getActiveTunnelUrl()).toBeNull();
    expect(tunnelService.getStatus()).toBe('disconnected');
  });

  it('restarts and stops only the child it owns', () => {
    const owned = (tunnelService as any).managedChild;
    const unrelated = { kill: vi.fn() };
    (tunnelService as any).cloudflareBlocked = true;
    const fallback = vi.spyOn(tunnelService, 'ensureSshTunnelRunning').mockImplementation(() => {});

    tunnelService.restartCloudflared();
    expect(owned.kill).toHaveBeenCalledOnce();
    expect(owned.kill).toHaveBeenCalledWith('SIGTERM');
    expect(unrelated.kill).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledOnce();
    tunnelService.stop();
    expect(owned.kill).toHaveBeenCalledOnce();
    expect(unrelated.kill).not.toHaveBeenCalled();
    (tunnelService as any).cloudflareBlocked = false;
  });

  it('requires DNS and a successful public HTTPS health response', async () => {
    vi.mocked(tunnelService.isUrlLive).mockRestore();
    const lookup = vi.spyOn(dns, 'lookup').mockImplementation(((_host: string, callback: any) => {
      process.nextTick(() => callback(null, '203.0.113.10', 4));
    }) as any);
    const get = vi.spyOn(https, 'get').mockImplementation(((_url: any, _options: any, callback: any) => {
      const response = new EventEmitter() as any;
      response.statusCode = 200;
      response.headers = { 'x-cineva-tunnel-instance': (tunnelService as any).probeToken };
      response.resume = vi.fn();
      process.nextTick(() => callback(response));
      return new EventEmitter() as any;
    }) as any);

    expect(await tunnelService.isUrlLive('https://live-tunnel.trycloudflare.com')).toBe(true);
    expect(get).toHaveBeenCalledWith(
      'https://live-tunnel.trycloudflare.com/api/system/tunnel-health',
      expect.objectContaining({ headers: { 'x-cineva-tunnel-probe': (tunnelService as any).probeToken } }),
      expect.any(Function),
    );

    get.mockImplementation(((_url: any, _options: any, callback: any) => {
      const response = new EventEmitter() as any;
      response.statusCode = 200;
      response.headers = {};
      response.resume = vi.fn();
      process.nextTick(() => callback(response));
      return new EventEmitter() as any;
    }) as any);
    expect(await tunnelService.isUrlLive('https://generic-server.trycloudflare.com')).toBe(false);

    get.mockImplementation(((_url: any, _options: any, callback: any) => {
      const response = new EventEmitter() as any;
      response.statusCode = 530;
      response.headers = {};
      response.resume = vi.fn();
      process.nextTick(() => callback(response));
      return new EventEmitter() as any;
    }) as any);
    expect(await tunnelService.isUrlLive('https://dead-tunnel.trycloudflare.com')).toBe(false);

    get.mockImplementation((() => {
      const req = new EventEmitter() as any;
      process.nextTick(() => req.emit('error', new Error('TLS failure')));
      return req;
    }) as any);
    expect(await tunnelService.isUrlLive('https://tls-failure.trycloudflare.com')).toBe(false);

    lookup.mockImplementation(((_host: string, callback: any) => {
      process.nextTick(() => callback(new Error('ENOTFOUND')));
    }) as any);
    get.mockClear();
    expect(await tunnelService.isUrlLive('https://dns-failure.trycloudflare.com')).toBe(false);
    expect(get).not.toHaveBeenCalled();
  });

  it('requires the private instance probe before answering tunnel health checks', async () => {
    const denied = await request(app).get('/api/system/tunnel-health');
    expect(denied.status).toBe(404);

    const probeToken = (tunnelService as any).probeToken;
    const accepted = await request(app)
      .get('/api/system/tunnel-health')
      .set('x-cineva-tunnel-probe', probeToken);
    expect(accepted.status).toBe(200);
    expect(accepted.headers['x-cineva-tunnel-instance']).toBe(probeToken);
    expect(accepted.body).toEqual({ status: 'ok' });
  });

  it('reports a clear error after repeated endpoint verification failures', async () => {
    vi.spyOn(tunnelService, 'isUrlLive').mockResolvedValue(false);
    tunnelService.setActiveTunnelUrl('https://failed-fallback.run.pinggy-free.link');

    await tunnelService.verifyActiveTunnel();
    await tunnelService.verifyActiveTunnel();
    await tunnelService.verifyActiveTunnel();

    expect(tunnelService.getActiveTunnelUrl()).toBeNull();
    expect(tunnelService.getStatus()).toBe('error');
    expect(tunnelService.getLastTunnelError()).toBe('Public endpoint did not reach this CINEVA instance');
    const response = await request(app).get('/api/system/public-url');
    expect(response.body.publicUrl).toBeNull();
    expect(response.body.tunnelActive).toBe(false);
    expect(response.body.tunnelStatus).toBe('error');
  });

  it('keeps LAN diagnostics independent from public tunnel verification', async () => {
    CONFIG.ENABLE_TUNNEL = true;
    const before = await request(app).get('/api/system/public-url');
    tunnelService.setActiveTunnelUrl('https://pending-tunnel.trycloudflare.com');
    const pending = await request(app).get('/api/system/public-url');
    expect(pending.body.publicUrl).toBeNull();
    expect(pending.body.lanUrl).toBe(before.body.lanUrl);
    await tunnelService.verifyActiveTunnel();
    const connected = await request(app).get('/api/system/public-url');
    expect(connected.body.publicUrl).toBe('https://pending-tunnel.trycloudflare.com');
    expect(connected.body.lanUrl).toBe(before.body.lanUrl);
  });
});
