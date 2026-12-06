// /sunvent and /ventilation: the day simulator card (#sv-sim). Form, request, chart (SVG via createElementNS), change list, entries, summary.
// API: POST /api/v1/climate/sunvent/simulate and .../vents/simulate (a calculation only: it changes nothing and moves nothing). textContent/createElement only.
import { loadLang, el, api, field, explain } from './ui.mjs';

const { t, fmtNumber, fmtTime } = await loadLang();
const SVG = 'ht' + 'tp://www.w3.org/2000/svg'; // XML namespace identifier, not a network URL
const TEMPLATES = ['summerHot', 'cloudyGaps', 'springMild', 'winterClear', 'autumnLowSun', 'outageNoon'];
const SUGGEST = { summerHot: '07-21', cloudyGaps: '06-21', springMild: '04-15', winterClear: '12-21', autumnLowSun: '10-10', outageNoon: '07-21' };
const STEPS = [1, 2, 3, 5, 10];
const num = (v, d = 1) => (typeof v === 'number' && Number.isFinite(v) ? fmtNumber(v, d) : '');
const svg = (name, attrs = {}, ...kids) => {
  const n = document.createElementNS(SVG, name);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  n.append(...kids.filter(Boolean));
  return n;
};
const tip = (text) => { const x = svg('title'); x.textContent = text; return x; };

// Staircase of the stage, the sun on the wall as a dashed line, optionally the room temperature; shaded where the area had no data.
function chart(area, tz, withRoom, stepMin) {
  const W = 480;
  const H = 150;
  const L = 6;
  const s = area.series;
  const t0 = s.t[0];
  const span = s.t[s.t.length - 1] - t0 + stepMin * 60000;
  const X = (ms) => L + ((ms - t0) / span) * (W - L - 6);
  const Y = (stage) => H - 20 - (stage / 3) * (H - 36);
  const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'sv-chart', role: 'img', 'aria-label': t('sunvent.sim.chart', { name: area.name }) });
  for (let k = 0; k <= 3; k++) root.append(svg('line', { x1: L, x2: W - 6, y1: Y(k), y2: Y(k), stroke: 'currentColor', 'stroke-opacity': 0.15 }));
  // no data: shaded runs
  let from = null;
  const shade = (a, b) => root.append(svg('rect', { x: X(a), y: 6, width: Math.max(1, X(b) - X(a)), height: H - 26, fill: 'currentColor', 'fill-opacity': 0.08 }, tip(t('sunvent.sim.noData', { from: fmtTime(a, tz), to: fmtTime(b, tz) }))));
  s.t.forEach((ms, i) => {
    if (!s.avail[i] && from === null) from = ms;
    if (s.avail[i] && from !== null) { shade(from, ms); from = null; }
  });
  if (from !== null) shade(from, t0 + span);
  const maxBeam = Math.max(200, ...s.beam.map((b) => b || 0));
  let b = '';
  s.t.forEach((ms, i) => { if (typeof s.beam[i] === 'number') b += `${b ? 'L' : 'M'}${X(ms).toFixed(1)} ${(H - 20 - (s.beam[i] / maxBeam) * (H - 36)).toFixed(1)}`; });
  if (b) root.append(svg('path', { d: b, fill: 'none', stroke: 'currentColor', 'stroke-opacity': 0.45, 'stroke-dasharray': '3 2' }));
  const rooms = s.room.filter((v) => typeof v === 'number');
  if (withRoom && rooms.length) {
    const lo = Math.min(...rooms);
    const hi = Math.max(...rooms, lo + 1);
    let r = '';
    s.t.forEach((ms, i) => { if (typeof s.room[i] === 'number') r += `${r ? 'L' : 'M'}${X(ms).toFixed(1)} ${(H - 20 - ((s.room[i] - lo) / (hi - lo)) * (H - 36)).toFixed(1)}`; });
    root.append(svg('path', { d: r, fill: 'none', class: 'sv-room', stroke: 'var(--warn, currentColor)', 'stroke-width': 1.5 }, tip(t('sunvent.sim.roomRange', { lo: num(lo), hi: num(hi) }))));
  }
  let d = '';
  s.t.forEach((ms, i) => { d += `${i ? `H${X(ms).toFixed(1)}V` : `M${X(ms).toFixed(1)} `}${Y(s.stage[i]).toFixed(1)}`; });
  root.append(svg('path', { d, fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }));
  for (const c of area.changes) root.append(svg('circle', { cx: X(c.t), cy: Y(c.to), r: 4, fill: 'currentColor' }, tip(`${fmtTime(c.t, tz)} ${c.text}`)));
  for (let k = 0; k < 6; k++) { // a label every sixth of the window
    const ms = t0 + (span / 6) * k;
    root.append(svg('text', { x: X(ms), y: H - 4, 'font-size': 10, 'text-anchor': k === 0 ? 'start' : 'middle', fill: 'currentColor' }, document.createTextNode(fmtTime(ms, tz))));
  }
  return root;
}

