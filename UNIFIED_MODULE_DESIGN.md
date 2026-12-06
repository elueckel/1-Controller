# Unified Homematic module: design and build brief

Status: design agreed in discussion, not yet built. Date: 2026-11-02.
Purpose: hand-over so the build can continue in a local session with access to the plugin repositories.

Important limits of this document:
- It was written from the release notes only (this repo holds readmes and tarballs, not source). Nothing here was checked against the actual code of Advanced Rules, Climate, Reports, Sigenergy or Shelly. Verify every "port" assumption against the code first.
- The merged cross-repo graph mentioned in CLAUDE.md lives on the local machine: `/Users/enno/Documents/ClaudeCode/homematic-tools/graphify-out/graph.json`. Use `graphify query "<question>" --graph "<that path>"` for cross-plugin questions.

---

## 1. Goal

Replace the separate plugins (Advanced Rules, Advanced Climate, Advanced Reports, Advanced Ready, Sigenergy, Shelly, Ecowitt weather station) with one HCU module that has:

1. One installation and one configuration instead of several.
2. A user-facing web app (phone, tablet, PC) organised by rooms, with buttons linked to devices or backend functions, fixed values, scenes, energy, climate, and a personal "My view" stored server side.
3. An admin app that reaches into devices, rules, climate, reports and builds the user panels.
4. Later: an AI assistant that proposes rules, scenes and tiles (design for it now, build later).
5. Actuator systems (Homematic, Shelly, Sigenergy, Ecowitt) each keep their own configuration page as a connector.

Non-goals for now: migration tooling for old plugin data (few users, ignore), AI in the live control loop, HomeKit bridge.

## 2. Decisions taken

| Topic | Decision |
|---|---|
| Packaging | One module, one container, two web servers: user app on :10000, admin on :10010 (ports illustrative; verify the HCU plugin framework can expose two ports) |
| Process model | Single process, strict module boundaries. Every connector call async with timeout and circuit breaker. Reports and web must only use core via API/bus so they can move to a worker later |
| User identity | PIN to start (household PIN, per-user personal views). Guest view for shared tablets |
| Arbitration | Needed. Manual overrides hold for a configurable period (fixed duration, end of day, next schedule point, next rule action). Configurable globally, per entity class, per rule |
| Advanced Ready | Moves into Rules. Definition still needed (see open questions) |
| Sigenergy | Connector via Modbus TCP |
| Shelly | Connector via REST/HTTP |
| Ecowitt | Becomes its own connector (leaves Climate). A weather service prefers the local station and falls back to a forecast provider |
| Restart behaviour | On restart all rules are re-evaluated and fire if due. Pending wait steps are NOT resumed |
| Rule schema | One versioned JSON schema shared by editor, simulator, tests and later the AI. Simulator remains a major feature |
| Device replacement | Wanted if buildable. Build entity-to-device indirection from day one (section 4) |
| Rules code base | New shell, port the Rules engine into it (section 6) |
| Climate | One cohesive admin section on top of the shared core. Supervisory control first (section 7) |
| AI | Later. Plan the seams only (section 10) |
| Siri | Optional. Shortcuts plus webhook first (section 9) |

## 3. Architecture

```
 Edge:   User server :10000            Admin server :10010
         (published panels, commands,   (builder, rules, devices, climate,
          live events, own view)         reports, connectors, system)
              one API layer (REST + live event stream), shared auth
 Feature modules:  Panels/Views  Scenes  Rules  Climate  Reports  AI (later)
                   (modules talk only through core services, never directly)
 Core:   Entity registry + rooms/areas   State store   Event bus
         Command arbiter                 Scheduler + calendar (time, astro)
         Variables + groups              Persistence   Users/auth (PIN)
         Notifications (ntfy, SMTP)      Audit/event log   Hysteresis utility
 Connectors:  Homematic (HCU)  Shelly (REST)  Sigenergy (Modbus)
              Ecowitt (local)  Forecast provider  HTTP source  AI provider (later)
```

Rules for the layering:
- Feature modules import core, never each other. Enforce with folder layout and a lint rule.
- Everything is an entity with state and capabilities. Rules, Climate, Reports, panels and the AI work only on entities, never vendor APIs.
- Connector contract: discover entities, publish state changes, accept commands, report health. Each connector has its own configuration page in the admin.
- Start with a small capability set: switch, dimmer, shutter (position and tilt), temperature, humidity, power, energy, battery level, setpoint, lock, colour. Do not model everything up front.
- Time and calendar logic (time profiles, calendar, holidays, school holidays, season, sun position, astro) lives in core. Rules and Climate both use it.

## 4. Entity model, arbiter, device replacement

- Entity: stable internal ID, capability, room/area, unit, aliases/labels, and a binding to a connector device and channel. Rules and panels reference the entity ID only.
- Device replacement: admin action "rebind entity". Check capability and unit compatibility (watch for inverted shutter scales and tilt support), list the affected rules and panels before saving.
- Rooms are physical; "areas" are view groupings (for example Living area = Living room + Winter garden). Merging is a display grouping only. Devices keep their real room, so rules referencing a room keep working.
- Command arbiter: every command has a source (manual, scene, rule, climate, AI), priority, optional correlation ID. Per entity a lease records who holds it and until when. Rules have "respect manual override" (default on). A skipped action is logged with the reason ("skipped: manual override by Anna until 23:59").
- Physical wall switch detection: tag every outgoing command with a correlation ID. A state change that matches no pending command counts as manual and takes the lease. Test echo timing against real Homematic and Shelly early.
- Persist leases across restarts. Otherwise the restart re-evaluation will undo manual changes.

## 5. Connectors

| Connector | Transport | Notes |
|---|---|---|
| Homematic | HCU plugin API (one shared connection) | Check what the plugin API allows per plugin. Door lock settings move here from Rules |
| Shelly | REST/HTTP (local) | Per-device timeout, mark entities unavailable on failure |
| Sigenergy | Modbus TCP | Register map, polling interval, write protection for control registers |
| Ecowitt | Local gateway | Produces outdoor temperature, wind, solar radiation, rain entities. Moved out of Advanced Climate |
| Forecast | HTTP provider (for example Open-Meteo or DWD) | Needed for Climate. Define fallback when stale |
| HTTP source | Generic HTTP/JSON | Replaces Rules "external sources" for real external data |
| AI provider | OpenAI-compatible endpoint (for example IONOS AI Model Hub) | Later. Outbound HTTPS from plugins is expected to work (Rules already sends SMTP to IONOS); verify with a spike |

## 6. Advanced Rules integration

Approach: build the new shell (core, entity registry, bus, arbiter, connectors, API) fresh. Port the Rules evaluator, triggers, conditions and action runner behind the new interfaces. The Rules changelog is the executable specification: turn each fixed bug into a regression test before porting.

What moves where:

| Advanced Rules today | New home |
|---|---|
| Triggers, conditions (AND/OR groups), action sequences, simulator, rule log | Rules module |
| Device and variable picker (shows room) | Entity registry |
| Groups (switch, shutter, dimmer, colour and others) | Core entity groups |
| Variables | Core variables |
| Time profiles, calendar, holidays, school holidays, season, sun position, astro | Core time and calendar service |
| External sources from other plugins | Removed. Reports/Climate values are entities and variables |
| External sources over HTTP with window aggregation | HTTP source connector. Window aggregates can come from the Reports recorder |
| ntfy push, e-mail (SMTP) | Core notifications (shared with Reports) |
| Door lock settings | Homematic connector |
| Backup, restore, global log | Core persistence and audit |
| Advanced Ready | Rules module |

