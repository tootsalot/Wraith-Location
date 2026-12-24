import test from 'node:test';
import assert from 'node:assert/strict';
import { Router, normalizeRoute, measurePath, pointAlong, distanceBetween, ROUTE_SPEED_MPS, encodePolyline, decodePolyline } from '../backend/routing.mjs';
import { Controller } from '../backend/controller.mjs';
import { defaults } from '../backend/store.mjs';
import { seededRandom } from '../backend/motion.mjs';

const close = (a, b, epsilon = 0.001) => assert.ok(Math.abs(a - b) < epsilon, `${a} differs from ${b}`);
const path = measurePath([[0, 0], [0.001, 0], [0.001, 0.001]]);
const plan = { id: 'road', coordinates: path.coordinates, distanceMeters: path.distanceMeters, durationSeconds: path.distanceMeters / ROUTE_SPEED_MPS, waypoints: [{latitude: 0, longitude: 0, label: 'Start'}, {latitude: 0.001, longitude: 0.001, label: 'End'}] };

test('45 mph advances 20.1168 metres each second along segments, including corners', () => {
  close(ROUTE_SPEED_MPS, 20.1168, 1e-12);
  const before = pointAlong(path, ROUTE_SPEED_MPS * 5);
  assert.equal(before.latitude, 0);
  close(distanceBetween([0, 0], [before.longitude, before.latitude]), 100.584);
  const after = pointAlong(path, ROUTE_SPEED_MPS * 6);
  close(after.longitude, 0.001, 1e-9);
  close(path.cumulative[1] + distanceBetween([0.001, 0], [after.longitude, after.latitude]), 120.7008);
  assert.deepEqual(pointAlong(path, 10000), {latitude: 0.001, longitude: 0.001});
});
test('duplicate points, start clamp, and dateline crossing do not create jumps', () => {
  const repeated = measurePath([[0, 0], [0, 0], [0.001, 0]]);
  assert.deepEqual(pointAlong(repeated, -100), {latitude: 0, longitude: 0});
  close(pointAlong(repeated, repeated.distanceMeters / 2).longitude, 0.0005, 1e-9);
  const dateline = measurePath([[179.999, 0], [-179.999, 0]]);
  close(Math.abs(pointAlong(dateline, dateline.distanceMeters / 2).longitude), 180, 1e-9);
  assert.throws(() => measurePath([[0, 0], [0, 0]]), /different/);
  for (const coordinates of [[], [[0, 0], [181, 0]], [[0, 0], [0, NaN]], [[0, 0], ['1', 0]]]) assert.throws(() => measurePath(coordinates));
});
const valhallaRoute = {trip: {status: 0, summary: {length: 0.22, time: 30}, legs: [{shape: encodePolyline(path.coordinates)}]}};
const valhallaAttributes = {shape: encodePolyline(path.coordinates), edges: [
  {begin_shape_index: 0, end_shape_index: 1, speed_limit: 48, speed: 40, end_node: {traffic_signal: true}},
  {begin_shape_index: 1, end_shape_index: 2, speed: 30, traffic_signal: false},
]};
const json = body => new Response(JSON.stringify(body));

