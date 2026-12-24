import { randomUUID } from 'node:crypto';
import { place, text } from './validation.mjs';
import { measurePath, pointAlong, distanceBetween, bearing, offsetPoint, MPS_PER_MPH } from './geo.mjs';
import { MODES, CONSTANT_SPEED_MPH, MIN_FLIGHT_METERS, estimateSeconds } from './motion.mjs';
import { MAX_ROUTE_STOPS, MAX_STAY_MINUTES, MAX_TRIP_STOPS, estimateRoute, isTrip, singleFlight, stayMinutes, stopMode } from './trips.mjs';
import { USER_AGENT } from './version.mjs';

export { distanceBetween, measurePath, pointAlong } from './geo.mjs';
export { USER_AGENT };
export const ROUTE_SPEED_MPS = CONSTANT_SPEED_MPH * MPS_PER_MPH;

const VALHALLA_URL = 'https://valhalla1.openstreetmap.de';
const VALHALLA_COSTING = { drive: 'auto', bike: 'bicycle', walk: 'pedestrian' };
const OSRM_URLS = { drive: 'https://router.project-osrm.org', bike: 'https://routing.openstreetmap.de/routed-bike', walk: 'https://routing.openstreetmap.de/routed-foot' };
const FLIGHT_POINT_SPACING_METERS = 5000;
// In the air near an airport: straight out after takeoff, a turn on course, and a straight final approach.
const CLIMB_OUT_STRAIGHT_METERS = 3000, FINAL_STRAIGHT_METERS = 15000, TURN_RADIUS_METERS = 5000, TURN_STEP_DEGREES = 5;
const TRACE_CHUNK_POINTS = 4000, TRACE_CHUNK_METERS = 150000, TRACE_MAX_CHUNKS = 8;
const MAX_BODY = 8_000_000, MAX_DENSITY = 15;
const REQUEST_GAP_MS = 1050; // The public servers allow one request per second.
// Gaps between legs, such as from the road into a building, are walked in a straight line.
const MIN_LINK_METERS = 1, MAX_LINK_METERS = 1000, STRAIGHT_WALK_METERS = 60;
const PARKING_RADIUS_METERS = 300;
// A street this close to the stop beats a car park this much farther away, as it does at a house.
const STREET_METERS = 40, STREET_WINS_METERS = 100;
const PARKING_ROADS = new Set(['tertiary', 'unclassified', 'residential']);
const CURB_ROADS = new Set(['primary', 'secondary', 'tertiary', 'unclassified', 'residential', 'service_other']);

