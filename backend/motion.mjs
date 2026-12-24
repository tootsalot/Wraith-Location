// Route motion model. Pure and seedable: the backend drives playback with it and
// the renderer imports it to estimate durations before a route starts.
import { MPS_PER_MPH, bearing, offsetPoint, pointAlong } from './geo.mjs';
import { roadLoad, trafficLevels } from './traffic.mjs';

// Driving pace. Clear freeways flow at about the posted limit once slower traffic is averaged
// in, and streets with frequent lights flow well below it: parking, crossings and other cars
// all cost speed between the lights. DRIVE_VARIATION_MPH is how far a driver's own pace wanders.
export const DRIVE_VARIATION_MPH = 6;
const STREET_MAX_MPS = 24.7; // Above 55 mph a road is a freeway or highway without lights.
const STREET_PIECE_METERS = 400, HIGHWAY_PIECE_METERS = 2000, SIGNAL_DENSITY_METERS = 800;
const STREET_FLOW = 0.95, FLOW_LOSS_PER_SIGNAL = 0.03, MIN_STREET_FLOW = 0.7;
// Turning at a junction without lights: a stop sign, or a gap in traffic to wait for.
const GIVE_WAY_CHANCE = 0.5, GIVE_WAY_SECONDS = [2, 12];
const ASSUMED_SIGNALS_PER_KM = 1.5; // Where the routing service gave no signal data.
// Congested traffic also bunches: a driver's pace wanders more as it slows.
const BUNCHING = 2;
// Traffic levels change slowly, so they are looked up again after this much of a drive.
const LEVELS_MS = 60_000, FORECAST_SECONDS = 300;
export const CONSTANT_SPEED_MPH = 45;
// Assumed limit where neither the routing service nor a recording gives a speed.
export const UNKNOWN_ROAD_MPH = 35;

