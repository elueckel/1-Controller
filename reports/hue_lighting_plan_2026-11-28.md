# Plan: outdoor lighting controller, Philips Hue connector (CLIP v2) and Hue scenes

I read the code and wrote no files. I recommend building three parts, each approvable on its own:

- **(1) Lighting controller.** Page "Außenbeleuchtung". It works with HCU and Shelly lamps alone.
- **(2) Hue connector.** It works alone: Hue lamps and sensors become normal entities for /devices, rules, tiles and the /quick wizards.
- **(3) Hue scenes in the controller.** Needs both (1) and (2).

Paths below are relative to the project root `/Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/` (abbreviated ROOT). The section "Files touched" at the end lists every absolute path.

---

## A. Hue through the HCU: what the plugin can and cannot see

1. **Devices come from one place only.** The plugin's only device source is `getSystemState` plus push deltas (`ROOT/lib/connectors/homematic/HcuConnector.js`). The pure `extractEntities` (`ROOT/lib/connectors/homematic/mapping.js`) maps channels **by field, not by vendor**:
   - `dimLevel` plus `hue` or `colorTemperature` becomes `colour` (mapping.js:55-61). Only scalar attrs are kept, so the `hue:null` of an off lamp is dropped.
   - `dimLevel` alone becomes `dimmer`; `on` becomes `switch`.
   - A Hue lamp exposed by the HCU would therefore look exactly like an HmIP RGBW channel.
2. **Other plugins' devices are hidden by default.** Devices of other Connect-API plugins (`type:'PLUGIN_EXTERNAL'`) are skipped (`hm.ignorePluginDevices`, mapping.js:82, switch on `/hm`). On the owner's HCU that is 73 of 189 devices (`ROOT/INSTALL-CHECKLIST.md:12,26`). This is the mechanism behind the note in `ROOT/lib/rules/legacyImport.js:39`. A Hue integration running as an HCU plugin only appears after that switch is off.
3. **Commands have no transitions and no scenes.** `ROOT/lib/connectors/homematic/commands.js` sends only `setSwitchState`, `setDimLevel`, `setHueSaturationDimLevel` and `setColorTemperatureDimLevel` for lights. There is no ramp or transition time, no xy and no scene endpoint. The Arbiter colour model is hue/saturation plus Kelvin (`ROOT/lib/core/arbiter.js:182-193`).
4. **Scenes are not reachable through the HCU path.**
   - Only `META` groups (rooms) and `HEATING` groups are read (mapping.js:30-42, 109-116); every other group type is ignored.
   - No scene object is read and none can be commanded.
   - "Szenen" in this plugin are rules with a manual trigger (`ROOT/UNIFIED_MODULE_DESIGN.md:245`).
   - The owner's assumption holds for everything the plugin can see.
