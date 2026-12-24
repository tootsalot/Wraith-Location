import {access} from 'node:fs/promises';
import path from 'node:path';
import {isIP} from 'node:net';
import {run} from './process.mjs';
import {coordinates} from './validation.mjs';
import {distanceBetween} from './geo.mjs';
import {onPrivateTunnel} from './network.mjs';

const PACKAGE = 'io.appium.settings';
const SERVICE = `${PACKAGE}/.LocationService`;
const TRACKER_SERVICE = `${PACKAGE}/.ForegroundService`;
const VALID_SERIAL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const COMMAND_ERROR = /(?:^|\n)\s*(?:error\b|failure\b|exception\b|security\s*exception\b|java\.[\w.]*exception\b)|permission denial|permission denied|not allowed to start|requires? permission|device (?:offline|unauthorized)|no devices\/emulators found|more than one device/i;
const ADB_PORT = 5555;
const RECONNECT_INTERVAL_MS = 15_000;
// The helper's tracker ignores moves under a metre on phones without Google Play Services.
const TRACKER_STEP_METERS = 1;
const exists = async file => { try { await access(file); return true; } catch { return false; } };

export function wifiEndpoint(value) {
  if (typeof value !== 'string') throw new Error('Enter the phone’s IP address and port, such as 192.168.1.20:37123.');
  const match = value.trim().match(/^(\d{1,3}(?:\.\d{1,3}){3}):([1-9]\d{0,4})$/);
  if (!match || isIP(match[1]) !== 4 || Number(match[2]) > 65535) throw new Error('Enter a valid IPv4 address and port from Wireless debugging.');
  return `${match[1]}:${Number(match[2])}`;
}

function networkSerial(serial) {
  try { return wifiEndpoint(serial) === serial; } catch { return /^adb-[A-Za-z0-9_-]+\._adb-tls-connect\._tcp\.?$/.test(serial); }
}

// One complete fix for the helper. It repeats these values every two seconds until the next
// command, so a fix without a speed always says the phone is standing still.
function locationArgs({latitude, longitude, speed = 0, bearing = null, altitude = null, accuracy = 5}) {
  const extras = {latitude, longitude, accuracy, speed, bearing, altitude};
  return ['am', 'start-foreground-service', '-n', SERVICE,
    ...Object.entries(extras).filter(([, value]) => Number.isFinite(value)).flatMap(([key, value]) => ['--es', key, String(value)])];
}

const connectSucceeded = result => result.code === 0 && /(?:already )?connected to/i.test(result.output) && !/failed|cannot|unable/i.test(result.output);

// Linux adb reports "no permissions" until udev rules let this user open the phone's USB device.
const USB_PERMISSION_HINT = 'This computer isn’t allowed to open the phone’s USB connection. On Ubuntu or Debian, run sudo apt install android-sdk-platform-tools-common, then reconnect the cable.';

export function parseDevices(output, connection = 'usb') {
  return output.split(/\r?\n/).map(line => {
    const match = line.match(/^(\S+)\s+(device|unauthorized|offline|no permissions)\b(.*)$/);
    if (!match) return null;
    const [, serial, state, tail] = match;
    const adbState = state === 'no permissions' ? 'no-permissions' : state;
    const wifi = networkSerial(serial);
    if (connection === 'wifi' ? !wifi : (!VALID_SERIAL.test(serial) || /^emulator-|_adb-tls-|\.local$/i.test(serial))) return null;
    const fields = Object.fromEntries([...tail.matchAll(/\b([a-z_]+):([^\s]+)/g)].map(m => [m[1], m[2]]));
    return {serial, adbState, fields, usb: Boolean(fields.usb)};
  }).filter(Boolean);
}

