import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';

import { ErvAccessory, OFF_GRACE_MS, WRITE_HOLD_MS } from '../dist/erv-accessory.js';
import { C, config, fakeLog, get, harness, hap, S, set, shown, state, SUMMARY } from './helpers.js';

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'] }));
afterEach(() => mock.timers.reset());

// Reads reject with the HapStatusError; writes reject with its status number.
const NO_RESPONSE = (err: unknown) =>
  (err instanceof hap.HapStatusError ? err.hapStatus : err) === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE;

test('the fan shows the selected speed as slider stops 50 and 100', async () => {
  const h = harness();
  h.erv.update(state({ speed: 'low' }));
  assert.equal(await get(h.fan, C.Active), C.Active.ACTIVE);
  assert.equal(await get(h.fan, C.RotationSpeed), 50);
  h.erv.update(state({ speed: 'high' }));
  assert.equal(shown(h.fan, C.RotationSpeed), 100);
  assert.equal(h.fan.getCharacteristic(C.RotationSpeed).props.minStep, 50);
});

test('the slider sends Low at or below 50% and High above', async () => {
  const h = harness();
  h.erv.update(state({ speed: 'low' }));
  await set(h.fan, C.RotationSpeed, 100);
  h.erv.update(state({ speed: 'high' }));
  await set(h.fan, C.RotationSpeed, 50);
  assert.deepEqual(h.commands, [['speed', 'high'], ['speed', 'low']]);
});

test('a speed already selected is not sent again', async () => {
  const h = harness();
  h.erv.update(state({ speed: 'low' }));
  await set(h.fan, C.RotationSpeed, 50);
  assert.deepEqual(h.commands, []);
});

test('Off is refused by default and the tile snaps back', async () => {
  const h = harness();
  h.erv.update(state());
  // Home sends both at the bottom of the slider.
  await set(h.fan, C.RotationSpeed, 0);
  await set(h.fan, C.Active, C.Active.INACTIVE);
  assert.deepEqual(h.commands, []);
  h.fan.getCharacteristic(C.Active).value = C.Active.INACTIVE; // what Home now believes
  mock.timers.tick(300);
  assert.equal(shown(h.fan, C.Active), C.Active.ACTIVE);
  assert.equal(h.logs.filter((l) => /Off is not allowed/.test(l.message)).length, 1);
});

test('with allowOff, Off is sent and shows at once', async () => {
  const h = harness({ allowOff: true });
  h.erv.update(state());
  await set(h.fan, C.Active, C.Active.INACTIVE);
  assert.deepEqual(h.commands, [['toggle', { state: 'off' }]]);
  h.erv.update(state({ on: false }));
  assert.equal(shown(h.fan, C.Active), C.Active.INACTIVE);
});

test('On is sent only when Home shows the ERV off', async () => {
  const on = harness();
  on.erv.update(state({ on: true }));
  await set(on.fan, C.Active, C.Active.ACTIVE);
  assert.deepEqual(on.commands, []);
  const off = harness();
  off.erv.update(state({ on: false })); // off at startup: shown at once
  await set(off.fan, C.Active, C.Active.ACTIVE);
  assert.deepEqual(off.commands, [['toggle', { state: 'on' }]]);
});

test('an off the ERV reports by itself shows only after the grace period (defrost)', () => {
  const h = harness();
  h.erv.update(state({ on: true }));
  h.erv.update(state({ on: false }));
  assert.equal(shown(h.fan, C.Active), C.Active.ACTIVE);
  mock.timers.tick(30_000);
  h.erv.update(state({ on: true }));
  mock.timers.tick(OFF_GRACE_MS);
  assert.equal(shown(h.fan, C.Active), C.Active.ACTIVE);

  h.erv.update(state({ on: false }));
  mock.timers.tick(OFF_GRACE_MS);
  assert.equal(shown(h.fan, C.Active), C.Active.INACTIVE);
});

test('Boost from Home ends after boostMinutes', async () => {
  const h = harness({ boostMinutes: 20 });
  h.erv.update(state());
  await set(h.boost, C.On, true);
  h.erv.update(state({ boostRequested: true, status: 'boost' }));
  assert.equal(shown(h.boost, C.On), true);
  mock.timers.tick(20 * 60_000 - 1);
  assert.deepEqual(h.commands, [['boost', { mode: 'on' }]]);
  mock.timers.tick(1);
  assert.deepEqual(h.commands, [['boost', { mode: 'on' }], ['boost', { mode: 'off' }]]);
});

