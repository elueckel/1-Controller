# Permissions

There are two separate permission systems: **the admin port** (one identity: "whoever holds the admin password, or anyone when it is off") and **the user port** (roles `admin`, `user`, `guest` plus token scopes). Roles on the user port do **not** grant any access to the admin port.

## Where scope is derived

| Item | Derived from | Code |
|---|---|---|
| Admin identity | cookie `ac_session` in an in-memory store, or no check when `auth.mode='off'` | `lib/web/auth.js` |
| User identity and role | `user_tokens.token_hash` -> `users.role` looked up on **every** request (role is not cached in the token) | `lib/core/users.js` `resolve` |
| Scopes | stored in `user_tokens.scopes`, fixed at token creation: session scopes by role at login, API token scopes chosen by the user | `lib/web/userApi.js` `SCOPES`, `TOKEN_SCOPES` |
| Tile visibility | `tile.visibleTo` (`everyone` rank 0, `household` 1, `admins` 2) vs role rank guest 0, user 1, admin 2 | `lib/panels/model.js` `canSee` |
| Energy / Climate screens | `energy.allowed(role)`, climate `settings.visibleTo` (default `household`) and per-zone `visibleTo` | `lib/history/energy.js`, `lib/climate/app.js` |

One admin control, "Who can see this" (`whoCanSee` in `lib/web/adminShell.js`), sets visibility for panel tiles, climate zones and the energy screen. Labels: Family (`household`, the UI default), Family and guests (`everyone`, disabled for climate zones, and for locks, unlocking scenes and automations on the Panels page), Admins only (`admins`; climate zones store `admin`). Stored values are unchanged; the panels API default stays `everyone`, and `validatePanel` (strict) remains the enforcement, the UI only hides the denied choice.

No database row-level security exists (SQLite). All checks are code-enforced.

## Admin port

| Condition | Who may do what |
|---|---|
| Password **off** (default) | Everyone who reaches 8820 with an allowed Host header: full control (devices incl. locks, rules, users, backups with redacted secrets, AI settings except enabling the provider) |
| Password **on** | Only holders of a valid session. Exceptions without session: `/health`, `/login`, `/logout`, `/reset/<token>`, Ecowitt push |
| Needs password on | Enabling the AI provider, the AI Test connection, Fetch models and every AI call (Generate, Test with AI, Explain, Review, Weekly insights: 409 without it, no outbound call; Create draft with this fix also needs it); `includeSecrets` backups; downloading `-full-` backups |