export const MODES = Object.freeze({
  drive: Object.freeze({ label: 'Drive', verb: 'Driving', minMph: 5, maxMph: 100, defaultMph: 70, accel: 2.0, decel: 2.8, lateral: 2.2, signalChance: 0.35, turnSignalChance: 0.6, dwell: [5, 60], jitter: 2.2 }),
  bike: Object.freeze({ label: 'Bike', verb: 'Cycling', minMph: 3, maxMph: 30, defaultMph: 14, accel: 0.8, decel: 1.6, lateral: 1.8, signalChance: 0.35, turnSignalChance: 0.5, dwell: [5, 50], jitter: 2.6, cruise: [0.78, 0.96] }),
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

// Spatially correlated GPS error: an Ornstein-Uhlenbeck process in metres east and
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
    this.signalData = Array.isArray(profile?.signals);
    this.zones = buildZones(path, profile);
    if (this.mode === 'drive') this.zones = this.splitRoads(profile);
    // Epoch time on the road, for rush hour. Null drives in light traffic at any hour.
    this.clock = options.departAt ?? null;
    this.turns = this.spec.lateral ? findTurns(path) : [];
    this.stops = this.buildStops(profile);
    this.zoneIndex = 0; this.turnIndex = 0; this.stopIndex = 0;
  }
  get done() { return this.distance >= this.path.distanceMeters; }
  between(min, max) { return min + (max - min) * this.random(); }
  gaussian() { return Math.sqrt(-2 * Math.log(1 - this.random())) * Math.cos(2 * Math.PI * this.random()); }
  // Roads become short pieces. Streets know the share of the limit cars average between lights
  // there, and every piece knows how strongly rush hour slows it. This is the one place that
  // sets normal driving pace.
  splitRoads(profile) {
    const valueAt = spans => {
      let i = 0;
      return at => {
        while (i < spans.length - 1 && this.path.cumulative[spans[i][1]] <= at) i++;
        const span = spans[i];
        return span && at >= this.path.cumulative[span[0]] && at <= this.path.cumulative[span[1]] ? span[2] : null;
      };
    };
    const density = valueAt(profile?.density || []), heavy = valueAt(profile?.heavy || []);
    const signals = this.signalData ? profile.signals.map(index => this.path.cumulative[index]).sort((a, b) => a - b) : null;
    let first = 0, end = 0;
    return this.zones.flatMap(zone => {
      // A recorded track's speeds already include whatever traffic there was.
      if (zone.recorded) return [zone];
      const highway = (zone.limitMps ?? 0) > STREET_MAX_MPS;
      const count = Math.ceil((zone.to - zone.from) / (highway ? HIGHWAY_PIECE_METERS : STREET_PIECE_METERS)), length = (zone.to - zone.from) / count;
      return Array.from({ length: count }, (_, i) => {
        const from = zone.from + i * length, to = i === count - 1 ? zone.to : from + length, middle = (from + to) / 2;
        const piece = { ...zone, from, to, highway, load: roadLoad(density(middle)) * (heavy(middle) ?? 1) };
        if (highway) return piece;
        let perKm = ASSUMED_SIGNALS_PER_KM;
        if (signals) {
          while (signals[first] < middle - SIGNAL_DENSITY_METERS) first++;
          while (signals[end] <= middle + SIGNAL_DENSITY_METERS) end++;
          perKm = (end - first) / (2 * SIGNAL_DENSITY_METERS / 1000);
        }
        return { ...piece, flow: Math.max(MIN_STREET_FLOW, STREET_FLOW - FLOW_LOSS_PER_SIGNAL * perKm) };
      });
    });
  }
  buildStops(profile) {
    const candidates = [], total = this.path.distanceMeters;
    if (this.signalData) {
      const { signalChance, turnSignalChance = signalChance } = this.spec;
      const corners = this.turns.filter(turn => turn.angle >= 60).map(turn => turn.at);
      let corner = 0;
      for (const at of profile.signals.map(index => this.path.cumulative[index]).sort((a, b) => a - b)) {
        while (corners[corner] < at - 40) corner++;
        // Turning at a light means a shorter green or a gap in oncoming traffic.
        const turning = corners[corner] <= at + 40;
        candidates.push({ at, chance: turning ? turnSignalChance : signalChance });
        while (corners[corner] <= at + 40) corners.splice(corner, 1);
      }
      // Corners is now only the turns with no light beside them.
      for (const at of corners) candidates.push({ at, chance: GIVE_WAY_CHANCE, dwell: GIVE_WAY_SECONDS });
    } else {
      // Without signal data, assume controlled junctions at sharp corners and
      // occasional lights or crossings on slower roads. A recorded track's own speeds
      // already include its stops.
      for (const turn of this.turns) if (turn.angle >= 60 && !this.findZone(turn.at).recorded) candidates.push({ at: turn.at, chance: 0.3 });
      // The spacing carries on from one stretch to the next, because most are shorter than it.
      let at = null;
      for (const zone of this.zones) {
        if (zone.recorded || this.mode === 'drive' && zone.limitMps != null && zone.limitMps > 22) { at = null; continue; }
        at ??= zone.from + this.between(300, 900);
        for (; at < zone.to; at += this.between(500, 1300)) candidates.push({ at, chance: 0.15 });
      }
    }
    candidates.sort((a, b) => a.at - b.at);
    const stops = [];
    let lastCandidate = -Infinity;
    for (const { at, chance, dwell = this.spec.dwell } of candidates) {
      // Wide junctions are often mapped as two signal points; treat them as one light.
      const sameJunction = at - lastCandidate < 40;
      lastCandidate = at;
      if (at < 5 || at > total - 5 || sameJunction) continue;
      // Lights are often coordinated, so a red is less likely just after stopping.
      const greenWave = stops.length && at - stops.at(-1).at < 300 ? 0.5 : 1;
      if (this.random() < chance * greenWave) {
        // Most waits are short; a few catch the full cycle.
        const [shortest, longest] = dwell;
        stops.push({ at, dwell: shortest + (longest - shortest) * this.random() ** 2 });
      }
    }
    return stops;
  }
  setOptions({ realistic, topSpeedMph, departAt } = {}) {
    if (realistic != null) this.realistic = Boolean(realistic);
    if (topSpeedMph != null) this.topSpeedMps = clampSpeedMph(this.mode, topSpeedMph) * MPS_PER_MPH;
    if (departAt !== undefined) this.clock = departAt;
  }
  // Keeps rush hour in step with the real time after a pause. Does nothing in light traffic.
  setClock(ms) { if (this.clock != null) this.clock = ms; }
  levelsNow() {
    if (this.clock == null) return trafficLevels(null);
    if (!this.levels || Math.abs(this.clock - this.levelsAt) > LEVELS_MS) { this.levels = trafficLevels(this.clock); this.levelsAt = this.clock; }
    return this.levels;
  }
  // How many times longer this stretch takes than in light traffic.
  slowdown(zone, levels = this.levelsNow()) { return zone?.load ? 1 + (levels[zone.highway ? 'highway' : 'street'] - 1) * zone.load : 1; }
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
  cruiseFor(zone, factor = this.factor, slowdown = this.slowdown(zone)) {
    const top = this.topSpeedMps;
    if (zone?.recorded && zone.limitMps != null) return Math.max(0.5, Math.min(top, zone.limitMps * (1 + 0.1 * (factor - 1))));
    if (this.mode === 'drive') {
      const pace = (zone?.limitMps ?? UNKNOWN_ROAD_MPH * MPS_PER_MPH) * (zone?.flow ?? 1) / slowdown;
      const variation = DRIVE_VARIATION_MPH * MPS_PER_MPH * (1 + BUNCHING * Math.max(0, slowdown - 1));
      return Math.min(top, Math.max(pace / 2, pace + variation * (factor - 1)));
    }
    const [low, high] = this.spec.cruise;
    const ratio = low + (high - low) * Math.min(1, Math.max(0, (factor - 0.75) / 0.75));
    const cruise = top * ratio;
    return zone?.posted && zone.limitMps != null && this.mode === 'bike' ? Math.min(cruise, zone.limitMps) : cruise;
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
      if (this.clock != null) this.clock += h * 1000;
      this.updateNoise(h);
      if (this.dwell > 0) { this.dwell = Math.max(0, this.dwell - h); this.speed = 0; continue; }
      const target = Math.min(this.cruiseFor(this.zoneAt(this.distance)), this.allowedSpeed());
      this.speed = this.speed < target ? Math.min(target, this.speed + this.spec.accel * h) : Math.max(target, this.speed - 2 * this.spec.decel * h);
      let next = this.distance + this.speed * h;
      while (this.stops[this.stopIndex] && this.stops[this.stopIndex].at < this.distance - 0.01) this.stopIndex++;
      const stop = this.stops[this.stopIndex];
      if (stop && next >= stop.at - 0.3) { next = Math.max(this.distance, stop.at); this.speed = 0; this.dwell = stop.dwell * this.slowdown(this.findZone(stop.at)); this.stopIndex++; }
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
  // Time left, and the part of it spent standing still at lights and junctions. Goes through the
  // rest of the route in order, because rush hour may start or end on the way.
  remaining() {
    const d = this.distance, total = this.path.distanceMeters;
    if (!this.realistic) return { seconds: (total - d) / this.topSpeedMps, waitSeconds: 0 };
    const { accel, decel } = this.spec, recovery = 1 / accel + 1 / decel;
    let seconds = this.dwell, waitSeconds = this.dwell, turn = this.turnIndex, stop = this.stopIndex;
    let levels = this.levelsNow(), levelsUntil = FORECAST_SECONDS;
    for (let i = this.zoneIndex; i < this.zones.length; i++) {
      const zone = this.zones[i], to = Math.min(zone.to, total), length = to - Math.max(zone.from, d);
      if (this.clock != null && seconds > levelsUntil) { levels = trafficLevels(this.clock + seconds * 1000); levelsUntil = seconds + FORECAST_SECONDS; }
      const slowdown = this.slowdown(zone, levels), cruise = this.cruiseFor(zone, 1, slowdown);
      if (length > 0) seconds += length / cruise;
      for (; turn < this.turns.length && this.turns[turn].at < to; turn++) {
        const v = this.turnSpeed(this.turns[turn]);
        if (this.turns[turn].at >= d && v < cruise) seconds += (cruise - v) ** 2 / (2 * cruise) * recovery;
      }
      for (; stop < this.stops.length && this.stops[stop].at < to; stop++) {
        if (this.stops[stop].at < d) continue;
        const wait = this.stops[stop].dwell * slowdown;
        waitSeconds += wait; seconds += wait + cruise / 2 * recovery;
      }
    }
    return { seconds, waitSeconds };
  }
  remainingWaitSeconds() { return this.remaining().waitSeconds; }
  remainingSeconds() { return this.remaining().seconds; }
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
// With an airport map, planes hold just short of the runway and wait for a gate near it.
const HOLD_SHORT_METERS = 75, GATE_HOLD_METERS = 250, TOUCHDOWN_METERS = 300, ROLLOUT_MPS = 15;
const MIN_HOLD_SECONDS = 120, MIN_ARRIVAL_HOLD_SECONDS = 20;
const APPROACH_MPS = 72, DESCENT_DECEL = 0.15, ROLLOUT_METERS = 1300, BRAKE_DECEL = 2;
// Aircraft stay near 250 knots low down, then slow again while lining up with the runway.
const CLIMB_OUT_METERS = 35000, APPROACH_METERS = 90000, FINAL_METERS = 45000, FINAL_MPS = 95;
// Altitude only describes the flight to phones that can report it; it never changes speed or timing.
// About 35,000 ft, climbing 78 m and descending 52 m (3 degrees) per kilometre.
const CRUISE_ALTITUDE_METERS = 10700, CLIMB_GRADIENT = 0.078, DESCENT_GRADIENT = 0.052;
const FLIGHT_STEP = 0.25, TABLE_STEP = 1;
// Shared with playback that follows a real plane (flights.mjs).
export const FLIGHT_LIMITS = Object.freeze({ TAXI_MPS, TAXI_ACCEL, TAXI_DECEL, ROLL_ACCEL, ROTATE_MPS, CLIMB_ACCEL, CLIMB_GRADIENT, DESCENT_GRADIENT, APPROACH_MPS, BRAKE_DECEL, ROLLOUT_METERS, ROLLOUT_MPS, HOLD_SHORT_METERS, TOUCHDOWN_METERS });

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
      const { departure = null, arrival = null } = profile?.flights?.[i] ?? {};
      const taxi = Math.min(TAXI_METERS, length * 0.04), rollout = Math.min(ROLLOUT_METERS, length * 0.04);
      const taxiOut = departure ? path.cumulative[departure.runwayStart] : from + taxi;
      const taxiIn = arrival ? path.cumulative[arrival.runwayExit] : to - taxi;
      const threshold = arrival && path.cumulative[arrival.runwayStart];
      const touchdown = arrival ? Math.min(threshold + TOUCHDOWN_METERS, (threshold + taxiIn) / 2) : taxiIn - rollout;
      return {
        from, to, taxiOut, touchdown, taxiIn,
        hold: departure ? Math.max((from + taxiOut) / 2, taxiOut - HOLD_SHORT_METERS) : taxiOut,
        gateHold: arrival ? Math.max((taxiIn + to) / 2, to - GATE_HOLD_METERS) : to - taxi / 2,
        // The waits are sized for an average taxi, so a longer taxi leaves less of them.
        longTaxiOut: departure ? (taxiOut - from - TAXI_METERS) / TAXI_MPS : 0, longTaxiIn: arrival ? (to - taxiIn - TAXI_METERS) / TAXI_MPS : 0,
        climbOut: taxiOut + Math.min(CLIMB_OUT_METERS, length * 0.15),
        approach: touchdown - Math.min(APPROACH_METERS, length * 0.35), final: touchdown - Math.min(FINAL_METERS, length * 0.2),
      };
    });
    this.legs.at(-1).to = total;
    // Gate waits at the start of every flight, a hold before takeoff and one for a free gate.
    this.stops = this.quiet ? [] : this.legs.flatMap(leg => [
      // Boarding never runs to the minute: each flight waits the chosen time plus up to 40% more.
      { at: leg.from, dwell: this.gateSeconds * this.between(1, 1 + FLIGHT_GATE_EXTRA), kind: 'boarding' },
      { at: leg.hold, dwell: Math.max(MIN_HOLD_SECONDS, this.between(...FLIGHT_HOLD_SECONDS) - leg.longTaxiOut), kind: 'holding' },
      { at: leg.gateHold, dwell: Math.max(MIN_ARRIVAL_HOLD_SECONDS, this.between(...FLIGHT_ARRIVAL_HOLD_SECONDS) - leg.longTaxiIn), kind: 'parking' },
    ]);
    this.holds = this.legs.flatMap(leg => [leg.hold, leg.gateHold]);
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
    // Planes brake straight after touchdown, then roll to an exit that is farther along.
    if (d >= leg.touchdown && d < leg.taxiIn) allowed = Math.min(allowed, limit(leg.touchdown + ROLLOUT_METERS - d, ROLLOUT_MPS, BRAKE_DECEL));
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
  remaining() { return { seconds: this.remainingSeconds(), waitSeconds: this.remainingWaitSeconds() }; }
}

