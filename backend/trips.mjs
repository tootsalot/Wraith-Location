// Trips: routes with several legs, each with its own way of travelling, and timed stays between
// them. Pure like motion.mjs, because the renderer uses the same rules and estimates.
import { measurePath, pointAlong } from './geo.mjs';
import { MODES, GpsDrift, createMotion, estimateTrip, seededRandom } from './motion.mjs';

export const MAX_ROUTE_STOPS = 12;
export const MAX_TRIP_STOPS = 24;
export const MAX_STAY_MINUTES = 24 * 60;
// Later legs are timed again once the clock is this far from what was expected, after a pause.
const RETIME_MS = 60_000;

// A stop's `mode` is how you travel to it. Stops without one use the route's own mode.
export const stopMode = (stop, fallback) => MODES[stop?.mode] ? stop.mode : fallback;
// Only stops between the first and the last can be stayed at.
export const stayMinutes = (stops, index) => index > 0 && index < stops.length - 1 ? stops[index].stayMinutes || 0 : 0;
// The one flight in a route or trip, which can follow a real plane, or null with none or several.
export function singleFlight(route) {
  const flights = (route?.legs ?? [route]).filter(leg => leg?.provider === 'flight');
  return flights.length === 1 && flights[0].profile?.flights?.length === 1 ? flights[0] : null;
}
export function tripModes(stops, fallback) { return [...new Set(stops.slice(1).map(stop => stopMode(stop, fallback)))]; }
// One way of travelling without stays is an ordinary route, planned and played as before.
export function isTrip(stops, fallback) {
  return stops.length >= 2 && (stops.length > MAX_ROUTE_STOPS || tripModes(stops, fallback).length > 1 || stops.some((_, i) => stayMinutes(stops, i) > 0));
}

const legOptions = (leg, { realistic, speeds, gateMinutes }, departAt) =>
  ({ mode: leg.mode, realistic, topSpeedMph: speeds?.[leg.mode] ?? MODES[leg.mode].defaultMph, gateMinutes, ...(departAt == null ? {} : { departAt }) });

