'use strict';

// Admin-port routes for the Hue bridge (never mounted on the user port). The application key is never in any
// response: settings() is masked (hasKey). Pairing is a bridge write: POST only, confirm:true, one attempt per click.

const { shell, esc, helpButton, field, hcuPublishCard } = require('../../web/adminShell');
const i18n = require('../../core/i18n');
const { validHost } = require('./HueConnector');

const PROBE_TTL_MS = 10 * 60000;
const PAIR_GAP_MS = 3000;
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const STATUS = { 'hue.invalid': 400, 'hue.auth': 409, 'hue.linkButton': 409, 'hue.cert': 502, 'hue.unreachable': 502, 'hue.rate': 502, 'hue.unknownRoom': 400, 'hue.unknownLight': 404 };

function page(lang) {
  const T = (k, p) => i18n.t(lang, k, p);
  const hb = (id) => helpButton(id, T('shell.help'));
  const btn = (id, key, cls = '') => `<button type="button" id="${id}"${cls ? ` class="${cls}"` : ''}>${esc(T(key))}</button>`;
  const check = (id, key) => `<p class="field field-inline span-all"><input type="checkbox" id="${id}"> <label for="${id}">${esc(T(key))}</label></p>`;
  const table = (id, key) => `<section class="card" id="${id}" data-help="page.devices.hue"><h2>${esc(T(key))}</h2>${hb('page.devices.hue')}<div id="${id}-body"></div></section>`;
  return shell({
    title: T('hue.title'), lede: T('hue.lede'), lang, active: '/hue',
    body: `<p id="msg" role="status" aria-live="polite"></p>
<section class="card" id="hue-status-card" data-help="page.devices.hue"><h2>${esc(T('hue.status.heading'))}</h2>${hb('page.devices.hue')}
<div id="hue-status"></div></section>
<section class="card" id="hue-bridge" data-help="hue.pin"><h2>${esc(T('hue.bridge.heading'))}</h2>${hb('hue.pin')}
<p class="hint">${esc(T('hue.bridge.intro'))}</p>
<div class="fgrid">${field(T('hue.f.host'), '<input type="text" id="hue-host" maxlength="80" autocomplete="off">', T('hue.f.hostHint'))}</div>
<p class="hint" id="hue-pinned"></p>
<div class="actions">${btn('hue-host-save', 'hue.host.save')} ${btn('hue-probe', 'hue.probe')} ${btn('hue-confirm', 'hue.pin.confirm', 'primary')}</div>
<div id="hue-probe-result" aria-live="polite"></div></section>
<section class="card" id="hue-pair" data-help="hue.pairing"><h2>${esc(T('hue.pair.heading'))}</h2>${hb('hue.pairing')}
<p class="hint">${esc(T('hue.pair.steps'))}</p>
<div class="actions">${btn('hue-pair-btn', 'hue.pair.button', 'primary')}</div></section>
<section class="card" id="hue-conn" data-help="page.devices.hue"><h2>${esc(T('hue.conn.heading'))}</h2>${hb('page.devices.hue')}
<div class="fgrid">${check('hue-enabled', 'hue.conn.enabled')}${check('hue-sensors', 'hue.conn.sensors')}</div>
<div class="actions">${btn('hue-save', 'hue.conn.save', 'primary')} ${btn('hue-test', 'hue.test')} ${btn('hue-resync', 'hue.resync')}</div></section>
<section class="card" id="hue-lights" data-help="page.devices.hue"><h2>${esc(T('hue.lights.heading'))}</h2>${hb('page.devices.hue')}
<p class="hint">${esc(T('hue.rooms.hint'))}</p>
<div id="hue-lights-body"></div>
<div class="fgrid">${field(T('hue.rooms.bulk'), '<select id="hue-bulk-room"></select>')}</div>
<div class="actions">${btn('hue-bulk-apply', 'hue.rooms.apply', 'primary')}</div></section>
${table('hue-scenes', 'hue.scenes.heading')}
${table('hue-sensors-list', 'hue.sensors.heading')}
${hcuPublishCard({ connector: 'hue', help: 'page.devices.hue', lang })}
<section class="card" id="hue-autos" data-help="page.devices.hue"><h2>${esc(T('hue.autos.heading'))}</h2>${hb('page.devices.hue')}
<p class="hint">${esc(T('hue.autos.hint'))}</p><div id="hue-autos-body"></div></section>
<section class="card" id="hue-unpair" data-help="hue.pairing"><h2>${esc(T('hue.unpair.heading'))}</h2>${hb('hue.pairing')}
<p class="hint">${esc(T('hue.unpair.text'))}</p>
<div class="actions">${btn('hue-unpair-btn', 'hue.unpair.button', 'danger')}</div></section>
<script type="module" src="/static/hue.mjs"></script>`,
  });
}

