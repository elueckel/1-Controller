# Security Audit: Advanced Controller (whole repository, version 0.2.2)

Static audit, read-only, 2026-11-25. Scope: `index.js`, `lib/**`, `Dockerfile`, `package.json`, the two direct dependencies (`ws`, `homematic-tools` in `node_modules`) and the docs as the statement of intent (`CLAUDE.md`, `docs/architecture.md`, `flows.md`, `permissions.md`, `variables.md`). Nothing was run against a real HCU, no network calls were made, no code was changed. These are code-review findings, not confirmed exploits.

**Result:** 0 Critical, 0 High, 4 Medium, 28 Low (after consolidating duplicates). Nothing found that lets an unauthenticated outsider control a device or unlock a door while the admin password is on. The weak spots are (a) states where the admin lock is not enforced (fallback database, missing database), (b) secrets that can reach logs and backups through error texts, (c) rule logic that is not enforced in the validator and (d) availability: places where one hostile peer can freeze the single Node process.

## Method and model mix

- Eight cluster auditors in parallel (flat fan-out), each reading its files in full: admin server and auth; user/phone app server; rules, arbiter and lock safety; AI helper; connectors and outbound calls; data at rest, backup and logging; browser code and rendered pages; documentation-vs-code sweep plus dependencies and container.
- Every cluster ran with the model override set to the strongest model offered by this session (`fable`). The harness did not report to me whether any cluster was rerouted to a fallback model, so the model mix is **not confirmed**; treat it as "requested strongest model, actual routing unknown".
- Self-refutation was applied by each cluster. I re-opened the cited lines for the Medium findings and a sample of Low findings (auth.js:157, backup.js:515, notify.js:70, coreApi.js:202, smbClient.js:125, actions.js:45, schema.js:145, runtime.js:275, admin.js:30, ecowittPush.js:169, sw.js:21, userApi.js:85, intents.js:133, drafts.js:106, Dockerfile). All quoted code is verbatim and current. The remaining Low findings carry the cluster's own evidence and were not independently re-opened.
- No independent second-model pass was run (that is step 6 of `/ship-check`, not part of this command).

## OWASP Top 10 coverage

| Category | Findings | Note |
|---|---|---|
| A01 Broken access control | M1, L (user-port toggles, guest chain, role drift) | locked-mode raw routes; sibling checks omitted |
| A02 Cryptographic failures | M3 (secret in error text), L (passkey mask, SMB argv/no signing, http key forward) | plaintext at rest is accepted by design and not re-reported |
| A03 Injection | L (SMTP envelope CRLF, hidden `groupId` key) | all SQL is parameterised, no `innerHTML`, no `eval` |
| A04 Insecure design | M2, M4, many L (lockout DoS, quotas, delayS, repeat loops) | |
| A05 Misconfiguration | L (admin CSP, proxy denylist, root container) | |
| A06 Components | M5 (ReDoS in `homematic-tools`), L (lockfile ignored in image build) | no reachable CVE found; no network to check |
| A07 Authentication failures | L (missing DB means password off) | scrypt, timing-safe compare, lockouts are sound |
| A08 Integrity failures | L (restore trusts manifest flag, service worker cache key, jobs without type check) | |
| A09 Logging and monitoring | M3, L (no audit trail for PIN failures, backups, password off) | |
| A10 SSRF | L (ntfy URL, SMTP/Sigenergy test reflection, AI provider URL) | all admin-only |

## Findings

### Medium

**M1. Raw upload routes fail open when the admin is in `locked` mode**
- Evidence: `lib/web/auth.js:157` `allowed: (req) => cfg.mode !== 'on' || hasSession(req)`; raw routes run before `auth.handle` (`lib/web/admin.js:281`); users: `lib/web/systemRoutes.js:104`, `lib/web/legacyUploadRoutes.js:29`; the locked mode is set in `lib/core/db.js:132` (config DB exists but cannot be read) and `auth.handle` answers 503 for everything else (`auth.js:71`).
- Attack: the config DB is unreadable (corrupt, wrong permissions). An unauthenticated LAN client sends `POST /api/v1/system/backups/upload` (up to 600 MB per request, repeatable) or `POST /api/v1/rules/import-legacy-db`.
- Impact: disk exhaustion on the HCU; an attacker-chosen archive appears in the owner's backup list; disabled rules are written into the fallback DB. Restore staging stays behind the 503.
- Test gap: `test/auth-test.js:98-101` checks only `/api/v1/entities`, `/` and `/health` in locked mode.
- Fix: `allowed: (req) => cfg.mode === 'off' || (cfg.mode === 'on' && hasSession(req))`, plus a deny test for both raw routes in `locked` mode.

