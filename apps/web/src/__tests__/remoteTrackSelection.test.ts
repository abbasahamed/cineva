import { describe, it, expect } from 'vitest';
import { setPreferredTrack } from '../features/video/videoCallManager.js';

const track = (kind: string, muted: boolean, id: string) => ({ kind, muted, readyState: 'live', id }) as unknown as MediaStreamTrack;
const stream = () => {
  const tracks: MediaStreamTrack[] = [];
  return {
    getTracks: () => [...tracks],
    addTrack: (t: MediaStreamTrack) => tracks.push(t),
    removeTrack: (t: MediaStreamTrack) => tracks.splice(tracks.indexOf(t), 1),
  } as unknown as MediaStream;
};

describe('setPreferredTrack', () => {
  it('keeps a single track per kind, replacing a silent stale track', () => {
    const s = stream();
    const audio = track('audio', true, 'a1');
    setPreferredTrack(s, audio);
    setPreferredTrack(s, track('video', true, 'v-stale'));
    const fresh = track('video', true, 'v-new');
    setPreferredTrack(s, fresh);
    expect(s.getTracks().map((t) => t.id)).toEqual(['a1', 'v-new']);
  });

  it('never replaces a track that is carrying media with a silent one', () => {
    const s = stream();
    const live = track('video', false, 'v-live');
    setPreferredTrack(s, live);
    setPreferredTrack(s, track('video', true, 'v-extra'));
    expect(s.getTracks().map((t) => t.id)).toEqual(['v-live']);
  });

  it('switches to a track once media starts flowing on it', () => {
    const s = stream();
    setPreferredTrack(s, track('video', false, 'v-old'));
    const next = track('video', false, 'v-unmuted');
    setPreferredTrack(s, next);
    expect(s.getTracks().map((t) => t.id)).toEqual(['v-unmuted']);
  });
});