// Plays the legs of a trip one after another, with the same interface as the motion of one route.
export class TripMotion {
  constructor(trip, options = {}) {
    this.random = options.random || seededRandom(options.seed ?? Math.floor(Math.random() * 2 ** 32));
    this.realistic = Boolean(options.realistic);
    this.clock = options.departAt ?? null;
    let at = this.clock;
    this.legs = trip.legs.map(leg => {
      const motion = createMotion(measurePath(leg.coordinates), leg.profile, { ...legOptions(leg, options, at), random: this.random });
      const staySeconds = leg.stay == null ? 0 : trip.stops[leg.stay].stayMinutes * 60;
      const item = { meters: leg.distanceMeters, motion, mode: leg.mode, link: leg.provider === 'link', fromStop: leg.from, toStop: leg.to, staySeconds };
      if (at != null) at += (motion.remainingSeconds() + staySeconds) * 1000;
      return item;
    });
    this.index = 0; this.dwell = 0; this.drift = null;
    this.measure(); this.retime();
  }
  measure() {
    this.total = 0;
    for (const leg of this.legs) { leg.from = this.total; this.total += leg.motion.totalMeters ?? leg.meters; }
  }
  // Hands one leg to a real plane. Its own motion stays as the estimate until the plane leaves.
  follow(index, flight) {
    const leg = this.legs[index];
    this.followedLeg = leg; leg.own = leg.motion; leg.motion = flight;
    this.retime(); return this;
  }
  unfollow() {
    const leg = this.followedLeg;
    this.followedLeg = null; leg.motion = leg.own;
    this.measure(); this.retime();
  }
  get followed() { return this.followedLeg?.motion ?? null; }
  get following() { return this.followedLeg && this.current === this.followedLeg && !this.staying && !this.done ? this.followed.label : null; }
  secondsUntilFollowed() {
    const index = this.legs.indexOf(this.followedLeg);
    if (index <= this.index) return 0;
    return this.legs.slice(this.index + 1, index).reduce((sum, leg) => sum + this.secondsIn(leg), this.staying ? this.dwell : this.secondsIn(this.current));
  }
  // A leg and its stay. A plane that hasn't left yet doesn't know its own time.
  secondsIn({ motion, own, staySeconds }) { return (motion.remainingSeconds() ?? own.remainingSeconds()) + staySeconds; }
  get current() { return this.legs[Math.min(this.index, this.legs.length - 1)]; }
  get done() { return this.index >= this.legs.length; }
  get staying() { return this.drift != null; }
  get speed() { return this.done || this.staying ? 0 : this.current.motion.speed; }
  get distance() { return this.done ? this.total : this.current.from + this.current.motion.distance; }
  // The time left once the current leg and its stay are over.
  retime() {
    this.legSeconds = this.staying ? this.dwell : this.done ? 0 : this.secondsIn(this.current);
    let seconds = this.legSeconds;
    this.laterSeconds = 0; this.laterWaitSeconds = 0;
    for (const leg of this.legs.slice(this.index + 1)) {
      if (this.clock != null) leg.motion.setClock?.(this.clock + seconds * 1000);
      const legSeconds = this.secondsIn(leg);
      seconds += legSeconds; this.laterSeconds += legSeconds;
      this.laterWaitSeconds += leg.motion.remainingWaitSeconds() + leg.staySeconds;
    }
    this.nextAt = this.clock == null ? null : this.clock + this.legSeconds * 1000;
  }
  setClock(now) {
    this.clock = now;
    if (this.done) return;
    if (!this.staying) this.current.motion.setClock?.(now);
    const nextAt = now + (this.remainingSeconds() - this.laterSeconds) * 1000;
    if (this.nextAt == null || Math.abs(nextAt - this.nextAt) > RETIME_MS) this.retime();
  }
  setOptions({ realistic, speeds, departAt } = {}) {
    if (realistic != null) this.realistic = Boolean(realistic);
    for (const { mode, motion, own } of this.legs) for (const item of own ? [motion, own] : [motion]) item.setOptions({ realistic, topSpeedMph: speeds?.[mode], departAt });
    if (departAt !== undefined) this.clock = departAt;
    this.retime();
  }
  halt() { if (!this.done) this.current.motion.halt(); }
  altitudeMeters() { return this.done || this.staying ? null : this.current.motion.altitudeMeters?.() ?? null; }
  advanceLeg() { this.index++; this.dwell = 0; this.drift = null; this.retime(); }
  step(seconds) {
    const leg = this.current, { motion } = leg;
    if (this.staying) {
      this.dwell = Math.max(0, this.dwell - seconds);
      this.drift.step(seconds);
      const end = pointAlong(motion.path, motion.path.distanceMeters);
      const point = this.realistic ? this.drift.apply(end) : end;
      if (this.dwell <= 0) this.advanceLeg();
      return { ...this.position(leg), speedMps: 0, waiting: true, waitSeconds: this.dwell, limitMps: null, posted: false, staying: true, point };
    }
    const step = motion.step(seconds);
    if (leg === this.followedLeg) {
      // A plane that landed somewhere else ends the trip there: the next leg starts at another airport.
      if (motion.diverted && this.legs.length > this.index + 1) { this.legs.length = this.index + 1; leg.staySeconds = 0; this.retime(); }
      this.measure();
    }
    const distance = leg.from + step.distance;
    if (motion.done) {
      if (leg.staySeconds) { this.dwell = leg.staySeconds; this.drift = new GpsDrift({ sigma: 3, tau: 20, random: this.random }); }
      else this.advanceLeg();
    }
    return { ...step, ...this.position(leg), distance: this.done ? this.total : distance, staying: false };
  }
  position({ mode, link, fromStop, toStop }) { return { distance: this.distance, mode, link, fromStop, toStop }; }
  remainingWaitSeconds() {
    if (this.done) return 0;
    return (this.staying ? this.dwell : this.current.motion.remainingWaitSeconds() + this.current.staySeconds) + this.laterWaitSeconds;
  }
  remainingSeconds() {
    if (this.done) return 0;
    return (this.staying ? this.dwell : this.secondsIn(this.current)) + this.laterSeconds;
  }
}

