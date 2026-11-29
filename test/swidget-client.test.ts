// The client against a local TLS WebSocket server that behaves like the module.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';

import { WebSocketServer } from 'ws';

import { pinId, type PinStore } from '../dist/pin-store.js';
import { SwidgetClient } from '../dist/swidget-client.js';
import { fakeLog, type Logged } from './helpers.js';

const fixture = (name: string) => readFileSync(join(__dirname, '..', 'test', 'fixtures', name));

class MemoryPins implements PinStore {
  pins = new Map<string, string>();
  get(id: string) { return this.pins.get(id); }
  set(id: string, fp: string) { this.pins.set(id, fp); }
}

/** A fake module on 127.0.0.1 with the given certificate. Records upgrade URLs and requests. */
async function fakeModule(cert: 'a' | 'b') {
  const server = https.createServer({ key: fixture(`test-${cert}.key`), cert: fixture(`test-${cert}.crt`) });
  const wss = new WebSocketServer({ server });
  const urls: string[] = [];
  const requests: Record<string, unknown>[] = [];
  wss.on('connection', (ws, req) => {
    urls.push(req.url ?? '');
    ws.on('message', (data) => {
      const msg = JSON.parse(String(data));
      requests.push(msg);
      ws.send(JSON.stringify({ request_id: msg.request_id, type: msg.type }));
    });
    ws.send(JSON.stringify({ request_id: 'DYNAMIC_UPDATE', host: { components: { '0': { toggle: { state: 'on' }, status: 'normal' } } } }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    port, urls, requests,
    close: () => new Promise<void>((r) => { wss.clients.forEach((c) => c.terminate()); wss.close(); server.close(() => r()); }),
  };
}

function client(port: number, pins: PinStore, logs: Logged[], events: Partial<ConstructorParameters<typeof SwidgetClient>[5]> = {}) {
  return new SwidgetClient('127.0.0.1', 'the key', pins, pinId('the key'), fakeLog(logs), {
    onMessage: () => {}, onConnected: () => {}, onDisconnected: () => {}, ...events,
  }, port);
}

function until(check: () => boolean, ms = 3_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => (check() ? resolve() : Date.now() - started > ms ? reject(new Error('timed out')) : setTimeout(tick, 10));
    tick();
  });
}

test('connects, pins the certificate on first use, and delivers pushes', async () => {
  const mod = await fakeModule('a');
  const pins = new MemoryPins();
  const messages: Record<string, unknown>[] = [];
  const c = client(mod.port, pins, [], { onMessage: (m) => messages.push(m) });
  c.start();
  await until(() => messages.length > 0);
  assert.equal(messages[0].request_id, 'DYNAMIC_UPDATE');
  assert.match(pins.get(pinId('the key')) ?? '', /^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/);
  assert.equal(mod.urls[0], '/api/v1/sock?x-secret-key=the%20key');
  c.stop();
  await mod.close();
});

test('requests carry a request_id and resolve with their own reply; commands use the module format', async () => {
  const mod = await fakeModule('a');
  let connected = false;
  const c = client(mod.port, new MemoryPins(), [], { onConnected: () => (connected = true) });
  c.start();
  await until(() => connected);
  const reply = await c.request('summary');
  assert.equal(reply.type, 'summary');
  await c.command('speed', 'high');
  assert.deepEqual(mod.requests[1], {
    type: 'command', request_id: mod.requests[1].request_id,
    payload: { host: { components: { '0': { speed: 'high' } } } },
  });
  assert.notEqual(mod.requests[0].request_id, mod.requests[1].request_id);
  c.stop();
  await mod.close();
});

test('a different certificate later is refused before the key is sent', async () => {
  const pins = new MemoryPins();
  const first = await fakeModule('a');
  let connected = false;
  const c1 = client(first.port, pins, [], { onConnected: () => (connected = true) });
  c1.start();
  await until(() => connected);
  c1.stop();
  await first.close();

  const impostor = await fakeModule('b');
  const logs: Logged[] = [];
  let failures = 0;
  const c2 = client(impostor.port, pins, logs, { onDisconnected: (n) => (failures = n) });
  c2.start();
  await until(() => failures > 0);
  assert.deepEqual(impostor.urls, [], 'the WebSocket upgrade, which carries the key, never reached the impostor');
  assert.ok(logs.some((l) => l.level === 'error' && /different certificate/.test(l.message)));
  assert.ok(!logs.some((l) => l.message.includes('the key')), 'the key is never logged');
  c2.stop();
  await impostor.close();
});

test('a request while disconnected fails at once', async () => {
  const c = client(1, new MemoryPins(), []);
  await assert.rejects(c.command('speed', 'low'), /not connected/);
});
