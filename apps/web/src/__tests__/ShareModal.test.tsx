// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ShareModal } from '../components/ShareModal.js';
import { getNetworkSystemInfo, getPublicUrl } from '../services/api.js';

vi.mock('../components/Toast.js', () => ({
  useToast: () => ({ showToast: vi.fn() }),
}));

vi.mock('../services/api.js', () => ({
  getNetworkSystemInfo: vi.fn(),
  getPublicUrl: vi.fn(),
}));

describe('ShareModal authoritative invite URL', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('displays and copies the current URL through the shared invite utility', async () => {
    vi.mocked(getNetworkSystemInfo).mockResolvedValue({
      publicUrl: 'https://old.trycloudflare.com',
      tunnelStatus: 'connected',
      lanUrl: null,
      tunnelError: null,
      tunnelActive: true,
    });
    vi.mocked(getPublicUrl)
      .mockResolvedValueOnce('https://old.trycloudflare.com')
      .mockResolvedValueOnce('https://current.trycloudflare.com');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

    render(<ShareModal isOpen roomCode="ROOM42" roomName="Movie" onClose={vi.fn()} />);
    const link = await screen.findByDisplayValue('https://old.trycloudflare.com/room/ROOM42');
    expect(link).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Copy Link/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('https://current.trycloudflare.com/room/ROOM42'));
  });

  it('opens WhatsApp for the freshly resolved URL from a click-activated popup', async () => {
    vi.mocked(getNetworkSystemInfo).mockResolvedValue({
      publicUrl: 'https://old.trycloudflare.com',
      tunnelStatus: 'connected',
      lanUrl: null,
      tunnelError: null,
      tunnelActive: true,
    });
    vi.mocked(getPublicUrl)
      .mockResolvedValueOnce('https://old.trycloudflare.com')
      .mockResolvedValueOnce('https://current.trycloudflare.com');
    const popup = { opener: window, location: { href: 'about:blank' }, close: vi.fn() } as any;
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(popup);

    render(<ShareModal isOpen roomCode="ROOM42" roomName="Movie" onClose={vi.fn()} />);
    await screen.findByDisplayValue('https://old.trycloudflare.com/room/ROOM42');
    fireEvent.click(screen.getByRole('button', { name: 'WhatsApp' }));

    await waitFor(() => expect(popup.location.href).toContain('wa.me'));
    expect(openSpy).toHaveBeenCalledWith('about:blank', '_blank');
    expect(decodeURIComponent(popup.location.href)).toContain('https://current.trycloudflare.com/room/ROOM42');
  });
});
