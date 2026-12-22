'use strict';

const crypto = require('crypto');
const { seasonOf } = require('../core/calendar');
const { refreshSchoolHolidays } = require('../core/schoolHolidays');
const { REGIONS } = require('../core/holidays');
const { validateRule } = require('../rules/schema');
const { KINDS } = require('../core/usage');
const { GROUP_KINDS } = require('../core/variables');
const { ScheduleError } = require('../core/scheduleApp');
const { PROVIDERS } = require('homematic-tools').smtp;
const REGION_CODES = new Set(Object.values(REGIONS).flat().map((r) => r.code));

class Invalid extends Error {}
const bad = (msg, code) => { throw Object.assign(new Invalid(msg), code ? { code } : {}); };
// ntfy server: http(s) only (http stays for a LAN server), no credentials/query/fragment, trailing slash dropped (audit M3)
function validNtfyUrl(v) {
  let u;
  if (typeof v !== 'string' || v.length > 200 || /\s/.test(v)) bad('push.serverUrl must be an http(s) URL');
  try { u = new URL(v); } catch { bad('push.serverUrl must be an http(s) URL'); }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.search || u.hash || v.includes('?') || v.includes('#')) bad('push.serverUrl must be an http(s) URL without credentials, query or fragment');
  return (u.origin + u.pathname).replace(/\/+$/, '');
}
const str = (v, what) => (typeof v === 'string' && v.trim() ? v.trim() : bad(`${what} is required`));
const obj = (b) => (b && typeof b === 'object' && !Array.isArray(b) ? b : bad('body must be an object'));
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (v, what) => (typeof v === 'string' && DATE.test(v) && !Number.isNaN(Date.parse(v)) ? v : bad(`${what} must be YYYY-MM-DD`));

// GET list, POST create (201), PUT /:id, DELETE /:id for one resource.
// store: {list,get,save,delete}; validate(body) returns the clean fields or throws Invalid.
// inUse(id) -> [{type,name,href}] blocks a DELETE (409); guard(method, existing, fields) -> null or a 409 body.
function crud(prefix, store, validate, { inUse, guard } = {}) {
  return async (req, res, { url, rawBody, json }) => {
    const id = url.startsWith(`${prefix}/`) ? decodeURIComponent(url.slice(prefix.length + 1)) : null;
    if (url !== prefix && !id) return false;
    const m = req.method;
    if (id === null && m === 'GET') { json(store.list()); return true; }
    if (id === null && m !== 'POST') return false;
    if (id !== null && m !== 'PUT' && m !== 'DELETE') return false;
    if (m === 'DELETE') {
      if (!store.get(id)) { json({ error: 'not found' }, 404); return true; }
      const g = guard && guard('DELETE', store.get(id));
      if (g) { json(g, 409); return true; }
      const used = inUse ? inUse(id) : [];
      if (used.length) { json({ error: 'in use', code: 'inUse', usedBy: used }, 409); return true; }
      store.delete(id);
      json({ deleted: true });
      return true;
    }
    if (id !== null && !store.get(id)) { json({ error: 'not found' }, 404); return true; }
    try {
      let b;
      try { b = JSON.parse(rawBody); } catch { bad('invalid JSON'); }
      const fields = validate(obj(b));
      const g = guard && id !== null && guard('PUT', store.get(id), fields);
      if (g) { json(g, 409); return true; }
      const saved = store.save({ ...fields, id: id || crypto.randomUUID() });
      json(saved, m === 'POST' ? 201 : 200);
    } catch (err) {
      json({ error: err.message, ...(typeof err.path === 'string' && !err.code ? { path: err.path } : {}) }, 400); // validation, or the store refusing (e.g. group member mismatch)
    }
    return true;
  };
}

const validVariable = (b) => {
  if (!['number', 'boolean', 'string'].includes(b.type)) bad('type must be number, boolean or string');
  const v = b.value;
  if (b.type === 'number' && v !== undefined && v !== null && v !== '' && !Number.isFinite(Number(String(v).replace(',', '.')))) bad('value must be a number');
  if (b.type === 'boolean' && v !== undefined && v !== null && !['true', 'false', '1', '0'].includes(String(v))) bad('value must be a boolean');
  return { name: str(b.name, 'name'), type: b.type, value: v };
};

