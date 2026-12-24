import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Router, normalizeRoute, encodePolyline } from '../backend/routing.mjs';
import { RouteLibrary, UnfinishedRoute } from '../backend/library.mjs';
import { Controller } from '../backend/controller.mjs';
import { Airports } from '../backend/airports.mjs';
import { defaults } from '../backend/store.mjs';
import { seededRandom } from '../backend/motion.mjs';
import { distanceBetween } from '../backend/geo.mjs';
import { createRouteMotion, estimateRoute, isTrip, restorePosition, savePosition } from '../backend/trips.mjs';

const meters = (a, b) => distanceBetween([a.longitude, a.latitude], [b.longitude, b.latitude]);
const at = (latitude, longitude, label, extra = {}) => ({ latitude, longitude, label, ...extra });
const cafe = at(41.90, -87.63, 'Cafe'), park = at(41.905, -87.63, 'Park'), pier = at(41.92, -87.63, 'Pier');
const json = body => new Response(JSON.stringify(body));

// Roads run 20 m east of every stop, so trips have to walk between a pin and its road.
function fakeRouter({ edges = [], airports = null } = {}) {
  const calls = [];
  let time = 0;
  const router = new Router({ now: () => time, wait: async ms => { time += ms; }, random: () => 0.5, airports, fetcher: async (url, options) => {
    const body = JSON.parse(options.body), kind = url.split('/').at(-1);
    calls.push({ kind, body });
    if (kind === 'locate') return json([{ edges: typeof edges === 'function' ? edges(body.locations[0]) : edges }]);
    if (kind === 'route') return json({ trip: { status: 0, summary: { length: 1, time: 60 }, legs: [{ shape: encodePolyline(body.locations.map(p => [p.lon + 0.00024, p.lat])) }] } });
    return json({ shape: body.encoded_polyline, edges: [] });
  } });
  return { router, calls };
}
const mixed = [cafe, { ...park, mode: 'walk', stayMinutes: 20 }, { ...pier, mode: 'drive' }];
const play = (motion, limit = 200_000) => {
  let seconds = 0, largest = 0, previous = null, last;
  const modes = [], stays = [];
  while (!motion.done && seconds < limit) {
    last = motion.step(1); seconds++;
    if (previous && last.mode !== 'fly') largest = Math.max(largest, meters(previous, last.point));
    if (modes.at(-1) !== last.mode) modes.push(last.mode);
    if (last.staying) stays.push(last.point);
    previous = last.point;
  }
  return { seconds, largest, modes, stays, last };
};

test('one travel mode without stays is still an ordinary route', async () => {
  assert.equal(isTrip([cafe, park, pier], 'drive'), false);
  assert.equal(isTrip([cafe, { ...park, stayMinutes: 5 }, pier], 'drive'), true);
  assert.equal(isTrip([cafe, park, { ...pier, mode: 'walk' }], 'drive'), true);
  assert.equal(isTrip([{ ...cafe, stayMinutes: 5 }, { ...pier, stayMinutes: 5 }], 'drive'), false, 'The start and destination have no stay.');
  const { router, calls } = fakeRouter();
  const route = await router.plan([cafe, park, pier], { mode: 'drive' });
  assert.equal(route.kind, undefined); assert.equal(route.mode, 'drive');
  assert.equal(calls[0].body.locations.length, 3);
});

test('a trip starts, stays and ends at its pins, and never jumps between legs', async () => {
  const { router } = fakeRouter();
  const trip = await router.plan(mixed);
  assert.equal(trip.kind, 'trip');
  assert.deepEqual(trip.legs.filter(leg => leg.provider !== 'link').map(leg => leg.mode), ['walk', 'drive']);
  assert.deepEqual(trip.coordinates[0], [cafe.longitude, cafe.latitude]);
  assert.deepEqual(trip.coordinates.at(-1), [pier.longitude, pier.latitude]);
  for (let i = 1; i < trip.legs.length; i++) assert.ok(distanceBetween(trip.legs[i - 1].coordinates.at(-1), trip.legs[i].coordinates[0]) < 1.5);
  const motion = createRouteMotion(trip, { realistic: true, random: seededRandom(4) }), expected = motion.remainingSeconds();
  const { seconds, largest, modes, stays, last } = play(motion);
  assert.deepEqual(modes, ['walk', 'drive', 'walk']);
  assert.ok(Math.abs(stays.length - 1200) <= 1, `${stays.length} seconds at the stop`);
  assert.ok(stays.every(point => meters(point, park) < 30), 'The phone stays at the pin.');
  assert.ok(largest < 45, `largest step ${largest}`);
  assert.ok(Math.abs(seconds - expected) < expected * 0.1, `${seconds} played, ${expected} expected`);
  assert.equal(last.distance, trip.distanceMeters);
  assert.ok(meters(last.point, pier) < 1);
});

