// /hue: bridge pinning, pairing, enable, read-only lists. textContent only; texts from the catalogue.
// API: GET /api/v1/hue, GET /api/v1/hue/resources, POST /api/v1/hue/{probe,pair,unpair,test,resync}, PUT /api/v1/hue/settings, PUT /api/v1/hue/rooms (assign lamps to an existing room; local only, no bridge write).
// The application key never reaches the browser: only hasKey.
import { el, icon, loadLang } from './ui.mjs';

const $ = (s) => document.querySelector(s);
const api = async (method, url, body) => {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.status === 401) { location.reload(); return { ok: false, status: 401, data: {} }; }
  return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) };
};

const I = await loadLang();
const { t, fmtDateTime } = I;
const say = (text) => { $('#msg').textContent = text; };
const errText = (d) => { const k = `hue.error.${d && d.code}`; return t(k) === k ? t('hue.failed') : t(k); };
const short = (fp) => String(fp || '').slice(0, 23) + '...';
let tz = 'UTC';
let probe = null;
let state = null;

function paintStatus(d) {
  const s = d.status;
  const lvl = !s.enabled ? 'info' : s.error ? 'err' : s.connected ? 'ok' : 'info';
  const head = !s.paired ? t('hue.status.notPaired') : !s.enabled ? t('hue.status.off') : s.error ? errText(s.error) : s.connected ? t('hue.status.connected') : t('hue.status.waiting');
  $('#hue-status').replaceChildren(
    el('p', { class: `ac-status ${lvl}` }, icon(lvl === 'ok' ? 'check' : lvl === 'err' ? 'error' : 'info', 20), el('strong', {}, head)),
    el('ul', {},
      el('li', {}, t('hue.status.counts', { lights: s.counts.lights, sensors: s.counts.sensors })),
      el('li', {}, t('hue.status.sync', { when: s.lastSyncAt ? fmtDateTime(s.lastSyncAt, tz) : t('hue.never') })),
      el('li', {}, t(s.stream ? 'hue.status.streamOn' : 'hue.status.streamOff'))));
}

function paintForm(d, formToo) {
  const c = d.settings;
  $('#hue-pinned').textContent = c.certSha256 ? t('hue.pin.pinned', { fp: short(c.certSha256), id: c.bridgeId }) : t('hue.pin.none');
  $('#hue-pair-btn').disabled = !c.hasCert;
  $('#hue-pair').querySelector('.hint').textContent = t('hue.pair.steps') + (c.hasKey ? ` ${t('hue.pair.has')}` : '');
  $('#hue-unpair-btn').disabled = !c.hasKey;
  $('#hue-test').disabled = !c.hasKey;
  $('#hue-resync').disabled = !d.status.connected;
  if (formToo) {
    $('#hue-host').value = c.host;
    $('#hue-enabled').checked = c.enabled;
    $('#hue-sensors').checked = c.readSensors !== false;
  }
}

function table(id, rows, cols) {
  const box = $(`#${id}-body`);
  if (!rows.length) { box.replaceChildren(el('p', { class: 'empty' }, t('hue.empty'))); return; }
  box.replaceChildren(el('table', {},
    el('thead', {}, el('tr', {}, cols.map(([k]) => el('th', {}, t(`hue.col.${k}`))))),
    el('tbody', {}, rows.map((r) => el('tr', {}, cols.map(([, f]) => el('td', {}, f(r))))))));
}

let rooms = [];
const setRoom = async (ids, room) => {
  const r = await api('PUT', '/api/v1/hue/rooms', { lights: ids, room: room || null });
  say(r.ok ? t('hue.rooms.saved') : errText(r.data));
  await paintResources(true);
};
const roomOptions = (sel, current) => {
  const list = current && !rooms.includes(current) ? [...rooms, current] : rooms;
  sel.replaceChildren(el('option', { value: '' }, t('hue.rooms.fromHue')), ...list.map((n) => el('option', { value: n }, n)));
  sel.value = current || '';
};

function paintLights(lights) {
  const box = $('#hue-lights-body');
  roomOptions($('#hue-bulk-room'), '');
  if (!lights.length) { box.replaceChildren(el('p', { class: 'empty' }, t('hue.empty'))); return; }
  const row = (x) => {
    const sel = el('select', { 'aria-label': t('hue.rooms.pickFor', { name: x.name }) });
    roomOptions(sel, x.assigned ? x.room : '');
    sel.addEventListener('change', () => setRoom([x.id], sel.value));
    return el('tr', {},
      el('td', {}, el('input', { type: 'checkbox', 'data-id': x.id, 'aria-label': t('hue.rooms.tickFor', { name: x.name }) })),
      el('td', {}, x.name), el('td', {}, x.hueRoom || ''), el('td', {}, sel),
      el('td', {}, t(x.available ? 'hue.available' : 'hue.unavailable')));
  };
  box.replaceChildren(el('table', {},
    el('thead', {}, el('tr', {}, ['pick', 'name', 'hueRoom', 'room', 'state'].map((k) => el('th', {}, t(`hue.col.${k}`))))),
    el('tbody', {}, lights.map(row))));
}

