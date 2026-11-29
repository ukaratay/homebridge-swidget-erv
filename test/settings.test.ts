import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { parseConfig, PLATFORM_NAME } from '../dist/settings.js';

test('defaults', () => {
  assert.deepEqual(parseConfig({ devices: [{ accessKey: 'k' }] }), [{
    name: 'ERV', accessKey: 'k', host: undefined, allowOff: false, boostMinutes: 20, modeSwitches: false, outdoorSensor: false,
  }]);
});

test('options are read', () => {
  const [d] = parseConfig({
    devices: [{ name: ' Hall ', accessKey: 'k', host: '10.0.0.9', allowOff: true, boostMinutes: 0, modeSwitches: true, outdoorSensor: true }],
  }) as Exclude<ReturnType<typeof parseConfig>, string>;
  assert.deepEqual(d, {
    name: 'Hall', accessKey: 'k', host: '10.0.0.9', allowOff: true, boostMinutes: 0, modeSwitches: true, outdoorSensor: true,
  });
});

test('a config that cannot run says why instead of throwing', () => {
  assert.match(parseConfig(undefined) as string, /no devices/);
  assert.match(parseConfig({ devices: [] }) as string, /no devices/);
  assert.match(parseConfig({ devices: [{ name: 'A' }] }) as string, /\("A"\) has no accessKey/);
  assert.match(parseConfig({ devices: [{ accessKey: 'k', boostMinutes: 241 }] }) as string, /boostMinutes/);
  assert.match(parseConfig({ devices: [{ accessKey: 'k', boostMinutes: 1.5 }] }) as string, /boostMinutes/);
  assert.match(parseConfig({ devices: [{ accessKey: 'a' }, { accessKey: 'b' }] }) as string, /only one device may leave out host/);
  assert.match(parseConfig({ devices: [{ accessKey: 'k', boostMinutes: null }] }) as string, /boostMinutes/);
  assert.match(parseConfig({ devices: [{ accessKey: 'k', boostMinutes: '' }] }) as string, /boostMinutes/);
  assert.match(parseConfig({ devices: [{ accessKey: 'k', host: '10.0.0.1' }, { accessKey: 'k', host: '10.0.0.2' }] }) as string,
    /same accessKey/);
});

test('the settings screen matches the platform and the options', () => {
  const schema = JSON.parse(readFileSync(join(__dirname, '..', 'config.schema.json'), 'utf8'));
  assert.equal(schema.pluginAlias, PLATFORM_NAME);
  assert.equal(schema.pluginType, 'platform');
  const props = Object.keys(schema.schema.properties.devices.items.properties).sort();
  assert.deepEqual(props, ['accessKey', 'allowOff', 'boostMinutes', 'host', 'modeSwitches', 'name', 'outdoorSensor']);
  assert.equal(schema.schema.properties.devices.items.properties.boostMinutes.default, 20);
});
