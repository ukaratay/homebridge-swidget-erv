// The ERV's HomeKit services. Shows what the module reports and turns writes from
// Home into commands; it never talks to the network itself.

import type { API, Characteristic, Logging, PlatformAccessory, Service, WithUUID } from 'homebridge';

import type { ErvState, Speed, Summary, VentMode } from './erv-state';
import type { DeviceConfig } from './settings';

/** What the accessory needs from the connection. */
export interface ErvControl {
  command(fn: string, value: unknown): Promise<unknown>;
}

// The ERV reports off for 15 to 45 s at each defrost start and end (haswidget2,
// firmware 1.6.125). An off that lasts less than this is not shown, so automations
// that react to the fan turning off do not fire on it.
export const OFF_GRACE_MS = 60_000;

// Slider stops: Low and High. Home snaps the slider to them.
const LOW_PCT = 50;
const HIGH_PCT = 100;

const MODE_SWITCHES: { mode: VentMode; label: string }[] = [
  { mode: 'supply', label: 'Supply Only' },
  { mode: 'exhaust', label: 'Exhaust Only' },
  { mode: 'recirculation', label: 'Recirculate' },
];

export class ErvAccessory {
  private state?: ErvState;
  private reachable = true;
  private offSince?: number;
  private offTimer?: NodeJS.Timeout;
  /** Set when we turned the ERV off, so that off shows at once. */
  private offRequested = false;
  private boostTimer?: NodeJS.Timeout;
  private lastRefusal = Number.NEGATIVE_INFINITY;

  private readonly fan: Service;
  private readonly boost: Service;
  private readonly filter: Service;
  private readonly indoorTemp: Service;
  private readonly indoorHumidity: Service;
  private readonly modeServices = new Map<VentMode, Service>();
  private readonly outdoorTemp?: Service;
  private readonly outdoorHumidity?: Service;

  constructor(
    private readonly api: API,
    private readonly log: Logging,
    private readonly config: DeviceConfig,
    accessory: PlatformAccessory,
    outdoor: PlatformAccessory | undefined,
    private readonly control: ErvControl,
    summary: Summary,
  ) {
    const { Service: S, Characteristic: C } = api.hap;
    const name = config.name;

    setInfo(api, accessory, summary.hostType, summary.mac, summary.version);

    this.fan = accessory.getService(S.Fanv2) ?? accessory.addService(S.Fanv2, name);
    // Name only: ConfiguredName is not a Fanv2 characteristic, and hap-nodejs warns on it.
    this.fan.setCharacteristic(C.Name, name);
    this.fan.setPrimaryService(true);
    this.fan.getCharacteristic(C.Active)
      .onGet(() => this.read(() => (this.shownOn() ? C.Active.ACTIVE : C.Active.INACTIVE)))
      .onSet((v) => this.setActive(v === C.Active.ACTIVE));
    this.fan.getCharacteristic(C.RotationSpeed)
      .setProps({ minValue: 0, maxValue: 100, minStep: LOW_PCT })
      .onGet(() => this.read(() => this.shownSpeed()))
      .onSet((v) => this.setSpeed(Number(v)));

    this.boost = this.service(accessory, S.Switch, 'boost', `${name} Boost`);
    this.boost.getCharacteristic(C.On)
      .onGet(() => this.read(() => this.state?.boostRequested ?? false))
      .onSet((v) => this.setBoost(v === true));

    this.filter = accessory.getService(S.FilterMaintenance) ?? accessory.addService(S.FilterMaintenance, `${name} Filter`);
    this.filter.getCharacteristic(C.FilterChangeIndication)
      .onGet(() => this.read(() => (this.state?.filterDue ? C.FilterChangeIndication.CHANGE_FILTER : C.FilterChangeIndication.FILTER_OK)));
    this.filter.getCharacteristic(C.ResetFilterIndication)
      .onSet(() => this.send('filter', { clean: true }, 'filter reset'));
    this.fan.addLinkedService(this.filter);

    this.indoorTemp = this.service(accessory, S.TemperatureSensor, 'indoor', `${name} Indoor Temperature`);
    this.indoorHumidity = this.service(accessory, S.HumiditySensor, 'indoor', `${name} Indoor Humidity`);
    this.bindReading(this.indoorTemp, this.indoorHumidity, () => this.state?.indoor);

    for (const { mode, label } of MODE_SWITCHES) {
      const existing = accessory.getServiceById(S.Switch, `mode-${mode}`);
      if (!config.modeSwitches) {
        if (existing) {
          accessory.removeService(existing);
        }
        continue;
      }
      const svc = this.service(accessory, S.Switch, `mode-${mode}`, `${name} ${label}`);
      svc.getCharacteristic(C.On)
        .onGet(() => this.read(() => this.state?.mode === mode))
        .onSet((v) => this.setMode(mode, v === true));
      this.modeServices.set(mode, svc);
    }

    if (outdoor) {
      setInfo(api, outdoor, summary.hostType, `${summary.mac}-outdoor`, summary.version);
      this.outdoorTemp = this.service(outdoor, S.TemperatureSensor, 'outdoor', `${name} Outdoor Temperature`);
      this.outdoorHumidity = this.service(outdoor, S.HumiditySensor, 'outdoor', `${name} Outdoor Humidity`);
      this.bindReading(this.outdoorTemp, this.outdoorHumidity, () => this.state?.outdoor);
    }
  }

