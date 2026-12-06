// Climate pages (/climate Heizung, /shading Beschattung): weather source pickers, threshold fields, zone form, facade editor.
// textContent/createElement only; every visible text goes through t() (catalogue climate.page.*, climate.zone.*, climate.shade.*).
// The JSON textareas stay (under Erweitert) and are the base: fields the form does not know (coldBoost, ...) survive a save.
import { t, fmtNumber } from '../app/i18n.mjs';
import { fillSourceSelect } from './weather-source.mjs';
import { COMPASS, compassOf } from './compass.mjs';

const isNum = (v) => v !== '' && v != null && Number.isFinite(Number(v));
// empty or invalid number -> keep the base value
const numOr = (v, keep) => (isNum(v) ? Number(v) : keep);
const clean = (o) => { for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k]; return o; };

// true when every point is a plain `at` + level row (no time profile, no weekday filter): only those can be edited as rows
// The mode chips send the mode and NOTHING else: going live stays the confirmed checkbox + save on the Settings tab.
export function modeBody(mode) { return { mode }; }

// indices of switch points that have no time (a profile point needs none); the zone save stops on them
export function pointsWithoutTime(points) {
  return (points || []).flatMap((p, i) => (p && p.profileId === undefined && !p.at ? [i] : []));
}

export function simplePoints(points) {
  return (points || []).every((p) => p && p.profileId === undefined && p.days === undefined);
}

export function zoneToForm(zone = {}) {
  const sp = zone.setpoints || {};
  const v = (x) => (x === undefined || x === null ? '' : x);
  return {
    name: zone.name || '',
    setpointEntityIds: [...(zone.setpointEntityIds || [])],
    temperatureEntityId: zone.temperatureEntityId || '',
    comfort: v(sp.comfort), eco: v(sp.eco), away: v(sp.away),
    switchPoints: (zone.switchPoints || []).map((p) => ({ at: p.at || '', level: p.level || 'comfort' })),
    switchLocked: !simplePoints(zone.switchPoints),
    leadMin: v(zone.leadMin),
    learnLead: Boolean(zone.learnLead),
    refEntityId: (zone.reference && zone.reference.entityId) || '',
    refMaxK: v(zone.reference ? zone.reference.maxK : 2),
    refBaselineK: v(zone.reference ? zone.reference.baselineK : 0),
    refSmoothMin: v(zone.reference ? zone.reference.smoothMin : 30),
    refAlways: Boolean(zone.reference && zone.reference.always),
    windowEntityIds: [...(zone.windowEntityIds || [])],
    windowDelayMin: v(zone.windowDelayMin),
    presenceEntityId: zone.presenceEntityId || '',
    presenceTimeoutMin: v(zone.presenceTimeoutMin),
    summerLockout: zone.summerLockout !== false,
    mode: zone.mode || '',
    visibleTo: zone.visibleTo || 'household',
  };
}

// base = parsed JSON textarea, f = form values. Returns the merged zone (server validation stays the authority).
export function formToZone(base = {}, f = {}) {
  const z = { ...base };
  z.name = f.name;
  z.setpointEntityIds = f.setpointEntityIds || [];
  z.temperatureEntityId = f.temperatureEntityId || null;
  const sp = base.setpoints || {};
  z.setpoints = clean({ ...sp, comfort: numOr(f.comfort, sp.comfort), eco: numOr(f.eco, sp.eco), away: numOr(f.away, sp.away) });
  if (!f.switchLocked && simplePoints(base.switchPoints)) z.switchPoints = (f.switchPoints || []).filter((p) => p.at).map((p) => ({ at: p.at, level: p.level }));
  z.leadMin = numOr(f.leadMin, base.leadMin);
  // zones that never had the field stay without it unless it is switched on
  if (f.learnLead || 'learnLead' in base) z.learnLead = Boolean(f.learnLead);
  // reference sensor: written when chosen, cleared (null) when emptied, never added to zones that never had it
  if (f.refEntityId) {
    const r = base.reference || {};
    z.reference = { ...r, entityId: f.refEntityId, maxK: numOr(f.refMaxK, r.maxK), baselineK: numOr(f.refBaselineK, r.baselineK), smoothMin: numOr(f.refSmoothMin, r.smoothMin), always: Boolean(f.refAlways) };
  } else if ('reference' in base) z.reference = null;
  z.windowEntityIds = f.windowEntityIds || [];
  z.windowDelayMin = numOr(f.windowDelayMin, base.windowDelayMin);
  z.presenceEntityId = f.presenceEntityId || null;
  z.presenceTimeoutMin = numOr(f.presenceTimeoutMin, base.presenceTimeoutMin);
  z.summerLockout = Boolean(f.summerLockout);
  z.mode = f.mode || null;
  z.visibleTo = f.visibleTo || 'household';
  return clean(z);
}

// base = parsed #rest JSON (summer, heatExpected, coldAhead), f = {'summer.onC': '19', ...} from the plain fields.
// An empty or invalid field keeps the base value.
export function formToThresholds(base = {}, f = {}) {
  const out = {};
  for (const k of Object.keys(base)) out[k] = { ...base[k] };
  for (const [path, v] of Object.entries(f)) {
    const [a, b] = path.split('.');
    out[a] = out[a] || {};
    out[a][b] = numOr(v, out[a][b]);
  }
  return clean(out);
}

