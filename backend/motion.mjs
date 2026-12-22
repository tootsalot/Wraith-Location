// Route motion model. Pure and seedable: the backend drives playback with it and
// the renderer imports it to estimate durations before a route starts.
import { MPS_PER_MPH, bearing, offsetPoint, pointAlong } from './geo.mjs';

// Typical drivers sit a little above the posted limit.
export const DRIVE_OVER_LIMIT_MPH = 6;
export const CONSTANT_SPEED_MPH = 45;
// Assumed limit where neither the routing service nor a recording gives a speed.
export const UNKNOWN_ROAD_MPH = 35;

export const MODES = Object.freeze({
  drive: Object.freeze({ label: 'Drive', verb: 'Driving', minMph: 5, maxMph: 100, defaultMph: 70, accel: 2.0, decel: 2.8, lateral: 2.2, signalChance: 0.28, dwell: [4, 30], jitter: 2.2 }),
  bike: Object.freeze({ label: 'Bike', verb: 'Cycling', minMph: 3, maxMph: 30, defaultMph: 14, accel: 0.8, decel: 1.6, lateral: 1.8, signalChance: 0.28, dwell: [4, 25], jitter: 2.6, cruise: [0.78, 0.96] }),
  walk: Object.freeze({ label: 'Walk', verb: 'Walking', minMph: 1, maxMph: 8, defaultMph: 3.2, accel: 0.7, decel: 1.2, lateral: 0, signalChance: 0.3, dwell: [4, 25], jitter: 3, cruise: [0.86, 1] }),
  // Flights use FlightMotion below; top speed is the cruise ground speed.
  fly: Object.freeze({ label: 'Fly', verb: 'Flying', minMph: 150, maxMph: 650, defaultMph: 520, jitter: 3 }),
});

// Travel guardrails. Apps that guess how you travel judge it from how far the phone moves
// between fixes, so outside these speeds a walk may read as a drive or a drive as a walk.
// They come from public reports, not published thresholds. With guardrails on, playback
// stays inside them; with guardrails off, the interface only warns.
export const TRAVEL_GUIDE = Object.freeze({
  walk: Object.freeze({ minMph: null, maxMph: 4.5 }),
  drive: Object.freeze({ minMph: 18, maxMph: null }),
  fly: Object.freeze({ minMph: 450, maxMph: 560 }),
});
// A held phone that moves farther than this in one step looks like a jump, not travel.
export const JUMP_WARN_METERS = 1000;

export function guardSpeedMph(mode, mph) {
  const guide = TRAVEL_GUIDE[mode];
  if (!guide || !Number.isFinite(mph)) return mph;
  return Math.min(guide.maxMph ?? Infinity, Math.max(guide.minMph ?? -Infinity, mph));
}

export function guideWarning(mode, mph) {
  if (!Number.isFinite(mph) || guardSpeedMph(mode, mph) === mph) return null;
  if (mode === 'walk') return 'Above about 4.5 mph, apps may think you are driving. Most people walk 2.7 to 3.4 mph.';
  if (mode === 'drive') return 'Below about 18 mph, apps may think you are walking.';
  return 'Airliners cruise at about 450 to 560 mph over the ground.';
}

export function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function clampSpeedMph(mode, mph) {
  const spec = MODES[mode] || MODES.drive;
  return Number.isFinite(mph) ? Math.min(spec.maxMph, Math.max(spec.minMph, mph)) : spec.defaultMph;
}

// Typical spread, in metres, of the wobble applied to a held place.
export const DRIFT_LEVELS = Object.freeze({ off: 0, subtle: 2.5, normal: 5 });

