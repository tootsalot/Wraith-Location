import test from 'node:test';
import assert from 'node:assert/strict';
import { AndroidAdapter } from '../backend/android.mjs';
import { Controller } from '../backend/controller.mjs';
import { Router } from '../backend/routing.mjs';
import { defaults } from '../backend/store.mjs';
import { onPrivateTunnel } from '../backend/network.mjs';
import { FlightMotion, seededRandom } from '../backend/motion.mjs';
import { headingAlong, measurePath } from '../backend/geo.mjs';

const serial = 'USB123', id = `android:${serial}`, lan = '192.168.1.20:5555', tailnet = '100.64.0.7:5555';
const start = { latitude: 41.8786, longitude: -87.6403, label: 'Union Station' };

// A pretend Android phone behind the real adapter and controller. The helper on the phone keeps
// the last fix, whichever connection sent it.
function simulatedPhone() {
  const phone = { usb: true, reachable: new Set([lan]), connected: new Set(), dead: new Set(), identity: {}, tcp: false, vpn: true, fix: null, tracker: false, log: [] };
  phone.runner = async (_file, args) => {
    const ok = stdout => ({ code: 0, stdout, stderr: '' }), command = args.join(' ');
    if (command === 'version') return ok('Android Debug Bridge version 1.0.41');
    if (command === 'devices -l') return ok(['List of devices attached', ...(phone.usb ? [`${serial} device usb:1-2 model:Pixel_8`] : []), ...[...phone.connected].map(item => `${item} ${phone.dead.has(item) ? 'offline' : 'device'} model:Pixel_8`)].join('\n'));
    if (args[0] === 'connect') {
      phone.log.push(command);
      if (phone.connected.has(args[1])) return ok(`already connected to ${args[1]}`);
      if (!phone.reachable.has(args[1]) || !phone.tcp) return ok(`failed to connect to ${args[1]}`);
      phone.connected.add(args[1]); return ok(`connected to ${args[1]}`);
    }
    if (args[0] === 'disconnect') { phone.log.push(command); phone.connected.delete(args[1]); phone.dead.delete(args[1]); return ok(`disconnected ${args[1]}`); }
    const over = args[1];
    if (over === serial ? !phone.usb : !phone.connected.has(over) || phone.dead.has(over)) return { code: 1, stdout: '', stderr: `error: device '${over}' not found` };
    if (command.endsWith('tcpip 5555')) { phone.tcp = true; return ok('restarting in TCP mode port: 5555'); }
    if (command.endsWith('addr show')) return ok(phone.reachable.has(lan) ? '3: wlan0    inet 192.168.1.20/24 scope global wlan0\n' : '');
    if (command.endsWith('ro.serialno')) return ok(phone.identity[over] || serial);
    if (command.endsWith('version.sdk')) return ok('35');
    if (command.endsWith('version.release')) return ok('15');
    if (command.includes('pm path')) return ok('package:/data/app/base.apk');
    if (command.includes('appops get')) return ok('MOCK_LOCATION: allow');
    if (command.includes('dumpsys package')) return ok('android.permission.ACCESS_FINE_LOCATION: granted=true');
    if (command.includes('location_mode')) return ok('3');
    if (args.includes('start')) { phone.tracker = true; return ok('Starting'); }
    if (args.includes('start-foreground-service')) {
      const fix = {};
      args.forEach((arg, i) => { if (arg === '--es') fix[args[i + 1]] = Number(args[i + 2]); });
      phone.fix = fix; phone.log.push(`fix:${over}`); return ok('Starting service');
    }
    if (args.includes('stopservice')) { if (command.includes('LocationService')) phone.fix = null; else phone.tracker = false; return ok('Service stopped'); }
    if (command.includes('activity services')) return ok((command.includes('ForegroundService') ? phone.tracker : phone.fix) ? `ServiceRecord{1 u0 ${args.at(-1)}}` : '(nothing)');
    if (args.includes('broadcast')) return ok(`Broadcast completed: result=-1, data="${phone.fix.latitude} ${phone.fix.longitude} 0.0"`);
    throw new Error(`Unexpected ${command}`);
  };
  return phone;
}
async function connected(t, { preferences = {}, apply = true } = {}) {
  const phone = simulatedPhone(), data = defaults();
  Object.assign(data.preferences, { drift: 'off', travelGuardrails: false }, preferences);
  let now = 0;
  const adapter = new AndroidAdapter({ runner: phone.runner, tunnel: async () => phone.vpn, now: () => now, onSessionEnd: event => c.sessionEnded(event), onLocationRefresh: event => c.locationRefreshed(event) });
  const store = { load: async () => structuredClone(data), save: async value => { store.data = structuredClone(value); } };
  const c = new Controller({ adapters: { android: adapter }, store, clock: () => now, random: seededRandom(3) });
  t.after(() => c.dispose({ restore: false }));
  await c.init(); if (apply) await c.applyLocation({ deviceId: id, ...start });
  phone.log.length = 0;
  const pass = ms => { now += ms; };
  return { c, phone, store, pass, tick: async () => { pass(1000); await c.tickRoute(); }, scan: async () => { pass(20000); await c.scanDevices(); await c.adapters.android.reconnecting; } };
}
const drive = { id: 'route', mode: 'drive', provider: 'gpx', coordinates: [[-87.6403, 41.8786], [-87.5, 41.8786]], waypoints: [start, { ...start, label: 'East' }], profile: null, distanceMeters: 11600 };