Engine design:
1. Triggers come from the event bus and the scheduler. Build an index entity -> rules at load.
2. `evaluate(rule, snapshot, now)` is a pure function returning whether it fires plus a trace of each condition and measured value. The simulator and "use real current values" run the same function on a state snapshot. The rule log stores the trace.
3. Actions issue service calls through the arbiter with source "rule" (for example `climate.set_mode`, `scene.run`, `notify.send`). They never touch devices directly.
4. A scene is a rule with a manual trigger ("Jetzt auslösen" already exists). The Scenes screen lists rules flagged as scenes.
5. Restart: re-evaluate all rules. Each action type declares whether it is idempotent. State-setting actions run on the restart pass; send actions (push, e-mail) do not. Pending waits are dropped, and the rule log records "sequence interrupted by restart".
6. Add hysteresis and minimum dwell time to comparison triggers (core utility shared with Climate).
7. Add a webhook trigger type (used by Siri/Shortcuts and other callers).
8. Rule schema is versioned JSON with a migration path.

## 7. Climate

One cohesive admin section on top of the shared core (zones, schedules, modes, weather reactions, shading).

Controller decision: start with option A.
- A. Supervisory: Homematic thermostats and groups keep their own control loop and fail-safe. The module adjusts setpoints, modes and profiles. If the module is down, heating still works.
- B. Takeover: the module runs the loop with hysteresis and minimum on/off times. Only needed where the module itself switches a heat source. Higher risk.

Requirements by size:
1. Simple heating by temperature and time (small): zones with comfort, eco, away setpoints, using core time profiles and calendar, modified by presence and window state.
2. Cold ahead, heat more (medium): forecast minimum over the next N hours raises the setpoint or starts earlier. Lead time tunable per zone (underfloor heating is slow). Keep it a simple curve, not a model.
3. Hot: no heating, open windows (small to medium): outdoor above threshold locks heating out (summer lockout). "Open windows" is advice via push unless windows are motorised.
4. Heat ahead, close blinds (medium): forecast maximum, solar radiation (Ecowitt), sun azimuth per facade, hysteresis and dwell so clouds do not cause flapping.

Structure: Climate computes signals as entities (summer mode, heat expected, solar gain per facade, heating demand). Rules consume them to move blinds. A "Shading" preset in the Climate page can generate managed rules (read-only in the Rules editor, marked "managed by Climate"). No second actuator engine.

Fallback first: with no forecast or no outdoor value, Climate behaves as the plain schedule. Most of the effort is tuning and failure modes, not code. The climate UI also shows the reason when a rule pauses a zone (taken from the arbiter trace).

## 8. Persistence

- One SQLite database (WAL) for configuration, rules, rule state, leases, user views.
- A separate SQLite file for time series (Reports) with retention and downsampling, so a full or corrupt history cannot damage configuration.
- Versioned migrations from day one. Export/import and backup/restore as one core feature.
- Panels and personal views are stored as JSON data, not code.

## 9. API and access

- Versioned REST (`/api/v1`) for configuration and commands, plus one WebSocket or server-sent event stream for live state. No polling from the UI.
- Roles: admin, user, guest. User port exposes only published panels, a command endpoint restricted to entities in those panels, and the user's own view. Admin port exposes everything.
- Siri / Apple Shortcuts (optional, small): a per-user scoped token, endpoints for "run scene" and a webhook trigger for rules. Shortcuts "Get contents of URL" calls it; the shortcut name is the Siri phrase; an Apple automation can call the same shortcut. The endpoint can return short text for Siri to speak. Do not expose the HCU port to the internet; use a VPN (WireGuard or Tailscale) or a relay you control. Verify that Shortcuts reaches plain HTTP on the LAN as needed; otherwise a local certificate is required.
- HomeKit bridge: later and only if Shortcuts proves too limited.
- Frontend: small framework (Preact or Svelte) or plain TypeScript with web components, shipped as a static bundle. React is not required.

### 9a. Remote access and phone clients (optional, undecided whether and when)

Status: idea only. Nothing here needs to be built now; it only constrains the API design.

