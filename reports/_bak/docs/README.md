# Advanced Controller

One Homematic IP HCU plugin that replaces the separate plugins Advanced Rules, Advanced Climate, Advanced Reports, Advanced Ready, Sigenergy, Shelly and Ecowitt weather station. Single Node.js process, SQLite storage, two web servers.

**Status: everything has only been run against a fake HCU (`npm test`). Nothing has run on a real HCU yet.** The Docker build and the install on the HCU have not been tried. See "Known limitations" and `INSTALL-CHECKLIST.md`.

Design background and status log: `UNIFIED_MODULE_DESIGN.md` (sections 12 to 14).

## Architecture

- **Core** (`lib/core`): entity registry and state store, event bus, SQLite with versioned migrations (14), calendar/astro/holidays/time profiles, variables and groups, notifications (ntfy, SMTP), users/PIN, hysteresis, backup, and the command arbiter.
- **Command arbiter**: every command has a source (manual, scene, rule, climate), is logged, and manual changes take a persisted lease so rules and Climate do not override them. Manual changes are detected by a timing heuristic (the HCU events carry no origin field).
- **Connectors** (`lib/connectors`): discover entities, publish state, accept commands, report health. Contract in `lib/connectors/contract.js`.
- **Feature modules**: rules (`lib/rules`), climate (`lib/climate`), history/reports (`lib/history`), panels (`lib/panels`), AI drafts (`lib/ai`). They talk to the core through the registry, bus and arbiter, not to vendor APIs.
- **Two HTTP servers** in one process:
  - Admin, port **8820**: plain HTTP, optional password, full access (devices, rules, climate, connectors, system). Also receives the Ecowitt push.
  - User app, port **8821**: PWA with per-user PIN login, published panels only. HTTPS when a valid `DATA_DIR/tls/user-cert.pem` and `user-key.pem` pair exists (checked at boot, an unusable pair falls back to HTTP with a warn row); create it on the admin page `/tls` (HTTPS assistant) or put the files there by hand.
- **Startup**: `index.js` connects to the HCU first and starts all services only after the first DISCOVER_RESPONSE (1 s fallback), so the HCU's DISCOVER is answered quickly.
- **Storage**: `advanced-controller.db` (config, rules, leases, users, AI drafts and audit) and a separate `timeseries.db` (history), so a damaged history cannot damage configuration. A corrupt `timeseries.db` is quarantined and recreated.
- **Plugin start convention**: `node index.js <plugin-id> <hcu-host> <token-file>` (defaults `de.lueckel.advanced-controller`, `host.containers.internal`, `/TOKEN`). Without a token file the plugin keeps running and waits.

## Connectors

Weather area (nav section Weather): `/ecowitt` (local station push), `/forecast` (Open-Meteo or Wunderground provider), `/wunderground` (own station download, optional upload), `/warnings` (heat, frost, storm, stale data). Climate is split into `/climate` (Heizung) and `/shading` (Beschattung). Generated shading rules start disabled; the per-side switch "Automatisch fahren" on `/shading` turns them on.

