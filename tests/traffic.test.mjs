import test from 'node:test';
import assert from 'node:assert/strict';
import { Motion, estimateTrip, createMotion } from '../backend/motion.mjs';
import { trafficLevels, roadLoad } from '../backend/traffic.mjs';
import { heavySpans, congestionFinder } from '../backend/congestion.mjs';
import { departureFor } from '../backend/schedule.mjs';
import { measurePath } from '../backend/geo.mjs';
import { Router, encodePolyline, normalizeRoute } from '../backend/routing.mjs';

// Local time, because rush hour follows the computer's own clock. April 15, 2026 is a Wednesday.
const at = (hour, minute = 0, day = 15) => new Date(2026, 3, day, hour, minute).getTime();
const HOUR = 3_600_000;
const city = { density: [[0, 4, 12]] };
const path = measurePath([[0, 0], [0.05, 0], [0.1, 0], [0.15, 0], [0.2, 0]]); // About 22 km.
const freeway = { spans: [[0, 4, 105, 1]], ...city }, street = { spans: [[0, 4, 48, 1]], ...city };
const options = { mode: 'drive', realistic: true, topSpeedMph: 80, seed: 3 };
const seconds = (profile, departAt, extra = {}) => estimateTrip(path, profile, { ...options, departAt, ...extra }).seconds;

test('weekday afternoons are slowest, evenings and nights are light, and levels change smoothly', () => {
  const levels = Array.from({ length: 24 * 7 * 12 }, (_, i) => trafficLevels(at(0) + i * HOUR / 12));
  assert.ok(levels.every(level => [level.highway, level.street].every(value => value > 0.8 && value < 1.6)));
  for (let i = 1; i < levels.length; i++) assert.ok(Math.abs(levels[i].highway - levels[i - 1].highway) < 0.03, `jump at ${i}`);
  assert.ok(trafficLevels(at(16)).highway > trafficLevels(at(11)).highway);
  assert.ok(trafficLevels(at(7, 30)).highway > trafficLevels(at(7, 30, 18)).highway, 'No commute on Saturday morning.');
  assert.deepEqual(trafficLevels(null), { highway: 1, street: 1 });
});

test('drives take longer at rush hour in the city, and not in open country', () => {
  for (const profile of [freeway, street]) {
    const light = seconds(profile, null), rush = seconds(profile, at(16, 30));
    assert.ok(rush > light * 1.12 && rush < light * 1.7, `${rush / light}`);
    assert.ok(Math.abs(seconds(profile, at(21)) / light - 1) < 0.05, 'Evenings are the light traffic baseline.');
  }
  const country = { ...freeway, density: [[0, 4, 2]] };
  assert.equal(seconds(country, at(16, 30)), seconds(country, null));
  assert.equal(roadLoad(12), 1); assert.equal(roadLoad(null), 0.5);
});

test('walks, bike rides, recorded tracks and constant speed ignore rush hour', () => {
  for (const mode of ['walk', 'bike']) assert.equal(seconds(street, at(17), { mode, topSpeedMph: 10 }), seconds(street, null, { mode, topSpeedMph: 10 }), mode);
  const recorded = { spans: [[0, 4, 60, 2]], ...city };
  assert.equal(seconds(recorded, at(17)), seconds(recorded, null));
  assert.equal(seconds(street, at(17), { realistic: false }), seconds(street, null, { realistic: false }));
});

test('playback takes about as long as the estimate at rush hour', () => {
  const profile = { ...street, signals: [1, 2, 3] }, departAt = at(16, 45);
  const runs = 20, estimate = seconds(profile, departAt);
  let played = 0;
  for (let seed = 0; seed < runs; seed++) {
    const motion = new Motion(path, profile, { ...options, seed, departAt });
    while (!motion.done) { motion.step(1); played++; }
  }
  assert.ok(Math.abs(played / runs / estimate - 1) < 0.05, `${played / runs} against ${estimate}`);
});

test('a drive follows the clock: rush hour ending on the way shortens the rest, and it can be turned off', () => {
  const motion = new Motion(path, freeway, { ...options, departAt: at(16) });
  const rush = motion.remainingSeconds();
  motion.setClock(at(21));
  const evening = motion.remainingSeconds();
  assert.ok(evening < rush * 0.8);
  motion.setClock(at(16)); motion.setOptions({ departAt: null });
  const light = motion.remainingSeconds();
  assert.ok(light < rush * 0.8);
  motion.setClock(at(16));
  assert.equal(motion.remainingSeconds(), light, 'The clock does not turn traffic back on.');
});

test('leaving by a calculated time arrives at the chosen time, through rush hour', () => {
  for (const [hour, minute] of [[8, 30], [16, 0], [18, 45], [23, 30]]) {
    const arriveAt = at(hour, minute), motion = createMotion(path, freeway, { ...options, departAt: arriveAt });
    const secondsFrom = time => { motion.setClock(time); return motion.remainingSeconds(); };
    const leaveAt = departureFor(secondsFrom, arriveAt);
    assert.ok(Math.abs(leaveAt + secondsFrom(leaveAt) * 1000 - arriveAt) < 30_000);
  }
});

const line = [[0, 0], [0.01, 0], [0.02, 0], [0.03, 0]];
// A Geoapify route along `line` whose steps have the given speeds in metres a second.
const geoapify = speeds => ({ features: [{ geometry: { type: 'MultiLineString', coordinates: [line] }, properties: { legs: [{ steps: speeds.map((speed, i) => ({ from_index: i, to_index: i + 1, distance: 1113, time: 1113 / speed })) }] } }] });

