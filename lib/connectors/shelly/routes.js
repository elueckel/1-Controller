'use strict';

const { shell, icon, helpButton, fold } = require('../../web/adminShell');
const i18n = require('../../core/i18n');
const { esc } = require('../../web/admin');
const { crud } = require('../../web/coreApi');
const { privateIPv4 } = require('../../core/tls');

const KINDS = ['switch', 'em3', 'em3gen1', 'switchgen1', 'rollergen1', 'cover', 'input'];
const PREFIX = '/api/v1/shelly/devices';
const HOOKS = '/api/v1/shelly/hooks/';

const validShelly = (b) => {
  if (typeof b.name !== 'string' || !b.name.trim()) throw new Error('name is required');
  if (!KINDS.includes(b.kind)) throw new Error('kind must be one of ' + KINDS.join(', '));
  if (typeof b.host !== 'string' || !/^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(b.host)) throw new Error('host must be host or host:port');
  const channels = b.channels === undefined || b.channels === '' ? 1 : Number(b.channels);
  if (!Number.isInteger(channels) || channels < 1 || channels > 4) throw new Error('channels must be 1 to 4');
  if (b.password !== undefined && typeof b.password !== 'string') throw new Error('password must be a string');
  if (b.room !== undefined && typeof b.room !== 'string') throw new Error('room must be a string');
  return {
    name: b.name.trim(), kind: b.kind, host: b.host, channels, password: b.password,
    clearPassword: b.clearPassword === true, room: (b.room || '').trim(), enabled: b.enabled !== false,
  };
};

// Test status per device family, the one place to change it. tested = confirmed on a real device by the owner.
// [key (name in the catalogue as shelly.support.<key>), examples, status, has a note]. Also in docs/anleitung/shelly.md.
const SUPPORT = [
  ['plug', 'Plug M Gen3 (S3PL-30110EU)', 'tested', true],
  ['em3', '3EM', 'tested'],
  ['pm', 'Gen2+ 1PM, 2PM, Pro', 'untested'],
  ['multi', 'Plus 1, Pro 3, 3PM', 'untested'],
  ['cover', '2PM Gen3/Gen4 (Cover), Pro Dual Cover PM', 'untested'],
  ['relay1', 'Shelly 1, 1PM, Plug S', 'untested'],
  ['roller1', 'Shelly 2.5', 'untested'],
  ['em1', 'Pro EM-50, EM Gen3/Gen4, 3EM (monophase)', 'unsupported', true],
  ['pm1', 'PM Mini, Plug PM', 'unsupported'],
  ['dimmer', 'Dimmer 2, Dimmer Gen3, Pro Dimmer', 'unsupported'],
  ['rgb', 'RGBW2, Plus RGBW PM', 'unsupported'],
  ['input', 'Plus i4, i4 Gen3', 'untested', true],
  ['addon', 'Sensor Add-on (DS18B20)', 'untested', true],
  ['battery', 'H&T, Smoke, Flood, Door/Window, Motion', 'unsupported'],
  ['blu', 'BLU, TRV', 'unsupported'],
];

function supportFold(lang) {
  const T = (k) => esc(i18n.t(lang, k));
  const rows = SUPPORT.map(([k, examples, status, note]) => `<tr data-support="${k}"><td>${T(`shelly.support.${k}`)}${note ? `<br><span class="hint">${T(`shelly.support.${k}.note`)}</span>` : ''}</td><td><code>${esc(examples)}</code></td><td data-status="${status}">${T(`shelly.support.status.${status}`)}</td></tr>`).join('\n');
  return fold('shelly.support.title', `<p class="hint">${T('shelly.support.legend')}</p>
<table><thead><tr><th>${T('shelly.support.col.family')}</th><th>${T('shelly.support.col.examples')}</th><th>${T('shelly.support.col.status')}</th></tr></thead><tbody>
${rows}
</tbody></table>`, lang);
}

const jsJson = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
const HEALTH_ICON = { ok: 'check', auth: 'warn', unreachable: 'error', mismatch: 'warn', unknown: 'info', disabled: 'info' };