function createHueRoutes({ hue, now = Date.now }) {
  let lastProbe = null; // {host, result (incl. certPem), at}: the browser can only confirm what the server saw
  let lastPairAt = -Infinity;
  const err = (json, code, message, status) => json({ error: message, code }, status || STATUS[code] || 400);
  const fromHue = (json, e) => err(json, e.hueCode || 'hue.unreachable', e.hueCode ? e.message : 'bridge unreachable');
  const view = () => ({ settings: hue.settings(), status: hue.status() });
  const parse = (raw) => { if (!raw || !raw.trim()) return {}; try { return JSON.parse(raw); } catch { return null; } };

  async function saveSettings(b, json) {
    if (!isObj(b)) return err(json, 'hue.invalid', 'body must be an object');
    if ('apiKey' in b) return err(json, 'hue.keyPairingOnly', 'the key is set by pairing only');
    for (const k of ['enabled', 'readSensors']) if (b[k] !== undefined && typeof b[k] !== 'boolean') return err(json, 'hue.invalid', `${k} must be true or false`);
    if (b.host !== undefined && !validHost(b.host)) return err(json, 'hue.invalid', 'host must be a private IPv4 address or a *.local name');
    if (b.certSha256 !== undefined && typeof b.certSha256 !== 'string') return err(json, 'hue.invalid', 'certSha256 must be a string');
    const cur = hue._cfg();
    const patch = {};
    for (const k of ['enabled', 'readSensors']) if (b[k] !== undefined) patch[k] = b[k];
    const host = b.host !== undefined ? b.host : cur.host;
    // Pin confirm: must match what the last probe saw for this host (the browser cannot inject a certificate).
    if (b.certSha256 !== undefined) {
      const p = lastProbe;
      if (!p || now() - p.at > PROBE_TTL_MS || p.host !== host || p.result.certSha256 !== b.certSha256) return err(json, 'hue.probeMismatch', 'probe the bridge again, then confirm', 409);
      Object.assign(patch, { host, certPem: p.result.certPem, certSha256: p.result.certSha256, bridgeId: p.result.bridgeId });
      // a stored key is only kept for the same bridge (never send a secret to another one)
      if (!cur.bridgeId || cur.bridgeId.toLowerCase() !== p.result.bridgeId.toLowerCase() || (host !== cur.host && cur.certSha256 !== p.result.certSha256)) Object.assign(patch, { apiKey: '', pairedAt: null, enabled: false });
    } else if (host !== cur.host) {
      Object.assign(patch, { host, certPem: '', certSha256: '', bridgeId: '', apiKey: '', pairedAt: null, enabled: false });
    }
    const next = { ...cur, ...patch };
    if (next.enabled && !(next.certPem && next.certSha256 && next.apiKey)) return err(json, 'hue.pairFirst', 'pair first', 400);
    await hue.saveSettings(patch);
    return json(view());
  }

  // All or nothing: every light id and the room are checked before anything is stored. Only the local assignment changes.
  function saveRooms(b, json) {
    if (!isObj(b)) return err(json, 'hue.invalid', 'body must be an object');
    const ls = b.lights;
    if (!Array.isArray(ls) || ls.length < 1 || ls.length > 200 || ls.some((x) => typeof x !== 'string' || !x || x.length > 64) || new Set(ls).size !== ls.length) return err(json, 'hue.invalid', 'lights must be 1-200 unique ids');
    if (b.room !== null && typeof b.room !== 'string') return err(json, 'hue.invalid', 'room must be a string or null');
    const known = hue.lightIds();
    if (ls.some((x) => !known.has(x))) return err(json, 'hue.unknownLight', 'unknown light');
    const clear = b.room === null || b.room === '';
    if (!clear && !hue.roomNames().includes(b.room)) return err(json, 'hue.unknownRoom', 'unknown room');
    const map = { ...hue._rooms() };
    for (const x of ls) { if (clear) delete map[x]; else map[x] = b.room; }
    hue.setRooms(map);
    return json(hue.resources());
  }

  return async (req, res, { url, rawBody, json }) => {
    const m = req.method;
    if (m === 'GET' && url === '/hue') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(page(i18n.household()));
      return true;
    }
    if (m === 'GET' && url === '/api/v1/hue') { json(view()); return true; }
    if (m === 'GET' && url === '/api/v1/hue/resources') { json(hue.resources()); return true; }
    if (m === 'PUT' && url === '/api/v1/hue/settings') { await saveSettings(parse(rawBody), json); return true; }
    if (m === 'PUT' && url === '/api/v1/hue/rooms') { saveRooms(parse(rawBody), json); return true; }
    if (m !== 'POST') return false;
    if (url === '/api/v1/hue/probe') {
      const b = parse(rawBody);
      if (!isObj(b) || !validHost(b.host)) { err(json, 'hue.invalid', 'host must be a private IPv4 address or a *.local name'); return true; }
      try {
        const r = await hue.probe(b.host);
        lastProbe = { host: b.host, result: r, at: now() };
        const { certPem, ...shown } = r; // the PEM stays on the server
        json(shown);
      } catch (e) { fromHue(json, e); }
      return true;
    }
    if (url === '/api/v1/hue/pair') {
      const b = parse(rawBody);
      if (!isObj(b) || b.confirm !== true) { err(json, 'hue.confirm', 'confirm:true is required to pair', 400); return true; }
      const st = hue.status();
      if (!st.configured) { err(json, 'hue.notPinned', 'confirm the bridge certificate first', 409); return true; }
      if (now() - lastPairAt < PAIR_GAP_MS) { err(json, 'hue.tooFast', 'wait a few seconds between attempts', 429); return true; }
      lastPairAt = now();
      try { await hue.pair(); json(view()); } catch (e) { fromHue(json, e); }
      return true;
    }
    if (url === '/api/v1/hue/unpair') { hue.unpair(); json(view()); return true; }
    if (url === '/api/v1/hue/test') {
      try { json(await hue.test()); } catch (e) { fromHue(json, e); }
      return true;
    }
    if (url === '/api/v1/hue/resync') { await hue.resync(); json(view()); return true; }
    return false;
  };
}

module.exports = { createHueRoutes };
