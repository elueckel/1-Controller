# Code Review (correctness): Advanced Controller, changes since the 0.2.2 build

Date: 2026-11-26. Read-only review; nothing was changed by it.

- **Selected dimension:** correctness (the agreement engine). Performance and security were not selected; a separate static security audit ran earlier (`reports/security_audit_2026-11-25_2113.md`).
- **Scope:** code added or changed since the 0.2.2 build: the audit fixes (M1-M4, rule validator, restart guard), the HTTPS assistant and ACME/renewal, Face ID for selected locks, the phone-app shell patch and lock dialog, the legacy backup import, the panels builder, backup/ntfy changes. About 35 source files.
- **Comparison baseline:** the project is not a git repository, so there is no diff. The baseline is the modification time of `AdvancedController_0.2.2.tar.gz`. Findings can therefore pre-date 0.2.2; the reports below say where a worker suspected that.
- **Method:** five workers read complete flows (not files), each running on the strongest model the session offered (Fable 5.2; the skill asks for the coordinator's own model, I chose the stronger one deliberately for recall, so the model mix differs from the skill's default). The harness did not tell me whether any worker was rerouted; every worker reported itself as Fable 5.2. Workers read and ran only pure functions and tests that need no fixed ports. I re-opened the cited lines of the High and Medium findings below; the quoted code was current (a few line numbers had moved by 1 to 5 lines and are given as found).

**Result:** 3 High, 9 Medium, about 20 Low. No supported finding lets an outsider control a device. The Face ID step-up produced no High or Medium finding.

## High

**H1. A staged restore silently switches the admin password off, or revives an old password, at the next restart**
- Expectation: CLAUDE.md rule 7 "restore never switches the admin password off"; `docs/flows.md:102`.
- Trigger: password off, stage a redacted restore, then set a password (`/api/v1/auth/password` + `/confirm`), then restart. A staged restore can wait for days. With a password change in between, the old password and recovery link return.
- Defect: "live auth" is captured when the restore is staged, not when it is applied.
- Evidence: writer `lib/core/backup.js:528-530` `if (manifest.redacted) { ... const live = getSetting(this.db, 'auth', null); ... setSetting(d, 'auth', live); }`; later reader `lib/core/backup.js:232-238` (`applyStagedRestore`: `fs.renameSync(staged, live)` only, no auth handling); other writer `lib/web/auth.js:135-149` (confirm and off never touch `restore-staged/`).
- Impact: the admin port is open to the LAN after the restart although the owner just set a password.
- Refutation checked: `cancelStaged` has one caller (the DELETE route); nothing re-reads auth at boot. `test/backup-test.js:145-155` covers stage and apply with no change in between.
- Remedy: at apply time read the `auth` row from the still-live config DB and write it into the staged `config.db` (delete it if absent); add a stage, change auth, apply regression test.
- Verification: the worker reproduced it in a temp dir (`auth after restart: null`).

**H2. Moving a tile to or from a published page always fails (400 "duplicate tile id")**
- Expectation: `lib/panels/store.js:255-256`: only a tile still published on the source page is refused (409 `tileLiveElsewhere`); the UI offers published pages as drop targets (`panels-model.mjs:133`, `panels.mjs:206-211`).
- Trigger: any `POST /api/v1/panels-move` where the source or target is published. That is the normal state after publish.
- Defect: `others` receives the published tile ids of the two involved pages, then each of those two drafts is validated against `others`, so every tile a draft shares with its own published snapshot counts as a duplicate.
- Evidence: `lib/panels/store.js:279` (`others.add(t.id)` from the published snapshot), `:284` (`validatePanel(d, { ..., otherTileIds: others })`), `:44` (`if (seen.has(id) || other.has(id)) err(..., 'duplicate tile id', ...)`). `save()` does it correctly via `_deps(id)`.
- Impact: the feature built this morning only works between two unpublished pages; no safety impact (validation throws before `BEGIN`).
- Refutation checked: existing tests only move between unpublished pages or assert the 409.
- Remedy: build `otherTileIds` per validated panel from all other rows, excluding the panel's own published snapshot.
- Verification: reproduced on `openDb(':memory:')`.