const SHADE_NUMS = ['closedLevel', 'closeAboveWm2', 'openBelowWm2', 'closeDwellMin', 'openDwellMin'];
const SUN_POS = ['downTilt', 'downClosed', 'downOpen'];
const RS_FORM = { sun: 'downTilt', heat: 'downClosed', sunGone: 'downOpen' };
const SHADE_NEW = { facadeId: '', shutterEntityIds: [], closedLevel: 80, closeAboveWm2: 250, openBelowWm2: 120, closeDwellMin: 10, openDwellMin: 20, onlyWhenWarm: true, skipOnStorm: true };

export function shadingToForm(list = []) {
  return list.map((s) => ({
    facadeId: s.facadeId || '',
    shutterEntityIds: Array.isArray(s.shutterEntityIds) ? [...s.shutterEntityIds] : [],
    group: typeof s.shutterEntityIds === 'string' ? s.shutterEntityIds : '', // a shutter group id: kept as is, not editable here
    ...Object.fromEntries(SHADE_NUMS.map((k) => [k, s[k] === undefined ? '' : s[k]])),
    onlyWhenWarm: s.onlyWhenWarm !== false, skipOnStorm: s.skipOnStorm !== false,
  }));
}

// rows are authoritative for which facades exist; per facade the base entry supplies kept values
export function formToShading(base = [], rows = []) {
  return rows.map((r) => {
    const b = base.find((x) => x.facadeId === r.facadeId) || {};
    const out = { ...b, facadeId: r.facadeId, shutterEntityIds: r.group || r.shutterEntityIds, onlyWhenWarm: Boolean(r.onlyWhenWarm), skipOnStorm: Boolean(r.skipOnStorm) };
    for (const k of SHADE_NUMS) out[k] = numOr(r[k], b[k]);
    return clean(out);
  });
}

// ---- facade editor (/shading): one row per Hausseite with its optional shading ----
// internal codes are the English compass letters; the German labels (N, NO, O, SO ...) come from the catalogue
export { COMPASS, compassOf };
export const dirLabel = (code) => t(`climate.shade.dir.${code}`);

// facades [{id, name, azimuthDeg}] + shading [{facadeId, ...}] -> editable rows (empty string = empty field)
export function facadesToForm(facades = [], shading = []) {
  return facades.map((f) => {
    const s = shading.find((x) => x.facadeId === f.id);
    const d = { ...SHADE_NEW, ...(s || {}) };
    const rso = s && s.raffstore && typeof s.raffstore === 'object' ? s.raffstore : null;
    const aw = s && s.markise && typeof s.markise === 'object' ? s.markise : null;
    return {
      id: f.id || '', name: f.name || '', deg: String(f.azimuthDeg), compass: compassOf(f.azimuthDeg),
      slope: f.slopeDeg != null ? String(f.slopeDeg) : '', // '' = vertical wall (no key is sent)
      // Awning mode: awWas = the source had the object, so switching it off must send null
      aw: Boolean(aw), awWas: Boolean(aw), awExt: aw && aw.extendedLevel != null ? aw.extendedLevel : 100, awRet: aw && aw.retractedLevel != null ? aw.retractedLevel : 0,
      awRain: aw && aw.rainEntityId ? aw.rainEntityId : '', awFrost: Boolean(aw && aw.frostIn), awNight: Boolean(aw && aw.nightIn),
      shutterEntityIds: s && Array.isArray(s.shutterEntityIds) ? [...s.shutterEntityIds] : [],
      group: s && typeof s.shutterEntityIds === 'string' ? s.shutterEntityIds : '',
      ...Object.fromEntries(SHADE_NUMS.map((k) => [k, d[k]])),
      onlyWhenWarm: d.onlyWhenWarm !== false, skipOnStorm: d.skipOnStorm !== false,
      closedTilt: s && s.closedTilt != null ? s.closedTilt : '', openTilt: s && s.openTilt != null ? s.openTilt : '',
      // Raffstore mode: rsWas = the source had the object, so switching it off must send null (else saving would keep the old mode)
      rs: Boolean(rso), rsWas: Boolean(rso), rsTiltPct: rso && rso.tiltPct != null ? rso.tiltPct : (s && s.closedTilt != null ? s.closedTilt : 60),
      rsSun: rso ? rso.sun : RS_FORM.sun, rsHeat: rso ? rso.heat : RS_FORM.heat, rsSunGone: rso ? rso.sunGone : RS_FORM.sunGone,
      rsStormUp: rso ? rso.stormUp !== false : true, rsFrostUp: rso ? rso.frostUp !== false : true,
    };
  });
}

// rows -> body of PUT /api/v1/climate/facades. A row without shutters is a facade without shading (shading: null).
// The id is only sent for existing rows; the server derives it from the name for new ones.
export function formToFacades(rows = []) {
  return rows.map((r) => {
    const has = Boolean(r.group) || (r.shutterEntityIds || []).length > 0;
    const f = { name: String(r.name || '').trim(), azimuthDeg: numOr(r.deg, COMPASS[r.compass]) };
    if (r.id) f.id = r.id;
    if (isNum(r.slope)) f.slopeDeg = Number(r.slope);
    f.shading = has ? clean({
      shutterEntityIds: r.group || r.shutterEntityIds,
      ...Object.fromEntries(SHADE_NUMS.map((k) => [k, numOr(r[k], undefined)])),
      onlyWhenWarm: Boolean(r.onlyWhenWarm), skipOnStorm: Boolean(r.skipOnStorm),
      closedTilt: r.rs || r.aw ? null : numOr(r.closedTilt, null), openTilt: r.rs || r.aw ? null : numOr(r.openTilt, null),
      markise: r.aw ? { extendedLevel: numOr(r.awExt, 100), retractedLevel: numOr(r.awRet, 0), frostIn: Boolean(r.awFrost), nightIn: Boolean(r.awNight), rainEntityId: r.awRain || null } : (r.awWas ? null : undefined),
      raffstore: r.aw ? (r.rsWas ? null : undefined) : r.rs ? { tiltPct: numOr(r.rsTiltPct, 60), sun: r.rsSun, heat: r.rsHeat, sunGone: r.rsSunGone, stormUp: Boolean(r.rsStormUp), frostUp: Boolean(r.rsFrostUp) } : (r.rsWas ? null : undefined),
    }) : null;
    return clean(f);
  });
}