5. **Not answerable from the code:** whether the HCU firmware itself imports Hue lamps. The `HUE` device in `ROOT/test/fixtures/system-state.js:21` is invented, and the step-0 diagnostics recorded no Hue model types (UNIFIED_MODULE_DESIGN.md:257).
6. **Read-only check (only with the owner's go-ahead):**
   - Look for Hue-named colour lamps on `/devices`.
   - Optionally switch "Geräte anderer Plugins ausblenden" on `/hm` off for a moment, look again, then switch it back on. This is a plugin-local setting and not an HCU write.

**Conclusion:** build the Hue connector in parallel. If a Hue lamp also shows up through the HCU, it exists twice. Use the `hue` entity (transitions, scenes, faster echo) and leave the HCU one unused. The lighting page warns about duplicate names (see D).

---

## B. Part 1: lighting controller ("Außenbeleuchtung")

### B1. Generated rules vs a stateful controller

**(1) Rules from the quick wizard cannot do this cleanly:**
- Follow-up jobs are off-only. `ROOT/lib/rules/jobs.js:12` discards every other job shape, and `actions.js:84` schedules follow-ups only for `switch`. Quick plan E3 adds only "dim to 0". So there is no "return to baseline colour or level".
- There is no restore action (`ACTIONS`, actions.js:8-13).
- There are no yearly date ranges. `calendarEvent` compares absolute `YYYY-MM-DD` rows (`ROOT/lib/rules/engine.js:508-521`), so "25.10.-02.11. every year" needs new rows every year.
- Rules are edge-triggered. A missed edge (restart, lamp unavailable at that moment, a lease running out) is never repaired. The restart pass also skips colour actions on lamps that are off (actions.js:57-58), so a baseline colour does not come back after a restart.
- The behaviour would need 5 or more coordinated rules: dusk on, dawn off, boost, end of boost over N sensors, curfew, plus a branch per event. Each has its own cooldown and is detached by any edit, and the priority logic ends up spread over rule order.
- There are no transitions and no scene action.

**(2) A Climate-like controller:**
- A level-triggered, pure `decide()` runs on every evaluation and is self-healing after a restart, an unavailable lamp or a lease ending.
- One pure decision function that is easy to unit-test and to simulate.
- Reuses `lib/core/hysteresis.js`, `astro`, `Calendar`, Arbiter leases and the Climate patterns (`zview`/`dlog` view, `{key,p}` reason codes, debounced bus listener, `ready()`).

**Recommendation: (2).** The quick Treppenlicht wizard stays for "motion → on for x minutes"; `/quick` links to `/lighting`.

### B2. State machine (per area, each evaluation)

The controller computes four inputs, then decides.

**dark** (hysteresis state is persisted):
- **mode `sun`:** dark while `sunElevationDeg < sunBelowDeg` (default −3, range −18..10), taken from `calendar.context(now)`. If the location is the Berlin fallback, show the hint `location`.
- **mode `lux`:**
  - Goes dark when lux stays below `luxBelow` for `dwellMin` (defaults 20 lx, 5 min).
  - Goes bright when lux stays above `luxAbove` for `dwellMin` (default 80 lx), and only if `sunGuard` (default on) also sees the sun above `sunBelowDeg`. This stops the lamp's own light from ending the night.
  - An unavailable or non-numeric lux value falls back to the sun rule (hint `noLux`).
- `hysteresis.step` dwells only on the rising edge, so a small `darkStep()` with a dwell on both edges sits next to it.
- With no stored state (first start), the current values decide at once, so a restart never waits for a dwell.
- The state is written to settings `lighting.state[areaId].dark` on transitions only (pattern of `climate.signalState`).

**curfew** (`enabled` default true):
- Window `[from, to)` in local minutes, default `23:00`–`05:00`, computed with `astro.localMinutes` in the home time zone, so daylight-saving time is handled; it wraps midnight.
- Half-open on purpose: it ends at 05:00. The rules' time condition includes its end minute (engine.js:69-72); a test pins the difference.
- `baseline: 'keep'|'off'` (default keep) and `motion: 'off'|'on'` (default off).

**event**:
- Up to 12 entries `{id, name, from:'MM-DD', to:'MM-DD', look, enabled}`, recurring yearly, both ends inclusive, wrapping the year end when `from > to`.
- With `nightBelongsToEvening` (default true) the day key is the local date of (now − 12 h), so the event light runs through the last night until noon.
- The first enabled match in list order wins. `02-29` is valid and matches only in leap years.
- Presets are offered as buttons but not created automatically: Halloween 10-25..11-02, Weihnachten 12-01..01-06.

**motion** (kept in memory only):
- Sensors: 0-8 entities with capability `motion` or `presence`.
- Motion counts as active while any available sensor is true, and for `holdMin` (default 3, range 1-60) after the last evaluation that saw a sensor true. In other words: "3 minutes after the last motion", and retriggering simply extends it.
- A rising edge within `ignoreAfterOwnS` (default 5 s, range 0-30) of the controller's own command to a lamp of this area is ignored until that sensor reports false again (PIR false trigger when the light changes).
- An unavailable sensor counts as no motion.
- `onlyWhenDark` defaults to true.
- A restart ends a running boost; a sensor that is still true starts it again.

**Decision `decide(area, {dark, curfew, event, motion})`, first match wins:**
1. If boosts are allowed (`motion.enabled`, at least one sensor, `dark || !onlyWhenDark`, and not `curfew && curfew.motion === 'off'`) and motion is active: motion look, reason `motion {until}`.
2. Not dark: OFF, reason `day`.
3. Curfew with `baseline: 'off'`: OFF, reason `curfewOff`.
4. Event active: the event look, reason `event {name}`.
5. Otherwise the baseline look, reason `baseline` (with note `noMotion` while the curfew suppresses boosts).

A baseline of level 0 gives a pure motion light. The four curfew combinations cover "baseline stays, no boost" (the default), "everything off at night" and "classic night motion light".

**Manual override:**
- Uses the Arbiter leases. An unexplained value change counts as manual and holds for 120 min by default, or until the end of the day, per the existing arbiter setting.
- A lamp under a lease gets no command (checked with `arbiter.getLease` before sending, so the command log gets no "skipped" rows). Its status reads "manuell bis HH:MM" and its last-sent target is forgotten, so the controller re-asserts after the lease.
- Colour-only changes take no lease (`arbiter.js:294` compares the value only). They are not detected; because unchanged targets are never re-sent, they are only overwritten at the next transition. This is documented.
- "Fortsetzen" per area releases the leases of its lamps (admin action, like `Climate.resume`).
- "Hold until the next transition" is not built (decision L7).

### B3. Outputs and send rules

**Lamp kind**, from capability, attrs and an optional per-lamp `use` (`auto|colour|ct|level`):

| Kind | Target sent |
|---|---|
| switch | `value = level > 0` |
| dimmer | `value = level / 100` |
| colour lamp, colour supported and the look has a colour | `value`, `hue`, `saturationLevel` |
| colour lamp, white tone (ct-only, or look without colour) | `value` and `colorTemperature`, clamped into attrs `minimalColorTemperature`..`maximumColorTemperature` (the Arbiter rejects values outside) |
| any lamp at level 0 | `value: 0` only (off) |

In `auto` mode, colour support is detected as follows. Hue entities carry `attrs.colorSupported` (part 2). For HCU entities: a `hue` key in attrs means colour, otherwise colour-temperature bounds mean white tone, otherwise brightness only. The owner can force the kind per lamp.

**Send rules:**
- Never re-send an unchanged target. A per-lamp `lastSent` key holds the JSON of the target.
- First sight after a start: if the actual state already matches (on/level ±0.02, hue ±5°, saturation ±0.05, ±100 K where attrs exist), it is recorded as sent without a command. A restart therefore sends only what differs.
- **Dry run** (`area.live === false`, the default) shows "würde setzen …" and makes **zero** Arbiter calls.
- No command before `ready()`; the status shows `starting`.
- At least 2 s between commands to one lamp. Failures back off 1, 2, 4 … 15 min (Climate pattern). Commands within an area run sequentially, at most one in flight per lamp.
- The call is `arbiter.command({entityId, ...target, source:'lighting', actor:'lighting:<areaId>', reason:<English reason>, respectOverride:true})`.
- The capability is checked again at send time (switch, dimmer or colour only). A tampered settings row holding a lock id sends nothing.
- Radio duty cycle: commands happen only at look transitions (about 2 per motion episode per lamp); retriggers cause none.

### B4. Timing and lifecycle

- A 20 s `setTimeout` loop.
- `state.changed` for watched ids (lamps, motion sensors, lux) and `lease.changed` trigger an evaluation after a **150 ms** debounce, so motion reacts fast. Saving settings evaluates at once.
- `ready()` is called in index.js next to `climate.ready()`; `stop()` on SIGTERM.

### B5. Data model

No migration (`test/events-test.js:13` pins 15), no secrets (no key name matches `SECRET_KEY` in backup.js), no env vars.

**Settings `lighting`:** `{areas: Area[]}`, at most 8 areas.

**Area:**
```
{ id, name (1-80), live: false,
  lamps:   [{entityId, use}]          1-8 entities or groups of kind switch/dimmer/colour;
                                      at most 16 after expanding groups (expanded on every evaluation);
                                      each lamp in at most one area
  motionIds: []                       0-8, capability motion|presence
  dark:    {mode 'lux'|'sun', luxEntityId, luxBelow, luxAbove, dwellMin, sunBelowDeg, sunGuard}
  baseline: Look
  motion:  {enabled, holdMin, onlyWhenDark, ignoreAfterOwnS, look: Look}
  curfew:  {enabled, from, to, baseline, motion}
  events:  []
  nightBelongsToEvening }
```

**Look:** `{level 0-100, colour: null|{hue 0-360, sat 0-100}, ctK: null|1500-7000}`. Part 2 adds `transitionS` (0-60), part 3 adds `sceneEntityId`.

**Settings `lighting.state`:** `{[areaId]: {dark: {active, since}}}`.

**Validation `validateArea(body, {registry, groups, otherAreas})`** returns 400 with English errors for:
- unknown entity;
- a lock, motion sensor, button or scene used as a lamp;
- a lock group;
- a non-motion entity used as a motion sensor;
- a non-illumination entity used as the lux sensor;
- 0 or 9 lamps;
- `holdMin` 0 or 61;
- `25:00`, `13-01`, `02-30`;
- `luxAbove <= luxBelow`;
- more than 8 areas;
- a lamp already used in another area;
- `__proto__`, `constructor` or `prototype` keys;
- strings over 200 characters.

### B6. API (admin port only, nothing on the user port)

- `GET /lighting`: server-rendered page skeleton plus `/static/lighting.mjs`.
- `GET /api/v1/lighting`: areas, the live view per area (decision, reason text, per-lamp status text and target), hints, candidates (lamps without locks or scenes, motion sensors, lux sensors, and scenes in part 3), the decision log and the time zone.
- `POST /api/v1/lighting/areas`, `PUT` and `DELETE /api/v1/lighting/areas/:id`: reuse `crud()` from `ROOT/lib/web/coreApi.js` with an `areaApi()` adapter (like `climate.zoneApi()`).
  - **Save never touches `live`.** A new area is stored `live:false`; an update keeps the stored value even if the body says `live:true`.
  - Deleting an area or switching back to dry run reverts nothing (documented).
- `POST /api/v1/lighting/areas/:id/live {live: boolean}`: the only route that switches live. The UI asks for confirmation first.
- `POST /api/v1/lighting/areas/:id/resume`: releases the leases of the area's lamps and clears their last-sent targets.
- `POST /api/v1/lighting/preview {area, date?, at?, lux?, motion?}`:
  - validates the area and returns the decision, the per-lamp "würde setzen" texts and warnings;
  - returns a **timeline** for the date: 5-minute steps from local midnight to the next local midnight via `zonedMs`, correct on 23 h and 25 h days, in lux mode with the sun as stand-in (labelled), giving segments such as "16:45 Grundlicht · 23:00 Nachtruhe · 07:35 aus";
  - returns an outcome table for fixed situations (noon; one hour after sunset; same with motion; curfew plus motion; first event day 20:00; day after the event 20:00);
  - never saves anything and never commands (spy test).
- **Warnings** for: an area lamp that is the target of an enabled rule action (scan of `ruleStore.cachedList()`); duplicate lamp names across connectors (hm vs hue); manual changes on area lamps in the last 7 days (count of `command_log` rows with `status='manual'`); Hue-app automations touching an area lamp (part 2); a ct lamp when the look has only a colour; no motion sensor available.

### B7. Admin UI mockup (`/lighting`, NAV Automatisierung, right after `/quick`, or after `/rules` if quick is not built yet)

- Built with `shell({title:'Außenbeleuchtung', lede, active:'/lighting'})`, followed by `#msg`.
- **`section.card#l-areas` (help `lighting.how`):** one block per area:
  - name, a "Probelauf" or "Live" chip, and "Jetzt: Grundlicht (dunkel seit 16:52, 12 lx)";
  - per lamp: name, a type chip (Farbe, Weißtöne, Dimmer, Schalter) and a status line ("würde setzen 30 %, 2700 K", "gesetzt", "manuell bis 22:10", "nicht erreichbar");
  - warnings as `.hint`;
  - `.actions`: Bearbeiten, Live schalten / Probelauf, Fortsetzen, Löschen (`danger`);
  - empty state with "Bereich anlegen".
- **`#l-edit`**, using `.fsec` + `h3` sections and the `.fgrid`/`.field` layout:
  - **Name.**
  - **Lampen:** checkbox list with room and type chip; under the Erweitert fold, a "Farbe nutzen" select per lamp.
  - **Dunkelheit:** Art (Helligkeitssensor / Sonnenstand), sensor select, "an unter … lx", "aus über … lx", Wartezeit in minutes, "Sonne unter … °", and a checkbox "Hell erst, wenn auch die Sonne steht".
  - **Grundlicht:** the look editor: Helligkeit %, Lichtart (Weißton / Farbe / nur Helligkeit), Weißton in K, Farbe via native `<input type="color">` converted to hue and saturation in the module.
  - **Bewegung:** sensor checkboxes, Dauer in minutes, look editor, "nur bei Dunkelheit".
  - **Nachtruhe:** ab, bis, Grundlicht (bleibt an / aus), Bewegung (kein Bewegungslicht / Bewegungslicht).
  - **Ereignisse:** table with Name, von (TT.MM.), bis, Licht summary, row actions; buttons "Halloween hinzufügen", "Weihnachten hinzufügen", "Eigenes Ereignis".
  - **Erweitert fold:** Nacht gehört zum Vortag; Bewegung nach eigenem Schalten ignorieren (s).
  - **Vorschau:** date input, timeline strip and outcome table.
  - `.actions`: Vorschau (primary), Speichern (Probelauf).
- **`#l-log`:** "Entscheidungen" with time, area, look and reason, kept in memory (50 entries).
- No inline script. All logic lives in `ROOT/lib/web/admin-static/lighting.mjs` using `createElement`/`textContent` and `api`/`say`/`field`/`emptyState` from `ui.mjs`.

### B8. i18n (German and English)

- `nav.automation.lighting`, `source.lighting` (Außenlicht / Outdoor lighting).
- `lighting.*`: title, lede, card headings, field labels and hints, reason codes `lighting.why.{day,baseline,event,motion,curfewOff,noMotion,noLux}`, status codes `lighting.st.{wouldSet,set,manual,unavailable,failed,starting,wait,wrongType}`, warnings `lighting.warn.*`, presets and buttons.
- A small renderer for `{key,p}` codes in model.js, following the style of `ROOT/lib/climate/text.js`.
- Help entries in `help-index.mjs` with `help.<id>.title/short/long`: `page.automation.lighting`, `lighting.how`, `lighting.dark`, `lighting.motion`, `lighting.curfew`, `lighting.events`.
- API and validator errors stay English.

### B9. Tests (fakes only, `node:assert`, last line `console.log('<name>: ok')`, added to the `package.json` chain)

**`ROOT/test/lighting-test.js` (model and controller, injected `now`, in-memory DB, real `Arbiter` with a counting send stub):**
- Decision table and priority order across all four curfew combinations.
- Curfew boundaries 22:59 / 23:00 / 04:59 / 05:00 (half-open).
- Events: 10-24 23:59 / 10-25 00:00 / 11-02 23:59 / 11-03 11:59 (still on, night belongs to the evening) / 11-03 12:00.
- Year-end wrap: 12-31, 01-01, 01-06, 01-07; 02-29 in 2027 and 2028.
- Daylight-saving time, Europe/Berlin: curfew starts at 21:00Z on 2026-10-24 and at 22:00Z on 2026-10-25; the 2026-03-29 timeline has 23 h; 2026-10-25 has 25 h.
- Hold and retrigger: 10 motion edges inside the hold give exactly one boost command and one return command per lamp; the boost ends `holdMin` after the last true reading.
- A motion edge within 5 s of the controller's own command is ignored.
- Lux flapping inside the band causes no transition; dwell applies on both edges; the sun guard holds darkness while the lamp lights the sensor.
- Lux unavailable falls back to the sun.
- Mixed lamp types get the right Arbiter arguments, and colour temperature is clamped.
- **Dry run sends 0 commands** (send stub count 0) while the status says "würde setzen".
- A lease means no command and no "skipped" row; after the lease the target is re-asserted.
- Unavailable lamp: no command; it is set once when it returns.
- Restart: a new instance on the same DB keeps the dark state and sends nothing to lamps that already match.
- A tampered row holding a lock id sends nothing.
- Every commanded entity id is one of the area's lamps.
- The 2 s gap and the failure backoff.

**`ROOT/test/lighting-routes-test.js`:**
- Page renders in DE and EN, references `/static/lighting.mjs`, has no inline script, and every card has `data-help`.
- Candidates contain no lock and no scene in the lamp list.
- POST with `live:true` is stored `live:false`; PUT keeps `live`; `/live` needs a boolean.
- Preview saves nothing and sends nothing.
- Every deny case from B5 returns 400; an unknown id returns 404.
- Source guards: `routes.js` contains no `live: true` assignment outside the `/live` handler; `lighting.mjs` has no `innerHTML`.
- With the password on and no session: 401 for the API, and `GET /lighting` shows the login.
- The user port does not serve `/lighting` or `/api/v1/lighting`.

**Additions to existing tests (append only):**
- `ROOT/test/arbiter-test.js`: source `lighting` accepted with priority 50.
- `ROOT/test/i18n-pages-test.js`: `'/lighting'` in `MIGRATED_PAGES`, `'lighting.mjs'` in `MIGRATED_MODULES`, and the routes mounted in its server.
- `ROOT/test/wiring-test.js`: add `['lib/lighting', /^routes\.js$/]` to its directory list (additive).
- `help-test`, `admin-shell-test`, `chain-test` and the fake-hcu NAV sweep must pass without edits.

### B10. Docs for part 1

- `docs/automation.md`: controller section with priorities, timing, dry run, leases, restart, and how it relates to rules and /quick.
- `docs/architecture.md`: NAV line for the automation group; controller in the "Features" row; source `lighting` in the Arbiter sources.
- `docs/flows.md`: journey "Außenbeleuchtung live schalten" with authorisation per step and deny cases.
- `docs/permissions.md`: admin-only routes; user port none.
- `docs/variables.md`: settings `lighting` and `lighting.state` (no secrets).
- `docs/cron.md`: 20 s tick plus 150 ms debounce.
- `docs/tests.md`.
- `docs/OWNER-NOTES.md`: decisions L1-L12.
- `README.md`: pages table and settings keys.
- `INSTALL-CHECKLIST.md`: keep areas in dry run for a few nights before going live.

### B11. Batches for part 1

- **L1.** `ROOT/lib/lighting/model.js` (pure: validation, `darkStep`, `curfewActive`, `eventFor`, `decide`, lamp target, timeline, text renderer) plus the model part of `lighting-test.js`.
- **L2.** `ROOT/lib/lighting/controller.js` (class `Lighting`), the Arbiter source `lighting` (`SOURCES` plus `DEFAULT_PRIORITY` 50 in arbiter.js:8-9, the label list in `ROOT/lib/web/admin.js:109`, `source.lighting` in i18n), index.js wiring (construct, steps entry after climate, `ready()`, SIGTERM, `getStatus().lighting` counts only), and the controller tests.
- **L3.** `ROOT/lib/lighting/routes.js`, `lighting.mjs`, NAV, i18n, help index, the i18n-pages and wiring additions, and `lighting-routes-test.js`. If `/quick` exists, add a link card there.
- **L4.** Docs.

---

## C. Part 2: Hue connector (`lib/connectors/hue`, connector id `hue`)

### C1. Files (same shape as homematic and shelly)

| File | Content |
|---|---|
| `ROOT/lib/connectors/hue/HueClient.js` | `node:https` and `node:tls` only: pinned TLS, request queue, SSE reader, probe, pair |
| `ROOT/lib/connectors/hue/mapping.js` | Pure: resources to items, colour maths (hue/saturation to and from xy, Kelvin to and from mirek), PUT bodies, button event map, automation targets |
| `ROOT/lib/connectors/hue/HueConnector.js` | `{id:'hue', start, stop, status, settings, saveSettings, probe, pair, unpair, test, resync, send, automationsTouching}` |
| `ROOT/lib/connectors/hue/routes.js` | `createHueRoutes({hue})` |
| `ROOT/lib/web/admin-static/hue.mjs` | Page logic |
| `ROOT/test/fixtures/fake-hue.js` | Fake bridge; under `fixtures/` so chain-test treats it as a helper |

**No new npm dependency.** Node's global `fetch` cannot pin a certificate without the `undici` package, so `node:https` is the right rung.

### C2. Settings and secret

- **Row `hue`:** `{enabled:false, host:'', bridgeId:'', certPem:'', certSha256:'', apiKey:'', pairedAt:null, readSensors:true}`.
- `apiKey` matches the redaction regex in `ROOT/lib/core/backup.js:26`: `/(pass(word|key)?|secret|token|api[_-]?key|pins?)$/i`.
- `certPem` is public (the bridge's leaf certificate) and is not redacted.
- **API output** is masked: `hasKey` only. The key is never in a response, a page, a log line, an `events` row or an error text. It travels only in the `hue-application-key` header, never in a URL.
- It cannot be set through `PUT /settings` (400 `the key is set by pairing only`).
- **Host:** a private IPv4 or a `*.local` name, with optional `:port` for tests. A public IP, userinfo or a path gives 400, which keeps the SSRF surface on the LAN.
- **Host change:** keeps the key only if a fresh probe shows the same bridge ID and certificate (a new DHCP address). Otherwise certificate, bridge ID and key are cleared, following the Shelly rule "never send a stored secret to another host".
- **Enabling** needs a pinned certificate and a key (400 `pair first`).
- **Unpair:** deletes the local key, sets enabled to false and publishes `[]` with `{full:true}`, so the entities go missing. The app entry stays on the bridge; the owner removes it in the Hue app (documented).

### C3. TLS: proper verification, never `rejectUnauthorized:false` for data

- **Probe** (admin "Prüfen", nothing stored):
  - `tls.connect({host, port:443, rejectUnauthorized:false})` reads the peer certificate (DER to PEM, `fingerprint256`, subject CN, issuer, validity, self-signed flag) and closes the socket. Not one byte of application data is written; this is the one TOFU step, and it is commented as such.
  - It then runs unauthenticated `GET /api/0/config` over a connection pinned to that certificate and checks that `bridgeid` equals the CN, case-insensitive.
  - The response shows bridge name, ID, model, software version, fingerprint, issuer and validity.
  - The server keeps this probe result in memory for 10 minutes. The confirm call `PUT /api/v1/hue/settings {host, certSha256}` must match it, so the browser can never inject a certificate.
- **Every later request:** `https.request` with `rejectUnauthorized:true`, `ca:[certPem]`, `allowPartialTrustChain:true`, and a custom `checkServerIdentity`. That check requires `cert.fingerprint256 === certSha256` and `CN === bridgeId` (bridge certificates carry no IP SAN, so the default check cannot be used).
  - `allowPartialTrustChain` lets a CA-signed leaf act as the trust anchor. Per the Node changelog it exists since Node 22.9; the image ships 22.15. The fake-bridge test with a CA-signed leaf proves it.
  - Fallback, only if the test fails: verify the fingerprint on a pre-connected `tls` socket before any write, passed via `createConnection`. That needs a separate decision.
- **Optional:** a bundled Signify root CA (`ROOT/lib/connectors/hue/signify-root-ca.pem`), only if the owner supplies the PEM from the Hue developer page. Never type it from memory. If present, the probe also reports "signed by Signify: yes/no". The default is no file.
- **Mismatch** (factory reset, bridge swap, attacker): fail closed. Status code `hue.cert`, a one-time warn row `hue.certChanged`, all entities unavailable, no request carries the key. The admin re-probes and confirms.

### C4. Pairing (a write to the bridge: user-initiated only)

- `POST /api/v1/hue/pair {confirm:true}`.
- Without `confirm:true`: 400 and no bridge call.
- Needs a pinned certificate for the current host.
- At most one attempt per 3 s (429).
- Exactly one `POST /api {"devicetype":"advanced_controller#hcu"}` per click. There is no polling loop and no `generateclientkey`.
- Bridge error 101 gives 409 `{code:'hue.linkButton'}` ("Taste an der Bridge drücken, dann innerhalb von 30 s erneut klicken").
- Success stores `apiKey` and `pairedAt` but does not enable the connector. Enabling is a separate "Einschalten" save.
- The UI shows `confirm()` before pairing.

### C5. Reading: resources, mapping, event stream

**Full sync:** `GET /clip/v2/resource` (all resources in one call) at start, after every stream (re)connect and every 15 minutes. Timeout 15 s, 4 MB cap, cached by id.

**Mapping** (pure `extractHue(byId, {readSensors})`, `deviceId` = resource id, `channelIndex` 0):
- **light:**
  - `color` present: `colour`. Otherwise `dimming` present: `dimmer`. Otherwise: `switch`. The field is `'light'`.
  - `value = on.on ? dimming.brightness/100 : 0`; a switch has value `on.on`.
  - attrs: `{on, colorSupported, xy, colorMode ('ct'|'xy'), colorTemperature (K when mirek_valid), minimalColorTemperature = round(1e6/mirek_maximum), maximumColorTemperature = round(1e6/mirek_minimum), hue, saturationLevel (derived from xy, ±2°), gamut}`.
  - A white-ambience lamp is `colour` with `colorSupported:false` (same capability as the HCU mapping, mapping.js:57).
- **Name and room:** `metadata.name`, falling back to the device name. The room is the `room` whose `children` contain `light.owner.rid`; otherwise 'No room'.
- **Availability:** the owner device's `zigbee_connectivity.status === 'connected'`. Bridge unreachable, auth failure or certificate mismatch republish the cache with `available:false` (Shelly pattern). The registry then gives `prev.available === false`, so no false leases after a reconnect.
- **Sensors** (when `readSensors`, read-only):
  - `motion.motion` → capability `motion`, field `motion`;
  - `light_level` → `illumination`, unit `lx`, `lux = 10^((light_level-1)/10000)` rounded;
  - `temperature` → `temperature`, °C;
  - `button` → capability `button`, field `keypress`, `attrs.longPress:true`.
- **Locks:** none can ever come out of Hue mapping; a test feeds odd archetypes.
- **Not in v1:** `grouped_light`, rooms and zones as entities. Use the plugin's own groups; at most 8 lamps fit the rate limit.

**Event stream** `GET /eventstream/clip/v2` (`Accept: text/event-stream`, one long-lived request on its own agent):
- Parser: split on blank lines, join `data:` lines, ignore `:` comments, 256 KB per event (larger drops the connection), `JSON.parse` in `try` and count `badEvents`.
- For each container `{type:'update'|'add'|'delete'|'error', data:[...]}`: deep-merge each patch into the cache by id. Unknown ids are ignored until the next sync; an `add` triggers one sync; `delete` removes the entry.
- **Publish** `publish(items, {full:true})` at most once per 300 ms, so on, dimming and colour from one PUT land in one registry state change. Otherwise an intermediate "on with the old brightness" could look manual to the Arbiter's echo matcher.
- **Buttons:** a new `button_report` calls `onButton({deviceId, eventType})`. index.js emits `bus 'device.event'` with `entityId = registry.idFor('hue', rid, 0, 'keypress')`. The map is `short_release→KEY_PRESS_SHORT`, `long_press→KEY_PRESS_LONG_START`, `repeat→KEY_PRESS_LONG`, `long_release→KEY_PRESS_LONG_STOP`. Existing keypress rules then work with Hue buttons unchanged.
- **Reconnect** with backoff 1, 2, 4 … 60 s, followed by a full sync. Only an HTTP sync failure marks entities unavailable; while the stream is down, commands still work.

### C6. Writes (through the Arbiter only)

- **Router:** `createRouter([hm, shelly, hue, ...])` in index.js. The connector is constructed next to shelly, before the Arbiter.
- **`send(entity, target)`** builds `PUT /clip/v2/resource/light/<rid>`:
  - value 0: `{on:{on:false}}`;
  - otherwise `{on:{on:true}, dimming:{brightness:max(1, value*100)}}`;
  - plus `color.xy` from `hue`/`saturationLevel` (saturation defaults to 1), or `color_temperature.mirek = round(1e6/K)` clamped to the schema;
  - plus `dynamics.duration = transitionMs` when given.
- **Rejections:** a colour argument on a lamp without `color` throws `lamp has no colour`; colour temperature on a lamp without it throws too. Both become command status `failed`.
- **Arbiter addition:** optional `transitionMs`, an integer 0..60000, only for switch, dimmer and colour. It is added to the target and widens the echo window by itself.
  - HCU `buildRequest` and Shelly ignore extra target keys, because they destructure fixed fields.
  - The admin route `POST /api/v1/commands` (admin.js:377-380) does not forward it; no change needed.
  - Part 1 looks gain `transitionS`, sent as `transitionMs`.
- **Rate limits:** one serial queue per bridge. At least 100 ms between light PUTs (10/s), at least 1000 ms for scene and group-type PUTs (1/s). The gaps are injectable for tests.
  - 429: wait 1 s, at most 2 retries, then fail. 503: one retry.
  - Timeouts: 5 s for commands, 64 KB response cap.
- **Errors:** an `errors[]` entry in a 200 or 207 response throws its description, trimmed to 200 characters and never containing a header. 401/403 set status `hue.auth` and make entities unavailable. 404 fails with `unknown Hue resource`.
- **Echo fallback:** when the event stream is down, a successful PUT is followed by one `GET /clip/v2/resource/light/<rid>` and a publish. Otherwise the echo would arrive with the next sync, after the window, and look manual.
- `send` is the only write besides `pair`. Probe, test, sync and stream are GET only, and the fake bridge asserts that.

### C7. How scenes are exposed (decision for part 3)

Scenes become **registry entities with capability `scene`** rather than an attribute or a special action. That gives presence and missing tracking, availability, an audit trail in `command_log`, Arbiter validation and a name in admin pickers.

- They are not tiles with an action. `ACTIONS_BY_CAP` in `lib/panels/store.js:127` allows only `none` for unknown capabilities, so they are read-only.
- They are not rule actions and have no `/devices` button in v1.
- The user port never sees entity ids, which is unchanged.
- Hue has no locks, so the lock rules are untouched.

Details in section E.

### C8. Two controllers fighting (detection)

- Read `behavior_instance` resources (Hue-app automations, schedules, possibly motion-sensor setups).
- `automationsTouching(entityId)` deep-walks each **enabled** instance (`configuration` and `dependees`) for the light's rid, its room or zone and grouped_light ids, and returns the automation names.
- The lighting preview and `/hue` show "Hue-App-Automation „Sonnenuntergang“ schaltet diese Lampe auch".

### C9. Routes and page (admin port only, `ROOT/lib/connectors/hue/routes.js`, NAV Geräte after `/shelly`: `['/hue','nav.devices.hue']`)

**Routes:**
- `GET /hue`;
- `GET /api/v1/hue` (masked settings, status, counts);
- `POST /api/v1/hue/probe {host}`;
- `PUT /api/v1/hue/settings`;
- `POST /api/v1/hue/pair`;
- `POST /api/v1/hue/unpair` (confirm in the UI);
- `POST /api/v1/hue/test` (read-only `GET /clip/v2/resource/bridge`, checks `bridge_id`);
- `POST /api/v1/hue/resync`;
- `GET /api/v1/hue/resources` (from the cache, no bridge call: lights, scenes, sensors, automations).

**Status:** `{enabled, configured, paired, connected, stream, lastSyncAt, lastEventAt, counts, error:{code}}` with codes `hue.cert`, `hue.auth`, `hue.unreachable`, `hue.rate`, `hue.invalid`. Shown on the page and as a health chip in `ROOT/lib/web/adminHealth.js` when enabled and failing. Log codes: `hue.connected`, `hue.lost`, `hue.certChanged`, `hue.paired`.

**Page cards:**
- Status.
- Bridge: host, Prüfen, the probe result, "Zertifikat bestätigen".
- Koppeln: steps and a button with confirm.
- Verbindung: "Einschalten" (`field-inline`) and Speichern.
- Lampen / Szenen / Sensoren: tables.
- Hue-App-Automationen: read-only, with a hint.
- Trennen (`danger`).

Layout uses `.fgrid`/`.field`, no inline script (`hue.mjs`), `textContent` only.

### C10. Fake bridge (`ROOT/test/fixtures/fake-hue.js`)

- An HTTPS server on 127.0.0.1 port 0.
- Certificates are generated with `openssl` into `os.tmpdir()` (already a test dependency, as in fake-hcu-test.js:29): a CA plus a leaf with `CN=<bridge id>`, and optionally a self-signed variant.
- Endpoints: `GET /api/0/config`; `POST /api` (a toggleable link-button state); `GET /clip/v2/resource[/type[/id]]` with CLIP v2 shapes (light colour, light ct-only, dimmable, plug, device, room, zigbee_connectivity, motion, light_level, temperature, button, scene, behavior_instance, bridge); `PUT light/<id>` and `scene/<id>`; `GET /eventstream/clip/v2` (SSE with `: hi`, `push(container)` and `drop()` helpers).
- It records method, path, body, the key header and timestamps.
- It returns 403 for a wrong key and can inject 429, malformed JSON and an oversized event.
- `rotateCert()` simulates a certificate change.

### C11. Tests

**`ROOT/test/hue-test.js` (mapping, client, connector; injected sleep, gaps and backoff):**
- Mapping: capabilities (colour, ct-only colour with `colorSupported:false`, dimmer, switch), Kelvin bounds from mirek, room and name, availability from `zigbee_connectivity`, lux formula, hue/saturation ↔ xy round trip within ±2°, never a lock.
- Pinning: the CA-signed leaf pinned alone works; the self-signed leaf works; **mismatch** (`rotateCert`) gives `hue.cert`, unavailable entities, and the fake saw zero requests with the key header after the rotation.
- Probe and test send only GET and never the key header.
- Start and sync make zero PUT, POST or DELETE calls.
- SSE patch merge plus the 300 ms coalescing (on, then dimming, gives one state change); malformed SSE data is ignored and counted; an oversized event drops and reconnects; `drop()` leads to a reconnect and a full sync, and a change made during the outage gets published.
- An unknown rid in an update is ignored.
- Button events become `device.event`.
- Commands through a real `Arbiter`: correct PUT bodies (off, brightness, xy, mirek, duration); a colour argument on a ct-only lamp fails; a 404 id fails; **20 commands keep ≥100 ms spacing**, scenes ≥1000 ms; 429 retries twice, then fails; with the stream down, a PUT is followed by a GET and the echo is matched with no lease.
- **Commands only via the Arbiter:** the fake sees a PUT only during `arbiter.command` calls.
- **No key leak:** byte search for the fake key (`FAKE-HUE-KEY-0000`) in captured log lines, the `events` table and `command_log`.

**`ROOT/test/hue-routes-test.js`:**
- Page renders in DE and EN; no inline script; `data-help` on every card.
- GET responses never contain the key (`hasKey` only).
- `PUT /settings` with `apiKey` gives 400; a public or invalid host gives 400; a `certSha256` not matching the last probe gives 409.
- Pair without `confirm` gives 400 and zero POSTs; error 101 gives 409 `hue.linkButton`; a second attempt within 3 s gives 429; success stores the key and leaves enabled false; enabling without a key gives 400.
- Unpair clears the key and marks entities missing.
- A host change to a different bridge clears the key.
- With the password on and no session: 401. The user port does not serve `/hue`.

**Additions to existing tests (append only):**
- `ROOT/test/backup-test.js`: `settings.hue.apiKey` is redacted in a normal backup and kept in a full one.
- `ROOT/test/arbiter-test.js`: `transitionMs` validation and window.
- `i18n-pages-test`: `/hue` and `hue.mjs`.
- fake-hcu NAV sweep: `/hue` renders with defaults.

### C12. Docs for part 2

- `docs/flows.md` section 11, new row: Hue Bridge, LAN only, https to the admin-entered private address. Off by default; active with `hue.enabled`, a confirmed pin and a key. Triggers: probe, pair, start, every 15 min, stream, per command. Data: the key in the `hue-application-key` header (never in URLs or logs), lamp commands, scene recall. No cloud, no `discovery.meethue.com`, no mDNS.
- `docs/flows.md`: new journey "Hue-Bridge verbinden" (probe, confirm, pair, enable) with authorisation per step and deny cases.
- `docs/architecture.md`: Connectors row, boundary 5 (pinned TLS plus key), "Only hm, shelly and hue have a send", known risks (TOFU, plain-text key, SSE coalescing), NAV devices line.
- `docs/permissions.md`: admin-only routes.
- `docs/variables.md`: row for `hue` (`apiKey` secret, masked `hasKey`, redacted by the key-name rule).
- `docs/cron.md`: sync every 15 min, stream backoff.
- `docs/tests.md`, `docs/OWNER-NOTES.md`.
- `README.md`: connector table, pages, settings.
- `INSTALL-CHECKLIST.md`: Hue step, read-only verification first.

### C13. Batches for part 2

- **H1.** `mapping.js`, the fake bridge, `HueClient` read path (probe, pinned GET, SSE), `HueConnector` read-only (no `send` yet), and tests. Wire index.js with enabled false and no router entry yet.
- **H2.** `routes.js`, `hue.mjs`, NAV, i18n and help, pairing, settings, the backup assertion, the health chip, and `hue-routes-test`.
- **H3.** Writes: `send`, queue, retries, Arbiter `transitionMs`, router wiring, and the look `transitionS` in part 1 if it exists.
- **H4.** Sensors, buttons and `behavior_instance` conflict info. Can be merged into H1 if small.
- **H5.** Docs.

### C14. What only a real bridge can verify (read-only, owner's go-ahead, never a write without explicit permission)

- The certificate's CN and issuer, and that pinning with `allowPartialTrustChain` accepts the real chain.
- `/api/0/config` fields.
- Size and timing of the full resource GET.
- SSE event shapes, whether one PUT arrives as one event or several, keep-alive behaviour, reconnect after a bridge reboot.
- `behavior_instance` shapes (whether Hue-app motion-sensor setups appear there).
- The scene `status.active` field on the installed firmware.
- Hue motion-sensor report timing and the light-level formula.
- The button event sequence.
- 429 behaviour.
- Pairing itself, our own command echo timing and transitions are **writes**. They need a separate explicit go-ahead, preferably with one test lamp, and the owner presses the link button.

---

## E. Part 3: Hue scenes in the controller

**Mapping and connector:**
- Scene → capability `scene`, field `scene`, name "<scene> (<room/zone>)".
- Value `active|inactive`, normalised from `status.active`.
- attrs: `{groupName, lightCount}`; internally the connector keeps the member light rids.
- `send` for a scene: `PUT /clip/v2/resource/scene/<id> {recall:{action:'active', duration?}}`, rate-limited like a group (1/s).
- `sceneMemberIds(entity)` maps member rids to registry ids.

**Arbiter (`ROOT/lib/core/arbiter.js`):**
- `CONTROLLABLE += 'scene'`; value must be `'active'`; `NO_MANUAL += 'scene'`, so a scene never takes a lease.
- New constructor option `expandEcho(entity) -> entityIds`, default `[]`; index.js wires it to `hue.sceneMemberIds`.
- Before sending a scene, if any member lamp has a blocking lease, the result is `skipped: manual override on <name>`. This is safety in the Arbiter, not in the caller.
- Before sending, it registers an `{any:true}` pending for each member for the echo window plus the transition time.
- In `_onState`, after `_expire`: `if (live.some((x) => x.any)) return;`. The scene's member lamps changing state are then explained and create no false leases; once the window passes, changes count as manual again.

**Controller:**
- A look gains `sceneEntityId` (it must be a `scene` entity of connector `hue`).
- Area lamps that are scene members get one scene command (their last-sent key is `scene:<id>`). Other area lamps get the look's per-lamp values.
- On restart, a scene entity whose value is `active` counts as matching.
- If the scene is missing or unavailable: use the look's per-lamp values plus the hint `sceneMissing`.
- If the Arbiter skips the recall because of a member lease: per-lamp fallback for free lamps.
- A motion boost during a scene event sends per-lamp commands; the return re-recalls the scene.
- The preview warns when the scene also switches lamps outside the area (it belongs to a room or zone).
- UI: a "Hue-Szene" select in the event look editor.
- i18n: `cap.scene` (Hue-Szene / Hue scene).

**Tests (append):**
- Arbiter: scene value validation; scene state changes never create a lease; member changes inside the window are explained and outside it are manual; recall refused when a member has a lease (deny case).
- Connector: recall body and 1/s spacing.
- Controller: an event with a scene gives exactly one scene command plus per-lamp commands for non-members; a missing scene uses the fallback; boost during the event, then re-recall.

**Batches:** S1 (mapping, connector recall, Arbiter), S2 (controller looks, UI, preview warnings), S3 (docs).

---

## D. Fit with the quick-automations plan, and risks

**How it fits:**
- **No new wizard kind on `/quick`.** The controller is not a rule generator. `/quick` gets a link card "Außenbeleuchtung: Grundlicht bei Dunkelheit, Bewegungslicht, Nachtruhe, Festbeleuchtung → Zur Außenbeleuchtung (n Bereiche, x live)". The Treppenlicht form gets a hint pointing to it.
- **Shared parts:**
  - The `dark` block uses the same field names as quick (`mode`, `luxEntityId`, `luxBelow`, `sunBelowDeg`); the controller adds `luxAbove`, `dwellMin` and `sunGuard`.
  - One validator `checkDark()`: whichever module lands first owns it (`lib/rules/quick.js` or `lib/lighting/model.js`), and the other imports it.
  - `lib/core/hysteresis.js` is reused.
  - A lux-threshold rule wizard would use the existing event-trigger `hysteresis`/`dwellS` (schema.js:110).
  - Quick Treppenlicht can accept `colour` lamps (Hue) at no cost, because `dim` already targets `colour` (`ACTION_CAPS`, schema.js:18).
- **Order:** quick batches first (already approved; the NAV placement after `/quick` depends on it), then part 2 and part 1 sequentially. Both touch `index.js`, the Arbiter and the i18n catalogues, so they should not run in parallel.

**Risks** (each documented in `docs/OWNER-NOTES.md` and verified on real hardware only with go-ahead):
1. Hue rate limits: 8 lamps at 100 ms spacing switch visibly one after another, in about 0.8 s. A scene recall is atomic, which is one reason for part 3.
2. PIR false triggers when the light changes: the 5 s ignore window and sensor placement guidance. Hue motion sensors mounted next to the lamps are the worst case.
3. The lux sensor sees its own lamps: hysteresis, dwell on both edges, sun guard, and a preview warning when `luxAbove` is too close to `luxBelow`.
4. Event periods across the year end and on 02-29: pinned by tests.
5. A scene deleted on the bridge: entity missing, fallback look plus hint. A renamed scene updates on the next sync.
6. Two controllers on one lamp:
   - Hue-app automations and motion setups are detected via `behavior_instance` (whether motion setups appear there is unverified).
   - Plugin rules on the same lamp: warning.
   - The same lamp via the HCU and via Hue: duplicate-name warning.
   - An external-change count from `command_log` over 7 days.
   - Recommendation to the owner: switch off the Hue-app automation for controlled lamps.
7. SSE batching unverified. The 300 ms coalescing mitigates possible false manual leases. Do not tune echo timing without capture data (CLAUDE.md).
8. A certificate change after a factory reset or new hardware fails closed until re-confirmed.
9. The Hue key is stored in plain text in SQLite, like the other secrets.
10. HCU lamps get no transitions; the HmIP duty cycle is fine because commands happen only at transitions.
11. Daylight-saving nights: minute arithmetic, pinned by tests.
12. A restart ends a running boost.
13. Colour-only manual changes are not detected.
14. Hue Bridge Pro and newer firmware differences are unverified.
15. A full sync of about 1 MB costs a few ms of synchronous `JSON.parse` every 15 minutes, which is acceptable.

---

## Owner decisions (safe defaults in brackets)

**Part 1: lighting controller**

| ID | Decision | Default |
|---|---|---|
| L1 | Approach | Controller, not generated rules |
| L2 | Live mode | Dry run per area; "Live schalten" is explicit, with confirm |
| L3 | Curfew | 23:00–05:00, baseline stays, no motion boost; options: baseline off, motion on |
| L4 | Darkness | Lux mode if a sensor is picked: on below 20 lx, off above 80 lx, 5 min dwell, sun guard −3°; otherwise sun mode at −3° |
| L5 | Motion | Hold 3 min after the last motion, only in the dark, ignore motion for 5 s after own switching |
| L6 | Events | Yearly, inclusive, wrap the year end, night belongs to the evening until 12:00, first match wins; presets offered, not created |
| L7 | Manual override | Arbiter lease (default 120 min) plus "Fortsetzen"; colour-only changes not detected; "until next transition" not built |
| L8 | Command source | `lighting`, priority 50 (same as rules) |
| L9 | Mixed lamp types | One look: colour for colour lamps, white tone for white-ambience lamps, brightness for dimmers, on/off for switches; per-lamp override |
| L10 | Limits | 8 areas; 8 lamps (16 after expanding groups); 8 motion sensors; 12 events; a lamp in one area only |
| L11 | Placement | Own page `/lighting`, admin only, no phone tiles, no published entity |
| L12 | Revert | Deleting an area or switching to dry run reverts nothing |

**Part 2: Hue connector**

| ID | Decision | Default |
|---|---|---|
| H1 | Build | Yes, opt-in, off by default, LAN only; no cloud discovery, no mDNS |
| H2 | TLS | Trust-on-first-use pin with explicit confirm, verified on every request; Signify root CA bundled only if the owner supplies it |
| H3 | Pairing | One explicit POST per click, with confirm |
| H4 | Key | `hue.apiKey`, redacted in backups, masked as `hasKey`, never logged; unpair deletes the local key only |
| H5 | Hue sensors and buttons | On, read-only |
| H6 | Rooms and zones as entities | Not in v1 |
| H7 | npm dependencies | None new |
| H8 | Hue lamps in the alerts centre | Not in v1; status chip only |
| H9 | Number of bridges | One |

**Part 3: Hue scenes**

| ID | Decision | Default |
|---|---|---|
| S1 | Exposure | Read-only `scene` entities, commandable via the Arbiter only; no tiles, rule actions or `/devices` button in v1 |
| S2 | Manual leases | The Arbiter refuses a recall while a member lamp is under a manual lease |
| S3 | Missing scene | Fallback look plus hint |
| S4 | Recall mode | Static recall only, no dynamic palette |

**Deferred** (add when asked): `grouped_light`, mDNS, dynamic palette, scene tiles and rule actions, Hue in the alerts centre, a published lighting state entity, a curfew override per event, several bridges.

---

## Graph impact (no `graphify-out/` in the repo; every edge below was confirmed by reading)

- **`Arbiter.command` callers:** `ROOT/lib/rules/actions.js:79`, `ROOT/lib/climate/climate.js:693`, `ROOT/lib/web/admin.js:377`, `ROOT/lib/web/userApi.js:54` and `:115`. All changes are additive: optional `transitionMs`, a new source, a new capability. The admin route forwards explicit fields only.
- **`SOURCES` duplicates:** `ROOT/lib/web/admin.js:109` (labels) and the `source.*` keys in the i18n catalogues.
- **`CONTROLLABLE` consumers:**
  - `ROOT/lib/web/admin.js:259` sets the `controllable` flag; `control()` returns `''` for `scene` (admin.js:42-57).
  - `ROOT/lib/web/integrationGuide.js:12` builds its prompt from the live constants; `test/integration-guide-test.js:25-27` asserts every entry, which passes automatically.
- **Router:** `index.js:209` (`createRouter`). Hue must be constructed before the Arbiter (Shelly at index.js:175 is the pattern).
- **Registry:** sync per connector (index.js); `device.event` consumers are `ROOT/lib/rules/runtime.js:107-111` and the Arbiter capture hook (arbiter.js:45).
- **Panels:** unknown capabilities are read-only tiles (`ROOT/lib/panels/store.js:127`, `ROOT/lib/panels/model.js:170-178`).
- **Alerts:** device alerts cover only `hm` and `shelly` (`ROOT/lib/core/alerts.js:60`), so Hue is excluded by design in v1.
- **Backup:** redaction by key name (`ROOT/lib/core/backup.js:26,90-97`).
- **Tests that constrain the plan:**
  - `test/events-test.js:13` (no migration);
  - `test/chain-test.js` (every new test in the chain);
  - `test/wiring-test.js:29` (auto-scans `lib/connectors/**/routes.js`, so the Hue routes must be mounted);
  - `test/help-test.js:38,42` (NAV page entries);
  - `test/i18n-pages-test.js:60,186` (`MIGRATED_PAGES`);
  - `admin-shell-test` (layout);
  - the fake-hcu NAV sweep (pages render with defaults).
- **Static files:** files in `admin-static` are served automatically (`ROOT/lib/web/admin.js:233,333-336`).

---

## Files touched (absolute paths)

**New:**
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/lib/lighting/model.js
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/lib/lighting/controller.js
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/lib/lighting/routes.js
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/lib/web/admin-static/lighting.mjs
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/lib/connectors/hue/HueClient.js
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/lib/connectors/hue/mapping.js
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/lib/connectors/hue/HueConnector.js
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/lib/connectors/hue/routes.js
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/lib/web/admin-static/hue.mjs
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/test/fixtures/fake-hue.js
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/test/lighting-test.js
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/test/lighting-routes-test.js
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/test/hue-test.js
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/test/hue-routes-test.js

**Edited:**
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/index.js
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/lib/core/arbiter.js
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/lib/web/admin.js (line 109 only)
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/lib/web/adminShell.js (NAV)
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/lib/web/adminHealth.js (Hue chip)
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/lib/web/app/i18n-de.mjs
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/lib/web/app/i18n-en.mjs
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/lib/web/app/help-index.mjs
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/package.json (test chain)
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/test/arbiter-test.js (append)
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/test/backup-test.js (append)
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/test/i18n-pages-test.js (append)
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/test/wiring-test.js (one directory entry)
- /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/lib/web/quickRoutes.js (link card, if built)
- Docs: README.md, INSTALL-CHECKLIST.md, docs/architecture.md, docs/flows.md, docs/permissions.md, docs/variables.md, docs/automation.md, docs/cron.md, docs/tests.md, docs/OWNER-NOTES.md, all under /Users/enno/Documents/ClaudeCode/Homematic/Homematic Advanced Controller/

**Implementer notes:**
- Run the single test scripts while iterating and the full `npm test` at the end of each part.
- The fake-HCU tests use fixed ports: never run two at once, and kill leftover `index.js` children afterwards.
- Never point any code at a real HCU or bridge during development.
- Skipped on purpose: per-area groups beyond expansion, an "until next transition" override mode, and the deferred items in the decisions section. Add any of them when the owner asks.