// One WebSocket to one module, carrying everything: reads, commands and the module's
// pushed state (docs/protocol.md, "WebSocket (streaming)"). The module is an ESP32,
// so a single connection is kinder to it than a socket plus REST calls.
//
// Nothing here knows about HomeKit. Every callback runs inside a try/catch, and no
// method throws from a timer or socket event: nothing above those catches.

import tls from 'node:tls';
import WebSocket from 'ws';

import type { PinStore } from './pin-store';

export interface ClientLog {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  debug(message: string): void;
}

export interface ClientEvents {
  /** Every message from the module, replies included. */
  onMessage(message: Record<string, unknown>): void;
  onConnected(): void;
  /** `failures` counts connection attempts that failed in a row. */
  onDisconnected(failures: number): void;
}

const REQUEST_TIMEOUT_MS = 8_000;
const CONNECT_TIMEOUT_MS = 10_000;
// The module pushes at least every 10 s; three missed pushes mean the link is dead
// even if TCP has not noticed.
const SILENCE_LIMIT_MS = 35_000;
const RETRY_MAX_MS = 60_000;

export class CertificateMismatchError extends Error {}

interface Pending {
  resolve(message: Record<string, unknown>): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

export class SwidgetClient {
  private ws?: WebSocket;
  private readonly pending = new Map<string, Pending>();
  private nextId = 0;
  private failures = 0;
  private stopped = true;
  private retryTimer?: NodeJS.Timeout;
  private silenceTimer?: NodeJS.Timeout;

  constructor(
    private host: string,
    private readonly accessKey: string,
    private readonly pins: PinStore,
    private readonly pinKey: string,
    private readonly log: ClientLog,
    private readonly events: ClientEvents,
    /** The module always listens on 443; other values are for tests. */
    private readonly port = 443,
  ) {}

  get currentHost(): string {
    return this.host;
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  start(): void {
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.silenceTimer);
    this.ws?.terminate();
    this.ws = undefined;
    this.rejectPending('stopped');
  }

  /** Use a new address from the next connection attempt on. */
  setHost(host: string): void {
    this.host = host;
  }

  /** Sends one request and resolves with the reply that carries its request_id. */
  request(type: string, payload?: unknown): Promise<Record<string, unknown>> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('not connected'));
    }
    const id = `hb-${++this.nextId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`no reply to "${type}" within ${REQUEST_TIMEOUT_MS / 1000} s`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      const body = payload === undefined ? { type, request_id: id } : { type, request_id: id, payload };
      ws.send(JSON.stringify(body), (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(new Error('send failed: ' + this.scrub(err.message)));
        }
      });
    });
  }

  /** A control command (docs/protocol.md, "Commands"). */
  command(fn: string, value: unknown): Promise<Record<string, unknown>> {
    return this.request('command', { host: { components: { '0': { [fn]: value } } } });
  }

  private async connect(): Promise<void> {
    if (this.stopped) {
      return;
    }
    let socket: tls.TLSSocket;
    try {
      socket = await this.openPinned();
    } catch (err) {
      this.failed(err as Error);
      return;
    }
    if (this.stopped) {
      socket.destroy();
      return;
    }
    // The key travels in the URL, so this URL is never logged.
    const authority = this.port === 443 ? this.host : `${this.host}:${this.port}`;
    const url = `wss://${authority}/api/v1/sock?x-secret-key=${encodeURIComponent(this.accessKey)}`;
    const ws = new WebSocket(url, { createConnection: () => socket, handshakeTimeout: CONNECT_TIMEOUT_MS });
    this.ws = ws;
    let opened = false;

    ws.on('open', () => {
      opened = true;
      this.failures = 0;
      this.armSilenceTimer();
      this.safely(() => this.events.onConnected());
    });
    ws.on('message', (data) => {
      this.armSilenceTimer();
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      const waiter = typeof message.request_id === 'string' ? this.pending.get(message.request_id) : undefined;
      if (waiter) {
        clearTimeout(waiter.timer);
        this.pending.delete(message.request_id as string);
        waiter.resolve(message);
      }
      this.safely(() => this.events.onMessage(message));
    });
    ws.on('error', (err) => {
      this.log.debug(`${this.host}: WebSocket error: ${this.scrub(err.message)}`);
    });
    ws.on('close', (code) => {
      if (this.ws === ws) {
        this.ws = undefined;
      }
      clearTimeout(this.silenceTimer);
      this.rejectPending('connection closed');
      if (this.stopped) {
        return;
      }
      if (opened) {
        this.log.info(`${this.host}: connection closed (code ${code}); reconnecting`);
        this.failures = 0;
      }
      this.failed(new Error(opened ? 'closed' : `handshake failed (close code ${code})`), opened);
    });
  }

  /**
   * Opens TLS and checks the certificate before anything, the key included, is sent.
   * The module's certificate has no issuer chain, so it cannot be verified the usual
   * way: the first one seen is pinned, and a different one later is refused.
   */
  private openPinned(): Promise<tls.TLSSocket> {
    return new Promise((resolve, reject) => {
      const socket = tls.connect({ host: this.host, port: this.port, rejectUnauthorized: false });
      socket.setTimeout(CONNECT_TIMEOUT_MS, () => socket.destroy(new Error('timed out')));
      socket.once('error', reject);
      socket.once('secureConnect', () => {
        socket.setTimeout(0);
        socket.removeListener('error', reject);
        const fingerprint = socket.getPeerCertificate().fingerprint256;
        const pinned = this.pins.get(this.pinKey);
        if (!fingerprint || (pinned && pinned !== fingerprint)) {
          socket.destroy();
          reject(new CertificateMismatchError(
            'the module presented a different certificate than the first time, so the access key was not sent. ' +
            'If the module was replaced, delete homebridge-swidget-erv.json from the Homebridge storage folder.',
          ));
          return;
        }
        if (!pinned) {
          this.pins.set(this.pinKey, fingerprint);
          this.log.info(`${this.host}: first connection; pinned the module's certificate (${fingerprint.slice(0, 23)}...)`);
        }
        resolve(socket);
      });
    });
  }

  private failed(err: Error, wasOpen = false): void {
    if (!wasOpen) {
      this.failures += 1;
      const message = `${this.host}: cannot connect: ${this.scrub(err.message)}`;
      if (err instanceof CertificateMismatchError) {
        // Worth repeating: it will not fix itself.
        if (this.failures === 1 || this.failures % 30 === 0) {
          this.log.error(message);
        }
      } else if (this.failures === 1) {
        this.log.warn(message);
      } else {
        this.log.debug(message);
      }
    }
    this.safely(() => this.events.onDisconnected(this.failures));
    const delay = wasOpen ? 1_000 : Math.min(1_000 * 2 ** Math.min(this.failures, 6), RETRY_MAX_MS);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => void this.connect(), delay);
  }

  private armSilenceTimer(): void {
    clearTimeout(this.silenceTimer);
    this.silenceTimer = setTimeout(() => {
      this.log.info(`${this.host}: no message for ${SILENCE_LIMIT_MS / 1000} s; reconnecting`);
      this.ws?.terminate();
    }, SILENCE_LIMIT_MS);
  }

  private rejectPending(reason: string): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  private safely(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.log.error(`${this.host}: ${(err as Error).stack ?? err}`);
    }
  }

  /** Error texts can echo a URL; never let the key reach the log. */
  private scrub(text: string): string {
    return text.split(this.accessKey).join('***').split(encodeURIComponent(this.accessKey)).join('***');
  }
}
