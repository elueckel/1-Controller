// /log: system-wide log (rules, commands, system events, AI audit). textContent only; texts from the catalogue (t/tn); API: /api/v1/log, /api/v1/rules, /api/v1/settings/rules, /api/v1/status.
import { el, icon, loadLang, api, say, field } from './ui.mjs';
import { outcome, outcomeTitle, GLYPH } from './log-outcome.mjs';

const PAGE = 50;
const KEEP = [7, 30, 90, 365];
const SRC = ['all', 'rule', 'command', 'system', 'ai'];
const VERDICTS = ['fired', 'denied', 'error', 'failed', 'unconfirmed', 'skipped', 'manual'];
const SRC_ICON = { rule: 'rules', command: 'power', system: 'gear', ai: 'spark' };
const LEVEL_ICON = { err: 'error', warn: 'warn' };
const $ = (s) => document.querySelector(s);

const I = await loadLang();
const { t, tn, fmtDateTime } = I;
let tz = 'UTC';
let offset = 0;
let total = 0;
const f = { rule: '', entity: '', src: 'all', verdict: '', day: '', q: '', errors: false };

const codeKey = (c) => `log.code.${c}`;
const known = (k) => t(k) !== k;
// the English title is the fallback when the catalogue has no text for the code
function title(r) {
  if (r.code && known(codeKey(r.code))) return t(codeKey(r.code), r.params && typeof r.params === 'object' ? r.params : {});
  return r.title;
}

function line(r) {
  const denied = r.src === 'rule' && r.verdict === 'denied';
  const main = denied ? t('log.notRun', { why: r.why || r.title }) : r.verdict === 'fired' ? outcomeTitle(r, t) : title(r);
  const sub = [];
  if (r.ruleName) sub.push(r.ruleName);
  if (denied && r.trigger) sub.push(t('log.trigger', { trigger: r.trigger }));
  if (r.detail && !denied) sub.push(r.detail);
  if (r.verdict && r.src !== 'rule') sub.push([`log.verdict.${r.verdict}`, `cmd.${r.verdict}`].find(known) ? t([`log.verdict.${r.verdict}`, `cmd.${r.verdict}`].find(known)) : r.verdict);
  if (r.hint && (r.hint.kind === 'scene' || r.hint.kind === 'group')) sub.push(t(`cmd.hint.${r.hint.kind}`, { name: String(r.hint.name || '') }));
  return { main, sub: sub.join(' | ') };
}

// state glyph before the status word: shape and text, never colour alone
function mark(r) {
  const o = outcome(r);
  if (!o) return null;
  const name = t(`log.outcome.${o.state}`);
  return el('span', { class: `outcome ${o.state}`, title: name, role: 'img', 'aria-label': name }, GLYPH[o.state], ' ');
}

function row(r) {
  const { main, sub } = line(r);
  return el('tr', { class: `log-${r.level}` },
    el('td', {}, fmtDateTime(r.ts, tz)),
    el('td', { title: t(`log.src.${r.src}`) }, icon(LEVEL_ICON[r.level] || SRC_ICON[r.src] || 'info', 16)),
    el('td', {}, el('div', {}, mark(r), main), sub ? el('div', { class: 'hint' }, sub) : null));
}

function query(extra = {}) {
  const p = new URLSearchParams();
  if (f.day) p.set('day', f.day);
  if (f.src !== 'all') p.set('src', f.src);
  if (f.rule) p.set('ruleId', f.rule);
  if (f.entity) p.set('entityId', f.entity);
  if (f.verdict) p.set('verdict', f.verdict);
  if (f.q) p.set('q', f.q);
  if (f.errors) p.set('errors', '1');
  for (const [k, v] of Object.entries(extra)) p.set(k, String(v));
  return p.toString();
}

function renderLast(r) {
  const box = $('#log-last-root');
  if (!r) { box.replaceChildren(el('p', {}, t('log.noError'))); return; }
  box.replaceChildren(el('p', {}, el('strong', {}, fmtDateTime(r.ts, tz)), ' ', line(r).main));
}

function renderEntries(rows) {
  const root = $('#log-root');
  if (!rows.length) { root.replaceChildren(el('p', { class: 'empty' }, t('log.none'))); return; }
  const from = offset + 1;
  const to = offset + rows.length;
  root.replaceChildren(
    el('table', {}, el('thead', {}, el('tr', {}, el('th', {}, t('log.colTime')), el('th', {}, t('log.colKind')), el('th', {}, t('log.colEntry')))), el('tbody', {}, rows.map(row))),
    el('div', { class: 'actions' },
      el('button', { type: 'button', 'data-act': 'prev', disabled: offset <= 0 }, t('log.prev')),
      el('span', {}, t('log.range', { from, to, total })),
      el('button', { type: 'button', 'data-act': 'next', disabled: to >= total }, t('log.next'))));
}

