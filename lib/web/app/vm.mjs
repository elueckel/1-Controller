// Pure view-model helpers for the user app; runs in the browser and in node tests. No DOM here.
// model = GET /api/v1/app/model; states = {tileId: state} built from SSE snapshot/tile events.
// Texts go through t() of ./i18n.mjs (module state set by app.mjs at boot), so this stays free of the DOM.
import { t, fmtNumber, fmtTime, fmtDate, fmtAgo } from './i18n.mjs';

// The last tile stretches over the rest of its row (2 columns on a phone, 3 on a tablet).
export const spanFor = (i, n, cols = 2) => (n % cols !== 0 && i === n - 1 ? cols - (n % cols) + 1 : 1);
// Per-tile sizes: 'full' takes a whole row, 'half' one column; an unfinished row is filled by its last tile only if that one is
// auto (no size) and not a spacer. Without sizes and spacers it equals spanFor. ponytail: spanFor stays for its pinned callers.
export function spansFor(tiles, cols = 2) {
  const out = [];
  let pos = 0;
  let last = -1;
  const close = () => { if (pos && last >= 0 && !tiles[last].size && tiles[last].kind !== 'spacer') out[last] += cols - pos; pos = 0; last = -1; };
  tiles.forEach((x, i) => {
    if (x.size === 'full') { close(); out.push(cols); return; }
    out.push(1); last = i;
    if (++pos === cols) { pos = 0; last = -1; }
  });
  close();
  return out;
}
export const colsFor = (wide) => (wide ? 3 : 2);
export const greetingKey = (h) => (h >= 5 && h < 11 ? 'morning' : h >= 11 && h < 18 ? 'day' : h >= 18 && h < 22 ? 'evening' : 'night');
export const glassOn = (v) => v !== 'off';
export const nextTheme = (t) => (t === 'dark' ? 'light' : 'dark');
export const backoffMs = (n) => Math.min(30000, 1000 * 2 ** n);
// Sort prefix ("1 Wohnzimmer") is for the admin's order only; the app shows the name without it. A name that is only digits plus
// a letter after the space. A name without one ("1 2", "7") stays as it is.
export const shownName = (s) => (typeof s === 'string' ? s.replace(/^\d{1,3}\s+(?=\p{L})/u, '') : s);
// room lists: if stripping would make two rooms look the same, both keep the full name
const shownNames = (names) => { const s = names.map(shownName); return names.map((n, i) => (s.filter((x) => x === s[i]).length > 1 ? n : s[i])); };
export const shutterOpenPct = (v) => Math.round((1 - Math.min(1, Math.max(0, Number(v) || 0))) * 100); // 0 = open, 1 = closed

// ponytail: no longer used by the app (a locked lock now opens a confirm dialog, see app.mjs onPress); kept exported because it is tested. Unlocking needs a second tap within 4 s. armedAt: ms of the first tap or null. -> {send, armedAt}
export function lockTapState(armedAt, now, locked) {
  if (!locked) return { send: true, armedAt: null };
  if (armedAt != null && now - armedAt <= 4000) return { send: true, armedAt: null };
  return { send: false, armedAt: now };
}

export function allTiles(model) {
  const seen = new Map();
  for (const p of model.panels) for (const t of [...p.values, ...p.tiles]) if (t.kind !== 'spacer' && !seen.has(t.id)) seen.set(t.id, t);
  for (const t of [...model.scenes, ...(model.automations || [])]) if (!seen.has(t.id)) seen.set(t.id, t);
  return [...seen.values()];
}

export function toneOf(tile, state) {
  if (!state || state.available === false) return 'idle';
  if (tile.kind === 'setpoint') return 'cool';
  return state.on === true ? tile.tone : 'idle';
}

export const lightTilesOn = (model, states) => allTiles(model)
  .filter((t) => t.icon === 'light' && (t.kind === 'toggle' || t.kind === 'level') && states[t.id] && states[t.id].on === true);
export const lightsOn = (model, states) => lightTilesOn(model, states).length;

export const applySnapshot = (states, snap) => Object.fromEntries(snap.tiles.map((s) => [s.id, s])); // snapshot replaces everything
export const applyTile = (states, tile) => ({ ...states, [tile.id]: tile });

const shutterLike = (tile) => tile.icon === 'blind' || Boolean(tile.shutter); // the icon is decoration; the server sends shutter config for every shutter toggle/level tile
// Blind sliders show how far open the shutter is; the server value is how far closed.
export const levelPct = (tile, v) => (typeof v !== 'number' ? 0 : shutterLike(tile) ? shutterOpenPct(v) : Math.round(v * 100));
export const levelValue = (tile, pct) => (shutterLike(tile) ? 1 - pct / 100 : pct / 100);

// HmIP shutter value: 0 = open, 1 = closed; `on` (server isOn) means "not fully closed". A plain tap on a level tile goes to the
// other end: a blind that is open (on) closes (1), a closed one opens (0); a light that is on goes off (0). One place for every caller.
export const tapLevel = (tile, state) => (shutterLike(tile) === (state.on === true) ? 1 : 0);
// Body for the Up/Down/Stop/preset buttons of a shutter tile. A toggle link only takes a boolean (true = open), a level link a number.
export const shutterBody = (kind, act, i, pos) => (act === 'stop' ? { stop: true } : act === 'preset' ? { preset: i, ...(pos ? { pos } : {}) } : kind === 'toggle' ? { value: act === 'up' } : { value: act === 'up' ? 0 : 1 });

// A shutter preset is "on" when the shutter sits within 2 points of its pct (level and pct are both 0 = open .. 100 = closed).
const TILT_POS = new Set(['downOpen', 'downClosed', 'downTilt']);
export const presetOn = (level, pct) => typeof level === 'number' && Math.abs(Math.round(level * 100) - pct) <= 2;