test('an Android phone gets speed and heading while driving, and stands still when paused', async t => {
  const { c, phone, tick } = await connected(t);
  assert.deepEqual(phone.fix, { latitude: start.latitude, longitude: start.longitude, accuracy: 5, speed: 0 });
  c.usePlannedRoute(drive);
  await c.startRoute({ deviceId: id, routeId: 'route', topSpeedMph: 45 });
  await tick(); await tick();
  assert.ok(Math.abs(phone.fix.speed - 20.1168) < 1e-6); assert.ok(Math.abs(phone.fix.bearing - 90) < 1);
  assert.equal(phone.fix.altitude, undefined, 'Ground elevation is unknown, so it is not made up.');
  const held = { latitude: phone.fix.latitude, longitude: phone.fix.longitude };
  await c.pauseRoute();
  assert.deepEqual(phone.fix, { ...held, accuracy: 5, speed: 0 });
  await c.resumeRoute(); await tick();
  assert.ok(phone.fix.speed > 20); assert.equal(c.state.route.status, 'running');
});

test('a route paused by slow updates also stops reporting a speed', async t => {
  const { c, phone, pass, tick } = await connected(t);
  c.usePlannedRoute(drive); await c.startRoute({ deviceId: id, routeId: 'route', topSpeedMph: 45 });
  await tick();
  const { update } = c.adapters.android; let slow = true;
  c.adapters.android.update = function (...args) { if (slow) { slow = false; pass(1500); } return update.apply(this, args); };
  await tick();
  assert.equal(c.state.route.status, 'paused'); assert.equal(phone.fix.speed, 0); assert.equal(phone.fix.bearing, undefined);
});

test('wandering and natural drift send believable Android fixes', async t => {
  const { c, phone, pass } = await connected(t, { preferences: { drift: 'normal' } });
  pass(2000); await c.tickDrift();
  assert.equal(phone.fix.speed, 0); assert.equal(phone.fix.accuracy, 7.5);
  // The helper may skip moves under a metre; that must not end a drifting session.
  const { latitude, longitude } = phone.fix;
  c.adapters.android.readLocation = async () => ({ latitude: latitude + 0.000005, longitude });
  for (let i = 0; i < 3; i++) { pass(2000); await c.scanDevices(); }
  assert.equal(c.state.session.status, 'active');
});

test('flight altitude climbs, cruises and descends, and is left out on the ground', () => {
  const path = measurePath([[-112, 33.4], [-104, 36], [-95, 39]]);
  const flight = new FlightMotion(path, null, { realistic: true, gateMinutes: 15, random: seededRandom(5) });
  const seen = {}; let highest = 0, previous = null;
  while (!flight.done) {
    const { phase } = flight.step(1), altitude = flight.altitudeMeters();
    if (['boarding', 'taxiing', 'holding', 'takeoff', 'landing', 'parking', 'arrived'].includes(phase)) assert.equal(altitude, null, phase);
    else {
      assert.ok(Number.isFinite(altitude), phase); (seen[phase] ||= []).push(altitude); highest = Math.max(highest, altitude);
      if (previous !== null) assert.ok(Math.abs(altitude - previous) < 25, `jumped ${altitude - previous} m in a second`);
    }
    previous = altitude;
  }
  assert.equal(highest, 10700); assert.ok(seen.climbing[0] < 100); assert.ok(seen.descending.at(-1) < 100);
  assert.equal(new FlightMotion(path, null, { realistic: false }).altitudeMeters(), null);
  assert.ok(Math.abs(headingAlong(path, 0) - 66) < 3); assert.ok(Number.isFinite(headingAlong(path, path.distanceMeters)));
});

