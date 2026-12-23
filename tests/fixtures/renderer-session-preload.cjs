// Test data only. This preload has no device, network, or IPC command handlers.
const { contextBridge } = require('electron');
const listeners = new Set();
const calls = [];
let plannedRoute, switchError = null;
let state = {
  devices: [{
    id: 'ios:renderer-fixture',
    serial: 'renderer-fixture',
    platform: 'ios',
    name: 'Renderer fixture (no phone)',
    osVersion: '18.0',
    connection: 'usb',
    state: 'ready',
  }],
  runtime: { ios: { available: true }, android: { available: true } },
  savedPlaces: [],
  recentPlaces: [],
  preferences: { restoreOnQuit: true, onboardingComplete: true, hostPlatform: 'mac', phonePlatform: 'ios' },
  busy: false,
  session: {
    id: 'renderer-session',
    deviceId: 'ios:renderer-fixture',
    platform: 'ios',
    latitude: 41.8827,
    longitude: -87.6233,
    label: 'Initial fixture target',
    status: 'active',
    message: 'Fixture command acknowledged; no phone is connected.',
    autoReconnect: true,
    lastRefreshAt: new Date().toISOString(),
    refreshCount: 1,
    refreshSource: 'command-ack',
  },
};

const snapshot = () => JSON.parse(JSON.stringify(state));
function publish() {
  for (const listener of listeners) listener(snapshot());
  return snapshot();
}
const unexpected = method => async () => {
  calls.push({ method });
  throw new Error(`Unexpected fixture call: ${method}`);
};

contextBridge.exposeInMainWorld('wraith', {
  getState: async () => snapshot(),
  setConnection: async connection => { calls.push({method: 'setConnection', connection}); state.preferences.connection = connection; state.devices = state.devices.map(d => ({...d, connection})); if (state.session) state.session.connection = connection; return publish(); },
  switchToWifi: async deviceId => { calls.push({method: 'switchToWifi', deviceId}); if (switchError) { const message = switchError; switchError = null; throw new Error(message); } state.preferences.connection = 'wifi'; state.devices = state.devices.map(d => ({...d, connection: 'wifi'})); if (state.session) state.session.connection = 'wifi'; return publish(); },
  checkWifiSetup: async value => { calls.push({method: 'checkWifiSetup', ...value}); return [
    {ok: true, title: 'Nord Meshnet is on', text: 'This computer can use it to look for your phone.'},
    {ok: false, title: 'Nothing answered at 100.64.0.2', text: 'Unlock the iPhone. Check that it is on Wi-Fi, that Tailscale or Meshnet is on, and that this is the address its app shows. With Nord, Stay invisible on LAN also causes this.'},
    {ok: null, title: 'Check three NordVPN settings on the iPhone', text: 'Post-quantum encryption, Stay invisible on LAN and VPN bypass prevention must all be off. Wraith can\'t see them from here. With VPN bypass prevention on, the iPhone can answer but never take a location.'},
  ]; },
  connectWifi: async value => { calls.push({method: 'connectWifi', ...value}); return publish(); },
  getRoute: async () => plannedRoute || null,
  planRoute: async value => {
    calls.push({method: 'planRoute', ...value});
    plannedRoute = {id: 'test-route', mode: value.mode, provider: 'valhalla', waypoints: value.waypoints, coordinates: [[-87.6233, 41.8827], [-87.6233, 41.89], [-87.63, 41.89]], profile: {spans: [[0, 2, 48, 1]], signals: [1]}, distanceMeters: 1400, durationSeconds: 69.59};
    return plannedRoute;
  },
  startRoute: async value => {
    calls.push({method: 'startRoute', ...value});
    state.route = {id: plannedRoute.id, status: 'running', mode: value.mode, realistic: value.realistic, topSpeedMph: value.topSpeedMph, speedMph: 0, distanceMeters: 1400, traveledMeters: 0, remainingSeconds: 69.59, point: {latitude: 41.8827, longitude: -87.6233}, message: 'Driving with realistic speeds.'};
    state.session = {...state.session, status: 'active'};
    return publish();
  },
  pauseRoute: async () => { calls.push({method: 'pauseRoute'}); state.route.status = 'paused'; return publish(); },
  resumeRoute: async () => { calls.push({method: 'resumeRoute'}); state.route.status = 'running'; return publish(); },
  onState: listener => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  applyLocation: async point => {
    calls.push({ method: 'applyLocation', ...point });
    state.session = {
      ...state.session,
      ...point,
      status: 'active',
      autoReconnect: true,
      lastRefreshAt: new Date().toISOString(),
      refreshCount: 1,
    };
    return publish();
  },
  scanDevices: unexpected('scanDevices'),
  prepareDevice: unexpected('prepareDevice'),
  stopLocation: unexpected('stopLocation'),
  searchPlaces: unexpected('searchPlaces'),
  savePlace: unexpected('savePlace'),
  deletePlace: unexpected('deletePlace'),
  updatePreferences: unexpected('updatePreferences'),
  installRuntime: unexpected('installRuntime'),
});

contextBridge.exposeInMainWorld('wraithFixture', {
  setState: async patch => {
    state = { ...state, ...patch };
    return publish();
  },
  failNextSwitch: async message => { switchError = message; },
  getCalls: async () => JSON.parse(JSON.stringify(calls)),
});
