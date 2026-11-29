// One WebSocket to one module, carrying everything: reads, commands and the module's
// pushed state (docs/protocol.md, "WebSocket (streaming)"). The module is an ESP32,
// so a single connection is kinder to it than a socket plus REST calls.
//
// Nothing here knows about HomeKit. Every callback runs inside a try/catch, and no
// method throws from a timer or socket event: nothing above those catches, and
// Homebridge answers an uncaught exception by terminating.

import tls from 'node:tls';
import WebSocket from 'ws';

import { pinId, type PinStore } from './pin-store';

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
  /** `failures` counts connection attempts in a row that never delivered a message. */
  onDisconnected(failures: number): void;
}

export interface ClientOptions {
  /** The module always listens on 443; other values are for tests. */
  port?: number;
  connectTimeoutMs?: number;
  silenceMs?: number;
}

const REQUEST_TIMEOUT_MS = 8_000;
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
  private readonly pinKey: string;
  private readonly port: number;
  private readonly connectTimeoutMs: number;
  private readonly silenceMs: number;

  constructor(
    private host: string,
    private readonly accessKey: string,
    private readonly pins: PinStore,
    private readonly log: ClientLog,
    private readonly events: ClientEvents,
    options: ClientOptions = {},
  ) {
    this.pinKey = pinId(accessKey);
    this.port = options.port ?? 443;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
    // Pushes came at least every 10 s in testing, but not always: after this much
    // quiet the client asks for the state, and reconnects only if that goes unanswered.
    this.silenceMs = options.silenceMs ?? 35_000;
  }

  get currentHost(): string {
    return this.host;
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

  /** Drops the connection; it is opened again as after any other drop. */
  reconnect(): void {
    this.ws?.terminate();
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
    try {
      const socket = await this.openPinned();
      if (this.stopped) {
        socket.destroy();
        return;
      }
      this.openWebSocket(socket);
    } catch (err) {
      this.failed(err as Error, false);
    }
  }

  private openWebSocket(socket: tls.TLSSocket): void {
    // The key travels in the URL, so this URL is never logged.
    const authority = this.port === 443 ? this.host : `${this.host}:${this.port}`;
    const url = `wss://${authority}/api/v1/sock?x-secret-key=${encodeURIComponent(this.accessKey)}`;
    const ws = new WebSocket(url, { createConnection: () => socket });
    this.ws = ws;
    let delivered = false;
    let lastError = '';
    // ws's own handshakeTimeout never fires on a socket handed in ready-made.
    const handshakeTimer = setTimeout(() => {
      lastError = `no handshake within ${this.connectTimeoutMs / 1000} s`;
      ws.terminate();
    }, this.connectTimeoutMs);

    ws.on('open', () => {
      clearTimeout(handshakeTimer);
      this.armSilenceTimer();
      this.safely(() => this.events.onConnected());
    });
    ws.on('message', (data) => {
      // Counted as healthy only once the module has actually said something.
      delivered = true;
      this.failures = 0;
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
      const rejected = /Unexpected server response: (401|403)/.exec(err.message);
      // The module accepts the upgrade even for a wrong key, then writes a plain
      // HTTP 403 into the stream, which ws reports as a corrupt frame.
      const rejectedInStream = !delivered && /Invalid WebSocket frame/.test(err.message);
      const reason = rejected ? `the module rejected the access key (HTTP ${rejected[1]})`
        : rejectedInStream ? 'the module rejected the access key (HTTP 403)'
          : this.scrub(err.message);
      this.log.debug(`${this.host}: WebSocket error: ${reason}`);
      // Keep the first reason: a forced close adds an error of its own.
      lastError ||= reason;
    });
    ws.on('close', (code) => {
      clearTimeout(handshakeTimer);
      if (this.ws === ws) {
        this.ws = undefined;
      }
      clearTimeout(this.silenceTimer);
      this.rejectPending('connection closed');
      if (this.stopped) {
        return;
      }
      if (delivered) {
        this.log.info(`${this.host}: connection closed (code ${code}); reconnecting`);
      }
      this.failed(new Error(lastError || `closed (code ${code})`), delivered);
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
      socket.setTimeout(this.connectTimeoutMs, () => socket.destroy(new Error('timed out')));
      socket.once('error', reject);
      socket.once('secureConnect', () => {
        try {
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
            this.savePin(fingerprint);
          }
          resolve(socket);
        } catch (err) {
          socket.destroy();
          reject(err as Error);
        }
      });
    });
  }

  private savePin(fingerprint: string): void {
    try {
      this.pins.set(this.pinKey, fingerprint);
      this.log.info(`${this.host}: first connection; pinned the module's certificate (${fingerprint.slice(0, 23)}...)`);
    } catch (err) {
      // Still pinned for this run; the next start pins again on first use.
      this.log.warn(`${this.host}: could not save the certificate pin: ${(err as Error).message}`);
    }
  }

  private failed(err: Error, healthy: boolean): void {
    if (this.stopped) {
      return;
    }
    if (!healthy) {
      this.failures += 1;
      const message = `${this.host}: cannot connect: ${this.scrub(err.message)}`;
      if (err instanceof CertificateMismatchError || /access key/.test(err.message)) {
        // Worth repeating: neither fixes itself.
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
    const delay = healthy ? 1_000 : Math.min(1_000 * 2 ** Math.min(this.failures, 6), RETRY_MAX_MS);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => void this.connect(), delay);
  }

  private armSilenceTimer(): void {
    clearTimeout(this.silenceTimer);
    this.silenceTimer = setTimeout(() => {
      // Any reply re-arms the timer through the message handler.
      this.request('state').catch(() => {
        this.log.info(`${this.host}: no message for ${this.silenceMs / 1000} s and no answer; reconnecting`);
        this.ws?.terminate();
      });
    }, this.silenceMs);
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
