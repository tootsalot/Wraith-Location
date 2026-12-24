// Following a real flight: finding it on adsb.lol and playing its positions on the phone.
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { USER_AGENT } from './version.mjs';
import { FLIGHT_LIMITS, GpsDrift } from './motion.mjs';
import { bearing, distanceBetween, measurePath, offsetPoint, pointAlong, pointBetween } from './geo.mjs';
import { airPath, normalizeRoute } from './routing.mjs';

const FLIGHT_DATA_URL = 'https://api.adsb.lol';
// Which airports each flight number usually flies between. About 5 MB, renewed there once a day.
const ROUTE_LIST_URL = 'https://vrs-standing-data.adsb.lol/routes.csv.gz';
const ROUTE_LIST_MS = 24 * 3600_000;
const MAX_BODY = 16_000_000, MAX_ROUTE_LIST = 100_000_000;
const SEARCH_RADIUS_NM = 60;
const unpack = promisify(gunzip);
const MPS_PER_KNOT = 1852 / 3600, METERS_PER_FOOT = 0.3048;

// Tickets show a two-character airline code; planes broadcast the airline's three-letter one.
const AIRLINES = Object.freeze({
  WN: 'SWA', AA: 'AAL', DL: 'DAL', UA: 'UAL', AS: 'ASA', B6: 'JBU', NK: 'NKS', F9: 'FFT', G4: 'AAY', HA: 'HAL', SY: 'SCX', MX: 'MXY', XP: 'VXP',
  AC: 'ACA', WS: 'WJA', PD: 'POE', TS: 'TSC', AM: 'AMX', Y4: 'VOI', VB: 'VIV', CM: 'CMP', AV: 'AVA', LA: 'LAN', G3: 'GLO', AD: 'AZU',
  BA: 'BAW', VS: 'VIR', U2: 'EZY', FR: 'RYR', EI: 'EIN', LH: 'DLH', AF: 'AFR', KL: 'KLM', LX: 'SWR', OS: 'AUA', IB: 'IBE', VY: 'VLG', TP: 'TAP', SK: 'SAS', DY: 'NOZ', AY: 'FIN', FI: 'ICE', LO: 'LOT', TK: 'THY', AZ: 'ITY', A3: 'AEE',
  EK: 'UAE', QR: 'QTR', EY: 'ETD', SQ: 'SIA', CX: 'CPA', JL: 'JAL', NH: 'ANA', KE: 'KAL', OZ: 'AAR', QF: 'QFA', NZ: 'ANZ', AI: 'AIC', '6E': 'IGO',
});
const TICKET_CODES = Object.fromEntries(Object.entries(AIRLINES).map(([ticket, code]) => [code, ticket]));

// "WN 1234" or "SWA1234" to the callsign the plane broadcasts.
export function flightCallsign(value) {
  const typed = typeof value === 'string' ? value.toUpperCase().replace(/[\s-]/g, '') : '';
  let [, code, number] = typed.match(/^([A-Z]{3})(\d[A-Z0-9]{0,3})$/) ?? [];
  if (!code) {
    [, code, number] = typed.match(/^([A-Z][A-Z0-9]|\d[A-Z])(\d{1,4}[A-Z]?)$/) ?? [];
    if (!code) throw new Error('Type a flight number such as WN1234.');
    if (!AIRLINES[code]) throw new Error(`Wraith doesn't know the airline code ${code}. Type the three-letter one instead, such as SWA1234.`);
    code = AIRLINES[code];
  }
  return code + number.replace(/^0+(?=\d)/, '');
}
const flightLabel = callsign => TICKET_CODES[callsign.slice(0, 3)] ? TICKET_CODES[callsign.slice(0, 3)] + callsign.slice(3) : callsign;

const named = ([longitude, latitude]) => ({ longitude, latitude });
const place = sample => [sample.longitude, sample.latitude];
const angleBetween = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
// A plane that is leaving an airport: in the air, moving away and not coming down.
const isLeaving = (sample, airport) => !sample.ground && sample.track != null && !(sample.climb < -1.5 && distanceBetween([airport.lon, airport.lat], place(sample)) < 100000) &&
  angleBetween(sample.track, bearing([airport.lon, airport.lat], place(sample))) < 90;

