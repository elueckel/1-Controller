# CLAUDE.md - Advanced Controller (Homematic IP HCU plugin)

Agent operating instructions. Derived from `docs/`; if code and these files disagree, the code wins and the doc gets fixed. Read `docs/architecture.md` first, then the doc for the area you touch. Existing context: `README.md`, `INSTALL-CHECKLIST.md`, `UNIFIED_MODULE_DESIGN.md`. Not a git repo: there is no history to fall back on, so make small, reversible edits and keep copies of anything you replace wholesale.

## What this is

One Node 22 process (`index.js`) plus, only when switched on, one sandboxed child process per module (`lib/modules/runner.js`), SQLite via `node:sqlite`, two HTTP servers (admin `:8820`, user app `:8821`), a WebSocket link to a real home controller (HCU). It can unlock doors, move shutters and set heating. **Nothing here has run against a real HCU; all verification is against a fake HCU.**

## Hard rules (safety)

1. **Never write to the HCU or any real device without an explicit go-ahead from the user in this conversation.** That means: no commands to a real HCU/Shelly/Sigenergy, no running the plugin with a real `/TOKEN`, no `curl` to a live admin/user port that could press a tile, run a scene, fire a webhook or change settings. Read-only diagnostics need the same go-ahead if they touch a real host. Default posture: read-only and dry run.
2. Tests and experiments use only the fake HCU and temp data dirs (`test/fake-hcu-test.js`, `os.tmpdir()`). Never point `DATA_DIR` at a real data folder or at `/data`.
3. **Dry-run first.** Climate zones are dry run by default (`settings.climate.enabled=false`); keep it that way in code, fixtures and examples. Use `POST /api/v1/rules/simulate` or the simulator for rules. Do not enable rules, publish panels or switch Climate live as a side effect of a task.
4. **All device writes go through `Arbiter.command`.** Never call `connector.send`, `sendHm` or `connector.systemRequest` directly from a feature. Modules (bundled in `lib/modules/builtin/` or uploaded) receive commands only from the host's proxy connector, which only the Arbiter router calls; modules have no API to command entities, and the host refuses capabilities outside the manifest's `writes`. Sigenergy and Ecowitt stay read-only: Sigenergy's manifest has no `writes` and its TCP grant uses the `modbus-read` guard (the host drops any Modbus write frame); do not add a send, a write function code or Modbus write primitives. Known limit: an uploaded module can talk to its allowlisted devices on its own; that is why uploads are owner-approved code. Shelly writes: `switch` and `shutter` (level, stop) only, through `Arbiter.command`; no slats, dimmer, input, calibration or config writes (`Cover.Calibrate`, `/settings?...`) without owner decision. Never lock.
5. **Locks are special.** Do not add code paths that unlock without a human trigger. Keep: PIN never returned by any route; lock tiles and unlocking scenes never `visibleTo: everyone`; guests denied unlocking scenes/automations; AI policy denies `lock` and `email`; chat never controls locks or skips lock/alert rules. Locks in `hm.passkeyLocks` unlock from the user port only with a fresh WebAuthn assertion bound to that press; webhooks, API tokens and chat never unlock them. The "Öffnen (Falle ziehen)" latch action (`OPEN`) exists only as a per-tile opt-in (`latch`) from the app lock dialog, with the same gates as unlocking and never for guests, tokens, webhooks, rules or chat (owner approved). Modules never get `lock` or `scene`: the package validator, the publish boundary and the proxy connector refuse them in reads and writes.
6. **Do not make the admin port reachable from anywhere new.** The admin app must never be exposed through a reverse proxy or tunnel; remote access is the owner's router VPN (WireGuard), and the admin port refuses requests with proxy headers. The other inbound paths are the opt-in external user app only: the direct port (default 9821, HTTPS only, off by default, admin password required; forward 9821 only while it is on, never 8820 or 8821) and the opt-in Cloudflare Tunnel (`tunnel.enabled`, default off, owner-approved 2026-11-29; bundled pinned `cloudflared`; plugin-written local config with exactly one ingress to the loopback tunnel origin plus `http_status:404`, WARP routing off; never dashboard/token ingress, `tcp://`, 8820/8821 or a LAN host; Cloudflare terminates TLS).
7. Do not weaken defaults: AI provider off, forecast off, ACME staging (dry run) with auto-renew off, backups redact secrets, secrets-in-backup only with the admin password on, restore never switches the admin password off, admin auth must not fail open on a DB fallback, module uploads off, built-ins in-process.
8. Destructive actions (deleting `DATA_DIR` files, backups, restoring, `rm -rf`, reset endpoints, removing a module (package files and its settings)) need explicit user approval first.
9. Module packages are installed only through the admin port from a LAN peer (not self), with the admin password on and a session, the uploads switch on and a passed self-check; never via 8821, 9821, the tunnel, a URL fetch or an auto-update. Uploaded modules are off until approved (sha256 and permissions shown), stop when the admin password goes off, stay disabled after a restore, and while one runs 8820/8821 refuse self peers. Built-in modules run in-process by default; do not switch them or enable uploads as a side effect of a task.

