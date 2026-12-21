import {existsSync} from 'node:fs';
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
/** Only Tailscale's own ranges: Wraith relies on Tailscale to prove which device answers there. */
export function tailscaleAddress(value) {
  const host = typeof value === 'string' ? value.trim().toLowerCase() : '';
  const family = isIP(host);
  if (!family || host.includes('%') || !TAILSCALE_ADDRESSES.check(host, `ipv${family}`)) throw new Error('Enter the iPhone\'s Tailscale address, for example 100.64.0.2. You can copy it from the Tailscale app.');
  return host;
}
