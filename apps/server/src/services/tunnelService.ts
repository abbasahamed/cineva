import http from 'http';
import https from 'https';
import dns from 'dns';
import crypto from 'crypto';
import { execSync, spawn, ChildProcess } from 'child_process';
import { CONFIG } from '../config.js';
import { logger } from '../utils/logger.js';

export type TunnelStatus = 'disconnected' | 'starting' | 'connected' | 'error';

function normalizeHttpsOrigin(raw: string): string | null {
  try {
    const value = raw.trim();
    const parsed = new URL(value.includes('://') ? value : `https://${value}`);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.pathname !== '/' ||
        parsed.search || parsed.hash || parsed.port || !parsed.hostname.includes('.') ||
        /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|::1$)/i.test(parsed.hostname)) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function parseCloudflareQuickTunnelUrl(raw: string): string | null {
  const origin = normalizeHttpsOrigin(raw);
  if (!origin) return null;
  const hostname = new URL(origin).hostname.toLowerCase();
  return /^[a-z0-9]+(?:-[a-z0-9]+)+\.trycloudflare\.com$/.test(hostname) ? origin : null;
}

export function parsePinggyTunnelUrl(raw: string): string | null {
  const origin = normalizeHttpsOrigin(raw);
  if (!origin) return null;
  const hostname = new URL(origin).hostname.toLowerCase();
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.(?:free\.pinggy\.net|run\.pinggy-free\.link|pinggy\.link)$/.test(hostname)
    ? origin
    : null;
}

class TunnelService {
  private activeTunnelUrl: string | null = null;
  private candidateTunnelUrl: string | null = null;
  private candidateProbeFailures = 0;
  private verificationVersion = 0;
  private verificationAttempt = 0;
  private tunnelStatus: TunnelStatus = 'disconnected';
  private lastTunnelError: string | null = null;
  private managedChild: ChildProcess | null = null;
  private metricsOwner: ChildProcess | null = null;
  private fallbackTunnelChild: ChildProcess | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private isChecking = false;
  private cloudflareBlocked = false;
  private readonly metricsPort = 20241;
  private exitHandlerRegistered = false;
  private stopping = false;
  private readonly probeToken = crypto.randomBytes(24).toString('hex');

  constructor() {
    const rawEnv = (process.env.CINEVA_PUBLIC_URL || process.env.CLOUDFLARE_TUNNEL_DOMAIN || '').trim().replace(/\/+$/, '');
    if (rawEnv) this.setActiveTunnelUrl(rawEnv);
    this.registerProcessExitHandlers();
  }

  private registerProcessExitHandlers(): void {
    if (this.exitHandlerRegistered) return;
    this.exitHandlerRegistered = true;

    const cleanup = () => {
      this.stop();
    };

    process.once('exit', cleanup);
    process.once('SIGINT', cleanup);
    process.once('SIGTERM', cleanup);
  }

  public getStatus(): TunnelStatus {
    return this.tunnelStatus;
  }

  public getLastTunnelError(): string | null {
    return this.lastTunnelError;
  }

  public getActiveTunnelUrl(): string | null {
    return this.activeTunnelUrl;
  }

  /**
   * Record a candidate; only verifyActiveTunnel may publish it.
   */
  public setActiveTunnelUrl(url: string | null): void {
    this.setCandidateTunnelUrl(url);
  }

  private setCandidateTunnelUrl(url: string | null): boolean {
    if (!url) {
      this.verificationVersion++;
      this.candidateTunnelUrl = null;
      this.candidateProbeFailures = 0;
      this.activeTunnelUrl = null;
      this.tunnelStatus = 'disconnected';
      return true;
    }
    const formatted = this.validPublicUrl(url);
    if (!formatted || formatted === this.candidateTunnelUrl) return false;
    this.verificationVersion++;
    this.candidateTunnelUrl = formatted;
    this.candidateProbeFailures = 0;
    this.activeTunnelUrl = null;
    this.tunnelStatus = 'starting';
    this.lastTunnelError = null;
    return true;
  }

