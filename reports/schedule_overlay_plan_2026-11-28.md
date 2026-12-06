# Plan: phone app can see schedules and change them temporarily (2026-11-28)

Owner defaults accepted (D1-D8 at the end). Names below were checked in the code by the planner.

## Existing code
- `time_profiles` table (`id` UUID, `name`, `json`); `lib/core/calendar.js`: `listTimeProfiles`, `getTimeProfile`, `saveTimeProfile`, `deleteTimeProfile`, cached `timeProfilesById()`. `Calendar.context(ms)` puts `timeProfiles` into every rules pass. Modes daily/interval/yearly/monthly; old `once` rows read-only. `at` is `HH:MM` or `sunrise|sunset[+-N]`.
- `lib/rules/engine.js` `evalTrigger` (~209-213): trigger with `profileId` merges `{...trigger, ...profile}` into `evalTimeMode`; missing profile -> fact "Zeitprofil wurde gelöscht".
- Climate zones read profiles separately: `lib/climate/climate.js:564` `calendar.timeProfilesById()` -> `levelAt` in zones.js. Stays unchanged (overrides never affect heating).
- Admin: `crud('/api/v1/time-profiles')` in `lib/web/coreApi.js:229`; page `lib/web/admin-static/schedules.mjs`, skeleton `lib/web/corePages.js:48`; usage `lib/core/usage.js` `usedBy('timeProfile', id)` -> `{type, id, name, href}`.
- Similar: `rules.skips` (`addSkip`, `skipFor`, 31-day cap) in `lib/rules/runtime.js`; `skipFor` never skips rules where `touchesLock(rule)` or `sendsOut(rule)` (`lib/panels/model.js`). Copy that safety rule.
- Log filter `index.js:101` drops lines matching `/token|bearer\s|password|passkey|secret|…/`: log text fixed English, names in `params`. Backup redaction `SECRET_KEY` must not match new key names.

## Data
- Settings `timeProfiles.app`: `{ "<profileId>": "household" | "admins" }` (no entry = not in app).
- Settings `timeProfiles.overrides`: `{ "<profileId>": { mode: "skip"|"shift"|"off", from:"YYYY-MM-DD", until:"YYYY-MM-DD" (inclusive, house tz), shiftMin?: int, by: "<user name max 40>", at: <ms> } }`; a new PUT replaces the old one. Expired rows ignored on read and pruned on next write; `deleteTimeProfile` also removes flag and override.
- Public handle `sid = base64url(sha256('sched:' + profileId)).slice(0,12)`; no admin-side id on the user port.

## Batch 1: engine and storage
1. `lib/core/calendar.js`: `appFlags()`, `setAppFlag(id, v|null)`; `overrides()`, `setOverride(id, o|null, todayYmd)` (prune expired, drop `this._on`); `profilesOn(date{year,month,day})` returns the cached `timeProfilesById()` object itself when no override covers the date, otherwise a shallow copy with affected entries replaced by `applyOverride(p, o)`; cache `this._on = {key, base, ov, map}` checked by identity. Export `applyOverride(p,o)`: skip/off -> `{...p, suspended: o.mode, overrideUntil: o.until}`; shift with clock time -> `at` = HH:MM of minutes+shiftMin clamped 0..1439 (`ponytail:` comment); shift with sunrise/sunset -> `sunrise±(offset+shiftMin)`; shift on interval unchanged. `context(ms)`: `timeProfiles: this.profilesOn(date)` plus `baseTimeProfiles: this.timeProfilesById()`. `deleteTimeProfile` also deletes flag and override.
2. `lib/rules/engine.js` `evalTrigger`: after the `!profile` check, `if (profile.suspended) return { fired:false, scope, text:'Zeitprofil', fact:`in der App ausgesetzt bis ${profile.overrideUntil}` }`.
3. `lib/rules/runtime.js` `_evaluateAll`: before `evaluate(rule, ctx)`: `const rctx = ctx.timeProfiles !== ctx.baseTimeProfiles && (touchesLock(rule) || sendsOut(rule)) ? { ...ctx, timeProfiles: ctx.baseTimeProfiles } : ctx;`.
4. `lib/web/rulesApi.js` `simulate`: same guard.
5. Climate unchanged.

