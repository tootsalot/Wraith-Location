import test from 'node:test';
import assert from 'node:assert/strict';
import { Motion, MODES, findTurns, estimateSeconds, estimateTrip, DRIVE_VARIATION_MPH, UNKNOWN_ROAD_MPH, clampSpeedMph, FlightMotion, FLIGHT_GATE_MINUTES, FLIGHT_HOLD_SECONDS, FLIGHT_ARRIVAL_HOLD_SECONDS, createMotion } from '../backend/motion.mjs';
import { flightPath } from '../backend/routing.mjs';
import { measurePath, distanceBetween, pointAlong, MPS_PER_MPH, simplifyPath } from '../backend/geo.mjs';

const straight = measurePath([[0, 0], [0.018, 0]]); // About 2 km.
const corner = measurePath([[0, 0], [0.0045, 0], [0.0045, 0.0045]]); // 500 m, a right angle, 500 m.
const posted30 = { spans: [[0, 1, 30 * 1.609344, 1]], signals: [] };
const mph = mps => mps / MPS_PER_MPH;
const run = (motion, seconds) => { const samples = []; for (let i = 0; i < seconds && !motion.done; i++) samples.push(motion.step(1)); return samples; };

test('constant playback keeps the original exact 45 mph motion without jitter', () => {
  const motion = new Motion(straight, posted30, { realistic: false });
  const step = motion.step(1);
  assert.ok(Math.abs(step.distance - 45 * MPS_PER_MPH) < 1e-9);
  assert.deepEqual(step.point, pointAlong(straight, step.distance));
  assert.equal(step.waiting, false);
});

test('realistic driving accelerates smoothly and cruises near the posted limit', () => {
  const motion = new Motion(straight, posted30, { mode: 'drive', realistic: true, topSpeedMph: 80, seed: 7 });
  const samples = run(motion, 70);
  assert.ok(mph(samples[0].speedMps) < 10, 'Starts from standstill.');
  for (let i = 1; i < samples.length; i++) assert.ok(samples[i].speedMps - samples[i - 1].speedMps <= MODES.drive.accel + 1e-9, 'No instant speed jumps.');
  const cruising = samples.slice(25, 60).map(s => mph(s.speedMps));
  assert.ok(Math.min(...cruising) >= 30 * 0.95 - DRIVE_VARIATION_MPH * 0.25 - 0.01, `cruise ${Math.min(...cruising)}`);
  assert.ok(Math.max(...cruising) <= 30 * 0.95 + DRIVE_VARIATION_MPH * 0.5 + 0.01, `cruise ${Math.max(...cruising)}`);
  assert.equal(samples[30].posted, true);
  assert.ok(Math.abs(mph(samples[30].limitMps) - 30) < 1e-9);
});

test('the speed slider caps realistic motion', () => {
  const motion = new Motion(straight, { spans: [[0, 1, 100, 1]], signals: [] }, { realistic: true, topSpeedMph: 25, seed: 3 });
  const samples = run(motion, 60);
  assert.ok(samples.every(s => mph(s.speedMps) <= 25 + 1e-9));
  motion.setOptions({ topSpeedMph: 15 });
  for (const s of run(motion, 20).slice(5)) assert.ok(mph(s.speedMps) <= 15 + 1e-9);
});

test('red lights stop the phone at the signal, wait, then pull away', () => {
  const signalAt = 1; const path = measurePath([[0, 0], [0.004, 0], [0.008, 0]]);
  // A random source of 0 makes every light red, uses the shortest wait and disables noise.
  const motion = new Motion(path, { spans: [[0, 2, 48, 1]], signals: [signalAt] }, { realistic: true, topSpeedMph: 60, random: () => 0 });
  const samples = run(motion, 200);
  const waiting = samples.filter(s => s.waiting);
  assert.ok(waiting.length >= MODES.drive.dwell[0] - 1, 'Waited at the light.');
  assert.ok(waiting.every(s => Math.abs(s.distance - path.cumulative[signalAt]) < 0.01 && s.speedMps === 0));
  const before = samples.indexOf(waiting[0]);
  assert.ok(samples[before - 1].speedMps < 12, 'Braked before the light.');
  assert.ok(motion.done, 'Continued to the destination.');
});