**H3. A tap meant to LOCK a door can UNLOCK it without the confirm dialog (the app sends a relative toggle)**
- Expectation: `docs/flows.md:76`: unlocking needs the dialog; locking stays one tap. The app's own comment says a second command must not be sent when someone else changed the lock.
- Trigger: the app's cached state shows the lock unlocked while the server already has it LOCKED: after an iOS resume (the stream is dead until `visibilitychange`), after a network blip (EventSource CONNECTING, 3 s retry), or when another person or an auto-relock changed it.
- Defect: the app decides "lock action" from its own state but sends `{}`; the server resolves the direction from its state.
- Evidence: `lib/web/app/app.mjs:331-332` (`openLockDialog` only for `icon === 'lock' && s.on === true`, then `press(id, t.kind === 'level' ? {...} : {})`), `:324` (confirm path also `{}`); `lib/panels/model.js:171` `const want = typeof body.value === 'boolean' ? body.value : !isOn(cap, state);`, `:175` `if (cap === 'lock') return { value: want ? 'LOCKED' : 'UNLOCKED' };`.
- Impact: the front door unlocks on a single tap, without dialog, while the user believes they locked it. Face-ID-flagged locks are protected (403); unflagged locks are not. Same class: the automation tile can disable a rule someone just enabled.
- Refutation checked: the app's re-check in `onLockConfirm` reads the same stale state; the server has no expected-state parameter; `allOff` already sends explicit `{ value: false }`.
- Remedy: send the intent: an unlocked lock tap sends `{ value: true }`, the dialog confirm sends `{ value: false }` (plus the assertion); automation sends the intended boolean. Ideally all toggles send `{ value: !s.on }`.
- Verification: `pressTarget` run in node: server LOCKED + `{}` gives UNLOCKED, `{value:true}` gives LOCKED. Client side from source.

## Medium

**M1. A rule with `dwellS` unlocks and pushes after every restart and on a late first value** (`engine.js:298-311`, `hysteresis.js:9-11`, `runtime.js:237-238,246,257`). The engine starts the hold at the first sight of the value; the runtime decides "no edge" only on the pass that fires, by which time `restartPass` is gone and `seen` holds the key. Reproduced: restart with value 10, rule `> 5` for 60 s: 0 calls on the restart pass, 90 s later UNLOCKED and one push; control without dwell sent nothing. Contradicts `docs/automation.md:15`, `runtime.js:251-253` and CLAUDE.md rule 5. Remedy: remember which holds began on a restart or first-value pass and treat their firing as no-edge for sending/unlocking actions.

**M2. Saving or re-enabling a rule with an active hysteresis/dwell trigger re-fires it without a crossing** (`runtime.js:32-33`, `store.js:57,67`, `hysteresis.js:6-10`, `climate.js:185`). Clearing the state makes the next pass look like a first crossing. Reproduced: crossing gives 1 push; after `store.save({...rule, note:'edited'})` the next pass gives a second unlock and push. `test/rules-runtime-test.js:185-197` pins that device actions re-run after disable/enable (intended), so only sends/unlocks should be suppressed; the doc sentence at `docs/automation.md:20` is wrong either way. Same remedy as M1.

**M3. A `ref` trigger whose reference value is missing fires on any change of the left value** (`engine.js:238,247-255,288`; `climate.js:253`). The condition side returns "Vergleichswert nicht vorhanden"; the trigger side treats it as a bare "changes" trigger. Reproduced with `evaluate`. Remedy: in the `!hasTarget` branch use `matches = trigger.ref ? false : changed`. May pre-date 0.2.2.

**M4. A stored ntfy URL in non-normalised form blocks every notify-settings save** (`coreApi.js:203-204,212,220`). The "clear keys" guard compares the normalised new value with the raw stored value; stored `https://ntfy.sh/`, `https://NTFY.example.com` or `...:443` make an SMTP-only save fail with "enter the ntfy keys again" and the only way out wipes all ntfy keys. Reproduced on the real route. Remedy: compare like with like (`validNtfyUrl(cur.push.serverUrl) === push.serverUrl`).

**M5. An HTTP error from the ntfy server counts as delivered** (`notify.js:83-84`: `await fetchImpl(...); sent += 1;`). 401/403/404/5xx give "1 of 1 sent" and no log. Reproduced. Remedy: treat `r.ok === false` as a failure (keeps tests using `{}` green).

**M6. Saving a different or empty Let's Encrypt host name makes the user port answer 421 to the name the installed certificate serves** (`index.js:352` `extraHosts`, `user.js:123`, `tlsRoutes.js:150-163`, `tls.mjs:51,69,75`). All three buttons save first, staging installs nothing, the old certificate keeps serving. Impact: every phone, Shortcut, webhook and passkey bound to that host is locked out until the old name is saved again; auto-renew becomes `otherhost`. Remedy: `extraHosts` = saved name plus the DNS names of the loaded certificate.

**M7. A lock tile with an icon other than "lock" skips the confirm dialog, and with Face ID on it cannot be unlocked at all** (`app.mjs:331`, `model.js:32-33`, `store.js:48`). The server flags by capability, the app by icon. Fail-closed for Face ID doors, a one-tap unlock for unflagged ones. Remedy: `tileView` emits a boolean `lock`, the app keys off it.

**M8. After a language switch the tab bar and all server-written state texts stay in the old language** (`app.mjs:98-100,616`, `user.js:35,93`, `users.js:166-171`). `patchShell` compares only hrefs; the stream keeps the language of the user captured at connect. Contradicts `docs/flows.md:187`. Remedy: compare label text in `patchShell`, reopen the stream in `setLang`.