// Spatially correlated GPS error: an Ornstein–Uhlenbeck process in metres east and
// north. A long time constant makes a stationary phone wander slowly, as real fixes do.
export class GpsDrift {
  constructor({ sigma = DRIFT_LEVELS.subtle, tau = 25, random = Math.random } = {}) {
    this.sigma = sigma; this.tau = tau; this.random = random; this.east = 0; this.north = 0;
  }
  gaussian() { return Math.sqrt(-2 * Math.log(1 - this.random())) * Math.cos(2 * Math.PI * this.random()); }
  step(seconds) {
    let remaining = Math.max(0, seconds);
    while (remaining > 1e-9) {
      const h = Math.min(1, remaining); remaining -= h;
      const kick = this.sigma * Math.sqrt(2 * h / this.tau);
      this.east += -this.east / this.tau * h + kick * this.gaussian();
      this.north += -this.north / this.tau * h + kick * this.gaussian();
    }
    return { east: this.east, north: this.north };
  }
  apply(point) { return offsetPoint(point, this.east, this.north); }
}

const TURN_WINDOW = 15, TURN_MIN_DEGREES = 8, CLUSTER_METERS = 20;

// Corners from geometry: the heading change across a short window gives a radius,
// and a comfortable lateral acceleration gives the corner speed.
export function findTurns(path) {
  const turns = [];
  const { cumulative, coordinates, distanceMeters } = path;
  for (let i = 1; i < coordinates.length - 1; i++) {
    const at = cumulative[i];
    if (at < TURN_WINDOW || at > distanceMeters - TURN_WINDOW) continue;
    if (cumulative[i + 1] - cumulative[i - 1] < 0.5) continue;
    const before = pointAlong(path, at - TURN_WINDOW), after = pointAlong(path, at + TURN_WINDOW);
    const inHeading = bearing([before.longitude, before.latitude], coordinates[i]);
    const outHeading = bearing(coordinates[i], [after.longitude, after.latitude]);
    const angle = Math.abs(((outHeading - inHeading + 540) % 360) - 180);
    if (angle < TURN_MIN_DEGREES) continue;
    const radius = 2 * TURN_WINDOW / (angle * Math.PI / 180);
    const last = turns.at(-1);
    if (last && at - last.at < CLUSTER_METERS) {
      if (radius < last.radius) Object.assign(last, { at, angle, radius });
    } else turns.push({ at, angle, radius });
  }
  return turns;
}

function buildZones(path, profile) {
  const zones = [];
  let cursor = 0;
  // Span kinds: 0 estimated road speed, 1 posted limit, 2 speed recorded in a GPX track.
  for (const [start, end, limitKph, kind] of profile?.spans || []) {
    const from = path.cumulative[start], to = path.cumulative[end];
    if (!(to > from) || from < cursor - 0.01) continue;
    if (from > cursor) zones.push({ from: cursor, to: from, limitMps: null, posted: false });
    zones.push({ from, to, limitMps: limitKph ? limitKph / 3.6 : null, posted: kind === 1, recorded: kind === 2 });
    cursor = to;
  }
  if (cursor < path.distanceMeters) zones.push({ from: cursor, to: path.distanceMeters, limitMps: null, posted: false });
  return zones;
}

