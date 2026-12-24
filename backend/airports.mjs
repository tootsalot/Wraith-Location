// Airport ground maps: terminals, gates, taxiways and runways, bundled with Wraith.
// Nothing here goes online. scripts/build-airports.py writes the file and documents its format.
import { open } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { bearing, distanceBetween } from './geo.mjs';

export const AIRPORT_FILE_MAGIC = 'WAIR0001';
// A stop counts as an airport when it's this close to the airport's centre.
export const AIRPORT_REACH_METERS = 8000;
const UNIT = 1e-5; // Stored coordinates are whole units from the airport's centre, about a metre each.
const RUNWAY_PENALTY = 6; // Planes taxi on a runway only when there's no taxiway.
const ENTRY_METERS = 500; // A plane may join its runway this far from the end instead of turning back.
const TOUCHDOWN_METERS = 300, ROLLOUT_METERS = 1300;
const MIN_RUNWAY_METERS = 1500;
const MAX_LEAD_IN_METERS = 400;
const ON_GATE_METERS = 75, NEARBY_GATES_METERS = 800;

const angleBetween = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
const length = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
// An airport near the 180th meridian has places on both sides of it.
const wrapLongitude = degrees => degrees > 180 ? degrees - 360 : degrees < -180 ? degrees + 360 : degrees;

export class Airports {
  constructor(path) { this.path = path; this.index = null; this.start = 0; }
  // The index is small and stays in memory. Airports are read one at a time.
  async load() {
    if (this.index) return this.index;
    const file = await open(this.path, 'r');
    try {
      const head = Buffer.alloc(12);
      await file.read(head, 0, 12, 0);
      if (head.toString('latin1', 0, 8) !== AIRPORT_FILE_MAGIC) throw new Error('The airport map file is not readable.');
      const size = head.readUInt32LE(8), packed = Buffer.alloc(size);
      await file.read(packed, 0, size, 12);
      this.start = 12 + size;
      this.index = JSON.parse(gunzipSync(packed)).airports;
    } finally { await file.close(); }
    return this.index;
  }
  // The airport a stop is at, or null. Close neighbours go to the nearer one.
  async near({ latitude, longitude }, reach = AIRPORT_REACH_METERS) {
    let best = null, bestMeters = reach;
    for (const airport of await this.load()) {
      if (Math.abs(airport.lat - latitude) > 0.2) continue;
      const meters = distanceBetween([longitude, latitude], [airport.lon, airport.lat]);
      if (meters <= bestMeters) { best = airport; bestMeters = meters; }
    }
    return best;
  }
  async read(code) {
    if (!code) return null; // Many airports have no IATA code.
    const entry = (await this.load()).find(airport => airport.icao === code || airport.iata === code);
    if (!entry) return null;
    const packed = Buffer.alloc(entry.size), file = await open(this.path, 'r');
    try { await file.read(packed, 0, entry.size, this.start + entry.offset); } finally { await file.close(); }
    return new AirportMap(entry, JSON.parse(gunzipSync(packed)));
  }
}

