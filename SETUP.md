# Wraith setup guide

Wraith runs on your computer and sends simulated locations to a phone over a USB data cable or the same Wi-Fi network. It is free and open source. No Wraith account, API key, subscription, jailbreak, or root is needed.

**In short:** install Wraith, connect the phone with a cable, choose **Prepare**, pick a place and choose **Set location**. Wi-Fi comes after that works.

- [Download and open](#download-and-open)
- [Connect by USB](#connect-by-usb), for every computer and phone
- [Set one location](#set-one-location)
- [Follow a road route](#follow-a-road-route)
- [Leave at a time or arrive by one](#leave-at-a-time-or-arrive-by-one), and typical traffic
- [Follow a real flight](#follow-a-real-flight)
- [Plan a trip](#plan-a-trip) that mixes walking, driving, cycling and flying
- [Connect over Wi-Fi](#connect-over-wi-fi), including Tailscale and Nord Meshnet
- [If something goes wrong](#if-something-goes-wrong)
- [Privacy and tested scope](#privacy-and-tested-scope)

## Download and open

Download the installer for your computer from the [latest release](https://github.com/tootsalot/Wraith-Location/releases/latest). Linux builds are untested on real phones, and so are Mac builds since 0.1.5.

| Your computer | Installer |
| --- | --- |
| Mac with an Apple chip (M1 or newer) | `Wraith-0.6.0-mac-arm64.dmg`. A new release may get this file later than the others; until then, use the one from an [earlier release](https://github.com/tootsalot/Wraith-Location/releases) |
| Mac with an Intel processor | `Wraith-0.6.0-mac-x64.dmg` |
| Windows PC with an Intel/AMD 64-bit processor | `Wraith-0.6.0-win-x64.exe` |
| Ubuntu or Debian, 64-bit | `Wraith-0.6.0-linux-amd64.deb` |
| Other Linux, 64-bit | `Wraith-0.6.0-linux-x86_64.AppImage` |

On Mac, **Apple menu → About This Mac** identifies the chip. On Windows, look at **Settings → System → About → System type**. Windows ARM and ARM Linux are not release targets. Native builds are checked on macOS 15, Windows Server 2025 and Ubuntu 24.04; other OS versions have not been rehearsed.

**Mac:** open the DMG, drag **Wraith** into **Applications**, then open it from Applications. The app is unsigned and not notarized. If macOS blocks the launch, check **System Settings → Privacy & Security → Open Anyway**. If it instead reports the app as damaged, first compare the download with `SHA256SUMS.txt` on the release page and download it again if the checksum differs. For a matching download that you choose to trust, the scoped command below removes its quarantine flag; it does not sign the app or verify its safety:

```sh
xattr -dr com.apple.quarantine /Applications/Wraith.app
```

**Windows:** run the EXE and follow the installer. The release is unsigned. If SmartScreen shows **Windows protected your PC**, inspect the file and publisher warning; use **More info → Run anyway** only if you choose to trust this download. A managed computer may block unsigned apps.

**Linux (64-bit Intel/AMD):** on Ubuntu, Debian or a distribution based on them, install the .deb with `sudo apt install ./Wraith-<version>-linux-amd64.deb`; apt also installs the recommended iPhone and Android USB packages. On other distributions, use the AppImage: make it executable (`chmod +x Wraith-*.AppImage`) and run it. AppImages need FUSE 2 (`libfuse2`, or `libfuse2t64` on Ubuntu 24.04). If the AppImage won't start on Ubuntu 24.04 or later, use the .deb, which sets up the permissions Ubuntu requires for Wraith's built-in browser sandbox.

The installer includes ADB, the iPhone runtime, and the Android location helper. You do not need Node.js, Python, Xcode, Android Studio, or Appium Server to use it.

## Connect by USB

On first launch, choose your computer and phone, complete the matching checklist, and select **Continue to map**. The **?** button in the title bar opens the checklist again, or the connection panel while **Wi-Fi** is chosen. To see the checklist from there, open **Settings** and choose **Change** under **Device setup**. The checklist is guidance; the connected phone must also appear as **Ready** before starting a location session.

Use one unlocked phone and a USB cable that carries data. Keep the computer online for the first preparation. Charging alone does not confirm a data connection.

### Mac → iPhone

1. Connect and unlock the iPhone. In Finder, select the iPhone and choose **Trust** if asked; confirm **Trust** on the phone.
2. On iPhone, open **Settings → Privacy & Security → Developer Mode**. Enable it, restart, and confirm after restarting. Enter the passcode on the phone itself. See [Apple's Developer Mode instructions](https://developer.apple.com/documentation/xcode/enabling-developer-mode-on-a-device).
3. In Wraith, select the iPhone. If it shows **Setup needed**, click **Prepare** and wait while the matching developer support image is downloaded and mounted.
4. Continue when the phone shows **Ready**. If Developer Mode is missing, connect and trust the phone first, attempt Prepare, then check the setting again. Follow Wraith's specific error if preparation still fails.

The iPhone adapter targets **iOS 17.4 and later**. New iOS versions can require upstream support updates.

### Windows → iPhone

1. Install or update **Apple Devices** from the Microsoft Store and open it once. Connect the iPhone and confirm that Apple Devices can see it. [Apple explains connecting and trusting a PC](https://support.apple.com/en-us/109054).
2. Unlock the iPhone and approve **Trust** on the computer and phone when asked.
3. Enable **Settings → Privacy & Security → Developer Mode**, restart, then confirm it on the phone.
4. In Wraith, select the iPhone and click **Prepare** if shown. Wait for **Ready**.

If Wraith reports **Apple USB services are unavailable**, repair or reinstall Apple Devices, open it once and reconnect. If that doesn't help, install [iTunes for Windows from Apple](https://www.apple.com/itunes/download/win64) instead; the iPhone library Wraith uses recommends it in its [platform notes](https://doronz88.github.io/pymobiledevice3/installation/#platform-notes). Do not install USB drivers from random download sites.

### Mac → Android

1. On Android, open **Settings → About phone**, find **Build number**, and tap it seven times. Some phones place it under **Software information**. Enter your screen lock if asked.
2. Open **Developer options** and enable **USB debugging**. Menu locations vary by manufacturer.
3. Connect and unlock the phone. Approve **Allow USB debugging?** for your own computer. A separate Mac USB driver is normally unnecessary.
4. In Wraith, select the phone and click **Prepare**. This installs **Appium Settings**, grants its location permissions, and selects it as the mock-location provider.
5. If Android requires a manual choice, open **Developer options → Select mock location app → Appium Settings**. Keep Android Location switched on and allow the helper's requested location access. Return to Wraith and check for **Ready**.

The Android adapter targets **Android 8 and later**. See [Android's developer settings](https://developer.android.com/studio/debug/dev-options) for menu and permission details.

### Windows → Android

1. Enable **Developer options** and **USB debugging** as above.
2. Connect and unlock the phone; accept its USB debugging authorization prompt.
3. If Windows cannot find the phone, install your manufacturer's ADB USB driver using [Android's official OEM driver links](https://developer.android.com/studio/run/oem-usb). Reconnect, and try a direct USB port with a data cable.
4. Select the phone in Wraith and click **Prepare**. Approve the helper's permissions; if prompted, select **Appium Settings** under **Select mock location app**.
5. Wait for **Ready** before setting a location.

### Linux → iPhone

1. Install **usbmuxd**, the service that lets the computer talk to an iPhone over USB. On Ubuntu or Debian run `sudo apt install usbmuxd` (the Wraith .deb recommends it, so apt usually installs it for you). Other distributions use the same package name.
2. Connect and unlock the iPhone, then tap **Trust** on the phone.
3. Enable **Settings → Privacy & Security → Developer Mode**, restart, then confirm it on the phone.
4. In Wraith, select the iPhone and click **Prepare** if shown. Wait for **Ready**. Wraith's iPhone connection runs without administrator rights.

If Wraith reports **Apple USB services are unavailable**, usbmuxd isn't installed or running. Install it, then unplug and reconnect the iPhone.

### Linux → Android

1. Let your user account open Android phones over USB. On Ubuntu or Debian run `sudo apt install android-sdk-platform-tools-common`, which adds Android's udev rules (the Wraith .deb recommends it). On other distributions, install your distribution's Android udev rules package. Then unplug and reconnect the phone.
2. Enable **Developer options** and **USB debugging** as above, and accept the phone's USB debugging prompt.
3. Select the phone in Wraith and click **Prepare**. If prompted, select **Appium Settings** under **Select mock location app**.
4. Wait for **Ready** before setting a location.

If Wraith says this computer isn't allowed to open the phone's USB connection, the udev rules are missing. Install them as in step 1 and reconnect.

## Set one location

1. Choose **Place**. Search for a place and select a result, click the map, or enter latitude/longitude and select the coordinates.
2. Check the selected phone and point. Selecting a pin changes the preview only.
3. Click **Set location**. For another point, select it and click **Update location**.
4. Open a map on the phone, enable its location permission, and use its current-location button. Confirm the phone shows the selected area.

Wraith displays command acknowledgements on iPhone and helper readbacks on Android. Those are connection feedback, not independent proof of the location consumed by another app. Some apps reject or cache simulated locations.

## Follow a road route

1. Select **Route** and choose **Drive**, **Bike**, **Walk** or **Fly**. For a flight, put each stop on an airport, at least 20 km apart. Drop it on or beside a terminal to use a gate there.
2. Click the map or choose search results to add the start, then the destination. For typed coordinates, press **Add selected pin**. You can add up to 24 stops, in travel order, and drag them to reorder.
3. Click **Plan route**. Inspect the line, distance and estimated time before starting. Pins may snap to nearby roads; disconnected roads fail planning.
4. Choose **Realistic motion** and a top speed, then click **Start route**. The phone moves to the first point and follows the route. Wraith sends a new target every **one second**. The bar along the bottom of the map shows speed, the speed limit, traffic lights ahead and time left.
5. **Pause** holds the current point; **Resume** continues. Arrival holds the destination, and you can plan another route (**New route from here**) or set a place without restoring first.
6. Click **Restore real location** when finished. Allow the phone's map a moment to refresh before unplugging.

With realistic motion off, the speed is constant, regardless of road limits, lights or traffic. The blue dot represents the last sent point. Keep Wraith open and the computer plugged in; you can minimize the window.

**If the connection drops during a route**, a flight or wandering, over Wi-Fi or a cable:

1. The route pauses at the last point Wraith sent. The phone usually stays there during a brief Wi-Fi hiccup. If an iPhone's connection ends completely, it may show its real location until it reconnects.
2. Wraith keeps looking for the same phone. You don't need to press anything. On a locked iPhone, unlocking it can help.
3. Once the phone has answered on time three times in a row, the route continues from that point, without skipping ahead. You arrive later by the time it was paused.
4. After 10 minutes, or with **Continue routes by themselves** off in Settings, press **Resume** when the phone is back. To keep one route paused, choose **Stay paused**.

Computer sleep works the same way.

### If Wraith closes during a route

The next time you open Wraith, it asks whether to continue, for example **Continue Trip to Navy Pier?** Connect the phone, then choose **Continue** to put it back where it stopped and carry on, or **Discard** to forget the route. Nothing moves until you choose. **Restore real location** also ends the offer, but Wraith's own restore while closing doesn't. This hasn't been confirmed on a real phone yet.

## Leave at a time or arrive by one

This works for any route or trip, but hasn't been confirmed on a real phone yet.

1. Connect the phone and choose **Plan route**.
2. Above **Start route**, choose **Leave at** or **Arrive by** and set a time in the next 24 hours. Wraith shows when it leaves and about when it arrives, including any stays. **Arrive by** doesn't work with [a real flight](#follow-a-real-flight).
3. Choose **Schedule route**. To change your mind, choose **Cancel scheduled start**.
4. Leave Wraith open, the computer awake and plugged in, and the phone connected.

- **If the phone isn't ready** within 2 minutes of the start, Wraith warns you and doesn't start late. Start it yourself or choose a new time.
- **While a start is scheduled**, you can't edit the route or change **Typical traffic** or **Keep travel believable**. With **Keep travel believable** on, you can still hold a place, but only within 1 km of the route's start.
- **Restore real location** cancels the scheduled start. So does closing Wraith, which asks first. A schedule isn't saved.

### Typical traffic

**Typical traffic**, under **Realistic motion**, makes drives slower at busy times of day. It's on by default, and it affects the estimate, the arrival time and the drive itself.

- It uses averages from taxi trips in Chicago and New York, scaled down where roads are less built up. Your area may differ.
- It isn't live traffic, and it doesn't know about holidays or crashes.
- It goes by your computer's clock and time zone, not the route's.
- Bike rides, walks and recorded GPX tracks with timestamps ignore it. Routes saved before 0.6.0 slow by a middle amount until you plan them again.
- With a [Geoapify key](docs/api-keys.md), more of the delay goes on roads that usually get busy. Planning then sends the drive's stops to Geoapify and uses 2 credits for each drive between two stops. With **Typical traffic** off, nothing is sent. If you turn it on later, plan the drive again to include the busy roads. This hasn't been tried with a real key yet.

## Follow a real flight

Your phone can leave, fly and land with a real plane, a few minutes behind it. This hasn't been confirmed on a real phone yet.

1. Choose **Route**, then **Fly**. Put one stop on each airport and choose **Plan route**. A [trip](#plan-a-trip) works too, if it has exactly one flight. Wraith needs a map of both airports, and says so if it doesn't have one.
2. Turn on **Follow a real flight**.
3. Choose **Find flights** to see planes on that route, or type a flight number first. Then pick the plane. Planes often show up only 10 to 20 minutes before takeoff. If you typed a flight number that hasn't been heard yet, Wraith can wait at the gate for it.
4. Choose **Start route**, or [**Leave at**](#leave-at-a-time-or-arrive-by-one) a time. **Arrive by** doesn't work here, because the plane decides when you arrive.

Your phone waits at the gate until the plane has taken off, then taxis to the same runway and follows its path. After landing, it taxis to a gate. Leave Wraith open and the computer online the whole way.

What can happen:

- **The plane never shows up.** While you're still at the gate, choose **Fly without the real plane** to fly the route the usual way. After you leave the gate, the route stays with the plane.
- **The plane is delayed.** So are you.
- **The plane left before you got to the gate.** Your phone follows it later.
- **No receiver hears the plane for a while.** Wraith carries on toward the destination, then slowly closes the gap.
- **The plane lands somewhere else.** You land there too. A trip ends there, without its remaining legs.
- **Wraith closes on the way.** **Continue** carries on without the real plane.
- **Too many requests.** adsb.lol limits how often you can ask. Wait ten minutes and try again.

In a trip, Wraith starts listening for the plane up to two hours before you reach the gate. Times after the flight are estimates until it lands.

## Plan a trip

A trip is a route that travels in more than one way, or stops for a while. For example: walk to the car, drive to the airport, fly, then drive to a hotel. Trips haven't been confirmed on a real phone yet.

1. Choose **Route** and add your stops in order. Put a stop on each airport you fly from or to.
2. Between each pair of stops, choose **Drive**, **Bike**, **Walk** or **Fly**.
3. For a stop on the way, enter the minutes to **Stay**, up to 24 hours.
4. For a drive, choose **Park and walk** to walk to the car and from it. Wraith adds a parking stop within 300 m of each end: a car park, or a side street. If the car is somewhere else, drag the parking stop there. Remove it to drive all the way.
5. To set speeds, choose a way of travelling at the top. In a mixed trip, those buttons only pick whose speed you're setting.
6. Choose **Plan route**, check the path and total time, then **Start route**. **Pause route** and **Library** work as usual.

What to expect:

- **Short straight walks.** Wraith walks in a straight line between a pin or gate and the nearest road, up to 1 km. That line can cross buildings, and Wraith doesn't know where doors are.
- **Parking is a guess.** Wraith doesn't know if a car park is public, open or full.
- **No time for security.** Only the **Gate wait** is included. Add a **Stay** before the flight if you want longer.
- **Saved trips** need Wraith 0.6.0 or later. Older versions skip them.

## Connect over Wi-Fi

Get the phone working over USB first. Then pick the row that fits you:

| Your situation | Use |
| --- | --- |
| Phone and computer on the same home Wi-Fi | [Ordinary Wi-Fi](#switch-to-wi-fi) |
| Apartment, campus or guest Wi-Fi that keeps devices apart | [Tailscale or Nord Meshnet](#iphone-over-tailscale-or-nord-meshnet-experimental) |
| You want NordVPN on your iPhone while Wraith runs | [Nord Meshnet](#nord-meshnet) |
| You're taking the phone out | Tailscale or Nord Meshnet, then read [Before you leave](#before-you-leave-with-your-phone) |
| Android 11 or later and no cable | [Pair without a cable](#pair-without-a-cable-android-11) |
| None of these work | Stay on USB |

### Switch to Wi-Fi

1. Put the phone and computer on the same network. A computer on a network cable is fine if it goes to the same router.
2. Connect the phone by USB, unlock it and wait for **Ready**.
3. Open **Connection: USB · Change** below the Phone card and choose **Switch to Wi-Fi**. While you hold a location, Wraith also offers this by itself; **Stay on USB** dismisses the offer for that phone.
4. Wait for **Connected over Wi-Fi. You can unplug the USB cable.**, then unplug.

You don't need to restore first. The new connection takes over the location before the old one closes, and a running route continues from its held point. If the switch fails, the old connection keeps holding the location. An iPhone may show its real location for up to about a second as the old connection closes.

To go back, connect the cable, unlock the phone, open the same panel and choose **Switch to USB**. If the connection has already dropped, choose the other one there and Wraith looks for the phone on it. After you restart Wraith, it waits for you to choose Retry or Restore.

### Check my setup

If a switch fails, open the connection panel and choose **Check my setup**. It changes nothing on your phone and can take half a minute. Keep the phone unlocked, and pause any running route first. Fix anything marked with a cross, then check again. A question mark is something Wraith can't tell from your computer.

| What it finds | What to do |
| --- | --- |
| **The saved address is this computer's own** | Save the phone's address instead. Each device has its own. |
| **The saved address belongs to another phone** | Connect this phone by USB and save its own address. |
| **Tailscale and Nord Meshnet are off on this computer** | Turn on the one you use, on both devices. |
| **NordVPN is connected, but Meshnet looks off** | Turn on Meshnet in NordVPN on the computer. It's separate from the VPN. |
| **Two private networks are on** | Turn off the one you don't use, on both devices. |
| **Nothing answered at** your phone's address | Unlock the phone and check its Wi-Fi, its Tailscale or Meshnet, and the address. With Nord, also turn off **Stay invisible on LAN**. |
| **Something answers, but not Wraith's usual iPhone connection** | Put the iPhone on Wi-Fi, not cellular. If it is, wait two minutes while Wraith searches, then check again. |
| **Your iPhone wasn't found on this Wi-Fi network** | Normal before the first switch. After that, the network may keep devices apart. |
| **Your phone answers, but network debugging is off** (Android) | Connect by USB and choose **Switch to Wi-Fi** again. |

A clean result means Wraith found no mistake it can see. Setting a location is the real test. The check itself has only simulated tests so far.

### iPhone over Wi-Fi

The [switch](#switch-to-wi-fi) saves the iPhone's existing pairing on this computer and turns on Apple's wireless connection setting. The first trust always needs a cable, and iOS 17.4 or later is required.

If the iPhone doesn't appear afterwards, reconnect USB and turn on **Show this iPhone when on Wi-Fi** in Finder (Mac) or **Show this device when on Wi-Fi** in Apple Devices (Windows), then choose **Apply**. Unlock the iPhone and refresh Wraith.

### iPhone over Tailscale or Nord Meshnet (experimental)

Tailscale and Nord Meshnet are private networks between your own devices. Pick **one**: an iPhone [runs only one VPN at a time](https://tailscale.com/docs/reference/faq/other-vpns), and both use the same addresses.

**The iPhone must be on Wi-Fi to connect.** It can't start on cellular. It doesn't have to be the same Wi-Fi as your computer by design, but nobody has tested that yet.

#### Tailscale

1. Install [Tailscale](https://tailscale.com/download) on the computer and the iPhone, and sign in to the same account on both.
2. If you have NordVPN, turn it and Meshnet off on both.
3. In Tailscale on the iPhone, find the iPhone in the device list and copy its address. It starts with `100.`.
4. Continue with [Save the address and switch](#save-the-address-and-switch).

#### Nord Meshnet

1. Turn Tailscale off on both devices, if you have it.
2. In NordVPN, turn on **Meshnet** on the computer and the iPhone, signed in to the same account. The computer's VPN doesn't have to be connected.
3. In NordVPN's settings on the iPhone, turn off all three of these:

   | Setting | Why |
   | --- | --- |
   | **Post-quantum encryption** | NordVPN [doesn't allow it with Meshnet](https://support.nordvpn.com/hc/en-us/articles/30046321712529). |
   | **Stay invisible on LAN** | Wraith couldn't connect with it on. |
   | **VPN bypass prevention** | Wraith reached the iPhone, but it never took a location. |

   The last two protect your privacy. With them off, some traffic can go outside the VPN and nearby devices may see your iPhone. If you rely on them, turn them back on when you finish.
4. In Meshnet, leave remote access allowed between the two devices. You don't need traffic routing.
5. Copy the **iPhone's** Meshnet address, not the computer's. It starts with `100.`.

#### Save the address and switch

1. Connect the iPhone by USB and wait for **Ready**.
2. Open **Settings**, find **Phone over Tailscale or Nord Meshnet**, choose **iPhone**, paste the address and choose **Save address**.
3. Choose **Check my setup** and fix anything marked with a cross. Before the first switch, it may say that your iPhone isn't set up yet; the next steps do that.
4. Set a location over USB once, so the iPhone's developer tools are ready.
5. Choose **Switch to Wi-Fi** and wait for **Connected over Wi-Fi** before unplugging.

If the iPhone restarts, Wraith may need up to two minutes to find it again. Keep it unlocked and on Wi-Fi. If it still doesn't answer, connect it by USB and choose **Switch to Wi-Fi** again.

#### What this changes

- The first switch creates a second pairing between this computer and the iPhone, which stays until you remove it. Its key is saved on this computer as `remote_<device id>` in the `.pymobiledevice3` folder in your home folder. Phones without a saved address never get this pairing. **Clear** in Settings stops Wraith from using the address but doesn't remove the pairing.
- Wraith tries the saved address first, then ordinary Wi-Fi.
- It accepts only addresses in the range Tailscale and Meshnet use, and connects only through the network adapter they add, because that is what proves the device is yours. Windows shows that adapter's name. On Mac and Linux, Wraith can't tell it from another VPN that uses the same range.

### Android over Wi-Fi

**Already connected over USB (Android 8 or later):** [Prepare](#connect-by-usb) the phone, then [switch to Wi-Fi](#switch-to-wi-fi). Wraith reads the phone's Wi-Fi address, turns on ADB network debugging on port 5555 and checks that it reached the same phone. Use a network you trust, and restart the phone to turn network debugging off. After a restart, connect by USB and switch again.

#### Pair without a cable (Android 11+)

1. Put the phone on the same Wi-Fi as your computer. Turn on Developer options by tapping **Build number** seven times, then turn on **Wireless debugging**.
2. In Wraith's connection panel choose **Wi-Fi**, open **Manual setup and troubleshooting** and choose **Android**.
3. On the phone, open **Pair device with pairing code**. Enter its IP address, pairing port and six-digit code in Wraith and choose **Pair phone**. Wraith doesn't save the code.
4. Go back to the phone's main **Wireless debugging** screen. Enter its IP address and **connection port**, which differs from the pairing port, and choose **Connect paired phone**.
5. Close the panel, select your phone and choose **Prepare** if needed. Keep Location on and select Appium Settings as the mock location app.

If the connection drops, Wraith tries the phone's last address every 15 seconds while **Wi-Fi** is chosen. If it doesn't come back, check Wireless debugging and connect with its current address and port. See [Android's wireless debugging guide](https://developer.android.com/tools/adb#wireless-android11-command-line).

### Android over Tailscale (experimental)

This **hasn't been tested on a real Android phone yet**. It needs Android 8 or later.

1. Install [Tailscale](https://tailscale.com/download) on the computer and the phone, and sign in to the same account on both.
2. In Tailscale on the phone, copy the phone's own address. It starts with `100.`.
3. Connect the phone by USB and **Prepare** it. In **Settings**, under **Phone over Tailscale or Nord Meshnet**, choose **Android**, paste the address and choose **Save address**.
4. Choose **Check my setup**. Before the first switch, it says that network debugging is off; the next step turns it on.
5. Choose **Switch to Wi-Fi** and wait for **Connected over Wi-Fi** before unplugging.

Port 5555 is open on every network the phone joins until you restart it, though a new computer still has to be allowed on the phone. Wraith also accepts a Nord Meshnet address here, but nobody has tried it with Android.

### Before you leave with your phone

This needs Tailscale or Nord Meshnet; on ordinary Wi-Fi the connection ends when your phone leaves the network. In one test on one iPhone, a connection started on Wi-Fi kept working on cellular. How long that lasts isn't known yet, so don't rely on it.

1. Plug the computer in. Set a location or start a route over Wi-Fi.
2. Open the connection panel and read **Before you leave**.
3. Turn off Wi-Fi on the phone while you're still at home, and watch the panel for 2 minutes. If the connection drops, turn Wi-Fi back on and Wraith reconnects.
4. Leave Wraith open. An iPhone that drops while you're out can't reconnect until it's back on Wi-Fi, and may show its real location until then.

### Good to know

- **Battery:** while Wraith holds a location over Wi-Fi, it asks the iPhone not to sleep, because a sleeping iPhone turns its Wi-Fi off. The screen should still lock, but the battery drains faster, so plug the phone in for long sessions. In a first short test on one iPhone from Windows, the phone went quiet at least once, but the connection held. Wraith stops asking when the connection ends, and each request lasts at most three minutes.
- **Slow or lost connections** pause a route instead of jumping ahead. It [continues by itself](#follow-a-road-route) once the phone answers steadily.
- **Before turning off Wi-Fi**, switch to USB or restore, unless you use Tailscale or Meshnet. Losing Wi-Fi, sleep or closing Wraith can't guarantee that the real location comes back; reconnect the phone and choose **Restore real location**, or restart it.
- **Removing trust:** forget the computer in Android's Wireless debugging settings, or turn off Wi-Fi visibility in Finder or Apple Devices for an iPhone.

## If something goes wrong

| What you see | What to do |
| --- | --- |
| No phone / Disconnected | Unlock it, reconnect a data cable directly, then click the refresh button. Check the Trust or USB debugging prompt. On Windows, check the appropriate Apple/OEM driver. |
| Setup needed | Click Prepare while online. Complete Developer Mode or the mock-location selection on the phone. |
| Location jumps back / acknowledgements stop | Keep the computer awake. Wraith reconnects the same phone when it answers. If it doesn't, check the cable or Wi-Fi, then use Retry or Resume. Confirm the result in the phone's map. |
| New phone blocked by an active session | Restore the previous session first. Old unresolved records are cleared when another usable phone appears, unless Wraith is still trying to reach a phone that dropped off Wi-Fi; clearing a record does not restore the absent phone. |
| Switch to Wi-Fi fails | Leave the cable in, unlock the phone and choose [Check my setup](#check-my-setup) in the connection panel. |
| Wi-Fi works at home but not on another network | Apartment, campus, hotel and guest Wi-Fi often keep devices apart. Use [Tailscale or Nord Meshnet](#iphone-over-tailscale-or-nord-meshnet-experimental), or USB. |
| Connected over Nord Meshnet, but setting a location never finishes | Turn off **VPN bypass prevention** in NordVPN on the iPhone. |
| Phone never appears on Wi-Fi | Allow Wraith and its device tools through your computer's firewall and local-network prompts. Disconnect any VPN and try again. |
| Search or route planning fails | Check internet access. Try coordinates or a map pin. The public Photon, Valhalla, OSRM and map services can be unavailable. Except for flights, route planning needs roads or paths that connect your stops. |
| Restore failed after unplugging | Reconnect the same phone and click Restore. Do not assume unplugging restored it. If iPhone simulation remains stuck, restart the iPhone. |
| Android keeps the simulated point | Reconnect and Restore. If needed, stop Appium Settings on the phone and set Select mock location app to None, then refresh the phone's map. |

## Privacy and tested scope

Wraith has no account or telemetry. Device identifiers, saved places, and a recovery record stay on the computer. Map viewing requests OpenStreetMap tiles, submitted searches go to Photon (or Geoapify if you add a key), and planning a drive, bike ride or walk sends stop coordinates to Valhalla, with OSRM as the fallback. **Park and walk** also asks Valhalla. With a Geoapify key and **Typical traffic** on, planning a drive also sends its stops to Geoapify. The first iPhone **Prepare** downloads Apple's developer files from GitHub and asks Apple to approve them for that phone. Flights are planned on your computer. If you follow a real flight, Wraith asks adsb.lol about the departure airport and that plane. These public services have usage limits and no uptime guarantee. Route playback makes no online requests, except while it follows a real plane. The [README](README.md#privacy-and-online-services) has the full list.

Windows → iPhone has been used on a real iPhone over USB, Wi-Fi, Tailscale and Nord Meshnet. Mac → iPhone was used on a real iPhone over USB with 0.1.5 and hasn't been tried since. **No Android phone has been tested from any computer**, and **Linux builds are untested on real phones**; those have simulated tests only. Native installer builds are separate from end-to-end phone compatibility. See [validation](docs/validation.md) and the [hardware test matrix](docs/hardware-test-matrix.md).

For help, [open an issue](https://github.com/tootsalot/Wraith-Location/issues) with the Wraith version, computer OS/processor, phone OS, and exact error. Remove phone identifiers and private locations from logs and screenshots.
