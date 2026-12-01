// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { copyFromPromise } from '../utils/inviteUtils.js';

describe('copyFromPromise', () => {
  afterEach(() => { delete (globalThis as any).ClipboardItem; vi.restoreAllMocks(); });

  it('starts a promised ClipboardItem write when supported (keeps the click gesture)', async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    (globalThis as any).ClipboardItem = class { constructor(public items: Record<string, Promise<Blob>>) {} };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write, writeText: vi.fn() } });
    const ok = await copyFromPromise(Promise.resolve('https://x.example/room/ABC123'));
    expect(ok).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    const blob: Blob = await write.mock.calls[0][0][0].items['text/plain'];
    expect(await blob.text()).toBe('https://x.example/room/ABC123');
  });

  it('falls back to writeText once the text resolves, and surfaces failures', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    expect(await copyFromPromise(Promise.resolve('hello'))).toBe(true);
    expect(writeText).toHaveBeenCalledWith('hello');
    await expect(copyFromPromise(Promise.reject(new Error('no link yet')))).rejects.toThrow('no link yet');
  });
});