export class Motion {
  constructor(path, profile = null, options = {}) {
    this.path = path;
    this.mode = MODES[options.mode] ? options.mode : 'drive';
    this.spec = MODES[this.mode];
    this.random = options.random || seededRandom(options.seed ?? Math.floor(Math.random() * 2 ** 32));
    this.realistic = Boolean(options.realistic);
    this.topSpeedMps = clampSpeedMph(this.mode, options.topSpeedMph ?? CONSTANT_SPEED_MPH) * MPS_PER_MPH;
    this.distance = 0; this.speed = 0; this.dwell = 0; this.factor = 1; this.east = 0; this.north = 0;
    this.zones = buildZones(path, profile);
    this.signalData = Array.isArray(profile?.signals);
    this.turns = this.spec.lateral ? findTurns(path) : [];
    this.stops = this.buildStops(profile);
    this.zoneIndex = 0; this.turnIndex = 0; this.stopIndex = 0;
  }
  get done() { return this.distance >= this.path.distanceMeters; }
  between(min, max) { return min + (max - min) * this.random(); }
  gaussian() { return Math.sqrt(-2 * Math.log(1 - this.random())) * Math.cos(2 * Math.PI * this.random()); }
  buildStops(profile) {
    const candidates = [], total = this.path.distanceMeters;
    if (this.signalData) {
      for (const index of profile.signals) candidates.push({ at: this.path.cumulative[index], chance: this.spec.signalChance });
    } else {
      // Without signal data, assume controlled junctions at sharp corners and
      // occasional lights or crossings on slower roads.
      for (const turn of this.turns) if (turn.angle >= 60) candidates.push({ at: turn.at, chance: 0.3 });
      for (const zone of this.zones) {
        if (this.mode === 'drive' && zone.limitMps != null && zone.limitMps > 22) continue;
        for (let at = zone.from + this.between(300, 900); at < zone.to; at += this.between(500, 1300)) candidates.push({ at, chance: 0.15 });
      }
    }
    candidates.sort((a, b) => a.at - b.at);
    const stops = [];
    let lastCandidate = -Infinity;
    for (const { at, chance } of candidates) {
      // Wide junctions are often mapped as two signal points; treat them as one light.
      const sameJunction = at - lastCandidate < 40;
      lastCandidate = at;
      if (at < 5 || at > total - 5 || sameJunction) continue;
      // Lights are often coordinated, so a red is less likely just after stopping.
      const greenWave = stops.length && at - stops.at(-1).at < 300 ? 0.5 : 1;
      if (this.random() < chance * greenWave) {
        // Most waits are short; a few catch the full cycle.
        const [shortest, longest] = this.spec.dwell;
        stops.push({ at, dwell: shortest + (longest - shortest) * this.random() ** 2 });
      }
    }
    return stops;
  }
  setOptions({ realistic, topSpeedMph } = {}) {
    if (realistic != null) this.realistic = Boolean(realistic);
    if (topSpeedMph != null) this.topSpeedMps = clampSpeedMph(this.mode, topSpeedMph) * MPS_PER_MPH;
  }
  // Resume from standstill after a pause or reconnect.
  halt() { this.speed = 0; }
  zoneAt(distance) {
    while (this.zoneIndex < this.zones.length - 1 && this.zones[this.zoneIndex].to <= distance) this.zoneIndex++;
    return this.zones[this.zoneIndex];
  }
  findZone(distance) {
    let lo = 0, hi = this.zones.length - 1;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (this.zones[mid].to <= distance) lo = mid + 1; else hi = mid; }
    return this.zones[lo];
  }
  cruiseFor(zone, factor = this.factor) {
    const top = this.topSpeedMps;
    if (zone?.recorded && zone.limitMps != null) return Math.max(0.5, Math.min(top, zone.limitMps * (1 + 0.1 * (factor - 1))));
    if (this.mode === 'drive') {
      if (zone?.limitMps == null) return Math.min(top, (UNKNOWN_ROAD_MPH + DRIVE_OVER_LIMIT_MPH * factor) * MPS_PER_MPH);
      return Math.min(top, zone.limitMps + DRIVE_OVER_LIMIT_MPH * MPS_PER_MPH * factor);
    }
    const [low, high] = this.spec.cruise;
    const ratio = low + (high - low) * Math.min(1, Math.max(0, (factor - 0.75) / 0.75));
    const cruise = top * ratio;
    return zone?.posted && this.mode === 'bike' ? Math.min(cruise, zone.limitMps) : cruise;
  }
  turnSpeed(turn) { return Math.sqrt(this.spec.lateral * turn.radius); }
  // Highest speed now that still lets us slow comfortably for everything ahead.
  allowedSpeed() {
    const d = this.distance, decel = this.spec.decel, total = this.path.distanceMeters;
    const horizon = d + this.topSpeedMps ** 2 / (2 * decel) + 30;
    const limit = (gap, v) => Math.sqrt(v * v + 2 * decel * Math.max(0, gap));
    let allowed = limit(total - d + 0.5, 0);
    while (this.turnIndex < this.turns.length && this.turns[this.turnIndex].at < d - 1) this.turnIndex++;
    for (let i = this.turnIndex; i < this.turns.length && this.turns[i].at <= horizon; i++) allowed = Math.min(allowed, limit(this.turns[i].at - d, this.turnSpeed(this.turns[i])));
    const stop = this.stops[this.stopIndex];
    if (stop && stop.at <= horizon) allowed = Math.min(allowed, limit(stop.at - d + 0.5, 0));
    for (let i = this.zoneIndex + 1; i < this.zones.length && this.zones[i].from <= horizon; i++) allowed = Math.min(allowed, limit(this.zones[i].from - d, this.cruiseFor(this.zones[i])));
    return allowed;
  }
  updateNoise(h) {
    // Slowly wandering driver tempo and spatially correlated GPS error.
    this.factor = Math.min(1.5, Math.max(0.75, this.factor + 0.05 * (1 - this.factor) * h + 0.08 * Math.sqrt(h) * this.gaussian()));
    const tau = 10, sigma = this.spec.jitter, kick = sigma * Math.sqrt(2 * h / tau);
    this.east += -this.east / tau * h + kick * this.gaussian();
    this.north += -this.north / tau * h + kick * this.gaussian();
  }
  step(seconds) {
    const total = this.path.distanceMeters;
    if (!this.realistic) {
      this.distance = Math.min(total, this.distance + this.topSpeedMps * seconds);
      this.speed = this.done ? 0 : this.topSpeedMps; this.dwell = 0;
      return this.result(false);
    }
    let remaining = seconds;
    while (remaining > 1e-9 && !this.done) {
      const h = Math.min(0.25, remaining); remaining -= h;
      this.updateNoise(h);
      if (this.dwell > 0) { this.dwell = Math.max(0, this.dwell - h); this.speed = 0; continue; }
      const target = Math.min(this.cruiseFor(this.zoneAt(this.distance)), this.allowedSpeed());
      this.speed = this.speed < target ? Math.min(target, this.speed + this.spec.accel * h) : Math.max(target, this.speed - 2 * this.spec.decel * h);
      let next = this.distance + this.speed * h;
      while (this.stops[this.stopIndex] && this.stops[this.stopIndex].at < this.distance - 0.01) this.stopIndex++;
      const stop = this.stops[this.stopIndex];
      if (stop && next >= stop.at - 0.3) { next = Math.max(this.distance, stop.at); this.speed = 0; this.dwell = stop.dwell; this.stopIndex++; }
      this.distance = Math.min(total, next);
    }
    if (this.done) { this.speed = 0; this.dwell = 0; }
    return this.result(true);
  }
  result(jitter) {
    const exact = pointAlong(this.path, this.distance);
    const zone = this.findZone(this.distance);
    return {
      distance: this.distance,
      speedMps: this.speed,
      waiting: this.dwell > 0,
      waitSeconds: this.dwell,
      limitMps: zone?.limitMps ?? null,
      posted: Boolean(zone?.posted),
      point: jitter && !this.done ? offsetPoint(exact, this.east, this.north) : exact,
    };
  }
  // The part of remainingSeconds spent standing still at lights and crossings.
  remainingWaitSeconds() {
    if (!this.realistic) return 0;
    let seconds = this.dwell;
    for (let i = this.stopIndex; i < this.stops.length; i++) if (this.stops[i].at >= this.distance) seconds += this.stops[i].dwell;
    return seconds;
  }
  remainingSeconds() {
    const d = this.distance, total = this.path.distanceMeters;
    if (!this.realistic) return (total - d) / this.topSpeedMps;
    const { accel, decel } = this.spec, recovery = 1 / accel + 1 / decel;
    let seconds = this.remainingWaitSeconds();
    for (const zone of this.zones) {
      const length = Math.min(zone.to, total) - Math.max(zone.from, d);
      if (length > 0) seconds += length / this.cruiseFor(zone, 1);
    }
    for (let i = this.turnIndex; i < this.turns.length; i++) {
      const turn = this.turns[i]; if (turn.at < d) continue;
      const cruise = this.cruiseFor(this.findZone(turn.at), 1), v = this.turnSpeed(turn);
      if (v < cruise) seconds += (cruise - v) ** 2 / (2 * cruise) * recovery;
    }
    for (let i = this.stopIndex; i < this.stops.length; i++) {
      const stop = this.stops[i]; if (stop.at < d) continue;
      seconds += this.cruiseFor(this.findZone(stop.at), 1) / 2 * recovery;
    }
    return seconds;
  }
}

