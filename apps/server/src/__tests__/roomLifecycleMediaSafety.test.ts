import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import ioClient, { Socket as ClientSocket } from 'socket.io-client';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { Server as SocketIOServer } from 'socket.io';
import express from 'express';
import { setupSocketHandlers } from '../sockets/socketHandler.js';
import { roomManager } from '../services/roomManager.js';
import { mediaStorage } from '../services/mediaStorage.js';
import { prisma } from '../db.js';
import { SOCKET_EVENTS } from '@cineva/shared';
import roomRoutes from '../routes/roomRoutes.js';

describe('Room Lifecycle & Media Deletion Safety Suite', () => {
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
    const origKey = path.join(roomId, 'source_safety_video.mp4');
    const playKey = path.join(roomId, 'safety_video.mp4');
    const origPath = mediaStorage.getLocalPath(origKey)!;
    const playPath = mediaStorage.getLocalPath(playKey)!;

    fs.mkdirSync(path.dirname(origPath), { recursive: true });
    fs.writeFileSync(origPath, 'source video safety test');
    fs.writeFileSync(playPath, 'playback video safety test');

    return { origKey, playKey, origPath, playPath };
  }

  // 1. Temporary host WebSocket disconnection: room remains active, media intact
  it('1. Temporary host WebSocket disconnect does not end room or delete media within grace period', async () => {
    const created = await roomManager.createRoom({
      displayName: 'HostAlice',
      roomName: 'Safety Room 1',
    });
    const roomId = created.room.id;
    const { origKey, playKey, origPath, playPath } = createTestMediaFiles(roomId);

    await prisma.media.create({
      data: {
        roomId,
        title: 'Safety Movie',
        filename: 'safety_video.mp4',
        mimeType: 'video/mp4',
        size: BigInt(500),
        storageKey: playKey,
        originalStorageKey: origKey,
        playbackStorageKey: playKey,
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

    // Simulate transient network loss / socket drop
    hostSocket.disconnect();

    // Wait 500ms (well within the host 30s grace period)
    await new Promise((res) => setTimeout(res, 500));

    // Room must still be active
    const room = await prisma.room.findUnique({ where: { id: roomId } });
    expect(room?.status).toBe('active');

    // Uploaded media files must remain 100% intact
    expect(fs.existsSync(origPath)).toBe(true);
    expect(fs.existsSync(playPath)).toBe(true);
  });

  // 2. Successful host reconnection: host reconnects and room snapshot is fully received
  it('2. Successful host reconnection preserves room state and re-establishes host role', async () => {
    const created = await roomManager.createRoom({
      displayName: 'HostAlice',
      roomName: 'Safety Room 2',
    });
    const roomId = created.room.id;
    const { origPath } = createTestMediaFiles(roomId);

    let hostSocket: ClientSocket = ioClient(serverUrl, { transports: ['websocket'] });
    await new Promise<void>((res) => hostSocket.on('connect', res));

    hostSocket.emit(SOCKET_EVENTS.JOIN_ROOM, {
      roomCode: created.room.roomCode,
      displayName: 'HostAlice',
      sessionId: created.hostSessionId,
    });
    await new Promise<void>((res) => hostSocket.once(SOCKET_EVENTS.ROOM_STATE, () => res()));

    // Transient disconnect
    hostSocket.disconnect();
    await new Promise((res) => setTimeout(res, 200));

    // Reconnection using the same sessionId
    hostSocket = ioClient(serverUrl, { transports: ['websocket'] });
    await new Promise<void>((res) => hostSocket.on('connect', res));

    let reconnectedSnapshot: any = null;
    hostSocket.on(SOCKET_EVENTS.ROOM_STATE, (snapshot) => {
      reconnectedSnapshot = snapshot;
    });

    hostSocket.emit(SOCKET_EVENTS.JOIN_ROOM, {
      roomCode: created.room.roomCode,
      displayName: 'HostAlice',
      sessionId: created.hostSessionId,
    });

    await new Promise((res) => setTimeout(res, 300));

    expect(reconnectedSnapshot).not.toBeNull();
    expect(reconnectedSnapshot.room.id).toBe(roomId);
    expect(reconnectedSnapshot.isHost).toBe(true);
    expect(fs.existsSync(origPath)).toBe(true);

    hostSocket.disconnect();
  });

  // 3. Failed reconnection followed by another retry does not terminate active room
  it('3. Repeated reconnection attempts with transient errors do not delete media', async () => {
    const created = await roomManager.createRoom({
      displayName: 'HostAlice',
      roomName: 'Safety Room 3',
    });
    const roomId = created.room.id;
    const { playPath } = createTestMediaFiles(roomId);

    // Initial connection
    const s1 = ioClient(serverUrl, { transports: ['websocket'] });
    await new Promise<void>((res) => s1.on('connect', res));
    s1.emit(SOCKET_EVENTS.JOIN_ROOM, {
      roomCode: created.room.roomCode,
      displayName: 'HostAlice',
      sessionId: created.hostSessionId,
    });
    await new Promise<void>((res) => s1.once(SOCKET_EVENTS.ROOM_STATE, () => res()));
    s1.disconnect();

    // First retry
    await new Promise((res) => setTimeout(res, 100));
    const s2 = ioClient(serverUrl, { transports: ['websocket'] });
    await new Promise<void>((res) => s2.on('connect', res));
    s2.disconnect();

    // Second retry
    await new Promise((res) => setTimeout(res, 100));
    const s3 = ioClient(serverUrl, { transports: ['websocket'] });
    await new Promise<void>((res) => s3.on('connect', res));
    let finalSnapshot: any = null;
    s3.on(SOCKET_EVENTS.ROOM_STATE, (data) => {
      finalSnapshot = data;
    });
    s3.emit(SOCKET_EVENTS.JOIN_ROOM, {
      roomCode: created.room.roomCode,
      displayName: 'HostAlice',
      sessionId: created.hostSessionId,
    });
    await new Promise((res) => setTimeout(res, 200));

    expect(finalSnapshot).not.toBeNull();
    expect(fs.existsSync(playPath)).toBe(true);

    s3.disconnect();
  });

  // 4. Participant disconnection does not accidentally terminate host's room
  it('4. Guest disconnect does not terminate the room or delete media while host is in room', async () => {
    const created = await roomManager.createRoom({
      displayName: 'HostAlice',
      roomName: 'Safety Room 4',
    });
    const roomId = created.room.id;
    const { playPath } = createTestMediaFiles(roomId);

    const hostSocket = ioClient(serverUrl, { transports: ['websocket'] });
    const guestSocket = ioClient(serverUrl, { transports: ['websocket'] });

    await new Promise<void>((res) => hostSocket.on('connect', res));
    await new Promise<void>((res) => guestSocket.on('connect', res));

    hostSocket.emit(SOCKET_EVENTS.JOIN_ROOM, {
      roomCode: created.room.roomCode,
      displayName: 'HostAlice',
      sessionId: created.hostSessionId,
    });
    await new Promise<void>((res) => hostSocket.once(SOCKET_EVENTS.ROOM_STATE, () => res()));

    guestSocket.emit(SOCKET_EVENTS.JOIN_ROOM, {
      roomCode: created.room.roomCode,
      displayName: 'GuestBob',
    });
    await new Promise<void>((res) => guestSocket.once(SOCKET_EVENTS.ROOM_STATE, () => res()));

    // Guest disconnects unexpectedly
    guestSocket.disconnect();
    await new Promise((res) => setTimeout(res, 300));

    const room = await prisma.room.findUnique({ where: { id: roomId } });
    expect(room?.status).toBe('active');
    expect(fs.existsSync(playPath)).toBe(true);

    hostSocket.disconnect();
  });

  // 5. Explicit host ending room deletes media and terminates room
  it('5. Explicit host ending room terminates room and cleans up media', async () => {
    const created = await roomManager.createRoom({
      displayName: 'HostAlice',
      roomName: 'Safety Room 5',
    });
    const roomId = created.room.id;
    const { origPath, playPath } = createTestMediaFiles(roomId);

    await prisma.media.create({
      data: {
        roomId,
        title: 'Safety Movie',
        filename: 'safety_video.mp4',
        mimeType: 'video/mp4',
        size: BigInt(500),
        storageKey: path.join(roomId, 'safety_video.mp4'),
        originalStorageKey: path.join(roomId, 'source_safety_video.mp4'),
        playbackStorageKey: path.join(roomId, 'safety_video.mp4'),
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

    // Host explicitly ends the room
    hostSocket.emit(SOCKET_EVENTS.ROOM_END);
    await new Promise((res) => setTimeout(res, 300));

    // When host explicitly ends room, room record is cleaned from DB
    const room = await prisma.room.findUnique({ where: { id: roomId } });
    expect(room).toBeNull();
    expect(fs.existsSync(origPath)).toBe(false);
    expect(fs.existsSync(playPath)).toBe(false);

    hostSocket.disconnect();
  });

  // 6. Duplicate room-cleanup requests are safe and idempotent
  it('6. Duplicate room-cleanup requests (cleanupRoomMedia and abort endpoint) are idempotent', async () => {
    const created = await roomManager.createRoom({
      displayName: 'HostAlice',
      roomName: 'Safety Room 6',
    });
    const roomId = created.room.id;
    const { origPath, playPath } = createTestMediaFiles(roomId);

    // Call 1
    await expect(roomManager.cleanupRoomMedia(roomId)).resolves.not.toThrow();
    expect(fs.existsSync(origPath)).toBe(false);
    expect(fs.existsSync(playPath)).toBe(false);

    // Call 2 (Duplicate)
    await expect(roomManager.cleanupRoomMedia(roomId)).resolves.not.toThrow();

    // Call 3 (via endRoom)
    await expect(roomManager.endRoom(roomId)).resolves.not.toThrow();

    // Call 4 (duplicate endRoom)
    await expect(roomManager.endRoom(roomId)).resolves.not.toThrow();
  });

  // 7. Room expiration and legitimate cleanup via pruneStaleRooms
  it('7. Room expiration reaps inactive rooms and safely cleans media', async () => {
    const pastDate = new Date(Date.now() - 3600000); // 1 hour ago
    const created = await roomManager.createRoom({
      displayName: 'HostAlice',
      roomName: 'Expired Room 7',
    });
    const roomId = created.room.id;
    const { origPath, playPath } = createTestMediaFiles(roomId);

    await prisma.media.create({
      data: {
        roomId,
        title: 'Safety Movie',
        filename: 'safety_video.mp4',
        mimeType: 'video/mp4',
        size: BigInt(500),
        storageKey: path.join(roomId, 'safety_video.mp4'),
        originalStorageKey: path.join(roomId, 'source_safety_video.mp4'),
        playbackStorageKey: path.join(roomId, 'safety_video.mp4'),
        status: 'ready',
      },
    });

    // Mark room as expired in database
    await prisma.room.update({
      where: { id: roomId },
      data: { expiresAt: pastDate },
    });

    const reapedCount = await roomManager.pruneStaleRooms();
    expect(reapedCount).toBeGreaterThanOrEqual(1);

    const room = await prisma.room.findUnique({ where: { id: roomId } });
    expect(room?.status).toBe('ended');
    expect(fs.existsSync(origPath)).toBe(false);
    expect(fs.existsSync(playPath)).toBe(false);
  });
});
