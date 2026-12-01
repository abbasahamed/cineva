import { analyzeMediaFile } from './services/media/mediaAnalyzer.js';
import { getFfmpegPath, getFfprobePath } from './services/media/binaryResolver.js';
import express, { Request, Response, NextFunction } from 'express';
import { execFile, spawn, type ChildProcess } from 'child_process';
import util from 'util';
import path from 'path';
import fs from 'fs';
import http from 'http';
import { Server as SocketIOServer } from 'socket.io';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { CONFIG } from './config.js';
import { connectDB, prisma } from './db.js';
import roomRoutes from './routes/roomRoutes.js';
import mediaRoutes from './routes/mediaRoutes.js';
import { mediaStorage } from './services/mediaStorage.js';
import { setupSocketHandlers } from './sockets/socketHandler.js';
import { logger } from './utils/logger.js';
import { tunnelService } from './services/tunnelService.js';
import { getNetworkDiagnostics, isPrivateLanIPv4 } from './services/networkDiscovery.js';
import { isAllowedOrigin } from './utils/originPolicy.js';
import { getClientIp } from './utils/clientIp.js';
import { hlsPackager } from './services/media/hlsPackager.js';
import { transcodingService } from './services/media/transcodingService.js';
import { roomManager } from './services/roomManager.js';
import { tempFileLifecycle } from './services/media/tempFileLifecycle.js';
import { setMediaSocketIO } from './services/media/mediaJobQueue.js';

const execFilePromise = util.promisify(execFile);

export async function checkBinary(bin: string): Promise<{ available: boolean; path?: string; version?: string; error?: string }> {
  try {
    const resolved = bin === "ffmpeg" ? getFfmpegPath() : bin === "ffprobe" ? getFfprobePath() : bin;
    const whichCmd = process.platform === "win32" ? "where" : "which";
    let binPath = resolved;
    try {
      const { stdout: whichOut } = await execFilePromise(whichCmd, [bin]);
      if (whichOut?.trim()) {
        binPath = whichOut.trim().split("\n")[0].trim();
      }
    } catch {
      // Fall back to resolved binary path
    }
    const { stdout: versionOut } = await execFilePromise(resolved, ["-version"]);
    const firstLine = (versionOut || "").split("\n")[0] || "";
    return {
      available: true,
      path: binPath,
      version: firstLine.trim(),
    };
  } catch (err: any) {
    return {
      available: false,
      error: err.message,
    };
  }
}

// BigInt JSON serialization polyfill to prevent JSON.stringify errors
(BigInt.prototype as any).toJSON = function () {
  return this.toString();
};

const app = express();
const server = http.createServer(app);

const isProduction = CONFIG.NODE_ENV === 'production';

export function isOriginAllowed(origin: string | undefined): boolean {
  return isAllowedOrigin(origin, CONFIG.ENABLE_TUNNEL ? tunnelService.getActiveTunnelUrl() : null);
}

// Initialize Socket.io with persistent WebSockets and proper CORS
const io = new SocketIOServer(server, {
  cors: {
    origin: (origin, callback) => {
      if (isOriginAllowed(origin)) {
        callback(null, true);
      } else {
        logger.warn('cors_rejection', { origin, context: 'socket.io' });
        callback(new Error('CORS policy violation for WebSocket connection'));
      }
    },
    methods: ['GET', 'POST'],
    credentials: true,
  },
  pingTimeout: 20000,
  pingInterval: 10000,
  transports: ['websocket', 'polling'],
});

// Request-aware security headers via Helmet.
// In HTTP LAN connections (or local dev), upgrade-insecure-requests causes mobile
// browsers (like Chrome on Android) to rewrite http://192.168.x.x:4000 assets to https://
// which fails with SSL protocol errors and causes net::ERR_TOO_MANY_RETRIES.
// Helmet uses `null` to disable a directive, and `[]` to enable directive-without-value.
// For HTTPS connections (e.g. public tunnel or production domain), keep upgrade-insecure-requests active.
app.use((req: Request, res: Response, next: NextFunction) => {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    crossOriginEmbedderPolicy: false,
    // Ignored (with console warnings) on plain-http LAN pages, so only send them over https.
    crossOriginOpenerPolicy: isHttps ? { policy: 'same-origin' } : false,
    originAgentCluster: isHttps,
    xContentTypeOptions: true,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    frameguard: { action: 'sameorigin' },
    hsts: isProduction && isHttps
      ? {
        maxAge: 31536000,
        includeSubDomains: true,
        preload: true,
      }
      : false,
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
        imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
        mediaSrc: ["'self'", 'blob:', 'data:', 'https:'],
        connectSrc: ["'self'", 'ws:', 'wss:', 'http:', 'https:'],
        frameSrc: ["'none'"],
        objectSrc: ["'none'"],
        upgradeInsecureRequests: isHttps ? [] : null,
      },
    },
  })(req, res, next);
});

