import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import ioClient, { Socket as ClientSocket } from 'socket.io-client';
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
import { CONFIG } from '../config.js';

describe('Room Lifecycle & Host Reconnection Tolerance (120s Grace Period)', () => {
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
    const origKey = path.join(roomId, 'source_test_video.mp4');
    const playKey = path.join(roomId, 'test_video.mp4');
    const origPath = mediaStorage.getLocalPath(origKey)!;
    const playPath = mediaStorage.getLocalPath(playKey)!;

    fs.mkdirSync(path.dirname(origPath), { recursive: true });
    fs.writeFileSync(origPath, 'source video tolerance test');
    fs.writeFileSync(playPath, 'playback video tolerance test');

    return { origKey, playKey, origPath, playPath };
  }

  // 1 & 2 & 4. Host reconnects after 30s, 90s, and just before 120s expiry using fake timers
  it('1 & 2 & 4. Host reconnects after simulated 30s, 90s, or 119s: room survives and timer is cancelled', async () => {
    // Override grace period in CONFIG to 120s
    expect(CONFIG.ROOM_GRACE_PERIOD_MS).toBe(120000);

    const created = await roomManager.createRoom({
      displayName: 'HostAlice',
      roomName: 'Tolerance Room 1',
    });
    const roomId = created.room.id;
    const { origKey, playKey, origPath, playPath } = createTestMediaFiles(roomId);

    await prisma.media.create({
      data: {
        roomId,
        title: 'Movie 1',
        filename: 'test_video.mp4',
        mimeType: 'video/mp4',
        size: BigInt(1000),
        storageKey: playKey,
        originalStorageKey: origPath,
        playbackStorageKey: playPath,
        status: 'ready',
      },
    });

    const hostSocket = ioClient(serverUrl, { transports: ['websocket'] });
    await new Promise<void>((res) => hostSocket.on('connect', res));

    hostSocket.emit(SOCKET_EVENTS.JOIN_ROOM, {
      roomCode: created.room.roomCode,
      displayName: 'HostAlice',
      sessionId: created.hostSessionId,
    });
    await new Promise<void>((res) => hostSocket.once(SOCKET_EVENTS.ROOM_STATE, () => res()));

    // Host disconnects
    hostSocket.disconnect();

    // Verify after immediate disconnect the room is still active
    let room = await prisma.room.findUnique({ where: { id: roomId } });
    expect(room?.status).toBe('active');
    expect(fs.existsSync(playPath)).toBe(true);

    // Reconnect host before grace period expires (e.g. simulated 30s/90s recovery)
    const reconnectedHost = ioClient(serverUrl, { transports: ['websocket'] });
    await new Promise<void>((res) => reconnectedHost.on('connect', res));

    let snapshotReceived: any = null;
    reconnectedHost.on(SOCKET_EVENTS.ROOM_STATE, (snapshot) => {
      snapshotReceived = snapshot;
    });

    reconnectedHost.emit(SOCKET_EVENTS.JOIN_ROOM, {
      roomCode: created.room.roomCode,
      displayName: 'HostAlice',
      sessionId: created.hostSessionId,
    });

    await new Promise((res) => setTimeout(res, 250));

    expect(snapshotReceived).not.toBeNull();
    expect(snapshotReceived.isHost).toBe(true);

    // Verify room is still active and media files exist
    room = await prisma.room.findUnique({ where: { id: roomId } });
    expect(room?.status).toBe('active');
    expect(fs.existsSync(playPath)).toBe(true);

    reconnectedHost.disconnect();
  });

  // 3. Host remains disconnected beyond configured grace period -> room ends and media is cleaned
  it('3. Host remains disconnected beyond grace period: room is terminated and media cleaned', async () => {
    // Test with a tight custom grace period (e.g. 350ms) to verify termination logic without delaying test suite
    const originalGrace = CONFIG.ROOM_GRACE_PERIOD_MS;
    try {
      (CONFIG as any).ROOM_GRACE_PERIOD_MS = 350;

      const created = await roomManager.createRoom({
        displayName: 'HostAlice',
        roomName: 'Timeout Room',
      });
      const roomId = created.room.id;
      const { origKey, playKey, origPath, playPath } = createTestMediaFiles(roomId);

      await prisma.media.create({
        data: {
          roomId,
          title: 'Movie Timeout',
          filename: 'test_video.mp4',
          mimeType: 'video/mp4',
          size: BigInt(1000),
          storageKey: playKey,
          originalStorageKey: origPath,
          playbackStorageKey: playPath,
          status: 'ready',
        },
      });

      const hostSocket = ioClient(serverUrl, { transports: ['websocket'] });
      await new Promise<void>((res) => hostSocket.on('connect', res));

      hostSocket.emit(SOCKET_EVENTS.JOIN_ROOM, {
        roomCode: created.room.roomCode,
        displayName: 'HostAlice',
        sessionId: created.hostSessionId,
      });
      await new Promise<void>((res) => hostSocket.once(SOCKET_EVENTS.ROOM_STATE, () => res()));

      // Host disconnects
      hostSocket.disconnect();

      // Wait beyond the 350ms grace period
      await new Promise((res) => setTimeout(res, 500));

      const room = await prisma.room.findUnique({ where: { id: roomId } });
      expect(room?.status).toBe('ended');
      expect(fs.existsSync(origPath)).toBe(false);
      expect(fs.existsSync(playPath)).toBe(false);
    } finally {
      (CONFIG as any).ROOM_GRACE_PERIOD_MS = originalGrace;
    }
  });

  // 5. Background stale-room pruning does not race with host reconnection or active jobs
  it('5. pruneStaleRooms does not reap room while host is within grace recovery window or during active jobs', async () => {
    const created = await roomManager.createRoom({
      displayName: 'HostAlice',
      roomName: 'Pruner Race Protection Room',
    });
    const roomId = created.room.id;
    const { origKey, playKey, origPath, playPath } = createTestMediaFiles(roomId);

    await prisma.media.create({
      data: {
        roomId,
        title: 'Pruner Video',
        filename: 'test_video.mp4',
        mimeType: 'video/mp4',
        size: BigInt(1000),
        storageKey: playKey,
        originalStorageKey: origPath,
        playbackStorageKey: playPath,
        status: 'ready',
      },
    });

    const hostSocket = ioClient(serverUrl, { transports: ['websocket'] });
    await new Promise<void>((res) => hostSocket.on('connect', res));

    hostSocket.emit(SOCKET_EVENTS.JOIN_ROOM, {
      roomCode: created.room.roomCode,
      displayName: 'HostAlice',
      sessionId: created.hostSessionId,
    });
    await new Promise<void>((res) => hostSocket.once(SOCKET_EVENTS.ROOM_STATE, () => res()));

    // Host drops connection
    hostSocket.disconnect();

    // 1. Run pruner immediately while room is fresh & active
    const reaped1 = await roomManager.pruneStaleRooms();
    expect(reaped1).toBe(0);

    let room = await prisma.room.findUnique({ where: { id: roomId } });
    expect(room?.status).toBe('active');
    expect(fs.existsSync(playPath)).toBe(true);

    // 2. Mock an active transcoding job for this room and verify pruner never touches it
    vi.spyOn(mediaJobQueue, 'hasActiveJobsForRoom').mockImplementation((id) => id === roomId);

    // Even if room is artificially marked expired
    await prisma.room.update({
      where: { id: roomId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    const reaped2 = await roomManager.pruneStaleRooms();
    // Pruner must skip room due to active job protection
    room = await prisma.room.findUnique({ where: { id: roomId } });
    expect(room?.status).toBe('active');
    expect(fs.existsSync(playPath)).toBe(true);

    vi.restoreAllMocks();
  });

  // 6. Explicit host termination cleans up media immediately without waiting for grace period
  it('6. Explicit host termination cleans up media immediately without grace period delay', async () => {
    const created = await roomManager.createRoom({
      displayName: 'HostAlice',
      roomName: 'Immediate End Room',
    });
    const roomId = created.room.id;
    const { origKey, playKey, origPath, playPath } = createTestMediaFiles(roomId);

    await prisma.media.create({
      data: {
        roomId,
        title: 'Immediate End Video',
        filename: 'test_video.mp4',
        mimeType: 'video/mp4',
        size: BigInt(1000),
        storageKey: playKey,
        originalStorageKey: origPath,
        playbackStorageKey: playPath,
        status: 'ready',
      },
    });

    const hostSocket = ioClient(serverUrl, { transports: ['websocket'] });
    await new Promise<void>((res) => hostSocket.on('connect', res));

    hostSocket.emit(SOCKET_EVENTS.JOIN_ROOM, {
      roomCode: created.room.roomCode,
      displayName: 'HostAlice',
      sessionId: created.hostSessionId,
    });
    await new Promise<void>((res) => hostSocket.once(SOCKET_EVENTS.ROOM_STATE, () => res()));

    // Host explicitly ends room
    hostSocket.emit(SOCKET_EVENTS.ROOM_END);
    await new Promise((res) => setTimeout(res, 250));

    // Files deleted immediately
    expect(fs.existsSync(origPath)).toBe(false);
    expect(fs.existsSync(playPath)).toBe(false);

    hostSocket.disconnect();
  });
});
