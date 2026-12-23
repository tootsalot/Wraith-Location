import { privateTunnels, probe } from './network.mjs';

// Checks a Wi-Fi setup without changing anything. It only contacts the user's own phone, and
// Wraith can't read the phone's Tailscale or NordVPN settings, so those are listed as reminders.
const PROBE_PORT = { ios: 49152, android: 5555 };
const TUNNEL_NAME = { tailscale: 'Tailscale', meshnet: 'Nord Meshnet' };

export async function gatherWifiFacts({ platform, phone, session, saved, adapter, network }, { tunnels = privateTunnels, reach = probe } = {}) {
  const live = session?.status === 'active' && session.platform === platform && session.connection === 'wifi';
  const facts = { platform, phone, live, saved, network, tunnels: tunnels(), answer: null, found: null, phoneWifi: null };
  if (live) return facts;
  const own = facts.tunnels.addresses.includes(saved?.host), port = PROBE_PORT[platform];
  if (saved && facts.tunnels.apps.length && !own) facts.answer = await reach(saved.host, port);
  if (platform === 'android') {
    if (phone?.connection === 'usb' && phone.state === 'ready') {
      const address = await adapter.wifiAddress(phone.serial).catch(() => undefined);
      if (address !== undefined) facts.phoneWifi = { address, answer: address && await reach(address, port) };
    }
  } else facts.found = await adapter.findOnWifi(phone?.serial || saved?.serial).catch(error => ({ state: 'unknown', detail: error.message }));
  return facts;
}

/** Each check is { ok, title, text }. `ok` is null when Wraith can't tell. */
export function wifiChecks({ platform, phone, live, saved, network, tunnels, answer, found, phoneWifi }) {
  const name = platform === 'ios' ? 'iPhone' : 'Android phone';
  const checks = [], add = (ok, title, text) => checks.push({ ok, title, text });
  if (live) {
    add(true, `Your ${name} is connected over Wi-Fi`, 'Wraith is holding its location there now, so this setup works.');
    return checks;
  }
  // An offline Wi-Fi record only repeats what the checks below explain better.
  if (phone?.connection === 'wifi' && phone.state === 'offline') phone = null;
  const answers = found?.state === 'ready' || (phone?.connection === 'wifi' && phone.state === 'ready');

  if (phone?.state === 'ready') add(true, `Your ${name} is ready`, `Wraith sees it over ${phone.connection === 'wifi' ? 'Wi-Fi' : 'USB'}.`);
  else if (phone) add(false, `Your ${name} isn't ready`, phone.detail || 'Unlock it, then choose Prepare.');
  else if (!answers) add(null, `No ${name} on the cable`, 'Setup needs the USB cable once. Connect and unlock the phone, choose USB cable above, then check again. If you have switched this phone to Wi-Fi before, you don\'t need the cable now.');

  if (saved) savedAddressChecks({ add, name, platform, phone, saved, tunnels, answer, found, answers });
  else {
    if (tunnels.apps.length) add(null, `${tunnelNames(tunnels)} is on, but no phone address is saved`, 'To use it, save the phone\'s own address in Settings, under Phone over Tailscale or Nord Meshnet.');
    if (platform === 'android') androidWifiChecks({ add, phoneWifi });
    else if (found && !['ready', 'unknown'].includes(found.state)) add(false, 'Your iPhone is on this Wi-Fi network, but it isn\'t ready', found.detail);
    else if (!found) {
      add(null, 'Your iPhone wasn\'t found on this Wi-Fi network', 'This is normal if you have never switched it to Wi-Fi. If you have, unlock it and check that both devices are on the same network. Apartment, campus, hotel and guest Wi-Fi often keep devices apart. If yours does, use Tailscale or Nord Meshnet.');
    }
    if (!answers && !network?.wifi) add(null, 'This computer isn\'t on Wi-Fi', 'A network cable works too, if it goes to the same router as the phone\'s Wi-Fi.');
    if (!answers && tunnels.nordWithoutMeshnet) add(null, 'NordVPN is connected on this computer', 'It can hide phones on your Wi-Fi. If the switch fails, disconnect it and try again, or use Nord Meshnet.');
  }
  if (found?.state === 'ready') add(true, 'Your iPhone answers over Wi-Fi', 'Setting a location is the final test.');
  else if (found?.state === 'unknown') add(null, 'Wraith couldn\'t look for your iPhone on Wi-Fi', found.detail);
  return checks;
}

