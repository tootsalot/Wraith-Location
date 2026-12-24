# Changelog

## 0.6.2

- Restore your iPhone's real location even while Wraith is busy sending a point or looking for phones. Those could hold up **Restore** and closing Wraith until they timed out. Wraith also gives slow steps enough time, such as the first download of Apple's developer files.
- Keep every iPhone in the list when one of them drops off or answers slowly, and give the search over Wi-Fi more time.
- Show an Android phone over Wi-Fi that still needs you to allow debugging. One that stops answering for a moment now shows as offline and comes back by itself.
- Keep a route able to continue by itself after a **Resume** that failed.
- Keep your settings, places and saved routes as they were when Wraith can't write them to disk, and keep both when two changes happen at once.
- Import GPX files correctly when they have commented-out points, a `>` inside a quoted value, similar attribute names, blank coordinates or points without a time. Damaged files no longer make Wraith hang.
- Follow a real flight to the end when it lands before a receiver heard it clear of its runway, or uses an airport Wraith can't fully map. One bad position no longer throws away the rest of the takeoff, and the list of airline routes is downloaded once a day instead of being unpacked for every search.
- Add as many stops for lights and crossings as intended to drives without traffic light data. There were about a third as many as on foot, so those drives and their estimates get a little longer. Routes with traffic light data are unchanged.
- Keep a bike moving on a road that has a posted limit Wraith doesn't know, and look up the road to a gate again after the service failed once.
- Match roads that Geoapify shows as busy in places far north or south too.
- Ask you to plan again when you change the stops while a route is being planned. The map used to show the old path with the new stops.
- Say so when a **Leave at** or **Arrive by** time passes while the window is open, instead of quietly scheduling it for tomorrow.
- Show the stops right after you import a GPX file with stops, hide the **Wander** settings in **Library**, keep your place while you type how long to stay, and keep the last change when you move two speed sliders quickly.
- Make grey and green text easier to read, show which control has the keyboard focus on the map and the phone list, and shorten long text in the playback bar.
- Import long GPX tracks about four times faster.

## 0.6.1

- Show Android phones connected by USB on Windows. The Android tool Wraith uses doesn't say on Windows that a phone is on USB, so Wraith hid it, even while it waited for you to allow USB debugging.
- Prepare iPhones that are newer than Apple's usual developer files, such as the iPhone 18, which failed with `KeyError: 'ApBoardID'`. Wraith now installs Apple's other version of those files, which isn't tied to a list of models and needs iOS 27 or later. Other iPhones are prepared as before.

## 0.6.0

