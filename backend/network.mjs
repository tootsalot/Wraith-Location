import {createSocket} from 'node:dgram';
import {existsSync, readFileSync} from 'node:fs';
import {networkInterfaces} from 'node:os';
import {run} from './process.mjs';
import { BlockList, isIP } from 'node:net';

// Only identify the active Wi-Fi interface; SSIDs and network passwords are not read.
export async function wifiStatus({platform = process.platform, runner = run, interfaces = networkInterfaces, exists = existsSync} = {}) {
  let names = [];
  const addresses = interfaces();
  if (platform === 'darwin') {
    const result = await runner('/usr/sbin/networksetup', ['-listallhardwareports'], {timeoutMs: 5000});
    if (result.code !== 0) return {wifi: false};
    names = [...result.stdout.matchAll(/Hardware Port: (?:Wi-Fi|AirPort)\r?\nDevice: ([^\r\n]+)/g)].map(m => m[1].trim());
  } else if (platform === 'win32') {
    const result = await runner('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "@(Get-NetAdapter -Physical | Where-Object { $_.Status -eq 'Up' -and $_.NdisPhysicalMedium -in 1,9 } | Select-Object -ExpandProperty Name) | ConvertTo-Json -Compress"], {timeoutMs: 5000});
    if (result.code !== 0 || !result.stdout.trim()) return {wifi: false};
    const parsed = JSON.parse(result.stdout.replace(/^\uFEFF/, ''));
    names = Array.isArray(parsed) ? parsed : [parsed];
  } else if (platform === 'linux') {
    // The kernel marks wireless interfaces in sysfs; no NetworkManager or extra tools needed.
    names = Object.keys(addresses).filter(name => /^[\w.-]+$/.test(name) && exists(`/sys/class/net/${name}/wireless`));
  }
  return {wifi: names.some(name => addresses[name]?.some(ip => !ip.internal && !/^(?:169\.254\.|fe80:|127\.|::1$)/i.test(ip.address)))};
}

const TAILSCALE_ADDRESSES = new BlockList();
TAILSCALE_ADDRESSES.addSubnet('100.64.0.0', 10, 'ipv4');
TAILSCALE_ADDRESSES.addSubnet('fd7a:115c:a1e0::', 48, 'ipv6');
export const isTailscaleAddress = host => Boolean(isIP(host)) && TAILSCALE_ADDRESSES.check(host, `ipv${isIP(host)}`);
// The address this computer would use to reach a host. Connecting a UDP socket sends nothing.
const sourceAddress = host => new Promise((resolve, reject) => {
  const probe = createSocket(host.includes(':') ? 'udp6' : 'udp4');
  probe.once('error', error => { probe.close(); reject(error); });
  probe.connect(9, host, () => { const {address} = probe.address(); probe.close(); resolve(address); });
});
/**
 * Whether this computer would reach the address through Tailscale or Nord Meshnet. Some ordinary
 * networks hand out addresses in the same range, and nothing there proves which device answers.
 * Same rule as on_private_tunnel in sidecar/ios_bridge.py: Windows names the app's adapter; macOS
 * and Linux only show that it is a tunnel, so another VPN in this range passes there.
 */
export async function onPrivateTunnel(host, {platform = process.platform, interfaces = networkInterfaces, source = sourceAddress, linkType = name => readFileSync(`/sys/class/net/${name}/type`, 'utf8').trim()} = {}) {
  try {
    const address = await source(host);
    if (!isTailscaleAddress(address)) return false;
    const name = Object.entries(interfaces()).find(([, addresses]) => addresses.some(item => item.address === address))?.[0];
    if (!name) return false;
    if (platform === 'win32') return /tailscale|nordlynx/i.test(name);
    if (platform === 'darwin') return name.startsWith('utun');
    return linkType(name) === '65534'; // ARPHRD_NONE: tun and WireGuard, never Ethernet or Wi-Fi.
  } catch { return false; }
}
/** Only the ranges Tailscale and Nord Meshnet use: Wraith relies on them to prove which device answers there. */
export function tailscaleAddress(value) {
  const host = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (host.includes('%') || !isTailscaleAddress(host)) throw new Error('Enter your phone\'s Tailscale or Meshnet address, for example 100.64.0.2. You can copy it from the Tailscale or NordVPN app.');
  return host;
}
