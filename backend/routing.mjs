import { randomUUID } from 'node:crypto';
import { place, text } from './validation.mjs';
import { measurePath, pointAlong, distanceBetween, bearing, offsetPoint, MPS_PER_MPH } from './geo.mjs';
import { MODES, CONSTANT_SPEED_MPH, MIN_FLIGHT_METERS, estimateSeconds } from './motion.mjs';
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
const MAX_BODY = 8_000_000;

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
  const mode = MODES[input.mode] ? input.mode : 'drive';
  const coordinates = Array.isArray(input.coordinates) ? input.coordinates.map(p => Array.isArray(p) ? [round6(Number(p[0])), round6(Number(p[1]))] : p) : null;
  const path = measurePath(coordinates);
  const last = coordinates.length - 1;
  if (!Array.isArray(input.waypoints) || input.waypoints.length < 2 || input.waypoints.length > 12) throw new Error('Invalid route stops.');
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
  // A flight keeps the path index of each stop, so playback knows where every flight lands.
  if (input.profile?.legs != null) {
    const legs = input.profile.legs;
    if (!Array.isArray(legs) || legs.length !== input.waypoints.length || legs[0] !== 0 || legs.at(-1) !== last ||
      !legs.every((index, i) => Number.isInteger(index) && (i === 0 || index > legs[i - 1]))) throw new Error('Invalid flight data.');
    profile.legs = legs.slice();
  }
  if (input.profile?.flights != null) profile.flights = normalizeFlights(input.profile.flights, profile.legs);
  const provider = ['valhalla', 'osrm', 'gpx', 'flight'].includes(input.provider) ? input.provider : 'gpx';
  if (provider === 'flight' && (mode !== 'fly' || !profile.legs)) throw new Error('Invalid flight data.');
  return {
    id: typeof input.id === 'string' && input.id.length <= 64 ? input.id : randomUUID(),
    ...(input.name ? { name: text(input.name, 'Route', 120) } : {}),
    mode, provider, waypoints, coordinates, profile,
    distanceMeters: path.distanceMeters,
    durationSeconds: estimateSeconds(path, profile, { mode, realistic: true, topSpeedMph: MODES[mode].defaultMph }),
  };
}

const lonLat = ({ longitude, latitude }) => [round6(longitude), round6(latitude)];
const ahead = ([longitude, latitude], heading, meters) => lonLat(offsetPoint({ latitude, longitude }, Math.sin(heading * Math.PI / 180) * meters, Math.cos(heading * Math.PI / 180) * meters));
// Points of a steady turn from `start` until the plane points at `target`.
function turnToward(start, heading, target, radius) {
  const off = at => ((bearing(at, target) - heading + 540) % 360) - 180;
  const points = [start], side = Math.sign(off(start)) || 1, chord = 2 * radius * Math.sin(TURN_STEP_DEGREES * Math.PI / 360);
  for (let turned = 0; turned < 270 && off(points.at(-1)) * side > TURN_STEP_DEGREES; turned += TURN_STEP_DEGREES) {
    points.push(ahead(points.at(-1), heading + side * TURN_STEP_DEGREES / 2, chord));
    heading += side * TURN_STEP_DEGREES;
  }
  return points;
}

// The path in the air: on along the takeoff runway, a turn on course, the great circle, and a turn
// onto a straight approach. An end without an airport map has no runway to line up with.
function airPath(from, to, takeoff, landing) {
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
  constructor({ fetcher = fetch, now = Date.now, wait = ms => new Promise(resolve => setTimeout(resolve, ms)), valhallaUrl = VALHALLA_URL, airports = null, random = Math.random } = {}) {
    this.airports = airports; this.random = random;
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
    if (!Array.isArray(input) || input.length < 2 || input.length > 12) throw new Error('Add between 2 and 12 route stops.');
    const waypoints = input.map(p => place(p));
    if (mode === 'fly') {
      const maps = [];
      for (const stop of this.airports ? waypoints : []) {
        const airport = await this.airports.near(stop);
        maps.push(airport && await this.airports.read(airport.icao));
      }
      return normalizeRoute({ id: randomUUID(), mode, waypoints, ...flightPath(waypoints, { maps, random: this.random }) });
    }
    if (this.now() - this.lastRequest < 1000) throw new Error('Wait a second before planning another route.');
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
    return { provider: 'valhalla', coordinates: profile.coordinates, profile: { spans: profile.spans, signals: profile.signals } };
  }
  async valhallaProfile(coordinates, costing) {
    const chunks = [];
    let start = 0;
    while (start < coordinates.length - 1) {
      let end = start + 1, length = 0;
      while (end < coordinates.length - 1 && end - start < TRACE_CHUNK_POINTS) {
        const [a, b] = [coordinates[end - 1], coordinates[end]];
        length += Math.hypot((b[0] - a[0]) * 111320 * Math.cos(a[1] * Math.PI / 180), (b[1] - a[1]) * 111320);
        if (length > TRACE_CHUNK_METERS) break;
        end++;
      }
      chunks.push(coordinates.slice(start, end + 1)); start = end;
    }
    if (chunks.length > TRACE_MAX_CHUNKS) throw new Error('Route too long for road attributes.');
    const shape = [], segments = [], signals = [];
    for (const chunk of chunks) {
      await this.wait(1050); // Stay within the public server's one request per second.
      const data = await this.request(`${this.valhallaUrl}/trace_attributes`, {
        encoded_polyline: encodePolyline(chunk), shape_match: 'edge_walk', costing,
        filters: { attributes: ['shape', 'edge.speed_limit', 'edge.speed', 'edge.begin_shape_index', 'edge.end_shape_index', 'edge.traffic_signal', 'node.traffic_signal'], action: 'include' },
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
        for (let i = begin; i < end; i++) segments[offset + i] = [kph, posted ? 1 : 0];
        if (edge.traffic_signal || edge.end_node?.traffic_signal) signals.push(offset + end);
      }
    }
    measurePath(shape);
    return { coordinates: shape.map(([lon, lat]) => [round6(lon), round6(lat)]), spans: spansFromSegments(segments), signals: [...new Set(signals)] };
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
