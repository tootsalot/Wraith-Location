// How well the phone is answering, from the only thing Wraith can measure: when each location
// update was acknowledged. It can't see the phone's signal, or which network the phone is on.
export const HEALTH_WINDOW_MS = 120_000;
export const SILENT_MS = 10_000;
// iPhones acknowledge about once a second; Android is read back every two seconds or so.
const LATE_MS = { ios: 2000, android: 6000 };
const LATE_ANSWERS = 3;

export class ConnectionHealth {
  constructor() { this.reset(); }
  reset() { this.lastAnswerAt = null; this.steadySince = null; this.trouble = []; this.onTime = 0; }
  started(at) { this.lastAnswerAt = at; this.steadySince ??= at; this.onTime = 0; }
  answered(at, platform) {
    const gapMs = at - (this.lastAnswerAt ?? at);
    this.lastAnswerAt = at; this.steadySince ??= at;
    if (gapMs <= LATE_MS[platform]) { this.onTime++; return; }
    this.trouble.push({ at, gapMs }); this.steadySince = at; this.onTime = 0;
  }
  dropped(at) { this.trouble.push({ at, dropped: true }); this.lastAnswerAt = null; this.steadySince = null; this.onTime = 0; }
  report(at) {
    this.trouble = this.trouble.filter(item => at - item.at < HEALTH_WINDOW_MS);
    const silentMs = this.lastAnswerAt == null ? 0 : at - this.lastAnswerAt;
    const drops = this.trouble.filter(item => item.dropped).length, late = this.trouble.length - drops;
    const unsteady = silentMs > SILENT_MS || drops > 0 || late >= LATE_ANSWERS || this.trouble.some(item => item.gapMs > SILENT_MS);
    return { status: unsteady ? 'unsteady' : 'steady', late, drops, silent: silentMs > SILENT_MS, steadySince: this.steadySince };
  }
}

// Sleep would end the session, or stop Wraith from finding the phone again after a drop.
export const needsComputerAwake = session => Boolean(session &&
  (['active', 'applying', 'reconnecting', 'stopping'].includes(session.status) || session.autoReconnect));

const count = (number, noun) => `${number} ${noun}${number === 1 ? '' : 's'}`;
export function healthSummary(health) {
  if (health.silent) return 'Your phone has stopped answering. Wraith is still trying.';
  const parts = [health.drops && `dropped ${count(health.drops, 'time')}`, health.late && `answered late ${count(health.late, 'time')}`].filter(Boolean);
  return parts.length ? `In the last 2 minutes your phone ${parts.join(' and ')}.` : 'Your phone is answering on time.';
}

// What Wraith can honestly say before the user walks away. `ok` is null when it can't tell.
export function leaveChecks({ session, health, preferences, onBattery }, now) {
  if (session?.status !== 'active' || !health) return [];
  const saved = preferences[session.platform === 'ios' ? 'tailscale' : 'androidTailscale'];
  const checks = [];
  if (session.connection !== 'wifi') checks.push({ ok: false, text: 'Your phone is on USB. Unplugging it ends the connection. Switch to Wi-Fi first.' });
  else if (!saved?.host || (saved.serial && saved.serial !== (session.hardwareId || session.serial))) checks.push({ ok: false, text: 'Your phone is on ordinary Wi-Fi. The connection ends when it leaves this network. To go further, set up Tailscale or Nord Meshnet in Settings first.' });
  else checks.push({ ok: null, text: 'A Tailscale or Meshnet address is saved, but Wraith can\'t tell if this connection uses it. Before you leave, turn off Wi-Fi on the phone and watch here for 2 minutes. If the phone keeps answering, it isn\'t relying on this Wi-Fi.' });
  const steadyMinutes = health.steadySince == null ? 0 : Math.floor((now - health.steadySince) / 60_000);
  if (health.status === 'unsteady') checks.push({ ok: false, text: healthSummary(health) });
  else if (steadyMinutes < 2) checks.push({ ok: null, text: 'Your phone is answering. Wait until it has been on time for 2 minutes.' });
  else checks.push({ ok: true, text: `Your phone has answered on time for ${steadyMinutes} minutes.` });
  if (onBattery) checks.push({ ok: false, text: 'This computer is on battery, so it may still go to sleep. Plug it in.' });
  else checks.push({ ok: null, text: 'Wraith asks this computer to stay awake. Closing a laptop lid, choosing Sleep or a restart for updates still ends the connection.' });
  return checks;
}