const validGroup = (b) => {
  if (!Array.isArray(b.members) || !b.members.every((m) => typeof m === 'string')) bad('members must be a list of entity ids');
  // one action must never be able to unlock every door in a group
  if (b.kind === 'lock') bad('lock groups are not allowed');
  const kind = str(b.kind, 'kind');
  if (!GROUP_KINDS.includes(kind)) bad('kind must be switch, dimmer, colour, shutter or setpoint');
  return { name: str(b.name, 'name'), kind, members: [...new Set(b.members)] };
};
const groupGuard = (usedBy) => (method, cur, f) => (cur && cur.source && (method === 'PUT' || cur.members.length) ? { error: 'automatic group', code: 'groups.auto' } : null) || (method === 'PUT' && cur && f.kind !== cur.kind && usedBy(cur.id).length ? { error: 'in use', code: 'inUse.kind', usedBy: usedBy(cur.id) } : null);
const profileGuard = (usedBy) => (method, cur, f) => {
  const zones = method === 'PUT' && cur && (cur.mode || 'daily') === 'daily' && f.mode !== 'daily' ? usedBy(cur.id).filter((u) => u.type === 'zone') : [];
  return zones.length ? { error: 'in use', code: 'inUse.mode', usedBy: zones } : null;
};
const eventGuard = (method, cur) => (cur && cur.source === 'schoolHolidays' ? { error: 'automatic entry', code: 'calendar.auto' } : null);

const validProfile = (b) => {
  const { id, ...rest } = b;
  const mode = str(b.mode, 'mode');
  if (!['daily', 'interval', 'yearly', 'monthly'].includes(mode)) bad('mode must be daily, interval, yearly or monthly');
  // same checks as a rule's time trigger; only that trigger's errors count
  const { name, onHoliday, ...fields } = rest;
  const { errors } = validateRule({ name: 'p', triggers: [{ ...fields, type: 'time', mode }] }, {});
  const e = errors.find((x) => x.path.startsWith('triggers[0]'));
  if (e) bad(e.message);
  const hol = validOnHoliday(onHoliday, mode);
  const { onHoliday: _drop, ...keep } = rest;
  return { ...keep, ...(hol ? { onHoliday: hol } : {}), name: str(b.name, 'name'), mode };
};

// Optional {school, public, at}: absent/null/both false = nothing stored.
function validOnHoliday(h, mode) {
  if (h === undefined || h === null) return null;
  if (typeof h !== 'object' || Array.isArray(h)) bad('onHoliday must be an object');
  for (const k of Object.keys(h)) if (!['school', 'public', 'at'].includes(k)) bad(`onHoliday.${k} is not allowed`);
  for (const k of ['school', 'public']) if (h[k] !== undefined && typeof h[k] !== 'boolean') bad(`onHoliday.${k} must be a boolean`);
  const at = h.at === undefined || h.at === null ? '' : h.at;
  if (typeof at !== 'string') bad('onHoliday.at must be a time (HH:MM) or empty');
  if (at !== '' && !/^([01]?\d|2[0-3]):[0-5]\d$/.test(at)) bad('onHoliday.at must be a time (HH:MM) or empty');
  if (!h.school && !h.public) return null;
  if (at && mode === 'interval') bad('onHoliday.at is not possible for an interval schedule');
  return { school: !!h.school, public: !!h.public, ...(at ? { at } : {}) };
}

const validEvent = (b) => {
  const startDate = validDate(b.startDate, 'startDate');
  const endDate = validDate(b.endDate, 'endDate');
  if (endDate < startDate) bad('endDate is before startDate');
  return { name: str(b.name, 'name'), category: typeof b.category === 'string' ? b.category : '', startDate, endDate };
};

const validPushUser = (b) => {
  if (b.key !== undefined && typeof b.key !== 'string') bad('key must be a string');
  if (b.userId !== undefined && b.userId !== null && typeof b.userId !== 'string') bad('userId must be an app user id or null');
  return { name: str(b.name, 'name'), key: (b.key || '').trim(), ...(b.userId !== undefined ? { userId: b.userId } : {}) }; // blank: required on create, keeps the stored key on update (Notify.savePushUser)
};
const validPushGroup = (b) => {
  if (!Array.isArray(b.members) || !b.members.every((m) => typeof m === 'string')) bad('members must be a list of push user ids');
  return { name: str(b.name, 'name'), members: b.members };
};

function validCalendarSettings(b) {
  const { location: l, holidays: h, seasons: s } = b;
  if (l !== undefined) {
    if (!l || !['hcu', 'manual'].includes(l.source)) bad('location.source must be hcu or manual');
    for (const k of ['latitude', 'longitude']) if (l[k] !== null && l[k] !== undefined && !Number.isFinite(l[k])) bad(`location.${k} must be a number or null`);
  }
  if (h !== undefined) {
    if (!h || typeof h.region !== 'string') bad('holidays.region must be a string');
    if (h.region !== '' && !REGION_CODES.has(h.region)) bad('holidays.region must be empty or a known region code');
    if (typeof h.includeChristmasEveAndNewYearsEve !== 'boolean') bad('holidays.includeChristmasEveAndNewYearsEve must be a boolean');
  }
  if (s !== undefined) {
    for (const k of ['spring', 'summer', 'autumn', 'winter']) {
      const m = s && s[`${k}StartMonth`];
      if (!(Number.isInteger(m) && m >= 1 && m <= 12)) bad(`seasons.${k}StartMonth must be 1-12`);
    }
  }
  return b;
}

