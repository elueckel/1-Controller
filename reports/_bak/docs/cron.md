# Scheduled and background work

There is no cron daemon, no job queue service and no externally reachable trigger. All scheduled work is in-process `setInterval`/`setTimeout` (mostly `.unref()`ed) started by `index.js` after the first HCU DISCOVER. Nothing can be triggered from outside except the user-port webhook/scene routes (`flows.md` 4), which are not schedules. "Internal-call auth" is therefore not applicable: timers call functions directly, not HTTP.

## Inventory

| Job | Interval / schedule | Code | Writes / calls | Idempotency / limits |
|---|---|---|---|---|
| Arbiter sweep | 10 s | `index.js` -> `Arbiter.sweep` | drops expired leases, expires pending echoes, deletes `command_log` older than 30 d | pure cleanup |
| Rules tick | `RULES_TICK_S` (20 s) plus 200 ms coalesce after each `state.changed`/`variable.changed`, plus on keypress | `lib/rules/runtime.js` | `evaluateAll` -> arbiter commands, notify, variables | per-rule cooldown (default 60 s, in memory); `once` triggers persisted in `once_fired`; restart pass (and the first value of an entity since start) skips sending actions; time triggers caught up only within `catchUpMinutes` (15) |
| Rule follow-up jobs | piggy-back on the rules tick | `lib/rules/jobs.js` | table `pending_jobs`: "switch on for X min" off-actions | deleted **before** running (at-most-once); `recheck` extends instead; a row that is not `switch` off is discarded and logged |
| Rule log / events / AI audit purge | 6 h | `index.js` | `rule_log` and `events` older than `logRetentionDays` (30), `ai_audit` older than 365 d | pure cleanup |
| AI weekly insights check | 6 h (same timer) | `index.js` -> `AiAssist.insightsTick` | nothing unless `ai.insights` is on, the provider is ready and the level is `log`; then one provider call at most every 7 days (setting `ai.insightsLast`), optional push `ai.insights` | outbound (flows 11), opt-in, async |
| Certificate renewal check | 6 h (same timer) | `index.js` -> `tlsRoutes.renewTick` | does nothing unless `tls.acme` has auto-renew on, staging off, host name and Cloudflare access key set, the installed certificate covers that host name, fewer than min(30, lifetime/3) days are left and the last attempt (`last.at`) is more than 20 h ago, and no issue run is active; then one Let's Encrypt run (flows 11d), install (previous pair to `old-*`) and hot reload. On failure a `tls.problem` push (admin only); below 10 days left the same push at most once a day (`lastAlertAt` in the row) | at most one run per 20 h; in-memory busy flag; the manual 10-minute limit stays |
| HCU resync | 15 min (`HM_RESYNC_MS`) | `index.js` | full `refreshSystemState` | repairs missed push deltas |
| HCU watchdog | 60 s | `index.js` | switches to 60 s polling after `HM_EVENT_TIMEOUT_MS` (5 min) of silence | |
| HCU reconnect | 5 s doubling to 60 s | `HcuConnector.js` | | |
| Recorder tick / heartbeat / flush | 10 s / 15 min / `RECORDER_FLUSH_S` (300 s) | `lib/history/recorder.js` | `timeseries.db` | size cap `RECORDER_MAX_MB`; recorder errors never reach rules or the arbiter; corrupt file quarantined; reopen every 10 min |
| Recorder maintenance | first at 5 min, then hourly | same | roll-ups (hour, day), retention delete; per-series index seeks, still one synchronous transaction | compact before delete |
| Aggregates | 5 min | `lib/history/aggregates.js` | publishes `reports` entities | derived, read-only |
| Appliance finish detector | 20 s | `lib/connectors/derived/appliances.js` | state of derived entities (attrs `stage`, `reason`, `durationMin`; value unchanged) | calibration bounded by `ADVANCED_READY_CALIBRATION_*` |
| Shelly poll | `SHELLY_POLL_MS` (30 s) | `ShellyConnector.js` | HTTP to each device | circuit breaker: opens after 3 fails, backoff up to 10 min |
| Sigenergy poll | `pollIntervalSec` (15 s) with failure back-off | `SigenergyConnector.js` | Modbus TCP reads | read-only; connector off until a host is set |
| Ecowitt stale sweep | 30 s | `EcowittConnector.js` | marks entities unavailable after `staleAfterSec` | |
| Forecast | tick 60 s; fetch every `intervalMin` (60), retry 10 min, recompute 5 min | `ForecastConnector.js` | HTTPS to Open-Meteo | **disabled by default**; 10 s timeout; stale data goes unavailable |
| Wunderground tick | 10 s; station download every `pollIntervalSec` (default 300, floor 60), upload every `intervalSec` (default 300, floor 30), unavailable after 3 missed polls or a measurement older than 60 min | `WundergroundConnector.js` | HTTPS to api.weather.com / weatherstation.wunderground.com | **both off by default** (own switches); 10 s timeout, no redirects; idle (no request) while off |
| Climate tick | `tickS` (60 s) plus 2 s debounce on state/lease/variable change | `lib/climate/climate.js` | signals always; zone commands **only when `enabled` (live)**, otherwise "would set" | edge-triggered (`last_target` in `climate_zone_state`); 2 min grace before a differing setpoint counts as a device change; the same tick steps the learned-lead phase tracker (reads only, also in dry run; writes `climate.learn` only when a phase ends or the pre-heat latch changes) and the reference-sensor compensation / stove suspicion (memory only), no new timer |
| Scheduled backup | 60 s tick, runs once per day inside a 10-minute window after `at` (default 03:15 **home time zone**) | `lib/core/backup.js` `tick` | `DATA_DIR/backups/`, rotation `retentionDays` (14) | `lastRunDay` is in memory: a restart in the window may repeat it once; secrets dropped (with a note) if the password is off; afterwards, with the SMB copy enabled and no secrets, the archive is uploaded to the network drive (outcome in `system.lastSmb`; a failure also fires `backup.failed`) |
| Mail reports (daily / weekly) | 60 s tick, once per kind per day inside a 10-minute window after `at` (home time zone); weekly only on its weekday | `lib/history/mailReports.js` `tick` | settings `mailReports.last` (persisted, written BEFORE sending) | A restart never double-sends and a failed send is not retried that day; no catch-up after downtime longer than the window |
| HCU offline alert | one timer from the first `disconnected` until `connected` (`hcuOfflineMin`, default 15) | `index.js` | `Notify.alert('hcu.offline')` | in memory; one alert per outage; per-key alert cooldown 30 min (in memory) |
| User session purge | at most once a minute, on `login-options` | `lib/core/users.js` `purgeExpired` | deletes expired tokens | |
| `rules.lastEval` write | when the local minute changes (at most once a minute), plus on SIGTERM | `lib/rules/runtime.js` `_persistLastEval`/`flush` | settings row `rules.lastEval` | only read by the restart catch-up (15 min window); after a crash it is at most one minute behind, same `prevMinute` |
| Rules perf line | once a minute while `PERF_PROFILE=1` | `lib/rules/runtime.js` | one `[debug] PERF evaluateAll` log line | off by default |
| Recorder row counts | end of every maintenance pass | `lib/history/store.js` `refreshCounts` | in-memory counts shown by `status()` | replaces a `COUNT(*)` per status poll |
| Startup profile | once, first 5 s | `index.js` | one `PROFILE` log line | `STARTUP_PROFILE=1` only |

