import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "events";
import { transcodingService } from "../services/media/transcodingService.js";
import { hlsPackager } from "../services/media/hlsPackager.js";
import { mediaJobQueue } from "../services/media/mediaJobQueue.js";
import { roomManager } from "../services/roomManager.js";
import { prisma } from "../db.js";
import fs from "fs";
import path from "path";
import os from "os";

// Helper to create a fake ChildProcess
function createMockProcess(pid = 12345) {
  const proc = new EventEmitter() as any;
  proc.pid = pid;
  proc.killed = false;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.kill = vi.fn().mockImplementation((signal?: string) => {
    proc.killed = true;
    proc.signalCode = signal || "SIGTERM";
    return true;
  });
  return proc;
}

describe("Process Shutdown Safety and Room Termination Concurrency", () => {
  let tempTestDir: string;

  beforeEach(() => {
    tempTestDir = path.join(os.tmpdir(), `cineva_proc_test_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`);
    fs.mkdirSync(tempTestDir, { recursive: true });
  });

  afterEach(() => {
    try {
      fs.rmSync(tempTestDir, { recursive: true, force: true });
    } catch {}
    vi.restoreAllMocks();
  });

  it("1. Transcoding cancellation waits for child process exit event before resolving", async () => {
    const jobId = `job_transcode_exit_${Date.now()}`;
    const mockProc = createMockProcess(101);

    (transcodingService as any).activeProcesses.set(jobId, mockProc);

    let exitedFired = false;
    let cancelResolved = false;

    const cancelPromise = transcodingService.cancelJob(jobId).then((res) => {
      cancelResolved = true;
      return res;
    });

    expect(mockProc.kill).toHaveBeenCalledWith("SIGKILL");
    expect(cancelResolved).toBe(false);

    // Simulate process terminating 50ms later
    await new Promise((r) => setTimeout(r, 50));
    expect(cancelResolved).toBe(false);

    mockProc.exitCode = 0;
    mockProc.emit("exit", 0, null);
    exitedFired = true;

    const result = await cancelPromise;
    expect(result).toBe(true);
    expect(cancelResolved).toBe(true);
    expect(exitedFired).toBe(true);
  });

  it("2. Already-exited child processes do not cause indefinite waits", async () => {
    const jobId = `job_already_dead_${Date.now()}`;
    const mockProc = createMockProcess(102);
    mockProc.exitCode = 137; // Already dead

    (transcodingService as any).activeProcesses.set(jobId, mockProc);

    const start = Date.now();
    const result = await transcodingService.cancelJob(jobId);
    const duration = Date.now() - start;

    expect(result).toBe(true);
    expect(duration).toBeLessThan(300); // Resolves immediately without timeout
  });

  it("3. Multiple child processes for an HLS job are all awaited", async () => {
    const jobId = `job_hls_multi_${Date.now()}`;
    const mockProc1 = createMockProcess(201);
    const mockProc2 = createMockProcess(202);

    (hlsPackager as any).activeProcesses.set(jobId, mockProc1);
    (hlsPackager as any).activeProcesses.set(`${jobId}_720p`, mockProc2);

    let resolved = false;
    const cancelPromise = hlsPackager.cancelJob(jobId).then((res) => {
      resolved = true;
      return res;
    });

    expect(mockProc1.kill).toHaveBeenCalledWith("SIGKILL");
    expect(mockProc2.kill).toHaveBeenCalledWith("SIGKILL");
    expect(resolved).toBe(false);

    // Exit first process
    mockProc1.exitCode = 0;
    mockProc1.emit("exit", 0, null);
    await new Promise((r) => setTimeout(r, 20));
    expect(resolved).toBe(false);

    // Exit second process
    mockProc2.exitCode = 0;
    mockProc2.emit("exit", 0, null);

    const result = await cancelPromise;
    expect(result).toBe(true);
    expect(resolved).toBe(true);
  });

  it("4. Bounded fallback timeout reports unconfirmed termination", async () => {
    const jobId = `job_stuck_${Date.now()}`;
    const mockProc = createMockProcess(301);

    (transcodingService as any).activeProcesses.set(jobId, mockProc);

    // Spying or passing timeout; default is 2000ms. We can verify it resolves after 2000ms fallback.
    const start = Date.now();
    const result = await transcodingService.cancelJob(jobId);
    const duration = Date.now() - start;

    expect(result).toBe(false);
    expect(duration).toBeGreaterThanOrEqual(1900);
    expect(duration).toBeLessThan(3000);
  }, 10000);

  it("5. Filesystem cleanup begins only after all tracked child processes have exited", async () => {
    const roomId = `room_seq_${Date.now()}`;
    const jobId = `job_seq_${Date.now()}`;
    const mockProc = createMockProcess(401);

    const roomCleanupSpy = vi.spyOn(roomManager, "cleanupRoomMedia");

    (mediaJobQueue as any).activeJobMap.set(roomId, { id: jobId, roomId });
    (transcodingService as any).activeProcesses.set(jobId, mockProc);

    let cleanupCalledBeforeExit = false;

    // Monitor when cleanupRoomMedia runs
    roomCleanupSpy.mockImplementationOnce(async (id: string) => {
      if (mockProc.exitCode === null) {
        cleanupCalledBeforeExit = true;
      }
    });

    const endRoomPromise = roomManager.endRoom(roomId);

    await new Promise((r) => setTimeout(r, 50));
    expect(roomCleanupSpy).not.toHaveBeenCalled();

    // Trigger process exit
    mockProc.exitCode = 0;
    mockProc.emit("exit", 0, null);

    await endRoomPromise;

    expect(roomCleanupSpy).toHaveBeenCalledWith(roomId);
    expect(cleanupCalledBeforeExit).toBe(false);
  });

  it("6. Two simultaneous endRoom() calls share one cleanup operation and in-memory lock", async () => {
    const roomId = `room_concurrent_${Date.now()}`;
    const cancelJobsSpy = vi.spyOn(mediaJobQueue, "cancelJobsForRoom");

    let cleanupExecutions = 0;
    const cleanupSpy = vi.spyOn(roomManager, "cleanupRoomMedia").mockImplementation(async () => {
      cleanupExecutions++;
      await new Promise((r) => setTimeout(r, 80));
    });

    // Invoke endRoom twice simultaneously
    const [res1, res2] = await Promise.all([
      roomManager.endRoom(roomId),
      roomManager.endRoom(roomId),
    ]);

    expect(cleanupExecutions).toBe(1);
    expect(cleanupSpy).toHaveBeenCalledTimes(1);
    expect(cancelJobsSpy).toHaveBeenCalledTimes(1);

    // In-memory lock is released after completion
    expect((roomManager as any).activeTerminationLocks.has(roomId)).toBe(false);
  });

  it("7. A failed cleanup does not permanently lock the room in-memory", async () => {
    const roomId = `room_fail_lock_${Date.now()}`;

    vi.spyOn(roomManager, "cleanupRoomMedia").mockRejectedValueOnce(new Error("Disk failure"));

    await expect(roomManager.endRoom(roomId)).rejects.toThrow("Disk failure");

    // Verify lock is released even on throw
    expect((roomManager as any).activeTerminationLocks.has(roomId)).toBe(false);
  });

  it("8. New uploads cannot enter a terminating room during or after cancellation", async () => {
    const roomId = `room_reject_upload_${Date.now()}`;
    const dummyUploadPath = path.join(tempTestDir, "test_upload.mp4");
    fs.writeFileSync(dummyUploadPath, "video data");

    // Flag cancellation
    await mediaJobQueue.cancelJobsForRoom(roomId);

    await expect(
      mediaJobQueue.enqueueMediaProcessing(roomId, dummyUploadPath, "test_upload.mp4")
    ).rejects.toThrow("terminated or cancelled");

    // Verify upload file was deleted
    expect(fs.existsSync(dummyUploadPath)).toBe(false);
  });
});

