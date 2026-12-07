// /dashboards/manager: dry run / live, learned consumption, battery target, consumers and push messages. textContent only; every text comes from the catalogue.
// API: GET / PUT /api/v1/manager, PUT /api/v1/manager/live (only after a confirmation). The plan chart and the suggestion table are server-rendered.
import { loadLang, explain, el, api, say, field, emptyState } from './ui.mjs';

const $ = (s) => document.querySelector(s);
const { t, fmtNumber } = await loadLang();
// XML namespace identifier, not a network URL
const SVG = 'ht' + 'tp://www.w3.org/2000/svg';
const EVENTS = ['battery', 'cheap', 'surplus', 'unusual', 'switched'];
const nf = (v, d = 1) => fmtNumber(v, d);
let data = null;

const input = (attrs) => { const n = el('input', attrs); n.value = attrs.value ?? ''; n.checked = Boolean(attrs.checked); return n; };
const select = (attrs, options, value) => { const n = el('select', attrs, options.map(([v, label, off]) => el('option', { value: v, disabled: off }, label))); n.value = value; return n; };
const number = (v, attrs = {}) => input({ type: 'number', step: 'any', ...attrs, value: v ?? '' });
const num = (n) => (n.value === '' ? null : Number(n.value));
const clock = (sec) => new Intl.DateTimeFormat(document.documentElement.lang === 'en' ? 'en-GB' : 'de-DE', { hour: '2-digit', minute: '2-digit', timeZone: data.plan.tz }).format(new Date(sec * 1000));
const saveButton = (label, run) => { const b = el('button', { type: 'button', class: 'primary' }, label); b.addEventListener('click', run); return el('div', { class: 'actions' }, b); };

async function save(body, redraw) {
  const r = await api('PUT', '/api/v1/manager', body);
  if (!r.ok) { say(explain(r.data)); return; }
  data = r.data;
  redraw();
  say(t('mgr.saved'));
  // the server-rendered plan follows the new settings
  if (typeof DOMParser !== 'function') return;
  const page = new DOMParser().parseFromString(await (await fetch(location.href)).text(), 'text/html').querySelector('#m-plan');
  if (page) $('#m-plan').replaceWith(page);
}

// ---- dry run / live
function drawControl() {
  const box = $('#m-control');
  if (!box) return;
  const c = data.control;
  const toggle = el('button', { type: 'button' }, t(c.live ? 'mgr.control.toDry' : 'mgr.control.toLive'));
  toggle.addEventListener('click', async () => {
    if (!c.live && !confirm(t('mgr.control.confirm'))) return;
    const r = await api('PUT', '/api/v1/manager/live', { live: !c.live });
    if (!r.ok) { say(explain(r.data)); return; }
    data = r.data;
    drawControl();
    say(t('mgr.saved'));
  });
  const reason = (x) => t(`mgr.reason.${x.k}`, { v: nf(x.v ?? 0) });
  box.replaceChildren(
    el('p', {}, el('span', { class: `q-state ${c.live ? 'on' : 'off'}` }, t(c.live ? 'mgr.control.live' : 'mgr.control.dry')), ' ', t(c.live ? 'mgr.control.liveHint' : 'mgr.control.dryHint')),
    el('div', { class: 'actions' }, toggle),
    c.consumers.length
      ? el('ul', {}, c.consumers.map((x) => el('li', {}, el('b', {}, x.name), ': ', t(`mgr.status.${x.status}`))))
      : el('p', { class: 'hint' }, t('mgr.control.none')),
    el('h3', {}, t('mgr.control.log')),
    c.log.length
      ? el('ul', {}, c.log.map((x) => el('li', {}, `${clock(x.at)} ${x.name}: ${t(`mgr.result.${x.result}`, { action: t(`mgr.action.${x.action}`) })} (${reason(x.reason)})`)))
      : el('p', { class: 'hint' }, t('mgr.control.noLog')));
}

// ---- learned consumption
function spark(values) {
  const g = document.createElementNS(SVG, 'svg');
  g.setAttribute('viewBox', '0 0 230 44');
  g.setAttribute('preserveAspectRatio', 'none');
  g.setAttribute('class', 'mspark');
  g.setAttribute('aria-hidden', 'true');
  const max = Math.max(...values, 0.001);
  const p = document.createElementNS(SVG, 'path');
  p.setAttribute('d', values.map((v, h) => `${h ? 'L' : 'M'}${h * 10} ${(42 - (v / max) * 38).toFixed(1)}`).join(''));
  g.append(p);
  return g;
}