## Operating notes

- Last-run visibility: rule runs in the rule log (`/rules`, `GET /api/v1/rule-log`), backups in `system.lastBackup` and `/system`, recorder in `/recording`, connector health in `GET /api/v1/status`, command results in the command log. There is no unified job dashboard.
- A crash or restart loses: in-memory cooldowns, lockouts, rate-limit windows, admin sessions. Persisted: leases, `rules.running` (interrupted sequences are logged as "Sequence interrupted by restart"), `pending_jobs`, `once_fired`.
- Restart safety of side effects: after a restart, the first rules pass is a "restart pass": `message`, `push`, `email` actions, `lock` actions that unlock (target not `LOCKED`), and colour actions that would switch a lamp on (no explicit `dimLevel` and lamp currently off) are skipped (`runtime.js`, `actions.js`). The same skip applies when an event trigger fires only because its value appeared for the first time since start (late Ecowitt/Shelly/Sigenergy/forecast/Wunderground value, new device; `Runtime._firstValueOnly`, log text `skipped: first value`).
- Known cost: the cold first rules pass can block the event loop for 100-300 ms (more on the HCU, unmeasured); scrypt on admin login blocks per attempt.
- Not scheduled: school-holiday refresh (admin button only), AI generation (admin button only), restore (applied at boot, not on a timer).
