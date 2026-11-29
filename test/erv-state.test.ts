import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isErv, parseState, parseSummary } from '../dist/erv-state.js';

// Shape of a real DYNAMIC_UPDATE push (pesna_IB160, firmware 1.6.125), identifiers removed.
function push(component: Record<string, unknown> = {}) {
  return {
    request_id: 'DYNAMIC_UPDATE',
    insert: { components: {}, errors: { self_diag: 0 } },
    host: {
      components: {
        '0': {
          toggle: { state: 'on' }, power: { current: 26.6, avg: 25, avgOn: 24.42 }, dutyCycle: { minutes: 0 },
          exhaust: { cfm: 51, allowed: [0, 160] }, supply: { cfm: 52, default: 0, allowed: [0, 160] },
          mode: 'heatExchange', status: 'normal', speed: 'low', boost: { mode: 'off' }, error: {},
          indoors: { temperature: 21, humidity: 58 }, outdoors: { temperature: 9, humidity: 78 },
          filter: { needsReplacement: false, needsCleaning: false }, balancing: { offset: 0, state: 'off' },
          ...component,
        },
      },
    },
    connection: { rssi: -66, type: 'wifi' },
  };
}

test('a push parses into the values Home shows', () => {
  assert.deepEqual(parseState(push()), {
    on: true, speed: 'low', boostRequested: false, status: 'normal', mode: 'heatExchange',
    indoor: { temperature: 21, humidity: 58 }, outdoor: { temperature: 9, humidity: 78 }, filterDue: false,
  });
});

test('a wired boost shows in status but not as a requested boost', () => {
  const s = parseState(push({ status: 'boost', boost: { mode: 'off' } }))!;
  assert.equal(s.status, 'boost');
  assert.equal(s.boostRequested, false);
  assert.equal(parseState(push({ status: 'boost', boost: { mode: 'on' } }))!.boostRequested, true);
});

test('either filter reminder means the filter is due', () => {
  assert.equal(parseState(push({ filter: { needsCleaning: true, needsReplacement: false } }))!.filterDue, true);
  assert.equal(parseState(push({ filter: { needsCleaning: false, needsReplacement: true } }))!.filterDue, true);
});

test('254 (no reading) keeps the previous value', () => {
  const before = parseState(push())!;
  const s = parseState(push({ indoors: { temperature: 254, humidity: 254 } }), before)!;
  assert.deepEqual(s.indoor, { temperature: 21, humidity: 58 });
});

test('254 with no previous value leaves the reading unknown', () => {
  assert.deepEqual(parseState(push({ indoors: { temperature: 254, humidity: 254 } }))!.indoor, { temperature: undefined, humidity: undefined });
});

test('during defrost the outdoor temperature is held, humidity still updates', () => {
  const before = parseState(push())!;
  const s = parseState(push({ status: 'defrost', outdoors: { temperature: 53, humidity: 80 } }), before)!;
  assert.deepEqual(s.outdoor, { temperature: 9, humidity: 80 });
});

test('negative outdoor temperatures pass through', () => {
  assert.equal(parseState(push({ outdoors: { temperature: -3, humidity: 90 } }))!.outdoor.temperature, -3);
});

test('an unknown mode keeps the previous one', () => {
  const before = parseState(push({ mode: 'supply' }))!;
  assert.equal(parseState(push({ mode: 'somethingNew' }), before)!.mode, 'supply');
});

test('messages without ERV state are ignored', () => {
  assert.equal(parseState({ request_id: 'summary', host: { type: 'pesna_IB160' } }), null);
  // A command reply carries only the function written.
  assert.equal(parseState({ request_id: 'hb-1', host: { components: { '0': { boost: { mode: 'on' } } } } }), null);
  assert.equal(parseState({ request_id: 'hb-2', host: { components: { '0': { toggle: { state: 'off' } } } } }), null);
});

test('summary and device type', () => {
  assert.deepEqual(
    parseSummary({ model: 'FAN_PICO_S3', mac: '0123456789AB', version: '1.6.125', host: { type: 'pesna_IB160' } }),
    { mac: '0123456789ab', version: '1.6.125', hostType: 'pesna_IB160' },
  );
  assert.equal(parseSummary({ request_id: 'x' }), null);
  assert.equal(isErv('pesna_IB160'), true);
  assert.equal(isErv('pesna_IB150'), true);
  assert.equal(isErv('pesna_fv05'), false);
});
