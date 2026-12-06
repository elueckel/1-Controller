# Sigenergy module (bundled)

Port of `lib/connectors/sigenergy/modbusClient.js` (reads) and `SigenergyConnector.itemsFor` to API v1 (`docs/modules.md`).
Read only: the manifest has no `writes`, and the host's `modbus-read` guard drops every Modbus function code except 0x01-0x04.
Settings come from the settings row `sigenergy` (unchanged, see `SigenergyConnector.settings()`). Connector id stays `sigenergy`, so entity ids are the same
as with the in-process code. Test: `node test/modules-sigenergy-test.js`.