async function load() {
  const r = await api('GET', `/api/v1/log?${query({ limit: PAGE, offset })}`);
  if (!r.ok) { say(t('log.loadFailed')); return; }
  say();
  total = r.data.total || 0;
  renderLast(r.data.lastError);
  renderEntries(r.data.rows || []);
  for (const [fmt, id] of [['csv', '#log-csv'], ['json', '#log-json']]) { const a = $(id); if (a) a.setAttribute('href', `/api/v1/log/export?${query({ format: fmt })}`); }
}

const select = (opts, value, onchange) => {
  const s = el('select', {}, opts.map(([v, text]) => el('option', { value: v, selected: v === value }, text)));
  s.addEventListener('change', () => { onchange(s.value); });
  return s;
};
const reload = () => { offset = 0; load(); };

async function renderFilter() {
  const rl = await api('GET', '/api/v1/rules');
  const rules = Array.isArray(rl.data) ? rl.data : [];
  const text = (prop, ph) => {
    const i = el('input', { type: 'text', value: f[prop], placeholder: ph });
    i.addEventListener('change', () => { f[prop] = i.value.trim(); reload(); });
    return i;
  };
  const day = el('input', { type: 'date', value: f.day });
  day.addEventListener('change', () => { f.day = day.value; reload(); });
  const err = el('input', { type: 'checkbox' });
  err.addEventListener('change', () => { f.errors = err.checked; reload(); });
  $('#log-filter-root').replaceChildren(
    field(t('log.fDay'), day),
    field(t('log.fSource'), select(SRC.map((s) => [s, t(`log.src.${s}`)]), f.src, (v) => { f.src = v; reload(); })),
    field(t('log.fRule'), select([['', t('log.all')], ...rules.map((r) => [r.id, r.name || r.id])], f.rule, (v) => { f.rule = v; reload(); })),
    field(t('log.fResult'), select([['', t('log.all')], ...VERDICTS.map((v) => [v, t(`log.verdict.${v}`)])], f.verdict, (v) => { f.verdict = v; reload(); })),
    field(t('log.fDevice'), text('entity', t('log.fDeviceHint'))),
    field(t('log.fSearch'), text('q', '')),
    field(t('log.onlyErrors'), err));
}

async function renderKeep() {
  const s = await api('GET', '/api/v1/settings/rules');
  const cur = Number(s.data.logRetentionDays) || 30;
  const days = KEEP.includes(cur) ? KEEP : [...KEEP, cur].sort((a, b) => a - b);
  const sel = select(days.map((d) => [String(d), tn('log.days', d)]), String(cur), async (v) => {
    const r = await api('PUT', '/api/v1/settings/rules', { logRetentionDays: Number(v) });
    say(r.ok ? t('log.keepSaved') : t('log.keepFailed'));
  });
  $('#log-keep-root').replaceChildren(
    el('div', { class: 'fgrid' }, field(t('log.keepFor'), sel)),
    el('p', { class: 'hint' }, t('log.keepHint')),
    el('div', { class: 'actions' },
      el('a', { id: 'log-csv', href: '#', download: '' }, icon('download', 16), ' ', t('log.exportCsv')),
      el('a', { id: 'log-json', href: '#', download: '' }, icon('download', 16), ' ', t('log.exportJson')),
      el('button', { type: 'button', class: 'danger', 'data-act': 'clear' }, icon('trash', 16), ' ', t('log.clear'))));
}

document.addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  if (b.dataset.act === 'prev') { offset = Math.max(0, offset - PAGE); load(); }
  if (b.dataset.act === 'next') { offset += PAGE; load(); }
  if (b.dataset.act === 'clear') {
    if (!confirm(t('log.clearConfirm'))) return;
    const r = await api('POST', '/api/v1/log/clear', { confirm: true });
    say(r.ok ? t('log.cleared') : t('log.clearFailed'));
    if (r.ok) reload();
  }
});

const st = await api('GET', '/api/v1/status');
if (st.ok && st.data.timeZone) tz = st.data.timeZone;
f.day = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
await renderFilter();
await renderKeep();
await load();
