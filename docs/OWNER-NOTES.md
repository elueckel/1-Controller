# Owner notes (decisions needed, 2026-11-23)

Sections (a) and (b) were applied on 2026-11-23 after owner approval (backups were kept in the scratchpad). (c)-(f) are still open.

## (a) Stale lines in CLAUDE.md
1. `- `npm test` runs 93 scripts in sequence against fakes ...` -> say "see `package.json`" for the count of `scripts.test` (a number goes stale; applied).
2. `- Language mix is existing: UI/log strings in `rules` are partly German; do not translate wholesale.` -> "German is the default language, English the complete second language (`lib/core/i18n.js`, `lib/web/app/i18n-*.mjs`). New UI/log text goes through the catalogue in both languages. API and validator error strings stay English."
3. Admin UI conventions: add that navigation is two-level (8 sections, `NAV` in `lib/web/adminShell.js`; every page must be in `NAV`, in `MIGRATED_PAGES` of `test/i18n-pages-test.js` and listed in the README pages table), plus the helpers `fold`, `needsSetup`, `emptyState`, `field`, `whoCanSee`, and the new pages (/devices, /hcu, /migrate, /mail-reports, /starter-ideas, /integration-guide, /shading, /wunderground, /warnings ...).
4. Tests: mention `test/wiring-test.js` (fails if `index.js` imports a factory it never calls or never requires a route module) and `test/chain-test.js`.
5. `Test-coverage map (`docs/tests.md`) is not written yet (`/derive-tests`).` -> stale: `docs/tests.md` exists. Also the Documentation map line.

## (b) Test guards that are stale or blocking (need your approval to edit)
In `test/help-test.js` (about lines 564-574):
- nav-ban list `['/weather', '/calibration', '/integrations', '/reports', '/ideas']`: the pages live at `/starter-ideas`, `/mail-reports`, `/integration-guide` (different hrefs, so the ban still passes but is misleading). Proposal: drop `/integrations`, `/reports`, `/ideas`, keep `/weather`, `/calibration`.
- SKIP regexes forbid help text mentioning features that now exist: guided calibration (shipped as the recording wizard at `/appliances?id=`), integration upload (guide only, still not built, keep), mail reports (built: help may not say "mail report"/"E-Mail-Bericht"), starter ideas (built: "Startideen"/"starter ideas" is banned in help). Proposal: remove the mail report, starter ideas and calibration entries, keep integration upload.

## (c) Setup wizard: 8 steps?
Built: 5 basic + 4 further (optional) steps. A literal 8-step wizard means changing the pinned `start.first` row ("fünf Schritte" / "five steps") in `test/help-test.js`. Say yes and name the 8 steps, or keep as is.

## (d) Leftover temp dirs
The test runs left 7000+ `ac-*` directories in the system temp dir. Not deleted. Proposed cleanup (after you approve): `find "$(node -p 'require("os").tmpdir()')" -maxdepth 1 -type d -name 'ac-*' -mtime +1 -exec rm -rf {} +`. The tests should remove their own temp dirs (`fs.rmSync` in a `finally`/exit handler); that is a test change and needs your approval too.

## (e) Observation: SIGTERM and Shelly
`index.js` line 264: the SIGTERM handler stops rules, recorder, sigenergy, ecowitt, wunderground, forecast, climate, alerts and mailReports but not `shelly` (`ShellyConnector.stop()` exists, `lib/connectors/shelly/ShellyConnector.js:158`). The process exits right after, so the effect is only that pollers do not stop cleanly. Not changed.

## (f) Never verified on a real HCU
Everything runs against the fake HCU only. Not verified: the plugin install and Docker build, real device commands and echo timing, appliance detection, shading and heating rules live, Wunderground, Open-Meteo, SMTP, SMB, ntfy and Web Push, restore self-restart. Several pages were never opened in a browser (see the Phase 2, 3, 5, 6 status lists in `UNIFIED_MODULE_DESIGN.md`).


- Cloudflare tunnel (first version) removed in favour of the router's WireGuard VPN (decision of the owner); **a new, safer opt-in tunnel was approved and built on 2026-11-29, see "Cloudflare tunnel" below**. If a Cloudflare tunnel was ever created in the dashboard, delete it there to revoke the token. The old `remote` settings row (with the stored token) is still in an existing database and is not read. `.cache/cloudflared-*` in the project can be removed.

- `/system` shows where a backup lives from the local memory `system.smbCopied` (no share query): a file someone deletes on the share by hand still shows "Local + network drive" until the next copy trims the list. Not verified against a real share.
- Audit M4 (SMB `ls` ReDoS) is guarded in `lib/core/backup.js` (`guardSmbOut`). Upstream hardening in `homematic-tools` `smbClient.js` is still worthwhile (tag bump): in `parseLsOutput` skip lines over 512 chars before `LS_LINE_RE.exec`, and use `^\s*([^\n]{1,512}?)\s+[A-Za-z]{1,4}\s+\d+\s+...` so the name group cannot backtrack unbounded.
- Audit M3: no UI warning exists yet for a plain `http:` ntfy server (the key then travels in clear text); decide whether to add one.
- Audit M2/L6/L7/L10/L11/L12 (done): decisions left open. (1) Dwell triggers and `repeat:true` triggers after a start behave as before (the first-value guard only covers triggers whose value had never been seen). (2) Unknown action keys are stripped silently on save, not rejected. (3) `Groups.save` in `lib/core/variables.js` still accepts `kind:'lock'` (the API, importer, validator and executor refuse it); rejecting it there needs `test/ai-drafts-test.js:20` to change, which was not done.

## HTTPS assistant (`/tls`): open decisions and risks

- Decided (defaults): page gated like every admin page (no extra password); CA download only via the admin port; RFC1918 IPv4 plus up to 4 host names (IPv6 and 100.64/10 rejected); no expiry alert (certificate lasts 825 days); local CA only.
- Unverified: whether iOS honours the CA's name constraints (if it rejects the profile, drop the extension; deleting the CA key stays the main protection); whether Safari installs a profile downloaded over http with `Content-Disposition: attachment` (try without the header or AirDrop); `openssl` executable in the HCU container; macOS LibreSSL vs Alpine OpenSSL 3 (commands avoid `-copy_extensions` and `x509 -new`; tests pass on the host only).
- Origin change: the Home Screen app must be reinstalled and signed in again; old HTTP sessions' tokens travelled in plain text, so sign out and in. HSTS is deliberately not added. `old-*/` keeps one previous private key, protect it like the current one. Restart is manual in HCUweb unless `RESTORE_SELF_RESTART=1`.
- Fallback if `openssl` cannot run on the HCU: a pure-Node X.509 DER builder (not built, documented only).
- Let's Encrypt via DNS-01 (BUILT in stage 2, see below; the paragraph here is the original estimate):  issuer boundary = install step; needs an ACME client (dependency or about 500 lines), a Cloudflare API token as a secret setting with redaction, two new outbound calls (ACME directory, Cloudflare API) to add to `flows.md` section 11, a renewal timer and hot reload via `setSecureContext`. Benefit: no profile installs on phones. Costs: the host name appears in CT logs, the token sits in plain text, a silent renewal failure breaks the app every 90 days. Estimate 2-4 days.

## Let's Encrypt (ACME DNS-01 with Cloudflare, `/tls`): built, never run against the real services

