# Wraith

Set your phone's location from your computer: hold it at a fixed place, or send it
along real roads at a believable pace, as a drive, a bike ride or a walk, or on a flight
between airports. Wraith works with iPhone and Android, over a USB cable or Wi-Fi, on
Windows, macOS and Linux.

![Wraith in dark mode, driving from Union Station to Navy Pier in Chicago at 28 mph in a 30 zone, with the arrival time in the playback bar](docs/images/wraith-route-dark.png)

**[Download Wraith 0.6.0](https://github.com/tootsalot/Wraith-Location/releases/latest)** for Windows, Mac or Linux, then follow the
[setup guide](SETUP.md) to connect your phone.

Wraith is free software under the GNU GPL v3 or later.

## Install

**Windows 10 or 11 (64-bit):** download `Wraith-0.6.0-win-x64.exe` from the
[latest release](https://github.com/tootsalot/Wraith-Location/releases/latest) and run it. The
installer isn't code-signed yet, so Windows SmartScreen may warn you; choose
**More info → Run anyway** if you trust the download. Each release lists a SHA-256
checksum you can compare against.

**macOS:** download `Wraith-0.6.0-mac-arm64.dmg` for a Mac with an Apple chip, or
`Wraith-0.6.0-mac-x64.dmg` for an Intel Mac. GitHub is short of the machines that build the
Apple chip installer, so a new release may get it later than the others; until then, use the
one from an [earlier release](https://github.com/tootsalot/Wraith-Location/releases).
Neither is signed or notarized; if macOS blocks it, use **System Settings → Privacy &
Security → Open Anyway**.

**Linux (64-bit):** install `Wraith-0.6.0-linux-amd64.deb` on Ubuntu or Debian, or run
`Wraith-0.6.0-linux-x86_64.AppImage` elsewhere. See the [setup guide](SETUP.md#download-and-open)
for details.

Linux builds are untested on real phones, and so are Mac builds since 0.1.5. No Android phone
has been tested yet from any computer. Please
[open an issue](https://github.com/tootsalot/Wraith-Location/issues) with what works.

The app includes everything it needs to talk to phones. You don't need Python,
Node.js, Android Studio or an account.

## Using Wraith

### Hold a place

Choose **Place**, then search, type coordinates, or click the map. Nothing changes on
your phone until you press **Set location**. While a location is live, the bar at the
bottom of the map shows when the phone last acknowledged it, and **Restore real
location** hands the phone back its real GPS.

A held place drifts slowly by a few metres around its exact spot, like real GPS on a
phone that isn't moving. Choose **Off**, **Subtle** (the default, about 2 to 3 m) or
**Normal** (about 5 m) under **Natural drift** in Settings. A route's destination
drifts the same way after you arrive.

![Wraith in light mode holding an iPhone at Navy Pier, with recent places in the side panel](docs/images/wraith-place-light.png)

### Follow a route

Choose **Route** and a travel mode: **Drive**, **Bike**, **Walk** or **Fly**. Click the map or
choose search results to add stops in order (up to 24). For typed coordinates, press **Add
selected pin**. Drag stops in the list or on the map to change them, then press
**Plan route** to see the path, distance and estimated time, including waits. **Start route** moves the
phone to the first stop and sends a new position every second.

With **Realistic motion** on, Wraith moves like a person would:

- Drivers keep near the posted limit on freeways and below it on streets, slowest where
  lights are close together, and never go above your **Top speed**.
- Everyone accelerates and brakes smoothly and slows for corners.
- Some traffic lights are red: roughly one in three, more often when turning and less
  often straight after a stop. Drivers wait 5 to 60 seconds and cyclists 5 to 50, about
  20 on average. Turning without a light sometimes means a short wait for a gap.
- The estimated time is the average of 25 simulated trips and assumes light
  traffic, like a weekday evening. With **Typical traffic** on, busy
  times of day are slower. It doesn't know about live traffic, holidays, roadworks or parking.
- Cyclists and walkers move a little below the speed you set.
- The reported position drifts a few metres, like real GPS, and arrival lands
  exactly on the destination.

With **Fly**, each stop is an airport and each leg is one flight along the shortest
path over the globe, not a road. A stop within 8 km of an airport's centre uses Wraith's map
of that airport: the plane leaves a real gate, follows the taxiways to a runway, and lands and
taxis to a gate the same way. Drop the stop on a gate to use that gate, or beside a terminal to
use one within 800 m; otherwise Wraith picks any gate. The route shows the gates and runways.
About 4,100 airports are mapped and 947 of them have gates. Where too little is mapped, taxiing
is a straight line. Wraith doesn't know the wind, so it uses the long runway that best fits the
flight's direction. Flights are planned on your computer, so
nothing is sent online unless you follow a real plane. With **Realistic motion** on, every flight:

- Waits at the gate for at least your **Gate wait** (45 minutes by default) plus a
  random extra of up to 40%, taxis at about
  18 mph and waits in line for takeoff for 10 to 20 minutes, less after a long taxi.
- Takes off, climbs, cruises near your **Cruise speed** (520 mph by default),
  descends, lands, taxis in and waits up to 8 minutes for a free gate.
- Takes about as long after the gate wait as an airline schedule says, usually within
  10 minutes. Wind isn't included, so real flights east are often shorter and flights
  west longer.

![A flight waiting for takeoff at O'Hare, with the taxi route from gate G5 to runway 28C on the map](docs/images/wraith-flight-dark.png)

Stops must be at least 20 km apart. Put each stop on the airport itself, for example
by searching for it, since apps that guess you are flying may look for
time spent at an airport. On an iPhone, Wraith can send only latitude and longitude:
apps work out your speed from how far you move, and the phone's altitude, motion
sensors and its own flag for simulated locations stay as they are. An Android phone also
gets your speed, direction and accuracy, plus an approximate altitude in the air (none on the
ground, where Wraith doesn't know the elevation). Android still marks the location as
simulated, and this hasn't been tested on a real Android phone yet. Wraith can't
promise how any app labels the trip.

### Follow a real flight

On a **Fly** route, turn on **Follow a real flight** and pick a plane, or type a flight number.
Your phone waits at the gate until the plane takes off, then flies its actual path a few minutes
behind it and lands where it lands. It needs one flight between two airports Wraith has maps
for, and the internet the whole way. Positions come from volunteers' receivers through
[adsb.lol](https://www.adsb.lol), with no account or key. This hasn't been confirmed on a real
phone yet. See [Follow a real flight](SETUP.md#follow-a-real-flight) for the steps and limits.

![Follow a real flight turned on for a route from Los Angeles to Seattle, with flight UA684 found on the ground](docs/images/wraith-real-flight-dark.png)

### Mix ways of travelling

One route can walk, drive, ride and fly. Between each pair of stops, choose **Drive**, **Bike**,
**Walk** or **Fly**, and set how many minutes to **Stay** at a stop on the way, such as 20
minutes for coffee. Wraith plays it all in one go and walks between the terminal and the gate.
On a drive, **Park and walk** adds a car park or side street within 300 m of each end, with the
walks to and from the car. See [Plan a trip](SETUP.md#plan-a-trip) for the steps and limits.

![A trip in Chicago and Seattle that walks, stays 20 minutes, drives, flies and drives again, partway through its flight](docs/images/wraith-trip-light.png)

If Wraith closes partway through a route or trip, it offers to continue the next time you open
it. This hasn't been confirmed on a real phone yet.

### Leave at or arrive by

Above **Start route**, choose **Now**, **Leave at** or **Arrive by** and a time in the next 24
hours. With **Arrive by**, Wraith works out when to leave, including the traffic it expects.
It can't be used with a real flight, because the plane decides when you arrive.
Leave Wraith open, the computer awake and the phone connected. If the phone isn't ready within
2 minutes of the start, Wraith warns you and doesn't start late. This hasn't been confirmed on
a real phone yet.

![Arrive by set to 10:05 PM for a drive to Navy Pier, which leaves at 9:53 PM](docs/images/wraith-arrive-by-light.png)

**Typical traffic** slows drives at busy times of day. It uses averages from taxi trips in
Chicago and New York and your computer's clock, not today's traffic. See
[Leave at a time or arrive by one](SETUP.md#leave-at-a-time-or-arrive-by-one).

### Travel guardrails

Apps that guess how you travel, such as a map that shows friends driving or flying,
mostly judge it from how far your phone moves between the times you open them. A
phone that jumps across the country, or a walk at running pace, gives the game away.
**Keep travel believable** in Settings is on by default and:

- Keeps walks at or below 4.5 mph (most people walk 2.7 to 3.4 mph), drives at 18 mph
  or more, and flights cruising between 450 and 560 mph.
- Makes each flight wait at least 30 minutes at the gate and use **Realistic motion**.
- Refuses to move a phone that holds a location more than 1 km at once, with **Set
  location**, **Start route** or **Start wandering**. Choose **New route from here** to
  travel there instead. A flight starts at its gate, so drive or walk there first.

Turn it off to set any speed or jump anywhere; Wraith then shows a warning instead.
These limits come from public reports, not from any app's published rules, so no
setting can promise how an app labels you. Wraith also can't know your real location,
so the first location after **Restore real location** is never checked. For the best
chance, let a drive run for a minute or more before you open such an app, and open it
once at the departure airport and again after landing.

Turn **Realistic motion** off to move at exactly the chosen speed. Both settings can change
while a route runs. The playback bar shows your speed, the limit, the lights ahead
and the time left; **Pause** holds the current point.

### Wander

Choose **Wander**, set a centre by clicking the map, searching or typing coordinates,
then pick a radius (50 m to 2 km) and a walking pace. **Start wandering** moves the
phone to the centre, then walks real footpaths to random spots inside the circle,
lingering 30 seconds to 3 minutes at each before moving on. The playback bar shows
whether it's walking or lingering, the spots visited and the distance walked. Without
internet, it walks in straight lines inside the circle.

### After you arrive

The phone stays at the destination. Plan another route, press **New route from
here** to start from where the phone is, or switch to **Place** to hold somewhere
else. None of this needs a trip back to your real location first.

**Follow phone location**, one of the map buttons, keeps the map centred on the phone's
simulated location while it moves.

### Library and GPX

Open **Library** to reuse saved places and routes. A saved route keeps its full path,
so it replays without planning again or going online. **Import GPX** turns a recorded
track into a route that follows its path exactly. When the file has timestamps and
**Realistic motion** is on, it also follows the recorded speeds, up to your **Top speed**.
A recorded track plays in the travel mode you choose. A short GPX route becomes stops to plan. **Export GPX** saves the current
route.

### Wi-Fi

After a working USB session, Wraith offers to switch the phone to Wi-Fi, and you can
switch back to USB whenever the cable is connected. Neither needs a restore: the current
place carries over and a running route continues. Routes, flights and wandering also carry on by
themselves after a [short Wi-Fi drop](#how-sessions-behave). Android 11 and later can also
pair without a cable.

If your Wi-Fi keeps devices apart, as many apartment and campus networks do, use
[Tailscale or Nord Meshnet](SETUP.md#iphone-over-tailscale-or-nord-meshnet-experimental)
(experimental). The iPhone still has to be on Wi-Fi to connect; it can't start on cellular.
[Android can use Tailscale too](SETUP.md#android-over-tailscale-experimental), not yet tested
on a real Android phone.

If something doesn't connect, choose **Check my setup** in the connection panel. It looks for
the usual mistakes, such as saving the computer's address instead of the phone's, Meshnet
being off, or Tailscale and Nord running together, and says what to fix. It can't read the
settings on your phone, so it lists those for you to check.

![Check my setup in the connection panel, with one item marked to fix because nothing answered at the saved address](docs/images/wraith-check-setup-light.png)

While it holds a location over Wi-Fi, Wraith asks an iPhone to stay awake, which uses more of
its battery. See the [Wi-Fi guide](SETUP.md#connect-over-wi-fi).

### Notifications

When Wraith isn't the window in front, it can show a desktop notification when a route
arrives, a phone needs attention, a route pauses itself, or a phone reconnects. Each
can be switched off under **Notifications** in Settings.

### Optional API keys

Wraith works without any key. A free [Geoapify](https://www.geoapify.com/) key,
added under **Free API keys** in Settings, gives better place search and real names
for dropped pins, within a free allowance of 3,000 credits a day. Wraith uses it
only when you search, or set or save a pin. It shows roughly how many credits it has
used today, and switches back to the free services at the limit. See
[docs/api-keys.md](docs/api-keys.md).

### Appearance

Wraith follows your system's light or dark setting. Choose **Dark** or **Light** in
Settings to override it.

## Phone requirements

- **iPhone:** iOS 17.4 or later, with Developer Mode turned on. Windows also needs
  Apple's USB drivers (install the Apple Devices app). The first **Prepare** needs
  internet and can take a few minutes.
- **Android:** Android 8 or later, with USB debugging on. **Prepare** installs the
  Appium Settings helper and selects it as the mock-location app. No root needed.
  Some Windows PCs need the phone maker's ADB driver.

The [setup guide](SETUP.md) walks through every computer and phone combination.
Wraith never removes passcodes or changes Find My.

## How sessions behave

- **One phone at a time.** Restore the current phone before using another.
  Selecting a pin only changes the preview; your phone moves only when you press
  **Set location**, **Update location**, **Start route** or **Start wandering**.
- **What "acknowledged" means.** On iPhone, Wraith re-sends the location every second
  and records each acknowledgement. On Android, the helper re-sends it every two
  seconds and Wraith reads back its coordinates. Neither proves which location
  another app is using, so check the result in that app.
- **Disconnects.** If the cable or Wi-Fi drops, Wraith waits and reconnects the same
  phone to the same target while it stays open. Drives, bike rides, walks, flights and
  wandering pause on a disconnect, sleep or slow updates, then continue from the same
  point once the phone answers steadily. They arrive later by the time they were paused.
  After 10 minutes, or with **Continue routes by themselves** off, they wait for
  **Resume**. While an iPhone is disconnected it may show its real location. An Android phone that
  disconnects mid-route keeps repeating its last point and speed until it reconnects.
- **Keeping the computer awake.** Wraith asks the computer not to sleep while it holds a
  location, plays a route or waits to reconnect a phone. It can't prevent a closed laptop
  lid, choosing Sleep, a restart for updates or a lost internet connection, and a
  Windows laptop on battery may still go to sleep. Keep it plugged in while you're out.
- **Restoring.** **Restore real location** stops the simulation and cancels any
  automatic reconnect. Closing Wraith while it holds a location asks
  first, then restores by default; if that fails, Wraith asks again
  before quitting and keeps a record so you can **Retry** or **Restore** next time.
  After a restart, nothing resumes on its own. If a route or trip was playing, Wraith offers
  **Continue** and **Discard**. **Restore real location** ends that offer.
- **When restore can't happen.** Unplugging, sleep, a force-quit or a crashed helper
  can leave the phone at its simulated location. Reconnect and press **Restore**, or
  restart the phone. If a different phone is connected while an old session is
  unresolved, Wraith discards the old record without contacting the old phone. While it
  is still trying to reach a phone that dropped off Wi-Fi, it waits for that phone instead;
  press **Restore real location** to give up on it.

## Privacy and online services

Wraith has no account, telemetry or analytics, and keeps no location history online.
Your settings, saved places and saved routes stay in local files on your computer.
So does an unfinished route, until it arrives, is restored or is discarded.
It contacts these services only:

| Service | When | What is sent |
| --- | --- | --- |
| OpenStreetMap tiles | While the map is visible | Map tile requests |
| Photon (komoot) | When you submit a search | Your search text |
| Geoapify, only if you add a key | When you submit a search, set or save a dropped pin, or plan a drive with **Typical traffic** on | Your search text, the pin's coordinates or the drive's stops, with your key |
| Valhalla (FOSSGIS), with OSRM as fallback | When you press **Plan route** for a drive, bike ride or walk, alone or in a trip, and for each walk in wander mode | Stop coordinates, then the planned path for road data. A trip that drives, rides or walks to or from a flight also sends the gate's coordinates |
| Valhalla (FOSSGIS) | When you press **Park and walk** | The coordinates of the stops that need parking |
| adsb.lol, only if you follow a real flight | When you press **Find flights**, and while a route follows the plane | The departure airport's position or the flight number, then the flight number or the plane's code. Wraith also downloads its public list of airline routes. adsb.lol never gets your phone's location |
| Apple, and GitHub for Apple's developer files | When you press **Prepare** for an iPhone that doesn't have those files loaded, such as the first time or after the phone restarts | A request for the files, which are then kept on your computer, and the iPhone's chip identifiers, which Apple uses to approve them for that phone |

While **Wi-Fi** is chosen, Wraith also tries the last local address your Android phone used
until it finds the phone. That address is saved only on this computer.

If you save a phone's Tailscale or Nord Meshnet address, Wraith connects straight to that
address on your own private network. **Check my setup** also contacts only your phone. Tailscale and NordVPN are separate apps with their own
accounts and privacy policies.

Planning a flight, playing a route, saved routes and GPX files make no online requests, except
while a route follows a real plane. The public
Photon, Valhalla and OSRM services are free for reasonable use, with no uptime
guarantee; you can point search at another Photon server in Settings. Geoapify is
used only with your own key and never with results cached. See
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Build from source

You need Node.js 24 LTS and npm. Building the iPhone helper also needs Python 3.12
or 3.13.

```sh
npm ci
npm run runtime:prepare
npm run pack
```

`npm run pack` creates a runnable app in `release/` (`release/win-unpacked/Wraith.exe`
on Windows). `npm run dist` builds the installer instead (an AppImage and a .deb on
Linux). Build on the operating system you're targeting: Windows x64, macOS Apple
Silicon, macOS Intel and Linux x64 are supported; Windows on ARM and ARM Linux are
not yet.

If Python isn't installed, [uv](https://docs.astral.sh/uv/) can provide one without a
system-wide install:

```sh
uv python install 3.12
WRAITH_BUILD_PYTHON="$(uv python find 3.12)" npm run runtime:prepare
```

In PowerShell, run `$env:WRAITH_BUILD_PYTHON = (uv python find 3.12)` first. The
runtime step downloads Python packages, Google's platform tools and the Android
helper. It doesn't change any phone settings.

For development, `npm run dev` runs the app with live reload. `npm run preview` shows
the interface in a browser, without phone control.

The packaging check refuses to build an app with missing or mismatched phone
runtimes. Installers are unsigned; a trusted macOS launch and a recognised Windows
publisher need signing credentials. The GitHub Actions workflow in
`.github/workflows/build.yml` builds unsigned installers for Windows, Intel Mac and
Linux on every push. The Apple chip Mac build runs only for releases, or when you start
the workflow by hand and choose **apple-chip-mac**, because GitHub is short of those
machines and cancels a build that waits 15 minutes for one.

To release, set the version in `package.json`, rename CHANGELOG.md's "Unreleased"
heading to that version, then push a matching tag (for example `v0.3.0`).
`.github/workflows/release.yml` builds every target, writes `SHA256SUMS.txt` and
creates a draft GitHub release with the changelog section. The Apple chip Mac installer
is added to the draft when its build finishes, so it can't hold up the others. If GitHub
cancels that build, choose **Re-run failed jobs** on the run to try again; do that before
you publish, because a published release is never changed. Review the draft, then publish it.

## Tests

| Command | What it checks |
| --- | --- |
| `npm test` | Device targeting, sessions, USB and Wi-Fi switching, reconnection and recovery, warnings, route planning and fallback, realistic motion, flights and airport maps, wandering, playback timing, saved routes and GPX, optional API keys and the credit meter, release notes, and the iPhone helper when `sidecar/.venv` exists |
| `npm run test:renderer-session` | The interface against a fake phone: controls stay stable through live updates, and routes plan, start, pause and resume |
| `npm run test:native` | The real app with read-only phone discovery, live search and route planning. It never sets or restores a location |
| `npm run test:ios-stream` | The iPhone bridge end to end, with only the phone connection simulated |

Set `WRAITH_SMOKE_EXECUTABLE` to a packaged app and run `node scripts/smoke-electron.mjs`
to check a build. Automated tests use simulated phones; real-device results are
tracked in [docs/hardware-test-matrix.md](docs/hardware-test-matrix.md).

## License

Wraith is free software under the GNU General Public License v3.0 or later. See
[LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Map data ©
OpenStreetMap contributors. See [CHANGELOG.md](CHANGELOG.md) for release history.
