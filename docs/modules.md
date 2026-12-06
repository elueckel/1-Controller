# Modules (integration runtime)

Status (0.2.23 work, never run on a real HCU): **built** are Phase 3 (uploading, approving and running third-party packages, local admin only, see "Uploaded modules"),  the host (`lib/modules/host.js`), the runner (`lib/modules/runner.js`), module API v1, the package format and validator (`lib/modules/package.js`), the bundled Sigenergy module (`lib/modules/builtin/sigenergy/`), the bundled Shelly module (`lib/modules/builtin/shelly/`, Phase 2, with writes), the `remote` delegates of `SigenergyConnector` and `ShellyConnector`, the admin page `/integrations` with the built-in switch and the sandbox self-check. **Not built:** removing the in-process code (Phase 5). The in-process `SigenergyConnector` and `ShellyConnector` stay the default; nothing runs as a module until the owner switches it on.

Owner-facing name: "Integrationen" / "Integrations", page `/integrations`. Code and docs say "module" (the word "plugin" is taken by the HCU plugin itself).

## What a module is

One JSON file (the package) with a manifest and CommonJS source. The runner compiles it and gives it `api`. A module owns the device protocol (Modbus framing, polling, backoff, mapping readings to entity items). The parent owns everything trusted: registry, Arbiter, router, database, the real sockets, admin routes, secrets.

Connector ids: bundled modules keep `shelly` and `sigenergy`, because entity ids are `connector|deviceId|channelIndex|field` (`lib/core/registry.js`); a different id would orphan rules, panels and energy settings. Uploaded modules are `x-<id>` (`createRouter(list, resolve)` in `lib/connectors/contract.js` takes an optional resolver for them; the fixed list wins).

## Package format (one JSON file, at most 256 KB)

```json
{ "format": "ac-module", "apiVersion": 1, "manifest": { ... }, "code": "<CommonJS source, at most 200 KB>" }
```

- Source folders: `manifest.json`, `module.js`, `README.md`. `pack(dir)` in `lib/modules/package.js` builds the object; `node lib/modules/package.js pack <dir> [out.json]` does the same on the command line and validates it (a reserved id fails there, as it would on upload).
- Whether a package is **bundled** is decided by the loader from where the file lives (`loadBuiltin`), never by the package. The `bundled` key is rejected.
- The parent never compiles or evaluates `code`. Only the runner does.

### Manifest v1 (strict: unknown keys are rejected at every level)

| Key | Rule |
|---|---|
| `id` | `/^[a-z][a-z0-9-]{1,30}$/`. Reserved for uploads: hm, shelly, sigenergy, hue, ecowitt, forecast, wunderground, sigencloud, climate, reports, derived, anything starting with `x-`, and names of `Object.prototype` members (`constructor`, `prototype`), so an id never resolves to a prototype member in an id-keyed map |
| `version` | `MAJOR.MINOR.PATCH`, canonical: no leading zeros (`1.01.0` is refused), each part 0 to 9999 |
| `apiVersion` | `1` (the package and the manifest must agree) |
| `name`, `description` | `{de, en}`, at most 60 and 300 characters, no control characters. Module text is data: shown with `textContent`, never HTML, never a link |
| `icon` | optional, a name from `lib/web/app/icons.mjs` |
| `reads` | capabilities the module publishes (at most 16). `lock` and `scene` are refused |
| `writes` | subset of `switch, dimmer, colour, shutter, setpoint`. Empty = read only. `lock` and `scene` are refused |
| `net` | grants `{proto: 'tcp'\|'http', host: <settings field path>, port: <settings field path or number>, guard?}`. `guard` (`modbus-read`, `shelly-rpc`) is for bundled modules only. At most 8 |
| `settings.fields` | `{key, type: text\|number\|boolean\|select\|host\|port\|secret, label{de,en}, hint?, required?, min?, max?, options?, default?, maxLength?}`, at most 32. Keys match `/^[a-zA-Z][a-zA-Z0-9]{0,31}$/`. A `secret` field key must match the backup redaction regex (`lib/core/backup.js` `SECRET_KEY`), a key matching it must be `secret`, and a secret has no default |
| `actions` | optional `[{id, label{de,en}}]`: names a module may handle with `api.onAction` (admin buttons) |