async function paintResources(force = false) {
  const r = await api('GET', '/api/v1/hue/resources');
  if (!r.ok) return;
  const avail = (x) => t(x.available ? 'hue.available' : 'hue.unavailable');
  const base = [['name', (x) => x.name], ['room', (x) => x.room || '']];
  rooms = r.data.rooms || [];
  // do not repaint under the admin's hands (focus in the card or a ticked lamp)
  if (force || (!$('#hue-lights').contains(document.activeElement) && !$('#hue-lights-body input:checked'))) paintLights(r.data.lights);
  table('hue-sensors-list', r.data.sensors, [...base, ['state', avail]]);
  table('hue-scenes', r.data.scenes, [['name', (x) => x.name]]);
  table('hue-autos', r.data.automations, [['name', (x) => x.name]]);
}

async function refresh(formToo = false) {
  const r = await api('GET', '/api/v1/hue');
  if (!r.ok) { say(t('hue.failed')); return; }
  state = r.data;
  paintStatus(state);
  paintForm(state, formToo);
  await paintResources();
}

function paintProbe(p) {
  probe = p;
  $('#hue-confirm').disabled = !p;
  if (!p) { $('#hue-probe-result').replaceChildren(); return; }
  $('#hue-probe-result').replaceChildren(el('ul', {},
    el('li', {}, t('hue.probe.result', { name: p.name, id: p.bridgeId, model: p.modelId, sw: p.swVersion })),
    el('li', {}, t('hue.probe.fp', { fp: p.certSha256 })),
    el('li', {}, t('hue.probe.cert', { issuer: p.issuer || '-', to: p.validTo || '-' }))));
}

$('#hue-host-save').addEventListener('click', async () => {
  const host = $('#hue-host').value.trim();
  const r = await api('PUT', '/api/v1/hue/settings', { host });
  say(r.ok ? t('hue.host.saved') : errText(r.data));
  if (r.ok) { paintProbe(null); await refresh(true); }
});

$('#hue-probe').addEventListener('click', async () => {
  paintProbe(null);
  const r = await api('POST', '/api/v1/hue/probe', { host: $('#hue-host').value.trim() });
  if (!r.ok) { say(errText(r.data)); return; }
  say('');
  paintProbe(r.data);
});

$('#hue-confirm').addEventListener('click', async () => {
  if (!probe || !window.confirm(t('hue.pin.confirmQ', { fp: probe.certSha256 }))) return;
  const r = await api('PUT', '/api/v1/hue/settings', { host: probe.host, certSha256: probe.certSha256 });
  say(r.ok ? t('hue.pin.done') : errText(r.data));
  if (r.ok) { paintProbe(null); await refresh(true); }
});

$('#hue-pair-btn').addEventListener('click', async () => {
  if (!window.confirm(t('hue.pair.confirm'))) return;
  const r = await api('POST', '/api/v1/hue/pair', { confirm: true });
  say(r.ok ? t('hue.pair.done') : errText(r.data));
  if (r.ok) await refresh(true);
});

$('#hue-save').addEventListener('click', async () => {
  const r = await api('PUT', '/api/v1/hue/settings', { enabled: $('#hue-enabled').checked, readSensors: $('#hue-sensors').checked });
  say(r.ok ? t('hue.conn.saved') : errText(r.data));
  await refresh(true);
});

$('#hue-test').addEventListener('click', async () => {
  const r = await api('POST', '/api/v1/hue/test', {});
  say(r.ok ? t('hue.test.ok', { id: r.data.bridgeId }) : errText(r.data));
});

$('#hue-bulk-apply').addEventListener('click', async () => {
  const ids = [...document.querySelectorAll('#hue-lights-body input[type=checkbox]:checked')].map((c) => c.dataset.id);
  if (!ids.length) { say(t('hue.rooms.noneChecked')); return; }
  await setRoom(ids, $('#hue-bulk-room').value);
});

$('#hue-resync').addEventListener('click', async () => { await api('POST', '/api/v1/hue/resync', {}); await refresh(); });

$('#hue-unpair-btn').addEventListener('click', async () => {
  if (!window.confirm(t('hue.unpair.confirm'))) return;
  const r = await api('POST', '/api/v1/hue/unpair', {});
  say(r.ok ? t('hue.unpair.done') : errText(r.data));
  await refresh(true);
});

const st = await api('GET', '/api/v1/status');
if (st.ok && st.data.timeZone) tz = st.data.timeZone;
paintProbe(null);
await refresh(true);
setInterval(() => refresh(false), 15000);