// The server flags lock tiles by capability (`lock: true`); the icon is only decoration.
export const isLockToggle = (t) => t.lock === true && t.kind === 'toggle';
// Explicit intent, so a stale cached state never makes the server flip the other way.
export const toggleBody = (t, s) => (t.kind === 'toggle' || t.kind === 'automation' ? { value: !(s && s.on === true) } : {});
export const confirmBody = (t) => (t.kind === 'toggle' ? { value: false } : t.kind === 'automation' ? { value: true } : {});
export function tileVM(tile, state, span = 1) {
  if (tile.kind === 'spacer') return { kind: 'spacer', span };
  const s = state || null;
  const available = s ? s.available !== false : true;
  let text;
  if (!available) text = t('app.tile.unavailable');
  else if (tile.kind === 'scene') text = t('app.tile.runScene');
  else if (tile.kind === 'fixed') text = t('app.tile.tapToSet');
  else text = s ? s.text || t('app.tile.unknown') : t('app.tile.loading');
  const on = Boolean(s && s.on === true);
  const ex = s && Array.isArray(s.extra) ? s.extra.filter((x) => x && x.text) : [];
  // reads: thermostat tile only; the big value already shows the actual temperature, so it drops out then
  const readsOf = tile.kind === 'setpoint' && available && s && Array.isArray(s.reads)
    ? s.reads.filter((r) => r && r.text && (r.attr === 'humidity' || (r.attr === 'actual' && !s.big))) : [];
  const readAttrs = new Set(readsOf.map((r) => r.attr));
  return {
    id: tile.id, label: shownName(tile.label), sub: tile.sub, icon: tile.icon, glyph: tile.glyph || '', kind: tile.kind, tone: toneOf(tile, s), span, available, text, on,
    value: s ? s.value : null, min: s ? s.min : 0, max: s ? s.max : 1, pct: s ? levelPct(tile, s.value) : 0, openPct: shutterLike(tile),
    extra: ex.filter((x) => !readAttrs.has(x.attr)).map((x) => x.text),
    // power next to the status ("An · 83,4 W") only for a plain toggle/level tile with exactly one power extra
    power: available && (tile.kind === 'toggle' || tile.kind === 'level') && !shutterLike(tile) && !isLockToggle(tile) && ex.length === 1 && ex[0].attr === 'power' ? String(ex[0].text) : '',
    reads: [...readsOf].map((r) => ({ attr: r.attr, text: String(r.text) })),
    big: s && s.big ? s.big : '',
    updown: Boolean(tile.shutter && tile.shutter.updown), stop: Boolean(tile.shutter && tile.shutter.stop), shutterKind: (tile.shutter && tile.shutter.kind) || '',
    // ponytail: a position with slat tilt is never marked active (the state carries no tilt); only plain positions are
    presets: tile.shutter ? tile.shutter.presets.map((q) => ({ ...q, on: !TILT_POS.has(q.pos) && presetOn(s && s.value, q.pct) })) : [],
    confirm: tile.confirm === true, heating: Boolean(s && s.heating === true && available),
    locked: isLockToggle(tile) && on,
    latch: isLockToggle(tile) && tile.latch === true,
  };
}

export function homeVM(model, states, idx = 0, cols = 2) {
  const i = Math.min(Math.max(0, idx), Math.max(0, model.panels.length - 1));
  const vmOf = (t, span = 1) => tileVM(t, states[t.id], span);
  const names = shownNames(model.panels.map((p) => p.name));
  const pages = model.panels.map((p, k) => ({
    id: p.id, name: names[k], active: k === i, hero: p.values[0] ? vmOf(p.values[0]) : null, pills: p.values.slice(1).map((t) => vmOf(t)),
    tiles: spansFor(p.tiles, cols).map((span, k) => vmOf(p.tiles[k], span)),
  }));
  return {
    idx: i, lights: lightsOn(model, states), pages,
    rooms: model.panels.map((p, k) => ({ id: p.id, name: names[k], index: k, active: k === i })),
    now: model.panels.flatMap((p) => p.values).map((t) => vmOf(t)), scenes: model.scenes.map((t) => vmOf(t)),
  };
}

export const addCandidates = (model, items) => allTiles(model).filter((t) => !items.some((i) => i.tileId === t.id));

export function moveItem(items, i, dir) {
  const j = i + dir;
  if (i < 0 || i >= items.length || j < 0 || j >= items.length) return items;
  const out = items.slice();
  [out[i], out[j]] = [out[j], out[i]];
  return out;
}
export const removeItem = (items, tileId) => items.filter((i) => i.tileId !== tileId);

// Search folding: case, umlauts (ae/oe/ue/ss) and accents are ignored.
// ponytail: "kuche" will not find "Küche" (ü becomes ue); add a second, accent-only fold if people type that.
export const fold = (s) => String(s ?? '').normalize('NFC').toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss').normalize('NFD').replace(/\p{M}/gu, '');
// every typed word must occur somewhere in hay (AND); empty query matches all
export const matches = (q, hay) => { const h = fold(hay); return fold(q).split(/\s+/).filter(Boolean).every((w) => h.includes(w)); };
const placesOf = (model) => {
  const m = new Map();
  for (const p of model.panels) for (const t of [...p.values, ...p.tiles]) { const a = m.get(t.id) || []; if (!a.includes(p.name)) a.push(p.name); m.set(t.id, a); }
  return m;
};

export function viewVM(model, states, items, edit = false, cols = 2, q = '', addQ = '') {
  const byId = new Map(allTiles(model).map((t) => [t.id, t]));
  const places = placesOf(model);
  const all = items.map((i) => byId.get(i.tileId)).filter(Boolean);
  // no filtering while editing: up/down would swap tiles the user cannot see
  const shown = edit ? all : all.filter((t) => matches(q, `${t.label} ${t.sub || ''} ${(places.get(t.id) || []).join(' ')}`));
  const cands = addCandidates(model, items).map((t) => ({ id: t.id, label: t.label, sub: t.sub, icon: t.icon, place: (places.get(t.id) || []).join(', ') }));
  return {
    edit: Boolean(edit), q, addQ, total: all.length, candTotal: cands.length,
    tiles: shown.map((t, k) => ({ ...tileVM(t, states[t.id], spansFor(shown, cols)[k]), canUp: k > 0, canDown: k < shown.length - 1 })),
    candidates: cands.filter((c) => matches(addQ, `${c.label} ${c.sub || ''} ${c.place}`)),
  };
}

export const scenesVM = (model, states, ai = {}) => ({
  scenes: model.scenes.map((t) => tileVM(t, states[t.id])), automations: (model.automations || []).map((t) => tileVM(t, states[t.id])),
  aiRequests: model.aiRequests === true, ai: aiRequestVM(ai.text, ai.state),
});

// "Describe a scene" box: shown only when the server says aiRequests. state: idle | sending | sent | limit | error
const AI_STATES = ['sending', 'sent', 'limit', 'error'];
export const AI_MAX = 300;
export const aiRequestVM = (text = '', state = 'idle') => ({ text, max: AI_MAX, canSend: text.trim().length > 0 && text.length <= AI_MAX && state !== 'sending', message: AI_STATES.includes(state) ? t(`app.ai.${state}`) : '' });