export class FlightTracker {
  constructor({ fetcher = fetch, now = Date.now } = {}) { this.fetcher = fetcher; this.now = now; this.routeList = null; this.clockGap = 0; }
  async request(url, seconds = 15) {
    let response, body;
    try {
      response = await this.fetcher(url, { signal: AbortSignal.timeout(seconds * 1000), headers: { 'User-Agent': USER_AGENT } });
      body = Buffer.from(await response.arrayBuffer());
    } catch { throw new Error('Could not reach adsb.lol for flight data. Check your internet connection and try again.'); }
    if (response.status === 429) throw Object.assign(new Error('adsb.lol has had too many requests from your connection. Wait ten minutes and try again.'), { limited: true });
    if (!response.ok || body.length > MAX_BODY) throw new Error(`Flight data isn't available right now (HTTP ${response.status}). Try again in a minute.`);
    return body;
  }
  async json(path) {
    const body = await this.request(FLIGHT_DATA_URL + path);
    try { return JSON.parse(body); } catch { throw new Error('adsb.lol returned an unreadable answer. Try again in a minute.'); }
  }
  // One plane's position in Wraith's units. `at` uses this computer's clock, so a wrong clock doesn't matter.
  sample(plane) {
    if (!Number.isFinite(plane?.lat) || !Number.isFinite(plane.lon) || Math.abs(plane.lat) > 90 || Math.abs(plane.lon) > 180) return null;
    const feet = [plane.alt_geom, plane.alt_baro].find(Number.isFinite), climb = [plane.baro_rate, plane.geom_rate].find(Number.isFinite);
    return {
      hex: /^~?[0-9a-f]{6}$/i.test(plane.hex) ? plane.hex : null, callsign: typeof plane.flight === 'string' ? plane.flight.trim() : '',
      at: this.now() - (Number.isFinite(plane.seen_pos) ? plane.seen_pos : 0) * 1000,
      latitude: plane.lat, longitude: plane.lon, ground: plane.alt_baro === 'ground',
      altitude: Number.isFinite(feet) ? feet * METERS_PER_FOOT : null, speed: Number.isFinite(plane.gs) ? plane.gs * MPS_PER_KNOT : null,
      track: [plane.track, plane.true_heading].find(Number.isFinite) ?? null, climb: climb == null ? null : climb * METERS_PER_FOOT / 60,
    };
  }
  async planes(path) {
    const data = await this.json(path);
    if (Number.isFinite(data?.now)) this.clockGap = this.now() - data.now;
    return (Array.isArray(data?.ac) ? data.ac : []).map(plane => this.sample(plane)).filter(Boolean);
  }
  // Where a plane is now, by its transponder code once known, or null while no receiver hears it.
  async locate({ callsign, hex }) {
    const planes = await this.planes(hex ? `/v2/hex/${hex}` : `/v2/callsign/${callsign}`);
    return planes.sort((a, b) => b.at - a.at)[0] ?? null;
  }
  // Everything heard from a plane since it last took off, or nothing when that isn't known.
  async departed(hex) {
    const data = await this.json(`/1/trace/full/${hex}`);
    if (!Number.isFinite(data?.timestamp) || !Array.isArray(data.trace)) return [];
    // Times in the trace are the server's, and its newest position can be a minute or more old.
    const start = data.timestamp * 1000 + this.clockGap, samples = [];
    for (const [seconds, lat, lon, altitude, gs, track, , rate] of data.trace) {
      if (!Number.isFinite(seconds)) continue;
      const sample = this.sample({ hex, lat, lon, alt_baro: altitude, gs, track, baro_rate: rate, seen_pos: (this.now() - start) / 1000 - seconds });
      const last = samples.at(-1);
      if (!sample) continue;
      if (sample.ground || (last && sample.at - last.at > TRACE_GAP_MS)) samples.length = 0;
      if (!sample.ground && sample.track != null && (!samples.length || sample.at - samples.at(-1).at >= TRACE_STEP_MS)) samples.push(sample);
    }
    return samples;
  }
  async downloadRoutes() {
    const body = await this.request(ROUTE_LIST_URL, 60);
    try { return `\n${await unpack(body, { maxOutputLength: MAX_ROUTE_LIST })}`; } catch { throw new Error('adsb.lol returned an unreadable list of airline routes. Try again in a minute.'); }
  }
  // The airports each flight usually flies between, such as ['KSMF', 'KPHX'].
  async routes(callsigns) {
    if (!this.routeList || this.now() - this.routeList.at > ROUTE_LIST_MS) {
      const list = this.routeList = { at: this.now(), rows: this.downloadRoutes() };
      list.rows.catch(() => { if (this.routeList === list) this.routeList = null; });
    }
    const rows = await this.routeList.rows;
    return new Map(callsigns.map(callsign => {
      const start = rows.indexOf(`\n${callsign},`);
      return [callsign, start < 0 ? [] : rows.slice(start + 1, rows.indexOf('\n', start + 1) >>> 0).trim().split(',').at(-1).split('-')];
    }));
  }
  // Planes flying `from` to `to` that haven't left or are on the way, or the one typed in `number`.
  async find({ from, to, number = '' }) {
    const describe = (sample, stops) => {
      const meters = distanceBetween([from.lon, from.lat], place(sample));
      const goes = stops.some((stop, i) => stop === from.icao && stops[i + 1] === to.icao);
      return { callsign: sample.callsign, label: flightLabel(sample.callsign), ground: sample.ground, meters, leaving: isLeaving(sample, from), listed: stops.length > 1 ? stops.map(stop => stop.replace(/^K(?=...$)/, '')).join(' to ') : null, goes };
    };
    if (number.trim()) {
      const callsign = flightCallsign(number), sample = await this.locate({ callsign });
      if (!sample) return [{ callsign, label: flightLabel(callsign), unseen: true }];
      // The usual route is only a hint, so a failed lookup doesn't stop the flight from being used.
      const stops = await this.routes([callsign]).then(routes => routes.get(callsign) ?? [], () => []);
      return [describe({ ...sample, callsign }, stops)];
    }
    const nearby = (await this.planes(`/v2/point/${from.lat.toFixed(3)}/${from.lon.toFixed(3)}/${SEARCH_RADIUS_NM}`))
      .filter(sample => /^[A-Z]{3}\d/.test(sample.callsign))
      .map(sample => ({ sample, meters: distanceBetween([from.lon, from.lat], place(sample)) }))
      .filter(({ sample, meters }) => sample.ground ? meters < 8000 : isLeaving(sample, from))
      .sort((a, b) => a.meters - b.meters).map(item => item.sample);
    if (!nearby.length) return [];
    const routes = await this.routes(nearby.map(sample => sample.callsign));
    return nearby.map(sample => describe(sample, routes.get(sample.callsign) ?? [])).filter(flight => flight.goes).sort((a, b) => b.ground - a.ground || a.meters - b.meters);
  }
}

