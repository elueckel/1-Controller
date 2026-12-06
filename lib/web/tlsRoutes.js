'use strict';

// /tls: HTTPS assistant for the user app. Admin port only (these are normal admin routes, so the login gate,
// Host check, proxy refusal, JSON-only POST and the 64 KB cap apply). The CA certificate is public and is
// served here only, never from the user port. No response carries the private key or an openssl message.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { shell, field, helpButton, fold, esc } = require('./adminShell');
const i18n = require('../core/i18n');
const tls = require('../core/tls');
const acme = require('../core/acme');
const { openDb, getSetting, setSetting } = require('../core/db');

const ACME_DEFAULT = { hostname: '', cfApiToken: '', staging: true, autoRenew: false, last: null };
const ACME_GAP_MS = 10 * 60 * 1000; // one manual attempt per 10 minutes (Let's Encrypt has its own limits)
const RENEW_GAP_MS = 20 * 3600 * 1000; // the renewal timer retries at most every 20 hours
const ALERT_GAP_MS = 24 * 3600 * 1000; // expiry push at most once a day

function createTlsRoutes({ dir, loadedCert = null, reload = () => false, onProblem = () => {}, canRestart = () => false, getLanHost = () => null, log = () => {}, adminPort = 8820, userPort = 8821, now = () => Date.now(), generateImpl = tls.generate, genOpts = {}, db = null, acmeImpl = acme, acmeOpts = {} }) {
  let lastOk = 0; // in memory: one certificate per minute
  let lastTry = 0; // in memory: one Let's Encrypt attempt per 10 minutes (also checked against the persisted last.at)
  let running = false;
  const store = db || openDb(':memory:'); // ponytail: unit use without a database keeps the settings in memory
  const cfg = () => ({ ...ACME_DEFAULT, ...getSetting(store, 'tls.acme', {}) });
  const save = (c) => setSetting(store, 'tls.acme', c);
  const view = () => { const c = cfg(); return { hostname: c.hostname, staging: c.staging !== false, autoRenew: c.autoRenew === true, last: c.last, hasToken: Boolean(c.cfApiToken), running: running || acmeImpl.isBusy() }; };
  // loadedCert may be a function: after a hot reload it returns the certificate the user port serves now
  const loaded = () => (typeof loadedCert === 'function' ? loadedCert() : loadedCert);
  const st = () => tls.status({ dir, loadedCert: loaded(), now });
  // hot reload of the user-port certificate; false = a restart is still needed (HTTP at boot, or the pair was refused)
  const reloadNow = () => { try { return reload() === true; } catch { return false; } };
  const priv = (h) => { try { const { ips } = tls.validateNames([h]); return ips[0] || ''; } catch { return ''; } };
  const suggest = (req) => priv(String(req.headers.host || '').replace(/:\d+$/, '')) || priv(getLanHost() || '');

  function page(req) {
    const lang = i18n.household();
    const T = (k, p) => esc(i18n.t(lang, k, p));
    const s = st();
    const hb = helpButton('page.system.tls', i18n.t(lang, 'shell.help'));
    const sugg = suggest(req);
    const ip = ((/IP Address:([0-9.]+)/.exec(s.names) || [])[1]) || sugg || '192.168.x.x';
    const state = !s.exists ? T('tls.state.http') : s.restartNeeded ? T('tls.state.restart') : T('tls.state.https');
    const facts = s.exists ? `<ul><li>${T('tls.names')}: ${esc(s.names)}</li><li>${T('tls.validTo')}: ${esc(new Date(Date.parse(s.validTo)).toISOString().slice(0, 10))} (${T('tls.daysLeft', { n: s.daysLeft })})</li><li>${T('tls.caFp')}: <code>${esc(s.ca.fingerprint256)}</code></li></ul>` : '';
    const ac = cfg();
    const noProfile = s.exists && !s.ca.present; // a public CA (Let's Encrypt): phones trust it already
    const certHost = (/DNS:([^,\s]+)/.exec(s.names) || [])[1] || ac.hostname;
    const stepsAcme = [1, 2, 3, 4, 5, 6].map((n) => `<li>${T(`tls.acme.step${n}`, { user: userPort })}</li>`).join('');
    const chk = `<p class="field field-inline span-all"><input type="checkbox" id="acme-staging"${ac.staging !== false ? ' checked' : ''}> <label for="acme-staging">${T('tls.acme.staging')}</label></p>`;
    const steps = [1, 2, 3, 4, 5, 6, 7].map((n) => `<li>${T(`tls.phone.step${n}`, { ip, admin: adminPort, user: userPort })}</li>`).join('');
    return shell({ title: i18n.t(lang, 'nav.system.tls'), active: '/tls', lang, lede: i18n.t(lang, 'tls.lede'), body: `
<p id="msg" role="status" aria-live="polite"></p>
<section class="card" id="tls-state"><h2>${T('tls.state.title')}</h2>${hb}
<p><strong>${state}</strong></p>${facts}</section>
<section class="card" id="tls-make"><h2>${T('tls.make.title')}</h2>${hb}
<div class="fgrid">${field(i18n.t(lang, 'tls.names'), `<input type="text" id="tls-names" autocomplete="off" value="${esc(sugg)}">`, i18n.t(lang, 'tls.names.hint')).replace('class="field"', 'class="field span-all"')}</div>
${s.exists ? `<p class="hint">${T('tls.make.replace')}</p>` : ''}
<div class="actions"><button type="button" id="tls-go" class="primary">${T('tls.make.button')}</button></div></section>
${s.restartNeeded ? `<section class="card" id="tls-restart"><h2>${T('tls.restart.title')}</h2>${hb}
${canRestart() ? `<p>${T('tls.restart.now')}</p><div class="actions"><button type="button" id="tls-restart-btn">${T('system.restartNow')}</button></div>` : `<p>${T('tls.restart.manual')}</p>`}</section>` : ''}
<section class="card" id="tls-acme"><h2>${T('tls.acme.title')}</h2>${hb}
<p class="hint">${T('tls.acme.lede')}</p>
<div class="fgrid">${field(i18n.t(lang, 'tls.acme.host'), `<input type="text" id="acme-host" autocomplete="off" value="${esc(ac.hostname)}">`, i18n.t(lang, 'tls.acme.host.hint'))}
${field(i18n.t(lang, 'tls.acme.key'), `<input type="password" id="acme-token" autocomplete="new-password" value=""${ac.cfApiToken ? ` placeholder="${esc(i18n.t(lang, 'tls.acme.key.saved'))}"` : ''}>`, i18n.t(lang, 'tls.acme.key.hint'))}
${chk}<p class="hint span-all">${T('tls.acme.staging.hint')}</p></div>
<p id="acme-status" class="hint" role="status" aria-live="polite"></p>
<div class="actions"><button type="button" id="acme-save">${T('tls.acme.save')}</button><button type="button" id="acme-test">${T('tls.acme.test')}</button><button type="button" id="acme-go" class="primary">${T('tls.acme.get')}</button>${ac.cfApiToken ? `<button type="button" id="acme-clear">${T('tls.acme.clear')}</button>` : ''}</div>
${fold('tls.acme.steps.title', `<ol>${stepsAcme}</ol>`, lang)}</section>
<section class="card" id="tls-phone"><h2>${T('tls.phone.title')}</h2>${hb}
${noProfile ? `<p>${T('tls.phone.acme', { name: certHost, user: userPort })}</p>` : `${s.ca.present ? `<p><a id="tls-ca" href="/api/v1/tls/ca.pem" download>${T('tls.phone.download')}</a></p>` : `<p class="hint">${T('tls.phone.none')}</p>`}
<ol>${steps}</ol><p>${T('tls.phone.android')}</p>`}</section>
<script type="module" src="/static/tls.mjs"></script>` });
  }

  // One issue run (manual route or renewal timer). Never rejects; resolves with the stored outcome.
  async function runIssue(c, staging, t0) {
    running = true;
    let last;
    try {
      const r = await acmeImpl.issue({ dir, hostname: c.hostname, cfToken: c.cfApiToken, staging, now, ...acmeOpts });
      last = { at: t0, ok: true, code: '', staging, detail: '' };
      log("Let's Encrypt certificate " + (r.installed ? 'installed' : 'checked (dry run)'), 'info', { code: 'tls.acme.ok', params: { staging, installed: r.installed } });
      if (r.installed) reloadNow();
    } catch (err) {
      const code = err instanceof acme.AcmeError ? err.code : 'acme.failed';
      last = { at: t0, ok: false, code, staging, detail: err instanceof acme.AcmeError ? acme.scrub(err.detail, c.cfApiToken) : '' };
      log(`Let's Encrypt certificate failed: ${code}`, 'warn', { code: 'tls.acme.failed', params: { reason: code, staging } });
    }
    try { save({ ...cfg(), last }); } catch { /* the log row above has the outcome */ } finally { running = false; }
    return last;
  }

  // Timer entry (index.js, every 6 h). No route: nobody can trigger it from outside. Returns a short reason (for tests).
  async function renewTick() {
    const c = cfg();
    if (c.autoRenew !== true || c.staging !== false || !c.hostname || !c.cfApiToken) return 'off';
    if (running || acmeImpl.isBusy()) return 'busy';
    let x;
    try { x = new crypto.X509Certificate(fs.readFileSync(path.join(dir, 'user-cert.pem'))); } catch { return 'nocert'; }
    const t0 = now();
    const days = (Date.parse(x.validTo) - t0) / 86400000;
    const life = (Date.parse(x.validTo) - Date.parse(x.validFrom)) / 86400000;
    const push = () => { try { const r = onProblem(); if (r && typeof r.catch === 'function') r.catch(() => {}); } catch { /* a failing push must not stop the timer */ } try { save({ ...cfg(), lastAlertAt: t0 }); } catch { /* next tick */ } };
    const daily = () => days < 10 && t0 - (Number(c.lastAlertAt) || 0) >= ALERT_GAP_MS;
    if (!x.checkHost(c.hostname)) { if (daily()) push(); return 'otherhost'; } // renew only the certificate of this host name
    if (!(days < Math.min(30, life / 3))) return 'fresh';
    if (Math.max(lastTry, (c.last && Number(c.last.at)) || 0) + RENEW_GAP_MS > t0) { if (daily()) push(); return 'gap'; }
    lastTry = t0;
    const last = await runIssue(c, false, t0);
    if (!last.ok) { push(); return 'failed'; }
    return 'renewed';
  }
  async function routes(req, res, { url, rawBody, json }) {
    if (req.method === 'GET' && url === '/tls') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(page(req)); return true; }
    if (req.method === 'GET' && url === '/api/v1/tls') { json({ ...st(), suggested: suggest(req), canRestart: Boolean(canRestart()) }); return true; }
    if (req.method === 'GET' && url === '/api/v1/tls/ca.pem') {
      const pem = tls.caPem(dir);
      if (!pem) { json({ error: 'not found', code: 'tls.notFound' }, 404); return true; }
      res.writeHead(200, { 'Content-Type': 'application/x-x509-ca-cert', 'Content-Disposition': 'attachment; filename="advanced-controller-ca.crt"', 'Cache-Control': 'no-store' });
      res.end(pem);
      return true;
    }
    if (req.method === 'POST' && url === '/api/v1/tls/generate') { // no body logging
      let b = {};
      try { b = rawBody ? JSON.parse(rawBody) : {}; } catch { json({ error: 'invalid JSON', code: 'tls.invalid' }, 400); return true; }
      if (!b || typeof b !== 'object') b = {};
      if (lastOk && now() - lastOk < 60000) { json({ error: 'wait a minute before creating another certificate', code: 'tls.rate' }, 429); return true; }
      try {
        const { replaced } = await generateImpl({ dir, names: b.names, confirmOverwrite: b.confirmOverwrite === true, ...genOpts });
        lastOk = now();
        reloadNow();
        log('TLS certificate created for the user port', 'info', { code: 'tls.generated', params: { names: Object.values(tls.validateNames(b.names)).flat(), replaced } });
        json(st());
      } catch (err) {
        if (!(err instanceof tls.TlsError)) throw err;
        if (err.detail) log(`TLS certificate creation failed: ${err.detail}`, 'warn');
        json({ error: err.message, code: err.code }, err.status);
      }
      return true;
    }
    if (url === '/api/v1/tls/acme' && req.method === 'GET') { json(view()); return true; }
    if (url === '/api/v1/tls/acme' && req.method === 'PUT') { // no body logging; the response never carries the access key
      let b;
      try { b = JSON.parse(rawBody || '{}'); } catch { b = null; }
      if (!b || typeof b !== 'object' || Array.isArray(b)) { json({ error: 'invalid JSON', code: 'tls.invalid' }, 400); return true; }
      const c = cfg();
      const next = { ...c };
      const bad = (code) => { json({ error: 'invalid value', code }, 400); return true; };
      if (b.hostname !== undefined) {
        const h = typeof b.hostname === 'string' ? b.hostname.trim().toLowerCase() : null;
        if (h === null) return bad('tls.invalid');
        if (h) { try { const v = tls.validateNames([h]); if (v.hosts.length !== 1 || v.ips.length) throw new Error('x'); } catch { return bad('tls.invalid'); } }
        next.hostname = h;
      }
      for (const k of ['staging', 'autoRenew']) if (b[k] !== undefined) { if (typeof b[k] !== 'boolean') return bad('tls.invalid'); next[k] = b[k]; }
      if (b.cfApiToken !== undefined) {
        if (typeof b.cfApiToken !== 'string') return bad('tls.invalid');
        const t = b.cfApiToken.trim();
        if (t) { if (t.length > 200 || !/^[\x21-\x7e]+$/.test(t)) return bad('tls.invalid'); next.cfApiToken = t; }
      }
      if (b.clearToken === true) next.cfApiToken = '';
      save(next);
      json(view());
      return true;
    }
    if (url === '/api/v1/tls/acme/test' && req.method === 'POST') {
      const c = cfg();
      if (!c.hostname) { json({ error: 'no host name', code: 'acme.noHost' }, 400); return true; }
      if (!c.cfApiToken) { json({ error: 'no access key', code: 'acme.noToken' }, 400); return true; }
      try {
        const { zone } = await acmeImpl.testZone({ hostname: c.hostname, cfToken: c.cfApiToken, ...acmeOpts });
        json({ ok: true, zone });
      } catch (err) {
        if (!(err instanceof acme.AcmeError)) throw err;
        json({ error: 'connection test failed', code: err.code, detail: acme.scrub(err.detail, c.cfApiToken) }, 502);
      }
      return true;
    }
    if (url === '/api/v1/tls/acme/issue' && req.method === 'POST') {
      let b = {};
      try { b = rawBody ? JSON.parse(rawBody) : {}; } catch { json({ error: 'invalid JSON', code: 'tls.invalid' }, 400); return true; }
      if (!b || typeof b !== 'object') b = {};
      const c = cfg();
      if (!c.hostname) { json({ error: 'no host name', code: 'acme.noHost' }, 400); return true; }
      if (!c.cfApiToken) { json({ error: 'no access key', code: 'acme.noToken' }, 400); return true; }
      if (running || acmeImpl.isBusy()) { json({ error: 'a certificate is being requested', code: 'acme.busy' }, 409); return true; }
      const staging = c.staging !== false;
      if (!staging && st().exists && b.confirmOverwrite !== true) { json({ error: 'a certificate exists already; confirm to replace it', code: 'tls.exists' }, 409); return true; }
      const t0 = now();
      if (Math.max(lastTry, (c.last && Number(c.last.at)) || 0) + ACME_GAP_MS > t0) { json({ error: 'wait 10 minutes before the next attempt', code: 'acme.rate' }, 429); return true; }
      lastTry = t0;
      runIssue(c, staging, t0);
      json({ running: true }, 202);
      return true;
    }
    return false;
  }

  routes.renewTick = renewTick;
  return routes;
}

module.exports = { createTlsRoutes };