export class AndroidAdapter {
  constructor({rootPath = process.cwd(), resourcesPath, runner = run, platform = process.platform, onSessionEnd = () => {}, onLocationRefresh = () => {}, now = Date.now, tunnel = onPrivateTunnel} = {}) {
    this.rootPath = rootPath;
    this.resourcesPath = resourcesPath;
    this.runner = runner;
    this.platform = platform;
    this.onSessionEnd = onSessionEnd;
    this.onLocationRefresh = onLocationRefresh;
    this.now = now;
    this.tunnel = tunnel;
    this.connection = 'usb';
    // { host, serial, name } for the one Android phone with a saved Tailscale address, and
    // { endpoint, serial } for the last one used over Wi-Fi.
    this.tailscale = null;
    this.lastWifi = null;
    this.openTailscale = undefined;
    this.reconnectAt = 0;
    this.reconnecting = null;
    this.reconnectGeneration = 0;
    this.infos = new Map();
    // Saved addresses answered by another phone, or by one that hasn't allowed this computer.
    this.refusedEndpoints = new Set();
    this.knownUsb = new Set();
    this.knownWifi = new Map();
    this.active = new Map();
    this.endedNotifications = new Set();
    this.healthFailures = new Map();
  }

  // The helper on the phone keeps the location, so this only needs its own bookkeeping.
  successor(connection) {
    const next = new AndroidAdapter(this);
    next.connection = connection; next.tailscale = this.tailscale; next.lastWifi = this.lastWifi;
    return next;
  }

  resourceRoots() {
    return [...new Set([this.resourcesPath, this.resourcesPath && path.join(this.resourcesPath, 'resources'), path.join(this.rootPath, 'resources')].filter(Boolean))];
  }

  async executable() {
    if (this.adbPath) return this.adbPath;
    const binary = this.platform === 'win32' ? 'adb.exe' : 'adb';
    const candidates = this.resourceRoots().map(root => path.join(root, 'adb', `${this.platform}-${process.arch}`, binary));
    if (process.env.WRAITH_ADB_PATH) candidates.unshift(process.env.WRAITH_ADB_PATH);
    for (const candidate of candidates) if (await exists(candidate)) return (this.adbPath = candidate);
    // A developer-provided platform-tools installation is also supported.
    return binary;
  }

  async command(args, {timeoutMs = 15_000, tolerateFailure = false, input} = {}) {
    let result;
    try { result = await this.runner(await this.executable(), args, {timeoutMs, input}); }
    catch (error) {
      if (error.code === 'ENOENT') throw Object.assign(new Error('Android tools are missing. Run the Android resource preparation script or install Android Platform Tools.'), {code: 'ENOENT'});
      throw error;
    }
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
    if (!tolerateFailure && (result.code !== 0 || COMMAND_ERROR.test(output))) {
      throw new Error(`Android command failed: ${output.slice(0, 1200) || `exit ${result.code}`}`);
    }
    return {...result, output};
  }

  async status() {
    try {
      const result = await this.command(['version']);
      return {available: true, message: result.stdout.trim().split('\n')[0] || 'Android tools are available.'};
    } catch (error) { return {available: false, message: error.message}; }
  }

  serialOf(device) {
    const serial = typeof device === 'string' ? device.replace(/^android:/, '') : device?.serial;
    if (!serial || !(this.connection === 'wifi' ? networkSerial(serial) : VALID_SERIAL.test(serial) && !/^emulator-|_adb-tls-/i.test(serial))) throw new Error(`A valid ${this.connection === 'wifi' ? 'Wi-Fi' : 'USB'} Android device must be selected.`);
    if (typeof device === 'object' && (device.platform !== 'android' || device.id !== `android:${device.hardwareId || serial}` || (device.hardwareId && !VALID_SERIAL.test(device.hardwareId)))) throw new Error('Android device identity does not match its serial.');
    return serial;
  }

  shell(serial, args, options) { return this.command(['-s', serial, 'shell', ...args], options); }

