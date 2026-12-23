# Wraith design brief

Status: version 0.6.0. See `validation.md` for what has been checked and
`hardware-test-matrix.md` for real-device results.

## Product

Wraith is a free, open-source Electron app for Windows, macOS and Linux that sets an iPhone's or
Android phone's location from a computer, over USB or Wi-Fi.

- One phone session at a time: hold a place, follow a route, or wander on foot inside a
  circle around a point.
- Routes run through up to 24 ordered stops as a drive, bike ride, walk or flight, sending a
  position every second. Flights follow great-circle legs planned offline, gate to gate along real
  taxiways and runways where the bundled airport map (`backend/airports.mjs`) has them, with a gate wait,
  taxi, takeoff line, climb, cruise, descent, landing, a wait for a gate and taxi-in for each leg.
- A route whose legs travel in different ways, or that stays at a stop, is a trip
  (`backend/trips.mjs`): ordinary legs played one after another, joined by short straight walks
  between a pin or gate and the nearest road, up to 1 km. Every leg starts where the last ended.
- A route that was playing when Wraith closed is offered again at the next start. It never
  continues by itself.
- A Fly route between two mapped airports can follow a real plane from adsb.lol: the phone
  waits at the gate until it takes off, then flies its path a few minutes behind it
  (`backend/flights.mjs`).
- Travel guardrails (on by default) keep each mode's speed in a believable range, keep
  flights realistic with at least a 30 minute gate wait, and refuse jumps over 1 km from
  the held location. Turning them off turns the limits into warnings.
- Realistic motion is the default: near posted limits, slower between close lights, corner
  slowing, occasional traffic-light stops, pace drift and GPS-like position noise. It can
  be turned off for exact constant speed.
- Typical traffic (on by default, drives only) slows roads by hour and weekday from
  `backend/traffic.mjs`, scaled by how built up Valhalla says each road is. With a Geoapify key,
  `backend/congestion.mjs` shifts more of that delay onto roads that usually get busy. It is an
  average by the computer's clock, never live traffic.
- A route can start now, leave at a time or arrive by one, within 24 hours. A schedule lives in
  memory only, keeps the computer awake, freezes route editing and gives up with a warning when
  the phone isn't ready within 2 minutes. It never starts late by itself.
- After arrival the phone holds the destination and route editing unlocks without
  restoring real GPS.
- USB and Wi-Fi switch in either direction without a restore. For Wi-Fi that keeps devices apart, a
  saved Tailscale or Nord Meshnet address is tried first (experimental). The address is used only
  through the network adapter Tailscale or Meshnet adds, and an iPhone must be on Wi-Fi.
- Saved places and routes (full geometry) are local; GPX imports and exports.

## Architecture

One Electron interface handles the map, search, phone selection, setup guidance and session
status. Device control stays in the main process, isolated from remote map and search content.

- **iPhone:** a bundled, persistent `pymobiledevice3` sidecar (`wraith-ios`) with a structured
  stdio protocol. It reasserts the location every second and awaits each DVT acknowledgement.
  Initial target is iOS 17.4+.
- **Android:** bundled ADB and unmodified Appium Settings, installed and configured only by the
  explicit Prepare action. The helper emits mock fixes every two seconds, with speed, direction,
  accuracy and, in flight, an approximate altitude; the desktop reads back its coordinates. iPhones
  accept only latitude and longitude.
- **Routing:** the public FOSSGIS Valhalla service plans the path and supplies posted limits,
  road speeds and traffic signals; OSRM is the fallback. Planning happens only on an explicit
  Plan; playback is local.
- **Motion:** `backend/motion.mjs` is a pure, seedable model shared by the backend (playback)
  and the renderer (time estimates).

## Behaviour defaults

- Selecting a pin changes only the preview; Set location, Update location, Start
  route or Start wandering changes the phone.
- One unresolved session at a time. An `unknown`, `waiting` or `error` record for a different
  phone is discarded when another usable phone appears, except while Wraith is still retrying a
  phone that dropped off Wi-Fi; `active`, `applying`, `reconnecting`
  and `stopping` sessions stay protected.
- A disconnected phone is reconnected automatically to the same target while Wraith stays open.
  A route that Wraith paused itself continues from the held point after three on-time answers,
  for up to 10 minutes; one the user paused never does. A setting turns this off.
  After a restart, Retry or Restore is manual.
- Restore cancels automatic reconnection and waits for any in-progress recovery. Closing
  Wraith while a location is active asks first. Quit restores by default; failures leave a recovery record.
- Discarding an old record never sends Restore to the old phone, which may keep its simulated
  location until restarted or restored.

## Interface: Spectral

- **Palette:** deep violet surfaces (`#141126`, `#1a1631`) with a lavender accent (`#c9b8ff`) in
  dark; a pale violet light theme (`#f3f0fb`, accent `#6a4be0`). Tokens live in `src/style.css`
  and follow the system or the Settings choice.
- **Type:** Geologica, bundled locally (no web fonts at runtime).
- **Layout:** title bar with search, phone menu, setup and settings; a side panel that switches
  between Place, Route and Wander, with a Library view; the map with tinted OpenStreetMap tiles.
- **The one bold element:** the playback bar along the bottom of the map: speed against the
  limit, a progress line with a mark for each traffic light, time left and Restore.

## Known constraints

- The Android helper can keep supplying its last coordinates and speed after disconnect.
- A disconnected iPhone cannot receive a clear command; Wraith shows the state as unverified
  rather than restored.
- Acknowledgements and readbacks are not proof of what a phone app displays.
- First-time iPhone preparation needs internet for Apple's developer files (from GitHub)
  and Apple's approval of them for that phone.
- Public map, search and routing services have usage limits and attribution requirements.
- Installers are unsigned until signing credentials are configured.

## References

- [pymobiledevice3](https://github.com/doronz88/pymobiledevice3)
- [Appium Settings mock locations](https://github.com/appium/io.appium.settings#setting-mock-locations)
- [Valhalla](https://github.com/valhalla/valhalla) and [OSRM](https://github.com/Project-OSRM/osrm-backend)
- [OSM tile policy](https://operations.osmfoundation.org/policies/tiles/)
- [Electron security guidance](https://www.electronjs.org/docs/latest/tutorial/security)