test('trip estimates add every leg and stay, and pass each leg its own start time', async () => {
  const { router } = fakeRouter();
  const trip = await router.plan(mixed), estimate = estimateRoute(trip, { realistic: true });
  assert.equal(estimate.staySeconds, 1200);
  assert.ok(Math.abs(estimate.legs.reduce((sum, leg) => sum + leg.seconds + leg.staySeconds, 0) - estimate.seconds) < 1e-6);
  const drive = trip.legs.findIndex(leg => leg.mode === 'drive');
  assert.ok(estimate.legs[drive].startSeconds > 1200);
  const slower = estimateRoute(trip, { realistic: true, speeds: { walk: 1.5 } });
  assert.ok(slower.seconds > estimate.seconds + 60);
});

test('a flight in a trip is reached by a public road and a walk to the gate', async () => {
  const airports = new Airports(new URL('../resources/airports/airports.bin', import.meta.url));
  const edge = (lat, lon, use, classification, destination_only) => ({ correlated_lat: lat, correlated_lon: lon, inbound_reach: 100, outbound_reach: 100, edge: { classification: { use, classification }, destination_only } });
  // The nearer road is airside, so it must be ignored.
  const { router, calls } = fakeRouter({ airports, edges: ({ lat, lon }) => [edge(lat, lon + 0.0001, 'service_road', 'service_other', true), edge(lat, lon + 0.002, 'road', 'unclassified', false)] });
  const phx = at(33.4352, -111.998, 'Phoenix airport'), bur = at(34.1977, -118.356, 'Burbank airport');
  const trip = await router.plan([at(33.4484, -112.074, 'Hotel'), { ...phx, mode: 'drive' }, { ...bur, mode: 'fly' }, { ...at(34.18, -118.31, 'House'), mode: 'drive' }]);
  const flight = trip.legs.find(leg => leg.mode === 'fly');
  assert.equal(flight.profile.flights[0].departure.airport, 'PHX');
  const curb = calls.find(call => call.kind === 'route').body.locations.at(-1);
  assert.ok(Math.abs(curb.lon - (flight.coordinates[0][0] + 0.002)) < 1e-5);
  assert.deepEqual(trip.legs[trip.legs.indexOf(flight) - 1].provider, 'link');
  assert.deepEqual(trip.legs[trip.legs.indexOf(flight) - 1].coordinates.at(-1), flight.coordinates[0]);
  const { modes } = play(createRouteMotion(trip, { realistic: true, gateMinutes: 30, random: seededRandom(2) }));
  assert.deepEqual(modes, ['walk', 'drive', 'walk', 'fly', 'walk', 'drive', 'walk']);
});

test('planning again asks only for the legs that changed, a second apart', async () => {
  const { router, calls } = fakeRouter();
  await router.plan(mixed);
  const first = calls.length;
  await router.plan([cafe, { ...park, mode: 'walk', stayMinutes: 5 }, { ...pier, mode: 'drive' }]);
  assert.equal(calls.length, first, 'A different stay needs no request.');
  await router.plan([cafe, { ...park, mode: 'walk' }, { ...pier, mode: 'bike' }]);
  assert.deepEqual(calls.slice(first).map(call => call.kind), ['route', 'trace_attributes']);
});

test('parking prefers a nearby car park, uses the street at a house, and says when there is neither', async () => {
  const edge = (away, use, classification = 'service_other', reach = 100) => ({ correlated_lat: cafe.latitude + away / 111195, correlated_lon: cafe.longitude, inbound_reach: reach, outbound_reach: reach, edge: { classification: { use, classification } } });
  const find = edges => fakeRouter({ edges }).router.parking(cafe);
  const lot = await find([edge(20, 'road', 'primary'), edge(60, 'parking_aisle'), edge(10, 'parking_aisle', 'service_other', 0)]);
  assert.equal(lot.label, 'Parking near Cafe'); assert.ok(Math.abs(meters(lot, cafe) - 60) < 1); assert.equal(lot.parking, true);
  assert.equal((await find([edge(15, 'road', 'residential'), edge(250, 'parking_aisle')])).label, 'Street parking near Cafe');
  await assert.rejects(find([edge(10, 'road', 'motorway'), edge(350, 'parking_aisle')]), /No parking or side street found within 300 m of Cafe/);
});

