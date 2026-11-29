// Test scaffolding. HAP itself is real (@homebridge/hap-nodejs): services,
// characteristics, enums and HapStatusError all come from the library, so no
// constant is hand-copied. Only Homebridge's PlatformAccessory is stood in for,
// because the homebridge package does not export it.

import * as hap from '@homebridge/hap-nodejs';

import { ErvAccessory } from '../dist/erv-accessory.js';
import type { ErvState, Summary } from '../dist/erv-state.js';
import type { DeviceConfig } from '../dist/settings.js';

export { hap };
export const { Service: S, Characteristic: C } = hap;

type ServiceType = { UUID: string; new (name?: string, subtype?: string): hap.Service };

export class FakeAccessory {
  services: hap.Service[] = [];
  context: Record<string, unknown> = {};
  constructor(public displayName: string, public UUID: string, public category: number) {}
  getService(type: ServiceType): hap.Service | undefined {
    return this.services.find((s) => s.UUID === type.UUID);
  }
  getServiceById(type: ServiceType, subtype: string): hap.Service | undefined {
    return this.services.find((s) => s.UUID === type.UUID && s.subtype === subtype);
  }
  addService(type: ServiceType, name?: string, subtype?: string): hap.Service {
    const svc = new type(name, subtype);
    this.services.push(svc);
    return svc;
  }
  removeService(svc: hap.Service): void {
    this.services = this.services.filter((s) => s !== svc);
  }
}

export interface Logged {
  level: string;
  message: string;
}

export function fakeLog(lines: Logged[] = []) {
  const at = (level: string) => (message: string) => lines.push({ level, message: String(message) });
  return Object.assign(at('info'), {
    info: at('info'), warn: at('warn'), error: at('error'), debug: at('debug'), success: at('info'), log: at('info'),
    prefix: 'test',
  });
}

export const SUMMARY: Summary = { mac: '0123456789ab', version: '1.6.125', hostType: 'pesna_IB160' };

export function config(over: Partial<DeviceConfig> = {}): DeviceConfig {
  return {
    name: 'ERV', accessKey: 'k', allowOff: false, boostMinutes: 20, modeSwitches: false, outdoorSensor: false,
    ...over,
  };
}

export function state(over: Partial<ErvState> = {}): ErvState {
  return {
    on: true, speed: 'low', boostRequested: false, status: 'normal', mode: 'heatExchange',
    indoor: { temperature: 21, humidity: 58 }, outdoor: { temperature: 9, humidity: 78 }, filterDue: false,
    ...over,
  };
}

/** An ErvAccessory on real HAP services, with every command recorded. */
export function harness(over: Partial<DeviceConfig> = {}) {
  const commands: [string, unknown][] = [];
  const logs: Logged[] = [];
  const cfg = config(over);
  const main = new FakeAccessory('ERV', hap.uuid.generate('main'), hap.Categories.FAN);
  const outdoor = cfg.outdoorSensor ? new FakeAccessory('ERV Outdoor', hap.uuid.generate('out'), hap.Categories.SENSOR) : undefined;
  const control = { command: async (fn: string, value: unknown) => { commands.push([fn, value]); return {}; } };
  const api = { hap } as never;
  const erv = new ErvAccessory(api, fakeLog(logs) as never, cfg, main as never, outdoor as never, control, SUMMARY);
  const fan = main.getService(S.Fanv2)!;
  const boost = main.getServiceById(S.Switch, 'boost')!;
  return { erv, main, outdoor, fan, boost, commands, logs };
}

/** What a HomeKit read returns. */
export function get(svc: hap.Service, ch: typeof hap.Characteristic.Active | unknown): Promise<unknown> {
  return svc.getCharacteristic(ch as never).handleGetRequest();
}

/** A HomeKit write. */
export function set(svc: hap.Service, ch: unknown, value: hap.CharacteristicValue): Promise<unknown> {
  return svc.getCharacteristic(ch as never).handleSetRequest(value);
}

/** The value last pushed to HomeKit. */
export function shown(svc: hap.Service, ch: unknown): unknown {
  return svc.getCharacteristic(ch as never).value;
}