// Flight model. Each leg between stops is one flight: wait at the gate, taxi out, hold
// short, take off, climb, cruise, descend, land, wait for a free gate and taxi in. Speeds are
// ground speeds. Ground waits follow the BTS averages for large US airports, about 18
// minutes to taxi out and 8 to taxi in, and the slow stretches after takeoff and before landing are sized so the time
// after the gate wait lands near airline schedules from 240 to 2,300 miles.
// With guardrails on, the gate wait is at least guardedMin: apps may look for a long airport stay.
export const FLIGHT_GATE_MINUTES = Object.freeze({ min: 15, max: 90, defaultMinutes: 45, guardedMin: 30 });
export const FLIGHT_HOLD_SECONDS = [600, 1200];
export const FLIGHT_ARRIVAL_HOLD_SECONDS = [120, 480];
export const FLIGHT_GATE_EXTRA = 0.4;
export const MIN_FLIGHT_METERS = 20000;
const TAXI_METERS = 1500, TAXI_MPS = 8, TAXI_ACCEL = 0.8, TAXI_DECEL = 1;
const ROLL_ACCEL = 2.2, ROTATE_MPS = 75, CLIMB_MPS = 130, CLIMB_ACCEL = 0.6, CRUISE_ACCEL = 0.12;
const APPROACH_MPS = 72, DESCENT_DECEL = 0.15, ROLLOUT_METERS = 1300, BRAKE_DECEL = 2;
// Aircraft stay near 250 knots low down, then slow again while lining up with the runway.
const CLIMB_OUT_METERS = 35000, APPROACH_METERS = 90000, FINAL_METERS = 45000, FINAL_MPS = 95;
// Altitude only describes the flight to phones that can report it; it never changes speed or timing.
// About 35,000 ft, climbing 78 m and descending 52 m (3 degrees) per kilometre.
const CRUISE_ALTITUDE_METERS = 10700, CLIMB_GRADIENT = 0.078, DESCENT_GRADIENT = 0.052;
const FLIGHT_STEP = 0.25, TABLE_STEP = 1;

