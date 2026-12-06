// Serves two pages: /ai (drafts, requests, generate, paste, prompt) and /ai-settings (provider, chat, insights, usage, catalogue, log).
// Each part runs only when its elements exist. All text goes through t() and textContent / attributes.
import { loadLang, explain, icon } from './ui.mjs';

// old bookmarks like /ai#provider: the sections moved to /ai-settings (fixed list and fixed path, so no open redirect)
const MOVED = ['provider', 'chat', 'usage-card', 'insights', 'catalogue', 'audit-card'];
if (location.pathname === '/ai' && MOVED.includes(location.hash.slice(1))) location.replace('/ai-settings' + location.hash);
const { t, fmtDateTime } = await loadLang();
const $ = (sel, el) => (el || document).querySelector(sel);
const say = (m) => { $('#msg').textContent = m; };
const on = (sel, ev, fn) => { const e = $(sel); if (e) e.addEventListener(ev, fn); };
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
  el.append(...kids.flat().filter((x) => x != null && x !== false));
  return el;
};
async function api(method, url, body) {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.status === 401) { location.reload(); return null; }
  return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) };
}
// home time zone from /api/v1/status; household formatter instead of the browser locale
let tz = 'UTC';
await fetch('/api/v1/status').then((r) => r.json()).then((s) => { if (s && s.timeZone) tz = s.timeZone; }).catch(() => {});
const when = (ms) => (ms ? fmtDateTime(ms, tz) : '');
// a readable place for the path (tiles[2].label -> "Tile 3, label"); anything unknown keeps its raw path
const PATH_WORDS = ['tiles', 'values', 'rooms', 'label', 'icon', 'visibleTo', 'link', 'type', 'name', 'triggers', 'branches', 'actions', 'conditions', 'entityId', 'ruleId', 'varId'];
const placeOf = (path) => {
  if (!path) return t('ai.draft.noPath');
  const parts = String(path).match(/[A-Za-z]+|\[\d+\]/g) || [];
  const out = [];
  for (const p of parts) {
    const n = /^\[(\d+)\]$/.exec(p);
    if (n) { if (out.length) out[out.length - 1] += ` ${Number(n[1]) + 1}`; } else out.push(PATH_WORDS.includes(p) ? t(`ai.path.${p}`) : p);
  }
  return out.join(' › ');
};
const errLine = (e) => `${placeOf(e.path)}: ${e.message}`;
// a catalogue word for a server code (draft kind, state); unknown codes show as they are
const word = (prefix, code) => { const k = `${prefix}.${code}`; const v = t(k); return v === k ? String(code) : v; };

const names = new Map(); // real id -> name, for the tile list
async function loadNames() {
  for (const url of ['/api/v1/entities', '/api/v1/variables', '/api/v1/rules']) {
    const r = await api('GET', url);
    if (r && r.ok && Array.isArray(r.data)) for (const x of r.data) names.set(x.id, x.alias || x.name);
  }
}

function view(d) {
  const box = $('#view');
  box.textContent = '';
  box.append(h('h3', {}, t('ai.draft.title', { id: d.id.slice(0, 8), kind: word('ai.kind', d.kind), state: word('ai.state', d.status) })));
  if (d.errors.length) box.append(h('ul', { class: 'err' }, d.errors.map((e) => h('li', {}, errLine(e)))));
  if (d.kind === 'panel' && d.json) {
    const tiles = [...(d.json.values || []), ...(d.json.tiles || [])];
    box.append(h('ul', {}, tiles.map((x) => {
      const l = x.link || {};
      return h('li', {}, `${x.label} | ${x.icon} | ${l.type} | ${names.get(l.entityId || l.ruleId || l.varId) || ''}`);
    })));
  } else if (d.json) box.append(h('p', {}, h('a', { href: `/rules#ai-draft=${encodeURIComponent(d.id)}` }, t('ai.draft.open'))));
  box.append(h('pre', {}, d.json ? JSON.stringify(d.json, null, 2) : d.raw || ''));
}