test('boostMinutes 0 keeps Boost on until it is turned off', async () => {
  const h = harness({ boostMinutes: 0 });
  await set(h.boost, C.On, true);
  h.erv.update(state({ boostRequested: true, status: 'boost' }));
  mock.timers.tick(24 * 60 * 60_000);
  assert.deepEqual(h.commands, [['boost', { mode: 'on' }]]);
  await set(h.boost, C.On, false);
  assert.deepEqual(h.commands.at(-1), ['boost', { mode: 'off' }]);
});

test('a boost started elsewhere gets the same limit', () => {
  const h = harness({ boostMinutes: 20 });
  h.erv.update(state({ boostRequested: true, status: 'boost' }));
  mock.timers.tick(20 * 60_000);
  assert.deepEqual(h.commands, [['boost', { mode: 'off' }]]);
});

test('a boost that ends early cancels the timer', async () => {
  const h = harness({ boostMinutes: 20 });
  await set(h.boost, C.On, true);
  h.erv.update(state({ boostRequested: true, status: 'boost' }));
  h.erv.update(state({ boostRequested: false }));
  mock.timers.tick(20 * 60_000);
  assert.deepEqual(h.commands, [['boost', { mode: 'on' }]]);
});

test('a wired bathroom boost does not light the Boost switch', () => {
  const h = harness();
  h.erv.update(state({ status: 'boost', boostRequested: false }));
  assert.equal(shown(h.boost, C.On), false);
});

test('a speed change during a wired boost is sent and explained in the log', async () => {
  const h = harness();
  h.erv.update(state({ status: 'boost', boostRequested: false }));
  await set(h.fan, C.RotationSpeed, 100);
  assert.deepEqual(h.commands, [['speed', 'high']]);
  assert.ok(h.logs.some((l) => /wired boost switch/.test(l.message)));
});

test('indoor readings live on the ERV accessory', () => {
  const h = harness();
  h.erv.update(state({ indoor: { temperature: 22, humidity: 61 } }));
  assert.equal(shown(h.main.getServiceById(S.TemperatureSensor, 'indoor')!, C.CurrentTemperature), 22);
  assert.equal(shown(h.main.getServiceById(S.HumiditySensor, 'indoor')!, C.CurrentRelativeHumidity), 61);
});

test('the outdoor accessory exists only when asked for, and takes temperatures below zero', () => {
  assert.equal(harness().outdoor, undefined);
  const h = harness({ outdoorSensor: true });
  h.erv.update(state({ outdoor: { temperature: -7, humidity: 90 } }));
  const temp = h.outdoor!.getServiceById(S.TemperatureSensor, 'outdoor')!;
  assert.equal(shown(temp, C.CurrentTemperature), -7);
  assert.equal(h.main.getServiceById(S.TemperatureSensor, 'outdoor'), undefined);
});

test('the filter indicator follows the ERV and resets it', async () => {
  const h = harness();
  const filter = h.main.getService(S.FilterMaintenance)!;
  h.erv.update(state({ filterDue: true }));
  assert.equal(shown(filter, C.FilterChangeIndication), C.FilterChangeIndication.CHANGE_FILTER);
  await set(filter, C.ResetFilterIndication, 1);
  assert.deepEqual(h.commands, [['filter', { clean: true }]]);
});

test('mode switches are absent by default', () => {
  const h = harness();
  assert.equal(h.main.services.filter((s) => s.UUID === S.Switch.UUID).length, 1); // Boost only
});

test('mode switches select a mode, and turning the active one off returns to heat exchange', async () => {
  const h = harness({ modeSwitches: true });
  const supply = h.main.getServiceById(S.Switch, 'mode-supply')!;
  const exhaust = h.main.getServiceById(S.Switch, 'mode-exhaust')!;
  h.erv.update(state({ mode: 'heatExchange' }));
  await set(supply, C.On, true);
  h.erv.update(state({ mode: 'supply' }));
  assert.equal(shown(supply, C.On), true);
  assert.equal(shown(exhaust, C.On), false);
  await set(exhaust, C.On, false); // not the active one: nothing to do
  await set(supply, C.On, false);
  assert.deepEqual(h.commands, [['mode', 'supply'], ['mode', 'heatExchange']]);
});

test('while unreachable every read is No Response, and the next state recovers it', async () => {
  const h = harness();
  h.erv.update(state());
  h.erv.setUnreachable();
  await assert.rejects(get(h.fan, C.Active), NO_RESPONSE);
  await assert.rejects(get(h.boost, C.On), NO_RESPONSE);
  assert.equal(h.logs.filter((l) => /not reachable/.test(l.message)).length, 1);
  h.erv.update(state());
  assert.equal(await get(h.fan, C.Active), C.Active.ACTIVE);
  assert.ok(h.logs.some((l) => /reachable again/.test(l.message)));
});

