# UI uniformity audit, admin UI and phone app (static, nothing rendered)

Date: 2026-11-27. Read-only audit by a plan-high agent; severity V = visible, A = annoying, m = minor. Paths relative to the project root. Needs screenshots to confirm the items in section D.

## Status of the 2026-11-25 owner feedback
1. Select vs input look: fixed (`admin.css:55-59`); search box deliberately lighter (`:309-315`).
2. Amber primary buttons: fixed (`admin.css:63`, teal). Leftovers: delete buttons have no colour, chart still uses old cyan (`lib/history/chart.js:38`).
3. "Art" select width on "Neuer Zeitplan": not reproducible from code (that cell is taller because of the long heating hint, `schedules.mjs:153-157`, `:79`). Needs a screenshot.
4. Forecast divider too close: still structural (`lib/connectors/forecast/routes.js:70-73`; same order in `lib/climate/pages.js:84-85`, `lib/history/routes.js:102-103`). Fix: fields, fold, actions last.
5. Phone Sign out spacing: spacing exists (`app.css:179`), but Sign out is still the first control (`views.mjs:219`).
6. Phone Access dropdown: fixed (`app.css:175`, `321`); label styles differ (`.lang-row label` vs `.sheet-form` labels).

## Worst five
1. `class="danger"` has no CSS anywhere (delete buttons not red).
2. Save buttons built by browser modules are grey (groups, variables, schedules, calendar, channels); server pages are teal.
3. About 96 cards put the `?` on its own line; `.card-head` exists but is unused.
4. `td.row-actions` (display:flex on a td) in seven modules (D1).
5. Log filter: 7 controls without connected labels (`log.mjs:95,116-122,134`).

## Findings
- A1 (V) card `?` on its own line. Fix: `.ac-main .card > h2:has(+ .ac-help){display:inline-block;margin-right:8px}`, later a `cardHead()` helper.
- A2 (A) same help key repeated on a page (`/forecast`, `/hcu`, `/recording`, `/warnings`). Rule: card `?` only when its key differs from the page key, else `data-help` on the section.
- A3 (A) description/status layered differently (`aiApi.js`, `panelsPage.js`, `systemRoutes.js`, hand-made `.ac-status` lines). Rule: lede + `shell({status})`.
- A4 (m) nav label and page title differ (Stationen/Wetterstation, Vorhersage, Einrichtungsassistent, Speicher). Rule: title = nav label.
- A5 (m) two tab styles (panels chips, rules underline, phone `.seg`).
- B1 (V) `primary` only set implicitly (`#save`, `[type=submit]`). Rule: main action of each card gets `class="primary"`.
- B2 (V) `.danger` undefined (ecowitt, shelly, groups, schedules, variables, calendar, channels, log; some deletes have no class). Fix in admin.css.
- B3 (A) wording: Neue/Neuer X (toolbar), X hinzufügen (add form), Hinzufügen alone, Anlegen; Löschen (stored object, with confirm) vs Entfernen (item out of a list).
- B4 (A) row buttons without per-row aria-label (groups, schedules, variables, calendar, channels, climate). Rule: "<Aktion>: <Name>".
- B5 (m) `agg-delete` without confirm (`history/routes.js:60`).
- C1 (V) log filter labels not connected.
- C2 (A) five client copies of `field`, about 22 of `api()`/`say()`. Rule: export `api`, `say`, `field`, `emptyState` from `ui.mjs`.
- C3 (V) `#msg` placement varies; channels/warnings have none; confirmation off-screen on long pages. Rule: one `#msg` after the header, sticky.
- C4 (A) two empty-state styles. Rule: `.ac-empty` via `emptyState()` for a whole list, `.empty` only inside tables.
- C5 (m) three keys for "Erweitert".
- C6 (m) card order: fields, fold, actions last.
- C7 (m) auto-save vs explicit Save (log keep select, /hm ignore, Shelly enable).
- C8 (m) all admin textareas monospace; use monospace only for JSON.
- D1 (V, needs screenshot) `td.row-actions` flex on a td (`groups.mjs:51`, `schedules.mjs:73`, `variables.mjs:59`, `calendar.mjs:53`, `channels.mjs:52,119`, `push.mjs:37`). Fix: wrap in a div.
- D2 (V) `[role=alert]` styling leaks (`admin.css:65`) into the dashboard attention card and an inline `<strong>` in the climate zone table. Three near-identical warning boxes (`.ac-needs`, `[role=alert]`, `.note`).
- D3 (A) four badge styles. Rule: design-system `.badge.{ok,warn,err,info}`; draft = warn, live = ok.
- D4 (A) three switch implementations; `aria-pressed` on `role=switch` is invalid (needs `aria-checked`).
- D5 (m) three meanings of `.chip`.
- D6 (m) feedback differs (phone toast 5 s, admin `#msg` stays); raw English server errors at `admin.js:138`, `history/routes.js:44`, `migrate.mjs:51,68`, `app.mjs:277,281`.
- E1 (m) theme drift admin vs phone (accent, background, phone defaults to dark).
- E2 (m) old palette/fonts leak in (chart literals, `--font-mono` IBM Plex not loaded, light-only shadows).
- F1 (A) dates/numbers bypass the household formatter (`ai.mjs:23`, `push.mjs:15`, `tls.mjs:46`, `admin.js:134`, `systemRoutes.js:20`, `calendar.mjs:27`, `mb()` decimal point). Rule: `fmtDateTime/fmtDate/fmtNumber`.
- F2 (m) terms: Automation/Automatisierung, Zeitplan/Zeitprofil, Testmodus/Probelauf/Testlauf vs Simulieren, Sichtbar machen/unveröffentlicht.
- F3 (m) punctuation: " ..." vs " …"; straight quotes (42 lines) vs „…“ (99).
- G1 (V) phone AI suggestion box unstyled (`views.mjs:143-147`).
- G2 (A) three names for the primary button (`.chip.primary`, `.chip.fill`, `.key.go`); account submits plain.
- G3 (m) Account sheet: move Abmelden to the footer; style `.sheet-form label`.
- H (a11y) `.ac-help` 28px on touch (needs 44px rule at `admin.css:68`); inline scripts remain in `admin.js`, `homematic/routes.js`, `shelly/routes.js`, `history/routes.js`.