There are no URL or path fields. Paths on disk are built only from the validated `id` and `version`. A field path is `key` or `list[].key` (the second form is for later list settings; v1 has no list field type). The **allowlist** is the set of (host, port) pairs the parent derives from the module's saved settings with these paths, recomputed on every call. For an uploaded module it is derived **only from what the admin saved** for the fields a net grant names (`savedNetSettings` in `uploads.js`): a `default` written by the package author on a host or port field is shown in the form but never becomes reachable until the admin saves it. A module with net grants and no saved host and port is not started (event `module.needsSettings`); saving the settings starts it. The approval screen lists the grants (fixed port numbers as numbers, settings-based ones as field names) and says that the hosts come from the settings saved after approval.

`permissions(manifest)` gives the plain-language summary (reads, writes, net, secret keys) and `hash` (`permissionsHash`), a sha256 over the canonical permissions; it is stored with the approval.

## Module API v1 (complete surface)

Module code is `'use strict'; module.exports = function start(api) { ... }` with no `require`.

| Call | Purpose |
|---|---|
| `api.apiVersion`, `api.id`, `api.now()` | `now` is `Date.now()` |
| `api.testing` | frozen object from the host constructor (`testing` option, tests only: `gapMs`, `timeoutMs`, `retryMs`, `backoffMs`, `followMs`, `followMaxMs`); empty in production |
| `api.settings()`, `api.onSettings(async fn)` | current settings including this module's own secrets. On an admin save the parent pushes new settings and waits for `fn` to finish (at most 10 s), so a save can return a fresh status |
| `api.publish(items, {full})` | fire and forget; the parent validates (see below) |
| `api.status(obj)` | at most 64 KB: `{health: ok\|unconfigured\|unreachable\|auth\|error\|unknown (per item also mismatch), message, details{k: scalar} (20), table{columns, rows} (6 x 20), items{key: {status, message, failures}} (500)}`. Rendered as text only |
| `api.onCommand(async ({deviceId, channelIndex, field, capability, value, target}) => ({path}))` | called only for capabilities in `writes` |
| `api.onAction(name, async (args) => result)` | admin buttons; Shelly "Test" (the parent calls `inst.action(name, args, {allowHosts: [{host, port}]})`: those hosts are reachable for that one action only, with the manifest's grants and guards, and the allowance ends when it answers) |
| `api.http({method GET\|POST\|PUT, host, port, path, headers{content-type, authorization, accept}, body <= 64 KB, timeoutMs <= 10000})` | resolves `{status, headers, body <= 256 KB}`. http only, redirects not followed |
| `api.tcp.connect({host, port, timeoutMs})` | resolves a socket: `write(buf)`, `onData(cb)`, `onClose(cb)`, `close()` |
| `api.log(level, text)` | text up to 300 characters, at most 30 per minute |

There is no `api.timer` (the child is its own process; native timers cannot block the parent) and **no `api.command`**: a module can never command any entity, not even its own. Ecowitt (inbound push), Hue (certificate pinning) and HM stay in-process: API v1 has no inbound listener and no https.

## Wire protocol (fd 3, newline-delimited JSON)

Parent to child: `init {apiVersion, id, code, settings, testing}`, `probe {paths}`, `ping {n}`, `settings {rid, settings}`, `command {rid, args}`, `action {rid, name, args}`, `res {rid, ok, result|error, code}` (answers `tcp.open` and `http`), `tcp.data {sid, b64}`, `tcp.close {sid}`, `stop`.

Child to parent: `ready`, `pong`, `publish {items, full}`, `status {status}`, `log {level, text}`, `res {rid, ok, result|error}` (answers `settings`, `command`, `action`), `tcp.open {rid, host, port, timeoutMs}`, `tcp.data {sid, b64}`, `tcp.close {sid}`, `http {rid, req}`, `probe.result {result}`.

Caps (breaking one kills the child and counts as a crash): a line at most 512 KB; a token bucket of 50 messages per second with a burst of 100. Dropped without a kill: more than 30 `log` messages per minute (host-side, the rest is counted and reported once), a publish that would take the module over 2000 distinct entities or (uploaded modules) over 1000 new entities per minute (the whole message is dropped, one warning per minute). Stray stdout and stderr of the child become scrubbed, capped, console-only log lines. The runner exits when fd 3 closes (parent crash, `process.execve` self-restart): no orphans.

## Runner

`node --permission --allow-fs-read=<runner.js> --max-old-space-size=64 --disallow-code-generation-from-strings --no-addons runner.js`, `stdio: ['ignore','pipe','pipe','pipe']`, `env: {}`, `cwd: '/'`, uid/gid 65534 only when the parent is root, then `os.setPriority(pid, 19)`. **Without root the child runs with the plugin's own uid** (the `--permission` flags are then the only barrier; `process.kill` is removed as a speed bump). The self-check reports this as top-level `childUnprivileged: false` and `/integrations` shows a warning; it does not fail the check and does not stop uploaded modules from starting. No `--allow-child-process`, `--allow-worker`, `--allow-fs-write`. The runner needs only Node builtins (no requires from `lib/`).

Before module code runs: `process.binding`, `_linkedBinding`, `dlopen`, `getBuiltinModule`, `mainModule`, `kill`, `_kill`, `abort` are deleted (`process.reallyExit` stays: `process.exit` needs it), `fetch`, `WebSocket`, `EventSource` are undefined, `console` maps to `api.log`. Code is compiled with `vm.compileFunction(code, ['module','exports'])`. **This is a speed bump, not a boundary** (Node 22 has no network permission).

Without the `--permission` flag (Node older than 22.13) no module starts: the host reports it, a bundled module falls back to its in-process connector, and `/integrations` says so.

## Host (parent)

- **Supervision:** ping every 5 s, SIGKILL when no pong within 10 s; on Linux read RSS from `/proc/<pid>/statm` at each ping and kill above 128 MB (Buffers bypass the old-space cap; macOS has no `/proc`, so the buffer-bomb test is skipped there). Crash backoff 1, 2, 4 ... 60 s; five crashes in 10 minutes disable the module. A disabled bundled module falls back to its in-process connector (`module.fallback` event, switch row set back to in-process); an uploaded one would stay disabled. After a crash the parent calls `registry.markUnavailable(connector)`, never an empty full sync (a full sync from an empty cache marks every entity missing).
- **Publish boundary:** `items` is an array of at most 500. `deviceId` `/^[\w.:-]{1,64}$/`, `channelIndex` integer 0-99, `field` `/^[a-zA-Z]\w{0,31}$/`, `capability` in reads + writes and never `lock`/`scene`, `roomId` null, `name` at most 80, `room` 60, `unit` 8, `value` boolean / finite number / string up to 64 / null, `attrs` a plain object up to 1 KB JSON, no other keys. Control and bidi control characters are removed from `name`, `room`, `unit` and string values (a name of only such characters is refused). One bad item drops the whole message with a warning. Valid messages go to the publish function given by the caller (for Sigenergy `registry.sync('sigenergy', ...)` plus `suggestEnergy`).
- **Network proxy:** the real sockets live in the parent. Before connecting it checks (1) the grant exists and (host, port) is in the allowlist from the module's settings, (2) the port is not 8820, 8821, 9001, 9821 or a configured ADMIN/USER/HCU/external port, (3) it resolves the name once and connects to that IP, not the name (DNS rebinding), (4) the IP is a private LAN address (`isLanAddress`), not loopback, not `selfPeer`, not the HCU's IP. Limits: 8 sockets per module (pending connects count; a connect that finishes after the child was stopped or replaced is destroyed and never registered), 16 KB per data message, 4 MB per minute each way, device socket closed when more than 1 MB is unread in the child's pipe, connect timeout at most 10 s, no idle timeout (Sigenergy keeps its socket open between polls). The http proxy applies the same checks, sets `Host` to the name and port, allows three request headers, caps request headers at 2 KB, and returns at most 256 KB. Also per module: at most 4 http requests in flight, 4 MB per minute of request plus answer bytes, and a total deadline of 15 s per request (the 10 s timeout is idle-only); these refusals are not violations. When more than 1 MB is queued unread in the child's pipe a reply is replaced by a small `reply backlog` error.
- **`modbus-read` guard:** outgoing bytes are reassembled into Modbus TCP frames; only function codes 0x01-0x04 pass. Anything else is not forwarded, the socket is closed (the module's `onClose` fires), a violation is counted, and 3 violations disable the module. A frame must have MBAP length 6 (a read request): a longer frame could carry a write behind a read header. This enforces "Sigenergy is read only" in code.
- **No cloud in a module:** the Sigenergy cloud query (`openapi-eu.sigencloud.com`, card `#cloud` on `/sigenergy`) runs in the core as connector `sigencloud` (`lib/connectors/sigenergy/cloud.js`). The module child gets no new permission; module network grants stay LAN only (private hosts from the module's settings).
- **`shelly-rpc` guard** (http grants, bundled only): `POST /rpc` only with `Shelly.GetDeviceInfo`, `Shelly.GetStatus`, `Switch.GetStatus`, `Cover.GetStatus`, `EM.GetStatus`, `EMData.GetStatus` (params `id` 0..3 only) and `GET /shelly`, `/status`, `/settings` always. Writes (`Switch.Set {id,on}`, `Cover.GoToPosition {id,pos 0..100}`, `Cover.Open {id}`, `Cover.Close {id}`, Gen1 `GET /relay/0..3?turn=on|off`, `/roller/0?go=open|close|to_pos&roller_pos=0..100`) pass only while an Arbiter command for that device's host:port is in flight (`ModuleInstance.command` opens the window for its device, found in `settings.devices[]`, until the module answers). Everything else (stop, calibrate, settings, reboot, scripts, other methods, extra params, other paths) is refused with `EDENIED` and counts as a rule violation. The body must be the canonical `JSON.stringify` of its parsed form (this also refuses duplicate keys). Violations are counted in a sliding 10-minute window (3 inside it disable the module; they decay). A valid write that arrives within 60 s after its command window closed (the command timed out, the child kept retrying) is refused but not counted.
- **Proxy connector** (`proxyConnector(id)`): `{id, status}` plus `writes` and `send` only when the manifest has `writes`, so a read-only module still answers "accepts no commands". `send` re-checks the capability (never `lock`/`scene`, must be in `writes`) and waits at most 45 s for the module's reply (a queued poll plus write retries plus the re-read; the bundled Shelly module puts a command ahead of queued polls and a poll stops retrying while a command waits). The module's answer is untrusted: `path` is always a clean string of at most 64 characters (default `module`), an error text is cleaned and capped at 200 characters. `createRouter` (`lib/connectors/contract.js`) also refuses a capability outside a connector's `writes` before calling it.
- **Status of a module that is not running:** the last status is dropped when the child exits, is stopped or disabled; a module in back-off reports `unreachable`, a disabled one `error`. `ShellyConnector.status()` and its per-device health say "module not running" instead of the last good answer.
- **Explicit start:** `PUT /api/v1/modules/builtin` for `module` first resets the module's disabled state (`reset()`); if it still does not start the route answers 409 `modules.startFailed` with the reason and marks the entities unavailable (the mode stays `module`, switch back by hand).
- **`allowLoopback` and `testing`** are constructor options of `createModuleHost` only. They are never read from settings or the environment, and `index.js` never contains them (a test asserts it).

## Bundled Shelly module (Phase 2)

`lib/modules/builtin/shelly/` (manifest, `module.js`, README). Reads `switch`, `power`, `energy`, `shutter`; **writes `switch` and `shutter` only** (the router and the proxy connector refuse every other capability before the module is asked). Net grant: `{proto: 'http', host: 'devices[].host', port: 'devices[].port', guard: 'shelly-rpc'}`; `settings.fields` is empty (the devices live in `shelly_devices`, edited on `/shelly`; a `list` field type was not needed because list paths in `net` skip the field check). Action `test`.

- **Settings** come from `ShellyConnector.moduleSettings()`: the rows with passwords, `host` split into host and port (default 80), and `pollMs` from `SHELLY_POLL_MS` (the child has no env). A save or delete calls `remote.reconfigure()`; the module diffs the list, resets the health of changed devices, polls them now and prunes deleted ones.
- **Port of the in-process code:** digest auth for Gen2 (WebCrypto SHA-256, nonce per device), Basic for Gen1, a FIFO per device (never two requests at once), 3 attempts on transport errors, the 3-failure circuit breaker with back-off up to 10 min, a 256 KB cap (the host enforces it; a too big answer is not retried), commands first in line of the per-device queue with one retry, `itemsFor`/`detect`/`commandFor` copied from `lib/connectors/shelly/mapping.js` (`test/modules-shelly-test.js` compares the entities of both).
- **Publish rule:** never a full sync from an empty cache. The module syncs fully only when every enabled device has a cache entry, or after it pruned a deleted/disabled device itself from its own list; otherwise a partial publish. Identical status and publish messages are not repeated (the host allows 50 messages per second and a scene can move many shutters at once). `ShellyConnector.delete()` in module mode does **not** publish from its own (empty) cache.
- **Health:** the parent shows per-device health from the module's `status.items[deviceId]` (`remote.health(id)`), including `mismatch`.
- **Writes** (`onCommand`, only from the Arbiter): `switch` for kinds `switch`/`switchgen1` and channel < channels; `shutter` for `rollergen1`/`cover`, value a number 0..1 (0 open, 1 close, else position `round((1 - value) * 100)`), tilt refused. A Gen1 write first reads `/settings` and refuses with `device is in roller mode` / `device is not in roller mode`. After a shutter command, a bounded follow-up poll of that device (2 s while moving, at most 90 s). No stop, no calibration, never lock.
- **Test action:** `ShellyConnector.test()` resolves the password (the stored one only if the host is the saved host) and calls `remote.action('test', {host, port, kind, password}, {allowHosts: [{host, port}]})`; the password goes to that host only.
- **Switch:** `PUT /api/v1/modules/builtin {id: 'shelly', mode}`; default in-process; a crash-disabled module falls back to the in-process code with the same entity ids. The parent's own cache is cleared whenever the connector starts and is never published in module mode.

## Settings

Row `modules` (no secret-looking key, so backups keep it): `{ builtin: { sigenergy: 'inproc'|'module', shelly: 'inproc'|'module' }, uploads: false, installed: { <id>: { versions: { <version>: { sha256, bytes, uploadedAt, perms, meta, approved: null | { sha256, permissionsHash, at } } }, active, previous, enabled } }, selfcheck: null }`. Defaults: in-process, `uploads` false. Settings and secrets of an uploaded module live in row `module.<id>`; bundled Sigenergy keeps using its row `sigenergy` unchanged.

## Admin routes (admin port only, login required when the password is on)

- `GET /api/v1/modules`: built-in modes, `uploads`, the stored self-check, `permissionFlag`, Node version, and one entry per module (name, version, sha256, state, health, RSS, crashes, violations, permissions with the resolved hosts, last 20 log lines). No code, no secrets.
- `GET /api/v1/modules/<id>`: one module with the last 50 log lines; for an uploaded one also `upload` (state, active, previous, pending version with sha256, permissions and the diff against the approved version), the settings form (`settings.fields` from the manifest, values with secrets only as `has<Key>`) and the status card.
- `PUT /api/v1/modules/builtin` `{id, mode}`: the hot switch (`index.js` `switchBuiltin`: stop, set `remote`, reset a disabled module, start). 400 `modules.badId` / `modules.badMode`, 409 `modules.unsupported` (no `--permission`) for `module`, 409 `modules.startFailed` when the module did not start. Entity ids do not change.
- `POST /api/v1/modules/selfcheck`: spawns the runner with a probe and stores and returns `{at, node, permissionFlag, binding, parentRoot, childUnprivileged, passed, checks}`. Booleans, the Node version and `binding` only, never a path or file content. `binding` is the sha256 of the runner file, the exact spawn arguments and whether the parent is root. The upload gates and the 5 s check treat a stored pass as valid only while it passes for this Node version **and** the current binding (an older stored result without a binding is void: run the check again; 409 `modules.sandboxUnverified`).
- The page `/integrations` is static HTML (`lib/web/corePages.js`) filled by `/static/modules.mjs`. Module-supplied strings are shown with `textContent`.

The upload routes below exist on the admin port only; there is no user-port route for modules (the user port answers 404, `test/modules-upload-test.js`).

## Self-check

Checks (all must hold, `childUnprivileged` only when the parent is root): permission model active; the token file and the data folder are not readable and `fs.statSync` is denied; the runner file itself is readable; starting a child process, a worker and writing files are denied; `getBuiltinModule`/`binding` absent; heap limit set; SIGKILL from the parent is observed as an exit; `setPriority` worked. Run it on the HCU before relying on module mode (`INSTALL-CHECKLIST.md`).

## Write a module, test it, pack it

1. Create a folder with `manifest.json` (see above) and `module.js` (`module.exports = function start(api) {...}`, no `require`).
2. Test the logic in-process with a fake `api` (it is a plain function: `require('./module.js')(fakeApi)` with `settings`, `publish`, `status`, `tcp` stubs). For the real runner use `createModuleHost` with `allowLoopback: true` and loopback fakes, as `test/modules-host-test.js` and `test/modules-sigenergy-test.js` do (`test/fixtures/fake-devices.js`, `test/fixtures/modules/`).
3. `node lib/modules/package.js pack <folder> out.json`, then install it on `/integrations` (uploads switch on, self-check passed, permission screen, approve).
4. Never write `.send(` in `lib/modules` (`test/device-write-guard-test.js`); a module has no write path except the Arbiter-driven `onCommand`.

## Uploaded modules (Phase 3, CLAUDE.md rule 9)

Never on 8821, 9821, the tunnel, a URL fetch or an auto-update. Uploaded modules are off until approved, stop when the admin password goes off, stay disabled after a restore, and while one runs 8820/8821 refuse self peers. Guards (`modbus-read`, `shelly-rpc`) and `allowHosts` stay bundled-only: `validatePackage` rejects a guard in an uploaded package.

**Gates (in this order; the first failure answers)** for the raw route `POST /api/v1/modules/upload` (own auth, runs before the admin login) and, apart from the content checks, for approve, enable and rollback: the uploads switch `modules.uploads` is on (default off; 403 `modules.uploadsOff`), the admin password is on (`auth.isOn()`; 403 `modules.passwordOff`), a session (`auth.allowed`; 401), the peer is a LAN address and not this machine (403 `modules.badPeer`), `Origin` equals `http://<Host>` and `Sec-Fetch-Site` is `same-origin` when present (403 `modules.badOrigin`), `Content-Type: application/json` (415 `modules.badType`), at most 256 KB, checked on `Content-Length` and again while streaming (413 `modules.tooLarge`), and the stored self-check passed for the current Node version (409 `modules.sandboxUnverified`). The admin server has already refused proxy headers, a bad Host and (while the tunnel or an uploaded module runs) self peers. Disable, remove, settings and the uploads switch need only the session and the same-origin check; turning the switch on needs the password on, turning it off stops every uploaded module.

**Validation before anything runs** (`lib/modules/uploads.js` `ingest`, then `lib/modules/package.js`): size, JSON, exact top-level keys, the strict manifest (reserved ids and the `x-` prefix, `lock`/`scene` in reads and writes, secret field rules, no guard), valid UTF-8, then versions: a new version must be greater than every stored one (409 `modules.versionOld`, also for an equal version that is not stored), the same version with the same bytes is idempotent (200, nothing written, no event), with different bytes 409 `modules.versionConflict`; the whole store at most 5 MB (413 `modules.storeFull`; before refusing, versions that were never approved are pruned to make room, approved files never are). sha256 is over the received bytes. The file is written 0600 in directory 0700 (`DATA_DIR/modules/<id>/<version>.json`) as tmp + rename. The parent never compiles the code.

**Flow:** upload gives state `uploaded` and the answer `{id, version, sha256, permissions, diff}`; nothing runs. The permission screen on `/integrations` shows the sha256, reads, writes, hosts and ports, secrets, the diff against the approved version and the warning "this is code you trust". The second explicit click is `POST /api/v1/modules/<id>/approve {version, sha256}`: the body must echo the sha256 shown (409 `modules.shaMismatch`), the file is hashed again (409 `modules.tampered`), then `{sha256, permissionsHash, at}` is stored and the module is enabled and started. A new version waits for approval while the old one keeps running. `POST .../rollback` swaps active and previous after re-verifying the file; `.../enable` and `.../disable`; `DELETE .../<id>` (UI confirm) stops the child, deletes the files and the row `module.<id>` (secrets included) and runs `registry.sync('x-<id>', [], {full: true})`, so entities become missing, not deleted. Only the active version, the previous one and the newest version waiting for approval are kept (older files, including older unapproved ones, are deleted).

**Running:** `startNow` re-hashes the active file on every start; a mismatch refuses the start (event `module.tampered`, state `tampered`). The host checks at every 5 s ping that the admin password and the uploads switch are still on and the sandbox check still passes; otherwise the module is disabled (`enabled` false, event `module.disabled`) and stays off until an explicit enable. At boot `uploads.boot()` starts the enabled ones only if those gates hold; after a restore (`restored` set in `index.js`) the uploads switch is set off, the stored self-check is cleared (`distrustRestore()`, neither is trusted from another machine) and every uploaded module is disabled with an event. A module with net grants whose host and port were never saved by the admin does not start (event `module.needsSettings`) until the settings are saved. While any uploaded module runs `tunnelActive()` is true, so 8820/8821 refuse self peers (`/health` stays). Commands reach it through `createRouter(list, resolve)` -> `uploads.resolve('x-<id>')` -> the proxy connector; a read-only module answers "accepts no commands".

**Events** (`/log`, params `{id, version, sha8}`, never more than 8 hex digits of the hash): `module.uploaded`, `module.approved`, `module.enabled`, `module.disabled`, `module.crashed`, `module.removed`, `module.tampered`, `module.rolledback`, `module.settingsSaved` (id only, never a value) and `module.denied` (`{reason}`, the refusal code of a failed upload gate, no body, no address; at most one per reason every 10 s). The host also disables an uploaded module when the gate check itself throws (fail closed).

**Settings page** `/integrations/<id>`: the form is generated from `manifest.settings.fields` (`module-detail.mjs`, `textContent` only). Secrets are masked (`has<Key>`), blank means unchanged, `clear<Key>` deletes; changing a `host` field needs the secret entered again. Values are validated per field type; unknown keys are 400. Status (health, details, table) and the last 50 log lines are shown as text; module strings are data, never HTML or a link. Stored in row `module.<id>`; only keys declared in the manifest are read back (unknown keys of a stored row are dropped on the next save). Secret keys match the backup redaction regex, so a backup holds them blank (`test/backup-test.js`).

## Residual risks (honest)

1. Node 22 has no network permission. A module that escapes the runner stubs can open sockets to the LAN or the internet and leak its own secrets.
2. If the HCU's own LAN IP is reachable through a hairpin from inside the container, the admin port may not see that peer as "self".
3. Permission-model bypasses in Node patch releases.
4. A busy loop that still answers pings is only reduced by `setPriority(19)`; there is no CPU kill.
5. A module can talk to its allowlisted devices on its own; the allowlist limits which devices, not what is done to them. Bundled modules are repo code; the guards enforce rules 4 and 5 for them.
6. A hash proves "same file", not "good file": approval is trust in the code. Packages are unsigned (owner decision: sha256 and a warning).
7. Open owner decisions (reviewed, not changed): a package id can be reused after removal (the old settings row is deleted with it); when the HCU's name does not resolve the "is this the HCU" comparison is skipped (fails open); a hairpin through Docker is not recognised as "self"; the in-process Shelly connector prunes a deleted device only with the next complete publish (while another enabled device never answered, its entities stay present).
8. Nothing here has run on a real HCU. Node 22.15 on the HCU image and its behaviour under `--permission` is unverified until the self-check has run there.

## Plan for the next phase (not built)

Phase 5: delete the in-process I/O code (Phase 2, Shelly, and Phase 3, uploads, are built).