// one line for the editor: what a Raffstore-mode row does (pure, row = form row)
export function raffstoreSummary(r) {
  const tilt = numOr(r.rsTiltPct, 60);
  const pos = (k) => t(`climate.shade.pos.${k}`, { tilt });
  const warn = r.rsStormUp && r.rsFrostUp ? 'Both' : r.rsStormUp ? 'Storm' : r.rsFrostUp ? 'Frost' : 'None';
  return t('climate.shade.rs.summary', { sun: pos(r.rsSun), heat: pos(r.rsHeat), gone: pos(r.rsSunGone), warn: t(`climate.shade.rs.warn${warn}`) });
}

// the editor's sentence (clearer than raffstoreSummary, which a test pins): what each situation does to the blind
export function raffstoreSentence(r) {
  const tilt = numOr(r.rsTiltPct, 60);
  const pos = (k) => t(k === 'up' ? 'climate.shade.rs.opt.up' : `climate.shade.rs.opt.${k}`, { tilt });
  const warn = r.rsStormUp && r.rsFrostUp ? 'Both' : r.rsStormUp ? 'Storm' : r.rsFrostUp ? 'Frost' : 'None';
  return t('climate.shade.rs.sentence', { sun: pos(r.rsSun), heat: pos(r.rsHeat), gone: pos(r.rsSunGone), warn: t(`climate.shade.rs.sWarn${warn}`) });
}

// one line for the editor: what an awning row does (pure, row = form row)
export function awningSummary(r) {
  const on = (b) => t(b ? 'climate.shade.aw.yes' : 'climate.shade.aw.no');
  return t('climate.shade.aw.summary', { ext: numOr(r.awExt, 100), ret: numOr(r.awRet, 0), frost: on(r.awFrost), night: on(r.awNight), rain: r.awRain ? on(true) : on(false) });
}

// entities as /api/v1/entities returns them: a shutter that reports a slat position has state.attrs.tilt
export function hasTilt(entities = [], ids = []) {
  return ids.some((id) => { const e = entities.find((x) => x.id === id); return Boolean(e && e.state && e.state.attrs && e.state.attrs.tilt !== undefined); });
}

// ---- browser part ----
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };

async function init() {
  // dynamic: ui.mjs needs the browser's /app/ paths, and tests import this file under node
  const ui = await import('./ui.mjs');
  await ui.loadLang();
  const $ = (sel) => document.querySelector(sel);
  for (const ta of document.querySelectorAll('textarea[data-json]')) ta.value = ta.dataset.json;
  async function api(method, url, body) {
    const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    if (r.status === 401) { location.reload(); return null; }
    return { ok: r.ok, data: await r.json().catch(() => ({})) };
  }
  const say = (text) => { $('#msg').textContent = text; };
  const fail = (r) => { if (r) say(ui.explain(r.data)); };
  let entities = [];
  let zoneId = null;
  const label = (e) => e.alias || e.name || e.id;
  const of = (...caps) => entities.filter((e) => caps.includes(e.capability));
  // options for a list of entities; a current value that is not in the list stays selectable (never dropped silently)
  const fill = (sel, list, current, empty) => {
    sel.textContent = '';
    if (empty !== undefined) sel.append(new Option(empty, ''));
    const ids = new Set(list.map((e) => e.id));
    for (const e of list) sel.append(new Option(e.room ? `${label(e)} (${e.room})` : label(e), e.id));
    for (const id of [].concat(current || [])) if (id && !ids.has(id)) sel.append(new Option(id, id));
    const cur = [].concat(current || []);
    for (const o of sel.options) o.selected = cur.includes(o.value);
  };
  const field = (text, input, cls = '', hint = '') => (input.type === 'checkbox'
    ? el('label', { className: 'field field-inline ' + cls }, input, ' ' + text, hint ? el('span', { className: 'hint', textContent: hint }) : '')
    : el('label', { className: ('field ' + cls).trim() }, el('span', { textContent: text }), input, hint ? el('span', { className: 'hint', textContent: hint }) : ''));
  const fsec = (title, ...kids) => el('div', { className: 'fsec' }, el('h3', { textContent: title }), ...kids);
  const grid = (...kids) => el('div', { className: 'fgrid' }, ...kids);
  const numIn = (min, max, step) => el('input', { type: 'number', min, max, step });
  const sel = (s) => [...s.selectedOptions].map((o) => o.value);
  const zoneBox = $('#zone-form');
  const shadeBox = $('#shading-form');

  // ---- zone form (/climate)
  const zf = {
    name: el('input', { type: 'text', maxLength: 80 }),
    setpointEntityIds: el('select', { multiple: true, size: 4 }),
    temperatureEntityId: el('select'),
    comfort: numIn(5, 30, 0.5), eco: numIn(5, 30, 0.5), away: numIn(5, 30, 0.5),
    leadMin: numIn(0, 240, 1),
    learnLead: el('input', { type: 'checkbox' }),
    refEntityId: el('select'),
    refMaxK: el('input', { type: 'number', min: 0, max: 6, step: 0.5 }),
    refBaselineK: el('input', { type: 'number', min: -10, max: 10, step: 0.5 }),
    refSmoothMin: el('input', { type: 'number', min: 0, max: 240, step: 5 }),
    refAlways: el('input', { type: 'checkbox' }),
    windowEntityIds: el('select', { multiple: true, size: 4 }),
    windowDelayMin: numIn(0, 120, 1),
    presenceEntityId: el('select'),
    presenceTimeoutMin: numIn(1, 1440, 1),
    summerLockout: el('input', { type: 'checkbox' }),
    mode: el('select', {}, new Option(t('climate.zone.follow'), ''), new Option(t('climate.page.mode.comfort'), 'comfort'), new Option(t('climate.page.mode.eco'), 'eco'), new Option(t('climate.page.mode.away'), 'away')),
    // stored values stay household/admin; guests are no option for zones. Same labels as the server-side whoCanSee helper.
    visibleTo: el('select', {}, new Option(t('shell.who.household'), 'household'), new Option(t('shell.who.admins'), 'admin')),
  };
  const pointsBox = el('div', { className: 'stack' });
  const pointsNote = el('p', { className: 'hint', textContent: t('climate.zone.profileNote'), hidden: true });
  for (const [k, c] of Object.entries(zf)) c.dataset.path = k; // markField finds the control of a server error by its field name
  let points = [];
  let locked = false;
  const addPoint = el('button', { type: 'button', textContent: t('climate.zone.addPoint') });
  const renderPoints = () => {
    pointsBox.textContent = '';
    points.forEach((p, i) => {
      const at = el('input', { type: 'time', value: p.at, disabled: locked, ariaLabel: t('climate.zone.pointTime', { n: i + 1 }) });
      at.dataset.path = `switchPoints.${i}.at`;
      at.addEventListener('input', () => { p.at = at.value; });
      const lv = el('select', { disabled: locked, ariaLabel: t('climate.zone.pointLevel', { n: i + 1 }) }, new Option(t('climate.page.mode.comfort'), 'comfort'), new Option(t('climate.page.mode.eco'), 'eco'));
      lv.value = p.level;
      lv.addEventListener('change', () => { p.level = lv.value; });
      const rm = el('button', { type: 'button', textContent: t('climate.zone.remove'), disabled: locked });
      rm.addEventListener('click', () => { points.splice(i, 1); renderPoints(); });
      pointsBox.append(el('div', { className: 'inline-pair' }, at, lv, rm));
    });
    addPoint.disabled = locked;
  };
  addPoint.addEventListener('click', () => { points.push({ at: '', level: 'comfort' }); renderPoints(); });

  // learned lead line + reset button; lead = zonesView().lead of the zone being edited (none for a new zone)
  const learnLine = el('p', { className: 'hint', hidden: true });
  const learnReset = el('button', { type: 'button', textContent: t('climate.zone.learnReset'), hidden: true });
  const showLead = (lead, learnOn) => {
    learnLine.hidden = learnReset.hidden = !lead || !zoneId;
    if (!lead) return;
    const parts = [lead.rateKh !== null && lead.learnedMin !== null
      ? t('climate.zone.learned', { rate: String(lead.rateKh).replace('.', ','), n: lead.n, min: lead.learnedMin })
      : t('climate.zone.learning', { n: lead.n, need: lead.need })];
    if (lead.needOutdoor) parts.push(t('climate.zone.learnNeedOutdoor'));
    if (learnOn && lead.capMin === 0) parts.push(t('climate.zone.learnCapZero'));
    learnLine.textContent = parts.join(' ');
  };
  let curLead = null;
  zf.learnLead.addEventListener('change', () => showLead(curLead, zf.learnLead.checked));
  learnReset.addEventListener('click', async () => {
    if (!zoneId || !confirm(t('climate.zone.learnResetConfirm'))) return;
    const r = await api('POST', '/api/v1/climate/zones/' + encodeURIComponent(zoneId) + '/learn/reset');
    if (!r || !r.ok) { fail(r); return; }
    curLead = ((r.data.zones || []).find((x) => x.id === zoneId) || {}).lead || null;
    showLead(curLead, zf.learnLead.checked);
    say(t('climate.zone.learnResetDone'));
  });

  const fillZone = (zone, lead = null) => {
    const f = zoneToForm(zone);
    zf.name.value = f.name;
    fill(zf.setpointEntityIds, of('setpoint'), f.setpointEntityIds);
    fill(zf.temperatureEntityId, of('temperature'), f.temperatureEntityId, t('climate.zone.none'));
    for (const k of ['comfort', 'eco', 'away', 'leadMin', 'windowDelayMin', 'presenceTimeoutMin']) zf[k].value = f[k];
    fill(zf.refEntityId, of('temperature'), f.refEntityId, t('climate.zone.none'));
    zf.refMaxK.value = f.refMaxK; zf.refBaselineK.value = f.refBaselineK; zf.refSmoothMin.value = f.refSmoothMin; zf.refAlways.checked = f.refAlways;
    fill(zf.windowEntityIds, of('contact'), f.windowEntityIds);
    fill(zf.presenceEntityId, of('presence', 'motion', 'switch'), f.presenceEntityId, t('climate.zone.none'));
    zf.learnLead.checked = f.learnLead;
    curLead = lead;
    showLead(lead, f.learnLead);
    zf.summerLockout.checked = f.summerLockout;
    zf.mode.value = f.mode;
    zf.visibleTo.value = f.visibleTo;
    points = f.switchPoints;
    locked = f.switchLocked;
    pointsNote.hidden = !locked;
    renderPoints();
  };
  const readZone = () => ({
    name: zf.name.value, setpointEntityIds: sel(zf.setpointEntityIds), temperatureEntityId: zf.temperatureEntityId.value,
    comfort: zf.comfort.value, eco: zf.eco.value, away: zf.away.value,
    switchPoints: points, switchLocked: locked,
    leadMin: zf.leadMin.value, learnLead: zf.learnLead.checked,
    refEntityId: zf.refEntityId.value, refMaxK: zf.refMaxK.value, refBaselineK: zf.refBaselineK.value, refSmoothMin: zf.refSmoothMin.value, refAlways: zf.refAlways.checked,
    windowEntityIds: sel(zf.windowEntityIds), windowDelayMin: zf.windowDelayMin.value,
    presenceEntityId: zf.presenceEntityId.value, presenceTimeoutMin: zf.presenceTimeoutMin.value,
    summerLockout: zf.summerLockout.checked, mode: zf.mode.value, visibleTo: zf.visibleTo.value,
  });
  if (zoneBox) {
    zoneBox.append(
      fsec(t('climate.zone.basics'), grid(
        field(t('climate.zone.name'), zf.name, 'span2'), field(t('climate.zone.tempSensor'), zf.temperatureEntityId),
        field(t('climate.zone.thermostats'), zf.setpointEntityIds, 'span-all'),
        field(t('climate.zone.comfort'), zf.comfort), field(t('climate.zone.eco'), zf.eco), field(t('climate.zone.away'), zf.away),
        field(t('climate.zone.mode'), zf.mode, '', t('climate.zone.modeHint')), field(t('who.label'), zf.visibleTo))),
      fsec(t('climate.zone.schedule'),
        el('p', { className: 'hint', textContent: t('climate.zone.scheduleHint') }), pointsNote, pointsBox,
        el('div', { className: 'actions plain' }, addPoint),
        grid(field(t('climate.zone.lead'), zf.leadMin, '', t('climate.zone.leadHint')),
          field(t('climate.zone.learnLead'), zf.learnLead, '', t('climate.zone.learnLeadHint'))),
        learnLine, el('div', { className: 'actions plain' }, learnReset)),
      fsec(t('climate.zone.refSection'),
        el('p', { className: 'hint', textContent: t('climate.zone.refHint') }),
        grid(field(t('climate.zone.ref'), zf.refEntityId, 'span2'), field(t('climate.zone.refMaxK'), zf.refMaxK),
          field(t('climate.zone.refBaselineK'), zf.refBaselineK, '', t('climate.zone.refBaselineHint')), field(t('climate.zone.refSmooth'), zf.refSmoothMin),
          field(t('climate.zone.refAlways'), zf.refAlways, '', t('climate.zone.refAlwaysHint')))),
      fsec(t('climate.zone.windowsPresence'), grid(
        field(t('climate.zone.windows'), zf.windowEntityIds, 'span2'), field(t('climate.zone.windowDelay'), zf.windowDelayMin, '', t('climate.zone.windowDelayHint')),
        field(t('climate.zone.presence'), zf.presenceEntityId, 'span2'), field(t('climate.zone.presenceTimeout'), zf.presenceTimeoutMin, '', t('climate.zone.presenceHint')),
        field(t('climate.zone.summerLockout'), zf.summerLockout, '', t('climate.zone.summerHint')))));
  }

  // ---- facade editor (/shading)
  let rows = [];
  const showEditor = () => {
    const empty = $('#shading-empty');
    if (empty) empty.hidden = true;
    const bar = $('#facade-actions');
    if (bar) bar.hidden = false;
  };
  const newRow = () => facadesToForm([{ id: '', name: '', azimuthDeg: COMPASS.S }], [])[0];
  const renderRows = () => {
    shadeBox.textContent = '';
    rows.forEach((r, i) => {
      const nameIn = el('input', { type: 'text', maxLength: 80, value: r.name });
      nameIn.addEventListener('input', () => { r.name = nameIn.value; r.open = true; });
      const dir = el('select', {}, new Option(t('climate.shade.dirCustom'), ''), ...Object.keys(COMPASS).map((c) => new Option(dirLabel(c), c)));
      dir.value = r.compass;
      const deg = numIn(0, 360, 1);
      deg.value = r.deg;
      dir.addEventListener('change', () => { r.compass = dir.value; if (dir.value) { r.deg = String(COMPASS[dir.value]); deg.value = r.deg; } });
      deg.addEventListener('input', () => { r.deg = deg.value; r.compass = compassOf(deg.value); dir.value = r.compass; });
      const slope = numIn(0, 90, 1);
      slope.value = r.slope;
      slope.addEventListener('input', () => { r.slope = slope.value; });
      const inputs = {};
      const shutters = el('select', { multiple: true, size: 10, disabled: Boolean(r.group) });
      fill(shutters, of('shutter'), r.shutterEntityIds);
      const n = (k, text, hint) => { const x = numIn(0, 2000, 1); inputs[k] = x; x.value = r[k]; x.addEventListener('input', () => { r[k] = x.value; }); return field(text, x, '', hint); };
      const cb = (k, text, hint) => { const x = el('input', { type: 'checkbox', checked: r[k] }); x.addEventListener('change', () => { r[k] = x.checked; }); return field(text, x, '', hint); };
      const tilt = (k, text) => { const x = numIn(0, 100, 1); x.value = r[k]; x.addEventListener('input', () => { r[k] = x.value; }); return field(text, x); };
      const legacyTilt = el('div', { className: 'fgrid' }, tilt('closedTilt', t('climate.shade.closedTilt')), tilt('openTilt', t('climate.shade.openTilt')), el('p', { className: 'hint span-all', textContent: t('climate.shade.tiltHint') }));
      // Raffstore mode: fixed positions; closedLevel and the legacy tilt fields are ignored while it is on
      const rsOn = el('input', { type: 'checkbox', checked: r.rs });
      const rsTilt = numIn(0, 100, 1); rsTilt.value = r.rsTiltPct;
      rsTilt.addEventListener('input', () => { r.rsTiltPct = rsTilt.value; syncTilt(); });
      const posSel = (k, list) => { const x = el('select', {}, ...list.map((p) => new Option(t(`climate.shade.rs.opt.${p}`, { tilt: numOr(r.rsTiltPct, 60) }), p))); x.value = r[k]; x.addEventListener('change', () => { r[k] = x.value; syncTilt(); }); return x; };
      const flag = (k, text) => { const x = el('input', { type: 'checkbox', checked: r[k] }); x.addEventListener('change', () => { r[k] = x.checked; syncTilt(); }); return field(text, x); };
      const rsSummary = el('p', { className: 'hint span-all' });
      const tiltSame = el('p', { className: 'hint span-all', textContent: t('climate.shade.rs.tiltSame') });
      const rsFields = el('div', { className: 'fgrid' }, field(t('climate.shade.rs.tiltPct'), rsTilt, '', t('climate.shade.rs.tiltHint')), tiltSame, field(t('climate.shade.rs.sun'), posSel('rsSun', SUN_POS)),
        field(t('climate.shade.rs.heat'), posSel('rsHeat', SUN_POS), '', t('climate.shade.rs.heatHint')), field(t('climate.shade.rs.sunGone'), posSel('rsSunGone', ['up', 'downOpen'])),
        flag('rsStormUp', t('climate.shade.rs.stormUp')), flag('rsFrostUp', t('climate.shade.rs.frostUp')), rsSummary);
      const rsBox = fsec(t('climate.shade.rs.title'), grid(field(t('climate.shade.rs.use'), rsOn, 'span-all', t('climate.shade.rs.useHint'))), rsFields);
      const syncTilt = () => {
        const tiltable = hasTilt(entities, r.shutterEntityIds) || r.group;
        rsBox.hidden = r.aw || !(tiltable || r.rs || r.closedTilt !== '' || r.openTilt !== '');
        rsFields.hidden = !r.rs;
        legacyTilt.hidden = r.rs || r.aw || !(tiltable || r.closedTilt !== '' || r.openTilt !== '');
        awFields.hidden = !r.aw;
        if (r.aw) awSummary.textContent = awningSummary(r);
        if (inputs.closedLevel) inputs.closedLevel.disabled = r.rs || r.aw;
        if (r.rs) rsSummary.textContent = raffstoreSentence(r);
        tiltSame.hidden = numOr(r.rsTiltPct, 60) !== 100;
      };
      // Awning mode: extended/retracted levels, optional rain sensor, frost and sunset; excludes Raffstore mode and closedLevel
      const awOn = el('input', { type: 'checkbox', checked: r.aw });
      const awNum = (k) => { const x = numIn(0, 100, 1); x.value = r[k]; x.addEventListener('input', () => { r[k] = x.value; syncTilt(); }); return x; };
      const awRain = el('select', {});
      fill(awRain, of('rain'), r.awRain, t('climate.shade.aw.rainNone'));
      awRain.addEventListener('change', () => { r.awRain = awRain.value; syncTilt(); });
      const awFlag = (k, text) => { const x = el('input', { type: 'checkbox', checked: r[k] }); x.addEventListener('change', () => { r[k] = x.checked; syncTilt(); }); return field(text, x); };
      const awSummary = el('p', { className: 'hint span-all' });
      const awFields = el('div', { className: 'fgrid' }, field(t('climate.shade.aw.extended'), awNum('awExt')), field(t('climate.shade.aw.retracted'), awNum('awRet')),
        el('p', { className: 'hint span-all', textContent: t('climate.shade.aw.dirHint') }), field(t('climate.shade.aw.rain'), awRain),
        awFlag('awFrost', t('climate.shade.aw.frostIn')), awFlag('awNight', t('climate.shade.aw.nightIn')),
        el('p', { className: 'hint span-all', textContent: t('climate.shade.aw.firstHint') }), awSummary);
      const awBox = fsec(t('climate.shade.aw.title'), grid(field(t('climate.shade.aw.use'), awOn, 'span-all', t('climate.shade.aw.useHint'))), awFields);
      awOn.addEventListener('change', () => {
        r.aw = awOn.checked;
        if (r.aw) { r.rs = false; rsOn.checked = false; if (!r.awWas && r.closeAboveWm2 === 250 && r.openBelowWm2 === 120 && r.closeDwellMin === 10 && r.openDwellMin === 20) { Object.assign(r, { closeAboveWm2: 150, openBelowWm2: 80, closeDwellMin: 5, openDwellMin: 20 }); for (const k of ['closeAboveWm2', 'openBelowWm2', 'closeDwellMin', 'openDwellMin']) if (inputs[k]) inputs[k].value = r[k]; } }
        syncTilt();
      });
      rsOn.addEventListener('change', () => { r.rs = rsOn.checked; if (r.rs) { r.aw = false; awOn.checked = false; } syncTilt(); });
      shutters.addEventListener('change', () => { r.shutterEntityIds = sel(shutters); syncTilt(); });
      queueMicrotask(syncTilt); // after the row is built (inputs.closedLevel exists)
      const rm = el('button', { type: 'button', textContent: t('climate.shade.remove') });
      rm.addEventListener('click', () => { if (!confirm(t('climate.shade.confirmRemove', { name: r.name }))) return; rows.splice(i, 1); renderRows(); });
      shadeBox.append(el('details', { className: 'facade', open: !r.name || r.open === true }, el('summary', { textContent: r.name || t('climate.shade.legendNew') }),
        grid(field(t('climate.shade.name'), nameIn, 'span2', t('climate.shade.nameHint')), field(t('climate.shade.dir'), dir, '', t('climate.shade.dirHint')), field(t('climate.shade.deg'), deg, '', t('climate.shade.degHint')), field(t('climate.shade.slope'), slope, '', t('climate.shade.slopeHint')),
          r.group ? el('p', { className: 'hint span-all', textContent: t('climate.shade.group', { group: r.group }) }) : field(t('climate.shade.shutters'), shutters, 'span-all', t('climate.shade.shuttersHint')),
          n('closedLevel', t('climate.shade.closedLevel')), n('closeAboveWm2', t('climate.shade.closeAbove'), t('climate.shade.closeHint')), n('openBelowWm2', t('climate.shade.openBelow'), t('climate.shade.openHint')),
          n('closeDwellMin', t('climate.shade.closeDwell'), t('climate.shade.dwellHint')), n('openDwellMin', t('climate.shade.openDwell')),
          cb('onlyWhenWarm', t('climate.shade.onlyWarm'), t('climate.shade.warmHint')), cb('skipOnStorm', t('climate.shade.skipStorm'))),
        legacyTilt, rsBox, awBox,
        el('div', { className: 'actions plain' }, rm)));
    });
  };
  const addRow = () => { rows.push(newRow()); showEditor(); renderRows(); };

  // ---- load: entities fill the pickers, the editor and the zone form
  (async () => {
    for (const s of document.querySelectorAll('select[data-input]')) {
      let groups = [];
      try { groups = JSON.parse(s.dataset.groups); } catch { /* empty picker */ }
      fillSourceSelect(s, { groups, selected: s.dataset.value || null }, { t, fmtNumber });
    }
    const r = await api('GET', '/api/v1/entities');
    entities = ((r && r.data) || []).filter((e) => e.present);
    if (zoneBox) { try { fillZone(JSON.parse($('#zone-json').value)); } catch { fillZone({}); } }
    if (shadeBox) {
      let d = {};
      try { d = JSON.parse(shadeBox.dataset.facades); } catch { /* empty editor */ }
      rows = facadesToForm(d.facades || [], d.shading || []);
      renderRows();
    }
  })();

  // ---- /climate handlers
  if ($('#save')) {
    const syncFields = () => {
      let rest = {};
      try { rest = JSON.parse($('#rest').value); } catch { return; }
      for (const i of document.querySelectorAll('input[data-th]')) { const [a, b] = i.dataset.th.split('.'); if (rest[a] && rest[a][b] !== undefined) i.value = rest[a][b]; }
    };
    $('#rest').addEventListener('change', syncFields);
    if (zoneBox) $('#zone-json').addEventListener('change', () => { try { fillZone(JSON.parse($('#zone-json').value)); } catch { /* invalid JSON stays in the box until saved */ } });
    const saveSources = async () => {
      let rest;
      try { rest = JSON.parse($('#rest').value); } catch { say(t('climate.page.jsonInvalid')); return; }
      const f = {};
      for (const i of document.querySelectorAll('input[data-th]')) f[i.dataset.th] = i.value;
      const inputs = {};
      for (const s of document.querySelectorAll('select[data-input]')) inputs[s.dataset.input] = s.value || null;
      const r = await api('PUT', '/api/v1/climate/settings', { ...formToThresholds(rest, f), inputs });
      if (r && r.ok) location.reload(); else fail(r);
    };
    $('#save').addEventListener('click', saveSources);
    $('#save-th').addEventListener('click', saveSources);
    const live = $('#g-enabled');
    $('#g-save').addEventListener('click', async () => {
      // going live is an explicit, confirmed step; switching back to test mode needs no confirmation
      if (live.checked && !live.defaultChecked && !confirm(live.dataset.confirm)) { live.checked = false; return; }
      const r = await api('PUT', '/api/v1/climate/settings', { mode: $('#g-mode').value, enabled: live.checked });
      if (r && r.ok) location.reload(); else fail(r);
    });
    // tabs: the server renders every panel (no JS = the old long page); here the inactive ones are hidden. Deep link: #tab=overview|zones|weather|settings
    const tabs = [...document.querySelectorAll('#ctabs [role=tab]')];
    if (tabs.length) {
      $('#ctabs').hidden = false;
      const show = (k, focusLive) => {
        const name = tabs.some((b) => b.dataset.tab === k) ? k : 'overview';
        for (const b of tabs) { const on = b.dataset.tab === name; b.setAttribute('aria-selected', String(on)); b.tabIndex = on ? 0 : -1; }
        for (const p of document.querySelectorAll('[data-panel]')) p.hidden = p.dataset.panel !== name;
        if (focusLive && name === 'settings') live.focus();
      };
      const fromHash = (focusLive) => show((/^#tab=(\w+)/.exec(location.hash) || [])[1], focusLive);
      for (const b of tabs) b.addEventListener('click', () => { history.replaceState(null, '', '#tab=' + b.dataset.tab); show(b.dataset.tab); });
      $('#ctabs').addEventListener('keydown', (ev) => {
        const i = tabs.indexOf(document.activeElement);
        if (i < 0 || !['ArrowLeft', 'ArrowRight'].includes(ev.key)) return;
        const nb = tabs[(i + (ev.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
        nb.focus(); nb.click();
      });
      addEventListener('hashchange', () => fromHash(true));
      fromHash(true);
    }
    for (const b of document.querySelectorAll('#mode-chips [data-mode]')) {
      b.addEventListener('click', async () => {
        const r = await api('PUT', '/api/v1/climate/settings', modeBody(b.dataset.mode));
        if (r && r.ok) location.reload(); else fail(r);
      });
    }
    $('#evaluate').addEventListener('click', async () => { const r = await api('POST', '/api/v1/climate/evaluate'); if (r && r.ok) location.reload(); });
    $('#zone-save').addEventListener('click', async () => {
      let base;
      try { base = JSON.parse($('#zone-json').value); } catch { say(t('climate.page.jsonInvalid')); return; }
      if (zoneBox) {
        ui.clearFields(zoneBox);
        const [miss] = pointsWithoutTime(points);
        if (miss !== undefined) { say(t('climate.zone.err.pointTime')); ui.markField(zoneBox, `switchPoints.${miss}.at`, t('climate.zone.err.pointTime')); return; }
      }
      const body = zoneBox ? formToZone(base, readZone()) : base;
      $('#zone-json').value = JSON.stringify(body, null, 2);
      const r = zoneId ? await api('PUT', '/api/v1/climate/zones/' + encodeURIComponent(zoneId), body) : await api('POST', '/api/v1/climate/zones', body);
      if (r && r.ok) location.reload();
      else { fail(r); if (r && zoneBox && r.data.path) ui.markField(zoneBox, String(r.data.path).replace(/\[(\d+)\]/g, '.$1'), r.data.error || ''); }
    });
    document.addEventListener('click', async (ev) => {
      const b = ev.target.closest('button');
      if (!b) return;
      if (b.dataset.edit) {
        const r = await api('GET', '/api/v1/climate/zones');
        const z = r && r.ok && r.data.find((x) => x.id === b.dataset.edit);
        if (!z) return;
        zoneId = z.id;
        const { id, position, ...fields } = z;
        $('#zone-json').value = JSON.stringify(fields, null, 2);
        if (zoneBox) {
          const full = await api('GET', '/api/v1/climate');
          fillZone(fields, (full && full.ok && (full.data.zones.find((x) => x.id === z.id) || {}).lead) || null);
        }
        $('#zone-id').textContent = t('climate.zone.editing', { name: z.name });
      } else if (b.dataset.resume) {
        const r = await api('POST', '/api/v1/climate/zones/' + encodeURIComponent(b.dataset.resume) + '/resume');
        if (r && r.ok) location.reload(); else fail(r);
      } else if (b.dataset.del) {
        if (!confirm(t('climate.zone.confirmDelete'))) return;
        const r = await api('DELETE', '/api/v1/climate/zones/' + encodeURIComponent(b.dataset.del));
        if (r && r.ok) location.reload(); else fail(r);
      }
    });
  }

  // ---- /shading handlers
  if (shadeBox) {
    const first = $('#facade-first');
    if (first) first.addEventListener('click', addRow);
    $('#facade-add').addEventListener('click', addRow);
    $('#facade-save').addEventListener('click', async () => {
      if (rows.some((r) => !String(r.name).trim())) { say(t('climate.shade.nameRequired')); return; }
      const r = await api('PUT', '/api/v1/climate/facades', formToFacades(rows));
      if (r && r.ok) location.reload(); else fail(r);
    });
    const shadingCall = async (method, url, body) => {
      $('#shading-errors').textContent = '';
      const r = await api(method, url, body);
      if (r && r.ok) location.reload(); else if (r) $('#shading-errors').textContent = ui.explain(r.data);
    };
    document.querySelectorAll('input[data-auto]').forEach((cb) => cb.addEventListener('change', async () => {
      const r = await api('POST', '/api/v1/climate/shading/enabled', { facadeId: cb.dataset.auto, enabled: cb.checked });
      if (r && r.ok) location.reload(); else { cb.checked = !cb.checked; if (r) $('#shading-errors').textContent = ui.explain(r.data); }
    }));
    const jsonBox = $('#shading-json');
    if (jsonBox) {
      $('#shading-save').addEventListener('click', () => {
        let body;
        try { body = JSON.parse(jsonBox.value); } catch { $('#shading-errors').textContent = t('climate.page.jsonInvalid'); return; }
        shadingCall('PUT', '/api/v1/climate/shading', body);
      });
      $('#shading-regen').addEventListener('click', () => shadingCall('POST', '/api/v1/climate/shading/regenerate'));
    }
  }
}

if (typeof document !== 'undefined') init();