const tunnelNames = ({ apps }) => apps.map(app => TUNNEL_NAME[app] || 'Tailscale or Meshnet').join(' and ');

function savedAddressChecks({ add, name, platform, phone, saved, tunnels, answer, found, answers }) {
  if (phone && saved.serial !== (phone.hardwareId || phone.serial)) {
    add(false, 'The saved address belongs to another phone', `It was saved for ${saved.name}. Connect this phone by USB and save its own address in Settings.`);
    return;
  }
  if (tunnels.addresses.includes(saved.host)) {
    add(false, 'The saved address is this computer\'s own', `Open Tailscale or NordVPN on the ${name}, copy the address of the ${name}, and save that one in Settings.`);
    return;
  }
  if (!tunnels.apps.length) {
    if (tunnels.nordWithoutMeshnet) add(false, 'NordVPN is connected, but Meshnet looks off', 'In NordVPN on this computer, open Meshnet and turn it on. The VPN itself doesn\'t have to be connected.');
    else add(false, 'Tailscale and Nord Meshnet are off on this computer', 'Turn on the one you use, on this computer and on the phone.');
    return;
  }
  if (tunnels.apps.length > 1) add(false, 'Two private networks are on', `Wraith sees ${tunnels.apps.includes(null) ? 'more than one that could be Tailscale or Nord Meshnet' : tunnelNames(tunnels)} on this computer. They use the same addresses and get in each other's way. Turn off the one you don't use, here and on the phone.`);
  else add(true, `${tunnelNames(tunnels)} is on`, 'This computer can use it to look for your phone.');

  const meshnet = tunnels.apps.includes('meshnet'), unsure = tunnels.apps.includes(null);
  if (answer === 'silent') {
    add(false, `Nothing answered at ${saved.host}`, answers
      ? 'Your phone still answers on ordinary Wi-Fi, but that ends when it leaves this network. Check that Tailscale or Meshnet is on there, and that this is the address its app shows.'
      : platform === 'ios' ? 'Unlock the iPhone. Check that it is on Wi-Fi, that Tailscale or Meshnet is on, and that this is the address its app shows. With Nord, Stay invisible on LAN also causes this.'
      : 'Unlock the phone. Check that Tailscale or Meshnet is on there, and that this is the address its app shows.');
  } else if (platform === 'android') {
    if (answer === 'open') add(true, 'Your phone answers at the saved address', 'Setting a location is the final test.');
    else add(false, 'Your phone answers, but network debugging is off', 'Restarting the phone turns it off. Connect the phone by USB and choose Switch to Wi-Fi.');
  } else if (!answers && found?.state !== 'unknown') {
    add(false, answer === 'open' ? 'Your iPhone answers, but Wraith can\'t connect yet' : 'Something answers, but not Wraith\'s usual iPhone connection',
      `${answer === 'open' ? '' : 'Check that the iPhone is on Wi-Fi, not cellular. '}${found?.detail || 'Connect it by USB and choose Switch to Wi-Fi.'}`);
  }
  if (platform === 'ios' && (meshnet || unsure)) {
    add(null, `${unsure && !meshnet ? 'If you use Nord, check' : 'Check'} three NordVPN settings on the iPhone`, 'Post-quantum encryption, Stay invisible on LAN and VPN bypass prevention must all be off. Wraith can\'t see them from here. With VPN bypass prevention on, the iPhone can answer but never take a location.');
  }
}

function androidWifiChecks({ add, phoneWifi }) {
  if (!phoneWifi) return;
  if (!phoneWifi.address) add(false, 'Your phone isn\'t on Wi-Fi', 'Turn on Wi-Fi on the phone and join the same network as this computer.');
  else if (phoneWifi.answer === 'silent') add(false, 'This computer can\'t reach your phone on Wi-Fi', 'Check that both are on the same network. If they are, the network may keep devices apart, as guest and apartment Wi-Fi often does, or a VPN or firewall is in the way. Tailscale can get around that.');
  else add(true, 'This computer can reach your phone on Wi-Fi', 'Your network lets the two talk to each other.');
}