// ---- schedules (Szenen tab). data = GET schedules ({today, maxUntil, maxShiftMin, items}) or null/undefined (none shown).
// ponytail: summary text repeats summary() of admin-static/schedules.mjs (that one is admin-only DOM code); merge if a third caller appears.
const WEEK = [1, 2, 3, 4, 5, 6, 0]; // Monday first, 0 = Sunday
const ymdText = (s) => fmtDate(Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)), 'UTC');
function schedAt(at) {
  const s = /^(sunrise|sunset)([+-]\d+)?$/.exec(at || '');
  if (!s) return /^\d{1,2}:\d{2}$/.test(at || '') ? at.padStart(5, '0') : '';
  const o = Number(s[2] || 0);
  return `${t(`schedules.${s[1]}`)}${o ? ` ${o > 0 ? '+' : ''}${o} min` : ''}`;
}
export function scheduleWhen(p) {
  const h = p.onHoliday;
  if (!h || !(h.school || h.public)) return scheduleBase(p);
  const which = t(`schedules.hol.which.${h.school && h.public ? 'both' : h.school ? 'school' : 'public'}`);
  return `${scheduleBase(p)} ${h.at && p.mode !== 'interval' ? t('schedules.sum.hol.at', { which, at: h.at }) : t('schedules.sum.hol.skip', { which })}`;
}
function scheduleBase(p) {
  const at = schedAt(p.at);
  if (p.mode === 'interval') return t('schedules.sum.interval', { n: p.everyMin });
  if (p.mode === 'yearly') return t('schedules.sum.yearly', { day: p.day, month: p.month, at });
  if (p.mode === 'monthly') return p.dayMode === 'nthWeekday' ? t('schedules.sum.monthlyNth', { ord: t(`schedules.ord.${p.ordinal}`), weekday: t(`app.day.${p.weekday}`), at }) : t('schedules.sum.monthly', { day: p.day, at });
  const days = Array.isArray(p.days) && p.days.length && p.days.length < 7 ? WEEK.filter((d) => p.days.includes(d)).map((d) => t(`app.day.${d}`)).join(', ') : '';
  return days ? t('schedules.sum.dailyDays', { days, at }) : t('schedules.sum.daily', { at });
}
export function scheduleStatus(o, today) {
  if (!o) return t('app.sched.normal');
  const from = ymdText(o.from), until = ymdText(o.until);
  const later = o.from > today ? ` ${t('app.sched.starts', { from })}` : '';
  if (o.mode === 'skip') return o.from > today ? t('app.sched.skipRange', { from, until }) : t('app.sched.skipUntil', { until });
  if (o.mode === 'off') return t('app.sched.offUntil', { until });
  return t(o.shiftMin > 0 ? 'app.sched.later' : 'app.sched.earlier', { min: Math.abs(o.shiftMin), until }) + later;
}
export function schedulesVM(data) {
  const d = data || { today: '', maxUntil: '', maxShiftMin: 180, items: [] };
  return {
    today: d.today, maxUntil: d.maxUntil,
    items: d.items.map((p) => {
      const o = p.override;
      return {
        sid: p.sid, name: p.name, when: scheduleWhen(p), status: scheduleStatus(o, d.today), by: o && o.by ? t('app.sched.by', { name: o.by }) : '', canShift: p.canShift === true, override: o || null,
        form: { sid: p.sid, name: p.name, canShift: p.canShift === true, today: d.today, maxUntil: d.maxUntil, maxShift: d.maxShiftMin, hasOverride: Boolean(o),
          mode: o && (o.mode !== 'shift' || p.canShift) ? o.mode : 'skip', from: o && o.from > d.today ? o.from : d.today, until: o ? o.until : d.today, minutes: o && o.shiftMin ? Math.abs(o.shiftMin) : 30, dir: o && o.shiftMin < 0 ? 'earlier' : 'later' },
      };
    }),
  };
}

// ---- chat (header Assistant button). chat = {items, pending, text, max, suggestions}; items are plain data, shown with textContent only.
// item: {type:'me'|'bot'|'note'|'choices'|'card', ...}; a card is {id, lines, validUntil, state: pending|confirming|done|cancelled|superseded|expired, results?}
export const CHAT_MAX = 300;
export function chatErrorText(status, message) {
  if (!status) return t('app.chat.errNet');
  if ([503, 429, 410, 409].includes(status)) return t(`app.chat.err${status}`);
  return message || t('app.chat.errOther');
}
const hhmm = (ms) => fmtTime(ms); // no zone: the phone's own
// A pending card is expired once validUntil has passed: Confirm is then disabled (the server says 410 anyway).
export function chatVM(chat, nowMs = Date.now()) {
  const c = chat || { items: [] };
  const text = c.text || '';
  const items = (c.items || []).map((it) => {
    if (it.type !== 'card') return it;
    const expired = it.state === 'pending' && it.validUntil <= nowMs;
    const state = expired ? 'expired' : it.state;
    return { ...it, state, until: hhmm(it.validUntil), canConfirm: state === 'pending', results: (it.results || []).map((r) => ({ ok: r.ok === true, text: `${r.ok === true ? `\u2713 ${t('app.chat.done')}` : `\u2717 ${t('app.chat.notDone')}`}: ${r.text}${r.detail && r.detail !== 'Done' ? ` (${r.detail})` : ''}` })) };
  });
  const lastCard = [...items].reverse().find((i) => i.type === 'card');
  const nextExpiry = items.filter((i) => i.type === 'card' && i.state === 'pending').reduce((m, i) => Math.min(m, i.validUntil), Infinity);
  return { items, pending: c.pending === true, text, max: CHAT_MAX, canSend: text.trim().length > 0 && text.length <= CHAT_MAX && c.pending !== true, suggestions: items.length ? [] : (c.suggestions || []), nextExpiry, lastCard: lastCard || null };
}