## Single sources of truth (and gaps)
Page header `shell({title,lede,status,help})`; card header `.card-head` (unused, add `cardHead()`); buttons `primary`/`danger`/`div.row-actions` (`.danger` CSS missing); fields `field()` (client twin missing); `api`/`say` (none, add to `ui.mjs`); empty `emptyState()` (needs a button option and client twin); fold `fold('common.advanced')`; notice `.ac-needs`/`needsSetup()`; badge design-system `.badge.*`; switch `aria-checked` + `.switch`; dates `fmt*`; phone primary `.chip.primary`.

The Rules rebuild should reuse: shell lede/status/help, `.card-head`, `.fgrid/.field`, `.actions`/`.savebar`, `primary`/`danger`, `emptyState`, `.badge.*`, `.chips`, shared search input, `role=switch aria-checked`, `ui.mjs` helpers, `fmtDateTime`.

## Fix batches (disjoint files)
1. `admin.css` only: `.danger`, h2+`?` inline, `.ac-help` 44px touch, narrow `[role=alert]`, sticky `#msg`, `button.ac-empty-action{border:0}`. Test: admin-shell-test.
2. `ui.mjs` + `log.mjs` + `setup.mjs`: export `api`, `say`, `field`, `emptyState`; fix log labels.
3. Core editors (`groups.mjs`, `variables.mjs`, `schedules.mjs`, `calendar.mjs`, `corePages.js`): primary on Save, row-actions div, row aria-labels, `?` dedupe, `ui.mjs` helpers.
4. Channels and push.
5. Weather and climate (`forecast/routes.js`, `climate/pages.js`, `warningsRoutes.js`, `history/routes.js`): fold before actions, `?` dedupe, `.danger`, confirm on `agg-delete`, status lines with icon.
6. Dates and numbers (`fmt*`).
7. Catalogue wording (B3/F2/F3, A4, new aria-label keys); lands before batch 3 or inside it.
8. Phone (`views.mjs`, `app.css`): G1-G3.
9. Switch ARIA (`admin.js` + `admin.css:64`); rules with the rebuild.
10. Optional: move the four inline scripts into `/static` modules.

## Tests that pin markup (changing them needs approval)
`admin-shell-test.js` (CSS strings `:40,101-109`, no bare `<label>`, whoCanSee labels, `class="ac-help" data-help`, `fold('shell.advanced')`); `i18n-pages-test.js:89-97, 215-235` (every `<section class="card"` has `data-help=`; `<details class="ac-adv">` field order on /push, /sigenergy, /wunderground, /forecast, /appliances, /mail-reports); `help-test.js:615-617`; `rules-page-test.js:39` (`role="switch"` + `aria-pressed="true"`; moving to `aria-checked` needs approval); `app-vm-test.js:238-252,456` (account dialog); also check `derived-routes-test.js:67,78`, `ideas-test.js:102`, `panels-editor-test.js:114,130`, `climate-shading-test.js:243`.

## Needs screenshots (light + dark, desktop + phone width)
`/schedules#new`, `/forecast` save area, `/groups` `/schedules` `/channels` tables, `/` with an error item, `/climate` zone table with auto-warning, a card heading with `?` (`/system`), delete buttons on `/shelly` `/ecowitt` `/log`, `/warnings`, `/log` filter, `/panels` badges/tabs, phone Account sheet, phone Scenes as admin with the AI box, touch-pointer `?` size, `.hint` contrast.