export function decodePolyline(encoded, precision = 6) {
  const factor = 10 ** precision, coordinates = [];
  let index = 0, lat = 0, lon = 0;
  const next = () => {
    let result = 0, shift = 0, byte;
    do {
      if (index >= encoded.length) throw new Error('Malformed route shape.');
      byte = encoded.charCodeAt(index++) - 63; result |= (byte & 0x1f) << shift; shift += 5;
    } while (byte >= 0x20);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (index < encoded.length) { lat += next(); lon += next(); coordinates.push([lon / factor, lat / factor]); }
  return coordinates;
}

export function encodePolyline(coordinates, precision = 6) {
  const factor = 10 ** precision;
  let output = '', lastLat = 0, lastLon = 0;
  const put = value => {
    let v = value < 0 ? ~(value << 1) : value << 1;
    while (v >= 0x20) { output += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>>= 5; }
    output += String.fromCharCode(v + 63);
  };
  for (const [lon, lat] of coordinates) {
    const la = Math.round(lat * factor), lo = Math.round(lon * factor);
    put(la - lastLat); put(lo - lastLon); lastLat = la; lastLon = lo;
  }
  return output;
}

const round6 = value => Math.round(value * 1e6) / 1e6;
function joinShapes(shapes) {
  const merged = [];
  for (const shape of shapes) for (const [i, point] of shape.entries()) {
    if (i === 0 && merged.length) { const last = merged.at(-1); if (last[0] === point[0] && last[1] === point[1]) continue; }
    merged.push(point);
  }
  return merged.map(([lon, lat]) => [round6(lon), round6(lat)]);
}

// Merge per-segment values into [start, end, kph, kind] spans of equal speed.
export function spansFromSegments(segments) {
  const spans = [];
  segments.forEach(([kph, kind], i) => {
    const last = spans.at(-1);
    if (last && last[1] === i && last[2] === kph && last[3] === kind) last[1] = i + 1;
    else spans.push([i, i + 1, kph, kind]);
  });
  return spans.filter(span => span[2] != null);
}

// Gates and runways of each flight, with the path indices where its runway parts start and end.
function normalizeFlights(flights, legs) {
  const end = value => ({ airport: text(value.airport, '', 8) || null, terminal: text(value.terminal, '', 120) || null, gate: text(value.gate, '', 20) || null, runway: text(value.runway, '', 20) || null });
  if (!Array.isArray(flights) || flights.length !== legs?.length - 1) throw new Error('Invalid flight data.');
  return flights.map((flight, i) => {
    const departure = flight?.departure ?? null, arrival = flight?.arrival ?? null;
    const marks = [legs[i], ...(departure ? [departure.runwayStart] : []), ...(arrival ? [arrival.runwayStart, arrival.runwayExit] : []), legs[i + 1]];
    if (!marks.every((index, j) => Number.isInteger(index) && (j === 0 || index > marks[j - 1]))) throw new Error('Invalid flight data.');
    return {
      departure: departure && { ...end(departure), runwayStart: departure.runwayStart },
      arrival: arrival && { ...end(arrival), runwayStart: arrival.runwayStart, runwayExit: arrival.runwayExit },
    };
  });
}

// Validate a route from disk or a file before it can drive a phone.
export function normalizeRoute(input) {
  if (!input || typeof input !== 'object') throw new Error('Invalid route.');
  if (input.kind === 'trip') return normalizeTrip(input);
  const mode = MODES[input.mode] ? input.mode : 'drive';
  const coordinates = Array.isArray(input.coordinates) ? input.coordinates.map(p => Array.isArray(p) ? p.map(value => typeof value === 'number' ? round6(value) : value) : p) : null;
  const path = measurePath(coordinates);
  const last = coordinates.length - 1;
  if (!Array.isArray(input.waypoints) || input.waypoints.length < 2 || input.waypoints.length > MAX_ROUTE_STOPS) throw new Error('Invalid route stops.');
  const waypoints = input.waypoints.map(p => place(p));
  const profile = { spans: [] };
  const spans = Array.isArray(input.profile?.spans) ? input.profile.spans : [];
  if (spans.length > coordinates.length) throw new Error('Invalid route speed data.');
  for (const span of spans) {
    const [start, end, kph, kind] = Array.isArray(span) ? span : [];
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > last ||
      !(kph === null || (typeof kph === 'number' && kph > 0 && kph < 400)) || ![0, 1, 2].includes(kind)) throw new Error('Invalid route speed data.');
    profile.spans.push([start, end, kph, kind]);
  }
  if (input.profile?.signals != null) {
    const signals = input.profile.signals;
    if (!Array.isArray(signals) || signals.length > 50000 || !signals.every(i => Number.isInteger(i) && i >= 0 && i <= last)) throw new Error('Invalid traffic signal data.');
    profile.signals = signals.slice();
  }
  // How built up each stretch is, for rush hour.
  if (input.profile?.density != null) {
    const density = input.profile.density;
    if (!Array.isArray(density) || !density.every((span, i) => Array.isArray(span) && span.slice(0, 3).every(Number.isInteger) && span[0] >= (i ? density[i - 1][1] : 0) && span[1] > span[0] && span[1] <= last && span[2] >= 0 && span[2] <= MAX_DENSITY)) throw new Error('Invalid road density data.');
    profile.density = density.map(span => span.slice(0, 3));
  }
  // A flight keeps the path index of each stop, so playback knows where every flight lands.
  if (input.profile?.legs != null) {
    const legs = input.profile.legs;
    if (!Array.isArray(legs) || legs.length !== input.waypoints.length || legs[0] !== 0 || legs.at(-1) !== last ||
      !legs.every((index, i) => Number.isInteger(index) && (i === 0 || index > legs[i - 1]))) throw new Error('Invalid flight data.');
    profile.legs = legs.slice();
  }
  if (input.profile?.flights != null) profile.flights = normalizeFlights(input.profile.flights, profile.legs);
  const provider = ['valhalla', 'osrm', 'gpx', 'flight', 'link'].includes(input.provider) ? input.provider : 'gpx';
  if (provider === 'flight' && (mode !== 'fly' || !profile.legs)) throw new Error('Invalid flight data.');
  return {
    id: typeof input.id === 'string' && input.id.length <= 64 ? input.id : randomUUID(),
    ...(input.name ? { name: text(input.name, 'Route', 120) } : {}),
    mode, provider, waypoints, coordinates, profile,
    distanceMeters: path.distanceMeters,
    durationSeconds: estimateSeconds(path, profile, { mode, realistic: true, topSpeedMph: MODES[mode].defaultMph }),
  };
}