test('Android switches both ways with a running route and never stops the phone helper', async t => {
  const { c, phone, store, tick } = await connected(t);
  c.usePlannedRoute(drive); await c.startRoute({ deviceId: id, routeId: 'route', topSpeedMph: 45 });
  await tick();
  for (const [to, over] of [['wifi', lan], ['usb', serial]]) {
    const { traveledMeters, point } = c.state.route;
    await c.setConnection(to);
    assert.deepEqual([phone.fix.latitude, phone.fix.longitude, phone.fix.speed], [point.latitude, point.longitude, 0]);
    assert.equal(c.state.route.status, 'running'); assert.equal(c.state.route.traveledMeters, traveledMeters);
    await tick(); assert.equal(phone.log.at(-1), `fix:${over}`);
    assert.equal(store.data.session.connection, to); assert.equal(c.state.session.deviceId, id);
  }
});

test('an Android phone that dropped off Wi-Fi is found again and resumes, also after a restart', async t => {
  const { c, phone, store, scan } = await connected(t);
  await c.setConnection('wifi'); await scan();
  assert.deepEqual(store.data.preferences.androidWifi, { endpoint: lan, serial });
  phone.usb = false; phone.dead.add(lan); phone.reachable.delete(lan);
  await scan(); await scan(); await scan();
  assert.equal(c.state.session.status, 'waiting'); assert.ok(phone.log.includes(`disconnect ${lan}`));
  phone.reachable.add(lan);
  await scan(); await scan();
  assert.equal(c.state.session.status, 'active'); assert.equal(phone.fix.latitude, start.latitude);
  // A new Wraith with a fresh ADB finds it from the saved address, without setting anything.
  phone.connected.clear(); phone.log.length = 0;
  const reopened = new Controller({ adapters: { android: new AndroidAdapter({ runner: phone.runner }) }, store: { load: async () => ({ ...structuredClone(store.data), session: null }), save: async () => {} } });
  await reopened.init(); await reopened.adapters.android.reconnecting; await reopened.scanDevices();
  assert.equal(reopened.state.devices[0].id, id); assert.ok(!phone.log.some(entry => entry.startsWith('fix:')));
});

test('a saved address that now belongs to another phone is let go and not asked again', async t => {
  const { c, phone, scan } = await connected(t, { apply: false, preferences: { connection: 'wifi', androidWifi: { endpoint: lan, serial } } });
  await c.adapters.android.reconnecting;
  phone.usb = false; phone.tcp = true; phone.identity[lan] = 'OTHER123'; phone.log.length = 0;
  await scan(); await scan(); await scan();
  assert.deepEqual(phone.log, [`connect ${lan}`, `disconnect ${lan}`]);
  assert.equal(c.state.session, null);
});

test('no saved Android address is contacted on USB', async t => {
  const { phone, scan } = await connected(t, { apply: false, preferences: { androidWifi: { endpoint: lan, serial } } });
  await scan(); assert.deepEqual(phone.log, []);
});

test('Android over Tailscale works without a shared Wi-Fi network, and falls back to Wi-Fi', async t => {
  const { c, phone, store, scan } = await connected(t);
  await assert.rejects(c.setTailscaleAddress('192.168.1.20', 'android'), /Tailscale or Meshnet address/);
  await assert.rejects(c.setTailscaleAddress('fd7a:115c:a1e0::7', 'android'), /starts with 100/);
  await assert.rejects(c.setTailscaleAddress('100.64.0.7', 'windows'), /iPhone or Android/);
  await c.setTailscaleAddress('100.64.0.7', 'android');
  assert.equal(store.data.preferences.androidTailscale.serial, serial); assert.equal(store.data.preferences.tailscale, null);
  phone.reachable = new Set([tailnet]);
  await c.setConnection('wifi'); await scan();
  assert.equal(c.state.session.serial, tailnet);
  assert.equal(c.state.preferences.androidWifi, null, 'A Tailscale address is used only while it is saved in Settings.');
  await assert.rejects(c.setTailscaleAddress(null, 'android'), /Restore/);
  await c.setConnection('usb');
  phone.connected.clear(); phone.reachable = new Set([lan]);
  await c.setConnection('wifi'); assert.equal(c.state.session.serial, lan);
  await c.setConnection('usb'); phone.connected.clear(); phone.reachable = new Set();
  await assert.rejects(c.setConnection('wifi'), /Tailscale.*still running over USB/);
  assert.equal(c.state.session.status, 'active');
});

