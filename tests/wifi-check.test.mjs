import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { gatherWifiFacts, wifiChecks } from '../backend/wifi-check.mjs';
import { privateTunnels, probe } from '../backend/network.mjs';
import { Controller } from '../backend/controller.mjs';

const iphone = { id: 'ios:PHONE', serial: 'PHONE', platform: 'ios', connection: 'usb', state: 'ready' };
const android = { id: 'android:PHONE', serial: 'PHONE', platform: 'android', connection: 'usb', state: 'ready' };
const saved = { host: '100.64.0.2', serial: 'PHONE', name: 'Test phone' };
const on = (...apps) => ({ apps, addresses: ['100.64.0.1'], nordWithoutMeshnet: false });
const off = { apps: [], addresses: [], nordWithoutMeshnet: false };
const facts = { platform: 'ios', phone: iphone, live: false, saved, network: { wifi: true }, tunnels: on('meshnet'), answer: 'open', found: { state: 'ready' }, phoneWifi: null };
const problems = value => wifiChecks({ ...facts, ...value }).filter(check => check.ok === false).map(check => check.title);
const all = value => wifiChecks({ ...facts, ...value }).map(check => `${check.title} ${check.text}`).join('\n');

test('a working Meshnet setup has no problems but still lists the settings Wraith cannot read', () => {
  assert.deepEqual(problems({}), []);
  const reminder = wifiChecks(facts).find(check => /NordVPN settings/.test(check.title));
  assert.equal(reminder.ok, null);
  assert.match(reminder.text, /Post-quantum encryption, Stay invisible on LAN and VPN bypass prevention/);
  assert.doesNotMatch(all({ tunnels: on('tailscale') }), /NordVPN settings/);
  assert.match(all({ tunnels: on(null) }), /If you use Nord, check/);
});
test('each usual mistake with a saved address is named', () => {
  const silent = { answer: 'silent', found: { state: 'offline', detail: 'No answer.' } };
  for (const [value, title] of [
    [{ saved: { ...saved, host: '100.64.0.1' } }, /computer's own/],
    [{ saved: { ...saved, serial: 'OTHER' } }, /another phone/],
    [{ tunnels: off }, /off on this computer/],
    [{ tunnels: { ...off, nordWithoutMeshnet: true } }, /Meshnet looks off/],
    [{ tunnels: on('tailscale', 'meshnet') }, /Two private networks/],
    [silent, /Nothing answered at 100\.64\.0\.2/],
    [{ ...silent, answer: 'refused' }, /not Wraith's usual/],
    [{ ...silent, answer: 'open' }, /can't connect yet/],
    [{ phone: { ...iphone, state: 'setup-required', detail: 'Enable Developer Mode.' } }, /isn't ready/],
  ]) assert.deepEqual(problems(value).map(item => title.test(item)), [true], String(title));
  assert.match(all(silent), /Stay invisible on LAN also causes this/);
  assert.match(all({ ...silent, answer: 'refused' }), /not cellular/);
});
test('ordinary Wi-Fi never blames the network before the first switch', () => {
  const value = { saved: null, tunnels: off, found: null };
  assert.deepEqual(problems(value), []);
  assert.match(all(value), /normal if you have never switched/);
  assert.match(all({ ...value, network: { wifi: false } }), /cable works too/);
  assert.deepEqual(problems({ ...value, found: { state: 'setup-required', detail: 'Enable Developer Mode.' } }).length, 1);
  assert.doesNotMatch(all({ ...value, found: { state: 'unknown', detail: 'Helper missing.' } }), /wasn't found/);
});
test('Android tells a phone off Wi-Fi from a network that keeps devices apart', () => {
  const value = { platform: 'android', phone: android, saved: null, tunnels: off, found: null };
  assert.match(problems({ ...value, phoneWifi: { address: null, answer: null } })[0], /isn't on Wi-Fi/);
  assert.match(problems({ ...value, phoneWifi: { address: '192.168.1.20', answer: 'silent' } })[0], /can't reach/);
  assert.deepEqual(problems({ ...value, phoneWifi: { address: '192.168.1.20', answer: 'refused' } }), []);
  assert.match(problems({ ...value, saved, tunnels: on('tailscale'), answer: 'refused' })[0], /network debugging is off/);
});
test('gathering never contacts an address outside a private network, or searches while Wi-Fi is live', async () => {
  const contacted = [], reach = async host => { contacted.push(host); return 'open'; };
  const adapter = { findOnWifi: async serial => { contacted.push(`search ${serial}`); return null; } };
  const input = { platform: 'ios', phone: iphone, session: null, saved, adapter, network: { wifi: true } };
  await gatherWifiFacts(input, { tunnels: () => off, reach });
  assert.deepEqual(contacted, ['search PHONE']);
  await gatherWifiFacts({ ...input, saved: { ...saved, host: '100.64.0.1' } }, { tunnels: () => on('meshnet'), reach });
  assert.ok(!contacted.includes('100.64.0.1'), 'This computer must not be probed as if it were the phone.');
  contacted.length = 0;
  const live = await gatherWifiFacts({ ...input, session: { status: 'active', platform: 'ios', connection: 'wifi' } }, { tunnels: () => on('meshnet'), reach });
  assert.deepEqual(contacted, []); assert.deepEqual(wifiChecks(live).map(check => check.ok), [true]);
  const failed = await gatherWifiFacts({ ...input, adapter: { findOnWifi: async () => { throw new Error('Helper missing.'); } } }, { tunnels: () => on('meshnet'), reach });
  assert.equal(failed.found.state, 'unknown');
});
test('the setup check refuses to hold up a running route and rejects unknown phones', async () => {
  const controller = new Controller({ adapters: { ios: {} }, store: {} });
  await assert.rejects(controller.checkWifiSetup({ platform: 'blackberry' }), /Choose iPhone or Android/);
  Object.assign(controller.state, { route: { status: 'running' }, session: { platform: 'ios', connection: 'usb', status: 'active' } });
  await assert.rejects(controller.checkWifiSetup({ platform: 'ios' }), /Pause the route first/);
});
test('private networks are recognised by adapter, not by address range alone', () => {
  const list = (platform, value, linkType) => privateTunnels({ platform, linkType, interfaces: () => Object.fromEntries(Object.entries(value).map(([name, address]) => [name, [{ address }]])) });
  assert.deepEqual(list('win32', { 'Wi-Fi': '100.70.0.5', Tailscale: '100.64.0.1' }), { apps: ['tailscale'], addresses: ['100.64.0.1'], nordWithoutMeshnet: false });
  assert.deepEqual(list('win32', { NordLynx: '10.5.0.2' }), { apps: [], addresses: [], nordWithoutMeshnet: true });
  assert.deepEqual(list('win32', { NordLynx: '100.64.0.1' }).apps, ['meshnet']);
  assert.deepEqual(list('darwin', { utun4: '100.64.0.1', en0: '100.70.0.5' }).apps, [null]);
  assert.deepEqual(list('linux', { tailscale0: '100.64.0.1', wlan0: '100.70.0.5' }, name => name === 'wlan0' ? '1' : '65534').apps, ['tailscale']);
});
test('a probe tells an open port from a refused one', async () => {
  const server = createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  assert.equal(await probe('127.0.0.1', port), 'open');
  await new Promise(resolve => server.close(resolve));
  assert.equal(await probe('127.0.0.1', port), 'refused');
});
