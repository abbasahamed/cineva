import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import express from 'express';
import { Server as SocketIOServer } from 'socket.io';
import { io as client, Socket } from 'socket.io-client';
import { setupSocketHandlers } from '../sockets/socketHandler.js';
import { roomManager } from '../services/roomManager.js';
import { prisma } from '../db.js';
import { SOCKET_EVENTS } from '@cineva/shared';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Kicking a participant', () => {
  let server: http.Server;
  let io: SocketIOServer;
  let url: string;
  let roomId: string;
  let roomCode: string;
  let hostSessionId: string;
  let guestSessionId: string;

  beforeAll(async () => {
    server = http.createServer(express());
    io = new SocketIOServer(server, { cors: { origin: '*' } });
    setupSocketHandlers(io);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => {
      url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      resolve();
    }));
    const created = await roomManager.createRoom({ displayName: 'Host', roomName: 'Kick Room' });
    roomId = created.room.id;
    roomCode = created.room.roomCode;
    hostSessionId = created.hostSessionId;
    guestSessionId = (await roomManager.joinRoom({ roomCode, displayName: 'Guest' })).sessionId;
  });

  afterAll(async () => {
    io.close();
    server.close();
    await roomManager.endRoom(roomId).catch(() => {});
    await prisma.room.deleteMany({ where: { id: roomId } });
  });

  it('evicts the kicked socket, silences it, and bans the session from rejoining', async () => {
    const host: Socket = client(url, { transports: ['websocket'] });
    const guest: Socket = client(url, { transports: ['websocket'] });
    const hostState = new Promise<any>((r) => host.once(SOCKET_EVENTS.ROOM_STATE, r));
    host.emit(SOCKET_EVENTS.JOIN_ROOM, { roomCode, displayName: 'Host', sessionId: hostSessionId });
    await hostState;
    const guestState = new Promise<any>((r) => guest.once(SOCKET_EVENTS.ROOM_STATE, r));
    guest.emit(SOCKET_EVENTS.JOIN_ROOM, { roomCode, displayName: 'Guest', sessionId: guestSessionId });
    const { myParticipantId } = await guestState;

    const kickedNotice = new Promise<any>((r) => guest.once(SOCKET_EVENTS.PARTICIPANT_KICKED, r));
    const guestDisconnected = new Promise<void>((r) => guest.once('disconnect', () => r()));
    host.emit(SOCKET_EVENTS.ROOM_KICK_PARTICIPANT, { participantId: myParticipantId });

    expect((await kickedNotice).kickedParticipantId).toBe(myParticipantId);
    guest.emit(SOCKET_EVENTS.CHAT_SEND, { message: 'still here' });
    await guestDisconnected;

    const hostChats: string[] = [];
    host.on(SOCKET_EVENTS.CHAT_MESSAGE, (m: any) => hostChats.push(m.message));
    await wait(300);
    expect(hostChats).not.toContain('still here');

    await expect(roomManager.joinRoom({ roomCode, displayName: 'Guest', sessionId: guestSessionId }))
      .rejects.toThrow(/removed from this room/i);

    host.close();
    guest.close();
  });
});