test('roads Geoapify slows most get more of the rush hour delay', () => {
  const spans = heavySpans(line, geoapify([20, 20, 20]), geoapify([20, 16, 8]));
  assert.deepEqual(spans, [[0, 2, 0.5], [2, 3, 1.5]]);
  assert.equal(heavySpans(line, geoapify([20, 20, 20]), geoapify([20, 20, 20])), null, 'No congestion, no change.');
  const elsewhere = line.map(([lon]) => [lon, 1]);
  assert.equal(heavySpans(elsewhere, geoapify([20, 20, 20]), geoapify([8, 8, 8])), null, 'Another road says nothing about this one.');
  assert.throws(() => heavySpans(line, {}, {}), /Unexpected Geoapify route/);
  const plain = seconds(freeway, at(16, 30));
  assert.ok(seconds({ ...freeway, heavy: [[0, 4, 1.5]] }, at(16, 30)) > plain);
  assert.equal(seconds({ ...freeway, heavy: [[0, 4, 1.5]] }, null), seconds(freeway, null));
});

test('congestion asks Geoapify twice per drive, only with an active key and a reasonable distance', async () => {
  const requests = [];
  const providers = { active: true, geoapifyActive() { return this.active; }, request: async (path, params, { credits }) => { requests.push([path, params, credits]); return geoapify(params.traffic === 'free_flow' ? [20, 20, 20] : [20, 16, 8]); } };
  const find = congestionFinder(providers), stops = [{ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 0.01 }, { latitude: 0, longitude: 0.03 }];
  assert.ok((await find(stops, line)).length);
  assert.deepEqual(requests.map(([path, params, credits]) => [path, params.waypoints, params.mode, params.traffic, credits]), ['free_flow', 'approximated'].map(traffic => ['/v1/routing', '0,0|0,0.01|0,0.03', 'drive', traffic, 2]));
  assert.equal(await find([stops[0], { latitude: 0, longitude: 5 }], line), null);
  assert.equal(await congestionFinder(providers, () => false)(stops, line), null, 'Typical traffic is off.');
  providers.active = false;
  assert.equal(await find(stops, line), null);
  assert.equal(requests.length, 2);
});

test('a planned drive keeps road density when saved, never Geoapify results, and survives Geoapify failing', async () => {
  const shape = encodePolyline(line), json = body => new Response(JSON.stringify(body));
  const fetcher = async url => json(url.endsWith('/route') ? { trip: { status: 0, summary: { length: 3.3, time: 200 }, legs: [{ shape }] } }
    : { shape, edges: [{ begin_shape_index: 0, end_shape_index: 1, speed_limit: 48, density: 12 }, { begin_shape_index: 1, end_shape_index: 3, speed_limit: 48, density: 99 }] });
  const stops = [{ latitude: 0, longitude: 0, label: 'A' }, { latitude: 0, longitude: 0.03, label: 'B' }];
  const plan = congestion => new Router({ fetcher, wait: async () => {}, congestion }).plan(stops, { mode: 'drive' });
  const route = await plan(async () => [[0, 3, 1.5]]);
  assert.deepEqual(route.profile.density, [[0, 1, 12]]);
  assert.deepEqual(route.profile.heavy, [[0, 3, 1.5]]);
  assert.deepEqual([normalizeRoute(structuredClone(route)).profile.density, normalizeRoute(structuredClone(route)).profile.heavy], [[[0, 1, 12]], undefined]);
  assert.equal((await plan(async () => { throw new Error('offline'); })).profile.heavy, undefined);
  for (const density of [[[0, 9, 3]], [[0, 1, 16]], [[1, 1, 2]], 'x']) assert.throws(() => normalizeRoute({ ...structuredClone(route), profile: { ...route.profile, density } }), /Invalid road density/);
});

test('each drive in a trip learns its busy roads, asked again when a leg is reused', async () => {
  const stops = [{ latitude: 0, longitude: 0, label: 'A' }, { latitude: 0, longitude: 0.03, label: 'B', stayMinutes: 5 }, { latitude: 0, longitude: 0.06, label: 'C' }];
  const json = body => new Response(JSON.stringify(body)), asked = [];
  let shape;
  const fetcher = async (url, init) => {
    if (url.endsWith('/route')) { shape = encodePolyline(JSON.parse(init.body).locations.map(({ lon, lat }) => [lon, lat])); return json({ trip: { status: 0, summary: { length: 3.3, time: 200 }, legs: [{ shape }] } }); }
    return json({ shape, edges: [{ begin_shape_index: 0, end_shape_index: 1, speed_limit: 48, density: 12 }] });
  };
  const router = new Router({ fetcher, wait: async () => {}, congestion: async waypoints => { asked.push(waypoints.length); return [[0, 1, 1.5]]; } });
  for (let round = 1; round <= 2; round++) {
    const trip = await router.plan(stops, { mode: 'drive' });
    assert.deepEqual(trip.legs.map(leg => leg.profile.heavy), [[[0, 1, 1.5]], [[0, 1, 1.5]]]);
    assert.ok(!JSON.stringify(normalizeRoute(structuredClone(trip))).includes('heavy'));
    assert.ok(!JSON.stringify(router.legsBefore).includes('heavy'), 'Geoapify results are never kept for reuse.');
    assert.equal(asked.length, 2 * round);
  }
});

test('busy roads are matched far north too', () => {
  // Both roads run north at 70 degrees, 36 m apart, where a degree of longitude is short.
  const north = speeds => { const data = geoapify(speeds); data.features[0].geometry.coordinates = [line.map(([along]) => [0.00095, 70 + along])]; return data; };
  assert.ok(heavySpans(line.map(([along]) => [0, 70 + along]), north([20, 20, 20]), north([20, 16, 8])));
});