- Make drives take about as long as real ones in light traffic. City drives came out roughly a quarter to a third shorter than published times, because Wraith drove about 5 mph over every limit and lights cost only a few seconds. Drivers now keep near the limit on freeways and below it on streets, slowest where lights are close together, wait longer at red lights, and sometimes wait for a gap when turning. Playback and the estimated time both change. Bike rides also wait longer at lights. Walks and flights are unchanged. Live traffic is not included.
- Slow drives at busy times of day. City drives now take longer on weekday mornings and afternoons, up to about half as long again on freeways, and a little less at night. The slowdowns are averages from real taxi trips in Chicago and New York, scaled down where roads are less built up, and follow your computer's clock. They don't know about holidays, crashes or today's traffic. The estimate, the arrival time and playback all use them. Turn off **Typical traffic** to drive in light traffic at any hour. Routes saved before this version slow by a middle amount until you plan them again.
- With a Geoapify key, put more of that slowdown on the roads that usually get busy. Planning then uses 2 Geoapify credits for each drive between two stops.
- Add **Leave at** and **Arrive by** above **Start route**, for any time in the next 24 hours. **Arrive by** works out when to leave, with the traffic expected on the way. Wraith must stay open, the computer awake and the phone connected. If the phone isn't ready within 2 minutes of the start, Wraith warns you and doesn't start late. Closing Wraith asks first, then cancels the schedule.
- Show the time you'll arrive next to the travel time, and in the playback bar.
- Show a steadier estimate for drives, rides and walks. It is now the average of 25 simulated trips instead of one, which could be lucky or unlucky with red lights.
- Stop adding made-up red lights to recorded GPX tracks with timestamps, whose speeds already include their stops.
- Continue a route by itself after a lost connection, computer sleep or slow updates. Wraith used to hold the point and wait for **Resume**, which you can't press when you're away. It now waits for three on-time answers in a row, then continues from the held point without skipping ahead. After 10 minutes it waits for **Resume** again. Choose **Stay paused** to stop one route from continuing, or turn off **Continue routes by themselves** in Settings.
- Carry on at the same speed after a gap of up to 30 seconds, instead of starting again from a standstill. A flight always keeps its speed in the air. Routes, flights and wandering all handle drops the same way, and the app and setup guide now explain what happens.
- Keep waiting for a phone that dropped off Wi-Fi when another of your phones appears. Wraith used to forget the first phone's location and route straight away.
- Keep the computer awake while Wraith waits to reconnect a dropped phone. It already did while a location was held or a route was playing, but a drop let the computer go to sleep, so the phone was never picked up again. Restoring lets it sleep normally. Closing a laptop lid, choosing Sleep and restarts for updates still end the connection, and a Windows laptop on battery may go to sleep anyway.
- Warn you when the phone answers late or goes quiet, before the connection drops, and when the computer goes on battery while it holds a location.
- Add **Before you leave** to the connection panel. It says whether your phone is on USB or ordinary Wi-Fi, how steadily it has been answering and whether the computer is on battery, and gives you a way to test cellular before you go.
- Ask before closing Wraith while it holds a location. Closing the window used to restore your real location straight away.
- Fly from gate to gate. When a stop is at an airport, **Fly** now leaves a real gate, taxis along the real taxiways, waits short of the runway, takes off along it, turns on course, lines up with a runway to land and taxis to a gate. Drop a stop on or beside a terminal to use a gate there; the route shows the gate, terminal and runways it picked. Flights still take about as long as an airline schedule. The maps cover about 4,100 airports, 947 of them with gates, and ship with Wraith, so nothing is looked up online. Where an airport has too little mapped, taxiing is a straight line as before. Wraith doesn't know the wind, so it picks the long runway that best fits the flight's direction.
- Follow a real flight. On a Fly route, or a trip with one flight, between two airports Wraith has maps for, turn on **Follow a real flight**, then find a plane leaving on that route or type a flight number. Your phone waits at the gate until the plane has taken off, taxis to the runway it used, flies its actual path a few minutes behind it, and taxis to a gate after it lands, even when it lands somewhere else. While no receiver hears the plane, Wraith carries on toward the destination and closes the gap slowly afterwards. **Fly without the real plane** flies the route the usual way if it never shows up. In a trip, Wraith starts listening up to two hours before you reach the gate, and a plane that lands somewhere else ends the trip there. If Wraith closes on the way, **Continue** carries on without the real plane. Positions come from adsb.lol, which needs no account or key but limits daily requests.
- Plan trips that mix walking, driving, cycling and flying. Choose how to travel between each pair of stops under **Route**, and set how many minutes to **Stay** at a stop, such as 20 minutes for coffee. Wraith plays the whole trip in one go, walks to the terminal for a flight, and saves it in **Library** like any route. Routes can now have up to 24 stops instead of 12. Saved trips need this version; older versions skip them.
- Add **Park and walk** to a drive. It finds a car park or side street within 300 m of both ends and turns the drive into a walk to the car, the drive and a walk from the car. Move the parking stops if the car is somewhere else. It asks the same Valhalla service that plans routes, and only when you press it.
- Offer to continue a route or trip that was playing when Wraith closed. **Continue** puts the phone back where it stopped; nothing moves until you press it.
- Save a recorded GPX track with the travel mode you chose, and bring that mode back when you load it. It used to play in whichever mode was selected at the time.
- Slow down a route or wander that is already moving when you turn on **Keep travel believable**. The slider showed the lower speed, but the phone kept the old one.
- Refuse to fly a recorded track shorter than 20 km, as planned flights already do.
- Keep **Realistic motion** on, and say why, when a flight refuses to turn it off. The switch used to show off while the flight carried on as before.
- Make **Wander** match **Route**: Wraith remembers its radius, **Resume wandering** waits until the phone is ready, the centre button follows the moving phone, and messages say wandering instead of route.
- Call the setting **Keep travel believable** in every message. Some called it Travel guardrails, which isn't the name of a switch.
- Add **Check my setup** to the connection panel. When Wi-Fi, Tailscale or Nord Meshnet won't connect, it looks for the usual mistakes and says what to fix: the computer's address saved instead of the phone's, an address that belongs to another phone, Meshnet or Tailscale turned off, both running at once, an iPhone on cellular, or a network that keeps devices apart. It changes nothing on your phone, and lists the NordVPN settings it can't see.
- Rewrite the Wi-Fi part of the setup guide. It starts with which connection to use, gives Tailscale and Nord Meshnet their own steps, and explains each result of **Check my setup**.
- Correct outdated or misleading text in the app, README and setup guide: how to add stops, when to unplug, which Windows app an iPhone needs, where the Apple chip Mac installer is, and which online services the first iPhone setup uses.