**M2. Documented restart guard is tied to one evaluation pass**
- Evidence: `lib/rules/runtime.js:276` `if (ctx.restartPass && ACTIONS[action.type] && ACTIONS[action.type].sends) {`; `lib/rules/engine.js:267` `const wasMatching = before !== undefined && ...`. Docs (`cron.md:40`, `automation.md:15`) promise that after a restart unlock, message, push, e-mail and colour-on actions are skipped.
- Attack: no attacker; the restart itself. Entities whose first value arrives after the first pass (Ecowitt push, Shelly or Sigenergy poll, forecast, Wunderground, newly paired devices) have `before === undefined`, so an already satisfied event trigger fires at once in a normal pass without `restartPass`.
- Impact: a rule "non-HCU value then lock UNLOCKED / push / e-mail" re-fires after every restart. HCU-sourced triggers and persisted variables are present in the first pass, so the common lock rules are covered.
- Fix: also apply the restart guard to the first evaluation that sees a given entity (track "first seen" per entity and treat it like the restart pass for sending actions).

**M3. ntfy topic key can reach logs, CSV export and redacted backups**
- Evidence: `lib/core/notify.js:70` ``await fetchImpl(`${serverUrl}/${user.key}`, ...)``; `:73` `failures.push(`${user.name}: ${err.message}`)`; validation `lib/web/coreApi.js:202` only checks `/^https?:\/\//`; sinks `lib/rules/runtime.js:284-286` (rule_log detail and `events`).
- Attack: a serverUrl with a typo or with credentials (`https://user:pw@ntfy.example/`) makes `fetch` throw a TypeError whose message contains the full URL including the topic key (message format confirmed on Node 24; Node 22 not checked). It is stored in `rule_log.detail` and `events`, shown on `/log`, exported as CSV, copied into every redacted backup (redaction does not touch those tables) and to the SMB share.
- Impact: anyone with the topic key can read and inject pushes. Needs a malformed or credential-bearing server URL.
- Fix: scrub the key and URL from `err.message` before storing; reject URLs with userinfo; require https unless the admin opts in.

**M4. A hostile SMB server can freeze the whole plugin (ReDoS in a dependency)**
- Evidence: `node_modules/homematic-tools/smbClient.js:125` `const LS_LINE_RE = /^\s*(.+)\s+[A-Za-z]{1,4}\s+\d+\s+(?:Mon|Tue|...)...$/;` run on the event loop after the child exits; reached from `lib/core/backup.js:319-354`.
- Attack: the SMB server (or a LAN man-in-the-middle) returns an `ls` line of many spaces. Measured by the cluster auditor: 500 characters 107 ms, 2000 characters 1.5 s, 10 KB extrapolates to minutes.
- Impact: rules, Climate, both web ports and the HCU link stop. Only with the SMB copy enabled (off by default).
- Fix: cap the line length before the regex, or use a linear parser. This is third-party code (`homematic-tools`, your own repository): fix there and bump the tag, or guard in `backup.js` by limiting the output size.

### Low (consolidated by theme)

**Authentication and restore**
- L1. Restore trusts `manifest.redacted` from the archive (`lib/core/backup.js:515`). An archive with `redacted:false` replaces the live `auth` row (password off or attacker hash). Needs an admin to restore a crafted file. A `manifest.redactedFields` that is not an array also breaks `Backups.summary()` after restore.
- L2. A missing or empty config DB means "admin password off" (`lib/core/db.js:125` `if (!fs.existsSync(file)) return mem;`, pinned by `test/auth-test.js:103-105`). The Dockerfile declares no volume; persistence on the HCU is unverified.
- L3. The secrets-backup gate checks the mode, not who set the password (`auth.js:127-143`; `backup.js:408`). With the password off, any LAN client can set one, confirm it and download a full backup, and then holds the recovery link. This follows from the accepted "password off" default but contradicts `permissions.md:23`. A global `pendingAuth` slot can also be overwritten between the owner's two steps.
- L4. Proxy guard is a four-header denylist (`lib/web/admin.js:30`). A proxy that adds none of them and sends the IP in Host passes both checks. The Host check is the second line.
- L5. Failed PIN logins, lockouts, password switch-off, full-backup creation and download, restore staging, lock PIN set and API token creation leave no persistent audit row (`index.js:99`, `lib/web/userApi.js:157`, `auth.js:148`, `backup.js:453`).