export class AirportMap {
  constructor({ icao, iata, name, lat, lon }, { nodes, ways, runways, gates, terminals }) {
    Object.assign(this, { icao, iata, name, lat, lon });
    this.scale = [UNIT * 111320 * Math.cos(lat * Math.PI / 180), UNIT * 111320];
    // Positions are metres east and north of the airport's centre.
    this.nodes = [];
    for (let i = 0; i < nodes.length; i += 2) this.nodes.push(this.local(nodes[i], nodes[i + 1]));
    this.terminals = terminals.map(([label, x, y]) => ({ name: label, at: this.local(x, y) }));
    this.gates = gates.map(([ref, x, y, terminal]) => ({ ref, at: this.local(x, y), terminal: terminals[terminal]?.[0] ?? null }));
    this.edges = this.nodes.map(() => []);
    const segments = [];
    for (const way of ways) for (let i = 1; i < way.length; i++) { this.join(way[i - 1], way[i], 1); segments.push([way[i - 1], way[i]]); }
    this.runways = runways.map(([ref, line]) => {
      const along = [0];
      for (let i = 1; i < line.length; i++) { along.push(along[i - 1] + length(this.nodes[line[i - 1]], this.nodes[line[i]])); this.join(line[i - 1], line[i], RUNWAY_PENALTY); }
      return { ref, line, along, meters: along.at(-1) };
    });
    // Gates may only join taxiways that lead to a runway.
    const reachable = this.walk(this.runways.map(runway => runway.line[0])).cost;
    this.segments = segments.filter(([a]) => reachable[a] < Infinity);
  }
  localPlace({ latitude, longitude }) { return this.local(wrapLongitude(longitude - this.lon) / UNIT, (latitude - this.lat) / UNIT); }
  local(x, y) { return [x * this.scale[0], y * this.scale[1]]; }
  coordinate([east, north]) {
    return [wrapLongitude(this.lon + east / this.scale[0] * UNIT), this.lat + north / this.scale[1] * UNIT].map(value => Math.round(value * 1e6) / 1e6);
  }
  join(a, b, penalty) {
    const cost = length(this.nodes[a], this.nodes[b]) * penalty;
    this.edges[a].push([b, cost]); this.edges[b].push([a, cost]);
  }
  // Dijkstra from one or more nodes, with starting costs when given.
  walk(sources, starts = []) {
    const cost = new Float64Array(this.nodes.length).fill(Infinity), from = new Int32Array(this.nodes.length).fill(-1);
    const heap = [];
    const push = item => {
      let i = heap.push(item) - 1;
      while (i > 0) { const parent = (i - 1) >> 1; if (heap[parent][0] <= item[0]) break; heap[i] = heap[parent]; i = parent; }
      heap[i] = item;
    };
    const pop = () => {
      const top = heap[0], last = heap.pop();
      if (heap.length) {
        let i = 0;
        for (;;) {
          let child = 2 * i + 1;
          if (child >= heap.length) break;
          if (child + 1 < heap.length && heap[child + 1][0] < heap[child][0]) child++;
          if (heap[child][0] >= last[0]) break;
          heap[i] = heap[child]; i = child;
        }
        heap[i] = last;
      }
      return top;
    };
    sources.forEach((node, i) => { const start = starts[i] ?? 0; if (start < cost[node]) { cost[node] = start; push([start, node]); } });
    while (heap.length) {
      const [reached, node] = pop();
      if (reached > cost[node]) continue;
      for (const [next, step] of this.edges[node]) if (reached + step < cost[next]) { cost[next] = reached + step; from[next] = node; push([cost[next], next]); }
    }
    return { cost, from };
  }
  // Where a parked plane meets the nearest taxiway. Mapped gates sit at the building, short of the line.
  leadIn(at) {
    let best = null, bestMeters = MAX_LEAD_IN_METERS;
    for (const [a, b] of this.segments) {
      const p = this.nodes[a], q = this.nodes[b], dx = q[0] - p[0], dy = q[1] - p[1], squared = dx * dx + dy * dy;
      const t = squared ? Math.min(1, Math.max(0, ((at[0] - p[0]) * dx + (at[1] - p[1]) * dy) / squared)) : 0;
      const point = [p[0] + t * dx, p[1] + t * dy], meters = length(at, point);
      if (meters < bestMeters) { bestMeters = meters; best = { point, ends: [a, b] }; }
    }
    return best;
  }
  // The runway a plane would likely use for a heading. Wraith doesn't know the wind, so it
  // picks among the longer runways the direction that fits best, then the one nearest the gate.
  // `on` is a place on or in line with the runway a real plane used, which settles parallel ones.
  runwayFor(heading, at, runways = this.runways, on = null) {
    const spot = on && this.localPlace(on);
    const longest = Math.max(...runways.map(runway => runway.meters));
    const options = runways.filter(runway => runway.meters >= Math.min(longest, Math.max(MIN_RUNWAY_METERS, longest * 0.7))).flatMap(runway => [false, true].map(reverse => {
      const line = reverse ? runway.line.slice().reverse() : runway.line;
      const along = reverse ? runway.along.map(value => runway.meters - value).reverse() : runway.along;
      const first = this.nodes[line[0]], last = this.nodes[line.at(-1)];
      const direction = bearing(this.coordinate(first), this.coordinate(last));
      return { line, along, meters: runway.meters, direction, name: runwayEnd(runway.ref, direction), off: angleBetween(direction, heading), away: spot ? offLine(spot, first, last) : length(at, first) };
    }));
    const best = Math.min(...options.map(option => option.off));
    return options.filter(option => option.off <= best + 10).sort((a, b) => a.away - b.away)[0];
  }
  // A named gate, or one that suits `near`, the place the user picked: the gate under it, else one
  // close by, else any. Terminals work the same way when the user picks a spot beside one.
  gateFor({ gate = null, terminal = null, near = null, random = Math.random } = {}) {
    if (gate != null) {
      const match = this.gates.find(item => item.ref?.toLowerCase() === String(gate).trim().toLowerCase());
      if (!match) throw new Error(`Gate ${gate} isn't on Wraith's map of ${this.name}.`);
      return match;
    }
    const usable = (this.mainGates ??= this.gates.filter(item => this.leadIn(item.at)));
    let choices = terminal == null ? usable : usable.filter(item => item.terminal === terminal);
    if (near) {
      const at = this.localPlace(near), away = choices.map(item => length(item.at, at)), closest = Math.min(...away);
      if (closest <= ON_GATE_METERS) return choices[away.indexOf(closest)];
      if (closest <= NEARBY_GATES_METERS) choices = choices.filter((_, i) => away[i] <= NEARBY_GATES_METERS);
    }
    return choices.length ? choices[Math.min(choices.length - 1, Math.floor(random() * choices.length))] : null;
  }
  /**
   * The ground part of a flight, as [lon, lat] points in travel order.
   * Departures run from the gate to the runway's far end; arrivals from the landing end to the gate.
   * `runwayIndex` is where the runway part starts (departure) or ends (arrival).
   * Without gates the plane parks at a terminal, or at `near` when no terminal is mapped either.
   * Returns null when the airport has too little mapped, so the caller can fly as it does without a map.
   */
  ground(direction, { heading, ...choice } = {}) {
    if (!['departure', 'arrival'].includes(direction)) throw new Error('Choose departure or arrival.');
    if (!Number.isFinite(heading)) throw new Error('A flight needs a heading.');
    if (!this.runways.length) return null;
    const gate = this.gateFor(choice);
    const spot = choice.near && this.localPlace(choice.near);
    const terminal = this.terminals.find(item => item.name === (gate?.terminal ?? choice.terminal)) ??
      (spot ? this.terminals.slice().sort((a, b) => length(a.at, spot) - length(b.at, spot))[0] : this.terminals[0]);
    const park = gate?.at ?? terminal?.at ?? spot;
    const lead = park && this.leadIn(park);
    if (!lead) return null;
    const { cost, from } = this.walk(lead.ends, lead.ends.map(node => length(this.nodes[node], lead.point)));
    const runway = this.runwayFor(heading, park, this.runways.filter(item => item.meters > 0 && item.line.some(node => cost[node] < Infinity)), choice.on);
    if (!runway) return null;
    const reached = runway.line.map((node, i) => ({ i, node, along: runway.along[i] })).filter(item => cost[item.node] < Infinity);
    // Only nodes a taxiway also uses are real ways on or off the runway.
    const joints = reached.filter(item => this.edges[item.node].some(([next]) => !runway.line.includes(next)));
    const departing = direction === 'departure';
    const joint = departing
      ? joints.find(item => item.along <= ENTRY_METERS) ?? reached[0]
      : joints.find(item => item.along >= TOUCHDOWN_METERS + ROLLOUT_METERS) ?? reached.at(-1);
    if (!joint) return null;
    const taxi = [];
    for (let node = joint.node; node !== -1; node = from[node]) taxi.push(this.nodes[node]);
    taxi.reverse();
    const toRunway = [park, lead.point, ...taxi];
    const strip = (departing ? runway.line.slice(joint.i + 1) : runway.line.slice(0, joint.i)).map(node => this.nodes[node]);
    const points = tidy(departing ? [...toRunway, ...strip] : [...strip, ...toRunway.reverse()]);
    const at = this.nodes[joint.node], runwayIndex = points.findIndex(point => length(point, at) < 0.5);
    // A flight needs both ground to taxi on and a runway to roll on.
    if (runwayIndex < 1 || runwayIndex > points.length - 2) return null;
    return {
      airport: this.iata ?? this.icao, gate: gate?.ref ?? null, terminal: gate ? gate.terminal : terminal?.name ?? null, runway: runway.name,
      heading: runway.direction, coordinates: points.map(point => this.coordinate(point)), runwayIndex,
    };
  }
}

// How far a point is from the endless line through a and b.
const offLine = (point, a, b) => Math.abs((b[0] - a[0]) * (point[1] - a[1]) - (b[1] - a[1]) * (point[0] - a[0])) / length(a, b);

const tidy = points => points.filter((point, i) => !i || length(point, points[i - 1]) >= 0.5);

// "07L/25R" names both ends. A runway's number is its magnetic heading in tens of degrees.
function runwayEnd(ref, direction) {
  const names = String(ref || '').split('/').map(name => name.trim()).filter(name => /^\d{1,2}[LCR]?$/i.test(name));
  if (names.length !== 2) return ref || null;
  const [a, b] = names.map(name => angleBetween(parseInt(name, 10) * 10, direction));
  return (a <= b ? names[0] : names[1]).toUpperCase();
}
