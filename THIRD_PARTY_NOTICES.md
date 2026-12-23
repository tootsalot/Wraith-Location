# Third-party components

Wraith includes code from Ghost (https://github.com/Blueturboguy07/ghost-location), copyright its contributors, GPL-3.0-or-later; modified by Tootsalot, October 2026.
iPhone over Tailscale is adapted from a pull request to Ghost by rustybubble (https://github.com/Blueturboguy07/ghost-location/pull/5), GPL-3.0-or-later; modified December 2026.

The application code is offered under GPL-3.0-or-later. See LICENSE.
Dependencies retain their own copyright and license terms. No code from iDescriptor,
GeoPort, or LocationSimulator is copied into this application.

| Component | Version | Role | License / source |
| --- | --- | --- | --- |
| pymobiledevice3 | 11.12.4 | iPhone USB and Wi-Fi discovery, developer services, location simulation | GPL-3.0-or-later; https://github.com/doronz88/pymobiledevice3 |
| sslpsk-pmd3 | 1.2.2 | Encryption for the iPhone over Tailscale or Nord Meshnet tunnel | Apache-2.0; https://github.com/doronz88/sslpsk-pmd3 |
| Appium Settings | 8.0.9 | Android mock-location helper APK | Apache-2.0; https://github.com/appium/io.appium.settings |
| Android Platform Tools / ADB | See resources/adb/*/provenance.json | Android USB and Wi-Fi transport | Bundled NOTICE files; https://developer.android.com/tools/releases/platform-tools |
| Electron | 44.13.3 | Desktop runtime | MIT and Chromium third-party notices; https://github.com/electron/electron |
| Leaflet | 1.9.4 | Interactive map | BSD-2-Clause; https://github.com/Leaflet/Leaflet |
| Lucide | See package-lock.json | Interface icons | ISC; https://github.com/lucide-icons/lucide |
| Geologica (via @fontsource-variable/geologica) | 5.3.0 | Interface typeface, bundled locally | SIL Open Font License 1.1; https://github.com/googlefonts/geologica |
| Vite | 8.4.5 | Renderer build tooling | MIT; https://github.com/vitejs/vite |
| electron-builder | 26.18.0 | Installer tooling | MIT; https://github.com/electron-userland/electron-builder |
| PyInstaller | See sidecar/requirements-build.txt | Python runtime packaging | GPL with distribution exception; https://github.com/pyinstaller/pyinstaller |

Appium Settings is bundled unmodified. Its source is available at the pinned v8.0.9
tag in the repository above. The iPhone sidecar imports the pinned upstream package;
Wraith-specific transport selection and lifecycle logic live in sidecar/ios_bridge.py.
The source and build instructions for Wraith are part of this project. When publishing
binaries, accompany them with the matching source, lockfiles, build scripts, dependency
notices, and corresponding-source material required by the bundled licenses.

Apple's developer disk image isn't included with Wraith. The first **Prepare** for an iPhone
downloads it from https://github.com/doronz88/DeveloperDiskImage and asks Apple's signing
service to approve it for that phone.

Map data © OpenStreetMap contributors (ODbL). Map tiles are requested from
https://tile.openstreetmap.org under its usage policy; no offline tile downloads or
prefetching are implemented. Attribution remains visible on the map.

Airport terminals, gates, taxiways and runways ship with Wraith in
resources/airports/airports.bin, so planning a flight looks nothing up online. The file is
a database derived from OpenStreetMap through Overture Maps (https://overturemaps.org) and
is available under the Open Database License (ODbL) 1.0:
https://opendatacommons.org/licenses/odbl/1-0/. © OpenStreetMap contributors, Overture Maps
Foundation. The Overture release is in resources/airports/provenance.json, and
scripts/build-airports.py makes the file and describes its format. The list of airports with
airline flights comes from OurAirports (https://ourairports.com/data/), which is public domain.

Following a real flight uses adsb.lol (https://www.adsb.lol), a community network of ADS-B
receivers, and only when the user presses Find flights or starts a route that follows one.
Positions come from api.adsb.lol and are available under the ODbL 1.0:
https://opendatacommons.org/licenses/odbl/1-0/. Wraith shows "Flights by adsb.lol" on the map
meanwhile. Without a key, adsb.lol allows 500 requests a day for each internet connection.
The list of airports each flight number serves comes from vrs-standing-data.adsb.lol, adsb.lol's
copy of Virtual Radar Server's standing data (https://github.com/vradarserver/standing-data),
which is CC0 1.0.

Place search uses Photon's public demonstration API for moderate, manually submitted
requests. Photon is Apache-2.0; underlying OpenStreetMap data is ODbL. The endpoint is
configurable in Wraith's settings. A public release with significant traffic should
use an appropriately hosted Photon service. The API operator does not guarantee uptime:
https://github.com/komoot/photon#demo-server

The application does not use the public Nominatim search API.

If the user adds their own Geoapify API key, place search and dropped-pin names use
the Geoapify Geocoding API (api.geoapify.com) on explicit request: search text, or a
pin's coordinates, is sent with the user's key. Results are not cached. Wraith shows
"Powered by Geoapify" while a key is set, as the free plan requires, alongside the
OpenStreetMap attribution. Geoapify's terms apply to the user's own account:
https://www.geoapify.com/terms-and-conditions/

Road routing first uses the public Valhalla service operated by FOSSGIS
(valhalla1.openstreetmap.de) on explicit request. Valhalla is MIT-licensed; Wraith does
not bundle its server. Source: https://github.com/valhalla/valhalla
Stop coordinates, then the planned path, are sent to the service when the user plans a
route, and for each walk in wander mode. Fair use only, no uptime guarantee; Wraith spaces requests one second apart.

If Valhalla is unavailable, routing falls back to the public OSRM demo API (car) and the
FOSSGIS OSRM bike and foot servers (routing.openstreetmap.de). OSRM is BSD-2-Clause;
Wraith does not bundle its server. Source: https://github.com/Project-OSRM/osrm-backend
The service uses OpenStreetMap data (ODbL). Stop coordinates are sent to the service
when the user plans a route; playback uses the downloaded geometry locally.
Demo limits: reasonable noncommercial use, at most one request per second, no uptime guarantee.
https://github.com/Project-OSRM/osrm-backend/wiki/Demo-server
