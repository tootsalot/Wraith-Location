import { mkdir, readFile, writeFile, rename, rm, copyFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { normalizeRoute } from './routing.mjs';
import { text } from './validation.mjs';

export const MAX_SAVED_ROUTES = 50;
export const MAX_LIBRARY_POINTS = 1_000_000;

// A trip is stored as its stops and legs. Leaving out the joined path halves the file, and makes
// Wraith versions without trips skip it with a warning instead of driving the whole thing.
function storedRoute(route) {
  if (route.kind !== 'trip') return route;
  const { coordinates, waypoints, ...stored } = route;
  return stored;
}

// Saved routes keep full geometry, so they replay without the routing service.
// They live apart from settings.json, which is rewritten on every session change.
export class RouteLibrary {
  constructor(path) { this.path = path; this.routes = []; this.queue = Promise.resolve(); this.warning = null; }
  async load() {
    try {
      const parsed = JSON.parse(await readFile(this.path, 'utf8'));
      if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.routes)) throw new Error('Unsupported route library format');
      this.routes = parsed.routes.flatMap(route => {
        try { return [{ ...normalizeRoute(route), name: text(route.name, 'Saved route', 120), savedAt: typeof route.savedAt === 'string' ? route.savedAt : new Date(0).toISOString() }]; }
        catch { return []; }
      }).slice(0, MAX_SAVED_ROUTES);
      if (this.routes.length < parsed.routes.length) this.warning = 'Some saved routes could not be read and were skipped.';
    } catch (error) {
      if (error.code !== 'ENOENT') {
        await copyFile(this.path, `${this.path}.backup-${Date.now()}`).catch(() => {});
        this.warning = 'Saved routes could not be read. A backup of the file was kept.';
      }
      this.routes = [];
    }
    return this.list();
  }
  list() {
    return this.routes.map(({ id, name, kind, mode, provider, distanceMeters, waypoints, savedAt }) => ({ id, name, ...(kind ? { kind } : {}), mode, provider, distanceMeters, stops: waypoints.length, savedAt }));
  }
  get(id) {
    const route = this.routes.find(item => item.id === id);
    if (!route) throw new Error('That saved route no longer exists.');
    return structuredClone(route);
  }
  // `edit` gets the routes as earlier changes left them, so two quick changes both count.
  async change(edit) {
    const operation = this.queue.catch(() => {}).then(async () => {
      const routes = edit(this.routes), snapshot = JSON.stringify({ schemaVersion: 1, routes: routes.map(storedRoute) });
      await mkdir(dirname(this.path), { recursive: true });
      await writeFile(`${this.path}.tmp`, snapshot, { mode: 0o600 });
      await rename(`${this.path}.tmp`, this.path);
      this.routes = routes;
    });
    this.queue = operation;
    return operation;
  }
  async save(route, name) {
    const record = { ...normalizeRoute(route), id: randomUUID(), name: text(name, 'Saved route', 120), savedAt: new Date().toISOString() };
    await this.change(saved => {
      const routes = [record, ...saved];
      if (routes.length > MAX_SAVED_ROUTES) throw new Error(`You can save up to ${MAX_SAVED_ROUTES} routes. Delete one first.`);
      if (routes.reduce((sum, item) => sum + item.coordinates.length, 0) > MAX_LIBRARY_POINTS) throw new Error('The route library is full. Delete a long route first.');
      return routes;
    });
    return record;
  }
  async rename(id, name) {
    await this.change(routes => {
      if (!routes.some(route => route.id === id)) throw new Error('That saved route no longer exists.');
      return routes.map(route => route.id === id ? { ...route, name: text(name, route.name, 120) } : route);
    });
  }
  async delete(id) { await this.change(routes => routes.filter(route => route.id !== id)); }
}

// The route that was playing when Wraith closed, so it can offer to continue. The path is written
// once at the start; only the small position file is rewritten while the phone moves.
export class UnfinishedRoute {
  constructor(directory) { this.routePath = join(directory, 'unfinished-route.json'); this.positionPath = join(directory, 'unfinished-position.json'); this.queue = Promise.resolve(); }
  run(action) { return this.queue = this.queue.catch(() => {}).then(action); }
  async write(path, value) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(`${path}.tmp`, JSON.stringify(value), { mode: 0o600 });
    await rename(`${path}.tmp`, path);
  }
  start(route, options) {
    return this.run(async () => {
      // Without its position an old route can't be offered, whatever happens to the next write.
      await rm(this.positionPath, { force: true });
      await this.write(this.routePath, { route: storedRoute(route), options });
    });
  }
  move(position) { return this.run(() => this.write(this.positionPath, position)); }
  clear() { return this.run(() => Promise.all([this.positionPath, this.routePath].map(path => rm(path, { force: true })))); }
  // Null when there is nothing usable to continue.
  load() {
    return this.run(async () => {
      try {
        const [{ route, options }, position] = (await Promise.all([this.routePath, this.positionPath].map(path => readFile(path, 'utf8')))).map(text => JSON.parse(text));
        if (position.routeId !== route.id || ![position.distance, position.wait].every(value => Number.isFinite(value) && value >= 0)) return null;
        if (route.kind === 'trip' && !(Number.isInteger(position.leg) && position.leg >= 0 && position.leg < route.legs.length)) return null;
        return { route: normalizeRoute(route), options, position };
      } catch { return null; }
    });
  }
}