test('trip input is checked before planning', async () => {
  const { router } = fakeRouter();
  await assert.rejects(router.plan([cafe, { ...park, stayMinutes: 2000 }, pier]), /up to 24 hours/);
  await assert.rejects(router.plan([cafe, { ...park, stayMinutes: 1.5 }, pier]), /whole minutes/);
  await assert.rejects(router.plan(Array(25).fill(cafe)), /between 2 and 24 route stops/);
  await assert.rejects(router.plan([cafe, { ...park, mode: 'walk' }, { ...pier, mode: 'fly' }]), /Stop 2 to stop 3: Flight stops must be at least 20 km apart\. Move stop 3 farther from stop 2/);
});

test('saved trips reload exactly, beside routes saved by older versions', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wraith-trips-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'routes.json');
  const old = { id: 'old', name: 'Old drive', savedAt: '2026-10-01T00:00:00.000Z', mode: 'drive', provider: 'valhalla', waypoints: [cafe, pier], coordinates: [[-87.63, 41.9], [-87.63, 41.92]], profile: { spans: [] } };
  await writeFile(file, JSON.stringify({ schemaVersion: 1, routes: [old] }));
  const library = new RouteLibrary(file); await library.load();
  const trip = await fakeRouter().router.plan(mixed);
  await library.save(trip, 'Coffee run');
  const stored = JSON.parse(await readFile(file, 'utf8')).routes[0];
  assert.equal(stored.coordinates, undefined, 'An older Wraith must skip a trip, not drive it.');
  const again = new RouteLibrary(file); await again.load();
  assert.equal(again.warning, null);
  assert.deepEqual(again.list().map(({ name, kind, stops }) => [name, kind, stops]), [['Coffee run', 'trip', 3], ['Old drive', undefined, 2]]);
  const loaded = again.get(again.list()[0].id);
  assert.deepEqual(loaded.coordinates, trip.coordinates); assert.deepEqual(loaded.stops, trip.stops);
});

test('a damaged trip is refused', async () => {
  const trip = await fakeRouter().router.plan(mixed), broken = change => { const copy = structuredClone(trip); change(copy); return () => normalizeRoute(copy); };
  assert.equal(normalizeRoute(structuredClone(trip)).distanceMeters, trip.distanceMeters);
  assert.throws(broken(copy => copy.legs.splice(1, 1)), /Invalid trip/, 'A missing leg would make the phone jump.');
  assert.throws(broken(copy => { copy.legs[0].from = 1; }), /Invalid trip/);
  assert.throws(broken(copy => { copy.stops[1].stayMinutes = 0; }), /Invalid trip/);
  assert.throws(broken(copy => { copy.legs[0] = structuredClone(trip); }), /Invalid trip/);
});

test('a saved position restores the leg, the distance and what is left of a stay', async () => {
  const trip = await fakeRouter().router.plan(mixed), options = { realistic: true, random: seededRandom(4) };
  const motion = createRouteMotion(trip, options);
  while (!motion.staying) motion.step(1);
  for (let i = 0; i < 600; i++) motion.step(1);
  const saved = JSON.parse(JSON.stringify(savePosition(motion)));
  const resumed = restorePosition(createRouteMotion(trip, options), saved);
  assert.equal(resumed.staying, true); assert.equal(resumed.dwell, motion.dwell); assert.equal(resumed.distance, motion.distance);
  assert.ok(play(resumed).seconds > 600);
});

async function fixture(t, { dir, preferences = {} } = {}) {
  const phone = { id: 'ios:1', serial: '1', platform: 'ios', name: 'Test phone', connection: 'usb', state: 'ready' };
  let clock = 0;
  const sent = [], data = defaults(); Object.assign(data.preferences, preferences);
  const adapter = { status: async () => ({ available: true }), list: async () => [phone], dispose: async () => {}, clear: async () => {}, reset: async () => {},
    set: async (_, point) => { sent.push(point); return {}; }, update: async (_, point) => { sent.push(point); return {}; } };
  const { router } = fakeRouter();
  const c = new Controller({ adapters: { ios: adapter }, store: { load: async () => structuredClone(data), save: async () => {} }, unfinished: dir ? new UnfinishedRoute(dir) : null, router, random: seededRandom(9), clock: () => clock, now: () => Date.parse('2026-12-23T12:00:00Z') + clock });
  await c.init();
  t.after(() => c.dispose({ restore: false }));
  const tick = async (seconds, until = () => false) => { for (let i = 0; i < seconds && !until(); i++) { clock += 1000; await c.tickRoute(); } };
  const start = async () => { const trip = await c.planRoute({ waypoints: mixed, mode: 'drive' }); await c.startRoute({ deviceId: phone.id, routeId: trip.id, realistic: true, speeds: { walk: 3, drive: 60 } }); return trip; };
  return { c, phone, sent, tick, start };
}