async function act(d, what) {
  if (what === 'approve' && !confirm(t('ai.approve.confirm'))) return;
  const r = await api('POST', `/api/v1/ai/drafts/${encodeURIComponent(d.id)}/${what}`);
  if (!r) return;
  say(r.ok ? (what === 'approve' ? t('ai.approve.done', { kind: word('ai.kind', r.data.created.type) }) : t('ai.rejected')) : explain(r.data));
  if (r.data.errors) view({ ...d, errors: r.data.errors });
  refresh();
}

let provider = { enabled: false };
let presets = {};
const headerText = (o) => Object.entries(o || {}).map(([k, v]) => `${k}: ${v}`).join('\n');
const presetNote = (name) => { const k = `ai.presetNote.${name}`; const v = t(k); return v !== k ? v : (presets[name] || {}).note || ''; };
async function loadSettings() {
  const r = await api('GET', '/api/v1/settings/ai');
  if (!r || !r.ok) return;
  provider = r.data;
  presets = provider.presets || {};
  if ($('#aiset')) {
    $('#aien').checked = provider.enabled;
    $('#aipreset').value = provider.preset;
    $('#aiurl').value = provider.url;
    $('#aimodel').value = provider.model;
    $('#aiauth').value = provider.auth;
    $('#aikey').value = '';
    if (provider.hasKey) $('#aikey').setAttribute('placeholder', t('ai.key.placeholder')); else $('#aikey').removeAttribute('placeholder');
    $('#aitimeout').value = Math.round(provider.timeoutMs / 1000);
    $('#aimin').value = provider.minimise;
    $('#aitemp').checked = provider.temperature;
    $('#aijson').checked = provider.json;
    $('#aitokparam').value = provider.tokenParam;
    $('#aimaxtok').value = provider.maxTokens;
    $('#aiheaders').value = headerText(provider.extraHeaders);
    $('#ailim-hour').value = provider.limits.perHour;
    $('#ailim-day').value = provider.limits.perDay;
    $('#ailim-actor').value = provider.limits.perActorHour;
    $('#aiprice-in').value = provider.price.in;
    $('#aiprice-out').value = provider.price.out;
    $('#aicurrency').value = provider.price.currency;
    $('#aipresetnote').textContent = presetNote(provider.preset);
    $('#aikeyhint').textContent = provider.auth === 'none' ? t('ai.key.none') : provider.hasKey ? t('ai.key.stored') : t('ai.key.missing');
    $('#httpwarn').hidden = /^https:/i.test(provider.url);
  }
  const off = !provider.ready;
  $('#aistatus').replaceChildren(icon(off ? 'info' : 'check', 20), h('span', {}, t(!provider.enabled ? 'ai.status.off' : off ? 'ai.status.notReady' : 'ai.status.on')));
  $('#aistatus').className = `ac-status ${off ? 'info' : 'ok'}`;
  // hide-until-configured: the generator only shows once the provider works
  if ($('#gen')) {
    $('#genneeds').hidden = !off;
    $('#gen').hidden = off;
    $('#gbtn').disabled = off;
    $('#gbtn').setAttribute('aria-describedby', 'genoff');
    $('#genoff').textContent = off ? '' : t('ai.gen.sends');
  }
}

on('#aipreset', 'change', () => {
  const name = $('#aipreset').value;
  const p = presets[name];
  if (!p) return;
  const urls = Object.values(presets).map((x) => x.url);
  if (!$('#aiurl').value.trim() || urls.includes($('#aiurl').value.trim())) $('#aiurl').value = p.url;
  $('#aiauth').value = p.auth;
  $('#aitemp').checked = p.temperature;
  $('#aijson').checked = p.json;
  $('#aitokparam').value = p.tokenParam;
  $('#aipresetnote').textContent = presetNote(name);
});