function normalizeStops(input, fallback) {
  if (!Array.isArray(input) || input.length < 2 || input.length > MAX_TRIP_STOPS) throw new Error(`Add between 2 and ${MAX_TRIP_STOPS} trip stops.`);
  return input.map((stop, i) => {
    const mode = i ? stopMode(stop, fallback) : null, stay = stop.stayMinutes ?? 0;
    if (i && !MODES[mode]) throw new Error('Choose how to travel to each stop.');
    if (!Number.isInteger(stay) || stay < 0 || stay > MAX_STAY_MINUTES) throw new Error('Stay at a stop for up to 24 hours, in whole minutes.');
    return { ...place(stop), ...(mode ? { mode } : {}), ...(stay && i && i < input.length - 1 ? { stayMinutes: stay } : {}), ...(stop.parking ? { parking: true } : {}) };
  });
}

// A trip is a route made of legs. Its own path, distance and time always come from the legs.
function buildTrip({ id, name, stops, legs }) {
  const trip = {
    id: typeof id === 'string' && id.length <= 64 ? id : randomUUID(),
    ...(name ? { name: text(name, 'Trip', 120) } : {}),
    kind: 'trip', mode: 'trip', provider: 'trip', stops, legs,
    waypoints: stops.map(stop => place(stop)),
    coordinates: joinShapes(legs.map(leg => leg.coordinates)),
    profile: { spans: [] },
    distanceMeters: legs.reduce((sum, leg) => sum + leg.distanceMeters, 0),
  };
  measurePath(trip.coordinates);
  return { ...trip, durationSeconds: estimateRoute(trip, { realistic: true }).seconds };
}
// The trip with its flight as a real plane flew it. A plane that landed elsewhere ends the trip there.
export function replaceFlight(trip, { id, name, ...flown }, landedAt = null) {
  const index = trip.legs.indexOf(singleFlight(trip)), { from, to, stay } = trip.legs[index];
  const legs = trip.legs.with(index, { ...flown, from, to, ...(stay == null || landedAt ? {} : { stay }) });
  if (!landedAt) return buildTrip({ ...trip, legs });
  const [longitude, latitude] = flown.coordinates.at(-1);
  const stops = [...trip.stops.slice(0, to), { longitude, latitude, label: text(landedAt), mode: 'fly' }];
  return buildTrip({ ...trip, stops, legs: legs.slice(0, index + 1) });
}
function normalizeTrip(input) {
  const stops = normalizeStops(input.stops);
  if (!Array.isArray(input.legs) || !input.legs.length || input.legs.length > 4 * MAX_TRIP_STOPS) throw new Error('Invalid trip.');
  const stays = [];
  const legs = input.legs.map((item, i) => {
    if (!item || item.kind === 'trip' || !MODES[item.mode]) throw new Error('Invalid trip.');
    const { from, to, stay } = item, before = input.legs[i - 1];
    if (![from, to].every(index => Number.isInteger(index) && index >= 0 && index < stops.length) || from > to || (before && from !== before.to)) throw new Error('Invalid trip.');
    if (stay != null) stays.push(stay);
    return { ...normalizeRoute(item), from, to, ...(stay == null ? {} : { stay }) };
  });
  // A gap between legs would make the phone jump.
  if (legs.some((leg, i) => i && distanceBetween(legs[i - 1].coordinates.at(-1), leg.coordinates[0]) > MIN_LINK_METERS + 0.5)) throw new Error('Invalid trip.');
  const expected = stops.flatMap((_, i) => stayMinutes(stops, i) ? [i] : []);
  if (legs[0].from !== 0 || legs.at(-1).to !== stops.length - 1 || stays.join() !== expected.join()) throw new Error('Invalid trip.');
  return buildTrip({ ...input, stops, legs });
}

