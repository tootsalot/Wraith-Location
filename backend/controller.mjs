import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { place, text, geocoderUrl, WANDER_RADIUS_METERS } from './validation.mjs';
import { isTailscaleAddress, tailscaleAddress } from './network.mjs';
import { wifiEndpoint } from './android.mjs';
import { gatherWifiFacts, wifiChecks } from './wifi-check.mjs';
import { FollowedFlight, flightCallsign } from './flights.mjs';
import { Router, measurePath, pointAlong, normalizeRoute, replaceFlight } from './routing.mjs';
import { Motion, clampGateMinutes, guardSpeedMph, JUMP_WARN_METERS, MODES, CONSTANT_SPEED_MPH, clampSpeedMph, GpsDrift, DRIFT_LEVELS, MIN_FLIGHT_METERS } from './motion.mjs';
import { createRouteMotion, currentPoint, restorePosition, savePosition, singleFlight } from './trips.mjs';
import { ConnectionHealth, healthSummary } from './health.mjs';
import { departureFor } from './schedule.mjs';
import { parseGpx, toGpx } from './gpx.mjs';
import { MPS_PER_MPH, offsetPoint, distanceBetween, headingAlong } from './geo.mjs';

const REPLACEABLE_SESSION_STATUSES = new Set(['unknown', 'waiting', 'error']);
const USABLE_REPLACEMENT_STATES = new Set(['ready', 'setup-required']);
const NOTIFICATION_TYPES = ['arrived', 'attention', 'autoPaused', 'reconnected'];
const WANDER_LINGER_SECONDS = [30, 180];
const TAILSCALE_PREFERENCE = { ios: 'tailscale', android: 'androidTailscale' };
const connectionName = connection => connection === 'wifi' ? 'Wi-Fi' : 'USB';
// The iPhone helper waits up to 30 seconds for a phone that dozes on Wi-Fi.
const IOS_WIFI_GRACE_MS = 35_000;
const QUIET_MESSAGE = 'Your iPhone has stopped answering over Wi-Fi. It may be asleep. Wraith is still trying, and waking the phone can help.';
// After a drop a route continues by itself, but not hours later when the phone happens to come home.
const AUTO_RESUME_LIMIT_MS = 10 * 60_000;
const AUTO_RESUME_ANSWERS = 3;
// A gap this short looks like GPS lag, so the trip carries on at the speed it had.
const BRIEF_GAP_MS = 30_000;
const PAUSE_ALERT_MS = 30_000;
const UNSTEADY_ALERT_GAP_MS = 10 * 60_000;
// A scheduled route waits this long for the phone, and never starts later than that by itself.
const SCHEDULE_LATE_MS = 2 * 60_000, SCHEDULE_AHEAD_MS = 24 * 60 * 60_000;
const SCHEDULE_CHECK_MS = 30_000, SCHEDULE_RETRY_MS = 2000;
const clockTime = ms => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
// How often a playing route notes where it is, so it can be continued after Wraith closes.
const POSITION_SAVE_MS = 15_000;
// Before this, a plane with the same number is probably an earlier day's flight.
const WATCH_AHEAD_SECONDS = 2 * 3600;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export class Controller extends EventEmitter {
  constructor({ adapters, store, library = null, unfinished = null, now = Date.now, router = new Router(), flights = null, clock = () => performance.now(), network = async () => ({wifi: false}), random = Math.random }) {
    super(); this.adapters = adapters; this.store = store; this.library = library; this.unfinished = unfinished; this.random = random;
    // `loaded` tells the interface that preferences are real, not constructor defaults.
    this.state = { loaded: false, devices: [], runtime: {}, session: null, savedPlaces: [], recentPlaces: [], savedRoutes: [], unfinished: null, preferences: {}, providers: null, busy: false, warning: null };
    this.scanning = null;
    this.successor = null; // The adapter taking over during a connection switch.
    this.now = now; this.network = network; this.networkCheckedAt = -Infinity;
    this.resumeSessionId = null;
    this.retryAt = 0;
    this.retryAttempts = 0;
    this.suspended = false;
    this.closing = false;
    this.health = new ConnectionHealth(); this.unsteadyAlertAt = -Infinity;
    this.state.health = null; this.state.onBattery = false;
    this.recoveryPromise = null;
    this.deviceMisses = new Map();
    this.router = router; this.flights = flights; this.clock = clock;
    this.plannedRoute = null; this.routePath = null; this.motion = null;
    this.drift = null; this.driftTimer = null; this.driftStepAt = 0; this.wander = null;
    this.interrupted = null; this.positionSavedAt = -Infinity;
    this.state.route = null; this.routeTimer = null; this.routeUpdate = null;
    this.state.schedule = null; this.scheduled = null; this.scheduleTimer = null;
  }
  // Read settings before the window opens; device discovery follows in init().
  async load() {
    if (this.state.loaded) return this.snapshot();
    const saved = await this.store.load();
    Object.assign(this.state, saved, { warning: this.store.warning });
    for (const adapter of Object.values(this.adapters)) adapter.connection = this.state.preferences.connection === 'wifi' ? 'wifi' : 'usb';
    for (const platform of Object.keys(TAILSCALE_PREFERENCE)) {
      try { this.useTailscale(this.state.preferences[TAILSCALE_PREFERENCE[platform]], platform); } catch { this.useTailscale(null, platform); }
    }
    this.useAndroidWifi(this.state.preferences.androidWifi);
    if (this.state.session) {
      this.state.session.status = 'unknown';
      this.state.session.id ||= randomUUID();
      this.state.session.autoReconnect = false;
      this.state.session.message = 'Previous session found. Connect this phone, then choose Retry location or Restore.';
      await this.persist();
    }
    if (this.library) {
      this.state.savedRoutes = await this.library.load();
      if (this.library.warning) this.state.warning ||= this.library.warning;
    }
    this.interrupted = await this.unfinished?.load() ?? null;
    if (this.interrupted) {
      const { route, position } = this.interrupted;
      this.state.unfinished = { name: route.name || `${route.kind === 'trip' ? 'Trip' : 'Route'} to ${route.waypoints.at(-1).label}`, kind: route.kind === 'trip' ? 'trip' : 'route', mode: route.mode, stoppedAt: position.at, progress: Math.min(1, Math.max(0, position.progress || 0)) };
    }
    this.state.loaded = true;
    this.notify();
    return this.snapshot();
  }
  async init() {
    await this.load();
    return this.scanDevices();
  }
  snapshot() { return structuredClone(this.state); }
  // Optional API key status (never the key itself) and its notices, such as the usage warning.
  setProviders(status, notice = null) {
    this.state.providers = status;
    if (notice) this.state.warning = notice;
    this.notify();
  }
  notify() { this.emit('state', this.snapshot()); }
  async persist() {
    const { savedPlaces, recentPlaces, session, preferences } = this.state;
    await this.store.save({ schemaVersion: 1, savedPlaces, recentPlaces, session, preferences });
  }
  async exclusive(fn) {
    if (this.state.busy) throw new Error('Wait for the current device operation to finish.');
    // Wait for any scan before making device state decisions, then prevent another scan.
    this.state.busy = true; this.notify();
    try { if (this.scanning) await this.scanning; if (this.routeUpdate) await this.routeUpdate; await fn(); }
    finally { this.state.busy = false; this.notify(); }
    return this.snapshot();
  }
  async scanDevices() {
    if (this.closing) return this.snapshot();
    this.noteQuietPhone(); this.reviewHealth(); this.superviseRoute();
    if (this.scanning) return this.scanning;
    if (this.state.busy) return this.snapshot();
    this.scanning = this.scan();
    try { await this.scanning; } finally { this.scanning = null; }
    await this.reconnectIfNeeded();
    return this.snapshot();
  }
  // Runs on every poll, even while a command waits, so the interface never presents a silent phone as fine.
  noteQuietPhone() {
    const current = this.state.session;
    if (current?.status !== 'active' || current.platform !== 'ios' || current.connection !== 'wifi') return;
    const quiet = this.now() - Date.parse(current.lastRefreshAt) > 5000;
    if (quiet === (current.message === QUIET_MESSAGE)) return;
    current.message = quiet ? QUIET_MESSAGE : 'Your iPhone is answering over Wi-Fi again.';
    this.notify();
  }
  noteAnswer(current) {
    this.health.answered(this.now(), current.platform);
    this.reviewHealth(); this.superviseRoute();
  }
  noteDrop() { this.health.dropped(this.now()); this.unsteadyAlertAt = this.now(); this.reviewHealth(); }
  // Warns once while the connection still works. A drop has its own notification.
  reviewHealth() {
    const session = this.state.session, previous = this.state.health;
    if (!session) this.health.reset();
    const next = session?.status === 'active' ? this.health.report(this.now()) : null;
    this.state.health = next;
    if (JSON.stringify(next) !== JSON.stringify(previous)) this.notify();
    if (next?.status !== 'unsteady' || previous?.status === 'unsteady' || this.now() - this.unsteadyAlertAt < UNSTEADY_ALERT_GAP_MS) return;
    this.unsteadyAlertAt = this.now();
    this.alert('attention', 'Phone connection is unreliable', `${healthSummary(next)} If the connection drops, your phone may show its real location.`);
  }
  // Main reports this on every poll; only a change matters.
  setOnBattery(onBattery) {
    if (this.state.onBattery === onBattery) return;
    this.state.onBattery = onBattery;
    if (onBattery && this.state.session?.status === 'active') this.alert('attention', 'Computer is on battery', 'It may go to sleep and end the phone connection. Plug it in to keep the location running.');
    this.notify();
  }
  // Continues a route that Wraith paused itself, from the point the phone already holds.
  superviseRoute() {
    const route = this.state.route, current = this.state.session;
    if (!route?.autoResume || route.status !== 'paused' || this.state.busy || this.suspended || this.closing) return;
    const pausedMs = this.now() - route.pausedAt;
    if (pausedMs > AUTO_RESUME_LIMIT_MS) {
      route.autoResume = false; route.message = 'Paused for more than 10 minutes. Press Resume to continue from this point.';
      this.alert('autoPaused', `${this.tripName()} still paused`, 'The connection took more than 10 minutes to recover, so Wraith is waiting for you to press Resume.');
      this.notify(); return;
    }
    if (current?.status !== 'active' || current.deviceId !== route.deviceId) return;
    if (this.health.onTime >= AUTO_RESUME_ANSWERS) { this.continueRoute(); this.notify(); return; }
    if (pausedMs > PAUSE_ALERT_MS && !route.pauseAlerted) {
      route.pauseAlerted = true;
      this.alert('autoPaused', `${this.tripName()} paused`, 'Your phone is answering slowly. It continues once the connection is steady.');
    }
  }
  tripName() { return { wander: 'Wandering', trip: 'Trip' }[this.state.route?.kind] ?? 'Route'; }
  continueRoute({ fromStandstill = false } = {}) {
    const route = this.state.route;
    route.status = 'running'; route.autoResume = false; route.message = this.routeRunningMessage();
    // Paused time never counts as travel. An aircraft can't stop in the air, so it keeps its speed.
    const airborne = this.motion?.altitudeMeters?.() != null;
    if (!airborne && (fromStandstill || this.clock() - this.routeStepAt > BRIEF_GAP_MS)) this.motion?.halt();
    this.routeStepAt = this.clock(); this.scheduleRouteTick();
  }
  async scan() {
    const previousDevices = this.state.devices;
    // Only the offer to switch a live USB phone to Wi-Fi needs this, and on Windows it starts PowerShell.
    if (this.state.session?.status === 'active' && this.state.session.connection !== 'wifi' && this.now() - this.networkCheckedAt >= 15000) await this.checkNetwork();
    const results = await Promise.all(Object.entries(this.adapters).map(async ([platform, adapter]) => {
      try {
        const status = await adapter.status();
        const devices = status.available ? await adapter.list() : [];
        return { platform, status, devices };
      } catch (error) { return { platform, status: { available: false, message: error.message }, devices: [] }; }
    }));
    this.state.devices = results.flatMap(r => r.devices);
    this.state.runtime = Object.fromEntries(results.map(r => [r.platform, r.status]));
    const active = this.state.session;
    const connected = active && this.state.devices.some(d => d.id === active.deviceId && d.state !== 'offline' && d.state !== 'unauthorized');
    if (connected) this.deviceMisses.delete(active.deviceId);
    if (active && active.status === 'active' && !connected) {
      const misses = (this.deviceMisses.get(active.deviceId) || 0) + 1;
      this.deviceMisses.set(active.deviceId, misses);
      const lastConfirmation = Date.parse(active.lastRefreshAt || '');
      const graceMs = active.platform === 'ios' && active.connection === 'wifi' ? IOS_WIFI_GRACE_MS : Math.max(6000, (active.refreshIntervalMs || 1000) * 3);
      const refreshStillAlive = active.platform === 'ios' && Number.isFinite(lastConfirmation) && this.now() - lastConfirmation <= graceMs;
      // usbmux/ADB enumeration can briefly omit a connected phone. An active
      // iPhone DVT acknowledgement is stronger evidence than a discovery miss.
      if (refreshStillAlive || misses < 2) {
        // Do not make the selected phone card and controls flash disconnected
        // during a discovery result that we have deliberately classified as a
        // transient miss. The next scan or a transport-loss event resolves it.
        const previousDevice = previousDevices.find(device => device.id === active.deviceId);
        if (previousDevice && !this.state.devices.some(device => device.id === active.deviceId)) {
          this.state.devices.push({ ...previousDevice });
        }
        this.notify(); return this.snapshot();
      }
      this.stopDrift();
      active.status = this.canResume(active) ? 'waiting' : 'unknown';
      this.alert('attention', 'Phone disconnected', `${active.deviceName || 'Your phone'} is no longer connected. Wraith will reconnect it when it's available.`);
      this.pauseRouteMotion('Phone disconnected.', true);
      this.noteDrop();
      active.autoReconnect = this.canResume(active);
      active.message = active.autoReconnect ? 'Phone disconnected. Waiting to reconnect this phone and resume the selected location.' : 'Phone disconnected. Connect this phone, then retry the location or restore it.';
      this.retryAt = 0;
      await this.persist();
    }
    await this.discardUnresolvedSessionForDifferentPhone();
    await this.rememberAndroidWifi();
    this.notify(); return this.snapshot();
  }
  async checkNetwork() {
    this.networkCheckedAt = this.now();
    this.state.network = await this.network().catch(() => ({wifi: false}));
  }
  async discardUnresolvedSessionForDifferentPhone() {
    const previous = this.state.session;
    if (!previous || !REPLACEABLE_SESSION_STATUSES.has(previous.status)) return false;
    // Other paired phones come and go on Wi-Fi. One showing up is no reason to give up on a phone
    // Wraith is still trying to reach; Restore gives it up.
    if (previous.connection === 'wifi' && this.canResume(previous)) return false;
    const replacement = this.state.devices.find(device => device.id !== previous.deviceId &&
      (previous.platform === 'ios' || (previous.connection || 'usb') === 'usb' || previous.hardwareId) && ['usb', 'wifi'].includes(device.connection) && USABLE_REPLACEMENT_STATES.has(device.state));
    if (!replacement) return false;

    // A recovery record from another phone must not lock the newly connected
    // phone out of Set/Prepare. Persist its removal before dropping transport
    // bookkeeping so a disk failure still leaves an honest recoverable record.
    const recovery = {
      resumeSessionId: this.resumeSessionId,
      retryAt: this.retryAt,
      retryAttempts: this.retryAttempts,
    };
    this.state.session = null;
    this.resumeSessionId = null;
    this.retryAt = 0;
    this.retryAttempts = 0;
    try {
      await this.persist();
    } catch (error) {
      this.state.session = previous;
      Object.assign(this, recovery);
      this.state.warning = `Could not clear the previous phone record: ${error.message}`;
      return false;
    }

    this.deviceMisses.delete(previous.deviceId);
    this.pauseRouteMotion(); this.state.route = null; this.motion = null; this.wander = null; this.stopDrift();
    const oldId = typeof previous.deviceId === 'string' ? previous.deviceId : null;
    const oldSerial = typeof previous.serial === 'string' ? previous.serial : oldId?.replace(/^[^:]+:/, '');
    if (oldId && oldSerial && typeof previous.platform === 'string') {
      const oldDevice = {
        id: oldId,
        serial: oldSerial,
        name: previous.deviceName || 'Previous phone',
        platform: previous.platform,
        connection: previous.connection || 'usb',
        ...(previous.hardwareId ? {hardwareId: previous.hardwareId} : {}),
        state: 'offline',
      };
      try {
        await this.adapters[previous.platform]?.reset?.(oldDevice);
      } catch (error) {
        this.state.warning = `The previous phone record was cleared, but its old transport could not be closed: ${error.message}`;
      }
    }
    return true;
  }
  device(id) {
    if (typeof id !== 'string') throw new Error('Select a connected phone.');
    const device = this.state.devices.find(d => d.id === id && d.connection === (this.state.preferences.connection || 'usb'));
    if (!device) throw new Error('That phone is no longer connected. Reconnect it and refresh.');
    if (['unauthorized', 'offline'].includes(device.state)) throw new Error(device.detail || 'Unlock your phone and trust this computer.');
    return device;
  }
  async setConnection(connection) {
    if (!['usb', 'wifi'].includes(connection)) throw new Error('Choose USB or Wi-Fi.');
    if (connection === (this.state.preferences.connection || 'usb')) return this.snapshot();
    if (this.state.session?.status === 'active') return this.switchConnection(this.state.session.deviceId, connection);
    // Nothing is live to hand over. Keep the record and look for the same phone on the other
    // connection, so an unplugged cable or lost Wi-Fi never forces a restore that can't be sent.
    await this.exclusive(async () => {
      const current = this.state.session, previous = this.state.preferences.connection;
      const saved = current && { connection: current.connection, message: current.message };
      this.state.preferences.connection = connection;
      if (current) {
        current.connection = connection;
        current.message = `Looking for this phone over ${connectionName(connection)}. ${this.canResume(current) ? 'Wraith will resume the selected location when it appears.' : 'When it appears, choose Retry location or Restore.'}`;
      }
      try { await this.persist(); } catch (error) { this.state.preferences.connection = previous; if (current) Object.assign(current, saved); throw error; }
      for (const adapter of Object.values(this.adapters)) adapter.connection = connection;
      this.state.devices = [];
      this.retryAt = 0;
      await this.scan();
      const device = current && this.state.session === current && this.state.devices.find(item => item.id === current.deviceId);
      if (device) {
        Object.assign(current, { serial: device.serial, ...(device.hardwareId ? { hardwareId: device.hardwareId } : {}) });
        await this.persist();
      }
    });
    await this.reconnectIfNeeded();
    return this.snapshot();
  }
  useTailscale(value, platform = 'ios') {
    const phone = platform === 'ios' ? 'iPhone' : 'Android phone';
    const next = value ? { host: tailscaleAddress(value.host), serial: text(value.serial, '', 256), name: text(value.name, phone, 120), osVersion: text(value.osVersion, '', 40) } : null;
    if (next && platform === 'android' && next.host.includes(':')) throw new Error('Enter the Android phone\'s Tailscale address that starts with 100.');
    if (next && !(platform === 'ios' ? /^[A-Za-z0-9-]{8,80}$/ : /^[A-Za-z0-9][A-Za-z0-9._-]*$/).test(next.serial)) throw new Error(`Connect the ${phone} by USB first, so Wraith knows which phone this address belongs to.`);
    this.state.preferences[TAILSCALE_PREFERENCE[platform]] = next;
    if (this.adapters[platform]) this.adapters[platform].tailscale = next;
  }
  // The last Android phone used over Wi-Fi, so it can be found again like an iPhone.
  // Tailscale addresses are left out: those are only used while saved in Settings.
  useAndroidWifi(value) {
    let next = null;
    try { if (value && typeof value.serial === 'string' && value.serial) next = { endpoint: wifiEndpoint(value.endpoint), serial: text(value.serial, '', 256) }; } catch { /* Not an address Wraith can use. */ }
    if (next && isTailscaleAddress(next.endpoint.split(':')[0])) next = null;
    this.state.preferences.androidWifi = next;
    if (this.adapters.android) this.adapters.android.lastWifi = next;
  }
  async rememberAndroidWifi() {
    const phones = this.state.devices.filter(device => device.platform === 'android' && device.connection === 'wifi' && device.state === 'ready' && device.hardwareId);
    const phone = phones.find(device => device.id === this.state.session?.deviceId) || phones[0], saved = this.state.preferences.androidWifi;
    if (!phone || (saved?.endpoint === phone.serial && saved.serial === phone.hardwareId)) return;
    // Paired phones can appear under a discovery name instead of an address; ADB finds those itself.
    if (!/^[\d.]+:\d+$/.test(phone.serial) || isTailscaleAddress(phone.serial.split(':')[0])) return;
    this.useAndroidWifi({ endpoint: phone.serial, serial: phone.hardwareId });
    try { await this.persist(); } catch { this.state.warning = 'Could not save the phone\'s Wi-Fi address.'; }
  }
  // Saving an address contacts nothing. Switch to Wi-Fi over USB does the pairing.
  async setTailscaleAddress(value, platform = 'ios') {
    if (!Object.hasOwn(TAILSCALE_PREFERENCE, platform)) throw new Error('Choose iPhone or Android.');
    const host = value == null || value === '' ? null : tailscaleAddress(value);
    return this.exclusive(async () => {
      const session = this.state.session, previous = this.state.preferences[TAILSCALE_PREFERENCE[platform]];
      if (session?.platform === platform && session.connection === 'wifi') throw new Error('Restore the current phone location before changing its Tailscale or Meshnet address.');
      let next = null;
      if (host) {
        const phones = this.state.devices.filter(device => device.platform === platform && device.connection === 'usb' && device.state === 'ready');
        if (phones.length > 1) throw new Error('Connect only the phone this address belongs to.');
        next = { ...(phones[0] || previous || {}), host };
      }
      this.useTailscale(next, platform);
      try { await this.persist(); } catch (error) { this.useTailscale(previous, platform); throw error; }
    });
  }
  // Read-only, so it runs beside a live location instead of blocking it.
  async checkWifiSetup({ platform, deviceId } = {}) {
    if (this.state.busy) throw new Error('Wait for the current device operation to finish.');
    const { devices, session, preferences } = this.state;
    const phone = devices.find(device => device.id === (session?.deviceId || deviceId)) || devices.find(device => device.platform === platform) || null;
    // The iPhone helper takes one request at a time, so a search would hold up route steps.
    if (this.state.route?.status === 'running' && session?.connection !== 'wifi') throw new Error('Pause the route first, then check your setup.');
    const chosen = session?.platform || phone?.platform || platform;
    if (!Object.hasOwn(TAILSCALE_PREFERENCE, chosen)) throw new Error('Choose iPhone or Android.');
    await this.checkNetwork();
    return wifiChecks(await gatherWifiFacts({ platform: chosen, phone, session, saved: preferences[TAILSCALE_PREFERENCE[chosen]], adapter: this.adapters[chosen], network: this.state.network }));
  }
  switchToWifi(id) { return this.switchConnection(id, 'wifi'); }
  // iOS returns to the real location when the connection sending a simulated one closes. So the
  // new connection takes over the location first, and only then does the old one close.
  async switchConnection(id, connection) {
    return this.exclusive(async () => {
      const from = this.device(id), current = this.state.session, adapter = this.adapters[from.platform];
      const name = connectionName(connection);
      if (from.connection === connection) throw new Error(`This phone already uses ${name}.`);
      if (connection === 'wifi' && from.state !== 'ready') throw new Error('Connect and prepare your phone over USB first.');
      if (current && (current.deviceId !== id || current.status !== 'active')) throw new Error('The phone connection changed. Try switching again.');
      const wasRunning = this.state.route?.status === 'running';
      this.pauseRouteMotion(`Switching to ${name}.`, true);
      const resumeMotion = () => {
        if (wasRunning && this.state.route?.status === 'paused' && this.state.session?.status === 'active' && !this.closing && !this.suspended) {
          this.continueRoute();
        }
        if (!this.routeLocked()) this.startDrift(this.state.session);
      };
      const use = (device, item) => {
        this.adapters[device.platform] = item;
        for (const each of Object.values(this.adapters)) each.connection = device.connection;
        this.state.preferences.connection = device.connection;
        this.state.devices = [device];
      };
      try {
        this.notify();
        const next = current ? this.successor = adapter.successor(connection) : adapter;
        const to = connection === 'wifi' ? await adapter.prepareWifi(from) : (await next.list()).find(device => device.id === id);
        if (to?.id !== id || to.platform !== from.platform || to.connection !== connection || to.state !== 'ready') {
          throw new Error(connection === 'wifi' ? 'The same phone is not ready on Wi-Fi. Keep the USB cable connected.' : to?.detail || 'This phone was not found over USB. Connect the cable and unlock the phone, then try again.');
        }
        if (this.closing || this.suspended) throw new Error('The switch was interrupted.');
        const { latitude, longitude } = current || {}, sessionId = randomUUID();
        const result = current && await next.set(to, { latitude, longitude, sessionId });
        if (this.closing || this.suspended) throw new Error('The switch was interrupted.');
        // The old connection may have dropped meanwhile; the new one holds the location either way.
        const before = { ...current };
        use(to, next);
        if (current) {
          this.health.reset(); // How steady the old connection was says nothing about this one.
          Object.assign(current, { id: sessionId, serial: to.serial, connection, ...(to.hardwareId ? { hardwareId: to.hardwareId } : {}), refreshCount: 0 });
          this.confirmActive(current, result);
          current.message = connection === 'wifi' ? 'Connected over Wi-Fi. You can unplug the USB cable.' : 'Connected over USB. Keep the cable connected.';
        }
        try { await this.persist(); }
        catch (error) {
          use(from, adapter);
          if (current) {
            for (const key of Object.keys(current)) if (!Object.hasOwn(before, key)) delete current[key];
            Object.assign(current, before); this.resumeSessionId = current.id;
          }
          throw error;
        }
        if (current) {
          await adapter.dispose({ restore: false }).catch(() => {});
          // Closing the old connection may clear the phone's location, so send it again at once.
          if (current.status === 'active') {
            await next.update(to, { latitude, longitude, sessionId }).catch(error => this.sessionEnded({ deviceId: id, sessionId, error: error.message }));
          }
        }
        resumeMotion();
      } catch (error) {
        if (this.successor) await this.successor.dispose({ restore: false }).catch(() => {});
        resumeMotion();
        throw new Error(`${error.message}${current?.status === 'active' ? ` Your location is still running over ${connectionName(from.connection)}.` : ''}`);
      } finally { this.successor = null; }
    });
  }
  async connectWifi(input) {
    return this.exclusive(async () => {
      const recoveringAndroid = input?.platform === 'android' && this.state.session?.platform === 'android' && this.state.session?.connection === 'wifi' && REPLACEABLE_SESSION_STATUSES.has(this.state.session?.status);
      if (this.state.session && !recoveringAndroid) throw new Error('Restore the current location before pairing a phone.');
      if (input?.platform === 'ios') {
        const device = this.device(input.deviceId);
        if (device.platform !== 'ios' || device.connection !== 'usb') throw new Error('Connect and select the iPhone by USB first.');
        await this.adapters.ios.enableWifi(device);
      } else if (input?.platform === 'android') {
        await this.adapters.android.connectWifi(input);
      } else throw new Error('Choose iPhone or Android.');
      await this.scan();
    });
  }
  async prepareDevice(id) {
    return this.exclusive(async () => {
      const device = this.device(id);
      const current = this.state.session;
      if (current && (current.deviceId !== device.id || current.status === 'active')) throw new Error('Restore the current session before preparing a phone.');
      if (current) {
        this.resumeSessionId = null; current.autoReconnect = false;
        await this.persist();
        await this.adapters[device.platform].reset?.(device);
      }
      await this.adapters[device.platform].prepare(device);
      await this.scan(); return this.snapshot();
    });
  }
  // `commit` takes over a new route's motion once nothing can refuse the start any more, so a
  // refused start leaves the current route, wander, schedule and unfinished route as they were.
  async applyLocation(input, route = null, options = null, commit = () => {}) {
    const point = place(input);
    return this.exclusive(async () => {
      this.assertNoJump(input?.deviceId, point);
      if (!route) this.assertNearScheduledStart(point);
      const device = this.device(input.deviceId);
      const previous = this.state.session;
      if (previous && previous.deviceId !== device.id) {
        throw new Error('Restore the previous phone session before setting another location.');
      }
      this.pauseRouteMotion();
      this.stopDrift();
      const recovering = previous && previous.status !== 'active';
      const wasLive = previous && this.canResume(previous);
      // A held place keeps its exact anchor; natural drift wobbles around it.
      const current = { id: randomUUID(), deviceId: device.id, platform: device.platform, deviceName: device.name, serial: device.serial, connection: device.connection, ...(device.hardwareId ? {hardwareId: device.hardwareId} : {}), ...point, ...(route ? {} : { anchor: { latitude: point.latitude, longitude: point.longitude } }), status: 'applying', autoReconnect: Boolean(wasLive), refreshCount: 0, lastRefreshAt: null, message: recovering ? 'Reconnecting this phone and sending the new location…' : 'Sending the selected location to your phone…', startedAt: new Date(this.now()).toISOString() };
      this.state.session = current;
      // Journal before device mutation, so a crash cannot discard an unresolved session.
      try { await this.persist(); }
      catch (error) { this.state.session = previous; throw error; }
      const previousRoute = this.state.route;
      commit();
      this.state.route = route ? { id: route.id, deviceId: device.id, status: 'starting', mode: options.mode, realistic: options.realistic, topSpeedMph: options.topSpeedMph, speedMph: 0, limitMph: null, limitPosted: false, waiting: false, distanceMeters: route.distanceMeters, traveledMeters: 0, remainingSeconds: options.remainingSeconds, ...(options.gateMinutes ? { gateMinutes: options.gateMinutes } : {}), point, message: 'Sending the route start to your phone…', ...(options.extra || {}) } : null;
      if (!route) {
        if (previousRoute && previousRoute.kind !== 'wander') this.forgetUnfinished();
        this.motion = null; this.wander = null;
      }
      this.notify();
      this.resumeSessionId = wasLive ? current.id : null;
      this.retryAt = 0; this.retryAttempts = 0;
      try {
        if (recovering) await this.adapters[device.platform].reset?.(device);
        const result = await this.adapters[device.platform].set(device, { ...point, sessionId: current.id });
        if (this.closing) throw new Error('Wraith is closing; this session must be checked when it reopens.');
        if (['unknown', 'waiting'].includes(current.status)) throw new Error(current.message);
        this.confirmActive(current, result);
        // Only held places are recent places; a route or wander start is not a place the user chose.
        if (!route) this.state.recentPlaces = [{ id: randomUUID(), ...point, usedAt: new Date(this.now()).toISOString() }, ...this.state.recentPlaces.filter(p => p.latitude !== point.latitude || p.longitude !== point.longitude)].slice(0, 12);
        await this.persist();
        if (!route) this.startDrift(current);
        return this.snapshot();
      } catch (error) {
        this.pauseRouteMotion('Could not start the route. Reconnect this phone, then resume.');
        current.status = 'unknown';
        current.message = `Could not confirm the location: ${error.message} You can retry on this phone or use Restore.`;
        this.scheduleRetry(current);
        await this.persist(); throw error;
      }
    });
  }
  // `keepRoute` is for closing Wraith, which should offer to continue the route next time.
  async stopLocation({ keepRoute = false } = {}) {
    // Cancel automatic recovery even when the cable is absent. A failed clear
    // must never cause the next device scan to resume something the user stopped.
    const recovering = this.recoveryPromise;
    if (this.state.busy && !recovering) throw new Error('Wait for the current device operation to finish.');
    this.clearSchedule();
    this.holdRoute();
    this.stopDrift();
    this.resumeSessionId = null;
    if (this.state.session) this.state.session.autoReconnect = false;
    if (recovering) await recovering.catch(() => {});
    return this.exclusive(async () => {
      const session = this.state.session;
      if (!session) return this.snapshot();
      const recovering = session.status !== 'active';
      let device;
      try { device = this.device(session.deviceId); }
      catch (error) {
        session.status = 'unknown'; session.message = 'Automatic reconnect is paused. Connect this phone to stop its location simulation.';
        await this.persist(); throw error;
      }
      session.status = 'stopping'; session.message = 'Asking the phone to resume real location…';
      await this.persist(); this.notify();
      try {
        if (recovering) await this.adapters[device.platform].reset?.(device);
        await this.adapters[device.platform].clear(device);
        this.state.session = null; await this.persist();
        if (!keepRoute && this.state.route && this.state.route.kind !== 'wander') this.forgetUnfinished();
        this.state.route = null; this.motion = null; this.wander = null; this.reviewHealth(); return this.snapshot();
      } catch (error) {
        this.state.session = session;
        session.status = 'unknown'; session.message = `Restoration could not be confirmed: ${error.message}`;
        await this.persist(); throw error;
      }
    });
  }
  async sessionEnded({ deviceId, sessionId, error, retry = true }) {
    const current = this.state.session;
    if (current?.deviceId !== deviceId || (sessionId && sessionId !== current.id) || current.status === 'stopping') return;
    const wasLive = ['active', 'applying', 'reconnecting'].includes(current.status), wasActive = current.status === 'active';
    if (!retry) this.resumeSessionId = null;
    this.pauseRouteMotion('Connection interrupted.', this.canResume(current));
    this.stopDrift();
    current.autoReconnect = this.canResume(current);
    current.status = current.autoReconnect ? 'waiting' : 'unknown';
    current.message = error || 'The device connection ended.';
    if (current.autoReconnect) current.message += ' Wraith will reconnect this phone and resume the selected location.';
    if (wasActive) this.noteDrop();
    if (wasLive && !this.suspended) this.alert('attention', 'Phone needs attention', current.message);
    this.retryAt = 0;
    try { await this.persist(); } catch { this.state.warning = 'Could not save session recovery state.'; }
    this.notify();
  }
  canResume(session = this.state.session) {
    return Boolean(session && this.resumeSessionId === session.id && !this.closing);
  }
  confirmActive(current, result = {}) {
    current.status = 'active'; current.autoReconnect = true;
    current.message = current.platform === 'ios' ? 'Sending the selected location every second while the phone stays connected.' : 'The phone helper sends the selected location every two seconds.';
    current.lastRefreshAt = result?.refreshedAt || new Date(this.now()).toISOString();
    current.refreshCount = Math.max(current.refreshCount || 0, result?.refreshCount || 1);
    current.refreshSource = current.platform === 'ios' ? 'command-ack' : 'helper-readback';
    current.refreshIntervalMs = current.platform === 'ios' ? 1000 : 2000;
    this.resumeSessionId = current.id;
    this.deviceMisses.delete(current.deviceId);
    this.retryAt = 0; this.retryAttempts = 0;
    this.health.started(this.now()); this.reviewHealth();
  }
  locationRefreshed({ deviceId, sessionId, latitude, longitude, refreshedAt, refreshCount, refreshIntervalMs, source }) {
    const current = this.state.session;
    const tolerance = source === 'helper-readback' ? 0.00000015 : 0;
    if (!current || current.status !== 'active' || current.deviceId !== deviceId || current.id !== sessionId ||
      !Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(current.latitude - latitude) > tolerance ||
      Math.abs(current.longitude - longitude) > tolerance || !Number.isFinite(Date.parse(refreshedAt))) return;
    current.lastRefreshAt = refreshedAt;
    current.refreshCount = Number.isInteger(refreshCount) ? Math.max(current.refreshCount || 0, refreshCount) : (current.refreshCount || 0) + 1;
    current.refreshSource = source || (current.platform === 'ios' ? 'command-ack' : 'helper-readback');
    current.refreshIntervalMs = refreshIntervalMs || current.refreshIntervalMs;
    this.deviceMisses.delete(current.deviceId);
    this.noteAnswer(current);
    // Keep one-second acknowledgements in memory; journal only intent/state transitions.
    this.notify();
  }
  scheduleRetry(current) {
    current.autoReconnect = this.canResume(current);
    if (current.autoReconnect) {
      this.retryAttempts++;
      this.retryAt = this.now() + Math.min(15000, 2000 * 2 ** Math.min(this.retryAttempts - 1, 3));
    }
  }
  async reconnectIfNeeded() {
    const current = this.state.session;
    if (!this.canResume(current) || this.suspended || this.state.busy || this.now() < this.retryAt ||
      !['waiting', 'unknown'].includes(current.status)) return;
    const device = this.state.devices.find(d => d.id === current.deviceId && d.connection === (current.connection || 'usb') && d.state === 'ready');
    if (!device) return;
    const operation = this.exclusive(async () => {
      if (this.state.session !== current || !this.canResume(current)) return;
      current.id = randomUUID(); this.resumeSessionId = current.id;
      current.status = 'reconnecting'; current.message = 'Reconnecting this phone and resuming the selected location…';
      try {
        await this.persist(); this.notify();
        await this.adapters[device.platform].reset?.(device);
        if (!this.canResume(current)) { current.status = 'unknown'; return; }
        const result = await this.adapters[device.platform].set(device, { latitude: current.latitude, longitude: current.longitude, label: current.label, sessionId: current.id });
        if (!this.canResume(current)) {
          current.status = 'unknown'; current.autoReconnect = false;
          current.message = 'Automatic reconnect was cancelled. Stop the simulation or retry manually.';
          await this.persist(); return;
        }
        if (['unknown', 'waiting'].includes(current.status)) throw new Error(current.message);
        this.confirmActive(current, result);
        await this.persist();
        this.alert('reconnected', 'Phone reconnected', `${current.deviceName || 'Your phone'} is connected again and holding its location.`);
        this.startDrift(current);
      } catch (error) {
        current.status = 'waiting'; current.message = `Reconnect failed: ${error.message} Wraith will retry while this phone is available.`;
        this.scheduleRetry(current);
        await this.persist();
      }
    });
    this.recoveryPromise = operation;
    try { await operation; } finally { if (this.recoveryPromise === operation) this.recoveryPromise = null; }
  }
  async suspend() {
    this.suspended = true;
    if (this.state.session) await this.sessionEnded({ deviceId: this.state.session.deviceId, error: 'Computer sleep interrupted the connection.' });
  }
  async resume() { this.suspended = false; return this.scanDevices(); }
  getRoute() { return this.plannedRoute ? structuredClone(this.plannedRoute) : null; }
  // A running or paused route owns the phone. An arrived route only holds the
  // destination, so planning, loading and fixed locations are allowed again.
  routeLocked() { return Boolean(this.state.route && this.state.session && this.state.route.status !== 'completed'); }
  assertRouteEditable() {
    this.assertNotScheduled();
    if (this.state.busy || this.routeLocked()) throw new Error('Wait for the route to arrive or restore real location before changing the route.');
  }
  assertNotScheduled() { if (this.state.schedule) throw new Error('Cancel the scheduled start first.'); }
  usePlannedRoute(route) {
    this.routePath = measurePath(route.coordinates);
    this.plannedRoute = route;
    return this.getRoute();
  }
  async planRoute(input) {
    this.assertRouteEditable();
    const waypoints = Array.isArray(input) ? input : input?.waypoints;
    const mode = Array.isArray(input) ? 'drive' : input?.mode || 'drive';
    const route = await this.router.plan(waypoints, { mode });
    this.assertRouteEditable();
    return this.usePlannedRoute(route);
  }
  // Looks near one stop, only when the user asks for walks to and from the car.
  async findParking(input) {
    const point = place(input);
    this.assertRouteEditable();
    return this.router.parking(point);
  }
  // A trip uses a speed for each travel mode, all checked like a route's single speed.
  tripOptions(route, input) {
    const { realistic, gateMinutes } = this.routeOptions({ mode: 'walk' }, { ...input, mode: null, topSpeedMph: null });
    if (input.speeds != null && typeof input.speeds !== 'object') throw new Error('Invalid route speeds.');
    if (this.guarded() && !realistic && route.legs.some(leg => leg.mode === 'fly')) throw new Error('Turn on Realistic motion for flights, or turn off Keep travel believable in Settings.');
    const speeds = Object.fromEntries(Object.keys(MODES).map(mode => {
      const mph = input.speeds?.[mode];
      if (mph != null && !Number.isFinite(mph)) throw new Error('Invalid route speed.');
      const speed = clampSpeedMph(mode, mph ?? MODES[mode].defaultMph);
      return [mode, this.guarded() ? guardSpeedMph(mode, speed) : speed];
    }));
    const mode = route.legs[0].mode;
    return { mode, realistic, topSpeedMph: speeds[mode], speeds, gateMinutes: gateMinutes ?? clampGateMinutes(input.gateMinutes, this.guarded()) };
  }
  // The airport maps at both ends of the planned flight, which following a real plane relies on.
  async followedAirports() {
    const route = this.plannedRoute, leg = singleFlight(route);
    if (!(route?.legs ?? [route]).some(item => item?.provider === 'flight')) throw new Error('Plan a Fly route first.');
    if (!leg) throw new Error('Wraith can follow one real flight at a time. Plan a route with one flight between two stops.');
    const { departure, arrival } = leg.profile.flights[0];
    if (!departure || !arrival) throw new Error('Wraith needs an airport map at both stops to follow a real flight. Put each stop on an airport.');
    const [from, to] = await Promise.all([departure, arrival].map(end => this.router.airports.read(end.airport)));
    return { from, to };
  }
  // Real flights for the planned route, or the one typed in.
  async findFlights(number) { return this.flights.find({ ...await this.followedAirports(), number: text(number) }); }
  routeOptions(route, input = {}) {
    if (route.kind === 'trip') return this.tripOptions(route, input);
    // Routed paths follow one network; a recorded GPX track can be replayed in any mode.
    const mode = route.provider === 'gpx' && MODES[input.mode] ? input.mode : MODES[route.mode] ? route.mode : 'drive';
    if (input.realistic != null && typeof input.realistic !== 'boolean') throw new Error('Invalid realistic motion setting.');
    if (input.topSpeedMph != null && !Number.isFinite(input.topSpeedMph)) throw new Error('Invalid route speed.');
    if (input.gateMinutes != null && !Number.isFinite(input.gateMinutes)) throw new Error('Invalid gate wait.');
    // Older callers without options keep the original constant 45 mph playback.
    const realistic = input.realistic ?? false;
    const guarded = this.guarded();
    if (mode === 'fly' && route.distanceMeters < MIN_FLIGHT_METERS) throw new Error(`This track is too short to fly. Flights must be at least ${MIN_FLIGHT_METERS / 1000} km, so choose another travel mode.`);
    if (guarded && mode === 'fly' && !realistic) throw new Error('Turn on Realistic motion for flights, or turn off Keep travel believable in Settings.');
    let topSpeedMph = clampSpeedMph(mode, input.topSpeedMph ?? (realistic ? MODES[mode].defaultMph : CONSTANT_SPEED_MPH));
    if (guarded) topSpeedMph = guardSpeedMph(mode, topSpeedMph);
    const options = { mode, realistic, topSpeedMph };
    return mode === 'fly' ? { ...options, gateMinutes: clampGateMinutes(input.gateMinutes, guarded) } : options;
  }
  guarded() { return this.state.preferences.travelGuardrails !== false; }
  wanderPace(mph) { const pace = clampSpeedMph('walk', mph); return this.guarded() ? guardSpeedMph('walk', pace) : pace; }
  // With guardrails on, a phone that holds a location only travels to a far place; it never jumps.
  assertNoJump(deviceId, target, advice = 'Choose New route from here to travel there') {
    const session = this.state.session;
    if (!this.guarded() || session?.status !== 'active' || session.deviceId !== deviceId || !Number.isFinite(session.latitude)) return;
    const meters = distanceBetween([session.longitude, session.latitude], [target.longitude, target.latitude]);
    if (meters > JUMP_WARN_METERS) throw new Error(`That would jump your phone ${(meters / 1609.344).toFixed(1)} miles at once. ${advice}, or turn off Keep travel believable in Settings.`);
  }
  routeRunningMessage(route = this.state.route) {
    if (route?.kind === 'wander') return route.phase === 'walking' ? 'Walking to a new spot in the wander area. Sending a location every second.' : 'Lingering for a moment before the next walk.';
    if (route?.following) {
      const flight = this.followedFlight();
      return `${flight.message()}${route.kind === 'trip' && flight.diverted ? ' The trip ends there.' : ''}`;
    }
    if (route?.kind === 'trip') {
      const stops = this.plannedRoute?.stops ?? [], to = stops[route.toStop]?.label ?? 'the next stop';
      const doing = route.staying ? `Staying at ${to}` : route.link ? `Walking near ${to}` : `${MODES[route.mode].verb} to ${to}`;
      return `${doing}. Sending a location every second.`;
    }
    if (route?.mode === 'fly') return route.realistic ? 'Flying with a gate wait, taxi, takeoff, cruise and landing for each flight. Sending a location every second.' : `Flying at ${Math.round(route.topSpeedMph)} mph. Sending a location every second.`;
    const verb = MODES[route?.mode]?.verb || 'Following the road';
    return route?.realistic ? `${verb} with realistic speeds, corners and stops. Sending a location every second.` : `${verb} at ${Math.round(route?.topSpeedMph ?? CONSTANT_SPEED_MPH)} mph. Sending a location every second.`;
  }
  // The one place that turns a planned route or trip into something that moves. Rush hour follows
  // the computer's clock.
  newMotion(route, options, { departAt = this.now(), follow = null } = {}) {
    const motion = createRouteMotion(route, { ...options, departAt: this.trafficClock(departAt), random: this.random });
    if (!follow) return motion;
    const leg = singleFlight(route);
    const flight = new FollowedFlight({ ...follow, route: { ...leg, id: route.id }, airports: this.router.airports, tracker: this.flights, now: this.now, random: this.random });
    return route.kind === 'trip' ? motion.follow(route.legs.indexOf(leg), flight) : flight;
  }
  // The flight that follows a real plane, alone or as one leg of a trip.
  followedFlight() { return this.motion instanceof FollowedFlight ? this.motion : this.motion?.followed ?? null; }
  trafficClock(at = this.now()) { return this.state.preferences.rushHour === false ? null : at; }
  // Checks everything that can be checked before the phone is touched.
  async prepareRoute({ deviceId, routeId, realistic, topSpeedMph, mode, gateMinutes, speeds, follow } = {}) {
    const route = this.plannedRoute;
    if (!route || route.id !== routeId) throw new Error('Plan the route before starting.');
    if (this.routeLocked()) throw new Error('Restore real location before starting another route, or wait for this one to arrive.');
    const options = this.routeOptions(route, { realistic: follow ? true : realistic, topSpeedMph, mode, gateMinutes, speeds });
    const gate = (route.legs?.[0] ?? route).profile?.flights?.[0]?.departure;
    this.assertNoJump(deviceId, pointAlong(this.routePath, 0), gate ? `This flight leaves from ${gate.gate ? `gate ${gate.gate} at ` : ''}${gate.airport}. Drive or walk there first` : undefined);
    if (!follow) return { route, options };
    const callsign = flightCallsign(follow.callsign), airports = await this.followedAirports();
    if (this.plannedRoute !== route || this.routeLocked()) throw new Error('The route changed. Start it again.');
    return { route, options, follow: { ...airports, callsign, underway: follow.underway === true } };
  }
  // `scheduled` carries the motion that a scheduled start was timed with, so its lights and waits stay the same.
  async startRoute(input = {}, scheduled = null) {
    const { deviceId } = input, { route, options, follow } = await this.prepareRoute(input);
    // Cancelled or replaced while the airport maps were read.
    if (scheduled && this.scheduled !== scheduled) return this.snapshot();
    if (scheduled) scheduled.started = true;
    const motion = scheduled?.motion ?? this.newMotion(route, options, { follow });
    return this.playRoute(deviceId, route, options, motion, motion.remainingSeconds());
  }
  async playRoute(deviceId, route, options, motion, totalSeconds) {
    const start = currentPoint(motion);
    const extra = { traveledMeters: motion.distance, ...(route.kind === 'trip' ? { kind: 'trip', progress: this.progress(motion, totalSeconds), speeds: options.speeds, ...this.tripPosition(motion) } : motion instanceof FollowedFlight ? { following: motion.label } : {}) };
    await this.applyLocation({ deviceId, ...start, label: `${route.kind === 'trip' ? 'Trip' : 'Route'} to ${route.waypoints.at(-1).label}` }, route, { ...options, remainingSeconds: motion.remainingSeconds(), extra }, () => {
      this.clearSchedule();
      this.wander = null;
      // Set before the first command so a failed start can still be resumed.
      this.motion = motion; this.totalSeconds = totalSeconds; this.playedOptions = options;
      this.interrupted = null; this.state.unfinished = null;
      this.unfinished?.start(route, options).catch(() => {});
      this.savePosition(route.id);
    });
    if (this.closing || this.suspended || this.state.session?.status !== 'active' || this.state.route?.status !== 'starting') return this.snapshot();
    this.state.route.status = 'running';
    this.state.route.message = this.routeRunningMessage();
    this.routeStepAt = this.clock();
    this.scheduleRouteTick(); this.notify(); return this.snapshot();
  }
  // Starts the planned route later, at a time to leave or in time to arrive. Never saved: like a
  // running route, it ends when Wraith closes.
  async scheduleRoute({ leaveAt = null, arriveAt = null, ...start } = {}) {
    const now = this.now(), target = leaveAt ?? arriveAt;
    if ((leaveAt == null) === (arriveAt == null) || !Number.isFinite(target)) throw new Error('Choose a time to leave or a time to arrive.');
    if (target <= now || target > now + SCHEDULE_AHEAD_MS) throw new Error('Choose a time within the next 24 hours.');
    if (this.state.busy) throw new Error('Wait for the current device operation to finish.');
    // Only the plane decides when it lands.
    if (start.follow && arriveAt != null) throw new Error('A real plane decides when you arrive. Choose Leave at instead.');
    // By the start, a plane that is leaving now is long gone, so wait for the next one with its number.
    if (start.follow) start.follow = { ...start.follow, underway: false };
    const { route, options, follow } = await this.prepareRoute(start);
    this.device(start.deviceId);
    const motion = this.newMotion(route, options, { departAt: target, follow });
    const secondsFrom = at => { motion.setClock?.(at); return motion.remainingSeconds(); };
    const leave = leaveAt ?? departureFor(secondsFrom, arriveAt);
    if (leave < now) throw new Error(`To arrive by ${clockTime(arriveAt)} you'd have to leave at ${clockTime(leave)}, which has passed. Choose a later time.`);
    this.clearSchedule();
    this.scheduled = { start, motion };
    this.state.schedule = { routeId: route.id, deviceId: start.deviceId, leaveAt: leave, arriveAt: follow ? null : leave + secondsFrom(leave) * 1000, label: route.waypoints.at(-1).label };
    this.armSchedule(); this.notify(); return this.snapshot();
  }
  async cancelSchedule() { this.clearSchedule(); this.notify(); return this.snapshot(); }
  clearSchedule() { clearTimeout(this.scheduleTimer); this.scheduleTimer = null; this.scheduled = null; this.state.schedule = null; }
  // Short timers, because a long one drifts when the computer sleeps or its clock changes.
  armSchedule(delay = Math.min(SCHEDULE_CHECK_MS, Math.max(0, this.state.schedule.leaveAt - this.now()))) {
    clearTimeout(this.scheduleTimer);
    this.scheduleTimer = setTimeout(() => this.checkSchedule(), delay);
    this.scheduleTimer.unref?.();
  }
  async checkSchedule() {
    const { schedule } = this.state, scheduled = this.scheduled;
    if (!schedule || this.closing) return;
    const lateMs = this.now() - schedule.leaveAt;
    if (lateMs < 0) { this.armSchedule(); return; }
    const ready = !this.state.busy && !this.suspended && this.state.devices.some(device => device.id === schedule.deviceId && device.state === 'ready' && device.connection === (this.state.preferences.connection || 'usb'));
    if (!ready && lateMs <= SCHEDULE_LATE_MS) { this.armSchedule(SCHEDULE_RETRY_MS); return; }
    try {
      if (lateMs > SCHEDULE_LATE_MS) throw new Error('Your phone or computer wasn\'t ready in time. Start the route yourself, or choose a new time.');
      await this.startRoute(scheduled.start, scheduled);
    } catch (error) {
      if (this.scheduled !== scheduled && !scheduled.started) return;
      this.clearSchedule();
      const message = `The route to ${schedule.label} didn't start at ${clockTime(schedule.leaveAt)}. ${error.message}`;
      this.state.warning = message;
      this.alert('attention', 'Scheduled route didn\'t start', message);
      this.notify();
    }
  }
  // A place too far from the start would make the scheduled route refuse to start later.
  assertNearScheduledStart(point) {
    if (!this.state.schedule || !this.guarded()) return;
    const start = pointAlong(this.routePath, 0);
    if (distanceBetween([point.longitude, point.latitude], [start.longitude, start.latitude]) > JUMP_WARN_METERS) throw new Error('Your scheduled route starts too far from this place. Choose a place near its start, or cancel the scheduled start first.');
  }
  tripPosition(motion) {
    const { mode, link, fromStop, toStop } = motion.current;
    return { mode, link, fromStop, toStop, staying: motion.staying, following: motion.following };
  }
  // Follows a trip into its next leg or stay, which changes the mode, speed and message shown.
  followLeg(route) {
    const next = this.tripPosition(this.motion);
    if (Object.entries(next).every(([key, value]) => route[key] === value)) return;
    Object.assign(route, next, { topSpeedMph: route.speeds[next.mode], flightPhase: null });
    if (route.status === 'running') route.message = this.routeRunningMessage();
    this.savePosition(route.id);
  }
  // The share of the planned time that has gone, waits included.
  progress(motion = this.motion, totalSeconds = this.totalSeconds) {
    if (motion.done) return 1;
    // The time a real plane still needs is unknown at the gate, so go by distance.
    if (motion instanceof FollowedFlight) return Math.min(1, motion.distance / motion.totalMeters);
    return totalSeconds ? Math.min(1, Math.max(0, 1 - motion.remainingSeconds() / totalSeconds)) : 1;
  }
  savePosition(routeId) {
    if (!this.unfinished || !this.motion) return;
    this.positionSavedAt = this.now();
    this.unfinished.move({ routeId, ...savePosition(this.motion), progress: this.progress(), at: new Date(this.now()).toISOString() }).catch(() => {});
  }
  forgetUnfinished() {
    this.interrupted = null; this.state.unfinished = null;
    this.unfinished?.clear().catch(() => {});
  }
  // Continues, from where it stopped, a route that was playing when Wraith closed. Only ever on request.
  async continueUnfinished({ deviceId } = {}) {
    if (!this.interrupted) throw new Error('There is no unfinished route to continue.');
    this.assertRouteEditable();
    const { route, options: saved, position } = this.interrupted;
    const options = this.routeOptions(route, saved ?? {});
    const motion = this.newMotion(route, options), totalSeconds = motion.remainingSeconds();
    restorePosition(motion, position);
    this.assertNoJump(deviceId, currentPoint(motion), 'Travel to where it stopped first');
    this.device(deviceId);
    this.usePlannedRoute(route);
    return this.playRoute(deviceId, route, options, motion, totalSeconds);
  }
  async discardUnfinished() {
    if (this.state.unfinished) this.forgetUnfinished();
    this.notify(); return this.snapshot();
  }
  async updateRouteOptions(input = {}) {
    const route = this.state.route;
    if (!route || route.status === 'completed' || (!this.motion && route.kind !== 'wander')) throw new Error('There is no route in progress.');
    if (Object.hasOwn(input, 'follow') || (route.following && route.kind !== 'trip')) return this.stopFollowing(input);
    if (route.kind === 'trip') {
      // The speed slider belongs to the way you are travelling now.
      const { speeds, realistic } = this.tripOptions(this.plannedRoute, { realistic: input.realistic ?? route.realistic, speeds: { ...route.speeds, ...(input.topSpeedMph == null ? {} : { [route.mode]: input.topSpeedMph }) } });
      this.motion.setOptions({ realistic, speeds });
      Object.assign(route, { realistic, speeds, topSpeedMph: speeds[route.mode], remainingSeconds: this.motion.remainingSeconds() });
      // The bar stays where it is and moves at the new pace from here.
      if (route.progress < 1) this.totalSeconds = route.remainingSeconds / (1 - route.progress);
      this.notify(); return this.snapshot();
    }
    const options = this.routeOptions({ ...route, provider: null }, { realistic: route.kind === 'wander' ? true : input.realistic ?? route.realistic, topSpeedMph: input.topSpeedMph ?? route.topSpeedMph });
    this.motion?.setOptions(options);
    Object.assign(route, { realistic: options.realistic, topSpeedMph: options.topSpeedMph, remainingSeconds: route.kind === 'wander' ? null : this.motion.remainingSeconds() });
    if (route.status === 'running') route.message = this.routeRunningMessage();
    this.notify(); return this.snapshot();
  }
  // A flight that never shows up shouldn't strand the phone at the gate: Wraith can fly the route itself.
  stopFollowing(input) {
    const route = this.state.route, planned = this.plannedRoute;
    if (input.follow !== null) throw new Error('The real plane sets the speed of this flight.');
    if (!route.following || this.followedFlight().stage !== 'gate') throw new Error('Your flight has already left the gate, so it stays with the real plane.');
    if (route.kind === 'trip') this.motion.unfollow();
    else {
      const options = this.routeOptions(planned, { realistic: true, topSpeedMph: input.topSpeedMph ?? route.topSpeedMph, gateMinutes: input.gateMinutes ?? route.gateMinutes });
      this.motion = this.newMotion(planned, options); this.totalSeconds = this.motion.remainingSeconds();
      Object.assign(route, { ...options, distanceMeters: planned.distanceMeters, traveledMeters: 0 });
    }
    Object.assign(route, { following: null, remainingSeconds: this.motion.remainingSeconds() });
    if (route.status === 'running') route.message = this.routeRunningMessage();
    this.notify(); return this.snapshot();
  }
  // Turning guardrails on applies to a trip in progress, not only to the next one.
  guardCurrentSpeed() {
    const route = this.state.route;
    if (!this.routeLocked()) return;
    if (route.kind === 'trip') {
      route.speeds = Object.fromEntries(Object.entries(route.speeds).map(([mode, mph]) => [mode, guardSpeedMph(mode, mph)]));
      this.motion?.setOptions({ speeds: route.speeds });
      Object.assign(route, { topSpeedMph: route.speeds[route.mode], remainingSeconds: this.motion.remainingSeconds() });
      return;
    }
    const topSpeedMph = guardSpeedMph(route.mode, route.topSpeedMph);
    if (topSpeedMph === route.topSpeedMph) return;
    route.topSpeedMph = topSpeedMph;
    this.motion?.setOptions({ topSpeedMph });
    if (route.kind !== 'wander') route.remainingSeconds = this.motion.remainingSeconds();
    if (route.status === 'running') route.message = this.routeRunningMessage();
  }
  // `automatic` marks a pause the user didn't ask for, which may end by itself.
  pauseRouteMotion(message = 'Paused. Your phone holds the last route location.', automatic = false) {
    clearTimeout(this.routeTimer); this.routeTimer = null;
    const route = this.state.route;
    if (!route || !['running', 'starting'].includes(route.status)) return;
    const autoResume = automatic && route.status === 'running' && this.state.preferences.autoResume !== false;
    const next = autoResume ? ` ${this.tripName()} continues from this point once your phone answers steadily.` : automatic ? ' Press Resume when your phone is connected.' : '';
    Object.assign(route, { status: 'paused', message: message + next, autoResume, pausedAt: this.now(), pauseAlerted: false });
    if (route.kind !== 'wander') this.savePosition(route.id);
    this.health.onTime = 0;
  }
  // Also turns an automatic pause into one that waits for Resume.
  holdRoute() { this.pauseRouteMotion(); this.stopWaitingToResume(); }
  stopWaitingToResume() {
    const route = this.state.route;
    if (route?.autoResume) { route.autoResume = false; route.message = 'Paused. Press Resume when you want to continue.'; }
  }
  async pauseRoute() {
    this.holdRoute(); this.notify();
    if (this.routeUpdate) await this.routeUpdate;
    await this.sendStandstill();
    await this.persist(); this.notify(); return this.snapshot();
  }
  async resumeRoute() {
    return this.exclusive(async () => {
      const route = this.state.route, current = this.state.session;
      if (!route || route.status !== 'paused') throw new Error('There is no paused route to resume.');
      if (this.closing || this.suspended || !current || current.deviceId !== route.deviceId) throw new Error('Reconnect the original phone before resuming.');
      const device = this.device(current.deviceId);
      if (current.status !== 'active') {
        // The new id must stay the one Wraith may reconnect by itself, or a failed try would be the last.
        const resumable = this.canResume(current);
        current.id = randomUUID(); current.status = 'reconnecting';
        if (resumable) this.resumeSessionId = current.id;
        try {
          await this.persist(); this.notify();
          await this.adapters[device.platform].reset?.(device);
          const result = await this.adapters[device.platform].set(device, { latitude: current.latitude, longitude: current.longitude, sessionId: current.id });
          if (this.closing || this.suspended || current.status !== 'reconnecting') throw new Error('The connection was interrupted.');
          this.confirmActive(current, result); await this.persist();
        } catch (error) {
          await this.sessionEnded({ deviceId: current.deviceId, sessionId: current.id, error: error.message }); throw error;
        }
      }
      this.continueRoute({ fromStandstill: true });
    });
  }
  // What an Android phone can report besides coordinates. iPhones accept coordinates only.
  motionFix(current) {
    if (current.platform !== 'android') return {};
    const motion = this.motion, speed = motion && !motion.done ? motion.speed : 0, leg = motion?.current?.motion ?? motion;
    const altitude = speed ? motion.altitudeMeters?.() ?? null : null;
    // GPS has no direction for a phone that isn't moving.
    return { speed, bearing: speed > 0.3 ? leg.heading ?? headingAlong(leg.path, leg.distance) : null, altitude, accuracy: 5 };
  }
  // The Android helper repeats its last fix, so a route that stops must also stop reporting a speed.
  async sendStandstill() {
    const current = this.state.session;
    if (current?.platform !== 'android' || current.status !== 'active' || this.state.route?.status !== 'paused' || this.state.busy || this.closing || this.suspended) return;
    await this.sendHeldPoint(current, { latitude: current.latitude, longitude: current.longitude });
  }
  scheduleRouteTick(delay = 1000) {
    clearTimeout(this.routeTimer);
    if (this.state.route?.status !== 'running' || this.closing) return;
    this.routeTimer = setTimeout(() => { this.routeTimer = null; this.tickRoute().catch(error => {
      this.pauseRouteMotion(error.message); this.state.warning = error.message; this.notify();
    }); }, delay);
    this.routeTimer.unref?.();
  }
  async tickRoute() {
    const route = this.state.route, current = this.state.session;
    if (this.routeUpdate || route?.status !== 'running') return;
    if (this.state.busy) { this.scheduleRouteTick(100); return; }
    if (this.suspended || this.closing || current?.status !== 'active' || current.deviceId !== route.deviceId) {
      this.pauseRouteMotion('Connection interrupted.', true); this.notify(); return;
    }
    const started = this.clock(), elapsed = started - this.routeStepAt;
    if (elapsed < 1000) { this.scheduleRouteTick(1000 - elapsed); return; }
    if (elapsed > 2000) {
      this.pauseRouteMotion('Updates fell behind.', true);
      route.pauseAlerted = true;
      this.alert('autoPaused', `${this.tripName()} paused`, `Location updates fell behind. ${route.autoResume ? 'It continues once your phone answers steadily.' : 'Resume it when the connection is ready.'}`);
      this.notify(); await this.sendStandstill(); await this.persist(); return;
    }
    this.routeStepAt = started;
    let slow = false;
    const operation = async () => {
      try {
        const device = this.device(current.deviceId);
        let point, distance = 0;
        if (route.kind === 'wander') point = this.wanderStep(route, elapsed / 1000);
        else {
          this.motion.setClock?.(this.now());
          const step = this.motion.step(elapsed / 1000);
          ({ point, distance } = step);
          Object.assign(route, {
            traveledMeters: distance, remainingSeconds: this.motion.remainingSeconds(),
            speedMph: step.speedMps / MPS_PER_MPH, waiting: step.waiting, waitSeconds: step.waitSeconds, ...(step.phase ? { flightPhase: step.phase } : {}),
            limitMph: step.limitMps == null ? null : step.limitMps / MPS_PER_MPH, limitPosted: step.posted,
          });
          this.followPlane(route);
          if (route.kind === 'trip') { route.progress = this.progress(); this.followLeg(route); }
          if (this.now() - this.positionSavedAt >= POSITION_SAVE_MS) this.savePosition(route.id);
        }
        // Record the attempted point before sending. Recovery holds this point;
        // it never advances the route while transport state is uncertain.
        Object.assign(current, point);
        route.point = point;
        const adapter = this.adapters[device.platform], fix = this.motionFix(current);
        const result = await (adapter.update ? adapter.update(device, { ...point, ...fix, sessionId: current.id }) : adapter.set(device, { ...point, sessionId: current.id }));
        if (this.state.session !== current || current.status !== 'active' || this.closing) return;
        current.lastRefreshAt = result?.refreshedAt || new Date(this.now()).toISOString();
        current.refreshCount = (current.refreshCount || 0) + 1;
        current.refreshIntervalMs = 1000; current.refreshSource = 'command-ack';
        this.noteAnswer(current);
        // Paused, stopped or replaced while the phone was answering.
        if (this.state.route !== route || route.status !== 'running') { this.notify(); return; }
        if (route.kind !== 'wander' && this.motion.done) {
          route.status = 'completed'; route.speedMph = 0; route.waiting = false;
          route.message = 'Arrived. Your phone holds the destination. Plan another route, set a fixed location, or restore real location.';
          // The destination becomes a held place, so natural drift applies there too.
          current.anchor = { latitude: point.latitude, longitude: point.longitude };
          this.forgetUnfinished();
          await this.persist();
          this.alert('arrived', `${this.tripName()} arrived`, `Your phone reached ${this.motion.landedAt?.name || this.plannedRoute?.waypoints?.at(-1)?.label || 'the destination'} and is holding it there.`);
        } else if (this.clock() - started >= 1000) {
          slow = true;
          this.pauseRouteMotion('Location updates are taking longer than a second.', true);
          if (!route.autoResume) this.alert('autoPaused', `${this.tripName()} paused`, 'Location updates are taking longer than a second. Resume when the connection is ready.');
          await this.persist();
        }
        this.notify();
      } catch (error) {
        await this.sessionEnded({ deviceId: current.deviceId, sessionId: current.id, error: `${this.tripName()} paused: ${error.message}` });
      }
    };
    this.routeUpdate = operation();
    try { await this.routeUpdate; } finally { this.routeUpdate = null; }
    if (slow) await this.sendStandstill();
    if (route.status === 'completed') this.startDrift(current);
    this.scheduleRouteTick(Math.max(1, 1000 - (this.clock() - started)));
  }
  // Listens for the real plane, from shortly before the phone needs it. The way ahead changes with
  // the plane, so the route on the map and in the library follows it.
  followPlane(route) {
    const flight = this.followedFlight(), trip = route.kind === 'trip';
    if (!flight) return;
    // Keeps listening while the route is paused, so the phone can catch up with the plane afterwards.
    if (!trip || this.motion.secondsUntilFollowed() < WATCH_AHEAD_SECONDS) flight.watch(() => this.followedFlight() === flight && this.routeLocked() && !this.closing);
    const { version, flown } = flight;
    if (version && version !== route.pathVersion) {
      const planned = this.plannedRoute;
      this.usePlannedRoute(trip ? replaceFlight(planned, flown, flight.diverted ? flight.landedAt.name : null) : { ...flown, name: planned.name });
      route.pathVersion = version;
      // If Wraith closes, the route continues along what was flown, without the real plane.
      this.unfinished?.start(this.plannedRoute, this.playedOptions).catch(() => {});
      this.savePosition(route.id);
    }
    route.distanceMeters = trip ? this.motion.total : flight.totalMeters;
    if (route.following) route.message = this.routeRunningMessage(route);
  }
  // Desktop notifications are delivered by the main process, filtered by preferences.
  alert(type, title, body) {
    if (!this.closing) this.emit('alert', { type, title, body });
  }
  driftSigma() { return DRIFT_LEVELS[this.state.preferences.drift] ?? DRIFT_LEVELS.subtle; }
  driftInterval(current) { return current?.platform === 'android' ? 2000 : 1000; }
  // Natural drift: while a place is held, move the reported point a few metres
  // around its anchor, like a real GPS fix on a phone that isn't moving.
  startDrift(current = this.state.session) {
    this.stopDrift();
    const sigma = this.driftSigma();
    if (!sigma || !current?.anchor || current.status !== 'active' || this.routeLocked() || this.closing || this.suspended) return;
    this.drift = new GpsDrift({ sigma, random: this.random });
    this.driftStepAt = this.clock();
    current.message = `Holding this place with natural GPS drift. Sending a location every ${current.platform === 'android' ? 'two seconds' : 'second'}.`;
    this.scheduleDrift();
  }
  stopDrift() { clearTimeout(this.driftTimer); this.driftTimer = null; this.drift = null; }
  scheduleDrift(delay) {
    clearTimeout(this.driftTimer);
    if (!this.drift || this.closing) return;
    this.driftTimer = setTimeout(() => { this.driftTimer = null; this.tickDrift().catch(() => {}); }, delay ?? this.driftInterval(this.state.session));
    this.driftTimer.unref?.();
  }
  async tickDrift() {
    const current = this.state.session, drift = this.drift;
    if (!drift) return;
    if (this.routeUpdate || this.state.busy) { this.scheduleDrift(100); return; }
    if (this.closing || this.suspended || current?.status !== 'active' || !current.anchor || this.routeLocked()) { this.stopDrift(); return; }
    const started = this.clock();
    drift.step(Math.min(5, (started - this.driftStepAt) / 1000));
    this.driftStepAt = started;
    await this.sendHeldPoint(current, drift.apply(current.anchor), () => this.drift === drift);
    if (this.drift === drift) this.scheduleDrift(Math.max(1, this.driftInterval(current) - (this.clock() - started)));
  }
  // Sends one point for a held place, sharing the in-flight slot with route updates.
  async sendHeldPoint(current, point, stillWanted = () => true) {
    const operation = (async () => {
      try {
        const device = this.device(current.deviceId);
        Object.assign(current, point);
        const adapter = this.adapters[device.platform];
        // About two thirds of the drifting points fall within 1.5 times its spread.
        const fix = current.platform === 'android' ? { speed: 0, accuracy: Math.max(5, 1.5 * (this.drift?.sigma || 0)) } : {};
        const result = await (adapter.update ? adapter.update(device, { ...point, ...fix, sessionId: current.id }) : adapter.set(device, { ...point, sessionId: current.id }));
        if (this.state.session !== current || current.status !== 'active' || !stillWanted()) return;
        current.lastRefreshAt = result?.refreshedAt || new Date(this.now()).toISOString();
        current.refreshCount = (current.refreshCount || 0) + 1;
        this.noteAnswer(current);
        this.notify();
      } catch (error) {
        await this.sessionEnded({ deviceId: current.deviceId, sessionId: current.id, error: `Location updates stopped: ${error.message}` });
      }
    })();
    this.routeUpdate = operation;
    try { await operation; } finally { if (this.routeUpdate === operation) this.routeUpdate = null; }
  }
  // Wander mode: walk real footpaths between random spots inside a circle,
  // lingering at each one. Legs are planned while the previous spot lingers.
  async startWander({ deviceId, latitude, longitude, radiusMeters, topSpeedMph } = {}) {
    const center = place({ latitude, longitude, label: 'Wander area' });
    if (!Number.isFinite(radiusMeters) || radiusMeters < WANDER_RADIUS_METERS.min || radiusMeters > WANDER_RADIUS_METERS.max) throw new Error('Choose a wander radius between 50 m and 2 km.');
    if (topSpeedMph != null && !Number.isFinite(topSpeedMph)) throw new Error('Invalid walking speed.');
    if (this.routeLocked()) throw new Error('Restore real location before wandering, or wait for the route to arrive.');
    this.assertNoJump(deviceId, center);
    this.assertNotScheduled();
    const id = randomUUID(), origin = { latitude: center.latitude, longitude: center.longitude };
    const wander = { id, center: origin, radiusMeters, origin, drift: new GpsDrift({ sigma: 3, tau: 20, random: this.random }), lingerUntil: this.clock(), nextLeg: null, planning: null };
    await this.applyLocation({ deviceId, ...origin, label: 'Wandering' }, { id, distanceMeters: 0 }, {
      mode: 'walk', realistic: true, topSpeedMph: this.wanderPace(topSpeedMph ?? MODES.walk.defaultMph), remainingSeconds: null,
      extra: { kind: 'wander', center: origin, radiusMeters, phase: 'lingering', walkedMeters: 0, spotsVisited: 0 },
      // Set before the first command so a failed start can still be resumed.
    }, () => { this.motion = null; this.wander = wander; });
    if (this.closing || this.suspended || this.state.session?.status !== 'active' || this.state.route?.status !== 'starting') return this.snapshot();
    this.state.route.status = 'running';
    this.state.route.message = this.routeRunningMessage();
    this.routeStepAt = this.clock();
    this.planWanderLeg();
    this.scheduleRouteTick(); this.notify(); return this.snapshot();
  }
  randomPointInWander(wander) {
    // Uniform over the disc; at least 40 m from the current spot so each walk goes somewhere.
    for (let attempt = 0; attempt < 10; attempt++) {
      const r = wander.radiusMeters * Math.sqrt(this.random()), angle = 2 * Math.PI * this.random();
      const target = offsetPoint(wander.center, r * Math.cos(angle), r * Math.sin(angle));
      if (distanceBetween([wander.origin.longitude, wander.origin.latitude], [target.longitude, target.latitude]) >= Math.min(40, wander.radiusMeters / 2)) return target;
    }
    return offsetPoint(wander.center, wander.radiusMeters / 2, 0);
  }
  planWanderLeg() {
    const wander = this.wander;
    if (!wander || wander.planning || wander.nextLeg) return;
    const from = wander.origin;
    wander.planning = (async () => {
      let target = this.randomPointInWander(wander);
      for (let attempt = 0; attempt < 4 && this.wander === wander; attempt++) {
        try {
          const planned = await this.router.plan([{ ...from, label: 'Here' }, { ...target, label: 'Next spot' }], { mode: 'walk' });
          const path = measurePath(planned.coordinates);
          const limit = wander.radiusMeters * 1.5 + 50;
          // Footpaths can detour; keep walks that stay near the area.
          if (planned.coordinates.every(([lon, lat]) => distanceBetween([wander.center.longitude, wander.center.latitude], [lon, lat]) <= limit)) {
            wander.nextLeg = { path, profile: planned.profile, offline: false }; return;
          }
        } catch (error) {
          if (/Wait a second/.test(error.message)) { await sleep(1100); continue; }
        }
        target = this.randomPointInWander(wander);
      }
      // Offline or no usable footpath: walk straight to a spot inside the area.
      if (this.wander === wander) wander.nextLeg = { path: measurePath([[from.longitude, from.latitude], [target.longitude, target.latitude]]), profile: null, offline: true };
    })().finally(() => { wander.planning = null; });
    return wander.planning;
  }
  wanderStep(route, seconds) {
    const wander = this.wander;
    if (route.phase === 'walking' && this.motion) {
      const step = this.motion.step(seconds);
      Object.assign(route, { traveledMeters: step.distance, speedMph: step.speedMps / MPS_PER_MPH, waiting: step.waiting });
      if (!this.motion.done) return step.point;
      // Reached the spot: linger there with natural drift, and plan the next walk.
      route.walkedMeters += route.distanceMeters; route.spotsVisited += 1;
      Object.assign(route, { phase: 'lingering', speedMph: 0, waiting: false });
      wander.origin = { latitude: step.point.latitude, longitude: step.point.longitude };
      const [low, high] = WANDER_LINGER_SECONDS;
      wander.lingerUntil = this.clock() + (low + (high - low) * this.random()) * 1000;
      wander.drift = new GpsDrift({ sigma: 3, tau: 20, random: this.random });
      this.motion = null;
      route.message = this.routeRunningMessage();
      this.planWanderLeg();
      return step.point;
    }
    wander.drift.step(seconds);
    const point = wander.drift.apply(wander.origin);
    Object.assign(route, { speedMph: 0, waiting: false });
    if (this.clock() >= wander.lingerUntil) {
      if (wander.nextLeg) {
        const leg = wander.nextLeg; wander.nextLeg = null;
        this.routePath = leg.path;
        this.motion = new Motion(leg.path, leg.profile, { mode: 'walk', realistic: true, topSpeedMph: route.topSpeedMph, random: this.random });
        Object.assign(route, { phase: 'walking', distanceMeters: leg.path.distanceMeters, traveledMeters: 0 });
        route.message = leg.offline ? 'Walking straight to the next spot; footpaths are unavailable right now.' : this.routeRunningMessage();
      } else this.planWanderLeg();
    }
    return point;
  }
  async saveRoute({ name, mode } = {}) {
    if (!this.library) throw new Error('Saved routes are unavailable.');
    if (!this.plannedRoute) throw new Error('Plan or import a route first.');
    // A recorded track plays in whichever mode is chosen, so save it with that one.
    const planned = this.plannedRoute, route = planned.provider === 'gpx' && MODES[mode] ? { ...planned, mode } : planned;
    const record = await this.library.save(route, name || route.name || `${route.kind === 'trip' ? 'Trip' : 'Route'} to ${route.waypoints.at(-1).label}`);
    if (this.plannedRoute === planned) this.plannedRoute = { ...route, name: record.name };
    this.state.savedRoutes = this.library.list();
    this.notify(); return this.snapshot();
  }
  async loadSavedRoute(id) {
    if (!this.library) throw new Error('Saved routes are unavailable.');
    this.assertRouteEditable();
    const { savedAt, ...route } = this.library.get(id);
    return this.usePlannedRoute({ ...route, id: randomUUID() });
  }
  async renameSavedRoute({ id, name } = {}) {
    if (!this.library) throw new Error('Saved routes are unavailable.');
    await this.library.rename(id, name);
    this.state.savedRoutes = this.library.list();
    this.notify(); return this.snapshot();
  }
  async deleteSavedRoute(id) {
    if (!this.library) throw new Error('Saved routes are unavailable.');
    await this.library.delete(id);
    this.state.savedRoutes = this.library.list();
    this.notify(); return this.snapshot();
  }
  // A GPX track becomes a ready route; a short GPX route becomes stops to plan.
  async importGpx(xml, { mode = 'drive' } = {}) {
    this.assertRouteEditable();
    const parsed = parseGpx(xml);
    if (parsed.kind === 'stops') return { stops: parsed.stops, name: parsed.name };
    const route = normalizeRoute({ ...parsed.route, id: randomUUID(), mode: MODES[mode] ? mode : 'drive' });
    return { route: this.usePlannedRoute(route) };
  }
  exportGpx() {
    if (!this.plannedRoute) throw new Error('Plan, load or import a route first.');
    const name = this.plannedRoute.name || `Route to ${this.plannedRoute.waypoints.at(-1).label}`;
    return { name, gpx: toGpx(this.plannedRoute, name) };
  }
  async savePlace(input) {
    const point = place(input);
    if (input.id != null && (typeof input.id !== 'string' || !this.state.savedPlaces.some(p => p.id === input.id))) throw new Error('Saved place no longer exists.');
    const record = { id: input.id || randomUUID(), ...point };
    if (!input.id && this.state.savedPlaces.length >= 100) throw new Error('You can save up to 100 places.');
    return this.keep('savedPlaces', [record, ...this.state.savedPlaces.filter(p => p.id !== record.id)]);
  }
  async deletePlace(id) { return this.keep('savedPlaces', this.state.savedPlaces.filter(p => p.id !== id)); }
  // Shows a change only if it could also be saved.
  async keep(key, next) {
    const previous = this.state[key];
    this.state[key] = next;
    try { await this.persist(); }
    catch (error) { if (this.state[key] === next) this.state[key] = previous; throw error; }
    this.notify(); return this.snapshot();
  }
  async updatePreferences(input) {
    if (!input || typeof input !== 'object') throw new Error('Invalid preferences.');
    // Checked and saved as a whole before anything takes effect.
    const preferences = structuredClone(this.state.preferences);
    if (input.restoreOnQuit != null) {
      if (typeof input.restoreOnQuit !== 'boolean') throw new Error('Invalid quit preference.');
      preferences.restoreOnQuit = input.restoreOnQuit;
    }
    if (input.autoResume != null) {
      if (typeof input.autoResume !== 'boolean') throw new Error('Invalid route resume preference.');
      preferences.autoResume = input.autoResume;
    }
    if (input.geocoderUrl != null) preferences.geocoderUrl = geocoderUrl(text(input.geocoderUrl));
    if (input.onboardingComplete != null) {
      if (typeof input.onboardingComplete !== 'boolean') throw new Error('Invalid onboarding preference.');
      preferences.onboardingComplete = input.onboardingComplete;
    }
    if (input.hostPlatform != null) {
      if (!['mac', 'windows', 'linux'].includes(input.hostPlatform)) throw new Error('Invalid computer platform.');
      preferences.hostPlatform = input.hostPlatform;
    }
    if (input.phonePlatform != null) {
      if (!['ios', 'android'].includes(input.phonePlatform)) throw new Error('Invalid phone platform.');
      preferences.phonePlatform = input.phonePlatform;
    }
    if (input.theme != null) {
      if (!['system', 'dark', 'light'].includes(input.theme)) throw new Error('Invalid theme.');
      preferences.theme = input.theme;
    }
    if (input.drift != null) {
      if (!Object.hasOwn(DRIFT_LEVELS, input.drift)) throw new Error('Invalid drift setting.');
      preferences.drift = input.drift;
    }
    if (input.notifications != null) {
      if (typeof input.notifications !== 'object') throw new Error('Invalid notification settings.');
      const next = { ...preferences.notifications };
      for (const [key, value] of Object.entries(input.notifications)) {
        if (!['enabled', ...NOTIFICATION_TYPES].includes(key) || typeof value !== 'boolean') throw new Error('Invalid notification setting.');
        next[key] = value;
      }
      preferences.notifications = next;
    }
    if (input.routeMode != null) {
      if (!MODES[input.routeMode]) throw new Error('Invalid travel mode.');
      preferences.routeMode = input.routeMode;
    }
    if (input.realisticMotion != null) {
      if (typeof input.realisticMotion !== 'boolean') throw new Error('Invalid realistic motion preference.');
      preferences.realisticMotion = input.realisticMotion;
    }
    if (input.rushHour != null) {
      if (typeof input.rushHour !== 'boolean') throw new Error('Invalid typical traffic preference.');
      this.assertNotScheduled();
      preferences.rushHour = input.rushHour;
    }
    if (input.routeSpeeds != null) {
      if (typeof input.routeSpeeds !== 'object') throw new Error('Invalid route speeds.');
      const speeds = { ...preferences.routeSpeeds };
      for (const [mode, mph] of Object.entries(input.routeSpeeds)) {
        if (!MODES[mode] || !Number.isFinite(mph)) throw new Error('Invalid route speed.');
        speeds[mode] = clampSpeedMph(mode, mph);
      }
      preferences.routeSpeeds = speeds;
    }
    if (input.gateMinutes != null) {
      if (!Number.isFinite(input.gateMinutes)) throw new Error('Invalid gate wait.');
      preferences.gateMinutes = clampGateMinutes(input.gateMinutes);
    }
    if (input.wanderRadius != null) {
      if (!Number.isFinite(input.wanderRadius)) throw new Error('Invalid wander radius.');
      preferences.wanderRadius = Math.min(WANDER_RADIUS_METERS.max, Math.max(WANDER_RADIUS_METERS.min, input.wanderRadius));
    }
    if (input.travelGuardrails != null) {
      if (typeof input.travelGuardrails !== 'boolean') throw new Error('Invalid travel guardrails setting.');
      this.assertNotScheduled();
      preferences.travelGuardrails = input.travelGuardrails;
    }
    if (input.dismissWifiPrompt != null) {
      if (typeof input.dismissWifiPrompt !== 'string' || input.dismissWifiPrompt.length > 200) throw new Error('Invalid phone.');
      const dismissed = preferences.dismissedWifiPrompts || [];
      preferences.dismissedWifiPrompts = [input.dismissWifiPrompt, ...dismissed.filter(id => id !== input.dismissWifiPrompt)].slice(0, 20);
    }
    await this.keep('preferences', preferences);
    if (input.autoResume === false) this.stopWaitingToResume();
    // Applies to a drive in progress too. The bar stays where it is and moves at the new pace from here.
    if (input.rushHour != null && this.motion && this.routeLocked() && this.state.route.kind !== 'wander') {
      const progress = this.progress();
      this.motion.setOptions({ departAt: this.trafficClock() });
      this.state.route.remainingSeconds = this.motion.remainingSeconds();
      if (progress < 1) this.totalSeconds = this.state.route.remainingSeconds / (1 - progress);
    }
    if (input.travelGuardrails) this.guardCurrentSpeed();
    if (input.drift != null) await this.applyDriftPreference();
    this.notify(); return this.snapshot();
  }
  // A new drift level takes effect at once; Off returns the phone to the exact anchor.
  async applyDriftPreference() {
    const current = this.state.session;
    if (current?.status !== 'active' || !current.anchor || this.routeLocked()) return;
    if (this.driftSigma()) { if (this.drift) this.drift.sigma = this.driftSigma(); else this.startDrift(current); return; }
    this.stopDrift();
    while (this.routeUpdate) await this.routeUpdate.catch(() => {});
    // The place, the phone or this setting can have changed while the last update finished.
    if (this.state.session !== current || current.status !== 'active' || !current.anchor || this.routeLocked() || this.state.busy || this.closing || this.driftSigma()) return;
    await this.sendHeldPoint(current, { ...current.anchor });
    current.message = current.platform === 'ios' ? 'Sending the selected location every second while the phone stays connected.' : 'The phone helper sends the selected location every two seconds.';
  }
  async dispose(options) {
    this.closing = true; this.resumeSessionId = null;
    this.clearSchedule();
    this.pauseRouteMotion();
    this.stopDrift();
    if (this.routeUpdate) await this.routeUpdate.catch(() => {});
    if (this.scanning) await this.scanning.catch(() => {});
    await this.unfinished?.queue.catch(() => {});
    await Promise.allSettled([...Object.values(this.adapters), ...(this.successor ? [this.successor] : [])].map(adapter => adapter.dispose(options)));
    await this.store.queue?.catch(() => {});
  }
}
