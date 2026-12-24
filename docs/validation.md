# Validation

Results of checks run on real builds. Automated tests use simulated phones; real-device
results are in [hardware-test-matrix.md](hardware-test-matrix.md).

## 0.6.2 (Windows x64)

| Check | Result |
| --- | --- |
| `bash scripts/check.sh` | "All checks passed.": 334 tests pass with none skipped, including the iPhone helper's own tests, and the interface builds. |
| `npm run test:renderer-session` | Passes with a fake phone in the real app window on Linux. |
| Interface in a browser | Changing stops while a route is planned asks to plan again, and a **Leave at** time that has passed is refused. Latitude 95 is refused. No page errors. |
| Long GPX tracks | A 60,000 point track imports in about 0.3 seconds, down from 1.4, and 1,200 random tracks simplify to exactly the same points as before. |
| From source | The user ran 0.6.2 from source on Windows and reported that it works great (December 2026). |
| Release check | `scripts/release-notes.mjs --tag v0.6.2` matches package.json and CHANGELOG.md. |

## 0.6.1 (Windows x64)

| Check | Result |
| --- | --- |
| `bash scripts/check.sh` | "All checks passed.": 317 tests pass with none skipped, including the iPhone helper's own tests, and the interface builds. |
| `npm run test:renderer-session` | Passes with a fake phone in the real app window on Windows. |
| Android over USB on Windows | In the tests, ready and unauthorized phones show when ADB gives no USB path, while network phones, emulators and unrecognized paths stay hidden. Linux still needs the path. |
| iPhone 18 | In the tests, an iPhone missing from Apple's usual developer files gets the other version through a tunnel, iOS older than 27 is refused with a reason, and an install that never answers ends after 90 seconds. |
| Release check | `scripts/release-notes.mjs --tag v0.6.1` matches package.json and CHANGELOG.md. |

## 0.6.0 (Windows x64)

| Check | Result |
| --- | --- |
| `bash scripts/check.sh` | "All checks passed.": 316 tests pass with none skipped, including the iPhone helper's own tests, and the interface builds. |
| `npm run test:renderer-session` | Passes with a fake phone in the real app window on Windows and Linux. |
| Interface with a simulated iPhone | In a browser, a gate to gate flight and wandering start from the interface, and a recorded track loads with the travel mode it was saved with. A running flight keeps **Realistic motion** on and says why, and a track shorter than 20 km is refused in Fly. No page errors. |
| Drive times | On 30 Chicago routes, the middle estimate is 0.98 of the median taxi time between 8 and 10 pm on weekdays (City of Chicago taxi trips, March to May 2025), up from 0.72 before. Late morning and midday taxis take longer: 0.81. Downtown routes still come out about 10% short and crosstown streets with fewer lights about 25% long. |
| Rush hour | A Chicago drive from Midway Airport to Willis Tower is estimated at 26 min in light traffic, 30 at 8:30 am and 34 at 5:30 pm on a Wednesday. Over 40 simulated drives on each of 4 routes, playback stays within 4% of the estimate at 5 pm. The hourly figures are averages from Chicago and New York taxi trips; one drive can differ a lot, and O'Hare to the Loop at 7 am is far slower in the taxi data than here. |
| Leave at and arrive by | In a browser with a simulated iPhone, a route scheduled for the next minute sent its first location within a second of that time and none before. A time too soon to reach is refused with the time you would have had to leave. Tests cover a phone that is missing at the start, a computer that sleeps through it, cancelling and restoring. |
| Geoapify traffic | Checked against responses in Geoapify's documented format. |
| Bike times | Checked against the median Divvy member ride on 16 station pairs in April 2026. Most estimates are still a little short. |
| README pictures | Taken in the real app window on Windows with a simulated iPhone, separate settings and public landmarks. Planning, a drive, a trip with four legs, a gate to gate flight, **Arrive by** and **Check my setup** all worked there. **Find flights** found a real plane on the ground in Los Angeles. |
| Real phone | The user tried 0.6.0 on an iPhone from Windows, running from source, and reported that it works well (December 2026). |
| Release check | `scripts/release-notes.mjs --tag v0.6.0` matches package.json and CHANGELOG.md. |

