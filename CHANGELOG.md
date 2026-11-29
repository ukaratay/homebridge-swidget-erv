# Changelog

## 0.1.2

First public release. Tested on a Panasonic BalancedHome 160 Elite Plus (FV-16VEC1S)
with a Swidget WP100PBA module on firmware 1.6.125.

- **ERV** fan tile: Low and High as slider stops; indoor temperature, humidity and a
  filter reminder in its details. Home cannot turn the ERV off unless `allowOff` is set.
- **ERV Boost** switch, ended after `boostMinutes` (default 20). A wired boost switch does
  not light it.
- Optional ventilation mode switches and an outdoor temperature and humidity accessory.
- Talks to the module over its local WebSocket; no Swidget account or cloud. The module's
  certificate is pinned on first use, before the access key is sent.
- Finds the module by SSDP when no address is set, and follows it if its address changes.
- `swidget-erv-provision` command to put a module in local-control mode.
