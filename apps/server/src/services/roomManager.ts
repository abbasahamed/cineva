import fs from 'fs';
import path from 'path';
import { prisma } from '../db.js';
import { generateRoomCode, generateSessionId } from '../utils/idGenerator.js';
import { syncEngine } from './syncEngine.js';
import { mediaStorage, DEMO_MEDIA_DURATION_SECONDS } from './mediaStorage.js';
import { mediaJobQueue } from './media/mediaJobQueue.js';
import {
  CreateRoomInput,
  JoinRoomInput,
  RoomInfo,
  ParticipantInfo,
  RoomStateSnapshot,
  ChatMessage,
} from '@cineva/shared';
import { CONFIG } from '../config.js';
import { logger } from '../utils/logger.js';

const RESERVED_MEDIA_DIRS = new Set(['temp', 'demo', 'fixtures', '_', '']);

export class RoomManager {
  private readonly mediaLocks = new Map<string, Promise<void>>();

  async withMediaLock<T>(roomId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.mediaLocks.get(roomId) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.mediaLocks.set(roomId, current);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.mediaLocks.get(roomId) === current) this.mediaLocks.delete(roomId);
    }
  }
  private activeTerminationLocks: Map<string, Promise<void>> = new Map();
  // shortcut: in-memory per-room session bans, lost on restart; persist if kicks must survive restarts.
  private kickedSessions = new Map<string, Set<string>>();

  /** Prunes expired rooms and inactive rooms after the grace period, plus cleans orphaned upload files. */
  async pruneStaleRooms(): Promise<number> {
    try {
      const now = new Date();
      // Reaping threshold: 10 minutes inactive (or configured ROOM_INACTIVE_TIMEOUT_MS)
      const inactiveThresholdMs = CONFIG.ROOM_INACTIVE_TIMEOUT_MS || 10 * 60 * 1000;
      const offlineThreshold = new Date(Date.now() - inactiveThresholdMs);

      const expiredRooms = await prisma.room.findMany({
        where: {
          status: 'active',
          expiresAt: { lte: now },
        },
        select: { id: true },
      });

      // Query active rooms older than inactive threshold or with offline host
      const activeRooms = await prisma.room.findMany({
        where: {
          status: 'active',
        },
        include: {
          participants: true,
        },
      });

      const roomsToEnd = new Set<string>();
      for (const r of expiredRooms) {
        if (!mediaJobQueue.hasActiveJobsForRoom(r.id)) {
          roomsToEnd.add(r.id);
        }
      }

      for (const r of activeRooms) {
        // Never reap a room while background media processing is active
        if (mediaJobQueue.hasActiveJobsForRoom(r.id)) {
          continue;
        }

        if (!r.participants || r.participants.length === 0) {
          if (new Date(r.createdAt).getTime() < offlineThreshold.getTime()) {
            roomsToEnd.add(r.id);
          }
          continue;
        }

        // A participant is active if marked online OR seen within the inactivity threshold
        const isParticipantActive = (p: { isOnline: boolean; lastSeenAt: Date }) => {
          if (p.isOnline) return true;
          const lastSeen = new Date(p.lastSeenAt).getTime();
          return !isNaN(lastSeen) && lastSeen >= Date.now() - inactiveThresholdMs;
        };

        const anyActive = r.participants.some(isParticipantActive);
        if (!anyActive) {
          roomsToEnd.add(r.id);
          continue;
        }

        // Check if host specifically is active.
        // A host is considered active if online OR within the host grace period (CONFIG.ROOM_GRACE_PERIOD_MS)
        // This guarantees restart-safe disconnect recovery: if the server restarts while a host is disconnected,
        // pruneStaleRooms will not terminate the room if the host is still within the grace period.
        const host = r.participants.find((p) => p.isHost || p.sessionId === r.hostSessionId);
        const hostGraceMs = CONFIG.ROOM_GRACE_PERIOD_MS || 120000;
        const isHostWithinGrace = (p: { isOnline: boolean; lastSeenAt: Date }) => {
          if (p.isOnline) return true;
          const lastSeen = new Date(p.lastSeenAt).getTime();
          return !isNaN(lastSeen) && lastSeen >= Date.now() - hostGraceMs;
        };

        const isHostActive = host ? isHostWithinGrace(host) : anyActive;
        if (!isHostActive) {
          roomsToEnd.add(r.id);
        }
      }

      let count = 0;
      for (const roomId of roomsToEnd) {
        try {
          await this.endRoom(roomId);
          count++;
          logger.info(`[PruneStaleRooms] Reaped stale room ${roomId}`);
        } catch (e: any) {
          logger.warn(`[PruneStaleRooms] Error reaping room ${roomId}: ${e.message}`);
        }
      }

      // Clean up orphaned upload directories from closed/ended/deleted rooms (> 10 mins old)
      await this.cleanupOrphanedUploads(inactiveThresholdMs).catch(() => {});

      return count;
    } catch (err: any) {
      logger.warn(`[PruneStaleRooms] Failed to prune stale rooms: ${err.message}`);
      return 0;
    }
  }

  /**
   * Scans the upload storage directory and removes orphaned directories belonging
   * to rooms that no longer exist or have ended and been inactive for > 10 minutes.
   */
  async cleanupOrphanedUploads(maxAgeMs: number = 10 * 60 * 1000): Promise<void> {
    try {
      const storagePath = CONFIG.MEDIA_STORAGE_PATH;
      if (!fs.existsSync(storagePath)) return;

      const activeRooms = await prisma.room.findMany({
        where: { status: 'active' },
        select: { id: true },
      });
      const activeRoomIds = new Set(activeRooms.map((r) => r.id));

      const entries = await fs.promises.readdir(storagePath, { withFileTypes: true });
      const cutoffTime = Date.now() - maxAgeMs;

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const dirName = entry.name;
        // Never remove demo assets or the active temp staging directory
        if (dirName === 'demo' || dirName === 'temp' || dirName.startsWith('.')) continue;

        // If it belongs to a currently active room, do not remove
        if (activeRoomIds.has(dirName)) continue;

        const dirPath = path.join(storagePath, dirName);
        try {
          const stats = await fs.promises.stat(dirPath);
          if (stats.mtimeMs < cutoffTime) {
            await fs.promises.rm(dirPath, { recursive: true, force: true });
            logger.info(`[CleanupOrphanedUploads] Removed stale directory ${dirName}`);
          }
        } catch {
          // Skip if file disappeared or stat failed
        }
      }
    } catch (err: any) {
      logger.warn(`[CleanupOrphanedUploads] Error cleaning orphaned uploads: ${err.message}`);
    }
  }

  /**
   * Creates a new watch room.
   */
  async createRoom(input: CreateRoomInput, hostSessionId?: string): Promise<{ room: RoomInfo; hostSessionId: string; hostParticipantId: string }> {
    // Automatically prune any stale/orphaned rooms before checking capacity
    await this.pruneStaleRooms().catch(() => {});

    let activeRoomsCount = await prisma.room.count({
      where: {
        status: 'active',
        expiresAt: { gt: new Date() },
      },
    });
    if (activeRoomsCount >= CONFIG.MAX_CONCURRENT_ROOMS) {
      // Emergency prune: reap active rooms with no participants or offline participants
      const emptyOrInactive = await prisma.room.findMany({
        where: { status: 'active' },
        include: { participants: true },
      });
      for (const r of emptyOrInactive) {
        if (!r.participants || r.participants.length === 0 || !r.participants.some(p => p.isOnline)) {
          await this.endRoom(r.id).catch(() => {});
        }
      }
      activeRoomsCount = await prisma.room.count({
        where: {
          status: 'active',
          expiresAt: { gt: new Date() },
        },
      });
    }

    if (activeRoomsCount >= CONFIG.MAX_CONCURRENT_ROOMS) {
      const err = new Error(`Server capacity reached: maximum concurrent rooms (${CONFIG.MAX_CONCURRENT_ROOMS}) active. Please try again later or join an existing room.`);
      (err as any).statusCode = 429;
      throw err;
    }

    const sessionId = hostSessionId || generateSessionId();

    let room: any = null;
    let roomCode = '';
    for (let attempt = 0; attempt < 5; attempt++) {
      roomCode = generateRoomCode();
      try {
        room = await prisma.room.create({
          data: {
            roomCode,
            name: (input.roomName && input.roomName !== 'Watch Room') ? input.roomName : `${input.displayName}'s Room`,
            hostParticipantId: '', // updated right after participant creation
            hostSessionId: sessionId,
            allowGuestControl: input.allowGuestControl ?? true,
            expiresAt: new Date(Date.now() + CONFIG.ROOM_EXPIRATION_HOURS * 3600 * 1000),
          },
        });
        break;
      } catch (err: any) {
        if (err.code === 'P2002' && attempt < 4) {
          continue;
        }
        throw err;
      }
    }

    const hostParticipant = await prisma.participant.create({
      data: {
        roomId: room.id,
        displayName: input.displayName,
        sessionId,
        isHost: true,
        isOnline: true,
      },
    });

    await prisma.room.update({
      where: { id: room.id },
      data: { hostParticipantId: hostParticipant.id },
    });

    // Initialize sync state
    syncEngine.getOrCreateState(room.id);

    const roomInfo = await this.getRoomInfo(room.id);
    if (!roomInfo) throw new Error('Failed to retrieve created room');

    logger.info('ROOM CREATED', {
      roomId: room.id,
      roomCode: room.roomCode,
      hostId: hostParticipant.id,
      participantId: hostParticipant.id,
    });

    return {
      room: roomInfo,
      hostSessionId: sessionId,
      hostParticipantId: hostParticipant.id,
    };
  }

  /**
   * Creates an instant Demo Room with pre-populated sample video for testing.
   */
  async createDemoRoom(displayName: string = 'Host'): Promise<{ room: RoomInfo; hostSessionId: string; hostParticipantId: string }> {
    const result = await this.createRoom({
      displayName,
      roomName: '🎬 Demo Watch Room',
      allowGuestControl: true,
    });

    // Create or attach demo media
    const demoMedia = mediaStorage.ensureDemoMedia();
    await this.attachMedia(result.room.id, {
      title: 'Big Buck Bunny (Sample HD)',
      filename: demoMedia.filename,
      mimeType: demoMedia.mimeType,
      size: demoMedia.size,
      storageKey: demoMedia.storageKey,
      duration: DEMO_MEDIA_DURATION_SECONDS,
    });

    const updatedRoom = await this.getRoomInfo(result.room.id);
    return {
      room: updatedRoom!,
      hostSessionId: result.hostSessionId,
      hostParticipantId: result.hostParticipantId,
    };
  }

  /**
   * Attaches or updates media for a room.
   */
  async attachMedia(roomId: string, mediaData: {
    title: string;
    filename: string;
    mimeType: string;
    size: number | bigint | string;
    storageKey: string;
    duration?: number;
  }) {
    // Clean old storage files for existing media record if any
    const existingMedia = await prisma.media.findMany({ where: { roomId } });
    for (const m of existingMedia) {
      if (m.storageKey && !m.storageKey.startsWith('pending_') && m.storageKey !== mediaData.storageKey) {
        await mediaStorage.deleteFile(m.storageKey).catch(() => {});
      }
      if (m.originalStorageKey && m.originalStorageKey !== mediaData.storageKey) {
        await mediaStorage.deleteFile(m.originalStorageKey).catch(() => {});
      }
      if (m.playbackStorageKey && m.playbackStorageKey !== mediaData.storageKey) {
        await mediaStorage.deleteFile(m.playbackStorageKey).catch(() => {});
      }
    }
    await prisma.media.deleteMany({ where: { roomId } });

    const bigSize = typeof mediaData.size === 'bigint'
      ? mediaData.size
      : BigInt(mediaData.size);

    return await prisma.media.create({
      data: {
        roomId,
        title: mediaData.title,
        filename: mediaData.filename,
        mimeType: mediaData.mimeType,
        size: bigSize,
        duration: mediaData.duration,
        storageKey: mediaData.storageKey,
      },
    });
  }

  /**
   * Updates media display title.
   */
  async updateMediaTitle(roomId: string, title: string) {
    const media = await prisma.media.findUnique({ where: { roomId } });
    if (media) {
      await prisma.media.update({
        where: { roomId },
        data: { title },
      });
    }
  }

  /**
   * Updates room settings.
   */
  async updateRoomSettings(roomId: string, settings: { allowGuestControl?: boolean }) {
    return await prisma.room.update({
      where: { id: roomId },
      data: {
        ...(settings.allowGuestControl !== undefined ? { allowGuestControl: settings.allowGuestControl } : {}),
      },
    });
  }

  /**
   * Finds room by ID or Room Code.
   */
  async getRoomByCode(roomCode: string) {
    return await prisma.room.findUnique({
      where: { roomCode: roomCode.trim().toUpperCase() },
      include: {
        media: true,
        participants: true,
      },
    });
  }

  async getRoomById(roomId: string) {
    return await prisma.room.findUnique({
      where: { id: roomId },
      include: {
        media: true,
        participants: true,
      },
    });
  }

  /**
   * Formats room record to RoomInfo.
   */
  async getRoomInfo(roomId: string): Promise<RoomInfo | null> {
    const room = await prisma.room.findUnique({
      where: { id: roomId },
      include: { media: true },
    });

    if (!room) return null;

    return {
      id: room.id,
      roomCode: room.roomCode,
      name: room.name,
      hostParticipantId: room.hostParticipantId,
      settings: {
        allowGuestControl: room.allowGuestControl,
        maxParticipants: room.maxParticipants,
      },
      status: room.status as 'active' | 'ended' | 'expired',
      createdAt: room.createdAt.toISOString(),
      updatedAt: room.updatedAt.toISOString(),
      expiresAt: room.expiresAt?.toISOString(),
      media: room.media
        ? {
            id: room.media.id,
            roomId: room.media.roomId,
            title: room.media.title,
            filename: room.media.filename,
            mimeType: room.media.mimeType,
            size: room.media.size.toString(),
            duration: room.media.duration || undefined,
            url: (room.media.status === 'ready' || room.media.playbackStorageKey)
              ? mediaStorage.getUrl(room.media.playbackStorageKey || room.media.storageKey)
              : '',
            status: (room.media.status as any) || 'ready',
            transcodeProgress: room.media.transcodeProgress,
            transcodeError: room.media.transcodeError || undefined,
            videoCodec: room.media.videoCodec || undefined,
            audioCodec: room.media.audioCodec || undefined,
            width: room.media.width || undefined,
            height: room.media.height || undefined,
            trackManifest: room.media.trackManifest
              ? (() => {
                  try {
                    return JSON.parse(room.media.trackManifest!);
                  } catch {
                    return undefined;
                  }
                })()
              : undefined,
            hlsMasterUrl: (room.media.playbackStorageKey && room.media.playbackStorageKey.endsWith('.m3u8'))
              ? mediaStorage.getUrl(room.media.playbackStorageKey)
              : undefined,
            mp4FallbackUrl: (room.media.originalStorageKey && !room.media.originalStorageKey.endsWith('.m3u8'))
              ? mediaStorage.getUrl(room.media.originalStorageKey)
              : undefined,
            isHls: !!(room.media.playbackStorageKey && room.media.playbackStorageKey.endsWith('.m3u8')),
            createdAt: room.media.createdAt.toISOString(),
          }
        : null,
    };
  }

  /**
   * Handles user join or rejoin (reconnect).
   */
  async joinRoom(input: JoinRoomInput): Promise<{
    room: RoomInfo;
    participant: ParticipantInfo;
    sessionId: string;
    isNew: boolean;
  }> {
    const room = await this.getRoomByCode(input.roomCode);

    if (!room) {
      throw new Error('Room not found. Please verify the room code.');
    }
    if (room.status === 'ended') {
      throw new Error('This watch room has ended.');
    }
    if (room.status === 'expired' || (room.expiresAt && room.expiresAt < new Date())) {
      throw new Error('This watch room has expired.');
    }

    const sessionId = input.sessionId || generateSessionId();
    if (this.kickedSessions.get(room.id)?.has(sessionId)) {
      throw new Error('You have been removed from this room by the host.');
    }

    // Check if participant already exists with this sessionId in this room
    let participant = await prisma.participant.findUnique({
      where: {
        roomId_sessionId: {
          roomId: room.id,
          sessionId,
        },
      },
    });

    let isNew = false;

    if (participant) {
      // Re-connecting existing participant
      const isHost = room.hostSessionId === sessionId || participant.isHost;
      participant = await prisma.participant.update({
        where: { id: participant.id },
        data: {
          isOnline: true,
          isHost,
          lastSeenAt: new Date(),
          displayName: input.displayName || participant.displayName,
        },
      });
    } else {
      isNew = true;
      // Check capacity
      const activeCount = await prisma.participant.count({
        where: { roomId: room.id, isOnline: true },
      });
      if (activeCount >= room.maxParticipants) {
        throw new Error('Room is currently full.');
      }

      const isHost = room.hostSessionId === sessionId;

      participant = await prisma.participant.create({
        data: {
          roomId: room.id,
          displayName: input.displayName,
          sessionId,
          isHost,
          isOnline: true,
        },
      });
    }

    const roomInfo = await this.getRoomInfo(room.id);

    return {
      room: roomInfo!,
      participant: {
        id: participant.id,
        displayName: participant.displayName,
        isHost: participant.isHost,
        joinedAt: participant.joinedAt.toISOString(),
        lastSeenAt: participant.lastSeenAt.toISOString(),
        isOnline: participant.isOnline,
      },
      sessionId,
      isNew,
    };
  }

  /**
   * Retrieves active participants list for a room, filtered to online users and deduped by sessionId.
   */
  async getParticipants(roomId: string): Promise<ParticipantInfo[]> {
    const participants = await prisma.participant.findMany({
      where: { roomId, isOnline: true },
      orderBy: [{ isHost: 'desc' }, { joinedAt: 'asc' }],
    });

    const deduped = new Map<string, ParticipantInfo>();
    for (const p of participants) {
      if (!deduped.has(p.sessionId)) {
        deduped.set(p.sessionId, {
          id: p.id,
          displayName: p.displayName,
          isHost: p.isHost,
          joinedAt: p.joinedAt.toISOString(),
          lastSeenAt: p.lastSeenAt.toISOString(),
          isOnline: p.isOnline,
        });
      }
    }

    return Array.from(deduped.values());
  }

  /**
   * Marks a participant as offline.
   */
  async setParticipantOnline(roomId: string, sessionId: string, isOnline: boolean) {
    try {
      await prisma.participant.updateMany({
        where: { roomId, sessionId },
        data: {
          isOnline,
          lastSeenAt: new Date(),
        },
      });
    } catch (err) {
      logger.error('participant_status_update_failed', { roomId, message: (err as Error)?.message });
    }
  }

  /**
   * Removes/kicks a participant from the room.
   */
  async kickParticipant(roomId: string, participantId: string): Promise<boolean> {
    const target = await prisma.participant.findFirst({ where: { roomId, id: participantId, isHost: false } });
    if (!target) return false;
    // Remember the session so the same browser cannot simply rejoin this room.
    let banned = this.kickedSessions.get(roomId);
    if (!banned) this.kickedSessions.set(roomId, (banned = new Set()));
    banned.add(target.sessionId);
    await prisma.participant.deleteMany({ where: { roomId, id: participantId, isHost: false } });
    return true;
  }

  /**
   * Checks if a session has playback control permissions.
   */
  async canControlPlayback(roomId: string, sessionId: string): Promise<boolean> {
    const room = await prisma.room.findUnique({
      where: { id: roomId },
    });
    if (!room) return false;
    if (room.hostSessionId === sessionId) return true;
    return room.allowGuestControl;
  }

  /**
   * Checks if session belongs to the host.
   */
  async isHost(roomId: string, sessionId: string): Promise<boolean> {
    const room = await prisma.room.findUnique({
      where: { id: roomId },
    });
    return !!room && room.hostSessionId === sessionId;
  }

  /**
   * Automatically cleans up all media files and database records associated with a room.
   * Strictly scoped to the specified roomId. Idempotent and safe against missing files.
   */
  async cleanupRoomMedia(roomId: string): Promise<void> {
    logger.info(`[MediaCleanup] Starting cleanup for room ${roomId}`);

    try {
      await mediaJobQueue.cancelJobsForRoom(roomId);

      const mediaList = await prisma.media.findMany({
        where: { roomId },
      });

      const storageKeys = new Set<string>();
      // Demo media is shared between rooms and must survive cleanup.
      for (const media of mediaList) {
        if (media.storageKey && !media.storageKey.startsWith('pending_') && !media.storageKey.startsWith('demo')) {
          storageKeys.add(media.storageKey);
        }
        if (media.originalStorageKey && !media.originalStorageKey.startsWith('pending_') && !media.originalStorageKey.startsWith('demo')) {
          storageKeys.add(media.originalStorageKey);
        }
        if (media.playbackStorageKey && !media.playbackStorageKey.startsWith('pending_') && !media.playbackStorageKey.startsWith('demo')) {
          storageKeys.add(media.playbackStorageKey);
        }
      }

      for (const key of storageKeys) {
        if (key.startsWith('demo')) continue;
        try {
          await mediaStorage.deleteFile(key);
          logger.info(`[MediaCleanup] Deleted storage key ${key}`);
        } catch (err: any) {
          logger.error(`[MediaCleanup] Error deleting storage key ${key}: ${err.message}`);
        }
      }

      const safeRoomId = roomId.replace(/[^a-zA-Z0-9_-]/g, '_');
      // Shared directories hold other rooms' in-flight uploads and demo assets.
      const roomDirPath = RESERVED_MEDIA_DIRS.has(safeRoomId) ? null : mediaStorage.getLocalPath(safeRoomId);
      if (roomDirPath && fs.existsSync(roomDirPath)) {
        try {
          await fs.promises.rm(roomDirPath, { recursive: true, force: true }).catch(() => {});
          logger.info(`[MediaCleanup] Cleaned room directory ${safeRoomId}`);
        } catch (err: any) {
          logger.error(`[MediaCleanup] Error removing room directory ${safeRoomId}: ${err.message}`);
        }
      }

      if (mediaList.length > 0) {
        await prisma.media.deleteMany({
          where: { roomId },
        });
        logger.info(`[MediaCleanup] Deleted ${mediaList.length} media DB records for room ${roomId}`);
      }

      logger.info(`[MediaCleanup] Cleanup completed for room ${roomId}`);
    } catch (err: any) {
      logger.error(`[MediaCleanup] Failed to clean up media for room ${roomId}: ${err.message}`);
    }
  }

  /**
   * Ends a room and automatically cleans up all associated media files and jobs.
   * Atomically transitions the room to 'terminating' / 'ended', cancels any queued jobs,
   * awaits actual child process exit, cleans up media files safely, and completes the termination.
   * Deduplicates concurrent endRoom calls for the same roomId using an in-memory promise lock.
   */
  async endRoom(roomId: string): Promise<void> {
    const existingTermination = this.activeTerminationLocks.get(roomId);
    if (existingTermination) {
      return existingTermination;
    }

    const terminationPromise = this.withMediaLock(roomId, async () => {
      // 1. Immediately flag job queue so concurrent enqueue requests are rejected
      await mediaJobQueue.cancelJobsForRoom(roomId);

      // 2. Mark status in DB as ended (idempotent; catch if already deleted)
      await prisma.room.update({
        where: { id: roomId },
        data: { status: 'ended' },
      }).catch(() => {});

      syncEngine.removeRoom(roomId);
      this.kickedSessions.delete(roomId);
      await this.cleanupRoomMedia(roomId);
    });

    this.activeTerminationLocks.set(roomId, terminationPromise);

    try {
      await terminationPromise;
    } finally {
      this.activeTerminationLocks.delete(roomId);
    }
  }

  async isRoomActive(roomId: string): Promise<boolean> {
    const room = await prisma.room.findUnique({
      where: { id: roomId },
      select: { status: true },
    });
    return !!room && room.status === 'active';
  }

  /**
   * Saves and retrieves chat messages.
   */
  async saveChatMessage(roomId: string, participantId: string, displayName: string, message: string, isSystem: boolean = false): Promise<ChatMessage> {
    const chat = await prisma.chatMessage.create({
      data: {
        roomId,
        participantId,
        displayName,
        message,
        isSystem,
      },
    });

    return {
      id: chat.id,
      roomId: chat.roomId,
      participantId: chat.participantId,
      displayName: chat.displayName,
      message: chat.message,
      createdAt: chat.createdAt.toISOString(),
      isSystem: chat.isSystem,
    };
  }

  async getRecentChat(roomId: string, limit: number = 50): Promise<ChatMessage[]> {
    const messages = await prisma.chatMessage.findMany({
      where: { roomId },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });

    return messages.map((m) => ({
      id: m.id,
      roomId: m.roomId,
      participantId: m.participantId,
      displayName: m.displayName,
      message: m.message,
      createdAt: m.createdAt.toISOString(),
      isSystem: m.isSystem,
    }));
  }

  /**
   * Generates full room state snapshot for clients.
   */
  async getRoomSnapshot(roomId: string, sessionId: string): Promise<RoomStateSnapshot | null> {
    const room = await this.getRoomInfo(roomId);
    if (!room) return null;

    const me = await prisma.participant.findUnique({
      where: { roomId_sessionId: { roomId, sessionId } },
      select: { id: true },
    });
    const participants = await this.getParticipants(roomId);
    if (me) {
      const ownParticipant = participants.find((p) => p.id === me.id);
      if (ownParticipant) ownParticipant.sessionId = sessionId;
    }
    const now = Date.now();
    const { playback } = syncEngine.getSnapshot(roomId, now);

    return {
      room,
      participants,
      playback,
      serverTimestamp: now,
      myParticipantId: me?.id || '',
      isHost: await this.isHost(roomId, sessionId),
    };
  }
}

export const roomManager = new RoomManager();
