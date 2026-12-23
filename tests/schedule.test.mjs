import test from 'node:test';
import assert from 'node:assert/strict';
import { Controller } from '../backend/controller.mjs';
import { defaults } from '../backend/store.mjs';
import { seededRandom } from '../backend/motion.mjs';
import { measurePath } from '../backend/geo.mjs';

const START = new Date(2026, 3, 15, 15, 0).getTime(), MINUTE = 60_000; // A Wednesday, 3 PM.
const coordinates = [[-87.6359, 41.8789], [-87.6359, 41.9089], [-87.6359, 41.9484]];
const route = { id: 'drive', mode: 'drive', provider: 'valhalla', coordinates, distanceMeters: measurePath(coordinates).distanceMeters, profile: { spans: [[0, 2, 48, 1]], signals: [1], density: [[0, 2, 15]] },
  waypoints: [{ latitude: 41.8789, longitude: -87.6359, label: 'Willis Tower' }, { latitude: 41.9484, longitude: -87.6359, label: 'Wrigley Field' }] };

async function fixture(t, preferences = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const phone = { id: 'ios:USB1', serial: 'USB1', platform: 'ios', name: 'Test phone', connection: 'usb', state: 'ready' };
  let clock = 0, devices = [phone];
  const calls = [], alerts = [], saved = [], data = defaults();
  Object.assign(data.preferences, preferences);
  const adapter = { status: async () => ({ available: true }), list: async () => devices, dispose: async () => {}, reset: async () => {},
    set: async (_device, point) => { calls.push(['set', point]); return {}; }, update: async (_device, point) => { calls.push(['update', point]); return {}; }, clear: async () => { calls.push(['clear']); } };
  const c = new Controller({ adapters: { ios: adapter }, store: { load: async () => structuredClone(data), save: async value => { saved.push(structuredClone(value)); } }, random: seededRandom(7), clock: () => clock, now: () => START + clock });
  c.on('alert', alert => alerts.push({ ...alert, at: START + clock }));
  await c.init(); c.usePlannedRoute(route);
  t.after(() => c.dispose({ restore: false }));
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  // Moves the clock in steps short enough for every timer to run on time.
  const advance = async (ms, step = 1000) => { for (let passed = 0; passed < ms; passed += step) { clock += step; t.mock.timers.tick(step); await settle(); } };
  const go = { deviceId: phone.id, routeId: 'drive', realistic: true, topSpeedMph: 70 };
  return { c, go, calls, alerts, saved, adapter, advance, settle, now: () => START + clock, jump: ms => { clock += ms; }, unplug: () => { devices = []; }, plug: () => { devices = [phone]; } };
}

test('leave at starts the route at that time and not before, using the motion it was timed with', async t => {
  const f = await fixture(t);
  await f.c.scheduleRoute({ ...f.go, leaveAt: START + 5 * MINUTE });
  const { schedule } = f.c.snapshot(), { motion } = f.c.scheduled;
  assert.deepEqual([schedule.leaveAt, schedule.routeId, schedule.label], [START + 5 * MINUTE, 'drive', 'Wrigley Field']);
  assert.ok(schedule.arriveAt > schedule.leaveAt + 10 * MINUTE);
  assert.ok(!JSON.stringify(f.saved).includes('schedule'), 'A schedule is never saved.');
  await f.advance(5 * MINUTE - 1000);
  assert.deepEqual(f.calls, [], 'The phone is not touched before the time.');
  await f.advance(2000);
  assert.equal(f.calls[0][0], 'set');
  assert.deepEqual([f.c.state.schedule, f.c.state.route.status, f.c.motion === motion], [null, 'running', true]);
});

