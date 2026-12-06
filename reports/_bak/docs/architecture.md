# Architecture

Source of truth is the code. Where a sibling doc already covers a topic this file links instead of repeating: `README.md` (features, env table, settings keys, build), `INSTALL-CHECKLIST.md` (first install on a real HCU), `UNIFIED_MODULE_DESIGN.md` (design background, status log, section 15 "Planned next").

## What it is

One Homematic IP HCU Connect-API plugin (Node 22, `node:sqlite`, one runtime dependency besides `ws`: the private `homematic-tools` git package for scrypt/session helpers, design CSS, SMTP, legal text). It replaces seven older plugins. A single process runs a core (entity registry, state store, command arbiter), connectors, feature modules (rules, climate, history, panels, AI drafts) and two HTTP servers. Not a git repo; no CI. **Nothing has run on a real HCU yet**; everything is verified against a fake HCU (`npm test`).

Key assumptions: single household, LAN only, one admin, one HCU. No multi-tenancy. No internet exposure by design (remote access goes through the router's VPN, see below).

## Stack

| Layer | What | Where |
|---|---|---|
| Runtime | Node 22.15 on `ghcr.io/homematicip/alpine-node-simple` (arm64) | `Dockerfile` |
| Entry | `node index.js <plugin-id> <hcu-host> <token-file>` | `index.js` |
| HCU link | WebSocket `wss://<host>:9001`, header `authtoken` from `/TOKEN`, `rejectUnauthorized:false` (self-signed HCU cert) | `lib/connectors/homematic/HcuConnector.js` |
| Storage | `advanced-controller.db` (config, rules, leases, users, panels, AI drafts, audit) and `timeseries.db` (history), WAL, 15 append-only migrations (15 adds `events` log and `alert_state` ack/snooze) | `lib/core/db.js`, `lib/history/store.js` |
| Core | registry, bus (`EventEmitter`), arbiter, calendar/astro/holidays, variables/groups, notify, users, hysteresis, backup | `lib/core/` |
| Connectors | hm, shelly, sigenergy, ecowitt, wunderground, forecast, climate, derived (appliances), reports (aggregates) | `lib/connectors/`, `lib/climate/`, `lib/history/aggregates.js` |
| Integration guide | `/integration-guide` (admin, GET only): shows a prompt for Claude built from live constants (`lib/web/integrationGuide.js`); nothing is installed, uploaded or executed. | `lib/web/integrationGuide.js` |
| Features | rules (`lib/rules`), climate, history, panels (`lib/panels`; `starter.js` builds per-room drafts, never published), AI drafts (`lib/ai`) | `lib/` |
| Web | admin server (8820) and user server (8821); static PWA in `lib/web/app`, admin modules in `lib/web/admin-static`; every admin page is built by `shell()` in `lib/web/adminShell.js` (two-level navigation: a sticky top bar with 8 sections (`nav.<group>`, icon plus label, `aria-current="true"` on the active one) and a navy rail with the pages of the active section, advanced pages under an Advanced sub-heading, all groups shown on phones/unknown pages; chrome text comes from the i18n catalogue in the household language; pure helpers `helpButton`, `fold`, `needsSetup`, `emptyState`, `whoCanSee`, `field` are exported for pages; local CSS layer `admin-static/admin.css` with light/dark tokens, no external fonts or hosts) and the status bar comes from `lib/web/adminHealth.js` (which also holds the pure `todayLines()` and `nextSteps()` behind the Home cards "Heute" and "Als Nächstes"; `createAdminServer` takes the optional `energy` module for the energy sentence) via `GET /api/v1/admin/health`; `/setup` (`setupPage.js`, `admin-static/setup.mjs`) is the first-install wizard and `/climate` forms live in `admin-static/climate.mjs`; forms on every admin page share one layout system in `admin.css` (`.fgrid` grid of `.field` cells with the label above the control, `.field-inline` for checkboxes, `.actions` button row, `.card-head`, `.hint`, `.fsec` sections, `.empty` states; 36 px controls, 44 px on touch) | `lib/web/` |

## Process and startup

1. Staged restore (if any) is applied, DBs open (fallback: in-memory DB that carries the stored `auth` row over, or `auth.mode='locked'` if the file cannot be read).
2. Both web servers listen on `0.0.0.0` **before** the token is read.
3. `readToken()` waits forever for `/TOKEN` (never exits). Then the HCU connector connects, answers READY/DISCOVER (empty device list: the plugin owns no virtual devices), and only after the first DISCOVER_RESPONSE (1 s fallback) starts services one per timer turn: recorder, appliances, aggregates, shelly, sigenergy, ecowitt, forecast, climate, rules, backups. Climate and rules `ready()` run after the first full system state.
4. `unhandledRejection` / `uncaughtException` are logged, never fatal.

## Entities and commands (the central rule)

```
connector -> registry.sync() -> state store -> bus 'state.changed'
                                                 |-> rules engine, climate, recorder, SSE hubs
writer (admin UI, user tile, rule action, climate zone, scene, webhook)
   -> arbiter.command({source, actor, ...}) -> router -> connector.send()
```

- Every write to a device goes through `Arbiter.command` (`lib/core/arbiter.js`): validates entity/capability/value, logs to `command_log`, honours manual-override leases, registers an expected echo. Sources: `manual`, `scene`, `rule`, `climate`, `ai` (priority 100/60/50/40/10). `ai` exists in the arbiter but nothing in `lib` issues it (drafts are inert), so it is reserved.
- Only `hm` (switch, dimmer, colour, shutter, lock, heating-group setpoint) and `shelly` (switch) have a `send`. `sigenergy`, `ecowitt`, `forecast`, `climate`, `reports` are read-only/derived: the router rejects commands to them.
- Manual changes are inferred by a timing heuristic (an unexplained state change = manual, takes a lease, default 120 min). HCU events have no origin field.
- Lock commands carry the per-device PIN from `settings.hm.lockPins` (`commands.js`).

## Two HTTP servers

| | Admin `:8820` | User app `:8821` |
|---|---|---|
| Protocol | plain HTTP always | HTTPS iff both `DATA_DIR/tls/user-cert.pem` and `user-key.pem` exist and form a valid pair (checked at boot with `createSecureContext`; else HTTP plus a warn row `tls.invalid`) |
| Auth | optional single password, cookie `ac_session` (in-memory sessions, 30 d); **off until set** | per-user PIN, cookie `ac_user` or `Authorization: Bearer` token (hashed in DB) |
| Reach | everything: entities, commands, rules, climate, connectors, AI, backups, users/panels | `/health`, exact-name static PWA files, `/api/v1/app/*` only |
| Browser defences | Host check (421), JSON-only content type on `/api/`, 64 KB body cap, `SameSite=Lax` | CSP, `nosniff`, no-referrer, JSON-only content type except two bearer-only routes (user port) and two raw octet-stream admin routes (backup upload, `POST /api/v1/rules/import-legacy-db`; own `auth.allowed`, octet-stream required), never answers CORS preflight |
| Unauthenticated exceptions | `/health`, `/login`, `/logout`, `/reset/<token>`, `POST /ecowitt` and `POST /data/report*` (always 200), `GET /api/v1/auth` is behind login once a password is on | `/health`, `GET login-options`, `POST login`, `POST logout` |

i18n: German is the default language, English second. `lib/core/i18n.js` (server) and `lib/web/app/i18n.mjs` (browser) hold the same `t`/`tn`/formatters (`test/i18n-test.js` checks parity); the catalogues `lib/web/app/i18n-de.mjs` / `i18n-en.mjs` are `export default <strict JSON>;` files shared by both sides (one copy; Node strips the wrapper). Formatters never use Intl locale data (ICU may be English-only), only `formatToParts` plus manual formatting. The language comes from settings row `ui` and `users.lang`, never from the browser. The admin port serves an allowlist of `lib/web/app` files under `/app/<name>` (behind the admin login) so admin modules can import them.

App i18n boot (user port): `app.mjs` picks the language from `GET me` (`lang`, user override else household) or `GET login-options` (household), imports `./i18n-<lang>.mjs` on demand, falls back to the other catalogue if it fails, and never reads `navigator.language`. `vm.mjs`/`views.mjs` stay DOM-free and call `t()` of the shared `i18n.mjs` (module state set at boot, so tests call `setMessages` first). The service worker pre-caches `i18n*.mjs`, `icons.mjs` and `help-index.mjs`. Texts written by the server stay English for now (`docs/flows.md` section 14).

Details: `lib/web/admin.js`, `lib/web/auth.js`, `lib/web/user.js`, `lib/web/userApi.js`, `lib/web/appStatic.js`.

## Auth and trust boundaries

Boundaries (numbered for reference in `flows.md`):

1. **Browser / phone / script -> admin server.** Trust = network position + optional password. With the password off, anyone who can reach port 8820 controls the house (banner shown). No CSRF token; protection is the Host check, JSON-only content type, `SameSite=Lax`.
2. **Browser / phone / Shortcuts -> user server.** Trust = PIN-derived session or API token, role, scopes (`permissions.md`). Guest login needs no PIN.
3. **Ecowitt gateway -> admin port.** Unauthenticated by necessity; Pushes are ignored (still answered 200) until a PASSKEY is entered on the Ecowitt admin page; a wrong PASSKEY is ignored; per-source-address rate limit plus a 5 s gap. The values feed Climate and rules (so they can indirectly lead to heating or shutter commands via those features), which is why a configured PASSKEY is now required. The PASSKEY is an identifier, not strong authentication.
4. **Plugin -> HCU** (`wss` 9001, token file, certificate not verified). The HCU token grants whatever the Connect API allows; the plugin sends only the endpoints in `commands.js` plus `refreshSystemState` and `sendUserMessage`.
5. **Plugin -> LAN devices:** Shelly HTTP (Basic/digest with one shared password), Sigenergy Modbus TCP (read function codes only used; write primitives exist but no caller).
5b. **Uploaded SQLite file -> plugin (untrusted).** The old plugin's `.db` (`/migrate`, `flows.md` section 18) is stored in a temp dir with mode 0600, opened read-only with `trusted_schema=OFF` and read with fixed SELECTs only; views are refused; the secret and runtime tables are never read; the directory is deleted after every request. Its content is validated like the JSON import.
5c. **Phone -> user port: WebAuthn (Face ID) for unlocking flagged locks** (`lib/core/passkeys.js`, node:crypto only). The browser's assertion is untrusted input: parsed with a minimal CBOR decoder (types 0-5, definite lengths, depth <= 8, 4 KB) and verified against the stored public key; the challenge is in memory (a restart drops it, which fails closed), single use, 120 s and bound to user, session, tile and purpose. rp id = the request host name (HTTPS, a DNS name, not an IP). The admin port is not part of this boundary and stays allowed to unlock. Details: `flows.md` section 6.
6. **Plugin -> internet (all optional, off by default; the authoritative list is `docs/flows.md` section 11):** Open-Meteo and Wunderground forecast (`api.weather.com`), Wunderground station download (`api.weather.com`) and optional upload (`weatherstation.wunderground.com`, publishes your measured values), Web Push services (allowlisted), SMB host on the LAN, openholidaysapi.org (manual admin refresh only), Let's Encrypt ACME (`acme-staging-v02.api.letsencrypt.org` by default, `acme-v02.api.letsencrypt.org` only with staging off; admin "Get certificate" on `/tls`) and `api.cloudflare.com` (DNS-01 TXT record, the Cloudflare access key in the Authorization header; allowlist on every URL incl. ones the CA returns), ntfy server (default `https://ntfy.sh`, rule `push` action), SMTP server (rule `email` action and opt-in daily/weekly reports to one stored address), AI provider (`/chat/completions`, off by default, admin button only: Generate or Test connection; configurable request profile, keyless only for an own-network host).
7. **Disk:** `DATA_DIR` holds secrets in plain text (lock PINs, Shelly/SMTP passwords, ntfy keys, AI key). Backups are the egress path and redact by default.
8. **AI / external assistant -> draft store.** Pasted or provider text is untrusted data; it becomes a disabled rule or unpublished panel only after an admin approves. Explain, review and weekly-insights answers are schema-parsed text shown with `textContent`, never executed; "Create draft with this fix" only makes a pending draft (`lib/ai/assist.js`, no device, run or store-write access).

## Known risks and assumptions (each backed by code)

- B5 (SMB copy): optional backup copy to a LAN share via `smbclient` (`samba-client` in the Dockerfile), off by default. Only redacted archives leave the box; the share password is stored in plain text like other secrets (masked in the API, redacted from backups). It is one more outbound target (`docs/flows.md` section 11). Never run against a real share yet: tests use `FakeSmbClient`.


- Admin password optional and off by default (`auth.js` `mode:'off'`). Recovery link is the only way back if forgotten; `GET /reset/<64 hex>` switches protection off entirely.
- Admin login uses `scryptSync` (blocks the event loop per attempt; node_modules/homematic-tools `webAuth.js`). Lockout is 5 failures / 5 min per remote address (the socket address).
- Admin sessions are in memory: a restart signs the admin out. Admin cookie has no `Secure` flag (plain HTTP).
- User lockout state, webhook rate-limit windows and the "backup ran today" marker are in memory only; a restart resets them.
- Guest = anyone who can reach port 8821 when a `guest` user exists (no PIN). Guests have `read`+`control` scopes and see tiles with `visibleTo: everyone`.
- A `trigger` token can fire any rule that has a matching `webhook` trigger name; role is not checked against what that rule does (only scene runs and presses block unlocking rules for guests, and guests cannot hold tokens).
- HCU certificate is not verified (`rejectUnauthorized:false`); acceptable on a local container link, wrong elsewhere.
- Admin `POST /api/v1/commands` accepts caller-chosen `source`, `priority`, `respectOverride` (it can override leases). Intentional for the admin.
- Shelly `host` and Sigenergy `host` are admin-supplied; the Shelly "test" endpoint makes requests to any host the admin types (admin-only SSRF surface).
- Secrets are plain text in SQLite; only backup redaction and API masking protect them (`variables.md`).
- Web Push adds one outbound call type (allowlisted push hosts, https 443, no redirects, 10 s timeout, never reading bodies). The VAPID private key is stored in `settings.webpush` (plain text, redacted from backups): a redacted restore regenerates it and all devices must re-register; the key must not be rotated casually.
- AI chat keeps history and confirmation cards in memory only (a restart drops them, which fails safe) and sends the tile states a person can see to the external provider at levels `states`/`log`. Its commands run as `manual`; the safety rests on the server-written card, the re-authorization at confirm time and locks being excluded.
- Let's Encrypt card on `/tls` (`lib/core/acme.js`, node:crypto only, no dependency): see `flows.md` 11d. The Cloudflare access key (`tls.acme.cfApiToken`) is a plain-text secret setting, redacted in backups, masked in the API (`hasToken`), never logged; give it only Zone: Zone: Read and Zone: DNS: Edit on one zone. The account key `tls/acme-account.pem` (0600) is never read by a route or backup. The host name becomes public in CT logs. Staging is the default and installs nothing. `tls.install` is the shared install step (previous pair into `old-*`).
- Certificate hot reload: `index.js` keeps the user `https.Server` handle and calls `setSecureContext` (`tls.reloadInto`) after a local-CA generate or ACME install; only when the port was HTTPS at boot. A refused pair keeps the old context. The 6 h timer also runs `tlsRoutes.renewTick` (flows 11d step 10).
- HTTPS assistant (`/tls`): spawns the `openssl` binary (image dependency, owner-approved) with fixed argument arrays and no shell, only validated names reach the config file; the CA key is created in a 0700 temp dir and deleted right after signing; the CA is name-constrained to the entered addresses; `user-key.pem` is 0600 and never returned by any route or backup; `old-*/` keeps one previous key. The CA download is served over plain HTTP on the admin port (trust on first use), mitigated by the SHA-256 shown on the page and under More Details of the iPhone profile. No HSTS. A crash between the file renames can leave a mismatched pair; the boot check falls back to HTTP. Restart is manual in HCUweb unless `RESTORE_SELF_RESTART=1` (unverified on the HCU).
- Docker build never run; build needs a GitHub token as a BuildKit secret.
- Raw upload routes (`system/backups/upload`, `rules/import-legacy-db`) use `auth.allowed`: allowed only with the password off, or on with a session. `locked` (DB fallback) and any unknown mode deny with 401 (audit M1); everything else answers 503 there.
- ntfy: delivery errors are stored as class/code plus host only (never `err.message`, which can hold the topic key), key and server URL are masked in the text, the call has a 10 s timeout and `redirect: 'error'`, the key is URL-encoded. `push.serverUrl` must be http(s) without userinfo, query or fragment; `http:` stays allowed for a LAN ntfy server (key travels in clear text there; no UI warning yet) (audit M3, L24).
- SMB `ls` parsing in `homematic-tools` uses a backtracking regex; `smbExecFile` in `backup.js` drops stdout lines over 512 characters and refuses output over 256 KB before the library parses it (audit M4). A linear parser upstream would still be better.
## Weather area (Phase 3)

- Admin nav section Weather: `/ecowitt` (local push, `lib/connectors/ecowitt`), `/forecast` (`lib/connectors/forecast`: Open-Meteo default or Wunderground 5-day provider, one at a time, same entity ids), `/wunderground` (`lib/connectors/wunderground`: station download entities `pws.*`, optional upload), `/warnings` (`lib/web/warningsRoutes.js`: heat, frost, storm, stale warners from `lib/climate/weather/*`, settings `climate.warnings`; the "notify me" button only creates a disabled rule).
- Weather values reach Climate only as registry entities chosen on the weather-source pickers; an empty input falls back to the forecast for outdoor temperature, solar radiation and wind speed. Wind direction is averaged as a circular mean. Climate is split into `/climate` (Heizung, zones, dry run by default) and `/shading` (Beschattung: facades, generated rules, slat tilt).
- All outbound weather calls are off by default and listed in `docs/flows.md` section 11; the Ecowitt cloud is not built (local push only).

## Remote access (router VPN) and proxy guards

`/hcu` (`lib/connectors/homematic/routes.js`) is a read-only, server-rendered status page fed by `getStatus().hm` (`HcuConnector.status()`): a fixed list of fields, never the token or host. Remote access is the router's VPN (WireGuard on the FRITZ!Box): the phone opens the same LAN address as at home. The plugin has no tunnel and makes no outbound connection for it. Guards without any setting (`PROXY_HEADERS`/`viaProxy` in `lib/web/admin.js`): the admin port refuses (403) any request carrying `cf-connecting-ip`, `cf-ray`, `x-forwarded-for` or `forwarded`, first, before the Host check, `/health` and the Ecowitt push. Guests (no PIN) are refused when any of those headers is present (login options hide guests, guest login 403, guest session 401). Lockouts are keyed by the socket address. `Secure` cookies depend only on a TLS certificate (`DATA_DIR/tls`). Over the VPN the admin port is reachable like at home, so keep the admin password on; never port-forward 8820 or 8821.

## System log (`/log`)

- The `events` table (`lib/core/events.js`) holds system rows: structured `code` + non-secret `params` (translated in the browser from `log.code.<code>`, English `text` as fallback) written by `log(text, level, {code, params})` in `index.js` (hcu.connected, hcu.lost, backup.failed, smb.failed, restore.applied, climate.status, log.cleared) plus every warn/err log line. Identical rows within 60 s are stored once. Callers must never pass secrets.
- `lib/web/logQuery.js` merges `rule_log`, `command_log`, `events` and `ai_audit` read-only into one ordered, paged list; `lib/web/logRoutes.js` serves the page, query, export and clear (admin port only). Clear touches `rule_log` and `events`; `command_log` and `ai_audit` are the lock/AI audit trail and stay. Retention is `rules.logRetentionDays`, applied to `rule_log`, `events` and `command_log` (Arbiter `logKeepDays`).

## Alerts centre (Home)

- `lib/core/alerts.js` derives alerts live on a 60 s tick from the registry, climate signals, backup and HCU status (battery, unreachable, window open, weather warnings, backup/SMB failed, HCU offline, long manual holds, climate problems). Only first-seen, acknowledged and snoozed state is stored (`alert_state`). It is read-only: it never calls `arbiter.command` or `release` (pinned by `help-test` and `alerts-routes-test`). Started as the `alerts` step in `index.js`, stopped on SIGTERM.
- `lib/web/alertsRoutes.js` (admin port only): list, ack, snooze, settings (`alerts` row, API only). The Overview card (`#alerts`) is an empty shell: `/static/alerts.mjs` fetches the list and builds the rows with `textContent`, so no device name is in the server HTML. The alert count adds a `chip.alerts` status chip. `battery.low` pushes go to the admin role only (`docs/emails.md`).

## Help layer (admin)

- Index: `lib/web/app/help-index.mjs` (strict JSON, shared with the user app files; served to the admin under `/app/help-index.mjs`). One entry per id: `page`, `anchor`, `fields`, `related`, `audience`. Page entries are `page.<group>.<page>` (the same key `adminShell` puts in the `?` button's `data-help`), plus `page.unknown` and `page.help`; topic entries (`backup.smb`, `password.admin`, ...) are free ids. Texts live in the catalogues as `help.<id>.title/short/long` (German and English), glossary as `glossary.<term>.term/def`. `test/help-test.js` pins entries, texts, related ids, anchors and the allowed placeholders in `long`/`short`.
- UI: `admin-static/help.mjs` (imported by `shell.mjs`) opens a popover `#ac-pop` for any `[data-help]` click (title + short text + More), More opens the drawer `<aside id="ac-help">` (long text, related topics, link to `/help#<id>`; Esc closes, focus returns). `text` only via `textContent`.
- Context: `GET /api/v1/admin/help-context` (`helpContext` in `adminHealth.js`) fills `{userAppUrl}`, `{backupAt}`, `{retentionDays}`, `{smbTarget}`, `{timeZone}`, `{version}`. It picks fields explicitly and never carries a password, token, PIN or key; `test/help-test.js` byte-searches seeded fake secrets.
- Page: `GET /help` (`helpPage.js`, not in NAV, linked from the rail footer) with search, topic list (`help-page.mjs`) and a server-rendered glossary.
- NAV energy group: `/sigenergy`, `/history`, `/mail-reports` ("Berichte per E-Mail", `lib/web/mailReportsRoutes.js`), `/recording`. Still 8 sections; the page is server-rendered without the stored address.
- NAV system group: `/password`, `/system`, `/hcu`, `/tls` ("HTTPS fuer die App": assistant `lib/web/tlsRoutes.js` + `lib/core/tls.js`, page logic `/static/tls.mjs`; main, after `/ai-settings`), `/ai-settings` ("KI-Einstellungen", `aiPage(..., '/ai-settings')` in `lib/web/aiApi.js`, same `/static/ai.mjs` as `/ai`; main, not advanced), then advanced `/setup`, `/migrate`. Admin port only, same tier.
- NAV automation group: `/rules`, `/starter-ideas` ("Ideen zum Starten", `lib/web/ideasRoutes.js`, `admin-static/ideas.mjs`), `/ai`, `/variables`, `/schedules`, `/calendar`. Admin port only; the page is server-rendered and `ideas.mjs` fills pickers from `GET /api/v1/starter-ideas` (ids are fine on the admin port).

Per-language tile state: `tileState(tile, deps, lang)` (`lib/panels/model.js`) writes state texts from the catalogue; without `lang` it stays English (admin preview, rules, AI context). The user SSE hub (`lib/web/user.js`) computes a tile event once per language among its connected clients (`i18n.langFor(user)`), not once per client, so the cost per state change stays flat. A language change takes effect on the next SSE connection.

## Performance caches (read-mostly state on the event path)

A state change reaches the rules pass, the recorder, the arbiter, the panels hub and the admin SSE, so everything they read per event is cached in memory and dropped by its writer. Each cache has an identical-result test (`test/perf-*-test.js`, which also print micro-benchmarks, never asserting timings).

| Cache | Dropped by | Notes |
|---|---|---|
| `Registry.list()` sorted array (a copy is returned) | entity add, name/room change in `sync` | the rules pass iterates `registry.entities` directly (order irrelevant) |
| `RuleStore.cachedList()` / `onceFiredKeys()` | `save`, `setEnabled`, `markFired`, `delete`; `markOnceFired`, `clearOnceFired`, `delete` | read-only snapshot for the rules pass; `list()` still returns fresh objects for routes |
| `Variables.values()` | `save`, `setValue`, `delete` | copy returned |
| `Calendar` settings, location, time profiles, calendar events (and their by-id maps) | `setSettings`, `setHome`, `save/deleteTimeProfile`, `save/delete/deleteBySource` of events | `context()` hands the by-id maps to the engine read-only |
| `Intl.DateTimeFormat` per (kind, zone) | never (a bad zone throws and is not cached) | `astro.dtf`, also used by `downsample.tzOffsetMinutes` |
| `rules.lastEval` | written when the local minute changes (not every pass) and flushed on SIGTERM | catch-up after a crash derives the same `prevMinute`; see `docs/cron.md` |
| `hm.ignorePluginDevices` (in `index.js`) | the HM settings route | |
| Per-delta extraction | `HcuConnector` passes the touched device ids as a 3rd `stateChanged` argument; group/home deltas and full refreshes extract everything | a delta never removes entities; only a full sync marks absent ones |
| `Arbiter.settings()`, `Climate._inputIds()`, `energy.settings()/ids()` | their `setSettings`/`saveSettings`/`save` | copies returned |
| Energy payload | `save`, `history.maintenance`, a new 10 s bucket | the history-derived part only; the `now` values are always read live |
| `Panels.version()` and `tilesFor()` index | `_changed()` (publish, unpublish, delete, reorder) | |
| `TimeSeriesStore.stats()` row counts | `refreshCounts()` at the end of every maintenance pass, `deleteSeries` | `raw`/`hour`/`day` counts lag by what was flushed since the last pass |

Limits that protect the main thread: the admin and user SSE drop a client with more than 1 MB unread; the user port allows 50 SSE clients (503 beyond); `GET /api/v1/history/<id>?resolution=raw` answers 413 above 50000 rows; the backup snapshot's `integrity_check` runs inside the VACUUM INTO worker; a full recorder buffer is flushed on the next event-loop turn, not inside the handler.

## Integrations runtime (design only, not built)

Nothing in this section is built. Shelly, Sigenergy and Ecowitt are in-process built-ins today. The `/integration-guide` page is guide only: it explains the integration interface (`lib/connectors/contract.js`) and gives a prompt, it does not load or run uploaded code. Owner decision: `UNIFIED_MODULE_DESIGN.md`, "Integrations as plugins".

### Why uploaded code is a trust-boundary risk

Code running inside the Node process can:
- read `/TOKEN` (full HCU control) and `DATA_DIR` (lock PINs, SMTP, Shelly, AI secrets, all plain text);
- call `sendHm` or `connector.send` directly and so bypass `Arbiter.command`, the lock rules and the audit trail;
- open arbitrary sockets, spawn `smbclient`, and modify the DB.

`worker_threads` and `node:vm` are not security boundaries.

### Minimum design

- **Process:** one child process per Integration with a narrow JSON message API: `publish(items)`, `log`, `status`, and on request `command(entityId, value)`. The parent filters by capability and forwards through `Arbiter.command`.
- **Sandbox (concerns Integrations only; the plugin itself runs without `--permission`, which is why `backup.js` and `/tls` may spawn `tar`, `smbclient` and `openssl`):** Node `--permission` with fs reads limited to the package directory, no child processes, no workers. Verify its status on the Node 22 version in the image. As far as known it does not restrict outbound network, so the child gets no direct network: outbound goes through a parent-side fetch proxy that enforces the manifest's host allowlist, https only, no redirects, a timeout and a size cap (like WebPush and Wunderground).
- **Manifest:** id, name, version, icon, reads, sends, capabilities, outbound hosts, setting fields. Secret setting fields must match the redaction regex in `lib/core/backup.js`.
- **Upload:** admin only, and only with the admin password on (like the AI provider). Size cap, SHA-256 checksum, optional signature, unpack without path traversal into `DATA_DIR/integrations/<id>/<version>`.
- **Approval:** plain-language permission screen; off until approved; re-approval when permissions grow.
- **Locks and alarm:** never controllable by an Integration. Still to decide: whether it may even create lock entities.
- **Operations:** resource limits (`--max-old-space-size`, CPU watchdog, crash backoff), a kill switch, `events` audit rows, entities marked missing on uninstall.
- **Backups:** carry manifest and settings with secrets redacted, never the code.

### Decisions needed before any runtime ships

1. Trust model: signed packages only, or any upload behind a warning.
2. Isolation mechanism, and whether `--permission` is acceptable on the HCU (one container, no second OS user).
3. How network enforcement works.
4. Command source and priority for Integrations: a new `integration` source, or reuse `rule`.
5. Capability allowlist.
6. Secrets storage.
7. Whether built-in Shelly, Sigenergy and Ecowitt stay in-process and trusted.
8. How `docs/flows.md` section 11 lists per-Integration outbound hosts.
9. Required test harness (fake host, deny cases for network, fs, lock commands, redaction).
10. Which `CLAUDE.md` hard rules change: rule 4 (all writes via `Arbiter.command`) must hold across the process boundary; the new outbound-call and dependency rules also need updating.

## Scope notes (documents not produced)

- No SEO document: there are no public/indexable routes; the user app is a login-gated PWA (`lib/web/app`).
- `docs/tests.md` exists (test coverage map, with a section per phase).

## Related Documents

- `flows.md` - journeys and trust-boundary crossings
- `permissions.md` - roles, scopes, matrices
- `variables.md` - env vars, settings keys, secrets, redaction
- `cron.md` - timers and scheduled work
- `automation.md` - rules engine and AI drafts
- `emails.md` - email and push notifications
- `../README.md`, `../INSTALL-CHECKLIST.md`, `../UNIFIED_MODULE_DESIGN.md`
- `../CLAUDE.md` - agent operating instructions

## Admin UI shared pieces (uniformity batches 1-2)

- `lib/web/admin-static/ui.mjs` exports `api` (JSON call, 401 reloads), `say` (writes `#msg`, no argument clears), `field` (label wraps the control, so it is connected without ids) and `emptyState` (twin of `emptyState()` in `adminShell.js`). `log.mjs` and `setup.mjs` use them; the other modules still carry local copies and migrate later.
- `admin.css`, block `/* uniformity */`: `button.danger`, inline `?` after a card `h2`, 44px `.ac-help` on coarse pointers, sticky `#msg` (hidden when empty), `[role=alert]` box limited to `p`/`div`, `td.row-actions` stays a table cell. Pinned by `test/admin-shell-test.js`.
- Editor pages (`groups`, `variables`, `schedules`, `calendar`, `channels`, `push`): main action `class="primary"`, deletes `class="danger"`, row buttons in `<div class="row-actions">` inside a plain `td` with `aria-label` from `aria.edit|delete|remove|set|test` (`{name}`), one `#msg` right after the page header (no per-card status lines), shared `api/say/field/emptyState` from `ui.mjs`. A card shows its own `?` only when its help key differs from the page key; otherwise the section carries `data-help` (no button). Pinned by `test/admin-shell-test.js`.
