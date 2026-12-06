# Shipping Packet: Advanced Controller (2026-11-22)

Compiled from read-only reviews by subagents. Findings are code-review results, not confirmed exploits. Not a git repo, so no diff baseline. Nothing was run on the HCU.

## Documentation Inventory
| Doc | Path | Status |
|---|---|---|
| Architecture | docs/architecture.md | present (new) |
| Flows | docs/flows.md | present (new) |
| Permissions | docs/permissions.md | present (new) |
| Variables/secrets | docs/variables.md | present (new) |
| Scheduled work | docs/cron.md | present (new) |
| Automation/AI | docs/automation.md | present (new) |
| Email/push | docs/emails.md | present (new) |
| Tests | docs/tests.md | present (new) |
| SEO | n/a | no public routes |
| README / INSTALL-CHECKLIST / UNIFIED_MODULE_DESIGN | root | present; design brief section 14 contradicts itself in 3 places; README has 5 small inaccuracies (see docs agent list) |

## Agent Context
`CLAUDE.md` (project root): created. No AGENTS.md (not needed).

## Test Coverage
67 scripts in chain, all present; 52 documented rules covered (3 partial); 13 proposed tests; 11 guarded-live/manual rows with no test; 17 gaps. Process risks: single `&&` chain hides later failures; nothing enforces that a script on disk is in the chain. See docs/tests.md.

## Correctness Summary
1. MEDIUM reconnect replay: HcuConnector keeps `systemState` after close; a delta before the full refresh re-marks entities available with stale values, then real values look like device changes -> false 120 min manual leases (arbiter.js:222, registry.js:81, HcuConnector.js:107-112, 231). Fix: null systemState on close; no-op onSettingsChanged while disconnected.
2. MEDIUM DST fall-back: engine.js crossed()/crossedInterval() treat prev>now as midnight wrap -> every time trigger fires once on the October clock change (also on backward NTP steps). Verified by hand. Fix: use elapsed ms.
3. MEDIUM climate: zone with an unreachable thermostat stores last_target and never re-commands it (climate.js ~300, 395-420).
4. LOW event triggers ignore ctx.unreach (engine.js ~215-330).
5. LOW superseded commands stay pending/acked in command_log (arbiter.js ~233).
6. LOW AI catalogue alias collision overwrites silently (catalogue.js ~25).

## Security Summary (0 critical, 0 high, 4 medium, 6 low)
1. MEDIUM Ecowitt push unauthenticated, bypasses Host check and admin login; first PASSKEY is trusted; values feed Climate/rules, so docs' "no commands result" is false. Fix: require configured PASSKEY, reject otherwise, correct docs.
2. MEDIUM user port (8821) has no Host check; guest login needs no PIN -> DNS-rebinding gives guest control. Fix: Host check + USER_ALLOWED_HOSTS (tunnel hostname), Origin check on POST.
3. MEDIUM admin UI can be framed; one-click Unlock when password is off. Fix: X-Frame-Options/frame-ancestors/nosniff on admin; confirm on Unlock.
4. MEDIUM webhook-by-name runs any rule incl. unlock rules for any trigger token/user (runtime.js:233, userApi.js:102). Documented gap; decision needed (deny unlock rules unless admin flag).
5. LOW webhook route consumes global rate bucket before per-token (userApi.js:99).
6. LOW ntfy serverUrl change does not require re-entering keys (coreApi.js:142-152).
7. LOW user-port error text leaks LAN IPs / internal paths (userApi.js:245).
8. LOW automation-tile toggle bypasses managedBy protection, no audit row (userApi.js:236).
9. LOW guest unlock check not transitive (variable-chained rules).
10. LOW availability/enumeration: PIN lockout DoS, login-options lists names, admin password change needs only a session.
Refuted: path traversal, XSS, admin CSRF, SSRF (admin-only), secrets in logs. Model mix: single session, no reroutes. Unverified: busybox tar symlink behaviour, Chromium PNA effect, rule chains in the live config.

## Performance Summary
1. HIGH rules pass: ~10 SQLite queries, Intl constructions, entity sort, flash write every <=200 ms (runtime.js, registry.js, calendar.js, astro.js). Cache + throttle rules.lastEval.
2. HIGH per-delta full entity re-extraction (index.js ~233, mapping.js, registry.js).
3. HIGH history rollup scans whole raw table hourly (history/store.js:250-299). Query per series via PK.
4. MED admin SSE builds JSON with no clients; user-app per-event setting reads; panels version hash; missing rule_log indexes; backup integrity_check on main thread; uncapped history query; stats() COUNT(*).
5. LOW connector polling, scrypt login latency (known), minor maps.

### Fixed (performance pass, verified against the fake HCU and the `perf-*` tests; nothing measured on a real HCU)
1. Rules pass: sorted entity list, rule list, once-fired set, variables, calendar settings/location/profiles/events cached with writer invalidation; `Intl` formatters built once per zone; `rules.lastEval` written once per local minute (flushed on SIGTERM) instead of every pass. Catch-up after a restart keeps the same `prevMinute`.
2. Deltas re-extract only the touched devices (`deviceIds`); group/home deltas and full refreshes stay full; `hm.ignorePluginDevices` cached; attrs compare is a flat fast path with the old JSON compare as fallback.
3. History rollup: per-series primary-key seeks instead of whole-table `MIN(t)` and scans; output byte-identical to the old code (reference implementation in `test/perf-rollup-test.js`). Not done: yielding between series (it would let a late sample slip past the watermark); the pass is still one synchronous transaction. `downsample.tzOffsetMinutes` also reuses its formatter (it dominated the day rollup).
4. Admin SSE does no work without clients and drops a client with more than 1 MB queued; user SSE: same drop, 50-client cap, `energy.ids()`/settings cached, energy history part memoised 10 s (live values never), panels `version()` memoised and `tilesFor()` indexed, `Arbiter.settings()` and Climate input ids cached, gridPower read once.
5. Migration 12 adds `rule_log_rule_verdict` and `rule_log_verdict`; `queryLog({count:false})` skips `COUNT(*)` (admin health badge, `climate.pauseInfo`, which also reads the cached rule list).
6. Backup `integrity_check` runs in the snapshot worker; `stats()` counts cached and refreshed per maintenance pass; raw history above 50000 rows answers 413; a full recorder buffer flushes on the next event-loop turn.
Diagnostics: `PERF_PROFILE=1` logs the `evaluateAll` duration once a minute.

## Independent Review
NOT RUN. No model from another family available in this environment and the folder has no git baseline. This is "not run", not "run clean". Recommend running a fresh other-vendor reviewer before a public release.

## Audit Provenance
All passes ran on Sonnet 5.5 in separate sessions with no reroutes. Correctness findings 1-2 verified by hand against code; others not independently re-verified.

## Launch Blockers
None for a LAN-only trial with the admin password on. Before exposing anything to the internet (Cloudflare Tunnel), fix: security 2 (user-port Host check), 1 (Ecowitt), 3 (framing), and decide 4 (webhook unlock). Before relying on automations: correctness 1 and 2.

## Recommended Next Actions
1. Fix correctness 1-2 and 3; add regression tests P-a..P-g.
2. Fix security 1-3, decide 4; fold USER_ALLOWED_HOSTS into the Cloudflare build.
3. Performance fixes 1-3 before the first HCU install.
4. Correct doc contradictions (design brief section 14, README items).
5. Independent other-family review once available.