  async transports() {
    const {stdout} = await this.command(['devices', '-l']);
    const devices = [], entries = parseDevices(stdout, this.connection);
    for (const serial of this.infos.keys()) if (!entries.some(entry => entry.serial === serial && entry.adbState === 'device')) this.infos.delete(serial);
    for (const entry of entries) {
      if (this.connection === 'wifi') {
        if (entry.adbState === 'device') {
          try {
            const identity = (await this.shell(entry.serial, ['getprop', 'ro.serialno'], {timeoutMs: 5000})).stdout.trim();
            if (!VALID_SERIAL.test(identity) || identity === 'unknown') continue;
            this.knownWifi.set(entry.serial, identity);
          } catch { continue; }
        }
        entry.hardwareId = this.knownWifi.get(entry.serial);
        // A phone that hasn't allowed this computer can't say which one it is, but it has a prompt to accept.
        if (entry.hardwareId || entry.adbState === 'unauthorized') devices.push(entry);
        continue;
      }
      if (!entry.usb) {
        let devpath = '';
        try {
          devpath = (await this.command(['-s', entry.serial, 'get-devpath'], {timeoutMs: 5_000})).stdout.trim();
        } catch { /* Unauthorized devices may not return a device path. */ }
        // ADB's Windows USB driver never records a path. parseDevices already dropped network phones and emulators.
        entry.usb = /^usb:/m.test(devpath) || (this.platform === 'win32' && ['', 'unknown'].includes(devpath));
      }
      if (entry.usb) this.knownUsb.add(entry.serial);
      if (entry.usb || (entry.adbState !== 'device' && this.knownUsb.has(entry.serial))) devices.push(entry);
    }
    // ADB can list both an IP endpoint and an mDNS alias for the same phone.
    const unique = new Map();
    for (const entry of devices) {
      const key = entry.hardwareId || entry.serial;
      const previous = unique.get(key);
      if (!previous || (previous.adbState !== 'device' && entry.adbState === 'device') ||
          (previous.adbState === entry.adbState && this.active.has(entry.serial))) unique.set(key, entry);
    }
    return [...unique.values()];
  }

  async assertConnected(device) {
    const selected = this.serialOf(device), transports = await this.transports();
    // Over Wi-Fi the same phone can come back on another port or under ADB's own alias.
    const transport = transports.find(item => item.serial === selected) ?? transports.find(item => device.hardwareId && item.hardwareId === device.hardwareId && item.adbState === 'device');
    if (!transport) throw new Error(`This Android phone is not connected over ${this.connection === 'wifi' ? 'Wi-Fi' : 'USB'}. Reconnect it before continuing.`);
    const {serial} = transport;
    if (`android:${transport.hardwareId || serial}` !== device.id) throw new Error('The phone at this address has changed. Refresh and select it again.');
    if (transport.adbState === 'no-permissions') throw new Error(USB_PERMISSION_HINT);
    if (transport.adbState === 'unauthorized') throw new Error('Unlock the Android phone and accept the USB debugging authorization prompt.');
    if (transport.adbState !== 'device') throw new Error('The Android phone is offline. Unlock it and reconnect.');
    return serial;
  }

  // Asked once per connection: the Android version can't change while the phone stays connected.
  async info(serial) {
    if (this.infos.has(serial)) return this.infos.get(serial);
    const [sdk, release] = await Promise.all([
      this.shell(serial, ['getprop', 'ro.build.version.sdk']),
      this.shell(serial, ['getprop', 'ro.build.version.release']),
    ]);
    const api = Number(sdk.stdout.trim());
    if (!Number.isInteger(api) || api < 1) throw new Error('Could not determine the Android version.');
    const info = {api, osVersion: release.stdout.trim() || `API ${api}`};
    this.infos.set(serial, info);
    return info;
  }

  async readiness(serial, api) {
    if (api < 26) return {ready: false, detail: 'Android 8.0 or newer is required.'};
    const installed = await this.shell(serial, ['pm', 'path', PACKAGE], {tolerateFailure: true});
    if (!/^package:/m.test(installed.stdout)) return {ready: false, detail: 'Install and configure the Android location helper.'};
    const [appops, packageInfo, mode] = await Promise.all([
      this.shell(serial, ['appops', 'get', PACKAGE, 'android:mock_location'], {tolerateFailure: true}),
      this.shell(serial, ['dumpsys', 'package', PACKAGE]),
      this.shell(serial, ['settings', 'get', 'secure', 'location_mode']),
    ]);
    if (!/MOCK_LOCATION:\s*allow|android:mock_location:\s*allow/i.test(appops.stdout)) return {ready: false, detail: 'Select Appium Settings as the mock location app in Developer options, or run setup.'};
    if (!/android\.permission\.ACCESS_FINE_LOCATION:\s*granted=true/.test(packageInfo.stdout)) return {ready: false, detail: 'The Android helper needs precise location permission. Run setup.'};
    if (/^(?:0|null)\s*$/.test(mode.stdout)) return {ready: false, detail: 'Turn on Location in the Android phone settings.'};
    return {ready: true, detail: `${this.connection === 'wifi' ? 'Wi-Fi' : 'USB'} connected. Ready to set a location.`};
  }