test('polyline6 encoding round-trips route geometry', () => {
  const coordinates = [[-87.6298, 41.8781], [-87.623301, 41.882705], [179.999999, -0.000001]];
  assert.deepEqual(decodePolyline(encodePolyline(coordinates)), coordinates);
});
test('Valhalla plans ordered stops with posted limits, estimated speeds and traffic signals', async () => {
  const calls = [], waits = [];
  const router = new Router({now: () => 1000, wait: async ms => waits.push(ms), fetcher: async (url, options) => {
    calls.push([url, JSON.parse(options.body)]);
    return json(url.endsWith('/route') ? valhallaRoute : valhallaAttributes);
  }});
  const result = await router.plan(plan.waypoints, {mode: 'bike'});
  assert.equal(calls.length, 2);
  assert.match(calls[0][0], /valhalla1\.openstreetmap\.de\/route$/);
  assert.equal(calls[0][1].costing, 'bicycle');
  assert.deepEqual(calls[0][1].locations.map(l => [l.lat, l.lon, l.search_cutoff]), [[0, 0, 1000], [0.001, 0.001, 1000]]);
  assert.match(calls[1][0], /trace_attributes$/);
  assert.equal(calls[1][1].shape_match, 'edge_walk');
  assert.ok(waits[0] >= 1000, 'Requests to the public server are spaced by a second.');
  assert.equal(result.provider, 'valhalla'); assert.equal(result.mode, 'bike');
  assert.deepEqual(result.profile.spans, [[0, 1, 48, 1], [1, 2, 30, 0]]);
  assert.deepEqual(result.profile.signals, [1]);
  close(result.distanceMeters, path.distanceMeters);
  assert.ok(result.durationSeconds > 0);
  await assert.rejects(router.plan(plan.waypoints), /Wait a second/);
  assert.equal(calls.length, 2);
});
test('missing Valhalla road attributes keep the route with an estimated speed', async () => {
  const router = new Router({wait: async () => {}, fetcher: async url => url.endsWith('/route') ? json(valhallaRoute) : new Response('busy', {status: 503})});
  const result = await router.plan(plan.waypoints);
  assert.equal(result.provider, 'valhalla');
  assert.deepEqual(result.profile.spans, [[0, 2, 29, 0]]);
  assert.equal(result.profile.signals, undefined);
});
test('OSRM is the fallback when Valhalla is unavailable, with recovered limits for drivers', async () => {
  for (const [mode, host] of [['drive', 'router.project-osrm.org'], ['walk', 'routing.openstreetmap.de/routed-foot']]) {
    const calls = [];
    const router = new Router({wait: async () => {}, fetcher: async url => {
      calls.push(url);
      if (url.includes('valhalla')) return new Response('down', {status: 502});
      return json({code: 'Ok', routes: [{geometry: {type: 'LineString', coordinates: path.coordinates}, legs: [{annotation: {speed: [10.7, 0]}}]}]});
    }});
    const result = await router.plan(plan.waypoints, {mode});
    const url = new URL(calls[1]);
    assert.ok(calls[1].includes(host), calls[1]);
    assert.match(url.pathname, /driving\/0,0;0.001,0.001/);
    assert.equal(url.searchParams.get('overview'), 'full');
    assert.equal(url.searchParams.get('annotations'), 'speed');
    assert.equal(result.provider, 'osrm');
    // 10.7 m/s is OSRM's 80% of a 30 mph street.
    assert.deepEqual(result.profile.spans, mode === 'drive' ? [[0, 1, 48, 0]] : []);
  }
});
test('no-route, HTTP, malformed response and invalid stops fail without a straight-line fallback', async () => {
  for (const response of [new Response('', {status: 503}), new Response('{'), new Response(JSON.stringify({code: 'NoRoute'})), new Response(JSON.stringify({code: 'Ok', routes: [{geometry: {type: 'LineString', coordinates: [[0, 0], [0, 91]]}}]}))]) {
    await assert.rejects(new Router({fetcher: async () => response}).plan(plan.waypoints));
  }
  const router = new Router({fetcher: () => assert.fail('Invalid stops reached the network')});
  for (const stops of [null, [], [plan.waypoints[0]], Array(13).fill(plan.waypoints[0]), [{latitude: 91, longitude: 0}, plan.waypoints[1]]]) await assert.rejects(router.plan(stops));
});

async function fixture(t, platform = 'ios', connection = 'usb') {
  const phone = { id: `${platform}:USB123`, serial: 'USB123', platform, name: 'Test phone', connection, state: 'ready' };
  let timestamp = 0, devices = [phone];
  const calls = [], data = defaults(); data.preferences.connection = connection;
  const store = {load: async () => structuredClone(data), save: async value => { calls.push(['persist']); Object.assign(data, structuredClone(value)); }};
  const adapter = {status: async () => ({available: true}), list: async () => devices,
    set: async (device, point) => { calls.push(['set', device.id, {...point}]); return {}; },
    update: async (device, point) => { calls.push(['update', device.id, {...point}]); return {}; },
    clear: async () => calls.push(['clear']), reset: async () => calls.push(['reset']), dispose: async () => {}};
  const c = new Controller({adapters: {[platform]: adapter}, store, router: {plan: async () => structuredClone(plan)}, clock: () => timestamp, now: () => Date.parse('2026-09-13T12:00:00Z') + timestamp});
  await c.init(); await c.planRoute(plan.waypoints);
  t.after(() => c.dispose({restore: false}));
  const start = () => c.startRoute({deviceId: phone.id, routeId: plan.id});
  return {c, phone, adapter, calls, data, start, advance: ms => { timestamp += ms; }, disconnect: () => {devices = [];}, reconnect: () => {devices = [phone];}, replace: () => {devices = [{...phone, id: `${platform}:SECOND`, serial: 'SECOND'}];}};
}

