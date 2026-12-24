import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Airports, AirportMap, AIRPORT_FILE_MAGIC } from '../backend/airports.mjs';
import { bearing, distanceBetween, measurePath } from '../backend/geo.mjs';
import { createMotion, estimateTrip, seededRandom } from '../backend/motion.mjs';
import { Router, normalizeRoute } from '../backend/routing.mjs';

const bundled = new Airports(fileURLToPath(new URL('../resources/airports/airports.bin', import.meta.url)));
const metres = coordinates => measurePath(coordinates).distanceMeters;

// A made-up airport on the equator: one 3 km east-west runway with a taxiway along its north
// side, joined at both ends and in the middle, and a terminal north of the middle.
const entry = { icao: 'TEST', iata: 'TST', name: 'Test Field', lat: 0, lon: 0 };
const field = () => ({
  nodes: [-1350, 0, 0, 0, 1350, 0, -1350, 200, 0, 200, 1350, 200],
  ways: [[0, 3, 4, 5, 2], [4, 1]],
  runways: [['09/27', [0, 1, 2]]],
  gates: [['A1', -100, 280, 0], ['A2', 100, 280, 0], ['B1', 300, 280, 1]],
  terminals: [['Terminal A', 0, 320], ['Terminal B', 300, 320]],
});
const map = change => { const data = field(); change?.(data); return new AirportMap(entry, data); };

test('a departure goes from the gate along the taxiway to the runway end that faces its heading', () => {
  const east = map().ground('departure', { heading: 80, gate: 'a1' });
  assert.equal(east.gate, 'A1'); assert.equal(east.terminal, 'Terminal A'); assert.equal(east.runway, '09');
  assert.ok(distanceBetween(east.coordinates[0], [-0.001, 0.0028]) < 1, 'Starts at the gate.');
  assert.ok(distanceBetween(east.coordinates[east.runwayIndex], [-0.0135, 0]) < 1, 'Joins the runway at its west end.');
  assert.ok(distanceBetween(east.coordinates.at(-1), [0.0135, 0]) < 1, 'Takes off toward the east.');
  assert.equal(map().ground('departure', { heading: 260, gate: 'A1' }).runway, '27');
});

test('an arrival leaves the runway after slowing down and ends at the gate', () => {
  const west = map().ground('arrival', { heading: 270, gate: 'B1' });
  assert.equal(west.runway, '27');
  assert.ok(distanceBetween(west.coordinates[0], [0.0135, 0]) < 1, 'Lands at the east end.');
  assert.ok(distanceBetween(west.coordinates[west.runwayIndex], [-0.0135, 0]) < 1, 'The middle exit at 1.5 km is too soon.');
  assert.ok(distanceBetween(west.coordinates.at(-1), [0.003, 0.0028]) < 1, 'Ends at the gate.');
});

test('a terminal or gate choice is respected, and a random choice can be repeated', () => {
  assert.equal(map().ground('departure', { heading: 90, terminal: 'Terminal B' }).gate, 'B1');
  assert.equal(map().ground('departure', { heading: 90, random: () => 0.5 }).gate, 'A2');
  assert.throws(() => map().ground('departure', { heading: 90, gate: 'Z99' }), /Gate Z99 isn't on Wraith's map of Test Field/);
  assert.throws(() => map().ground('sideways', { heading: 90 }), /departure or arrival/);
  assert.throws(() => map().ground('departure', {}), /heading/);
});

test('missing airport data falls back step by step', () => {
  const noGates = map(data => { data.gates = []; }).ground('departure', { heading: 90 });
  assert.equal(noGates.gate, null); assert.equal(noGates.terminal, 'Terminal A');
  assert.ok(distanceBetween(noGates.coordinates[0], [0, 0.0032]) < 1, 'Starts at the terminal.');
  assert.equal(map(data => { data.gates = []; data.terminals = []; }).ground('departure', { heading: 90 }), null);
  assert.equal(map(data => { data.ways = []; }).ground('departure', { heading: 90 }), null);
  assert.equal(map(data => { data.runways = []; }).ground('departure', { heading: 90 }), null);
});

test('a runway without a taxiway to its end is reached along the runway itself', () => {
  const plan = map(data => { data.ways = [[3, 4, 5], [4, 1]]; }).ground('departure', { heading: 90, gate: 'A1' });
  assert.ok(distanceBetween(plan.coordinates[plan.runwayIndex], [-0.0135, 0]) < 1);
  assert.ok(metres(plan.coordinates) > 4500, 'Taxis back along the runway, then uses all of it.');
});

test('a damaged airport file is refused', async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), 'wraith-airports-')), 'airports.bin');
  await writeFile(file, 'not an airport file');
  await assert.rejects(new Airports(file).load(), /not readable/);
  const packed = gzipSync(JSON.stringify(field())), size = Buffer.alloc(4);
  const head = gzipSync(JSON.stringify({ airports: [{ ...entry, offset: 0, size: packed.length }] }));
  size.writeUInt32LE(head.length);
  await writeFile(file, Buffer.concat([Buffer.from(AIRPORT_FILE_MAGIC), size, head, packed]));
  assert.equal((await new Airports(file).read('TST')).gates.length, 3);
});