  tailscaleEndpoint() { return this.tailscale ? `${this.tailscale.host}:${ADB_PORT}` : null; }
  // ADB redials a dropped address by itself, so it must let go of the saved Tailscale address
  // once Tailscale or Meshnet is off here, or the address is changed or cleared.
  async releaseTailscale() {
    const saved = this.tailscaleEndpoint(), previous = this.openTailscale;
    const open = saved && await this.tunnel(this.tailscale.host) ? saved : null;
    this.openTailscale = open;
    const stale = previous === undefined ? (open ? null : saved) : previous === open ? null : previous;
    if (stale) await this.command(['disconnect', stale], {timeoutMs: 5000, tolerateFailure: true}).catch(() => {});
  }

  // ADB finds a phone paired with Wireless debugging by itself, but forgets one connected by
  // address after a long drop or a restart. Try the saved addresses again without holding up
  // the scan; the next scan lists the phone. The phone's hardware serial decides if it stays.
  reconnectSaved(entries) {
    if (this.connection !== 'wifi' || this.reconnecting || this.now() < this.reconnectAt) return;
    const online = entries.filter(entry => entry.adbState === 'device');
    const saved = [
      ...(this.openTailscale ? [{endpoint: this.openTailscale, serial: this.tailscale.serial, host: this.tailscale.host}] : []),
      ...(this.lastWifi ? [this.lastWifi] : []),
    ].filter(item => !this.refusedEndpoints.has(item.endpoint) && !online.some(entry => entry.hardwareId === item.serial || entry.serial === item.endpoint));
    if (!saved.length) return;
    this.reconnectAt = this.now() + RECONNECT_INTERVAL_MS;
    const generation = this.reconnectGeneration;
    this.reconnecting = (async () => {
      const found = new Set();
      for (const {endpoint, serial, host} of saved) {
        if (found.has(serial) || (host && !await this.tunnel(host))) continue;
        if (generation !== this.reconnectGeneration) return;
        try {
          const result = await this.command(['connect', endpoint], {timeoutMs: 5000, tolerateFailure: true});
          // Asking again would show the "Allow debugging" prompt on that phone every few seconds.
          if (/authenticate|unauthorized/i.test(result.output)) this.refusedEndpoints.add(endpoint);
          if (!connectSucceeded(result)) continue;
          // ADB also answers "already connected" for a dead connection. Dropping one that doesn't
          // reply, or that belongs to another phone, lets the next try start fresh.
          const identity = await this.shell(endpoint, ['getprop', 'ro.serialno'], {timeoutMs: 5000}).then(result => result.stdout.trim(), () => null);
          if (identity === serial) found.add(serial);
          else if (identity) this.refusedEndpoints.add(endpoint);
          if (identity !== serial) await this.command(['disconnect', endpoint], {timeoutMs: 5000, tolerateFailure: true});
        } catch { /* Not reachable yet; a later scan tries again. */ }
      }
    })().finally(() => { this.reconnecting = null; });
  }