for (const connection of ['usb', 'wifi']) for (const platform of ['ios', 'android']) test(`${platform} ${connection} route sends one point per second, preserves session, and holds exact endpoint`, async t => {
  const f = await fixture(t, platform, connection); await f.start();
  const id = f.c.state.session.id; f.calls.length = 0;
  for (let second = 1; second <= 12; second++) { f.advance(1000); await f.c.tickRoute(); }
  assert.equal(f.c.state.route.status, 'completed');
  const updates = f.calls.filter(c => c[0] === 'update');
  assert.equal(updates.length, 12);
  assert.ok(updates.every(c => c[1] === f.phone.id && c[2].sessionId === id));
  close(distanceBetween([0, 0], [updates[0][2].longitude, updates[0][2].latitude]), ROUTE_SPEED_MPS);
  assert.equal(f.c.state.session.latitude, 0.001); assert.equal(f.c.state.session.longitude, 0.001);
  assert.equal(f.c.state.busy, false); assert.equal(f.c.state.session.status, 'active');
  assert.equal(f.calls.filter(c => c[0] === 'persist').length, 1, 'Only arrival journals, not every tick');
  await f.c.tickRoute(); assert.equal(f.calls.filter(c => c[0] === 'update').length, 12);
  await f.c.stopLocation(); assert.equal(f.c.state.route, null); assert.equal(f.c.state.session, null);
});
test('backend timer sends updates independently of renderer events', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = await fixture(t); await f.start();
  for (let i = 0; i < 6; i++) { f.advance(1000); t.mock.timers.tick(1000); await new Promise(resolve => setImmediate(resolve)); }
  assert.equal(f.calls.filter(c => c[0] === 'update').length, 6);
});
test('pause holds location and resume excludes paused time from speed', async t => {
  const f = await fixture(t); await f.start();
  f.advance(1000); await f.c.tickRoute();
  await f.c.pauseRoute(); const point = {...f.c.state.route.point};
  f.advance(60000); await f.c.tickRoute(); assert.deepEqual(f.c.state.route.point, point);
  await f.c.resumeRoute(); f.advance(1000); await f.c.tickRoute();
  close(f.c.state.route.traveledMeters, ROUTE_SPEED_MPS * 2);
});
test('disconnect and sleep pause progress; reconnect holds the last point until Resume is pressed', async t => {
  const f = await fixture(t); await f.start(); f.advance(1000); await f.c.tickRoute();
  await f.c.sessionEnded({deviceId: f.phone.id, error: 'Cable removed'});
  f.disconnect(); f.advance(30000); await f.c.scanDevices(); await f.c.tickRoute();
  assert.equal(f.c.state.route.status, 'paused'); close(f.c.state.route.traveledMeters, ROUTE_SPEED_MPS);
  f.reconnect(); await f.c.scanDevices();
  assert.equal(f.c.state.session.status, 'active'); assert.equal(f.c.state.route.status, 'paused');
  await f.c.resumeRoute(); f.advance(1000); await f.c.tickRoute(); close(f.c.state.route.traveledMeters, 2 * ROUTE_SPEED_MPS);
  await f.c.suspend(); f.advance(30000); await f.c.resume();
  assert.equal(f.c.state.route.status, 'paused'); close(f.c.state.route.traveledMeters, 2 * ROUTE_SPEED_MPS);
});
test('failed initial route can resume through manual reconnect, without getting stuck', async t => {
  const f = await fixture(t); const set = f.adapter.set;
  f.adapter.set = async () => {throw new Error('USB lost');};
  await assert.rejects(f.start()); assert.equal(f.c.state.route.status, 'paused');
  f.adapter.set = set; await f.c.resumeRoute(); assert.equal(f.c.state.route.status, 'running');
});
test('slow transport and long scheduling stalls pause instead of queueing or jumping', async t => {
  const f = await fixture(t); await f.start();
  let finish; f.adapter.update = () => new Promise(resolve => {finish = resolve;});
  f.advance(1000); const tick = f.c.tickRoute();
  await f.c.tickRoute(); // No concurrent write.
  f.advance(1500); finish({}); await tick;
  assert.equal(f.c.state.route.status, 'paused'); close(f.c.state.route.traveledMeters, ROUTE_SPEED_MPS);
  await f.c.resumeRoute(); f.advance(60000); await f.c.tickRoute();
  assert.equal(f.c.state.route.status, 'paused'); close(f.c.state.route.traveledMeters, ROUTE_SPEED_MPS);
});
test('Restore waits for an in-flight update, then clears without a late restart', async t => {
  const f = await fixture(t); await f.start(); let finish;
  f.adapter.update = () => new Promise(resolve => {finish = resolve;});
  f.advance(1000); const tick = f.c.tickRoute(); const stop = f.c.stopLocation();
  assert.ok(!f.calls.some(c => c[0] === 'clear')); finish({});
  await Promise.all([tick, stop]);
  assert.equal(f.c.state.session, null); assert.equal(f.c.state.route, null); assert.equal(f.c.routeTimer, null);
});
test('failed update or late acknowledgement cannot hide transport loss, and a new phone never receives the route', async t => {
  const f = await fixture(t); await f.start();
  f.adapter.update = async () => {await f.c.sessionEnded({deviceId: f.phone.id, error: 'Lost USB'}); return {};};
  f.advance(1000); await f.c.tickRoute();
  assert.equal(f.c.state.session.status, 'waiting'); assert.equal(f.c.state.route.status, 'paused');
  f.replace(); await f.c.scanDevices();
  assert.equal(f.c.state.route, null); assert.equal(f.c.state.session, null);
  assert.equal(f.calls.filter(c => c[0] === 'set').length, 1);
});
test('unplanned routes and changed endpoints cannot bypass route planning', async t => {
  const f = await fixture(t);
  await assert.rejects(f.c.startRoute({deviceId: f.phone.id, routeId: 'other'}), /Plan the route/);
  await f.start(); await assert.rejects(f.c.planRoute(plan.waypoints), /restore real location/);
  await assert.rejects(f.start(), /Restore real location/);
});