export const FLIGHT_PHASES = Object.freeze({
  boarding: 'At the gate', taxiing: 'Taxiing', holding: 'Waiting for takeoff', parking: 'Waiting for a gate', takeoff: 'Taking off',
  climbing: 'Climbing', cruising: 'Cruising', descending: 'Descending', landing: 'Landing', arrived: 'Arrived',
});

export function clampGateMinutes(minutes, guarded = false) {
  const { min, max, defaultMinutes, guardedMin } = FLIGHT_GATE_MINUTES;
  return Number.isFinite(minutes) ? Math.min(max, Math.max(guarded ? guardedMin : min, Math.round(minutes))) : defaultMinutes;
}

export class FlightMotion {
  constructor(path, profile = null, options = {}) {
    this.path = path;
    this.mode = 'fly';
    this.random = options.random || seededRandom(options.seed ?? Math.floor(Math.random() * 2 ** 32));
    this.realistic = Boolean(options.realistic);
    this.quiet = Boolean(options.quiet);
    this.topSpeedMps = clampSpeedMph('fly', options.topSpeedMph ?? MODES.fly.defaultMph) * MPS_PER_MPH;
    this.gateSeconds = clampGateMinutes(options.gateMinutes) * 60;
    this.distance = 0; this.speed = 0; this.dwell = 0; this.dwellKind = null; this.factor = 1; this.east = 0; this.north = 0; this.airborne = false;
    const total = path.distanceMeters;
    const indices = Array.isArray(profile?.legs) && profile.legs.length >= 2 ? profile.legs : [0, path.coordinates.length - 1];
    this.legs = indices.slice(1).map((end, i) => {
      const from = path.cumulative[indices[i]], to = path.cumulative[end], length = to - from;
      const taxi = Math.min(TAXI_METERS, length * 0.04), rollout = Math.min(ROLLOUT_METERS, length * 0.04);
      const taxiOut = from + taxi, touchdown = to - taxi - rollout;
      return {
        from, to, taxiOut, touchdown, taxiIn: to - taxi, gateHold: to - taxi / 2,
        climbOut: taxiOut + Math.min(CLIMB_OUT_METERS, length * 0.15),
        approach: touchdown - Math.min(APPROACH_METERS, length * 0.35), final: touchdown - Math.min(FINAL_METERS, length * 0.2),
      };
    });
    this.legs.at(-1).to = total;
    // Gate waits at the start of every flight, a hold before takeoff and one for a free gate.
    this.stops = this.quiet ? [] : this.legs.flatMap(leg => [
      // Boarding never runs to the minute: each flight waits the chosen time plus up to 40% more.
      { at: leg.from, dwell: this.gateSeconds * this.between(1, 1 + FLIGHT_GATE_EXTRA), kind: 'boarding' },
      { at: leg.taxiOut, dwell: this.between(...FLIGHT_HOLD_SECONDS), kind: 'holding' },
      { at: leg.gateHold, dwell: this.between(...FLIGHT_ARRIVAL_HOLD_SECONDS), kind: 'parking' },
    ]);
    this.holds = this.legs.flatMap(leg => [leg.taxiOut, leg.gateHold]);
    this.legIndex = 0; this.stopIndex = 0; this.holdIndex = 0;
    if (!this.quiet) this.buildTable();
  }
  get done() { return this.distance >= this.path.distanceMeters; }
  between(min, max) { return min + (max - min) * this.random(); }
  gaussian() { return Math.sqrt(-2 * Math.log(1 - this.random())) * Math.cos(2 * Math.PI * this.random()); }
  // Moving time at each distance, without waits or noise, for remaining-time estimates.
  buildTable() {
    const sim = new FlightMotion(this.path, null, { quiet: true, realistic: true, topSpeedMph: this.topSpeedMps / MPS_PER_MPH, random: () => 0.5 });
    sim.legs = this.legs; sim.holds = this.holds;
    const distances = [0], times = [0];
    let time = 0;
    while (!sim.done && times.length < 2_000_000) {
      sim.advance(TABLE_STEP); time += TABLE_STEP;
      if (sim.distance > distances.at(-1)) { distances.push(sim.distance); times.push(time); }
    }
    this.table = { distances, times };
  }
  timeAt(distance) {
    const { distances, times } = this.table;
    let lo = 0, hi = distances.length - 1;
    if (distance >= distances[hi]) return times[hi];
    while (hi - lo > 1) { const mid = (lo + hi) >>> 1; if (distances[mid] <= distance) lo = mid; else hi = mid; }
    const span = distances[hi] - distances[lo];
    return times[lo] + (span ? (distance - distances[lo]) / span : 0) * (times[hi] - times[lo]);
  }
  setOptions({ realistic, topSpeedMph } = {}) {
    if (realistic != null) this.realistic = Boolean(realistic);
    if (topSpeedMph != null) {
      this.topSpeedMps = clampSpeedMph('fly', topSpeedMph) * MPS_PER_MPH;
      if (!this.quiet) this.buildTable();
    }
  }
  halt() { this.speed = 0; }
  legAt(distance) {
    while (this.legIndex < this.legs.length - 1 && this.legs[this.legIndex].to <= distance) this.legIndex++;
    return this.legs[this.legIndex];
  }
  // Highest speed now that still lets the aircraft slow for the hold, touchdown, rollout and gate.
  allowedSpeed(leg) {
    const d = this.distance;
    const limit = (gap, v, decel) => Math.sqrt(v * v + 2 * decel * Math.max(0, gap));
    let allowed = limit(leg.to - d + 0.5, 0, TAXI_DECEL);
    if (d < leg.taxiIn) allowed = Math.min(allowed, limit(leg.taxiIn - d, TAXI_MPS, BRAKE_DECEL));
    if (d < leg.touchdown) allowed = Math.min(allowed, limit(leg.touchdown - d, APPROACH_MPS, DESCENT_DECEL), limit(leg.final - d, FINAL_MPS, DESCENT_DECEL), limit(leg.approach - d, CLIMB_MPS, DESCENT_DECEL));
    if (d >= leg.taxiOut && d < leg.climbOut) allowed = Math.min(allowed, CLIMB_MPS);
    while (this.holdIndex < this.holds.length && this.holds[this.holdIndex] < d - 0.01) this.holdIndex++;
    const hold = this.holds[this.holdIndex];
    if (hold != null && hold < leg.to && (d < leg.taxiOut || d >= leg.taxiIn)) allowed = Math.min(allowed, limit(hold - d + 0.5, 0, TAXI_DECEL));
    return allowed;
  }
  advance(h) {
    const leg = this.legAt(this.distance), d = this.distance, total = this.path.distanceMeters;
    if (d < leg.taxiOut || d >= leg.taxiIn) this.airborne = false;
    const ground = d < leg.taxiOut || d >= leg.taxiIn;
    const target = Math.min(ground ? TAXI_MPS : this.topSpeedMps * this.factor, this.allowedSpeed(leg));
    const accel = ground ? TAXI_ACCEL : !this.airborne ? ROLL_ACCEL : this.speed < CLIMB_MPS ? CLIMB_ACCEL : CRUISE_ACCEL;
    this.speed = this.speed < target ? Math.min(target, this.speed + accel * h) : Math.max(target, this.speed - 2.5 * h);
    if (!ground && this.speed >= ROTATE_MPS) this.airborne = true;
    let next = d + this.speed * h;
    // Quiet runs (the time table) still stop at holds and gates, but do not wait there.
    if (this.quiet) {
      const hold = this.holds[this.holdIndex];
      if (hold != null && next >= hold - 0.3 && d < hold) { next = hold; this.speed = 0; this.holdIndex++; }
      const end = leg.to;
      if (next >= end - 0.3 && d < end) { next = end; this.speed = 0; }
    } else {
      while (this.stops[this.stopIndex] && this.stops[this.stopIndex].at < d - 0.01) this.stopIndex++;
      const stop = this.stops[this.stopIndex];
      if (stop && next >= stop.at - 0.3) { next = Math.max(d, stop.at); this.speed = 0; this.dwell = stop.dwell; this.dwellKind = stop.kind; this.stopIndex++; }
      else if (next >= leg.to - 0.3 && leg.to < total) next = leg.to;
    }
    this.distance = Math.min(total, next);
  }
  // Approximate height above sea level in the air. Null on the ground, where the airport's
  // elevation is unknown, and with constant speed, which has no climb or descent.
  altitudeMeters() {
    if (!this.realistic || !this.airborne || this.done) return null;
    const leg = this.legAt(this.distance), d = this.distance;
    if (d >= leg.touchdown) return null;
    const liftoff = leg.taxiOut + ROTATE_MPS ** 2 / (2 * ROLL_ACCEL);
    return Math.max(0, Math.min(CRUISE_ALTITUDE_METERS, (d - liftoff) * CLIMB_GRADIENT, (leg.touchdown - d) * DESCENT_GRADIENT));
  }
  updateNoise(h) {
    this.factor = Math.min(1.03, Math.max(0.97, this.factor + 0.02 * (1 - this.factor) * h + 0.004 * Math.sqrt(h) * this.gaussian()));
    const tau = 10, kick = MODES.fly.jitter * Math.sqrt(2 * h / tau);
    this.east += -this.east / tau * h + kick * this.gaussian();
    this.north += -this.north / tau * h + kick * this.gaussian();
  }
  step(seconds) {
    const total = this.path.distanceMeters;
    if (!this.realistic) {
      this.distance = Math.min(total, this.distance + this.topSpeedMps * seconds);
      this.speed = this.done ? 0 : this.topSpeedMps; this.dwell = 0;
      return this.result(false);
    }
    let remaining = seconds;
    while (remaining > 1e-9 && !this.done) {
      const h = Math.min(FLIGHT_STEP, remaining); remaining -= h;
      this.updateNoise(h);
      if (this.dwell > 0) { this.dwell = Math.max(0, this.dwell - h); this.speed = 0; continue; }
      this.advance(h);
    }
    if (this.done) { this.speed = 0; this.dwell = 0; }
    return this.result(true);
  }
  phase() {
    if (this.done) return 'arrived';
    if (this.dwell > 0) return this.dwellKind;
    const leg = this.legAt(this.distance), d = this.distance;
    if (d < leg.taxiOut || d >= leg.taxiIn) return 'taxiing';
    if (d >= leg.touchdown) return 'landing';
    if (!this.airborne) return 'takeoff';
    if (this.speed >= this.topSpeedMps * 0.95) return 'cruising';
    return d > (leg.from + leg.to) / 2 ? 'descending' : 'climbing';
  }
  result(jitter) {
    const exact = pointAlong(this.path, this.distance);
    return {
      distance: this.distance,
      speedMps: this.speed,
      waiting: this.dwell > 0,
      waitSeconds: this.dwell,
      limitMps: null,
      posted: false,
      phase: this.realistic ? this.phase() : (this.done ? 'arrived' : 'cruising'),
      point: jitter && !this.done ? offsetPoint(exact, this.east, this.north) : exact,
    };
  }
  // The part of remainingSeconds spent at gates and in line on the ground.
  remainingWaitSeconds() {
    if (!this.realistic) return 0;
    let seconds = this.dwell;
    for (let i = this.stopIndex; i < this.stops.length; i++) if (this.stops[i].at >= this.distance - 0.01) seconds += this.stops[i].dwell;
    return seconds;
  }
  remainingSeconds() {
    const d = this.distance, total = this.path.distanceMeters;
    if (!this.realistic) return (total - d) / this.topSpeedMps;
    return this.table.times.at(-1) - this.timeAt(d) + this.remainingWaitSeconds();
  }
}

// Playback for a route: flights get the flight model, everything else the road model.
export function createMotion(path, profile, options = {}) {
  return options.mode === 'fly' ? new FlightMotion(path, profile, options) : new Motion(path, profile, options);
}

// Expected trip time before playback, and how much of it is waiting (for flights,
// how much is before leaving the gate, so the rest compares with an airline schedule). Roads use a fixed seed so
// the estimate is stable while editing; flights use the middle of each random wait.
export function estimateTrip(path, profile, options) {
  const motion = createMotion(path, profile, { ...options, ...(options.mode === 'fly' ? { random: () => 0.5 } : { seed: 1 }) });
  const gateSeconds = options.mode === 'fly' && motion.realistic ? motion.stops.filter(stop => stop.kind === 'boarding').reduce((sum, stop) => sum + stop.dwell, 0) : 0;
  return { seconds: motion.remainingSeconds(), waitSeconds: motion.remainingWaitSeconds(), gateSeconds };
}
export function estimateSeconds(path, profile, options) { return estimateTrip(path, profile, options).seconds; }
