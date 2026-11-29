# Swidget local API (WP100PBA on a Panasonic ERV)

What the Swidget Wi-Fi Control Module (WP100PBA) serves on the local network once it is
provisioned for local control. Discovered on 2026-11-28 against one module:

| | |
|---|---|
| Module `model` | `FAN_PICO_S3` |
| Firmware `version` | `1.6.125` |
| Insert `type` | `control` |
| Host `type` | `pesna_IB160` (Panasonic BalancedHome 160 Elite Plus, FV-16VEC1S), `maxCFM` 160 |

Swidget publishes no specification for this API. Sources, in order of trust:

1. **Observed**: requests sent to the module above. Reads, plus the `speed` and `boost`
   commands on 2026-11-29; no other command was sent and no setting was written.
2. **Dashboard**: the module's own web app (`GET /dashboard`, a gzip-compressed Svelte
   bundle). It is generic Swidget UI: it has no ERV controls.
3. **Clients**: [`swidget/python-swidget`](https://github.com/swidget/python-swidget)
   (Swidget's SDK) and [`mox1/haswidget2`](https://github.com/mox1/haswidget2) (a Home
   Assistant fork tested on an Intelli-Balance FV-15ESC1, host type `pesna_IB150`).

Each row below says which source it rests on. **Nothing marked Clients has been tried on
this module.**

## Transport and authentication

- **HTTPS on 443.** Port 80 answers every API path with
  `403 {"error":"Invalid Security Mode. TLS connection required."}`. Swidget's provisioning
  page offers an "Enable HTTP (unencrypted) Access" option; this module was provisioned
  without it. *Observed.*
- **Certificate.** Self-signed leaf, subject `C=CA, CN=<mac>` (12 hex digits, no colons),
  issuer `C=CA, O=Swidget Corp., CN=Swidget Device Signing Cert - G1`, RSA 1024-bit, valid
  2026-03-06 to 3025-07-07, TLS 1.2. The issuer is not sent, so the chain cannot be
  verified. The certificate predates a factory reset done the same day, so a reset does
  not replace it. *Observed.*
- **Key header.** `x-secret-key: <access key>` (the dashboard calls this key type
  `device`). The dashboard also maps `user` → `x-user-key` and `site` → `x-site-key`,
  matching `access.user_key` and `access.site_key` in the device config; their use is
  unknown. *Observed (device key), Dashboard (others).*
- **Errors.** *Observed.*

  | Response | When |
  |---|---|
  | `401 {"error":"Missing Required Authorization Tokan"}` | No key header, or `Authorization: Bearer` |
  | `403 {"error":"Security Key not set."}` | Any key, before the module was provisioned with one |
  | `403 {"error":"Incorrect Authorization Token"}` | A wrong key, after provisioning |
  | `404` body `Nothing matches the given URI` | Unknown path, or a feature this module lacks |

## Discovery

- **SSDP.** An `M-SEARCH` for `ST: urn:swidget:pico:1` gets a unicast reply. *Observed:*

  ```
  SERVER: Swidget/1.0 pesna_IB160+control/"<name>"
  USN: uuid:<uuid ending in the 12-digit mac>
  ST: urn:swidget:pico:1
  LOCATION: https://<ip>:443
  CACHE-CONTROL: max-age=1200
  ```

  `SERVER` carries `<host type>+<insert type>/"<friendly name>"`.
- **DHCP.** Hostname `Swidget-<mac>`; this module's MAC prefix is `24:58:7C`
  (haswidget2 also matches `24:A1:60`). *Observed / Clients.*
- **No mDNS** announcement, and no TCP port other than 80 and 443 is open (ports 1-1024
  plus common IoT ports scanned). *Observed.*

## Provisioning (setup mode)

After a factory reset (hold Reset until the LED is red) the module opens a Wi-Fi hotspot
`Swidget-<mac>` and serves `https://10.123.45.1`. *Observed (hotspot and address).*

| Request | Body / reply | Source |
|---|---|---|
| `POST /network` | `{"name","ssid","password","secretKey"}`; reply echoes `secretKey` (an empty key makes the module generate one) | Clients; Observed accepted |
| `GET /network` with `x-secret-key` | `{"status","ip","mac"}`; `status` is `NotInitiated`, `AttemptingConnect`, `Success`, `AuthFail`, `SSIDNotFound`, `NoIpReceived` or `FailedToConnect` | Clients; Observed `Success` |
| `GET /setup_complete` with `x-secret-key` | Leaves setup mode now instead of after 60 s | Clients; Observed accepted |

**Observed:** after `Success` the module joined the home Wi-Fi but served only 404s on
both ports until it was power-cycled. After the power cycle the API below was up.

## REST endpoints

All take the key header. ⚠ marks requests that change the device; none of those were sent.

| Method and path | Purpose | Source |
|---|---|---|
| `GET /api/v1/summary` | Identity and capabilities (see below) | Observed |
| `GET /api/v1/state` | Live state | Observed |
| `GET /api/v1/details` | `summary`, `state`, `config`, `diagnostics` (memory, uptime, clock, file usage) and `auto` in one reply | Observed |
| `GET /api/v1/name` | `{"name": "<friendly name>"}` | Observed |
| `GET /api/v1/device_config` | Stored settings (see below). Contains `access.site_key` and `access.user_key`: never log it unmasked | Observed |
| `GET /api/v1/automations` | On-device `{"schedules":[],"rules":[]}` | Observed (empty) |
| `GET /api/v1/update` | Firmware updates offered: `{"updates":[]}`; took 3 s, so it likely asks Swidget's server | Observed |
| `GET /api/v1/files` | Internal file list with sizes | Observed |
| `GET /api/v1/mesh`, `GET /api/v1/mesh/balancing` | Bluetooth mesh status; 404 on this module (no mesh set up) | Observed |
| ⚠ `POST /api/v1/command` | Control, body as in [Commands](#commands). `200` in 130 to 600 ms; the reply holds only the function written, e.g. `{"host":{"components":{"0":{"boost":{"mode":"on"}}}}}` | Observed |
| ⚠ `POST /api/v1/device_config` | Merge settings, e.g. `{"led":{"brightness":50}}` | Dashboard, Clients |
| ⚠ `POST /api/v1/files` `{"file":"<path>"}` | Download one internal file | Dashboard |
| ⚠ `POST /api/v1/reset` | Restart | Dashboard |
| ⚠ `DELETE /api/v1/reset` | **Factory reset** | Dashboard |
| ⚠ `POST /api/v1/update`, `POST /api/v1/update/version`, `POST /api/v1/nvs` | Firmware and storage upload | Dashboard |
| ⚠ `POST`/`DELETE /api/v1/mesh/provision`, `/api/v1/mesh/groups`, `POST /api/v1/mesh/groups/config`, `POST /api/v1/mesh/balancing` | Bluetooth mesh setup and balancing messages | Dashboard |
| `GET /api/v1/picture` | Camera inserts only | Dashboard |

## WebSocket (streaming)

`wss://<ip>/api/v1/sock?x-secret-key=<key>`. The key is in the URL, so the URL must never
be logged. *Observed.*

A wrong key is not refused at the upgrade: the module answers `101 Switching Protocols`,
then writes a plain `HTTP/1.1 403` response with `{"error":"Incorrect Authorization Token"}`
into the stream. A WebSocket client reports that as a corrupt frame (the `H` of `HTTP` sets
the RSV1 bit). *Observed.*

**Server push.** Unprompted messages with `"request_id":"DYNAMIC_UPDATE"` carry the full
state (`insert`, `host`, `connection`, same shape as `GET /api/v1/state`). With nothing
changing they arrived every 10 s; while the measured airflow wobbled by 1 CFM they arrived
2 to 6 s apart. So the module pushes on change, with a 10 s heartbeat. A `boost` command
was pushed back 0.3 to 6 s after it was sent. *Observed.* Whether a change made at the
ERV's panel is pushed at once is untested.

**Requests** are `{"type": <type>, "request_id": <any string>, "payload": <object>}`. The
reply echoes `request_id`. *Observed for the first four.*

| `type` | Reply | Source |
|---|---|---|
| `summary` | Same body as `GET /api/v1/summary` | Observed |
| `state` | Same body as `GET /api/v1/state` | Observed |
| `get_device_config` | Same body as `GET /api/v1/device_config` | Observed |
| `name` | Only `request_id`: not supported over the socket | Observed |
| ⚠ `command` | `payload` as in [Commands](#commands); reply within 0.2 s with `request_id` as sent and, like the REST reply, only the function written | Observed |
| ⚠ `config` / `update_device_config` | Merge settings | Clients, Dashboard |
| ⚠ `ota_begin` `{"file_size"}`, binary 4 KB chunks, `ota_finish` | Firmware upload; progress as `request_id: "OTA_PROGRESS"` | Dashboard |

## Summary

```json
{
  "model": "FAN_PICO_S3", "mac": "<mac>", "version": "1.6.125",
  "firmware": { "tag": "<git sha>" },
  "insert": { "type": "control", "components": [] },
  "host": {
    "id": "<id>", "type": "pesna_IB160", "error": 0,
    "components": [ { "id": "0", "maxCFM": 160, "code": "7040",
      "functions": ["power","toggle","dutyCycle","exhaust","supply","mode","boost",
                    "error","raw","outdoors","indoors","balancing"] } ]
  }
}
```

An ERV has one host component, `"0"`. `raw` is listed but never appears in the state.

## State (ERV)

Under `host.components."0"`. *Observed unless noted.*

| Field | Values seen | Meaning |
|---|---|---|
| `toggle.state` | `on` | Running or off/standby |
| `speed` | `low` | Selected speed, `low` or `high` (Clients) |
| `boost.mode` | `off` | A boost someone asked for |
| `status` | `normal`, `boost` | What the unit is doing now; `defrost` during frost prevention (Clients). Reads `boost` with `boost.mode: off` while a wired bathroom boost switch (the ERV's dry-contact input) is active. `boost.mode` reflects only a boost asked for over the API |
| `mode` | `heatExchange` | Also `supply`, `exhaust`, `recirculation` (Clients). Recirculation is ignored on duct layouts dC4 and dC5 (Clients) |
| `supply.cfm`, `exhaust.cfm` | 50 to 160 | Measured airflow; wobbles by 1 CFM |
| `supply.allowed`, `exhaust.allowed` | `[0,160]` | Airflow range |
| `supply.default` | `0` | Unknown |
| `indoors`, `outdoors` | `temperature` °C (integer), `humidity` % | Unit sensors. `254` means no reading; outdoors reads 53 °C during defrost (Clients) |
| `filter.needsCleaning`, `filter.needsReplacement` | `false` | Filter reminders |
| `power.current`, `.avg`, `.avgOn` | 25 to 180 W | Electrical power |
| `dutyCycle.minutes` | `0` | Unknown; likely intermittent-runtime minutes |
| `error` | `{}` | Fault codes when present |
| `balancing.state`, `.offset` | `off`, `0` | Mesh balancing |

Outside the component: `connection` (`rssi`, `ip`, `type: wifi`, `mac`) and
`insert.errors.self_diag` (`0` = healthy).

Behaviour reported by haswidget2 on firmware 1.6.125 (Clients, untested here): the ERV
reports off for 15 to 45 s at each defrost start and end; when boost ends the ERV drops to
Low; a boost timer is accepted but boost continues after it ends.

## Commands

Body for `POST /api/v1/command`, or the `payload` of a `command` socket message:

```json
{ "host": { "components": { "0": { "<function>": <value> } } } }
```

ERV values from haswidget2, tested on 2026-11-29 with this unit's stored rates (Low 50,
High 100, Boost 160 CFM):

| Function | Value | Effect | Tested |
|---|---|---|---|
| `toggle` | `{"state":"on"}` / `{"state":"off"}` | Run or stop | No |
| `speed` | `"low"` / `"high"` | Select speed | Works. `speed` changes at once; airflow reaches High in about 30 s and drops back to Low in about 11 s. While a dry-contact boost is active the command returns `200` but `speed` stays unchanged |
| `boost` | `{"mode":"on"}` / `{"mode":"off"}` | Start or end boost | Works. `status` turns `boost` about 6 s after `on` and airflow reaches 160 CFM after about 18 s; `off` returns to `normal` and to the selected speed in about 16 s. `off` does not end a dry-contact boost |
| `mode` | `"heatExchange"`, `"supply"`, `"exhaust"`, `"recirculation"` | Ventilation mode | No |
| `filter` | `{"clean":true}` | Reset the filter reminder | No |

The reported `cfm` lags the fan: power rises first, and `cfm` jumps to the new value
when the ramp ends. While the fan ramps, pushes arrive about once a second.

## Device config (ERV)

Merged with `POST /api/v1/device_config` (or socket `config`). Values are this unit's.
Names and meanings are from haswidget2 where marked *C*; the rest are unknown.

| Key under `host.components."0"` | Value | Meaning |
|---|---|---|
| `lowSa`, `lowEa` | 50, 50 | Low supply / exhaust CFM (*C*) |
| `highSa`, `highEa` | 100, 100 | High supply / exhaust CFM (*C*) |
| `boostSa`, `boostEa` | 160, 160 | Boost supply / exhaust CFM (*C*) |
| `humidityControl` | 1 | Humidity control on (*C*) |
| `humidityControlSetting` | 60 | Humidity control target, % (*C*, range 30 to 80) |
| `highHumidityThreshold` | 50 | Supply limit at high humidity threshold (*C*) |
| `supplyLimitHighHum`, `supplyLimitLowTemp` | 0, 0 | Supply limits (*C*; effect unconfirmed there) |
| `lowTempThreshold` | 15 | Low-temperature threshold, °C (*C*, range -10 to 20) |
| `outsideHumidityCSensing` | 1 | Outside humidity sensing (*C*; effect unconfirmed) |
| `autoRuntime` | 1 | ASHRAE automatic runtime, "Aut" on the panel (*C*) |
| `runtime` | 60 | Intermittent runtime, minutes (*C*, range 1 to 60) |
| `intermittentMode` | 0 | Intermittent mode (*C*; effect unconfirmed) |
| `balancing`, `offset` | 1, 0 | Mesh balancing flag and offset (*C*) |
| `defaultTimer` | 0 | Unknown; likely the default boost timer |
| `toggle.lock` | `unlocked` | Unknown; likely locks the on/off control |
| `model` | 6 | Unknown |
| `log_rate` | 300000 | Logging interval, ms |

Module-wide keys: `led` (`brightness`, `lightSuppress`, `lightInverse`), `l_ctrl.name`
(friendly name), `mqtt.cloud_connection` (`false` in local mode), `updater.autoUpdate`,
`op` (`logging`, `button_factory_reset`, `powerSave`), `reporter.stateUpdates`,
`device` (`proactiveReporting`, `uploadBatchTime`), `tz.posix`, `loc` (`lat`, `lng`),
`configServer.debugEnabled`, and `access` (the user and site keys).

## Not yet known

- `toggle`, `mode` and `filter` commands are untested.
- Whether the panel or a command can end a dry-contact boost (`boost: off` does not).
- Whether an API boost ends by itself (haswidget2 reports its timer does not).
- How many WebSocket clients the module accepts at once, and whether it rate-limits.
- What `x-user-key` and `x-site-key` grant.
