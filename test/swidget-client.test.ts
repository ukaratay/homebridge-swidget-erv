// The client against a local TLS WebSocket server that behaves like the module.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';

import { WebSocketServer } from 'ws';

import { pinId, type PinStore } from '../dist/pin-store.js';
import { type ClientOptions, SwidgetClient } from '../dist/swidget-client.js';
import { fakeLog, type Logged } from './helpers.js';

// Two throwaway self-signed certificates, made per run so no private key lives in the
// repository. They stand in for the module's own certificate and an impostor's.
const certDir = mkdtempSync(join(tmpdir(), 'swidget-erv-certs-'));
for (const name of ['a', 'b']) {
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', `/CN=test-module-${name}`,
    '-keyout', join(certDir, `test-${name}.key`), '-out', join(certDir, `test-${name}.crt`),
  ], { stdio: 'ignore' });
}
const fixture = (name: string) => readFileSync(join(certDir, name));

class MemoryPins implements PinStore {
  pins = new Map<string, string>();
  get(id: string) { return this.pins.get(id); }
  set(id: string, fp: string) { this.pins.set(id, fp); }
}

interface ModuleBehaviour {
  /** Never answer the WebSocket upgrade. */
  stallHandshake?: boolean;
  /** Answer the upgrade with 401, as for a wrong key. */
  rejectKey?: boolean;
  /** Accept the upgrade, then write a plain HTTP 403 into the stream, as the real module does for a wrong key. */
  rejectKeyInStream?: boolean;
  /** Send no push on connect. */
  quiet?: boolean;
  /** Ignore requests. */
  mute?: boolean;
}

/** A fake module on 127.0.0.1 with the given certificate. Records upgrade URLs and requests. */
async function fakeModule(cert: 'a' | 'b', behaviour: ModuleBehaviour = {}) {
  const server = https.createServer({ key: fixture(`test-${cert}.key`), cert: fixture(`test-${cert}.crt`) });
  const wss = new WebSocketServer({ noServer: true });
  const urls: string[] = [];
  const requests: Record<string, unknown>[] = [];
  const sockets = new Set<{ destroy(): void }>();
  server.on('connection', (s) => sockets.add(s));
  server.on('upgrade', (req, socket, head) => {
    urls.push(req.url ?? '');
    if (behaviour.stallHandshake) {
      return;
    }
    if (behaviour.rejectKey) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    if (behaviour.rejectKeyInStream) {
      const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      const body = '{"error":"Incorrect Authorization Token"}';
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      // The real module then closes the connection.
      socket.end(`HTTP/1.1 403\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (data) => {
        const msg = JSON.parse(String(data));
        requests.push(msg);
        if (!behaviour.mute) {
          ws.send(JSON.stringify({ request_id: msg.request_id, type: msg.type }));
        }
      });
      if (!behaviour.quiet) {
        ws.send(JSON.stringify({ request_id: 'DYNAMIC_UPDATE', host: { components: { '0': { toggle: { state: 'on' }, status: 'normal' } } } }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    port, urls, requests,
    close: () => new Promise<void>((r) => {
      wss.clients.forEach((c) => c.terminate());
      sockets.forEach((s) => s.destroy());
      server.close(() => r());
    }),
  };
}

function client(port: number, pins: PinStore, logs: Logged[], events: Partial<ConstructorParameters<typeof SwidgetClient>[4]> = {}, options: ClientOptions = {}) {
  return new SwidgetClient('127.0.0.1', 'the key', pins, fakeLog(logs), {
    onMessage: () => {}, onConnected: () => {}, onDisconnected: () => {}, ...events,
  }, { port, ...options });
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

test('a module that never answers the handshake is retried', async () => {
  const mod = await fakeModule('a', { stallHandshake: true });
  let failures = 0;
  const logs: Logged[] = [];
  const c = client(mod.port, new MemoryPins(), logs, { onDisconnected: (n) => (failures = n) }, { connectTimeoutMs: 200 });
  c.start();
  await until(() => failures > 0);
  assert.ok(logs.some((l) => /no handshake within/.test(l.message)));
  c.stop();
  await mod.close();
});

test('a rejected access key is reported as such, and the key is not logged', async () => {
  const mod = await fakeModule('a', { rejectKey: true });
  let failures = 0;
  const logs: Logged[] = [];
  const c = client(mod.port, new MemoryPins(), logs, { onDisconnected: (n) => (failures = n) });
  c.start();
  await until(() => failures > 0);
  assert.ok(logs.some((l) => l.level === 'error' && /rejected the access key \(HTTP 401\)/.test(l.message)));
  assert.ok(!logs.some((l) => l.message.includes('the key')));
  c.stop();
  await mod.close();
});

test('after a quiet spell the client asks for the state, and stays connected when answered', async () => {
  const mod = await fakeModule('a', { quiet: true });
  let connects = 0;
  const c = client(mod.port, new MemoryPins(), [], { onConnected: () => (connects += 1) }, { silenceMs: 100 });
  c.start();
  await until(() => mod.requests.filter((r) => r.type === 'state').length >= 2);
  assert.equal(connects, 1);
  c.stop();
  await mod.close();
});

test('a connection that delivers nothing is never counted as healthy', async () => {
  const mod = await fakeModule('a', { quiet: true, mute: true });
  const counts: number[] = [];
  let connected = false;
  const c = client(mod.port, new MemoryPins(), [], { onConnected: () => (connected = true), onDisconnected: (n) => counts.push(n) });
  c.start();
  await until(() => connected);
  c.reconnect();
  await until(() => counts.length > 0);
  assert.equal(counts[0], 1, 'open then close without a message is a failure, so the backoff grows');
  c.stop();
  await mod.close();
});

test('a pin that cannot be saved does not stop the connection', async () => {
  const mod = await fakeModule('a');
  const logs: Logged[] = [];
  let connected = false;
  const pins: PinStore = { get: () => undefined, set: () => { throw new Error('read-only file system'); } };
  const c = client(mod.port, pins, logs, { onConnected: () => (connected = true) });
  c.start();
  await until(() => connected);
  assert.ok(logs.some((l) => l.level === 'warn' && /could not save the certificate pin/.test(l.message)));
  c.stop();
  await mod.close();
});

test('a wrong key that the module refuses inside the WebSocket is reported as a rejected key', async () => {
  const mod = await fakeModule('a', { rejectKeyInStream: true });
  let failures = 0;
  const logs: Logged[] = [];
  const c = client(mod.port, new MemoryPins(), logs, { onDisconnected: (n) => (failures = n) });
  c.start();
  await until(() => failures > 0);
  assert.ok(logs.some((l) => l.level === 'error' && /rejected the access key \(HTTP 403\)/.test(l.message)), JSON.stringify(logs));
  c.stop();
  await mod.close();
});