  private validPublicUrl(raw: string): string | null {
    const origin = normalizeHttpsOrigin(raw);
    if (!origin) return null;
    const hostname = new URL(origin).hostname.toLowerCase();
    if (hostname.endsWith('.trycloudflare.com')) return parseCloudflareQuickTunnelUrl(origin);
    if (hostname.endsWith('.pinggy.net') || hostname.endsWith('.pinggy-free.link') || hostname.endsWith('.pinggy.link')) {
      return parsePinggyTunnelUrl(origin);
    }
    return origin;
  }

  public getProbeResponse(probe: string | undefined): string | null {
    if (!probe) return null;
    const supplied = Buffer.from(probe);
    const expected = Buffer.from(this.probeToken);
    if (supplied.length !== expected.length) return null;
    return crypto.timingSafeEqual(supplied, expected) ? this.probeToken : null;
  }

  /**
   * DNS plus public HTTPS health check. A failed probe does not restart a child.
   */
  public async isUrlLive(urlStr: string | null): Promise<boolean> {
    if (!urlStr) return false;
    try {
      const valid = this.validPublicUrl(urlStr);
      if (!valid) return false;
      const parsed = new URL(valid);
      const dnsOk = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 3000);
        dns.lookup(parsed.hostname, (err, address) => {
          clearTimeout(timer);
          resolve(!err && Boolean(address));
        });
      });
      if (!dnsOk) return false;
      return await new Promise<boolean>((resolve) => {
        const req = https.get(`${valid}/api/system/tunnel-health`, {
          timeout: 3000,
          headers: { 'x-cineva-tunnel-probe': this.probeToken },
        }, (res) => {
          res.resume();
          resolve(res.statusCode === 200 && res.headers['x-cineva-tunnel-instance'] === this.probeToken);
        });
        req.on('error', () => resolve(false));
        req.on('timeout', () => { req.destroy(); resolve(false); });
      });
    } catch {
      return false;
    }
  }

  public async verifyActiveTunnel(): Promise<boolean> {
    const candidate = this.candidateTunnelUrl;
    const version = this.verificationVersion;
    if (!candidate) return false;
    const wasConnected = this.activeTunnelUrl === candidate && this.tunnelStatus === 'connected';
    const attempt = ++this.verificationAttempt;
    const live = await this.isUrlLive(candidate);
    if (version !== this.verificationVersion || attempt !== this.verificationAttempt ||
        candidate !== this.candidateTunnelUrl || this.stopping) return false;
    this.activeTunnelUrl = live ? candidate : null;
    if (live) {
      this.candidateProbeFailures = 0;
      this.tunnelStatus = 'connected';
      this.lastTunnelError = null;
      if (!wasConnected) logger.info('[TunnelService] Public tunnel verified', { publicUrl: candidate });
    } else {
      this.candidateProbeFailures++;
      this.tunnelStatus = this.candidateProbeFailures >= 3 ? 'error' : 'starting';
      this.lastTunnelError = 'Public endpoint did not reach this CINEVA instance';
    }
    return live;
  }

  /**
   * Forcibly restarts cloudflared to obtain a fresh quick tunnel.
   */
  public restartCloudflared(localPort: number = CONFIG.PORT || 4000): void {
    logger.warn('[TunnelService] Restarting tunnel process to obtain fresh live tunnel...');
    this.stopChildren();
    this.setActiveTunnelUrl(null);
    this.stopping = false;
    this.tunnelStatus = 'starting';
    this.ensureCloudflaredRunning(localPort);
  }

  private stopChildren(): void {
    this.metricsOwner = null;
    if (this.managedChild) {
      try {
        this.managedChild.kill('SIGTERM');
      } catch { }
      this.managedChild = null;
    }
    if (this.fallbackTunnelChild) {
      try {
        this.fallbackTunnelChild.kill('SIGTERM');
      } catch { }
      this.fallbackTunnelChild = null;
    }
  }

  /**
   * Attempt to discover Cloudflare quick-tunnel hostname by querying local cloudflared metrics / quicktunnel API.
   * Strictly queries the single authoritative metricsPort (20241) tied to our managed tunnel.
   */
  public async discoverCloudflaredTunnel(): Promise<string | null> {
    if (!this.managedChild || this.metricsOwner !== this.managedChild || this.stopping ||
        this.cloudflareBlocked || this.fallbackTunnelChild) return null;
    const owner = this.managedChild;
    try {
      const tunnelUrl = await this.queryCloudflaredQuickTunnel(this.metricsPort);
      if (tunnelUrl && this.managedChild === owner && this.metricsOwner === owner && !this.stopping &&
          !this.cloudflareBlocked && !this.fallbackTunnelChild) {
        this.setCandidateTunnelUrl(tunnelUrl);
        return tunnelUrl;
      }
    } catch { }

    // Fallback: check /metrics if /quicktunnel was not JSON
    try {
      const metricsUrl = await this.queryCloudflaredMetrics(this.metricsPort);
      if (metricsUrl && this.managedChild === owner && this.metricsOwner === owner && !this.stopping &&
          !this.cloudflareBlocked && !this.fallbackTunnelChild) {
        this.setCandidateTunnelUrl(metricsUrl);
        return metricsUrl;
      }
    } catch { }

    return this.candidateTunnelUrl;
  }

  public handleChildError(err: any, localPort: number = CONFIG.PORT || 4000, child?: ChildProcess): void {
    if (this.stopping || (child && this.managedChild !== child)) return;
    logger.warn('[TunnelService] cloudflared process error', { error: err?.message });
    this.managedChild = null;
    this.metricsOwner = null;
    if (!this.fallbackTunnelChild) {
      this.setActiveTunnelUrl(null);
      this.tunnelStatus = 'error';
    }
    this.lastTunnelError = err?.message || 'cloudflared error';
    if (process.env.NODE_ENV !== 'test') {
      this.cloudflareBlocked = true;
      this.ensureSshTunnelRunning(localPort);
    }
  }

  public handleChildExit(code: number | null, localPort: number = CONFIG.PORT || 4000, child?: ChildProcess): void {
    if (this.stopping || (child && this.managedChild !== child)) return;
    this.managedChild = null;
    this.metricsOwner = null;
    if (!this.fallbackTunnelChild) {
      this.setActiveTunnelUrl(null);
      this.tunnelStatus = code === 0 ? 'disconnected' : 'error';
    }
    if (code !== 0) {
      this.lastTunnelError = `cloudflared exited with code ${code}`;
    }
    if (code !== 0 && !this.activeTunnelUrl && process.env.NODE_ENV !== 'test') {
      logger.warn('[TunnelService] cloudflared exited non-zero. Activating SSH fallback tunnel...');
      this.cloudflareBlocked = true;
      this.ensureSshTunnelRunning(localPort);
    }
  }

  /**
   * Auto-spawn cloudflared quick tunnel if no managed tunnel process is running and binary is available.
   * If Cloudflare is blocked by ISP/firewall, automatically falls back to native SSH HTTPS tunneling.
   */
  public ensureCloudflaredRunning(localPort: number = CONFIG.PORT || 4000): void {
    if (this.managedChild || this.stopping) {
      return;
    }
    if (this.cloudflareBlocked) {
      this.ensureSshTunnelRunning(localPort);
      return;
    }

    let whichBin = '';
    try {
      const whichCmd = process.platform === 'win32' ? 'where cloudflared' : 'which cloudflared';
      const out = execSync(whichCmd, { encoding: 'utf8', timeout: 1000 }).trim();
      whichBin = out.split(/\r?\n/)[0].trim();
    } catch {
      logger.warn(`[TunnelService] cloudflared not found in PATH. Activating SSH-HTTPS tunnel on port 443...`);
      this.ensureSshTunnelRunning(localPort);
      return;
    }

    try {
      this.tunnelStatus = 'starting';
      this.lastTunnelError = null;
      const token = (process.env.CLOUDFLARE_TUNNEL_TOKEN || '').trim();

      let child: ChildProcess;
      if (token) {
        logger.info('[TunnelService] Auto-spawning Cloudflare Named Tunnel process with token...', { bin: whichBin });
        // Pass the token via env so it does not show up in `ps` output.
        child = spawn(whichBin, ['tunnel', 'run'], {
          stdio: ['ignore', 'ignore', 'pipe'],
          env: { ...process.env, TUNNEL_TOKEN: token },
        });
      } else {
        logger.info('[TunnelService] Auto-spawning Cloudflare Quick Tunnel process...', { bin: whichBin, localPort, metricsPort: this.metricsPort });
        child = spawn(whichBin, ['tunnel', '--url', `http://localhost:${localPort}`, '--metrics', `127.0.0.1:${this.metricsPort}`], {
          stdio: ['ignore', 'ignore', 'pipe'],
        });
      }

      child.stderr?.on('data', (d: Buffer) => {
        const text = d.toString();
        if (/starting metrics server.*127\.0\.0\.1:20241/i.test(text) && this.managedChild === child) this.metricsOwner = child;
        // Parse assigned quick-tunnel URL directly from stderr for fast discovery
        const matches = text.match(/https:\/\/[a-z0-9.-]+\.trycloudflare\.com/gi) || [];
        const tunnelUrl = matches.map(parseCloudflareQuickTunnelUrl).find(Boolean) || null;
        if (tunnelUrl) {
          if (this.managedChild === child && !this.stopping && !this.cloudflareBlocked && !this.fallbackTunnelChild) {
            if (this.setCandidateTunnelUrl(tunnelUrl)) void this.verifyActiveTunnel();
          }
        }

        if (/connection reset by peer|failed to request quick Tunnel|blocked/i.test(text)) {
          this.lastTunnelError = text.trim();
          logger.warn('[TunnelService] Cloudflare quick tunnel blocked by network/ISP. Activating SSH HTTPS tunnel fallback...');
          this.cloudflareBlocked = true;
          try { child.kill('SIGTERM'); } catch { }
          this.ensureSshTunnelRunning(localPort);
        }
      });

      child.on('error', (err) => this.handleChildError(err, localPort, child));
      child.on('exit', (code) => this.handleChildExit(code, localPort, child));
      this.managedChild = child;
    } catch (err: any) {
      logger.warn('[TunnelService] Failed to auto-spawn cloudflared', { error: err?.message });
      this.tunnelStatus = 'error';
      this.lastTunnelError = err?.message || 'Failed to spawn cloudflared';
      this.ensureSshTunnelRunning(localPort);
    }
  }

  /**
   * SSH-HTTPS tunnel fallback via free.pinggy.io on port 443.
   */
  public ensureSshTunnelRunning(localPort: number = CONFIG.PORT || 4000): void {
    if (this.fallbackTunnelChild || this.stopping) {
      return;
    }
    logger.info('[TunnelService] Spawning SSH-HTTPS tunnel via free.pinggy.io on port 443...', { localPort });
    try {
      // Moving to the fallback invalidates all Cloudflare candidates and in-flight probes.
      this.cloudflareBlocked = true;
      this.setCandidateTunnelUrl(null);
      this.tunnelStatus = 'starting';
      const child = spawn('ssh', [
        '-o', 'StrictHostKeyChecking=no',
        '-o', 'ServerAliveInterval=30',
        '-o', 'ServerAliveCountMax=3',
        '-T',
        '-p', '443',
        `-R0:localhost:${localPort}`,
        'free.pinggy.io',
      ]);

      const refreshTimeout = setTimeout(() => {
        logger.info('[TunnelService] Proactively cycling SSH tunnel before 60m expiration...');
        try { child.kill('SIGTERM'); } catch { }
      }, 55 * 60 * 1000);

      child.stdout?.on('data', (d: Buffer) => {
        const text = d.toString();
        const matches = text.match(/https:\/\/[a-z0-9-]+\.(?:free\.pinggy\.net|run\.pinggy-free\.link|pinggy\.link)/gi);
        if (matches && matches.length > 0) {
          const pickedRaw = matches.find((u) => u.includes('run.pinggy-free.link')) || matches.find((u) => u.includes('pinggy.link')) || matches[0];
          const picked = parsePinggyTunnelUrl(pickedRaw);
          if (this.fallbackTunnelChild === child && !this.stopping) {
            if (picked && this.setCandidateTunnelUrl(picked)) void this.verifyActiveTunnel();
          }
        }
      });

      child.stderr?.on('data', (d: Buffer) => {
        const text = d.toString();
        if (!text.includes('Allocated port') && !text.includes('Warning:')) {
          this.lastTunnelError = text.trim();
        }
      });

      const onTunnelLost = () => {
        clearTimeout(refreshTimeout);
        if (this.fallbackTunnelChild !== child) return;
        this.fallbackTunnelChild = null;
        this.setActiveTunnelUrl(null);
        if (!this.stopping && this.cloudflareBlocked && !this.managedChild) {
          setTimeout(() => {
            if (!this.stopping) this.ensureSshTunnelRunning(localPort);
          }, 2000);
        }
      };

      child.on('error', (err: any) => {
        logger.warn('[TunnelService] SSH fallback tunnel process error', { error: err?.message });
        onTunnelLost();
      });

      child.on('exit', (code) => {
        logger.warn('[TunnelService] SSH fallback tunnel process exited', { code });
        onTunnelLost();
      });

      this.fallbackTunnelChild = child;
    } catch (err: any) {
      logger.warn('[TunnelService] Failed to spawn fallback SSH tunnel', { error: err?.message });
      this.tunnelStatus = 'error';
      this.lastTunnelError = err?.message || 'Failed to spawn SSH fallback tunnel';
    }
  }

  private queryCloudflaredQuickTunnel(port: number): Promise<string | null> {
    return new Promise((resolve) => {
      const req = http.get(
        {
          hostname: '127.0.0.1',
          port,
          path: '/quicktunnel',
          timeout: 800,
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => (data += chunk));
          res.on('end', () => {
            try {
              if (res.statusCode === 200 && data) {
                const parsed = JSON.parse(data);
                if (parsed?.hostname && typeof parsed.hostname === 'string' && parsed.hostname.trim().length > 0) {
                  return resolve(parseCloudflareQuickTunnelUrl(`https://${parsed.hostname.trim()}`));
                }
              }
            } catch { }
            resolve(null);
          });
        }
      );

      req.on('error', () => resolve(null));
      req.on('timeout', () => {
        req.destroy();
        resolve(null);
      });
    });
  }

  private queryCloudflaredMetrics(port: number): Promise<string | null> {
    return new Promise((resolve) => {
      const req = http.get(
        {
          hostname: '127.0.0.1',
          port,
          path: '/metrics',
          timeout: 800,
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => (data += chunk));
          res.on('end', () => {
            try {
              const match = data.match(/userHostname="(https?:\/\/[^"]+)"/);
              if (match && match[1]) {
                return resolve(parseCloudflareQuickTunnelUrl(match[1]));
              }
            } catch { }
            resolve(null);
          });
        }
      );

      req.on('error', () => resolve(null));
      req.on('timeout', () => {
        req.destroy();
        resolve(null);
      });
    });
  }

  /** Resolve a share URL from verified tunnel state or an explicitly configured reverse proxy. */
  public async getAuthoritativePublicUrl(): Promise<string | null> {
    // 1. Explicit CINEVA_PUBLIC_URL or CLOUDFLARE_TUNNEL_DOMAIN from env
    const envPublic = (process.env.CINEVA_PUBLIC_URL || process.env.CLOUDFLARE_TUNNEL_DOMAIN || '').trim().replace(/\/+$/, '');
    // 2. Active discovered and verified tunnel URL
    if (this.activeTunnelUrl && this.tunnelStatus === 'connected') {
      return this.activeTunnelUrl;
    }

    if (!CONFIG.ENABLE_TUNNEL) return this.validPublicUrl(envPublic || CONFIG.CLIENT_URL);

    return null;
  }

  /**
   * Start background tunnel discovery and health check.
   */
  public startDiscovery(localPort: number = CONFIG.PORT || 4000, intervalMs = 4000): void {
    this.stopping = false;
    this.ensureCloudflaredRunning(localPort);
    this.discoverCloudflaredTunnel().then(() => this.verifyActiveTunnel()).catch(() => { });

    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(async () => {
      if (this.isChecking) return;
      this.isChecking = true;
      try {
        if (!this.managedChild) {
          if (!this.fallbackTunnelChild) {
            if (this.cloudflareBlocked) {
              this.ensureSshTunnelRunning(localPort);
            } else {
              this.ensureCloudflaredRunning(localPort);
            }
          }
        }
        if (this.managedChild && this.metricsOwner === this.managedChild) await this.discoverCloudflaredTunnel();
        if (this.candidateTunnelUrl) await this.verifyActiveTunnel();
      } finally {
        this.isChecking = false;
      }
    }, intervalMs);

    if (this.pollTimer.unref) {
      this.pollTimer.unref();
    }
  }

  public stopDiscovery(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  public stop(): void {
    this.stopping = true;
    this.stopDiscovery();
    this.stopChildren();
    this.setActiveTunnelUrl(null);
  }
}

export const tunnelService = new TunnelService();