// "Name: value" per line -> object, or null (and a message) on a bad line
function parseHeaders(text) {
  const out = {};
  for (const line of text.split('\n').map((l) => l.trim()).filter(Boolean)) {
    const i = line.indexOf(':');
    if (i < 1) { say(t('ai.tech.headersBad', { line: line.slice(0, 40) })); return null; }
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

async function loadUsage() {
  if (!$('#usage')) return;
  const r = await api('GET', '/api/v1/ai/usage');
  if (!r || !r.ok) return;
  const u = r.data;
  const cost = (w) => (w.cost == null ? t('ai.usage.na') : `${w.cost.toFixed(4)} ${u.price.currency}`);
  const row = (label, w) => h('tr', {}, [label, w.calls, w.promptTokens, w.completionTokens, cost(w)].map((x) => h('td', {}, String(x))));
  $('#usage tbody').replaceChildren(row(t('ai.usage.24h'), u.last24h), row(t('ai.usage.30d'), u.last30d));
  $('#usagenote').textContent = t('ai.usage.note', { hour: u.used.hour, perHour: u.limits.perHour, day: u.used.day, perDay: u.limits.perDay, actor: u.used.actorHour, perActor: u.limits.perActorHour, features: u.byFeature.map((f) => `${f.feature} ${f.calls}`).join(', ') || t('ai.usage.none') });
}

async function loadInsights() {
  if (!$('#insset')) return;
  const r = await api('GET', '/api/v1/ai/insights');
  if (!r || !r.ok) return;
  $('#aiins').checked = r.data.enabled;
  $('#aiinspush').checked = r.data.push;
  const can = provider.ready && provider.minimise === 'log';
  $('#insrun').disabled = !can;
  $('#insnote').textContent = t(can ? 'ai.ins.noteOn' : 'ai.ins.noteOff');
  const last = r.data.last;
  if (!last) { $('#insout').replaceChildren(h('p', { class: 'empty' }, t('ai.ins.none'))); return; }
  $('#insout').replaceChildren(h('p', { class: 'hint' }, t('ai.ins.head', { when: when(last.ts), model: last.model })), h('p', {}, last.summary), h('ul', {}, last.points.map((x) => h('li', {}, x))));
}
on('#insset', 'submit', async (ev) => {
  ev.preventDefault();
  const r = await api('PUT', '/api/v1/settings/ai', { insights: $('#aiins').checked, insightsPush: $('#aiinspush').checked });
  if (!r) return;
  say(r.ok ? t('ai.ins.saved') : explain(r.data));
  await loadSettings();
  loadInsights();
});
on('#insrun', 'click', async () => {
  $('#insrun').disabled = true;
  say(t('ai.asking'));
  const r = await api('POST', '/api/v1/ai/insights/run', {});
  if (r) say(r.ok ? t('ai.ins.created') : explain(r.data));
  await loadInsights();
  await loadChat();
  loadUsage();
  refresh();
});

async function loadRequests() {
  const r = await api('GET', '/api/v1/ai/requests');
  if (!r || !r.ok) return;
  const rows = r.data.map((d) => {
    const use = h('button', { type: 'button', 'aria-label': t('ai.aria.use', { text: d.prompt.slice(0, 40) }) }, t('ai.btn.use'));
    const dis = h('button', { type: 'button', 'aria-label': t('ai.aria.dismiss', { text: d.prompt.slice(0, 40) }) }, t('ai.btn.dismiss'));
    use.addEventListener('click', () => { $('#greq').value = d.prompt.slice(0, 500); $('#greq').focus(); });
    dis.addEventListener('click', async () => {
      const x = await api('POST', `/api/v1/ai/requests/${encodeURIComponent(d.id)}/dismiss`);
      if (x) say(x.ok ? t('ai.dismissed') : explain(x.data));
      refresh();
    });
    return h('tr', {}, h('td', {}, when(d.createdAt)), h('td', {}, d.prompt), h('td', {}, use, ' ', dis));
  });
  $('#requests').replaceChildren(...(rows.length ? rows : [h('tr', {}, h('td', { colspan: 3, class: 'empty' }, t('ai.requests.empty')))]));
}

async function refresh() {
  if ($('#drafts')) loadRequests();
  const r = $('#drafts') ? await api('GET', '/api/v1/ai/drafts') : null;
  if (r && r.ok) {
    $('#drafts').replaceChildren(...r.data.map((d) => h('tr', {}, [when(d.createdAt), word('ai.kind', d.kind), word('ai.state', d.status), d.errors.length ? errLine(d.errors[0]) : (d.json && d.json.name) || ''].map((x) => h('td', {}, String(x))),
      h('td', {},
        h('button', { type: 'button', 'aria-label': t('ai.aria.view', { id: d.id.slice(0, 8) }) }, t('ai.btn.view')), ' ',
        h('button', { type: 'button', 'aria-label': t('ai.aria.approve', { id: d.id.slice(0, 8) }), disabled: d.status !== 'pending' }, t('ai.btn.approve')), ' ',
        h('button', { type: 'button', 'aria-label': t('ai.aria.reject', { id: d.id.slice(0, 8) }), disabled: !['pending', 'invalid', 'requested'].includes(d.status) }, t('ai.btn.reject'))))));
    [...$('#drafts').children].forEach((tr, i) => {
      const [v, a, x] = tr.querySelectorAll('button');
      v.addEventListener('click', () => view(r.data[i]));
      a.addEventListener('click', () => act(r.data[i], 'approve'));
      x.addEventListener('click', () => act(r.data[i], 'reject'));
    });
  }
  const a = $('#audit') ? await api('GET', '/api/v1/ai/audit?limit=50') : null;
  if (a && a.ok) $('#audit').replaceChildren(...a.data.rows.map((e) => h('tr', {}, [when(e.ts), e.event, e.actor, e.result, e.feature || '', (e.prompt_tokens || 0) + (e.completion_tokens || 0) || '', e.detail || ''].map((x) => h('td', {}, String(x))))));
}

on('#paste', 'submit', async (ev) => {
  ev.preventDefault();
  const r = await api('POST', '/api/v1/ai/drafts', { kind: $('#pkind').value, text: $('#ptext').value });
  if (!r) return;
  say(r.ok ? t('ai.stored', { state: word('ai.state', r.data.status) }) : explain(r.data));
  if (r.ok) { view(r.data); if (r.data.status === 'pending') $('#ptext').value = ''; }
  refresh();
});
on('#prompt', 'submit', async (ev) => {
  ev.preventDefault();
  const r = await api('POST', '/api/v1/ai/prompt', { kind: $('#qkind').value, request: $('#qreq').value });
  if (!r) return;
  if (r.ok) $('#qout').value = JSON.stringify(r.data.messages, null, 2); else say(explain(r.data));
  refresh();
});

on('#aiset', 'submit', async (ev) => {
  ev.preventDefault();
  const extraHeaders = parseHeaders($('#aiheaders').value);
  if (!extraHeaders) return;
  const r = await api('PUT', '/api/v1/settings/ai', {
    enabled: $('#aien').checked, preset: $('#aipreset').value, url: $('#aiurl').value.trim(), model: $('#aimodel').value.trim(), auth: $('#aiauth').value, apiKey: $('#aikey').value,
    timeoutMs: Math.round(Number($('#aitimeout').value) * 1000), minimise: $('#aimin').value, ...($('#aimin').value === 'log' ? {} : { insights: false }), temperature: $('#aitemp').checked, json: $('#aijson').checked, tokenParam: $('#aitokparam').value, maxTokens: Number($('#aimaxtok').value), extraHeaders,
    limits: { perHour: Number($('#ailim-hour').value), perDay: Number($('#ailim-day').value), perActorHour: Number($('#ailim-actor').value) },
    price: { in: Number($('#aiprice-in').value), out: Number($('#aiprice-out').value), currency: $('#aicurrency').value.trim().toUpperCase() },
  });
  if (!r) return;
  say(r.ok ? t('ai.prov.saved') : explain(r.data));
  await loadSettings();
  loadInsights();
});
on('#aitest', 'click', async () => {
  const out = $('#aitestout');
  out.textContent = t('ai.test.running');
  const r = await api('POST', '/api/v1/ai/test-connection', {});
  if (!r) return;
  const d = r.data;
  if (!r.ok) out.textContent = explain(d);
  else if (d.ok) out.textContent = t('ai.test.ok', { ms: d.ms, model: d.model, json: t(d.jsonOk ? 'ai.test.jsonYes' : 'ai.test.jsonNo') });
  else out.textContent = t('ai.test.fail', { what: d.httpStatus ? `HTTP ${d.httpStatus}` : d.status, err: d.error ? ` (${d.error})` : '' });
  loadUsage();
  refresh();
});
on('#aimodels', 'click', async () => {
  const out = $('#aimodelsout');
  const list = $('#aimodellist');
  list.replaceChildren();
  out.textContent = t('ai.models.running');
  // typed values are sent for this call only; a blank key makes the server use the stored one
  const r = await api('POST', '/api/v1/ai/models', { url: $('#aiurl').value.trim(), auth: $('#aiauth').value, apiKey: $('#aikey').value });
  if (!r) return;
  const d = r.data;
  if (!r.ok) { out.textContent = explain(d); return; }
  if (!d.ok) { out.textContent = t('ai.test.fail', { what: d.httpStatus ? `HTTP ${d.httpStatus}` : d.status, err: d.error ? ` (${d.error})` : '' }); return; }
  out.textContent = t('ai.models.found', { n: d.models.length });
  list.append(...d.models.map((id) => h('button', { type: 'button', class: 'chip' }, id)));
  for (const b of list.children) b.addEventListener('click', () => { $('#aimodel').value = b.textContent; });
  loadUsage();
  refresh();
});
on('#gen', 'submit', async (ev) => {
  ev.preventDefault();
  const btn = $('#gbtn');
  btn.disabled = true;
  say(t('ai.asking'));
  const r = await api('POST', '/api/v1/ai/generate', { kind: $('#gkind').value, prompt: $('#greq').value });
  if (r) {
    say(r.ok ? t('ai.stored', { state: word('ai.state', r.data.status) }) : explain(r.data));
    if (r.ok) view(r.data);
  }
  await loadSettings();
  refresh();
  loadUsage();
});

// Chat in the user app: allowlists. Ids stay in memory (this is the admin port); every cell is built with textContent.
let chat = null;
const chk = (id, label, on, extra = {}) => { const el = h('input', { type: 'checkbox', id, 'aria-label': label, ...extra }); el.checked = on; return el; };
const BLOCKED = { 'touches a lock': 'ai.chat.blockedLock', 'sends alerts': 'ai.chat.blockedAlert' };
async function loadChat() {
  if (!$('#chset')) return;
  const r = await api('GET', '/api/v1/settings/ai-chat');
  if (!r || !r.ok) return;
  chat = r.data;
  const st = chat.settings;
  $('#chen').checked = st.enabled;
  $('#chen').disabled = !chat.providerReady && !st.enabled;
  $('#chlog').checked = st.logText;
  for (const el of document.querySelectorAll('[data-intent]')) el.checked = st.intents.includes(el.dataset.intent);
  $('#chvars tbody').replaceChildren(...chat.options.variables.map((v) => {
    const e = st.variables.find((x) => x.id === v.id);
    const vals = h('input', { type: 'text', 'aria-label': t('ai.chat.valsAria', { name: v.name }), value: e && v.type !== 'boolean' ? e.values.join(', ') : '', disabled: v.type === 'boolean' || null, size: 24 });
    if (v.type === 'boolean') vals.value = t('ai.chat.boolVals');
    return h('tr', { 'data-id': v.id, 'data-type': v.type }, h('td', {}, chk(`chv-${v.id}`, t('ai.chat.allowAria', { name: v.name }), Boolean(e))), h('td', {}, `${v.name} (${v.type})`), h('td', {}, vals));
  }));
  const blockedName = (r2) => t('ai.chat.never', { name: r2.name, why: BLOCKED[r2.blocked] ? t(BLOCKED[r2.blocked]) : r2.blocked });
  $('#chrules tbody').replaceChildren(...chat.options.rules.map((r2) => h('tr', { 'data-id': r2.id }, h('td', {}, chk(`chr-${r2.id}`, t('ai.chat.allowSkipAria', { name: r2.name }), st.skipRules.includes(r2.id), { disabled: r2.blocked ? true : null })), h('td', {}, r2.blocked ? blockedName(r2) : r2.name), h('td', {}, r2.category))));
  $('#chcats tbody').replaceChildren(...chat.options.categories.map((c) => h('tr', { 'data-cat': c }, h('td', {}, chk(`chc-${c}`, t('ai.chat.allowCatAria', { name: c }), st.skipCategories.includes(c))), h('td', {}, c))));
  if (!chat.options.rules.length) $('#chrules tbody').replaceChildren(h('tr', {}, h('td', { colspan: 3, class: 'empty' }, t('ai.chat.noRules'))));
  loadChatSkips();
  loadChatUsage();
}
async function loadChatSkips() {
  const r = await api('GET', '/api/v1/ai/chat/skips');
  if (!r || !r.ok) return;
  const rows = r.data.map((s) => {
    const b = h('button', { type: 'button', 'aria-label': t('ai.chat.cancelAria', { target: s.target }) }, t('ai.chat.cancel'));
    b.addEventListener('click', async () => {
      const x = await api('DELETE', `/api/v1/ai/chat/skips/${encodeURIComponent(s.id)}`);
      if (x) say(x.ok ? t('ai.chat.cancelled') : explain(x.data));
      loadChatSkips();
      refresh();
    });
    return h('tr', {}, h('td', {}, s.target), h('td', {}, when(s.from)), h('td', {}, when(s.until)), h('td', {}, s.by), h('td', {}, b));
  });
  $('#chskips tbody').replaceChildren(...(rows.length ? rows : [h('tr', {}, h('td', { colspan: 5, class: 'empty' }, t('ai.chat.noSkips')))]));
}
async function loadChatUsage() {
  const r = await api('GET', '/api/v1/ai/chat/usage');
  if (!r || !r.ok) return;
  const rows = r.data.map((u) => h('tr', {}, [u.actor.replace(/^app:/, ''), u.calls, u.tokens, u.confirmed].map((x) => h('td', {}, String(x)))));
  $('#chusage tbody').replaceChildren(...(rows.length ? rows : [h('tr', {}, h('td', { colspan: 4, class: 'empty' }, t('ai.chat.noMsgs')))]));
}
on('#chset', 'submit', async (ev) => {
  ev.preventDefault();
  const rows = (sel) => [...document.querySelectorAll(sel)];
  const variables = [];
  for (const tr of rows('#chvars tbody tr[data-id]')) {
    if (!tr.querySelector('input[type=checkbox]').checked) continue;
    const type = tr.dataset.type;
    const raw = tr.querySelector('input[type=text]').value.split(',').map((x) => x.trim()).filter(Boolean);
    variables.push({ id: tr.dataset.id, values: type === 'number' ? raw.map(Number) : raw });
  }
  const r = await api('PUT', '/api/v1/settings/ai-chat', {
    enabled: $('#chen').checked, logText: $('#chlog').checked, intents: rows('[data-intent]').filter((e) => e.checked).map((e) => e.dataset.intent), variables,
    skipRules: rows('#chrules tbody tr[data-id]').filter((tr) => tr.querySelector('input').checked).map((tr) => tr.dataset.id),
    skipCategories: rows('#chcats tbody tr[data-cat]').filter((tr) => tr.querySelector('input').checked).map((tr) => tr.dataset.cat),
  });
  if (!r) return;
  say(r.ok ? t('ai.chat.saved') : explain(r.data));
  await loadChat();
});

if ($('#drafts')) await loadNames();
await loadSettings();
await refresh();
await loadUsage();
await loadInsights();
await loadChat();
