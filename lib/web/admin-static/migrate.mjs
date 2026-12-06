// /migrate: import from the old Advanced Rules plugin: batches of <= 60 KB, then a report that survives the reload.
// API: POST /api/v1/rules/import-legacy (JSON batches) or /import-legacy-db (the old .db in one octet-stream request). textContent only.
import { legacyBatches, legacySettings } from './rules-model.mjs';
import { el, loadLang } from './ui.mjs';

const { t: T, fmtNumber } = await loadLang();
const $ = (s) => document.querySelector(s);
const say = (m) => { $('#msg').textContent = m; };
const LEGACY_KEY = 'rd-legacy-report';
const KINDS = [['variables', 'rules.ui.legacy.variables'], ['groups', 'rules.ui.legacy.groups'], ['timeProfiles', 'rules.ui.legacy.timeProfiles'], ['calendarEvents', 'rules.ui.legacy.calendarEvents']];

async function api(method, url, body) {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.status === 401) { location.reload(); return null; }
  return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) };
}

// catalogue text of a coded note, the English API text when the code is unknown here
const coded = (prefix, code, params, fallback) => {
  if (typeof code !== 'string') return fallback;
  const k = `${prefix}.${code}`;
  const v = T(k, params || {});
  return v === k ? fallback : v;
};
const ERRORS = { 'legacy.notSqlite': 'notSqlite', 'legacy.tooLarge': 'tooLarge', 'legacy.notAdvancedRules': 'notAdvancedRules' };
const SQLITE_MAGIC = 'SQLite format 3\0';

// db | export | config | null (the message is already shown)
async function classify(file) {
  const head = new TextDecoder('latin1').decode(await file.slice(0, 16).arrayBuffer());
  if (/\.(db|sqlite)$/i.test(file.name) || head === SQLITE_MAGIC) return { kind: 'db', file };
  let obj;
  try { obj = JSON.parse(await file.text()); } catch (err) { say(T('rules.json.badJson', { msg: err.message })); return null; }
  const isObj = obj !== null && typeof obj === 'object' && !Array.isArray(obj);
  if (Array.isArray(obj) || (isObj && (Array.isArray(obj.rules) || Array.isArray(obj.triggers)))) return { kind: 'export', obj };
  return { kind: isObj ? 'config' : null, obj };
}

async function uploadDb(file) {
  say(T('migrate.db.uploading'));
  const bar = $('#import-progress');
  bar.hidden = false;
  try {
    // the whole file in one request; the server reads it with fixed queries and keeps nothing of it
    const r = await fetch('/api/v1/rules/import-legacy-db', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
    if (r.status === 401) { location.reload(); return null; }
    say(T('migrate.db.converting'));
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = ERRORS[data.code];
      say(e ? T(`migrate.err.${e}`) : T('rules.ui.legacy.stopped', { msg: data.error || r.status }));
      return null;
    }
    return data;
  } catch (err) { say(T('rules.ui.legacy.stopped', { msg: err.message })); return null; } finally { bar.hidden = true; }
}

async function importExport(obj) {
  const lb = legacyBatches(obj);
  if (lb.error) { say(lb.error); return null; }
  if (!confirm(T('rules.ui.legacy.confirm', { n: lb.count }))) return null;
  const rep = { rules: [], tables: { problems: [], problemCodes: [] }, notes: [], noteCodes: [] };
  for (const [k] of KINDS) rep.tables[k] = { new: 0, existing: 0, skipped: 0 };
  for (const b of lb.batches) {
    say(T('rules.ui.legacy.importing'));
    const r = await api('POST', '/api/v1/rules/import-legacy', b);
    if (!r) return null;
    if (!r.ok) { say(T('rules.ui.legacy.stopped', { msg: r.data.error || r.status })); return null; }
    rep.rules.push(...(r.data.rules || []));
    for (const [k] of KINDS) for (const f of ['new', 'existing', 'skipped']) rep.tables[k][f] += (r.data.tables && r.data.tables[k] && r.data.tables[k][f]) || 0;
    rep.tables.problems.push(...((r.data.tables && r.data.tables.problems) || []));
    rep.tables.problemCodes.push(...((r.data.tables && r.data.tables.problemCodes) || []));
    rep.notes = r.data.notes || rep.notes;
    rep.noteCodes = r.data.noteCodes || rep.noteCodes;
  }
  for (const name of lb.tooBig) rep.rules.push({ id: null, name, status: 'failed', steps: 0, attention: 0, notes: [{ path: '', level: 'attention', message: T('rules.ui.legacy.tooBig') }] });
  return rep;
}