  async list() {
    await this.releaseTailscale();
    const entries = await this.transports();
    this.reconnectSaved(entries);
    return Promise.all(entries.map(async entry => {
      const device = {id: `android:${entry.hardwareId || entry.serial}`, serial: entry.serial, ...(entry.hardwareId ? {hardwareId: entry.hardwareId} : {}), platform: 'android', name: (entry.fields.model || entry.serial).replaceAll('_', ' '), osVersion: '', connection: this.connection};
      if (entry.adbState !== 'device') return {...device, state: entry.adbState === 'no-permissions' ? 'unauthorized' : entry.adbState, detail: entry.adbState === 'no-permissions' ? USB_PERMISSION_HINT : entry.adbState === 'unauthorized' ? 'Unlock this phone and accept the USB debugging prompt.' : 'Phone is offline. Reconnect it.'};
      try {
        // Keep ownership when Android changes its Wi-Fi port or ADB uses an alias.
        // Identity was read from the authenticated device during this scan.
        for (const [oldSerial, target] of this.active) {
          if (target.id !== device.id || oldSerial === entry.serial) continue;
          this.active.delete(oldSerial);
          this.active.set(entry.serial, {...target, ...device});
          if (this.endedNotifications.delete(oldSerial)) this.endedNotifications.add(entry.serial);
          this.healthFailures.delete(oldSerial);
        }
        const info = await this.info(entry.serial);
        const check = await this.readiness(entry.serial, info.api);
        if (this.active.has(entry.serial)) {
          if (!check.ready || !await this.serviceRunning(entry.serial)) {
            await this.reportEnded(device, 'The Android location service stopped or lost permission. Reconnect and apply again, or restore the real location.');
          } else {
            await this.checkActiveLocation(device);
          }
        }
        return {...device, osVersion: info.osVersion, state: check.ready ? 'ready' : 'setup-required', detail: check.detail};
      } catch (error) {
        // A phone that is slow or just left needs patience, not setup.
        if (error.code === 'ETIMEDOUT' || /device (?:offline|unauthorized|'[^']*' not found|not found)|error: closed/i.test(error.message)) return {...device, state: 'offline', detail: 'This phone didn\'t answer. Keep it unlocked and connected.'};
        return {...device, state: 'setup-required', detail: error.message};
      }
    }));
  }

