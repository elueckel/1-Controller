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
| Needs password on | Enabling the AI provider, the AI Test connection and every AI call (Generate, Test with AI, Explain, Review, Weekly insights: 409 without it, no outbound call; Create draft with this fix also needs it); `includeSecrets` backups; downloading `-full-` backups |

Everything under `/api/v1/*` (including `/api/v1/tls*`: status, CA download, generate, and the Let's Encrypt routes `/api/v1/tls/acme[/test|/issue]`; admin port only, never on the user port) and every admin page (`/tls` HTTPS assistant, `/` Overview, `/devices` All devices, `/groups` Groups, `/variables` Variables, `/schedules` Schedules, `/calendar` Calendar and holidays, `/log` Log, `/setup`, `/password`, `/help`, `/rules`, `/climate` (Heizung), `/shading` (Beschattung), `/forecast`, `/sigenergy`, `/ecowitt`, `/wunderground`, `/recording`, `/history`, `/panels`, `/appliances`, `/shelly`, `/hm`, `/hcu` (read-only HCU connection status, GET only), `/ai`, `/ai-settings` (AI helper and AI settings, same tier), `/system`) is one tier: admin. That includes `GET /help` (help page) and `GET /api/v1/admin/help-context` (non-secret values for help texts: user app URL, ports, time zone, last backup time, retention days, SMB target without password, version, `hasX` flags); both answer 401 / the login page when the admin password is on and there is no session. There is no read-only admin. Alerts centre (admin only, all 401 / login page without a session when the password is on): `GET /api/v1/alerts[?all=1]` (list), `POST /api/v1/alerts/ack` `{key}` and `POST /api/v1/alerts/snooze` `{key, hours}` (hours 1, 24 or 168, else 400; unknown key 404), `GET`/`PUT /api/v1/settings/alerts` (API only, validated: 400). `PUT /api/v1/climate/facades` (facades plus their shading in one atomic save; JSON only, 415 otherwise; 400 on a validation error and nothing is written) is admin only like the other climate routes: 401 without a session when the password is on. These routes only list, acknowledge or snooze; an alert never runs a command and never touches a lock. `POST /api/v1/variables/:id/value` (set a variable's value; typed: 400 on a wrong type, 404 unknown id) is admin only like every core route: with the password on and no session it answers 401 and changes nothing.

## User port roles

| Role | PIN | Session scopes | Notes |
|---|---|---|---|
| `admin` | yes (4-8 digits) | `read control view account` | Sees tiles up to `admins`. Same capabilities as `user` on this port; "admin" only widens visibility |
| `user` | yes | `read control view account` | Sees `household` and `everyone` tiles |
| `guest` | none (`pin_hash` NULL, login passes) | `read control` | Sees `everyone` tiles only; no tokens; no AI requests; no climate control; no unlocking scenes/automations |

## Scopes

| Scope | Granted to | Allows |
|---|---|---|
| `read` | sessions, API tokens `["read"]`, `["read","control"]` | `GET me`, `model`, `energy`, `climate`, `events` (SSE) |
| `control` | sessions, API token `["read","control"]` | `POST tiles/<id>/press`, `POST climate/*`, `POST ai/requests`, and `POST scenes/<tileId>/run` (bearer only) |
| `view` | sessions only | `GET/PUT view` (personal tile order) |
| `account` | sessions of admin/user only | `GET/POST/DELETE tokens`, `PUT pin`, `GET shortcuts`, `GET/POST/DELETE passkeys` (Face ID credentials; sessions only, never guests, never API tokens) |
| `trigger` | API token `["trigger"]` only | `POST webhook/<name>` and `POST scenes/<tileId>/run`, bearer only. Nothing else (no `read`, no `control`) |

Language of server-written texts on the user port (tile state texts, press `reason`/`message`, SSE tile events, webhook and scene-run replies): the signed-in user's language (`users.lang`), else the household language; guests and unauthenticated replies use the household language. German is the default. HTTP `error` fields stay English (developer-facing; the app maps the codes itself). Webhook replies configured by the admin are sent as written. No text carries an entity id, rule id or token.