// the rule lines: what the rules would do (never a command); names and texts only via textContent
function ruleBlock(a, tz) {
  return el('div', { 'data-sim-rules': '' },
    el('h4', {}, t('sunvent.sim.rules.title')),
    el('p', { class: 'hint' }, t('sunvent.sim.rules.count', { n: a.rulesCount })),
    a.rulesUnavailable.length ? el('p', { class: 'hint', 'data-sim-unavailable': '' }, t('sunvent.sim.rules.unavailable', { names: a.rulesUnavailable.join(', ') })) : null,
    a.rules.length ? el('ul', { class: 'sv-log' }, a.rules.map((r) => el('li', { 'data-rule-line': '' }, el('time', {}, `${fmtTime(r.t, tz)} `), `${r.rule}${r.enabled ? '' : ` (${t('sunvent.sim.rules.off')})`}${r.branch ? `, ${r.branch}` : ''}: ${r.text}`))) : el('p', { class: 'empty' }, t('sunvent.sim.rules.empty')));
}

function resultOf(data, withRoom) {
  const out = [];
  if ((data.warnings || []).length) out.push(el('ul', { class: 'ac-status warn', 'data-sim-warn': '' }, data.warnings.map((w) => el('li', {}, t(`sunvent.sim.warn.${w}`)))));
  for (const a of data.areas) {
    const m = a.summary;
    const mins = m.minutesPerStage.map((v, k) => t('sunvent.sim.sum.stage', { stage: k, min: num(v, 0) })).join('; ');
    out.push(el('section', { class: 'fsec', 'data-sim-area': a.id },
      el('h3', {}, a.name),
      el('ul', { class: 'sv-vals' },
        el('li', {}, t('sunvent.sim.sum.moves', { n: m.moves })),
        el('li', {}, mins),
        el('li', {}, m.firstShadeAt === null ? t('sunvent.sim.sum.noShade') : t('sunvent.sim.sum.first', { time: fmtTime(m.firstShadeAt, data.tz) })),
        m.lastOpenAt === null ? null : el('li', {}, t('sunvent.sim.sum.last', { time: fmtTime(m.lastOpenAt, data.tz) }))),
      chart(a, data.tz, withRoom, data.stepMin),
      el('h4', {}, t('sunvent.sim.changes')),
      a.changes.length ? el('ul', { class: 'sv-log', 'data-sim-changes': '' }, a.changes.map((c) => el('li', {}, el('time', {}, `${fmtTime(c.t, data.tz)} `), c.text))) : el('p', { class: 'empty' }, t('sunvent.sim.noChanges')),
      a.rules ? ruleBlock(a, data.tz) : null,
      el('details', { class: 'w-fold' }, el('summary', {}, el('h4', {}, t('sunvent.sim.entries', { n: a.entries.length }))),
        el('ul', { class: 'sv-log', 'data-sim-entries': '' }, a.entries.map((e) => el('li', {}, el('time', {}, `${fmtTime(e.t, data.tz)} `), e.text))))));
  }
  return out;
}

