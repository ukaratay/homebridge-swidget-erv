import { join } from 'node:path';

import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';

import { ErvDevice } from './erv-device';
import { FilePinStore } from './pin-store';
import { parseConfig, PLATFORM_NAME, PLUGIN_NAME } from './settings';

export class SwidgetErvPlatform implements DynamicPlatformPlugin {
  private readonly cached = new Map<string, PlatformAccessory>();
  private readonly claimed = new Set<string>();
  private readonly devices: ErvDevice[] = [];
  private readonly readyDevices = new Set<number>();

  constructor(
    private readonly log: Logging,
    config: PlatformConfig,
    private readonly api: API,
  ) {
    // Never throw here: Homebridge constructs platforms unguarded, so a throw would
    // stop every other plugin too. A config that cannot run logs why and stays idle.
    const devices = parseConfig(config);
    if (typeof devices === 'string') {
      log.warn(`Not starting: ${devices}.`);
      return;
    }
    const pins = new FilePinStore(join(api.user.storagePath(), `${PLUGIN_NAME}.json`));
    api.on('didFinishLaunching', () => {
      for (const [i, cfg] of devices.entries()) {
        try {
          const device = new ErvDevice(this.deviceHost(i, devices.length), cfg, pins);
          this.devices.push(device);
          device.start();
        } catch (err) {
          // An escaped error here would make Homebridge terminate.
          log.error(`${cfg.name}: could not start: ${(err as Error).stack ?? err}`);
        }
      }
    });
    api.on('shutdown', () => this.devices.forEach((d) => d.stop()));
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.cached.set(accessory.UUID, accessory);
  }

  private deviceHost(index: number, total: number) {
    return {
      api: this.api,
      log: this.log,
      accessory: (uuid: string, name: string, category: number): PlatformAccessory => {
        this.claimed.add(uuid);
        const existing = this.cached.get(uuid);
        if (existing) {
          return existing;
        }
        const created = new this.api.platformAccessory(name, uuid, category);
        this.cached.set(uuid, created);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [created]);
        return created;
      },
      saveAccessory: (accessory: PlatformAccessory): void => {
        this.api.updatePlatformAccessories([accessory]);
      },
      findCached: (pinKey: string): PlatformAccessory | undefined =>
        [...this.cached.values()].find((a) => a.context?.pinKey === pinKey),
      removeAccessory: (uuid: string): void => {
        const existing = this.cached.get(uuid);
        if (existing) {
          this.cached.delete(uuid);
          this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [existing]);
        }
      },
      ready: (): void => {
        this.readyDevices.add(index);
        // Remove leftovers only once every configured ERV knows its accessories: an
        // ERV seen for the first time while offline must not cost another its rooms
        // and automations.
        if (this.readyDevices.size === total) {
          const stale = [...this.cached.values()].filter((a) => !this.claimed.has(a.UUID));
          if (stale.length > 0) {
            this.log.info(`Removing ${stale.length} accessory(ies) no longer in the config`);
            stale.forEach((a) => this.cached.delete(a.UUID));
            this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
          }
        }
      },
    };
  }
}