test('a whole Fly route plays on Android with altitude in the air and a still phone on arrival', async t => {
  const { c, phone, tick } = await connected(t);
  const flight = await new Router().plan([start, { latitude: 43.0389, longitude: -87.9065, label: 'Milwaukee' }], { mode: 'fly' });
  c.usePlannedRoute(flight);
  await c.startRoute({ deviceId: id, routeId: flight.id, mode: 'fly', realistic: true, topSpeedMph: 520, gateMinutes: 15 });
  let air = 0, fastest = 0;
  for (let i = 0; i < 20000 && c.state.route.status === 'running'; i++) {
    await tick();
    if (phone.fix.altitude !== undefined) { air++; assert.ok(phone.fix.speed > 60 && phone.fix.bearing >= 0 && phone.fix.bearing < 360); }
    if (c.state.route.waiting) assert.equal(phone.fix.speed, 0);
    fastest = Math.max(fastest, phone.fix.speed);
  }
  assert.equal(c.state.route.status, 'completed'); assert.ok(air > 300); assert.ok(fastest > 100);
  assert.equal(phone.fix.speed, 0); assert.equal(phone.fix.altitude, undefined);
});

test('a Tailscale address is contacted only while Tailscale or Meshnet is on here', async t => {
  const { c, phone, scan } = await connected(t);
  await c.setTailscaleAddress('100.64.0.7', 'android');
  const dials = () => phone.log.filter(entry => entry === `connect ${tailnet}`).length;
  phone.vpn = false; phone.reachable = new Set([tailnet]);
  await assert.rejects(c.setConnection('wifi'), /Neither Tailscale nor Nord Meshnet.*still running over USB/);
  assert.equal(dials(), 0); assert.equal(phone.tcp, false, 'Network debugging stays off when there is nothing to connect to.');
  phone.reachable.add(lan); await c.setConnection('wifi');
  assert.equal(c.state.session.serial, lan, 'Ordinary Wi-Fi keeps working.'); assert.equal(dials(), 0);
  await c.setConnection('usb'); phone.connected.clear(); phone.vpn = true;
  await c.setConnection('wifi'); await scan(); assert.equal(c.state.session.serial, tailnet);
  // Turned off mid-session: ADB lets go, and no retry reaches the address until it is back on.
  phone.usb = false; phone.reachable.delete(lan); phone.vpn = false; phone.log.length = 0;
  await scan(); await scan(); await scan();
  assert.ok(phone.log.includes(`disconnect ${tailnet}`)); assert.equal(dials(), 0); assert.equal(c.state.session.status, 'waiting');
  phone.vpn = true; await scan(); await scan();
  assert.equal(c.state.session.status, 'active'); assert.equal(c.state.session.serial, tailnet);
  phone.log.length = 0; await c.dispose({ restore: false });
  assert.deepEqual(phone.log, [`disconnect ${tailnet}`], 'ADB outlives Wraith and must not keep redialling.');
});

test('only a VPN adapter counts, not a network that uses the same addresses', async () => {
  for (const [platform, name, link, expected] of [
    ['win32', 'Tailscale', null, true], ['win32', 'NordLynx', null, true], ['win32', 'Ethernet', null, false], ['win32', 'Wi-Fi', null, false],
    ['darwin', 'utun4', null, true], ['darwin', 'en0', null, false], ['linux', 'tailscale0', '65534', true], ['linux', 'wlan0', '1', false],
  ]) {
    const options = address => ({ platform, source: async () => address, linkType: () => link, interfaces: () => ({ Tailscale: [{ address: '169.254.1.1' }], [name]: [{ address: '100.64.0.9' }] }) });
    assert.equal(await onPrivateTunnel('100.64.0.7', options('100.64.0.9')), expected, `${platform} ${name}`);
    assert.equal(await onPrivateTunnel('100.64.0.7', options('192.168.1.5')), false);
  }
  assert.equal(await onPrivateTunnel('100.64.0.7', { source: async () => { throw new Error('No route'); } }), false);
  assert.equal(await onPrivateTunnel('127.0.0.1'), false, 'The real check, with an address that is never on a VPN whether or not one is on here.');
});