  // The phone's own Wi-Fi address, or null when it isn't on Wi-Fi.
  async wifiAddress(serial) {
    const {stdout} = await this.shell(serial, ['ip', '-o', '-4', 'addr', 'show']);
    const address = stdout.match(/\b(?:wlan|wifi)\d+\s+inet\s+(\d{1,3}(?:\.\d{1,3}){3})\//)?.[1];
    return address && isIP(address) === 4 && !/^(?:127\.|169\.254\.|0\.)/.test(address) ? address : null;
  }

  async prepareWifi(device) {
    if (this.connection !== 'usb' || device.connection !== 'usb') throw new Error('Connect this Android phone by USB first.');
    const serial = await this.assertConnected(device);
    const address = await this.wifiAddress(serial), usable = Boolean(address);
    const saved = this.tailscale?.serial === serial ? this.tailscaleEndpoint() : null;
    const tailscale = saved && await this.tunnel(this.tailscale.host) ? saved : null;
    const off = 'Neither Tailscale nor Nord Meshnet is connected on this computer. Turn on the one you use, then try again.';
    if (!usable && saved && !tailscale) throw new Error(off);
    if (!usable && !tailscale) throw new Error('Connect your phone to the same Wi-Fi network as this computer first.');
    let endpoints = [...(tailscale ? [tailscale] : []), ...(usable ? [wifiEndpoint(`${address}:${ADB_PORT}`)] : [])];
    await this.command(['-s', serial, 'tcpip', String(ADB_PORT)]);
    // Android restarts adbd here; the location helper keeps running on the phone.
    let endpoint = null, anotherPhone = false;
    for (let attempt = 0; attempt < 4 && !endpoint; attempt++) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, 750));
      for (const candidate of endpoints) {
        // A search that times out on one address must not stop the other from being tried.
        const result = await this.command(['connect', candidate], {timeoutMs: 5000, tolerateFailure: true}).catch(error => { if (error.code === 'ETIMEDOUT') return null; throw error; });
        if (!result || !connectSucceeded(result)) continue;
        // "Already connected" can be a dead connection, and an address can belong to another phone.
        const identity = await this.shell(candidate, ['getprop', 'ro.serialno'], {timeoutMs: 5000}).then(result => result.stdout.trim(), () => null);
        if (identity === serial) { endpoint = candidate; break; }
        await this.command(['disconnect', candidate], {timeoutMs: 5000, tolerateFailure: true}).catch(() => {});
        if (identity) { anotherPhone = true; endpoints = endpoints.filter(item => item !== candidate); }
      }
    }
    if (!endpoint && anotherPhone) throw new Error('The Wi-Fi phone does not match the selected USB phone. Staying on USB.');
    if (!endpoint) throw new Error(saved && !tailscale ? `Could not reach your phone on Wi-Fi. ${off}` : tailscale ? 'Could not reach your phone through its Tailscale or Meshnet address or on Wi-Fi. Keep USB connected and check that Tailscale or Meshnet is on for both devices.' : 'Could not reach your phone on Wi-Fi. Keep USB connected and check the network or firewall.');
    const info = await this.info(endpoint);
    const check = await this.readiness(endpoint, info.api);
    if (!check.ready) throw new Error(check.detail);
    this.knownWifi.set(endpoint, serial);
    return {...device, serial: endpoint, hardwareId: serial, connection: 'wifi', state: 'ready', detail: 'Wi-Fi connected.'};
  }

  async connectWifi({endpoint, code} = {}) {
    const address = wifiEndpoint(endpoint);
    if (code !== undefined && (typeof code !== 'string' || !/^\d{6}$/.test(code))) throw new Error('Enter the six-digit pairing code shown on the phone.');
    if (this.connection !== 'wifi') throw new Error('Choose Wi-Fi before pairing or connecting.');
    await this.reconnecting;
    this.refusedEndpoints.delete(address);
    const pairing = code !== undefined;
    // The short-lived pairing secret goes through stdin, never command arguments or settings.
    const result = await this.command([pairing ? 'pair' : 'connect', address], {
      timeoutMs: 30_000, tolerateFailure: true, input: pairing ? `${code}\n` : undefined,
    }).catch(error => { throw error.code === 'ENOENT' ? error : new Error('Wireless debugging did not respond. Check the address, port and Wi-Fi connection.'); });
    if (result.code !== 0 || !(pairing ? /Successfully paired to/i : /(?:already )?connected to/i).test(result.output) || /failed|cannot|unable/i.test(result.output)) {
      throw new Error(pairing ? 'Pairing failed. Open Pair device with pairing code and try the new code and pairing port.' : 'Connection failed. Use the IP address and port on the main Wireless debugging screen.');
    }
    return {ok: true};
  }

  async prepare(device) {
    const serial = await this.assertConnected(device);
    const {api} = await this.info(serial);
    if (api < 26) throw new Error('Android 8.0 or newer is required by the bundled helper.');
    let apk;
    for (const root of this.resourceRoots()) {
      const candidate = path.join(root, 'android', 'settings.apk');
      if (await exists(candidate)) { apk = candidate; break; }
    }
    if (!apk) throw new Error('The Android helper APK is missing. Run the Android resource preparation script.');
    const install = await this.command(['-s', serial, 'install', '-r', apk], {timeoutMs: 120_000});
    if (!/\bSuccess\b/.test(install.output)) throw new Error(`Android did not confirm helper installation: ${install.output}`);
    // Do not use install -g: the general Appium helper declares unrelated permissions.
    for (const permission of ['ACCESS_COARSE_LOCATION', 'ACCESS_FINE_LOCATION', ...(api >= 29 ? ['ACCESS_BACKGROUND_LOCATION'] : [])]) {
      await this.shell(serial, ['pm', 'grant', PACKAGE, `android.permission.${permission}`]);
    }
    await this.shell(serial, ['appops', 'set', PACKAGE, 'android:mock_location', 'allow']);
    const check = await this.readiness(serial, api);
    if (!check.ready) throw new Error(check.detail);
    return {ok: true, message: 'Android helper installed and configured.'};
  }

  async serviceRunning(serial, component = SERVICE) {
    const result = await this.shell(serial, ['dumpsys', 'activity', 'services', component]);
    const name = component === SERVICE ? 'LocationService' : 'ForegroundService';
    return new RegExp(`ServiceRecord\\{[^\\n]*\\bio\\.appium\\.settings\\/(?:\\.${name}|io\\.appium\\.settings\\.${name})\\b`).test(result.stdout);
  }

  async waitForService(serial, expected, component = SERVICE) {
    for (let attempt = 0; attempt < 5; attempt++) {
      if (await this.serviceRunning(serial, component) === expected) return;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error(expected ? 'Android did not confirm that the location service started. Unlock the phone and check the helper permissions.' : 'Android still reports the location service running. Stop Appium Settings on the phone.');
  }

  async reportEnded(device, error) {
    if (this.endedNotifications.has(device.serial)) return;
    this.endedNotifications.add(device.serial);
    await this.onSessionEnd({deviceId: device.id, sessionId: this.active.get(device.serial)?.sessionId, error});
  }

  async readLocation(serial, {refresh = false} = {}) {
    const result = await this.shell(serial, ['am', 'broadcast', '-n', `${PACKAGE}/.receivers.LocationInfoReceiver`, '-a', `${PACKAGE}.location`, '--ez', 'forceUpdate', String(refresh)], {timeoutMs: 5_000});
    const match = result.stdout.match(/result=-1\b[^\n]*\bdata="(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)"/);
    if (!match) return null;
    const latitude = Number(match[1]), longitude = Number(match[2]);
    if (!Number.isFinite(latitude) || Math.abs(latitude) > 90 || !Number.isFinite(longitude) || Math.abs(longitude) > 180) return null;
    return {latitude, longitude};
  }

  matchesLocation(actual, expected) {
    return Boolean(actual) && Math.abs(actual.latitude - expected.latitude) <= 0.00000015 && Math.abs(actual.longitude - expected.longitude) <= 0.00000015;
  }

  async checkActiveLocation(device) {
    const target = this.active.get(device.serial);
    let actual;
    try { actual = await this.readLocation(device.serial); } catch { /* The next poll can recover a transient read failure. */ }
    // A route can advance while the helper's tracker readback is still pending.
    // Accept only recent points in this session, never an arbitrary old fix.
    const latest = this.active.get(device.serial);
    if (!latest || latest.sessionId !== target?.sessionId) return;
    const recent = latest.recentTargets?.filter(p => this.now() - p.sentAt <= 6000) || [];
    const near = actual && distanceBetween([actual.longitude, actual.latitude], [latest.longitude, latest.latitude]) <= TRACKER_STEP_METERS;
    if (near || recent.some(p => this.matchesLocation(actual, p))) {
      this.healthFailures.delete(device.serial);
      // This is a readback confirmation time, not the phone fix's timestamp:
      // the upstream receiver exposes coordinates but does not expose fix age.
      await this.onLocationRefresh({deviceId: device.id, sessionId: target.sessionId, ...actual, refreshedAt: new Date().toISOString(), refreshIntervalMs: 2000, source: 'helper-readback'});
      return;
    }
    const count = (this.healthFailures.get(device.serial) || 0) + 1;
    this.healthFailures.set(device.serial, count);
    if (count >= 2) await this.reportEnded(device, 'Android no longer confirms the selected coordinates. Apply the location again or restore the real location.');
  }

  async verifyLocation(serial, {latitude, longitude}) {
    // Appium's explicit receiver returns seven decimal places. Its tracker can
    // take five seconds to update on devices without Google Play Services.
    let failures = 0;
    for (let attempt = 0; attempt < 11; attempt++) {
      let actual = null;
      // One missed answer is common on Wi-Fi. Two in a row mean the phone has gone.
      try { actual = await this.readLocation(serial, {refresh: true}); failures = 0; }
      catch (error) { if (++failures > 1) throw error; }
      if (this.matchesLocation(actual, {latitude, longitude})) return;
      if (attempt < 10) await new Promise(resolve => setTimeout(resolve, 750));
    }
    throw new Error('The Android helper did not report the requested coordinates. The previous location may still be active; apply again to retry or use Restore to stop simulation.');
  }

  async set(device, {latitude, longitude, sessionId}) {
    if (typeof latitude !== 'number' || !Number.isFinite(latitude) || latitude < -90 || latitude > 90 || typeof longitude !== 'number' || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) throw new Error('Latitude and longitude must be valid numbers.');
    const serial = await this.assertConnected(device);
    const {api} = await this.info(serial);
    const check = await this.readiness(serial, api);
    if (!check.ready) throw new Error(check.detail);
    // Journal cleanup responsibility before either phone-side service starts.
    this.active.set(serial, {...device, serial, latitude, longitude, sessionId});
    this.endedNotifications.delete(serial);
    this.healthFailures.delete(serial);
    // The Settings activity starts Appium's LocationTracker and then finishes.
    // Without this bootstrap its coordinate readback always returns no data.
    if (!await this.serviceRunning(serial, TRACKER_SERVICE)) {
      await this.shell(serial, ['am', 'start', '-n', `${PACKAGE}/.Settings`, '-a', 'android.intent.action.MAIN']);
      await this.waitForService(serial, true, TRACKER_SERVICE);
    }
    // Appium 8.0.9 replaces the previous target in onStartCommand and then emits
    // fresh timestamped fixes every 2000 ms on-device; no desktop restart loop.
    await this.shell(serial, locationArgs({latitude, longitude}));
    await this.waitForService(serial, true);
    await this.verifyLocation(serial, {latitude, longitude});
    return {ok: true, message: 'The Android helper reports the selected coordinates. Other apps may take a moment to receive the new location.', latitude, longitude};
  }

  async update(device, input) {
    const point = coordinates(input), selected = this.serialOf(device);
    const serial = this.active.has(selected) ? selected : [...this.active].find(([, target]) => target.id === device.id)?.[0];
    const target = this.active.get(serial);
    if (!target || target.sessionId !== input.sessionId || this.endedNotifications.has(serial)) throw new Error('The Android route session is no longer active. Reconnect this phone.');
    const sentAt = this.now();
    const recentTargets = [...(target.recentTargets || []), {latitude: target.latitude, longitude: target.longitude, sentAt}].filter(p => sentAt - p.sentAt <= 6000).slice(-8);
    this.active.set(serial, {...target, ...point, recentTargets});
    // Appium 8.0.9 onStartCommand reschedules an immediate fix on the existing
    // service. No setup/readback retry loop on each one-second route update.
    const {speed, bearing, altitude, accuracy} = input;
    await this.shell(serial, locationArgs({...point, speed, bearing, altitude, accuracy}), {timeoutMs: 5000});
    return {ok: true, refreshedAt: new Date().toISOString()};
  }

  async clear(device) {
    const serial = await this.assertConnected(device);
    // Android 14 can return shell status 255 even while printing "Service
    // stopped". The following dumpsys check is the authoritative result.
    await this.shell(serial, ['am', 'stopservice', '-n', SERVICE], {tolerateFailure: true});
    await this.waitForService(serial, false);
    await this.shell(serial, ['am', 'stopservice', '-n', TRACKER_SERVICE], {tolerateFailure: true});
    await this.waitForService(serial, false, TRACKER_SERVICE);
    for (const [key, target] of this.active) if (key === serial || target.id === device.id) this.active.delete(key);
    this.endedNotifications.delete(serial);
    this.healthFailures.delete(serial);
    return {ok: true, message: 'Android location simulation stopped. Apps may need time to obtain a fresh real location.'};
  }

  async reset(device) {
    // Reset only Wraith's ownership bookkeeping. It deliberately sends no ADB
    // command: recovery callers either replace the target immediately, or have
    // explicitly chosen to forget an unreachable phone's unresolved record.
    const serial = this.serialOf(device);
    this.active.delete(serial);
    this.endedNotifications.delete(serial);
    this.healthFailures.delete(serial);
    return {reset: true};
  }

  // Leaving Wi-Fi or quitting: ADB keeps running and would go on redialling this address.
  async closeTailscale() {
    // An attempt still under way would connect it again right after this.
    this.reconnectGeneration++;
    await this.reconnecting;
    if (this.connection === 'wifi' && this.tailscale) await this.command(['disconnect', this.tailscaleEndpoint()], {timeoutMs: 5000, tolerateFailure: true}).catch(() => {});
  }

  async dispose({restore = true} = {}) {
    if (!restore) return this.closeTailscale();
    const results = await Promise.allSettled([...this.active.values()].map(device => this.clear(device)));
    const failures = results.filter(result => result.status === 'rejected');
    await this.closeTailscale();
    if (failures.length) throw new Error(`Could not verify Android location cleanup: ${failures.map(result => result.reason.message).join(' ')}`);
  }
}