  /** Called with every state the module reports. */
  update(state: ErvState): void {
    const previous = this.state;
    this.state = state;

    if (state.on) {
      this.offSince = undefined;
      this.offRequested = false;
      clearTimeout(this.offTimer);
    } else if (this.offSince === undefined) {
      this.offSince = Date.now();
      clearTimeout(this.offTimer);
      this.offTimer = setTimeout(() => this.publish(), OFF_GRACE_MS);
    }

    if (!state.boostRequested) {
      this.clearBoostTimer();
    } else if (!this.boostTimer) {
      // A boost we did not start (another app, or one running across a restart) gets
      // the same limit as one started from Home.
      this.armBoostTimer();
    }

    if (previous && previous.status !== state.status) {
      this.log.debug(`${this.config.name}: status ${previous.status} -> ${state.status}`);
    }
    this.publish();
  }

  setReachable(reachable: boolean): void {
    if (reachable === this.reachable) {
      return;
    }
    this.reachable = reachable;
    this.log.info(`${this.config.name}: ${reachable ? 'reachable again' : 'not reachable; Home shows No Response'}`);
    this.publish();
  }

  stop(): void {
    clearTimeout(this.offTimer);
    this.clearBoostTimer();
  }

  // ---- what Home sees ----------------------------------------------------------

  private shownOn(): boolean {
    const s = this.state;
    if (!s || s.on) {
      return true;
    }
    // Off shows at once when we asked for it, otherwise only once it has lasted.
    const offLasted = this.offSince !== undefined && Date.now() - this.offSince >= OFF_GRACE_MS;
    return !(this.offRequested || offLasted);
  }

  private shownSpeed(): number {
    return this.state?.speed === 'high' ? HIGH_PCT : LOW_PCT;
  }

  private publish(): void {
    const { Characteristic: C } = this.api.hap;
    const s = this.state;
    if (!this.reachable || !s) {
      const err = this.noResponse();
      for (const [svc, ch] of this.allCharacteristics()) {
        svc.updateCharacteristic(ch, err);
      }
      return;
    }
    this.fan.updateCharacteristic(C.Active, this.shownOn() ? C.Active.ACTIVE : C.Active.INACTIVE);
    this.fan.updateCharacteristic(C.RotationSpeed, this.shownSpeed());
    this.boost.updateCharacteristic(C.On, s.boostRequested);
    this.filter.updateCharacteristic(C.FilterChangeIndication,
      s.filterDue ? C.FilterChangeIndication.CHANGE_FILTER : C.FilterChangeIndication.FILTER_OK);
    for (const [mode, svc] of this.modeServices) {
      svc.updateCharacteristic(C.On, s.mode === mode);
    }
    this.publishReading(this.indoorTemp, this.indoorHumidity, s.indoor);
    if (this.outdoorTemp && this.outdoorHumidity) {
      this.publishReading(this.outdoorTemp, this.outdoorHumidity, s.outdoor);
    }
  }

  private publishReading(temp: Service, humidity: Service, r: ErvState['indoor']): void {
    const { Characteristic: C } = this.api.hap;
    if (r.temperature !== undefined) {
      temp.updateCharacteristic(C.CurrentTemperature, r.temperature);
    }
    if (r.humidity !== undefined) {
      humidity.updateCharacteristic(C.CurrentRelativeHumidity, r.humidity);
    }
  }

  private allCharacteristics(): [Service, WithUUID<new () => Characteristic>][] {
    const { Characteristic: C } = this.api.hap;
    const list: [Service, WithUUID<new () => Characteristic>][] = [
      [this.fan, C.Active], [this.fan, C.RotationSpeed], [this.boost, C.On],
      [this.filter, C.FilterChangeIndication],
      [this.indoorTemp, C.CurrentTemperature], [this.indoorHumidity, C.CurrentRelativeHumidity],
    ];
    for (const svc of this.modeServices.values()) {
      list.push([svc, C.On]);
    }
    if (this.outdoorTemp && this.outdoorHumidity) {
      list.push([this.outdoorTemp, C.CurrentTemperature], [this.outdoorHumidity, C.CurrentRelativeHumidity]);
    }
    return list;
  }

  /** A getter's value, or No Response while the module cannot be reached. */
  private read<T>(value: () => T): T {
    if (!this.reachable || !this.state) {
      throw this.noResponse();
    }
    return value();
  }

