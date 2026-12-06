// /integrations: module list, built-in switch, sandbox self-check (docs/modules.md).
// API: GET /api/v1/modules, PUT /api/v1/modules/builtin, POST /api/v1/modules/selfcheck, PUT /api/v1/modules/uploads,
// POST /api/v1/modules/upload (a package file), POST /api/v1/modules/<id>/approve|rollback|enable|disable, DELETE /api/v1/modules/<id>.
// textContent only (createElement): module names, descriptions, hosts and log lines are DATA from a manifest or a child, never HTML.
import { el, loadLang, explain, api, field } from './ui.mjs';

const I = await loadLang();
const { t } = I;
const $ = (s) => document.querySelector(s);
const lang = document.documentElement.lang === 'en' ? 'en' : 'de';
const say = (text) => { $('#msg').textContent = text; };
const pick = (o) => (o && (o[lang] || o.en)) || '';
const PAGE = { sigenergy: '/sigenergy', shelly: '/shelly' }; // the bespoke settings page of a built-in module (fixed here, never from a module)
const li = (label, ...rest) => el('li', {}, el('strong', {}, label), ': ', ...rest);
const yesNo = (v) => (v === null || v === undefined ? t('modules.check.na') : v ? t('common.yes') : t('common.no'));

const netText = (n) => `${n.proto}://${n.host}:${n.port}${n.guard ? ` (${n.guard})` : ''}`;
const POST = async (url, body, after) => { const r = await api('POST', url, body); say(r.ok ? after : explain(r.data)); await load(); return r; };

// The permission screen: what the package may do, its sha256, what changed against the approved version, and the second explicit click.
function permScreen(id, pend) {
  const p = pend.permissions;
  const btn = el('button', { type: 'button', class: 'primary' }, t('modules.approve'));
  btn.addEventListener('click', () => POST(`/api/v1/modules/${id}/approve`, { version: pend.version, sha256: pend.sha256 }, t('modules.approve.done')));
  const diff = pend.diff ? (pend.diff.changed ? el('p', { class: 'ac-status warn' }, `${t('modules.perm.changed')}: ${[...pend.diff.added.map((x) => `+ ${x}`), ...pend.diff.removed.map((x) => `- ${x}`)].join(', ')}`) : el('p', { class: 'hint' }, t('modules.perm.same'))) : null;
  return el('div', { class: 'ac-perm' },
    el('h4', {}, `${t('modules.perm.title')} v${pend.version}`),
    el('p', { class: 'ac-status warn' }, t('modules.perm.warn')),
    el('p', { class: 'hint' }, t('modules.perm.hostsNote')),
    el('ul', {},
      li(t('modules.sha'), el('code', {}, pend.sha256)),
      li(t('modules.perm.reads'), p.reads.join(', ') || t('modules.perm.none')),
      li(t('modules.perm.writes'), p.writes.length ? p.writes.join(', ') : t('modules.perm.noWrites')),
      li(t('modules.perm.hosts'), p.net.length ? p.net.map(netText).join(', ') : t('modules.perm.noHosts')),
      li(t('modules.perm.secrets'), p.secrets.length ? p.secrets.join(', ') : t('modules.perm.noSecrets'))),
    diff,
    el('div', { class: 'actions' }, btn));
}

function uploadControls(m) {
  const u = m.upload;
  const mk = (label, fn) => { const b = el('button', { type: 'button' }, label); b.addEventListener('click', fn); return b; };
  const id = m.id;
  const buttons = [];
  if (u.active && !u.enabled) buttons.push(mk(t('modules.enable'), () => POST(`/api/v1/modules/${id}/enable`, {}, t('modules.enable.done'))));
  if (u.enabled) buttons.push(mk(t('modules.disable'), () => POST(`/api/v1/modules/${id}/disable`, {}, t('modules.disable.done'))));
  if (u.previous) buttons.push(mk(`${t('modules.rollback')} (v${u.previous})`, () => POST(`/api/v1/modules/${id}/rollback`, {}, t('modules.rollback.done'))));
  buttons.push(mk(t('modules.remove'), async () => {
    if (!confirm(t('modules.remove.confirm'))) return;
    const r = await api('DELETE', `/api/v1/modules/${id}`);
    say(r.ok ? t('modules.remove.done') : explain(r.data));
    await load();
  }));
  return [
    u.pending ? permScreen(id, u.pending) : null,
    el('div', { class: 'actions' }, ...buttons, el('a', { href: `/integrations/${id}` }, t('modules.openSettings'))),
  ];
}