## 0.5.2 (Windows x64)

| Check | Result |
| --- | --- |
| `bash scripts/check.sh` | "All checks passed.": 225 unit tests pass, including the 40 iPhone helper tests, and the interface builds. |
| `npm run test:renderer-session` | Passes with a fake phone on Electron 44.13.3, now including a failed switch that explains itself above the open window. |
| Browser preview | Settings shows the Tailscale and Nord Meshnet notes for iPhone and Android. No page errors. |
| Refused input | Latitude 999 is refused. Addresses outside the range Tailscale and Meshnet use, such as 192.168.1.20, are refused (covered by unit tests). |
| iPhone helper | Rebuilt without jedi; its own start-up and encryption checks pass on win32-x64. |
| Connection check | On a computer whose Ethernet and Wi-Fi use the same address range as Meshnet, only the NordLynx adapter is accepted. |
| Real phone | Wi-Fi with the screen off: in a first short test from source, an iPhone stopped answering at least once and then answered again, with no reconnect notice user-observed. Over Nord Meshnet, a connection started on Wi-Fi survived the switch to cellular; starting on cellular did not work (December 2026). Nord Meshnet was tried on an iPhone with 0.5.1. |
| Release check | `scripts/release-notes.mjs --tag v0.5.2` matches package.json and CHANGELOG.md. |

## 0.5.1 (Windows x64)

| Check | Result |
| --- | --- |
| `bash scripts/check.sh` | "All checks passed.": 210 unit tests pass, including the iPhone helper tests, and the interface builds. |
| `npm run test:renderer-session` | Passes with a fake phone, now including the switch from Wi-Fi back to USB. |
| Flight times | Phoenix to Burbank takes about 1 hr 26 min after the gate wait, against about 1 hr 28 min on Southwest's schedule (simulated). |
| Failed switches | Simulated tests cover a new connection that fails; the old one keeps holding the location. |
| Real phone | Switching between USB and Wi-Fi user-observed on an iPhone with no visible jump, in a development build (December 2026). |
| Release check | `scripts/release-notes.mjs --tag v0.5.1` matches package.json and CHANGELOG.md. |

## 0.5.0 (Windows x64)

| Check | Result |
| --- | --- |
| `bash scripts/check.sh` | "All checks passed.": 198 unit tests pass, including 35 iPhone helper tests, and the interface builds. |
| `npm run test:renderer-session` | Passes: route plan/start/pause/resume, Wi-Fi prompt and handoff, live-update stability. |
| iPhone helper | Rebuilt for protocol 3 with sslpsk-pmd3 1.2.2; its own Tailscale encryption check passes on win32-x64. |
| Refused input | Addresses outside Tailscale's ranges, such as 192.168.1.20, are refused (covered by unit tests). |
| Real phone | iPhone over Tailscale user-observed working with the phone on Wi-Fi, in a development build (December 2026); the helper was connected to the phone's Tailscale address. It couldn't connect on cellular alone. |
| Release check | `scripts/release-notes.mjs --tag v0.5.0` matches package.json and CHANGELOG.md. |

## 0.4.0 (Windows x64)

Tagged but never published as a download: the Apple chip Mac build couldn't get a machine on GitHub.

| Check | Result |
| --- | --- |
| `bash scripts/check.sh` | "All checks passed.": 195 unit tests pass and the interface builds. |
| `npm run test:renderer-session` | Passes: route stops, plan/start/pause/resume, Wi-Fi prompt and handoff, live-update stability. It uses a fake phone and doesn't cover Fly. |
| Browser preview | Fly shows its cruise speed, gate wait and offline planning note, Keep travel believable is on by default, and Follow phone location explains itself when no phone holds a location. No page errors. |
| Refused input | A flight between two stops about 3 km apart is refused with "Flight stops must be at least 20 km apart." |
| Release check | `scripts/release-notes.mjs --tag v0.4.0` matches package.json and CHANGELOG.md. |