// Neighbouring stops reached the same way share a leg, so the trip passes through without stopping.
function groupStops(stops) {
  const groups = [];
  for (let i = 1; i < stops.length; i++) {
    const last = groups.at(-1);
    if (last && last.mode === stops[i].mode && !stayMinutes(stops, i - 1) && last.to - last.from + 1 < MAX_ROUTE_STOPS) last.to = i;
    else groups.push({ mode: stops[i].mode, from: i - 1, to: i });
  }
  return groups;
}
function linkRoute(from, to) {
  const named = ([longitude, latitude]) => ({ longitude, latitude });
  // An empty signal list means no lights, so the motion doesn't assume any.
  return normalizeRoute({ mode: 'walk', provider: 'link', waypoints: [named(from), named(to)], coordinates: [from, to], profile: { spans: [], signals: [] } });
}

const lonLat = ({ longitude, latitude }) => [round6(longitude), round6(latitude)];
const ahead = ([longitude, latitude], heading, meters) => lonLat(offsetPoint({ latitude, longitude }, Math.sin(heading * Math.PI / 180) * meters, Math.cos(heading * Math.PI / 180) * meters));
// Points of a steady turn from `start` until the plane points at `target`.
function turnToward(start, heading, target, radius) {
  const off = at => ((bearing(at, target) - heading) % 360 + 540) % 360 - 180;
  const points = [start], side = Math.sign(off(start)) || 1, chord = 2 * radius * Math.sin(TURN_STEP_DEGREES * Math.PI / 360);
  for (let turned = 0; turned < 270 && off(points.at(-1)) * side > TURN_STEP_DEGREES; turned += TURN_STEP_DEGREES) {
    points.push(ahead(points.at(-1), heading + side * TURN_STEP_DEGREES / 2, chord));
    heading += side * TURN_STEP_DEGREES;
  }
  return points;
}

// The path in the air: on along the takeoff runway, a turn on course, the great circle, and a turn
// onto a straight approach. An end without an airport map has no runway to line up with.
export function airPath(from, to, takeoff, landing) {
  const meters = distanceBetween(from, to), radius = Math.min(TURN_RADIUS_METERS, meters * 0.06);
  const out = takeoff == null ? from : ahead(from, takeoff, Math.min(CLIMB_OUT_STRAIGHT_METERS, meters * 0.05));
  const final = landing == null ? to : ahead(to, landing + 180, Math.min(FINAL_STRAIGHT_METERS, meters * 0.25));
  let leaving = [out], joining = [final];
  // Each turn aims at where the other one ends, so a second pass settles both.
  for (let pass = 0; pass < 3; pass++) {
    if (takeoff != null) leaving = turnToward(out, takeoff, joining.at(-1), radius);
    if (landing != null) joining = turnToward(final, landing + 180, leaving.at(-1), radius);
  }
  const start = leaving.at(-1), end = joining.at(-1), cruise = [];
  const leg = measurePath([start, end]), pieces = Math.ceil(leg.distanceMeters / FLIGHT_POINT_SPACING_METERS);
  for (let j = 1; j < pieces; j++) cruise.push(lonLat(pointAlong(leg, leg.distanceMeters * j / pieces)));
  return [from, ...leaving, ...cruise, ...joining.reverse(), to];
}

