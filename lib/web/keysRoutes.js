'use strict';

// Admin page /keys: learned panels ("Taster", wizard), every wall button with room and channel, what it sent last, who listens to it,
// and a live key-press list (the page's own "learn" mode: press a button, its row lights up). Admin port only.
// GET only reads. PUT /api/v1/keys/:id writes the display name (registry.setAlias) and a note; POST/PUT/DELETE /api/v1/keys/devices[/:id]
// write the settings row keys.devices and the display names of the panel's channels. Nothing else: no command, no arbiter, no connector.
const crypto = require('node:crypto');
const i18n = require('../core/i18n');
const { shell, esc, fold } = require('./adminShell');
const { usersIndex, keyUsers, keyWarnings, NOTE_BAD, DEVICE_ID_RE, validateKeyDevice, syncAliases, devicesView } = require('../rules/keys');

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

function keysPage(lang) {
  const T = (k, p) => esc(i18n.t(lang, k, p));
  return shell({
    title: i18n.t(lang, 'keys.title'), lede: i18n.t(lang, 'keys.lede'), lang, active: '/keys',
    body: `<section class="card" id="keys-devices" data-help="keys.devices"><h2>${T('keys.dev.heading')}</h2>
<p class="hint">${T('keys.dev.hint')}</p>
<div class="actions"><button type="button" class="primary" id="keys-wiz-start">${T('keys.dev.add')}</button></div>
<div id="keys-dev-list"></div></section>
<section class="card" id="keys-wizard" data-help="keys.devices" hidden><h2>${T('keys.wiz.heading')}</h2>
<div id="keys-wizard-body"></div></section>
<section class="card" id="keys-live" data-help="keys.live"><h2>${T('keys.live.heading')}</h2>
<p class="hint">${T('keys.live.hint')}</p>
<table id="keys-recent"><thead><tr><th>${T('keys.col.time')}</th><th>${T('keys.col.key')}</th><th>${T('keys.col.room')}</th><th>${T('keys.col.kind')}</th><th>${T('keys.col.count')}</th></tr></thead><tbody></tbody></table>
<p class="hint" id="keys-recent-empty">${T('keys.live.empty')}</p></section>
<section class="card" id="keys-all" data-help="page.automation.keys"><h2>${T('keys.all.heading')}</h2>
${fold('keys.all.fold', `<p class="hint">${T('keys.all.hint')}</p>
<div class="fgrid" data-filter></div>
<table id="keys-list"><thead><tr><th>${T('keys.col.key')}</th><th>${T('keys.col.room')}</th><th>${T('keys.col.last')}</th><th>${T('keys.col.sent')}</th><th>${T('keys.col.users')}</th><th>${T('keys.col.hints')}</th><th>${T('keys.col.actions')}</th></tr></thead><tbody></tbody></table>`, lang)}
</section>
<p id="msg" role="status" aria-live="polite"></p>
<script type="module" src="/static/keys.mjs"></script>`,
  });
}

