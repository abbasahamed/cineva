import fs from "fs";
import express, { Request, Response } from "express";
import multer from "multer";
import path from "path";
import rateLimit from "express-rate-limit";
import { prisma } from "../db.js";
import { roomManager } from "../services/roomManager.js";
import { mediaJobQueue } from "../services/media/mediaJobQueue.js";
import { mediaStorage } from "../services/mediaStorage.js";
import { CONFIG } from "../config.js";
import { getClientIp } from "../utils/clientIp.js";
import { checkUploadDiskQuota } from "../utils/diskQuota.js";
import { logger } from '../utils/logger.js';

const router = express.Router();
const uploadLocks = new Set<string>();

const uploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyGenerator: (req) => getClientIp(req),
  message: { error: "Too many upload attempts, please try again later" },
  standardHeaders: true,
  legacyHeaders: false,
});

const ALLOWED_EXTENSIONS = new Set([".mp4", ".webm", ".mkv", ".mov", ".ogg", ".ogv"]);
const ALLOWED_MIME_TYPES = new Set([
  "video/mp4",
  "video/webm",
  "video/x-matroska",
  "video/quicktime",
  "video/ogg",
  "application/x-matroska",
  "application/octet-stream",
  "video/mkv",
]);

function sanitizeFileName(rawName: string): string {
  const ext = path.extname(rawName).toLowerCase();
  const baseName = path.basename(rawName, ext);
  const cleanBase = baseName.replace(/[^a-zA-Z0-9_-]/g, "_").substring(0, 80);
  return `${cleanBase || "video"}${ext}`;
}

// Temporary directory for streaming local uploads without buffering in RAM
const tempUploadDir = path.join(CONFIG.MEDIA_STORAGE_PATH, "temp");
if (!fs.existsSync(tempUploadDir)) {
  fs.mkdirSync(tempUploadDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, tempUploadDir);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    cb(null, `upload_${uniqueSuffix}${ext}`);
  },
});

// Multer disk storage with strict 15 GB file size limit and type inspection
const upload = multer({
  storage,
  limits: {
    fileSize: CONFIG.MAX_VIDEO_SIZE_BYTES, // 15 * 1024 * 1024 * 1024 (16,106,127,360 bytes)
    files: 1,
    fields: 3,
    fieldNestingDepth: 0,
    fieldArrayIndexLimit: 0,
  },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      return cb(new Error("Invalid video extension. Supported formats: MP4, WebM, MKV, MOV, OGG."));
    }
    if (file.mimetype) {
      const mimeLower = file.mimetype.toLowerCase();
      if (!ALLOWED_MIME_TYPES.has(mimeLower) && !mimeLower.startsWith("video/")) {
        return cb(new Error("Invalid video MIME type."));
      }
    }
    // Authorize before a single byte hits disk: roomId/sessionId fields must precede the file part.
    const { roomId, sessionId } = req.body || {};
    if (typeof roomId !== "string" || typeof sessionId !== "string" || !roomId || !sessionId) {
      return cb(httpError(400, "Missing roomId or sessionId (they must be sent before the video field)"));
    }
    const declaredBytes = Number(req.headers["content-length"]);
    if (Number.isFinite(declaredBytes) && declaredBytes > 0) {
      const quota = checkUploadDiskQuota(declaredBytes);
      if (!quota.allowed) return cb(httpError(507, quota.error || "Insufficient storage"));
    }
    roomManager.isHost(roomId, sessionId).then(
      (isHost) => (isHost ? cb(null, true) : cb(httpError(403, "Only the host is authorized to upload media"))),
      (err) => cb(err),
    );
  },
});

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

/**
 * POST /api/media/upload
 * Primary upload endpoint for local video files.
 * Streams the incoming upload directly to local temporary disk staging,
 * validates authorization, quota, format, and size, then enqueues local FFmpeg/HLS processing.
 */