**Rules and locks**
- L6. Hidden `groupId` key: the executor uses it (`lib/rules/actions.js:45` `groups.get(action.groupId || action.entityId)`) while the validator checks only `entityId` (`lib/rules/schema.js:145-146`) and keeps unknown keys. A pasted or AI draft can read as "dim lamp" and act on a whole shutter group. Locks stay protected (policy denies `lock`, the arbiter requires string lock values). Needs the admin to approve and enable. Fix: strip or reject unknown action keys; drop `groupId` support.
- L7. The user port can enable or run rules without the admin route's guards (`lib/web/userApi.js:85` `ruleStore.setEnabled(...)`, plus runNow at 78 and 204): imported rules that have not been re-validated and `managedBy:'climate'` rules (contradicts `permissions.md:107`). Needs a tile the admin linked.
- L8. Guest and webhook unlock protection is one hop deep (`lib/panels/model.js:18`): a scene or webhook that sets a variable, plus a second rule that unlocks on that variable, is not caught. Needs a chain the admin built.
- L9. Press-time guard for lock tiles: entity and fixed links rely on the publish-time rule only (`userApi.js:92`); scenes and automations re-check at press time.
- L10. `pending_jobs` actions run with no type allow-list and without the restart guard (`lib/rules/jobs.js:18-23`); only a tampered or restored DB can plant a due row.
- L11. `delayS` has no maximum (`lib/rules/runtime.js:275`); above about 24.8 days Node clamps the timer to 1 ms and the next action, including an unlock, runs at once.
- L12. Group `kind:'lock'` is accepted by the server and created by the legacy importer, although the UI deliberately does not offer it (`lib/web/coreApi.js:66`, `legacyImport.js:492`). One action can unlock every door in such a group; guest, webhook and restart guards still fire.
- L13. An unexplained lock state change creates a priority-100 manual lease that also suppresses LOCKED commands (`lib/core/arbiter.js:294-297`): "auto-lock at 22:00" is skipped if someone used the lock shortly before.
- L14. AI policy rate floor covers only `interval` triggers (`lib/ai/policy.js:43`); an event trigger with `repeat:true` and cooldown 0 sends on every pass.

**Phone app and chat**
- L15. Chat can switch off an alert rule via its automation tile (`lib/ai/intents.js:133` checks only `touchesLock`), contradicting `permissions.md:100`. Needs the user's confirm card.
- L16. Chat can set an admin-allowlisted variable that triggers a lock rule, an indirect unlock path (`lib/ai/chat.js:76-91`).
- L17. The AI generate catalogue sends lock-rule names and real push-recipient names although docs say "no locks" (`lib/ai/catalogue.js:54-57`); `skippedUntil` is sent at level `names` (`context.js:88`).
- L18. Changing the AI provider URL from https to http keeps the stored key (`lib/ai/drafts.js:106` compares host only).
- L19. SSE cap is global (50, `lib/web/user.js:85`), webhook and scene buckets are shared (`userApi.js:76`), per-user lockouts can be triggered by anyone who knows a user id (`lib/core/users.js:97`), chat daily quota is shared and keyed by display name (`lib/ai/chat.js:164`). Availability only.
- L20. Push group membership is not pruned on role change; a demoted admin who re-subscribes keeps admin-only events (`lib/core/notify.js:157`).
- L21. `GET me` requires no scope although `permissions.md:41,83` says `read` (doc or code).
- L22. A user draft text is copied into the admin's Generate request by the "Use" button (`lib/web/admin-static/ai.mjs:179`); human-gated.

**Connectors and outbound**
- L23. Ecowitt: `Infinity` can be injected via `1e307` (`lib/connectors/ecowitt/ecowittPush.js:169`); the PASSKEY is checked after parsing (`EcowittConnector.js:128-133`, `constructor=1` raises an error row); the passkey mask shows 8 characters regardless of length.
- L24. ntfy call has no timeout, no `redirect:'error'`, accepts http and follows redirects (`lib/core/notify.js:70`). Built-in alerts also reach ntfy, which `docs/flows.md` section 11 does not state.
- L25. Forecast also sends the time zone id and follows redirects without a body cap (`ForecastConnector.js:26,224`); the school-holiday fetch has no timeout and stores unvalidated entries (`lib/core/schoolHolidays.js:23`).
- L26. Unbounded or unchecked peer input: Sigenergy Modbus responses are not matched to the request and can yield NaN (`modbusClient.js:74-96`); Shelly response bodies are uncapped (`ShellyClient.js:216,261`).
- L27. SMTP envelope `from` goes on the wire without CRLF stripping (`homematic-tools/email/smtp.js:292`; admin-only setter). Admin-only SSRF with reflected replies: SMTP test and the Sigenergy settings; AI provider test (`lib/ai/provider.js:56`).
- L28. SMB password is on the `smbclient` command line and no signing or encryption is required (`homematic-tools/smbClient.js:249`).