// Energy and Climate screens exist only when the model says so (energy / climate flags) or has tiles of that group (tile.group is set by the server).
const GROUPS = ['energy', 'climate'];
export const groupsPresent = (model) => GROUPS.filter((g) => (g === 'energy' && (model.energy === true || model.costs === true)) || (g === 'climate' && model.climate === true) || model.panels.some((p) => [...p.values, ...p.tiles].some((t) => t.group === g)));
export function groupVM(model, states, group, cols = 2) {
  const names = shownNames(model.panels.map((p) => p.name));
  const sections = model.panels.map((p, k) => {
    const mine = (list) => list.filter((t) => t.group === group);
    const tiles = mine(p.tiles);
    return { id: p.id, name: names[k], values: mine(p.values).map((t) => tileVM(t, states[t.id])), tiles: tiles.map((t, k) => tileVM(t, states[t.id], spansFor(tiles, cols)[k])) };
  }).filter((s) => s.values.length || s.tiles.length);
  return { group, title: GROUPS.includes(group) ? t(`app.nav.${group}`) : group, sections };
}

// Energy screen. e = GET /app/energy payload (undefined while loading: same layout, no "no data" text; null: none). Grid + = import, battery + = charging.
const kw = (w) => (Math.abs(w) < 1000 ? `${fmtNumber(Math.round(Math.abs(w)))} W` : `${fmtNumber(Math.abs(w) / 1000, 1)} kW`);
const kwh = (v) => `${fmtNumber(v, 1)} kWh`;
const flow = (w, idle, pos, neg) => (Math.abs(w) < 10 ? t(`app.energy.${idle}`) : `${t(`app.energy.${w > 0 ? pos : neg}`)} ${kw(w)}`);
export function energyVM(e) {
  const ok = e && e.configured === true;
  const now = (ok && e.now) || {};
  const today = (ok && e.today) || {};
  const has = (v) => typeof v === 'number';
  const flows = [];
  if (has(now.homeW)) flows.push({ label: t('app.energy.home'), text: t('app.energy.using', { kw: kw(now.homeW) }) });
  if (has(now.batteryW)) flows.push({ label: t('app.energy.battery'), text: flow(now.batteryW, 'idle', 'charging', 'discharging') });
  if (has(now.gridW)) flows.push({ label: t('app.energy.grid'), text: flow(now.gridW, 'idle', 'importing', 'exporting') });
  if (has(now.heatPumpW)) flows.push({ label: t('app.energy.heatPump'), text: t('app.energy.using', { kw: kw(now.heatPumpW) }) });
  if (has(now.carW)) flows.push({ label: t('app.energy.wallbox'), text: flow(now.carW, 'idle', 'charging', 'charging') });
  const totals = [['produced', today.producedKWh], ['used', today.usedKWh], ['imported', today.importedKWh], ['exported', today.exportedKWh]]
    .filter(([, v]) => has(v)).map(([k, v]) => ({ key: k, label: t(`app.energy.${k}`), text: kwh(v) }));
  // "Solar today": produced so far plus the forecast for the whole day (no forecast: no second line)
  const solar = has(today.producedKWh) ? { text: t('app.energy.soFar', { kwh: kwh(today.producedKWh) }), forecast: has(today.forecastKWh) ? t('app.energy.forecastDay', { kwh: kwh(today.forecastKWh) }) : '' } : null;
  // fixed local-day window 06..21, widened to any hour with data or the current hour; one bar per hour, empty hours are stubs
  const hours = ((ok && e.hours) || []).map((h, i) => {
    const past = i <= e.nowIndex;
    const v = past ? (has(h.kWh) ? h.kWh : null) : (has(h.forecastKWh) ? h.forecastKWh : null);
    return { label: h.label, hr: parseInt(h.label, 10), v, kind: past ? (i === e.nowIndex ? 'now' : 'past') : v > 0 ? 'forecast' : 'future' };
  });
  let lo = 6, hi = 21;
  hours.forEach((h) => { if (h.v > 0 || h.kind === 'now') { lo = Math.min(lo, h.hr); hi = Math.max(hi, h.hr); } });
  const shown = hours.some((h) => h.v !== null) ? hours.filter((h) => h.hr >= lo && h.hr <= hi) : [];
  const max = Math.max(0.5, ...shown.map((b) => b.v || 0)); // 0.5 kWh floor so a tiny value does not fill the card
  const bars = shown.map((b) => ({ label: b.label, kind: b.kind, pct: b.v > 0 ? Math.max(4, Math.round((b.v / max) * 100)) : 2,
    detail: b.v === null ? t('app.energy.noData') : `${b.kind === 'forecast' ? `${t('app.energy.forecast')} ` : ''}${kwh(b.v)}` }));
  const axis = [...new Set([0, Math.floor((bars.length - 1) / 2), bars.length - 1].map((i) => bars[i] && bars[i].label).filter(Boolean))];
  const soc = has(now.socPct) ? { pct: Math.round(Math.min(100, Math.max(0, now.socPct))), text: `${Math.round(now.socPct)} %` } : null;
  const hero = has(now.pvW) ? { label: t('app.energy.solarNow'), text: kw(now.pvW) } : null;
  return {
    hero, flows, totals, bars, axis, soc, solar, scale: bars.length ? kwh(max) : '',
    empty: e !== undefined && !(hero || flows.length || totals.length || bars.length || soc),
    note: ok && e.history === 'unavailable' ? t('app.energy.historyDown') : '',
  };
}

// Consumption card (energy/home payload d: undefined = loading, null = failed; e = energy payload for the live value and the day sum).
export function homeDayVM(d, e) {
  if (!d || d.configured !== true) return { show: false, bars: [], axis: [], note: '', now: '', sub: '', scale: '' };
  const ok = d.history === 'ok' && d.recorded === true;
  const slots = ok && Array.isArray(d.slots) ? d.slots : [];
  const max = Math.max(100, ...slots.map((x) => x.avgW || 0)); // 100 W floor
  const bars = slots.some((x) => x.avgW !== null) ? slots.map((x, i) => {
    const kind = i < d.nowIndex ? 'past' : i === d.nowIndex ? 'now' : 'future';
    return { label: x.label, kind, pct: x.avgW > 0 ? Math.max(4, Math.round((x.avgW / max) * 100)) : 1, detail: x.avgW === null ? t('app.energy.noData') : kw(x.avgW) };
  }) : [];
  const axis = [...new Set([0, Math.floor((bars.length - 1) / 2), bars.length - 1].map((i) => bars[i] && bars[i].label).filter(Boolean))];
  const homeW = e && e.now && e.now.homeW;
  const used = e && e.today && e.today.usedKWh;
  let sub = '';
  if (typeof used === 'number') sub = d.peak && typeof d.avgW === 'number' ? t('app.energy.homeDay.sub', { kwh: kwh(used), kw: kw(d.peak.w), time: d.peak.label, avg: kw(d.avgW) }) : t('app.energy.homeDay.peakNone', { kwh: kwh(used) });
  let note = '';
  if (d.history === 'unavailable') note = t('app.energy.report.off');
  else if (d.recorded === false) note = t('app.energy.report.notRecorded');
  else if (!bars.length) note = t('app.energy.homeDay.empty');
  return { show: true, now: typeof homeW === 'number' ? kw(homeW) : '', sub, bars, axis, note, scale: bars.length ? kw(max) : '' };
}

