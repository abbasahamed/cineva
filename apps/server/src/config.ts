import path from "path";
import fs from "fs";
import dotenv from "dotenv";

dotenv.config();

const clientUrl = process.env.CLIENT_URL || process.env.FRONTEND_URL || "http://localhost:5173";
const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(",").map((o) => o.trim())
  : [clientUrl];

const nodeEnv = process.env.NODE_ENV || "development";

export function parseGracePeriodMs(val: string | undefined, defaultMs = 120000): number {
  if (val === undefined || val === null || val.trim() === "") {
    return defaultMs;
  }
  const parsed = Number(val);
  if (!Number.isFinite(parsed) || isNaN(parsed) || parsed <= 0) {
    return defaultMs;
  }
  const integerVal = Math.floor(parsed);
  if (integerVal < 10000) return 10000;
  if (integerVal > 600000) return 600000;
  return integerVal;
}

export const CONFIG = {
  PORT: parseInt(process.env.PORT || "4000", 10),
  NODE_ENV: nodeEnv,
  CLIENT_URL: clientUrl,
  FRONTEND_URL: clientUrl,
  ALLOWED_ORIGINS: allowedOrigins,
  DATABASE_URL: process.env.DATABASE_URL || "file:./dev.db",
  
  // Abuse prevention limits & capacity controls
  MAX_CONCURRENT_ROOMS: parseInt(process.env.MAX_CONCURRENT_ROOMS || (nodeEnv === "test" ? "100" : nodeEnv === "development" ? "100" : "50"), 10),
  MAX_TOTAL_STORAGE_GB: parseInt(process.env.MAX_TOTAL_STORAGE_GB || "40", 10),
  MAX_TOTAL_STORAGE_BYTES: parseInt(process.env.MAX_TOTAL_STORAGE_GB || "40", 10) * 1024 * 1024 * 1024,

  // Media Storage Configuration (Local disk storage exclusively)
  STORAGE_DRIVER: "local" as const,
  MEDIA_STORAGE_PATH: path.resolve(process.cwd(), process.env.MEDIA_STORAGE_PATH || "./uploads"),
  MAX_FILE_SIZE_MB: parseInt(process.env.MAX_FILE_SIZE_MB || "15360", 10),
  MAX_VIDEO_SIZE_BYTES: parseInt(process.env.MAX_FILE_SIZE_MB || "15360", 10) * 1024 * 1024, // 16,106,127,360 bytes (15 GB)

  // Redis Configuration for horizontal scaling (optional)
  REDIS_URL: process.env.REDIS_URL || undefined,

  ROOM_GRACE_PERIOD_MS: parseGracePeriodMs(process.env.ROOM_GRACE_PERIOD_MS, 120000), // 120s host disconnection recovery grace period (clamped 10s-600s)
  ROOM_INACTIVE_TIMEOUT_MS: parseInt(process.env.ROOM_INACTIVE_TIMEOUT_MS || String(10 * 60 * 1000), 10), // 10 minutes inactive room & media eviction
  ROOM_EXPIRATION_HOURS: 24, // 24h room lifespan

  // Single-port serving & networking
  ENABLE_TUNNEL: process.env.ENABLE_TUNNEL !== undefined
    ? process.env.ENABLE_TUNNEL.toLowerCase() === "true"
    : nodeEnv !== "test",
  KEEP_AWAKE: (process.env.KEEP_AWAKE || "true").toLowerCase() === "true",
  // Absolute path to the built web app; served from this process so one
  // port (and one tunnel) fronts both the site and the sockets.
  WEB_DIST_PATH: (() => {
    const check = (p: string) => {
      try {
        return fs.existsSync(p) && fs.existsSync(path.join(p, "index.html"));
      } catch {
        return false;
      }
    };
    const candidates = [
      path.resolve(process.cwd(), "apps", "web", "dist"),
      path.resolve(process.cwd(), "..", "web", "dist"),
      path.resolve(__dirname, "..", "..", "web", "dist"),
      path.resolve(__dirname, "..", "web", "dist"),
    ];
    for (const c of candidates) {
      if (check(c)) return c;
    }
    return path.resolve(process.cwd(), "apps", "web", "dist");
  })(),
};