test('corners slow drivers to a believable turning speed', () => {
  assert.equal(findTurns(corner).length, 1);
  assert.ok(Math.abs(findTurns(corner)[0].angle - 90) < 1);
  const motion = new Motion(corner, { spans: [[0, 2, 72, 1]], signals: [] }, { realistic: true, topSpeedMph: 80, random: () => 0.5 });
  // Sampled four times a second, so the slowest moment isn't missed between samples.
  const samples = []; while (!motion.done) samples.push(motion.step(0.25));
  const nearTurn = samples.filter(s => Math.abs(s.distance - corner.cumulative[1]) < 15).map(s => mph(s.speedMps));
  assert.ok(nearTurn.length && Math.min(...nearTurn) < 16 && Math.max(...nearTurn) < 27, `turn speeds ${nearTurn}`);
  assert.ok(Math.max(...samples.map(s => mph(s.speedMps))) > 35, 'Faster on the straights.');
});

test('GPS jitter stays within a few metres and arrival holds the exact destination', () => {
  const motion = new Motion(straight, posted30, { realistic: true, topSpeedMph: 80, seed: 11 });
  const samples = run(motion, 400);
  for (const s of samples.slice(0, -1)) {
    const exact = pointAlong(straight, s.distance);
    assert.ok(distanceBetween([exact.longitude, exact.latitude], [s.point.longitude, s.point.latitude]) < 15);
  }
  assert.ok(motion.done);
  assert.deepEqual(samples.at(-1).point, { latitude: 0, longitude: 0.018 });
  assert.equal(samples.at(-1).speedMps, 0);
});

test('walking and cycling follow the chosen speed, and unknown roads use a city default', () => {
  for (const mode of ['walk', 'bike']) {
    const top = MODES[mode].defaultMph;
    const samples = run(new Motion(straight, null, { mode, realistic: true, topSpeedMph: top, seed: 5 }), 120).slice(30);
    const speeds = samples.filter(s => !s.waiting).map(s => mph(s.speedMps)).sort((a, b) => a - b);
    const typical = speeds[Math.floor(speeds.length / 2)];
    assert.ok(speeds.at(-1) <= top + 1e-9 && typical > top * 0.75, `${mode}: median ${typical}, max ${speeds.at(-1)}`);
  }
  const drive = run(new Motion(straight, { spans: [], signals: [] }, { realistic: true, topSpeedMph: 90, seed: 5 }), 60).slice(30);
  assert.ok(drive.every(s => mph(s.speedMps) <= UNKNOWN_ROAD_MPH + DRIVE_VARIATION_MPH * 0.5 + 0.01));
  assert.equal(clampSpeedMph('walk', 50), MODES.walk.maxMph);
});

test('recorded GPX speeds replay at the recorded pace', () => {
  const samples = run(new Motion(straight, { spans: [[0, 1, 36, 2]] }, { realistic: true, topSpeedMph: 80, seed: 2 }), 60).slice(20);
  for (const s of samples.filter(s => !s.waiting)) assert.ok(Math.abs(s.speedMps * 3.6 - 36) < 36 * 0.06);
});

test('remaining time falls as the route progresses and realistic estimates include stops', () => {
  const motion = new Motion(straight, posted30, { realistic: true, topSpeedMph: 80, seed: 4 });
  const first = motion.remainingSeconds();
  run(motion, 30);
  assert.ok(motion.remainingSeconds() < first);
  const constant = estimateSeconds(straight, posted30, { realistic: false, topSpeedMph: 45 });
  assert.ok(Math.abs(constant - straight.distanceMeters / (45 * MPS_PER_MPH)) < 1e-6);
  assert.ok(estimateSeconds(straight, posted30, { realistic: true, topSpeedMph: 80 }) > straight.distanceMeters / (40 * MPS_PER_MPH));
});

