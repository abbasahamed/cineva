import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'http';
import express from 'express';
import { Server as SocketIOServer } from 'socket.io';
import { io as client } from 'socket.io-client';
import { setupSocketHandlers } from '../sockets/socketHandler.js';
import { roomManager } from '../services/roomManager.js';
import { logger } from '../utils/logger.js';
import { SOCKET_EVENTS } from '@cineva/shared';

describe('Security patch Socket.IO boundaries', () => {
  let server: http.Server;
  let io: SocketIOServer;
  let url: string;
  const hostSession = 'host-secret-socket';
  const guestSession = 'guest-secret-socket';
  const room = { id: 'socket-room', roomCode: 'SOCKET1' };
  const host = { id: 'p-host', displayName: 'Host', isHost: true, joinedAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(), isOnline: true };
  const guest = { id: 'p-guest', displayName: 'Guest', isHost: false, joinedAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(), isOnline: true };
  let loggerInfoSpy: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    loggerInfoSpy = vi.spyOn(logger, 'info');
    vi.spyOn(roomManager, 'joinRoom').mockImplementation(async ({ sessionId }) => ({
      room: room as any, participant: (sessionId === hostSession ? host : guest) as any,
      sessionId: sessionId || guestSession, isNew: true,
    }));
    vi.spyOn(roomManager, 'getRoomSnapshot').mockImplementation(async (_roomId, sessionId) => ({
      room: room as any,
      participants: sessionId === hostSession ? [{ ...host, sessionId: hostSession }] as any : [{ ...guest, sessionId: guestSession }] as any,
      playback: { isPlaying: false, position: 0, lastUpdatedAt: Date.now(), playbackRate: 1, version: 0 },
      serverTimestamp: Date.now(), myParticipantId: sessionId === hostSession ? host.id : guest.id,
      isHost: sessionId === hostSession,
    }));
    vi.spyOn(roomManager, 'getParticipants').mockResolvedValue([host, guest] as any);
    vi.spyOn(roomManager, 'getRecentChat').mockResolvedValue([]);
    vi.spyOn(roomManager, 'saveChatMessage').mockResolvedValue(null as any);

    server = http.createServer(express());
    io = new SocketIOServer(server, { cors: { origin: '*' } });
    setupSocketHandlers(io);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => {
      const address = server.address() as { port: number };
      url = `http://127.0.0.1:${address.port}`;
      resolve();
    }));
  });

  afterAll(() => { io.close(); server.close(); vi.restoreAllMocks(); });

  beforeEach(() => { loggerInfoSpy.mockClear(); });

  it('personalizes room state and keeps participant broadcasts credential-free', async () => {
    const hostSocket = client(url); const guestSocket = client(url);
    const hostState = new Promise<any>((resolve) => hostSocket.once(SOCKET_EVENTS.ROOM_STATE, resolve));
    const guestState = new Promise<any>((resolve) => guestSocket.once(SOCKET_EVENTS.ROOM_STATE, resolve));
    const guestJoin = new Promise<any>((resolve) => guestSocket.once(SOCKET_EVENTS.PARTICIPANT_JOINED, resolve));
    hostSocket.emit(SOCKET_EVENTS.JOIN_ROOM, { roomCode: room.roomCode, displayName: 'Host', sessionId: hostSession });
    await new Promise((resolve) => hostSocket.once(SOCKET_EVENTS.ROOM_STATE, resolve));
    guestSocket.emit(SOCKET_EVENTS.JOIN_ROOM, { roomCode: room.roomCode, displayName: 'Guest', sessionId: guestSession });
    const [hostSnapshot, guestSnapshot, joinPayload] = await Promise.all([hostState, guestState, guestJoin]);
    expect(hostSnapshot.myParticipantId).toBe(host.id);
    expect(guestSnapshot.myParticipantId).toBe(guest.id);
    expect(hostSnapshot.participants).not.toEqual(expect.arrayContaining([expect.objectContaining({ sessionId: guestSession })]));
    expect(guestSnapshot.participants).not.toEqual(expect.arrayContaining([expect.objectContaining({ sessionId: hostSession })]));
    expect(JSON.stringify(joinPayload)).not.toContain(hostSession);
    expect(JSON.stringify(joinPayload)).not.toContain(guestSession);
    hostSocket.close(); guestSocket.close();
  });

  it('join logs retain diagnostics without either bearer credential', async () => {
    const infoSpy = loggerInfoSpy;
    const socket = client(url);
    socket.emit(SOCKET_EVENTS.JOIN_ROOM, { roomCode: room.roomCode, displayName: 'Host', sessionId: hostSession });
    await new Promise((resolve) => socket.once(SOCKET_EVENTS.ROOM_STATE, resolve));
    const output = JSON.stringify(infoSpy.mock.calls);
    expect(output).not.toContain(hostSession);
    expect(output).not.toContain(guestSession);
    expect(output).toContain(room.id);
    expect(output).toContain(host.id);
    socket.close();
  });
});
