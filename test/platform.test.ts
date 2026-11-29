// The platform and the device layer above the accessory, with no module reachable:
// every ERV here points at a closed local port.

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { pinId } from '../dist/pin-store.js';
import { SwidgetErvPlatform } from '../dist/platform.js';
import { PLUGIN_NAME } from '../dist/settings.js';
import { C, FakeAccessory, fakeLog, hap, type Logged, S, SUMMARY } from './helpers.js';

function fakeApi() {
  const handlers = new Map<string, () => void>();
  const registered: FakeAccessory[] = [];
  const unregistered: FakeAccessory[] = [];
  const api = {
    hap,
    platformAccessory: FakeAccessory,
    user: { storagePath: () => mkdtempSync(join(tmpdir(), 'swidget-erv-')) },
    on: (event: string, fn: () => void) => handlers.set(event, fn),
    registerPlatformAccessories: (_p: string, _n: string, list: FakeAccessory[]) => registered.push(...list),
    unregisterPlatformAccessories: (_p: string, _n: string, list: FakeAccessory[]) => unregistered.push(...list),
    updatePlatformAccessories: () => {},
  };
  return { api, handlers, registered, unregistered };
}

function cachedErv(accessKey: string): FakeAccessory {
  const a = new FakeAccessory('ERV', hap.uuid.generate(`${PLUGIN_NAME}:${SUMMARY.mac}`), hap.Categories.FAN);
  a.context = { pinKey: pinId(accessKey), summary: SUMMARY };
  return a;
}

function launch(devices: unknown[], cached: FakeAccessory[]) {
  const logs: Logged[] = [];
  const f = fakeApi();
  const platform = new SwidgetErvPlatform(fakeLog(logs) as never, { platform: 'x', devices } as never, f.api as never);
  cached.forEach((a) => platform.configureAccessory(a as never));
  f.handlers.get('didFinishLaunching')?.();
  return { ...f, logs, shutdown: () => f.handlers.get('shutdown')?.() };
}

test('a config that cannot run subscribes to nothing', () => {
  const logs: Logged[] = [];
  const f = fakeApi();
  new SwidgetErvPlatform(fakeLog(logs) as never, { platform: 'x' } as never, f.api as never);
  assert.equal(f.handlers.size, 0);
  assert.ok(logs.some((l) => l.level === 'warn' && /Not starting: no devices/.test(l.message)));
});

test('an ERV offline at startup is rebuilt from the cache and shows No Response', () => {
  const erv = cachedErv('k1');
  const run = launch([{ accessKey: 'k1', host: '127.0.0.1' }], [erv]);
  const fan = erv.getService(S.Fanv2)!;
  assert.ok(fan, 'services built before any connection');
  const active = fan.getCharacteristic(C.Active) as unknown as { statusCode: number };
  assert.equal(active.statusCode, hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  assert.deepEqual(run.registered, [], 'the cached accessory is reused, not registered again');
  assert.deepEqual(run.unregistered, []);
  run.shutdown();
});

test('leftover accessories go once every ERV knows its accessories', () => {
  const stale = new FakeAccessory('Old', hap.uuid.generate('old'), hap.Categories.FAN);
  const run = launch([{ accessKey: 'k1', host: '127.0.0.1' }], [cachedErv('k1'), stale]);
  assert.deepEqual(run.unregistered, [stale]);
  run.shutdown();
});

test('nothing is removed while another configured ERV has not been seen yet', () => {
  const stale = new FakeAccessory('Old', hap.uuid.generate('old'), hap.Categories.FAN);
  const run = launch(
    [{ accessKey: 'k1', host: '127.0.0.1' }, { accessKey: 'k2', host: '127.0.0.1' }],
    [cachedErv('k1'), stale],
  );
  assert.deepEqual(run.unregistered, []);
  run.shutdown();
});

test('turning the outdoor sensor off removes its cached accessory', () => {
  const outdoor = new FakeAccessory('ERV Outdoor', hap.uuid.generate(`${PLUGIN_NAME}:${SUMMARY.mac}:outdoor`), hap.Categories.SENSOR);
  const run = launch([{ accessKey: 'k1', host: '127.0.0.1' }], [cachedErv('k1'), outdoor]);
  assert.deepEqual(run.unregistered, [outdoor]);
  run.shutdown();
});
