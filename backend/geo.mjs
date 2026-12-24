// Pure geometry helpers. No Node APIs: the renderer imports this module too.
import { coordinates as checkPoint } from './validation.mjs';

export const EARTH_RADIUS_METERS = 6371008.8;
export const MPS_PER_MPH = 1609.344 / 3600;
const radians = degrees => degrees * Math.PI / 180;
const longitudeDelta = (from, to) => ((to - from + 540) % 360) - 180;

export function distanceBetween(a, b) {
  const dLat = radians(b[1] - a[1]), dLon = radians(longitudeDelta(a[0], b[0]));
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(radians(a[1])) * Math.cos(radians(b[1])) * Math.sin(dLon / 2) ** 2;
  return EARTH_RADIUS_METERS * 2 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))));
}

// Initial compass bearing from a to b, in degrees [0, 360).
export function bearing(a, b) {
  const lat1 = radians(a[1]), lat2 = radians(b[1]), dLon = radians(longitudeDelta(a[0], b[0]));
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

export function measurePath(coordinates) {
  if (!Array.isArray(coordinates) || coordinates.length < 2 || coordinates.length > 100000) throw new Error('The routing service returned an invalid or excessively long path.');
  const cumulative = [0];
  coordinates.forEach((p, i) => {
    if (!Array.isArray(p) || p.length !== 2) throw new Error('Invalid route coordinates.');
    checkPoint({ longitude: p[0], latitude: p[1] });
    if (i) cumulative.push(cumulative[i - 1] + distanceBetween(coordinates[i - 1], p));
  });
  if (cumulative.at(-1) < 1) throw new Error('Choose two different locations at least a metre apart.');
  return { coordinates, cumulative, distanceMeters: cumulative.at(-1) };
}

// Index of the segment [i - 1, i] containing the given distance.
export function segmentAt(path, distance) {
  let lo = 1, hi = path.cumulative.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (path.cumulative[mid] < distance) lo = mid + 1; else hi = mid;
  }
  return lo;
}

// The point a share of the way from a to b. Spherical interpolation stays on the segment,
// including across the dateline.
export function pointBetween(a, b, fraction) {
  const angle = distanceBetween(a, b) / EARTH_RADIUS_METERS;
  if (angle < 1e-10) return { latitude: a[1], longitude: a[0] };
  // Every way to the exact opposite side of the globe is as short. This one follows the meridian.
  if (Math.PI - angle < 1e-6) {
    const middle = [a[0], a[1] > 0 ? a[1] - 90 : a[1] + 90];
    return fraction < 0.5 ? pointBetween(a, middle, fraction * 2) : pointBetween(middle, b, fraction * 2 - 1);
  }
  const x = Math.sin((1 - fraction) * angle) / Math.sin(angle), y = Math.sin(fraction * angle) / Math.sin(angle);
  const aLat = radians(a[1]), aLon = radians(a[0]), bLat = radians(b[1]), bLon = radians(b[0]);
  const vx = x * Math.cos(aLat) * Math.cos(aLon) + y * Math.cos(bLat) * Math.cos(bLon);
  const vy = x * Math.cos(aLat) * Math.sin(aLon) + y * Math.cos(bLat) * Math.sin(bLon);
  const vz = x * Math.sin(aLat) + y * Math.sin(bLat);
  return { latitude: Math.atan2(vz, Math.hypot(vx, vy)) * 180 / Math.PI, longitude: Math.atan2(vy, vx) * 180 / Math.PI };
}

export function pointAlong(path, distance) {
  const target = Math.min(path.distanceMeters, Math.max(0, distance));
  const lo = segmentAt(path, target);
  if (target === path.distanceMeters) { const [longitude, latitude] = path.coordinates.at(-1); return { latitude, longitude }; }
  const length = path.cumulative[lo] - path.cumulative[lo - 1];
  return pointBetween(path.coordinates[lo - 1], path.coordinates[lo], length ? (target - path.cumulative[lo - 1]) / length : 0);
}

// Direction of travel along the path at the given distance, looking a few metres ahead.
export function headingAlong(path, distance, lookahead = 5) {
  const from = Math.max(0, Math.min(distance, path.distanceMeters - lookahead));
  const a = pointAlong(path, from), b = pointAlong(path, from + lookahead);
  return bearing([a.longitude, a.latitude], [b.longitude, b.latitude]);
}

// Shift a point by metres east and north. Accurate for the few-metre offsets used by GPS jitter.
export function offsetPoint({ latitude, longitude }, east, north) {
  const lat = latitude + north / 111320;
  const lon = longitude + east / (111320 * Math.max(0.01, Math.cos(radians(latitude))));
  return { latitude: Math.max(-90, Math.min(90, lat)), longitude: ((lon + 540) % 360) - 180 };
}

// Douglas-Peucker simplification in metres, using a local flat projection per segment.
export function simplifyPath(coordinates, toleranceMeters = 1) {
  return simplifyIndices(coordinates, toleranceMeters).map(i => coordinates[i]);
}

// Indices of the points kept by simplifyPath.
export function simplifyIndices(coordinates, toleranceMeters = 1) {
  if (coordinates.length <= 2) return coordinates.map((_, i) => i);
  const keep = new Uint8Array(coordinates.length);
  keep[0] = keep[coordinates.length - 1] = 1;
  const stack = [[0, coordinates.length - 1]];
  const budget = 40 * coordinates.length;
  let work = 0;
  while (stack.length) {
    const [first, last] = stack.pop();
    const a = coordinates[first], b = coordinates[last];
    const scale = Math.cos(radians((a[1] + b[1]) / 2)) * 111320;
    const bx = longitudeDelta(a[0], b[0]) * scale, by = (b[1] - a[1]) * 111320;
    const lengthSquared = bx * bx + by * by;
    // Long tracks run this millions of times, so it compares squares and wraps longitudes by hand.
    let worst = -1, worstSquared = toleranceMeters ** 2;
    for (let i = first + 1; i < last; i++) {
      const point = coordinates[i], east = point[0] - a[0];
      const px = (east > 180 ? east - 360 : east < -180 ? east + 360 : east) * scale, py = (point[1] - a[1]) * 111320;
      const t = lengthSquared ? Math.max(0, Math.min(1, (px * bx + py * by) / lengthSquared)) : 0;
      const dx = px - t * bx, dy = py - t * by, squared = dx * dx + dy * dy;
      if (squared > worstSquared) { worst = i; worstSquared = squared; }
    }
    if (worst > 0) {
      // On zigzags and GPS noise the farthest point keeps landing beside an end, which
      // makes the classic split quadratic. Past a work budget, a lopsided long span splits
      // at its middle instead: same tolerance guarantee, at the cost of a few extra points.
      const span = last - first;
      work += span;
      const split = work > budget && span > 64 && Math.min(worst - first, last - worst) * 4 < span ? (first + last) >>> 1 : worst;
      keep[split] = 1; stack.push([first, split], [split, last]);
    }
  }
  const indices = [];
  keep.forEach((kept, i) => { if (kept) indices.push(i); });
  return indices;
}
