import os from 'os';
import { CONFIG } from '../config.js';

export interface NetworkDiagnostic {
  lanUrl: string | null;
  lanIp: string | null;
  lanReachable: boolean;
  macFirewallWarning: boolean;
  networkInterfacesCount: number;
}

export function isPrivateLanIPv4(ip: string): boolean {
  if (!ip) return false;
  if (ip.startsWith('192.168.')) return true;
  if (ip.startsWith('10.')) return true;
  const match = ip.match(/^172\.(1[6-9]|2[0-9]|3[0-1])\./);
  return Boolean(match);
}

/**
 * Discovers host network interfaces safely for LAN connectivity.
 * Works uniformly across macOS, Windows, and Linux.
 */
export async function getNetworkDiagnostics(port: number = CONFIG.PORT || 4000): Promise<NetworkDiagnostic> {
  let lanIp: string | null = null;
  let count = 0;

  try {
    const ifaces = os.networkInterfaces();
    for (const name of Object.keys(ifaces)) {
      for (const net of ifaces[name] || []) {
        if (net.family === 'IPv4' && !net.internal) {
          count++;
          // Private LAN IPv4 check (192.168.x.x, 10.x.x.x, 172.16-31.x.x)
          if (!lanIp && isPrivateLanIPv4(net.address)) {
            lanIp = net.address;
          }
        }
      }
    }
  } catch {}

  const lanUrl = lanIp ? `http://${lanIp}:${port}` : null;

  return {
    lanUrl,
    lanIp,
    lanReachable: Boolean(lanIp),
    macFirewallWarning: process.platform === 'darwin',
    networkInterfacesCount: count,
  };
}
