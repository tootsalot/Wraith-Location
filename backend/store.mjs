import { mkdir, readFile, writeFile, rename, copyFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { WANDER_RADIUS_METERS } from './validation.mjs';

export const defaults = () => ({
  schemaVersion: 1, savedPlaces: [], recentPlaces: [], session: null,
  preferences: {
    restoreOnQuit: true,
    autoResume: true,
    connection: 'usb',
    geocoderUrl: 'https://photon.komoot.io/api/',
    onboardingComplete: false,
    hostPlatform: null,
    phonePlatform: null,
    theme: 'system',
    drift: 'subtle',
    notifications: { enabled: true, arrived: true, attention: true, autoPaused: true, reconnected: true },
    routeMode: 'drive',
    realisticMotion: true,
    rushHour: true,
    routeSpeeds: { drive: 70, bike: 14, walk: 3.2, fly: 520 },
    gateMinutes: 45,
    wanderRadius: WANDER_RADIUS_METERS.defaultMeters,
    travelGuardrails: true,
    dismissedWifiPrompts: [],
    tailscale: null,
    androidTailscale: null,
    androidWifi: null,
  }
});

export class Store {
  constructor(path) { this.path = path; this.queue = Promise.resolve(); this.data = defaults(); this.warning = null; }
  async load() {
    try {
      const parsed = JSON.parse(await readFile(this.path, 'utf8'));
      if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.savedPlaces) || !Array.isArray(parsed.recentPlaces)) throw new Error('Unsupported settings format');
      const standard = defaults().preferences, saved = parsed.preferences ?? {};
      this.data = { ...defaults(), ...parsed, preferences: { ...standard, ...saved, notifications: { ...standard.notifications, ...saved.notifications }, routeSpeeds: { ...standard.routeSpeeds, ...saved.routeSpeeds } } };
    } catch (error) {
      if (error.code !== 'ENOENT') {
        // Preserve the original instead of silently overwriting a possibly active session.
        const kept = await copyFile(this.path, `${this.path}.backup-${Date.now()}`).then(() => true, () => false);
        this.warning = `Saved settings could not be read${kept ? '. A backup was kept' : ' or backed up'}, but the previous phone session could not be recovered. If a phone was being simulated, restart that phone before starting a new session.`;
      }
    }
    return structuredClone(this.data);
  }
  async save(data) {
    const snapshot = structuredClone(data);
    const operation = this.queue.catch(() => {}).then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      await writeFile(`${this.path}.tmp`, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
      await rename(`${this.path}.tmp`, this.path);
      this.data = snapshot;
    });
    this.queue = operation;
    return operation;
  }
}