// A straight road with a light every `spacing` metres, posted at `limit` mph.
const street = (miles, limit, spacing) => {
  const meters = miles * 1609.344, count = Math.round(meters / 100), step = meters / count / 111195;
  const path = measurePath(Array.from({ length: count + 1 }, (_, i) => [i * step, 0]));
  const every = spacing && Math.round(spacing / 100);
  return [path, { spans: [[0, count, limit * 1.609344, 1]], signals: spacing ? Array.from({ length: Math.floor((count - 1) / every) }, (_, i) => (i + 1) * every) : [] }];
};
const drive = { mode: 'drive', realistic: true, topSpeedMph: 70 };
const averageMph = ([path, profile]) => mph(path.distanceMeters / estimateSeconds(path, profile, drive));

test('drives average normal daytime speeds: slow downtown, moderate on arterials, near the limit on freeways', () => {
  const downtown = averageMph(street(3, 30, 200)), arterial = averageMph(street(5, 45, 800)), freeway = averageMph(street(30, 65, 0));
  assert.ok(downtown > 10 && downtown < 17, `downtown ${downtown}`);
  assert.ok(arterial > 26 && arterial < 36, `arterial ${arterial}`);
  assert.ok(freeway > 62 && freeway < 66, `freeway ${freeway}`);
});

test('the estimate matches the average of many real playbacks', () => {
  for (const mode of ['drive', 'bike']) for (const road of [street(3, 30, 200), street(5, 45, 800)]) {
    const options = { mode, realistic: true, topSpeedMph: MODES[mode].defaultMph }, runs = 40;
    let seconds = 0;
    for (let seed = 1; seed <= runs; seed++) seconds += run(new Motion(...road, { ...options, seed }), 10000).length / runs;
    const estimate = estimateSeconds(...road, options);
    assert.ok(Math.abs(estimate - seconds) < seconds * 0.05, `${mode}: estimate ${estimate}, played ${seconds}`);
  }
});

test('turning without a light sometimes means waiting for a gap', () => {
  const waits = Array.from({ length: 200 }, (_, seed) => new Motion(corner, { spans: [[0, 2, 48, 1]], signals: [] }, { ...drive, seed }).stops);
  const some = waits.filter(stops => stops.length);
  assert.ok(some.length > 70 && some.length < 130, `${some.length} of 200`);
  assert.ok(some.every(([stop]) => Math.abs(stop.at - corner.cumulative[1]) < 1 && stop.dwell >= 2 && stop.dwell <= 12));
});

test('a recorded track gets no invented lights, because its speeds already include its stops', () => {
  const path = street(5, 30, 0)[0], profile = { spans: [[0, path.coordinates.length - 1, 36, 2]] };
  for (let seed = 0; seed < 20; seed++) assert.equal(new Motion(path, profile, { ...drive, seed }).stops.length, 0);
});

test('path simplification keeps corners and drops redundant points', () => {
  const dense = Array.from({ length: 101 }, (_, i) => [i * 0.00001, 0]).concat([[0.001, 0.001]]);
  assert.deepEqual(simplifyPath(dense, 1), [[0, 0], [0.001, 0], [0.001, 0.001]]);
});


// Chicago to New York, about 1,150 km, and a short Chicago to Milwaukee hop.
const longFlight = flightPath([{latitude: 41.8789, longitude: -87.6359}, {latitude: 40.7128, longitude: -74.006}]);
const longPath = measurePath(longFlight.coordinates);
const flySample = (motion, limit = 30000) => { const samples = []; while (!motion.done && samples.length < limit) samples.push(motion.step(1)); return samples; };