// The sentence under the test buttons and the status word for the tested row. A device that identifies as another type wins over the password hint. fromRow: tested from the table, the form is untouched.
function testAnswer({ status, message = '', detected: dt }, kind, fromRow, lang) {
  const T = (k, p) => i18n.t(lang, k, p);
  if (!['green', 'yellow', 'red'].includes(status)) return {};
  const wrong = Boolean(dt && dt.supported && dt.kind !== kind);
  const out = [];
  if (status === 'green' || !wrong) out.push(T(`shelly.testResult.${status}`, { message }));
  if (wrong) out.push(T('shelly.wrongKind', { kind: T(`shelly.kind.${dt.kind}`) }), T(fromRow ? 'shelly.wrongKind.row' : 'shelly.wrongKind.form'));
  if (dt) out.push(dt.supported ? T('shelly.detected', { model: dt.model, mode: dt.mode }) : T('shelly.detectUnsupported', { model: dt.model || '?' }));
  const health = wrong || /HTTP 404|\(404\)/.test(message) ? 'mismatch' : status === 'green' ? 'ok' : /Authentifizierung/.test(message) ? 'auth' : 'unreachable';
  return { text: out.join(' '), health };
}

// What the last setup found: buttons, switch inputs, sensors, and what keeps a button from working.
function inputNotes(h, T) {
  const of = (type) => h.inputs.filter((i) => i.type === type);
  const nrs = (list) => list.map((i) => i.id + 1).join(', ');
  const found = [['button', of('button')], ['switch', of('switch')]].filter(([, l]) => l.length).map(([k, l]) => T(`shelly.hook.found.${k}`, { n: nrs(l) }));
  if (h.temps) found.push(T('shelly.hook.found.temp', { n: h.temps }));
  return [
    found.join(' · '),
    h.auth === false && of('button').length ? T('shelly.hook.noAuth') : '',
    ...h.inputs.filter((i) => i.mode && i.mode !== 'detached' && i.type !== 'other').map((i) => T('shelly.hook.inMode', { n: i.id + 1, mode: i.mode })),
    ...of('other').map((i) => T('shelly.hook.otherInput', { n: i.id + 1 })),
    h.dropped ? T('shelly.hook.dropped', { n: h.dropped }) : '',
  ];
}

// Webhook column: state, last hit, refused hits, what was found, and the two buttons (Gen2+ switches and input devices).
function hookCell(d, lang, { hub, moduleMode }) {
  const T = (k, p) => i18n.t(lang, k, p);
  if (d.kind !== 'switch' && d.kind !== 'input') return esc(T('shelly.hook.gen2only'));
  const h = d.hook;
  const state = h.error ? `${T('shelly.hook.error')} - ${h.error}`
    : h.needsSetup || (h.on && hub && h.hub !== hub) ? T('shelly.hook.changed')
      : h.on ? T('shelly.hook.on', { hub: h.hub }) : T('shelly.hook.off');
  const notes = [h.lastHitAt ? T('shelly.hook.lastHit', { ago: i18n.fmtAgo(lang, h.lastHitAt, Date.now()) }) : '', h.refused ? T('shelly.hook.refused', { n: h.refused }) : '', ...inputNotes(h, T)];
  const btn = (act, key) => `<button type="button" data-act="${act}" aria-label="${esc(T(`${key}Row`, { name: d.name }))}">${esc(T(key))}</button>`;
  return `${[state, ...notes].filter(Boolean).map((t) => esc(t)).join('<br>')}${moduleMode ? '' : `<div class="row-actions">${btn('hook-on', 'shelly.hook.setup')}
${btn('hook-off', 'shelly.hook.remove')}</div>`}`;
}

