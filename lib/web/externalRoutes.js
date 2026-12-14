'use strict';

// /external: admin page and API for the external user port (settings, live status, bans, attack log). Admin port only:
// these are normal admin routes, so the login gate, Host check and proxy refusal apply. Never returns or logs a name guess,
// PIN, password or token; log rows carry the address, a reason code and the user id of verified identities only.

const fs = require('fs');
const path = require('path');
const { shell, field, helpButton, fold, esc } = require('./adminShell');
const i18n = require('../core/i18n');
const { setSetting } = require('../core/db');
const { validate, load, sharedAddress } = require('../core/extGuard');
const { dnsNamesOf } = require('../core/passkeys');
const { dayBounds } = require('./logQuery');

const EVENTS = ['fail', 'ban', 'unban', 'global_block', 'login', 'device_enrolled', 'device_revoked', 'enrol_code_issued', 'enrol', 'enrol_failed', 'token_created'];
const DAY = 86400000;
const IP_RE = /^[0-9a-fA-F:.*-]{1,45}$/;

function createExternalRoutes({ db, guard, listener, auth, users = null, tlsDir = null, dyndns = null, tunnel = null, selfPeer = () => false, reservedPorts = [], tz = () => 'UTC', now = Date.now }) {
  const names = () => { try { return dnsNamesOf(fs.readFileSync(path.join(tlsDir, 'user-cert.pem'))); } catch { return []; } };
  const view = (req) => ({ settings: load(db), status: listener.status(), names: names(), reserved: reservedPorts, adminPasswordOn: auth.isOn(), address: (req.socket && req.socket.remoteAddress) || '' });
  const nameOf = (id) => { try { return (id && users && users.get(id) || {}).name || null; } catch { return null; } };

  // Card "Cloudflare tunnel": opt-in, the api token field is never re-filled (the page JS only ever clears it)
  function tunnelCard(hbT, T, L) {
    const chk = `<p class="field field-inline span-all"><input type="checkbox" id="tun-enabled"> <label for="tun-enabled">${T('tun.enabled')}</label></p><p class="hint span-all">${T('tun.enabled.hint')}</p>`;
    return `<section class="card" id="ext-tunnel"><h2>${T('tun.title')}</h2>${hbT}
<p class="hint">${T('tun.lede')}</p>
<ul class="hint" id="tun-warnings"><li>${T('tun.warn.cloudflare')}</li><li>${T('tun.warn.admin')}</li><li>${T('tun.warn.outbound')}</li><li>${T('tun.warn.account')}</li></ul>
<ul id="tun-facts"></ul>
<div class="fgrid">${chk}
${field(L('tun.hostname'), '<input type="text" id="tun-hostname" autocomplete="off" spellcheck="false">', L('tun.hostname.hint'))}
${field(L('tun.apiToken'), '<input type="password" id="tun-apiToken" autocomplete="off" spellcheck="false">', L('tun.apiToken.hint'))}</div>
<div id="tun-dns"></div>
<div id="tun-result"></div>
<div class="actions"><button type="button" id="tun-save" class="primary">${T('tun.save')}</button> <button type="button" id="tun-create">${T('tun.create')}</button> <button type="button" id="tun-remove">${T('tun.clear')}</button> <button type="button" id="tun-check">${T('tun.check')}</button></div></section>`;
  }

  function page() {
    const lang = i18n.household();
    const T = (k, p) => esc(i18n.t(lang, k, p));
    const L = (k) => i18n.t(lang, k);
    const hb = helpButton('page.system.external', L('shell.help'));
    const hbT = helpButton('external.tunnel', L('shell.help'));
    const num = (id, min, max) => `<input type="number" id="ext-${id}" min="${min}" max="${max}" step="1">`;
    const chk = (id, key = `ext.set.${id}`) => `<p class="field field-inline span-all"><input type="checkbox" id="${key.startsWith('dyn.') ? id : `ext-${id}`}"> <label for="${key.startsWith('dyn.') ? id : `ext-${id}`}">${T(key)}</label></p><p class="hint span-all">${T(`${key}.hint`)}</p>`;
    const f = (id, ctl, hint = true) => field(L(`ext.set.${id}`), ctl, hint ? L(`ext.set.${id}.hint`) : '');
    const limits = `<div class="fgrid">${f('maxFails', num('maxFails', 3, 20), false)}${f('windowMin', num('windowMin', 1, 1440), false)}${f('banMinutes', '<input type="text" id="ext-banMinutes" autocomplete="off">')}${f('resetHours', num('resetHours', 1, 720), false)}${f('globalMax', num('globalMax', 5, 1000), false)}${f('globalWindowMin', num('globalWindowMin', 1, 60), false)}${f('globalBlockMin', num('globalBlockMin', 1, 1440), false)}${f('allowlist', '<input type="text" id="ext-allowlist" autocomplete="off">')}${f('devicePinFails', num('devicePinFails', 3, 10), false)}${f('logDays', num('logDays', 7, 365), false)}${chk('hsts')}${chk('internalLanOnly')}${chk('enrolViaTunnel')}</div>`;
    return shell({ title: L('nav.system.external'), active: '/external', lang, lede: L('ext.lede'), body: `
<p id="msg" role="status" aria-live="polite"></p>
<section class="card" id="ext-status"><h2>${T('ext.status.title')}</h2>${hb}
<ul id="ext-facts"></ul>
<p class="hint">${T('ext.warn.unlock')}</p></section>
<section class="card" id="ext-settings"><h2>${T('ext.set.title')}</h2>${hb}
<div class="fgrid">${chk('enabled')}${f('port', num('port', 9002, 9999))}${f('unlock', `<select id="ext-unlock"><option value="passkey">${T('ext.unlock.passkey')}</option><option value="never">${T('ext.unlock.never')}</option></select>`)}${chk('shortcuts')}${f('sessionHours', num('sessionHours', 1, 168), false)}${f('deviceDays', num('deviceDays', 1, 365), false)}</div>
${fold('ext.limits.title', limits, lang)}
<div class="actions"><button type="button" id="ext-save" class="primary">${T('ext.save')}</button></div></section>
${tunnelCard(hbT, T, L)}
<section class="card" id="ext-dyndns"><h2>${T('dyn.title')}</h2>${hb}
<p class="hint">${T('dyn.lede')}</p>
<ul id="dyn-facts"></ul>
<div class="fgrid">${chk('dyn-enabled', 'dyn.enabled')}
${field(L('dyn.hostname'), '<span id="dyn-hostname"></span> <a href="/tls">' + T('dyn.hostname.link') + '</a>', L('dyn.hostname.hint'))}
${field(L('dyn.type'), '<span id="dyn-type">' + T('dyn.type.value') + '</span>')}
${field(L('dyn.intervalMin'), '<input type="number" id="dyn-intervalMin" min="1" max="60" step="1">', L('dyn.intervalMin.hint'))}
${field(L('dyn.ttl'), '<input type="number" id="dyn-ttl" min="60" max="300" step="1">', L('dyn.ttl.hint'))}
${chk('dyn-createIfMissing', 'dyn.createIfMissing')}
${field(L('dyn.source'), `<select id="dyn-source"><option value="cloudflare">${T('dyn.source.cloudflare')}</option></select>`, L('dyn.source.hint'))}</div>
<p class="hint">${T('dyn.privacy')}</p>
<p class="hint">${T('dyn.dslite')}</p>
<div id="dyn-result"></div>
<div class="actions"><button type="button" id="dyn-save" class="primary">${T('dyn.save')}</button> <button type="button" id="dyn-check">${T('dyn.check')}</button> <button type="button" id="dyn-update">${T('dyn.update')}</button></div></section>
<section class="card" id="ext-bans"><h2>${T('ext.bans.title')}</h2>${hb}
<div id="ext-bans-root"></div></section>
<section class="card" id="ext-log"><h2>${T('ext.log.title')}</h2>${hb}
<ul id="ext-stats"></ul>
<div class="fgrid"><label class="field"><span>${T('ext.log.event')}</span><select id="ext-f-event"><option value="">${T('ext.log.allEvents')}</option>${EVENTS.map((e) => `<option value="${e}">${T(`ext.event.${e}`)}</option>`).join('')}</select></label>${field(L('ext.log.ip'), '<input type="text" id="ext-f-ip" autocomplete="off">')}${field(L('ext.log.day'), '<input type="date" id="ext-f-day">')}</div>
<div class="actions"><button type="button" id="ext-f-go">${T('ext.log.filter')}</button></div>
<div id="ext-log-root"></div></section>
<script type="module" src="/static/external.mjs"></script>` });
  }

  function stats() {
    const t = now();
    const n = (ev) => db.prepare('SELECT COUNT(*) AS n FROM auth_log WHERE event = ? AND ts >= ?').get(ev, t - DAY).n;
    const top = db.prepare("SELECT ip, COUNT(*) AS n FROM auth_log WHERE event = 'fail' AND ts >= ? GROUP BY ip ORDER BY n DESC, ip LIMIT 5").all(t - DAY).map((r) => ({ ip: r.ip, n: r.n }));
    const bans = [...guard.bans].filter(([, until]) => until > t).map(([ip, until]) => ({ ip, until })).sort((a, b) => a.until - b.until);
    const shared = top.filter((x) => sharedAddress(x.ip)).map((x) => x.ip);
    return { shared, quiet: guard.quiet, nameWaits: guard.nameWaits(), fails24h: n('fail'), bans24h: n('ban'), activeBans: bans.length + (guard.globalUntil > t ? 1 : 0), top, bans, globalUntil: guard.globalUntil > t ? guard.globalUntil : 0, refused: guard.refused };
  }

  function logQuery(params) {
    const where = [];
    const args = [];
    const ev = params.get('event');
    if (ev) { if (!EVENTS.includes(ev)) return { error: 'invalid event' }; where.push('event = ?'); args.push(ev); }
    const ip = params.get('ip');
    if (ip) { if (!IP_RE.test(ip)) return { error: 'invalid ip' }; where.push('ip = ?'); args.push(ip.replace(/^::ffff:/i, '')); }
    const day = params.get('day');
    if (day) { if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return { error: 'invalid day' }; const [a, b] = dayBounds(day, tz(), now()); where.push('ts >= ? AND ts < ?'); args.push(a, b); }
    const limit = Math.min(200, Math.max(1, Number.parseInt(params.get('limit'), 10) || 50));
    const offset = Math.max(0, Number.parseInt(params.get('offset'), 10) || 0);
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = db.prepare(`SELECT COUNT(*) AS n FROM auth_log ${w}`).get(...args).n;
    const rows = db.prepare(`SELECT id, ts, ip, event, reason, until, user_id FROM auth_log ${w} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset)
      .map((r) => ({ id: r.id, ts: r.ts, ip: r.ip, event: r.event, reason: r.reason, until: r.until, person: nameOf(r.user_id) }));
    return { total, limit, offset, rows };
  }

  return async (req, res, { url, params, rawBody, json }) => {
    const m = req.method;
    if (m === 'GET' && url === '/external') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(page()); return true; }
    if (url === '/api/v1/settings/external' && m === 'GET') { json(view(req)); return true; }
    if (url === '/api/v1/settings/external' && m === 'PUT') {
      let b; try { b = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON' }, 400); return true; }
      let next;
      try { next = validate(b, load(db)); } catch (err) { json({ error: err.message }, 400); return true; }
      if (next.allowlist.some((c) => sharedAddress(c.split('/')[0]))) { json({ error: 'invalid allowlist' }, 400); return true; } // an internal base would exempt every user behind a NAT
      if (reservedPorts.includes(next.port)) { json({ error: 'invalid port' }, 400); return true; }
      if (next.enabled && !auth.isOn()) { json({ error: 'The admin password must be on first.', code: 'external.adminPasswordOff' }, 409); return true; }
      if (next.shortcuts === true && !auth.isOn()) { json({ error: 'The admin password must be on first.', code: 'external.adminPasswordOff' }, 409); return true; } // shortcuts from outside need the password, like the port itself
      setSetting(db, 'external', next);
      await listener.apply();
      json(view(req));
      return true;
    }
    if (tunnel && (url === '/api/v1/tunnel' || url === '/api/v1/tunnel/create' || url === '/api/v1/tunnel/check')) {
      const fail = (err) => (err && typeof err.status === 'number' && typeof err.code === 'string' ? json({ error: err.message, code: err.code, ...(err.detail ? { detail: err.detail } : {}) }, err.status) : json({ error: 'internal error' }, 500)); // known errors only: their text is a code
      if (url === '/api/v1/tunnel' && m === 'GET') { json(tunnel.view()); return true; }
      if (m !== 'PUT' && m !== 'POST') return false;
      if ((url === '/api/v1/tunnel') !== (m === 'PUT')) return false;
      let b; try { b = rawBody ? JSON.parse(rawBody) : {}; } catch { json({ error: 'invalid JSON' }, 400); return true; }
      try {
        if (m === 'PUT') json(await tunnel.save(b, { peer: (req.socket && req.socket.remoteAddress) || '', selfPeer }));
        else json(url.endsWith('/create') ? await tunnel.create(b) : await tunnel.check());
      } catch (err) { fail(err); }
      return true;
    }
    if (dyndns && url === '/api/v1/dyndns' && m === 'GET') { json(dyndns.view()); return true; }
    if (dyndns && url === '/api/v1/dyndns' && m === 'PUT') {
      let b; try { b = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON' }, 400); return true; }
      try { json(dyndns.save(b)); } catch (err) { json({ error: err.message }, err.status || 400); }
      return true;
    }
    if (dyndns && (url === '/api/v1/dyndns/check' || url === '/api/v1/dyndns/update') && m === 'POST') {
      let b; try { b = rawBody ? JSON.parse(rawBody) : {}; } catch { json({ error: 'invalid JSON' }, 400); return true; }
      try { json(url.endsWith('/check') ? await dyndns.check() : await dyndns.update({ confirm: Boolean(b) && b.confirm === true })); } catch (err) { json({ error: err.message, code: err.code }, err.status || 500); }
      return true;
    }
    if (url === '/api/v1/external/stats' && m === 'GET') { json(stats()); return true; }
    if (url === '/api/v1/external/log' && m === 'GET') {
      const r = logQuery(params);
      if (r.error) { json({ error: r.error }, 400); return true; }
      json(r);
      return true;
    }
    if (url === '/api/v1/external/bans/clear' && m === 'POST') {
      let b; try { b = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON' }, 400); return true; }
      if (!b || typeof b !== 'object' || Array.isArray(b)) { json({ error: 'ip or all is required' }, 400); return true; }
      if (b.all === true) {
        let n = 0;
        for (const ip of [...guard.bans.keys(), '*']) if (guard.unban(ip)) n += 1;
        guard.clearNames();
        json({ cleared: n });
        return true;
      }
      if (typeof b.ip !== 'string' || !IP_RE.test(b.ip) && b.ip !== '*') { json({ error: 'ip or all is required' }, 400); return true; }
      if (!guard.unban(b.ip)) { json({ error: 'not found' }, 404); return true; }
      json({ cleared: 1 });
      return true;
    }
    return false;
  };
}

module.exports = { createExternalRoutes };