test('the controller plays a whole trip, showing each leg and stay, and holds the destination', async t => {
  const { c, tick, start, sent } = await fixture(t);
  await start();
  assert.equal(c.state.route.kind, 'trip'); assert.equal(c.state.route.mode, 'walk');
  await tick(3000, () => c.state.route.staying);
  assert.match(c.state.route.message, /^Staying at Park\./);
  await c.updateRouteOptions({ topSpeedMph: 2 });
  assert.equal(c.state.route.speeds.walk, 2); assert.equal(c.state.route.speeds.drive, 60, 'Only the current way of travelling changes.');
  await tick(3000, () => c.state.route.mode === 'drive');
  assert.equal(c.state.route.topSpeedMph, 60); assert.match(c.state.route.message, /^Driving to Pier\./);
  await c.pauseRoute(); const held = sent.at(-1); await c.resumeRoute();
  await tick(1); assert.ok(meters(held, sent.at(-1)) < 30, 'Resuming carries on from the held point.');
  await tick(3000, () => c.state.route.status === 'completed');
  assert.equal(c.state.route.status, 'completed'); assert.ok(meters(sent.at(-1), pier) < 1);
});

test('guardrails apply to every leg of a trip', async t => {
  const { c, phone } = await fixture(t);
  const trip = await c.planRoute({ waypoints: mixed, mode: 'drive' });
  await c.startRoute({ deviceId: phone.id, routeId: trip.id, realistic: true, speeds: { walk: 8, drive: 6 } });
  assert.equal(c.state.route.speeds.walk, 4.5); assert.equal(c.state.route.speeds.drive, 18);
});

test('closing Wraith mid-trip offers to continue, and moves nothing until asked', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wraith-unfinished-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const first = await fixture(t, { dir });
  await first.start(); await first.tick(5000, () => first.c.state.route.mode === 'drive'); await first.tick(30);
  await first.c.stopLocation({ keepRoute: true }); await first.c.dispose({ restore: false });
  const stopped = first.sent.at(-1);
  const second = await fixture(t, { dir });
  assert.equal(second.c.state.unfinished.name, 'Trip to Pier'); assert.equal(second.sent.length, 0);
  await second.c.continueUnfinished({ deviceId: second.phone.id });
  assert.ok(meters(second.sent[0], stopped) < 40); assert.equal(second.c.state.route.mode, 'drive'); assert.equal(second.c.state.unfinished, null);
  await second.tick(3000, () => second.c.state.route.status === 'completed');
  assert.ok(meters(second.sent.at(-1), pier) < 1);
  await second.c.dispose({ restore: false });
  assert.equal((await fixture(t, { dir })).c.state.unfinished, null, 'A finished trip is not offered again.');
});

test('restoring the real location or discarding ends the offer to continue', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wraith-unfinished-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const run = async end => { const f = await fixture(t, { dir }); await f.start(); await f.tick(20); await f.c.stopLocation(end); await f.c.dispose({ restore: false }); };
  await run(); assert.equal((await fixture(t, { dir })).c.state.unfinished, null);
  await run({ keepRoute: true });
  const next = await fixture(t, { dir }); assert.ok(next.c.state.unfinished);
  await next.c.discardUnfinished(); await next.c.dispose({ restore: false });
  assert.equal((await fixture(t, { dir })).c.state.unfinished, null);
  await assert.rejects(next.c.continueUnfinished({ deviceId: 'ios:1' }), /no unfinished route/);
});

test('a finished trip restores at its end instead of replaying the last leg', async () => {
  const trip = await fakeRouter().router.plan([cafe, { ...park, mode: 'walk', stayMinutes: 1 }, { ...pier, mode: 'drive' }], { mode: 'walk' });
  const motion = createRouteMotion(trip, { realistic: true, seed: 1 });
  while (!motion.done) motion.step(10);
  const resumed = restorePosition(createRouteMotion(trip, { realistic: true, seed: 1 }), savePosition(motion));
  assert.ok(Math.abs(resumed.distance - motion.distance) < 1);
  resumed.step(1);
  assert.equal(resumed.done, true);
});