// Report screen (energy/days payload r: undefined = loading, null = failed). One metric over 7/30 days, today's bar is 'now'.
const REPORT_FIELD = { produced: 'producedKWh', used: 'usedKWh', imported: 'importedKWh', exported: 'exportedKWh' };
export const REPORT_METRICS = Object.keys(REPORT_FIELD);
export function energyReportVM(r, metric, days) {
  const f = REPORT_FIELD[metric] || REPORT_FIELD.produced;
  const ok = r && r.configured === true && r.history === 'ok';
  const list = ok && Array.isArray(r.days) ? r.days : [];
  const vals = list.filter((d) => typeof d[f] === 'number');
  const max = Math.max(0.5, ...vals.map((d) => d[f]));
  const bars = vals.length ? list.map((d) => { const v = typeof d[f] === 'number' ? d[f] : null; return { label: ymdText(d.date), kind: d.today ? 'now' : 'past', pct: v > 0 ? Math.max(4, Math.round((v / max) * 100)) : 2, detail: v === null ? t('app.energy.noData') : kwh(v) }; }) : [];
  const axis = [...new Set([0, Math.floor((bars.length - 1) / 2), bars.length - 1].map((i) => bars[i] && bars[i].label).filter(Boolean))];
  const sum = vals.reduce((a, d) => a + d[f], 0);
  let note = '';
  if (r !== undefined) {
    if (ok && r.recorded && r.recorded[metric] === false) note = t('app.energy.report.notRecorded');
    else if (r && r.configured === true && r.history === 'unavailable') note = t('app.energy.report.off');
    else if (!vals.length) note = t('app.energy.report.empty');
  }
  return {
    metric: f === REPORT_FIELD[metric] ? metric : 'produced', days, bars, axis, note,
    scale: bars.length ? kwh(max) : '',
    sum: vals.length ? t('app.energy.report.sum', { kwh: kwh(sum), avg: kwh(sum / vals.length) }) : '',
    metrics: REPORT_METRICS.map((k) => ({ key: k, label: t(`app.energy.${k}`), pressed: k === metric })),
    ranges: [7, 30].map((n) => ({ days: n, label: t('app.energy.report.days', { n }), pressed: n === days })),
  };
}

// Climate screen. c = GET /app/climate payload (or null while loading). Targets move in zone.step inside min..max.
// dry run: the thermostat's real value (setNow) is the base, target is only what Climate would set; no setNow -> target as before
export const baseTarget = (z, dryRun) => (dryRun && typeof z.setNow === 'number' ? z.setNow : z.target);
export const stepTarget = (z, dir, dryRun = false) => { const b = baseTarget(z, dryRun); return typeof b !== 'number' ? null : Math.min(z.max, Math.max(z.min, Math.round((b + dir * z.step) / z.step) * z.step)); };
export function climateVM(c) {
  const can = Boolean(c && c.canControl);
  const zones = (c && c.zones) || [];
  const rows = zones.map((z) => {
    const base = baseTarget(z, c && c.dryRun === true);
    const has = typeof base === 'number';
    return {
      id: z.id, name: z.name, heating: z.heating === true, status: z.status,
      nowText: z.nowText ? t('app.climate.now', { text: z.nowText }) : '', targetText: has ? `${fmtNumber(base, 1)} °C` : '—',
      plannedText: c && c.dryRun === true && typeof z.setNow === 'number' && typeof z.target === 'number' && z.target !== z.setNow ? t('app.climate.wouldSet', { text: `${fmtNumber(z.target, 1)} °C` }) : '',
      canLower: can && has && base - z.step >= z.min, canRaise: can && has && base + z.step <= z.max,
      statusText: z.statusText || '', explain: z.explain || null, canResume: can && z.canResume === true,
    };
  });
  return {
    modeButtons: ((c && c.modes) || []).map((mode) => ({ mode, label: ['comfort', 'eco', 'away'].includes(mode) ? t(`app.climate.${mode}`) : mode, pressed: c.mode === mode, enabled: can })),
    rows,
    summary: c ? [c.outdoorText ? t('app.climate.outside', { text: c.outdoorText }) : '', c.summary || ''].filter(Boolean).join(', ') : '',
    dryRunNote: c && c.dryRun ? t('app.climate.dryRun') : '',
    empty: !rows.length,
  };
}

// What to tell the user about installing the app. null = nothing to say.
// UA decision for the iOS install hint: iPhone/iPad/iPod, or iPadOS posing as a Mac with a touch screen.
export const detectIos = (ua = '', maxTouchPoints = 0) => /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && maxTouchPoints > 1);

export function installHint({ secure, standalone, ios, promptAvailable }) {
  if (standalone) return null;
  if (!secure) return { kind: 'https', text: t('app.install.https'), detail: t('app.install.httpsDetail') };
  if (promptAvailable) return { kind: 'install', text: t('app.install.button') };
  if (ios) return { kind: 'ios', text: t('app.install.ios') };
  return null;
}

export const tokenScopeText = (scopes) => t(scopes.includes('trigger') ? 'app.token.shortcutsLong' : scopes.includes('control') ? 'app.token.control' : 'app.token.readOnly');
export const scopesFor = (choice) => (choice === 'trigger' ? ['trigger'] : choice === 'control' ? ['read', 'control'] : ['read']);

