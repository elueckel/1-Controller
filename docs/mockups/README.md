# Liquid Glass mockups (phone app, user port 8821)

Design study only. No app code, test or catalogue was changed. `liquid-glass.html` is one self-contained file (about 62 KB): inline CSS, inline SVG icons, about 40 lines of inline JS, no network, no fonts, no libraries. It opens offline.

## What is in it

Seven 390 x 844 frames side by side on a neutral canvas. The header toggles Hell / Dunkel, "Transparenz reduzieren" and an optional "Refraktion (Chromium)".

1. Home: greeting, status pills, room chips, tile grid, lock tile (state only; tapping opens a confirmation alert), floating tab bar (Home, Meine Ansicht, Szenen, Energie, Klima). Scroll the frame and the tab bar shrinks to icons.
2. Room Wohnzimmer: thermostat as one button (large target value, - and +, humidity and valve in small text; 2-cell and 1-cell variant), dimmer, window sensor, scene button, power meter.
3. Shutter tiles in three states: idle, moving (amber chip, Stopp highlighted), preset active (Hitzeschutz 80 %, teal). The buttons Auf, Stopp, Ab and Hitzeschutz work in the mockup.
4. Edit mode: drag handles (no wiggle), remove badge, lifted tile, dashed drop target, "Kachel hinzufügen" glass sheet.
5. Sheet "Rollladen-Standards": three presets (stepper plus slider), switch "Stopp-Taste anzeigen", Speichern.
6. Scenes: glass cards; "Besuch empfangen" is marked "Bestätigung" and opens a confirm alert.
7. Energy: solar hero number on glass over a sun-lit wallpaper, hourly bar chart, secondary values.

## Design decisions

- Glass is the chrome and the controls (tab bar, sheets, alerts, pills); content floats under it. Active states stay opaque tinted (amber for on/heating, teal for preset/selected) so state is never carried by transparency alone.
- Concentric corners: screen 58, sheet inset 8 gives 48, tile 28 with 14 padding gives a 14 radius icon square, tab bar and chips are capsules.
- Specular edge: a 1 px gradient border (bright top-left, faint bottom-right) drawn with a masked `::before`, plus an inset top highlight.
- Inner controls inside glass (steppers, mini chips) are translucent fills without their own blur. No glass nested in glass.
- Type: system stack (-apple-system, SF Pro), large numerals at weight 300 with tabular figures and negative tracking, 600 for labels.
- Touch targets: all buttons, chips, steppers, sliders, tab items are at least 44 px. Info pills (34 px) are not interactive.
- Locks: no one-tap unlock anywhere; the lock tile only reads state and asks first. Unlocking scenes carry a visible badge.
- Motion: spring-ish easing on press and switch, pulse on the moving chip, all off under `prefers-reduced-motion`.

## Legibility and fallbacks

Text sits on glass whose fill is high enough that any backdrop that can appear stays AA. Checked by script (WCAG 2.x luminance formula, glass composited over each backdrop, worst case reported):

- Light, tile fill 70 % white over the wallpaper extremes: ink 15.5, secondary 11.1, tertiary 8.9, teal 6.2 (min over backdrops).
- Light, bar/sheet fill 80 % over wallpaper and over the lightest and darkest tile colours that can scroll under: min 8.8 (tertiary), 6.1 (teal).
- Dark, tile fill 62 % over wallpaper: min 6.9; bar/sheet 76 % over the light tiles scrolling under: min 6.0.
- Tinted tiles: amber ink on amber 6.8 to 12.2, teal ink on teal 4.9 to 7.4; filled Speichern button 7.0 (light) and 9.8 (dark).
- Not guaranteed: light-theme accent text over a pure black backdrop (3.3) and dark-theme tile glass over a pure white backdrop (2.8). Neither can occur with the shipped wallpapers; if user photos are ever allowed as wallpaper they need a scrim or the opaque fallback.
- Reduce Transparency (`prefers-reduced-transparency: reduce`, also the header toggle): solid fills, no blur, no highlight edge, a visible 1 px border, stronger secondary text (13.8 light, 12.2 dark). Increase Contrast (`prefers-contrast: more`) adds borders and darker secondary text.

## CSS techniques and browser support

| Technique | Use | Support |
| --- | --- | --- |
| `backdrop-filter: blur() saturate()` | all glass | Safari 9+ with `-webkit-` prefix, Chrome/Edge 76+, Firefox 103+. Fallback is the translucent fill, still legible. Both prefixed and unprefixed are written. |
| Masked gradient border (`mask-composite`) | specular edge | Chrome 120+, Safari 15.4+, Firefox 53+. Without it the edge is simply missing. |
| `backdrop-filter: url(#lens)` with SVG `feDisplacementMap` | optional refraction on the tab bar | Chromium only, and only with the `refract` class. Safari and Firefox ignore a `url()` backdrop filter, so the class is off by default and the blur is the fallback. |
| `prefers-reduced-transparency` | opaque fallback | New and unevenly implemented (Chromium behind a flag or recent versions; Safari support unverified here). The header toggle and the JS-free media query both drive the same variables. |
| `prefers-contrast`, `prefers-reduced-motion`, `color-scheme` | accessibility, theming | all current browsers |

## Mapping to `lib/web/app/app.css` tokens