test('arrive by leaves early enough for rush hour and gets there on time', async t => {
  const f = await fixture(t), arriveAt = START + 45 * MINUTE;
  await f.c.scheduleRoute({ ...f.go, arriveAt });
  const rush = f.c.state.schedule.leaveAt;
  assert.ok(Math.abs(f.c.state.schedule.arriveAt - arriveAt) < 30_000);
  await f.c.cancelSchedule();
  await f.c.updatePreferences({ rushHour: false });
  await f.c.scheduleRoute({ ...f.go, arriveAt });
  assert.ok(rush < f.c.state.schedule.leaveAt - MINUTE, 'Rush hour means leaving earlier.');
  await f.c.cancelSchedule();
  await f.c.updatePreferences({ rushHour: true });
  await f.c.scheduleRoute({ ...f.go, arriveAt });
  await f.advance(50 * MINUTE);
  assert.equal(f.c.state.route.status, 'completed');
  const arrived = f.alerts.find(alert => alert.type === 'arrived');
  assert.ok(Math.abs(arrived.at - arriveAt) < 2 * MINUTE, `Arrived ${(arrived.at - arriveAt) / 1000} s from the chosen time.`);
});

test('a phone that comes back within two minutes still starts; later than that it warns and never starts', async t => {
  const f = await fixture(t);
  await f.c.scheduleRoute({ ...f.go, leaveAt: START + MINUTE });
  f.unplug(); await f.c.scanDevices(); await f.c.scanDevices();
  await f.advance(90_000);
  assert.ok(f.c.state.schedule, 'Still waiting for the phone.');
  f.plug(); await f.c.scanDevices(); await f.advance(3000);
  assert.equal(f.c.state.route?.status, 'running');
  await f.c.stopLocation();

  f.calls.length = 0;
  await f.c.scheduleRoute({ ...f.go, leaveAt: f.now() + MINUTE });
  f.unplug(); await f.c.scanDevices(); await f.c.scanDevices();
  await f.advance(4 * MINUTE);
  f.plug(); await f.c.scanDevices(); await f.advance(MINUTE);
  assert.deepEqual([f.c.state.schedule, f.calls], [null, []]);
  assert.match(f.c.state.warning, /Wrigley Field didn't start at .* wasn't ready in time/);
  assert.equal(f.alerts.at(-1).title, 'Scheduled route didn\'t start');
});

test('a computer that sleeps through the start time does not start the route when it wakes', async t => {
  const f = await fixture(t);
  await f.c.scheduleRoute({ ...f.go, leaveAt: START + 5 * MINUTE });
  await f.c.suspend(); f.jump(60 * MINUTE); await f.c.resume();
  await f.advance(MINUTE);
  assert.deepEqual([f.c.state.schedule, f.calls.length], [null, 0]);
  assert.equal(f.alerts.at(-1).type, 'attention');
});

test('cancel, restore and starting now each drop the schedule', async t => {
  const f = await fixture(t), leaveAt = START + 5 * MINUTE;
  await f.c.scheduleRoute({ ...f.go, leaveAt });
  await f.c.cancelSchedule(); await f.advance(6 * MINUTE);
  assert.deepEqual(f.calls, []);
  await f.c.scheduleRoute({ ...f.go, leaveAt: f.now() + MINUTE });
  await f.c.stopLocation();
  assert.equal(f.c.state.schedule, null);
  await f.c.scheduleRoute({ ...f.go, leaveAt: f.now() + MINUTE });
  await f.c.startRoute(f.go);
  assert.deepEqual([f.c.state.schedule, f.c.state.route.status], [null, 'running']);
  await assert.rejects(f.c.scheduleRoute({ ...f.go, leaveAt: f.now() + MINUTE }), /Restore real location before starting another route/);
});