## 0.5.2

- Hold a location on an iPhone over Wi-Fi while its screen is off. On battery, a locked iPhone soon turns its Wi-Fi off to save power, which ended the connection. Wraith now asks the iPhone to stay awake for as long as it holds a location over Wi-Fi. The screen should still lock, but the battery will drain faster. Wraith also waits 30 seconds instead of 5 for a phone that goes quiet, and says so in the window. If the phone stays quiet for longer, Wraith reconnects when it answers, as before. In a first short test on one iPhone from Windows, the phone still went quiet at least once with its screen off, but the connection held.
- Say why a switch between USB and Wi-Fi failed. The message used to appear behind the open window, so a failed switch looked like it was still checking. It now shows on top and stays in the window until you try again.
- Cover **Nord Meshnet** as well as Tailscale in Settings, messages and the setup guide, so you can keep NordVPN on an iPhone while Wraith uses Wi-Fi. The computer only needs Meshnet on, not the VPN connected. Save the iPhone's Meshnet address, keep Tailscale off, and turn off **Post-quantum encryption**, **Stay invisible on LAN** and **VPN bypass prevention** in the iPhone's NordVPN app. Tried on one iPhone from Windows. The iPhone must be on Wi-Fi to connect. In one test, a connection started on Wi-Fi kept working after the phone switched to cellular, but how long that lasts isn't known yet.
- Use a saved iPhone address only through Tailscale's or Meshnet's own network adapter, or on Mac and Linux a VPN-type one. Some networks, such as apartment Wi-Fi, hand out addresses in the same range, so Wraith could take one of those for Tailscale or Meshnet and contact someone else's device.
- Stop sooner, with a reason, when an iPhone answers at its saved address but its developer services don't. Wraith used to wait up to 45 seconds for them and then report only a timeout.
- Give Android phones more than coordinates. Routes, wandering and flights now also send your speed and direction of travel, flights send an approximate altitude while in the air, and a held place reports that it is standing still. Accuracy follows the **Natural drift** setting. Pausing a route tells the phone it has stopped. iPhones accept only coordinates, so nothing changes there.
- Find an Android phone again over Wi-Fi by itself. Wraith remembers the last address your phone used and retries it every 15 seconds while **Wi-Fi** is chosen, so a dropped connection or a restarted computer no longer means entering the address again. If another phone answers there, Wraith disconnects and stops asking.
- Add Android to **Phone over Tailscale or Nord Meshnet** in Settings (experimental), for Wi-Fi that keeps devices apart. Save the phone's Tailscale address, connect by USB and choose **Switch to Wi-Fi**. Wraith uses that address only through the same kind of adapter as for an iPhone. If it doesn't answer, Wraith tries ordinary Wi-Fi.
- Fix held places on Android phones without Google Play Services possibly being marked as disconnected when natural drift moved less than a metre.
- Make installing, updating and uninstalling Wraith faster, most of all on Windows. The iPhone support included about 5,500 small files from jedi, a code completion library Wraith never uses. Leaving it out cuts the Windows app from about 7,170 files to 1,620.
- Build the installer for Macs with an Apple chip again. GitHub is short of machines for it, so it is now built separately and can join a release later than the other installers instead of holding them up.
- Update Electron to 44.13.3, and the build tools, for their security fixes.

