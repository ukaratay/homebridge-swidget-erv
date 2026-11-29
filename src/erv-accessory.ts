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

// The module reports a written value 0.3 to 6 s later (measured), and pushes sent in
// between still carry the old one. Until it confirms, Home keeps the value it wrote.
export const WRITE_HOLD_MS = 10_000;

// Slider stops: Low and High. Home snaps the slider to them.
const LOW_PCT = 50;
const HIGH_PCT = 100;

const MODE_SWITCHES: { mode: VentMode; label: string }[] = [
  { mode: 'supply', label: 'Supply Only' },
  { mode: 'exhaust', label: 'Exhaust Only' },
  { mode: 'recirculation', label: 'Recirculate' },
];

type Held = { toggle: boolean; speed: Speed; boost: boolean; mode: VentMode };

export class ErvAccessory {
  private state?: ErvState;
  private reachable = false;
  private saidUnreachable = false;
  private offSince?: number;
  private offTimer?: NodeJS.Timeout;
  private readonly holds = new Map<keyof Held, { value: unknown; until: number }>();
  private holdTimer?: NodeJS.Timeout;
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
    private readonly accessory: PlatformAccessory,
    private readonly outdoor: PlatformAccessory | undefined,
    private readonly control: ErvControl,
    summary: Summary,
  ) {
    const { Service: S, Characteristic: C } = api.hap;
    const name = config.name;

    this.updateInfo(summary);

    this.fan = accessory.getService(S.Fanv2) ?? accessory.addService(S.Fanv2, name);
    // Name only: ConfiguredName is not a Fanv2 characteristic, and hap-nodejs warns on it.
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
      .onGet(() => this.read(() => this.shownBoost()))
      .onSet((v) => this.setBoost(v === true));

    this.filter = accessory.getService(S.FilterMaintenance) ?? accessory.addService(S.FilterMaintenance, `${name} Filter`);
    this.filter.getCharacteristic(C.FilterChangeIndication)
      .onGet(() => this.read(() => this.filterIndication()));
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
        .onGet(() => this.read(() => this.shownMode() === mode))
        .onSet((v) => this.setMode(mode, v === true));
      this.modeServices.set(mode, svc);
    }

    if (outdoor) {
      this.outdoorTemp = this.service(outdoor, S.TemperatureSensor, 'outdoor', `${name} Outdoor Temperature`);
      this.outdoorHumidity = this.service(outdoor, S.HumiditySensor, 'outdoor', `${name} Outdoor Humidity`);
      this.bindReading(this.outdoorTemp, this.outdoorHumidity, () => this.state?.outdoor);
    }

    // Until the module answers, Home shows No Response rather than cached values.
    this.publish();
  }

  /** Called with every state the module reports. A state also proves it is reachable. */
  update(state: ErvState): void {
    const previous = this.state;
    this.state = state;

    if (state.on) {
      this.offSince = undefined;
      clearTimeout(this.offTimer);
    } else if (this.offSince === undefined) {
      // An off we asked for, or the first state after startup, is real at once.
      // Any other off may be a defrost blip and shows only once it has lasted.
      const real = !previous || this.holds.get('toggle')?.value === false;
      this.offSince = real ? Date.now() - OFF_GRACE_MS : Date.now();
      if (!real) {
        clearTimeout(this.offTimer);
        this.offTimer = setTimeout(() => this.publish(), OFF_GRACE_MS);
      }
    }

    if (!state.boostRequested) {
      this.clearBoostTimer();
    } else if (!this.boostTimer) {
      // Started from Home, from another app, or before a restart: the same limit.
      this.armBoostTimer();
    }

    if (previous && previous.status !== state.status) {
      this.log.debug(`${this.config.name}: status ${previous.status} -> ${state.status}`);
    }
    this.reachable = true;
    if (this.saidUnreachable) {
      this.saidUnreachable = false;
      this.log.info(`${this.config.name}: reachable again`);
    }
    this.publish();
  }

  /** Called when the module has been out of reach for a while. */
  setUnreachable(): void {
    if (!this.saidUnreachable) {
      this.saidUnreachable = true;
      this.log.info(`${this.config.name}: not reachable; Home shows No Response`);
    }
    if (this.reachable) {
      this.reachable = false;
      this.publish();
    }
  }

  updateInfo(summary: Summary): void {
    setInfo(this.api, this.accessory, summary.hostType, summary.mac, summary.version);
    if (this.outdoor) {
      setInfo(this.api, this.outdoor, summary.hostType, `${summary.mac}-outdoor`, summary.version);
    }
  }

  stop(): void {
    clearTimeout(this.offTimer);
    clearTimeout(this.holdTimer);
    this.clearBoostTimer();
  }

  // ---- what Home sees ----------------------------------------------------------

  private shownOn(): boolean {
    const s = this.state;
    if (!s) {
      return true;
    }
    const held = this.held('toggle', s.on);
    if (held !== s.on) {
      return held;
    }
    if (s.on) {
      return true;
    }
    // Off, but shown as on until it has lasted.
    const lasted = this.offSince !== undefined && Date.now() - this.offSince >= OFF_GRACE_MS;
    return !lasted;
  }

  private shownSpeed(): number {
    return this.held('speed', this.state?.speed ?? 'low') === 'high' ? HIGH_PCT : LOW_PCT;
  }

  private shownBoost(): boolean {
    return this.held('boost', this.state?.boostRequested ?? false);
  }

  private shownMode(): VentMode {
    return this.held('mode', this.state?.mode ?? 'heatExchange');
  }

  private filterIndication(): number {
    const { FilterChangeIndication } = this.api.hap.Characteristic;
    return this.state?.filterDue ? FilterChangeIndication.CHANGE_FILTER : FilterChangeIndication.FILTER_OK;
  }

  /** The value Home wrote, until the module reports it or the hold runs out. */
  private held<K extends keyof Held>(fn: K, reported: Held[K]): Held[K] {
    const h = this.holds.get(fn);
    if (!h) {
      return reported;
    }
    if (h.value === reported || Date.now() >= h.until) {
      this.holds.delete(fn);
      return reported;
    }
    return h.value as Held[K];
  }

  private publish(): void {
    const { Characteristic: C } = this.api.hap;
    if (!this.reachable || !this.state) {
      const err = this.noResponse();
      for (const [svc, ch] of this.allCharacteristics()) {
        svc.updateCharacteristic(ch, err);
      }
      return;
    }
    const s = this.state;
    this.fan.updateCharacteristic(C.Active, this.shownOn() ? C.Active.ACTIVE : C.Active.INACTIVE);
    this.fan.updateCharacteristic(C.RotationSpeed, this.shownSpeed());
    this.boost.updateCharacteristic(C.On, this.shownBoost());
    this.filter.updateCharacteristic(C.FilterChangeIndication, this.filterIndication());
    const mode = this.shownMode();
    for (const [m, svc] of this.modeServices) {
      svc.updateCharacteristic(C.On, mode === m);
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
      // Not while a short off is still in its grace period: that off is not shown.
      if (this.state && !this.shownOn()) {
        await this.send('toggle', { state: 'on' }, 'on', 'toggle', true);
      }
      return;
    }
    if (!this.config.allowOff) {
      this.refuseOff();
      return;
    }
    await this.send('toggle', { state: 'off' }, 'off', 'toggle', false);
  }

  private async setSpeed(pct: number): Promise<void> {
    if (pct <= 0) {
      // Home sends RotationSpeed 0 and Active 0 together at the bottom of the slider.
      await this.setActive(false);
      return;
    }
    const speed: Speed = pct > LOW_PCT ? 'high' : 'low';
    if (this.held('speed', this.state?.speed ?? 'low') === speed) {
      return;
    }
    if (this.state?.status === 'boost' && !this.state.boostRequested) {
      this.log.info(`${this.config.name}: a wired boost switch is on; the ERV ignores speed changes until it ends`);
    }
    await this.send('speed', speed, `speed ${speed}`, 'speed', speed);
  }

  private async setBoost(on: boolean): Promise<void> {
    // The timer follows the reported state in update().
    await this.send('boost', { mode: on ? 'on' : 'off' }, on ? 'boost on' : 'boost off', 'boost', on);
  }

  private async setMode(mode: VentMode, on: boolean): Promise<void> {
    if (on) {
      await this.send('mode', mode, `mode ${mode}`, 'mode', mode);
    } else if (this.shownMode() === mode) {
      await this.send('mode', 'heatExchange', 'mode heatExchange', 'mode', 'heatExchange');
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

  private async send<K extends keyof Held>(fn: string, value: unknown, what: string, hold?: K, shown?: Held[K]): Promise<void> {
    this.log.info(`${this.config.name}: ${what}`);
    if (hold) {
      this.holds.set(hold, { value: shown, until: Date.now() + WRITE_HOLD_MS });
      // If the module never confirms, show what it reports once the hold runs out.
      clearTimeout(this.holdTimer);
      this.holdTimer = setTimeout(() => this.publish(), WRITE_HOLD_MS);
    }
    try {
      await this.control.command(fn, value);
    } catch (err) {
      if (hold) {
        this.holds.delete(hold);
      }
      this.log.warn(`${this.config.name}: ${what} failed: ${(err as Error).message}`);
      setTimeout(() => this.publish(), 0);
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
    const existing = accessory.getServiceById(type, subtype);
    if (existing) {
      return existing; // keep any name given in Home
    }
    const { Characteristic: C } = this.api.hap;
    const svc = accessory.addService(type, name, subtype);
    // Declared first so hap-nodejs does not warn; ConfiguredName is the name Home shows.
    svc.addOptionalCharacteristic(C.ConfiguredName);
    svc.setCharacteristic(C.ConfiguredName, name);
    return svc;
  }

  private bindReading(temp: Service, humidity: Service, reading: () => ErvState['indoor'] | undefined): void {
    const { Characteristic: C } = this.api.hap;
    const tempChar = temp.getCharacteristic(C.CurrentTemperature).setProps({ minValue: -40, maxValue: 60 });
    const humidityChar = humidity.getCharacteristic(C.CurrentRelativeHumidity);
    // With no valid reading since startup, serve the cached one: a failed read would
    // mark the whole ERV tile No Response.
    tempChar.onGet(() => this.read(() => reading()?.temperature ?? (tempChar.value as number)));
    humidityChar.onGet(() => this.read(() => reading()?.humidity ?? (humidityChar.value as number)));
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