test('a schedule refuses impossible times and changes that would break it', async t => {
  const f = await fixture(t), leaveAt = START + 5 * MINUTE;
  for (const times of [{}, { leaveAt, arriveAt: leaveAt }, { leaveAt: '17:00' }]) await assert.rejects(f.c.scheduleRoute({ ...f.go, ...times }), /Choose a time to leave or a time to arrive/);
  for (const time of [START, START - MINUTE, START + 25 * 60 * MINUTE]) await assert.rejects(f.c.scheduleRoute({ ...f.go, leaveAt: time }), /within the next 24 hours/);
  await assert.rejects(f.c.scheduleRoute({ ...f.go, arriveAt: START + 2 * MINUTE }), /you'd have to leave at .* which has passed/);
  await assert.rejects(f.c.scheduleRoute({ ...f.go, deviceId: 'ios:OTHER', leaveAt }), /no longer connected/);
  assert.equal(f.c.state.schedule, null);
  await f.c.scheduleRoute({ ...f.go, leaveAt });
  await assert.rejects(f.c.planRoute(route.waypoints), /Cancel the scheduled start first/);
  await assert.rejects(f.c.startWander({ deviceId: f.go.deviceId, latitude: 41.88, longitude: -87.63, radiusMeters: 200 }), /Cancel the scheduled start first/);
  for (const change of [{ rushHour: false }, { travelGuardrails: false }]) await assert.rejects(f.c.updatePreferences(change), /Cancel the scheduled start first/);
  await assert.rejects(f.c.updatePreferences({ rushHour: 'yes' }), /Invalid typical traffic/);
  await assert.rejects(f.c.applyLocation({ deviceId: f.go.deviceId, latitude: 41.7868, longitude: -87.7522 }), /starts too far from this place/);
  await f.c.applyLocation({ deviceId: f.go.deviceId, latitude: 41.8789, longitude: -87.6359 });
  assert.ok(f.c.state.schedule, 'Holding a place near the start keeps the schedule.');
});

test('turning typical traffic off changes a drive in progress', async t => {
  const f = await fixture(t);
  await f.advance(90 * MINUTE, 30_000);
  await f.c.startRoute(f.go);
  const rush = f.c.state.route.remainingSeconds;
  await f.c.updatePreferences({ rushHour: false });
  assert.ok(f.c.state.route.remainingSeconds < rush * 0.9);
  await f.c.updatePreferences({ rushHour: true });
  assert.ok(Math.abs(f.c.state.route.remainingSeconds - rush) < 1);
});

test('arrive by covers a whole trip, stays and later rush hour included', async t => {
  const f = await fixture(t), [home, middle, end] = coordinates, stop = ([longitude, latitude], label, more = {}) => ({ latitude, longitude, label, ...more });
  const leg = (from, to, more) => ({ mode: 'drive', provider: 'valhalla', from, to, coordinates: [coordinates[from], coordinates[to]], distanceMeters: measurePath([coordinates[from], coordinates[to]]).distanceMeters, waypoints: [], profile: { spans: [[0, 1, 48, 1]], signals: [], density: [[0, 1, 15]] }, ...more });
  const stops = [stop(home, 'Willis Tower'), stop(middle, 'Lincoln Park', { stayMinutes: 20 }), stop(end, 'Wrigley Field')];
  f.c.usePlannedRoute({ id: 'trip', kind: 'trip', mode: 'drive', provider: 'trip', coordinates, distanceMeters: route.distanceMeters, waypoints: stops, stops, legs: [leg(0, 1, { stay: 1 }), leg(1, 2)] });
  const go = { ...f.go, routeId: 'trip', speeds: { drive: 70 } }, arriveAt = START + 80 * MINUTE;
  await f.c.scheduleRoute({ ...go, arriveAt });
  const { leaveAt } = f.c.state.schedule;
  // The stay is 20 minutes, and the drive takes almost 10 at the limit without any traffic or stops.
  assert.ok(leaveAt > START && leaveAt < arriveAt - 30 * MINUTE);
  await f.advance(leaveAt - f.now() + 5 * MINUTE);
  const rush = f.c.state.route.remainingSeconds;
  await f.c.updatePreferences({ rushHour: false });
  assert.ok(f.c.state.route.remainingSeconds < rush - 60, 'The switch reaches every leg.');
  await f.c.updatePreferences({ rushHour: true });
  assert.ok(Math.abs(f.c.state.route.remainingSeconds - rush) < 5);
  await f.advance(80 * MINUTE - (f.now() - START) + 5 * MINUTE);
  const arrived = f.alerts.find(alert => alert.type === 'arrived');
  assert.ok(Math.abs(arrived.at - arriveAt) < 3 * MINUTE, `Arrived ${(arrived.at - arriveAt) / 1000} s from the chosen time.`);
});
