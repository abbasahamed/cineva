import { describe, it, expect, beforeAll, afterEach } from "vitest";
import request from "supertest";
import path from "path";
import fs from "fs";
import { app, server } from "../index.js";
import { prisma } from "../db.js";
import { roomManager } from "../services/roomManager.js";
import { parseByteRange } from "../services/mediaStorage.js";
import { syncEngine } from "../services/syncEngine.js";
import { isAllowedOrigin } from "../utils/originPolicy.js";
import { CONFIG } from "../config.js";

const tempDir = path.join(CONFIG.MEDIA_STORAGE_PATH, "temp");

describe("Hardening regressions", () => {
  const createdRooms: string[] = [];

  beforeAll(async () => {
    if (!server.listening) await new Promise<void>((r) => server.listen(0, () => r()));
  });

  afterEach(async () => {
    for (const id of createdRooms.splice(0)) {
      await roomManager.cleanupRoomMedia(id).catch(() => {});
      await prisma.room.deleteMany({ where: { id } }).catch(() => {});
    }
  });

  it("abort for a non-existent room never deletes shared upload directories", async () => {
    fs.mkdirSync(tempDir, { recursive: true });
    const sentinel = path.join(tempDir, `sentinel_${Date.now()}.bin`);
    fs.writeFileSync(sentinel, "in-flight upload");
    try {
      for (const target of ["temp", "demo", "..", "%2e%2e"]) {
        const res = await request(app).post(`/api/rooms/${target}/abort`).send({});
        expect(res.status).toBeLessThan(500);
      }
      expect(fs.existsSync(sentinel)).toBe(true);
      expect(fs.existsSync(path.join(CONFIG.MEDIA_STORAGE_PATH, "demo"))).toBe(true);
    } finally {
      fs.rmSync(sentinel, { force: true });
    }
  });

  it("cleanupRoomMedia refuses to remove reserved directories", async () => {
    fs.mkdirSync(tempDir, { recursive: true });
    const sentinel = path.join(tempDir, `sentinel2_${Date.now()}.bin`);
    fs.writeFileSync(sentinel, "x");
    try {
      await roomManager.cleanupRoomMedia("temp");
      expect(fs.existsSync(sentinel)).toBe(true);
    } finally {
      fs.rmSync(sentinel, { force: true });
    }
  });

  it("rejects a non-host upload before writing anything to disk", async () => {
    const created = await roomManager.createRoom({ displayName: "Host", roomName: "Upload Auth" });
    createdRooms.push(created.room.id);
    const before = new Set(fs.existsSync(tempDir) ? fs.readdirSync(tempDir) : []);
    let sawNewFileDuringUpload = false;
    const watcher = fs.existsSync(tempDir)
      ? fs.watch(tempDir, (_e, name) => { if (name && !before.has(String(name))) sawNewFileDuringUpload = true; })
      : null;

    const res = await request(app)
      .post("/api/media/upload")
      .field("roomId", created.room.id)
      .field("sessionId", "not-the-host")
      .attach("video", Buffer.alloc(256 * 1024), "movie.mp4");

    watcher?.close();
    expect(res.status).toBe(403);
    expect(sawNewFileDuringUpload).toBe(false);
  });

  it("parses byte ranges per RFC 9110", () => {
    expect(parseByteRange("bytes=0-99", 1000)).toEqual({ start: 0, end: 99 });
    expect(parseByteRange("bytes=900-", 1000)).toEqual({ start: 900, end: 999 });
    expect(parseByteRange("bytes=-100", 1000)).toEqual({ start: 900, end: 999 });
    expect(parseByteRange("bytes=0-5000", 1000)).toEqual({ start: 0, end: 999 });
    expect(parseByteRange("bytes=1000-", 1000)).toBe("unsatisfiable");
    expect(parseByteRange("bytes=-0", 1000)).toBe("unsatisfiable");
    expect(parseByteRange("bytes=0-1,5-9", 1000)).toBeNull();
    expect(parseByteRange("items=0-1", 1000)).toBeNull();
  });

  it("serves suffix ranges instead of falling back to garbage offsets", async () => {
    const res = await request(app).get("/media/demo/sample_video.mp4").set("Range", "bytes=-10");
    expect(res.status).toBe(206);
    expect(res.headers["content-length"]).toBe("10");
  });

  it("diagnostics are refused for tunnelled (forwarded) requests", async () => {
    const res = await request(app).get("/api/system/diagnostics").set("CF-Connecting-IP", "203.0.113.9");
    expect(res.status).toBe(403);
  });

  it("sync engine ignores non-finite positions and out-of-range rates", () => {
    const roomId = `sync_${Date.now()}`;
    const played = syncEngine.play(roomId, Infinity, 1000, 1_000);
    expect(Number.isFinite(played.position)).toBe(true);
    expect(played.playbackRate).toBe(1);
    const paused = syncEngine.pause(roomId, NaN, 2_000);
    expect(Number.isFinite(paused.position)).toBe(true);
    syncEngine.removeRoom(roomId);
  });

  it("allows the host's own localhost origin in every mode, but not other local ports", () => {
    const original = CONFIG.NODE_ENV;
    (CONFIG as any).NODE_ENV = "production";
    try {
      expect(isAllowedOrigin(`http://localhost:${CONFIG.PORT}`)).toBe(true);
      expect(isAllowedOrigin(`http://127.0.0.1:${CONFIG.PORT}`)).toBe(true);
      expect(isAllowedOrigin("http://localhost:5555")).toBe(false);
      expect(isAllowedOrigin("https://evil.example")).toBe(false);
    } finally {
      (CONFIG as any).NODE_ENV = original;
    }
  });

  it("a new movie resets playback to 0:00, paused, with a higher version", () => {
    const roomId = `reset_${Date.now()}`;
    const playing = syncEngine.play(roomId, 42, 1, 1_000);
    const reset = syncEngine.resetForNewMedia(roomId, 2_000);
    expect(reset).toMatchObject({ isPlaying: false, position: 0, lastUpdatedAt: 2_000 });
    expect(reset.version).toBeGreaterThan(playing.version);
    syncEngine.removeRoom(roomId);
  });

  it("clamps absurd playback positions", () => {
    const roomId = `clamp_${Date.now()}`;
    expect(syncEngine.play(roomId, 1e12, 1, 1_000).position).toBeLessThanOrEqual(48 * 3600);
    expect(syncEngine.seek(roomId, 1e12, 2_000).position).toBeLessThanOrEqual(48 * 3600);
    syncEngine.removeRoom(roomId);
  });

  it("demo room rejects invalid display names instead of crashing", async () => {
    const asObject = await request(app).post("/api/rooms/demo").send({ displayName: { $gt: "" } });
    expect(asObject.status).toBe(400);
    const tooLong = await request(app).post("/api/rooms/demo").send({ displayName: "x".repeat(500) });
    expect(tooLong.status).toBe(400);
  });

  it("returns 404 (not a broken 200) for media directories and blocked paths", async () => {
    expect((await request(app).get("/media/demo/")).status).toBe(404);
    expect((await request(app).get("/media/%2Fetc%2Fpasswd")).status).toBe(404);
  });
});