// How far behind the plane the phone aims to be: enough to always have the next position in hand.
const LAG_SECONDS = Object.freeze({ min: 120, max: 180 }), CATCH_UP = 1.04, FALL_BACK = 0.97;
const POLL_SECONDS = Object.freeze({ unseen: 60, near: 30, cruise: 120, limited: 600 });
const NEAR_AIRPORT_METERS = 120000;
const DEPARTED_METERS = 150000; // Farther out, a plane with this number may be on an earlier leg elsewhere.
const JOIN_METERS = 3000; // The takeoff run joins the plane's own track at least this far past the runway.
const FINAL_METERS = 6000; // The track ends this far before the runway; the airport map does the rest.
const BARE_RUNWAY_METERS = 2000; // The takeoff run at an airport without a usable map.
const LOST_SECONDS = 240, LOST_NEAR_METERS = 40000, RECKON_END_METERS = 30000;
const TRACE_GAP_MS = 600_000, TRACE_STEP_MS = 10_000;
const METERS_PER_DEGREE = 111320; // As in offsetPoint.
const MAX_CURVE_METERS = 60000;
const MAX_PLANE_MPS = 400, SETTLE_MPS = 40, FALLBACK_MPS = 210;
const { TAXI_MPS, TAXI_ACCEL, TAXI_DECEL, ROLL_ACCEL, ROTATE_MPS, CLIMB_ACCEL, CLIMB_GRADIENT, DESCENT_GRADIENT, APPROACH_MPS, BRAKE_DECEL, ROLLOUT_METERS, ROLLOUT_MPS, HOLD_SHORT_METERS, TOUCHDOWN_METERS } = FLIGHT_LIMITS;
const STEP = 0.25;

/**
 * Playback that follows a real plane, with the same interface as FlightMotion.
 * `underway` says the plane had already left when the user picked it.
 * The phone waits at the gate until the plane is in the air. Then it taxis on the airport map to
 * the runway the plane used, joins the plane's track a few minutes behind, and after the landing
 * uses the map again to reach the gate. Taxiing isn't copied, because few receivers hear planes on the ground.
 */
