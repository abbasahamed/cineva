export function getVerifiedTunnelUrl(data) {
  if (!data || data.tunnelActive !== true || data.tunnelStatus !== 'connected' || typeof data.publicUrl !== 'string') {
    return null;
  }
  try {
    const parsed = new URL(data.publicUrl);
    const hostname = parsed.hostname.toLowerCase();
    const isQuickTunnel = /^[a-z0-9]+(?:-[a-z0-9]+)+\.trycloudflare\.com$/.test(hostname);
    const isPinggyTunnel = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.(?:free\.pinggy\.net|run\.pinggy-free\.link|pinggy\.link)$/.test(hostname);
    return parsed.protocol === 'https:' && parsed.origin === data.publicUrl.replace(/\/+$/, '') &&
      (isQuickTunnel || isPinggyTunnel) ? parsed.origin : null;
  } catch {
    return null;
  }
}

export function advanceTunnelReadiness(previousUrl, confirmations, data) {
  const candidate = getVerifiedTunnelUrl(data);
  if (!candidate) return { previousUrl: null, confirmations: 0, readyUrl: null };
  const nextConfirmations = candidate === previousUrl ? confirmations + 1 : 1;
  return {
    previousUrl: candidate,
    confirmations: nextConfirmations,
    readyUrl: nextConfirmations >= 2 ? candidate : null,
  };
}