| Connector | What it does |
|---|---|
| `hm` (homematic) | Connects to the HCU Connect API (WebSocket, port 9001). State, push events, watchdog and periodic resync. Commands: switch, dimmer, colour, shutter, lock (PIN per device), heating-group setpoint. Skips other plugins' virtual devices by default (`hm.ignorePluginDevices`). |
| `shelly` | Shelly devices over local REST, per-device timeout and circuit breaker, entities go unavailable on failure. Poll every 30 s (`SHELLY_POLL_MS`). |
| `sigenergy` | Modbus TCP, **read-only**: plant, inverter, optional wallbox. No write registers, no commands. Fills the Energy settings once from its entities. |
| `ecowitt` | Local push from the Ecowitt gateway to the admin port (`POST /data/report/`, always answered 200, no login). Ignored until a PASSKEY is entered on the Ecowitt page; others are dropped; rate limited per source address. Entities go unavailable after `staleAfterSec`. Wind direction is averaged as a circular mean (never an arithmetic mean of degrees) in history summaries and Climate. |
| `forecast` | Weather forecast with a provider choice: Open-Meteo (default) or Wunderground (needs the Wunderground API key; hourly fetch, about 24 calls/day on top of the station's; adds a 5-day table). **Disabled by default**: when enabled it sends the home location rounded to 2 decimals to api.open-meteo.com (Wunderground: plus the key, to api.weather.com). The entity ids stay the same for both providers. Stale data goes unavailable. Feeds the Energy forecast bars when kWp > 0. Free tier is non-commercial, CC BY 4.0 attribution. |
| `wunderground` | Weather Underground personal station, read-only toward the house. **Both calls are off by default**: station download (api.weather.com, API key + station ID, every 60 s or more) feeds entities `pws.*` as a Climate input source; the **optional upload** (own switch) publishes your Climate input values to weatherstation.wunderground.com (never forecast or Wunderground values). Keys are masked and redacted from backups. |
| `climate` | Signal entities (summerMode, heatExpected, coldAhead, solarGain per facade, sunshine, warnings heat/frost/storm/stale) and supervisory heating zones (comfort/eco/away, schedule from time profiles, lead time, cold boost, summer lockout, window and presence). **Zone control is a dry run until switched live on `/climate`.** Shading preset generates managed rules (slat tilt for venetian blinds; sun-tracking tilt is not built). Never changes a thermostat's operating mode. |
| `derived` | Appliance entities, finish detector with calibration (from Advanced Ready). |
| `reports` | Aggregate entities (min/max/avg/delta/integral over a window) from the time-series recorder, usable in rules. |

## Environment variables

31 entries: 29 read by the plugin, `PLUGIN_ID` (generate-metadata.js only) and `KEEP` (test only).

| Name | Default | Purpose |
|---|---|---|
| `DATA_DIR` | `/data` | Data folder. |
| `HCU_PORT` | `9001` | HCU Connect API port. |
| `ADMIN_PORT` | `8820` | Admin server port. |
| `USER_PORT` | `8821` | User app port. |
| `HMIP_SYSTEM_EVENTS` | on (anything but `0`) | Set `0` to disable HCU system events. |
| `HM_RESYNC_MS` | `900000` | Full state resync interval. |
| `HM_EVENT_TIMEOUT_MS` | `300000` | Silence after which the push connection is treated as stalled. |
| `HM_LOG_EVENTS` | off | `1` logs raw HCU events. |
| `BUILD_DATE` | empty | Set by `build.sh`, shown on the Version tab. |
| `STARTUP_PROFILE` | off | `1` prints one `PROFILE` line with event-loop lag for the first 5 s. |
| `STARTUP_TEST_DELAY_MS` | `0` | Test hook: delay per service start. |
| `PERF_PROFILE` | off | `1` logs one `PERF evaluateAll` line a minute (passes, mean and max duration of the rules pass) at debug level. Diagnostics only. |
| `RECORDER_DISABLED` | off | `1` does not start the history recorder. |
| `RULES_DISABLED` | off | `1` does not start the rules runtime. |
| `RULES_TICK_S` | `20` | Rules scheduler tick, seconds. |
| `ARBITER_CAPTURE` | off | `1` writes `DATA_DIR/capture.ndjson` (command/state/echo timing). |
| `ARBITER_ECHO_WINDOW_MS` | per capability: shutter 180000, lock 30000, other 15000 | Overrides the echo window for all capabilities. |
| `ADMIN_ALLOWED_HOSTS` | empty | Comma-separated extra host names accepted by the admin Host check. |
| `USER_ALLOWED_HOSTS` | empty | Comma-separated extra host names accepted by the user-port Host check (also allowed: IP literals, `localhost`, `*.local`, the Let's Encrypt host name saved on `/tls`, and the DNS names of the certificate the user port currently serves). |
| `RECORDER_FLUSH_S` | `300` | Recorder write-buffer flush interval, seconds. |
| `RECORDER_MAX_MB` | `512` | Size cap of `timeseries.db`. |
| `SHELLY_POLL_MS` | `30000` | Shelly poll interval. |
| `FORECAST_BASE_URL` | `https://api.open-meteo.com` | Forecast API base URL. |
| `BACKUP_MAX_UPLOAD_MB` | `600` | Max size of an uploaded backup. |
| `BACKUP_MAX_UNCOMPRESSED_MB` | `4096` | Max uncompressed size when staging a restore. |
| `RESTORE_SELF_RESTART` | off | `1` lets a restore restart the process via `process.execve` (unverified on the HCU). Otherwise the restore applies at the next boot. |
| `ADVANCED_READY_CALIBRATION_MAX_MS` | `10800000` | Appliance calibration: max duration. |
| `ADVANCED_READY_CALIBRATION_WAIT_MS` | `86400000` | Appliance calibration: max wait. |
| `PLUGIN_ID` | `de.lueckel.advanced-controller` | Used only by `generate-metadata.js`. |
| `KEEP` | off | Only read by `test/fake-hcu-test.js` (see below). |

## Settings keys

Stored in the SQLite settings table (`advanced-controller.db`). Configured through the admin pages, not by hand.

`auth`, `setup`, `arbiter`, `backup`, `calendar`, `notify`, `rules`, `rules.lastEval`, `rules.running`, `hm.ignorePluginDevices` (default on), `hm.lockPins`, `hm.passkeyLocks`, `passkeys` (Face ID public keys, redacted from backups), `sigenergy`, `ecowitt`, `wunderground` (`apiKey` and `upload.stationPassword` are secrets), `forecast`, `forecast.cache`, `energy`, `energy.autoFilled`, `climate`, `climate.signalState`, `climate.autoFilled`, `climate.shading`, `ai`, `ai.aliasSalt`, `ui` (language, `{lang}`, default `de`), `backup.smb` (optional SMB copy; password masked and redacted from backups), `system.lastBackup`, `system.lastSmb`, `system.needsReentry`, `system.restoredFrom`.

## Admin pages (port 8820)

The UI starts in German; English is the second complete language (admin: language selector in the left rail; phone app: per user on the Account sheet; stored in settings row `ui`, `users.lang`). Every page in the table is German by default; the rules log rows are German in both languages (known gap, `UNIFIED_MODULE_DESIGN.md`). Navigation has two levels: 8 sections (Home, Devices, Automation, Climate, Weather, Energy, People, System) in the top row, the pages of the active section below (`NAV` in `lib/web/adminShell.js`). Every page has a `?` help button.

| Page | Purpose |
|---|---|
| `/` | Overview: needs-attention list, setup progress, KPIs, manual-override leases, command log. Links to `/setup` while a required step is open. The Meldungen (alerts) card lists battery, unreachable, window, weather, backup and HCU alerts with Fix, Show, Seen and Later; it only shows and never switches anything. |
| `/devices` | All devices: searchable list grouped by room (filter by name, type, unavailable). |
| `/log` | Log (Protokoll): rules, commands, system events (HCU connection, backup failures, restore, climate status) and the AI audit in one paged list; filters by day, source, rule, device, result and text; last error; CSV/JSON export (max 10000 rows, no command targets); retention 7/30/90/365 days; clear deletes rule log and events only. |
| `/groups` | Groups: several devices of one kind under one name (no locks), editor at `#new` / `#edit=<id>`, shows where a group is used. |
| `/variables` | Variables: named values (number, text, yes/no) that live only in this module; inline value edit (`POST /api/v1/variables/:id/value`, fires `variable.changed`), create/edit/delete with a type-change warning, where each is used; zone pause variables are managed by Climate (no delete). |
| `/schedules` | Schedules (time profiles): daily (clock or sunrise/sunset +/- minutes, weekdays), every N minutes, yearly, monthly (day or Nth weekday); where each is used; legacy `once` rows are read-only. |
| `/calendar` | Calendar and holidays: own entries, locked automatic school-holiday rows with a manual refresh, location (HCU or manual) with today's sunrise/sunset, holiday region, seasons. |
| `/password` | Admin password: set, change, turn off. |
| `/help` | Searchable help by topic plus glossary; texts are filled with this installation's values (`GET /api/v1/admin/help-context`, no secrets). |
| `/setup` | First-install wizard (five basic steps plus four further ones: language, weather links, notification links, ideas to get started; each step shows its status and can be put aside with Not now, stored in settings row `setup`): admin password (set, recovery link, turn off), HCU status (the token comes from the mounted `/TOKEN` file), device import option, first user, scheduled backups. Switches nothing on by itself (no live climate). |
| `/rules` | Regeln (German by default, English available): rules (triggers, conditions, actions, scenes, webhook triggers): separate Rules / Editor / Simulator / Log views (hash-routed); the list is one compact row per rule (on/off switch, issue chip, relative last-fired, hover Run) under category group headers, with page-header actions (JSON import, New rule), a shown-of-total count, search, category filter and sort (browser-stored choice), Form and Advanced JSON tabs, live readable summary and warnings, import/export/duplicate, import from the old Advanced Rules plugin (UI on `/migrate`), inline new variable, undo/redo, validation (one issues bar with jump-to-problem chips, translated messages), simulator (trigger chips, why-not line, manual-hold notes, opt-in live re-run without log entries), log filter for the open rule. |
| `/climate` | Heizung, four tabs with a status bar (mode chips, season, outside temperature, test/live; "Live schalten" only links to the settings tab). Übersicht: zone cards with 24 h curve and the decision log with hints. Zonen: Heizzonen (form, JSON under Erweitert). Wetter: Wetterquellen (the six weather inputs with live value and what each is needed for), Was das Wetter bedeutet (summer / heat / cold in words, plain threshold fields; raw JSON and signals table under Erweitert), Einstellungen: Testmodus (the explicit, confirmed switch "Thermostate steuern"; dry run is the default). Warning thresholds live on `/warnings`. |
| `/migrate` | Umzug aus alten Plugins (NAV System, Advanced): import rules from the old Advanced Rules plugin (JSON file, batches of at most 60 KB, imported rules arrive switched off, report with links to `/rules#rule=<id>`). Also takes the old plugin's SQLite database (`.db`, up to 16 MB, one upload to `POST /api/v1/rules/import-legacy-db`) and shows a manual list of settings from a picked `config.json` (read in the browser only). Uses `POST /api/v1/rules/import-legacy`; the `/rules` button links here. |
| `/integration-guide` | Integration bauen (NAV Devices, Advanced): a guide only. Shows an English prompt (built from the live code constants by `lib/web/integrationGuide.js`) that you paste into Claude together with a device's API documentation. GET only; nothing is installed, uploaded or executed, and there is no upload into the running system yet. |
| `/shading` | Beschattung: Hausseiten (inline editor: name, compass direction or degrees, shutters, thresholds, minimum durations, only when warm, not in a storm warning, slat tilt for venetian blinds when a chosen shutter reports one), Sonne an der Wand jetzt, Erzeugte Regeln (links to `/rules#rule=<id>`, skipped reasons in words; JSON under Erweitert). Saves through `PUT /api/v1/climate/facades`; the generated rules are created switched on. |
| `/forecast` | Forecast on/off (off by default), provider (Open-Meteo or Wunderground), interval, kWp (Open-Meteo only), 5-day table (Wunderground), save and test. German and English. |
| `/wunderground` | Weather Underground (German/English): status in words, own station (API key masked, station ID, fetch interval with the calls-per-day hint, Save and test showing the received values), optional upload with an explicit warning and its own switch (station key masked, Send a test). |
| `/warnings` | "Warnungen" (German/English): heat, frost, storm and stale-data warnings as cards with a three-state badge (off, watching, triggered), the reason in words, plain thresholds, the shared weather-source pickers, "test with a value" (switches nothing), "reset warning" and a "notify me" button that only creates a disabled rule. |
| `/sigenergy` | "Solar und Batterie": Sigenergy host/port/slave ids/poll interval, plain setup notes (Modbus TCP on, port 502, one reader at a time) and the sign convention (grid + = import, battery + = charging, house load = solar + grid - battery); read-only; last Modbus calls under Advanced. German by default, English available. |
| `/ecowitt` | Weather station (German/English): copyable setup values (host, path `/data/report/`, the real admin port, interval) with numbered WSView Plus steps, status in words (not set up / waiting / receiving / no fresh data; refreshes itself while waiting), masked PASSKEY form, last values with German names. |
| `/recording` | "Speicher" (Storage): recorder status, which values are recorded and how long they are kept (plain retention descriptions), summaries (Kennwerte) and the app's energy screen mapping. Vacuum and reset sit in a folded Advanced section. German by default, English available. |
| `/history` | "Verlauf" (History): SVG charts of recorded history with a legend line (line = average, area = minimum to maximum, gap = no data). German by default, English available. |
| `/mail-reports` | "Berichte per E-Mail" (Reports by e-mail), under Energy: opt-in daily and weekly summary to one stored address, preview and test buttons. Off by default; needs the mail server from `/channels`. |
| `/starter-ideas` | "Ideen zum Starten" (Ideas to get started), under Automation after Rules: four ready-made rules (weekly battery reminder, window open while heating, appliance finished, shutters at sunset) created with one click. Always saved switched off, id `starter-<key>`, category "Ideen zum Starten"; you enable them on `/rules`. Locks are never offered. Admin port only. |
| `/panels` | App pages (tiles, "Make visible") and people for the phone app. German/English. |
| `/appliances` | Washer and dryer alerts: finish detection from a power socket, stage in words, and a recording wizard at `/appliances?id=` that suggests thresholds (it only records, it switches and sends nothing). |
| `/shelly` | "Geräte hinzufügen": Shelly devices (name, type, address, outputs, room, password), connection test and health in words, "added" switch, remove with a confirm that names the consequences. Passwords are masked (`hasPassword`), blank keeps, a changed address needs the password again. German by default, English available. |
| `/hm` | "Schlösser": lock PINs (per lock, never shown again, `pinSet` only) and the "hide devices from other plugins" switch (default on). German by default, English available. |
| `/ai` | KI-Helfer (AI helper; German by default, English available): paste an answer from any AI, copy the prompt (with a sanitised entity catalogue), generate a draft (once the provider works), review, approve or reject drafts and requests from the user app. A status line (off by default) links to `/ai-settings`. Top card "Wofür ist das?" (open while the provider is off) explains uses, what is sent and the 5 setup steps. |
| `/tls` | HTTPS fuer die App (HTTPS assistant; NAV System): creates a local certificate authority (name-constrained, key deleted after signing) and the server certificate for the user port with `openssl`, shows the state, offers the CA download and the phone steps (iPhone, Android). A restart applies it if the port ran plain HTTP at boot (otherwise it is hot-loaded). A second card gets a Let's Encrypt certificate via ACME DNS-01 with the Cloudflare DNS API (own host name, Cloudflare access key stored as a secret, dry run by default; with auto-renew on a 6 h timer renews when fewer than min(30, lifetime/3) days are left and alerts admins on failure); a new certificate is loaded without a restart when the port already ran HTTPS; phones then need no profile. Two optional outbound calls, listed in `docs/flows.md` section 11. Admin port only. |
| `/ai-settings` | KI-Einstellungen (AI settings; NAV System): provider with Test connection and technical settings, limits and price, usage, chat allow-lists and active exceptions, weekly insights, the catalogue and the log. Same API routes as before; the key field has a hint where to get the key. Old `/ai#provider`-style links are forwarded here. |
| `/hcu` | HCU-Verbindung (HCU connection), read-only status page: connection in words (connected, not connected, waiting for the token), push or polling, last event and last full sync, event and device counts, entities from the HCU and how many are unreachable, plugin version and build date. No form, no script, no token or host. Firmware version is not shown. |
| `/channels` | E-Mail und ntfy (German by default, English available): ntfy server and recipients (keys never shown), recipient groups, SMTP provider presets, "Test connection" and "Send test email" (admin-triggered only). |
| `/push` | Handy-Mitteilungen (German by default, English available): people and their devices with a per-person test send, the event list (labels from the catalogue `event.<key>`) with rule templates that are always created disabled, HCU-offline minutes; VAPID contact, allowed push hosts and the public key sit under Erweitert. The private key and device endpoints are never shown. |
| `/system` | Backups, export, restore, system status, and the card "Kopie auf ein Netzlaufwerk" (optional SMB copy of secrets-free backups, off by default). |

Every admin page shares one shell (`lib/web/adminShell.js`): navigation rail (a drawer on phones), light/dark theme and a status bar fed by `GET /api/v1/admin/health` (behind the login like every `/api/*`; returns `items`, `bar`, `steps`, `passwordOn`, `userApp`, never secrets).

Other routes: `GET /health`, `GET /api/v1/admin/health`, `GET /api/v1/capture` (raw capture file, 404 unless `ARBITER_CAPTURE=1`), JSON API under `/api/v1/`.

## User app (port 8821)

- Per-user PIN login, guest view, per-user "My view" stored on the server.
- Published panels with tiles (devices, fixed values, scenes, automations); tablet grid layout.
- Scenes (rules with a manual trigger) and automation tiles.
- Alerts strip on Home ("Aktuelle Warnungen"): `GET /api/v1/app/alerts`, read-only, hidden for guests, users see only alerts of devices on tiles they can see plus weather, admins also system alerts; live via an `alerts` event; acknowledging stays on the admin Overview.
- Energy screen (settings key `energy`; grid power + = import, battery power + = charging) and Climate screen (mode selector, steppers, Resume, "Why is the room paused?").
- Face ID for unlocking (account sheet "Face ID", tile editor checkbox "Face ID zum Entriegeln nötig"): the admin flags a lock; unlocking it in the app then needs a Face ID check (WebAuthn, PIN re-check when adding a device), locking stays one tap, webhooks/API tokens/chat never unlock it, no PIN fallback. Needs the app opened over HTTPS with a host name (not an IP). Built, unverified on a real iPhone. No new environment variables.
- API tokens per user for Shortcuts and similar; "Siri and Shortcuts" section on the Account sheet.
- Users with role admin or user (not guests) can send a free-text request to the admin when the AI provider setting is on; it is stored as a draft request and never answered with ids.
- Web Push notifications (account sheet, signed-in users and admins only, never guests or API tokens): per device on/off, "Send test", and per-event opt-in (door unlocked, window open while heating, appliance finished, climate problem; admins also backup failed and home controller offline). Needs HTTPS: a certificate the phone trusts on the user port (`DATA_DIR/tls`); a self-signed certificate is not enough for service workers. iPhone and iPad need iOS 16.4 or newer and the app installed to the Home Screen. Admin page `/push` (VAPID key, allowed push hosts, per-user test, rule templates that are created disabled). No new environment variables; built, unverified on real devices or the HCU.
- Webhook endpoints: `POST /api/v1/app/webhook/:name`, `POST /api/v1/app/scenes/:tileId/run`.

## Security model

- Web Push sends AES-GCM encrypted payloads to the push services of the browser vendors (allowlist, https on 443, no redirects); the VAPID private key is a secret setting (`webpush.vapidSecret`) that is redacted from backups, and push subscriptions are not part of redacted backups.
- **Admin password is optional** and off until set. When off, anyone on the network can control devices; the admin page shows a banner. Setting a password shows a one-time recovery link. Failed logins lock out per remote address (5 attempts, 5 minutes). Login uses homematic-tools' synchronous scrypt, which blocks the event loop per attempt.
- **Host check on the admin port**: unknown host names get 421 (DNS rebinding). Allowed: IP literals, `localhost`, `*.local`, names in `ADMIN_ALLOWED_HOSTS`. The Ecowitt POST is exempt. The user port has the same check (names in `USER_ALLOWED_HOSTS` are added). Every admin response carries `X-Frame-Options: DENY`, `frame-ancestors 'none'` and `nosniff`; the dashboard asks before unlocking a door.
- **Proxy guards (no setting)**: the admin port refuses (403) any request carrying `cf-connecting-ip`, `cf-ray`, `x-forwarded-for` or `forwarded`, before the Host check, `/health` and the Ecowitt push. Guests (no PIN) are refused when any of those headers is present (login options hide guests, guest login 403, guest session 401). Lockouts are keyed by the socket address; the `Secure` cookie flag depends only on a TLS certificate in `DATA_DIR/tls`.
- **Webhooks never unlock by default**: a webhook rule with an unlocking lock action is skipped unless `webhooks.allowUnlock` is true. Failed device commands show only a generic reason on the user port.
- **User app**: PIN login with escalating lockout per user. Roles admin, user, guest. Session tokens carry scopes: admin/user `read, control, view, account`; guest `read, control`. A role or PIN change revokes the user's session tokens. Guests cannot run scenes or webhooks that unlock a door.
- **API tokens** (created on the Account sheet, shown once) have one of these scope sets: `read`; `read`+`control`; `trigger`.
- **`trigger` scope**: can only call the two token-only endpoints (webhook by name, run a scene tile). Bearer token only, cookies are ignored. It cannot press tiles, read state or use any other endpoint. Rate limit 10/min per token and 60/min overall. Responses contain no entity or rule ids. Webhook and scene runs still go through the rules runtime and arbiter.
- **AI drafts**: a draft (pasted or from the provider) goes through the normal rule/panel validators plus an extra policy; it is only stored, nothing runs until the admin approves. Drafts may not contain lock or email actions, webhook triggers or tiles linked to locks. The catalogue sent out contains names and aliases, no ids, values or locks (salt in `ai.aliasSalt`). **The provider is off by default** (settings key `ai`, empty URL, model and key). It can be switched on only when URL, model and API key are set and the admin password is on. Every provider call is written to `ai_audit`. A plain `http://` provider URL sends the key unencrypted.
- **Admin lock survives a DB fallback**: if `advanced-controller.db` does not open, the plugin runs from memory with the stored auth row carried over; if the file cannot be read at all, the admin is locked.
- **Uploaded backups**: an uploaded archive that is not marked redacted is stored as a full backup and stays behind the full-download gate.
- **Backups redact secrets by default** (lock PINs, AI provider key, Shelly and SMTP passwords, user PIN hashes and tokens, Ecowitt passkey, Wunderground API key and station key, ntfy keys, auth hash). Secrets are included only in explicit full backups and only if the admin password is on.
- **Secrets are stored in plain text in SQLite** (lock PINs, Shelly/SMTP passwords, ntfy keys). PINs and tokens of users are stored hashed. Do not expose the data folder.
- Both servers speak plain HTTP unless the user port has a certificate. Do not port-forward to the internet; use the router's VPN (see Remote access).

## Remote access

Remote access goes through the router's VPN, for example WireGuard on the FRITZ!Box. Connect the phone to the VPN and open the same LAN address as at home, `http://<HCU-IP>:8821/`. The plugin has no tunnel and makes no outbound connection for it.

- Over the VPN the admin page (8820) is reachable like at home, so keep the admin password on.
- Guests can sign in over the VPN (no PIN), so only give VPN access to people you trust on the home network.
- Installing the app to the Home Screen and Web Push need HTTPS: create the certificate on `/tls`, install its CA on the phone and reinstall the Home Screen app (new origin); they do not work over plain HTTP.
- A DNS name such as `*.fritz.box` needs `USER_ALLOWED_HOSTS` / `ADMIN_ALLOWED_HOSTS`.
- Never port-forward 8820 or 8821. The admin port refuses requests with proxy headers (403).

## Data files (`DATA_DIR`, default `/data`)

| Path | Content |
|---|---|
| `advanced-controller.db` | Config, rules, rule state, leases, users, panels, settings. |
| `timeseries.db` | History (raw, hour, day rollups). |
| `backups/` | Scheduled and manual backups (default: daily 03:15 home time, config only, 14 days). |
| `restore-staged/` | A staged restore, applied at next boot before the DB opens, with rollback. A `pre-restore-*` folder keeps the previous files. |
| `tls/` | Optional HTTPS files for the user port: `user-cert.pem` (server certificate followed by the CA = chain), `user-key.pem` (private key, mode 0600), `ca.pem` (public CA certificate, only for the local CA; a Let's Encrypt certificate has none), `acme-account.pem` (Let's Encrypt account key, mode 0600), `old-*/` (the previous set, newest one only; keeps one older private key, protect it like the current one). Never in backups. |
| `capture.ndjson` | Only with `ARBITER_CAPTURE=1`. |

## Run locally against a fake HCU

```
KEEP=1 node test/fake-hcu-test.js
```

Starts a fake HCU and the plugin with a temp data folder, runs the checks, then keeps running and toggles a lamp every 3 s. Ports: fake HCU 19101, admin http://127.0.0.1:18820/, user app http://127.0.0.1:18821/. Sign in to the user app as demo user **Anna, PIN 1234**. Ctrl-C to stop.

## Tests

- `npm test` runs 115 test scripts in sequence, all against fakes (no hardware, no network).
- Not in that chain: `node test/startup-profile.js [runs] [port]`, a measurement harness (open-to-ready, DISCOVER response time, max event-loop lag). `test/ai-fixture.js` is a shared helper, not a test.
- `test/climate-ported/*-test.js` are run through `test/climate-ported-test.js`, which is in the chain.

## Build and packaging

- `./build.sh`: runs `npm test`, generates the plugin metadata (`generate-metadata.js`: version from `package.json`, `hcuMinVersion` 1.4.7, **scope `LOCAL`**), writes `LICENSE` from homematic-tools, builds a `linux/arm64` image with `docker buildx --provenance=false`, saves `AdvancedController_<version>.tar.gz`. Needs `docker buildx` and `gh` (a GitHub token is passed to the build as a BuildKit secret because `homematic-tools` is a private git dependency).
- `Dockerfile`: base image `ghcr.io/homematicip/alpine-node-simple:0.0.1` (Node 22.15; a plain `node:*` image was rejected by the HCU in an earlier project), `apk add git samba-client` (`smbclient` for the optional SMB backup copy), `npm install --omit=dev`, exposes 8820 and 8821, `ENTRYPOINT node index.js de.lueckel.advanced-controller host.containers.internal /TOKEN`.
- `./build.sh --check`: after the build, runs the image without `/TOKEN` and asserts that `/health` answers on both ports, the container stays up for 5 s, and prints the HTTP status of `/` on both ports. **It has never been run**, and neither has the build itself in this project.
- Upload the tar.gz in HCUweb under Plugins.

## Known limitations and not built yet

From `UNIFIED_MODULE_DESIGN.md` section 14, "Not built yet":

- Sigenergy control path (needs a `controlEnabled` flag, a register allowlist, `mode`/`current` arbiter capabilities).
- Publishing entities to the Homematic app as virtual devices (deferred until a real-HCU check; devices offered to the HCU cannot be withdrawn).
- AI drafts: provider path is built but untried against a real provider or the HCU.
- Mail reports.
- Form editor for climate zones (the rules form editor handles condition groups, compare-with-another-value, recheck and value types itself; only unknown kinds and keys stay JSON-only).
- Docker build and install check on the HCU (`build.sh --check`).
- Two-ports and echo-timing spikes on the real HCU (commands are not sent from the diagnostic client by design).

Other known gaps from the same document:

- Manual-change detection is a heuristic; the HCU events have no origin field.
- The cold first rules pass can block the event loop for 100 to 300 ms on a fast Mac, longer on the HCU (unmeasured there).
- Admin login uses a synchronous scrypt (blocks the event loop per attempt).
- Restore self-restart via `process.execve` is unverified on the HCU.
- The "backup already ran today" marker is in memory only; a restart may repeat it once.
- Whether Apple Shortcuts accepts plain-HTTP LAN URLs is unverified.
- Service workers and "Add to Home Screen" need HTTPS (or localhost); plain HTTP limits PWA features.
- Whether one HCU plugin can expose two ports is unverified.
- No migration of data from the old plugins.
