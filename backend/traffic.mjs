// Typical rush hour slowdowns by local time and day of the week. Pure, like motion.mjs.
//
// Each number is how much longer a drive takes than in light traffic, for the hour it starts,
// on built-up roads. They come from the City of Chicago's taxi trips (March to May 2025) and New
// York's yellow taxi trips (April 2025), compared with weekday evenings from 8 to 10 PM. Those two
// cities are busier than most, so the highway figures are scaled down and `load` scales them back
// up where the road network is as dense. This is an average, not today's traffic.
const NIGHT = [0.94, 0.91, 0.89, 0.87, 0.85, 0.85];
const LEVELS = {
  weekday: {
    highway: [0.95, 0.95, 0.95, 0.95, 0.95, 0.96, 1.13, 1.36, 1.36, 1.22, 1.18, 1.16, 1.19, 1.24, 1.35, 1.48, 1.53, 1.49, 1.3, 1.13, 1.01, 0.99, 0.97, 0.96],
    street: [...NIGHT, 0.9, 1, 1.07, 1.03, 1.01, 1.03, 1.04, 1.05, 1.06, 1.12, 1.18, 1.24, 1.16, 1.06, 1.01, 0.99, 0.96, 0.93],
  },
  saturday: {
    highway: [0.96, 0.95, 0.95, 0.95, 0.95, 0.95, 0.95, 0.95, 0.95, 0.98, 1.07, 1.14, 1.22, 1.26, 1.29, 1.3, 1.29, 1.26, 1.21, 1.12, 1.02, 1, 0.99, 0.97],
    street: [0.97, 0.93, ...NIGHT.slice(2), 0.85, 0.86, 0.9, 0.95, 1, 1.04, 1.09, 1.1, 1.12, 1.12, 1.12, 1.13, 1.12, 1.09, 1.07, 1.05, 1.03, 0.99],
  },
  sunday: {
    highway: [0.97, 0.96, 0.95, 0.95, 0.95, 0.95, 0.95, 0.95, 0.95, 0.95, 0.98, 1.06, 1.14, 1.2, 1.23, 1.24, 1.21, 1.14, 1.12, 1.07, 1.02, 0.98, 0.96, 0.95],
    street: [0.98, 0.93, ...NIGHT.slice(2), 0.85, 0.85, 0.88, 0.91, 0.94, 0.97, 1.01, 1.02, 1.03, 1.04, 1.03, 1.04, 1.02, 1, 0.98, 0.96, 0.95, 0.92],
  },
};
const HOUR_MS = 3_600_000;
export const LIGHT_TRAFFIC = Object.freeze({ highway: 1, street: 1 });

function hourLevels(ms) {
  const date = new Date(ms), day = date.getDay(), hour = date.getHours();
  const { highway, street } = LEVELS[day === 0 ? 'sunday' : day === 6 ? 'saturday' : 'weekday'];
  return { highway: highway[hour], street: street[hour] };
}

// Levels at one moment, by the computer's own clock. Each hour's figure belongs to its middle.
export function trafficLevels(ms) {
  if (ms == null) return LIGHT_TRAFFIC;
  const before = hourLevels(ms - HOUR_MS / 2), after = hourLevels(ms + HOUR_MS / 2);
  const share = (new Date(ms).getMinutes() / 60 + 0.5) % 1;
  const mix = kind => before[kind] + (after[kind] - before[kind]) * share;
  return { highway: mix('highway'), street: mix('street') };
}

// How strongly rush hour applies, from Valhalla's road density (0 open country to 15 big city):
// none in the country, 1 in a dense suburb, and a little more in the largest cities.
const QUIET_DENSITY = 4, BUSY_DENSITY = 12, UNKNOWN_LOAD = 0.5;
export const roadLoad = density => density == null ? UNKNOWN_LOAD : Math.max(0, (density - QUIET_DENSITY) / (BUSY_DENSITY - QUIET_DENSITY));
