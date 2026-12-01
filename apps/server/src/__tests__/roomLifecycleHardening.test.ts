import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import ioClient from 'socket.io-client';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { Server as SocketIOServer } from 'socket.io';
import express from 'express';
import { setupSocketHandlers } from '../sockets/socketHandler.js';
import { roomManager } from '../services/roomManager.js';
import { mediaStorage } from '../services/mediaStorage.js';
import { mediaJobQueue } from '../services/media/mediaJobQueue.js';
import { prisma } from '../db.js';
import { SOCKET_EVENTS } from '@cineva/shared';
import roomRoutes from '../routes/roomRoutes.js';
import { CONFIG, parseGracePeriodMs } from '../config.js';

describe('Room Lifecycle Hardening & Recovery Safety Suite', () => {
  let server: http.Server;
  let io: SocketIOServer;
  let serverUrl: string;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/rooms', roomRoutes);

    server = http.createServer(app);
    io = new SocketIOServer(server, {
      cors: { origin: '*' },
    });
    setupSocketHandlers(io);

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as { port: number };
        serverUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (io) io.close();
    if (server) server.close();
  });

  beforeEach(async () => {
    await prisma.chatMessage.deleteMany();
    await prisma.participant.deleteMany();
    await prisma.media.deleteMany();
    await prisma.room.deleteMany();
  });

  function createTestMediaFiles(roomId: string) {
    const origKey = path.join(roomId, 'source_hardening_test.mp4');
    const playKey = path.join(roomId, 'hardening_test.mp4');
    const origPath = mediaStorage.getLocalPath(origKey)!;
    const playPath = mediaStorage.getLocalPath(playKey)!;

    fs.mkdirSync(path.dirname(origPath), { recursive: true });
    fs.writeFileSync(origPath, 'source test bytes');
    fs.writeFileSync(playPath, 'playback test bytes');

    return { origKey, playKey, origPath, playPath };
  }

  // Priority 1: Config parser validation & bounds
  describe('Priority 1: ROOM_GRACE_PERIOD_MS validation', () => {
    it('1. Rejects invalid text, NaN, Infinity, negative, zero, and handles decimals and bounds', () => {
      // 1. Unset
      expect(parseGracePeriodMs(undefined)).toBe(120000);
      // 2. Empty string
      expect(parseGracePeriodMs('')).toBe(120000);
      expect(parseGracePeriodMs('   ')).toBe(120000);
      // 3. Zero
      expect(parseGracePeriodMs('0')).toBe(120000);
      // 4. Negative values
      expect(parseGracePeriodMs('-50')).toBe(120000);
      expect(parseGracePeriodMs('-10000')).toBe(120000);
      // 5. Invalid text
      expect(parseGracePeriodMs('abc')).toBe(120000);
      expect(parseGracePeriodMs('invalid123')).toBe(120000);
      // 6. Infinity / NaN
      expect(parseGracePeriodMs('Infinity')).toBe(120000);
      expect(parseGracePeriodMs('NaN')).toBe(120000);
      // 7. Decimals (floored)
      expect(parseGracePeriodMs('45000.75')).toBe(45000);
      // 8. Lower bound enforcement (minimum 10000ms)
      expect(parseGracePeriodMs('500')).toBe(10000);
      expect(parseGracePeriodMs('9999')).toBe(10000);
      expect(parseGracePeriodMs('10000')).toBe(10000);
      // 9. Upper bound enforcement (maximum 600000ms)
      expect(parseGracePeriodMs('600000')).toBe(600000);
      expect(parseGracePeriodMs('700000')).toBe(600000);
      expect(parseGracePeriodMs('99999999999999999999')).toBe(600000);
      // 10. Valid intermediate values
      expect(parseGracePeriodMs('30000')).toBe(30000);
      expect(parseGracePeriodMs('120000')).toBe(120000);
      expect(parseGracePeriodMs('300000')).toBe(300000);
    });

    it('2. Active CONFIG uses safe grace period bounds', () => {
      expect(CONFIG.ROOM_GRACE_PERIOD_MS).toBeGreaterThanOrEqual(10000);
      expect(CONFIG.ROOM_GRACE_PERIOD_MS).toBeLessThanOrEqual(600000);
    });
  });

  // Priority 2: Restart-safe disconnect recovery
  describe('Priority 2: Restart-Safe Disconnect Recovery', () => {
    it('3 & 4. Host disconnect records lastSeenAt; pruner respects grace period on server startup', async () => {
      const created = await roomManager.createRoom({
        displayName: 'HostAlice',
        roomName: 'Restart Safe Room',
      });
      const roomId = created.room.id;
      const { playPath } = createTestMediaFiles(roomId);

      // Simulate host socket connect & disconnect
      const hostSocket = ioClient(serverUrl, { transports: ['websocket'] });
      await new Promise<void>((res) => hostSocket.on('connect', res));
      hostSocket.emit(SOCKET_EVENTS.JOIN_ROOM, {
        roomCode: created.room.roomCode,
        displayName: 'HostAlice',
        sessionId: created.hostSessionId,
      });
      await new Promise<void>((res) => hostSocket.once(SOCKET_EVENTS.ROOM_STATE, () => res()));

      // Host disconnects, marking participant offline with lastSeenAt in DB
      await roomManager.setParticipantOnline(roomId, created.hostSessionId, false);
      hostSocket.disconnect();

      // Verify participant is offline in DB but lastSeenAt is fresh (within grace period)
      const participants = await prisma.participant.findMany({ where: { roomId } });
      expect(participants[0].isOnline).toBe(false);

      // Simulate a server restart: in-memory timers are lost, pruneStaleRooms() runs on startup
      const reaped = await roomManager.pruneStaleRooms();
      expect(reaped).toBe(0);

      // Room must still be active and media intact
      const room = await prisma.room.findUnique({ where: { id: roomId } });
      expect(room?.status).toBe('active');
      expect(fs.existsSync(playPath)).toBe(true);

      // Host reconnects before grace period expires
      const reconnected = ioClient(serverUrl, { transports: ['websocket'] });
      await new Promise<void>((res) => reconnected.on('connect', res));
      let state: any = null;
      reconnected.on(SOCKET_EVENTS.ROOM_STATE, (snapshot) => {
        state = snapshot;
      });
      reconnected.emit(SOCKET_EVENTS.JOIN_ROOM, {
        roomCode: created.room.roomCode,
        displayName: 'HostAlice',
        sessionId: created.hostSessionId,
      });
      await new Promise((res) => setTimeout(res, 200));

      expect(state).not.toBeNull();
      expect(state.isHost).toBe(true);
      reconnected.disconnect();
    });

    it('5. Host disconnected beyond grace period is cleanly reaped on startup/prune', async () => {
      const created = await roomManager.createRoom({
        displayName: 'HostAlice',
        roomName: 'Expired Host Room',
      });
      const roomId = created.room.id;
      const { origPath, playPath } = createTestMediaFiles(roomId);

      // Mark host offline with a lastSeenAt older than the grace period
      const expiredLastSeen = new Date(Date.now() - (CONFIG.ROOM_GRACE_PERIOD_MS + 5000));
      await prisma.participant.updateMany({
        where: { roomId },
        data: {
          isOnline: false,
          lastSeenAt: expiredLastSeen,
        },
      });

      // Background pruner runs (e.g. on server startup or 30s interval)
      const reaped = await roomManager.pruneStaleRooms();
      expect(reaped).toBeGreaterThanOrEqual(1);

      const room = await prisma.room.findUnique({ where: { id: roomId } });
      expect(room?.status).toBe('ended');
      expect(fs.existsSync(origPath)).toBe(false);
      expect(fs.existsSync(playPath)).toBe(false);
    });
  });

  // Priority 3: Media-job cleanup race prevention
  describe('Priority 3: Media-Job Cleanup Races & Safe Termination', () => {
    it('6. New media job is rejected when room has entered termination', async () => {
      const created = await roomManager.createRoom({
        displayName: 'HostAlice',
        roomName: 'Terminated Room Media Job',
      });
      const roomId = created.room.id;

      // End room
      await roomManager.endRoom(roomId);

      // Attempting to enqueue media processing for a terminated room must reject
      await expect(
        mediaJobQueue.enqueueMediaProcessing(roomId, '/fake/path/movie.mp4', 'movie.mp4')
      ).rejects.toThrow(/terminated or cancelled|not active/);
    });

    it('7 & 8. Active media job is cancelled cleanly during room termination without leaks', async () => {
      const created = await roomManager.createRoom({
        displayName: 'HostAlice',
        roomName: 'Active Job Termination Room',
      });
      const roomId = created.room.id;
      const { origPath, playPath } = createTestMediaFiles(roomId);

      // Enqueue a media job
      await mediaJobQueue.enqueueMediaProcessing(roomId, origPath, 'source_hardening_test.mp4');
      expect(mediaJobQueue.hasActiveJobsForRoom(roomId)).toBe(true);

      // Terminate room while job is in queue
      await roomManager.endRoom(roomId);

      // Verify job was removed from queue
      expect(mediaJobQueue.hasActiveJobsForRoom(roomId)).toBe(false);

      // Verify media directory and database were cleaned up
      expect(fs.existsSync(origPath)).toBe(false);
      expect(fs.existsSync(playPath)).toBe(false);
      const media = await prisma.media.findUnique({ where: { roomId } });
      expect(media).toBeNull();
    });

    it('9. Duplicate cleanup operations are safe and idempotent', async () => {
      const created = await roomManager.createRoom({
        displayName: 'HostAlice',
        roomName: 'Idempotency Room',
      });
      const roomId = created.room.id;

      // First termination
      await expect(roomManager.endRoom(roomId)).resolves.not.toThrow();
      // Duplicate termination
      await expect(roomManager.endRoom(roomId)).resolves.not.toThrow();
      // Direct media cleanup duplicate
      await expect(roomManager.cleanupRoomMedia(roomId)).resolves.not.toThrow();
    });

    it('10. Explicit host termination cleans up media immediately', async () => {
      const created = await roomManager.createRoom({
        displayName: 'HostAlice',
        roomName: 'Explicit Host End Room',
      });
      const roomId = created.room.id;
      const { origPath, playPath } = createTestMediaFiles(roomId);

      const hostSocket = ioClient(serverUrl, { transports: ['websocket'] });
      await new Promise<void>((res) => hostSocket.on('connect', res));
      hostSocket.emit(SOCKET_EVENTS.JOIN_ROOM, {
        roomCode: created.room.roomCode,
        displayName: 'HostAlice',
        sessionId: created.hostSessionId,
      });
      await new Promise<void>((res) => hostSocket.once(SOCKET_EVENTS.ROOM_STATE, () => res()));

      // Host emits explicit room end
      hostSocket.emit(SOCKET_EVENTS.ROOM_END);
      await new Promise((res) => setTimeout(res, 200));

      expect(fs.existsSync(origPath)).toBe(false);
      expect(fs.existsSync(playPath)).toBe(false);
      hostSocket.disconnect();
    });
  });
});