// Flights need no routing service: each leg is the great-circle path between two stops, split into
// short segments so the map draws the curve. `maps` holds the bundled airport map for each stop, or
// null. With one, the plane leaves a gate, taxis to a runway and lands the same way. Nothing is sent online.
export function flightPath(waypoints, { maps = [], random = Math.random } = {}) {
  const coordinates = [], legs = [0], flights = [];
  const add = point => { const last = coordinates.at(-1); if (!last || last[0] !== point[0] || last[1] !== point[1]) coordinates.push(point); return coordinates.length - 1; };
  let parked = null; // The gate a connecting flight leaves from is the one the last flight reached.
  for (let i = 1; i < waypoints.length; i++) {
    const [fromMap, toMap] = [maps[i - 1], maps[i]];
    const pins = [waypoints[i - 1], waypoints[i]].map(lonLat);
    const [from, to] = [fromMap, toMap].map((map, j) => map ? [map.lon, map.lat] : pins[j]);
    if (Math.min(distanceBetween(...pins), distanceBetween(from, to)) < MIN_FLIGHT_METERS) throw new Error(`Flight stops must be at least ${MIN_FLIGHT_METERS / 1000} km apart. Move stop ${i + 1} farther from stop ${i}.`);
    const takeoff = fromMap?.ground('departure', { heading: bearing(from, to), near: waypoints[i - 1], gate: parked, random }) ?? null;
    const landing = toMap?.ground('arrival', { heading: (bearing(to, from) + 180) % 360, near: waypoints[i], random }) ?? null;
    parked = landing?.gate ?? null;
    let departure = null, arrival = null;
    if (takeoff) {
      const { coordinates: ground, runwayIndex, heading, ...labels } = takeoff;
      ground.forEach((point, j) => { const index = add(point); if (j === runwayIndex) departure = { ...labels, runwayStart: index }; });
    } else if (i === 1) add(pins[0]);
    airPath(coordinates.at(-1), landing ? landing.coordinates[0] : pins[1], takeoff?.heading, landing?.heading).forEach(add);
    if (landing) {
      const { coordinates: ground, runwayIndex, heading, ...labels } = landing;
      const runwayStart = coordinates.length - 1;
      ground.forEach((point, j) => { const index = add(point); if (j === runwayIndex) arrival = { ...labels, runwayStart, runwayExit: index }; });
    }
    legs.push(coordinates.length - 1);
    flights.push({ departure, arrival });
  }
  return { provider: 'flight', coordinates, profile: { spans: [], legs, flights } };
}

