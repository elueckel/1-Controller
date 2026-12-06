'use strict';

const { shell, icon, helpButton } = require('../../web/adminShell');
const i18n = require('../../core/i18n');
const { esc } = require('../../web/admin');
const { crud } = require('../../web/coreApi');

const KINDS = ['switch', 'em3', 'em3gen1', 'switchgen1', 'rollergen1', 'cover'];
const PREFIX = '/api/v1/shelly/devices';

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

const jsJson = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
const HEALTH_ICON = { ok: 'check', auth: 'warn', unreachable: 'error', mismatch: 'warn', unknown: 'info', disabled: 'info' };

function page(devices, lang) {
  const T = (k, p) => i18n.t(lang, k, p);
  const hb = (id) => helpButton(id, T('shell.help'));
  const rows = devices.map((d) => {
    const st = d.enabled ? (HEALTH_ICON[d.health.status] ? d.health.status : 'unknown') : 'disabled';
    return `<tr data-id="${esc(d.id)}"><td>${esc(d.name)}</td><td>${esc(KINDS.includes(d.kind) ? T(`shelly.kind.${d.kind}`) : d.kind)}</td><td>${esc(d.host)}</td><td>${esc(d.room)}</td>
<td>${esc(T(d.hasPassword ? 'shelly.pw.stored' : 'shelly.pw.none'))}</td>
<td>${icon(HEALTH_ICON[st])} ${esc(T(`shelly.health.${st}`))}${d.enabled && d.health.message ? ` - ${esc(d.health.message)}` : ''}</td>
<td><label class="field-inline"><input type="checkbox" data-act="enable" aria-label="${esc(T('shelly.enabledRow', { name: d.name }))}"${d.enabled ? ' checked' : ''}></label></td>
<td><div class="row-actions"><button type="button" data-act="edit" aria-label="${esc(T('shelly.editRow', { name: d.name }))}">${esc(T('shelly.edit'))}</button>
<button type="button" data-act="test" data-name="${esc(d.name)}" aria-label="${esc(T('shelly.testRow', { name: d.name }))}">${esc(T('common.test'))}</button>
<button type="button" class="danger" data-act="delete" data-name="${esc(d.name)}" aria-label="${esc(T('shelly.removeRow', { name: d.name }))}">${esc(T('shelly.remove'))}</button></div></td></tr>`;
  }).join('\n');
  const col = (k) => `<th>${esc(T(`shelly.col.${k}`))}</th>`;
  const L = {
    failed: T('shelly.failed'), add: T('shelly.add'), save: T('shelly.save'), addHeading: T('shelly.add.heading'), editHeading: T('shelly.edit.heading'), pwHint: T('shelly.f.passwordHint'), pwEditHint: T('shelly.f.passwordEditHint'), detected: T('shelly.detected'), unsupported: T('shelly.detectUnsupported'), removeConfirm: T('shelly.removeConfirm'),
    test: Object.fromEntries(['green', 'yellow', 'red'].map((k) => [k, T(`shelly.testResult.${k}`)])),
    err: Object.fromEntries(['reentry', 'invalid'].map((k) => [k, ['what', 'why', 'next'].map((p) => T(`err.shelly.${k}.${p}`)).join(' ')])),
  };
  return shell({ title: T('shelly.title'), lede: T('shelly.lede'), lang, active: '/shelly', body: `
<p id="msg" role="status" aria-live="polite"></p>
<p class="hint" id="other-devices">${esc(T('shelly.other'))} <a href="/sigenergy">${esc(T('shelly.other.sigenergy'))}</a> · <a href="/hue">${esc(T('shelly.other.hue'))}</a> · <a href="/ecowitt">${esc(T('shelly.other.ecowitt'))}</a></p>
<section class="card" id="devices" data-help="page.devices.add"><h2>${esc(T('shelly.devices.heading'))}</h2>
${devices.length ? `<table><thead><tr>${['name', 'kind', 'host', 'room', 'password', 'status', 'enabled', 'actions'].map(col).join('')}</tr></thead><tbody>
${rows}
</tbody></table>` : `<div class="ac-empty"><p>${esc(T('shelly.empty'))}</p></div>`}
</section>
<section class="card" id="add-card"><h2 id="form-title">${esc(T('shelly.add.heading'))}</h2>${hb('shelly.password')}
<p class="hint">${esc(T('shelly.add.intro'))}</p>
<div class="fgrid">
<div class="field"><label for="name">${esc(T('shelly.f.name'))}</label><input type="text" id="name" maxlength="80"></div>
<div class="field"><label for="kind">${esc(T('shelly.f.kind'))}</label><select id="kind">${KINDS.map((k) => `<option value="${k}">${esc(T(`shelly.kind.${k}`))}</option>`).join('')}</select></div>
<div class="field"><label for="host">${esc(T('shelly.f.host'))}</label><input type="text" id="host"><span class="hint">${esc(T('shelly.f.hostHint'))}</span></div>
<div class="field"><label for="channels">${esc(T('shelly.f.channels'))}</label><input type="number" id="channels" min="1" max="4" value="1"><span class="hint">${esc(T('shelly.f.channelsHint'))}</span></div>
<div class="field"><label for="password">${esc(T('shelly.f.password'))}</label><input type="password" id="password" autocomplete="off"><span class="hint" id="pw-hint">${esc(T('shelly.f.passwordHint'))}</span>
<label class="field-inline" id="clear-pw-row" hidden><input type="checkbox" id="clearPw"> ${esc(T('shelly.clearPw'))}</label></div>
<div class="field"><label for="room">${esc(T('shelly.f.room'))}</label><input type="text" id="room"><span class="hint">${esc(T('shelly.f.roomHint'))}</span></div>
</div>
<div class="actions"><button type="button" id="test">${esc(T('shelly.test'))}</button> <button type="button" id="add" class="primary">${esc(T('shelly.add'))}</button> <button type="button" id="cancel" hidden>${esc(T('shelly.cancel'))}</button></div>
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
const showTest = (r) => {
  if (!r) return;
  if (r.ok && L.test[r.data.status]) {
    const dt = r.data.detected;
    let t = L.test[r.data.status].replace('{message}', r.data.message || '');
    if (dt && dt.supported) {
      t += ' ' + L.detected.replace('{model}', dt.model).replace('{mode}', dt.mode);
      $('#kind').value = dt.kind;
      $('#channels').value = dt.channels;
    } else if (dt) t += ' ' + L.unsupported.replace('{model}', dt.model || '?');
    say(t);
  }
  else fail(r.data);
};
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
    if (d) showTest(await api('POST', '/api/v1/shelly/test', { host: d.host, kind: d.kind, id }));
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

function createShellyRoutes({ shelly }) {
  const crudRoute = crud(PREFIX, shelly, validShelly);
  return async (req, res, ctx0) => {
    const ctx = { ...ctx0, json: coded(ctx0.json) };
    const { url, rawBody, json } = ctx;
    if (req.method === 'GET' && url === '/shelly') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(page(shelly.list(), i18n.household()));
      return true;
    }
    if (req.method === 'POST' && url === '/api/v1/shelly/test') {
      try {
        let b;
        try { b = JSON.parse(rawBody); } catch { throw new Error('invalid JSON'); }
        const v = validShelly({ name: 'test', ...b });
        json(await shelly.test({ host: v.host, kind: v.kind, password: v.password, id: b.id }));
      } catch (err) {
        json({ error: err.message }, 400);
      }
      return true;
    }
    return crudRoute(req, res, ctx);
  };
}

module.exports = { createShellyRoutes };
