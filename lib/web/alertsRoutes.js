'use strict';

// Alerts centre API. An alert is only listed, acknowledged or snoozed here: no route runs a command.
// Mounted in the admin routes array, so the admin login, the 64 KB limit and the JSON-only check already apply. Request bodies are never logged.
const { getSetting, setSetting } = require('../core/db');
const { AlertError, DEFAULTS } = require('../core/alerts');

const RANGES = { unreachableMin: [1, 1440], windowMin: [1, 1440], hcuOfflineMin: [1, 1440], overrideHours: [1, 720] };
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

// returns the cleaned partial settings or null
function validSettings(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  const out = {};
  for (const [k, v] of Object.entries(b)) {
    if (k === 'enabled') { if (typeof v !== 'boolean') return null; out[k] = v; } else if (RANGES[k]) {
      if (!Number.isInteger(v) || v < RANGES[k][0] || v > RANGES[k][1]) return null;
      out[k] = v;
    } else if (k === 'windowIgnore') {
      if (!Array.isArray(v) || v.length > 100 || !v.every((x) => typeof x === 'string' && x.length >= 1 && x.length <= 200)) return null;
      out[k] = [...new Set(v)];
    } else if (k === 'windowQuiet') {
      if (v !== null) {
        if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).sort().join() !== 'from,to') return null;
        if (!HHMM.test(v.from) || !HHMM.test(v.to) || v.from === v.to) return null;
        out[k] = { from: v.from, to: v.to };
      } else out[k] = null;
    } else return null;
  }
  return out;
}

function createAlertsRoutes({ alerts, db }) {
  return async (req, res, { url, params, rawBody, json }) => {
    const m = req.method;
    if (url === '/api/v1/alerts' && m === 'GET') { json({ alerts: alerts.list({ all: params.get('all') === '1' }) }); return true; }
    if (url === '/api/v1/settings/alerts' && m === 'GET') { const s = { ...DEFAULTS, ...getSetting(db, 'alerts', {}) };
      // admin port only: names for the ignored setpoints, null when the device is gone
      const windowIgnoreNames = (Array.isArray(s.windowIgnore) ? s.windowIgnore : []).map((id) => { const e = alerts.registry && alerts.registry.get(id); return { id, name: e ? e.alias || e.name : null, room: e ? e.room || '' : '' }; });
      json({ ...s, windowIgnoreNames }); return true; }
    const wanted = (m === 'POST' && (url === '/api/v1/alerts/ack' || url === '/api/v1/alerts/snooze' || url === '/api/v1/alerts/expected')) || (m === 'PUT' && url === '/api/v1/settings/alerts');
    if (!wanted) return false;
    let b;
    try { b = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON' }, 400); return true; }
    if (m === 'PUT') {
      const clean = validSettings(b);
      if (!clean) { json({ error: 'invalid alert settings' }, 400); return true; }
      const next = { ...DEFAULTS, ...getSetting(db, 'alerts', {}), ...clean };
      setSetting(db, 'alerts', next);
      json(next);
      return true;
    }
    if (url === '/api/v1/alerts/expected') {
      if (!b || typeof b.entityId !== 'string' || !b.entityId || b.entityId.length > 200 || typeof b.expected !== 'boolean') { json({ error: 'entityId (string) and expected (boolean) are required' }, 400); return true; }
      try { alerts.setExpected(b.entityId, b.expected); json({ ok: true }); } catch (err) {
        if (err instanceof AlertError) json({ error: err.message }, err.status);
        else throw err;
      }
      return true;
    }
    if (!b || typeof b.key !== 'string' || !b.key) { json({ error: 'key is required' }, 400); return true; }
    try {
      if (url.endsWith('/ack')) alerts.ack(b.key, 'admin');
      else alerts.snooze(b.key, b.hours);
      json({ ok: true });
    } catch (err) {
      if (err instanceof AlertError) json({ error: err.message }, err.status);
      else throw err;
    }
    return true;
  };
}

module.exports = { createAlertsRoutes, validSettings };