Shutter presets (`tile.shutter`) are pressed with `POST tiles/<id>/press {preset: index}`: scope `control`, same `canSee` check as any tile, guests only for tiles visible to everyone; the index refers to the tile's own list, a non-shutter tile or unknown index is 400. Extras (`tile.show`) are read-only text in `tileState`; lock and button entities cannot be extras, and no entity id reaches the user port. `POST /api/v1/panels-move` is admin port only.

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
| Face ID credentials (`GET passkeys`, `POST passkeys/options`, `POST passkeys` with PIN re-check, `DELETE passkeys/<id>`; `account` scope, 10 per minute; HTTPS + host name only) | - (403) | Y (sessions only) | Y (sessions only) |
| Scene run via bearer or webhook of a rule that unlocks a flagged lock | 403 / skipped | 403 / skipped | 403 / skipped (`webhooks.allowUnlock` does not matter) |
| Variable tile | read-only for all | | |
| Energy screen | by `energy.allowed` | | |
| Climate screen / control | - | Y if `visibleTo` admits | Y |
| Free-text AI request | - | Y (only when provider setting on) | Y |
| Create/list/revoke API tokens, change PIN, shortcuts list | - | Y | Y |
| Web Push: status, subscribe/unsubscribe this device, send test, per-event opt-in (`/api/v1/app/push/*`) | - | Y (sessions only; `account` scope) | Y (also admin-only events: backup failed, home controller offline) |
| AI chat (`/api/v1/app/chat*`: messages need `read`, confirm needs `control`, both need `account`; only when `ai.chat` and the provider are on, else 404) | - | Y (sessions only) | Y (sessions only) |
| Personal view | Y | Y | Y |
| Own language override (`PUT /api/v1/app/lang` `{lang:'de'\|'en'\|null}`, `account` scope; `me` and `login-options` return the effective / household `lang`) | - | Y | Y |
| Household language (admin port `GET/PUT /api/v1/settings/ui`; JSON only, 400 on an unknown language, 401 without session when the password is on) | n/a | n/a | admin port |
| Setup wizard skipped steps (admin port `GET/PUT /api/v1/settings/setup`; JSON only, 400 on an unknown step id, a non-list or more than 10 entries, 401 without session when the password is on) | n/a | n/a | admin port |
| Alerts strip on Home (`GET /api/v1/app/alerts`, `read` scope, 403 for guests, 404 when no alerts instance is wired; read-only, no acknowledge or snooze on this port): user = battery, unreachable and window alerts of devices with a published tile the role can see, plus weather; admin = everything; rows carry kind, level, name, room, sinceMs and tileId only (no entity id, alert key or link) | n/a | Y (limited) | Y (all) |
| Webhook / scene via bearer token | n/a (no tokens) | token scope | token scope |

## Matrix: what a token can do

| Endpoint | `read` | `read`+`control` | `trigger` |
|---|---|---|---|
| `GET me/model/energy/climate/events` | Y | Y | - |
| `GET alerts` (non-guest roles only; guests get 403 even with `read`) | Y | Y | - |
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
- Starter pages: `GET`/`POST /api/v1/panels/starter` are admin-port routes like the other panel routes: 401 without a session when the password is on (regression in `test/panels-starter-test.js`). POST creates pages and publishes each one (owner decision 2026-11-27; strict validation still applies, failures stay drafts), household visibility, no locks, scenes or automations. `POST /api/v1/panels` publishes on create the same way; PUT edits stay drafts (regressions in `test/panels-starter-test.js`, `test/panels-api-test.js`, incl. the deny case of a lock/unlocking-scene tile for everyone).
- Commands from the user app always use `source: manual` and the user's name as actor, so they create leases that suppress rules and Climate.
- `managedBy: 'climate'` rules cannot be edited, deleted or toggled over any API, admin or user port (409), until converted. Imported rules that do not validate cannot be switched on or run on either port; scene runs of such rules answer 409 with a generic reason.
- AI drafts: see `automation.md` for the deny list.
- Ecowitt push: no identity; pushes are ignored until a PASSKEY is configured on the Ecowitt admin page, then only that PASSKEY is accepted.
- Legacy database import (`POST /api/v1/rules/import-legacy-db`, raw admin route): 403 with proxy headers, 421 bad Host, 401 without a session when the password is on, 415 unless `application/octet-stream`, 413 over 16 MB, 400 for a non-SQLite file or one without the `rules` table, 409 before the HCU has connected. Imported rules are always disabled. `test/legacy-db-import-test.js`.
- Wunderground (`/wunderground`, `GET /api/v1/wunderground`, `PUT /api/v1/wunderground/settings`, `POST /api/v1/wunderground/test/station`, `POST /api/v1/wunderground/test/upload`): admin tier, 401 without a session when the password is on, JSON-only. Read-only toward the house (no `send`, `{id:'wunderground'}` in the arbiter router refuses commands). The upload test answers 409 unless the upload is enabled and 429 within 10 s of the previous test; secrets are never returned.
- Warnings (`/warnings`, `GET /api/v1/weather/warnings`, `GET|PUT /api/v1/weather/warnings/<heat|frost|storm|stale>`, `POST .../test`, `POST .../reset`): admin tier, JSON only, 64 KB, 401 without a session, no secrets in any response. The test is pure and switches nothing; reset only clears the warner state (409 when not triggered, and for stale); PUT is a partial settings save (out of range: 400, nothing written; cross-field fixes reported in `clamped`). The "notify me" button uses `POST /api/v1/webpush/templates/weather.warning` with an alarm entity (a lamp or lock is refused with 400) and always creates a **disabled** rule.