// ---- ventilation result: thick stair = upper windows, thin stair = lower windows, room and outdoor temperature below, grey = locked
const TOP = [0, 50, 100, 100];
function ventChart(v, tz, stepMin) {
  const W = 480;
  const H = 190;
  const L = 6;
  const s = v.series;
  const t0 = s.t[0];
  const span = s.t[s.t.length - 1] - t0 + stepMin * 60000;
  const X = (ms) => L + ((ms - t0) / span) * (W - L - 6);
  const YW = (pct) => 88 - (pct / 100) * 80;
  const temps = [...s.room, ...s.outdoor].filter((x) => typeof x === 'number');
  const lo = temps.length ? Math.min(...temps) : 0;
  const hi = temps.length ? Math.max(...temps, lo + 1) : 1;
  const YT = (c) => 170 - ((c - lo) / (hi - lo)) * 60;
  const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'sv-chart', role: 'img', 'aria-label': t('sunvent.sim.vent.chart', { name: v.name }) });
  for (const p of [0, 50, 100]) root.append(svg('line', { x1: L, x2: W - 6, y1: YW(p), y2: YW(p), stroke: 'currentColor', 'stroke-opacity': 0.15 }));
  let from = null;
  const shade = (a, b) => root.append(svg('rect', { x: X(a), y: 6, width: Math.max(1, X(b) - X(a)), height: 166, fill: 'currentColor', 'fill-opacity': 0.08 }, tip(t('sunvent.sim.vent.tip.locked', { from: fmtTime(a, tz), to: fmtTime(b, tz) }))));
  s.t.forEach((ms, i) => {
    if (!s.allowed[i] && from === null) from = ms;
    if (s.allowed[i] && from !== null) { shade(from, ms); from = null; }
  });
  if (from !== null) shade(from, t0 + span);
  const line = (vals, Y, attrs) => {
    let d = '';
    s.t.forEach((ms, i) => { if (typeof vals[i] === 'number') d += `${d ? 'L' : 'M'}${X(ms).toFixed(1)} ${Y(vals[i]).toFixed(1)}`; });
    if (d) root.append(svg('path', { d, fill: 'none', ...attrs }));
  };
  line(s.outdoor, YT, { stroke: 'currentColor', 'stroke-opacity': 0.55, 'stroke-dasharray': '3 2' });
  line(s.room, YT, { class: 'sv-room', stroke: 'var(--warn, currentColor)', 'stroke-width': 1.5 });
  const stair = (vals, w) => {
    let d = '';
    s.t.forEach((ms, i) => { d += `${i ? `H${X(ms).toFixed(1)}V` : `M${X(ms).toFixed(1)} `}${YW(vals[i]).toFixed(1)}`; });
    root.append(svg('path', { d, fill: 'none', stroke: 'currentColor', 'stroke-width': w }));
  };
  stair(s.bottom, 1);
  stair(s.top, 2.5);
  s.t.forEach((ms, i) => { if (i % 6 === 0 && (typeof s.room[i] === 'number' || typeof s.outdoor[i] === 'number')) root.append(svg('circle', { cx: X(ms), cy: 140, r: 5, fill: 'transparent' }, tip(t('sunvent.sim.vent.tip.temp', { time: fmtTime(ms, tz), r: num(s.room[i]), o: num(s.outdoor[i]) })))); });
  if (temps.length) root.append(svg('rect', { x: L, y: 110, width: W - L - 6, height: 60, fill: 'transparent' }, tip(t('sunvent.sim.vent.tip.range', { lo: num(lo), hi: num(hi) }))));
  for (const c of v.changes) root.append(svg('circle', { cx: X(c.t), cy: YW(TOP[c.to]), r: 4, fill: 'currentColor' }, tip(`${fmtTime(c.t, tz)} ${c.text}`)));
  for (let k = 0; k < 6; k++) {
    const ms = t0 + (span / 6) * k;
    root.append(svg('text', { x: X(ms), y: H - 4, 'font-size': 10, 'text-anchor': k === 0 ? 'start' : 'middle', fill: 'currentColor' }, document.createTextNode(fmtTime(ms, tz))));
  }
  return root;
}

function ventResult(data) {
  const out = [];
  if ((data.warnings || []).length) out.push(el('ul', { class: 'ac-status warn', 'data-sim-warn': '' }, data.warnings.map((w) => el('li', {}, t(`sunvent.sim.warn.${w === 'locationFallback' ? 'locationFallbackVent' : w}`)))));
  for (const v of data.vents) {
    const m = v.summary;
    const mins = m.minutesPerLevel.map((x, k) => t('sunvent.sim.vent.sum.level', { level: k, min: num(x, 0) })).join('; ');
    out.push(el('section', { class: 'fsec', 'data-sim-vent': v.id },
      el('h3', {}, v.name),
      el('ul', { class: 'sv-vals' },
        el('li', {}, t('sunvent.sim.vent.sum.moves', { n: m.moves })),
        el('li', {}, mins),
        el('li', {}, m.firstOpenAt === null ? t('sunvent.sim.vent.sum.noOpen') : t('sunvent.sim.vent.sum.first', { time: fmtTime(m.firstOpenAt, data.tz) })),
        m.lastCloseAt === null ? null : el('li', {}, t('sunvent.sim.vent.sum.last', { time: fmtTime(m.lastCloseAt, data.tz) }))),
      ventChart(v, data.tz, data.stepMin),
      el('p', { class: 'hint' }, t('sunvent.sim.vent.legend')),
      el('h4', {}, t('sunvent.sim.changes')),
      v.changes.length ? el('ul', { class: 'sv-log', 'data-sim-changes': '' }, v.changes.map((c) => el('li', {}, el('time', {}, `${fmtTime(c.t, data.tz)} `), c.text))) : el('p', { class: 'empty' }, t('sunvent.sim.noChanges')),
      v.rules ? ruleBlock(v, data.tz) : null,
      el('details', { class: 'w-fold' }, el('summary', {}, el('h4', {}, t('sunvent.sim.entries', { n: v.entries.length }))),
        el('ul', { class: 'sv-log', 'data-sim-entries': '' }, v.entries.map((e) => el('li', {}, el('time', {}, `${fmtTime(e.t, data.tz)} `), e.text))))));
  }
  return out;
}