test('arrival unlocks planning, another route and fixed locations without restoring real location', async t => {
  const f = await fixture(t); await f.start();
  for (let second = 1; second <= 12; second++) { f.advance(1000); await f.c.tickRoute(); }
  assert.equal(f.c.state.route.status, 'completed');
  assert.match(f.c.state.route.message, /Plan another route/);
  assert.equal((await f.c.planRoute({waypoints: plan.waypoints, mode: 'drive'})).id, plan.id);
  await f.c.startRoute({deviceId: f.phone.id, routeId: plan.id});
  assert.equal(f.c.state.route.status, 'running');
  assert.equal(f.c.state.session.status, 'active');
  for (let second = 1; second <= 12; second++) { f.advance(1000); await f.c.tickRoute(); }
  await f.c.applyLocation({deviceId: f.phone.id, latitude: 0.002, longitude: 0.002, label: 'Fixed after arrival'});
  assert.equal(f.c.state.route, null);
  assert.equal(f.c.state.session.label, 'Fixed after arrival');
  assert.equal(f.calls.filter(c => c[0] === 'clear').length, 0, 'The phone never jumped back to real GPS.');
  assert.deepEqual(f.c.state.recentPlaces.map(p => p.label), ['Fixed after arrival'], 'Route starts are not recent places.');
});

test('a running or paused route still locks route changes', async t => {
  const f = await fixture(t); await f.start();
  await assert.rejects(f.c.planRoute({waypoints: plan.waypoints, mode: 'walk'}), /restore real location/);
  await assert.rejects(f.c.importGpx('<gpx></gpx>'), /restore real location/);
  await f.c.pauseRoute();
  await assert.rejects(f.c.planRoute(plan.waypoints), /restore real location/);
  await assert.rejects(f.start(), /Restore real location/);
});

test('realistic options flow into playback and can change while the route runs', async t => {
  const f = await fixture(t);
  await f.c.startRoute({deviceId: f.phone.id, routeId: plan.id, realistic: true, topSpeedMph: 25});
  assert.equal(f.c.state.route.realistic, true); assert.equal(f.c.state.route.topSpeedMph, 25);
  assert.match(f.c.state.route.message, /realistic/);
  for (let second = 1; second <= 8; second++) { f.advance(1000); await f.c.tickRoute(); }
  assert.ok(f.c.state.route.speedMph <= 25 + 1e-9);
  assert.ok(f.c.state.route.traveledMeters > 0);
  await f.c.updateRouteOptions({realistic: false, topSpeedMph: 45});
  const before = f.c.state.route.traveledMeters;
  f.advance(1000); await f.c.tickRoute();
  close(f.c.state.route.traveledMeters - before, ROUTE_SPEED_MPS);
  await assert.rejects(f.c.startRoute({deviceId: f.phone.id, routeId: plan.id, realistic: 'yes'}), /Restore real location|Invalid/);
  await assert.rejects(f.c.updateRouteOptions({topSpeedMph: 'fast'}), /Invalid route speed/);
});

