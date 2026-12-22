import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { Controller } from '../backend/controller.mjs';
import { IosAdapter } from '../backend/ios.mjs';
import { Router } from '../backend/routing.mjs';
import { defaults } from '../backend/store.mjs';

const serial = '00008030-0000000000000001', id = `ios:${serial}`;
const start = { deviceId: id, latitude: 41.8786, longitude: -87.6403, label: 'Union Station' };

// A pretend iPhone behind the real adapter and controller. As on iOS 17 and later, it goes
// back to its real location whenever a connection that was sending one closes.
function simulatedPhone() {
  const phone = { reachable: new Set(['usb', 'wifi']), refuseSet: null, location: null, log: [], helpers: 0, live: new Set() };
  phone.runner = () => {
    const helper = ++phone.helpers, child = new EventEmitter();
    let connection = null;
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    const close = () => {
      if (!connection) return;
      phone.live.delete(connection); connection = null;
      phone.location = null; phone.log.push(`closed:${helper}`);
    };
    const answer = ({ method, params }) => {
      const over = params.connection || 'usb';
      const device = { id, serial, platform: 'ios', name: 'Test iPhone', connection: over, state: 'ready' };
      if (method === 'status') return { available: true };
      if (method === 'discover') return phone.reachable.has(over) ? [device] : [];
      if (method === 'enable-wifi') return { enabled: true };
      if (method === 'set' || method === 'update') {
        if (phone.refuseSet === over) throw new Error('Tunnel failed.');
        connection = over; phone.live.add(over);
        phone.location = [params.latitude, params.longitude];
        phone.log.push(`${method}:${over}`);
        return { applied: true, refreshCount: 1, refreshedAt: new Date().toISOString() };
      }
      if (method === 'clear') { phone.log.push('clear'); close(); return { cleared: true }; }
      if (method === 'shutdown') { if (params.restore) phone.log.push('clear'); close(); return { stopped: true }; }
      if (method === 'reset') { close(); return { reset: true }; }
      throw new Error(`Unexpected ${method}`);
    };
    child.stdin = new Writable({ write(chunk, _encoding, done) {
      const request = JSON.parse(chunk);
      let reply;
      try { reply = { id: request.id, ok: true, result: answer(request) }; }
      catch (error) { reply = { id: request.id, ok: false, error: error.message }; }
      child.stdout.write(`${JSON.stringify(reply)}\n`); done();
    } });
    child.kill = () => { close(); queueMicrotask(() => child.emit('exit', 0, null)); return true; };
    return child;
  };
  return phone;
}
async function connected(t) {
  const phone = simulatedPhone();
  const callbacks = { onSessionEnd: event => c.sessionEnded(event), onLocationRefresh: event => c.locationRefreshed(event) };
  const data = defaults(); data.preferences.drift = 'off';
  const store = { load: async () => structuredClone(data), save: async value => { store.data = structuredClone(value); } };
  const c = new Controller({ adapters: { ios: new IosAdapter({ runner: phone.runner, ...callbacks }) }, store });
  t.after(() => c.dispose({ restore: false }));
  await c.init(); await c.applyLocation(start);
  phone.log.length = 0;
  return { c, phone, store };
}

test('switching either way hands the location over before closing the old connection', async t => {
  const { c, phone, store } = await connected(t);
  for (const [to, closing] of [['wifi', 1], ['usb', 2], ['wifi', 3]]) {
    phone.log.length = 0;
    await c.setConnection(to);
    assert.deepEqual(phone.log, [`set:${to}`, `closed:${closing}`, `update:${to}`]);
    assert.deepEqual(phone.location, [start.latitude, start.longitude]);
    assert.deepEqual([...phone.live], [to], 'The old helper must not stay connected.');
    assert.equal(c.state.session.status, 'active'); assert.equal(store.data.session.connection, to);
    assert.equal(store.data.preferences.connection, to);
  }
  await c.stopLocation();
  assert.equal(phone.location, null); assert.equal(phone.log.at(-2), 'clear');
});

test('a failed switch leaves the old connection open and the location in place', async t => {
  const { c, phone, store } = await connected(t);
  phone.refuseSet = 'wifi';
  await assert.rejects(c.setConnection('wifi'), /Tunnel failed.*still running over USB/);
  assert.deepEqual(phone.log, []); assert.deepEqual([...phone.live], ['usb']);
  phone.refuseSet = null; await c.setConnection('wifi'); phone.log.length = 0;
  phone.reachable.delete('usb');
  await assert.rejects(c.setConnection('usb'), /not found over USB.*still running over Wi-Fi/);
  assert.deepEqual(phone.log, []); assert.deepEqual([...phone.live], ['wifi']);
  assert.deepEqual(phone.location, [start.latitude, start.longitude]);
  assert.equal(c.state.session.status, 'active'); assert.equal(store.data.session.connection, 'wifi');
});

test('a running route holds its point during the switch, then carries on from there', async t => {
  const { c, phone } = await connected(t);
  let now = 0; c.clock = () => now;
  c.state.preferences.travelGuardrails = false;
  const route = { id: 'route', mode: 'drive', provider: 'gpx', coordinates: [[-87.6403, 41.8786], [-87.6403, 41.9]], waypoints: [start, { ...start, label: 'North' }], profile: null, distanceMeters: 2380 };
  c.usePlannedRoute(route); await c.startRoute({ deviceId: id, routeId: 'route', topSpeedMph: 45 });
  now += 1000; await c.tickRoute(); now += 1000; await c.tickRoute();
  const { traveledMeters, point } = c.state.route;
  assert.ok(traveledMeters > 0);
  phone.log.length = 0;
  const switching = c.setConnection('wifi');
  now += 8000; // A slow switch must not count as travel time.
  await switching;
  assert.deepEqual(phone.location, [point.latitude, point.longitude]);
  assert.equal(c.state.route.status, 'running'); assert.equal(c.state.route.traveledMeters, traveledMeters);
  now += 1000; await c.tickRoute();
  assert.equal(phone.log.at(-1), 'update:wifi');
  const moved = c.state.route.traveledMeters - traveledMeters;
  assert.ok(moved > 0 && moved < 25, `One second of driving moved ${moved} m.`);
});

test('a flight waiting at the gate keeps its place in the wait through a switch', async t => {
  const { c, phone } = await connected(t);
  let now = 0; c.clock = () => now;
  const flight = await new Router().plan([start, { latitude: 43.0389, longitude: -87.9065, label: 'Milwaukee' }], { mode: 'fly' });
  c.usePlannedRoute(flight);
  await c.startRoute({ deviceId: id, routeId: flight.id, mode: 'fly', realistic: true, topSpeedMph: 520, gateMinutes: 30 });
  for (let second = 0; second < 5; second++) { now += 1000; await c.tickRoute(); }
  const { waitSeconds, remainingSeconds } = c.state.route;
  assert.equal(c.state.route.flightPhase, 'boarding');
  for (const to of ['wifi', 'usb']) {
    const switching = c.setConnection(to);
    now += 8000; // The switch itself doesn't count toward the gate wait.
    await switching;
    assert.equal(c.state.route.status, 'running'); assert.equal(c.state.route.waitSeconds, waitSeconds);
  }
  now += 1000; await c.tickRoute();
  assert.equal(phone.log.at(-1), 'update:usb');
  assert.equal(c.state.route.flightPhase, 'boarding');
  assert.ok(Math.abs(c.state.route.waitSeconds - (waitSeconds - 1)) < 1e-6);
  assert.ok(Math.abs(c.state.route.remainingSeconds - (remainingSeconds - 1)) < 1);
});