**Browser and container**
- L29. Admin CSP is only `frame-ancestors 'none'` (`lib/web/admin.js:423`); five admin pages carry inline scripts, so a strict policy needs work. Today `esc()` and `textContent` are the single layer and no bypass was found.
- L30. Service worker stores every successful navigation under the key `/` (`lib/web/app/sw.js:21`), so a visit to `/health` or a CSS file replaces the offline shell until the next online load.
- L31. The "same-site link" check accepts `//host` (`lib/web/admin-static/alerts.mjs:19` and five siblings); not exploitable while every href is a server constant.
- L32. Container runs as root and keeps `git` and build tooling (`Dockerfile`, no `USER`); the image build ignores `package-lock.json` and pulls `homematic-tools` by a mutable tag (`Dockerfile:30`, `package.json:12`).

## Root-cause themes

1. **Gates that check the mode, not the actor or the shape.** `auth.allowed`, the secrets-backup gate and `manifest.redacted` each test a flag that an attacker or a bad state can influence.
2. **Validator and executor disagree.** The hidden `groupId`, unvalidated imported rules reachable from the user port, lock groups, `delayS` without bound.
3. **Error text as an egress path.** Secrets in `err.message` reach logs, CSV and backups.
4. **One thread, no peer limits.** Regex, response bodies and quotas that a single hostile peer or user can exhaust.
5. **Doc claims that hold literally but not in intent** (proxy headers, "no locks" in AI catalogue, `me` scope, outbound list).

## What is well built

- All device writes go through `Arbiter.command` (five callers, checked by grep). Sigenergy and Ecowitt have no write path. The PIN never appears in any route, log or capture. User-port callers cannot choose `source`, `priority` or `respectOverride`.
- Admin gate is default-deny before every normal route; Host check (421), proxy refusal (403), JSON-only and 64 KB cap are enforced in the stated order; static files come from exact-name maps (no path joins).
- Passwords and PINs use scrypt with `timingSafeEqual`; tokens are 32 random bytes stored as SHA-256; sessions are HttpOnly and SameSite=Lax; roles are re-read on every request.
- Backup redaction covers every secret listed in `docs/variables.md`; archive intake has entry allowlists, size and bomb caps, checksums and integrity checks; restore is staged and applied at boot with rollback. The legacy `.db` upload uses a 0600 temp file, magic check, read-only open and fixed SELECTs.
- No `innerHTML`, `eval` or dynamic code in browser or server code; user-port CSP has no `unsafe-inline`; all SQL is parameterised.
- Chat confirm flow: 128-bit card ids bound to user and session, re-authorisation at confirm time, server-written card text, no model tools.
- Outbound calls match `docs/flows.md` section 11; all are off by default. The HCU token is never logged or persisted. The build secret is absent from all 11 image layers scanned.

## What could not be verified

- Behaviour of the image's `tar` on crafted archives (duplicate names, symlinks, hard links) and the SQLite open in `inspectArchive` without `trusted_schema=OFF`.
- Whether `/data` is a persistent volume on the HCU; whether other containers see the process list (SMB password on argv); file modes of the DB and backups.
- Node 22 error message formats (M3 was confirmed on Node 24); undici defaults on the HCU link; `ws` payload limits.
- Downstream effect of `Infinity` and `NaN` entity values in Climate, Energy and rules.
- The indirect unlock chain and the restart late-arrival case were read from code, not executed.
- Base image CVEs (no network); older image archives (0.1.0 to 0.2.1) were not scanned for a build token.
- Real HCU behaviour (nothing here has run against hardware).

## Recommended next actions

1. M1: one-line fix in `auth.allowed` plus deny tests (small, safe).
2. M3: scrub secrets from error texts, reject URL userinfo; add a regression test.
3. M2: extend the restart guard to first-seen entities; test with a late Ecowitt value.
4. M4: bound the `ls` line before the regex (in `backup.js` or upstream in `homematic-tools`).
5. L6, L7, L11, L12: make the validator the single source of truth (reject unknown action keys, cap `delayS`, block lock groups in the server, apply the admin guards in the user-port toggle).
6. L5: add an audit row for security-relevant actions; L2/L32: persistent marker for "password was set", non-root user and lockfile in the image.
7. Decide on the by-design items (L3, L4, L8, L13) in `docs/OWNER-NOTES.md`.
