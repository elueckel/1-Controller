# Shelly module (bundled)

Port of `lib/connectors/shelly/ShellyClient.js` (digest auth for Gen2, Basic for Gen1, per-device queue, retries), the polling and circuit breaker of
`ShellyConnector`, and `mapping.js` (`itemsFor`, `extraItems`, `detect`, `commandFor`, `isMoving`) to API v1 (`docs/modules.md`). The mapping is a copy:
`test/modules-shelly-test.js` checks that it gives the same entities as `lib/connectors/shelly/mapping.js`.
Settings come from `ShellyConnector.moduleSettings()` (the `shelly_devices` rows with passwords, host and port split, plus the poll interval): the child has no env and no files.
Writes: only `onCommand` (Arbiter router -> `ShellyConnector.send` -> host `command`): `switch` on/off, `shutter` open/close/position/stop. The host's `shelly-rpc` guard drops every
other request (except the webhook calls below) and allows a write only while such a command is in flight for that device. Never calibration, tilt, settings or lock.
Webhooks: actions `hookProbe` (read-only) and `hooks` (makes the own `advctl-*` webhooks equal to the list the parent computed; `[]` removes them), only inside the
host's webhook window of one admin click; `poll` reads one device after its hint. `_probe`/`_apply` of `ShellyConnector` are copied. The child never gets the token outside
that action and never sees foreign webhooks (details: `docs/modules.md`, "Webhooks in module mode").
A `switch` write whose read-back still shows the old state is sent once more, then the command fails; shutters are never resent.
Which device families are tested on real hardware: the table on `/shelly` (`SUPPORT` in `lib/connectors/shelly/routes.js`) and `docs/anleitung/shelly.md`.
Connector id stays `shelly`, so entity ids are the same as with the in-process code. The module never publishes from an empty cache
(a full sync from an empty list marks every entity missing): it syncs fully only when it knows every enabled device, or after it pruned a deleted one itself.