function moduleCard(m) {
  const p = m.permissions;
  const running = m.mode === 'module' || !m.bundled;
  const state = m.bundled && !running ? t('modules.state.inproc') : t(`modules.state.${m.state}`);
  const hosts = p.hosts.length ? p.hosts.map((h) => `${h.proto}://${h.host}:${h.port}${h.guard ? ` (${h.guard})` : ''}`).join(', ') : t('modules.perm.noHosts');
  return el('article', { class: 'mod' },
    el('h3', {}, pick(m.name), ' ', el('span', { class: 'hint' }, `v${m.version}`)),
    el('p', { class: 'hint' }, pick(m.description)),
    el('ul', {},
      li(t('modules.source'), m.bundled ? t('modules.source.bundled') : t('modules.source.uploaded')),
      m.upload ? li(t('modules.upstate'), t(`modules.upstate.${m.upload.state}`)) : null,
      li(t('modules.runtime'), m.upload ? t(`modules.state.${m.state}`) : state, m.reason ? ` - ${m.reason}` : ''),
      running ? li(t('modules.health'), t(`modules.health.${m.health.status}`), m.health.message ? ` - ${m.health.message}` : '') : null,
      running && m.rssMb !== null ? li(t('modules.rss'), `${m.rssMb} MB`) : null,
      running ? li(t('modules.faults'), `${m.crashes} / ${m.violations}`) : null,
      li(t('modules.perm.reads'), p.reads.join(', ') || t('modules.perm.none')),
      li(t('modules.perm.writes'), p.writes.length ? p.writes.join(', ') : t('modules.perm.noWrites')),
      li(t('modules.perm.hosts'), hosts),
      li(t('modules.perm.secrets'), p.secrets.length ? p.secrets.join(', ') : t('modules.perm.noSecrets'))),
    PAGE[m.id] ? el('p', {}, el('a', { href: PAGE[m.id] }, t('modules.openSettings'))) : null,
    ...(m.upload ? uploadControls(m) : []),
    el('details', { class: 'ac-adv' },
      el('summary', {}, t('common.advanced')),
      el('p', { class: 'hint' }, `${t('modules.sha')}: ${m.sha256}`),
      el('p', { class: 'hint' }, t('modules.log')),
      m.logs.length ? el('pre', {}, m.logs.map((l) => `${l.level} ${l.text}`).join('\n')) : el('p', { class: 'empty' }, t('modules.log.none'))));
}

function switchRows(d) {
  return Object.entries(d.builtin).map(([id, mode]) => {
    const m = d.modules.find((x) => x.id === id);
    const sel = el('select', { 'data-mod': id }, el('option', { value: 'inproc' }, t('modules.mode.inproc')), el('option', { value: 'module', disabled: !d.permissionFlag }, t('modules.mode.module')));
    sel.value = mode;
    const btn = el('button', { type: 'button' }, t('modules.switch.apply'));
    btn.addEventListener('click', async () => {
      const r = await api('PUT', '/api/v1/modules/builtin', { id, mode: sel.value });
      say(r.ok ? t('modules.switch.done') : explain(r.data));
      if (r.ok) paint(r.data);
    });
    return el('div', { class: 'fgrid' }, field(m ? pick(m.name) : id, sel), el('div', { class: 'actions' }, btn));
  });
}

function checkBox(r) {
  if (!r) return el('p', { class: 'empty' }, t('modules.selfcheck.never'));
  return el('div', {},
    el('p', { class: `ac-status ${r.passed ? 'ok' : 'err'}` }, el('strong', {}, r.passed ? t('modules.selfcheck.passed') : t('modules.selfcheck.failed'))),
    r.childUnprivileged === false ? el('p', { class: 'ac-status warn' }, t('modules.selfcheck.childShared')) : null,
    el('ul', {},
      li(t('modules.selfcheck.node'), r.node),
      li(t('modules.selfcheck.flag'), yesNo(r.permissionFlag)),
      ...Object.entries(r.checks || {}).map(([k, v]) => li(t(`modules.check.${k}`), yesNo(v)))));
}

function paintUpload(d) {
  $('#mod-uploads-on').checked = d.uploads;
  $('#mod-upload-form').hidden = !d.uploads;
  const ok = d.selfcheck && d.selfcheck.passed && d.selfcheck.node === d.node;
  $('#mod-perm').replaceChildren(d.uploads && !ok ? el('p', { class: 'hint' }, t('modules.upload.needCheck')) : '');
}

function paint(d) {
  paintUpload(d);
  $('#mod-items').replaceChildren(...d.modules.map(moduleCard));
  $('#mod-switch-rows').replaceChildren(...switchRows(d), d.permissionFlag ? '' : el('p', { class: 'hint' }, t('modules.unsupported')));
  $('#mod-check').replaceChildren(checkBox(d.selfcheck));
}

async function load() {
  const r = await api('GET', '/api/v1/modules');
  if (r.ok) paint(r.data);
  return r;
}

$('#mod-uploads-apply').addEventListener('click', async () => {
  const r = await api('PUT', '/api/v1/modules/uploads', { enabled: $('#mod-uploads-on').checked });
  say(r.ok ? t('modules.upload.switched') : explain(r.data));
  if (r.ok) paint(r.data);
});

$('#mod-upload-go').addEventListener('click', async () => {
  const f = $('#mod-file').files[0];
  if (!f) { say(t('modules.upload.pick')); return; }
  say(t('modules.upload.running'));
  // the package goes up as it is (JSON text); the server validates everything, nothing in it is trusted here
  const res = await fetch('/api/v1/modules/upload', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: await f.text() });
  const data = await res.json().catch(() => ({}));
  say(res.ok ? t('modules.upload.done') : explain(data));
  $('#mod-file').value = '';
  await load();
});

$('#mod-run').addEventListener('click', async () => {
  say(t('modules.selfcheck.running'));
  const r = await api('POST', '/api/v1/modules/selfcheck');
  if (!r.ok) { say(explain(r.data)); return; }
  say('');
  $('#mod-check').replaceChildren(checkBox(r.data));
});

await load();
// status and memory change by themselves; the switch and the check result are left alone while the admin works with them
setInterval(async () => {
  if ($('#mod-items details[open]')) return; // do not close a fold the admin is reading
  const r = await api('GET', '/api/v1/modules');
  if (r.ok) $('#mod-items').replaceChildren(...r.data.modules.map(moduleCard));
}, 5000);