test('a flight waits at the gate, taxis, holds, takes off, cruises, lands and taxis in, in order', () => {
  const motion = new FlightMotion(longPath, longFlight.profile, { realistic: true, topSpeedMph: 520, seed: 4 });
  const samples = flySample(motion);
  const phases = samples.map(s => s.phase).filter((phase, i, all) => phase !== all[i - 1]);
  assert.deepEqual(phases, ['boarding', 'taxiing', 'holding', 'takeoff', 'climbing', 'cruising', 'descending', 'landing', 'taxiing', 'parking', 'taxiing', 'arrived']);
  const boarding = samples.filter(s => s.phase === 'boarding').length;
  const gate = FLIGHT_GATE_MINUTES.defaultMinutes * 60;
  assert.ok(boarding >= gate - 1 && boarding <= gate * 1.4 + 1, `boarding ${boarding}`);
  const holding = samples.filter(s => s.phase === 'holding').length;
  assert.ok(holding >= FLIGHT_HOLD_SECONDS[0] - 1 && holding <= FLIGHT_HOLD_SECONDS[1] + 1);
  const parking = samples.filter(s => s.phase === 'parking').length;
  assert.ok(parking >= FLIGHT_ARRIVAL_HOLD_SECONDS[0] - 1 && parking <= FLIGHT_ARRIVAL_HOLD_SECONDS[1] + 1);
  // Within a second of leaving the runway the aircraft may still be braking through 18 mph.
  assert.ok(samples.filter(s => s.phase === 'taxiing').every(s => mph(s.speedMps) <= 19), 'Taxi stays near 18 mph.');
  const cruise = samples.filter(s => s.phase === 'cruising').map(s => mph(s.speedMps));
  assert.ok(Math.min(...cruise) >= 520 * 0.95 - 1e-9 && Math.max(...cruise) <= 520 * 1.03 + 1e-9);
  // Speed never jumps: no change is faster than 2.5 m/s in a second, apart from the last
  // creep at walking pace into the gate or the runway hold.
  for (let i = 1; i < samples.length; i++) assert.ok(Math.abs(samples[i].speedMps - samples[i - 1].speedMps) <= (samples[i].waiting ? 3 : 2.5) + 1e-9);
  const minutes = samples.length / 60;
  assert.ok(minutes > 155 && minutes < 210, `total ${minutes} min with a 45 to 63 min gate wait`);
  assert.deepEqual(samples.at(-1).point, pointAlong(longPath, longPath.distanceMeters));
});

test('flight remaining time is close to the real trip and counts down', () => {
  const motion = new FlightMotion(longPath, longFlight.profile, { realistic: true, topSpeedMph: 520, seed: 9 });
  const estimate = motion.remainingSeconds();
  const halfway = []; let seconds = 0;
  while (!motion.done) { motion.step(1); seconds++; if (seconds === 3000) halfway.push(motion.remainingSeconds()); }
  assert.ok(Math.abs(estimate - seconds) < 4 * 60, `estimate ${estimate} actual ${seconds}`);
  assert.ok(Math.abs(halfway[0] - (seconds - 3000)) < 4 * 60);
  // The planning estimate uses the middle of each wait: gate within 9 min, takeoff line within 5, arrival gate within 3.
  assert.ok(Math.abs(estimateSeconds(longPath, longFlight.profile, { mode: 'fly', realistic: true, topSpeedMph: 520 }) - seconds) < (4 + 9 + 5 + 3) * 60);
});

