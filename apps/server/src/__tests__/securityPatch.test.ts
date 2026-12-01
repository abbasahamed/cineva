import { describe, expect, it, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { isAllowedOrigin } from '../utils/originPolicy.js';

const mocks = vi.hoisted(() => ({
  room: { findUnique: vi.fn() },
  participant: { findMany: vi.fn() },
  participantFindUnique: vi.fn(),
  attachMedia: vi.fn(),
  ensureDemoMedia: vi.fn(() => ({
    title: 'Sample', filename: 'sample.mp4', mimeType: 'video/mp4', size: 1, storageKey: 'demo/sample.mp4',
  })),
}));

vi.mock('../db.js', () => ({ prisma: { room: mocks.room, participant: { ...mocks.participant, findUnique: mocks.participantFindUnique } } }));
vi.mock('../services/mediaStorage.js', () => ({ mediaStorage: { ensureDemoMedia: mocks.ensureDemoMedia }, DEMO_MEDIA_DURATION_SECONDS: 120 }));

describe('Security patch regression coverage', () => {
  beforeEach(() => vi.clearAllMocks());

  it('does not expose hostSessionId in public room info or guest snapshots', async () => {
    const { roomManager } = await import('../services/roomManager.js');
    mocks.room.findUnique.mockResolvedValue({
      id: 'room-1', roomCode: 'ABC123', name: 'Room', hostParticipantId: 'p-host',
      hostSessionId: 'secret-host-session', allowGuestControl: false, maxParticipants: 20,
      status: 'active', createdAt: new Date(), updatedAt: new Date(), expiresAt: null, media: null,
    });
    mocks.participant.findMany.mockResolvedValue([]);
    mocks.participantFindUnique.mockResolvedValue(null);

    const info = await roomManager.getRoomInfo('room-1');
    const snapshot = await roomManager.getRoomSnapshot('room-1', 'guest-session');
    expect(info).not.toHaveProperty('hostSessionId');
    expect(snapshot?.room).not.toHaveProperty('hostSessionId');
    expect(snapshot?.isHost).toBe(false);
  });

  it('personalizes snapshots with only the requesting participant credential', async () => {
    const { roomManager } = await import('../services/roomManager.js');
    const host = { id: 'p-host', sessionId: 'host-secret', displayName: 'Host', isHost: true, joinedAt: new Date(), lastSeenAt: new Date(), isOnline: true };
    const guest = { id: 'p-guest', sessionId: 'guest-secret', displayName: 'Guest', isHost: false, joinedAt: new Date(), lastSeenAt: new Date(), isOnline: true };
    mocks.room.findUnique.mockResolvedValue({ id: 'room-1', roomCode: 'ABC123', name: 'Room', hostParticipantId: 'p-host', hostSessionId: host.sessionId, allowGuestControl: false, maxParticipants: 20, status: 'active', createdAt: new Date(), updatedAt: new Date(), expiresAt: null, media: null });
    mocks.participant.findMany.mockResolvedValue([host, guest]);
    mocks.participantFindUnique.mockImplementation(async ({ where }: any) => where.roomId_sessionId.sessionId === host.sessionId ? { id: host.id } : { id: guest.id });

    const hostSnapshot = await roomManager.getRoomSnapshot('room-1', host.sessionId);
    const guestSnapshot = await roomManager.getRoomSnapshot('room-1', guest.sessionId);
    expect(hostSnapshot?.myParticipantId).toBe(host.id);
    expect(guestSnapshot?.myParticipantId).toBe(guest.id);
    expect(hostSnapshot?.participants.find((p) => p.id === host.id)?.sessionId).toBe(host.sessionId);
    expect(hostSnapshot?.participants.find((p) => p.id === guest.id)).not.toHaveProperty('sessionId');
    expect(guestSnapshot?.participants.find((p) => p.id === guest.id)?.sessionId).toBe(guest.sessionId);
    expect(guestSnapshot?.participants.find((p) => p.id === host.id)).not.toHaveProperty('sessionId');
  });

  it('preserves server-side host authorization', async () => {
    const { roomManager } = await import('../services/roomManager.js');
    mocks.room.findUnique.mockResolvedValue({ hostSessionId: 'secret-host-session' });
    await expect(roomManager.isHost('room-1', 'secret-host-session')).resolves.toBe(true);
    await expect(roomManager.isHost('room-1', 'guest-session')).resolves.toBe(false);
  });

  it('omits bearer session IDs from public participant lists', async () => {
    const { roomManager } = await import('../services/roomManager.js');
    mocks.participant.findMany.mockResolvedValue([
      { id: 'host-participant', sessionId: 'host-secret', displayName: 'Host', isHost: true, joinedAt: new Date(), lastSeenAt: new Date(), isOnline: true },
      { id: 'guest-participant', sessionId: 'guest-secret', displayName: 'Guest', isHost: false, joinedAt: new Date(), lastSeenAt: new Date(), isOnline: true },
    ]);
    const participants = await roomManager.getParticipants('room-1');
    expect(participants).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'host-participant', isHost: true }),
      expect.objectContaining({ id: 'guest-participant', isHost: false }),
    ]));
    for (const participant of participants) expect(participant).not.toHaveProperty('sessionId');
  });

  it('requires the host session for sample media and allows the legitimate host flow', async () => {
    const room = { id: 'room-1', hostSessionId: 'secret-host-session' };
    mocks.room.findUnique.mockResolvedValue(room);
    const { roomManager } = await import('../services/roomManager.js');
    vi.spyOn(roomManager, 'getRoomByCode').mockResolvedValue(room as any);
    vi.spyOn(roomManager, 'attachMedia').mockImplementation(mocks.attachMedia);
    vi.spyOn(roomManager, 'getRoomInfo').mockResolvedValue({ id: 'room-1' } as any);
    const roomRoutes = (await import('../routes/roomRoutes.js')).default as unknown as express.Router;
    const app = express();
    app.use(express.json());
    app.use('/api/rooms', roomRoutes);

    await request(app).post('/api/rooms/ABC123/sample-media').send({ sessionId: 'guest-session' }).expect(403);
    expect(roomManager.attachMedia).not.toHaveBeenCalled();
    await request(app).post('/api/rooms/ABC123/sample-media').send({ sessionId: 'secret-host-session' }).expect(200);
    expect(roomManager.attachMedia).toHaveBeenCalledOnce();

    vi.mocked(roomManager.getRoomByCode).mockResolvedValue({ ...room, media: { id: 'existing-media' } } as any);
    await request(app).post('/api/rooms/ABC123/sample-media').send({ sessionId: 'secret-host-session' }).expect(409);
    expect(roomManager.attachMedia).toHaveBeenCalledOnce();
  });

  it('rejects credentials from another room without mutating media', async () => {
    const { roomManager } = await import('../services/roomManager.js');
    const room = { id: 'room-2', hostSessionId: 'room-2-host', media: { id: 'existing' } };
    vi.spyOn(roomManager, 'getRoomByCode').mockResolvedValue(room as any);
    vi.spyOn(roomManager, 'attachMedia').mockImplementation(mocks.attachMedia);
    const roomRoutes = (await import('../routes/roomRoutes.js')).default as unknown as express.Router;
    const app = express(); app.use(express.json()); app.use('/api/rooms', roomRoutes);
    await request(app).post('/api/rooms/ABC123/sample-media').send({ sessionId: 'room-1-host' }).expect(403);
    expect(roomManager.attachMedia).not.toHaveBeenCalled();
  });

  it('allows only one concurrent sample-media attachment', async () => {
    const { roomManager } = await import('../services/roomManager.js');
    const room = { id: 'room-concurrent', hostSessionId: 'host-concurrent', media: null };
    let releaseLatest!: () => void;
    const barrier = new Promise<void>((resolve) => { releaseLatest = resolve; });
    const lookup = vi.spyOn(roomManager, 'getRoomByCode')
      .mockResolvedValueOnce(room as any)
      .mockResolvedValue(room as any);
    let signalAttach!: () => void;
    const entered = new Promise<void>((resolve) => { signalAttach = resolve; });
    const attach = vi.spyOn(roomManager, 'attachMedia').mockImplementation(async () => { signalAttach(); await barrier; return undefined as any; });
    vi.spyOn(roomManager, 'getRoomInfo').mockResolvedValue({ id: room.id } as any);
    const roomRoutes = (await import('../routes/roomRoutes.js')).default as unknown as express.Router;
    const app = express(); app.use(express.json()); app.use('/api/rooms', roomRoutes);
    const first = request(app).post('/api/rooms/ABC123/sample-media').send({ sessionId: room.hostSessionId });
    void first.then(() => undefined);
    await entered;
    const second = await request(app).post('/api/rooms/ABC123/sample-media').send({ sessionId: room.hostSessionId });
    expect(second.status).toBe(409);
    releaseLatest();
    await first.expect(200);
    expect(attach).toHaveBeenCalledOnce();
    lookup.mockRestore(); attach.mockRestore();
  });

  it('allows only exact configured or active tunnel origins', () => {
    expect(isAllowedOrigin('https://active.trycloudflare.com', 'https://active.trycloudflare.com')).toBe(true);
    expect(isAllowedOrigin('https://other.trycloudflare.com', 'https://active.trycloudflare.com')).toBe(false);
    expect(isAllowedOrigin('http://localhost:5173')).toBe(true);
  });
});