test('settings load before discovery and route preferences are validated', async () => {
  const data = defaults(); data.preferences.onboardingComplete = true;
  let scans = 0;
  const adapter = {status: async () => { scans++; return {available: true}; }, list: async () => [], dispose: async () => {}};
  const c = new Controller({adapters: {ios: adapter}, store: {load: async () => structuredClone(data), save: async () => {}}});
  assert.equal(c.snapshot().loaded, false);
  const loaded = await c.load();
  assert.equal(loaded.loaded, true); assert.equal(loaded.preferences.onboardingComplete, true); assert.equal(scans, 0);
  assert.equal(loaded.preferences.realisticMotion, true); assert.equal(loaded.preferences.routeMode, 'drive');
  await c.updatePreferences({routeMode: 'walk', realisticMotion: false, routeSpeeds: {walk: 99}, dismissWifiPrompt: 'ios:A'});
  assert.equal(c.state.preferences.routeSpeeds.walk, 8);
  assert.deepEqual(c.state.preferences.dismissedWifiPrompts, ['ios:A']);
  for (const bad of [{routeMode: 'boat'}, {realisticMotion: 1}, {routeSpeeds: {drive: 'x'}}, {routeSpeeds: {boat: 5}}]) await assert.rejects(c.updatePreferences(bad));
  await c.dispose({restore: false});
});

// Public city centres. Chicago to Milwaukee is about 130 km.
const chicago = {latitude: 41.8789, longitude: -87.6359, label: 'Chicago'};
const milwaukee = {latitude: 43.0389, longitude: -87.9065, label: 'Milwaukee'};
const detroit = {latitude: 42.3314, longitude: -83.0458, label: 'Detroit'};

test('flights are planned offline as great-circle legs that keep each stop', async () => {
  const router = new Router({fetcher: async () => { throw new Error('No request expected.'); }});
  const result = await router.plan([chicago, milwaukee, detroit], {mode: 'fly'});
  assert.equal(result.provider, 'flight'); assert.equal(result.mode, 'fly');
  assert.equal(result.profile.legs.length, 3);
  for (const [i, stop] of [chicago, milwaukee, detroit].entries()) assert.deepEqual(result.coordinates[result.profile.legs[i]], [stop.longitude, stop.latitude]);
  const direct = distanceBetween([chicago.longitude, chicago.latitude], [milwaukee.longitude, milwaukee.latitude]) + distanceBetween([milwaukee.longitude, milwaukee.latitude], [detroit.longitude, detroit.latitude]);
  close(result.distanceMeters, direct, 1);
  for (let i = 1; i < result.coordinates.length; i++) assert.ok(distanceBetween(result.coordinates[i - 1], result.coordinates[i]) <= 5001);
  assert.ok(result.durationSeconds > 2 * 30 * 60, 'The estimate includes a gate wait for each flight.');
  // Planning twice in a row is fine: flights never reach the rate-limited services.
  await router.plan([chicago, milwaukee], {mode: 'fly'});
});

test('flight stops too close together and tampered flight data are refused', async () => {
  const router = new Router();
  await assert.rejects(router.plan([chicago, {latitude: 41.8917, longitude: -87.6086, label: 'Navy Pier'}], {mode: 'fly'}), /at least 20 km apart/);
  const route = await router.plan([chicago, milwaukee, detroit], {mode: 'fly'});
  assert.deepEqual(normalizeRoute(structuredClone(route)).profile.legs, route.profile.legs);
  for (const legs of [[0, route.coordinates.length - 1], [0, 0, route.coordinates.length - 1], [1, 20, route.coordinates.length - 1], 'x']) {
    assert.throws(() => normalizeRoute({...structuredClone(route), profile: {spans: [], legs}}), /Invalid flight data/);
  }
  assert.throws(() => normalizeRoute({...structuredClone(route), mode: 'drive'}), /Invalid flight data/);
});

test('a flight route starts at the gate and reports its flight phase', async t => {
  const flight = await new Router().plan([chicago, milwaukee], {mode: 'fly'});
  const f = await fixture(t);
  f.c.usePlannedRoute(flight);
  await f.c.startRoute({deviceId: f.phone.id, routeId: flight.id, realistic: true, topSpeedMph: 520, mode: 'fly'});
  assert.equal(f.c.state.route.mode, 'fly');
  assert.match(f.c.state.route.message, /gate wait/);
  for (let second = 1; second <= 5; second++) { f.advance(1000); await f.c.tickRoute(); }
  assert.equal(f.c.state.route.flightPhase, 'boarding');
  // Default 45 minute gate wait plus up to 40%, less the seconds already waited.
  assert.ok(f.c.state.route.waitSeconds > 44 * 60 && f.c.state.route.waitSeconds < 63 * 60);
  assert.ok(f.c.state.route.remainingSeconds > f.c.state.route.waitSeconds);
  assert.equal(f.c.state.route.speedMph, 0);
  assert.ok(f.c.state.route.traveledMeters < 1);
});

