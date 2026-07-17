# homebridge-shelly-gate-control

A [Homebridge](https://homebridge.io) v2 platform plugin that turns a
**Shelly Plus 1** (Gen2, RPC API) into a proper HomeKit `GarageDoorOpener` -
built for gates/doors that are triggered by a momentary relay pulse and
report their real open/closed state via a wired reed/magnetic contact
sensor on the Shelly's input.

Written because the existing community plugins for this use case either
don't support multiple gates on Homebridge v2 (`configured multiple times`
errors) or blindly trigger the relay on auto-close without checking the
actual door state first (causing a closed door to re-open). This plugin
always checks the live sensor state before sending any command.

Author: [gmihalca](https://github.com/gmihalca)
License: MIT

## Features

- **Real sensor-based state** - every open/close command is checked against
  the live sensor reading first, so a closed gate is never accidentally
  re-triggered (the classic "toggle relay" bug).
- **Obstruction detection** - after a move completes (+ a configurable
  buffer), the sensor is checked again; if the door didn't reach the
  expected state, `ObstructionDetected` is set in HomeKit.
- **"No Response" on sensor failure** - after N consecutive failed polls,
  the accessory reports as unreachable in the Home app instead of silently
  showing a stale state.
- **Retry logic** on the relay trigger call.
- **Auto-close with pause switch** - close automatically after a
  configurable delay, with a dedicated HomeKit switch per gate to pause it
  temporarily.
- **"Left open" alert sensor** (optional) - a separate HomeKit contact
  sensor that trips after N minutes of the gate being open, independent of
  auto-close, for use in HomeKit automations/notifications.
- **MQTT publish** (optional) - publishes gate state to an MQTT broker,
  including a retained `availability` topic with a proper Last-Will message
  so the broker knows immediately if Homebridge goes offline.
- **Instant updates via webhook** (optional) - instead of waiting up to
  `pollInterval` seconds, the Shelly can push state changes to Homebridge
  the moment they happen. Can be auto-registered on the device.
- **Debounce protection** against duplicate commands.
- Logs the detected Shelly model/firmware at startup for easier
  troubleshooting.
- Supports any number of gates via a single `gates` array (no
  "configured multiple times" issue like with multi-instance dynamic
  platforms).

## Requirements

- Homebridge **v2.0.0** or later
- Node.js **22.10+** or **24+** (uses the built-in `fetch`)
- A Shelly Plus 1 (or compatible Gen2 device) wired so that:
  - A relay output (`Switch.Set`) triggers your gate/door opener
    (momentary pulse)
  - An input (`Input.GetStatus`) is wired to a reed/magnetic contact sensor
    reporting open/closed state

## Installation

This plugin is not published on npm. Install it directly from GitHub:

```bash
cd /var/lib/homebridge
npm install github:gmihalca/homebridge-shelly-gate-control --save
```

Or clone/download it locally and link it as a local dependency:

```bash
git clone https://github.com/gmihalca/homebridge-shelly-gate-control.git /var/lib/homebridge/local-plugins/homebridge-shelly-gate-control
cd /var/lib/homebridge
npm install ./local-plugins/homebridge-shelly-gate-control --save
```

Restart Homebridge afterwards.

## Configuration

Add a platform block to your `config.json`:

```json
{
  "platform": "ShellyGateController",
  "mqtt": {
    "url": "mqtt://192.168.0.68:1883",
    "topicPrefix": "shelly-gate"
  },
  "webhook": {
    "enabled": true,
    "port": 8055,
    "host": "192.168.0.200",
    "autoRegister": true
  },
  "gates": [
    {
      "name": "Driveway Gate",
      "ip": "192.168.10.223",
      "switchId": 0,
      "inputId": 0,
      "openTime": 20,
      "closeTime": 20,
      "pollInterval": 10,
      "autoLockDelay": 600,
      "invertSensor": true,
      "alertAfterMinutes": 30
    },
    {
      "name": "Garage Door",
      "ip": "192.168.10.219",
      "openTime": 20,
      "closeTime": 20,
      "pollInterval": 10,
      "autoLockDelay": 600,
      "invertSensor": true
    }
  ]
}
```

The `mqtt` block is entirely optional - omit it if you don't use MQTT.

### Options per gate

| Key | Description | Default |
|---|---|---|
| `name` | Display name in HomeKit | required |
| `ip` | IP address of the Shelly Plus 1 | required |
| `switchId` | Relay/switch index used to trigger the gate | `0` |
| `inputId` | Input index the contact sensor is wired to | `0` |
| `openTime` | Seconds the gate takes to fully open | `20` |
| `closeTime` | Seconds the gate takes to fully close | `20` |
| `pollInterval` | Seconds between sensor polls | `10` |
| `autoLockDelay` | Seconds until auto-close after opening (`0` disables it) | `0` |
| `invertSensor` | Flip sensor logic if your contact reports the opposite state | `false` |
| `requestTimeout` | HTTP timeout in seconds | `5` |
| `retryAttempts` | Retries for a failed relay trigger | `2` |
| `retryDelay` | Seconds between retries | `2` |
| `pollFailureThreshold` | Consecutive failed polls before "No Response" | `3` |
| `obstructionBuffer` | Extra seconds after openTime/closeTime before checking for obstruction | `8` |
| `alertAfterMinutes` | Trip the "left open" sensor after this many minutes (`0` disables it) | `0` |
| `debounce` | Seconds within which duplicate commands are ignored | `3` |

### Top-level MQTT options (optional)

| Key | Description |
|---|---|
| `mqtt.url` | Broker URL, e.g. `mqtt://192.168.0.68:1883` |
| `mqtt.username` / `mqtt.password` | Optional broker credentials |
| `mqtt.topicPrefix` | Topic prefix, defaults to `shelly-gate` |

State is published (retained) to `<topicPrefix>/<gate-name-slug>/state` with
one of: `OPEN`, `CLOSED`, `OPENING`, `CLOSING`, `OBSTRUCTED`. A retained
`<topicPrefix>/availability` topic (`online`/`offline`) is also published,
backed by an MQTT Last-Will so brokers/automations know immediately if
Homebridge goes down uncleanly.

### Top-level webhook options (optional)

By default the plugin only learns about a state change on the next poll
(up to `pollInterval` seconds later). Enabling the webhook server lets the
Shelly push the change immediately instead:

| Key | Description | Default |
|---|---|---|
| `webhook.enabled` | Start the built-in webhook HTTP server | `false` |
| `webhook.port` | Port the webhook server listens on | `8055` |
| `webhook.host` | LAN IP of this Homebridge host, required for `autoRegister` | - |
| `webhook.autoRegister` | Automatically create the webhook on each Shelly at startup | `false` |

With `autoRegister` enabled, the plugin calls the Shelly's `Webhook.List`
and `Webhook.Create` RPC methods for you (on `input.toggle_on` /
`input.toggle_off` events for the configured `inputId`), pointing at
`http://<webhook.host>:<webhook.port>/webhook/<gate-name-slug>`. It's
idempotent - existing matching webhooks are left alone on restart. If you'd
rather set it up yourself (or `autoRegister` fails, e.g. because the
Homebridge host isn't reachable from the Shelly), you can create the same
webhook manually via the Shelly's own web UI (Settings → Webhooks) or its
RPC API. Regular polling continues to run as a fallback even when webhooks
are enabled.

## Finding the right `switchId` / `inputId`

Visit `http://<shelly-ip>/rpc/Shelly.GetStatus` in a browser to see all
available switch/input components and their current indices - most single
Shelly Plus 1 devices use `id: 0` for both.

## Troubleshooting

- **Sensor state shown inverted in the Home app** - set `"invertSensor":
  true` for that gate.
- **False obstruction warnings** - increase `openTime`/`closeTime` if your
  gate genuinely takes longer than the configured value, or increase
  `obstructionBuffer` for more margin.
- **"No Response" in Home app** - check that the Shelly is reachable from
  the Homebridge host and that `inputId` is correct.
- **Webhook updates aren't arriving** - confirm the Shelly can reach
  `webhook.host:webhook.port` (no firewall/VLAN blocking it), and check
  `Webhook.List` on the device (`http://<shelly-ip>/rpc/Webhook.List`) to
  see whether the hook was actually registered. Polling keeps working as a
  fallback either way.

## Why not use an existing Shelly/garage-door plugin?

Several existing plugins were evaluated and hit real issues on Homebridge
v2:
- Plugins that register the same *dynamic platform* multiple times (one
  config block per gate) trigger Homebridge's "configured multiple times"
  error and refuse to load the second instance.
- Some accessory-style plugins trigger the relay blindly on auto-close
  without checking the actual door state, which can re-open an already
  closed gate (relay toggle bug).

This plugin avoids both by using a single dynamic platform with a `gates`
array, and by always checking the live sensor state before sending any
command.

## Contributing

Issues and pull requests welcome.