## 0.5.1

- Switch between USB and Wi-Fi in either direction without restoring your real location first. The new connection takes over the location before the old one closes, so an iPhone should no longer drop back to its real location while the switch to Wi-Fi is under way. A running route pauses during the switch and carries on from the same point. If the new connection fails, the old one keeps holding the location.
- Pick up a phone on the other connection after a cable is unplugged or Wi-Fi drops. Choosing USB or Wi-Fi used to be blocked until you restored, which a disconnected phone couldn't do.
- Show how much of a planned route's time is waiting, such as "Includes about 3 min waiting at lights and crossings". Flights split the total into the gate wait and the time after it, so you can compare the second part with an airline schedule. Flight totals now use the middle of the random gate and runway waits instead of one random pick, so they are usually closer to the real trip.
- Make flights take about as long as real ones. They were roughly half an hour too short after the gate wait. Planes now wait 10 to 20 minutes in line for takeoff, climb and approach more slowly, and wait 2 to 8 minutes for a free gate after landing. Phoenix to Burbank takes about 1 hr 26 min after the gate wait instead of 1 hr, against about 1 hr 28 min on Southwest's schedule.
- Count down the wait in the playback bar while a flight is at the gate, in line for takeoff or waiting for a gate after landing, such as "At the gate, 52 min left".

## 0.5.0