function page(devices, lang, hooks) {
  const T = (k, p) => i18n.t(lang, k, p);
  const hb = (id) => helpButton(id, T('shell.help'));
  const cell = Object.fromEntries(Object.keys(HEALTH_ICON).map((s) => [s, `${icon(HEALTH_ICON[s])} ${esc(T(`shelly.health.${s}`))}`]));
  const rows = devices.map((d) => {
    const st = d.enabled ? (HEALTH_ICON[d.health.status] ? d.health.status : 'unknown') : 'disabled';
    return `<tr data-id="${esc(d.id)}"><td>${esc(d.name)}</td><td>${esc(KINDS.includes(d.kind) ? T(`shelly.kind.${d.kind}`) : d.kind)}</td><td>${esc(d.host)}</td><td>${esc(d.room)}</td>
<td>${esc(T(d.hasPassword ? 'shelly.pw.stored' : 'shelly.pw.none'))}</td>
<td data-health="${st}">${cell[st]}${d.enabled && d.health.message ? ` - ${esc(d.health.message)}` : ''}</td>
<td>${hookCell(d, lang, hooks)}</td>
<td><label class="field-inline"><input type="checkbox" data-act="enable" aria-label="${esc(T('shelly.enabledRow', { name: d.name }))}"${d.enabled ? ' checked' : ''}></label></td>
<td><div class="row-actions"><button type="button" data-act="edit" aria-label="${esc(T('shelly.editRow', { name: d.name }))}">${esc(T('shelly.edit'))}</button>
<button type="button" data-act="test" data-name="${esc(d.name)}" aria-label="${esc(T('shelly.testRow', { name: d.name }))}">${esc(T('common.test'))}</button>
<button type="button" class="danger" data-act="delete" data-name="${esc(d.name)}" aria-label="${esc(T('shelly.removeRow', { name: d.name }))}">${esc(T('shelly.remove'))}</button></div></td></tr>`;
  }).join('\n');
  const col = (k) => `<th>${esc(T(`shelly.col.${k}`))}</th>`;
  const L = {
    cell, failed: T('shelly.failed'), add: T('shelly.add'), save: T('shelly.save'), addHeading: T('shelly.add.heading'), editHeading: T('shelly.edit.heading'), pwHint: T('shelly.f.passwordHint'), pwEditHint: T('shelly.f.passwordEditHint'), removeConfirm: T('shelly.removeConfirm'),
    err: Object.fromEntries(['reentry', 'invalid', 'hookHost', 'hookFull', 'hookKind', 'hookModule', 'hookFailed'].map((k) => [k, ['what', 'why', 'next'].map((p) => T(`err.shelly.${k}.${p}`)).join(' ')])),
  };
  return shell({ title: T('shelly.title'), lede: T('shelly.lede'), lang, active: '/shelly', body: `
<p id="msg" role="status" aria-live="polite"></p>
<p class="hint" id="other-devices">${esc(T('shelly.other'))} <a href="/sigenergy">${esc(T('shelly.other.sigenergy'))}</a> · <a href="/hue">${esc(T('shelly.other.hue'))}</a> · <a href="/ecowitt">${esc(T('shelly.other.ecowitt'))}</a></p>
<section class="card" id="devices" data-help="page.devices.add"><h2>${esc(T('shelly.devices.heading'))}</h2>
${devices.length ? `<table><thead><tr>${['name', 'kind', 'host', 'room', 'password', 'status', 'hook', 'enabled', 'actions'].map(col).join('')}</tr></thead><tbody>
${rows}
</tbody></table>
<p class="hint">${esc(T(hooks.moduleMode ? 'shelly.hook.module' : 'shelly.hook.hint'))}</p>` : `<div class="ac-empty"><p>${esc(T('shelly.empty'))}</p></div>`}
</section>
<section class="card" id="add-card"><h2 id="form-title">${esc(T('shelly.add.heading'))}</h2>${hb('shelly.password')}
<p class="hint">${esc(T('shelly.add.intro'))}</p>
<div class="fgrid">
<div class="field"><label for="name">${esc(T('shelly.f.name'))}</label><input type="text" id="name" maxlength="80"></div>
<div class="field"><label for="kind">${esc(T('shelly.f.kind'))}</label><select id="kind">${KINDS.map((k) => `<option value="${k}">${esc(T(`shelly.kind.${k}`))}</option>`).join('')}</select><span class="hint">${esc(T('shelly.f.kindHint'))}</span></div>
<div class="field"><label for="host">${esc(T('shelly.f.host'))}</label><input type="text" id="host"><span class="hint">${esc(T('shelly.f.hostHint'))}</span></div>
<div class="field"><label for="channels">${esc(T('shelly.f.channels'))}</label><input type="number" id="channels" min="1" max="4" value="1"><span class="hint">${esc(T('shelly.f.channelsHint'))}</span></div>
<div class="field"><label for="password">${esc(T('shelly.f.password'))}</label><input type="password" id="password" autocomplete="off"><div class="hint"><span id="pw-hint">${esc(T('shelly.f.passwordHint'))}</span>
<label class="field-inline" id="clear-pw-row" hidden><input type="checkbox" id="clearPw"> ${esc(T('shelly.clearPw'))}</label></div></div>
<div class="field"><label for="room">${esc(T('shelly.f.room'))}</label><input type="text" id="room"><span class="hint">${esc(T('shelly.f.roomHint'))}</span></div>
</div>
<div class="actions"><button type="button" id="test">${esc(T('shelly.test'))}</button> <button type="button" id="add" class="primary">${esc(T('shelly.add'))}</button> <button type="button" id="cancel" hidden>${esc(T('shelly.cancel'))}</button></div>
${supportFold(lang)}
</section>
<script>
const L = ${jsJson(L)};
const $ = (sel) => document.querySelector(sel);
const say = (t) => { $('#msg').textContent = t; };
async function api(method, url, body) {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.status === 401) { location.reload(); return null; }
  return { ok: r.ok, data: await r.json().catch(() => ({})) };
}
const form = () => ({ name: $('#name').value, kind: $('#kind').value, host: $('#host').value, channels: Number($('#channels').value), password: $('#password').value, room: $('#room').value });
const fail = (d) => say(d.code && L.err[d.code.replace('shelly.', '')] ? L.err[d.code.replace('shelly.', '')] + (d.code === 'shelly.invalid' && d.error ? ' (' + d.error + ')' : '') : L.failed);
const showTest = (r, fromRow) => {
  if (!r) return;
  if (!r.ok || !r.data.text) { fail(r.data); return; }
  say(r.data.text);
  const dt = r.data.detected;
  if (!fromRow && dt && dt.supported) { $('#kind').value = dt.kind; $('#channels').value = dt.channels; } // a row test never touches the form
};
// the table is a snapshot. A row test paints its row; after Add/Save the first poll is still running, so look once more
function paint(id, st, message) {
  const td = $('tr[data-id="' + CSS.escape(id) + '"] td[data-health]');
  if (!td || td.dataset.health === 'disabled' || !L.cell[st]) return;
  td.dataset.health = st;
  td.innerHTML = L.cell[st]; // catalogue text and icon only; the device message is appended as text
  if (message) td.append(' - ' + message);
}
if (document.querySelector('td[data-health="unknown"]')) setTimeout(async () => {
  const r = await api('GET', '${PREFIX}');
  for (const d of r && r.ok ? r.data : []) paint(d.id, d.health.status, d.health.message);
}, 5000);
let editId = null;
const stopEdit = () => { location.reload(); };
$('#cancel').addEventListener('click', stopEdit);
$('#add').addEventListener('click', async () => {
  // edit: PUT without a blank password keeps the stored one; clearPassword empties it
  const r = editId
    ? await api('PUT', '${PREFIX}/' + encodeURIComponent(editId), { ...form(), clearPassword: $('#clearPw').checked })
    : await api('POST', '${PREFIX}', form());
  if (r && r.ok) location.reload(); else if (r) fail(r.data);
});
$('#test').addEventListener('click', async () => showTest(await api('POST', '/api/v1/shelly/test', form())));
document.addEventListener('click', async (ev) => {
  const b = ev.target.closest('button[data-act]');
  if (!b) return;
  const id = b.closest('tr').dataset.id;
  if (b.dataset.act === 'edit') {
    const d = ((await api('GET', '${PREFIX}')) || { data: [] }).data.find((x) => x.id === id);
    if (!d) return;
    editId = id;
    for (const k of ['name', 'kind', 'host', 'channels', 'room']) $('#' + k).value = d[k];
    $('#password').value = '';
    $('#clearPw').checked = false;
    $('#form-title').textContent = L.editHeading + ': ' + d.name;
    $('#pw-hint').textContent = L.pwEditHint;
    $('#add').textContent = L.save;
    $('#clear-pw-row').hidden = !d.hasPassword;
    $('#cancel').hidden = false;
    $('#add-card').scrollIntoView();
    return;
  }
  if (b.dataset.act === 'test') {
    const d = ((await api('GET', '${PREFIX}')) || { data: [] }).data.find((x) => x.id === id);
    if (!d) return;
    const r = await api('POST', '/api/v1/shelly/test', { host: d.host, kind: d.kind, id });
    showTest(r, true);
    if (r && r.ok) paint(id, r.data.health, r.data.health === 'ok' ? '' : r.data.message);
    return;
  }
  if (b.dataset.act === 'hook-on' || b.dataset.act === 'hook-off') {
    b.disabled = true;
    const r = await api(b.dataset.act === 'hook-on' ? 'POST' : 'DELETE', '/api/v1/shelly/hooks/' + encodeURIComponent(id));
    if (!r) return;
    if (r.ok || r.data.code === 'shelly.hookFailed' || r.data.code === 'shelly.hookFull') { location.reload(); return; } // a failure is stored and shows in the row
    b.disabled = false;
    fail(r.data);
    return;
  }
  if (!confirm(L.removeConfirm.replace('{name}', b.dataset.name))) return;
  const r = await api('DELETE', '${PREFIX}/' + encodeURIComponent(id));
  if (r && r.ok) location.reload(); else if (r) fail(r.data);
});
document.addEventListener('change', async (ev) => {
  const c = ev.target.closest('input[data-act="enable"]');
  if (!c) return;
  const id = c.closest('tr').dataset.id;
  const d = ((await api('GET', '${PREFIX}')) || { data: [] }).data.find((x) => x.id === id);
  if (!d) return;
  // same host, no password in the body: the stored password stays
  const r = await api('PUT', '${PREFIX}/' + encodeURIComponent(id), { name: d.name, kind: d.kind, host: d.host, channels: d.channels, room: d.room, enabled: c.checked });
  if (r && r.ok) location.reload(); else if (r) { c.checked = !c.checked; fail(r.data); }
});
</script>` });
}