test('before the first state every read is No Response', async () => {
  const h = harness();
  await assert.rejects(get(h.fan, C.RotationSpeed), NO_RESPONSE);
});

test('a failed command reports No Response to Home', async () => {
  const h = harness();
  h.erv.update(state());
  (h.erv as unknown as { control: { command: () => Promise<never> } }).control.command = () => Promise.reject(new Error('not connected'));
  await assert.rejects(set(h.boost, C.On, true), NO_RESPONSE);
});

test('a requested Off shows at once, even if a push from before it arrives first', async () => {
  const h = harness({ allowOff: true });
  h.erv.update(state({ on: true }));
  await set(h.fan, C.Active, C.Active.INACTIVE);
  h.erv.update(state({ on: true })); // sent before the module acted
  assert.equal(shown(h.fan, C.Active), C.Active.INACTIVE);
  h.erv.update(state({ on: false }));
  assert.equal(shown(h.fan, C.Active), C.Active.INACTIVE);
});

test('a failed Off leaves no trace: a later defrost blip still gets its grace', async () => {
  const h = harness({ allowOff: true });
  h.erv.update(state({ on: true }));
  (h.erv as unknown as { control: { command: () => Promise<never> } }).control.command = () => Promise.reject(new Error('not connected'));
  await assert.rejects(set(h.fan, C.Active, C.Active.INACTIVE));
  mock.timers.tick(1);
  assert.equal(shown(h.fan, C.Active), C.Active.ACTIVE);
  h.erv.update(state({ on: false }));
  assert.equal(shown(h.fan, C.Active), C.Active.ACTIVE);
});

test('a push from before a write does not bounce the tile; an unconfirmed write gives way after the hold', async () => {
  const h = harness();
  h.erv.update(state({ boostRequested: false }));
  await set(h.boost, C.On, true);
  h.erv.update(state({ boostRequested: false }));
  assert.equal(shown(h.boost, C.On), true);
  mock.timers.tick(WRITE_HOLD_MS);
  assert.equal(shown(h.boost, C.On), false);
});

test('a written speed holds until confirmed', async () => {
  const h = harness();
  h.erv.update(state({ speed: 'low' }));
  await set(h.fan, C.RotationSpeed, 100);
  h.erv.update(state({ speed: 'low' }));
  assert.equal(shown(h.fan, C.RotationSpeed), 100);
  h.erv.update(state({ speed: 'high' }));
  h.erv.update(state({ speed: 'low' })); // a later change at the panel shows normally
  assert.equal(shown(h.fan, C.RotationSpeed), 50);
});

test('an ERV that is off at startup shows Off at once', () => {
  const h = harness();
  h.erv.update(state({ on: false }));
  assert.equal(shown(h.fan, C.Active), C.Active.INACTIVE);
});

test('On is not sent during a short off that Home is not shown', async () => {
  const h = harness();
  h.erv.update(state({ on: true }));
  h.erv.update(state({ on: false })); // defrost blip
  await set(h.fan, C.Active, C.Active.ACTIVE);
  assert.deepEqual(h.commands, []);
  mock.timers.tick(OFF_GRACE_MS);
  await set(h.fan, C.Active, C.Active.ACTIVE);
  assert.deepEqual(h.commands, [['toggle', { state: 'on' }]]);
});

test('a sensor without a valid reading serves its cached value instead of failing the tile', async () => {
  const h = harness();
  const temp = h.main.getServiceById(S.TemperatureSensor, 'indoor')!;
  temp.getCharacteristic(C.CurrentTemperature).value = 19; // restored from the accessory cache
  h.erv.update(state({ indoor: {} }));
  assert.equal(await get(temp, C.CurrentTemperature), 19);
});

test('a cached accessory shows No Response until the module answers', () => {
  const h = harness();
  const active = h.fan.getCharacteristic(C.Active) as unknown as { statusCode: number };
  assert.equal(active.statusCode, hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  h.erv.update(state());
  assert.equal(active.statusCode, hap.HAPStatus.SUCCESS);
});

test('a name given in Home survives a restart', () => {
  const h = harness();
  h.boost.setCharacteristic(C.ConfiguredName, 'Bathroom Boost');
  const control = { command: async () => ({}) };
  new ErvAccessory({ hap } as never, fakeLog() as never, config(), h.main as never, undefined, control, SUMMARY);
  assert.equal(h.boost.getCharacteristic(C.ConfiguredName).value, 'Bathroom Boost');
});