Hue scenes (capability `scene`) are controllable only through `Arbiter.command` (admin API, lighting controller); the user port has no path to them (no tile action, no fixed value, no rule action). Everything under `/api/v1/*` (including `/api/v1/hue*`: probe, settings, pair, unpair, test, resync, resources, `PUT rooms` (assign lamps to an existing room; local only, no bridge write); admin port only, never on the user port; pairing needs POST with `confirm:true`; including `/api/v1/tls*`: status, CA download, generate, and the Let's Encrypt routes `/api/v1/tls/acme[/test|/issue]`; admin port only, never on the user port) and every admin page (`/tls` HTTPS assistant, `/` Overview, `/devices` All devices, (`PUT /api/v1/entities/:id/alias` renames a value's display name: admin only, 401 without a session when the password is on, nothing on the user port, no device write) `/groups` Groups, `/variables` Variables, `/schedules` Schedules, `/calendar` Calendar and holidays, `/log` Log, `/setup`, `/password`, `/help`, `/rules`, `/quick` (Schnellautomatisierung, with `/api/v1/quick*`), `/keys` (Tasten, with `GET /api/v1/keys` (buttons and learned panels) and `PUT /api/v1/keys/:id` `{name?, note?}`: display name and note of a button only, no device write; `POST /api/v1/keys/devices`, `PUT` and `DELETE /api/v1/keys/devices/:id` (`{confirm:true}`): the panel row `keys.devices` and the computed display names of its channels only, no device write; the admin SSE event `keypress` carries the live presses; all admin only, 401 / login page without a session when the password is on, never on the user port), `/lighting` (Außenbeleuchtung, with `/api/v1/lighting*`: list, area create/update/delete, `.../live` with `confirm:true`, `.../resume`, `preview`; 401 / login page without a session when the password is on; nothing of it on the user port; a save never sets `live`, only `.../live` does; locks, shutters and non-lamps answer 400), `/climate` (Heizung), `/shading` (Beschattung), `/forecast`, `/sigenergy`, `/ecowitt`, `/wunderground`, `/recording`, `/history`, `/panels`, `/appliances` (no NAV entry; reached from `/quick`), `/shelly`, `/hm`, `/hcu` (read-only HCU connection status, GET only), `/ai`, `/ai-settings` (AI helper and AI settings, same tier), `/system`) is one tier: admin. That includes `GET /help` (help page) and `GET /api/v1/admin/help-context` (non-secret values for help texts: user app URL, ports, time zone, last backup time, retention days, SMB target without password, version, `hasX` flags); both answer 401 / the login page when the admin password is on and there is no session. There is no read-only admin. Alerts centre (admin only, all 401 / login page without a session when the password is on): `GET /api/v1/alerts[?all=1]` (list), `POST /api/v1/alerts/ack` `{key}` and `POST /api/v1/alerts/snooze` `{key, hours}` (hours 1, 24 or 168, else 400; unknown key 404), `GET`/`PUT /api/v1/settings/alerts` (API only, validated: 400). `PUT /api/v1/climate/facades` (facades plus their shading in one atomic save; JSON only, 415 otherwise; 400 on a validation error and nothing is written) is admin only like the other climate routes: 401 without a session when the password is on. These routes only list, acknowledge or snooze; an alert never runs a command and never touches a lock. `POST /api/v1/variables/:id/value` (set a variable's value; typed: 400 on a wrong type, 404 unknown id) is admin only like every core route: with the password on and no session it answers 401 and changes nothing. Admin port only: `POST /api/v1/alerts/expected` `{entityId, expected}` marks a fully unreachable Homematic, Shelly or Hue device as expected offline (404 unknown, 400 other connector or bad body, 409 reachable; no device command; same gates as `/alerts/ack`).


## User port roles

| Role | PIN | Session scopes | Notes |
|---|---|---|---|
| `admin` | yes (4-8 digits) | `read control view account` | Sees tiles up to `admins`. Same capabilities as `user` on this port; "admin" only widens visibility |
| `user` | yes | `read control view account` | Sees `household` and `everyone` tiles |
| `guest` | none (`pin_hash` NULL, login passes) | `read control` | Sees `everyone` tiles only; no tokens; no AI requests; no climate control; no unlocking scenes/automations |

## External port (9821) matrix

Dynamic address (`GET/PUT /api/v1/dyndns`, `POST /api/v1/dyndns/check`, `POST /api/v1/dyndns/update`) lives on the admin port only (flows 11h); the user port has no such route and never shows the home IP or the Cloudflare key.

Cloudflare tunnel (`GET/PUT /api/v1/tunnel`, `POST /api/v1/tunnel/create`, `POST /api/v1/tunnel/check`) lives on the admin port only (flows 11i): admin login, Host check, proxy refusal, JSON only, 64 KB; the user port has no such route. Through the tunnel the user app is reached with the external rules of port 9821 (guests denied, no API tokens, no webhooks, unlocking only with Face ID); the admin app and the home app (8821) are never reachable through it (flows 11i step 8).

Same roles and scopes as the LAN port except: guests never sign in; API tokens and Shortcuts do not exist (bearer ignored); the LAN cookie `ac_user` is ignored and `__Host-ac_ext` is ignored on the LAN port. Face ID sign-in (`login/passkey/options`, `login/passkey`) exists only on external instances; it needs the per-person grant `users.ext_passkey` (admin, off by default, never for guests) and a Face ID credential made at home; the resulting session signs every write with `X-AC-Sig` (flows 3b 6b/6c) and the PIN is not used outside; password + PIN stay as a per-person legacy fallback while the admin has set a password. Denied with 404 before auth: `tokens*`, `PUT pin`, `passkeys` POST/DELETE, `enrol*` on the tunnel instance while `external.enrolViaTunnel` is off (default), `webhook/*`, `scenes/*/run`, `shortcuts`. Unlocking: unflagged lock, unlocking scene or automation -> 403 `external.noUnlock`; flagged lock only with `external.unlock = passkey` and a fresh WebAuthn assertion; locking allowed. Tests: `test/external-server-test.js`.

## Scopes

| Scope | Granted to | Allows |
|---|---|---|
| `read` | sessions, API tokens `["read"]`, `["read","control"]` | `GET me`, `model`, `energy`, `energy/days/7|30` (report, never guests), `energy/home` (consumption card, never guests), `climate`, `schedules`, `events` (SSE) |
| `control` | sessions, API token `["read","control"]` | `POST tiles/<id>/press`, `POST climate/*`, `POST ai/requests`, `PUT|DELETE schedules/<sid>/override` (sessions of admin/user only) and `POST scenes/<tileId>/run` (bearer only) |
| `view` | sessions only | `GET/PUT view` (personal tile order) |
| `account` | sessions of admin/user only | `GET/POST/DELETE tokens`, `PUT pin`, `GET shortcuts`, `GET/POST/DELETE passkeys` (Face ID credentials; sessions only, never guests, never API tokens); on the external port `GET enrol`, `POST enrol/options`, `POST enrol` (flows 6e) |
| `trigger` | API token `["trigger"]` only | `POST webhook/<name>` and `POST scenes/<tileId>/run`, bearer only. Nothing else (no `read`, no `control`) |

Language of server-written texts on the user port (tile state texts, press `reason`/`message`, SSE tile events, webhook and scene-run replies): the signed-in user's language (`users.lang`), else the household language; guests and unauthenticated replies use the household language. German is the default. HTTP `error` fields stay English (developer-facing; the app maps the codes itself). Webhook replies configured by the admin are sent as written. No text carries an entity id, rule id or token.

Shutter presets (`tile.shutter`) are pressed with `POST tiles/<id>/press {preset: index, pos?}`: scope `control`, same `canSee` check as any tile, guests only for tiles visible to everyone (a position is pressed exactly like the slider: same scope, same `canSee`, no new permission); the index refers to the tile's own list as `shutterOf` builds it, a non-shutter tile or unknown or non-integer index is 400. A tile in the position mode (stored `kind`, or no `tile.shutter` at all) names each position (`pos`: shade, downOpen, downClosed, downTilt, out, in); a press whose `pos` differs from the tile's current one is refused with 409 `tile changed`, nothing is sent. Slat tilt never leaves the server (`pressTarget` -> `{value, tilt}`). Extras (`tile.show`) are read-only text in `tileState`; lock and button entities cannot be extras, the `power` attr (Stromverbrauch, off by default) shows the same-channel power reading of a switch, dimmer, colour light or shutter as text only (empty when unavailable; the power entity id never leaves), and no entity id reaches the user port. `POST /api/v1/panels-move` is admin port only.

API tokens never carry `view` or `account`. Token management therefore needs a browser session. Only the exact scope sets `["read"]`, `["read","control"]`, `["trigger"]` are accepted; max 10 tokens per user; max 20 sessions per user (oldest dropped).

## Matrix: user port resource x role

(Y = allowed, - = denied, "vis" = only for tiles/screens whose visibility admits the role)

| Resource / operation | guest | user | admin |
|---|---|---|---|
| login-options, login, logout | Y | Y | Y |
| model, tile state, SSE events | Y vis | Y vis | Y vis |
| Press entity tile (control a device) | Y vis | Y vis | Y vis |
| Press tile linked to a lock | - (cannot be visible to everyone) | Y vis | Y vis |
| Run scene tile (the app asks first when the model tile has `confirm:true`, i.e. the rule touches a lock; boolean only, UI-side confirm; likewise `lock` marks lock-capability tiles for the app's confirm, a boolean, no ids) | Y vis, not if rule unlocks | Y vis | Y vis |
| Toggle automation tile (409 with a generic reason for managed rules and imported rules that still need attention; switching such a rule off is allowed) | - (automation tiles cannot be `everyone`) | Y vis | Y vis |
| Unlock a flagged lock (`hm.passkeyLocks`) by tile, fixed tile, scene or automation press: needs a Face ID assertion bound to the press (`POST tiles/<id>/challenge`, `control`, session only); 403 `passkey.required` / `passkey.unavailable` / `passkey.failed`, no PIN fallback | - (cannot see) | Y vis, with assertion | Y vis, with assertion |
| Open / pull the latch ("Öffnen (Falle ziehen)", body `{latch:true}` on a lock toggle tile the admin flagged `latch`; sends `targetLockState:'OPEN'`): same gates as unlocking (Face ID on a flagged lock, outside only with `unlock:'passkey'` on a flagged lock), session of a non-guest only: API tokens, Shortcuts, webhooks, scene-run, rules, chat, admin dashboard and fixed tiles can never send it; unflagged tile or `latch` not `true` -> 403 `not allowed`. Real HCU support of `OPEN` is unverified | - (cannot see) | Y vis, same gates as unlock | Y vis, same gates as unlock |
| Face ID credentials (`GET passkeys`, `POST passkeys/options`, `POST passkeys` with PIN re-check, `DELETE passkeys/<id>`; `account` scope, 10 per minute; HTTPS + host name only) | - (403) | Y (sessions only) | Y (sessions only) |
| Face ID set-up from outside (`GET enrol`, `POST enrol/options`, `POST enrol` with the admin's one-time code and the PIN; external instances only, `account` scope, 10 per minute, address ban applies (none on a shared internal address); the code is looked up for the session's own person; 404 on the LAN port and, through the tunnel, unless `external.enrolViaTunnel`) | - (403) | Y (sessions only) | Y (sessions only) |
| Scene button with the admin's own `passkey:true` flag (rule need not touch a lock): same Face ID gate as above, checked before the rate limit and before `runNow`; no HTTPS/DNS name, no credential, API token, guest or chat give 403 `passkey.unavailable` / `passkey.required`, never silent. Flag is refused with `visibleTo: everyone`; `confirm:true` on a scene tile only makes the app ask first (`plain:true` in the model = neutral wording) | - | Y vis, with assertion | Y vis, with assertion |
| Bearer scene run of a `passkey:true` button (also absent from `GET shortcuts`; chat `tileOps` returns null) | 403 | 403 | 403 |
| Scene run via bearer or webhook of a rule that unlocks a flagged lock | 403 / skipped | 403 / skipped | 403 / skipped (`webhooks.allowUnlock` does not matter) |
| Variable tile | read-only for all | | |
| Energy screen | by `energy.allowed` | | |
| Energy report and consumption card (`GET energy/days/7|30`, `GET energy/home`, view `#/energyreport`) | - (403, also when the screen is visible to everyone) | Y, if the screen is visible | Y, if the screen is visible |
| Climate screen / control | - | Y if `visibleTo` admits | Y |
| Free-text AI request | - | Y (only when provider setting on) | Y |
| Create/list/revoke API tokens, change PIN, shortcuts list | - | Y | Y |
| Message inbox (`/api/v1/app/messages`, `messages/read`, `messages/<n>`; `account` scope, sessions only): own rows only; 404 for another user's id; 60 mutations per minute; temporary rows (`temporary`, `expiresAt`) follow the same rules | - (403; nothing is stored for guests) | Y | Y |
| Web Push: status, subscribe/unsubscribe this device, send test, per-event opt-in (`/api/v1/app/push/*`) | - | Y (sessions only; `account` scope) | Y (also admin-only events: backup failed, home controller offline) |
| AI chat (`/api/v1/app/chat*`: messages need `read`, confirm needs `control`, both need `account`; only when `ai.chat` and the provider are on, else 404) | - | Y (sessions only) | Y (sessions only) |
| Personal view | Y | Y | Y |
| Own language override (`PUT /api/v1/app/lang` `{lang:'de'\|'en'\|null}`, `account` scope; `me` and `login-options` return the effective / household `lang`) | - | Y | Y |
| Household language (admin port `GET/PUT /api/v1/settings/ui`; JSON only, 400 on an unknown language, 401 without session when the password is on) | n/a | n/a | admin port |
| Setup wizard skipped steps (admin port `GET/PUT /api/v1/settings/setup`; JSON only, 400 on an unknown step id, a non-list or more than 10 entries, 401 without session when the password is on) | n/a | n/a | admin port |
| Alerts strip on Home (`GET /api/v1/app/alerts`, `read` scope, 403 for guests, 404 when no alerts instance is wired; rows carry an opaque `ref`; no snooze on this port): user = battery, unreachable and window alerts of devices with a published tile the role can see, plus weather; admin = everything; rows carry kind, level, name, room, sinceMs and tileId only (no entity id, alert key or link) | n/a | Y (limited) | Y (all) |
| Alerts "Gesehen" (`POST /api/v1/app/alerts/seen {id: ref}`, `account` scope, sessions only, 60 per minute; 403 for guests and tokens, 400 for a body other than `{id}` or a non-ref (entity id, alert key), 404 for an unknown ref or one the role cannot see, 404 when no alerts instance is wired). Sets the same global acknowledge as the admin centre: hides the alert for every user until the problem ends and recurs; never commands a device, lock or rule | - | Y (own visible rows) | Y (all rows) |
| Webhook / scene via bearer token | n/a (no tokens) | token scope | token scope |
| Schedules in the app (`GET /api/v1/app/schedules`, `read` scope, 403 for guests, 404 when no schedule module is wired): shows the schedules the admin flagged on `/schedules` (`household` = user and admin, `admins` = admin only) that are eligible (not used by a heating zone, a lock, message/push/email or managed rule, not a legacy `once` row); items carry a 12-character handle `sid` (hash of the profile id, never the id), name, category, when-fields, `canShift` and the active override (mode, from, until, shiftMin, who set it); no rule, entity or profile id | n/a | Y (household schedules) | Y (all flagged) |
| Temporary schedule override (`PUT /api/v1/app/schedules/<sid>/override` `{mode:'skip'\|'shift'\|'off', from?, until, shiftMin?}`, `DELETE` cancels; `control` scope, browser sessions only: API tokens of every scope and guests get 403; 20 changes per minute per user, 429; at most 31 days ahead, `off` starts today, shift at most 180 minutes either way and never past midnight, 400 with code `schedule.mode\|range\|shift`; an unknown, unflagged, ineligible or invisible `sid` answers one identical 404 `{error:'unknown schedule'}`; any household member who can see the schedule may cancel it; logged as `schedule.skip\|shift\|off\|cleared`) | n/a | Y | Y |
| Schedule visibility in the app (admin port `GET /api/v1/schedule-app`, `PUT /api/v1/schedule-app/<profileId>` `{visibleTo:'household'\|'admins'\|null}`, `DELETE /api/v1/schedule-app/<profileId>/override`; one admin tier, 401 with the password on and no session; 400 bad value, 404 unknown id, 409 `schedule.notEligible` with `usedBy`; unflagging clears an active override) | n/a | - | Y |

## Matrix: what a token can do

| Endpoint | `read` | `read`+`control` | `trigger` |
|---|---|---|---|
| `GET me/model/energy/climate/events` | Y | Y | - |
| `GET energy/days/7`, `energy/days/30`, `energy/home` (non-guest roles only, other ranges 404) | Y | Y | - |
| `GET alerts` (non-guest roles only; guests get 403 even with `read`) | Y | Y | - |
| `GET schedules` (non-guest roles only) | Y | Y | - |
| `PUT/DELETE schedules/<sid>/override` (sessions only) | - | Y | - |
| `POST tiles/<id>/press`, `climate/*`, `ai/requests` | - | Y | - |
| `POST scenes/<tileId>/run` | - | Y | Y |
| `POST webhook/<name>` | - | - | Y |
| `tokens`, `pin`, `shortcuts`, `view`, `lang` | - | - | - |

`trigger` calls: rate limited 10/min per token (checked first) and 60/min overall (in memory); responses contain no entity or rule ids.

Requests with proxy headers (`cf-connecting-ip`, `cf-ray`, `x-forwarded-for`, `forwarded`): admin 403, guests refused (no guest login or guest session; guests only work without those headers). Lockouts are keyed by the socket address (`docs/architecture.md`).

The admin port sends `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'` and `X-Content-Type-Options: nosniff` on every response; the user port has a Host check (see `variables.md`, `USER_ALLOWED_HOSTS`).

## Guest rules in one place

Guest login needs no PIN, so a guest user is effectively "anyone on the LAN who opens port 8821". Containment: lowest visibility rank, no `account`/`view`, role change to guest revokes **all** its tokens, locks and unlocking scenes cannot be visible to `everyone`, and presses of unlocking scenes/automations are denied again at request time.

Chat never controls locks and never skips lock or alert rules; guests and API tokens have no chat (no `account` scope).

## Other enforced restrictions

- Panels: only `published` snapshots are served; a tile may not target an entity that does not exist; setpoint fixed values are range-checked (`lib/panels/store.js`).
- `POST /api/v1/panels/publish-all` ("Alle sichtbar machen" on `/panels`): admin port only, POST only (GET/PUT not served), body ignored, 401 without a session when the password is on, not on the user port. Publishes each draft/dirty page through the same strict `panels.publish` (lock/unlocking scene for everyone is still refused and stays a draft; reported in `failed`). Regression in `test/panels-api-test.js`.
- Starter pages: `GET`/`POST /api/v1/panels/starter` are admin-port routes like the other panel routes: 401 without a session when the password is on (regression in `test/panels-starter-test.js`). POST creates pages and publishes each one (owner decision 2026-11-27; strict validation still applies, failures stay drafts), household visibility, no locks, scenes or automations. `POST /api/v1/panels` publishes on create the same way; PUT edits stay drafts (regressions in `test/panels-starter-test.js`, `test/panels-api-test.js`, incl. the deny case of a lock/unlocking-scene tile for everyone).
- Commands from the user app always use `source: manual` and the user's name as actor, so they create leases that suppress rules and Climate.
- `managedBy: 'climate'` rules cannot be edited, deleted or toggled over any API, admin or user port (409), until converted. Imported rules that do not validate cannot be switched on or run on either port; scene runs of such rules answer 409 with a generic reason.
- AI drafts: see `automation.md` for the deny list.
- Ecowitt push: no identity and no station key (owner decision 2026-12-01); any home-network device can push weather values (known fields, plausible ranges, rate limited).
- Legacy database import (`POST /api/v1/rules/import-legacy-db`, raw admin route): 403 with proxy headers, 421 bad Host, 401 without a session when the password is on, 415 unless `application/octet-stream`, 413 over 16 MB, 400 for a non-SQLite file or one without the `rules` table, 409 before the HCU has connected. Imported rules are always disabled. `test/legacy-db-import-test.js`.
- Wunderground (`/wunderground`, `GET /api/v1/wunderground`, `PUT /api/v1/wunderground/settings`, `POST /api/v1/wunderground/test/station`, `POST /api/v1/wunderground/test/upload`): admin tier, 401 without a session when the password is on, JSON-only. Read-only toward the house (no `send`, `{id:'wunderground'}` in the arbiter router refuses commands). The upload test answers 409 unless the upload is enabled and 429 within 10 s of the previous test; secrets are never returned.
- Weather-warning alerts (`warners.<kind>.notify`) go to the group `event:weather.warning` but never to linked guest accounts (`Notify.alert` passes `skipGuests`).
- Warnings (`/warnings`, `GET /api/v1/weather/warnings`, `GET|PUT /api/v1/weather/warnings/<heat|frost|storm|stale>`, `POST .../test`, `POST .../reset`): admin tier, JSON only, 64 KB, 401 without a session, no secrets in any response. The test is pure and switches nothing; reset only clears the warner state (409 when not triggered, and for stale); PUT is a partial settings save (out of range: 400, nothing written; cross-field fixes reported in `clamped`). The "notify me" button uses `POST /api/v1/webpush/templates/weather.warning` with an alarm entity (a lamp or lock is refused with 400) and always creates a **disabled** rule.
- Modules (`/integrations`, `GET /api/v1/modules`, `GET /api/v1/modules/<id>`, `PUT /api/v1/modules/builtin`, `POST /api/v1/modules/selfcheck`): admin tier only, 401 without a session when the password is on, JSON only, 64 KB; none exists on the user port (static check in `test/modules-routes-test.js`). No response carries module code, a secret, a path or an entity id. A module has no scope of its own: it can publish values for its own connector id only and receives commands only from the Arbiter via the proxy connector (`docs/modules.md`); `lock` and `scene` are refused everywhere. Switching a built-in to module mode and running the self-check are admin actions; nothing switches by itself except the automatic fallback to the in-process code. Uploaded packages (rule 9): `POST /api/v1/modules/upload` (raw route, own auth) and `POST /api/v1/modules/<id>/approve|rollback|enable` need the uploads switch on, the admin password on, a session, a LAN peer that is not this machine, same-origin and a passed self-check; `POST .../disable`, `DELETE /api/v1/modules/<id>`, `PUT /api/v1/modules/<id>/settings` and `PUT /api/v1/modules/uploads` need the session and the same-origin check (turning the switch on also needs the password on). All of them are admin port only: the user port, 9821 and the tunnel answer 404 (`test/modules-upload-test.js`). No response carries package code, a secret (settings show `has<Key>`) or a path.

## Gaps to know

- No per-role limit on what a rule may do: whoever can edit rules (admin port) can write `lock` actions.
- Webhook-by-name has no role check beyond holding a `trigger` token (guests cannot hold one). A webhook rule that **unlocks** a door is skipped unless the setting `webhooks.allowUnlock` is true (default false; `PUT /api/v1/settings/webhooks`, admin port). Scene tiles that unlock are unaffected by this setting (guests are denied there).
- With the admin password off, the admin port is the weakest link and bypasses every user-port role.

`GET/PUT /api/v1/costs/spot` and `POST /api/v1/costs/spot/fetch` (optional exchange price call, off by default) are admin only like every route of `/energy-costs`: 401 without a session when the password is on, no route on the user port (`spot-test`).

`GET/PUT /api/v1/mail-reports`, `GET /api/v1/mail-reports/preview` and `POST /api/v1/mail-reports/test` are admin only (401 with the password on and no session); the test only mails the stored address. Costs (since P0): `GET /energy-costs` and `/api/v1/costs/*` (settings, tariffs, report, status, rebuild) are admin port only (401 / login page with the password on and no session). On the user port `GET energy/costs[?range=today|month|year]` and `GET energy/costs/<handle>?range=month|year` need scope `read`, are **never** available to guests (403, also with a guest session through any port) and follow `costs.visibleTo` (`household` = admins and users, default; `admins`; `everyone` is refused). They answer `{configured:false}` while no tariff exists, 404 for an unknown range or handle, and carry handles instead of entity ids. API tokens with `read` work like the user who owns them; the `trigger` token has no `read` scope. The model flag `costs` is true only for an allowed non-guest role with a tariff. Import (P2): `/api/v1/costs/imports*` (list, detect, create, `:id`, `:id/chunk`, `:id/finish`, `DELETE :id`) are admin port only (401 without a session when the password is on, 415 for non-JSON, 413 above 64 KB); they do not exist on the user port for any role, token or guest. Undoing an applied import needs `{confirm:true}`. P4: `GET/PUT /api/v1/costs/compare` is admin port only (401 with the password on), no user-port route; the app payloads gain `battery`, `compare` and pool totals under the same gates (never guests, no entity ids).
`/channels`, `/api/v1/notify/smtp-providers`, `POST /api/v1/notify/smtp/test` and `POST /api/v1/push-users/:id/test` are admin only (401 / login page with the password on and no session; 415 for non-JSON). Admin port: `/push` and `/api/v1/webpush*`, `/api/v1/settings/webpush` (one tier, like the rest of the admin port). API tokens lack the `account` scope, so they get 403 on every push route; guests get 403. A user cannot unsubscribe another user's device (`DELETE` only matches own rows, and answers the same either way).

`GET /starter-ideas`, `GET /api/v1/starter-ideas` and `POST /api/v1/starter-ideas/:key` are admin only (admin port, 401 with the password on and no session; nothing on the user port). The POST only ever saves a rule disabled (`starter-<key>`, no `managedBy`), validates it, refuses a rule with a lock action and refuses a lock id as any device; candidate lists use a capability allowlist so a lock never appears. There is no enable, PUT or DELETE route: the owner enables the rule on `/rules`.


Admin port: `GET /api/v1/usage?kind=...` (what uses a group, variable, time profile, calendar event or push user/group) is an ordinary admin route: session required when the password is on. It returns names and page links only, no secrets. Core `DELETE`/`PUT` answer 409 for things in use (see `docs/automation.md`).

Phase 4-6 close-out check (2026-11-23): every route below is admin port only (session required when the password is on) and nothing from Phases 4-6 is on the user port (`lib/web/userApi.js` has no mail-reports, starter, setup, appliances, hcu, migrate, integration-guide or shading route; its route list is login-options, login, logout, me, lang, shortcuts, model, ai/requests, alerts, energy, climate, schedules, events, tokens, pin, push/*, view, chat/*). `POST /api/v1/climate/shading/enabled` (per-side "Automatisch fahren" switch; only toggles that facade's managed rules), `GET /quick`, `GET /api/v1/quick`, `POST /api/v1/quick/preview`, `POST /api/v1/quick` and `PUT /api/v1/quick/:qid` (quick automations: admin port only, 401 / login page without a session when the password is on, none on the user port; generated rules are always saved disabled, cannot target a lock or shutter and cannot send a message or unlock: a lock, lock group, shutter or wrong sensor kind answers 400 and saves nothing), `GET /appliances` and `POST /api/v1/appliances/:id/(calibration/(start|evaluate|apply|cancel)|reset)` (recording wizard; writes only the learned profile, no device command), `GET /hcu` (read only), `GET /migrate` (legacy import UI), `GET /integration-guide` (guide page, installs and runs nothing), `GET/PUT /api/v1/settings/setup`, `GET/POST /api/v1/panels/starter`, `/api/v1/mail-reports*` and `/api/v1/starter-ideas*` (see above).

Admin port additions (Face ID): `PUT /api/v1/locks/passkey {entityId,on}` (lock entities only: 400 for others, 404 unknown) and `POST /api/v1/users/<id>/revoke-passkeys`, `POST/DELETE /api/v1/users/<id>/face-code` (the code is returned once, by POST only) and `GET /api/v1/users/<id>/passkeys` (device list and code state, never the code) are admin port only like the rest of the port (one tier; session when the password is on). User-port route list now also has `passkeys*` and `tiles/<id>/challenge`.

Admin port additions (Sun and ventilation, phase 1a): `GET/PUT /api/v1/climate/sunvent` and `POST /api/v1/climate/sunvent/test` are admin port only (session when the password is on; 401 otherwise). Not on the user port. The outputs are read-only entities (capabilities `measurement`/`signal`, not controllable), no scope or role can write them.

Admin port additions (Sun and ventilation, package P2): `GET /api/v1/climate/sunvent/log` is admin port only, same session rule as the other climate routes (401 without a session when the password is on); read-only, never on 8821/9821 or the tunnel; the texts contain no entity or rule ids.

Admin port additions (Sun and ventilation, package P3): `POST /api/v1/climate/sunvent/simulate` is admin port only, same session rule as the other climate routes (401 without a session when the password is on); it changes nothing and sends no command, never on 8821/9821 or the tunnel.

Admin port additions (Sun and ventilation, phase 1b): the page `GET /sunvent` and `POST /api/v1/climate/sunvent/areas/<id>/rules` are admin port only (session when the password is on; 401 otherwise, 404 unknown area, 400 bad body, lock or non-shutter target, 409 rules exist). The route only writes rule rows with `enabled:false`; it cannot enable, run or command anything, and a lock or a scene is refused as target (only `shutter` entities and groups). Not on the user port; the starter rules never contain a lock action.
Admin port additions (page split 2026-12-02): `GET /ventilation` is admin port only, same session rule as `GET /sunvent` (login page when the password is on and there is no session); it moves nothing.

Admin port additions (Sun and ventilation, phase 2 ventilation): `PUT /api/v1/climate/sunvent/vents`, `POST .../vents/test`, `POST .../vents/<id>/rules`, `POST .../vents/simulate` and `GET .../vents/log` are admin port only, same session rule as the other climate routes (401 without a session when the password is on, the handler is not reached; 400 with `path` for bad input, 404 unknown area, 409 rules exist, 429 a simulation is already running, 503 time budget). They are not on the user port, the direct port or the tunnel and the user app has no tile for them. The routes cannot command anything: the rules are saved switched off, only `shutter` entities and shutter groups are accepted as targets (a lock, a switch, a scene or a dimmer is refused), the entities `vent:<id>` are read-only (not controllable), and the decider has no command path (static test). AI and chat cannot set or delete the pause variable (`climate-pause-` prefix) and draft rules that touch it are refused by `policy.checkRule`; the "someone is home" variable is an ordinary boolean variable that the app and chat may write (documented risk).

## Dashboards

Admin port: `GET /dashboards[/energy|climate|weather]`, `GET /api/v1/dashboards/energy/live?range=`, `GET /api/v1/dashboards/weather/live`, `GET /api/v1/dashboards/climate/live`, `GET|PUT /api/v1/dashboards/settings` (weather source per quantity, heat sources), `GET|POST /api/v1/dashboards/<tab>/recording` (login when the password is on; the writes are the source choice and the recording POST, which starts recording after `confirm:true`, never changes a recorded value, never shortens stored history).

User port: `GET /dashboard`, `GET /api/v1/app/dash/energy?range=`, `GET /api/v1/app/dash/weather` (page `/dashboard?tab=weather&range=24h|7d`), `GET /api/v1/app/dash/climate` (page `/dashboard?tab=climate&room=<zoneId>&range=24h|7d`), and the static files `/dashboard/*.mjs|style.css` and `/app/{icons,i18n,i18n-de,i18n-en}.mjs`. Read only, no other method.

| | no session | guest | user / admin |
|---|---|---|---|
| page and data (`need('read')`) | 401 | 403 unless the energy screen is visible to everyone; then now and today only, no euro, no consumer values, no chart, no cost block | per `energy.allowed(role)` |
| euro values | - | never | only if `costs.allowed(role)`, else removed from payload, tiles, Sankey and page |
| weather page and data | 401 | always 403 (there is no weather visibility setting, so household only) | user and admin |
| climate page and data | 401 | always 403 | only the zones the role sees (`climate.visibleTo` and the zone's `visibleTo`; 403 without any); heating groups without a zone are never listed |
| heat sources, kWh per degree day, 7 day heating outlook (climate tab) | - | never | only if `energy.allowed(role)`; euro only if `costs.allowed(role)` |
| 7 day outlook (energy tab) | - | never (it rests on the consumption history) | per `energy.allowed(role)`; grid cost only if `costs.allowed(role)` |

`/dashboard` without a known `tab` shows the first allowed tab (energy, climate, weather); 403 when there is none. `GET /api/v1/app/model` carries `dashboard: true` only on the LAN port for a home network request of a user with at least one tab; the app shows its dashboard links by it.

The static files carry no data and need no session. Home network only: the view is given to the LAN instance alone, and requests with proxy headers or from a non-private address get 404, whatever `external.internalLanOnly` says (a router VPN counts as home network). On the external port (9821) and the tunnel origin all of these paths are 404. No answer carries an entity or rule id. API tokens with `read` work like their owner. Tests: `dashboards-test`, `dashboards-user-test`, `dashboards-weather-test`, `dashboards-climate-test`, `dashboards-outlook-test`.

Energy manager: admin port only (`/dashboards/manager`, `GET|PUT /api/v1/manager`, `PUT /api/v1/manager/live`). Going live needs what every admin write needs (the session if the password is on; no extra password requirement). Nothing on the user port, not even read (`/api/v1/app/dash/manager` is 404). Message recipients: unlinked ntfy users and those linked to an admin or user; guests are refused at save and skipped at send.