## 0.3.2 (Windows x64)

| Check | Result |
| --- | --- |
| `npm test` | All 186 unit tests pass, including the iPhone helper's new `update` method (26 sidecar tests). |
| `npm run test:renderer-session` | Passes on Electron 44.7.0: route plan/start/pause/resume, Wi-Fi prompt and handoff, live-update stability. |
| iPhone helper | Rebuilt for protocol 2; `scripts/check-resources.mjs` passes for win32-x64. |
| GPX import | A 60,000-point zigzag track with repeated timestamps imports in about 1 second (was about 246 seconds). |
| Real phone | iPhone over Wi-Fi user-observed working in a development build (October 2026). |
| Release check | `scripts/release-notes.mjs --tag v0.3.2` matches package.json and CHANGELOG.md. |

## 0.3.0 (Windows x64)

| Check | Result |
| --- | --- |
| `npm test` | All 182 unit tests pass. |
| `npm run test:renderer-session` | Passes: route plan/start/pause/resume, Wi-Fi prompt and handoff, live-update stability. |
| Packaged smoke | Passes; a connected phone was discovered, both runtimes available, live search and Valhalla planning work. |
| Real phone | The user installed the build and confirmed it works with their phone (October 2026). |
| Release check | `scripts/release-notes.mjs --tag v0.3.0` matches package.json and CHANGELOG.md. |
| Installer | `Wraith-0.3.0-win-x64.exe`, 153.9 MB (local build). SHA-256 `c192ba6916bb5e278b9bd7ac437d5a71b01cbe52ef1ef4d2791c23fe5dc10d5d`. The CI build's hash will differ. |

## 0.2.1 (Windows x64)

| Check | Result |
| --- | --- |
| `npm test` | All unit tests pass. |
| `npm run test:renderer-session` | Passes: live-update stability, route plan/start/pause/resume, Wi-Fi prompt and handoff. |
| `npm run test:native` | Passes with read-only discovery, live search and live Valhalla planning. |
| Theme switching | Dark, light and system switch in both directions with no main-process errors. |
| Windows title bar | Caption buttons draw inside Wraith's title bar in the theme colour; no native title bar. |
| Packaged smoke | Passes; a connected iPhone was discovered and both runtimes reported available. |
| Installer | `Wraith-0.2.1-win-x64.exe`, 146.7 MB; app archive 1.5 MB (was 24.3 MB). SHA-256 `a370f20707436232d3cf97f78305ee68538953477f5a09724a9f14170ecefab1`. |

## 0.2.0 (Windows x64)

| Check | Result |
| --- | --- |
| Unit tests | 157 pass, including route planning and fallback, motion, saved routes and GPX. |
| Renderer session | Passes in about 12 seconds after the test window was made visible. |
| Native smoke, development and packaged | Passes; the packaged app discovered a connected iPhone and both runtimes reported available. |
| Live routing | Valhalla routes plan in the real app; OSRM fallback is covered by tests. |
| Realistic motion, simulated | A 20-mile Chicago drive took 28 minutes with a median of 6 mph over posted limits. A 2.4-mile downtown route averaged 7.4 stops of about 13 seconds over 50 runs. |
| Installer | `Wraith-0.2.0-win-x64.exe` built with NSIS; the published asset's SHA-256 matches the local build. |
| Real device | Set location, route playback and the after-arrival flow user-observed on an iPhone (iOS 27.0.1) over USB. |

Earlier versions (0.1.x) were validated on macOS Apple Silicon and through GitHub Actions
native builds; see the git history of this file for those records.