export class FollowedFlight {
  constructor({ route, from, to, airports, tracker, callsign, underway = false, now = Date.now, random = Math.random }) {
    Object.assign(this, { route, from, to, airports, tracker, callsign, underway, now, random });
    this.label = flightLabel(callsign);
    this.stage = 'gate'; this.done = false; this.speed = 0; this.heading = null;
    this.path = measurePath(route.coordinates); this.along = 0; // The path in use on the ground, and the distance along it.
    this.distance = 0; this.totalMeters = route.distanceMeters;
    this.at = pointAlong(this.path, 0); this.point = this.at;
    this.samples = []; this.clock = 0; this.offset = [0, 0]; // The plane's track, the moment of it being played, and the gap to it.
    this.hex = null; this.seen = null; this.failures = 0; this.limited = false; this.takeoff = null; this.landing = null;
    this.version = 0; this.flown = route;
    this.drift = new GpsDrift({ sigma: 2, tau: 10, random });
  }
  get waiting() { return !this.done && (this.stage === 'gate' || this.holding); }
  get holding() { return this.stage === 'departing' && !this.joined && this.along >= this.hold; }
  get diverted() { return Boolean(this.landedAt && this.landedAt !== this.to); }
  setOptions() {} // The plane sets the speed.
  // The gate the route was planned with, if that airport has a map.
  plannedGate(end) { return this.route.profile.flights?.[0]?.[end]?.gate ?? null; }
  // How far along the route as drawn the phone is, to continue there without the plane.
  routeDistance() {
    if (this.stage === 'gate') return 0;
    if (this.stage === 'departing') return this.along;
    const flown = this.flownPath ??= measurePath(this.flown.coordinates);
    if (this.stage === 'arriving') return Math.max(0, flown.distanceMeters - this.metersLeft());
    // The nearest point of the route in the air.
    let best = { meters: Infinity, distance: 0 };
    for (let i = 1; i < flown.coordinates.length; i++) {
      const [x, y] = gap(this.at, named(flown.coordinates[i - 1])), [dx, dy] = gap(named(flown.coordinates[i - 1]), named(flown.coordinates[i]));
      const t = Math.min(1, Math.max(0, -(x * dx + y * dy) / (dx * dx + dy * dy || 1))), meters = Math.hypot(x + t * dx, y + t * dy);
      if (meters < best.meters) best = { meters, distance: flown.cumulative[i - 1] + t * (flown.cumulative[i] - flown.cumulative[i - 1]) };
    }
    return best.distance;
  }
  halt() { if (this.stage !== 'track') this.speed = 0; }
  // Asks for positions until `wanted` says the route is over. Runs through pauses, so nothing is missed.
  // Calling it again while it runs changes nothing.
  async watch(wanted, wait = seconds => new Promise(resolve => { setTimeout(resolve, seconds * 1000).unref?.(); })) {
    if (this.listening) return;
    this.listening = true;
    while (wanted() && !this.landing) {
      await this.poll();
      await wait(this.pollSeconds());
    }
    this.listening = false;
  }
  pollSeconds() {
    if (this.limited) return POLL_SECONDS.limited;
    if (!this.seen) return POLL_SECONDS.unseen;
    const last = this.samples.at(-1) ?? this.seen;
    return [this.from, this.to].some(airport => distanceBetween([airport.lon, airport.lat], place(last)) < NEAR_AIRPORT_METERS) ? POLL_SECONDS.near : POLL_SECONDS.cruise;
  }
  async poll() {
    try {
      const sample = await this.tracker.locate(this);
      this.failures = 0; this.limited = false;
      if (sample) await this.add(sample);
    } catch (error) { this.failures += 1; this.limited = Boolean(error.limited); }
    const last = this.samples.at(-1);
    // Low receivers often lose a plane on final approach, so silence there means it landed.
    if (last && !this.landing && this.now() - last.at > LOST_SECONDS * 1000 && last.climb < 0 && distanceBetween(place(last), [this.to.lon, this.to.lat]) < LOST_NEAR_METERS) this.land(this.to);
  }
  async add(sample) {
    this.seen = sample;
    const last = this.samples.at(-1);
    if (!last) {
      if (!isLeaving(sample, this.from) || (!this.underway && distanceBetween([this.from.lon, this.from.lat], place(sample)) > DEPARTED_METERS)) return;
      this.hex = sample.hex;
      // The first positions after takeoff show the runway best. Without them, this one has to do.
      const earlier = sample.hex ? await this.tracker.departed(sample.hex).catch(() => []) : [];
      this.samples.push(...earlier.filter(old => old.at < sample.at - 3000), sample);
      this.depart(this.samples[0]);
      return;
    }
    if (sample.ground) {
      const near = await this.airports.near(sample);
      const airport = near && !this.landing && (near.icao === this.to.icao ? this.to : await this.airports.read(near.icao));
      if (airport && !this.landing) this.land(airport);
      return;
    }
    const seconds = (sample.at - last.at) / 1000;
    if (seconds < 3 || distanceBetween(place(last), place(sample)) / seconds > MAX_PLANE_MPS) return;
    this.retrack(() => this.samples.push(sample));
    this.redraw();
  }
  // Positions that replace a guess can be somewhere else. Keeps the phone where it is, so it closes the gap slowly.
  retrack(change) {
    const before = this.stage === 'track' ? this.trackPoint(this.clock) : null;
    change();
    if (before) this.offset = gap(this.trackPoint(this.clock), before).map((value, i) => value + this.offset[i]);
  }
  // The runway end that fits the plane best, from its position and direction soon after takeoff.
  depart(sample) {
    const close = distanceBetween([this.from.lon, this.from.lat], place(sample)) < 25000;
    const heading = close && sample.track != null ? sample.track : bearing([this.from.lon, this.from.lat], place(sample));
    // Without a usable map, the plane takes off from where the route starts.
    this.takeoff = this.from.ground('departure', { heading, gate: this.plannedGate('departure'), near: this.at, on: close ? sample : null, random: this.random }) ??
      { airport: this.from.iata ?? this.from.icao, heading, runwayIndex: null, coordinates: [place(this.at), place(offsetPoint(this.at, Math.sin(heading * Math.PI / 180) * BARE_RUNWAY_METERS, Math.cos(heading * Math.PI / 180) * BARE_RUNWAY_METERS))] };
    this.path = measurePath(this.takeoff.coordinates); this.along = 0;
    this.runway = this.path.cumulative[this.takeoff.runwayIndex ?? 0];
    this.hold = Math.max(this.runway / 2, this.runway - HOLD_SHORT_METERS);
    this.joined = null; this.stage = 'departing';
    this.redraw();
  }
  // Extends the takeoff run to the first position that lies clear of the runway.
  join() {
    const end = this.takeoff.coordinates.at(-1);
    const index = this.samples.findIndex(sample => distanceBetween(end, place(sample)) >= JOIN_METERS && sample.track != null);
    if (index >= 0) this.samples.splice(0, index);
    else if (!this.landing) return;
    else {
      // It landed before it was heard clear of the runway, so the way to the other airport is a guess.
      const runway = this.landing.coordinates[0], meters = distanceBetween(end, runway);
      if (meters < JOIN_METERS) { this.done = true; return; } // It never left this airport.
      this.samples = [{ ...this.samples.at(-1), ...pointBetween(end, runway, Math.max(0.5, 1 - FINAL_METERS / meters)), at: this.now(), track: null, speed: null, climb: null }];
    }
    this.joined = this.samples[0];
    this.departure = [...this.takeoff.coordinates, ...airPath(end, place(this.joined), this.takeoff.heading, this.joined.track).slice(1)];
    this.path = measurePath(this.departure);
    this.redraw();
  }
  land(airport) {
    const last = this.samples.at(-1), center = [airport.lon, airport.lat], close = last.track != null && distanceBetween(place(last), center) < 15000;
    const gate = airport === this.to ? this.plannedGate('arrival') : null;
    // The planned end, because the next leg of a trip starts there.
    const gateway = named(airport === this.to ? this.route.coordinates.at(-1) : center);
    const ground = airport.ground('arrival', { heading: close ? last.track : bearing(place(last), center), gate, near: gateway, on: close ? last : null, random: this.random });
    this.landing = ground ?? bareLanding(airport);
    this.landedAt = airport;
    // Keep the last position far enough out to line up from.
    this.retrack(() => { while (this.samples.length > 1 && this.samples.at(-1) !== this.joined && distanceBetween(place(this.samples.at(-1)), this.landing.coordinates[0]) < FINAL_METERS) this.samples.pop(); });
    this.redraw();
  }
  approach() {
    const start = [this.at.longitude, this.at.latitude], { coordinates, heading, runwayIndex } = this.landing;
    this.arrival = [...airPath(start, coordinates[0], this.heading, heading), ...coordinates.slice(1)];
    this.path = measurePath(this.arrival); this.along = 0; this.stage = 'arriving';
    const threshold = this.path.cumulative[this.arrival.length - coordinates.length];
    this.taxiIn = runwayIndex == null ? this.path.distanceMeters : this.path.cumulative[this.arrival.length - coordinates.length + runwayIndex];
    this.touchdown = Math.min(threshold + TOUCHDOWN_METERS, (threshold + this.taxiIn) / 2);
    this.slowing = Math.max(0.05, (this.speed ** 2 - APPROACH_MPS ** 2) / (2 * Math.max(1, this.touchdown)));
    this.redraw();
  }
  // Where the plane was at a moment. Past the last known position it is a guess: on toward the destination.
  trackPoint(at) {
    const { samples } = this, last = samples.at(-1);
    if (at >= last.at) {
      const goal = [this.to.lon, this.to.lat], ahead = distanceBetween(place(last), goal);
      // Far from the destination, a plane last heard while climbing has sped up since.
      const speed = ahead > NEAR_AIRPORT_METERS ? Math.max(last.speed ?? 0, FALLBACK_MPS) : last.speed || FALLBACK_MPS;
      return pointBetween(place(last), goal, ahead < 1 ? 0 : Math.min(1, (at - last.at) / 1000 * speed / ahead));
    }
    if (samples.length === 1) return { latitude: last.latitude, longitude: last.longitude };
    let i = samples.length - 1;
    while (i > 1 && samples[i - 1].at > at) i--;
    const a = samples[i - 1], b = samples[i], seconds = (b.at - a.at) / 1000, t = Math.max(0, (at - a.at) / 1000 / seconds);
    // After a long silence, the straight way between the two positions is the best guess.
    const straight = distanceBetween(place(a), place(b));
    if (straight > MAX_CURVE_METERS) return pointBetween(place(a), place(b), t);
    // A curve through both positions that leaves and arrives in the plane's own direction.
    const [east, north] = gap(a, b), direct = bearing(place(a), place(b)), speed = Math.hypot(east, north) / seconds;
    const pull = sample => { const angle = (sample.track != null && angleBetween(sample.track, direct) < 100 ? sample.track : direct) * Math.PI / 180; return [Math.sin(angle) * speed * seconds, Math.cos(angle) * speed * seconds]; };
    const from = pull(a), to = pull(b), h1 = t ** 3 - 2 * t ** 2 + t, h2 = -2 * t ** 3 + 3 * t ** 2, h3 = t ** 3 - t ** 2;
    return offsetPoint(a, h1 * from[0] + h2 * east + h3 * to[0], h1 * from[1] + h2 * north + h3 * to[1]);
  }
  step(seconds) {
    let remaining = this.done || this.stage === 'gate' ? 0 : seconds;
    const start = this.at;
    // A sliver of a step left over from rounding would make the speed meaningless.
    while (remaining > 1e-4 && !this.done) {
      const h = Math.min(STEP, remaining); remaining -= h;
      const before = this.at;
      if (this.stage === 'departing') this.stepDeparture(h);
      else if (this.stage === 'arriving') this.stepArrival(h);
      else this.stepTrack(h);
      this.distance += distanceBetween(place(before), place(this.at));
    }
    if (distanceBetween(place(start), place(this.at)) > 0.3) this.heading = bearing(place(start), place(this.at));
    this.drift.step(seconds);
    this.point = this.done ? this.at : this.drift.apply(this.at);
    this.totalMeters = this.done ? this.distance : this.distance + this.metersLeft();
    return { distance: this.distance, speedMps: this.speed, waiting: this.waiting, waitSeconds: 0, limitMps: null, posted: false, phase: this.phase(), point: this.point };
  }
  move(h, target, accel, decel = 2.5) {
    this.speed = this.speed < target ? Math.min(target, this.speed + accel * h) : Math.max(target, this.speed - decel * h);
    this.along = Math.min(this.path.distanceMeters, this.along + this.speed * h);
    this.at = pointAlong(this.path, this.along);
  }
  stepDeparture(h) {
    if (!this.joined && this.along >= this.hold - 1) { this.along = this.hold; this.speed = 0; this.join(); if (!this.joined) return; }
    if (this.along < this.runway) this.move(h, this.joined ? TAXI_MPS : Math.min(TAXI_MPS, brake(this.hold - this.along + 0.5, 0, TAXI_DECEL)), TAXI_ACCEL);
    else this.move(h, this.joined.speed || FALLBACK_MPS, this.speed < ROTATE_MPS ? ROLL_ACCEL : CLIMB_ACCEL);
    if (this.joined && this.along >= this.path.distanceMeters) { this.stage = 'track'; this.clock = this.joined.at; }
  }
  stepTrack(h) {
    const behind = (this.now() - this.clock) / 1000, before = this.at;
    this.clock += h * 1000 * (behind > LAG_SECONDS.max ? CATCH_UP : behind < LAG_SECONDS.min ? FALL_BACK : 1);
    const size = Math.hypot(...this.offset), keep = size ? Math.max(0, size - SETTLE_MPS * h) / size : 0;
    this.offset = this.offset.map(value => value * keep);
    this.at = offsetPoint(this.trackPoint(this.clock), ...this.offset);
    this.speed = distanceBetween(place(before), place(this.at)) / h;
    this.heading = bearing(place(before), place(this.at));
    const last = this.samples.at(-1);
    if (this.landing ? this.clock >= last.at : this.clock > last.at && distanceBetween(place(this.at), [this.to.lon, this.to.lat]) < RECKON_END_METERS) {
      if (!this.landing) this.land(this.to);
      this.approach();
    }
  }
  stepArrival(h) {
    const d = this.along, total = this.path.distanceMeters;
    let allowed = d < this.taxiIn ? this.speed : TAXI_MPS;
    if (d < this.touchdown) allowed = Math.max(APPROACH_MPS, brake(this.touchdown - d, APPROACH_MPS, this.slowing));
    else if (d < this.taxiIn) allowed = Math.min(brake(this.touchdown + ROLLOUT_METERS - d, ROLLOUT_MPS, BRAKE_DECEL), brake(this.taxiIn - d, TAXI_MPS, BRAKE_DECEL));
    this.move(h, Math.min(allowed, brake(total - d + 0.5, 0, d < this.taxiIn ? BRAKE_DECEL : TAXI_DECEL)), TAXI_ACCEL, d < this.touchdown ? Math.max(2.5, this.slowing) : 2.5);
    if (total - this.along < 0.3) { this.along = total; this.at = pointAlong(this.path, total); this.speed = 0; this.done = true; }
  }
  metersLeft() {
    if (this.stage === 'arriving') return this.path.distanceMeters - this.along;
    if (this.stage === 'gate') return this.route.distanceMeters;
    const runway = (this.landing?.coordinates ?? [[this.to.lon, this.to.lat]])[0];
    if (this.stage === 'departing') return this.path.distanceMeters - this.along + distanceBetween(this.path.coordinates.at(-1), runway);
    return distanceBetween(place(this.at), runway) + 3000;
  }
  // Unknown until the plane leaves. Afterwards: the air at the plane's speed, with time to come down and taxi in.
  remainingSeconds() {
    if (this.done) return 0;
    if (this.stage === 'gate') return null;
    const left = this.metersLeft();
    if (this.stage === 'arriving') return this.along < this.touchdown ? (this.touchdown - this.along) / 100 + (this.path.distanceMeters - this.touchdown) / 12 : left / TAXI_MPS;
    const taxi = this.stage === 'departing' && this.along < this.runway ? (this.runway - this.along) / TAXI_MPS : 0;
    return taxi + left / Math.max(FALLBACK_MPS, this.samples.at(-1).speed ?? 0) + Math.min(1, left / 200000) * 480 + 300;
  }
  remainingWaitSeconds() { return 0; }
  altitudeMeters() {
    if (this.stage === 'departing') return this.along > this.runway && this.speed >= ROTATE_MPS ? Math.max(0, (this.along - this.runway - 1300) * CLIMB_GRADIENT) : null;
    if (this.stage === 'arriving') return !this.done && this.along < this.touchdown ? (this.touchdown - this.along) * DESCENT_GRADIENT : null;
    return this.stage === 'track' ? this.current().altitude : null;
  }
  current() { return this.samples.findLast(sample => sample.at <= this.clock) ?? this.samples[0]; }
  phase() {
    if (this.done) return 'arrived';
    if (this.stage === 'gate') return 'boarding';
    if (this.stage === 'departing') return this.holding ? 'holding' : this.along < this.runway ? 'taxiing' : this.speed < ROTATE_MPS ? 'takeoff' : 'climbing';
    if (this.stage === 'arriving') return this.along < this.touchdown ? 'descending' : this.along < this.taxiIn ? 'landing' : 'taxiing';
    const { climb } = this.current();
    return climb > 2.5 ? 'climbing' : climb < -2.5 ? 'descending' : 'cruising';
  }
  message() {
    const to = this.landing?.airport ?? this.to.iata ?? this.to.icao, trouble = this.failures >= 3 ? ' adsb.lol isn\'t answering, so Wraith keeps trying.' : '';
    if (this.stage === 'gate') return `${this.seen ? `Watching ${this.label}. You leave the gate once it has taken off from ${this.from.iata ?? this.from.icao}.` : `Waiting for ${this.label} to show up. Planes are often heard only once they are moving.`}${trouble}`;
    if (this.diverted) return `${this.label} landed at ${to} instead, so you are going there too.`;
    if (this.stage === 'arriving') return `${this.label} has landed at ${to}. You are on the way to a gate.`;
    if (this.stage === 'departing') return `${this.label} has taken off. You are heading for its runway to follow it.${trouble}`;
    if (this.clock > this.samples.at(-1).at) return `No receiver hears ${this.label} right now, so Wraith carries on toward ${to}.${trouble}`;
    return `Following ${this.label}, about ${Math.max(1, Math.round((this.now() - this.clock) / 60000))} min behind.${trouble}`;
  }
  // The route to draw and save: what the plane has flown, then the way that is left.
  redraw() {
    const coordinates = [], marks = {};
    const add = (points, mark = {}) => points.forEach((point, i) => {
      const last = coordinates.at(-1);
      if (!last || last[0] !== point[0] || last[1] !== point[1]) coordinates.push(point);
      for (const [name, index] of Object.entries(mark)) if (index === i) marks[name] = coordinates.length - 1;
    });
    add(this.departure ?? this.takeoff.coordinates, { takeoff: this.takeoff.runwayIndex });
    const track = this.arrival ? this.samples.filter(sample => sample.at <= this.clock) : this.samples;
    add(track.slice(this.departure ? 1 : 0).map(place));
    const landing = this.landing ?? (this.expected ??= this.to.ground('arrival', { heading: bearing([this.from.lon, this.from.lat], [this.to.lon, this.to.lat]), gate: this.plannedGate('arrival'), near: this.route.waypoints[1], random: this.random }) ?? bareLanding(this.to));
    const last = this.samples.at(-1);
    add(this.arrival ? this.arrival.slice(0, this.arrival.length - landing.coordinates.length + 1) : airPath(coordinates.at(-1), landing.coordinates[0], last.track ?? this.takeoff.heading, landing.heading));
    marks.threshold = coordinates.length - 1;
    add(landing.coordinates, { exit: landing.runwayIndex });
    const label = ({ airport, terminal = null, gate = null, runway = null }) => ({ airport, terminal, gate, runway });
    this.flown = normalizeRoute({
      ...this.route, coordinates,
      profile: { spans: [], legs: [0, coordinates.length - 1], flights: [{
        departure: this.takeoff.runwayIndex == null ? null : { ...label(this.takeoff), runwayStart: marks.takeoff },
        arrival: landing.runwayIndex == null ? null : { ...label(landing), runwayStart: marks.threshold, runwayExit: marks.exit },
      }] },
    });
    this.flownPath = null;
    this.version += 1;
  }
}

// Where a plane lands at an airport without a usable map: its centre.
const bareLanding = airport => ({ airport: airport.iata ?? airport.icao, coordinates: [[airport.lon, airport.lat]], heading: null });

// Metres east and north from a to b, the reverse of offsetPoint.
const gap = (a, b) => {
  const radians = Math.PI / 180, longitude = ((b.longitude - a.longitude + 540) % 360) - 180;
  return [longitude * Math.cos(a.latitude * radians), b.latitude - a.latitude].map(degrees => degrees * METERS_PER_DEGREE);
};
// The fastest speed that still slows to `end` within `meters`.
const brake = (meters, end, decel) => Math.sqrt(end ** 2 + 2 * decel * Math.max(0, meters));