test('trip estimates include every wait and say how long they are', () => {
  const trip = flightPath([{latitude: 41.8789, longitude: -87.6359}, {latitude: 43.0389, longitude: -87.9065}, {latitude: 42.3314, longitude: -83.0458}]);
  const path = measurePath(trip.coordinates), options = { mode: 'fly', realistic: true, topSpeedMph: 520 };
  const short = estimateTrip(path, trip.profile, { ...options, gateMinutes: 30 }), long = estimateTrip(path, trip.profile, { ...options, gateMinutes: 60 });
  // Two flights, each with the middle gate wait (20% extra), takeoff line (15 min) and wait for a gate (5 min).
  assert.ok(Math.abs(long.gateSeconds - 2 * 72 * 60) < 1e-6);
  assert.ok(Math.abs(long.waitSeconds - 2 * (72 + 15 + 5) * 60) < 1e-6);
  assert.ok(Math.abs((long.seconds - short.seconds) - (long.waitSeconds - short.waitSeconds)) < 1e-6);
  assert.equal(estimateTrip(path, trip.profile, { ...options, realistic: false }).waitSeconds, 0);
  // Play the flight: the time spent waiting matches what the remaining time promised.
  const motion = createMotion(path, trip.profile, { ...options, gateMinutes: 30, seed: 6 });
  const promised = motion.remainingWaitSeconds(), waited = flySample(motion).filter(s => s.waiting).length;
  assert.ok(Math.abs(promised - waited) <= 4, `promised ${promised} waited ${waited}`);
  assert.equal(motion.remainingWaitSeconds(), 0);
});

test('flights take about as long after the gate wait as airline schedules', () => {
  // Southwest's published average flight times in minutes (December 2026), averaged over both directions
  // where both were found, because the model has no wind.
  const airports = { PHX: [33.4343, -112.0116], BUR: [34.2007, -118.3587], LAX: [33.9425, -118.4081], LAS: [36.0801, -115.1522], DAL: [32.8471, -96.8518], HOU: [29.6454, -95.2789], DEN: [39.8617, -104.6731], MDW: [41.786, -87.7524], BWI: [39.1754, -76.6684] };
  for (const [from, to, minutes] of [['DAL', 'HOU', 70], ['LAX', 'LAS', 76], ['PHX', 'BUR', 88], ['DEN', 'MDW', 148], ['BWI', 'LAX', 320]]) {
    const trip = flightPath([from, to].map(code => ({ latitude: airports[code][0], longitude: airports[code][1] })));
    const { seconds, gateSeconds } = estimateTrip(measurePath(trip.coordinates), trip.profile, { mode: 'fly', realistic: true, topSpeedMph: 520 });
    assert.ok(Math.abs((seconds - gateSeconds) / 60 - minutes) < 10, `${from} to ${to}: ${(seconds - gateSeconds) / 60} min, schedule ${minutes}`);
  }
});

test('the shortest allowed flight still completes every phase', () => {
  const trip = flightPath([{ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 0.181 }]);
  const motion = new FlightMotion(measurePath(trip.coordinates), trip.profile, { realistic: true, topSpeedMph: 520, seed: 3 });
  const estimate = motion.remainingSeconds(), samples = flySample(motion);
  assert.ok(motion.done);
  for (const phase of ['boarding', 'holding', 'takeoff', 'climbing', 'descending', 'landing', 'parking']) assert.ok(samples.some(s => s.phase === phase), phase);
  assert.ok(Math.abs(estimate - samples.length) < 60);
});

test('road estimates include red lights, and the wait counts down to zero', () => {
  const path = measurePath([[0, 0], [0.004, 0], [0.008, 0]]), options = { mode: 'drive', realistic: true, topSpeedMph: 60, random: () => 0 };
  const motion = new Motion(path, { spans: [[0, 2, 48, 1]], signals: [1] }, options);
  const clear = new Motion(path, { spans: [[0, 2, 48, 1]], signals: [] }, options);
  assert.equal(motion.remainingWaitSeconds(), MODES.drive.dwell[0]);
  assert.equal(clear.remainingWaitSeconds(), 0);
  assert.ok(motion.remainingSeconds() >= clear.remainingSeconds() + MODES.drive.dwell[0]);
  const waits = run(motion, 200).filter(s => s.waiting).map(s => s.waitSeconds);
  assert.ok(waits.length && waits.every((s, i) => s > 0 && (i === 0 || s < waits[i - 1])));
  assert.equal(motion.remainingWaitSeconds(), 0);
});