// Playback for a route: flights get the flight model, everything else the road model.
export function createMotion(path, profile, options = {}) {
  return options.mode === 'fly' ? new FlightMotion(path, profile, options) : new Motion(path, profile, options);
}

const ROAD_ESTIMATE_RUNS = 25;

// Expected trip time before playback, and how much of it is waiting (for flights,
// how much is before leaving the gate, so the rest compares with an airline schedule). Roads use a fixed seed so
// the estimate is stable while editing; flights use the middle of each random wait.
export function estimateTrip(path, profile, options) {
  const motion = createMotion(path, profile, { ...options, ...(options.mode === 'fly' ? { random: () => 0.5 } : { seed: 1 }) });
  const gateSeconds = options.mode === 'fly' && motion.realistic ? motion.stops.filter(stop => stop.kind === 'boarding').reduce((sum, stop) => sum + stop.dwell, 0) : 0;
  // One run of red lights can be lucky, so a road estimate averages many.
  const runs = motion instanceof Motion && motion.realistic ? ROAD_ESTIMATE_RUNS : 1;
  let seconds = 0, waitSeconds = 0;
  for (let i = 0; i < runs; i++) {
    if (i) motion.stops = motion.buildStops(profile);
    const run = motion.remaining();
    seconds += run.seconds / runs; waitSeconds += run.waitSeconds / runs;
  }
  return { seconds, waitSeconds, gateSeconds };
}
export function estimateSeconds(path, profile, options) { return estimateTrip(path, profile, options).seconds; }