## Batch 2: policy module, admin flag and routes
1. New `lib/core/scheduleApp.js`: `createScheduleApp({ calendar, ruleStore, usage, log = () => {}, now = Date.now })`, `class ScheduleError extends Error {status, code}` (pattern of `PasskeyError`).
   - `eligibility(profileId)` -> `{ok, blockedBy:[{type,name,href}]}`; blocked when: profile missing or mode `once`; any `usedBy` entry of type `zone`; any rule or scene using it (enabled or not) with `touchesLock || sendsOut || managedBy`.
   - `handleOf(id)`; `today()`/`maxUntil()` from `astro.localDate(new Date(now()), calendar.timeZone())` and `addDays(…, 31)` (`lib/core/holidays`).
   - `validOverride(body, profile)` -> clean `{mode, from, until, shiftMin?}` or 400 codes `schedule.mode|range|shift`, English messages. `off`: `from` forced to today. `today <= from <= until <= today+31`, `from` defaults to today. shift: integer, not 0, within ±180, profile mode daily/yearly/monthly, clock time must not cross midnight.
   - `adminList()` -> `[{id, name, visibleTo, eligible, blockedBy, override}]`.
   - `setVisibility(id, v)`: `household|admins|null`, else 400; unknown 404; ineligible 409 `{code:'schedule.notEligible', usedBy}`; null also clears override; log code `schedule.app`.
   - `appList(role)` -> `{today, maxUntil, maxShiftMin:180, items:[view]}`: flagged, `canSee(role, flag)`, eligible; guests get nothing. View whitelist `{sid, name, category, mode, at, days, day, month, dayMode, ordinal, weekday, everyMin, canShift, override:{mode,from,until,shiftMin,by}|null}`.
   - `setOverride(role, sid, body, actor)`, `clearOverride(role, sid, actor)` -> view. Unknown/unflagged/invisible/ineligible handle -> identical 404 `{error:'unknown schedule'}`. Log codes `schedule.skip|shift|off|cleared`, fixed English text ("Schedule override set"/"Schedule override cleared"), `params {name, schedule, until, min}`.
   - `adminClearOverride(id)`.
2. `lib/web/coreApi.js`: `createCoreRoutes({… scheduleApp})`; routes under `/api/v1/schedule-app`: GET -> `{items}`; `PUT /api/v1/schedule-app/<id>` `{visibleTo}`; `DELETE /api/v1/schedule-app/<id>/override`. `ScheduleError` -> `json({error, code, usedBy?}, status)`.
3. `index.js`: extract `const usage = createUsage({ ruleStore, panels, climate, notify })`; `const scheduleApp = createScheduleApp({ calendar, ruleStore, usage, log })`; pass to `createCoreRoutes` and `createUserServer` (user.js deps spread forwards to `createUserApi`).
4. `lib/web/admin-static/schedules.mjs`: load `GET /api/v1/schedule-app`; column "In der App" select (no / Familie / Nur Admins, `data-act="app"`, aria-label), disabled with hint and `blockedBy` links when ineligible; under the name show override status, who set it and "Aufheben" (`data-act="clearov"`); hint that changes affect every rule using the schedule. Keep existing ids and data-act values.

## Batch 3: user-port routes (`lib/web/userApi.js`, before final 404)
- `GET schedules`: `need('read')`, guests 403, returns `scheduleApp.appList(role)`; 404 if no scheduleApp wired.
- `PUT|DELETE schedules/<sid>/override`: `need('control')`, then `auth.kind !== 'session' || role === 'guest'` -> 403 (sessions only, D4); `hit(`sched:${uid}`, 20, now)` -> 429; body must be object else 400; actor `auth.user.name`. No entity id, rule id or profile id in any response; only `sid`.