- Approved and built: the feature, two new outbound calls (ACME host, `api.cloudflare.com`), the Cloudflare access key as a secret setting, own code on node:crypto (no dependency). Staging (dry run) is the default; production only with staging off. Renewal: opt-in timer (6 h check, auto-renew setting), hot reload of the certificate without a restart (stage 3); a certificate lasts about 90 days, so renew by hand around day 60.
- Manual owner steps: Cloudflare API token with only Zone: Zone: Read and Zone: DNS: Edit on one zone; A record `home.<domain>` -> HCU LAN IP, DNS only (grey cloud); Fritz!Box DNS-rebind exception for that name; run the dry run, then production; restart the plugin; reinstall the Home Screen app from `https://home.<domain>:8821` (the certificate does not cover the IP). `app.<domain>` stays reserved for a future tunnel.
- Open decisions: whether to keep a local-CA certificate as fallback at home; whether the host name in public CT logs is acceptable; account e-mail (none is sent, so Let's Encrypt cannot send expiry mails).
- Stage 3 unverified: the renewal timer and the push have never run against the real services or a real phone; `setSecureContext` is only tested on loopback (running keep-alive connections keep the old certificate until they close; a switch from plain HTTP to HTTPS still needs a restart); the failure push is the only warning, there is no e-mail from Let's Encrypt.
- Unverified: real Let's Encrypt behaviour (rate limits, authorization reuse, chain contents), whether Cloudflare returns TXT content quoted (the read-back strips quotes), whether 20 s is enough for DNS to settle, iOS trusting the chain, `old-*/` keeps one previous private key.

## Face ID for unlocking (WebAuthn, stage 4): decisions and what is unverified

- Decisions: Face ID only for the doors you flag (tile drawer checkbox, per lock, effective at once); locking stays one tap; **no PIN fallback** (without Face ID a flagged door cannot be unlocked in the app); webhooks, API tokens/bearer scene runs and chat **never** unlock a flagged door; the admin port (`/devices`, commands) stays allowed (one tier, as before). Sign-in with Face ID and an app lock are not built. No remote or tunnel work.
- Needs a host name over HTTPS: works with the Let's Encrypt name from `/tls` or a local-CA certificate whose SAN has a DNS name; not with `https://192.168.x.x`. Credentials are per host name (register once per installed app). The tile drawer shows a hint until the certificate has a DNS name.
- A restored backup (redacted) has no credentials: register them again. Deleting a user ignores and later prunes their credentials; "Face ID entfernen" on the users list revokes all of a user's credentials.
- Unchecked on an iPhone: whether Safari and 1Password honour `autocomplete="off"` on the Face ID set-up fields, and what the iOS prompts are called exactly.
- Cannot be verified without an iPhone: Face ID inside the standalone Home Screen app (iOS 16.4+/17), whether the user activation survives the challenge prefetch (the confirm click calls `navigator.credentials.get` synchronously on purpose), iCloud Keychain sync of the credential (signCount 0/0 is allowed for that), the exact prompt text, behaviour when the host name changes (credentials are bound to it).
- Registration challenge in the account sheet is prefetched when the sheet opens and lives 120 s; after that the first submit fails and the next one works (a new challenge is fetched after each try).
- User-port Host check: besides the saved Let's Encrypt name it accepts the DNS names of the certificate currently served (so saving a new or empty name on `/tls` no longer locks out the name the loaded certificate still serves). Self-signed certificates from the /tls assistant contribute their DNS names the same way.

## Rules: holds without a new crossing, ref trigger without reference (code review M1-M3)

- Decision (default chosen): a hysteresis/dwell hold that begins without a real crossing (restart, first value, rule saved/enabled while the value already held) does not send messages/push/email, does not unlock and does not switch colour on; device actions still run; log `skipped: no new crossing`. Alternative: keep trigger state across a save so the hold continues unmarked (then a save would not re-run device actions either). Not chosen.
- Edge case: lowering a threshold below the current value also counts as no new crossing (the hold begins while the previous value already satisfied the previous comparison).
- Approved M3 test change: `test/rules-engine-test.js` (ref trigger, missing reference) now expects `fired === false` with fact `Vergleichswert nicht vorhanden` instead of firing on any change. The positive control (ref present) is unchanged.

## App pages on by default (2026-11-27)

- Decision: a new app page (starter templates and `POST /api/v1/panels`) is published at once instead of staying a draft. Edits (PUT) stay drafts until "Sichtbar machen"; the strict publish check still decides (a failing page stays a draft and the response says `published:false` / `publishError`). Core `Panels.save` is unchanged (draft-only); the API layer publishes. Starter never creates locks, scenes or automations.
- Approved test change: `test/panels-starter-test.js` 'drafts only' (`panels.published().length === 0`) now expects the starter pages to be published. Also added there (not an edit of an assertion): an `unpublish` line before the "card shown" check, because the starter card only shows while nothing is published.
- Side effect to decide: the starter card still hides once any page is published, so rooms added later are not offered a starter page.

## /climate dashboard (2026-11-27)

- Built: status bar, tabs Übersicht/Zonen/Wetter/Einstellungen, zone cards with 24 h curve, decision log (50 entries) and hints. Log and curve live in memory only (lost on restart). The mode chips send only `{mode}`; "Live schalten" is a link to the settings tab, the confirmed checkbox stays the only go-live control.
- Approved test change: `test/climate-shading-test.js` card order on `/climate` is now overview, log, zones, sources, meaning, mode (`climate.dash.overview.title`, `climate.dash.log.title`, then the old `climate.page.*` titles). All other pins there are unchanged; the zones card's Erweitert fold got `id="zone-adv"` so the first plain `<details class="ac-adv">` is still the one in the weather card (a pin in that test).

## Reference sensor and stove (2026-11-27)

- Built: zone field `reference` (off by default), compensation by temperature difference, stove suspicion from the difference only (no stove signal, so the optional `stove` signal object, its eco action branch and a signal entity are NOT built). Reference only corrects the setpoint upwards (at most `maxK`, default 2 K); it never controls and never changes a thermostat's operating mode. Dry run (`enabled=false`) stays the default and shows the corrected value as `would set`.
- Decisions taken (defaults, change if wrong): `baselineK` 0 (set it to the normal thermostat-minus-reference offset of the room), `always` false (only corrects while a stove is suspected), suspicion thresholds 2.0 K above baseline and a 1.5 K jump within 30 min, 60 min hold, EMA 30 min, change at most every 15 min in 0.5 K steps. The thresholds are guesses until measured on the real HCU (read-only check with your go-ahead).
- Zone views expose the runtime info as `refInfo` and `stove` (not `reference`, which is the stored setting and must round trip through the zone JSON).

## Outdoor lighting /lighting (2026-11-28): decisions taken and risks

Decisions (defaults chosen, change if wrong):
- L1 a stateful controller, not generated rules; `/quick` keeps "motion for x minutes" and links to `/lighting`.
- L2 every area starts as a dry run; "Live schalten" is an explicit POST with `confirm:true` after a browser confirm; saving never changes `live`.
- L3 quiet hours 23:00-05:00 (half-open), base light stays, no motion boost; options: base light off, motion on.
- L4 lux mode only if a sensor is picked (on below 20 lx, off above 80 lx, 5 min dwell on both edges, sun guard -3 degrees), otherwise sun mode at -3 degrees.
- L5 motion holds 3 min after the last motion, only in the dark, motion within 5 s of the controller's own command is ignored.
- L6 events repeat yearly, both ends inclusive, wrap the year end, the night belongs to the evening until local noon, first match wins; presets are buttons, not created automatically.
- L7 manual override is the Arbiter lease (default 120 min) plus "Fortsetzen"; colour-only changes are not detected; "hold until the next transition" is not built.
- L8 commands carry source `lighting`, priority 50 (same as rules).
- L9 one look for mixed lamps: colour for colour lamps, white tone for white-ambience lamps, brightness for dimmers, on/off for switches; per-lamp override under Erweitert.
- L10 limits: 8 areas, 8 lamps (16 after expanding groups), 8 motion sensors, 12 events, a lamp in one area only.
- L11 own page, admin only, no phone tiles, no published entity.
- L12 deleting an area or going back to dry run reverts nothing.
Deviations from the plan in the page: events are blocks instead of a table; the timeline is a list of segments, not a graphic strip; the `/quick` link is a line above the cards (a sixth card would break the pinned five-card test).
Hue scenes (S1-S4, defaults taken, change if wrong): S1 scenes are `scene` entities, recalled only through `Arbiter.command`; no tiles, rule actions or `/devices` button in v1 (admin `POST /api/v1/commands` can recall one like any entity). S2 the Arbiter refuses a recall while a member lamp has a manual lease. S3 a missing scene means the per-lamp values plus a hint. S4 static recall only, no dynamic palette. Unverified on a real bridge: the scene `status.active` values (`inactive`/`static`/`dynamic_palette` assumed), whether one recall arrives as one or several events, scene `actions[].target` shapes, recall timing. A scene switches all its lamps, also those outside the area (preview warning). A scene that is already active gets no state change on a re-recall, so that command shows `unconfirmed` (harmless). Part of the Hue-scene wiring: `HueConnector` takes `idFor`, the Arbiter `expandEcho`, both set in `index.js`.
Risks: nothing here has run against a real HCU; PIR sensors next to the lamp can retrigger (the 5 s ignore window helps); a lux sensor can see its own lamp (dwell and sun guard); a rule or Hue-app automation on the same lamp fights the controller (warnings, not prevention); the page was never opened in a real browser.

## Quick automations /quick (2026-11-28): decisions taken and risks

Decisions (defaults chosen, change if wrong):
- O1 dimmers are allowed as Treppenlicht and brightness lamps (reversed from "switches only"); `dim` actions carry `onForMin`/`recheck` and get a level-0 follow-up job.
- O2 wall buttons bypass darkness and the time window (condition `keypress`, engine change E2).
- O3 generated rules are plain rules with ids `quick-<qid>-<part>` and a `quick` marker, not `managedBy`; editing one in the rule editor detaches it.
- O4 `respectOverride` true for Treppenlicht, false for buttons and brightness.
- O5 editing in the wizard saves the parts disabled again.
- O6 /appliances has no NAV entry any more; it is reached from the card on /quick (URLs unchanged).
- O7 long press = KEY_PRESS_LONG_START.
  - Observation 2026-12-05: the HCU sends no `KEY_PRESS_LONG_START`, but the Treppenlicht and button-off templates listen for it; `/keys` warns (`longStart`). Switching them to `KEY_PRESS_LONG_STOP` is an open owner decision, not done.
  - Contradicting observation 2026-12-05 (owner): all three events (`KEY_PRESS_LONG_START`, `KEY_PRESS_LONG`, `KEY_PRESS_LONG_STOP`) arrive. Not settled; the panel wizard on `/keys` shows per learned long step which types were reported ("Gemeldet: ...") and so delivers the data. The wizard uses `KEY_PRESS_LONG_STOP` for "long" (START only if no release was seen), never LONG or both.
- O8 keep-on works in steps of x minutes (at most x minutes late).
- O9 restart with a sensor still true switches the light on.
- O10 cooldown 10 s for Treppenlicht, 0 for buttons, 60 s for brightness.
- O11 `nav.devices.appliances` was removed from the catalogues; help ids `page.devices.appliances`, `appliances.stages` (anchor `q-appliances`) and `appliances.calibration` now point at /quick.
- O12 "Taster" means toggle or short/long; "on while held" and rocker switches are not built.
- O13 sun darkness with no location falls back to Berlin and the preview warns.
- O14 panel wizard on /keys (2026-12-05, defaults taken, change if wrong): long = release (`KEY_PRESS_LONG_STOP`), START only if no release was seen; limits 12 keys, 50 panels, names 30/24 characters; display names set automatically (own names never overwritten, delete resets only unchanged ones); old list kept as a folded "Alle Kanäle" section; times 60 s step, 1.2 s check, 1.5 s quiet, 2 s tail; long from another channel than short asks first; one (channel, short|long) pair per panel; `/quick` and `/lighting` only get the names (no pick list); delete asks in the browser and needs `confirm:true`; O7 (quick templates) still undecided.
- Helligkeit schalten (third wizard, added with the owner's approval): two rules with dwell and hysteresis; shutters stay with Beschattung.

Risks (verify only on the real HCU, with your go-ahead): not verified that the HCU sends DEVICE_CHANNEL_EVENT for wall buttons with direct links or which LONG_* events arrive; buttons with HmIP direct links switch twice; a sensor stuck true keeps the light on indefinitely (only unreachable ends it); some motion sensors falsely detect when a light switches off (loop, not handled); every motion edge resends on; daytime motion edges log "Bedingung nicht erfüllt" rows (30 days); deleting an automation while its timer runs leaves the light on (the UI warns); group members are frozen into the toggle and lamp-on conditions at save time; restart while already dark: the brightness on-rule starts its dwell clock at the first value and switches on after the dwell (the guard mutes sends, not switch/dim); manual-override echo timing is unverified (do not tune).
- Button finding (2026-11-28, real HCU, read-only): an unlinked HmIP key reports nothing to plugins; after a simple HCU rule for it, short and long presses arrived. Workaround: create a harmless rule for the key in the HCU. Hint added on /quick and in help.

## Personen page, update notice, power pre-tick (2026-11-30)

- `/people` is a second view of the `/panels` page (own NAV item "Personen", first in People). The People tab on `/panels` still exists; once it goes, split the people part into its own module (`ponytail:` in `panelsPage.js`). Links from `/push` now point to `/people`.
- Update notice in the phone app: banner with a Reload button, never automatic. The build id is public to any signed-in session via the SSE snapshot (a content hash, no secret).
- New tiles pre-tick power (when a power reading exists) and humidity (thermostats). Test change: one condition in `test/external-routes-test.js` (no-session loop) was widened to accept the login screen for `/people`; no assertion removed.

## /panels rework (2026-11-28, defaults taken, change on request)
- P1 Variant B (page chips on top, one editor, two tabs App pages and People).
- P2 "Sichtbar machen" is the primary button, "Speichern" secondary; labels unchanged.
- P3 Page reorder and delete moved into the "..." menu; the old table is gone; no drag-to-reorder of chips.
- P4 On load the page from the hash opens, else the first page.
- P5 Two tabs; deep links `#tab=pages|people`, `#tab=pages&page=<id>` (admin port only).
- P6 Device pool and add form share a picker drawer that stays open after adding.
- P7 The second room chip row (`#troom`) is dropped; the pool room chips also choose the add form room.
- P8 Tile filter bar shows above 8 entries; reorder and drag are off while a filter is active.
- P9 The Face ID flag stays in the tile drawer (saves at once, not publish-gated).
- P10 Help texts fixed: new pages are visible at once, later changes are "Noch nicht sichtbar" until "Sichtbar machen".
- P11 People rows keep all buttons, delete is marked danger.
- P12 New help entry `panels.people` (anchor `users-card`).
- Only a browser can confirm: sticky save bar and preview, `#pmenu` not clipped, drag from the picker, focus handling, narrow layouts, dark mode, touch targets.

- Switch action on dimmer/colour (Hue lamps) - DONE (`ACTION_CAPS.switch` is widened; the note below is historical): `test/rules-schema-test.js` line 52 asserts that `switch` on a dimmer is refused. Widening `ACTION_CAPS.switch` to `['switch','dimmer','colour']` in `lib/rules/schema.js` and `rules-model.mjs` (mirror, pinned by rules-form-test) needs that one assertion changed to `[]`; `actions.js` and `jobs.js` are ready.
- Device picker limit 500 (2026-12-01): Hue lamps were cut off by the default 80 rows on a real HCU. The picker now passes `PICKER_LIMIT = 500`; the DOM is rebuilt per keystroke, so debounce/virtualise if more than 500 matches ever matter.


## /quick wizard and unified list (2026-11-28): decisions taken (defaults, change if wrong)
Plan: `reports/quick_wizard_plan_2026-11-28.md`. Built; only a browser can show the visual result.
- D1 Variant V1: list as landing, chooser "Wofür?", the three kind cards plus the appliance card stay as hidden wizard bodies (hash routing `#new`, `#new=<kind>`, `#edit=<qid>`).
- D2 stacked numbered steps with a step strip (2 Auslöser, 3 Was wird geschaltet, 4 Wann, 5 Prüfen und anlegen).
- D3 state "Nicht aktiviert" = disabled and never fired (heuristic), otherwise "Aus".
- D4 one Ein/Aus per automation (switches all parts one after the other; an error can leave it "Teilweise ein"), per-part toggles in the fold "Teile".
- D5 Hue/colour lamps allowed for Treppenlicht and Helligkeit (existing assertion in `test/quick-test.js` was changed with W2).
- D6 "Anlegen"/"Speichern" only after a passing preview of the current inputs (any change, also the name, needs a new preview).
- D7 outdoor-lighting rows in the list are links only (`/lighting#edit=<id>`); no live switch or delete there.
- D8 shared picker on `/lighting`: done (tidy-up 2026-11-28): lamps, motion sensors and the lux sensor are chip fields of `device-picker.mjs`, the editor is five steps like `/quick`, the list is a table. Not verified in a browser (focus, sticky save bar, step strip at 390 px, hide/show of the lux and motion blocks).
- D9 "Licht zeitgesteuert" not built (would need a new builder kind, W7).
- D10 file `device-picker.mjs`; `rules-picker.mjs` is a one-line re-export (file name pinned by tests).
- Existing assertion edited with approval: `test/quick-routes-test.js` (page check of candidates now `data-pick="sensorIds"`/`data-pick="lampIds"`; ids stay asserted through the API).
- Only a browser can confirm: modal focus trap/Esc/arrow keys, chip wrapping, step strip at 390 px, dark mode, 44 px targets, back/forward through the hashes, scroll/focus after create, the `/lighting` `#new`/`#edit` opening, sticky action bar in the review step.

- Lock default in the picker stays a value (show-only): `test/panels-editor-test.js:44` pins `place: 'values'` for a lock. Instead the row offers "In die Kacheln" plus a hint. To make the default a tile, that assertion must change (your decision).
- Only a browser can confirm: the new row button and hint layout on narrow screens, focus after the move, the lock drawer section and its hint, dark mode.

- /groups modernised (variant B, 2026-11-28): server kind allow-list and member dedupe are on; lighting areas count as usage, so a group used by an outdoor-lighting area cannot be deleted or change kind until removed there. Decisions taken as the plan's defaults (one click adds, bulk add per room and for all matches, unreachable devices offered with a badge, removed devices never offered, suffix only for name+room collisions, unsaved-changes guard on, no list search yet). `Groups.save` still accepts `kind:'lock'` (stored lock groups in tests). Only a browser can confirm: sticky save bar and room headers, the 1100 px column switch and 390 px layout, focus/scroll after add/remove/bulk add, confirm and beforeunload dialogs, keyboard use, `#g-count` announcements, dark mode contrast (members' 0.65 opacity), 44 px targets, long names wrapping.

- /recording "Analyse" rebuilt (variant B, 2026-11-28, owner decisions 1-17 as the plan's defaults): four tabs; list shows recorded and stopped-with-history values only (others via the picker); short retention labels plus a legend fold; a shorter retention is protected by a client-side confirm only (no API guard); "Quelle jetzt aufzeichnen" ticked by default for an unrecorded Kennwert source; mail chips only while the reports are enabled; `cap.aggregate` DE is now "Kennwert"; stale "Speicher" page wording is "Analyse".
- Extra catalogue keys removed after a grep showed no reference: `recording.colUnit/colStatus/colLast/notRecorded/start/startOf/noEntities/failed` and also `isRecording/saveOf/chart/colInterval` (unused after the rebuild).
- Only a browser can confirm: tab keyboard/focus and deep links, sticky save bar inside the tab panel, picker look and full-screen below 600 px, filter bar and chip wrapping at 900/390 px, no horizontal scroll at 1280, dark mode, confirm texts, filter surviving a reload, the unsaved-changes prompt, heights, 44 px targets.


## Message inbox (2026-11-28): batches 1-2 built, defaults taken (change on request)
- Built: server (migration 16, `Notify` store/read/delete/purge, push url `/#/inbox` + `unread`), user-port routes and SSE `messages`. The phone inbox screen (`#/inbox`, SSE `messages`) and the admin push column (message counts per user, never contents) are built.
- Defaults: guests get no inbox and nothing is stored; API tokens have no access; users without a device still get the message stored; tapping a push opens the inbox; fixed retention 100 per user / 30 days; redacted backups drop messages, full backups keep them; test pushes are not stored, the channels test is.
- `test/events-test.js` migration pin changed to `>= 15` (approved decision 11); migration 16 is asserted in `notify-test`.
- Contents are private: only the owner reads them on the user port; admins see counts only. A literal id or secret an admin types into a rule body is still stored (only unresolved placeholders are scrubbed).

## External access (second user port, batches B1-B5, 2026-11-29): decisions taken (defaults, change on request)
- Second HTTPS-only port, default 9821, allowed range 9002-9999 (never the admin, app or HCU port); off by default, never starts while the admin password is off (the admin page refuses to enable it then and the listener answers 503).
- Unlocking from outside only with Face ID (setting `unlock`: `passkey` default or `never`); every other unlock path is refused with `external.noUnlock`. API tokens, webhooks and Shortcuts are denied from outside (404 before any auth).
- Session 24 h fixed (does not slide); remembered device 90 days (slides on use); 5 wrong PINs on a device revoke it; password change/removal ends all devices and external sessions of that person.
- The normal app port (8821) answers LAN, VPN and loopback peers only (`internalLanOnly`, default on). Guests have no external access.
- Admin page `/external` and the People tab fold ("Zugang von außen") manage it; the attack log has no clear button (retention `logDays`, row cap).
- Open items: that the HCU publishes the extra port and that the plugin sees the real client address behind it are both unverified (the guard keys bans on the socket address); DS-Lite/IPv6-only connections need a follow-up (no IPv4 port forwarding, the allowlist is IPv4 only); HSTS: once a browser has seen the name over HTTPS it will not use plain HTTP for it, so open the admin page by IP address (never by the external name); not verified in a browser: login screens on a phone, password-manager fill, the People-tab fold and the log table layout.

## Shared address and account wait (2026-12-03, owner approved, built, fakes only)
- Decisions: per-account wait after 3 wrong passwords, min(2^(n-2), 900) s; MAX_NAMES 2000; capped log 60 lines/min for shared addresses; loopback is not shared; `unknown` is shared; options limit 60/min on shared addresses.
- Residual risk: whoever knows a name can delay that person's first password sign-in by up to 15 min at a time; 31 failed passwords in a row (a name's count) hold the password step shut for that name, and the global brake can hold it shut for everybody. Device + PIN, Face ID and running sessions are untouched.
- Diagnosis: compare "Ihre Adresse laut Server" on `/external` from a LAN PC and from a phone; the NAT address (e.g. 10.88.0.46) means the real client is hidden.
- Tested only against fakes, never on the real HCU.

## Open items from the ship check (2026-11-29, backlog, not built)
- External listener: no per-address connection cap (only `maxConnections` 64 in total).
- Ban keys are exact addresses: an IPv6 client can rotate inside its /64; key IPv6 by /64.
- No common-password denylist, and the global brake is a flat block (no escalation).
- Rules list: `issues()` validates every rule twice per list call; cache per rule.
- `ruleStore.get` is an uncached SQL + JSON parse per call (tile models); use cached lookups.
- Admin device picker sort cost (use a `Collator` and a `Map`).
- Climate SSE: the payload is built per client; build once per role/scope/language.

## Cloudflare tunnel (`/external` card `ext-tunnel`): built 2026-11-29, off by default, never run against the real cloudflared or Cloudflare

- Approved: the feature, the bundled pinned `cloudflared` (fetched and SHA-256 verified at image build time), the outbound connection to Cloudflare (port 7844) while on, and `api.cloudflare.com` for the one-time creation and the DNS check. Locally managed tunnel only (no dashboard config, no token mode).
- Decision on the record: **Cloudflare sees all app traffic in clear** (sign-in, PIN, client addresses). The admin port and the home app (8821) are never reachable through it; see `docs/flows.md` 11i for the eight layers.
- Manual owner steps: see `INSTALL-CHECKLIST.md` (one-shot API token, create, CNAME, enable, verify, delete the token, close the router forward). Turn on 2FA at Cloudflare. The tunnel name needs its own CNAME record, so use a name that is not the Dynamic address name.
- Yearly duty: rebuild with a newer `cloudflared` pin (`docs/architecture.md`, "Updating cloudflared").
- Unverified (needs the real binary / HCU): whether `cloudflared` prints "Updated to new configuration" on a normal start with a local config (it would then trip the kill switch and switch the tunnel off; fail-safe, but annoying), the `/ready` JSON shape (`readyConnections`), `wget` with HTTPS inside the HCU base image at build time, whether the HCU runs the plugin as root (then `cloudflared` is dropped to uid 65534), whether `management-diagnostics: false` exists in the pinned version (not set), and the peer/headers seen through the real edge.

## Decided 2026-11-30: Face ID sign-in on the external port (built; batches 1-3 and 5, batch 4 later)
- D1 Face ID instead of the PIN outside: yes. D2 the grant is per person and off by default: yes. D3 keep password + PIN as a per-person legacy fallback (exists only while the admin has set a password): yes. D4 signatures on writes only (reads and the event stream ride on the cookie): yes. D5 credentials do not expire, revoke by hand: yes. D7 keep `external.unlock = passkey`; the active-edge limit is documented (flows 11i step 10): `never` is the answer if Cloudflare is not trusted.
- D6 LATER, not built (batch 4): a second name (rp id) for the tunnel. Finding: Face ID unlock over the tunnel is broken today when the tunnel name differs from the LAN name (the rp id is the request host name and registration is 404 on the tunnel). Until then use the same name for both or unlock at home / over the VPN.
- Only a real phone can show: WebAuthn in an iOS Home Screen app on 9821, the discoverable-credential picker, CryptoKey persistence in a standalone iOS app, Android Chrome PWA, iCloud-synced credentials with signCount 0, and Cloudflare passing `X-AC-Sig` and `Date`.

## Decided 2026-11-30: Face ID set-up from outside with an admin code (built, software authenticator only)
- Owner: build it; `external.enrolViaTunnel` default off (through the tunnel `enrol*` is 404: Cloudflare would see code and PIN); the admin may issue a code for themselves. Code: 8 characters, 10 minutes, 5 tries, one per person, memory only. Unverified: the iPhone flow (autofill of `one-time-code`, whether the challenge prefetch keeps the user activation), and that the same host name is used for set-up and sign-in (rp id). Open: a code is not shown again after the admin leaves the page; issue a new one.

## Backlog: admin functions in the phone app (owner idea 2026-11-29, not built, not planned in detail)
- Goal: use the useful parts of the admin pages on the road, in the user app, for the role `admin` only. The admin port stays unreachable from outside; nothing here opens it.
- Candidate set (read-only first): house health (HCU link, alerts, low batteries, offline devices, last backup), the log, the external-access attack log and active bans (with unban), device list, history and energy charts, weather.
- Candidate set (writes, same path as today: Arbiter, scopes, Face ID for locks): rules on/off and "run now" (no editing), outdoor-lighting area pause, heating zones, push test, operating modes through variables, dynamic-address/tunnel status and check.
- Stays in the admin: password, backups/restore, HCU link, certificates, setup, migration, AI settings, secrets, rule editor, people and rights (a stolen phone would do most harm there), cameras (dropped by the owner).
- Security rules to carry into a plan: admin functions from outside only with Face ID or a fresh PIN, every write logged, no secrets in any response, unlocking rules keep their Face ID gate, the 404 deny list on the external port is extended deliberately and not widened by accident.

## Backlog: geofencing / presence (owner request 2026-11-29: "check geofencing directly in the app on the phones")
Findings (from platform knowledge, not yet tested on the owner's devices):
- A PWA cannot geofence in the background. Geolocation works only while the page is open and visible; there is no web API for background location or region monitoring on iOS or Android. A web push cannot be triggered by location. So "leave/arrive" detection with the app closed is not possible inside the PWA itself.
- What is possible without a native app: (1) iOS Shortcuts personal automations ("Arrive"/"Leave", can run without asking on current iOS) and Android Tasker/Automate that call a plugin webhook; (2) a soft check while the app is open (compare the position with the stored home radius locally; send only home/away, never coordinates).
- Blocker to decide first: webhooks and Shortcuts are denied on the external port by design (`docs/flows.md` 3b step 5), and the app port answers LAN/VPN only. A "Leave" trigger fires when the phone has just left Wi-Fi, so it needs an external endpoint. Options: a single narrow presence endpoint on the external port (bearer token with a new scope `presence`, writes only a home/away flag per person, no other action, rate limited, logged), or accept the router VPN (WireGuard) for the phone.
- Server side that would be needed: per-person presence state (home/away, timestamp, source), a variable or entity usable in rules and climate (presence pause), a "who is home" tile, no coordinates stored or logged, opt-in per person, privacy text, backup redaction check.
- Not built. Needs an owner decision on the external presence endpoint before any plan.

## Open / pull the latch ("Öffnen (Falle ziehen)", batch 3, owner approved)
- Built: per-tile opt-in `latch` (default off), app lock dialog only, same gates as unlocking (`docs/flows.md` section 6). Sends `targetLockState: 'OPEN'` with the lock PIN as `authorizationPin`.
- **Unverified on real hardware.** Nothing here has run against a real HCU or door. The Homematic IP Connect API may or may not accept `OPEN` for your lock (HmIP-DLD is the expected candidate). If the HCU refuses, the press fails once and is not retried; the dialog just reports the failure.
- Before you rely on it: tick "Öffnen" on one tile, stand at the door and press it once. Record the HCU reply with `ARBITER_CAPTURE` (see `docs/variables.md`) to see what the HCU answers and whether the lock echoes `OPEN` or `UNLOCKED`; echo matching for `OPEN` was left alone on purpose.
- An `OPEN` that the lock reports back as `UNLOCKED` can look like a manual override to the arbiter (heuristic, no capture data yet).

## Shelly Gen1 relay/roller and Gen2 cover (reads and writes built, unverified on hardware)
Built: polling and mapping (kinds `switchgen1`, `rollergen1`, `cover`), model detection on the Test button, and (P2, 2026-11-30) writes through the Arbiter only: relay on/off, shutter open/close/position, in the in-process connector and in the bundled Shelly module. Not built: stop (P3), calibration, tilt, dimmer. See the write checklist below. Device API details come from memory; check them read-only, each step needs your go-ahead:
1. Shelly 2.5 in relay mode, then in roller mode: `GET /shelly`, `GET /settings` (mode, `rollers[0].positioning`, maxtime), `GET /status`. Confirm the arrays per mode (is `rollers` empty or absent in relay mode?), that `current_pos` 100 means physically open, and that `meters[].total` is Watt-minutes.
2. Plus 2PM: `GET /shelly` (profile), `Shelly.GetStatus` keys, `Cover.GetStatus` (`current_pos`, `pos_control`, `state` values, shape when uncalibrated).
3. SHSW-1: does `meters` exist with a fake 0? The plugin does not store the model, so it cannot skip that meter today (an invalid-flagged meter is skipped).
4. Writes: see the next section.

### Shelly writes: real-device verification checklist (needs your explicit go-ahead; nothing here has touched a real device)
Do the read-only steps above first. Then, one device at a time, with `ARBITER_CAPTURE=1` (see `docs/variables.md`) to record command, ack and echo timing. Say "go" for each step.
1. **Relay mode, one Shelly 1/1PM or a 2.5 in relay mode:** on, then off, from the admin device page. Check the Gen1 `GET /relay/N?turn=on|off` reaches the right channel, and that the echo (the re-read right after the write) shows in the capture inside the 15 s window.
2. **Roller mode (calibrated 2.5, shutter free to move):** to 50 % (`go=to_pos&roller_pos=50`), then open, then close. Check the direction (project: 0 = open, 1 = closed; Shelly: 100 = open; `invert_directions` on the device flips it), that the tile level matches the real position, and the echo timing against the 180 s shutter window; look at how the follow-up poll (every 2 s while moving) shows in the capture.
3. **Plus 2PM cover (calibrated):** `Cover.GoToPosition` 50 %, `Cover.Open`, `Cover.Close`; same checks. Digest auth is the part never verified on a real Plus device for writes.
4. **Never test a relay command against a roller-mode device.** The plugin refuses it by reading `/settings` before every Gen1 write (fake-tested only); do not use a real device to try that deny case. Likewise do not command an uncalibrated shutter; the entity is unavailable by design.
5. Module mode (`/integrations`, Shelly "Als Modul") only after the sandbox self-check passed on the HCU; then repeat steps 1 to 3 once as a module and check that `Crashes / rule violations` stays 0 / 0 (a violation means the `shelly-rpc` guard dropped a request).
6. Open questions for the capture: is the `state` of `/status` (`open`/`close`/`stop`) and of `Cover.GetStatus` (`opening`/`closing`) really what the follow-up poll expects, and does a 2.5 report `roller_pos` immediately after `to_pos`?

## Module runtime, Phase 1 (2026-11-30, built, never run on a real HCU)
Decisions the owner approved with the plan (all as recommended): page and name "Integrationen"/"Integrations" (`/integrations`, code in `lib/modules`); built-ins run in-process until the HCU checklist (`INSTALL-CHECKLIST.md` Step 7b) has passed; one child per module; a crash-disabled bundled module falls back to in-process by itself; Sigenergy stays read only, enforced by the manifest (no `writes`) and the host's `modbus-read` guard; Modbus write primitives were removed from `modbusClient.js` (copy: `reports/_bak/modbusClient.js.pre-0.2.23.bak`); `CLAUDE.md` rules 4, 5, 7, 8 and the bullets for trust boundaries, outbound calls, secrets, conventions, tests, easy-to-get-wrong and the doc map were extended (copy: `reports/_bak/CLAUDE.md.pre-modules.bak`).
Still open for you:
- Uploads (Phase 3) are built behind the switch `modules.uploads` (default off) and CLAUDE.md rule 9 (owner-approved wording). Do not turn them on on the HCU until the self-check passed on the real HCU image and you accept residual risk 1 (Node 22 has no network permission: a module that escapes the runner stubs could open sockets; see `docs/modules.md`). Deviations to know: rollback writes its own event `module.rolledback`; disable, remove, settings and the uploads switch need only the session and the same-origin check (so they still work with uploads off); an upload that is idempotent writes no event.
- Trust model for uploads: unsigned packages with sha256 and a warning (recommended) or signing.
- `CLAUDE.md` still contradicts itself on the tunnel ("the plugin has no tunnel (removed)" in "Things that are easy to get wrong" versus the opt-in Cloudflare tunnel in rule 6 and below). Not touched here; worth fixing separately.
- The `help-test` nav-ban list no longer bans `/integrations` (that is why the page could be added); the older notes above that mention the ban are stale.


## Shelly writes: one existing test now contradicts the feature (2026-11-30)
`test/shelly-cover-test.js` (read-only phase) fails by design now that the writes exist; it was not edited. Lines 112-114 and 128 (`route(sh, ...)` / `route(cs, ...)` rejects with `/not controllable yet/`) and line 173-174 (`g1.writes + g2.writes + other.writes === 0`). Proposed replacement: keep line 114 (power is still refused); replace 113 and 128 by `await assert.rejects(() => route(sh, { value: 0.5, tilt: 0.1 }, {}), /tilt not supported/)` (no write at the fake) and drop the final zero-writes assertion in favour of "every recorded write is one of the allowed shapes" (already covered by `shelly-write-test`). Approve the edit and it is a three-line change.


## Navigation: Bereich "Analyse" (2026-12-01)
Bereich "Analyse" (Icon chart) enthält Verlauf, Aufzeichnung, Berichte. `/recording` heißt jetzt "Aufzeichnung", ist Hauptpunkt (nicht mehr unter Erweitert); der erste Reiter heißt "Werte". Nur im Browser prüfbar: Navigation Rail und Breite der Beschriftungen.

## History: several values in one chart (2026-12-01)
Decisions: `/history` shows up to 6 values (`?entity=A&entity=B`). Two units get two axes (first left, second right) instead of normalising; a third unit is not drawn and named in a hint. Wh and kWh count as different units. More than 6 are cut before any query. Energy stays bars, several bars sit side by side. The min/max area is only drawn when exactly one line is shown. 0/1 values share the strip under the plot.
Only checkable in a browser: legend and swatches in dark mode, 6 selects at 390 px width, tooltips with 6 series, several 0/1 series in the same strip.

## Ecowitt page shows /ecowitt (2026-12-01)
The Ecowitt page and help now show the path `/ecowitt` at the owner's request. The server accepts both `/ecowitt` and `/data/report/`; unchanged.

## Ecowitt ohne Stationsschlüssel (2026-12-01)
Entscheidung (Owner, nach Rückfrage): Der Stationsschlüssel (PASSKEY) entfällt ganz, weil WSView Plus ihn nicht setzen kann. Version bleibt 0.2.24.
Schutzmaßnahmen, die bleiben: nur Absender aus dem Heimnetz (private/LAN-Adressen), 20 Sendungen pro Minute und Adresse, 5 s Mindestabstand, nur bekannte Wetterfelder mit plausiblen Bereichen (Außerhalb wird verworfen und auf der Seite gezählt), nur schlichte Dezimalzahlen, höchstens 20 unbekannte Schlüssel je 40 Zeichen, 64-KB-Body, Antwort immer 200. Die Seite meldet nichts nach außen, nichts wird direkt gesteuert; alles läuft über Arbiter, Schlösser sind nie betroffen.
Restrisiken: Jedes Gerät im Heimnetz kann falsche Werte einspeisen; gültige, aber gelogene Werte lenken Klima und Regeln (z. B. Sturmschutz). Der 5-s-Abstand gilt für alle Absender zusammen (ein lauter Absender kann die echte Station verdrängen). Abgemildert durch: Klima im Testlauf, Regeln aus, alles über Arbiter, Schlösser nie betroffen.
Schönheitsfehler (nicht gebaut): Ein altes, geschwärztes Backup kann nach einem Restore `settings.ecowitt.passkey` in `system.needsReentry` melden. Der alte gespeicherte Schlüssel wird beim Start gelöscht (vom Owner freigegeben); `lib/core/backup.js` bleibt unverändert und schwärzt ihn in alten Backups weiter.
Vom Owner freigegebene Testzeilen: `test/ecowitt-test.js` Zeilen 93-101, 116, 122-127, 158, 223-224, 231, 241, 253-257 (neue Erwartungen: kein Schlüssel, 90 °F wird angenommen, dropped 2, Zustände unset/ok/error) und in `test/help-test.js` der Eintrag `ecowitt.key` in PINNED (gelöscht). Neue Tests: `test/ecowitt-open-test.js`.
Nur auf echter HCU/Station prüfbar: WSView Plus sendet ohne Schlüssel an `/ecowitt` auf 8820 (mit automatischem `PASSKEY=`); die Quelladresse muss eine private IPv4 sein (bei Container-Bridge 172.16/12 beachten, sonst gilt die Sendung als nicht aus dem Heimnetz); echte Werte liegen innerhalb der Grenzen; Gesundheitsanzeige nach einem Neustart (Zustand "wartet", bis die erste Sendung kommt); Bereinigung bei bestehender Installation (altes `passkey` weg, `stationSeenAt` gesetzt).
Vorschlag für CLAUDE.md (zum Selbsteinsetzen, dort nicht geändert): "Ecowitt push (/ecowitt, /data/report*) has no login and, by owner decision 2026-12-01 (WSView Plus cannot set a PASSKEY), no station key: any LAN peer can push; always 200. Remaining guards: private/LAN source addresses only, 20 pushes/min per address, 5 s gap, known weather fields only with plausible ranges, 64 KB body; weather values only (they feed Climate/rules). Do not add a "stricter mode" without asking."

Wunderground-Vorhersage (2026-12-01): Wunderground liefert Temperatur jetzt, Einstrahlung jetzt, Niederschlag 6 h und Böe 12 h grundsätzlich nicht (Zeilen "Liefert diese Quelle nicht"). Als Außentemperatur für Klima und Regeln die eigene Station (Wunderground-Station oder Ecowitt) wählen, nicht die Vorhersage. Fehlende Werte (Bewölkung, Wind um ~15-19 und 0-7 Uhr) werden ohne zusätzlichen Aufruf aus dem letzten Abruf (höchstens 24 h alt) übernommen. Der Schlüssel hat jetzt eine eigene Karte auf /wunderground.

## Warnungen: Korrekturen (2026-12-01)
Freigegeben vom Owner: (1) Abweichung vom portierten Advanced Climate 2.15 in `HeatWarning.update`: Von der Rücksetzzeit bis Mitternacht löst nichts mehr aus (2.15 rastete gleich wieder ein). Gilt für Live-Pfad und Testlauf. Ein `resetTime` von 00:00 schaltet die Hitzewarnung damit praktisch ab; die Oberfläche warnt, wenn die Rücksetzzeit vor oder bei einer Zählzeit liegt. (2) Die Veraltet-Prüfung über `attrs.fetchedAt` und `thresholdMin` ist entfernt (Vorhersage wird nur stündlich abgerufen, das gab Fehlalarme); eine Vorhersage gilt als tot, wenn ihre Entität nicht verfügbar ist (`staleAfterMin` der Vorhersage). `thresholdMin` bleibt in API und Einstellungen, nur das Formularfeld und das Testformular der Karte "Veraltete Wetterdaten" sind ausgeblendet. (3) Sturm nutzt `windGust ?? windSpeed`.
Nur im Browser/auf der HCU prüfbar: Einklappen und Chip-Farben (Hell/Dunkel), localStorage-Merken, automatisches Öffnen bei "ausgelöst", Deaktivieren der Vorhersagefelder, Hinweis zur Rücksetzzeit, Markierung nicht gelieferter Vorhersagewerte in der Auswahl, Layout der Checkbox-Zeilen. Nichts davon lief gegen eine echte HCU oder in einem echten Browser.

## Anzeigename je Wert (Alias) und Gerätetyp (2026-12-01)
Entscheidungen (Standards): Alias pro Wert, nicht pro Gerät; Eingabe per Browser-Abfrage; der Alias darf auch in der Phone-App und in Push-Texten erscheinen (explizite Kachel-Labels haben Vorrang, Kachel-IDs unverändert); "Thermostat" (Heizgruppe) bleibt der HCU-Name; nur Phase 1 (nicht Klima-Auswahlen, abgeleitete Werte, Gruppeneditor, Schnellautomatisierung, Beleuchtung, Warnungen, Push-Auswahlen). Version bleibt 0.2.24, keine Migration (Spalte `entities.alias` gab es schon).
Route: `PUT /api/v1/entities/:id/alias`, nur Admin-Port, kein Gerätezugriff, nichts über den Arbiter.
Risiken: Der Alias wirkt auch in Zusatzwerten der Phone-App ohne eigenes Label, in Push-Texten, im Befehlslog und im KI-Katalog (jeder Ort, der `alias || name` zeigt). Unbekannte Gerätemodelle erscheinen roh (z. B. `HmIP-XYZ`), nichts wird erfunden. Der Gerätetyp liegt nur im Speicher und fehlt nach einem Neustart kurz, bis der erste HCU-Abgleich lief (später Migration 20, falls gewünscht).
Nur im Browser prüfbar: Ablauf der Abfrage (prompt), Zeilenlayout mit zweiter Zeile und Button, Dark Mode. Nichts davon lief gegen eine echte HCU.

## Ecowitt: Helligkeit in Lux aus Sonneneinstrahlung (2026-12-01)
Neuer Zusatzwert `solar_and_uvi.illuminance` (Fähigkeit `illumination`, Einheit lx) = W/m² x 126,7, auf ganze Lux gerundet (max. ca. 253.400 lx bei 2000 W/m²). Die Einstrahlung in W/m² bleibt unverändert (Klima/Beschattung). Der Wert entsteht nur aus einer angenommenen Einstrahlung; verworfen oder fehlend -> nicht verfügbar. Er erscheint wie jede Ecowitt-Entität in Auswahllisten (Lichtsteuerung, Schnellregeln), legt aber nichts automatisch an; Aufzeichnung nur, wenn der Owner sie einschaltet.
Abweichung: 126,7 ist der Standardfaktor für Sonnenlicht; bei Kunstlicht, Dämmerung oder bedecktem Himmel weicht das Verhältnis ab, der Wert ist eine Schätzung.
Nur an der echten Station prüfbar: Plausibilität gegen ein Luxmeter (Faktor ggf. anpassen).

## Sonne & Lüften, Phase 1a (2026-12-01)

Gebaut: Entscheider `lib/climate/sunvent.js`, Anbindung im Klima-Tick, Entitäten `area:<id>` (Stufe, Sonne nutzen, nur lesbar), Admin-API `/api/v1/climate/sunvent`, Tests. NICHT gebaut (Phase 1b): Seite `/sunvent`, Startregeln, Konfliktliste, Navigation, Hilfe. Ohne Konfiguration passiert nichts; es wird nichts gesteuert.
Abweichungen von der Spezifikation: `pendingTo`/`pendingAtMs` nur in der API-Ansicht, nicht als Entitätsattribut; das Test-Werkzeug nimmt optional eine Bereichs-ID.
Nur am Haus prüfbar: Plausibilität von `wallBeam` gegen die echte Einstrahlung (Strahlungsfühler, Dachneigung spielt keine Rolle), Raumfühler der Heizgruppen (`actualTemperature`), ob die Schwellen (Soll+1 K, Deckel, Verweilzeiten) zum Haus passen; das Zusammenspiel mit Regeln erst mit Phase 1b.

## Sonne & Lüften, Phase 1b (2026-12-01)

Gebaut: Seite `/sunvent` (Navigation Klima, Hilfe), Browser-Modul `sunvent.mjs`, Startregeln je Behangart (`POST /api/v1/climate/sunvent/areas/<id>/rules`, immer ausgeschaltet), Konfliktliste und Regelliste je Bereich, Test `test/sunvent-routes-test.js`. Die Seite fährt nichts; Sturm und Frost liest oder zeigt sie nirgends (nur die Startregel-Vorlagen bieten die vorhandenen Warn-Entitäten als optionalen ersten Zweig "Warnung = true -> keine Aktion" an, nur wenn die Entität existiert).
Abweichungen von der Spezifikation: (1) Rollo und Markise nutzen `Stufe >= 1` (wie in Abschnitt 10 geschrieben), Raffstore `= 1 oder = 2` und `= 3`; "nur `=`-Vergleiche" gilt damit für die Warn-Zweige, nicht für diese Stufenvergleiche. (2) "Frühschutz" ist als Uhrzeitbedingung `dayFrom`..23:59 umgesetzt (beim Raffstore abschaltbar, beim Rollo als erste Hälfte der ODER-Bedingung). (3) "Erster Aktor unter L" vergleicht den Aktorwert (0-1) mit L/100; die Richtung folgt `Schatten >= offen`. (4) Die Antwort der GET-Route liefert zusätzlich `rules`, `facades`, `defaults`, `missing`, `warners`, `conflicts`. (5) Die Positionen sind beim Anlegen Pflicht (leer = 400), es gibt keine vorbelegten Werte im Dialog.
Nur im Browser prüfbar (kein Browser-Test vorhanden): Kartenlayout, Status-Chips (Farbe, Symbol, Text), Auf-/Zuklappen und `localStorage`-Merken des Offen-Zustands, Dialog (Auswahl der Aktoren, Positionsfelder je Art, Warnhinweise), Dunkelmodus, Aktualisierung alle 15 s, Bedienung per Tastatur.
Nur am Haus prüfbar: Schwellen (Sonnenstärke, Verweilzeiten, Vorlauf, Obergrenze), die Positionswerte und die Richtung der Aktoren (0 % offen oder zu), Lamellenwinkel am Raffstore, Verhalten der Markise bei Wind. Startregeln erst nach Prüfung im Regel-Simulator einschalten; pro Hausseite nur Beschattung oder Sonne & Lüften.

## Sonne & Lüften: Erklärung (Paket P1, 2026-12-01)

Gebaut: gemeinsamer Kern für Live, Test-Werkzeug und spätere Simulation (`evaluateArea`, `explain`, `journal`, `probe`, Text `sunventText.js`, Katalog `sunvent.fact.*` de/en), `HEAT_EXPECTED` in `signals.js`, Zusatzfeld `explainText` in der API-Ansicht und `text` in der Probe-Antwort. Das Verhalten des Entscheiders ist unverändert, der Logeintrag `sunvent.stage` auch. Noch NICHT gebaut: Ringpuffer, Kurve, neue Logcodes und `/sunvent`-Anzeige (P2), Tagessimulator (P3), Regelsimulation (P4).
Abweichungen vom Plan: die Eingabe von `evaluateArea` hat zusätzlich `fallback` (Ort ist nur ein Ersatzwert); `explain` liefert zusätzlich `p` (Parameter des Hauptsatzes), `stepArea` zusätzlich `t`; für den Schlüssel `hot` entfällt der Fakt `room`, weil der Hauptsatz Raumwert und Grenze schon nennt; die Journal-Einträge des Ticks stehen in `climate.svEntries` (nur Speicher, vom Test gelesen).
Nur am Haus prüfbar: ob die Sätze im Alltag verständlich sind (Wortwahl, Länge).

## Sonne & Lüften: Entscheidungslog (Paket P2, 2026-12-01)

Gebaut: Ringpuffer (200 je Bereich) und Kurve (alle 5 min, 288 Punkte) nur im Speicher (`lib/climate/sunventLog.js`), dauerhafte Zeilen im Systemlog (`sunvent.decision`, `.data`, `.dataBack`, `.room`, `.restored`, `.config`, `.capped`; `sunvent.stage` wird nicht mehr geschrieben), Route `GET /api/v1/climate/sunvent/log` (nur Admin-Port), Abschnitt 'Entscheidungen' je Bereichskarte auf `/sunvent`, Hilfe `sunvent.log`. Freigegebene Testzeilen in `test/climate-sunvent-test.js` (441, 452, 454) angepasst.
Entscheidungen im Detail: ein neuer Bereich oder ein unverändertes Speichern erzeugt keinen `config`-Eintrag; `restore` nur für Bereiche mit gespeicherter Stufe; die Kurve springt bei zurückgestellter Uhr zurück statt zu stehen.
Nur am Haus/Browser prüfbar: Lesbarkeit und Länge der Protokollzeilen, die Zeitleiste im Browser (SVG, Tooltips), ob 50 Wechselzeilen je Bereich und Tag im Alltag passen.

## Sonne & Lüften: Tagessimulator (Paket P3, 2026-12-01)

Gebaut: `lib/climate/sunventSim.js` (rein, nur Häppchen asynchron), Route `POST /api/v1/climate/sunvent/simulate` (nur Admin-Port), Karte `#sv-sim` 'Tag simulieren' mit `sunvent-sim.mjs` (Diagramm per `createElementNS`), Knopf 'Diesen Bereich simulieren' je Bereichskarte, Katalog `sunvent.sim.*`, Hilfe `sunvent.sim`, Test `test/sunvent-sim-test.js`. Freigegeben und ausgeführt: `'sunvent-sim.mjs'` an `MIGRATED_MODULES` in `test/i18n-pages-test.js` angehängt.
Abweichungen vom Plan: ohne `areaIds` und `area` laufen alle gespeicherten Bereiche; ohne Vorlage und ohne Strahlungs-Stützstellen 400 `scenario`; `rules:true` wird geprüft und nicht berechnet (Warnung `rulesNotYet`, kein `rules`-Feld); die Stützstellen-Tabelle der Seite kennt je Zeile Strahlung, Bewölkung, Höchstwert und 'Ausfall' (nur für Strahlung); Raummodus `points` gibt es nur über die API; Bewölkung der Vorlagen springMild/winterClear/autumnLowSun (30/10/40 %) und der Faktor 0,9 für autumnLowSun waren im Plan offen.
Nur im Browser prüfbar: Diagramm im Dunkelmodus und bei 390 px Breite (Beschriftung, Lesbarkeit der Achse), das Formular (Auswahl 'Formularwerte von Bereich X', Stützstellen-Tabelle), Tooltips an den Wechselpunkten.
Nur am Haus prüfbar: Rechenzeit auf der HCU (Grenze 3 s, 600 Schritte, 3000 Arbeitseinheiten), ob die Vorlagen realistisch wirken, ob das Raummodell (grob) zum Haus passt (`gainK`, `tauH`).

## Sonne & Lüften: Startregeln in der Simulation (Paket P4, 2026-12-01)

Gebaut: `rules:true` in `sunventSim.js` (Regeln über `engine.evaluate`, virtuelle Aktorpositionen ab `shutterStartPct`, Standard 100), Regelzeilen in der Antwort und auf der Seite (Häkchen 'Startregeln mitrechnen' freigeschaltet), Katalog `sunvent.sim.rules*`, Test `test/sunvent-sim-rules-test.js`.
Abweichung: `rulesNotYet` wird nicht mehr ausgegeben (der Katalogschlüssel bleibt wegen `test/sunvent-sim-test.js:297`); `test/sunvent-sim-test.js:90-91` prüft noch das alte P3-Verhalten (Warnung `rulesNotYet`, kein `rules`-Feld) und muss auf das neue Verhalten angepasst werden (Freigabe nötig). Die Seite hat kein Feld für `shutterStartPct` (nur die API).
Nur im Browser prüfbar: Regelzeilen unter dem Diagramm (Lesbarkeit, ausgeschaltete Regeln mit '(ausgeschaltet)', langer Regelname).
Nur am Haus prüfbar: ob die 'würde fahren'-Zeilen zu dem passen, was die echten Regeln tun, und ob die Wahl der Startposition (100 % = geschlossen) zum Haus passt.

## Regeleditor: Auslöser-Umbenennung und Schnellauswahl Sonne & Lüften (2026-12-02)

Gebaut: Auslöser 'Sonne' heißt jetzt 'Sonnenauf-/untergang' (Typ `astro` unverändert); in den Menüs '+ Auslöser' und '+ Bedingung' eine Gruppe 'Sonne & Lüften' mit Stufe/Sonne nutzen je Bereich (nicht bei Aktionen). Test `test/rules-sunvent-menu-test.js`.
Nur im Browser prüfbar: Optik des Menüs, Gruppe nur sichtbar mit konfiguriertem Bereich, Auswahl legt Auslöser 'wechselt' bzw. Bedingung 'Stufe = 0' / 'Sonne nutzen = an' an.

## Sonne & Lüften, Lüftung (Phase 2, 2026-12-02)

Gebaut (L1 bis L3): reiner Kern `lib/climate/sunventVent.js` (Stufen 0 bis 3: oben 0/50/100 %, unten 0/100 %), Anbindung `Climate.ventStep` im selben Publish wie die Sonne, nur lesbare Entitäten `vent:<id>` (`top`, `bottom`, `allowed`), Einstellung `climate.sunvent.vent` (max. 8 Bereiche) und Zustand `climate.sunvent.ventState`, Pausevariable `climate-pause-vent-<id>`, Routen (`PUT .../vents`, `POST .../vents/test`, `POST .../vents/<id>/rules`, `POST .../vents/simulate`, `GET .../vents/log`, alle nur Admin-Port), Bereichskarten auf `/sunvent` (Logik in `sunvent.mjs`) mit Fold 'Entscheidungen', Simulation im selben Karten-Code `sunvent-sim.mjs` (Lüftungsbereiche als eigene Gruppe, Felder für Regen und Abwesenheit, Treppenlinien oben und unten mit Raum- und Außentemperatur), drei Startregeln (immer ausgeschaltet), Hilfe `sunvent.vent`/`sunvent.ventRules`, Katalog de/en, Tests `sunvent-vent`, `sunvent-vent-routes`, `sunvent-vent-sim`.
Abweichungen vom Plan: die Hilfe-IDs `sunvent.vent` und `sunvent.ventRules` wurden schon in L2 mit Kurztext angelegt (der Server-HTML-Test braucht sie) und in L3 ausgebaut; der Sturm-Text: Sturm erscheint nur als optionaler Zweig der Startregeln (Dialog, nur wenn eine Sturm-Warnung existiert), nie im Server-HTML und nie im Entscheider, Frost wird nicht angeboten; `topClosed` und `topOpen` müssen sich unterscheiden (sonst 400 `positions.topOpen`); die Sicherheitsregel prüft deshalb mit `<` oder `>` je nach Richtung, nirgends mit `!=`; kein eigenes `sunvent-vent.mjs`, damit `test/i18n-pages-test.js` unverändert bleibt; die Simulation bildet Pausenvariable und Klima-Modus 'Abwesend' nicht nach und nimmt ohne Schalter und Melder 'Anwesenheit unbekannt' (zu) an, genau wie live.
Risiken: nie gegen eine echte HCU getestet (alles gegen die Test-HCU und Fakes); die Seite wurde nie in einem echten Browser angesehen (Diagramm, Dunkelmodus, 390 px, Filter, Formular); bei HCU-Ausfall schließt die Berechnung weiter, während Befehle scheitern können, deshalb die Prüfung der Sicherheitsregel alle 10 Minuten (in den Startregeln voreingestellt, abwählbar); 'Jemand zuhause' ist eine gewöhnliche boolesche Variable und per App und Chat schreibbar: ein falscher Wert öffnet oder sperrt Fenster; ein Fenster, dessen Richtung (0 % offen oder zu) nicht stimmt, würde falsch herum fahren; die Positionen trägt der Owner selbst ein.
Nur im Browser prüfbar: Bereichskarte (Chip, Fold 'Entscheidungen' mit Zeitleiste und Filtern), Simulationskarte mit Lüftungsgruppe, Regen-/Abwesenheitsfelder (Zeitfelder), Diagramm (Treppenlinien, graue Sperrzeiten, Tooltips).
Nur am Haus prüfbar: Schwellen (`hotC`, `bigHeatC`, `nightTargetC`, `deltaK`, `minOutdoorC`, Wartezeiten), Fensterrichtung und Positionen, Zeitverhalten von Regenmelder und Anwesenheitsmelder, ob das Raummodell (grob) zum Wintergarten passt (`gainK` 0,5, `tauH` 4, `ventK` 1).
Offene Entscheidungen: (1) Soll die Pause die Sicherheit auch aussetzen können (jetzt: Pause hält die Stufe, Sicherheit schließt trotzdem)? (2) Soll 'Jemand zuhause' für Chat und App schreibgeschützt werden, wenn eine Lüftung daran hängt? (3) Prüfung alle 10 Minuten als Standard lassen oder nur auf Wunsch? (4) Frost-Option und Wind-/Böen-Schutz anbieten (jetzt: nur Sturm-Warnung als Zweig)? (5) Soll die Simulation später Pause und Klima-Modus nachbilden?

## Hue: Herkunftshinweis im Befehlslog (2026-12-02)

Gebaut (nur Anzeige): Hue-Zeilen mit Status 'manuell' bekommen einen Hinweis 'vermutlich Hue-Szene (Name)' oder 'vermutlich Gruppenbefehl'.
Voreinstellungen: Fenster 3 s, Gruppenbefehl ab 3 verschiedenen Lampen, Szene ab 1 Mitglieds-Lampe; Hinweis in der Spalte 'Grund' (/devices) und als Unterzeile auf /log, nicht im CSV und nicht in der Suche.
Risiken: nie gegen eine echte Bridge getestet; unklar, ob und wie schnell `scene.status`-Updates im Eventstrom kommen (sonst nur 'Gruppenbefehl'); Fehlbeschriftungen möglich (darum 'vermutlich'); dynamische Szenen: Änderungen nach dem ersten Fenster ohne Szenen-Hinweis; erneuter Abruf einer aktiven Szene und reine Farbwechsel tauchen nicht auf; der Puffer geht beim Neustart verloren; eine fremde Szene setzt weiter pro Lampe einen Manual-Hold von 120 min, das zu ändern bräuchte Capture-Daten und eine Owner-Entscheidung.

## Sonnenschutz und Lüften getrennt (2026-12-02)

Gebaut: `/sunvent` heißt jetzt „Sonnenschutz“ (nur Sonne), neue Seite `/ventilation` („Lüften“) mit Lüftungsbereichen und eigener Simulator-Karte. Ein Browser-Modul (`sunvent.mjs`) für beide Seiten; alte `#vent`-Links auf `/sunvent` werden weitergeleitet. Raumeinrichtung heißt „Räume & Bereiche“, Knöpfe „Raum / Bereich hinzufügen“, die Kartenzeile zeigt den Raumnamen.
Unverändert: API `/api/v1/climate/sunvent/...` und `/vents/...`, Entitäten `area:`/`vent:`, Einstellungszeilen, Regel-IDs `sunvent-*`, Regelkategorie „Sonne & Lüften“ (beide Seiten nennen sie), Hilfe-Einträge `sunvent.vent` usw. zeigen weiter auf `/sunvent` (Testpins).
Vom Owner freigegebene Änderungen an bestehenden Testzeilen (genau diese vier): `i18n-pages-test.js:67` (`'/ventilation'` angehängt), `sunvent-vent-routes-test.js:115` (Pfad `/ventilation`), `sunvent-routes-test.js:104` und `:105` (`Sonnenschutz` / `Sun protection`).
Nur im Browser prüfbar: Weiterleitung, Simulator auf beiden Seiten, Optik.
Offene Frage: Verwechslung „Sonnenschutz“ mit „Beschattung“ (`/shading`)?

## Entscheidung 2026-12-02: keine automatischen Pausen durch Fremdänderungen
Pausen ("manual" Lease) entstehen nur noch, wenn jemand sie aktiv setzt (Admin/Nutzer über dieses System: `Arbiter.command` mit `source:'manual'`). Die automatische Erkennung (`detectManual`) ist im Betrieb standardmäßig aus (`index.js` übergibt `defaults: { detectManual: false }`); Schalter auf `/devices`, gespeicherte Einschaltung bleibt erhalten.
Risiko: Wandtaster-/Hue-App-Schalten erzeugt keine Pause mehr, Regeln können handgeschaltete Lampen wieder überschreiben. Bestehende Pausen laufen von selbst ab. Der Heizungs-Sollwert war schon ausgenommen.

## Pausen nur Info, Hue erwartet offline (2026-12-02)
Gebaut: Lange manuelle Pausen sind nur eine Info-Meldung (level `info`) und zählen in keinem Chip (`chip.alerts` zählt nur Warnung/Fehler). Hue-Geräte lassen sich wie Homematic/Shelly als „Erwartet offline“ markieren (Schlüssel = Resource-ID; Hue-Ausfall bleibt ohne Unreach-Alarm). Test: `test/alerts-hold-hue-test.js`.
Offene Entscheidung: Handerkennung pro Gerät (Setting `arbiter.detectManualFor`, ca. 40 Zeilen) ist nicht gebaut.
Hinweis: `health.unavailable` zählt Werte (Entitäten), nicht Geräte; ein Hue-Multisensor kann bis zu 4 Knöpfe „Erwartet offline“ zeigen.

## Hue-Zonen als Gruppen (2026-12-02)
Gebaut: Hue-Zonen (Typ `zone`) erscheinen nach jedem Abgleich automatisch als schreibgeschützte Gruppen `hue-<Zonen-Id>` (`entity_groups.source='hueZone'`), nur aus dem Cache, ohne neuen Bridge-Aufruf.
Entscheidungen: nur Zonen, Räume später. Die Art der Gruppe ist die schwächste gemeinsame Art der Lampen (alle Farbe: Farbe; kein Schalter dabei: Dimmer; sonst Schalter). Eine leere Gruppe bleibt stehen (Name und Art bleiben, Regeln zeigen weiter darauf) und lässt sich löschen, wenn sie nicht benutzt wird. Umschalten (`toggle`) wirkt pro Lampe. Die Lampen werden nacheinander gesendet, mit mindestens `putGapMs` 100 ms Abstand. Gesendet wird nie an `grouped_light`.

## Handy-Startseite und Schnellpositionen (2026-12-03)

Gebaut: (1) „Alle Räume“ entfernt, eine Chip-Reihe. Sortierpräfix (`^\d{1,3}\s+(?=\p{L})`) nur in der App ausgeblendet (`shownName`; Reihenfolge bleibt `position`, bei Namensgleichheit nach dem Entfernen behalten beide Räume den vollen Namen; Admin unverändert). Warnungen von der Startseite in die Nachrichten; Glockenzahl = ungelesen + Warnungen, App-Icon-Badge weiter nur Nachrichten; Tipp auf eine Warnung springt zur Kachel auf Home. Tab-Leiste 60 px, mehr Platz unten. (2) Kopf: Begrüßung 20 px, Datum und Lichter in einer Zeile, Glocke und „…“-Popover-Menü. Messwert-Kacheln bekommen ein Symbol je Fähigkeit (`glyph`); Raum-Kopf einzeilig mit Icon plus Wert. (3) Kompaktes Raster: 8 px Lücke, Kacheln ab 56 px, Radius 20, Orb 28, Slider 32 px hoch mit 24-px-Daumen, Heizkachel mit Wert und −/+ in einer Zeile. Material (Blur, Transparenz, Tokens) wörtlich, per Quelltext-Test gepinnt. (4) Schnellpositionen: `tile.shutter.kind` (`rollo|raffstore|markise`, optional); ohne Konfiguration sofort Standardpositionen (kind nach `attrs.tilt`). Admin: Auswahl „Art“ im Rollladen-Editor.

Defaults (Owner): Rollladen 80 % unten; Raffstore Lamellen offen 0, gekippt 0,5, zu 1 (Höhe 100 %), nur „Hoch“ plus drei Positionen; Markise raus = 100 %, rein = 0 %, keine Richtungsknöpfe; Gäste dürfen Positionen wie den Slider (gleicher Scope und `canSee`, keine neue Berechtigung); Slider bleibt; aktive Kipp-Position wird nicht hervorgehoben; Shelly kann nicht kippen (Kipp-Positionen fallen für Geräte ohne `attrs.tilt` weg).

Risiken: Ein Raffstore sieht vor der ersten Meldung des Geräts wie ein Rollladen aus (Art nach `attrs.tilt`; im Editor „Art“ fest wählen). Ein alter, noch geladener App-Stand sendet bei neuen Positionen kein `pos` und bekommt 409 (Neuladen hilft). Die Lage der Lamellen-Werte und die Markisen-Richtung sind Annahmen.

Nur am Handy prüfbar: Popover-Menü (iOS ab 17, sonst Knöpfe inline), Tab-Leiste und Safe-Area, Slider mit 24-px-Daumen, 2×2-Positionen in der kompakten Kachel, echte Lamellen- und Markisen-Richtungen und -Werte (offen 0 / gekippt 0,5 / zu 1; Markise raus = 100 %), Shelly-Raffstore ohne Kippen.

## 1 Controller Umbau (2026-12-03)

Gebaut: Anzeigename überall „1 Controller“ (UI, Manifest, Push-Titel, Mails, Passkey-rp.name, neue Zertifikate, KI-Schemas, HCU-friendlyName und Metadaten-Icon), neues Logo (Drehregler mit „1“, Türkis auf Navy, eigenes Werk, im Code gezeichnet: `lib/web/appIcon.js`), Admin-Farben (Seitenleiste hell weiß, dunkel marineblau über `--rail-*`-Tokens, Akzent dunkel #3DD6C6, Hellmodus ok/warn/err abgedunkelt, Schalter-Spur aus mit `--mute`, Regel-Editor-Chips ohne feste Fallbackfarbe), App-Glas etwas kräftiger und ein Glas-Schalter im Menü. Nicht geändert: Plugin-ID `de.lueckel.advanced-controller`, Image, Tarball, DB-Dateiname, Backup-Format, Tunnelname, `ac-*`-Schlüssel, Settings- und Connector-IDs. Version nicht gehoben (Owner entscheidet beim Bau). `docs/variables.md` unverändert (keine neue Variable, kein neuer Outbound-Call).

Entscheidungen (Owner): Seitenleiste im Hellmodus weiß. Kein Logo im App-Header (nur Anmeldung, extern, offline und im Admin). Kein eigenes 16-px-Logo. Glas gegenüber dem Mockup abgeschwächt: `--blur` 28 px, Karten `blur(21px) saturate(2)`, Kacheln `saturate(2)`, dunkel `--fill` .52 / `--fill2` .70 / `--hi` .34 / `--gline` .26, hell `--fill` .62 / `--fill2` .77. Der Glas-Schalter ist `<label class="menu-item"><input type=checkbox switch data-act=glass aria-label>` ohne `role="switch"` (iOS ab 17.4 zeigt ihn nativ als Schalter, sonst als Checkbox); gespeichert nur im Browser (`ac-glass`). Das maskable Icon ist die volle Kachel (Verhalten am Gerät prüfen).

Freigegebene Änderungen an bestehenden Testzeilen (1c):
1. `test/admin-shell-test.js:10` Titel `Rules - Advanced Controller` -> `Rules - 1 Controller`.
2. `test/i18n-pages-test.js:72` BRANDS: `Advanced Controller` -> `1 Controller`.
3. `test/user-api-test.js:94` -> `1 Controller`.
4. `test/external-server-test.js:183` -> `1 Controller`.
5. `test/external-server-test.js:169` Negativ-Regex -> `/1 Controller|Advanced Controller|HTTP\/1\.1 200|login-options/`.
6. `test/fake-hcu-test.js:80` friendlyName.de -> `1 Controller`.
7. `test/fake-hcu-test.js:301` -> `1 Controller`.
8. `test/hcu-connector-test.js:43` -> `1 Controller`.
Dazu die drei Glas-Pins in `test/app-vm-test.js` (Phase D): neue Strings `saturate(2)`, `blur(21px) saturate(2)` und `--blur:28px;`. Sonst wurde keine bestehende Testzeile geändert.

Nur am Gerät prüfbar: Glas hell und dunkel auf dem iPhone (Lesbarkeit von Text über hellen Wallpaper-Flecken); nativer Schalter ab iOS 17.4 (darunter Checkbox); VoiceOver am Glas-Schalter; `ac-glass` bleibt in der installierten PWA erhalten; Favicon bei 16 px (Browser-Tab); Homescreen-Icon und Name (App entfernen und neu hinzufügen); Android maskable (Zuschnitt der vollen Kachel); Push-Icon; Admin-Seitenleiste hell und dunkel auf dem Handy; Regel-Editor-Chips im Hellmodus.

Risiken: Ein alter Favicon-Cache im Browser kann bis zu 1 Tag das alte Icon zeigen. Die PWA zeigt erst nach dem Update-Banner (Neuladen) den neuen Stand; iOS behält Icon und Name der Homescreen-App bis zum Neu-Hinzufügen. HCU-friendlyName und Metadaten-Icon wirken erst nach dem Upload/Neuinstallieren des Plugins auf der HCU. Mehr Blur (28/21 px) kostet GPU-Leistung; auf alten iPhones kann das ruckeln, dann hilft der Glas-Schalter oder „Transparenz reduzieren“.

## Kosten und Ertrag (Stand 2026-12-07): P0 bis P3 gebaut, aus P4 Batterie-Topf und Vergleichstarif

P4 teilweise (2026-12-07, nur gegen Fake-Recorder getestet, Browser-Modul nicht im Browser gelaufen): Batterie als Topf (Entladung zum Preis der Ladung) und ein Vergleichstarif, beide neben den bisherigen Werten (Migration 25; nach dem Update wird einmal neu gerechnet). Offen aus P4: Auto gegen Benzin, Schätzverbraucher, Grundpreis, Scheiben kürzen.
Entscheidungen: Wirkungsgrad 90 %, Kapazität leer/optional (Eintragen empfohlen); unbekannte Herkunft zählt 0 und wird markiert; Solarbewertung `feed`, umschaltbar auf `zero`; App-Detail zeigt den Topf-Wert, Admin beide; der Börsenabruf wurde nicht erweitert (Vergleich vom Typ Börse nur aus Import oder schon geholten Preisen); leere Vergleichs-Einspeisung = aktuelle; nur ein Vergleichstarif; je Verbraucher "bezahlt" (Solar 0); Woche nur im Admin; Grundpreise nicht enthalten; CC-BY-Hinweis nur im Detail und auf `/energy-costs`.

P3 (Börsenabruf, Freigabe des Owners 2026-12-05, nur gegen Fake-Fetch getestet): Karte "Börsenpreis automatisch abrufen" auf `/energy-costs`, Standard aus, nach einer Wiederherstellung wieder aus; nur Gebotszone und Datum gehen an `api.energy-charts.info`, höchstens 1 Abruf pro Stunde und 24 pro Tag (auch für den Knopf). Quellenangabe CC BY 4.0 auf der Karte und im App-Detail. Offen: Prüfung gegen die echte API und die echte HCU.

Gebaut (P0, nur gegen Fake-Recorder getestet, nie auf einer echten HCU oder einem Handy): Migration 23 (`energy_series`, `energy_slot`, `energy_day` in `config.db`), Tarife fest oder mit Zeitfenstern und Gültigkeit (`tariffs`), Auswahl der Verbraucher (`costs`), 15-Minuten-Scheiben aus der vorhandenen Aufzeichnung (Rohwerte, sonst Stundenwerte als "teilweise geschätzt"), Tageswerte, Kosten zum Strompreis, Netzbezug und Einspeiseerlös, Admin-Seite `/energy-costs` (Analyse), App-Karte "Kosten" auf dem Energie-Bildschirm mit Detail je Verbraucher.

Entscheidungen des Owners (verbindlich): Euro-Werte in der App für Admins und Nutzer, nie für Gäste; nicht im KI-Kontext, nicht in Mail-Berichten; Anbieter Dynamik/Börse kommt später; Sigenergy bleibt nur lesend. Es sind keine Preise vorbelegt: die Seite startet ohne Tarif, die App zeigt Euro erst mit dem ersten Tarif.

Noch nicht gebaut: P1 (Modell A, echte Kosten mit Solaranteil, Vorteil PV, Batterie laden/entladen als Flüsse, Wochenraster-Vorschau der Zeitfenster), P2 (Import, Börsenpreis aus importierten Preisen, Migration 24), P3 (Börsenabruf Energy-Charts, neuer Outbound nur mit Freigabe), P4 (Batterie-Pool, Auto gegen Benzin, Schätzverbraucher, Grundpreis, Scheiben kürzen). (Historischer Stand von P0; siehe oben.)

Offene Eingaben des Owners: die 3 Preiszonen mit Uhrzeiten, Wochentagen, Feiertagen, Brutto-Preisen und Gültig-ab; Aufschlag des Anbieters; Einspeisevergütung (Wert, Gültig-ab, Solarspitzengesetz); ob `energyImport` beim EM die Bezugsrichtung ist; ob `heatPumpPower` in `loadPower` enthalten ist (Gefahr der Doppelzählung mit einem Shelly davor).

Zu wissen: Kosten aus 60-Sekunden-Proben weichen von der Stromrechnung um einige Prozent ab. Die Zahlen für Bezug und Einspeisung auf `/energy-costs` (15-Minuten-Scheiben, Vorzeichen je Messpunkt) und auf dem Energie-Bildschirm (Stundenmittel) können sich unterscheiden. Eine Tarifänderung rechnet die Vergangenheit ab dem Startdatum neu. "Neu berechnen" (`POST /api/v1/costs/rebuild`) kann ältere Tage gröber machen, wenn deren Rohwerte schon gelöscht sind.

## Hue-Szene pro Lampe (2026-12-03)

Die Regel-Aktion `hueScene` hat die Option `perLamp` (Standard aus, bestehende Regeln unverändert). Eingeschaltet liest das Plugin die Szene aus dem Hue-Cache und sendet pro Lampe der Zone/des Raums einen eigenen Befehl über `Arbiter.command`; kein Abruf über die Bridge.

Entscheidungen:
- Standard aus. Die Lichtsteuerung ruft Szenen weiter per Bridge ab.
- Sagt die Szene "aus", wird die Lampe einzeln ausgeschaltet.
- Szene ohne Helligkeit: Lampe geht auf 100 %.
- Die Werte gelten zum Zeitpunkt des Auslösens (spätere Änderung der Szene in der Hue-App wirkt erst nach dem nächsten Cache-Abgleich).
- Manuelle Pause gilt pro Lampe: nur die gehaltene Lampe wird übersprungen, die anderen werden gesetzt.
- Farbe: Hue sendet xy, das Plugin rechnet in Farbton/Sättigung und der Arbiter zurück in xy (etwa ±2°, kein Gamut-Clipping). Exakter wäre ein xy-Parameter im Arbiter (nicht gebaut).

Risiken: Bei 40 Lampen dauert die Welle etwa 6-12 s (100 ms Abstand plus Antwortzeit), die Lampen ändern sich sichtbar nacheinander. Ein veralteter Cache liefert alte Szenenwerte. Farben können leicht abweichen. Mehr Befehle im Protokoll (eine Zeile pro Lampe).

## Raffstore-Modus der Beschattung (2026-12-03)

Gebaut: Zeilenfeld `raffstore` in `climate.shading` (Seite /shading, nicht /sunvent). Feste Stellungen oben / unten zu / unten offen / unten gekippt (Standard 60 %), Sonne weg = unten offen, Sturm und Frost fahren per Schutzregel `climate-shade-<f>-protect` hoch, Absenken sperrt bei Sturm/Frost. Neue Regeln starten AUS (Dry-run); der Schalter der Seite schaltet alle drei zusammen. Rollos und Shelly auf derselben Hausseite werden beim Speichern abgelehnt (400).

Abweichungen: keine Nachtregel (Phase 2 entfällt). Warnungen ohne Entity: Schutzregel wird übersprungen (Hinweis auf der Seite). Flankentrigger: später beginnende Hitze schaltet nicht von gekippt auf zu, das Ende von Sturm/Frost stellt nichts wieder her, ein Sturm, der eine Kreuzung blockiert, heißt keine Beschattung bis zur nächsten Kreuzung.

Nur am Haus prüfbar: Fahrtrichtung der Aktoren (0 = oben, Lamellen 0 = waagerecht); `tiltPct` kalibrieren; Nacht (Zufahren abends) macht der Owner außerhalb; Frost-Hochfahren kann gefrorene Behänge belasten.

## Lüften: Stufentabellen (2026-12-03)

Entscheidungen: (a) Die Regen-Sicherheitsregel schließt jetzt, wenn irgendein Fenster (Gruppen aufgelöst, oben und unten) nicht zu ist, nicht nur das erste obere; dafür wurde genau eine bestehende Testzeile in `sunvent-vent-routes-test.js` angepasst (Bedingung ist jetzt eine ODER-Gruppe). (b) `mildWhen='season'` ist die Empfehlung: mild = alles außer Sommer (`seasonOf`, Jahreszeiten des Haushalts); Standardwerte der milden Tabelle 50/0, 50/0, 100/50; Standard bleibt `off`. (c) `bottomMinOutdoorC`: bestehende Bereiche und fehlende Schlüssel bleiben 0 (aus); nur ein in der Oberfläche NEU angelegter Bereich startet mit 16 (`NEW_BOTTOM_MIN_C` in `sunvent.mjs`); 4 einzeln steuerbare Fenster: unten 50 % erlaubt.

Offene Punkte: R2: Ein Tabellenwechsel bei gleicher Stufe wirkt ohne Wartezeit (die Fenster fahren sofort in die neue Stellung). R5: Aktor-Kalibrierung für unten 50 % (Fahrtrichtung, was 50 am Antrieb bedeutet) nur am Haus prüfbar; Startregeln brauchen dafür `bottomHalf`. Ältere Startregeln ohne 50-Zweig zeigt die Seite als Lücke (`ruleGap`).

## Markise als dritter Zeilenmodus der Beschattung (2026-12-03)

Gebaut: Zeilenfeld `markise` in `climate.shading` (Seite /shading) mit Hausseite "Wintergarten Dach" und Feld `slopeDeg` (Dachneigung). Vorrang vor Rollo/Raffstore nur über die niedrigere Schwelle (Vorbelegung 150/80/5/20), keine harte Kopplung. Kein eigener Böen-Grenzwert: der Windschutz ist die Sturmwarnung (`warning.storm`); die Schutzregel fährt immer ein, auch bei manueller Pause und bei ausgeschaltetem "Automatisch fahren". Optional: Frost, Sonnenuntergang, Regenmelder (Standard aus). Alles startet aus (Trockenlauf).

Nur am Haus prüfbar / offen: Ist 100 % wirklich ausgefahren (Richtung des Antriebs)? Latenz der Sturmwarnung (Ecowitt-Push 16-60 s). Der HCU-Aktor sollte zusätzlich einen eigenen Windwächter haben. Die Schutzregel prüft nur den ersten Aktor. Flankenlogik: Nach einer Sturmwarnung fährt nichts von selbst wieder aus, erst bei der nächsten Schwellenkreuzung; ein Dach kann (noch) nicht als Bereich für Sonne & Lüften genutzt werden.

## Neustart regelt keine Heizung mehr nach (2026-12-04)

Entscheidung (freigegeben): Beim Plugin-Neustart und bei jedem Zustands-Auslöser ohne neue Schwellenkreuzung (`first value`, `no new crossing`) wird die Aktion `heating` übersprungen (`lib/rules/actions.js`, `ctx.noEdge`). Ursache war: nach dem Start gibt es keinen Vorwert, jeder gerade zutreffende Auslöser feuerte sofort und stellte z. B. einen Raum auf 17 Grad. Unverändert: Zeit-Auslöser werden nach dem Neustart weiter nachgeholt (catchUpMinutes), echte Kreuzungen, Jobs, Szenen, Webhook, KI/Chat.

Nachteil: Wurde während des Ausfalls ein Fenster geöffnet (oder sonst ein Zustand geändert), regelt die Heizung erst bei der nächsten Änderung (nächste Kreuzung) nach.

## PV-Prognose mit Modulfeldern, Phase P0 (2026-12-04)

Gebaut: Felder mit Neigung, Richtung, kWp und Schattenfenstern (Einstellung `forecast.pv.arrays`, optional `inverterKw`), reine Rechnung in `lib/connectors/forecast/pv.js` (Erbs, Hay-Davies), Vorschau `POST /api/v1/forecast/pv/preview` und Karte auf `/forecast`. Ohne Felder bleibt alles wie vorher. Es geht nichts zusätzlich ins Netz.

Nur am Haus prüfbar: echte Open-Meteo-Antwort (Zeitstempel/Mittelwert der Vorstunde), Prognose gegen Sigenergy-Ertrag an klaren Tagen, ob `pvPower` DC oder AC ist (Wechselrichter-Grenze), Standort auf `/calendar` stimmt. Regeln mit Schwellen auf `pvEnergy.*` verschieben sich, sobald Felder gesetzt sind.

Offen: P1 Temperaturmodell und Diagramm; direct/diffuse-Felder an die bestehende Open-Meteo-Anfrage (Owner-Freigabe nötig, ändert die URL, die `test/forecast-test.js:86` festschreibt); P2 Lernfaktor aus dem Ertrag. Hinweis: Im Juni liegt ein Süddach mit 30 Grad auf 50 Grad Nord rechnerisch etwa gleichauf mit einer waagerechten Fläche (Vorteil erst im Winterhalbjahr).

Nachtrag 2026-12-04: Felder haben jetzt je Feld Uhrzeit-Fenster (`shadeTimes`, von/bis in HH:MM, Ortszeit der Anlage), direkt in der Seite einzutragen; das Richtungsfenster liegt unter Erweitert. Grenze: Eine feste Uhrzeit gilt das ganze Jahr, die Sonnenbahn verschiebt sich aber (im Winter beginnt und endet der Schatten früher bzw. dauert länger). Für jahreszeitlich genaue Fenster bleibt Richtung/Höhe; später optional ein Monatsbereich je Zeitfenster. Das Limit von 8 Feldern bleibt vorerst (ein bestehender Test legt 9 als ungültig fest); 12 wäre eine Owner-Entscheidung mit Testanpassung.

Nachtrag 2026-12-04 (Restlicht): Jedes Schattenfenster (Richtung und Uhrzeit) hat `beamPct` 0-100, Standard 0 = voller Schatten wie bisher. Es ist der Anteil des Direktlichts, der trotz Schatten ankommt; bei mehreren Fenstern gilt der kleinste Wert. Es wirkt auch auf den Streulichtanteil aus Sonnenrichtung (Hay-Davies); gleichmäßiges Himmelslicht und Bodenreflexion bleiben voll. Richtwerte: Haus/Mauer 0, dichter Baum 10-30, belaubter Laubbaum 20-40, kahler Baum oder lichte Hecke 50-70. Beispiel Süd 30 Grad, 21.6. 13 Uhr klar: 0 % ergibt ca. 6 %, 20 % ca. 25 % des unverschatteten Ertrags; bedeckt wirkt Schatten kaum. Grenzen: ein Wert ganzjährig (keine Laubsaison), kein Himmelsverlust (Idee: skyLossPct je Feld / Monatsbereich).

## Sigenergy Cloud-Abfrage, lesend (Freigabe 2026-12-04)

Freigabe: Der Owner hat die LESENDE Cloud-Abfrage der Sigenergy-Anlage freigegeben (nur GET plus ein Login-POST gegen `openapi-eu.sigencloud.com`). Gebaut als Kern-Connector `sigencloud` (`lib/connectors/sigenergy/cloud.js`) mit Karte `#cloud` auf `/sigenergy`; Modul-Host, Modbus-Quelle und die Entitäten von `sigenergy` bleiben unverändert. Standard aus.

Entscheidungen: kein Wallbox-/Instruction-Befehl, keine inoffizielle mySigen-App-API; höchstens ein Abruf je Endpunkt und Anlage alle 300 s (harte lokale Sperre, auch für den Admin-Test); ein abgelehnter Login sperrt alles dauerhaft (`sigencloud.block`) bis neue Zugangsdaten oder "Erneut versuchen" (verweigert ab 3 Fehl-Logins pro Stunde); Netzwerkfehler sperren nicht; Passwort im Klartext in SQLite, in Backups redigiert, Benutzername ebenfalls (expliziter Zweig in `redactConfig`). Netz-Vorzeichen wird umgedreht (Cloud + = Einspeisung, hier + = Bezug).

Nur mit echtem Konto prüfbar: Feldnamen von Login-Antwort (`accessToken`/`expiresIn`), `energyFlow` (`pvPower`, `gridPower`, `loadPower`, `batteryPower`, `batterySoc`, `acPower`) und `devices` (Typ-/Seriennummer-/Modellfelder; die Debug-Tabelle unter Erweitert zeigt alle Rohfelder); Vorzeichen Batterie (angenommen + = Laden; Wert war bei der Messung 0); GEKLÄRT am echten Konto 2026-12-04 (kW, Wallbox lud): Netz-Vorzeichen (`gridPower` negativ = Bezug, Flip korrekt) und `loadPower` enthält das Auto NICHT (0.4 + 13.63 = 3.49 + 10.54); daher `homePower` = loadPower + acPower, `homeExclCarPower` = loadPower, neues Feld `heatPumpPower` (Entität `plant/heatPumpPower`); der genaue Text "Access restriction"; ob die Systemliste kontoweit limitiert ist; ob der OpenAPI-Login die mySigen-App-Sitzung stört.

## Energie-Bildschirm: Ersatzquelle, Bericht, Wärmepumpe/Auto (2026-12-04)

Gebaut: je Feld eine Quelle (Admin /recording, Reiter Energie), Ersatzquelle (Modbus <-> Cloud) nur für "jetzt"; Cloud füllt leere Energie-Einstellungen einmalig; Wärmepumpe und Auto als Felder und Zeilen; Batterie in einer Farbe je Ladestand; "Solar heute" mit Tagesprognose und Skala; die vier Summen öffnen einen Bericht (7/30 Tage, Gäste ausgeschlossen). Nicht gebaut: Cloud-Stand "hh:mm".

Offen / nur am iPhone prüfbar: Balkenfarbe hell/dunkel/Glas; Fokus der Summen-Buttons im Glas-Modus; 30 Balken bei 375 px; VoiceOver (Berichtstabelle, aria-pressed); Cloud-Batterievorzeichen unbestätigt (Laden/Entladen könnte über die Ersatzquelle vertauscht erscheinen); die Cloud liefert im 5-Minuten-Takt (bei "jetzt" sichtbar); gemischte Quellen: Balken und Summen aus der gewählten Quelle, "jetzt" ggf. aus der Ersatzquelle.

## Dashboards Stufe 0+1 (2026-12-07): Entscheidungen und Offenes

- `/dashboard` auf dem User-Port gilt nur im Heimnetz, auch wenn `internalLanOnly` aus ist (Router-VPN zaehlt als Heimnetz). Gaeste: nur jetzt/heute, ohne Euro, Verbraucher und Verlauf; ueberhaupt nur, wenn der Energie-Bildschirm fuer alle sichtbar ist.
- Euro fuer PV in die Batterie nutzt den mittleren Einspeisepreis. Grundpreis des Vergleichstarifs steht getrennt, nicht in der Differenz.
- Noch nicht gebaut (Wetter folgte in Stufe 2, Klima in Stufe 3): Zeitraeume Gestern/30 Tage/frei, Preiszonen im Verlauf, Prognose-Karte, Aufzeichnung wieder abschalten (geht auf `/recording`).
- Nicht geprueft: echter Browser, echtes Handy, echter HCU.

## Dashboards Stufe 2, Wetter (2026-12-07): Entscheidungen und Offenes

- Gaeste sehen kein Wetter-Dashboard (es gibt keine Wetter-Sichtbarkeit; konservativ nur Bewohner und Admins).
- Quelle je Groesse: eigene Wahl, sonst die Heizungs-Quelle (ausser Vorhersage), sonst Ecowitt, Wunderground-Station, Vorhersage.
- Tageskarten zeigen nur, was der Zwischenspeicher hat (seit Stufe 4: Open-Meteo 7 Tage, Wunderground 5). Die 48-Stunden-Kurve endet am Ende der Daten.
- Regen je Tag ist der Hoechstwert des Tageszaehlers; kommt kurz nach Mitternacht noch der alte Stand an, zaehlt er zum neuen Tag. An der echten Station pruefen.
- Nicht gebaut: gefuehlte Temperatur, Innenwerte, Windrose. Nicht geprueft: echter Browser, echte Station.

## Dashboards Stufe 3, Klima (2026-12-07): Entscheidungen und Offenes

- Je Heizgruppe gibt es neu zwei nur lesbare Werte (Ist-Temperatur, mittlere Ventilstellung), wenn die HCU Zahlen liefert. Ob die echte HCU `actualTemperature`/`valvePosition` an der Gruppe sendet, ist ungeprueft (Capture noetig).
- Gaeste sehen kein Klima-Dashboard. Bewohner sehen nur Zonen, die sie auch in der App sehen; Heizquellen nur, wenn sie den Energie-Bildschirm sehen.
- Energie und Kosten je Heizquelle nur fuer gewaehlte Kosten-Verbraucher (bzw. Waermepumpe ausserhalb des Hauses). kWh je Heizgradtag: Ausgleichsgerade durch den Nullpunkt, Warmwasser ist nicht herausgerechnet.
- Warnung "Soll nicht erreicht" nur, wenn das Ventil dabei ueber 50 % offen war (sofern aufgezeichnet). Keine Benachrichtigung.
- Nicht gebaut: 7-Tage-Vorschau (Stufe 4), Warnung "Waermeband laeuft bei ueber +5 Grad", laengere Zeitraeume als 7 Tage. Nicht geprueft: echter Browser, echter HCU.

## Dashboards Stufe 4, 7-Tage-Ausblick (2026-12-07): Entscheidungen und Offenes

- Open-Meteo wird jetzt nach 7 statt 3 Tagen gefragt (gleicher Host, gleiche Frequenz, nur wenn die Vorhersage an ist). Wunderground liefert hoechstens 5 Tage.
- Die Spannen (+-15 % bis +-45 %, Temperatur +-1 bis +-3,5 K) sind eine feste Faustregel, keine gemessene Fehlerquote.
- Verbrauch: Mittel der letzten 4 Wochen je Wochentag (ab 7 Tagen Daten), Heizanteil ueber die Heizgradtage, wenn Heizquellen gewaehlt und genug Heiztage da sind. Die Funktion `expectedUse` ist fuer Stufe 5 (Lernen) austauschbar.
- Netzbezug/Ueberschuss ist eine Tagesbilanz (PV minus Verbrauch). Ohne Batterie ist der echte Bezug hoeher.
- Gaeste sehen keinen Ausblick. Kosten-Karte der App: Standard ist jetzt "Monat".
- Nicht gebaut: die Balkendiagramme des Mockups ueber den Tageskarten, ein Zeitfenster am besten Tag ("11 bis 15 Uhr"). Nicht geprueft: echter Browser, echtes Handy, echte Vorhersage.

## Manager Stufe 5a (2026-12-07): Entscheidungen und Offenes

- Uebernommene Vorschlaege (bitte bestaetigen): Lernen ist an (nur lesend), alle Meldungen aus, Gaeste nie, unverknuepfte ntfy-Empfaenger erlaubt, die Ruhezeit verwirft Meldungen.
- Die Altersgrenze `staleS` gilt nur fuer die Netzleistung: der Zeitstempel eines Werts ist die letzte AENDERUNG, eine ruhende Batterie (0 W) saehe sonst veraltet aus. Vor 5b (Schalten) braucht es einen echten "zuletzt gehoert"-Zeitpunkt je Wert.
- Entladeleistung = Ladeleistung (`maxChargeKW`), kein eigener Wert. Preisbalken im Diagramm als 0/1-Band, Vorschlaege als Tabelle statt Gantt (Mockup).
- Der gewaehlte Schalter eines Verbrauchers wird nur gemerkt. Schalten kam mit 5b (naechster Abschnitt).
- Nicht geprueft: echter Browser, echtes Handy, echte Tarife/Vorhersage.

## Manager Stufe 5b Steuerung (2026-12-07): Entscheidungen und Offenes
- Standard: jeder Verbraucher aus, global Probelauf. Live nur ueber `PUT /api/v1/manager/live` (Bestaetigung in der Oberflaeche); nach einem Restore Probelauf, Modi bleiben. Nie auf echter Hardware gelaufen.
- Quelle `manager`, Prioritaet 30: Regeln, Klima, Licht und Handschaltung gehen vor.
- Abweichungen vom Plan: (1) Ueberschuss ist mit Netzbezug und Batterie-Entladung verrechnet, sonst ginge ein laufender Verbraucher nie aus. (2) Der Manager schaltet nur aus, was er selbst eingeschaltet hat. (3) Keine Option `manualWins`: die Hand gewinnt immer. (4) Automatik nach Ueberschuss nur fuer Verbraucher, die ihre Leistung melden; ein Schalter nur fuer einen Verbraucher.
- Offen: Live-Schalten verlangt kein Admin-Passwort (wie Licht und Klima). `staleS` (300 s) hat keine Oberflaeche; Sigenergy-Cloud und selten meldende Homematic-Messgeraete sind damit oft zu alt, dann wird nichts geschaltet. Ob die HCU `lastStatusUpdate` fuer Messkanaele so oft erneuert wie erhofft, ist ungeprueft. Das gebuendelte Shelly-Modul sendet unveraenderte Werte nicht, ein konstanter Wert gilt dort nach `staleS` als zu alt.

- Regendiagramme (2026-12-07): Mindest-Achsenmaximum 2 mm (Vorhersage je Stunde) und 5 mm (Regen je Tag), damit Nieselregen nicht wie Starkregen aussieht; Werte bei Bedarf anpassen.

## Feedback 0.2.48, Paket B Oberflaeche (2026-12-07): Entscheidungen und Offenes
- Energiefluss: grosse Verbraucher bleiben links (oberhalb und unterhalb der Batterie), kleine rechts; Batterie auf 9 Uhr.
- Tagesverlauf: Netz als eigener Streifen. Auf schmalen Bildschirmen wird er seitlich gescrollt statt verkleinert.
- Nur der Dashboard-Reiter heisst "Heizung"; URL und App-Navigation "Klima" bleiben.
- Offen: nicht in einem echten Browser angesehen.

## Feedback 0.2.48, Paket C Aufzeichnung (2026-12-07): Entscheidungen und Offenes
- Neue Stufen: 30 Tage alle Werte, danach 1 bzw. 6 Monate Stundenwerte (Stunden insgesamt 60 bzw. 210 Tage), Tage unbegrenzt. Keine Migration.
- Vorauswahl im Assistenten: Energie und Heizung "Normal" (7 Tage alle Werte), Wetter "Lang". Bestehende Aufzeichnungen und gespeicherte laengere Aufbewahrungen bleiben. Die automatische Aufzeichnung beim Speichern der Energiequellen und Kostenverbraucher bleibt "Lang".
- Ein Klick: der Dialog mit Platzschaetzung bleibt als Bestaetigung ("Alle aufzeichnen").
- Achtung bei Rueckschritt auf eine aeltere Version (auch Restore dorthin): sie kennt `tier1m`/`tier6m` nicht und raeumt solche Reihen wie "Normal" auf (Rohdaten 7, Stunden 90 Tage).
- Offen: Dialog nicht in einem echten Browser angesehen.