export class Router {
  constructor({ fetcher = fetch, now = Date.now, wait = ms => new Promise(resolve => setTimeout(resolve, ms)), valhallaUrl = VALHALLA_URL, airports = null, congestion = null, random = Math.random } = {}) {
    // Finds roads that tend to be congested, with the user's own Geoapify key. Optional.
    this.congestion = congestion;
    this.airports = airports; this.random = random;
    this.curbs = new Map();
    this.legsBefore = []; // The last trip's legs, so changing one stop doesn't plan the others again.
    this.fetcher = fetcher; this.now = now; this.wait = wait; this.valhallaUrl = valhallaUrl; this.lastRequest = -Infinity;
  }
  async request(url, body) {
    const response = await this.fetcher(url, {
      method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(20000),
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const raw = await response.text();
    if (raw.length > MAX_BODY) throw new Error('Route is too large. Choose a shorter path.');
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error(response.ok ? 'The routing service returned an unreadable response.' : `Routing service returned HTTP ${response.status}.`); }
    if (!response.ok) {
      const error = new Error(data?.error || data?.message || `Routing service returned HTTP ${response.status}.`);
      error.noRoute = response.status === 400;
      throw error;
    }
    return data;
  }
  async plan(input, { mode = 'drive' } = {}) {
    if (!MODES[mode]) throw new Error('Choose drive, bike, walk or fly.');
    if (!Array.isArray(input) || input.length < 2 || input.length > MAX_TRIP_STOPS) throw new Error(`Add between 2 and ${MAX_TRIP_STOPS} route stops.`);
    if (isTrip(input, mode)) return this.planTrip(normalizeStops(input, mode));
    return this.withCongestion(await this.planLeg(input.map(p => place(p)), mode));
  }
  async planLeg(waypoints, mode) {
    if (mode === 'fly') {
      const maps = [];
      for (const stop of this.airports ? waypoints : []) {
        const airport = await this.airports.near(stop);
        maps.push(airport && await this.airports.read(airport.icao));
      }
      return normalizeRoute({ id: randomUUID(), mode, waypoints, ...flightPath(waypoints, { maps, random: this.random }) });
    }
    // A computer clock set back must not block planning until it catches up.
    const sinceLast = this.now() - this.lastRequest;
    if (sinceLast >= 0 && sinceLast < 1000) throw new Error('Wait a second before planning another route.');
    this.lastRequest = this.now();
    let planned, primaryError;
    try { planned = await this.valhalla(waypoints, mode); }
    catch (error) {
      primaryError = error;
      try { planned = await this.osrm(waypoints, mode); }
      catch (fallbackError) {
        if (primaryError.noRoute || fallbackError.noRoute) throw new Error(`No ${mode === 'drive' ? 'drivable' : mode === 'bike' ? 'cycling' : 'walking'} route found. Move the pins closer to connected roads or paths and try again.`);
        throw new Error(`Could not plan the route. Check your internet connection and try again. ${primaryError.message}`);
      }
    }
    return normalizeRoute({ id: randomUUID(), mode, waypoints, ...planned });
  }
  // Kept only with this plan: normalizeRoute drops it, so Geoapify results are never saved.
  async withCongestion(route) {
    const heavy = route.mode === 'drive' && this.congestion ? await this.congestion(route.waypoints, route.coordinates).catch(() => null) : null;
    return heavy ? { ...route, profile: { ...route.profile, heavy } } : route;
  }
  async planTrip(stops) {
    const groups = groupStops(stops), planned = [];
    let asked = false;
    const takeTurn = async () => {
      if (asked || this.now() - this.lastRequest < REQUEST_GAP_MS) await this.wait(REQUEST_GAP_MS);
      asked = true;
    };
    const planLeg = async (group, waypoints) => {
      const key = JSON.stringify([group.mode, waypoints.map(({ latitude, longitude }) => [latitude, longitude])]);
      const known = this.legsBefore.find(item => item.key === key);
      if (known) { planned.push(known); return this.withCongestion(known.route); }
      const [a, b] = waypoints.map(lonLat);
      let route;
      if (group.mode === 'walk' && waypoints.length === 2 && distanceBetween(a, b) <= STRAIGHT_WALK_METERS) route = linkRoute(a, b);
      else {
        if (group.mode !== 'fly') { await takeTurn(); this.lastRequest = -Infinity; }
        try { route = await this.planLeg(waypoints.map(point => place(point)), group.mode); }
        catch (error) { throw new Error(`Stop ${group.from + 1} to stop ${group.to + 1}: ${error.message.replace(/\bstop (\d+)/g, (_, number) => `stop ${Number(number) + group.from}`)}`); }
      }
      planned.push({ key, route });
      return this.withCongestion(route);
    };
    // Flights go first, because the drives and walks beside them have to reach their gates.
    for (const group of groups) if (group.mode === 'fly') group.route = await planLeg(group, stops.slice(group.from, group.to + 1));
    const reachable = (point, stop) => distanceBetween(point, lonLat(stop)) <= MAX_LINK_METERS;
    for (const [i, group] of groups.entries()) {
      if (group.route) continue;
      const waypoints = stops.slice(group.from, group.to + 1);
      const gates = [[groups[i - 1]?.mode === 'fly' && groups[i - 1].route.coordinates.at(-1), 0], [groups[i + 1]?.mode === 'fly' && groups[i + 1].route.coordinates[0], waypoints.length - 1]];
      for (const [gate, at] of gates) {
        if (!gate || !this.airports) continue;
        const key = gate.join();
        if (!this.curbs.has(key)) {
          await takeTurn();
          // Only an answer is kept, so a service that was down is asked again for the next plan.
          await this.curb(gate).then(curb => this.curbs.set(key, curb), () => {});
        }
        const curb = this.curbs.get(key) ?? (reachable(gate, waypoints[at]) ? null : { longitude: gate[0], latitude: gate[1] });
        if (curb) waypoints[at] = { ...waypoints[at], ...curb };
      }
      group.route = await planLeg(group, waypoints);
    }
    this.legsBefore = planned;
    const legs = [];
    for (let i = 0; i <= groups.length; i++) {
      const before = groups[i - 1], after = groups[i], stop = before ? before.to : 0;
      if (before) { const { id, ...route } = before.route; legs.push({ ...route, from: before.from, to: before.to }); }
      const arrival = before?.route.coordinates.at(-1), departure = after?.route.coordinates[0];
      // Trips start, end and stay at the pin itself, not on the road beside it.
      const pin = (!before || !after || stayMinutes(stops, stop)) && [before, after].some(group => group && group.mode !== 'fly') &&
        [arrival, departure].every(point => !point || reachable(point, stops[stop])) ? lonLat(stops[stop]) : null;
      let at = arrival ?? pin;
      const walkTo = point => {
        if (!point || !at || distanceBetween(at, point) < MIN_LINK_METERS) return;
        const { id, ...route } = linkRoute(at, point);
        legs.push({ ...route, from: stop, to: stop }); at = point;
      };
      walkTo(pin);
      if (before && stayMinutes(stops, stop)) legs.at(-1).stay = stop;
      walkTo(departure);
    }
    return buildTrip({ id: randomUUID(), stops, legs });
  }
  // Roads near a point, nearest first, without lanes cut off from the network, which no drive could reach.
  async roadsNear([longitude, latitude], radius) {
    const data = await this.request(`${this.valhallaUrl}/locate`, { locations: [{ lat: latitude, lon: longitude, radius }], costing: 'auto', verbose: true });
    return (Array.isArray(data?.[0]?.edges) ? data[0].edges : []).flatMap(({ correlated_lat: lat, correlated_lon: lon, outbound_reach: out, inbound_reach: back, edge }) => {
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || !(out > 0 && back > 0)) return [];
      return [{ latitude: round6(lat), longitude: round6(lon), meters: distanceBetween([longitude, latitude], [lon, lat]), ...edge?.classification, open: !edge?.destination_only, structure: Boolean(edge?.tunnel || edge?.bridge) }];
    }).filter(road => road.meters <= radius).sort((a, b) => a.meters - b.meters);
  }
  // The public road closest to a gate, where a car would stop. Roads beside the planes are marked
  // private, and a drive to the gate itself would circle the airfield to reach them.
  async curb(gate) {
    const road = (await this.roadsNear(gate, MAX_LINK_METERS)).find(item => item.open && ['road', 'service_road', 'parking_aisle'].includes(item.use) && CURB_ROADS.has(item.classification));
    return road ? { latitude: road.latitude, longitude: road.longitude } : null;
  }
  // Somewhere to leave a car near a stop: a car park, or the street outside. Valhalla knows both,
  // because the lanes inside a car park are roads too.
  async parking(input) {
    const point = place(input);
    if (this.now() - this.lastRequest < REQUEST_GAP_MS) await this.wait(REQUEST_GAP_MS);
    this.lastRequest = this.now();
    let roads;
    try { roads = await this.roadsNear(lonLat(point), PARKING_RADIUS_METERS); }
    catch (error) { throw new Error(`Could not look for parking. Check your internet connection and try again. ${error.message}`); }
    const lot = roads.find(road => road.use === 'parking_aisle');
    const street = roads.find(road => ['road', 'living_street'].includes(road.use) && PARKING_ROADS.has(road.classification) && !road.structure);
    const best = lot && !(street?.meters <= STREET_METERS && lot.meters > STREET_WINS_METERS) ? lot : street;
    if (!best) throw new Error(`No parking or side street found within ${PARKING_RADIUS_METERS} m of ${point.label}. Add a stop where the car is parked instead.`);
    return { latitude: best.latitude, longitude: best.longitude, label: text(`${best === lot ? 'Parking' : 'Street parking'} near ${point.label}`), parking: true };
  }
  async valhalla(waypoints, mode) {
    const costing = VALHALLA_COSTING[mode];
    const data = await this.request(`${this.valhallaUrl}/route`, {
      locations: waypoints.map(p => ({ lat: p.latitude, lon: p.longitude, type: 'break', search_cutoff: 1000 })),
      costing, directions_type: 'none', units: 'kilometers',
    });
    const legs = data?.trip?.legs;
    if (data?.trip?.status !== 0 || !Array.isArray(legs) || !legs.length || legs.some(leg => typeof leg.shape !== 'string')) {
      const error = new Error('No route found.'); error.noRoute = true; throw error;
    }
    const coordinates = joinShapes(legs.map(leg => decodePolyline(leg.shape)));
    measurePath(coordinates);
    let profile;
    try { profile = await this.valhallaProfile(coordinates, costing); }
    catch {
      // The road attributes are an enhancement. Keep the route and use the
      // service's average leg speed as an estimated limit.
      const summary = data.trip.summary;
      const kph = summary?.time > 0 && mode === 'drive' ? Math.round(summary.length / summary.time * 3600 * 1.1) : null;
      profile = { spans: kph ? [[0, coordinates.length - 1, kph, 0]] : [] };
      return { provider: 'valhalla', coordinates, profile };
    }
    return { provider: 'valhalla', coordinates: profile.coordinates, profile: { spans: profile.spans, signals: profile.signals, ...(mode === 'drive' && profile.density.length ? { density: profile.density } : {}) } };
  }
  async valhallaProfile(coordinates, costing) {
    const chunks = [];
    let start = 0;
    while (start < coordinates.length - 1) {
      let end = start + 1, length = 0;
      while (end < coordinates.length - 1 && end - start < TRACE_CHUNK_POINTS) {
        length += distanceBetween(coordinates[end - 1], coordinates[end]);
        if (length > TRACE_CHUNK_METERS) break;
        end++;
      }
      chunks.push(coordinates.slice(start, end + 1)); start = end;
    }
    if (chunks.length > TRACE_MAX_CHUNKS) throw new Error('Route too long for road attributes.');
    const shape = [], segments = [], signals = [], densities = [];
    for (const chunk of chunks) {
      await this.wait(REQUEST_GAP_MS);
      const data = await this.request(`${this.valhallaUrl}/trace_attributes`, {
        encoded_polyline: encodePolyline(chunk), shape_match: 'edge_walk', costing,
        filters: { attributes: ['shape', 'edge.speed_limit', 'edge.speed', 'edge.begin_shape_index', 'edge.end_shape_index', 'edge.traffic_signal', 'node.traffic_signal', 'edge.density'], action: 'include' },
      });
      const matched = typeof data?.shape === 'string' ? decodePolyline(data.shape) : chunk;
      if (!Array.isArray(data?.edges) || matched.length < 2) throw new Error('Road attributes unavailable.');
      const offset = shape.length ? shape.length - 1 : 0;
      shape.push(...(shape.length ? matched.slice(1) : matched));
      for (let i = segments.length; i < shape.length - 1; i++) segments[i] = [null, 0];
      for (const edge of data.edges) {
        const begin = edge.begin_shape_index, end = edge.end_shape_index;
        if (!Number.isInteger(begin) || !Number.isInteger(end) || begin < 0 || end <= begin || end >= matched.length) continue;
        const posted = edge.speed_limit > 0 && edge.speed_limit < 200;
        const kph = posted ? edge.speed_limit : edge.speed > 0 ? edge.speed : null;
        const density = Number.isInteger(edge.density) && edge.density >= 0 && edge.density <= MAX_DENSITY ? edge.density : null;
        for (let i = begin; i < end; i++) { segments[offset + i] = [kph, posted ? 1 : 0]; densities[offset + i] = density; }
        if (edge.traffic_signal || edge.end_node?.traffic_signal) signals.push(offset + end);
      }
    }
    measurePath(shape);
    return { coordinates: shape.map(([lon, lat]) => [round6(lon), round6(lat)]), spans: spansFromSegments(segments), signals: [...new Set(signals)], density: spansFromSegments(Array.from({ length: shape.length - 1 }, (_, i) => [densities[i] ?? null])).map(span => span.slice(0, 3)) };
  }
  async osrm(waypoints, mode) {
    const coordinates = waypoints.map(p => `${p.longitude},${p.latitude}`).join(';');
    const url = `${OSRM_URLS[mode]}/route/v1/driving/${coordinates}?overview=full&geometries=geojson&steps=false&alternatives=false&annotations=speed&radiuses=${waypoints.map(() => 1000).join(';')}`;
    const data = await this.request(url);
    if (data.code !== 'Ok' || data.routes?.[0]?.geometry?.type !== 'LineString') { const error = new Error('No route found.'); error.noRoute = true; throw error; }
    const route = data.routes[0];
    const geometry = route.geometry.coordinates.map(([lon, lat]) => [round6(lon), round6(lat)]);
    measurePath(geometry);
    const speeds = (route.legs || []).flatMap(leg => Array.isArray(leg.annotation?.speed) ? leg.annotation.speed : []);
    // OSRM's car profile drives at about 80% of the limit; recover a likely posted limit for drivers.
    const segments = speeds.length === geometry.length - 1 && mode === 'drive'
      ? speeds.map(mps => mps > 1 ? [Math.round(Math.round(mps / 0.8 / MPS_PER_MPH / 5) * 5 * 1.609344), 0] : [null, 0])
      : [];
    return { provider: 'osrm', coordinates: geometry, profile: { spans: spansFromSegments(segments) } };
  }
}
