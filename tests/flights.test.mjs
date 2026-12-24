import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { Airports } from '../backend/airports.mjs';
import { Controller } from '../backend/controller.mjs';
import { FlightTracker, FollowedFlight, flightCallsign } from '../backend/flights.mjs';
import { bearing, distanceBetween, measurePath } from '../backend/geo.mjs';
import { createMotion, seededRandom } from '../backend/motion.mjs';
import { Router, normalizeRoute } from '../backend/routing.mjs';
import { createRouteMotion, currentPoint, restorePosition } from '../backend/trips.mjs';
import { defaults } from '../backend/store.mjs';
import { USER_AGENT } from '../backend/version.mjs';

const airports = new Airports(fileURLToPath(new URL('../resources/airports/airports.bin', import.meta.url)));
const place = point => [point.longitude, point.latitude];
const plan = async (codes, seed) => {
  const index = await airports.load();
  const stops = codes.map(code => { const { lat, lon } = index.find(entry => entry.iata === code); return { latitude: lat, longitude: lon, label: code }; });
  return new Router({ airports, random: seededRandom(seed) }).plan(stops, { mode: 'fly' });
};
const answer = (body, status = 200) => new Response(JSON.stringify(body), { status });
const routeList = rows => new Response(gzipSync(`\ufeffCallsign,Code,Number,AirlineCode,AirportCodes\r\n${rows.join('\r\n')}`));

// A pretend plane, flown by Wraith's own flight model and reported the way adsb.lol does.
// `hidden(plane)` says when no receiver hears it.
async function pretendPlane(codes, { seed = 1, hidden = () => false, traced = true } = {}) {
  const route = await plan(codes, seed + 50);
  const motion = createMotion(measurePath(route.coordinates), route.profile, { mode: 'fly', realistic: true, topSpeedMph: 520, gateMinutes: 15, random: seededRandom(seed) });
  const trace = [];
  let clock = 1_700_000_000_000, last = motion.step(1), track = 0, rate = 0, airborne = 0;
  const plane = {
    route, now: () => clock, get airborne() { return airborne; }, get altitude() { return motion.altitudeMeters(); },
    second() {
      const before = last.point, height = motion.altitudeMeters();
      clock += 1000; last = motion.step(1);
      if (last.speedMps > 1) track = bearing(place(before), place(last.point));
      const now = motion.altitudeMeters();
      rate = height != null && now != null ? (now - height) * 60 / 0.3048 : 0;
      if (now != null) airborne += 1;
      if (!hidden(plane)) trace.push([clock / 1000, last.point.latitude, last.point.longitude, now == null ? 'ground' : now / 0.3048, last.speedMps * 3600 / 1852, track, 0, rate]);
    },
    fetcher: async url => {
      if (url.includes('/trace/')) return traced ? answer({ timestamp: 0, trace }) : answer({}, 404);
      const altitude = motion.altitudeMeters();
      return answer({ ac: motion.done || hidden(plane) ? [] : [{ hex: 'a1b2c3', flight: 'SWA1234 ', lat: last.point.latitude, lon: last.point.longitude, alt_baro: altitude == null ? 'ground' : altitude / 0.3048, gs: last.speedMps * 3600 / 1852, track, baro_rate: rate, seen_pos: 1 }] });
    },
  };
  return plane;
}

// Follows the plane to the end and checks every second of it.
async function follow(codes, plane, { seed = 1 } = {}) {
  const route = await plan(codes, seed);
  const [from, to] = await Promise.all(codes.map(async code => airports.read((await airports.load()).find(entry => entry.iata === code).icao)));
  const flight = new FollowedFlight({ route, from, to, airports, tracker: new FlightTracker({ fetcher: plane.fetcher, now: plane.now }), callsign: 'SWA1234', now: plane.now, random: seededRandom(seed) });
  const messages = new Set(), phases = []; let next = 0, last = flight.at, polls = 0, version = 0;
  for (let second = 0; !flight.done; second++) {
    assert.ok(second < 60_000, 'the flight never ends');
    plane.second();
    if (second >= next && !flight.landing) { await flight.poll(); polls += 1; next = second + flight.pollSeconds(); assert.equal(flight.failures, 0); }
    const step = flight.step(1);
    const moved = distanceBetween(place(last), place(step.point));
    assert.ok(moved < 350, `the phone moved ${Math.round(moved)} m in a second while ${step.phase}`);
    last = step.point;
    if (phases.at(-1) !== step.phase) phases.push(step.phase);
    messages.add(flight.message());
    if (flight.version !== version) { version = flight.version; normalizeRoute(JSON.parse(JSON.stringify(flight.flown))); }
  }
  return { flight, route, messages: [...messages], phases, polls };
}