- **Client choice:** the user app (section 11) is a PWA first: "Add to Home Screen", full-screen, live updates over the event stream. This costs almost nothing beyond the user app itself. A native SwiftUI app is a second client of the same API and only worth it for widgets, Siri/App Intents, Face ID/Keychain or background refresh (rough size: 3 to 5 weeks for a first usable version once the API is stable).
- **Remote access:** do not open a port on the HCU. The plugins serve plain HTTP with PIN login only. Use a VPN (WireGuard or Tailscale) on the router or a home server, with iOS On-Demand so it connects automatically. Whether a VPN can run on the HCU itself is unverified. A self-controlled relay is the alternative, and the only route to Apple push.
- **PWA catches to verify:** service workers and "Add to Home Screen" need HTTPS (or localhost), so plain HTTP on the LAN limits PWA features. Options: a local certificate trusted on the phone, or a reverse proxy with TLS in front. Also verify event-stream behaviour when iOS suspends the app.
- **Native catches (if ever):** App Transport Security blocks plain HTTP except local networking; local-network permission prompt; self-signed certificate needs pinning or a trusted local CA; Apple developer account and TestFlight; push without VPN needs an APNs relay (today's ntfy app already covers push).
- **API requirements that keep both options open:** versioned `/api/v1`, per-user scoped tokens (already planned for Shortcuts), a live event stream with resume or full-state resync after reconnect, no cookie-only auth, and CORS/TLS settings that do not assume a browser origin.

## 10. AI (later, design the seams now)

- Provider abstraction with an OpenAI-compatible endpoint; URL and key configurable (IONOS, local model, other). Off by default.
- Version one only proposes drafts: reads a compact catalogue (entity names, rooms, capabilities, no history), returns a rule, scene or tile in the existing JSON schema, validated by the same validator. Nothing activates without human approval. Every draft is logged.
- Keep it out of the live control loop. Be careful with prompt injection through device names or external text.
- Seams to build now: JSON schemas for rules, scenes, panels; a validator; a draft store with approve/reject; an audit log; a catalogue export function.

## 11. UI mockup (already built)

Live canvas (private, owner only): https://claude.ai/artifact/1E2UoyGvSKwam3UnexA6N2
Source files from this session: `ui/project/` in the session scratchpad (also provided as `homematic-ui-mockup.tar.gz`). Files: `canvas.json`, `Main.dc.html`, `Favorites.dc.html`, `Scenes.dc.html`, `Energy.dc.html`, `Climate.dc.html`, `Tablet.dc.html`, `Admin.dc.html`. Format: Design Component pages (`.dc.html`) for the Claude Design canvas; they are mockups, not production code. Sample data and times are invented.

Screens:
| Artboard | Content |
|---|---|
| Main (Home) | Room chips; rooms as a sideways pager with the next room peeking in; each room has a large hero temperature, reading pills and a tile grid (light, shutters, heating, scene). Tiles toggle; last odd tile spans two columns. Header counts lights on, sun/moon theme switch, all lights off |
| Favorites (My view) | Personal tiles from any room, scene or value (for example Solar now). Edit mode: remove badges, "Add tile" slot. Text "Saved to your account on the home hub" |
| Scenes | Four scene cards (one active at a time), three automations with on/off switches, "Describe a scene to create" field (AI later) |
| Energy | Solar now, flow pills (home, battery, grid export), bar chart for today with dashed forecast bars, daily totals, battery bar |
| Climate | Comfort/Eco/Away mode, per-room target stepper, status text, "Why is the living area paused?" explanation card |
| Tablet | Left rail with time, rooms (merged area expanded), links to sections; centre tiles with scene shortcuts; right "Right now" status column |
| Admin | Port label, tabs (Panels, Devices, Rules, Climate, Reports, AI assistant, System), rooms/areas with merged area, tile grid with selected tile, values in status column, AI prompt field, tile settings panel (type, label, room, linked to device/function/variable, action, visibility), personal views list |

Navigation: bottom bar on phone (Home, My view, Scenes, Energy, Climate). On tablet the left rail holds rooms plus sections.

Design tokens (CSS variables, `dark` default, `light` variant; each screen has a sun/moon toggle):

| Token | Dark | Light |
|---|---|---|
| bg | #121A24 | #F2F5F8 |
| rail | #0E151D | #FFFFFF |
| surf (cards) | #1B2633 | #FFFFFF |
| surf2 | #223142 | #E9EEF3 |
| line | #2A3A4D | #D9E0E7 |
| line2 | #2F4157 | #C7D1DB |
| text | #EEF2F6 | #14202C |
| text2 | #D3DCE6 | #2F3F4F |
| mute | #9DAABA | #566676 |
| inv (selected chip / nav) | #EEF2F6 on #121A24 | #14202C on #FFFFFF |
| orb (icon circle) | #2A3A4D | #E6ECF2 |
| focus ring | #8FDCD3 | #0B6B66 |

- Active light/scene tile: gradient `linear-gradient(150deg, #F8D58A, #F2A65A)`, text #2A1700, soft amber glow shadow. Active climate/shutter tile: `linear-gradient(150deg, #A5E6DE, #6FC3C9)`, text #062B2B. Inactive: `surf` with `line` border. The glow on active tiles is the one bold element; everything else stays quiet.
- Type: Onest (400/500/600/700), tabular numerals. Page title 34 px/700, room title 30, hero value 52 to 60/500, tile label 16/600, secondary 12 to 14. No all-caps labels, sentence case.
- Shape: tiles radius 24, chips and buttons pill, touch targets at least 44 px, visible keyboard focus, reduced-motion respected.
- Interaction rules to keep: tiles are real buttons with `aria-pressed`; switches use `role="switch"`; icon-only buttons carry `aria-label`; state text is words (On, Off, Open, Closed), never colour alone.

Product notes from the design discussion:
- Climate screen must always explain why a rule or schedule overrode the user's setting.
- Personal views require identity (PIN). A shared wall tablet uses a guest view.
- If users can set targets in the Climate screen, define who wins (manual vs schedule) and for how long. This is the arbiter policy.

## 12. Suggested build order

0. Spikes (about a day each): outbound HTTPS from a test plugin; two ports exposed from one plugin; Homematic echo detection for manual changes; Modbus read from the Sigenergy.
1. Core: entity registry, state store, event bus, persistence, migrations, scheduler and calendar, users/PIN.
2. Arbiter with leases and the correlation-ID echo logic.
3. Connectors: Homematic first, then Shelly. Entities visible in a minimal admin.
4. Rules port: regression tests from the changelog first, then pure evaluator and simulator, then triggers, conditions, actions on the new core.
5. User app (Home, Scenes) and admin panel builder; PIN; live event stream.
6. Reports recorder and Energy screen.
7. Climate: supervisory control, forecast connector, weather reactions, shading preset.
8. Sigenergy (Modbus) and Ecowitt connectors (these can move earlier if energy or weather is needed sooner).
9. Webhook trigger and Shortcuts endpoint.
10. AI drafts.

## 13. Open questions and risks

- What exactly does Advanced Ready do? It needs a place in the rule schema.
- Can one HCU plugin expose two ports and keep an outbound connection to the HCU? Unverified.
- Runtime and language of the current plugins (decides libraries and how much code can be reused).
- Sigenergy Modbus: register map, write access, polling load.
- Rules may read Reports aggregates (for example 7-day average outdoor temperature) as virtual entities. Likely yes, to replace most external-source use.
- Echo/manual-change detection on the HCU may not expose who changed a state; the heuristic needs real-device testing.
- Restart re-evaluation: confirm the idempotency flag per action type, including for color/dim actions that only change attributes.
- Resource footprint of the merged module on the HCU: measure against the sum of the current plugin containers with a prototype.

## 14. Implementation status (2026-11-21)

Built in this folder, all covered by `npm test` (38 scripts, run against a fake HCU only; nothing has run on a real HCU yet):
- Core: entity registry and state store, event bus, SQLite with versioned migrations (7 so far), calendar/astro/holidays/time profiles, variables, groups, notifications (ntfy, SMTP), hysteresis.
- Homematic connector (state, push events, watchdog/resync, commands for switch, dimmer, colour, shutter, lock, heating-group setpoint), Shelly connector (REST, circuit breaker), connector contract and command router, derived appliance entities (finish detector from Advanced Ready).
- Command arbiter with persisted manual-override leases, echo/manual-change heuristic (capture mode `ARBITER_CAPTURE=1`, raw events `HM_LOG_EVENTS=1`).
- Rules: engine ported to entity keys (schema v2), validator, simulator, store/API, runtime with jobs and restart pass, `/rules` JSON page. Scenes are rules with a manual trigger.
- Admin (port 8820): optional password, entities/commands/leases, rules, appliances, Shelly, lock PINs, panel builder and users.
- User app (port 8821): PWA with per-user PIN login, guest, published panels, My view, Scenes and automation tiles, Energy/Climate lists, API tokens with scopes (`read`, `control`, `view`, `account`), optional TLS via `DATA_DIR/tls/user-cert.pem` and `user-key.pem`, tablet grid layout.

Added after the first status entry (slice 6, 47 test scripts): time-series recorder in its own `timeseries.db` (raw, hour, day rollups; compact before delete; corrupt file quarantined and recreated; recorder errors never reach rules or the arbiter; migration 8), aggregate entities (connector `reports`, stats min/max/avg/delta/integral) usable from rules, history query API and `/recording`, `/history` admin pages with SVG charts, and the Energy screen in the user app (settings key `energy`; grid power + = import, battery power + = charging; forecast hook returns nothing until a forecast connector exists). Ingest API from the old Reports plugin is dropped; mail reports and backup/restore are later slices.

Slice 7 (49 test scripts): Sigenergy connector (Modbus TCP, READ-ONLY: no write registers, no `send`; plant/inverter/optional wallbox; Energy settings auto-fill once from its entities; timeout bug of the old client fixed by dropping the socket) and Ecowitt connector (local push on the admin port via a `rawRoutes` hook that runs before body read and login so the endpoint always answers 200; PASSKEY trust-on-first-use; entities go unavailable after `staleAfterSec`; `CLIMATE_FIELDS` is the hook for Climate). Control path for Sigenergy (EMS modes, wallbox current) is designed but not built: needs a `controlEnabled` flag, an allowlist of writable registers and `mode`/`current` arbiter capabilities. Publishing entities to the Homematic app as virtual devices (migration 9 `hcu_published`) is deferred until a real-HCU check.

Slice 8 Climate (2026-11-22): forecast connector (Open-Meteo, DISABLED by default because it sends rounded coordinates; non-commercial free tier, CC BY 4.0 attribution; stale data goes unavailable; feeds the Energy forecast bars through `forecast(dayStartSec, n)` when kWp is set); climate signal entities on connector `climate` (summerMode, heatExpected, coldAhead, solarGain per facade, sunshine, warning.heat/frost/storm/stale; warner classes ported verbatim from Advanced Climate 2.15 into `lib/climate/weather/`, keep in sync; a missing or stale input publishes null/unavailable, the one exception being the storm warning forced on with `staleData`); heating zones with supervisory control (migration 9: comfort/eco/away, switch points from time profiles, lead time, cold boost, summer lockout, window and presence, rule pause through the auto-created variable `climate-pause-<zoneId>`, manual hold through arbiter leases, edge-triggered so a thermostat change holds until Climate's next change); control is DRY RUN until switched live on `/climate`; shading preset generating managed rules (`managedBy:'climate'`, 409 on edit until converted, regenerated when facades change); Climate screen in the user app (mode selector, steppers, Resume, "Why is the room paused?" cards; role-gated, no entity or rule ids in the payload).

Startup (fixed after an intermittent failure): index.js creates the Homematic connector early and defers every service start until after the first DISCOVER_RESPONSE (1 s fallback); `test/startup-deferral-test.js` proves DISCOVER stays under 200 ms even with a 300 ms busy-wait per service; `STARTUP_PROFILE=1` prints event-loop lag; `node test/startup-profile.js` is the measurement harness. Open: the cold first `rules.ready()` pass can still block the loop 100-300 ms on a fast Mac, longer on the HCU.

Verified read-only against a real HCU (192.168.1.10, 189 devices, 130 groups) with a diagnostic client (`de.lueckel.advanced-controller.diag`, token kept outside the project): the Connect API on port 9001 accepts a LAN client; DISCOVER arrives ~66 ms after connect; HEATING groups carry `actualTemperature`, `humidity`, `valvePosition`, `windowState`, `setPointTemperature`, `minTemperature`, `maxTemperature`, `controlMode`, `metaGroupId`; events arrive as batched transactions (DEVICE_CHANGED plus several GROUP_CHANGED) with NO origin field, so manual-change detection stays a heuristic; the mapper turned the real state into 375 entities in ~3 ms. 73 of the devices are `PLUGIN_EXTERNAL` (other plugins' virtual devices), so `hm.ignorePluginDevices` (default on, switch on `/hm`) skips them.

Slice 9: backup/export/restore (`lib/core/backup.js`, `/system`): VACUUM INTO snapshots in a worker, own `tar` call, redaction by default (lock PINs, Shelly passwords, SMTP password, user PIN hashes and tokens, ecowitt passkey, ntfy keys, auth hash) proven by byte search; secrets only in full backups and only with the admin password on; restore is staged in `DATA_DIR/restore-staged/` and applied at the next boot before the DB opens (self-restart via `process.execve` only with `RESTORE_SELF_RESTART=1`, unverified on the HCU), with rollback; scheduled backups default on at 03:15 home time, config only, 14 days; SMB deferred. Known gaps: no decompression-bomb limit, no free-space check when staging a restore, "already ran today" marker is in memory only. Webhook trigger type for rules and token-only endpoints on the USER port (`POST /api/v1/app/webhook/:name`, `POST /api/v1/app/scenes/:tileId/run`, bearer API token with the new `trigger` scope only, cookies ignored, 10/min per token and 60/min overall, no entity or rule ids in responses) plus a "Siri and Shortcuts" section on the Account sheet; whether Shortcuts accepts plain-HTTP LAN URLs is unverified. Rules form editor on `/rules` (static ES modules in `lib/web/admin-static/`, pure model shared with tests, Form and Advanced JSON tabs, inline validation and simulator; rules with `dp`, `ref`, `recheck` or `group` stay JSON-only cards).

Audit and hardening (62 test scripts): a read-only security and reliability audit found 13 issues; all but one fixed with regression tests. High: a guest could unlock a door through a scene tile (now blocked at publish and at press time; `unlocks(rule)` in `lib/panels/model.js`); admin auth failed open when the DB fell back to memory (now the auth row is carried over or the admin is `locked`, with a banner). Medium: stored Shelly/SMTP secrets could be sent to a new host after a host change (password must be re-entered); uploaded unredacted backups were downloadable without a password (stored as `upload-full`); no Host check on the admin port (421 for unknown names; `ADMIN_ALLOWED_HOSTS`; Ecowitt POST exempt); an HCU reconnect created false manual leases (`Registry.markUnavailable('hm')` on disconnect, covered end to end by `test/reconnect-test.js`). Low: session row cap and purge, scene press rate limit, role change revokes tokens and closes streams, ntfy keys masked, bounded failure maps, backup decompression and free-space checks, arbiter listener guarded and `correlationId` validated, scheduled backups survive the password being switched off. Left as is: the admin login uses homematic-tools' synchronous scrypt (blocks the event loop per attempt; fixing it means forking that library).

Slice 10 AI drafts (67 test scripts; migration 10): seams only plus an OPTIONAL provider, all inert by default. `lib/ai/`: JSON Schemas generated from the validator constants (rules, panels, zones; zone drafts are not supported, heating control stays human-written), a policy after the validators (denies lock and email actions, webhook triggers, setpoints outside entity bounds, interval triggers under 5 min, scene drafts must be manual-trigger only, panel tiles on locks or unlocking scenes), a catalogue with salted-hash aliases instead of ids (no values, no history, no locks, names sanitised and capped, user text delimited as data in the prompt), a draft store (`ai_drafts`, `ai_audit`), and the `/ai` admin page: paste a draft, copy a prompt for an external assistant, review, approve (creates a rule DISABLED with category `AI draft` or an UNPUBLISHED panel, after re-validating) or reject. The optional provider (settings key `ai`, OFF by default, empty URL/key/model, enabling needs the admin password on, one admin Generate button as the only call site, 10/hour and 40/day, 64 KB response cap, no redirects, no tools, key masked and redacted from backups) is tested only against a loopback fake server. The user app's "Describe a scene to create" field only stores a text request for the admin and never calls the provider. `validateRule` was hardened after a fuzz run (538 malformed inputs: no throws, size caps, prototype-key checks, finite numbers, triggers required; a branch without `conditions`/`actions` is treated as empty; `warnings` for rules with no actions).

Not built yet (updated 2026-11-23; AI drafts, mail reports and SMB backup ARE built: `lib/ai/*`, `lib/web/aiApi.js`, `lib/history/mailReports.js`, SMB in `lib/core/backup.js`): Sigenergy control path (needs a `controlEnabled` flag, a register allowlist, `mode`/`current` arbiter capabilities), publishing entities to the Homematic app as virtual devices (deferred until a real-HCU check), a form editor for zones beyond the facade editor, Docker build and install check on the HCU (`build.sh --check`), two-ports and echo-timing spikes on the real HCU. Genuinely still open, see "Phase 6 status" below: nothing verified on a real HCU or against real Wunderground, Open-Meteo, SMTP, SMB or Cloudflare; several pages not checked in a browser; integration runtime (design only); firmware version not shown on `/hcu`; rule-log rows German only; API and validator error strings English; sun-tracking tilt; Ecowitt cloud; Heizung and Beschattung are two pages; unlock and lock are never automated.

Slice 11 Remote access (70 test scripts): reverse-proxy awareness (`lib/web/remote.js`, settings `remote`), `/remote` page, optional bundled cloudflared supervisor (`lib/core/tunnel.js`, off by default, token redacted), admin app blocked for any proxied request, guests refused through a proxy, per-client-IP lockouts. Also: user-port Host check (`USER_ALLOWED_HOSTS`), admin framing headers, Unlock confirm, `webhooks.allowUnlock` (default off), generic failure reason on the user port, ntfy keys cleared when the push server changes. Status of section 9a: built; unverified on a real HCU or tunnel. (Removed, router VPN instead.)

## 15. Planned next (noted 2026-11-22)

- **Cloudflare Tunnel (in progress):** reverse-proxy awareness (`remote.trustedProxies`, `remote.publicUrl`, real client IP from `CF-Connecting-IP` only from trusted proxies, `Secure` cookie behind HTTPS), admin app never reachable via the tunnel, optional bundled `cloudflared` child process (off by default, token as secret). Recommended: Cloudflare Access in front of the user-app hostname, bypass/service token for Shortcuts and webhook paths. (Removed, router VPN instead.)
- **Web Push (built, unverified on devices/HCU):** `lib/core/webpush.js` (RFC 8291/8292, Node crypto only), linked `push_users` (`user_id`), `push_subscriptions`, event groups `event:<key>`, user routes `push/*` (account scope), admin page `/push`, service worker handlers. Delivery ends with the session; nothing is sent until a user subscribes. Left out on purpose: a "Climate fell back to dry run" alert (no such code path), per-device remove button (session cleanup and 404/410 cover it), RFC 8030 `Topic` header (Apple support unverified), VAPID key rotation button (it would invalidate every subscription), a `route` field on rule push actions.
- **AI via IONOS AI Model Hub:** the existing provider speaks OpenAI-style `/chat/completions`, so IONOS (EU-hosted) should work with base URL + model + token. Not tested against IONOS; check their docs for the exact endpoint. The IONOS preset is built (URL and model names unverified).
- **AI "ask questions" (not built):** read-only Q&A over a compact snapshot (device names, states, aggregates, recent rule log). Text only, no tools, no actions. Never send lock PINs, tokens or user names. The admin decides what may leave the house.

### AI in the product (direction noted 2026-11-22)
Status: testing (Test with AI, saved test cases) and feedback (Explain, Review with Create draft, weekly insights) are built; see `docs/automation.md`.
The owner sees AI in four roles: **building** rules (drafts exist), **testing** rules (run the simulator against scenarios, propose edge cases), **feedback** (explain why a rule did or did not fire, review rules for conflicts, dead branches, unlock risks, energy and comfort suggestions from history) and, later, **controlling** things.
- Building, testing and feedback are read-only or draft-only: the model never writes directly. Output goes through validation and policy, and rules are created disabled.
- Controlling is the risky one and needs its own design before any code: per-action approval by default, an allowlist of controllable entity classes (never locks or alarm by default), a rate limit, a kill switch, full audit in `ai_audit`, commands only through `Arbiter.command` with source `ai` (priority 10, lowest), and a "dry run: show what it would do" mode first. Provider: OpenAI-style endpoint, IONOS AI Model Hub as the EU option.
- **Decision (chat, built):** chat commands are not `ai` at priority 10. A human confirms a server-written card, so the command runs as `manual` with actor `<name> (chat)` (at `ai`/10 climate would overrule it on the next tick and leases would skip it). The confirmation card is the "show what it would do" step. Locks and alarm are never controllable from chat. See `docs/automation.md` "AI chat".

### First real-HCU feedback (2026-11-22)
- **Installed and running on the real HCU.** The image built with `./build.sh` (arm64) uploaded and the module starts.
- **Backup has no target (to do):** backups need a local SMB drive as the other modules use. Reuse the shared `homematic-tools` code (`smbClient.js`, `backupService.js`, `rotation.js`; see its `CONSOLIDATION.md`) instead of writing a new client. Needs: SMB settings on `/system` (host, share, path, user, password as a redacted secret with `hasX` masking), upload after each scheduled/manual backup, rotation on the share, test-connection button, failure shown on the dashboard health, docs and a redaction test. Config-only backups stay the default; secrets in backup remain admin-password-gated. Replaces "SMB backup" in the not-built list above.
- **Ecowitt page lacks connection config (to do):** `/ecowitt` (`lib/connectors/ecowitt/routes.js`) is push-only. The "Server / host" line is just the `Host` header the admin was opened with (no IP detection, no HCU address, nothing to copy; wrong when opened by a name), the path/port are fixed text, and there is no cloud mode. The old Climate plugin (`../Homematic Advanced Climate/lib/config.js`, `lib/EcowittClient.js`) has `ecowitt.source: 'cloud' | 'push' | 'none'`, cloud `applicationKey` / `apiKey` / `mac`, `pollIntervalSec`, field discovery with selectable fields, display mode, a stale-data warning, plus a push path. Plan: show the HCU's LAN IP and both push URLs ready to copy (host, path `/data/report/`, port 8820), optional cloud source (keys as redacted secrets, outbound call listed in `docs/flows.md` section 11, off by default), field selection.
- **Wunderground integration missing (to do):** none exists here (the old plugin has it). Old features to port: own PWS download (`wunderground.pws`: API key, station id, units, poll interval 300 s, field selection; free tier about 1500 calls/day), 5-day forecast (`wunderground.forecast`, poll time, geocode from HCU location), upload of local values to a PWS (`wunderground.upload`: station id, station key as secret, interval 300 s), stale-data warning, and storm/heat warners that read WU values. Decide whether WU forecast replaces or sits next to the Open-Meteo forecast. New outbound calls, default off, read-only toward the house (upload sends weather values out, so it needs its own opt-in).
- **Climate shading: "Add facade" cannot name a facade (to do):** in the shading form (`lib/web/admin-static/climate.mjs`) "Add facade" only adds a shading row that picks from facades that already exist. Facades (id, name, azimuth) can only be created in the Advanced JSON box (`facades` in the `climate` setting; `name` and `azimuthDeg` are required, `lib/climate/signals.js`). Fix: inline facade editor in the form (name, azimuth, auto id from the name, delete) so a facade and its shading row are created together.
- **Raffstores (to do):** raffstore = exterior venetian blind with height and slat tilt. The Homematic side already supports it (`slatsLevel` mapped to attribute `tilt`, `setSlatsLevel` needs both values, `Arbiter.command` accepts `tilt`), but Climate shading only emits `{type:'shutter', level}` (`lib/climate/shading.js` `actions()`), so tilt is never set. Needs: a `tilt` option per shading row (closed tilt, open tilt, shown only when the chosen entities have a `tilt` attribute), rule action with level and tilt (check `lib/rules/schema.js` shutter action; no `tilt` there yet), sun-tracking tilt as a possible later step (slats follow the sun elevation, the usual raffstore automation), simulator and rules-editor support, tests including a shutter without tilt.
- **Climate "Signals" and "Inputs" are not clear (to do):** on `/climate` (`lib/climate/routes.js`) the Signals table comes before Inputs, which are what feed it, so a new user first sees an empty "No signals yet" card. Inputs are six pickers labelled with a capability in brackets, e.g. "Wind speed (wind)", with no explanation of what each one drives (heat/frost/storm warnings, summer mode, facade solar gain), no sign that a forecast value is used when an input is left empty (`FORECAST_FALLBACK`: outdoor temperature, solar radiation, wind speed), and no hint which inputs are still missing for a feature to work. Signals show raw field names (`summerMode`, `heatExpected`, `solarGain.<facade>`) and an "Attributes" column, with no plain-language meaning or "used by". Plan: put Inputs first as a short "Weather inputs" step with one line per input (what it is for, whether the forecast stands in, current value live next to the picker), then "What Climate derived from it" with readable names ("Summer mode: on since 10:14, because outdoor temperature stayed above 18 °C"), and a per-feature "needs: X, Y (missing)" line. Ask the user which part confused them most before redesigning (the order, the wording, or not knowing what to pick).
- **Weather warnings belong with the weather, not under Climate (to do):** there is no separate "Advanced Weather" module on disk; the old weather warners (heat, frost, storm with gust and wind direction, stale-data dead-man watchdog, sunshine accumulation, rolling averages) live in `../Homematic Advanced Climate` (`lib/HeatWarning.js`, `FrostWarning.js`, `StormWarning.js`, `StaleDataWarning.js`, `SunshineAccumulator.js`, `RollingAverage.js`, `webui/`) and are already ported here as `lib/climate/weather/*` with settings under `climate.warnings`, but their configuration sits in the Climate page card "Thresholds, facades and warnings" (JSON-heavy). Plan: one **Weather** admin area (nav group Connectors/Weather) that holds the weather inputs (Ecowitt station, later Wunderground, forecast fallback), the warnings (heat, frost, storm, stale data) with plain forms, their live state, source choice (local station / Ecowitt / Wunderground as in the old plugin) and notification routing (alarm entity, Web Push event groups); Climate keeps zones and shading and only reads the signals. Open point: old plugin had a per-warner `source` and `pushNotification` flag; here push is a user rule on the alarm entity, so a "notify me" toggle on each warning should create that rule. Assumption: "advanced weather" means the weather side of the old Advanced Climate plugin; tell me if a different folder or plugin is meant.
- **Navigation: Recording/History sit under "Climate and energy" (to do):** `NAV` in `lib/web/adminShell.js` lists Climate, Recording and History in one group, so the recorder looks like part of Climate. The recorder (`lib/history/recorder.js`, page `/recording`) is the shared storage under History, Energy and the Reports aggregates, and has nothing to do with Climate. Plan: own nav group (e.g. "Data and reports": History, Energy, Reports/aggregates, Recording renamed "History storage" or merged into History as a status card); Climate keeps its own group with zones, shading and (see Weather note) no weather settings. Keep the `/recording` URL working (tests and docs pin it) or redirect.
- **Groups missing from the admin (to do):** the old Advanced Rules has a "Gruppen" tab (`lib/webui/server.js` `/gruppen`, `/gruppe/<id>`, `render.groupsPage`; faq.js): a group is a named set of channels **of one kind** (switch, shutter, dimmer, slats, lock, colour, colour temperature), e.g. "Licht Wohnzimmer" for four lamps; one rule action drives the whole group in one step; no groups inside groups; a group still used by a rule cannot be deleted (the list shows "in use"); the device picker shows which members are already in the group and lets you remove them; export/import of rules and groups; the edit page opens as its own page with a fixed save bar. Here the backend exists (`Groups` in `lib/core/variables.js`, table `entity_groups`, `/api/v1/groups` CRUD, kind must equal the entity capability, groups are accepted as rule targets and in the picker, `legacyImport.js` knows the `groups` table name) but there is **no admin page, no nav entry and no way to create a group in the UI**. Plan: `/groups` page (list with kind, member count, "used by N rules", create/edit/delete, member picker filtered by kind and grouped by room), nav entry under Automation (next to Rules), block deleting a group that a rule or scene uses, make the legacy importer carry old groups over (check that `lib/rules/legacyImport.js` maps `deviceGroups` and the rule action `Gruppe:` targets to group ids), and rooms/zones as a possible later kind of group. Check the same for the other old Rules tabs: variables, time profiles, calendar events and push groups also have core APIs here (`coreApi.js`) and appear to have no admin page either; verify and list which of those the user still wants as pages.
- **"Appliances" is unclear (to do):** `/appliances` (`lib/connectors/derived/routes.js`, ported from Advanced Ready) defines a *finish detector* for a washer, dryer or dishwasher: pick the power-measuring plug, set a power threshold, minimum runtime and finish delay, and it creates a derived entity with a state (idle, running, finished) that rules and push notifications ("appliance finished") can use; "Calibrate" and "Evaluate" learn the threshold by watching one run. The page name and the "Finish detectors" heading never say this and the page has no explanation. Plan: rename to "Appliance finish detection" or "Washer, dryer, dishwasher", one-paragraph intro, a worked example, show the live power value beside the threshold, link to the entity and to the "appliance finished" push event.
- **Navigation: top line as main level, left rail as second level (to do):** the left rail (`NAV` in `lib/web/adminShell.js`, 7 groups, about 17 entries and growing: Groups, Weather, Data, Variables, ...) is getting too long. Plan: the top bar carries the main sections (Home, Devices, Automation, Climate, Weather, Data, People, System), and the left rail shows only the pages of the active section (second level). On a phone the top bar collapses into the existing menu button. Same `NAV` data with a section and a page level; `active` picks both; keep every URL; the shell tests and the "admin pages use shell()" convention stay; update `docs` and `test/admin-shell-test.js` rail assertions. Decide the final section list together with the other nav notes (Data and reports group, Weather area, Groups under Automation, Appliances rename).
- **Logging missing (to do):** the old Advanced Rules had a full "Logbuch" page (`/logbuch`, `render.logPage`): every evaluation with its result, denied rules name the failing condition and the measured value, filter by rule, day and verdict, sort in SQL, paging, clear button (writes an info row "log was cleared manually"), retention setting (default 30 days), dry-run rows from the simulator, trigger shown per row, times in the home time zone. Here the data exists (`rule_log` with verdict and trace, `command_log` with source and actor, 30-day retention, `queryLog`) and the rules page has a `#log` view, but there is no stand-alone log page and no system-wide log. Plan: a top-level **Log** page that merges rule evaluations, commands (source, actor, priority, result, echo or manual override), connector and system events (HCU connect/reconnect, Climate would-set/paused, backup, push errors, AI calls from `ai_audit`, logins and lockouts), with filters (rule, entity, source, verdict, day, free text), paging, export (CSV/JSON), a clear button with confirm and an info row, and a retention setting; keep the Rules `#log` view as a per-rule shortcut. Check what the plugin log in HCUweb gets versus what is stored, since the HCU log is the only place to see startup problems.
- **Cloudflare setup must be easy to reach and complete in the admin panel (to do; owner chose "settings page", not "admin app via the tunnel"):** the admin app stays unreachable through the tunnel (hard rule 6). `/remote` exists under System > "Remote access" but is a settings form plus a hint list. Make it a guided setup: a visible entry in the main navigation (and a link from the Setup checklist step 7 and the dashboard "Remote access: off" chip), the steps in order with the exact values to paste (target `http://127.0.0.1:8821`, public hostname, token), a status that says in words whether the tunnel is connected and what to do if not, a "test from outside" checklist (user app loads, admin refused, guest refused), and a clear warning when the admin password is off. Keep tunnel token redaction and the admin-password precondition. (Removed, router VPN instead.)
- **Complete built-in help system (requirement, 2026-11-22; to do):** pages and components must explain themselves. Four layers: always-visible (title, one-sentence lede, status in words, plain labels), inline (hint under each field and a "?" popover per card), contextual (Help drawer opening at the entry for the current page/field, filled with this installation's real values, steps, examples), global (searchable Help page by topic plus a glossary). Every component type gets a standard help block (what, when, example, what happens, limits); empty states teach and offer an example; errors say what, why and the next action. Single source of truth: one help content module (entry = id, title, short, long, related, page/field anchors); pages reference ids; a test fails on a page or field without an entry, a broken link, or a pinned key sentence that no longer matches the code (the old Advanced Rules FAQ drifted after the engine changed). Help text is data, escaped, `textContent` only, never exposes secrets, works offline in the phone app. Reuse the old German FAQs (`Homematic Advanced Rules/lib/webui/faq.js`, Climate and Reports `faq.js`) as source text. Acceptance rule for every new page: help entries and the test come with the feature. Design review: see the illustrated design review page.

### Owner decisions and new requirements after the design review (2026-11-22)
- **Weather:** Wunderground belongs in the weather station side (own station download, optional upload with its own opt-in). The **forecast side** offers both providers, Open-Meteo and Wunderground, and the owner **picks one** at a time (a provider selector; the rest of the module reads the same forecast entities either way). The Weather area holds the stations and the forecast. This reverses the reviewer's "drop the Wunderground forecast" recommendation.
- **SMB backup from the beginning** (Phase 1, not Phase 5): "we have that working anyway, so we can simply copy that over" (`../homematic-tools` SmbClient and rotation; see the care notes above: no library BackupService schedule, rotation filtered to this plugin's file names, `samba-client` in the Docker image, password redacted and masked, redacted backups only).
- **Integrations as plugins (design now, build later):** other people must be able to add components like Shelly, for example an integration for another inverter, by uploading a package into the running system. Shelly, Sigenergy and Ecowitt become the first integrations on one contract (`lib/connectors/contract.js`: id, status, publish, optional send through the Arbiter). Package = manifest (id, name, version, icon, what it reads, whether it may send commands, outbound hosts, settings fields) plus code plus checksum. Admin uploads it, sees a plain-language permission screen, approves, enables; off until approved. Safety: all writes via `Arbiter.command`, locks excluded, outbound hosts declared and enforced, secrets in the redacted settings store, never in backups; node worker threads are not a security boundary, so run integration code in a separate process with a narrow message API and show "this is code you trust". Include an in-app **"Build an integration" page with a copy-paste Claude prompt** (contract, a worked example based on Shelly, a fake-host test harness, the safety rules) so Claude or a developer can write and test an integration before upload. Needs its own plan before code (new dependency/outbound-call rules in CLAUDE.md apply).
  - Runtime: **Phase 1 built (0.2.23 work, never run on a real HCU)**: module host, runner, API v1, package format, bundled Sigenergy module behind an off-by-default switch, `/integrations`, self-check. Shelly as a module (Phase 2) and local-admin uploads with approval (Phase 3, CLAUDE.md rule 9, switch off by default) are built; removing the in-process code (Phase 5) is not. See `docs/modules.md` and `docs/architecture.md`, "Modules runtime".
- **Icons everywhere:** icons are easier to grasp than text; use them on the admin (navigation, sections, statuses, buttons, device kinds, rooms, alert types) as well as the phone app (which already draws tile icons from an inline SVG set in `lib/web/app/views.mjs`). Icon plus short text label, not icon-only (accessibility, learnability). One shared icon set for both sides.
- **Alerts centre, proactive out of the box:** a recent-warnings list that works without configuration: battery low (HCU `lowBat` is already mapped as a `battery` entity, `lib/connectors/homematic/mapping.js:106`), device unreachable, window open while heating, weather warnings, backup or SMB failed, HCU offline, stuck manual overrides, Climate problems. Each row: icon, what, where (room/device), since when, and one tap to fix, acknowledge, snooze or "show me". On Home (admin) with a count badge and as an option in the phone app (a "Recent warnings" strip or sheet, family-visible items only; system alerts admin-only). Ties into Web Push event groups (opt-in), the planned Log, and the Weather warnings. Alerts never run commands except acknowledge or snooze.
- **Naming: "Integrations", not "contract" (2026-11-22):** the owner likes "Integrations" as the name and finds "contract" unclear. User-facing words: Integrations, "integration guide" (the built-in page with the Claude prompt), "integration interface" if a technical term is needed. `lib/connectors/contract.js` may keep its file name internally; docs and screens should not say "contract".
- **Language: German is the default, English second (requirement, 2026-11-22):** the owner uses English only for programming; the module must **start in German** (admin app, phone app, help system, push and email texts, rule-log and Climate reason texts, AI replies), with English as the second complete language. This replaces earlier notes "keep the current mix", "bilingual UI: drop" and "English first, German later" (and the CLAUDE.md line "UI/log strings are partly German; do not translate wholesale" must be updated when this is built). Plan: one message catalogue per language keyed by id (same single-source idea as the help content module), a language setting (default `de`, admin choice, per-user override in the phone app, not guessed from the browser), German first and complete, a test that fails when a key exists in one language but not the other or a screen uses a hard-coded string, German number, date and time formats (comma decimal, 24 h, home time zone), server-side texts (notifications, emails, log reasons, Climate "would set" reasons, AI answer language instruction) going through the same catalogue, and the old plugins' German FAQ and UI wording as source text. Code, API field names, logs for developers and docs stay English.

## Phase 1 status (2026-11-22)

- **Built:** German-default language layer (`lib/core/i18n.js`, `lib/web/app/i18n*.mjs`; settings row `ui`, `users.lang`; English complete as second language); shared icon set (`lib/web/app/icons.mjs`); two-level admin navigation (8 sections, `NAV` in `lib/web/adminShell.js`; helpers `fold`, `needsSetup`, `emptyState`, `field`, `whoCanSee`); Overview vs new `/devices`; new `/password` and `/help` pages; German System page with the SMB copy card (`backup.smb`, `system.lastSmb`); help system (`help-index.mjs`, `help.mjs`, `help-page.mjs`, `GET /api/v1/admin/help-context`, pinned-fact tests in `test/help-test.js`); phone app in German with per-user language and a help sheet; one "Who can see this" control.
- **Known gaps:** server-written user-tile texts, Climate, notification and push texts are not yet through the catalogue; the admin pages panels, push, remote, history, connectors, rules, ai and climate are not yet migrated to German (Phase 2 and 3).
- **Unverified:** nothing has run on the real HCU or a real SMB share; the popover/drawer and the phone app were checked only in a browser against the fake HCU.

## Phase 2 status (2026-11-22)

- **Built:** admin pages /groups, /variables, /schedules, /calendar, /log, /channels, /push, /remote, /hm, /shelly, /sigenergy, /history, /recording, /panels, /system, /setup, /password, /help, /devices and the Overview alerts card, all German by default with English second; alerts core (`lib/core/alerts.js`, `alert_state`) and the user-app alerts strip; events log and the merged log query (`lib/core/events.js`, `lib/web/logQuery.js`; migration 15); in-use protection (`lib/core/usage.js`); help system with pinned-fact tests and a 19-term glossary; server-written texts (user tiles, climate payload and target check, push test text, opt-in labels, notification texts) in the user's language; wiring guards (`test/wiring-test.js`, plus the appended real-app check in `test/fake-hcu-test.js`). `npm test` is 108 scripts.
- **Owner defaults taken:** the phone alert strip is read-only (acknowledging stays on the admin Overview); battery push goes to the admin role only; setting a variable on the Variables page fires `variable.changed`; Log clear keeps the command log and the AI audit.
- **Known gaps:** `lib/climate/zones.js` reason texts and the Climate status words, the chat card lines in `lib/ai/intents.js`, rule runtime texts, API error strings (stay English), and the Rules page and editor, AI, Climate, Weather (`/ecowitt`, `/forecast`) and Appliances pages are not yet German.
- **Unverified:** nothing has run on the real HCU. Browser modules were checked in a browser only for the Overview alerts card, Groups, Log, Calendar, Channels, Recording, Push and Remote. Not checked in a browser: Variables, the Schedules editors, History, the Shelly/Sigenergy/Hm pages and the phone-app alerts strip.
- **Process lessons:** (1) concurrent test runs collide on the fixed ports (19101, 18820, 18821): run fake-hcu style tests one at a time and free the ports first. (2) A built and unit-tested route module can still be unmounted: `/api/v1/alerts` answered 404 on the live app while every unit test passed. `test/wiring-test.js` now fails if `index.js` imports a factory it never calls or never requires a route module, and the fake-hcu test GETs every NAV page and core API on the real started app.

## Phase 3 status (2026-11-22)

- **Built:** Weather area (`/ecowitt`, `/wunderground`, `/forecast`, `/warnings`); Climate split into `/climate` (Heizung) and `/shading` (Beschattung) with an inline facade editor and slat tilt; circular mean for wind direction; Wunderground station download, optional upload and forecast provider (Open-Meteo or Wunderground, one at a time); Rules page, editor and model, and the AI page in German with English second; remaining server texts localized; `test/i18n-pages-test.js` now covers every NAV page except `/appliances`, with a guard that a new NAV page must be migrated or listed as an exception.
- **Defaults taken:** the Ecowitt cloud is NOT built (the local push is enough; build it only if a gateway cannot push); sun-tracking tilt is left for later; Heizung and Beschattung are two pages; the English UI shows German rule-log rows (known gap); Wunderground station, upload and forecast are built and off by default.
- **Known gaps:** `/appliances` is still English (Phase 4 rebuilds it); rule-log rows are German only; validator and API error strings are English; `execute()` result details and `refused` reasons in the app are English; the strict `validatePanel` is fragile for scene/automation tiles without a `ruleId` (fix later).
- **Unverified:** nothing has run on a real HCU or against the real Wunderground, Open-Meteo, Cloudflare, SMB, ntfy, SMTP or push services. Browser modules were checked in a real browser only for Ecowitt, Warnings and Heizung (first card), plus earlier Groups, Log, Calendar, Channels, Recording, Push, Remote and the Overview alerts card. NOT checked in a browser: Wunderground page, Forecast page, Shading editor, Rules editor, AI page, Variables, Schedules, History, Shelly/Sigenergy/Hm pages and the phone-app alerts strip.
- **Shading dry run (decided, built):** NEW generated shading rules start DISABLED (`regenerateShading` in `lib/climate/climate.js`; existing managed rules keep their state). A per-side switch "Automatisch fahren" on `/shading` (`POST /api/v1/climate/shading/enabled`) enables or disables only that facade's managed rules. Not checked in a browser.

## Phase 5 status (2026-11-23)

- **Built:** S5.1 mail reports core (`lib/history/mailReports.js`, `lib/web/mailReportsRoutes.js`, API `/api/v1/mail-reports[/preview|/test]`; off by default, one stored recipient, test sends take `{kind}` only). S5.2 page "Berichte per E-Mail" at `/mail-reports` (Energy group, after Verlauf; not `/reports`, which stays banned as a nav href) with `mail-reports.mjs`, help entries `page.energy.reports` and `mailreports.send`, DE/EN catalogue, status in words, the address is never in the server HTML.
- **Built (cont.):** S5.3 (see the Phase 5 notes above) and S5.4: guide page "Integration bauen" at `/integration-guide` (Devices group, Erweitert; not `/integrations`, banned as a nav href) with `lib/web/integrationGuide.js` (English prompt built from live constants), `integrations.mjs`, help entries `page.devices.integrations` and `integrations.guide`. Guide only: nothing is installed, uploaded or executed.
- **Remaining:** nothing. S5.5 (integrations runtime) is partly built since 0.2.23: Phase 1 (host, runner, API v1, bundled Sigenergy module, `/integrations`, self-check; see `docs/modules.md`). Shelly as a module (Phase 2) and uploads (Phase 3) are built, never run on a real HCU; removing the in-process I/O code is not.
- **Unverified:** the page has not been opened in a browser; no real SMTP server was used.

## Phase 4 status (2026-11-23)

- **Built:** S4.0 shading rules start DISABLED (see Phase 3) with the per-side switch "Automatisch fahren" on `/shading`. S4.1 appliance stages, reasons, `durationMin` and `{{trigger.<attr>}}` in notification texts. S4.2 the page "Wasch- und Trockner-Hinweise" (`/appliances`) and the recording wizard (`/appliances?id=`; shipped here instead of the earlier "guided calibration" idea). S4.3 `/hcu` read-only connection status.
- **Unverified:** nothing has run on a real HCU; appliance finish detection has only been fed fake power curves.

## Phase 6 status (2026-11-23)

- **Built:** S6.1 starter phone pages from the admin `/panels` card: drafts only, never published, no locks (`lib/panels/starter.js`). S6.2 `/starter-ideas`: four ideas that each create one DISABLED rule (`starter-<key>`, no lock). S6.3 setup wizard with 6 basic and 4 further steps (household language, weather, notifications, ideas). A literal 8-step wizard would need the owner to approve changing the pinned `start.first` help test row ("sechs Schritte"). S6.4 Home "Heute" (`#today`) and "Als Nächstes" (`#next-steps`). S6.5 close-out: docs, README, `docs/tests.md`, `docs/OWNER-NOTES.md`.
- **Still open:** nothing verified on a real HCU or against real Wunderground, Open-Meteo, SMTP, SMB or Cloudflare; no browser check of several pages (Phase 3 and 5 lists, plus the Phase 6 pages); integration runtime not built (design only); firmware version not shown on `/hcu`; rule-log rows German only; API and validator error strings English; sun-tracking tilt not built; Ecowitt cloud not built; Heizung and Beschattung stay two pages; unlock and lock are never automated.

## Status 2026-11-30

- The Sigenergy connection page `/sigenergy` moved from the NAV energy group to the devices group (after Hue); Energy only evaluates (History, reports, Analyse). URL unchanged.