app.use(
  cors({
    origin: (origin, callback) => {
      if (isOriginAllowed(origin)) {
        callback(null, true);
      } else {
        logger.warn('cors_rejection', { origin, context: 'http' });
        callback(new Error('Not allowed by CORS'));
      }
    },
    credentials: true,
    exposedHeaders: ['Content-Range', 'Content-Length', 'Accept-Ranges'],
  })
);

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 1000, // 1000 requests per IP
  keyGenerator: (req) => getClientIp(req),
  message: { error: 'Too many requests. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api', apiLimiter);

// Local development traffic is exempt from the room creation/join limits.
function isLocalDevRequest(req: Request): boolean {
  if (process.env.NODE_ENV === 'production') return false;
  const ip = getClientIp(req);
  return [req.ip, ip].some((addr) => addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1' || addr === 'localhost');
}

// Dedicated Rate Limiter for Room Creation to prevent room spam
const roomCreationLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 60, // 60 rooms per IP per 10 mins
  keyGenerator: (req) => getClientIp(req),
  skip: isLocalDevRequest,
  message: { error: 'Too many rooms created recently. Please wait a few minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Dedicated Rate Limiter for Room Joining to protect against brute-force room code guessing
const roomJoinLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  max: 120, // 120 join attempts per IP per 5 mins
  keyGenerator: (req) => getClientIp(req),
  skip: isLocalDevRequest,
  message: { error: 'Too many join attempts. Please wait a few minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});

app.use('/api/rooms', (req, res, next) => {
  if (req.method === 'POST') {
    if (req.path.endsWith('/join')) {
      return roomJoinLimiter(req, res, next);
    }
    if (req.path === '/' || req.path === '') {
      return roomCreationLimiter(req, res, next);
    }
  }
  next();
});

// Health check endpoints (supports both /health and /api/health)
app.get(['/health', '/api/health'], (_req: Request, res: Response) => {
  res.status(200).json({ status: 'ok' });
});

// System & Media Processing Diagnostics Endpoint (Safe, no secrets)
// Host-only: reachable from the host machine itself, never through the tunnel
// (tunnel traffic also arrives from loopback, but always carries forwarding headers).
function isDirectLoopbackRequest(req: Request): boolean {
  const peer = req.socket.remoteAddress || '';
  const isLoopback = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1';
  const forwarded = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.headers['forwarded'];
  return isLoopback && !forwarded;
}

app.get('/api/system/diagnostics', async (req: Request, res: Response) => {
  if (!isDirectLoopbackRequest(req)) {
    res.status(403).json({ error: 'Diagnostics are only available on the host machine' });
    return;
  }
  const [ffmpegInfo, ffprobeInfo] = await Promise.all([
    checkBinary('ffmpeg'),
    checkBinary('ffprobe'),
  ]);

  const tempDir = path.resolve(CONFIG.MEDIA_STORAGE_PATH, 'temp');
  let diskInfo: any = { tempDir };
  try {
    if (!fs.existsSync(tempDir)) {
      fs.mkdirSync(tempDir, { recursive: true });
    }
    if (typeof fs.statfsSync === 'function') {
      const stats = fs.statfsSync(tempDir);
      const availableBytes = stats.bavail * stats.bsize;
      const totalBytes = stats.blocks * stats.bsize;
      diskInfo = {
        tempDir,
        availableBytes,
        availableGB: (availableBytes / (1024 * 1024 * 1024)).toFixed(2),
        totalBytes,
        totalGB: (totalBytes / (1024 * 1024 * 1024)).toFixed(2),
        headroomFor3GB: availableBytes > (3.2 * 2.2 * 1024 * 1024 * 1024),
      };
    }
  } catch (err: any) {
    diskInfo.error = err.message;
  }

  let pipelineSelfTest: any = null;
  try {
    const samplePath = path.join(tempDir, "selftest.mp4");
    if (!fs.existsSync(samplePath)) {
      const ffmpegBin = getFfmpegPath();
      await execFilePromise(ffmpegBin, ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=0.1:size=64x64:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=1000:duration=0.1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', samplePath], { timeout: 10000 });
    }
    if (fs.existsSync(samplePath)) {
      const analysis = await analyzeMediaFile(samplePath);
      pipelineSelfTest = {
        success: true,
        ffprobeExecuted: true,
        videoCodec: analysis.videoCodec,
        audioCodec: analysis.audioCodec,
        duration: analysis.duration,
        streamsCount: analysis.streams.length,
      };
    }
  } catch (testErr: any) {
    pipelineSelfTest = {
      success: false,
      error: testErr.message,
    };
  }

  res.json({
    status: "ok",
    ffmpeg: ffmpegInfo,
    ffprobe: ffprobeInfo,
    pipelineSelfTest,
    disk: diskInfo,
    storageDriver: CONFIG.STORAGE_DRIVER,
    nodeEnv: CONFIG.NODE_ENV,
  });
});

// Public URL endpoint — active Cloudflare tunnel URL and local Wi-Fi LAN address
// for robust zero-cost networking.
app.get('/api/system/tunnel-health', (req: Request, res: Response) => {
  const instanceToken = tunnelService.getProbeResponse(req.get('x-cineva-tunnel-probe'));
  if (!instanceToken) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  res.set('x-cineva-tunnel-instance', instanceToken).json({ status: 'ok' });
});

app.get('/api/system/public-url', async (_req: Request, res: Response) => {
  let publicUrl: string | null = null;

  try {
    const authoritative = await tunnelService.getAuthoritativePublicUrl();
    // Only a genuinely public host counts; substring checks misfire on names like "a-10.example.com".
    const host = authoritative ? new URL(authoritative).hostname : '';
    if (host && host !== 'localhost' && !host.startsWith('127.') && !isPrivateLanIPv4(host)) {
      publicUrl = authoritative;
    }
  } catch {
    // No verified tunnel yet (or an unparsable URL): report none.
  }

  // Retrieve reliable LAN network diagnostics
  const netDiag = await getNetworkDiagnostics(CONFIG.PORT || 4000);
  const status = tunnelService.getStatus();

  res.json({
    publicUrl: publicUrl || null,
    tunnelStatus: status,
    lanUrl: netDiag.lanUrl || null,
    lanIp: netDiag.lanIp || null,
    lanReachable: netDiag.lanReachable,
    macFirewallWarning: netDiag.macFirewallWarning,
    tunnelError: publicUrl ? null : tunnelService.getLastTunnelError(),
    tunnelActive: Boolean(publicUrl && status === 'connected'),
  });
});

// REST Routes
app.use('/api/rooms', roomRoutes);
app.use('/api/media', mediaRoutes);

// Direct media streaming route with byte-range requests
app.all('/media/*', (req: Request, res: Response) => {
  const storageKey = req.params[0];
  if (!storageKey) {
    res.status(400).json({ error: 'Storage key required' });
    return;
  }
  mediaStorage.streamFile(decodeURIComponent(storageKey), req, res);
});

app.use('/api', (_req: Request, res: Response) => {
  res.status(404).json({ error: 'API endpoint not found' });
});

// Serve the built web app from this same process so a single port (and a
// single tunnel) fronts both the site and the sockets. engine.io intercepts
// /socket.io before Express, so the SPA fallback only sees page requests.
app.use(express.static(CONFIG.WEB_DIST_PATH, { index: 'index.html' }));
app.get('*', (req: Request, res: Response, next: NextFunction) => {
  if (req.method !== 'GET' || !req.accepts('html') || req.path.startsWith('/api') || req.path.startsWith('/media') || req.path.startsWith('/socket.io')) {
    return next();
  }
  const webIndex = path.join(CONFIG.WEB_DIST_PATH, 'index.html');
  if (fs.existsSync(webIndex)) {
    return res.sendFile(webIndex);
  }
  next();
});

// Setup Socket.IO Event Handlers
setMediaSocketIO(io);
setupSocketHandlers(io);

app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  logger.error('unhandled_server_error', { message: err?.message || 'Unknown error' });
  if (res.headersSent) return;

  const isClientValidation = err.name === 'MulterError' || (err.message && /Invalid video|file size|too large|CORS/i.test(err.message));
  const statusCode = typeof err.status === 'number' ? err.status : (isClientValidation ? 400 : 500);

  res.status(statusCode).json({
    error: isProduction && !isClientValidation ? 'An unexpected server error occurred' : (err.message || 'Internal server error'),
  });
});

let caffeinateProcess: ChildProcess | null = null;
let shuttingDown = false;

function cleanupCaffeinate() {
  if (caffeinateProcess) {
    try {
      caffeinateProcess.kill('SIGTERM');
    } catch { /* already gone */ }
    caffeinateProcess = null;
  }
}

function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('shutting_down', { signal });
  try {
    hlsPackager.cancelAllJobs();
    transcodingService.cancelAllJobs();
  } catch { }
  cleanupCaffeinate();
  tunnelService.stop();
  server.close(() => {
    prisma.$disconnect()
      .catch(() => undefined)
      .finally(() => process.exit(0));
  });
  // Force-exit if open sockets keep the handle alive past a short grace window.
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('exit', () => {
  try {
    hlsPackager.cancelAllJobs();
    transcodingService.cancelAllJobs();
  } catch { }
  cleanupCaffeinate();
  tunnelService.stop();
});

process.on('uncaughtException', (err: any) => {
  logger.error('uncaught_exception', { message: err?.message, stack: err?.stack });
  cleanupCaffeinate();
  tunnelService.stop();
  process.exit(1);
});

// Start server
async function start() {
  await connectDB();

  // Run startup self-check for media processing tools and disk
  try {
    const [ffmpegCheck, ffprobeCheck] = await Promise.all([
      checkBinary('ffmpeg'),
      checkBinary('ffprobe'),
    ]);
    const tempDir = path.resolve(CONFIG.MEDIA_STORAGE_PATH, 'temp');
    let diskAvailGB = 'unknown';
    if (typeof fs.statfsSync === 'function' && fs.existsSync(tempDir)) {
      const stats = fs.statfsSync(tempDir);
      diskAvailGB = (stats.bavail * stats.bsize / (1024 * 1024 * 1024)).toFixed(2);
    }
    logger.info('[StartupDiagnostics]', {
      ffmpeg: ffmpegCheck.available ? ffmpegCheck.version : 'NOT_FOUND',
      ffprobe: ffprobeCheck.available ? ffprobeCheck.version : 'NOT_FOUND',
      diskAvailableGB: diskAvailGB,
    });
  } catch (e: any) {
    logger.warn('[StartupDiagnostics] Check error', { message: e.message });
  }

  // Run startup cleanup of stale temporary files older than 1 hour
  try {
    const cleanupReport = tempFileLifecycle.cleanupStaleTempFiles(3600000);
    if (cleanupReport.deleted > 0) {
      logger.info('Startup temporary file cleanup completed', cleanupReport);
    }
  } catch (err: any) {
    logger.warn('Startup temporary file cleanup error', { message: err.message });
  }

  // No sockets survive a restart, so nobody is online yet. Stamp lastSeenAt so hosts
  // get the normal reconnection grace period instead of being reaped immediately.
  await prisma.participant.updateMany({
    where: { isOnline: true },
    data: { isOnline: false, lastSeenAt: new Date() },
  }).catch(() => { });

  // Startup cleanup of stale/orphaned rooms
  await roomManager.pruneStaleRooms().catch(() => { });
  setInterval(() => roomManager.pruneStaleRooms().catch(() => { }), 30000).unref();

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  process.on('unhandledRejection', (reason: any) => {
    logger.error('unhandled_rejection', { message: reason?.message || String(reason) });
  });

  // If the port is already taken, exit cleanly without leaking child processes.
  server.on('error', (err: any) => {
    logger.error('server_error', { message: err?.message });
    cleanupCaffeinate();
    tunnelService.stop();
    process.exit(1);
  });

  server.listen(CONFIG.PORT, () => {
    // Spawn the macOS keep-awake guard only after the server has bound its
    // port, and bind it to the server process pid (-w <pid>) so the OS terminates
    // it automatically even in abnormal aborts.
    if (CONFIG.KEEP_AWAKE && process.platform === 'darwin') {
      try {
        caffeinateProcess = spawn('caffeinate', ['-dims', '-w', String(process.pid)], { stdio: 'ignore' });
        caffeinateProcess.on('error', (err: any) => {
          logger.warn('caffeinate_error', { message: err?.message });
          caffeinateProcess = null;
        });
        logger.info('caffeinate_started', { pid: caffeinateProcess.pid });
      } catch (err: any) {
        logger.warn('caffeinate_failed', { message: err?.message });
      }
    }

    // Start the Cloudflare quick-tunnel discovery loop when requested.
    if (CONFIG.ENABLE_TUNNEL) {
      // Development pages are served by Vite; share mode serves the built app here.
      tunnelService.startDiscovery(CONFIG.NODE_ENV === 'development' ? 5173 : CONFIG.PORT);
    }

    logger.info('server_started', {
      port: CONFIG.PORT,
      env: CONFIG.NODE_ENV,
      storageDriver: CONFIG.STORAGE_DRIVER,
      tunnel: CONFIG.ENABLE_TUNNEL ? 'enabled' : 'disabled',
    });
  });
}

// Export server & app for testing
export { app, server, io };

if (process.env.NODE_ENV !== 'test') {
  start().catch((err) => {
    logger.error('fatal_startup_error', { message: err.message });
  });
}