test('a stop finds the airport it is at, and nowhere else', async () => {
  assert.equal((await bundled.near({ latitude: 38.6954, longitude: -121.5908 })).iata, 'SMF');
  assert.equal((await bundled.near({ latitude: 33.4342, longitude: -112.0078 })).iata, 'PHX');
  assert.equal(await bundled.near({ latitude: 41.8789, longitude: -87.6399 }), null); // Union Station, Chicago.
  assert.equal(await bundled.read('NOPE'), null);
});

// The 50 busiest US airports by passengers, with Sacramento and Burbank, and large ones elsewhere.
// Overture names no terminal building for most gates at these; the gates still work there.
const UNNAMED_TERMINALS = ['MCI', 'MSY', 'HOU', 'IST', 'BCN'];
const BUSY = `ATL DFW DEN ORD LAX JFK CLT LAS MCO MIA PHX SEA SFO EWR IAH BOS MSP FLL LGA DTW PHL SLC BWI DCA SAN IAD TPA BNA AUS MDW
  HNL DAL PDX STL RDU HOU SMF MSY SJC SNA OAK BUR ONT CLE PIT CVG IND CMH MCI SAT TUS LHR CDG AMS FRA MAD BCN IST DXB DOH SIN HKG HND
  NRT ICN BKK DEL BOM SYD MEL YYZ YVR MEX CUN GRU MUC FCO LGW ZRH CPH DUB PEK PVG CAN`.split(/\s+/);

test('Sacramento and the busiest airports have terminals, gates and taxi routes both ways', async () => {
  for (const code of BUSY) {
    const airport = await bundled.read(code);
    assert.ok(airport.gates.length >= 10, `${code} has ${airport.gates.length} gates`);
    if (!UNNAMED_TERMINALS.includes(code)) {
      const known = airport.gates.filter(gate => gate.terminal).length;
      assert.ok(known >= airport.gates.length / 2, `${code} has a terminal for ${known} of ${airport.gates.length} gates`);
    }
    for (const heading of [0, 90, 180, 270]) for (const direction of ['departure', 'arrival']) for (const pick of [0, 0.5, 0.99]) {
      const plan = airport.ground(direction, { heading, random: () => pick });
      assert.ok(plan?.gate, `${code} ${direction} ${heading} starts or ends at a gate`);
      const taxi = direction === 'departure' ? plan.coordinates.slice(0, plan.runwayIndex + 1) : plan.coordinates.slice(plan.runwayIndex);
      const runway = direction === 'departure' ? plan.coordinates.slice(plan.runwayIndex) : plan.coordinates.slice(0, plan.runwayIndex + 1);
      assert.ok(metres(taxi) < 15000, `${code} ${direction} ${heading} gate ${plan.gate} taxis ${Math.round(metres(taxi))} m`);
      assert.ok(metres(runway) > 1000, `${code} ${direction} ${heading} uses ${Math.round(metres(runway))} m of runway ${plan.runway}`);
    }
  }
});

test('a stop on a gate uses that gate, and a stop beside a terminal uses one close by', async () => {
  const airport = await bundled.read('SMF');
  const place = ([longitude, latitude]) => ({ longitude, latitude });
  const gate = airport.gates.find(item => item.ref === 'B14');
  for (const random of [() => 0, () => 0.99]) assert.equal(airport.gateFor({ near: place(airport.coordinate(gate.at)), random }).ref, 'B14');
  const terminal = airport.terminals.find(item => item.name === 'Terminal A');
  for (const pick of [0, 0.5, 0.99]) {
    const chosen = airport.gateFor({ near: place(airport.coordinate(terminal.at)), random: () => pick });
    assert.ok(Math.hypot(chosen.at[0] - terminal.at[0], chosen.at[1] - terminal.at[1]) <= 800, chosen.ref);
  }
});

const stop = async code => { const entry = (await bundled.load()).find(airport => airport.iata === code); return { latitude: entry.lat, longitude: entry.lon, label: code }; };
const fly = async (codes, seed = 3) => new Router({ airports: bundled, random: seededRandom(seed) }).plan(await Promise.all(codes.map(stop)), { mode: 'fly' });

