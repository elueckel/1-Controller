# Owner notes (decisions needed, 2026-11-23)

Sections (a) and (b) were applied on 2026-11-23 after owner approval (backups were kept in the scratchpad). (c)-(f) are still open.

## (a) Stale lines in CLAUDE.md
1. `- `npm test` runs 93 scripts in sequence against fakes ...` -> "runs 116 scripts" (count of `scripts.test`; say "see `package.json`" to stop it going stale).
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


- Cloudflare tunnel removed in favour of the router's WireGuard VPN (decision of the owner). If a Cloudflare tunnel was ever created in the dashboard, delete it there to revoke the token. The old `remote` settings row (with the stored token) is still in an existing database and is not read. `.cache/cloudflared-*` in the project can be removed.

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