test('travel guardrails keep speeds believable and refuse instant jumps until turned off', async t => {
  const f = await fixture(t);
  await f.c.startRoute({deviceId: f.phone.id, routeId: plan.id, realistic: true, topSpeedMph: 8});
  assert.equal(f.c.state.route.topSpeedMph, 18, 'Drives stay fast enough to look like driving.');
  for (let second = 1; second <= 120 && f.c.state.route.status !== 'completed'; second++) { f.advance(1000); await f.c.tickRoute(); }
  assert.equal(f.c.state.route.status, 'completed');
  const far = {deviceId: f.phone.id, latitude: 1, longitude: 1, label: 'Far away'};
  await assert.rejects(f.c.applyLocation(far), /jump your phone .* miles at once.*New route from here.*Keep travel believable/);
  await assert.rejects(f.c.startWander({deviceId: f.phone.id, latitude: 1, longitude: 1, radiusMeters: 300}), /Keep travel believable/);
  assert.equal(f.c.state.session.latitude, 0.001, 'A refused jump leaves the phone where it was.');
  const flight = await new Router().plan([chicago, milwaukee], {mode: 'fly'});
  f.c.usePlannedRoute(flight);
  await assert.rejects(f.c.startRoute({deviceId: f.phone.id, routeId: flight.id, realistic: true, topSpeedMph: 520, mode: 'fly'}), /Keep travel believable/);
  f.c.usePlannedRoute({...flight, profile: {...flight.profile, flights: [{departure: {airport: 'ORD', gate: 'B12'}, arrival: null}]}});
  await assert.rejects(f.c.startRoute({deviceId: f.phone.id, routeId: flight.id, realistic: true, topSpeedMph: 520, mode: 'fly'}), /leaves from gate B12 at ORD\. Drive or walk there first/);
  f.c.usePlannedRoute(flight);
  await f.c.updatePreferences({travelGuardrails: false});
  await f.c.applyLocation({deviceId: f.phone.id, ...chicago});
  await f.c.updatePreferences({travelGuardrails: true});
  await assert.rejects(f.c.startRoute({deviceId: f.phone.id, routeId: flight.id, realistic: false, topSpeedMph: 520, mode: 'fly'}), /Realistic motion for flights/);
  await f.c.startRoute({deviceId: f.phone.id, routeId: flight.id, realistic: true, topSpeedMph: 640, gateMinutes: 15, mode: 'fly'});
  assert.equal(f.c.state.route.topSpeedMph, 560); assert.equal(f.c.state.route.gateMinutes, 30);
  await assert.rejects(f.c.updatePreferences({travelGuardrails: 'off'}), /Invalid travel guardrails/);
});

test('turning guardrails on slows a trip that is already moving', async t => {
  const f = await fixture(t);
  await f.c.updatePreferences({travelGuardrails: false});
  const walk = {...plan, id: 'walk-track', mode: 'walk', provider: 'gpx'};
  f.c.usePlannedRoute(walk);
  await f.c.startRoute({deviceId: f.phone.id, routeId: walk.id, realistic: false, topSpeedMph: 8, mode: 'walk'});
  assert.equal(f.c.state.route.topSpeedMph, 8);
  const before = f.c.state.route.remainingSeconds;
  await f.c.updatePreferences({travelGuardrails: true});
  assert.equal(f.c.state.route.topSpeedMph, 4.5);
  assert.ok(f.c.state.route.remainingSeconds > before, 'The time left follows the new speed.');
});

test('a recorded track shorter than a flight is refused in Fly', async t => {
  const f = await fixture(t);
  const track = {...plan, id: 'short-track', provider: 'gpx'};
  f.c.usePlannedRoute(track);
  await assert.rejects(f.c.startRoute({deviceId: f.phone.id, routeId: track.id, realistic: true, topSpeedMph: 520, mode: 'fly'}), /too short to fly.*20 km/);
  assert.equal(f.c.state.session, null, 'A refused start sends nothing to the phone.');
});