// 400s get a code so the page can show what/why/next in the household language (the English message stays as detail)
const coded = (json) => (o, status) => json(status === 400 && o && o.error && !o.code ? { ...o, code: /password again/.test(o.error) ? 'shelly.reentry' : 'shelly.invalid' } : o, status);

function createShellyRoutes({ shelly, getLanHost = () => null, adminPort = 8820 }) {
  const crudRoute = crud(PREFIX, shelly, validShelly);
  // Where the device has to call: the address the admin is using if it is a private IPv4, else the resolved LAN address. Never free input.
  const hubOf = (req) => {
    const ip = [String((req.headers || {}).host || '').replace(/:\d+$/, ''), String(getLanHost() || '')].find((a) => privateIPv4(a) === true);
    return ip ? `${ip}:${adminPort}` : null;
  };
  return async (req, res, ctx0) => {
    const ctx = { ...ctx0, json: coded(ctx0.json) };
    const { url, rawBody, json } = ctx;
    if (req.method === 'GET' && url === '/shelly') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(page(shelly.list(), i18n.household(), { hub: hubOf(req), moduleMode: Boolean(shelly.remote) }));
      return true;
    }
    if (req.method === 'POST' && url === '/api/v1/shelly/test') {
      try {
        let b;
        try { b = JSON.parse(rawBody); } catch { throw new Error('invalid JSON'); }
        const v = validShelly({ name: 'test', ...b });
        const res = await shelly.test({ host: v.host, kind: v.kind, password: v.password, id: b.id });
        json({ ...res, ...testAnswer(res, v.kind, Boolean(b.id), i18n.household()) });
      } catch (err) {
        json({ error: err.message }, 400);
      }
      return true;
    }
    if (url.startsWith(HOOKS) && (req.method === 'POST' || req.method === 'DELETE')) {
      try {
        const id = decodeURIComponent(url.slice(HOOKS.length));
        if (req.method === 'DELETE') json(await shelly.hookRemove(id));
        else {
          const hub = hubOf(req);
          if (!hub) json({ error: 'no private IPv4 address of this hub known: open the admin page by its IP address', code: 'shelly.hookHost' }, 400);
          else json(await shelly.hookSetup(id, hub));
        }
      } catch (err) {
        json({ error: err.message, code: err.code || 'shelly.hookFailed' }, err.status || 400);
      }
      return true;
    }
    return crudRoute(req, res, ctx);
  };
}

module.exports = { createShellyRoutes };