## Batch 4: phone UI (Szenen tab)
- `lib/web/app/vm.mjs` `schedulesVM(data)` -> `{items:[{sid,name,when,status,canShift,override}], today, maxUntil}`; `when` via existing `schedules.sum.*`/`app.day.*` (`ponytail:` note: repeats `summary()` from schedules.mjs); `status` via new `app.sched.*`.
- `lib/web/app/views.mjs`: `scenesScreen` section "Zeitpläne" with one `.card` per schedule (name, when, status, "Ändern" button `data-act="schedopen" data-id=<sid>`); empty state not shown when schedules exist; `scheduleDialog(vm)` `<dialog id="sched-dialog">` with `sheet-form`: mode radios (Überspringen / Verschieben / Ausschalten), `type=date` from/until with `min=today max=maxUntil` (from hidden for off), minutes field for shift only (step 5, ±180, only when `canShift`), Save (`data-form="sched"`), "Wieder normal" (`data-act="schedreset"`, only with an override).
- `lib/web/app/app.mjs`: `S.schedules`, `loadSchedules()` when entering scenes and not guest (403 -> null); wire open/submit/reset with `api('schedules/…/override', {method:'PUT'|'DELETE'})`, mount dialog in `sheet` like `lockDialog`, map error `code` to `app.sched.err.*`, `say()` on success; refetch on tab open.
- `app.css`: reuse `.card`, `.chip`, `.sheet-form`.
- i18n DE+EN: phone `app.sched.title|normal|skipUntil|skipRange|offUntil|later|earlier|by|change|reset|mode.skip|mode.shift|mode.off|from|until|shiftMin|shiftHint|maxHint|saved|cleared|dialogTitle|err.range|err.shift|err.mode|err.unknown`; admin `schedules.colApp|app.off|app.household|app.admins|app.blocked|app.hint|app.saved|ov.status|ov.clear|ov.cleared`; log `log.code.schedule.skip|shift|off|cleared|app`. `sw.js` needs no change.

## Batch 5: docs and tests
- New `test/schedule-app-test.js` (package.json after `calendar-test.js`):
  - Unit `applyOverride`: skip -> suspended; 06:00 +30 -> 06:30; `sunrise+10` shifted -20 -> `sunrise-10`; interval unchanged; midnight clamp.
  - `profilesOn`: no overrides -> same object as base; inside window applies; day before `from` and after `until` not; cache dropped after `setOverride`; `deleteTimeProfile` removes rows.
  - Runtime (injected now, shutter rule with 06:00 profile): baseline fires; skip -> no fire and no arbiter call, fires again after `until`; shift +60 -> fires at 07:00; DENY: lock rule and push rule on same overridden profile still fire.
  - Eligibility: plain shutter rule allowed; blocked: lock rule, message/push/email rules, climate zone, `managedBy` rule, `once` profile.
  - Validation 400 and nothing written: until >31 days, from before today, until before from, bad date, unknown mode, shiftMin 0/181/1.5, shift on interval, 23:30 +60.
  - User port: GET 401 without auth, guest 403, read token allowed; Anna sees only `household`, not `admins`/unflagged/ineligible; Bob (admin) also `admins`; response has no rule/entity/profile id. PUT/DELETE: 401 without auth; 403 guest, read token, read+control token, trigger token; identical 404 for unknown/unflagged/ineligible/invisible sid; success 200 with engine effect; logged code `schedule.skip` and text not matching SECRETISH; DELETE twice 200 both; 21st write in a minute 429.
  - Admin routes: GET lists overrides with `by`; flagging a lock-rule schedule -> 409 `schedule.notEligible`; bad value 400; unknown id 404; unflag clears override; admin DELETE works; DENY: password on and no session -> 401.
- `test/app-vm-test.js` additions: `schedulesVM` text none/skip/shift later+earlier/off DE+EN.
- Docs: permissions.md (scopes, user-port matrix, token matrix, route list), automation.md (semantics: missed occurrence is consumed like skips; only the schedule's own trigger affected; lock/send/managed rules always use base schedule; climate unaffected), variables.md (two settings rows), architecture.md (Calendar cache incl. `profilesOn`), flows.md (new journey with authz per step), tests.md.

## Risks
- One schedule shared by several rules: override changes all except protected ones; admin page shows users and hint explains it.
- Shift into the past or clearing after today's time passed means no run today; explain in hint and docs.
- A schedule can become ineligible after being flagged: runtime guard protects lock/message rules, app hides it, admin page marks the stored override inactive.
- Family can keep renewing 31-day windows: accepted by flagging.

## Owner decisions (defaults used)
1. Schedules used by heating zones: not allowed (ineligible; heating ignores overrides).
2. Keep skip and off as approved (skip has from-date, off starts today).
3. Shift limit ±180 min in steps of 5, never past midnight.
4. Writes: browser sessions only; API tokens read only.
5. Visibility: select (no / Familie / Nur Admins).
6. Unflagging clears an active override.
7. Any household member who can see the schedule may cancel it.
8. Out of scope: the HCU's own device week programs.