// Siri and Shortcuts section. data = GET shortcuts ({webhooks, scenes, https}) or null; origin = location.origin.
export function shortcutsVM(data, origin, external = false) {
  if (!data) return null;
  const urls = [
    ...data.webhooks.map((w) => ({ label: t('app.sc.automation', { name: w.name }), url: origin + w.path })),
    ...data.scenes.map((s) => ({ label: t('app.sc.scene', { name: s.label }), url: origin + s.path })),
  ];
  return {
    urls, empty: !urls.length,
    recipe: [1, 2, 3, 4, 5].map((n) => t(n === 5 && external ? 'app.sc.step5ext' : `app.sc.step${n}`)),
    httpNote: data.https ? '' : t('app.sc.http'),
  };
}
export const b64urlToBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
export const bytesToB64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// WebAuthn (Face ID): server options (JSON, base64url) -> what navigator.credentials wants, and the results back to JSON.
const cred = (list) => (list || []).map((c) => ({ ...c, id: b64urlToBytes(c.id) }));
export const passkeyCreateOptions = (o) => ({ publicKey: { ...o.publicKey, challenge: b64urlToBytes(o.publicKey.challenge), user: { ...o.publicKey.user, id: b64urlToBytes(o.publicKey.user.id) }, excludeCredentials: cred(o.publicKey.excludeCredentials) } });
export const passkeyGetOptions = (o) => ({ publicKey: { ...o.publicKey, challenge: b64urlToBytes(o.publicKey.challenge), allowCredentials: cred(o.publicKey.allowCredentials) } });
export const passkeyCredential = (c) => ({ id: c.id, type: 'public-key', response: { clientDataJSON: bytesToB64url(c.response.clientDataJSON), attestationObject: bytesToB64url(c.response.attestationObject) } });
export const passkeyAssertion = (c) => ({ id: c.id, type: 'public-key', response: { authenticatorData: bytesToB64url(c.response.authenticatorData), clientDataJSON: bytesToB64url(c.response.clientDataJSON), signature: bytesToB64url(c.response.signature) } });

// Notifications section of the account sheet. null = the server has no Web Push (hidden).
// env = {secure, supported, standalone, ios, permission}; hint: first match wins.
export function pushVM({ secure, supported, standalone, ios, permission, here, status, busy }) {
  if (!status) return null;
  const hint = !secure ? t('app.push.hintHttps')
    : ios && !standalone ? t('app.push.hintIos')
      : !supported ? t(ios ? 'app.push.hintOldIos' : 'app.push.hintNoSupport')
        : permission === 'denied' ? t('app.push.hintBlocked') : '';
  const devices = status.devices || [];
  return {
    hint, canToggle: !hint && !busy, here: Boolean(here), canTest: devices.length > 0 && !busy,
    events: (status.events || []).map((e) => ({ key: e.key, label: e.label, on: Boolean(e.on) })),
    devices: devices.map((d) => ({ label: d.label, text: d.lastError ? t('app.push.failed', { label: d.label }) : d.label })),
  };
}

