export const PLUGIN_NAME = 'homebridge-swidget-erv';
// Must differ from homebridge-swidget-fans, whose platform is called 'SwidgetERV'.
export const PLATFORM_NAME = 'SwidgetPanasonicERV';

export interface DeviceConfig {
  name: string;
  accessKey: string;
  /** IP address. Optional: without it the module is found by SSDP. */
  host?: string;
  /** Let Home, Siri and scenes stop the ERV. Off by default: an airtight house needs ventilation. */
  allowOff: boolean;
  /** How long a Boost started from Home lasts. 0 keeps it on until it is turned off. */
  boostMinutes: number;
  /** Supply only / Exhaust only / Recirculate switches. */
  modeSwitches: boolean;
  /** A separate accessory with the outdoor temperature and humidity. */
  outdoorSensor: boolean;
}

const BOOST_MINUTES_MAX = 240;

/**
 * Reads the platform block into device configs, or returns why it cannot.
 * Never throws: Homebridge constructs platforms with no try/catch, so a throw here
 * would take down every other plugin in the install.
 */
export function parseConfig(raw: unknown): DeviceConfig[] | string {
  const devices = (raw as { devices?: unknown } | undefined)?.devices;
  if (!Array.isArray(devices) || devices.length === 0) {
    return 'no devices are configured';
  }
  const out: DeviceConfig[] = [];
  for (const [i, d] of devices.entries()) {
    const entry = (d ?? {}) as Record<string, unknown>;
    const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : 'ERV';
    if (typeof entry.accessKey !== 'string' || !entry.accessKey) {
      return `device ${i + 1} ("${name}") has no accessKey`;
    }
    const minutes = entry.boostMinutes === undefined ? 20 : entry.boostMinutes;
    if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 0 || minutes > BOOST_MINUTES_MAX) {
      return `device ${i + 1} ("${name}") has boostMinutes outside 0 to ${BOOST_MINUTES_MAX}`;
    }
    out.push({
      name,
      accessKey: entry.accessKey,
      host: typeof entry.host === 'string' && entry.host.trim() ? entry.host.trim() : undefined,
      allowOff: entry.allowOff === true,
      boostMinutes: minutes,
      modeSwitches: entry.modeSwitches === true,
      outdoorSensor: entry.outdoorSensor === true,
    });
  }
  // The access key identifies an ERV across restarts (its certificate pin, its cached
  // accessory), so two ERVs cannot share one.
  if (new Set(out.map((d) => d.accessKey)).size < out.length) {
    return 'two devices have the same accessKey; give each module its own';
  }
  if (out.filter((d) => !d.host).length > 1) {
    return 'only one device may leave out host; give each of the others its IP address';
  }
  return out;
}