function createCoreRoutes({ calendar, variables, groups, notify, usage, scheduleApp, fetchJson }) {
  const usedBy = (kind) => (id) => (usage ? usage.usedBy(kind, id).map(({ type, name, href }) => ({ type, name, href })) : []);
  const notifyView = () => {
    const s = notify.settings();
    return { ...s, smtp: { ...s.smtp, pass: '', hasPass: Boolean(s.smtp.pass) } };
  };
  const pick = (m, a, b, c, d) => ({ list: () => m[a](), get: (id) => m[b](id), save: (x) => m[c](x), delete: (id) => m[d](id) });

  const settingsRoute = (path, get, put) => async (req, res, { url, rawBody, json }) => {
    if (url !== path || (req.method !== 'GET' && req.method !== 'PUT')) return false;
    if (req.method === 'GET') { json(get()); return true; }
    let b;
    try { b = obj(JSON.parse(rawBody)); put(b); } catch (err) {
      if (err instanceof Invalid || err instanceof SyntaxError) { json({ error: err instanceof SyntaxError ? 'invalid JSON' : err.message, ...(err.code ? { code: err.code } : {}) }, 400); return true; }
      throw err;
    }
    json(get());
    return true;
  };

  // ntfy keys are secrets (anyone holding one can subscribe to the alerts): they are never returned
  const view = (u) => u && { id: u.id, name: u.name, hasKey: Boolean(u.key), ...(u.userId ? { userId: u.userId } : {}) };
  const pushUsers = {
    list: () => notify.listPushUsers().map(view),
    get: (id) => view(notify.getPushUser(id)),
    save: (u) => view(notify.savePushUser(u)),
    delete: (id) => notify.deletePushUser(id),
  };
  const routes = [
    async (req, res, { url, params, json }) => {
      if (req.method === 'GET' && url === '/api/v1/calendar/today') {
        const ctx = calendar.context(Date.now());
        json({ ...ctx, season: seasonOf(ctx.month, ctx.seasonStarts), location: calendar.location() });
        return true;
      }
      if (req.method === 'GET' && url === '/api/v1/usage') {
        const kind = params.get('kind');
        if (!usage || !KINDS.includes(kind)) { json({ error: 'unknown kind' }, 400); return true; }
        json(Object.fromEntries(Object.keys(usage.counts(kind)).map((id) => [id, usedBy(kind)(id)])));
        return true;
      }
      if (req.method === 'POST' && url === '/api/v1/calendar-events/school-holidays/refresh') {
        json(await refreshSchoolHolidays({ store: calendar, region: calendar.settings().holidays.region, ...(fetchJson ? { fetchJson } : {}) }));
        return true;
      }
      return false;
    },
    // schedules shown in the phone app: visibility flag and clearing an override (admin only; the user port has its own routes)
    async (req, res, { url, rawBody, json }) => {
      const m = scheduleApp && /^\/api\/v1\/schedule-app(?:\/([^/]+)(\/override)?)?$/.exec(url);
      if (!m) return false;
      const id = m[1] && decodeURIComponent(m[1]);
      try {
        if (!id && req.method === 'GET') { json({ items: scheduleApp.adminList() }); return true; }
        if (id && !m[2] && req.method === 'PUT') {
          let b;
          try { b = JSON.parse(rawBody); } catch { bad('invalid JSON'); }
          scheduleApp.setVisibility(id, obj(b).visibleTo === undefined ? bad('visibleTo is required') : b.visibleTo);
          json({ items: scheduleApp.adminList().filter((x) => x.id === id) });
          return true;
        }
        if (id && m[2] && req.method === 'DELETE') { scheduleApp.adminClearOverride(id); json({ cleared: true }); return true; }
      } catch (err) {
        if (err instanceof Invalid) { json({ error: err.message }, 400); return true; }
        if (!(err instanceof ScheduleError)) throw err;
        json({ error: err.message, ...(err.code ? { code: err.code } : {}), ...(err.usedBy ? { usedBy: err.usedBy } : {}) }, err.status);
        return true;
      }
      return false;
    },
    // set a variable's current value (typed); emits variable.changed so rules watching it react (intended). Admin only like all core routes.
    async (req, res, { url, rawBody, json }) => {
      const m = req.method === 'POST' && /^\/api\/v1\/variables\/([^/]+)\/value$/.exec(url);
      if (!m) return false;
      const cur = variables.get(decodeURIComponent(m[1]));
      if (!cur) { json({ error: 'not found' }, 404); return true; }
      try {
        let b;
        try { b = JSON.parse(rawBody); } catch { bad('invalid JSON'); }
        const v = obj(b).value;
        if (cur.type === 'number' && !(typeof v === 'number' ? Number.isFinite(v) : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v.replace(',', '.'))))) bad('value must be a number');
        if (cur.type === 'boolean' && typeof v !== 'boolean') bad('value must be true or false');
        if (cur.type === 'string' && (typeof v !== 'string' || v.length > 1000)) bad('value must be text of at most 1000 characters');
        json(variables.setValue(cur.id, v));
      } catch (err) {
        if (!(err instanceof Invalid)) throw err;
        json({ error: err.message }, 400);
      }
      return true;
    },
    settingsRoute('/api/v1/settings/calendar', () => calendar.settings(), (b) => calendar.setSettings(validCalendarSettings(b))),
    settingsRoute('/api/v1/settings/notify', notifyView, (b) => {
      const cur = notify.settings();
      const push = { ...cur.push, ...b.push };
      const smtp = { ...cur.smtp, ...b.smtp };
      delete smtp.hasPass;
      // only a password sent in this request counts: a body that omits it must not inherit the stored one for a new server
      if (!(b.smtp && typeof b.smtp.pass === 'string' && b.smtp.pass)) {
        if (cur.smtp.pass && (smtp.host !== cur.smtp.host || smtp.port !== cur.smtp.port)) bad('enter the SMTP password again when changing the server', 'smtp.reentry');
        smtp.pass = cur.smtp.pass;
      }
      push.serverUrl = validNtfyUrl(push.serverUrl);
      if (typeof smtp.host !== 'string') bad('smtp.host must be a string');
      if (typeof smtp.provider !== 'string' || (smtp.provider !== 'custom' && !Object.hasOwn(PROVIDERS, smtp.provider))) bad('smtp.provider must be a known provider or custom');
      if (typeof smtp.secure !== 'boolean') bad('smtp.secure must be true or false');
      for (const k of ['from', 'user']) if (typeof smtp[k] !== 'string' || smtp[k].length > 200) bad(`smtp.${k} must be text of at most 200 characters`);
      if (!Number.isInteger(smtp.port) || smtp.port < 1 || smtp.port > 65535) bad('smtp.port must be a port number');
      // the ntfy keys are sent to the server: a new server must not receive the stored ones
      delete push.clearKeys;
      // compare against the normalised stored URL: a legacy or hand-edited value ('https://X:443/') must not look like a server change
      const stored = (() => { try { return validNtfyUrl(cur.push.serverUrl); } catch { return cur.push.serverUrl; } })();
      if (push.serverUrl !== stored && notify.listPushUsers().some((u) => u.key)) {
        if (b.push && b.push.clearKeys === true) notify.clearPushKeys(); else bad('enter the ntfy keys again when changing the push server (send push.clearKeys: true to blank the stored keys, then enter each key)');
      }
      notify.setSettings({ push, smtp });
    }),
    crud('/api/v1/variables', variables, validVariable, { inUse: usedBy('variable') }),
    crud('/api/v1/groups', groups, validGroup, { inUse: usedBy('group'), guard: groupGuard(usedBy('group')) }),
    crud('/api/v1/time-profiles', pick(calendar, 'listTimeProfiles', 'getTimeProfile', 'saveTimeProfile', 'deleteTimeProfile'), validProfile, { inUse: usedBy('timeProfile'), guard: profileGuard(usedBy('timeProfile')) }),
    crud('/api/v1/calendar-events', pick(calendar, 'listCalendarEvents', 'getCalendarEvent', 'saveCalendarEvent', 'deleteCalendarEvent'), validEvent, { inUse: usedBy('calendarEvent'), guard: eventGuard }),
    crud('/api/v1/push-users', pushUsers, validPushUser, { inUse: usedBy('pushUser') }),
    crud('/api/v1/push-groups', pick(notify, 'listPushGroups', 'getPushGroup', 'savePushGroup', 'deletePushGroup'), validPushGroup, { inUse: usedBy('pushGroup') }),
  ];
  return async (req, res, ctx) => {
    for (const r of routes) if (await r(req, res, ctx)) return true;
    return false;
  };
}

module.exports = { createCoreRoutes, crud, validVariable, validProfile, validEvent, eventGuard };
