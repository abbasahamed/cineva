// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useSyncWatch } from "../hooks/useSyncWatch";
import { socketService } from "../services/socket";
import { PlaybackState } from "@cineva/shared";

describe("Latest-Seek-Wins Synchronization Behavior", () => {
  let mockVideo: any;

  beforeEach(() => {
    vi.clearAllMocks();

    mockVideo = {
      currentTime: 0,
      duration: 3600,
      paused: true,
      playbackRate: 1,
      readyState: 4,
      play: vi.fn().mockResolvedValue(undefined),
      pause: vi.fn().mockImplementation(() => {
        mockVideo.paused = true;
      }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
  });

  it("1 & 2 & 3 & 4 & 5. Rapid consecutive host seeks (10:00 -> 15:00): Participant finishes at 15:00 and stale async callbacks cannot revert", () => {
    const { result } = renderHook(() =>
      useSyncWatch({
        roomCode: "TEST99",
        displayName: "GuestUser",
        sessionId: "guest_session_1",
      })
    );

    result.current.videoRef.current = mockVideo;

    const now = Date.now();
    vi.spyOn(socketService, "getEstimatedServerTime").mockReturnValue(now);

    // Host seeks to 10:00 (600s), version 10
    const seek1State: PlaybackState = {
      position: 600,
      isPlaying: false,
      playbackRate: 1,
      lastUpdatedAt: now,
      version: 10,
    };

    // Host immediately seeks to 15:00 (900s), version 11
    const seek2State: PlaybackState = {
      position: 900,
      isPlaying: false,
      playbackRate: 1,
      lastUpdatedAt: now + 50,
      version: 11,
    };

    act(() => {
      result.current.applyPlaybackToVideo(seek1State);
    });
    expect(mockVideo.currentTime).toBe(600);

    act(() => {
      result.current.applyPlaybackToVideo(seek2State);
    });
    expect(mockVideo.currentTime).toBe(900);

    // Now simulate an older delayed callback or out-of-order network payload arriving with version 10
    act(() => {
      result.current.applyPlaybackToVideo(seek1State);
    });

    // Participant must remain firmly at 900s (15:00), ignoring the stale seek
    expect(mockVideo.currentTime).toBe(900);
  });

  it("A participant who is paused remains paused after host seek", () => {
    const { result } = renderHook(() =>
      useSyncWatch({
        roomCode: "TEST99",
        displayName: "GuestUser",
        sessionId: "guest_session_1",
      })
    );

    result.current.videoRef.current = mockVideo;
    mockVideo.paused = true;

    const now = Date.now();
    vi.spyOn(socketService, "getEstimatedServerTime").mockReturnValue(now);

    const seekPausedState: PlaybackState = {
      position: 450,
      isPlaying: false,
      playbackRate: 1,
      lastUpdatedAt: now,
      version: 5,
    };

    act(() => {
      result.current.applyPlaybackToVideo(seekPausedState);
    });

    expect(mockVideo.currentTime).toBe(450);
    expect(mockVideo.pause).toHaveBeenCalled();
    expect(mockVideo.play).not.toHaveBeenCalled();
  });

  it("A participant who is playing resumes at the latest host target", () => {
    const { result } = renderHook(() =>
      useSyncWatch({
        roomCode: "TEST99",
        displayName: "GuestUser",
        sessionId: "guest_session_1",
      })
    );

    result.current.videoRef.current = mockVideo;
    mockVideo.paused = false;

    const now = Date.now();
    vi.spyOn(socketService, "getEstimatedServerTime").mockReturnValue(now);

    const seekPlayingState: PlaybackState = {
      position: 720,
      isPlaying: true,
      playbackRate: 1,
      lastUpdatedAt: now,
      version: 6,
    };

    act(() => {
      result.current.applyPlaybackToVideo(seekPlayingState);
    });

    expect(mockVideo.currentTime).toBe(720);
    expect(mockVideo.play).toHaveBeenCalled();
  });
});