test('a Fly route runs from gate to runway to gate, and a connection leaves the gate it reached', async () => {
  const route = await fly(['SMF', 'PHX', 'BUR']), { flights, legs } = route.profile;
  assert.equal(flights.length, 2);
  for (const [i, { departure, arrival }] of flights.entries()) {
    assert.ok(departure.gate && departure.runway && arrival.gate && arrival.runway);
    assert.ok(legs[i] < departure.runwayStart && departure.runwayStart < arrival.runwayStart && arrival.runwayExit < legs[i + 1]);
    // In the air the plane only turns gently, including where it leaves and joins the runways.
    const air = route.coordinates.slice(departure.runwayStart, arrival.runwayExit + 1).filter((point, j, all) => !j || distanceBetween(point, all[j - 1]) > 100);
    for (let j = 2; j < air.length; j++) {
      const turn = Math.abs(((bearing(air[j - 1], air[j]) - bearing(air[j - 2], air[j - 1]) + 540) % 360) - 180);
      assert.ok(turn < 10, `flight ${i + 1} turns ${turn.toFixed(1)} degrees at once`);
    }
  }
  assert.equal(flights[1].departure.gate, flights[0].arrival.gate);
  const phoenix = await bundled.read('PHX'), gate = phoenix.gates.find(item => item.ref === flights[0].arrival.gate);
  assert.ok(distanceBetween(route.coordinates[legs[1]], phoenix.coordinate(gate.at)) < 2);
  assert.deepEqual(normalizeRoute(structuredClone(route)).profile, route.profile, 'A saved flight keeps its gates and runways.');
  for (const break_ of [f => { f[0].departure.runwayStart = f[0].arrival.runwayStart + 1; }, f => f.pop(), f => { f[1].arrival.runwayExit = 1e9; }]) {
    const damaged = structuredClone(route); break_(damaged.profile.flights);
    assert.throws(() => normalizeRoute(damaged), /Invalid flight data/);
  }
});

test('gate to gate flights play every phase in order and keep to airline times', async () => {
  const options = { mode: 'fly', realistic: true, topSpeedMph: 520 };
  // The same Southwest averages as in motion.test.mjs.
  for (const [from, to, minutes] of [['DAL', 'HOU', 70], ['LAX', 'LAS', 76], ['PHX', 'BUR', 88], ['DEN', 'MDW', 148], ['BWI', 'LAX', 320]]) {
    const route = await fly([from, to]), path = measurePath(route.coordinates);
    const { seconds, gateSeconds } = estimateTrip(path, route.profile, options);
    assert.ok(Math.abs((seconds - gateSeconds) / 60 - minutes) < 10, `${from} to ${to}: ${(seconds - gateSeconds) / 60} min, schedule ${minutes}`);
  }
  const route = await fly(['PHX', 'BUR']), path = measurePath(route.coordinates), [{ departure, arrival }] = route.profile.flights;
  const motion = createMotion(path, route.profile, { ...options, seed: 5 }), promised = motion.remainingSeconds(), samples = [];
  while (!motion.done && samples.length < 30000) samples.push(motion.step(1));
  assert.ok(Math.abs(promised - samples.length) < 180, `promised ${promised}, took ${samples.length}`);
  assert.deepEqual(samples.map(s => s.phase).filter((phase, i, all) => phase !== all[i - 1]),
    ['boarding', 'taxiing', 'holding', 'taxiing', 'takeoff', 'climbing', 'cruising', 'descending', 'landing', 'taxiing', 'parking', 'taxiing', 'arrived']);
  assert.ok(samples.filter(s => s.phase === 'holding').every(s => s.distance < path.cumulative[departure.runwayStart]), 'Planes wait short of the runway.');
  assert.ok(samples.filter(s => s.phase === 'taxiing').every(s => s.speedMps < 9));
  assert.ok(samples.find(s => s.phase === 'landing').distance >= path.cumulative[arrival.runwayStart], 'The plane touches down on the runway.');
});

test('a stop away from any airport still flies, and airports too close together are refused', async () => {
  const router = new Router({ airports: bundled }), phoenix = await stop('PHX'), pin = { latitude: 41.8789, longitude: -87.6359, label: 'Chicago' };
  const route = await router.plan([pin, phoenix], { mode: 'fly' });
  assert.equal(route.profile.flights[0].departure, null);
  assert.ok(route.profile.flights[0].arrival.gate);
  assert.deepEqual(route.coordinates[0], [pin.longitude, pin.latitude]);
  await assert.rejects(router.plan([await stop('JFK'), await stop('LGA')], { mode: 'fly' }), /at least 20 km apart/);
});

test('an airport beside the 180th meridian works on both sides of it', () => {
  const fiji = new AirportMap({ ...entry, lon: 179.995 }, field());
  const east = fiji.ground('departure', { heading: 90, near: { latitude: 0.0028, longitude: -179.999 } });
  assert.ok(east.coordinates.every(([lon]) => Math.abs(lon) <= 180));
  assert.ok(metres(east.coordinates) < 6000); assert.equal(east.runway, '09');
});

test('a gate on the runway itself is not mistaken for a taxi route', () => {
  const plan = map(data => { data.gates = [['X', -1350, 0, 0]]; }).ground('departure', { heading: 90, gate: 'X' });
  assert.ok(plan === null || plan.runwayIndex > 0);
  assert.equal(map(data => { data.nodes = [0, 0, 0, 0, 0, 0, -1350, 200, 0, 200, 1350, 200]; }).ground('departure', { heading: 90 }), null, 'A runway without length.');
});