// The phone's own once-a-second acknowledgement of the point it already holds.
const answer = (f, gap = 1000) => {
  f.advance(gap);
  const { id, latitude, longitude } = f.c.state.session;
  f.c.locationRefreshed({deviceId: f.phone.id, sessionId: id, latitude, longitude, refreshedAt: new Date(f.c.now()).toISOString()});
};
test('a route continues by itself after a drop, from the held point and only once the phone is steady', async t => {
  const f = await fixture(t, 'ios', 'wifi'); await f.start(); f.advance(1000); await f.c.tickRoute();
  const held = {...f.c.state.route.point};
  await f.c.sessionEnded({deviceId: f.phone.id, error: 'Lost'}); f.disconnect(); f.advance(60000); await f.c.scanDevices();
  assert.equal(f.c.state.route.autoResume, true); assert.match(f.c.state.route.message, /continues from this point/);
  f.reconnect(); f.calls.length = 0; await f.c.scanDevices();
  assert.deepEqual({latitude: f.calls.find(c => c[0] === 'set')[2].latitude, longitude: f.calls.find(c => c[0] === 'set')[2].longitude}, {latitude: held.latitude, longitude: held.longitude});
  answer(f); answer(f); assert.equal(f.c.state.route.status, 'paused');
  answer(f, 5000); answer(f); answer(f); assert.equal(f.c.state.route.status, 'paused', 'A late answer starts the count again.');
  answer(f); assert.equal(f.c.state.route.status, 'running');
  f.advance(1000); await f.c.tickRoute();
  close(f.c.state.route.traveledMeters, 2 * ROUTE_SPEED_MPS);
});
test('a slow update pauses the route only until the phone answers on time again', async t => {
  const f = await fixture(t); await f.start(); const {update} = f.adapter;
  f.adapter.update = async () => { f.advance(1500); return {}; };
  f.advance(1000); await f.c.tickRoute(); assert.equal(f.c.state.route.status, 'paused');
  f.adapter.update = update;
  for (let i = 0; i < 3; i++) answer(f);
  assert.equal(f.c.state.route.status, 'running');
});
test('a route the user paused, or chose to keep paused, never continues by itself', async t => {
  const f = await fixture(t); await f.start(); f.advance(1000); await f.c.tickRoute();
  await f.c.pauseRoute(); for (let i = 0; i < 10; i++) answer(f);
  assert.equal(f.c.state.route.status, 'paused');
  await f.c.sessionEnded({deviceId: f.phone.id, error: 'Lost'}); await f.c.scanDevices(); for (let i = 0; i < 10; i++) answer(f);
  assert.equal(f.c.state.session.status, 'active'); assert.equal(f.c.state.route.status, 'paused');
  await f.c.resumeRoute(); await f.c.sessionEnded({deviceId: f.phone.id, error: 'Lost'}); assert.equal(f.c.state.route.autoResume, true);
  await f.c.pauseRoute(); await f.c.scanDevices(); for (let i = 0; i < 10; i++) answer(f);
  assert.equal(f.c.state.route.status, 'paused');
});
test('after ten minutes, or with the setting off, a dropped route waits for Resume', async t => {
  const f = await fixture(t); await f.start(); f.advance(1000); await f.c.tickRoute();
  await f.c.suspend(); f.advance(11 * 60000); await f.c.resume(); for (let i = 0; i < 5; i++) answer(f);
  assert.equal(f.c.state.session.status, 'active'); assert.equal(f.c.state.route.status, 'paused'); assert.match(f.c.state.route.message, /Press Resume/);
  await f.c.updatePreferences({autoResume: false}); await f.c.resumeRoute();
  await f.c.sessionEnded({deviceId: f.phone.id, error: 'Lost'}); await f.c.scanDevices(); for (let i = 0; i < 5; i++) answer(f);
  assert.equal(f.c.state.route.status, 'paused');
  await assert.rejects(f.c.updatePreferences({autoResume: 'yes'}), /route resume preference/);
});
test('Restore ends a route that was waiting to continue', async t => {
  const f = await fixture(t); await f.start(); await f.c.sessionEnded({deviceId: f.phone.id, error: 'Lost'});
  f.disconnect(); await f.c.scanDevices(); await assert.rejects(f.c.stopLocation());
  f.reconnect(); await f.c.scanDevices(); f.advance(5000); await f.c.scanDevices();
  assert.equal(f.c.state.route.status, 'paused'); assert.equal(f.c.state.route.autoResume, false);
});
test('warns once when a live connection turns unreliable, and not again on top of a drop', async t => {
  const f = await fixture(t, 'ios', 'wifi'); await f.start(); await f.c.pauseRoute(); const alerts = [];
  f.c.on('alert', alert => alerts.push(alert.title));
  for (let i = 0; i < 5; i++) answer(f);
  assert.equal(f.c.state.health.status, 'steady');
  answer(f, 4000); answer(f, 4000); assert.equal(f.c.state.health.status, 'steady'); answer(f, 4000);
  assert.equal(f.c.state.health.status, 'unsteady'); assert.equal(f.c.state.health.late, 3);
  answer(f, 4000); assert.deepEqual(alerts, ['Phone connection is unreliable']);
  for (let i = 0; i < 125; i++) answer(f);
  assert.equal(f.c.state.health.status, 'steady');
  await f.c.sessionEnded({deviceId: f.phone.id, error: 'Lost'}); assert.equal(f.c.state.health, null);
  await f.c.scanDevices(); answer(f);
  assert.equal(f.c.state.health.drops, 1); assert.deepEqual(alerts, ['Phone connection is unreliable', 'Phone needs attention', 'Phone reconnected']);
});