test('every leg of a multi-stop flight gets its own gate wait and landing', () => {
  const trip = flightPath([{latitude: 41.8789, longitude: -87.6359}, {latitude: 43.0389, longitude: -87.9065}, {latitude: 42.3314, longitude: -83.0458}]);
  const motion = createMotion(measurePath(trip.coordinates), trip.profile, { mode: 'fly', realistic: true, topSpeedMph: 520, seed: 2 });
  assert.ok(motion instanceof FlightMotion);
  const phases = flySample(motion).map(s => s.phase).filter((phase, i, all) => phase !== all[i - 1]);
  assert.equal(phases.filter(p => p === 'boarding').length, 2);
  assert.equal(phases.filter(p => p === 'landing').length, 2);
});

test('constant flight playback moves at exactly the chosen speed with no gate wait', () => {
  const motion = new FlightMotion(longPath, longFlight.profile, { realistic: false, topSpeedMph: 500 });
  const step = motion.step(1);
  assert.ok(Math.abs(step.distance - 500 * MPS_PER_MPH) < 1e-9);
  assert.equal(step.waiting, false);
  assert.ok(Math.abs(motion.remainingSeconds() - (longPath.distanceMeters - step.distance) / (500 * MPS_PER_MPH)) < 1e-6);
});

test('gate waits and runway holds vary from flight to flight', () => {
  const trip = flightPath([{latitude: 41.8789, longitude: -87.6359}, {latitude: 43.0389, longitude: -87.9065}, {latitude: 42.3314, longitude: -83.0458}]);
  const waits = [1, 2, 3].flatMap(seed => new FlightMotion(measurePath(trip.coordinates), trip.profile, { realistic: true, gateMinutes: 30, seed }).stops);
  const gates = waits.filter(s => s.kind === 'boarding').map(s => s.dwell), holds = waits.filter(s => s.kind === 'holding').map(s => s.dwell);
  assert.ok(gates.every(d => d >= 30 * 60 && d <= 30 * 60 * 1.4));
  assert.equal(new Set(gates.map(Math.round)).size, gates.length, 'No two gate waits are the same.');
  assert.equal(new Set(holds.map(Math.round)).size, holds.length, 'No two runway holds are the same.');
});

test('roads without signal data get as many invented stops however they are divided', () => {
  const path = measurePath(Array.from({ length: 101 }, (_, i) => [i * 0.002, 0])); // About 22 km.
  const count = mode => { let stops = 0; for (let seed = 1; seed <= 60; seed++) stops += new Motion(path, null, { mode, realistic: true, seed }).stops.length; return stops / 60; };
  const [drive, walk] = [count('drive'), count('walk')];
  // One place every 900 m on average, 15% of them a stop.
  assert.ok(Math.abs(drive - 3.6) < 0.8, `${drive}`); assert.ok(Math.abs(walk - 3.6) < 0.8, `${walk}`);
});

test('a posted road without a known limit does not stop a bike', () => {
  const path = measurePath([[0, 0], [0.01, 0]]);
  const motion = new Motion(path, { spans: [[0, 1, null, 1]], signals: [] }, { mode: 'bike', realistic: true, seed: 1 });
  for (let i = 0; i < 60; i++) motion.step(1);
  assert.ok(motion.distance > 100);
});

test('the way to the opposite side of the globe is a real path', () => {
  const start = [0, 0], end = [180, 0], path = measurePath([start, end]);
  let last = start;
  for (let i = 1; i <= 100; i++) {
    const point = pointAlong(path, path.distanceMeters * i / 100), next = [point.longitude, point.latitude];
    assert.ok(Math.abs(distanceBetween(last, next) - path.distanceMeters / 100) < 1000); last = next;
  }
});
