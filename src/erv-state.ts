// Turns the module's raw state (docs/protocol.md, "State (ERV)") into the values the
// accessory shows. Pure functions: no HomeKit, no network.

export type Speed = 'low' | 'high';
export type VentMode = 'heatExchange' | 'supply' | 'exhaust' | 'recirculation';
export const VENT_MODES: readonly VentMode[] = ['heatExchange', 'supply', 'exhaust', 'recirculation'];

export interface Reading {
  /** °C, undefined until the first valid reading. */
  temperature?: number;
  /** %, undefined until the first valid reading. */
  humidity?: number;
}

export interface ErvState {
  on: boolean;
  speed: Speed;
  /** A boost asked for over the API (`boost.mode`). A wired boost switch does not set it. */
  boostRequested: boolean;
  /** `status` as reported: normal, boost, defrost, ... */
  status: string;
  mode: VentMode;
  indoor: Reading;
  outdoor: Reading;
  filterDue: boolean;
}

// The ERV reports 254 when it cannot measure, e.g. with no airflow.
const NO_READING = 254;

type Raw = Record<string, unknown>;

function obj(v: unknown): Raw {
  return v !== null && typeof v === 'object' ? (v as Raw) : {};
}

function reading(raw: unknown, previous: Reading, keepTemperature: boolean): Reading {
  const r = obj(raw);
  const valid = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v !== NO_READING;
  return {
    temperature: !keepTemperature && valid(r.temperature) ? r.temperature : previous.temperature,
    humidity: valid(r.humidity) ? r.humidity : previous.humidity,
  };
}

/**
 * Parses `host.components."0"` out of a state message. Returns null when the message
 * carries no ERV state (a summary, a command reply).
 *
 * Readings the ERV cannot take keep the previous value. During defrost the outdoor
 * sensor reads 53 °C (haswidget2, firmware 1.6.125), so the outdoor temperature is
 * held for as long as `status` is `defrost`.
 */
export function parseState(message: unknown, previous?: ErvState): ErvState | null {
  const c = obj(obj(obj(obj(message).host).components)['0']);
  if (!('toggle' in c) || !('status' in c)) {
    return null;
  }
  const status = typeof c.status === 'string' ? c.status : 'normal';
  const mode = VENT_MODES.includes(c.mode as VentMode) ? (c.mode as VentMode) : previous?.mode ?? 'heatExchange';
  const filter = obj(c.filter);
  return {
    on: obj(c.toggle).state === 'on',
    speed: c.speed === 'high' ? 'high' : 'low',
    boostRequested: obj(c.boost).mode === 'on',
    status,
    mode,
    indoor: reading(c.indoors, previous?.indoor ?? {}, false),
    outdoor: reading(c.outdoors, previous?.outdoor ?? {}, status === 'defrost'),
    filterDue: filter.needsCleaning === true || filter.needsReplacement === true,
  };
}

export interface Summary {
  mac: string;
  version: string;
  hostType: string;
}

export function parseSummary(message: unknown): Summary | null {
  const m = obj(message);
  const hostType = obj(m.host).type;
  if (typeof m.mac !== 'string' || typeof hostType !== 'string') {
    return null;
  }
  return { mac: m.mac.toLowerCase(), version: typeof m.version === 'string' ? m.version : '', hostType };
}

/** Panasonic ERVs on the WP100PBA report a host type starting with `pesna_IB` (IB150, IB160). */
export function isErv(hostType: string): boolean {
  return hostType.startsWith('pesna_IB');
}
