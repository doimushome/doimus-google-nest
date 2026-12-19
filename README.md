# doimus-google-nest

Google Nest thermostats and reversible thermostats (air conditioners) via the Google Nest SDM API.

## Setup

1. Enable the Smart Device Management API in [Google Cloud Console](https://console.cloud.google.com/).
2. Create an OAuth 2.0 credential and get an access token.
3. Install plugin: `POST /api/v1/plugins/install` with `"package": "doimushome/doimus-google-nest", "source": "github", "native": true`
4. Enter project ID and access token in config.
5. The access token must have the `sdm.service` scope and expires about hourly, so you will need to refresh it.

## Config

| Field | Type | Default | Description |
|---|---|---|---|
| `accessToken` | string | — | OAuth 2.0 access token (required) |
| `projectId` | string | — | Google Cloud project ID (required) |
| `pollInterval` | int | 30 | Poll interval in seconds |

## Devices

| Device type | Class | Capabilities |
|---|---|---|
| Nest thermostat (heat-only) | `thermostat` | `temperature`, `target_temp`, `heating_state`, `heating_mode`, `humidity` |
| Reversible Nest thermostat (cooling) | `air_conditioner` | `temperature`, `target_temp`, `heating_state`, `heating_mode`, `humidity` |
| Camera / Doorbell | `camera` | `motion`, `doorbell`, `person` |

Reversibility is derived per device from `sdm.devices.traits.ThermostatMode`: if
`availableModes` lists `COOL` or `HEATCOOL`, the device registers as
`air_conditioner` and its UI descriptor title is "Air conditioner". If the API
omits `availableModes`, a reported current mode of `COOL` / `HEATCOOL` is used
as evidence; otherwise the device stays `thermostat`. The five modes
(`OFF`/`HEAT`/`COOL`/`HEATCOOL`/`ECO`) and their SDM commands are unchanged.

## Development

Run `npm test` for the `node:test` suite; `index.js` is also checked with `node --check` in CI.

Based on [homebridge-google-nest-sdm](https://github.com/potmat/homebridge-google-nest-sdm) by potmat (ISC).

## License

MIT — see [LICENSE.md](./LICENSE.md).