## Gaps to know

- No per-role limit on what a rule may do: whoever can edit rules (admin port) can write `lock` actions.
- Webhook-by-name has no role check beyond holding a `trigger` token (guests cannot hold one). A webhook rule that **unlocks** a door is skipped unless the setting `webhooks.allowUnlock` is true (default false; `PUT /api/v1/settings/webhooks`, admin port). Scene tiles that unlock are unaffected by this setting (guests are denied there).
- With the admin password off, the admin port is the weakest link and bypasses every user-port role.

`GET/PUT /api/v1/mail-reports`, `GET /api/v1/mail-reports/preview` and `POST /api/v1/mail-reports/test` are admin only (401 with the password on and no session); the test only mails the stored address. `/channels`, `/api/v1/notify/smtp-providers`, `POST /api/v1/notify/smtp/test` and `POST /api/v1/push-users/:id/test` are admin only (401 / login page with the password on and no session; 415 for non-JSON). Admin port: `/push` and `/api/v1/webpush*`, `/api/v1/settings/webpush` (one tier, like the rest of the admin port). API tokens lack the `account` scope, so they get 403 on every push route; guests get 403. A user cannot unsubscribe another user's device (`DELETE` only matches own rows, and answers the same either way).

`GET /starter-ideas`, `GET /api/v1/starter-ideas` and `POST /api/v1/starter-ideas/:key` are admin only (admin port, 401 with the password on and no session; nothing on the user port). The POST only ever saves a rule disabled (`starter-<key>`, no `managedBy`), validates it, refuses a rule with a lock action and refuses a lock id as any device; candidate lists use a capability allowlist so a lock never appears. There is no enable, PUT or DELETE route: the owner enables the rule on `/rules`.


Admin port: `GET /api/v1/usage?kind=...` (what uses a group, variable, time profile, calendar event or push user/group) is an ordinary admin route: session required when the password is on. It returns names and page links only, no secrets. Core `DELETE`/`PUT` answer 409 for things in use (see `docs/automation.md`).

Phase 4-6 close-out check (2026-11-23): every route below is admin port only (session required when the password is on) and nothing from Phases 4-6 is on the user port (`lib/web/userApi.js` has no mail-reports, starter, setup, appliances, hcu, migrate, integration-guide or shading route; its route list is login-options, login, logout, me, lang, shortcuts, model, ai/requests, alerts, energy, climate, events, tokens, pin, push/*, view, chat/*). `POST /api/v1/climate/shading/enabled` (per-side "Automatisch fahren" switch; only toggles that facade's managed rules), `GET /appliances` and `POST /api/v1/appliances/:id/(calibration/(start|evaluate|apply|cancel)|reset)` (recording wizard; writes only the learned profile, no device command), `GET /hcu` (read only), `GET /migrate` (legacy import UI), `GET /integration-guide` (guide page, installs and runs nothing), `GET/PUT /api/v1/settings/setup`, `GET/POST /api/v1/panels/starter`, `/api/v1/mail-reports*` and `/api/v1/starter-ideas*` (see above).

Admin port additions (Face ID): `PUT /api/v1/locks/passkey {entityId,on}` (lock entities only: 400 for others, 404 unknown) and `POST /api/v1/users/<id>/revoke-passkeys` are admin port only like the rest of the port (one tier; session when the password is on). User-port route list now also has `passkeys*` and `tiles/<id>/challenge`.