function createKeysRoutes({ keyLog, registry, ruleStore, lighting = null }) {
  const ctx = () => ({ rules: ruleStore ? ruleStore.cachedList() : [], areas: lighting ? lighting.areas() : [] });
  const isKey = (e) => e && e.capability === 'button' && e.present !== false;

  const view = (e, users, seen, notes) => {
    const st = registry.getState(e.id);
    const lp = st && st.attrs && typeof st.attrs.longPress === 'boolean' ? st.attrs.longPress : null;
    const s = seen.keys[e.id] || null;
    return {
      entityId: e.id, name: e.alias || e.name, alias: e.alias || null, deviceName: e.name, connector: e.connector, channelIndex: e.channelIndex, room: e.room || '',
      longPress: lp, note: notes[e.id] || '',
      seen: s ? { last: s.last, n: s.n, events: Object.entries(s.ev).map(([type, last]) => ({ type, last })).sort((a, b) => b.last - a.last) } : null,
      users, warnings: keyWarnings({ users, seen: s, longPress: lp === null ? undefined : lp, since: seen.since }),
    };
  };

  // all button views once per request; the panels are derived from them
  const snapshot = () => {
    const idx = usersIndex(ctx());
    const seen = keyLog.seen();
    const notes = keyLog.notes();
    const keys = registry.list().filter(isKey).map((e) => view(e, idx.get(e.id) || [], seen, notes))
      .sort((a, b) => a.room.localeCompare(b.room) || a.deviceName.localeCompare(b.deviceName) || (a.channelIndex || 0) - (b.channelIndex || 0));
    return { seen, keys, byId: new Map(keys.map((k) => [k.entityId, k])) };
  };
  const oneDevice = (d) => devicesView([d], snapshot().byId, registry)[0];
  const parse = (rawBody) => { try { return JSON.parse(rawBody); } catch { return undefined; } };

  return async (req, res, { url, rawBody, json }) => {
    const m = req.method;
    if (m === 'GET' && url === '/keys') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(keysPage(i18n.household()));
      return true;
    }
    if (m === 'GET' && url === '/api/v1/keys') {
      const snap = snapshot();
      json({ since: snap.seen.since, now: Date.now(), keys: snap.keys, devices: devicesView(keyLog.devices(), snap.byId, registry), recent: keyLog.recent() });
      return true;
    }
    // panels (before the /api/v1/keys/:id route below, which only answers PUT and never sees "devices" as an id)
    if (m === 'POST' && url === '/api/v1/keys/devices') {
      const v = validateKeyDevice(parse(rawBody), { registry, devices: keyLog.devices(), selfId: null });
      if (!v.ok) { json({ error: v.error, ...(v.code ? { code: v.code } : {}) }, v.status); return true; }
      const now = Date.now();
      const dev = { id: `kd-${crypto.randomBytes(4).toString('hex')}`, ...v.value, created: now, updated: now };
      keyLog.saveDevices([...keyLog.devices(), dev]);
      const { kept } = syncAliases(registry, null, dev);
      json({ ...oneDevice(dev), aliasKept: kept }, 201);
      return true;
    }
    const dm = /^\/api\/v1\/keys\/devices\/([^/]+)$/.exec(url);
    if (dm && (m === 'PUT' || m === 'DELETE')) {
      const list = keyLog.devices();
      const old = DEVICE_ID_RE.test(dm[1]) ? list.find((d) => d.id === dm[1]) : null;
      if (!old) { json({ error: 'unknown panel' }, 404); return true; }
      if (m === 'DELETE') {
        const b = parse(rawBody);
        if (!isObj(b) || b.confirm !== true) { json({ error: 'body must be {"confirm": true}' }, 400); return true; }
        keyLog.saveDevices(list.filter((d) => d !== old));
        syncAliases(registry, old, null);
        json({ ok: true });
        return true;
      }
      const v = validateKeyDevice(parse(rawBody), { registry, devices: list, selfId: old.id });
      if (!v.ok) { json({ error: v.error, ...(v.code ? { code: v.code } : {}) }, v.status); return true; }
      const dev = { ...v.value, id: old.id, created: old.created, updated: Date.now() };
      keyLog.saveDevices(list.map((d) => (d === old ? dev : d)));
      const { kept } = syncAliases(registry, old, dev);
      json({ ...oneDevice(dev), aliasKept: kept });
      return true;
    }
    const r = /^\/api\/v1\/keys\/([^/]+)$/.exec(url);
    if (m === 'PUT' && r) {
      let b;
      try { b = JSON.parse(rawBody); } catch { b = undefined; }
      if (!isObj(b) || !('name' in b || 'note' in b)) { json({ error: 'body must be an object with name and/or note' }, 400); return true; }
      for (const k of Object.keys(b)) if (k !== 'name' && k !== 'note') { json({ error: `unknown field ${k}` }, 400); return true; }
      let id;
      try { id = decodeURIComponent(r[1]); } catch { json({ error: 'bad id' }, 400); return true; }
      const e = registry.get(id);
      if (!isKey(e)) { json({ error: 'unknown key' }, 404); return true; }
      // the note is checked first so a bad note leaves the name untouched too
      let note;
      if ('note' in b) {
        if (b.note !== null && typeof b.note !== 'string') { json({ error: 'note must be a string or null' }, 400); return true; }
        note = b.note === null ? null : b.note.trim();
        if (note !== null && (note.length > 200 || NOTE_BAD.test(b.note))) { json({ error: 'note must be at most 200 characters without control characters' }, 400); return true; }
      }
      if ('name' in b) { try { registry.setAlias(id, b.name); } catch (err) { json({ error: err.message }, 400); return true; } }
      if ('note' in b) keyLog.setNote(id, note);
      json(view(registry.get(id), keyUsers(id, ctx()), keyLog.seen(), keyLog.notes()));
      return true;
    }
    return false;
  };
}

module.exports = { createKeysRoutes, keysPage };