// [[HH:MM, 0|1]] of a "from ... to" pair: the state is `on` between the two times and `off` otherwise; null = a bad range
function spanPoints(from, to, on, off) {
  if (!from) return [];
  if (to && to !== '24:00' && to <= from) return null;
  const pts = from === '00:00' ? [] : [['00:00', off]];
  pts.push([from, on]);
  if (to && to !== '24:00') pts.push([to, off]);
  return pts;
}

// mount: the card body; choices() / ventChoices(): [{ key, id, name, read }] of the sun and the ventilation cards (read = the form values, unsaved).
// choices = null: the page has no sun areas (/ventilation), so only the ventilation entries are offered and the first value is 'vall'.
export function initSim(mount, choices, ventChoices = () => []) {
  const date = el('input', { type: 'date', 'data-s': 'date', min: '2000-01-01', max: '2100-12-31' });
  const tpl = el('select', { 'data-s': 'scenario' }, el('option', { value: '' }, t('sunvent.sim.tpl.none')), TEMPLATES.map((k) => el('option', { value: k }, t(`sunvent.sim.tpl.${k}`))));
  const step = el('select', { 'data-s': 'stepMin' }, STEPS.map((n) => el('option', { value: n }, t('sunvent.sim.stepOpt', { n }))));
  step.value = '5';
  const from = el('input', { type: 'text', 'data-s': 'from', value: '00:00', maxlength: 5, size: 6 });
  const to = el('input', { type: 'text', 'data-s': 'to', value: '24:00', maxlength: 5, size: 6 });
  const area = el('select', { 'data-s': 'area' });
  const mode = el('select', { 'data-r': 'mode' }, ['model', 'fixed'].map((k) => el('option', { value: k }, t(`sunvent.sim.room.${k}`))));
  const rin = {};
  const rfields = ['startC', 'setpointC', 'gainK', 'tauH'].map((k) => { rin[k] = el('input', { type: 'number', step: 'any', 'data-r': k }); return field(t(`sunvent.sim.room.${k}`), rin[k]); });
  rin.ventK = el('input', { type: 'number', step: 'any', 'data-r': 'ventK' });
  const ventKField = field(t('sunvent.sim.vent.ventK'), rin.ventK);
  const time = (k) => el('input', { type: 'time', 'data-v': k });
  const vin = { rainFrom: time('rainFrom'), rainTo: time('rainTo'), awayFrom: time('awayFrom'), awayTo: time('awayTo') };
  const ventFields = el('div', { 'data-vent-fields': '', hidden: true },
    el('p', { class: 'hint' }, t('sunvent.sim.vent.hint')),
    el('div', { class: 'fgrid' }, Object.keys(vin).map((k) => field(t(`sunvent.sim.vent.${k}`), vin[k])), ventKField),
    el('p', { class: 'hint' }, t('sunvent.sim.vent.fieldsHint')), el('p', { class: 'hint' }, t('sunvent.sim.vent.roomHint')));
  const withRoom = el('input', { type: 'checkbox', 'data-s': 'showRoom' });
  const rules = el('input', { type: 'checkbox', 'data-s': 'rules' });
  const rows = el('tbody', { 'data-points': '' });
  const addRow = () => {
    const i = (k, step2) => el('input', { type: 'number', step: step2 || 'any', 'data-p': k });
    const time = el('input', { type: 'time', 'data-p': 'time' });
    const outage = el('input', { type: 'checkbox', 'data-p': 'outage' });
    const rm = el('button', { type: 'button' }, t('sunvent.sim.points.remove'));
    const tr = el('tr', {}, el('td', {}, time), el('td', {}, i('ghi')), el('td', {}, i('cloud')), el('td', {}, i('maxToday')), el('td', {}, outage), el('td', {}, rm));
    rm.addEventListener('click', () => tr.remove());
    rows.append(tr);
  };
  const add = el('button', { type: 'button' }, t('sunvent.sim.points.add'));
  add.addEventListener('click', addRow);
  const th = (k) => el('th', {}, t(`sunvent.sim.points.${k}`));
  const points = el('details', { class: 'ac-adv' }, el('summary', {}, t('sunvent.sim.points.title')), el('p', { class: 'hint' }, t('sunvent.sim.points.hint')),
    el('table', {}, el('thead', {}, el('tr', {}, th('time'), th('ghi'), th('cloud'), th('max'), th('outage'), el('th', {}))), rows), el('div', { class: 'actions' }, add));
  const run = el('button', { type: 'button', class: 'primary', 'data-s': 'run' }, t('sunvent.sim.run'));
  const status = el('p', { 'data-sim-status': '', role: 'status', 'aria-live': 'polite' });
  const out = el('div', { 'data-sim-out': '' });
  const suggest = (k) => { if (SUGGEST[k]) date.value = `${new Date().getFullYear()}-${SUGGEST[k]}`; };
  tpl.value = 'summerHot';
  suggest('summerHot');
  tpl.addEventListener('change', () => suggest(tpl.value));

  let sig = '';
  const isVent = () => area.value.startsWith('v');
  const showVent = () => { ventFields.hidden = !isVent(); }; // ponytail: the sun-only target field stays visible and is ignored for ventilation runs
  area.addEventListener('change', showVent);
  const sync = () => {
    const list = choices ? choices() : [];
    const vl = ventChoices();
    const opts = choices ? [['all', t('sunvent.sim.area.all')], ...list.filter((c) => c.id).map((c) => [`id:${c.id}`, c.name]), ...list.map((c) => [`form:${c.key}`, t('sunvent.sim.area.form', { name: c.name })])] : [];
    const vopts = vl.length || !choices ? [['vall', t('sunvent.sim.vent.all')], ...vl.filter((c) => c.id).map((c) => [`vid:${c.id}`, c.name]), ...vl.map((c) => [`vform:${c.key}`, t('sunvent.sim.vent.form', { name: c.name })])] : [];
    const s = JSON.stringify([opts, vopts]);
    if (s === sig) return;
    sig = s;
    const keep = area.value;
    const opt = ([v, label]) => el('option', { value: v }, label);
    area.replaceChildren(...opts.map(opt), ...(vopts.length ? [el('optgroup', { label: t('sunvent.sim.vent.group') }, vopts.map(opt))] : []));
    if ([...opts, ...vopts].some(([v]) => v === keep)) area.value = keep;
    showVent();
  };
  const prefill = (key) => { sync(); area.value = `form:${key}`; showVent(); mount.scrollIntoView({ block: 'start' }); };
  const prefillVent = (key) => { sync(); area.value = `vform:${key}`; showVent(); mount.scrollIntoView({ block: 'start' }); };

  // the vent request: radiation and maximum from the table, rain and absence from their own fields; null = a bad time range
  const ventBody = () => {
    const b = { date: date.value, from: from.value.trim(), to: to.value.trim(), stepMin: Number(step.value), scenario: tpl.value || null };
    const v = area.value;
    if (v.startsWith('vid:')) b.ventIds = [v.slice(4)];
    else if (v.startsWith('vform:')) { const c = ventChoices().find((x) => x.key === v.slice(6)); if (c) b.vent = c.read(); }
    const room = { mode: mode.value };
    for (const k of ['startC', 'gainK', 'tauH', 'ventK']) if (Number.isFinite(rin[k].valueAsNumber)) room[k] = rin[k].valueAsNumber;
    b.room = room;
    if (rules.checked) b.rules = true;
    const pts = {};
    for (const tr of rows.children) {
      const q = (k) => tr.querySelector(`[data-p="${k}"]`);
      if (!q('time').value) continue;
      if (q('outage').checked) (pts.ghi ||= []).push([q('time').value, null]);
      else if (Number.isFinite(q('ghi').valueAsNumber)) (pts.ghi ||= []).push([q('time').value, q('ghi').valueAsNumber]);
      if (Number.isFinite(q('maxToday').valueAsNumber)) (pts.max24h ||= []).push([q('time').value, q('maxToday').valueAsNumber]);
    }
    const rain = spanPoints(vin.rainFrom.value, vin.rainTo.value, 1, 0);
    const away = spanPoints(vin.awayFrom.value, vin.awayTo.value, 0, 1);
    if (rain === null || away === null) return null;
    if (rain.length) pts.rain = rain;
    if (away.length) pts.home = away;
    if (Object.keys(pts).length) b.points = pts;
    return b;
  };
  const body = () => {
    const b = { date: date.value, from: from.value.trim(), to: to.value.trim(), stepMin: Number(step.value), scenario: tpl.value || null };
    const v = area.value;
    if (v.startsWith('id:')) b.areaIds = [v.slice(3)];
    else if (v.startsWith('form:')) { const c = (choices ? choices() : []).find((x) => x.key === v.slice(5)); if (c) b.area = c.read(); }
    const room = { mode: mode.value };
    for (const k of ['startC', 'setpointC', 'gainK', 'tauH']) if (Number.isFinite(rin[k].valueAsNumber)) room[k] = rin[k].valueAsNumber;
    b.room = room;
    if (rules.checked) b.rules = true;
    const pts = { ghi: [], cloud: [], maxToday: [] };
    for (const tr of rows.children) {
      const q = (k) => tr.querySelector(`[data-p="${k}"]`);
      if (!q('time').value) continue;
      if (q('outage').checked) pts.ghi.push([q('time').value, null]);
      else if (Number.isFinite(q('ghi').valueAsNumber)) pts.ghi.push([q('time').value, q('ghi').valueAsNumber]);
      for (const k of ['cloud', 'maxToday']) if (Number.isFinite(q(k).valueAsNumber)) pts[k].push([q('time').value, q(k).valueAsNumber]);
    }
    const used = Object.fromEntries(Object.entries(pts).filter(([, l]) => l.length));
    if (Object.keys(used).length) b.points = used;
    return b;
  };
  let last = null;
  const paint = () => out.replaceChildren(...(last ? (last.vents ? ventResult(last) : resultOf(last, withRoom.checked)) : []));
  withRoom.addEventListener('change', paint);
  run.addEventListener('click', async () => {
    const vent = isVent();
    const b = vent ? ventBody() : body();
    if (b === null) { status.textContent = t('sunvent.sim.vent.badRange'); return; }
    run.disabled = true;
    status.textContent = t('sunvent.sim.running');
    const r = await api('POST', vent ? '/api/v1/climate/sunvent/vents/simulate' : '/api/v1/climate/sunvent/simulate', b);
    run.disabled = false;
    if (!r.ok) {
      status.textContent = r.status === 429 ? t('sunvent.sim.busy') : r.status === 503 ? t('sunvent.sim.timeout') : `${explain(r.data)}${r.data && r.data.path ? ` (${r.data.path})` : ''}`;
      return;
    }
    status.textContent = '';
    last = r.data;
    paint();
  });
  mount.replaceChildren(
    el('p', { class: 'hint' }, t('sunvent.sim.intro')),
    el('div', { class: 'fgrid' },
      field(t('sunvent.sim.date'), date), field(t('sunvent.sim.tpl'), tpl, '', t('sunvent.sim.suggest')), field(t('sunvent.sim.step'), step),
      field(t('sunvent.sim.from'), from), field(t('sunvent.sim.to'), to), field(t('sunvent.sim.area'), area, 'span2')),
    points,
    el('details', { class: 'ac-adv' }, el('summary', {}, t('sunvent.sim.room.title')), el('p', { class: 'hint' }, t('sunvent.sim.room.hint')),
      el('div', { class: 'fgrid' }, field(t('sunvent.sim.room.mode'), mode), rfields)),
    ventFields,
    el('div', { class: 'fgrid' }, el('div', { class: 'span-all' }, field(t('sunvent.sim.rules'), rules), el('span', { class: 'hint' }, t('sunvent.sim.rulesHint'))),
      el('div', { class: 'span-all' }, field(t('sunvent.sim.showRoom'), withRoom))),
    el('div', { class: 'actions' }, run), status, out);
  sync();
  return { sync, prefill, prefillVent };
}
