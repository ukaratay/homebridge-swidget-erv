// One configured ERV: finds its module, keeps the connection, and builds its
// accessories once the module has said who it is.

import type { API, Logging, PlatformAccessory } from 'homebridge';

import { discover, type Found } from './discovery';
import { ErvAccessory } from './erv-accessory';
import { type ErvState, isErv, parseState, parseSummary, type Summary } from './erv-state';
import { type PinStore, pinId } from './pin-store';
import { PLUGIN_NAME } from './settings';
import type { DeviceConfig } from './settings';
import { SwidgetClient } from './swidget-client';

/** What a device needs from the platform. */
export interface DeviceHost {
  api: API;
  log: Logging;
  /** Returns the cached accessory with this UUID, or registers a new one. */
  accessory(uuid: string, name: string, category: number): PlatformAccessory;
  /** Unregisters a cached accessory with this UUID, if there is one. */
  removeAccessory(uuid: string): void;
  /** Persists an accessory's context. */
  saveAccessory(accessory: PlatformAccessory): void;
  /** The cached main accessory a device with this pin key built before, if any. */
  findCached(pinKey: string): PlatformAccessory | undefined;
  /** Called once, when the device knows its accessories. */
  ready(uuids: string[]): void;
}

// A connection that drops and comes back within this time does not show No Response.
const UNREACHABLE_AFTER_MS = 30_000;
const DISCOVERY_RETRY_MS = 60_000;
// After this many failed connection attempts, look for the module at a new address.
const REDISCOVER_EVERY = 3;

export class ErvDevice {
  private client?: SwidgetClient;
  private accessory?: ErvAccessory;
  private summary?: Summary;
  private state?: ErvState;
  private unreachableTimer?: NodeJS.Timeout;
  private discoveryTimer?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly host: DeviceHost,
    private readonly config: DeviceConfig,
    private readonly pins: PinStore,
  ) {}

  start(): void {
    // Rebuild from the cache at once, so an ERV that is offline at startup shows No
    // Response instead of the values it had when Homebridge stopped.
    const cached = this.host.findCached(pinId(this.config.accessKey))?.context?.summary as Summary | undefined;
    if (cached?.mac && cached.hostType) {
      this.summary = cached;
      this.buildAccessories(cached);
      this.accessory?.setReachable(false);
    }
    if (this.config.host) {
      this.connect(this.config.host);
    } else {
      void this.findAndConnect();
    }
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.unreachableTimer);
    clearTimeout(this.discoveryTimer);
    this.client?.stop();
    this.accessory?.stop();
  }

  private get log(): Logging {
    return this.host.log;
  }

  private async findAndConnect(): Promise<void> {
    const ervs = (await discover()).filter((f) => isErv(f.hostType));
    if (this.stopped) {
      return;
    }
    if (ervs.length === 1) {
      this.log.info(`${this.config.name}: found ${ervs[0].hostType} "${ervs[0].name}" at ${ervs[0].ip}`);
      this.connect(ervs[0].ip);
      return;
    }
    if (ervs.length > 1) {
      this.log.warn(`${this.config.name}: found ${ervs.length} ERVs (${ervs.map(describe).join(', ')}); set host to choose one`);
    } else {
      this.log.info(`${this.config.name}: no ERV answered on the network; retrying in a minute (or set host)`);
    }
    this.discoveryTimer = setTimeout(() => void this.findAndConnect(), DISCOVERY_RETRY_MS);
  }

  private connect(ip: string): void {
    this.client = new SwidgetClient(ip, this.config.accessKey, this.pins, pinId(this.config.accessKey), this.log, {
      onConnected: () => void this.onConnected(),
      onMessage: (m) => this.onMessage(m),
      onDisconnected: (failures) => this.onDisconnected(failures),
    });
    this.client.start();
  }

  private async onConnected(): Promise<void> {
    const client = this.client!;
    clearTimeout(this.unreachableTimer);
    this.unreachableTimer = undefined;
    try {
      if (!this.summary) {
        const summary = parseSummary(await client.request('summary'));
        if (!summary) {
          this.log.error(`${this.config.name}: the module's summary was not understood`);
          return;
        }
        if (!isErv(summary.hostType)) {
          this.log.error(`${this.config.name}: ${client.currentHost} drives a ${summary.hostType}, not a Panasonic ERV; it is not supported`);
          this.stop();
          return;
        }
        this.summary = summary;
        this.log.info(`${this.config.name}: connected to ${summary.hostType}, firmware ${summary.version}`);
        this.buildAccessories(summary);
      }
      // Pushes resume on their own; ask once so Home is current right away.
      this.onMessage(await client.request('state'));
      this.accessory?.setReachable(true);
    } catch (err) {
      this.log.warn(`${this.config.name}: reading the module failed: ${(err as Error).message}`);
    }
  }

  private onMessage(message: Record<string, unknown>): void {
    const state = parseState(message, this.state);
    if (state) {
      this.state = state;
      this.accessory?.update(state);
    }
  }

  private onDisconnected(failures: number): void {
    if (!this.unreachableTimer) {
      this.unreachableTimer = setTimeout(() => this.accessory?.setReachable(false), UNREACHABLE_AFTER_MS);
    }
    if (this.summary && failures > 0 && failures % REDISCOVER_EVERY === 0) {
      void this.followAddress(this.summary.mac);
    }
  }

  /** The module may have a new address from DHCP: find it again by its MAC. */
  private async followAddress(mac: string): Promise<void> {
    const found = (await discover()).find((f) => f.mac === mac);
    const client = this.client;
    if (found && client && found.ip !== client.currentHost) {
      this.log.info(`${this.config.name}: the module moved from ${client.currentHost} to ${found.ip}`);
      client.setHost(found.ip);
    }
  }

  private buildAccessories(summary: Summary): void {
    const { api } = this.host;
    const mainUuid = api.hap.uuid.generate(`${PLUGIN_NAME}:${summary.mac}`);
    const outdoorUuid = api.hap.uuid.generate(`${PLUGIN_NAME}:${summary.mac}:outdoor`);
    const main = this.host.accessory(mainUuid, this.config.name, api.hap.Categories.FAN);
    let outdoor: PlatformAccessory | undefined;
    if (this.config.outdoorSensor) {
      outdoor = this.host.accessory(outdoorUuid, `${this.config.name} Outdoor`, api.hap.Categories.SENSOR);
    } else {
      this.host.removeAccessory(outdoorUuid);
    }
    main.context.pinKey = pinId(this.config.accessKey);
    main.context.summary = summary;
    this.host.saveAccessory(main);
    this.accessory = new ErvAccessory(api, this.log, this.config, main, outdoor, this.control, summary);
    this.host.ready(outdoor ? [mainUuid, outdoorUuid] : [mainUuid]);
  }

  /** Commands go to whichever client is current; the accessory may exist before one does. */
  private readonly control = {
    command: (fn: string, value: unknown): Promise<unknown> =>
      this.client ? this.client.command(fn, value) : Promise.reject(new Error('not connected')),
  };
}

function describe(f: Found): string {
  return `"${f.name}" at ${f.ip}`;
}
