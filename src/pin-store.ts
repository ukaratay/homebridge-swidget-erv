import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Remembers the certificate fingerprint each module presented the first time. */
export interface PinStore {
  get(id: string): string | undefined;
  set(id: string, fingerprint: string): void;
}

/**
 * Pins are keyed by a hash of the access key, not by anything the module says about
 * itself: a certificate's name is chosen by whoever serves it, so keying on it would
 * let an impostor pick a name with no pin yet and be trusted on first use.
 */
export function pinId(accessKey: string): string {
  return createHash('sha256').update(accessKey).digest('hex').slice(0, 16);
}

/** A JSON file in the Homebridge storage folder. */
export class FilePinStore implements PinStore {
  private pins: Record<string, string>;

  constructor(private readonly path: string) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
      this.pins = parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
    } catch {
      this.pins = {};
    }
  }

  get(id: string): string | undefined {
    return this.pins[id];
  }

  set(id: string, fingerprint: string): void {
    this.pins[id] = fingerprint;
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, JSON.stringify(this.pins, null, 2) + '\n', { mode: 0o600 });
  }
}