test('flight numbers from a ticket or the radio become the callsign a plane sends', () => {
  assert.equal(flightCallsign('wn 1234'), 'SWA1234');
  assert.equal(flightCallsign('SWA1234'), 'SWA1234');
  assert.equal(flightCallsign('B6-0615'), 'JBU615');
  assert.equal(flightCallsign('BAW12K'), 'BAW12K');
  for (const wrong of ['hello', '', '1234', 'WN', null, 'WN12345', 'WN1/../x']) assert.throws(() => flightCallsign(wrong), /Type a flight number such as WN1234/);
  assert.throws(() => flightCallsign('Q91'), /doesn't know the airline code Q9/);
});

test('finding flights lists only planes leaving on the planned route', async () => {
  const [from, to] = [await airports.read('KSMF'), await airports.read('KPHX')], requests = [];
  const at = (flight, lat, lon, more) => ({ hex: 'a1b2c3', flight, lat, lon, seen_pos: 1, ...more });
  const nearby = [
    at('SWA1   ', from.lat, from.lon, { alt_baro: 'ground', gs: 0 }),
    at('SWA2', from.lat - 0.3, from.lon, { alt_baro: 9000, gs: 300, track: 180, baro_rate: 2000 }),
    at('SWA3', from.lat, from.lon, { alt_baro: 'ground', gs: 0 }), // Goes somewhere else.
    at('SWA4', from.lat - 0.3, from.lon, { alt_baro: 5000, gs: 250, track: 0, baro_rate: -900 }), // Arriving.
    at('N123AB', from.lat, from.lon, { alt_baro: 'ground' }), { hex: 'x' },
  ];
  const tracker = new FlightTracker({ fetcher: async (url, options) => {
    requests.push([url, options]);
    if (!url.endsWith('.csv.gz')) return answer({ ac: nearby });
    return routeList(['SWA22,SWA,22,SWA,KLAS-KDEN', 'SWA1,SWA,1,SWA,KSMF-KPHX', 'SWA2,SWA,2,SWA,KLAX-KSMF-KPHX-KDEN', 'SWA3,SWA,3,SWA,KSMF-KLAS']);
  } });
  const found = await tracker.find({ from, to });
  assert.deepEqual(found.map(flight => [flight.label, flight.ground]), [['WN1', true], ['WN2', false]]);
  assert.match(requests[0][0], /^https:\/\/api\.adsb\.lol\/v2\/point\/38\.\d{3}\/-121\.\d{3}\/60$/);
  // The list of routes is fetched once, not on every search.
  await tracker.find({ from, to });
  assert.deepEqual(requests.map(([url]) => new URL(url).host), ['api.adsb.lol', 'vrs-standing-data.adsb.lol', 'api.adsb.lol']);
  assert.ok(requests.every(([, options]) => options.headers['User-Agent'] === USER_AGENT));
});

test('a typed flight says where it usually goes, or can be waited for', async () => {
  const [from, to] = [await airports.read('KSMF'), await airports.read('KPHX')];
  let ac = [], listed = true;
  const search = () => new FlightTracker({ fetcher: async url => url.endsWith('.csv.gz') ? (listed ? routeList(['SWA9,SWA,9,SWA,KDEN-KLAS']) : answer({}, 500)) : answer({ ac }) });
  assert.deepEqual(await search().find({ from, to, number: 'WN9' }), [{ callsign: 'SWA9', label: 'WN9', unseen: true }]);
  ac = [{ hex: 'a1b2c3', flight: 'SWA9', lat: 39.8, lon: -104.6, alt_baro: 'ground' }];
  const [flight] = await search().find({ from, to, number: 'WN9' });
  assert.equal(flight.goes, false); assert.equal(flight.listed, 'DEN to LAS');
  listed = false;
  assert.equal((await search().find({ from, to, number: 'WN9' }))[0].listed, null);
});

test('problems with the flight service are explained', async () => {
  const from = await airports.read('KSMF'), find = fetcher => new FlightTracker({ fetcher }).find({ from, to: from });
  await assert.rejects(find(async () => { throw new TypeError('fetch failed'); }), /Could not reach adsb\.lol/);
  await assert.rejects(find(async () => answer({}, 429)), /too many requests/);
  await assert.rejects(find(async () => answer({}, 503)), /HTTP 503/);
  await assert.rejects(find(async () => new Response('<html>')), /unreadable/);
});

test('the phone waits at the gate, then follows the plane from its runway to the gate', async () => {
  const plane = await pretendPlane(['SMF', 'PHX'], { hidden: plane => plane.altitude == null || plane.altitude < 300 });
  const { flight, route, messages, phases, polls } = await follow(['SMF', 'PHX'], plane);
  assert.deepEqual(phases, ['boarding', 'taxiing', 'takeoff', 'climbing', 'cruising', 'descending', 'landing', 'taxiing', 'arrived']);
  const real = plane.route.profile.flights[0], flown = flight.flown.profile.flights[0];
  assert.equal(flown.departure.runway, real.departure.runway); assert.equal(flown.arrival.runway, real.arrival.runway);
  assert.equal(flown.arrival.gate, route.profile.flights[0].arrival.gate);
  assert.ok(distanceBetween(place(flight.at), route.coordinates.at(-1)) < 1);
  assert.ok(Math.abs(flight.distance - plane.route.distanceMeters) < plane.route.distanceMeters * 0.02);
  assert.ok(polls < 200, `${polls} requests`);
  assert.match(messages[0], /^Waiting for WN1234/); assert.ok(messages.some(message => /^Following WN1234, about [2-9] min behind/.test(message)));
});

test('a long silence and a plane lost on final approach never make the phone jump', async () => {
  const plane = await pretendPlane(['LAX', 'JFK'], { seed: 4, hidden: plane => plane.altitude == null || plane.altitude < 900 || (plane.airborne > 4000 && plane.airborne < 9000) });
  const { messages, phases } = await follow(['LAX', 'JFK'], plane, { seed: 4 });
  assert.ok(messages.some(message => /No receiver hears WN1234 right now/.test(message)));
  assert.equal(phases.at(-1), 'arrived');
});

test('a flight that never comes back still lands at the planned airport', async () => {
  const plane = await pretendPlane(['SMF', 'PHX'], { seed: 7, hidden: plane => plane.altitude == null || plane.airborne > 3000, traced: false });
  const { flight } = await follow(['SMF', 'PHX'], plane, { seed: 7 });
  assert.equal(flight.landedAt.iata, 'PHX');
});

test('a diverted flight ends where the plane landed', async () => {
  const plane = await pretendPlane(['SMF', 'LAS'], { seed: 5 });
  const { flight, messages } = await follow(['SMF', 'PHX'], plane, { seed: 5 });
  const real = plane.route.profile.flights[0], flown = flight.flown.profile.flights[0];
  assert.equal(flown.arrival.airport, 'LAS');
  // Heard on the ground too, so both runways are the plane's own.
  assert.equal(flown.departure.runway, real.departure.runway); assert.equal(flown.arrival.runway, real.arrival.runway);
  assert.ok(messages.includes('WN1234 landed at LAS instead, so you are going there too.'));
});

test('positions from before Wraith started listening keep their own times', async () => {
  const now = 1_700_000_000_000, server = now - 30_000; // This computer runs 30 seconds ahead.
  const row = (seconds, altitude) => [seconds, 33.9, -118.4 - seconds / 1000, altitude, 300, 270, 0, 1500];
  const tracker = new FlightTracker({ now: () => now, fetcher: async url => url.includes('/trace/')
    ? answer({ timestamp: server / 1000 - 500, trace: [row(100, 'ground'), row(300, 900), row(302, 950), row(320, 1500), row(400, 5000)] }) : answer({ now: server, ac: [] }) });
  await tracker.planes('/v2/hex/a1b2c3');
  assert.deepEqual((await tracker.departed('a1b2c3')).map(sample => (sample.at - now) / 1000), [-200, -180, -100]);
});

test('an earlier leg of the same number somewhere else does not start the trip', async () => {
  const route = await plan(['SMF', 'PHX'], 1);
  const ac = [{ hex: 'a1b2c3', flight: 'SWA1234', lat: 39.8, lon: -104.6, alt_baro: 30000, gs: 450, track: 90, baro_rate: 0 }];
  const flight = new FollowedFlight({ route, from: await airports.read('KSMF'), to: await airports.read('KPHX'), airports, tracker: new FlightTracker({ fetcher: async () => answer({ ac }) }), callsign: 'SWA1234', random: seededRandom(1) });
  await flight.poll();
  assert.equal(flight.stage, 'gate'); assert.equal(flight.step(60).waiting, true); assert.equal(flight.remainingSeconds(), null);
});

test('the controller follows a flight, keeps listening through a pause and saves what was flown', async () => {
  const plane = await pretendPlane(['SMF', 'PHX'], { hidden: plane => plane.altitude == null }), sent = [];
  let clock = 0;
  const phone = { id: 'android:USB123', serial: 'USB123', name: 'Test phone', platform: 'android', connection: 'usb', state: 'ready' };
  const adapter = { status: async () => ({ available: true, message: 'Ready' }), list: async () => [phone], prepare: async () => {}, set: async (device, point) => sent.push(point), clear: async () => {}, reset: async () => {}, dispose: async () => {} };
  adapter.successor = () => adapter;
  const c = new Controller({ adapters: { android: adapter }, store: { load: async () => defaults(), save: async () => {} }, router: new Router({ airports, random: seededRandom(1) }), flights: new FlightTracker({ fetcher: plane.fetcher, now: plane.now }), now: plane.now, clock: () => clock, random: seededRandom(1) });
  await c.init();
  await assert.rejects(c.findFlights(''), /Plan a Fly route first/);
  const three = await plan(['SMF', 'PHX', 'BUR'], 1); c.usePlannedRoute(three);
  await assert.rejects(c.findFlights(''), /one real flight at a time/);
  const route = await plan(['SMF', 'PHX'], 1); c.usePlannedRoute(route);
  await assert.rejects(c.findFlights('hello'), /Type a flight number/);
  const start = { deviceId: phone.id, routeId: route.id, realistic: false, follow: { callsign: 'SWA1234', underway: false } };
  await assert.rejects(c.startRoute({ ...start, follow: { callsign: '../x' } }), /Type a flight number/);
  await c.startRoute(start);
  clearTimeout(c.routeTimer);
  assert.equal(c.state.route.following, 'WN1234'); assert.equal(c.state.route.remainingSeconds, null);
  // The test polls by itself, so no real timer decides the outcome.
  c.motion.listening = true;
  const second = async () => { plane.second(); clock += 1000; await c.tickRoute(); clearTimeout(c.routeTimer); };
  await second();
  assert.match(c.state.route.message, /^Waiting for WN1234/); assert.equal(c.state.route.waiting, true);
  while (plane.airborne < 200) plane.second();
  await c.motion.poll(); for (let i = 0; i < 5; i++) await second();
  assert.equal(c.state.route.waiting, false); assert.equal(c.state.route.pathVersion, c.motion.version);
  await assert.rejects(c.updateRouteOptions({ follow: null }), /already left the gate/);
  await assert.rejects(c.updateRouteOptions({ topSpeedMph: 500 }), /real plane sets the speed/);
  const { version } = c.motion;
  await c.pauseRoute(); const held = sent.length;
  while (plane.airborne < 400) plane.second();
  await c.motion.poll(); assert.ok(c.motion.version > version); assert.equal(sent.length, held);
  await c.resumeRoute(); clearTimeout(c.routeTimer); await second();
  assert.equal(c.plannedRoute.coordinates.length, c.motion.flown.coordinates.length);
  assert.equal(c.plannedRoute.id, route.id);
  await c.dispose();
});

test('at the gate, Wraith can fly the route without the real plane', async () => {
  const sent = [], phone = { id: 'android:USB123', serial: 'USB123', name: 'Test phone', platform: 'android', connection: 'usb', state: 'ready' };
  const adapter = { status: async () => ({ available: true, message: 'Ready' }), list: async () => [phone], prepare: async () => {}, set: async (device, point) => sent.push(point), clear: async () => {}, reset: async () => {}, dispose: async () => {} };
  adapter.successor = () => adapter;
  const c = new Controller({ adapters: { android: adapter }, store: { load: async () => defaults(), save: async () => {} }, router: new Router({ airports }), flights: new FlightTracker({ fetcher: async () => answer({ ac: [] }) }), random: seededRandom(1) });
  await c.init();
  const route = await plan(['SMF', 'PHX'], 1); c.usePlannedRoute(route);
  await c.startRoute({ deviceId: phone.id, routeId: route.id, follow: { callsign: 'SWA1234' } });
  await c.updateRouteOptions({ follow: null });
  clearTimeout(c.routeTimer);
  assert.equal(c.state.route.following, null); assert.ok(c.state.route.remainingSeconds > 3600); assert.match(c.state.route.message, /^Flying with a gate wait/);
  await c.dispose();
});

// Short walks at both ends are straight lines, so this trip plans without the internet.
async function planTrip(codes, seed) {
  const flight = await plan(codes, seed), router = new Router({ airports, random: seededRandom(seed), fetcher: async () => { throw new Error('offline'); }, wait: async () => {} });
  const at = (i, label, extra, aside = 0) => ({ longitude: flight.coordinates.at(i)[0] + aside, latitude: flight.coordinates.at(i)[1], label, ...extra });
  return router.plan([at(0, 'Home', {}, 0.0002), at(0, codes[0], { mode: 'walk' }), at(-1, codes[1], { mode: 'fly', stayMinutes: 5 }), at(-1, 'Hotel', { mode: 'walk' }, 0.0002)], { mode: 'walk' });
}

async function followTrip(plane, { landed = null, late = 0 } = {}) {
  let clock = 0; const saved = {};
  const phone = { id: 'android:USB123', serial: 'USB123', name: 'Test phone', platform: 'android', connection: 'usb', state: 'ready' }, sent = [], alerts = [];
  const adapter = { status: async () => ({ available: true, message: 'Ready' }), list: async () => [phone], prepare: async () => {}, set: async (device, point) => sent.push(point), clear: async () => {}, reset: async () => {}, dispose: async () => {} };
  adapter.successor = () => adapter;
  const unfinished = { queue: Promise.resolve(), start: async (route, options) => { saved.route = JSON.parse(JSON.stringify(route)); saved.options = options; }, move: async position => { saved.position = position; }, clear: async () => {}, load: async () => null };
  const c = new Controller({ adapters: { android: adapter }, unfinished, store: { load: async () => defaults(), save: async () => {} }, router: new Router({ airports, random: seededRandom(1) }), flights: new FlightTracker({ fetcher: plane.fetcher, now: plane.now }), now: plane.now, clock: () => clock, random: seededRandom(1) });
  c.on('alert', alert => alerts.push(alert));
  await c.init();
  const trip = await planTrip(['SMF', 'PHX'], 1); c.usePlannedRoute(trip);
  for (let i = 0; i < late; i++) plane.second();
  await c.startRoute({ deviceId: phone.id, routeId: trip.id, realistic: true, follow: { callsign: 'SWA1234', underway: late > 0 } });
  clearTimeout(c.routeTimer);
  const flight = c.followedFlight(), seen = { following: new Set(), waiting: 0, stays: 0, messages: new Set(), restored: 0 };
  flight.listening = true; // The test polls by itself, so no real timer decides the outcome.
  let next = 0, last = null, busiest = 0;
  for (let second = 0; c.state.route.status === 'running'; second++) {
    assert.ok(second < 40_000, 'the trip never ends');
    plane.second(); clock += 1000;
    if (second >= next && !flight.landing) { await flight.poll(); next = second + flight.pollSeconds(); if (landed && flight.stage === 'track' && !flight.landing && plane.airborne > 3000) flight.land(landed); }
    const before = performance.now(); await c.tickRoute(); clearTimeout(c.routeTimer); busiest = Math.max(busiest, performance.now() - before);
    const { route } = c.state, point = route.point;
    if (last) assert.ok(distanceBetween(place(last), place(point)) < 350, `the phone jumped while ${route.message}`);
    last = point; seen.following.add(route.following ?? null); seen.messages.add(route.message);
    if (route.following && route.waiting) seen.waiting++;
    if (route.staying) seen.stays++;
    assert.ok(Number.isFinite(route.remainingSeconds) && route.remainingSeconds >= 0 && route.progress >= 0 && route.progress <= 1);
    if (second % 900 === 0 && saved.position.leg != null) {
      // Closing Wraith now would continue from here, without the plane.
      c.savePosition(route.id);
      const again = restorePosition(createRouteMotion(normalizeRoute(saved.route), { ...saved.options, seed: 1 }), saved.position);
      assert.ok(distanceBetween(place(currentPoint(again)), place(point)) < 1000, `continuing would jump while ${route.message}`); seen.restored++;
    }
  }
  assert.equal(c.state.route.status, 'completed');
  await c.dispose();
  return { c, trip, seen, last, alerts, busiest };
}

test('a trip waits at the gate for a real plane, follows it, then carries on to the last stop', async () => {
  const { c, trip, seen, last, busiest } = await followTrip(await pretendPlane(['SMF', 'PHX'], { hidden: plane => plane.altitude == null }));
  assert.deepEqual(trip.legs.map(leg => leg.mode), ['walk', 'fly', 'walk', 'walk'].slice(0, trip.legs.length));
  assert.deepEqual([...seen.following], [null, 'WN1234']);
  assert.ok(seen.waiting > 60 && seen.stays > 200 && seen.restored > 5);
  assert.ok(distanceBetween(place(last), place(trip.stops.at(-1))) < 10);
  assert.ok([...seen.messages].some(message => /^Following WN1234/.test(message)));
  assert.equal(c.plannedRoute.id, trip.id); assert.equal(c.plannedRoute.stops.length, 4);
  normalizeRoute(JSON.parse(JSON.stringify(c.plannedRoute)));
  assert.ok(busiest < 1000, `one update took ${Math.round(busiest)} ms`);
});

test('a plane that left while the phone was on its way is followed later', async () => {
  const { seen, last, trip } = await followTrip(await pretendPlane(['SMF', 'PHX']), { late: 3600 });
  assert.equal(seen.waiting < 30, true);
  assert.ok(distanceBetween(place(last), place(trip.stops.at(-1))) < 10);
});

test('a plane that lands somewhere else ends the trip there', async () => {
  const tucson = await airports.read('KTUS');
  const { c, seen, last, alerts } = await followTrip(await pretendPlane(['SMF', 'TUS']), { landed: tucson });
  assert.ok(distanceBetween(place(last), [tucson.lon, tucson.lat]) < 5000);
  assert.equal(c.plannedRoute.stops.length, 3); normalizeRoute(JSON.parse(JSON.stringify(c.plannedRoute)));
  assert.ok([...seen.messages].some(message => /TUS instead.*The trip ends there\./.test(message)));
  assert.match(alerts.at(-1).body, /Tucson/);
});

test('a real flight can be planned for later, but not to arrive at a time', async () => {
  const phone = { id: 'android:USB123', serial: 'USB123', name: 'Test phone', platform: 'android', connection: 'usb', state: 'ready' };
  const adapter = { status: async () => ({ available: true, message: 'Ready' }), list: async () => [phone], prepare: async () => {}, set: async () => {}, clear: async () => {}, reset: async () => {}, dispose: async () => {} };
  let now = 1_700_000_000_000;
  const c = new Controller({ adapters: { android: adapter }, store: { load: async () => defaults(), save: async () => {} }, router: new Router({ airports }), flights: new FlightTracker({ fetcher: async () => answer({ ac: [] }) }), now: () => now, random: seededRandom(1) });
  await c.init();
  const trip = await planTrip(['SMF', 'PHX'], 1); c.usePlannedRoute(trip);
  const start = { deviceId: phone.id, routeId: trip.id, follow: { callsign: 'SWA1234', underway: true } };
  await assert.rejects(c.scheduleRoute({ ...start, arriveAt: now + 20 * 3600_000 }), /real plane decides when you arrive/);
  await c.scheduleRoute({ ...start, leaveAt: now + 600_000 });
  assert.equal(c.state.schedule.arriveAt, null);
  now += 600_500; await c.checkSchedule(); clearTimeout(c.routeTimer);
  assert.equal(c.state.route.status, 'running'); assert.equal(c.followedFlight().callsign, 'SWA1234'); assert.equal(c.followedFlight().underway, false);
  await assert.rejects(c.updateRouteOptions({ follow: null }), /already left the gate/);
  while (!c.motion.following) c.motion.step(1);
  c.followLeg(c.state.route); assert.equal(c.state.route.following, 'WN1234');
  await c.updateRouteOptions({ follow: null });
  assert.equal(c.state.route.following, null); assert.match(c.state.route.message, /^Flying to PHX/); assert.equal(c.followedFlight(), null);
  await c.dispose();
});

test('a plane that landed before it was heard clear of its runway is still followed there', async () => {
  const route = await plan(['SMF', 'PHX'], 1), [from, to] = await Promise.all(['KSMF', 'KPHX'].map(code => airports.read(code)));
  let now = 1_700_000_000_000;
  const runway = route.coordinates[route.profile.flights[0].departure.runwayStart];
  const seen = { at: now, hex: 'a1b2c3', latitude: runway[1], longitude: runway[0], ground: false, altitude: 300, speed: 80, climb: 8 };
  seen.track = bearing([from.lon, from.lat], runway);
  const reports = [seen, { ...seen, at: now + 7_000_000, latitude: to.lat, longitude: to.lon, ground: true }];
  const tracker = { locate: async () => reports.shift(), departed: async () => [] };
  const flight = new FollowedFlight({ route, from, to, airports, tracker, callsign: 'SWA1234', now: () => now, random: seededRandom(1) });
  await flight.poll(); await flight.poll();
  assert.ok(flight.landing);
  let last = flight.at;
  for (let second = 0; !flight.done; second++) {
    assert.ok(second < 20_000, 'the flight never ends');
    now += 1000;
    const { point } = flight.step(1);
    assert.ok(distanceBetween(place(last), place(point)) < 350); last = point;
  }
  assert.ok(distanceBetween(place(flight.at), route.coordinates.at(-1)) < 1);
});

test('airports without a usable map can still be followed from and to', async () => {
  const plane = await pretendPlane(['SMF', 'PHX'], { seed: 3 });
  const bare = code => Object.assign(Object.create(Object.getPrototypeOf(code)), code, { ground: () => null });
  const [from, to] = await Promise.all(['KSMF', 'KPHX'].map(async code => bare(await airports.read(code))));
  const route = await new Router({}).plan(plane.route.waypoints, { mode: 'fly' });
  const flight = new FollowedFlight({ route, from, to, airports, tracker: new FlightTracker({ fetcher: plane.fetcher, now: plane.now }), callsign: 'SWA1234', now: plane.now, random: seededRandom(3) });
  for (let second = 0, next = 0; !flight.done; second++) {
    assert.ok(second < 60_000, 'the flight never ends');
    plane.second();
    if (second >= next && !flight.landing) { await flight.poll(); next = second + flight.pollSeconds(); assert.equal(flight.failures, 0); }
    flight.step(1);
  }
  assert.deepEqual(normalizeRoute(flight.flown).profile.flights, [{ departure: null, arrival: null }]);
});

test('one unreadable position does not lose the takeoff, and the airline route list is downloaded once', async () => {
  const now = 1_700_000_000_000, row = seconds => [seconds, 33.9, -118.4 - seconds / 1000, 2000, 300, 270, 0, 1500];
  let downloads = 0;
  const tracker = new FlightTracker({ now: () => now, fetcher: async url => {
    if (url.endsWith('.csv.gz')) { downloads += 1; return new Response(gzipSync('SWA1,SWA,1,SWA,KSMF-KPHX\nSWA2,SWA,2,SWA,KSMF-KLAS')); }
    return answer({ timestamp: now / 1000 - 500, trace: [row(300), [310, null, null], ['x', 1, 1], row(320)] });
  } });
  assert.equal((await tracker.departed('a1b2c3')).length, 2);
  const [first, second] = await Promise.all([tracker.routes(['SWA1']), tracker.routes(['SWA2', 'SWA3'])]);
  assert.deepEqual([first.get('SWA1'), second.get('SWA2'), second.get('SWA3'), downloads], [['KSMF', 'KPHX'], ['KSMF', 'KLAS'], [], 1]);
});