  private noResponse(): Error {
    return new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  // ---- writes from Home ----------------------------------------------------------

  private async setActive(on: boolean): Promise<void> {
    if (on) {
      if (this.state && !this.state.on) {
        await this.send('toggle', { state: 'on' }, 'on');
      }
      return;
    }
    if (!this.config.allowOff) {
      this.refuseOff();
      return;
    }
    this.offRequested = true;
    await this.send('toggle', { state: 'off' }, 'off');
  }

  private async setSpeed(pct: number): Promise<void> {
    if (pct <= 0) {
      // Home sends RotationSpeed 0 and Active 0 together at the bottom of the slider.
      await this.setActive(false);
      return;
    }
    const speed: Speed = pct > LOW_PCT ? 'high' : 'low';
    if (this.state?.speed === speed) {
      return;
    }
    if (this.state?.status === 'boost' && !this.state.boostRequested) {
      this.log.info(`${this.config.name}: a wired boost switch is on; the ERV ignores speed changes until it ends`);
    }
    await this.send('speed', speed, `speed ${speed}`);
  }

  private async setBoost(on: boolean): Promise<void> {
    await this.send('boost', { mode: on ? 'on' : 'off' }, on ? 'boost on' : 'boost off');
    if (on) {
      this.armBoostTimer();
    } else {
      this.clearBoostTimer();
    }
  }

  private async setMode(mode: VentMode, on: boolean): Promise<void> {
    if (on) {
      await this.send('mode', mode, `mode ${mode}`);
    } else if (this.state?.mode === mode) {
      await this.send('mode', 'heatExchange', 'mode heatExchange');
    }
  }

  private refuseOff(): void {
    // Home sends Active 0 and RotationSpeed 0 together; one line is enough.
    if (Date.now() - this.lastRefusal > 2_000) {
      this.log.info(`${this.config.name}: Off is not allowed (allowOff is false in the plugin settings); the ERV keeps running`);
    }
    this.lastRefusal = Date.now();
    setTimeout(() => this.publish(), 300);
  }

  private async send(fn: string, value: unknown, what: string): Promise<void> {
    this.log.info(`${this.config.name}: ${what}`);
    try {
      await this.control.command(fn, value);
    } catch (err) {
      this.log.warn(`${this.config.name}: ${what} failed: ${(err as Error).message}`);
      throw this.noResponse();
    }
  }

  private armBoostTimer(): void {
    this.clearBoostTimer();
    if (this.config.boostMinutes === 0) {
      return;
    }
    this.boostTimer = setTimeout(() => {
      this.boostTimer = undefined;
      this.log.info(`${this.config.name}: boost ran for ${this.config.boostMinutes} min; ending it`);
      this.control.command('boost', { mode: 'off' }).catch((err: Error) =>
        this.log.warn(`${this.config.name}: ending boost failed: ${err.message}`));
    }, this.config.boostMinutes * 60_000);
  }

  private clearBoostTimer(): void {
    clearTimeout(this.boostTimer);
    this.boostTimer = undefined;
  }

  // ---- service plumbing --------------------------------------------------------

  private service(accessory: PlatformAccessory, type: WithUUID<typeof Service>, subtype: string, name: string): Service {
    const { Characteristic: C } = this.api.hap;
    const svc = accessory.getServiceById(type, subtype) ?? accessory.addService(type, name, subtype);
    // Declared first so hap-nodejs does not warn; ConfiguredName is the name Home shows.
    svc.addOptionalCharacteristic(C.ConfiguredName);
    svc.setCharacteristic(C.ConfiguredName, name);
    svc.setCharacteristic(C.Name, name);
    return svc;
  }

  private bindReading(temp: Service, humidity: Service, reading: () => ErvState['indoor'] | undefined): void {
    const { Characteristic: C } = this.api.hap;
    const known = (v: number | undefined): number => {
      if (v === undefined) {
        throw this.noResponse(); // no valid reading since startup
      }
      return v;
    };
    temp.getCharacteristic(C.CurrentTemperature)
      .setProps({ minValue: -40, maxValue: 60 })
      .onGet(() => this.read(() => known(reading()?.temperature)));
    humidity.getCharacteristic(C.CurrentRelativeHumidity)
      .onGet(() => this.read(() => known(reading()?.humidity)));
  }
}

function setInfo(api: API, accessory: PlatformAccessory, model: string, serial: string, firmware: string): void {
  const { Service: S, Characteristic: C } = api.hap;
  const info = accessory.getService(S.AccessoryInformation) ?? accessory.addService(S.AccessoryInformation);
  info.setCharacteristic(C.Manufacturer, 'Panasonic')
    .setCharacteristic(C.Model, model)
    .setCharacteristic(C.SerialNumber, serial);
  if (/^\d+\.\d+\.\d+$/.test(firmware)) {
    info.setCharacteristic(C.FirmwareRevision, firmware);
  }
}
