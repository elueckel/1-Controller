# Variables, settings and secrets

Defaults and one-line purposes of the 31 environment variables are in `README.md` ("Environment variables"); the settings-key list is in "Settings keys". This file adds what those tables lack: who reads each, the risk, and where secrets are redacted. Verified against code: the env list matches `process.env.*` reads exactly (29 in `index.js` and `lib/`, plus `PLUGIN_ID` in `generate-metadata.js` and `KEEP` in `test/fake-hcu-test.js`). Build/image-only: `NODE_ENV=production` and `BUILD_DATE` (Dockerfile), `GH_TOKEN_FOR_BUILD` (shell var in `build.sh`).

There is no `.env` file, no cloud secret store and no client-side bundle: the browser code in `lib/web/app` and `lib/web/admin-static` contains no secrets and talks to its own origin only (CSP `connect-src 'self'` on the user port).

## Environment variables, by risk

All are server-side, set on the container (how to set them on the HCU is unverified, see `INSTALL-CHECKLIST.md`). None is a secret.

| Name | Read in | Risk if wrong or set in production |
|---|---|---|
| `ADMIN_ALLOWED_HOSTS` | `lib/web/admin.js` | Each listed name bypasses the DNS-rebinding Host check. Keep empty or only names you control |
| `USER_ALLOWED_HOSTS` | `lib/web/user.js` | Comma-separated host names accepted by the user-port Host check (421 otherwise), in addition to IP literals, `localhost`, `*.local`. Needed when the app is opened by a DNS name. The host name saved in `tls.acme.hostname` (Let's Encrypt card on `/tls`) is accepted without an entry here, and so are the DNS names of the certificate the user port currently serves (updated on certificate reload) |
| `RESTORE_SELF_RESTART` | `lib/core/backup.js` | `1` exposes `POST /api/v1/system/restart` and `process.execve` (unverified on the HCU) |
| `ARBITER_CAPTURE` | `index.js`, `lib/core/arbiter.js` | `1` writes `DATA_DIR/capture.ndjson` and serves it at `GET /api/v1/capture` (admin); contains entity ids, command targets, timing. Grows unbounded |
| `HM_LOG_EVENTS` | `index.js` | `1` logs every raw HCU event (device ids, states) to the plugin log |
| `STARTUP_PROFILE`, `STARTUP_TEST_DELAY_MS` | `index.js` | Diagnostics/test only. `STARTUP_TEST_DELAY_MS` busy-waits the event loop; never set in production |
| `PERF_PROFILE` | `lib/rules/runtime.js` | `1` times every `evaluateAll` (hrtime) and logs one line a minute (`[debug] PERF evaluateAll: N passes, mean x ms, max y ms`). Off by default; no data leaves the process, costs two hrtime calls per pass |
| `RULES_DISABLED`, `RECORDER_DISABLED` | `index.js` | Turn whole subsystems off (safe stop; rules silently stop acting) |
| `rules.logRetentionDays` (setting, not env) | `lib/rules/runtime.js` | Days to keep `rule_log`, `events` and `command_log` rows (default 30; the Log page offers 7/30/90/365; `PUT /api/v1/settings/rules`) |
| `RULES_TICK_S` | `lib/rules/runtime.js` | Scheduler tick; very low values load the HCU CPU |
| `ARBITER_ECHO_WINDOW_MS` | `lib/core/arbiter.js` | One value for all capabilities; too short creates false manual leases, too long hides real manual changes |
| `DATA_DIR` | `index.js`, `lib/web/panelsApi.js` | Location of every DB, backup and the TLS key. Must not be web-reachable and must persist (unverified on the HCU) |
| `ADMIN_PORT`, `USER_PORT`, `HCU_PORT` | `index.js` | Dockerfile only EXPOSEs 8820/8821; `HCU_PORT` is overridable for tests only |
| `HMIP_SYSTEM_EVENTS`, `HM_RESYNC_MS`, `HM_EVENT_TIMEOUT_MS` | `index.js` | Push vs polling behaviour; `0`/long values delay state |
| `RECORDER_FLUSH_S`, `RECORDER_MAX_MB` | `lib/history/recorder.js` | Disk use and data-loss window on crash (default flush 5 min, 512 MB cap) |
| `SHELLY_POLL_MS` | `ShellyConnector.js` | LAN polling load |
| `FORECAST_BASE_URL` | `ForecastConnector.js` | Redirects the location-bearing Open-Meteo request to that host (the Wunderground provider always uses api.weather.com) |
| `BACKUP_MAX_UPLOAD_MB`, `BACKUP_MAX_UNCOMPRESSED_MB` | `systemRoutes.js`, `backup.js` | Disk/memory-exhaustion caps for uploads and restore staging |
| `ADVANCED_READY_CALIBRATION_MAX_MS`, `_WAIT_MS` | `Calibration.js` | Appliance calibration bounds |
| `BUILD_DATE` | `index.js` | Cosmetic |
| `PLUGIN_ID`, `KEEP` | `generate-metadata.js`, `test/fake-hcu-test.js` | Build/test only |

Process arguments (not env): `argv[2]` plugin id, `argv[3]` HCU host, `argv[4]` token file (default `/TOKEN`). **The HCU auth token lives only in the file `/TOKEN`**, read once at start, held in memory, never logged, never written to the DB or a backup.

## Legacy import

- 16 MB cap on `POST /api/v1/rules/import-legacy-db`: a constant in `lib/web/legacyUploadRoutes.js`, no env var. Upload temp files live in `ac-legacy-*` under the OS temp dir and are removed after each request.
- Browser `sessionStorage` key `rd-legacy-report`: the last import report (rule names, notes, whitelisted settings values) until dismissed. No secrets.
- The old `config.json` is parsed in the browser only and never sent to the server; only whitelisted keys are read (`legacySettings` in `rules-model.mjs`), secrets in the file are ignored.

## Settings keys (table `settings` in `advanced-controller.db`)

Non-secret keys are configuration. Keys that contain secrets:

| Key / table | Secret fields | Stored as | Returned by API? | Redacted from backup? |
|---|---|---|---|---|
| `auth` | `hash` (scrypt), `recoveryTokenHash` (sha256) | hashes | `GET /api/v1/auth` returns `mode`/`pending` only | Yes, replaced by `{mode:'off', ..., redacted:true}`; a restore keeps the live row (re-read when applied at boot) |
| `hm.lockPins` | PIN per lock `deviceId` | **plain text** | `pinSet` boolean only | Yes, emptied |
| `passkeys` | list of `{id (credential id), userId, label, publicKey (SPKI PEM), alg, rpId, signCount, createdAt, lastUsed}` | public keys and metadata only (no private key exists on the server); treated as sensitive | `GET passkeys` returns id, label, dates for the signed-in user only; never a key | Yes, emptied (explicit entry in `redactConfig`, asserted in `test/backup-test.js`); a restored backup needs the credentials registered again |
| `hm.passkeyLocks` | list of lock entity ids that need Face ID to unlock | not secret (entity ids, admin-side only) | admin page data only; the app sees a `passkey` boolean per tile | No (kept) |
| `mailReports` | `to` (one e-mail address) | privacy-relevant, not a secret; plain text, returned by `GET /api/v1/mail-reports` | as stored | Yes (kept; not matched by the redaction regex) |
| `mailReports.last` | `daily`, `weekly` (date), `at`, `ok`, `code`, `error` (<= 200 chars, SMTP password scrubbed) | none | as stored | Yes |
| `notify` | `smtp.pass` | **plain text** | `pass:''` + `hasPass` | Yes (key-name rule) |
| `backup.smb` | `password` (SMB share login for the backup copy; off by default) | **plain text** | `password:''` + `hasPassword`; reused only while the host is unchanged | Yes (key-name rule, `settings.backup.smb.password`) |
| `system.lastSmb` | none: `{at, name, ok, code, error}` of the last SMB copy (error max 200 chars, password stripped) | plain | via `GET /api/v1/system/status` | No: not a secret |
| `ai` | `apiKey` | **plain text** | `apiKey:''` + `hasKey` | Yes (key-name rule) |
| `ai` (other keys, not secret) | `preset`, `auth` (`bearer`/`api-key`/`none`), `temperature`, `tokenParam`, `json`, `extraHeaders` (max 4; names that look secret, Authorization, Host, Cookie, Content-* are rejected: use the API key field), `timeoutMs` 5000-120000, `minimise` (`names` default: names and rule structure only; `states`: also current values of what a rule reads, needed for Explain on the simulator; `log`: also rule log rows you pick and weekly counts; each feature declares the level it needs in `lib/ai/policy.js`; never sent at any level: lock PINs, keys, user names, ids, e-mail addresses), `limits` (`perHour` 10, `perDay` 40, `perActorHour` 10), `price` (per 1M tokens), `insights` (weekly insights on, needs `minimise:'log'`), `insightsPush` (push event `ai.insights`) | no | all returned as saved | n/a |
| `ui` | `lang` (`de` default, `en`): household language of the module. Never read from the browser. Per-user override: column `users.lang` (NULL = household), set via `PUT /api/v1/app/lang` | plain | `GET/PUT /api/v1/settings/ui` | No: not a secret |
| `setup` | `skipped`: list of setup-wizard step ids the owner put aside (`password`, `hcu`, `import`, `user`, `backup`, `household`, `weather`, `notify`, `ideas`; max 10). Not a secret. `GET/PUT /api/v1/settings/setup` (admin port, JSON only). It never marks a step done: `done` is computed from live state. |
| `ecowitt` | `passkey` (station id) | plain text | masked (`passkeyMasked`) | Yes (key-name rule) |
| `tls.acme` | `hostname ''`, `cfApiToken ''` (Cloudflare access key, secret), `staging true` (dry run: nothing installed), `autoRenew false` (on: the 6 h timer renews, `docs/cron.md`), `last {at, ok, code, staging, detail}`, `lastAlertAt` (ms of the last expiry push, no secret) | plain text | `GET/PUT /api/v1/tls/acme`: only `hasToken`; a blank key in a PUT keeps the stored one, `clearToken:true` removes it; the key is sent only in the Cloudflare `Authorization` header | Yes (`cfApiToken` matches the key-name rule; `test/backup-test.js` pins `settings.tls.acme.cfApiToken`) |
| `wunderground` | `apiKey` (read key), `station{enabled false, stationId, pollIntervalSec 300 (min 60)}`, `upload{enabled false, stationId, stationPassword, intervalSec 300 (min 30)}` | plain text | `GET/PUT /api/v1/wunderground[/settings]`: only `hasApiKey` / `hasStationPassword`; a blank secret in a PUT keeps the stored one | Yes (`apiKey` and `stationPassword` match the key-name rule) |
| `ai.insightsLast` | last weekly AI summary: `ts`, `period{from,to}`, `summary`, `points[]`, `model` | plain | no | No: not a secret (AI-generated text about the house; contains names only as redacted) |
| `ai.aliasSalt` | salt | plain | no | No: not a secret (only keeps aliases un-guessable across houses) |
| `ai.chat` | `enabled` (false), `intents` (`tile`,`variable`,`skip`,`climate`), `variables` (`[{id, values}]`, max 20, never `climate-pause-*`), `skipRules` (max 50, never lock or alert rules), `skipCategories`, `logText` (message text in the audit for 7 days) | plain | no | No: not a secret |
| `remote` | legacy row of the removed tunnel feature (was `tunnel.token`) | **plain text** | no longer read; deleted at startup (`index.js`) and, in old backups, still redacted by the key-name rule | Yes (key-name rule, `settings.remote.tunnel.token`) |
| `webpush` | `vapidSecret` (VAPID private key, base64url) | **plain text** | never; `publicKey`, `subject`, `hosts`, `hcuOfflineMin` are returned | Yes (key-name rule, `settings.webpush.vapidSecret`); a restore then regenerates the keys and drops all devices |
| table `push_subscriptions` | `endpoint` (capability URL), `p256dh`, `auth` | **plain text** | never (the app sees only label and status) | Yes (rows deleted) |
| table `shelly_devices` | `password` | **plain text** | not returned | Yes (`UPDATE ... password=''`) |
| table `push_users` | `key` (blank for rows linked to an app user via `user_id`) (ntfy topic = subscribe secret) | **plain text** | `hasKey` only | Yes |
| table `users` | `pin_hash` | scrypt hash | never | Yes (set NULL) |
| table `user_tokens` | `token_hash` | sha256 of token | token shown once on creation | Yes (rows deleted) |

Other keys (`webhooks` = `{allowUnlock}` default false, `arbiter`, `backup`, `calendar`, `rules`, `rules.lastEval`, `rules.running`, `rules.skips` (list of rule/category exceptions `{id, ruleId|category, from, until, by, createdAt}`; no secrets), `hm.ignorePluginDevices`, `sigenergy`, `forecast` (`{enabled false, provider 'open-meteo'|'wunderground' (default open-meteo, unknown value: 400), intervalMin (Wunderground: at least 60), staleAfterMin, timeoutMs, pv}`; the Wunderground forecast reads the key from `wunderground.apiKey`, it stores none of its own), `forecast.cache` (`{provider, fetchedAt, fc}`; a cache of the other provider is ignored), `energy`, `energy.autoFilled`, `climate`, `climate.signalState`, `climate.autoFilled`, `climate.shading`, `climate.learn` (`{zones:{[zoneId]:{phases:[{at,band,rateKh,dT,min}],latch:{forMs,leadMs}|null}}}`, learned heat-up rates; written when a phase completes, when pre-heating starts, on reset and on zone delete; zone JSON field `learnLead` default false), zone JSON field `reference` (`null` = off, or `{entityId, maxK 2, baselineK 0, smoothMin 30, always false}`; compensation state is memory only, no setting row), `system.*`) hold no secrets. `sigenergy` and `forecast` hold a LAN host and the home location respectively (privacy-relevant, not credentials). `calendar` holds the home location and time zone.

Redaction mechanics (`lib/core/backup.js` `redactConfig`, applied to the snapshot copy only, then `VACUUM`):

- Explicit: `auth`, `hm.lockPins`, `passkeys`, tables `shelly_devices.password`, `users.pin_hash`, `user_tokens`, `push_users.key`, `push_subscriptions`.
- Generic: any JSON key under `settings` whose name matches `/(pass(word|key)?|secret|token|api[_-]?key|pins?)$/i` is blanked. **A new secret setting must use such a key name or be added explicitly**, otherwise it leaks into redacted backups.
- Full backups (`-full-`) skip redaction: allowed only when the admin password is on; downloadable only while it is on; uploaded unredacted archives are stored as `upload-full`.
- Tests check redaction by byte search (`test/backup-test.js`).

## Where secrets could still leak

- Plain-text SQLite file `DATA_DIR/advanced-controller.db` and its WAL; any copy of `DATA_DIR`; full backups.
- `GET /api/v1/ai/catalogue`, `POST /api/v1/ai/prompt` (admin) return names only, no secrets.
- Logs: failed admin login logs the remote address; Ecowitt passkeys are masked; the AI provider key is scrubbed from error text (`provider.js`); the HCU token is never logged. Rule/command logs hold entity ids and values, not credentials.
- `TLS`: files under `DATA_DIR/tls/`: `user-cert.pem` (chain), `user-key.pem` (private key, 0600), `ca.pem` (public), `old-*/` (previous set), `acme-account.pem` (Let's Encrypt account private key, 0600, created on the first run, never returned by a route). Not in settings and **never in backups** (backups contain only `config.db`, `timeseries.db`, `manifest.json`; `backup-test` pins it). After a restore on new hardware, create the certificate again on `/tls`.
- A plain `http://` AI provider URL sends the API key unencrypted; the ntfy and SMTP traffic depends on the configured server.
- `build.sh` passes `gh auth token` to Docker as a BuildKit secret; it is not baked into layers (see Dockerfile comments).

## Rotation

| Secret | How to rotate |
|---|---|
| Admin password | Set a new one on `/` (two-step, new recovery link); this signs everyone out |
| User PIN | Admin edits the user, or the user `PUT /pin`; revokes sessions |
| User API token | Revoke on the Account sheet, create a new one |
| Lock PIN | `/hm` page |
| Shelly / SMTP / AI key / ntfy key | Re-enter on the respective page (blank keeps the old one; changing the AI host forces re-entry of the key) |
| Ecowitt PASSKEY | "Forget station" in the Ecowitt settings clears it; pushes are ignored until a new PASSKEY is entered |
| HCU token | Issued/rotated by the HCU; replace `/TOKEN` and restart |

## Pre-go-live checklist

- [ ] Admin password set, recovery link stored elsewhere than the HCU
- [ ] `ADMIN_ALLOWED_HOSTS`, `ARBITER_CAPTURE`, `HM_LOG_EVENTS`, `STARTUP_TEST_DELAY_MS`, `RESTORE_SELF_RESTART` at their defaults unless deliberately set
- [ ] `DATA_DIR` persisted and not reachable; `tls/` present if the user port should be HTTPS
- [ ] AI provider off unless needed; if on, `https://` URL
- [ ] Forecast off unless wanted (sends rounded location)
- [ ] Redacted backup downloaded and restore rehearsed on a copy
- [ ] No full backup left in `backups/` that is not needed
