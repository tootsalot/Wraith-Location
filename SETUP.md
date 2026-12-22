# Wraith setup guide

Wraith runs on your computer and sends simulated locations to a phone over a USB data cable or the same Wi-Fi network. It is free and open source. No Wraith account, API key, subscription, jailbreak, or root is needed.

## Download and open

Download the installer for your computer from the [latest release](https://github.com/tootsalot/Wraith-Location/releases/latest). Mac and Linux builds are untested on real phones so far.

| Your computer | Installer |
| --- | --- |
| Mac with an Apple chip (M1 or newer) | `Wraith-0.3.2-mac-arm64.dmg` from [Wraith 0.3.2](https://github.com/tootsalot/Wraith-Location/releases/tag/v0.3.2); 0.5.1 has no installer for these Macs yet |
| Mac with an Intel processor | `Wraith-0.5.1-mac-x64.dmg` |
| Windows PC with an Intel/AMD 64-bit processor | `Wraith-0.5.1-win-x64.exe` |
| Ubuntu or Debian, 64-bit | `Wraith-0.5.1-linux-amd64.deb` |
| Other Linux, 64-bit | `Wraith-0.5.1-linux-x86_64.AppImage` |

On Mac, **Apple menu → About This Mac** identifies the chip. On Windows, look at **Settings → System → About → System type**. Windows ARM and ARM Linux are not release targets. Native builds are checked on macOS 15, Windows Server 2025 and Ubuntu 24.04; other OS versions have not been rehearsed.

**Mac:** open the DMG, drag **Wraith** into **Applications**, then open it from Applications. The app is unsigned and not notarized. If macOS blocks the launch, check **System Settings → Privacy & Security → Open Anyway**. If it instead reports the app as damaged, first compare the download with `SHA256SUMS.txt` on the release page and download it again if the checksum differs. For a matching download that you choose to trust, the scoped command below removes its quarantine flag; it does not sign the app or verify its safety:

```sh
xattr -dr com.apple.quarantine /Applications/Wraith.app
```

**Windows:** run the EXE and follow the installer. The release is unsigned. If SmartScreen shows **Windows protected your PC**, inspect the file and publisher warning; use **More info → Run anyway** only if you choose to trust this download. A managed computer may block unsigned apps.

**Linux (64-bit Intel/AMD):** on Ubuntu, Debian or a distribution based on them, install the .deb with `sudo apt install ./Wraith-<version>-linux-amd64.deb`; apt also installs the recommended iPhone and Android USB packages. On other distributions, use the AppImage: make it executable (`chmod +x Wraith-*.AppImage`) and run it. AppImages need FUSE 2 (`libfuse2`, or `libfuse2t64` on Ubuntu 24.04). If the AppImage won't start on Ubuntu 24.04 or later, use the .deb, which sets up the permissions Ubuntu requires for Wraith's built-in browser sandbox.

The installer includes ADB, the iPhone runtime, and the Android location helper. You do not need Node.js, Python, Xcode, Android Studio, or Appium Server to use it.

## Choose your configuration

On first launch, choose your computer and phone, complete the matching checklist, and select **Continue to map**. The **?** button in the title bar opens the checklist again. The checklist is guidance; the connected phone must also appear as **Ready** before starting a location session.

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

If Wraith reports **Apple USB services are unavailable**, repair Apple's device-support installation and reconnect. The upstream iPhone library recommends Microsoft Store iTunes for its Windows USB service prerequisite; see the [pymobiledevice3 Windows prerequisites](https://github.com/doronz88/pymobiledevice3#windows). Do not install USB drivers from random download sites.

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

1. Select **Route** and choose **Drive**, **Bike** or **Walk**.
2. Click the map to add the start, then the destination. Search results and typed coordinates can be added with **Add selected pin**. You can add up to 12 stops, in travel order, and drag them to reorder.
3. Click **Plan route**. Inspect the line, distance and estimated time before starting. Pins may snap to nearby roads; disconnected roads fail planning.
4. Choose **Realistic motion** and a top speed, then click **Start route**. The phone moves to the first point and follows the route. Wraith sends a new target every **one second**. The bar along the bottom of the map shows speed, the speed limit, traffic lights ahead and time left.
5. **Pause** holds the current point; **Resume** continues. Arrival holds the destination, and you can plan another route (**New route from here**) or set a place without restoring first.
6. Click **Restore real location** when finished. Allow the phone's map a moment to refresh before unplugging.

With realistic motion off, the speed is constant, regardless of road limits or traffic. The blue dot represents the last sent point. Keep Wraith running, the cable connected, and the computer awake. Minimizing Wraith does not stop playback. Unplugging, sleep, or slow updates pause movement; reconnect the same phone and press **Resume**. Restarting Wraith does not recover route geometry.

## If something goes wrong

| What you see | What to do |
| --- | --- |
| No phone / Disconnected | Unlock it, reconnect a data cable directly, then click the refresh button. Check the Trust or USB debugging prompt. On Windows, check the appropriate Apple/OEM driver. |
| Setup needed | Click Prepare while online. Complete Developer Mode or the mock-location selection on the phone. |
| Location jumps back / acknowledgements stop | Keep the computer awake. Check USB, reconnect the same phone, and use Retry or Resume. Confirm the result in the phone's map. |
| New phone blocked by an active session | Restore the previous session first. Old unresolved records are cleared when another usable phone appears; clearing a record does not restore the absent phone. |
| No Route tab | Open the installed Wraith desktop app. A stale running copy must be quit and reopened; normal quit attempts to restore its active phone first. A browser preview cannot control USB phones. |
| Search or route planning fails | Check internet access. Try coordinates or a map pin. Public Photon, OSRM, and map services can be unavailable. Route planning needs reachable driving roads. |
| Restore failed after unplugging | Reconnect the same phone and click Restore. Do not assume unplugging restored it. If iPhone simulation remains stuck, restart the iPhone. |
| Android keeps the simulated point | Reconnect and Restore. If needed, stop Appium Settings on the phone and set Select mock location app to None, then refresh the phone's map. |

## Privacy and tested scope

Wraith has no account or telemetry. Device identifiers, saved places, and a recovery record stay on the computer. Map viewing requests OpenStreetMap tiles, submitted searches go to Photon, and planning sends stop coordinates to OSRM. These public services have usage limits and no uptime guarantee. Route playback itself does not contact OSRM.

Mac → iPhone has been used successfully on a physical phone. Windows → iPhone, Windows → Android, and Mac → Android have software/adapter coverage; they have **not all been verified with physical USB phones**. Linux builds are new and **untested on real phones**. Native installer builds are separate from end-to-end phone compatibility. See [validation](docs/validation.md) and the [hardware test matrix](docs/hardware-test-matrix.md).

For help, [open an issue](https://github.com/tootsalot/Wraith-Location/issues) with the Wraith version, computer OS/processor, phone OS, and exact error. Remove phone identifiers and private locations from logs and screenshots.

## Connect over the same Wi-Fi network (0.1.7)

After a phone is working over USB, Wraith offers **Switch to Wi-Fi** if your computer has an active Wi-Fi connection. Choose **Stay on USB** to dismiss the offer for that phone. You can always open **Connection: USB · Change** below the Phone card and click **Switch to Wi-Fi**.

Keep both devices on the same network and leave USB connected until Wraith confirms the switch. Wraith checks the same phone over Wi-Fi, carries over the current location, and resumes a running route from its held point. The new connection takes over the location before the old one closes, so you don't need to restore first. If the new connection fails, the old one keeps holding the location.

To go back, connect the cable, unlock the phone, open **Connection: Wi-Fi. Change** and choose **Switch to USB**. If the connection has already dropped, choose the other one in the same panel: Wraith looks for the phone there and resumes the location. After restarting Wraith, it waits for you to choose Retry or Restore.

This overlap **hasn't been tested on a real phone yet**. An iPhone may still show its real location for up to about a second as the old connection closes.

### iPhone on Mac or Windows

1. Connect by USB once. Unlock and trust the computer; enable Developer Mode. Windows needs Apple's device-support installation as described above.
2. Prepare and select the iPhone in Wraith. Click **Switch to Wi-Fi** in the offer or connection panel. Wraith saves the existing pairing record locally and enables Apple's wireless connection setting.
3. Wait for **Connected over Wi-Fi. You can unplug the USB cable.** before unplugging.
4. Close the panel. Choose **Prepare** if needed, then set a location or start a route normally. Keep Wraith open and the computer awake.

If the iPhone does not appear, reconnect USB and enable **Show this iPhone when on Wi-Fi** in Finder (Mac) or **Show this device when on Wi-Fi** in Apple Devices (Windows), then Apply. Unlock the iPhone and refresh Wraith. First-time trust still requires a cable; this is not wireless pairing with an untrusted iPhone. iOS 17.4+ is required. [Upstream iPhone network transport guide](https://github.com/doronz88/pymobiledevice3/blob/master/docs/guides/ios17-tunnels.md).

### iPhone over Tailscale (experimental)

**The iPhone must be on Wi-Fi. Cellular alone doesn't work:** in testing, Wraith couldn't connect while the iPhone's Wi-Fi was off.

Use this when your Wi-Fi keeps devices apart, as many apartment, campus and guest networks do. It is designed to work when the iPhone is on a different Wi-Fi network from your computer too, but nobody has tested that yet. It needs iOS 17.4 or later and [Tailscale](https://tailscale.com/download) on both this computer and the iPhone, signed in to the same tailnet. Setting a location has worked on a real iPhone from Windows. It **has not been tested from Mac or Linux yet**.

1. Turn Tailscale on for both devices. In the iPhone's Tailscale app, copy its address. It starts with `100.`.
2. Connect the iPhone by USB, open **Settings**, paste the address under **iPhone over Tailscale** and choose **Save address**.
3. Set a location over USB once, so the iPhone's developer tools are ready.
4. Choose **Switch to Wi-Fi** and wait for **Connected over Wi-Fi** before unplugging.

The first switch creates a second pairing between this computer and the iPhone, which stays until you remove it. Its key is saved on this computer as `remote_<device id>` in the `.pymobiledevice3` folder in your home folder. Phones without a saved address never get this pairing. **Clear** in Settings stops Wraith from using the address but doesn't remove the pairing.

Wraith tries the Tailscale address first, then the ordinary Wi-Fi connection. It accepts only Tailscale addresses, because Tailscale is what proves the device at that address is yours. If the iPhone has restarted, Wraith may need up to two minutes to find it again: keep it unlocked and on Wi-Fi with Tailscale on. If it still doesn't answer, connect it by USB and choose **Switch to Wi-Fi** again.

### Android on Mac or Windows

**Already connected over USB (Android 8+):** Prepare the phone normally, put it on the same Wi-Fi network, then click **Switch to Wi-Fi**. Wraith reads the phone's Wi-Fi address, enables ADB TCP/IP on port 5555, and verifies the hardware identity before transferring the session. Use a trusted network. Restart the phone to disable this network-debugging mode. [Android's USB-assisted Wi-Fi flow](https://developer.android.com/tools/adb#wireless).

**Without a cable (Android 11+):** Open **Manual setup and troubleshooting** in the connection panel.

1. Android 11+ is required for the cable-free pairing flow. Enable Developer options by tapping Build number seven times. Enable **Wireless debugging** while on the same Wi-Fi as your computer.
2. In Wraith's connection panel choose **Wi-Fi**, then **Android**.
3. On the phone, open **Pair device with pairing code**. Enter its IP address, pairing port and six-digit code in Wraith; click **Pair phone**. Wraith does not save the code.
4. Return to the phone's main **Wireless debugging** screen. Enter that screen's IP address and **connection port** in Wraith, then click **Connect paired phone**. The connection port differs from the pairing port.
5. Close the panel, select your phone and click **Prepare** if needed. Keep Location on; select Appium Settings as the mock location app. Set a pin or start a route as usual.

If the connection drops, check Wireless debugging and reconnect with its current IP address and port. ADB may also reconnect through its local discovery. Wraith checks the phone's hardware serial so a changed port stays the same phone. For a USB-assisted connection, reconnect USB and use Switch to Wi-Fi again if the address changes. [Android wireless debugging guide](https://developer.android.com/tools/adb#wireless-android11-command-line).

### Wi-Fi troubleshooting and verification

Allow Wraith and its bundled device tools through local-network/firewall prompts. Guest networks, client isolation and VPNs can block local discovery. Use the same ordinary Wi-Fi network for both devices. To remove trust later, forget the computer in Android's Wireless debugging settings, or disable Wi-Fi visibility in Finder/Apple Devices for iPhone.

Routes still request updates every second at 45 mph; slow or lost connections pause the route instead of jumping ahead. Fixed iPhone locations keep the one-second acknowledged refresh loop; Android's helper refreshes a fixed location every two seconds. Before turning off Wi-Fi, switch to USB or restore. Wi-Fi loss, sleep or a closed app cannot guarantee immediate restoration; reconnect the phone and use Restore, or restart it.

Wi-Fi has automated adapter, transport-selection, pairing, identity, refresh and UI coverage. It has **not yet been verified end to end on physical phones on either host OS**. The working Mac → iPhone USB result does not establish Wi-Fi compatibility on a specific phone/network.