- Add **iPhone over Tailscale** in Settings, an experimental option for Wi-Fi that keeps devices apart, such as apartment or campus networks. Save your iPhone's Tailscale address, connect by USB once and choose **Switch to Wi-Fi**; Wraith then tries Tailscale first and ordinary Wi-Fi second. **The iPhone must be on Wi-Fi: cellular alone doesn't work.** Nothing changes unless you save an address.
- Leave out the installer for Macs with an Apple chip for now, because GitHub has had no free machine to build it. [Wraith 0.3.2](https://github.com/tootsalot/Wraith-Location/releases/tag/v0.3.2) is the latest version for those Macs.
- Include everything in 0.4.0 below: **Fly**, **Keep travel believable** and **Follow phone location**. That version was tagged but never published as a download.

## 0.4.0

- Add **Fly** to route planning. Each leg between stops is one flight along the shortest path over the globe, planned on your computer with no online request. With **Realistic motion** on, every flight waits at the gate for at least your **Gate wait** (45 minutes by default) plus a random extra of up to 40%, taxis, holds short for a random 30 seconds to 2 minutes, takes off, climbs, cruises near your **Cruise speed** (520 mph by default), descends, lands and taxis in, and the playback bar shows the current phase. Stops must be at least 20 km apart.
- Add **Keep travel believable** in Settings, on by default. It keeps walks at or below 4.5 mph, drives at 18 mph or more and flights between 450 and 560 mph, makes flights wait at least 30 minutes at the gate, and refuses to jump a held phone more than 1 km at once. Turn it off to set any speed or place, with a warning instead. **New route from here** now shows whenever your phone holds a place, so you can travel to the next spot instead of jumping.
- Add **Follow phone location** under the map's crosshair. It keeps the map on the location your phone is getting from Wraith as it moves, until you turn it off.

## 0.3.2

- Fix routes, wander mode and natural drift on an iPhone over Wi-Fi. Each once-a-second step searched the network for the phone again, which takes two seconds over Wi-Fi: routes paused themselves straight away, and a held place could drop its connection when one search missed the phone. Steps now go straight to the live connection. Over USB this also stops a fresh device handshake every second while a place is held.
- Fix GPX imports that could freeze Wraith for minutes. Tracks that zigzag or jitter in place, or whose timestamps never advance, now import in about a second.
- Starting a route or wander mode no longer adds its start point to Recent places.
- Show trip times such as "2 hr 0 min" instead of "1 hr 60 min".
- Remove backslashes from suggested GPX export file names.
- Update Electron to 44.7.0.

## 0.3.1

- Never save a Geoapify key in plain text. Keys are written to disk only when encrypted with the system's secure storage (Keychain, DPAPI, or a Linux keyring). Without secure storage, a key works until you quit but isn't saved. A key that 0.3.0 saved without encryption is encrypted when Wraith opens, or removed from disk if secure storage still isn't available.

## 0.3.0

- Add optional Geoapify keys. Paste your own free key under **Free API keys** in Settings; Wraith tests it, then stores it encrypted with the system's secure storage. With a key, place search uses Geoapify (falling back to Photon) and dropped pins get a real address when set or saved. Settings shows roughly how many of the 3,000 daily credits have been used, warns at 80%, and switches to the free services at the limit or on a rate limit. "Powered by Geoapify" appears on the map and under search results while a key is set. See `docs/api-keys.md`.
- Add natural drift for held places: the reported location wanders slowly by a few metres around the exact spot, like real GPS. Choose Off, Subtle (default) or Normal in Settings. It also applies at a route's destination after arrival.
- Add wander mode: walk real footpaths between random spots inside a circle, lingering 30 seconds to 3 minutes at each, with an adjustable radius and walking pace. Falls back to straight lines when routing is unavailable.
- Add desktop notifications for route arrival, a phone needing attention, a route pausing itself and a phone reconnecting, each with its own switch plus a master switch. Shown only when Wraith isn't the active window.
- Restart drift after switching a held place to Wi-Fi.
- Resolve six Dependabot alerts in build tools (shell-quote, source-map-js, brace-expansion, http-cache-semantics).
- Add `.env.example` for local development keys.
- Add Linux x64 builds as an AppImage and a .deb, with Linux setup checklists for iPhone and Android. The .deb recommends usbmuxd and Android's USB rules.
- Detect the computer automatically, so first-run setup only asks which phone you use.
- Explain how to fix a missing usbmuxd (iPhone) or missing USB rules (Android) on Linux.
- Build Windows, Mac and Linux installers on GitHub, and create a draft release with checksums when a version tag is pushed.
- Reopen a held place at its exact spot rather than wherever natural drift had moved it.
- Don't show a "Phone needs attention" notification while Wraith is quitting.
- Identify Wraith to search, routing and Geoapify with the real app version, read from the build.

## 0.2.1

- Fix a main-process error dialog when switching between dark and light themes on Windows.
- Use Windows' own caption buttons inside Wraith's title bar, replacing the separate native title bar.
- Ignore map clicks while a route is running, so the hidden place pin no longer moves.
- Stop packaging the source of libraries that are already bundled into the interface: the app archive drops from 24 MB to 1.5 MB.
- Read the version shown in Settings from the build, and reserve title-bar space for window buttons only on macOS.
- Rename the remaining internal identifiers and environment variables to Wraith (`WRAITH_*`), and move the project to tootsalot/Wraith-Location.

## 0.2.0

- Redesign the interface (Spectral): dark and light themes that follow the system, with a choice in Settings; a focused side panel; the phone in a title-bar menu; saved places and routes in a Library; and a playback bar showing speed, speed limit, traffic lights ahead, time left and Restore.
- Fix Set location being disabled for phones connected over Wi-Fi.
- Fix map overlays drawing over the phone menu and search results, and the selected pin covering route stop markers.
- Repaint less: icons are re-scanned only when new ones render, and closed dialogs no longer re-render every second.
- Make the renderer test reliable by showing its window, so screenshots no longer hang.
- Rename the app to Wraith, with a new icon and app identity.
- Make traffic-light stops less frequent and shorter: about one red in four, usually 5 to 15 seconds, fewer reds just after stopping, and one light per junction.
- Unlock route planning, saved routes and Fixed location after a route arrives. The phone keeps holding the destination, and **New route from here** starts the next route at the current point.
- Add Drive, Bike and Walk modes with a per-mode top-speed slider that can change while a route runs.
- Add realistic motion, on by default: posted speed limits (about 5 mph over for drivers), smooth acceleration and braking, slowing for corners, traffic-light stops, pace variation and correlated GPS drift. Turning it off gives exact constant-speed playback.
- Plan with the FOSSGIS Valhalla service for speed limits and traffic signals, falling back to OSRM.
- Click the map to add stops; drag (or Alt+arrow) to reorder; drag markers to move stops. Search results add stops directly in Route mode.
- Save routes with their full path, and import/export GPX. Timed GPX tracks replay at their recorded speeds.
- Fix first-run setup reopening on every launch: settings now load before the window opens.
- Remember **Stay on USB** for the Wi-Fi switch prompt across launches.

## 0.1.7

- Offer Switch to Wi-Fi after a working USB session when the computer has an active Wi-Fi interface.
- Replace the active-session connection lock with a same-phone handoff that carries the current point and resumes a running route.
- Keep USB active during wireless discovery; try USB recovery if the new Wi-Fi session fails.
- Add USB-assisted Android Wi-Fi setup and keep manual Android 11+ pairing available.
- Add handoff, recovery, host-network and renderer regression coverage. Physical Wi-Fi handoff still needs device validation.

## 0.1.6

- Add explicit USB and same-network Wi-Fi connection modes on Mac and Windows.
- Enable trusted iPhone Wi-Fi connections after a one-time USB setup; iOS 17.4+ required.
- Pair Android 11+ using Wireless debugging, with separate pairing and connection ports.
- Preserve Android phone identity across changed Wi-Fi ports and reject reused addresses belonging to another phone.
- Keep fixed-location refreshes and one-second route updates over Wi-Fi; pause routes on connection loss.
- Add guided setup, pairing-code cleanup, transport and UI tests. Physical Wi-Fi validation remains pending.

## 0.1.5

- Plan driving routes through 2 to 12 ordered map/search stops using OSRM and OpenStreetMap roads.
- Move along the full road geometry at 45 mph, sending a coordinate update every second from the Electron main process.
- Add a route line, moving location dot, distance, remaining time, Pause, Resume, and destination hold.
- Pause motion on disconnect, sleep, or delayed USB writes. Same-phone reconnect holds the last attempted point until explicit Resume; Restore cancels playback.
- Reuse the live iPhone connection and Android helper for moving targets without repeating setup every second.
- Add route geometry, timer, lifecycle, adapter, renderer, and real routing-service checks. These do not establish physical phone behavior.

## 0.1.4

- Add a first-run survey for Mac/Windows and iPhone/Android, with a focused USB
  setup checklist for each of the four combinations.
- Save the selected setup locally and make it available again from Setup and Settings.
- Replace the dense green studio interface with a larger, neutral map-first layout,
  restrained glass controls, standard icons, system typography, and clearer status text.
- Exercise all four setup guides in the isolated native smoke test without sending
  phone location commands.

## 0.1.3

- Accept Android 14's nonzero `am stopservice` result only after `dumpsys`
  confirms that both location services stopped.
- Allow Google's official 32-bit Windows `adb.exe` on Windows x64 while keeping
  the bundled Windows iPhone sidecar check strictly x64.
- Verify the real Android adapter and Appium Settings helper on an Android 14
  emulator with two location targets, helper readback, and cleanup. This is
  component coverage; physical USB acceptance still requires an Android phone.

## 0.1.2

- Automatically discard an unresolved `unknown`, `waiting`, or `error` recovery
  record when a different usable USB phone is discovered, allowing the new phone
  to be prepared and have a location set without manual journal cleanup.
- Cancel pending retries and reset the old adapter transport when that record is
  discarded. Wraith does not send Restore to the absent old phone, which may retain
  its simulated location until it is restarted or restored separately.
- Keep `active`, `applying`, `reconnecting`, and `stopping` sessions protected from
  automatic replacement.

## 0.1.1

- Reassert the fixed iPhone location on a one-second loop with awaited DVT command acknowledgements; show acknowledgement time and count without claiming a phone-app GPS measurement.
- Preserve a healthy iPhone connection during discovery polling while fresh acknowledgements continue. Android's helper emits timestamped fixes every two seconds; desktop status identifies helper readback separately.
- Recover the same device and applied target after USB replug within the same running Wraith process. Allow same-phone retry and target updates after a connection failure; application restart still requires manual Retry or Restore.
- Make Restore cancel automatic reconnection, including while offline or recovery is pending, and preserve focused controls during state updates.

These are implementation changes validated with software checks and controlled
transports. They do not establish physical Set/Update/Restore behavior or
phone-app compatibility; see `docs/hardware-test-matrix.md`.
