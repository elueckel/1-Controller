# Sigenergy module (bundled)

Port of `lib/connectors/sigenergy/modbusClient.js` (reads) and `SigenergyConnector.itemsFor` to API v1 (`docs/modules.md`).
Reads, plus ONE owner-approved write (2026-12-09): wallbox start/stop (register 42000, function 0x06). The manifest `writes` is `['switch']` and the host's `sigenergy-wallbox` guard forwards that single frame only inside an Arbiter command (only while `wallboxControl` is on); every other Modbus function code except 0x01-0x04 is dropped.
Settings come from the settings row `sigenergy` (unchanged, see `SigenergyConnector.settings()`). Connector id stays `sigenergy`, so entity ids are the same
as with the in-process code. Test: `node test/modules-sigenergy-test.js`.