// Playback for anything the user can plan. A trip takes a `speeds` map; a route takes `topSpeedMph`.
export function createRouteMotion(route, options = {}) {
  return route.kind === 'trip' ? new TripMotion(route, options) : createMotion(measurePath(route.coordinates), route.profile, options);
}

// Expected time before playback. A trip also reports each leg, and when it starts.
export function estimateRoute(route, options = {}) {
  if (route.kind !== 'trip') return estimateTrip(measurePath(route.coordinates), route.profile, options);
  const total = { seconds: 0, waitSeconds: 0, gateSeconds: 0, staySeconds: 0, legs: [] };
  for (const leg of route.legs) {
    const departAt = options.departAt == null ? null : options.departAt + total.seconds * 1000;
    const trip = estimateTrip(measurePath(leg.coordinates), leg.profile, legOptions(leg, options, departAt));
    const staySeconds = leg.stay == null ? 0 : route.stops[leg.stay].stayMinutes * 60;
    total.legs.push({ ...trip, startSeconds: total.seconds, staySeconds });
    total.seconds += trip.seconds + staySeconds; total.waitSeconds += trip.waitSeconds;
    total.gateSeconds += trip.gateSeconds; total.staySeconds += staySeconds;
  }
  return total;
}

// A followed plane's distance is what it flew, so it says itself how far along its route that is.
const along = motion => motion.routeDistance?.() ?? motion.distance;
// Where a trip or route is, in a form that survives closing Wraith.
export function savePosition(motion) {
  if (!(motion instanceof TripMotion)) return { distance: along(motion), wait: motion.dwell ?? 0 };
  return { leg: motion.index, distance: motion.done ? 0 : along(motion.current.motion), wait: motion.staying ? motion.dwell : motion.current.motion.dwell ?? 0, staying: motion.staying };
}

// Puts a fresh motion back at a saved position. A wait that had started keeps the time it had left.
export function restorePosition(motion, { leg = 0, distance = 0, wait = 0, staying = false }) {
  if (motion instanceof TripMotion) {
    const finished = leg >= motion.legs.length;
    motion.index = Math.min(leg, motion.legs.length - 1);
    if (staying && motion.current.staySeconds) {
      motion.current.motion.distance = motion.current.motion.path.distanceMeters;
      motion.dwell = Math.min(wait, motion.current.staySeconds);
      motion.drift = new GpsDrift({ sigma: 3, tau: 20, random: motion.random });
    } else restorePosition(motion.current.motion, finished ? { distance: Infinity } : { distance, wait });
    motion.retime();
    return motion;
  }
  motion.distance = Math.min(distance, motion.path.distanceMeters);
  if (motion.mode === 'fly' && motion.realistic) {
    const flight = motion.legAt(motion.distance);
    // A plane that was in the air or slowing on the runway carries on at that speed.
    if (motion.distance > flight.taxiOut && motion.distance < flight.taxiIn) {
      const speed = Math.min(motion.topSpeedMps, motion.allowedSpeed(flight), Math.sqrt(4.4 * (motion.distance - flight.taxiOut)));
      motion.speed = speed; motion.airborne = speed >= 75 && motion.distance < flight.touchdown;
    }
  }
  if (wait > 0) {
    const index = motion.stops.findIndex(stop => Math.abs(stop.at - motion.distance) < 1);
    if (index >= 0) { motion.stopIndex = index + 1; motion.dwell = wait; motion.dwellKind = motion.stops[index].kind ?? null; }
  }
  return motion;
}
export function currentPoint(motion) {
  const { path, distance } = motion instanceof TripMotion ? motion.current.motion : motion;
  return pointAlong(path, distance);
}