| app.css | Mockup | Note |
| --- | --- | --- |
| `--bg` | `--base` plus `.wall` blobs | A calm gradient wallpaper replaces the flat page colour. |
| `--surf` | `--fill` (translucent) | Tiles, chips and pills; `--fill2` for bars and sheets. |
| `--surf2` | `--ctl` | Inner controls. |
| `--line`, `--line2` | `--line` (transparent normally, solid in fallback), `--ctl-line` | |
| `--text`, `--text2`, `--mute` | `--ink`, `--ink2`, `--ink3` | |
| `--focus` | keep as is | Not shown in the mockup; keep the 3 px focus ring. |
| `.tile.warm` / `.tile.cool` | `.tile.warm` / `.tile.cool` | Same gradients; dark theme gets slightly deeper amber and teal. |
| `.bottom` | `.bar` | Capsule, floating, shrinks on scroll via one class. |
| `.chip[aria-pressed]` | `.chip[aria-pressed]` | Tinted teal glass instead of inverse fill. |

Existing radii (24 px tiles) become 28 px; `.orb` becomes a 14 px-radius square.

## Not achievable on the web

True Liquid Glass lensing (content refracted and magnified by the edge, dynamic light that follows device motion, glass that morphs between shapes, adaptive tint chosen per backdrop by the system, system haptics, the real tab bar minimise behaviour). The web can do blur, saturation, specular edges and (Chromium) a static displacement map. Safari cannot refract the backdrop at all. Treat the displacement as an enhancement.

## Performance notes (phones)

- Every `backdrop-filter` layer forces an offscreen pass. Budget: one tab bar, at most one sheet or alert, the top scroll-edge blur, plus tiles. The mockup gives tiles a light blur (16 px) for fidelity; for production set `--blur` on tiles to 0 and keep a translucent fill, or use blur only on tiles in the visible room page.
- Never nest glass in glass (inner controls are plain translucent fills). Do not animate blur radius on large areas; animate transform and opacity.
- Keep the wallpaper a static CSS gradient (no video, no large images). Avoid `will-change` except on the lifted drag tile.
- Pills and chips have no blur. The refraction filter only touches the tab bar (358 x 68 px).
- The reduce-transparency path removes all blur, which also makes it the low-power fallback (could be auto-enabled for low-end devices or `prefers-reduced-data`).

## Open questions for the owner

1. Tabs: "Meine Ansicht" is long; the mockup gives it a wider slot. Shorter label ("Ansicht")?
2. Shutter preset button label "Hitzeschutz 80 %" follows the configured default; fine for other presets such as "Lüften 20 %"?
3. Tile blur on production: keep (looks richer) or drop (cheaper)?
4. Hold-to-confirm for unlock instead of an alert, or alert only?

# Admin panel builder mockup (admin port 8820, Panels page)

`admin-builder.html` is one self-contained offline file (inline CSS and JS, fake demo names, no network). It reuses the admin tokens and form classes from `lib/web/admin-static/admin.css` (copied, Hell/Dunkel toggle in the header) and the glass look of `liquid-glass.html` for the phone preview. Design study only; nothing in the app was changed.

Frames: (1) builder overview with device pool (search, room and type chips), page tabs with draft/live badges, tile grid and live phone preview, plus keyboard alternatives ("Verschieben nach ...", arrow buttons, Alt + arrows) and an aria-live status line; (2) Rollladen tile drawer, section "Schnellaktionen" (Auf/Ab checkbox, up to 3 presets with percent and optional Lamellen, human-tap-only hint); (3) Thermostat tile drawer, section "Anzeige" (large value choice, up to 3 extras, +/- stepper on the preview); (4) validation states (static); (5) 420 px layout (static).

Interactive: pool filters, HTML5 drag and drop (pool to page, tile to tile, tile to page tab), move buttons and menu, preset add/remove and sliders, thermostat choices with the 3-extras limit, theme toggle. Static: validation frame, narrow frame, Save/Publish buttons. The floating tile above the Wohnzimmer tab is a static example of a drag in progress and disappears on the first action.

## Phone app: implemented, gaps

`lib/web/app/app.css` now follows this mockup (tokens with the old names kept as aliases, wallpaper blobs per route, glass tiles/cards/bar/sheets with specular edge, reduce-transparency and more-contrast fallbacks, shrinking tab bar via `.tb-min` on `<html>`, thermostat/shutter/scene/energy/climate layouts, Chromium-only refraction via `.refract` and `filter#lens` in `index.html`). The header shows greeting and date on Home (`app.hdr.greet.*`, `app.month.*`; English months are abbreviations because `test/i18n-test.js` rejects identical DE/EN values). Backups of the previous `app.css`/`index.html`: `docs/mockups/bak/`.

Built since (owner approved): lock confirm alert, scene confirm badge and alert, tab label "Home" (was "Start"), preset-active highlight (`data-active`), heating chip ("Heizt"/"Heating", valve > 0). Not built: Stopp button, edit-mode drag handles, kv/power tiles. Not verified in a browser: blur performance on older iPhones, iOS `:active`, `mask-composite` edge, `100lvh` wallpaper, `::backdrop` colours, bottom-sheet vs keyboard, thermostat numerals at 320-430 px, the tablet rail, refraction.
