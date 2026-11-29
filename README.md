# homebridge-swidget-erv

Apple Home control for Panasonic energy recovery ventilators (BalancedHome, Intelli-Balance)
fitted with the Swidget Wi-Fi Control Module (WP100PBA). It talks to the module over your
local network; no Swidget account or cloud is involved.

Tested on a BalancedHome 160 Elite Plus (FV-16VEC1S), module firmware 1.6.125.

## What you get in Home

| Tile | Does |
|---|---|
| **ERV** (fan) | The slider has two stops: 50% is Low, 100% is High. Indoor temperature and humidity from the ERV's own sensors, and a filter reminder, are in its details |
| **ERV Boost** (switch) | Runs the boost airflow, then returns to the selected speed after 20 minutes (adjustable) |
| **ERV Outdoor** (optional) | Outdoor temperature and humidity, as its own accessory so it never counts as a room's climate |
| **Supply Only, Exhaust Only, Recirculate** (optional) | Ventilation mode switches; with all off the ERV exchanges heat |

By default Home cannot turn the ERV off: a tight house needs its ventilation, and a scene or
a stray tap should not stop it. Turn on **Allow turning the ERV off from Home** if you want that.

A wired boost switch (for example in a bathroom) boosts the ERV without lighting the Boost
tile, and while it is on the ERV ignores speed changes.

## 1. Put the module in local mode

The module ships set up for the Swidget app. Local control needs it provisioned again, with
an access key of your choice. This replaces the app setup; the Swidget app is not expected
to keep working.

1. Factory reset the module: hold its Reset button until the LED turns red, then release.
2. Join a laptop to the module's Wi-Fi hotspot, `Swidget-` followed by 12 characters. Turn
   off any VPN.
3. Run the setup command and answer its questions (home Wi-Fi name and password, and the
   access key to set). Passwords are not shown as you type.

   ```
   npx -p homebridge-swidget-erv swidget-erv-provision
   ```

4. Rejoin your home Wi-Fi and **power-cycle the module**. Its local API starts only after a
   restart.

Keep the access key somewhere safe; the plugin needs it, and so does the module's own web
page at `https://<module address>/dashboard`.

## 2. Configure the plugin

Install it from the Homebridge UI, open its settings, add your ERV and enter the access key.
The address is optional: without it the plugin finds the module on the network, and it
follows the module if its address changes.

```json
{
  "platform": "SwidgetPanasonicERV",
  "devices": [
    { "name": "ERV", "accessKey": "your access key" }
  ]
}
```

| Option | Default | |
|---|---|---|
| `name` | `ERV` | Tile name |
| `accessKey` | | Required |
| `host` | | IP address; leave out to discover |
| `allowOff` | `false` | Let Home, Siri and scenes stop the ERV |
| `boostMinutes` | `20` | Boost length from Home; `0` keeps it on until turned off |
| `modeSwitches` | `false` | Show the ventilation mode switches |
| `outdoorSensor` | `false` | Show the outdoor accessory |

Running it as a child bridge is recommended.

## Security

The module uses a certificate that cannot be verified in the usual way. The plugin remembers
the certificate it sees on the first connection and refuses to send the access key to a
module presenting a different one. If you replace the module, delete
`homebridge-swidget-erv.json` from the Homebridge storage folder.

## Troubleshooting

- **No Response**: the module is unreachable. Check that it is powered and on your Wi-Fi.
- **"presented a different certificate"**: see Security.
- **"no ERV answered on the network"**: discovery uses SSDP multicast. If your network
  blocks it, set `host`.

The module's local API is documented in [docs/protocol.md](docs/protocol.md).
