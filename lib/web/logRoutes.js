'use strict';

// System-wide log: page, JSON query, export and clear. Reads through logQuery.js; the only write is clear().
// Mounted in the admin routes array, so the admin login already wraps every route here.
const i18n = require('../core/i18n');
const { shell, esc, helpButton } = require('./adminShell');
const { queryLog, lastError, toCsv, clear } = require('./logQuery');

const EXPORT_MAX = 10000;

function filters(params) {
  const f = {};
  for (const k of ['day', 'src', 'ruleId', 'entityId', 'verdict', 'q', 'limit', 'offset']) if (params.get(k)) f[k] = params.get(k);
  if (params.get('errors') === '1' || params.get('errors') === 'true') f.errors = true;
  return f;
}

function page(lang) {
  const T = (k, p) => i18n.t(lang, k, p);
  const hb = (id) => helpButton(id, T('shell.help'));
  return shell({
    title: T('log.title'), lede: T('log.lede'), lang, active: '/log',
    body: `<section class="card" id="log-last"><h2>${esc(T('log.lastError'))}</h2>${hb('page.home.log')}
<div id="log-last-root"></div></section>
<section class="card" id="log-filter"><h2>${esc(T('log.filter'))}</h2>${hb('page.home.log')}
<div class="fgrid" id="log-filter-root"></div></section>
<section class="card" id="log-entries"><h2>${esc(T('log.entries'))}</h2>${hb('page.home.log')}
<div id="log-root"></div>
<p id="msg" role="status" aria-live="polite"></p></section>
<section class="card" id="log-keep"><h2>${esc(T('log.keep'))}</h2>${hb('log.retention')}
<div id="log-keep-root"></div></section>
<script type="module" src="/static/log.mjs"></script>`,
  });
}

function createLogRoutes({ db, events, tz = 'UTC' }) {
  const zone = () => (typeof tz === 'function' ? tz() : tz);
  return async (req, res, { url, params, rawBody, json }) => {
    const m = req.method;
    if (url === '/log' && m === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(page(i18n.household()));
      return true;
    }
    if (url === '/api/v1/log' && m === 'GET') {
      json({ ...queryLog(db, filters(params), { tz: zone() }), lastError: lastError(db), tz: zone() });
      return true;
    }
    if (url === '/api/v1/log/export' && m === 'GET') {
      const fmt = params.get('format') === 'json' ? 'json' : 'csv';
      const { rows } = queryLog(db, { ...filters(params), limit: EXPORT_MAX, offset: 0 }, { tz: zone(), max: EXPORT_MAX });
      res.writeHead(200, {
        'Content-Type': fmt === 'json' ? 'application/json' : 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="log.${fmt}"`,
      });
      res.end(fmt === 'json' ? JSON.stringify(rows) : toCsv(rows));
      return true;
    }
    if (url === '/api/v1/log/clear' && m === 'POST') {
      let b;
      try { b = JSON.parse(rawBody); } catch { b = null; }
      if (!b || b.confirm !== true) { json({ error: 'confirm required' }, 400); return true; }
      const counts = clear(db);
      events.recent.clear(); // the clear row must not be deduped away
      events.add({ level: 'info', code: 'log.cleared', params: counts, text: 'Log cleared' });
      json(counts);
      return true;
    }
    return false;
  };
}

module.exports = { createLogRoutes };