router.post(
  "/upload",
  uploadLimiter,
  (req, res, next) => {
    upload.single("video")(req, res, (err) => {
      if (err) {
        if (err.code === "LIMIT_FILE_SIZE") {
          return res.status(400).json({ error: `Video exceeds the ${Math.round(CONFIG.MAX_FILE_SIZE_MB / 1024)}GB upload limit` });
        }
        return res.status(typeof err.status === "number" ? err.status : 400).json({ error: err.message || "File upload error" });
      }
      next();
    });
  },
  async (req: Request, res: Response) => {
    const uploadedPath = req.file?.path;
    let uploadLockRoomId: string | undefined;
    try {
      const roomId = req.body.roomId;
      uploadLockRoomId = roomId;
      const sessionId = req.body.sessionId;
      const customTitle = req.body.title;

      if (!roomId || !sessionId) {
        if (uploadedPath) await fs.promises.unlink(uploadedPath).catch(() => {});
        res.status(400).json({ error: "Missing roomId or sessionId" });
        return;
      }

      const isHost = await roomManager.isHost(roomId, sessionId);
      if (!isHost) {
        if (uploadedPath) await fs.promises.unlink(uploadedPath).catch(() => {});
        res.status(403).json({ error: "Only the host is authorized to upload media" });
        return;
      }

      if (!req.file) {
        res.status(400).json({ error: "No video file provided" });
        return;
      }

      if (uploadLocks.has(roomId)) {
        if (uploadedPath) await fs.promises.unlink(uploadedPath).catch(() => {});
        res.status(409).json({ error: "Another upload is already being registered for this room" });
        return;
      }
      uploadLocks.add(roomId);

      // Automatically prune inactive rooms and orphaned uploads before quota check
      await roomManager.pruneStaleRooms().catch(() => {});

      // The upload already sits in uploads/temp and is counted by the directory scan.
      const quota = checkUploadDiskQuota(0);
      if (!quota.allowed) {
        if (uploadedPath) await fs.promises.unlink(uploadedPath).catch(() => {});
        res.status(507).json({ error: quota.error });
        return;
      }

      const safeName = sanitizeFileName(req.file.originalname);
      const fileExt = path.extname(req.file.originalname).toLowerCase();
      let rawMime = (req.file.mimetype || "").toLowerCase();
      let mimeType = rawMime;

      if (fileExt === ".mkv") {
        mimeType = "video/x-matroska";
      } else if (!mimeType || mimeType === "application/octet-stream") {
        if (fileExt === ".mp4") mimeType = "video/mp4";
        else if (fileExt === ".webm") mimeType = "video/webm";
        else if (fileExt === ".mov") mimeType = "video/quicktime";
        else if (fileExt === ".ogg" || fileExt === ".ogv") mimeType = "video/ogg";
        else mimeType = "video/mp4";
      }

      const title = customTitle || safeName.replace(/\.[^/.]+$/, "").replace(/[_-]/g, " ");

      // Enqueue background processing. A successful upload response means the job
      // was accepted; never report success when queue registration failed.
      try {
        const acceptance = await roomManager.withMediaLock(roomId, async () => {
          if (!(await roomManager.isRoomActive(roomId))) {
            const error = new Error('Cannot process media: room is not active');
            (error as any).statusCode = 409;
            throw error;
          }
          // Replacing the movie: delete the previous source file(s). Storage keys live on the DB row,
          // not on the public room DTO. The HLS folder is rebuilt by the new job.
          const oldMedia = await prisma.media.findUnique({ where: { roomId } });
          if (oldMedia) {
            for (const key of new Set([oldMedia.storageKey, oldMedia.originalStorageKey])) {
              if (key && !key.startsWith('demo') && !key.startsWith('pending_')) {
                await mediaStorage.deleteFile(key).catch(() => {});
              }
            }
          }
          return mediaJobQueue.enqueueMediaProcessing(roomId, req.file!.path, safeName, title);
        });
        if (!acceptance?.accepted) throw new Error("Media processing queue rejected the upload");
      } catch (err: any) {
        if (uploadedPath && err?.ownership !== 'uncertain') await fs.promises.unlink(uploadedPath).catch(() => {});
        logger.error('media_enqueue_failed', { roomId, message: err?.message || String(err), sourcePreserved: err?.ownership === 'uncertain' });
        const message = err?.message || "Media processing queue unavailable";
        const status = err?.statusCode || (/room (has been terminated|is not active|already has media)/i.test(message) ? 409 : 503);
        res.status(status).json({ error: message });
        uploadLocks.delete(roomId);
        return;
      }

      uploadLocks.delete(roomId);

      res.status(201).json({
        status: "processing",
        message: "Video uploaded successfully and is being prepared for playback.",
        roomId,
        filename: safeName,
      });
    } catch (err: any) {
      if (uploadLockRoomId) uploadLocks.delete(uploadLockRoomId);
      if (uploadedPath) await fs.promises.unlink(uploadedPath).catch(() => {});
      logger.error('media_upload_failed', { message: err?.message });
      res.status(err.status || 500).json({
        error:
          CONFIG.NODE_ENV === "production"
            ? "Failed to upload video"
            : err.message || "Failed to upload video",
      });
    }
  }
);

/**
 * POST /api/media/network-check
 * Measures upload throughput from client to calculate host bandwidth.
 */
router.post(
  "/network-check",
  express.raw({ type: "*/*", limit: "15mb" }),
  (req: Request, res: Response) => {
    const startTime = req.headers["x-upload-start"]
      ? parseInt(req.headers["x-upload-start"] as string, 10)
      : Date.now();
    const durationMs = Math.max(1, Date.now() - startTime);
    const bytes = Buffer.isBuffer(req.body)
      ? req.body.length
      : typeof req.body === "string"
      ? Buffer.byteLength(req.body)
      : 0;
    const mbps = bytes > 0 ? (bytes * 8) / (durationMs * 1000) : 0;
    const clientIp = req.ip || req.socket.remoteAddress || "";
    const isLocal =
      clientIp === "127.0.0.1" ||
      clientIp === "::1" ||
      clientIp === "::ffff:127.0.0.1" ||
      clientIp.includes("127.0.0.1");

    res.json({
      bytes,
      durationMs,
      mbps: Math.round(mbps * 10) / 10,
      viewersAt1080p: Math.min(20, Math.max(1, Math.floor(mbps / 4.0))),
      isLocal,
    });
  }
);

export default router;
