# Hardware acceptance matrix

The implementations cover iPhone and Android from Windows, macOS and Linux. No physical phone
test is claimed until an operator records the actual devices and results below.

| Host | Phone | Transport | Acceptance status |
| --- | --- | --- | --- |
| Windows x64 | iPhone, iOS 17.4+ | USB | Wraith 0.2.0: Set location, realistic route playback and arrival unlock user-observed with iOS 27.0.1 (October 2026). Restore not recorded. Unreleased build after 0.2.1: natural drift, wander mode and notifications user-observed working (October 2026). |
| Windows x64 | iPhone, iOS 17.4+ | Wi-Fi | Development build of 0.3.2: Wi-Fi user-observed working (October 2026). Before 0.3.2, every route, wander and drift step ran a two-second Wi-Fi search, so routes paused themselves. |
| Windows x64 | iPhone, iOS 17.4+ | Tailscale | Development build of 0.5.0: Set location user-observed working with the iPhone on Wi-Fi; the helper's connection went to the phone's Tailscale address (December 2026). It couldn't connect on cellular alone. A different Wi-Fi network from the computer's is untested. iOS version, phone restart and Restore not recorded. |
| Windows x64 | iPhone, iOS 17.4+ | Nord Meshnet | Version 0.5.1, one iPhone with iOS 27.2.1: switching from USB to Wi-Fi with a location set user-observed working, and the helper's connection went to the phone's Meshnet address (December 2026). In the iPhone's NordVPN app it failed with VPN bypass prevention on, and failed again with Stay invisible on LAN on; it worked with both off. Post-quantum encryption was off throughout. The connection was also live with only Meshnet on and the VPN disconnected on the computer. Version 0.5.2 from source: a connection started on Wi-Fi was user-observed surviving the switch to cellular, with updates still acknowledged; starting on cellular did not work (December 2026). How long it lasts on cellular, with the phone locked or away from home, is not known. Phone restart and Restore not recorded. |
| Windows x64 | iPhone, iOS 17.4+ | Switching between USB and Wi-Fi, Tailscale or Nord Meshnet while a location is held | Development build of 0.5.1: switching user-observed with no visible jump to the real location (December 2026). Version 0.5.1: USB to Wi-Fi over Nord Meshnet user-observed connecting (December 2026); whether the phone kept its location throughout was not recorded. Direction in the first test, iOS version and whether a route was running not recorded. Simulated tests cover both directions, a running route and failed switches. |
| Windows x64 | iPhone, iOS 17.4+ | Wi-Fi with the screen locked | Version 0.5.1 over Nord Meshnet, on battery: the phone went silent for 7 to 34 seconds at a time and each time the session ended, then reconnected 8 to 10 seconds after the phone answered again (December 2026). Plugged into the computer, with Wraith still on Wi-Fi, it was user-observed not dropping; a wall charger was not tried. No jump to the real location was seen, but Find My reported the phone as not responding when the connection dropped, so what the phone reported during a drop is not confirmed. Version 0.5.2 from source, first short test (about two minutes when reported) with the screen off: the phone stopped answering at least once and then answered again, with no reconnect notice user-observed (December 2026). So the longer wait worked, but the request to stay awake does not prevent every silence. Longer sessions, iOS version, and whether the phone was on battery not recorded. |
| Windows x64 | Android 8.0+ | USB | Not device-tested |
| Windows x64 | Android 8.0+ | Wi-Fi, Tailscale, and switching between USB and Wi-Fi | Not device-tested. Simulated tests cover switching both ways with a running route, finding the phone again after a drop or restart, and the Tailscale fallback. |
| Any | Android 8.0+ | Speed, direction, accuracy and flight altitude | Not device-tested. Checked against the Appium Settings 8.0.9 source and simulated tests only. |
| Any | iPhone or Android | **Check my setup** | Not device-tested. Simulated tests cover each result, and the button and its results in the real window with a fake phone. |
| macOS Apple Silicon / Intel | iPhone, iOS 17.4+ | USB | Version 0.1.5: Apple Silicon Set and sustained command acknowledgements user-observed with iOS 26.6; Restore not recorded. Not yet re-tested with 0.2. Intel untested. |
| macOS Apple Silicon / Intel | Android 8.0+ | USB | Android 14 emulator helper flow passed; physical USB remains untested. |
| macOS Apple Silicon / Intel | iPhone or Android | Wi-Fi, Tailscale or Nord Meshnet | Not device-tested |
| Linux x64 | iPhone or Android | Any | Not device-tested |