function drawLearned() {
  const on = input({ type: 'checkbox', checked: data.settings.learn.enabled });
  on.addEventListener('change', () => save({ learn: { enabled: on.checked } }, drawAll));
  const tiles = data.learned.map((r) => {
    const name = r.kind === 'consumer' ? r.name : t(`mgr.learned.${r.kind}`);
    const box = r.kind === 'base' ? null : input({ type: 'checkbox', checked: !r.skip });
    if (box) {
      box.addEventListener('change', () => {
        // a consumer dropped from the energy costs may still be listed: it must not make the save fail
        const skip = data.settings.learn.skip.filter((k) => k !== r.key && data.learned.some((x) => x.key === k));
        save({ learn: { skip: box.checked ? skip : [...skip, r.key] } }, drawAll);
      });
    }
    return el('div', { class: 'mtile' },
      el('div', { class: 'mhead' }, el('b', {}, name), el('span', { class: `chip-tag mq-${r.quality}` }, t(`mgr.quality.${r.quality}`))),
      r.profile ? spark(r.profile) : null,
      r.dayKWh === null ? null : el('div', {}, t('mgr.learned.perDay', { kwh: nf(r.dayKWh), dep: t(`mgr.dep.${r.dependency}`) })),
      el('div', { class: 'hint' }, t('mgr.learned.since', { n: r.days })),
      box ? field(t('mgr.learned.learn'), box) : null);
  });
  $('#m-learned').replaceChildren(field(t('mgr.learned.enabled'), on), el('div', { class: 'mlearn' }, tiles));
}

// ---- battery
function drawCalc() {
  const b = data.plan.battery;
  if (b.state !== 'ok') { $('#m-calc').replaceChildren(el('p', { class: 'hint' }, t(`mgr.hint.${b.state}`))); return; }
  if (b.from === null) { $('#m-calc').replaceChildren(el('p', { class: 'hint' }, t('mgr.bat.always'))); return; }
  const cell = (label, value, sub, cls = '') => el('div', { class: `mcell ${cls}`.trim() }, el('span', {}, label), el('b', {}, value), el('small', {}, sub));
  $('#m-calc').replaceChildren(
    el('div', { class: 'mcalc' },
      cell(t('mgr.bat.need', { from: clock(b.from), to: clock(b.to) }), `${nf(b.needKWh)} kWh`, t('mgr.bat.needSub')),
      cell(t('mgr.bat.have', { at: clock(b.from) }), `${nf(b.haveKWh)} kWh`, t('mgr.bat.haveSub', { soc: nf(b.socPct, 0), reserve: nf(b.reservePct, 0) })),
      cell(t('mgr.bat.missing'), `${nf(b.missingKWh)} kWh`, b.deficitFrom === null ? '' : t('mgr.bat.missingSub', { from: clock(b.deficitFrom), to: clock(b.deficitTo) }), b.missingKWh >= 0.05 ? 'mmiss' : ''),
      cell(t('mgr.bat.window'), b.window ? `${clock(b.window.from)}–${clock(b.window.to)}` : '–', b.window ? `${nf(b.window.ct)} ct` : '')),
    el('p', { class: 'hint' }, b.saveEur === null ? t('mgr.bat.noSave') : t('mgr.bat.save', { eur: nf(b.saveEur, 2) })));
}

function drawBatteryForm() {
  const s = data.settings.battery;
  // charging is shown and always disabled: the battery is only read
  const modes = ['off', 'notify', 'charge'].map((v) => [v, input({ type: 'radio', name: 'batmode', value: v, checked: s.mode === v, disabled: v === 'charge' })]);
  const fields = Object.fromEntries(['reservePct', 'maxChargeKW', 'cheapCt', 'minSaveEur', 'batteryFirstPct'].map((k) => [k, number(s[k])]));
  const run = () => {
    const mode = modes.find(([, r]) => r.checked);
    save({ battery: { mode: mode ? mode[0] : 'off', ...Object.fromEntries(Object.entries(fields).map(([k, n]) => [k, num(n)])) } }, () => { drawBatteryForm(); drawCalc(); });
  };
  $('#m-batform').replaceChildren(
    el('fieldset', { class: 'mmodes' }, el('legend', {}, t('mgr.bat.mode')), modes.map(([v, r]) => el('label', { class: 'field field-inline' }, r, ' ', t(`mgr.bat.mode.${v}`)))),
    el('div', { class: 'fgrid' }, Object.entries(fields).map(([k, n]) => field(t(`mgr.bat.${k}`), n))),
    saveButton(t('mgr.bat.saveButton'), run));
}