**M9. "All off" always announces success** (`app.mjs:376-377`): `press()` swallows errors, then `say('N lights off')` overwrites the failure line. Remedy: `press` returns success; count it.

## Low (grouped)

- **Backup/restore:** a failed staging attempt removes a previously staged valid restore (`backup.js:543-545`); an uploaded full-secrets archive sits under an ungated name during inspection and after a crash (`backup.js:493-499`, `systemRoutes.js:139`); `guardSmbOut` makes listings above about 3,300 entries fail with a misleading `smb.timeout` every night (`backup.js:48`); a crafted archive with `redacted:false` and auth off switches the password off on restore (admin action; `backup.js:528`).
- **Certificates:** a certificate without its key makes boot fall back to HTTP silently and the "restart needed" card can never clear (`index.js:188-190`, `tls.js:163-165`); auto-renew cannot be switched on from the page and the page says renewal is manual (`tlsRoutes.js:50-68`, `tls.mjs:51`, `i18n-en.mjs:135`); "other host" skip pushes an alert under 10 days despite the docs.
- **Face ID:** the app does not learn of a flag change until restart (`passkeys.js:119-123`, `store.js:236-240`, `user.js:77`, `app.mjs:254`); a late challenge response for dialog A can enable dialog B's confirm (`app.mjs:297-300`); credentials for another host name count toward the 5-credential limit but are invisible (`passkeys.js:197` vs `:136`); the `pk:` rate-limit 429 has no `retryAfterSec`.
- **Rules/import:** `toggle` after a delay uses the value from trigger time (`actions.js:69`; likely older); a legacy op-less warning trigger (`to: 1`) is not rewritten and can never fire, the note reads "unde 1" (`legacyImport.js:249-252,274-276`); a plain event trigger re-fires when a Climate signal goes null and returns unchanged (`runtime.js:245`, `engine.js:267`); the importer silently drops `dwellS` and `hysteresis` from old triggers (`legacyImport.js:271-280`, unresolved whether old exports carry them).
- **Phone app:** previous user's alert strip survives logout (`app.mjs:214`, `:121`, `:189`); the service worker stores any navigation under `/` (`sw.js:21`); keyboard focus after a shutter quick button jumps to "Up" (`app.mjs:148`); the add-tile dialog reopens by itself after a route change (`app.mjs:127,784`); load-vs-push ordering gaps for climate target and energy (`app.mjs:172-183,258`); a role change does not reload `me` and the model.

## Coverage

- **Examined with supported findings:** restore/backup, panels move, phone app lock flow and shell patch, rule runtime (dwell/hysteresis/ref), ntfy delivery and settings, certificate host check and boot fallback.
- **Examined, none supported:** ACME/JWS/CSR/install core, WebAuthn registration and assertion verification (challenge binding, single use, rpId/origin, signCount, CBOR bounds), the validator/executor agreement for actions, jobs shape check, `blocked()` guard across admin, user tile, bearer scene run and chat, lock-group refusal, legacy upload route (temp dir, cleanup, caps), auth gate in `locked` mode.
- **Not examined:** the rest of `panels.mjs` (drawer rendering, roughly lines 260-500), `rulesApi.js` beyond import, `legacyImport.js` lines 330-425 (action conversion), the fixed-port test scripts, performance.
- **Unresolved:** iOS-only behaviour (Face ID in the standalone PWA, user activation after the prefetch, focus on range inputs, swipe-back with an open modal); whether old Advanced Rules exports carry `dwellS`/`hysteresis`; the `Accept` header on the ACME certificate download; more than 50 Cloudflare zones; whether `Notify.alert`'s 30-minute cooldown keyed by event rather than device is intended; a delayed unlock up to 24 h after a Face ID check.

## Well built

- Face ID gate: one closure in `pressTile` serves entity, fixed, scene and automation paths and defaults to refusal without a Face ID context; the challenge is deleted before it is inspected and bound to purpose, user, session, tile, origin and rpId.
- ACME client: every CA-returned URL is checked before any fetch, access key scrubbed in plain and URL-encoded form, staging is a true dry run, leaf checks run before install.
- Legacy upload: fresh temp dir per request, `wx`/0600, magic check, read-only DB with fixed SELECTs, cleanup in `finally` on every path.
- Rule runtime guards: follow-up jobs rebuilt as off-only, lock groups refused in validator and executor, one shared `blocked()` guard for both ports, positive controls in the restart-pass tests.
- Phone app: dialogs live outside `#app` so re-renders never close them; absolute values for level taps and "all off"; catalogue coverage complete in both languages (183 literal keys checked).

## Recommended next steps

1. Fix H1, H3 and M1/M2 first (password after restore, relative lock toggle, hold re-fire on restart/save).
2. Then H2 (panel move), M4/M5/M6 (ntfy settings and delivery, host check), M7/M8/M9 (phone app).
3. Decide with the owner: auto-renew checkbox, the doc sentence on re-enable, whether the importer should carry `dwellS`/`hysteresis`.