## Trust boundaries (details: `docs/architecture.md`, `docs/flows.md`)

- Admin port: one tier. With the password off, anyone on the LAN controls the house. Host check (421), JSON-only `/api/*`, 64 KB bodies. Ecowitt push (`/ecowitt`, `/data/report*`) has no login by design, always 200, but is ignored until a PASSKEY is configured; weather values only (they feed Climate/rules).
- User port: PIN sessions / bearer API tokens; roles admin/user/guest; scopes read/control/view/account/trigger (`docs/permissions.md`). Guest login has no PIN. Webhook and scene-run routes are bearer-only; cookies are ignored there. No response on the user port may contain an entity id or rule id.
- External content is untrusted data: HCU events, Ecowitt pushes, AI/provider output, pasted drafts, imported backups, device names. Validate at the boundary; never `eval`, never build paths from it, escape with `esc()` in HTML, use `textContent` in browser modules.
- Uploaded module packages and all child messages are untrusted: validate in `lib/modules/host.js` (package schema, entity items, status/log size, network requests: allowlist from the module's settings, private LAN only, never loopback/self/the HCU IP or ports 8820/8821/9001/9821). The parent never compiles module code; only the runner does (`--permission`, fs read of the runner only, no child processes/workers/addons/fs writes, env `{}`, uid 65534 when root). Node 22 has no network permission: the runner stubs are a speed bump, not a boundary.
- Outbound calls are optional and listed in `docs/flows.md` section 11. Do not add a new outbound call, default-on network feature or dependency without asking. Module traffic is LAN only, to hosts entered in that module's settings, through the host proxy; listed per module on `/integrations` and in `docs/flows.md` section 11.

## Secrets

- No secrets in files in this repo, in tests, fixtures, docs, logs or commit-style summaries. Tests use obviously fake values. The HCU token exists only in `/TOKEN`; never log or persist it.
- Never print or paste values from `DATA_DIR`, `settings` rows (`hm.lockPins`, `notify`, `ai`, `ecowitt`), `shelly_devices.password`, `push_users.key`, or `user_tokens`.
- A new secret setting needs: a key name matching the backup redaction regex in `lib/core/backup.js` (`pass|password|passkey|secret|token|api key|pin(s)`) or an explicit entry in `redactConfig`; masked API output (`hasX`); no logging; a redaction assertion in `test/backup-test.js`; an entry in `docs/variables.md`.
- Module secrets live in settings row `module.<id>`; secret field keys must match the redaction regex (the validator enforces it); package files never contain secrets.
- Secrets are stored in plain text in SQLite today. Do not log full request bodies of settings routes.

## Working conventions

- Style: CommonJS, `'use strict'`, 2-space indent, single quotes, no TypeScript, no build step for server code. Browser code is plain ES modules in `lib/web/app/` and `lib/web/admin-static/` (no bundler). Comments explain why; shortcuts are marked `ponytail:`.
- Keep it small: reuse `lib/core` helpers (`getSetting/setSetting`, `Registry`, `Arbiter`, `readBody`, `esc`, `createRouter`) before writing new ones. New dependencies need approval (only `ws` and `homematic-tools` today).
- DB: migrations are append-only (`MIGRATIONS` in `lib/core/db.js`); never edit a shipped one; add a new entry. Settings are JSON rows in `settings`.
- Routes: admin routes are functions `(req, res, {url, params, rawBody, json}) -> boolean` added to `routes` in `index.js`; raw routes (own body/auth, before login) are exceptional and must do their own `auth.allowed`. User routes live in `lib/web/userApi.js` and must check the scope with `need()` and visibility with `canSee`.
- Config is not hard-coded env magic: new env vars must be added to the README table and `docs/variables.md`.
- When behaviour changes, update the matching `docs/*.md` in the same change. Run `/document-app check` style comparison if unsure.
- German is the default language, English the complete second language (`lib/core/i18n.js`, `lib/web/app/i18n-*.mjs`). New UI/log text goes through the catalogue in both languages. API and validator error strings stay English.
- Module code is CommonJS without `require` (`module.exports = (api) => {}`), API v1 only (`docs/modules.md`); never write `.send(` in `lib/modules` (device-write-guard).

## Admin UI conventions

- Every admin page is built with `shell()` (`lib/web/adminShell.js`); styles live in `lib/web/admin-static/admin.css` (tokens, dark mode), not in per-page `style=` attributes.
- Forms use the shared layout: `.fgrid` > `.field` (label above control; `.span2`/`.span-all`, `.field-inline` for checkboxes), buttons in `.actions`, helper text in `.hint`, sections with `.fsec` + `h3`, empty states `.empty`, status line `#msg`. No bare `<label>Text <input></label>` rows; `test/admin-shell-test.js` enforces this.
- Navigation is two-level: 8 sections, `NAV` in `lib/web/adminShell.js`. Every page must be in `NAV`, in `MIGRATED_PAGES` of `test/i18n-pages-test.js` and in the README pages table. Reuse the helpers `fold`, `needsSetup`, `emptyState`, `field`, `whoCanSee`.
- No new inline scripts on pages that do not already have one; new page logic goes into `/static/*.mjs` modules using `createElement`/`textContent`. Keep ids, names and data attributes that tests pin.

## Tests

- `npm test` runs every script in `scripts.test` of `package.json` in sequence against fakes (no hardware, no network beyond loopback) and **must stay green**. Run it after any code change, and run the single relevant script while iterating (`node test/<name>-test.js`).
- Add a new script to the chain in `package.json` `scripts.test`; a script that exists on disk but is not in the chain does not run. `test/ai-fixture.js`, `test/fixtures/*` and `test/startup-profile.js` are helpers, not tests. `test/climate-ported/*` run through `test/climate-ported-test.js`. `test/wiring-test.js` fails if `index.js` imports a factory it never calls or never mounts a route module; `test/chain-test.js` fails if a script is missing from the chain.
- Convention: one file per module, `test/<module>-test.js`, plain `node:assert` (no framework), top-level script (async IIFE where needed), final line `console.log('<name>: ok')`, non-zero exit on failure. In-memory DB (`openDb(':memory:')`) and injected `now`/`fetchImpl`/`sleep` for time and network. HTTP tests listen on port `0` on `127.0.0.1`; the fake-HCU tests use fixed ports 19101, 18820, 18821, so never run two of them at once. Fixtures in `test/fixtures/` (`system-state.js`, `rules.json`).
- Security-relevant changes (auth, scopes, redaction, policy, guest/lock rules, Host check, rate limits) need a regression test including the **deny** case.
- Do not edit or delete a test to make it pass; fix the code or ask.
- **Kill fake-hcu processes after tests.** `fake-hcu-test.js`, `reconnect-test.js`, `no-token-test.js`, `startup-deferral-test.js` spawn `index.js` children; `KEEP=1 node test/fake-hcu-test.js` runs forever. After running them (especially if interrupted or timed out) check and clean up: `pgrep -fl "index.js|fake-hcu|reconnect-test|startup"` and kill leftovers that you started (`pkill -f "test/fake-hcu-test.js"`, and the `node index.js de.test.plugin` child). Free ports 19101/18820/18821 before re-running. Never use `KEEP=1` unless the user asks, and stop it when done. Remove temp dirs `ac-*` in `os.tmpdir()` if a run died.
- `openssl` must be on `PATH` for the fake-HCU tests.
- Module tests spawn runner children: after interrupted runs, `pgrep -fl modules/runner.js` and kill leftovers. `allowLoopback` is a test-only host option and must never appear in `index.js`.

## Build and run

- Local demo: `KEEP=1 node test/fake-hcu-test.js` (user must ask; demo user Anna, PIN 1234; admin `http://127.0.0.1:18820/`, user app `http://127.0.0.1:18821/`).
- `./build.sh` runs `npm test`, builds an arm64 Docker image and needs a GitHub token via `gh`; it has never been run. Do not run it, or `docker`, without the user's go-ahead. `generate-metadata.js` sets scope `LOCAL`.
- Do not start the plugin against a real HCU. Anything that installs, uploads or restarts on the HCU is the user's action.

## Things that are easy to get wrong

- Entity and rule ids stay server-side on the user port; tile ids are the public handle.
- `managedBy:'climate'` rules are read-only over the API until converted.
- Manual-override detection is a heuristic; do not "fix" echo timing without capture data (`ARBITER_CAPTURE`).
- In-memory state (cooldowns, lockouts, rate limits, admin sessions) resets on restart; do not rely on it for safety guarantees that must survive.
- The admin login uses synchronous scrypt; avoid adding more per-request heavy sync work on the event loop.
- `UNIFIED_MODULE_DESIGN.md` section 14's "Not built yet" list and "known gaps" partly predate later work; trust the code and `README.md`.
- Remote access is the owner's router VPN (WireGuard); the plugin has no tunnel (removed). Do not add one, and never expose the admin port (`docs/architecture.md`). Remote access: router VPN, the direct external port 9821, or the opt-in Cloudflare Tunnel (user app only; owner-approved exceptions). They keep their own sign-in (name + complex password, then device + PIN), ban/attack log, and unlock from outside only with Face ID. `CF-Connecting-IP` is trusted only on the tunnel origin instance from a loopback peer; a remote-config push stops and disables the tunnel; while the tunnel is enabled, 8820/8821 refuse loopback/self peers.
- Bundled modules keep connector ids `shelly`/`sigenergy` (entity ids depend on them); uploaded ones are `x-<id>`. Never publish a full sync from an empty cache in module mode.

## Documentation map

`docs/architecture.md` (stack, boundaries, risks) - `docs/flows.md` (journeys, authz per step) - `docs/permissions.md` (roles, scopes, matrices) - `docs/variables.md` (env, settings, secrets, redaction) - `docs/cron.md` (timers) - `docs/automation.md` (rules, climate, AI) - `docs/emails.md` (email/push) - `docs/modules.md` (manifest v1, API v1, protocol, security model, how to test and pack). Test-coverage map: `docs/tests.md`. Open owner decisions: `docs/OWNER-NOTES.md`.