for (const mode of ['drive', 'bike', 'walk', 'fly', 'wander']) test(`${mode} rides out repeated Wi-Fi drops without a jump and without Resume`, async t => {
  const f = await fixture(t, 'ios', 'wifi'); f.c.random = seededRandom(7);
  const sent = [], put = async (_device, {latitude, longitude}) => { sent.push([longitude, latitude]); return {}; };
  Object.assign(f.adapter, {set: put, update: put});
  if (mode === 'wander') {
    f.c.router = {plan: async stops => ({coordinates: stops.map(stop => [stop.longitude, stop.latitude]), profile: null})};
    await f.c.startWander({deviceId: f.phone.id, latitude: 41.8786, longitude: -87.6403, radiusMeters: 200});
  } else {
    const end = {drive: 0.05, bike: 0.02, walk: 0.008, fly: 1}[mode];
    const planned = mode === 'fly' ? await new Router().plan([{latitude: 41, longitude: -87, label: 'A'}, {latitude: 41 + end, longitude: -87, label: 'B'}], {mode})
      : {...structuredClone(plan), mode, coordinates: [[-87, 41], [-87, 41 + end]], distanceMeters: measurePath([[-87, 41], [-87, 41 + end]]).distanceMeters};
    f.c.usePlannedRoute(planned);
    await f.c.startRoute({deviceId: f.phone.id, routeId: planned.id, mode, realistic: true, gateMinutes: 30});
  }
  let drops = 0;
  for (let second = 1; second < 20000 && f.c.state.route.status !== 'completed' && (mode !== 'wander' || second < 3000); second++) {
    if (second % 97 === 0) {
      drops++;
      await f.c.sessionEnded({deviceId: f.phone.id, error: 'Wi-Fi dropped'});
      f.disconnect(); f.advance(drops % 2 ? 8000 : 60000); await f.c.scanDevices();
      f.reconnect(); f.advance(2000); await f.c.scanDevices();
      for (let i = 0; i < 3; i++) answer(f);
      assert.equal(f.c.state.route.status, 'running', `Drop ${drops} left the route ${f.c.state.route.message}`);
    }
    f.advance(1000); await f.c.tickRoute();
  }
  assert.ok(drops > 1);
  if (mode === 'wander') assert.ok(f.c.state.route.spotsVisited > 1); else assert.equal(f.c.state.route.status, 'completed');
  // Just above the longest step of the same trips without any drops.
  const fastest = {drive: 25, bike: 10, walk: 6, wander: 9, fly: 160}[mode];
  const longest = Math.max(...sent.slice(1).map((point, index) => distanceBetween(sent[index], point)));
  assert.ok(longest <= fastest, `A step covered ${longest} m`);
});
test('a flight keeps its speed after a long drop; a car starts from standstill, unless the gap was brief', async t => {
  const f = await fixture(t); await f.start(); f.advance(1000); await f.c.tickRoute();
  const drop = async gap => { f.c.pauseRouteMotion('Lost.', true); f.advance(gap); for (let i = 0; i < 4; i++) answer(f); assert.equal(f.c.state.route.status, 'running'); };
  let halts = 0; f.c.motion.halt = () => { halts++; };
  await drop(5000); assert.equal(halts, 0);
  await drop(60000); assert.equal(halts, 1);
  f.c.motion.altitudeMeters = () => 9000; await drop(60000); assert.equal(halts, 1);
});
test('another phone appearing on Wi-Fi does not end a session that is still reconnecting', async t => {
  const f = await fixture(t, 'ios', 'wifi'); await f.start(); f.advance(1000); await f.c.tickRoute();
  await f.c.sessionEnded({deviceId: f.phone.id, error: 'Lost'}); f.replace(); await f.c.scanDevices();
  assert.equal(f.c.state.session.deviceId, f.phone.id);
  f.reconnect(); f.advance(3000); await f.c.scanDevices(); for (let i = 0; i < 3; i++) answer(f);
  assert.equal(f.c.state.route.status, 'running');
  await f.c.sessionEnded({deviceId: f.phone.id, error: 'Lost'}); f.replace(); await f.c.scanDevices();
  await assert.rejects(f.c.stopLocation()); await f.c.scanDevices();
  assert.equal(f.c.state.session, null, 'Restore gives up on the missing phone.');
});

test('a saved path with missing coordinates is refused instead of passing through zero', () => {
  const waypoints = [{ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 1 }];
  for (const bad of [null, '', false, '0.5']) assert.throws(() => normalizeRoute({ waypoints, coordinates: [[0, 0], [bad, 0], [1, 0]] }), /latitude/);
});