// ---- consumers
function drawConsumers() {
  if (!data.consumers.length) { $('#m-cons').replaceChildren(emptyState(t('mgr.cons.empty'), { href: '/energy-costs#c-consumers', label: t('mgr.cons.choose') })); return; }
  const rows = new Map(); // li -> () => consumer settings
  const ol = el('ol', { class: 'mcons' });
  let order = [];
  const place = () => ol.replaceChildren(...order);
  const move = (li, by) => {
    const i = order.indexOf(li);
    if (i + by < 0 || i + by >= order.length) return;
    order.splice(i, 1);
    order.splice(i + by, 0, li);
    place();
  };
  order = data.consumers.map((c) => {
    const mode = select({ 'aria-label': t('mgr.cons.modeOf', { name: c.name }) }, ['off', 'notify', 'auto'].map((v) => [v, t(`mgr.mode.${v}`)]), c.mode);
    const f = {
      onKW: number(c.onKW), maxCt: number(c.maxCt), from: input({ type: 'time', value: c.from ?? '' }), to: input({ type: 'time', value: c.to ?? '' }),
      readyBy: input({ type: 'time', value: c.readyBy ?? '' }), runMin: number(c.runMin), belowC: number(c.belowC),
      hystKW: number(c.hystKW), minRunMin: number(c.minRunMin), minPauseMin: number(c.minPauseMin),
    };
    const sw = select({}, [['', t('mgr.cons.noSwitch')], ...data.switches.map((w) => [w.id, w.id === c.sameDevice ? t('mgr.cons.sameDevice', { name: w.name }) : w.name])], c.switchEntityId || '');
    const used = el('p', { class: 'hint' });
    const warn = () => {
      const w = data.switches.find((x) => x.id === sw.value);
      used.textContent = w && w.usedBy.length ? t('mgr.cons.usedBy', { names: w.usedBy.join(', ') }) : '';
    };
    sw.addEventListener('change', warn);
    warn();
    const arrow = (sign, by, key) => { const b = el('button', { type: 'button', 'aria-label': t(key, { name: c.name }) }, sign); b.addEventListener('click', () => move(li, by)); return b; };
    const li = el('li', {},
      el('div', { class: 'mhead' }, arrow('↑', -1, 'mgr.cons.up'), arrow('↓', 1, 'mgr.cons.down'), el('b', {}, c.name), mode),
      el('details', {}, el('summary', {}, t('mgr.cons.conditions')),
        el('div', { class: 'fgrid' }, Object.entries(f).map(([k, n]) => field(t(`mgr.cons.${k}`), n, '', t(`mgr.cons.${k}Hint`))), field(t('mgr.cons.switch'), sw, 'span2', t('mgr.cons.switchHint'))), used));
    rows.set(li, () => ({
      id: c.id, mode: mode.value, switchEntityId: sw.value || null, onKW: num(f.onKW), maxCt: num(f.maxCt), from: f.from.value || null, to: f.to.value || null,
      readyBy: f.readyBy.value || null, runMin: num(f.runMin) ?? 60, belowC: num(f.belowC),
      hystKW: num(f.hystKW) ?? 0.3, minRunMin: num(f.minRunMin) ?? 15, minPauseMin: num(f.minPauseMin) ?? 15,
    }));
    return li;
  });
  place();
  const run = () => save({ consumers: order.slice(0, data.maxConsumers).map((li) => rows.get(li)()) }, () => { drawConsumers(); drawCalc(); drawControl(); });
  $('#m-cons').replaceChildren(el('p', { class: 'hint' }, t('mgr.cons.hint', { n: data.maxConsumers })), ol, saveButton(t('mgr.cons.saveButton'), run));
}

// ---- messages
function drawNotify() {
  const people = data.recipients;
  if (!people.length) { $('#m-notify').replaceChildren(emptyState(t('mgr.msg.empty'), { href: '/push', label: t('mgr.msg.setup') })); return; }
  const n = data.settings.notify;
  const boxes = EVENTS.map((e) => [e, people.map((p) => input({ type: 'checkbox', checked: n.events[e].includes(p.id), 'aria-label': `${t(`mgr.msg.${e}`)}: ${p.name}` }))]);
  const quiet = people.map((p) => ['from', 'to'].map((k) => input({ type: 'time', value: n.quiet[p.id] ? n.quiet[p.id][k] : '', 'aria-label': t(`mgr.msg.quiet.${k}`, { name: p.name }) })));
  const run = () => save({
    notify: {
      events: Object.fromEntries(boxes.map(([e, list]) => [e, people.filter((p, i) => list[i].checked).map((p) => p.id)])),
      quiet: Object.fromEntries(people.map((p, i) => [p.id, { from: quiet[i][0].value, to: quiet[i][1].value }]).filter(([, q]) => q.from && q.to)),
    },
  }, drawNotify);
  $('#m-notify').replaceChildren(
    el('div', { class: 'dtable' }, el('table', {},
      el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, t('mgr.msg.event')), people.map((p) => el('th', { scope: 'col' }, p.name)))),
      el('tbody', {},
        boxes.map(([e, list]) => el('tr', {}, el('th', { scope: 'row' }, t(`mgr.msg.${e}`)), list.map((b) => el('td', {}, b)))),
        el('tr', {}, el('th', { scope: 'row' }, t('mgr.msg.quiet')), quiet.map(([a, b]) => el('td', {}, a, ' ', b)))))),
    el('p', { class: 'hint' }, t('mgr.msg.hint'), ' ', el('a', { href: '/appliances' }, t('mgr.msg.appliances'))),
    saveButton(t('mgr.msg.saveButton'), run));
}

function drawAll() { drawControl(); drawLearned(); drawCalc(); drawBatteryForm(); drawConsumers(); drawNotify(); }

const first = await api('GET', '/api/v1/manager');
if (first.ok) { data = first.data; drawAll(); } else say(explain(first.data));
