import { distanceBetween } from './geo.mjs';
import { spansFromSegments } from './routing.mjs';

// Which roads on a drive tend to be congested, from Geoapify's two traffic models: the same trip
// with and without typical traffic. It has no time of day, so it only shifts rush hour toward the
// roads it slows most. The two trips may use other roads, so both are matched to our path by place.
const MATCH_METERS = 40, SAMPLE_METERS = 30, CELL_DEGREES = 0.0006;
const MIN_MATCHED_SHARE = 0.3, MIN_LOSS = 0.02, SHARE_LIMITS = [0.5, 1.5];
const MAX_TRIP_METERS = 400_000;

const cell = ([lon, lat], x = 0, y = 0) => `${Math.floor(lon / CELL_DEGREES) + x}:${Math.floor(lat / CELL_DEGREES) + y}`;

// Average speed at points along a Geoapify route.
function speedMap(data) {
  const feature = data?.features?.[0], lines = feature?.geometry?.coordinates, legs = feature?.properties?.legs;
  if (feature?.geometry?.type !== 'MultiLineString' || !Array.isArray(legs)) throw new Error('Unexpected Geoapify route.');
  const cells = new Map();
  const add = (point, speed) => { const key = cell(point); if (!cells.has(key)) cells.set(key, []); cells.get(key).push([point, speed]); };
  legs.forEach((leg, i) => (leg.steps || []).forEach(step => {
    if (!(step.time > 0) || !(step.distance > 0)) return;
    const points = lines[i]?.slice(step.from_index, step.to_index + 1) || [];
    for (let j = 1; j < points.length; j++) {
      const [a, b] = [points[j - 1], points[j]], pieces = Math.max(1, Math.ceil(distanceBetween(a, b) / SAMPLE_METERS));
      // Points shared by two pieces count once.
      for (let k = j === 1 ? 0 : 1; k <= pieces; k++) add([a[0] + (b[0] - a[0]) * k / pieces, a[1] + (b[1] - a[1]) * k / pieces], step.distance / step.time);
    }
  }));
  return cells;
}

function speedNear(cells, point) {
  let best = null, nearest = MATCH_METERS;
  // Cells get narrower away from the equator, so more of them are within reach.
  const reach = Math.min(20, Math.ceil(MATCH_METERS / (CELL_DEGREES * 111320 * Math.cos(point[1] * Math.PI / 180))));
  for (let x = -reach; x <= reach; x++) for (let y = -1; y <= 1; y++) for (const [at, speed] of cells.get(cell(point, x, y)) || []) {
    const meters = distanceBetween(point, at);
    if (meters < nearest) { nearest = meters; best = speed; }
  }
  return best;
}

// [start, end, share] spans: 1 is this trip's average slowdown, 1.5 a road that gets much worse.
export function heavySpans(coordinates, free, typical) {
  const [freeSpeeds, typicalSpeeds] = [free, typical].map(speedMap);
  let total = 0, matched = 0, lost = 0;
  const losses = coordinates.slice(1).map((point, i) => {
    const from = coordinates[i], meters = distanceBetween(from, point), middle = [(from[0] + point[0]) / 2, (from[1] + point[1]) / 2];
    const before = speedNear(freeSpeeds, middle), after = speedNear(typicalSpeeds, middle);
    total += meters;
    if (!before || !after) return null;
    const loss = Math.max(0, before / after - 1);
    matched += meters; lost += loss * meters;
    return loss;
  });
  const average = matched ? lost / matched : 0;
  if (matched < total * MIN_MATCHED_SHARE || average < MIN_LOSS) return null;
  const share = loss => loss == null ? null : Math.round(Math.min(SHARE_LIMITS[1], Math.max(SHARE_LIMITS[0], loss / average)) * 10) / 10;
  return spansFromSegments(losses.map(loss => [share(loss)])).map(span => span.slice(0, 3));
}

// `wanted` is false while typical traffic is off: then nothing is sent and no credits are used.
export const congestionFinder = (providers, wanted = () => true) => async (waypoints, coordinates) => {
  if (!wanted() || !providers.geoapifyActive()) return null;
  const straight = waypoints.slice(1).reduce((sum, stop, i) => sum + distanceBetween([waypoints[i].longitude, waypoints[i].latitude], [stop.longitude, stop.latitude]), 0);
  if (straight > MAX_TRIP_METERS) return null;
  const params = { waypoints: waypoints.map(stop => `${stop.latitude},${stop.longitude}`).join('|'), mode: 'drive' };
  const [free, typical] = await Promise.all(['free_flow', 'approximated'].map(traffic => providers.request('/v1/routing', { ...params, traffic }, { credits: waypoints.length - 1 })));
  return heavySpans(coordinates, free, typical);
};
