import test from 'node:test';
import assert from 'node:assert/strict';
import { ConnectionHealth, leaveChecks, needsComputerAwake } from '../backend/health.mjs';

test('the computer stays awake while a location is live or waiting to reconnect, and not otherwise', () => {
  for (const status of ['active', 'applying', 'reconnecting', 'stopping']) assert.equal(needsComputerAwake({ status }), true, status);
  assert.equal(needsComputerAwake({ status: 'waiting', autoReconnect: true }), true);
  assert.equal(needsComputerAwake({ status: 'unknown', autoReconnect: false }), false);
  assert.equal(needsComputerAwake(null), false);
});
test('silence counts as unreliable before the next answer arrives', () => {
  const health = new ConnectionHealth(); health.started(0); health.answered(1000, 'ios');
  assert.equal(health.report(9000).status, 'steady');
  assert.deepEqual([health.report(12000).status, health.report(12000).silent], ['unsteady', true]);
});
test('leave checks never promise a connection Wraith cannot confirm', () => {
  const now = 10 * 60_000, serial = 'PHONE', session = { status: 'active', platform: 'ios', connection: 'wifi', serial };
  const state = { session, health: { status: 'steady', late: 0, drops: 0, steadySince: 0 }, preferences: { tailscale: { host: '100.64.0.2', serial } }, onBattery: false };
  const oks = value => leaveChecks(value, now).map(check => check.ok);
  assert.deepEqual(oks(state), [null, true, null]);
  assert.deepEqual(oks({ ...state, preferences: { tailscale: null } }), [false, true, null]);
  assert.deepEqual(oks({ ...state, preferences: { tailscale: { host: '100.64.0.2', serial: 'OTHER' } } }), [false, true, null]);
  assert.deepEqual(oks({ ...state, session: { ...session, connection: 'usb' }, onBattery: true }), [false, true, false]);
  assert.deepEqual(oks({ ...state, health: { ...state.health, steadySince: now - 30_000 } }), [null, null, null]);
  assert.deepEqual(oks({ ...state, health: { ...state.health, status: 'unsteady', drops: 1 } }), [null, false, null]);
  assert.deepEqual(oks({ ...state, session: { ...session, status: 'waiting' } }), []);
});