// Start screen: 'me' only for signed-in non-guests, and a hash route always wins
export const startRoute = (hash, role, start) => (start === 'me' && role && role !== 'guest' && !/^#\/\w+/.test(hash || '') ? 'me' : 'home');

// account = {tokens, max, newToken, error, message, push, pushHere, pushBusy}; install = installHint(...)
export const accountVM = (user, account, install, origin = '', env = {}) => ({
  user, install, external: env.external === true, lang: langOptions(user), start: user && user.role !== 'guest' && (env.start === 'home' || env.start === 'me') ? { value: env.start, options: [['home', t('app.nav.home')], ['me', t('app.nav.me')]] } : null, extTokens: Boolean(account.extTokens), faceSession: env.faceSession === true, shortcuts: env.external === true && !account.extTokens ? null : shortcutsVM(account.shortcuts, origin, env.external === true), error: account.error || '', message: account.message || '', newToken: account.newToken || null,
  tokens: account.tokens.map((k) => ({ id: k.id, label: k.label, scopeText: tokenScopeText(k.scopes), ...(k.via ? { via: t(`ext.person.via.${k.via}`) } : {}) })),
  canCreate: account.tokens.length < account.max,
  push: account.push ? pushVM({ ...env, status: account.push, here: account.pushHere, busy: account.pushBusy }) : null,
  // Face ID section: only when the server says it can work here (HTTPS + host name); labels only, never keys
  // external port: Face ID set-up with an admin-issued code (off = the tunnel does not allow it; unsupported = no WebAuthn here)
  enrol: env.external === true && account.enrol ? { off: account.enrol.off === true, available: account.enrol.available === true, items: (account.enrol.items || []).map((p) => ({ label: p.label })), supported: Boolean(env.passkeySupported) } : null,
  passkeys: env.external !== true && account.passkeys && account.passkeys.available ? { items: account.passkeys.items.map((p) => ({ id: p.id, label: p.label })), supported: Boolean(env.passkeySupported) } : null,
});

// External port (phone away from home): server codes and sign-in failures -> catalogue text. The server texts are English; '' = not an external code.
const EXT_CODES = { 'external.noUnlock': 'app.external.noUnlock', 'device.unknown': 'app.login.ext.deviceUnknown', 'device.revoked': 'app.login.ext.deviceRevoked', 'session.unsigned': 'app.login.ext.again', 'enrol.noCode': 'app.enrol.noCode' };
export const extCodeText = (body) => (body && typeof body.code === 'string' && Object.hasOwn(EXT_CODES, body.code) ? t(EXT_CODES[body.code]) : '');
export function extLoginText(status, body) {
  const code = extCodeText(body);
  if (code) return code;
  if (status === 429) return t('app.tooMany', { s: body && body.retryAfterSec });
  if (!status) return t('app.hubDown');
  if (status === 401 && body && Number.isInteger(body.left)) return t('app.login.ext.pinLeft', { n: body.left });
  return t(status === 503 ? 'app.login.ext.busy' : 'app.login.ext.failed');
}

// Language boot: the signed-in user's effective language, else the household's (login-options), else German. Never the browser's.
export const bootLang = (me, loginOptions) => [me && me.lang, loginOptions && loginOptions.lang].find((l) => l === 'de' || l === 'en') || 'de';
export const otherLang = (l) => (l === 'de' ? 'en' : 'de');
// Language select of the account sheet. value '' = household default (server null).
export const langOptions = (user) => ({ value: (user && user.lang) || '', options: [['', t('app.lang.household')], ['de', t('lang.de')], ['en', t('lang.en')]] });

// Help sheet. index = help-index.mjs; only entries for the app (audience app or both). Admin-only entries never reach the phone.
// Placeholders: {userAppUrl} is this page's own address; any other unresolved one is dropped.
export function helpVM(index, query = '', open = null, origin = '') {
  const clean = (s) => s.replace(/\{\w+\}/g, '').replace(/ {2,}/g, ' ');
  const needle = String(query).trim().toLowerCase();
  const entries = Object.entries(index).filter(([, e]) => e.audience === 'app' || e.audience === 'both').map(([id]) => {
    const p = { userAppUrl: origin };
    return { id, title: clean(t(`help.${id}.title`, p)), short: clean(t(`help.${id}.short`, p)), long: clean(t(`help.${id}.long`, p)).split('\n').filter(Boolean), open: id === open };
  }).filter((e) => !needle || `${e.title} ${e.short} ${e.long.join(' ')}`.toLowerCase().includes(needle));
  return { query: String(query), entries, empty: !entries.length };
}

// Alerts strip on Home (informs; the only action is "Gesehen", the shared acknowledge). The server already filtered by role.
const ALERT_ICON = { battery: 'battery', window: 'window', unreach: 'offline' };
export function alertsVM(alerts, now = Date.now()) {
  return (alerts || []).map((a) => ({
    icon: ALERT_ICON[a.kind] || 'warn',
    text: t(`app.alerts.kind.${a.kind}`, { name: shownName(a.name) || '' }),
    // sinceMs is a duration (server contract), not a timestamp
    sinceText: Number.isFinite(a.sinceMs) && a.sinceMs > 0 && a.sinceMs < 365 * 86400000 ? fmtAgo(now - a.sinceMs, now) : '',
    tileId: a.tileId || null,
    ref: typeof a.ref === 'string' ? a.ref : null, // opaque server handle for "Gesehen"
  }));
}
// the page (panel index) holding a tile, or -1
export const pageOfTile = (model, tileId) => model.panels.findIndex((p) => [...p.values, ...p.tiles].some((x) => x.id === tileId));

// ---- inbox (GET messages -> {messages:[{id,ts,kind,title,body,link,read}], unread}); the server sorts newest first
export const INBOX_ICON = { 'door.unlocked': 'lock', 'window.openHeating': 'window', 'appliance.finished': 'washer', 'weather.warning': 'cloud', 'climate.problem': 'thermo', 'backup.failed': 'backup', 'battery.low': 'battery', 'hcu.offline': 'offline', 'tls.problem': 'shield', 'dyndns.problem': 'shield', 'tunnel.problem': 'shield', 'presence.problem': 'offline', 'login.attack': 'shield', 'ai.insights': 'spark' };
export const INBOX_LINKS = ['home', 'me', 'scenes', 'energy', 'climate']; // anything else (also from a hostile row) is dropped
// leaving the inbox with unread messages: mark them read even if the open-time request was cut short
export const inboxLeave = (prev, next, inbox) => prev === 'inbox' && next !== 'inbox' && Boolean(inbox) && inbox.unread > 0;
export const badgeText = (n) => (n > 99 ? '99+' : String(n));
// fresh: Set of ids that were unread when the screen was opened (they keep their 'New' chip for that visit)
export function inboxVM(data, now = Date.now(), fresh = new Set()) {
  const list = data && Array.isArray(data.messages) ? data.messages : [];
  const start = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const n = new Date(now);
  const today = start(n), yesterday = new Date(n.getFullYear(), n.getMonth(), n.getDate() - 1).getTime();
  const groups = [];
  for (const m of list) {
    const day = start(new Date(m.ts));
    let g = groups[groups.length - 1];
    if (!g || g.day !== day) {
      g = { day, key: day === today ? 'today' : day === yesterday ? 'yesterday' : 'date', label: day === today ? t('app.inbox.today') : day === yesterday ? t('app.inbox.yesterday') : fmtDate(m.ts), items: [] };
      groups.push(g);
    }
    g.items.push({ id: m.id, title: String(m.title || ''), body: String(m.body || ''), time: fmtTime(m.ts), icon: INBOX_ICON[m.kind] || 'info', isNew: m.read !== true || fresh.has(m.id), link: INBOX_LINKS.includes(m.link) ? m.link : null, temporary: m.temporary === true });
  }
  return { empty: !groups.length, count: list.length, groups, unread: data && Number.isInteger(data.unread) ? data.unread : 0 };
}

// earliest expiresAt (ms) of the temporary rows, or null; the screen reloads then so the row and the badge go away. The server is the source of truth, nothing is filtered here.
export const nextExpiry = (messages) => (messages || []).reduce((min, m) => (m.temporary === true && Number.isFinite(m.expiresAt) && (min === null || m.expiresAt < min) ? m.expiresAt : min), null);

// New app version: the build this page was loaded with vs. the one the hub serves now (snapshot.app). Both must be 12 hex chars: the unreplaced placeholder or a missing field never counts.
const BUILD_ID = /^[0-9a-f]{12}$/;
export const updateAvailable = (loaded, server) => BUILD_ID.test(loaded) && BUILD_ID.test(server) && loaded !== server;
// -> {text, how} or null. how: platform hint, only for an installed app (a browser tab just reloads).
export const updateVM = (on, { ios, standalone }) => (on ? { text: t('app.update.text'), how: standalone ? t(ios ? 'app.update.ios' : 'app.update.android') : '' } : null);

// Costs card on the Energy screen (GET energy/costs payload c: undefined = loading, null = failed). Euro values only for non-guests (the server decides, the model flag costs only comes for them).
export const COST_RANGES = ['today', 'month', 'year'];
const eurText = (v) => t('app.cost.eur', { v: fmtNumber(v, 2) });
const moneyOrKwh = (eur, kwhV) => (typeof eur === 'number' ? eurText(eur) : kwh(kwhV));
// the one big figure and the lines that add up to it (purchase + standing charge - feed-in); null without a euro sum
function costHero(c, range) {
  const total = typeof c.netFullEur === 'number' ? c.netFullEur : c.net;
  if (typeof total !== 'number') return null;
  const base = c.base && typeof c.base.eur === 'number' ? c.base.eur : null;
  const lines = [];
  if (c.grid && typeof c.grid.eur === 'number') lines.push({ label: t('app.cost.work'), text: eurText(c.grid.eur) });
  if (base !== null) lines.push({ label: t('app.cost.standing'), text: eurText(base) });
  if (c.feed && typeof c.feed.eur === 'number') lines.push({ label: t('app.cost.feed'), text: `+${eurText(c.feed.eur)}` });
  const ct = typeof c.avgCtFull === 'number' ? c.avgCtFull : c.grid && typeof c.grid.eur === 'number' && c.grid.kWh > 0 ? (c.grid.eur * 100) / c.grid.kWh : null;
  const s = c.solar || {};
  const saved = typeof s.direct === 'number' && typeof s.battery === 'number' ? s.direct + s.battery : s.eur; // own use first: the feed-in has its own line
  return {
    label: t(`app.cost.hero.${range}`), text: eurText(total),
    avg: ct === null ? '' : t(typeof c.avgCtFull === 'number' ? 'app.cost.avgFull' : 'app.cost.avg', { ct: fmtNumber(ct, 1) }),
    lines, saved: typeof saved === 'number' && saved > 0 ? t('app.cost.saved', { eur: eurText(saved) }) : '',
  };
}
export function costsVM(c, range, all = false) {
  const out = { show: true, range, all, hero: null, ranges: COST_RANGES.map((k) => ({ key: k, label: t(`app.cost.range.${k}`), pressed: k === range })), rows: [], top: [], rest: null, note: '', asOf: '' };
  if (c === undefined) return out;
  if (c === null) return { ...out, note: t('app.cost.failed') };
  if (!c.configured) return { ...out, note: t('app.cost.noTariff') };
  if (c.grid) out.rows.push({ label: t('app.cost.grid'), text: moneyOrKwh(c.grid.eur, c.grid.kWh) });
  if (c.feed) out.rows.push({ label: t('app.cost.feed'), text: typeof c.feed.eur === 'number' ? `+${eurText(c.feed.eur)}` : kwh(c.feed.kWh) });
  if (c.solar && typeof c.solar.eur === 'number') out.rows.push({ label: t('app.cost.solar'), text: eurText(c.solar.eur) });
  if (c.battery && typeof c.battery.eur === 'number') out.rows.push({ label: t('app.cost.battery'), text: eurText(c.battery.eur) });
  if (typeof c.net === 'number') out.rows.push({ label: t('app.cost.net'), text: eurText(c.net), strong: true });
  // the standing charge comes on top of the net (which stays energy only), so its row sits below it and says so
  if (c.base && typeof c.base.eur === 'number') out.rows.push({ label: t('app.cost.base'), text: eurText(c.base.eur) });
  if (c.compare && typeof c.compare.eur === 'number') {
    const d = c.compare.diff;
    const text = t('app.cost.compareText', { eur: eurText(c.compare.eur), diff: `${d > 0 ? '+' : d < 0 ? '-' : ''}${eurText(Math.abs(d))}` });
    out.rows.push({ label: t('app.cost.compare', { name: c.compare.name }), text: c.compare.partial ? `${text} (${t('app.cost.compareEst')})` : text });
  }
  out.top = (c.consumers || []).map((x) => ({ handle: x.handle, name: x.room ? `${x.room} · ${x.name}` : x.name, text: moneyOrKwh(x.eur, x.kWh), detail: kwh(x.kWh) }));
  // bar length: share of the biggest consumer, by money when every row has it
  const size = (c.consumers || []).every((x) => typeof x.eur === 'number') ? (x) => x.eur : (x) => x.kWh;
  const biggest = Math.max(0, ...(c.consumers || []).map(size));
  out.top.forEach((x, i) => { x.pct = biggest > 0 ? Math.round((Math.max(0, size(c.consumers[i])) / biggest) * 100) : 0; });
  out.hero = costHero(c, range);
  if (c.rest) out.rest = { name: t('app.cost.rest'), text: moneyOrKwh(c.rest.eur, c.rest.kWh), detail: kwh(c.rest.kWh) };
  if (!out.rows.length && !out.top.length) out.note = t('app.cost.empty');
  else if (c.solar && c.solar.balance) out.note = t('app.cost.balance');
  else if (c.partial) out.note = t('app.cost.partial');
  if (typeof c.asOf === 'number') out.asOf = t('app.cost.asOf', { time: fmtTime(c.asOf) });
  return out;
}

// Detail of one consumer (GET energy/costs/<handle> payload d). Bars: money per day (month) or per month (year).
export const COST_DETAIL_RANGES = ['month', 'year'];
const itemLabel = (s) => (s.length === 7 ? `${s.slice(5, 7)}/${s.slice(0, 4)}` : ymdText(s));
export function costDetailVM(d, range) {
  const out = { range, title: '', bars: [], axis: [], scale: '', sum: '', zones: '', real: '', note: '', ranges: COST_DETAIL_RANGES.map((k) => ({ key: k, label: t(`app.cost.range.${k}`), pressed: k === range })) };
  if (d === undefined) return out;
  if (d === null) return { ...out, note: t('app.cost.failed') };
  out.title = d.room ? `${d.room} · ${d.name}` : d.name;
  const items = d.items || [];
  const val = (i) => (typeof i.eur === 'number' ? i.eur : i.kWh);
  const money = items.some((i) => typeof i.eur === 'number');
  const max = Math.max(0.01, ...items.map(val));
  out.bars = items.map((i, k) => ({ label: itemLabel(i.label), kind: k === items.length - 1 ? 'now' : 'past', pct: val(i) > 0 ? Math.max(4, Math.round((val(i) / max) * 100)) : 2, detail: `${money ? eurText(i.eur || 0) : kwh(i.kWh)} · ${kwh(i.kWh)}` }));
  out.axis = [...new Set([0, Math.floor((out.bars.length - 1) / 2), out.bars.length - 1].map((k) => out.bars[k] && out.bars[k].label).filter(Boolean))];
  out.scale = out.bars.length ? (money ? eurText(max) : kwh(max)) : '';
  if (out.bars.length && d.total) out.sum = typeof d.total.eur === 'number' ? t('app.cost.sum', { kwh: kwh(d.total.kWh), eur: eurText(d.total.eur), avg: fmtNumber(d.total.avgCt, 1) }) : kwh(d.total.kWh);
  if (out.bars.length && d.total && typeof d.total.poolEur === 'number') out.real = t(d.total.solarValue === 'zero' ? 'app.cost.realPoolZero' : 'app.cost.realPool', { eur: eurText(d.total.poolEur) });
  else if (out.bars.length && d.total && typeof d.total.realEur === 'number') out.real = t('app.cost.real', { eur: eurText(d.total.realEur) });
  if (out.bars.length && d.total && typeof d.total.cmpEur === 'number') out.compare = t('app.cost.compareLine', { name: d.total.compareName, eur: eurText(d.total.cmpEur), base: eurText(d.total.cmpBaseEur) });
  if (d.zones && d.zones.length) out.zones = d.zones.map((z) => `${z.name} ${z.pct} %`).join(' · ');
  if (d.spot) out.source = t('app.cost.spotSource'); // CC BY 4.0 notice for the exchange prices (P3)
  if (!out.bars.length) out.note = t('app.cost.empty');
  else if (!money) out.note = t('app.cost.noTariff');
  else if (d.partial) out.note = t('app.cost.partial');
  return out;
}