$('#import-legacy').addEventListener('click', () => $('#import-legacy-file').click());
$('#import-legacy-file').addEventListener('change', async (ev) => {
  const files = [...ev.target.files];
  ev.target.value = '';
  if (!files.length) return;
  const found = [];
  for (const f of files) { const c = await classify(f); if (!c) return; found.push(c); }
  const pick = (k) => found.find((c) => c.kind === k);
  const settings = pick('config') ? legacySettings(pick('config').obj) : [];
  const db = pick('db');
  const exp = pick('export');
  let rep = null;
  if (db) {
    if (!confirm(T('migrate.db.confirm', { name: db.file.name, mb: fmtNumber(db.file.size / 1048576, 1) }))) return;
    rep = await uploadDb(db.file);
    if (!rep) return;
  } else if (exp) {
    rep = await importExport(exp.obj);
    if (!rep) return;
  } else if (pick('config')) {
    renderSettings(settings); // the config file never leaves the browser
    say('');
    return;
  } else { say(T('rules.json.notLegacy')); return; }
  sessionStorage.setItem(LEGACY_KEY, JSON.stringify({ ...rep, settings }));
  location.reload();
});

// the few settings of the old config.json that exist here too: shown, never applied
function renderSettings(list) {
  const box = $('#legacy-settings');
  if (!list || !list.length) { box.hidden = true; box.replaceChildren(); return; }
  box.replaceChildren(
    el('h2', {}, T('migrate.settings.heading')),
    el('p', { class: 'hint' }, T('migrate.settings.manual')),
    el('ul', {}, list.map((x) => el('li', {}, `${T(x.labelKey)}: ${x.value} `, el('a', { href: x.href }, x.href)))));
  box.hidden = false;
}

const note = (x) => [x.path, coded('migrate.note', x.code, x.params, x.message)].filter(Boolean).join(': ');
function renderLegacyReport(rep) {
  const box = $('#legacy-report');
  const n = (s) => rep.rules.filter((r) => r.status === s).length;
  const tab = KINDS.map(([k, l]) => T('rules.ui.legacy.tab', { what: T(l), new: rep.tables[k].new, existing: rep.tables[k].existing })).join('; ');
  const dismiss = el('button', { type: 'button', id: 'legacy-dismiss' }, T('rules.ui.legacy.dismiss'));
  dismiss.addEventListener('click', () => { sessionStorage.removeItem(LEGACY_KEY); box.hidden = true; box.replaceChildren(); });
  const rows = rep.rules.map((r) => el('tr', {},
    el('td', {}, r.id && r.status !== 'failed' ? el('a', { href: `/rules#rule=${encodeURIComponent(r.id)}` }, r.name) : r.name, r.wasEnabled ? el('small', { class: 'hint' }, ` (${T('rules.ui.legacy.wasOn')})`) : null),
    el('td', {}, ['imported', 'needs-attention', 'skipped', 'updated', 'failed'].includes(r.status) ? T(`rules.ui.legacy.st.${r.status}`) : r.status),
    el('td', {}, r.attention ? T('rules.ui.legacy.steps', { n: r.attention, total: r.steps }) : ''),
    el('td', {}, el('ul', {}, (r.notes || []).map((x) => el('li', {}, note(x)))))));
  box.replaceChildren(
    el('h2', {}, T('rules.ui.importLegacy')),
    el('p', {}, T('rules.ui.legacy.summary', { total: rep.rules.length, imported: n('imported'), attention: n('needs-attention'), skipped: n('skipped'), updated: n('updated'), failed: n('failed'), tables: tab })),
    el('table', {}, el('tbody', {}, rows)),
    rep.tables.problems.length ? el('ul', { id: 'legacy-problems' }, rep.tables.problems.map((x, i) => el('li', {}, coded('migrate.note', ((rep.tables.problemCodes || [])[i] || {}).code, ((rep.tables.problemCodes || [])[i] || {}).params, x)))) : null,
    el('ul', { id: 'legacy-notes' }, rep.notes.map((x, i) => el('li', {}, coded('migrate.global', ((rep.noteCodes || [])[i] || {}).code, {}, x)))),
    dismiss);
  box.hidden = false;
}
try { const raw = sessionStorage.getItem(LEGACY_KEY); if (raw) { const rep = JSON.parse(raw); renderSettings(rep.settings); renderLegacyReport(rep); } } catch { sessionStorage.removeItem(LEGACY_KEY); }
