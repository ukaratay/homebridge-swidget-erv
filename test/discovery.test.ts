import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseSsdpReply } from '../dist/discovery.js';

// A real reply's shape (pesna_IB160), identifiers replaced.
const REPLY = [
  'HTTP/1.1 200 OK',
  'EXT:',
  'CACHE-CONTROL: max-age=1200',
  'SERVER: Swidget/1.0 pesna_IB160+control/"Hall ERV"',
  'USN: uuid:1d691134-b28c-44f1-b162-0123456789AB',
  'ST: urn:swidget:pico:1',
  'LOCATION: https://10.0.0.20:443',
  '', '',
].join('\r\n');

test('a Swidget reply gives address, MAC, type and name', () => {
  assert.deepEqual(parseSsdpReply(REPLY, '10.0.0.99'), {
    ip: '10.0.0.20', mac: '0123456789ab', hostType: 'pesna_IB160', name: 'Hall ERV',
  });
});

test('other SSDP devices are ignored', () => {
  assert.equal(parseSsdpReply(REPLY.replace('urn:swidget:pico:1', 'upnp:rootdevice'), '10.0.0.20'), null);
  assert.equal(parseSsdpReply('HTTP/1.1 200 OK\r\nST: urn:swidget:pico:1\r\n\r\n', '10.0.0.20'), null);
});

test('without LOCATION the sender address is used', () => {
  const reply = REPLY.replace(/LOCATION: .*\r\n/, '');
  assert.equal(parseSsdpReply(reply, '10.0.0.21')!.ip, '10.0.0.21');
});