For each cell, record host/phone versions, chipset, cable, helper/runtime versions,
target phone application, test date and operator.

1. Clean install: appropriate installer includes both runtime families.
2. No phone: map/search/saved places work; apply cannot run.
3. Plug in with **USB** chosen: only USB devices are listed; Wi-Fi/ADB TCP devices are excluded.
4. Locked or untrusted phone: actionable setup status, no false success.
5. Preparation: driver/trust/developer/helper prompts are understandable.
6. Set a known point and verify it in the chosen phone app.
7. Keep a fixed point active for at least 15 seconds, then change it and verify the second point in the phone app. Check that desktop acknowledgement/readback updates do not falsely claim an app-level GPS result.
8. Stop and confirm the phone resumes real location; note cache delays.
9. Unplug while active: state becomes waiting/unverified, not restored. Pressing Restore while unplugged cancels automatic reconnection.
10. Replug during the same Wraith process: with automatic recovery enabled, the exact same phone resumes the last applied target. An uncommitted preview pin must not replace it. Restore still works on that exact phone and prevents later automatic reapplication.
11. Normal quit while connected: restoration attempted before exit.
12. Force-quit and relaunch: recovery remains visible and requires manual Retry or Restore. A sidecar failure during the same running Wraith process may recover automatically; verify device and target identity.
13. Laptop sleep/wake and phone lock/unlock do not produce false state claims.
14. Two phones connected: only the explicitly selected serial changes.
15. Failed or slow search: coordinates/pins remain usable; no infinite spinner.
16. Offline first-time iOS image download: preparation error is actionable.
17. Repeated start/stop: no orphan helper processes, automatic resume after Restore, or automatic resume after restarting Wraith.
18. Healthy iPhone session across repeated discovery polls: fresh DVT acknowledgements keep the selected connection ready and Update usable; confirm an actual disconnect is still detected.
19. Restore during automatic reconnection: the retry is cancelled, pending recovery finishes before clear, and a late acknowledgement does not reactivate the session.
20. Connect a different ready USB phone while the saved session is `unknown`,
    `waiting`, or `error`: Wraith discards the old recovery record, cancels its retry,
    and allows Prepare/Set on the new phone without sending Restore to the old phone.
    Confirm the old phone is described as potentially retaining its simulated location.
    If the old phone dropped off Wi-Fi and Wraith is still retrying it, Wraith keeps waiting
    for it instead, until Restore.
21. Repeat the replacement check while the old session is `active`, `applying`,
    `reconnecting`, or `stopping`: Wraith keeps that session and does not silently
    switch phones. Reconnect the same phone and confirm its unresolved record is kept.

Do not use a successful desktop command alone as the pass criterion for a target
application. Android mock-location detection and iOS app behavior are application-specific.

## Simulator results, version 0.1.5, 2026-09-13

- **Android emulator on macOS:** passed the real adapter/helper flow through a
  test-only bypass of Wraith's production USB filter: install and prepare Appium
  Settings, set and read back San Francisco, update and read back New York, then
  stop both services. The temporary helper was uninstalled afterward.
- **iOS Simulator on macOS:** an iOS 26.3 iPhone 17 Pro simulator was booted while
  Wraith USB discovery returned no devices. This is expected because the simulator
  does not expose the usbmux/DVT connection used for physical iPhones.
- **Windows:** no Windows VM or installer is available on this host. Nesting a
  phone simulator would not exercise Windows USB drivers or Wraith's USB-only
  transport, so the two Windows rows still require a native Windows x64 host and
  physical phones.
