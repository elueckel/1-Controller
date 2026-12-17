'use strict';

// Chat intents: what a model answer may ask for, and the server-side checks that decide whether it happens.
// The model has no tools. parseReply() only accepts a fixed shape; resolve() maps refs (t1, z2 ...) to real ids from the
// context built for THIS user; authorize() re-checks everything (it runs again at confirm time); execute() calls injected ops.
const { canSee, touchesLock, sendsOut, pressTarget, unlocksExternal, varUnlocksExternal, varUnlocksAny, unlocksAny, ruleList, touchesWallbox, PressError } = require('../panels/model');
const { zonedMs } = require('../core/time');
const { localDate } = require('../core/astro');
const { addDays } = require('../core/holidays');
const { sanitize } = require('./catalogue');
const i18n = require('../core/i18n');
const { isWallboxCharge } = require('../connectors/sigenergy/SigenergyConnector');

const INTENT_TYPES = ['tile', 'variable', 'skip', 'climate'];
const GROUP = { tile: 'tile', variable: 'variable', skip: 'skip', unskip: 'skip', climate: 'climate', climateMode: 'climate' };
const MAX_REPLY = 400;
const MAX_RAW = 16 * 1024;
const MAX_INTENTS = 5;
const MAX_AHEAD = 30 * 86400000;
const TILE_OPS = ['on', 'off', 'open', 'close', 'run', 'set'];
const REFS = { tile: /^t[0-9]{1,3}$/, variable: /^v[0-9]{1,3}$/, skip: /^[rk][0-9]{1,3}$/, climate: /^z[0-9]{1,3}$/ };

class IntentError extends Error {}

// The schema the model is told about (documentation only: parseReply below is what enforces it).
const WHEN = { oneOf: [{ type: 'object', required: ['minutes'], additionalProperties: false, properties: { minutes: { type: 'integer', minimum: 1, maximum: 43200 } } },
  { type: 'object', required: ['date'], additionalProperties: false, properties: { date: { type: 'string', description: 'today, tomorrow or YYYY-MM-DD' }, time: { type: 'string', description: 'HH:MM' } } }] };
const ref = (p) => ({ type: 'string', pattern: p });
const CHAT_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['reply'],
  properties: {
    reply: { type: 'string', maxLength: MAX_REPLY },
    choices: { type: 'array', maxItems: 5, items: ref('^[tzrkv][0-9]{1,3}$') },
    intents: { type: 'array', maxItems: MAX_INTENTS, items: { oneOf: [
      { required: ['type', 'ref', 'op'], additionalProperties: false, properties: { type: { const: 'tile' }, ref: ref('^t[0-9]{1,3}$'), op: { enum: TILE_OPS }, percent: { type: 'integer', minimum: 0, maximum: 100 }, value: { type: 'number' } } },
      { required: ['type', 'ref', 'value'], additionalProperties: false, properties: { type: { const: 'variable' }, ref: ref('^v[0-9]{1,3}$'), value: { type: ['boolean', 'number', 'string'], maxLength: 60 } } },
      { required: ['type', 'ref', 'until'], additionalProperties: false, properties: { type: { const: 'skip' }, ref: ref('^[rk][0-9]{1,3}$'), from: WHEN, until: WHEN } },
      { required: ['type', 'ref'], additionalProperties: false, properties: { type: { const: 'unskip' }, ref: ref('^[rk][0-9]{1,3}$') } },
      { required: ['type', 'ref', 'op'], additionalProperties: false, properties: { type: { const: 'climate' }, ref: ref('^z[0-9]{1,3}$'), op: { enum: ['set', 'pause', 'resume'] }, value: { type: 'number' }, until: WHEN } },
      { required: ['type', 'mode'], additionalProperties: false, properties: { type: { const: 'climateMode' }, mode: { enum: ['comfort', 'eco', 'away'] } } },
    ] } },
  },
};

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const onlyKeys = (o, keys) => Object.keys(o).every((k) => keys.includes(k));
const realDate = (y, m, d) => { const t = new Date(Date.UTC(y, m - 1, d)); return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d; };

function whenError(w) {
  if (!isObj(w)) return 'a time must be an object';
  if ('minutes' in w) return onlyKeys(w, ['minutes']) && Number.isInteger(w.minutes) && w.minutes >= 1 && w.minutes <= 43200 ? null : 'bad minutes';
  if (!onlyKeys(w, ['date', 'time']) || typeof w.date !== 'string') return 'bad time';
  if (w.time !== undefined && !(typeof w.time === 'string' && /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(w.time))) return 'bad clock time';
  if (w.date === 'today' || w.date === 'tomorrow') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(w.date);
  return m && realDate(Number(m[1]), Number(m[2]), Number(m[3])) ? null : 'bad date';
}

// -> {ok:true, reply, intents, choices} | {ok:false, error}. Strict: any unknown key rejects the whole answer.
function parseReply(text) {
  const bad = (error) => ({ ok: false, error });
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_RAW) return bad('too large');
  const fence = /^\s*```(?:json)?\s*\n?([\s\S]*?)\n?```\s*$/i.exec(text);
  let o;
  try { o = JSON.parse(fence ? fence[1] : text); } catch { return bad('not JSON'); }
  if (!isObj(o) || !onlyKeys(o, ['reply', 'intents', 'choices']) || typeof o.reply !== 'string' || o.reply.length > MAX_REPLY) return bad('bad shape');
  const choices = o.choices === undefined ? [] : o.choices;
  if (!Array.isArray(choices) || choices.length > 5 || !choices.every((c) => typeof c === 'string' && /^[tzrkv][0-9]{1,3}$/.test(c))) return bad('bad choices');
  const list = o.intents === undefined ? [] : o.intents;
  if (!Array.isArray(list) || list.length > MAX_INTENTS) return bad('bad intents');
  const intents = [];
  for (const i of list) {
    if (!isObj(i)) return bad('bad intent');
    const refOk = (re) => typeof i.ref === 'string' && re.test(i.ref);
    const whenOk = (w) => w === undefined || !whenError(w);
    let ok = false;
    switch (i.type) {
      case 'tile': {
        ok = onlyKeys(i, ['type', 'ref', 'op', 'percent', 'value']) && refOk(REFS.tile) && TILE_OPS.includes(i.op)
          && (i.percent === undefined || (Number.isInteger(i.percent) && i.percent >= 0 && i.percent <= 100))
          && (i.value === undefined || (typeof i.value === 'number' && Number.isFinite(i.value)));
        const n = Number(i.percent !== undefined) + Number(i.value !== undefined);
        ok = ok && (i.op === 'set' ? n === 1 : n === 0);
        break;
      }
      case 'variable':
        ok = onlyKeys(i, ['type', 'ref', 'value']) && refOk(REFS.variable) && (typeof i.value === 'boolean' || (typeof i.value === 'number' && Number.isFinite(i.value)) || (typeof i.value === 'string' && i.value.length <= 60));
        break;
      case 'skip': ok = onlyKeys(i, ['type', 'ref', 'from', 'until']) && refOk(REFS.skip) && i.until !== undefined && whenOk(i.from) && whenOk(i.until); break;
      case 'unskip': ok = onlyKeys(i, ['type', 'ref']) && refOk(REFS.skip); break;
      case 'climate':
        ok = onlyKeys(i, ['type', 'ref', 'op', 'value', 'until']) && refOk(REFS.climate) && ['set', 'pause', 'resume'].includes(i.op) && whenOk(i.until)
          && (i.value === undefined || (typeof i.value === 'number' && Number.isFinite(i.value)))
          && (i.op !== 'set' || i.value !== undefined) && (i.op !== 'pause' || i.until !== undefined);
        break;
      case 'climateMode': ok = onlyKeys(i, ['type', 'mode']) && ['comfort', 'eco', 'away'].includes(i.mode); break;
      default: ok = false;
    }
    if (!ok) return bad('bad intent');
    intents.push(i);
  }
  return { ok: true, reply: sanitize(o.reply, MAX_REPLY), intents, choices: [...new Set(choices)] };
}

// --- time -------------------------------------------------------------------------------------------------------------------------
// edge: 'from' (start of an untimed day) or 'until' (its last millisecond)
function resolveWhen(w, edge, { now, tz }) {
  if (whenError(w)) throw new IntentError('That time is not valid.');
  if ('minutes' in w) return now + w.minutes * 60000;
  const t = localDate(new Date(now), tz);
  const d = w.date === 'today' ? t : w.date === 'tomorrow' ? addDays(t.year, t.month, t.day, 1) : (() => { const [y, m, dd] = w.date.split('-').map(Number); return { year: y, month: m, day: dd }; })();
  if (w.time) { const [h, m] = w.time.split(':').map(Number); return zonedMs(d, h * 60 + m, tz); }
  return edge === 'from' ? zonedMs(d, 0, tz) : zonedMs(addDays(d.year, d.month, d.day, 1), 0, tz) - 1;
}

// Absolute check (also used again at confirm time) -> {from, until}
function checkWindow(from, until, now) {
  if (!Number.isFinite(until) || until <= now) throw new IntentError('That time has already passed.');
  if (until > now + MAX_AHEAD) throw new IntentError('At most 30 days ahead.');
  const f = Math.max(from, now);
  if (f >= until) throw new IntentError('The start must be before the end.');
  return { from: f, until };
}

function window({ from, until }, { now, tz }) {
  return checkWindow(from === undefined ? now : resolveWhen(from, 'from', { now, tz }), resolveWhen(until, 'until', { now, tz }), now);
}

// --- tiles ------------------------------------------------------------------------------------------------------------------------
// -> list of ops, or null when the tile can never be used from chat (locks, read-only, missing target)
function tileOps(tile, entity, rule, deps) {
  const l = tile.link;
  if (tile.passkey === true) return null; // Face ID buttons run from the app only
  if (rule && deps && (unlocksAny(rule, deps.flagged, ruleList(deps.ruleStore)) // Face ID doors, also via variables, on every port
    || touchesWallbox(rule, ruleList(deps.ruleStore), deps.registry, deps.groups))) return null;
  if (l.type === 'scene') return rule && !touchesLock(rule) ? ['run'] : null;
  if (l.type === 'automation') return rule && !touchesLock(rule) ? ['on', 'off'] : null;
  if (l.type === 'variable' || !entity || entity.capability === 'lock' || isWallboxCharge(entity)) return null; // the wallbox is pressed by hand in the app only
  if (l.type === 'fixed') return ['run'];
  const cap = entity.capability;
  if (l.action === 'toggle') return ['switch', 'dimmer', 'colour'].includes(cap) ? ['on', 'off'] : cap === 'shutter' ? ['open', 'close'] : null;
  if (l.action === 'level') return ['dimmer', 'colour'].includes(cap) ? ['on', 'off', 'set'] : cap === 'shutter' ? ['open', 'close', 'set'] : null;
  if (l.action === 'setpoint' && cap === 'setpoint') return ['set'];
  return null;
}

const round3 = (x) => Math.round(x * 1000) / 1000;

// the body the existing press path expects
function tileBody(op, tile, entity, { percent, value } = {}) {
  const l = tile.link;
  if (l.type === 'scene' || l.type === 'fixed') return {};
  if (l.type === 'automation') return { value: op === 'on' };
  const cap = entity.capability;
  if (l.action === 'toggle') return { value: op === 'on' || op === 'open' };
  if (l.action === 'setpoint') {
    if (typeof value !== 'number') throw new IntentError('That needs a temperature.');
    return { value };
  }
  if (op === 'set' && !Number.isInteger(percent)) throw new IntentError('That needs a percentage.');
  if (cap === 'shutter') return { value: op === 'open' ? 0 : op === 'close' ? 1 : round3(1 - percent / 100) };
  return { value: op === 'on' ? 1 : op === 'off' ? 0 : round3(percent / 100) };
}

// --- resolve ----------------------------------------------------------------------------------------------------------------------
// refs: Map<ref, {kind: 'tile'|'zone'|'var'|'rule'|'cat', id, sig?}>. -> action with real ids, or {error}
function resolve(i, refs, { now, tz }) {
  const nf = { error: "I can't find that." };
  const get = (kind) => { const r = refs.get(i.ref); return r && r.kind === kind ? r : null; };
  try {
    switch (i.type) {
      case 'tile': { const r = get('tile'); return r ? { type: 'tile', tileId: r.id, linkSig: r.sig, op: i.op, percent: i.percent, value: i.value } : nf; }
      case 'variable': { const r = get('var'); return r ? { type: 'variable', varId: r.id, value: i.value } : nf; }
      case 'skip': case 'unskip': {
        const r = refs.get(i.ref);
        if (!r || !['rule', 'cat'].includes(r.kind)) return nf;
        const who = r.kind === 'rule' ? { ruleId: r.id } : { category: r.id };
        return i.type === 'unskip' ? { type: 'unskip', ...who } : { type: 'skip', ...who, ...window({ from: i.from, until: i.until }, { now, tz }) };
      }
      case 'climate': {
        const r = get('zone');
        if (!r) return nf;
        return { type: 'climate', zoneId: r.id, op: i.op, value: i.value, ...(i.until ? { until: window({ until: i.until }, { now, tz }).until } : {}) };
      }
      case 'climateMode': return { type: 'climateMode', mode: i.mode };
      default: return nf;
    }
  } catch (err) {
    if (err instanceof IntentError) return { error: err.message };
    throw err;
  }
}

// --- authorize --------------------------------------------------------------------------------------------------------------------
const fmt = {};
// Card texts come from the catalogue chat.card.* (lang: deps.lang, default the household language); English stays the dev/test format.
const when = (ms, tz, lang = 'en') => {
  if (lang === 'de') return i18n.fmtDateTime('de', ms, tz);
  const f = fmt[tz] || (fmt[tz] = new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false }));
  return f.format(new Date(ms)).replace(',', '');
};
const q = (s, lang) => (lang === 'de' ? `„${sanitize(s, 60)}“` : `“${sanitize(s, 60)}”`);
const t1 = (n, lang) => (lang === 'de' ? `${i18n.fmtNumber('de', n)} °C` : `${String(n).replace('-', '−')} °C`);
const no = (why) => ({ ok: false, why });

// deps: {panels, ruleStore, registry, variables, capp, settings, tz, skippable, external (true on the external port), flagged (Face ID lock ids), groups}; auth: {user, scopes}. -> {ok, line, action} | {ok:false, why}
function authorize(a, deps, auth, now) {
  const { settings } = deps;
  const lang = deps.lang || i18n.household();
  const C = (key, params) => i18n.t(lang, `chat.card.${key}`, params);
  const role = auth && auth.user && auth.user.role;
  if (!role || role === 'guest' || !auth.scopes.includes('account') || !auth.scopes.includes('control')) return no('Not allowed.');
  if (!GROUP[a.type] || !(settings.intents || []).includes(GROUP[a.type])) return no('That is switched off.');
  try {
    switch (a.type) {
      case 'tile': return authTile(a, deps, role, lang, C);
      case 'variable': {
        const entry = (settings.variables || []).find((v) => v.id === a.varId);
        const v = deps.variables.get(a.varId);
        if (!entry || !v || String(a.varId).startsWith('climate-pause-')) return no('That value cannot be changed here.');
        if (!entry.values.some((x) => x === a.value)) return no('That value is not allowed.');
        if (deps.external && varUnlocksExternal(a.varId, deps.ruleStore.cachedList())) return no('That value cannot be changed here.');
        if (deps.flagged && varUnlocksAny(a.varId, deps.flagged, ruleList(deps.ruleStore))) return no('That value cannot be changed here.');
        return { ok: true, line: C('variable', { label: q(v.name, lang), value: typeof a.value === 'boolean' ? C(a.value ? 'valueOn' : 'valueOff') : a.value }), action: a };
      }
      case 'skip': case 'unskip': return authSkip(a, deps, auth, now, lang, C);
      case 'climate': return authClimate(a, deps, role, now, lang, C);
      case 'climateMode': {
        if (!deps.capp || !deps.capp.allowed(role) || !deps.capp.MODES.includes(a.mode)) return no('Not allowed.');
        return { ok: true, line: C('mode', { mode: C(`mode.${a.mode}`) }), action: a };
      }
      default: return no('Not allowed.');
    }
  } catch (err) {
    if (err instanceof IntentError) return no(err.message);
    throw err;
  }
}

function authTile(a, deps, role, lang, C) {
  const found = deps.panels.tile(a.tileId);
  if (!found || !canSee(role, found.tile.visibleTo)) return no('Not allowed.');
  const { tile } = found;
  if (JSON.stringify(tile.link) !== a.linkSig) return no('That tile has changed.');
  const rule = tile.link.ruleId ? deps.ruleStore.get(tile.link.ruleId) : null;
  const entity = tile.link.entityId ? deps.registry.get(tile.link.entityId) : null;
  if (rule && touchesLock(rule)) return no('Not allowed.');
  if (deps.external && rule && (tile.link.type === 'scene' || a.op === 'on') && unlocksExternal(rule, deps.ruleStore.cachedList())) return no('Not allowed.');
  if (entity && entity.capability === 'lock') return no('Not allowed.');
  const ops = tileOps(tile, entity, rule, deps);
  if (!ops || !ops.includes(a.op)) return no('That is not possible with this tile.');
  const body = tileBody(a.op, tile, entity, a);
  if (entity) {
    try { pressTarget(tile, entity, deps.registry.getState(entity.id), body); } catch (err) { if (err instanceof PressError) return no('That is not possible with this tile.'); throw err; }
  }
  const label = q(tile.label, lang);
  const l = tile.link;
  let line;
  if (a.op === 'set') line = l.action === 'setpoint' ? C('setTemp', { label, temp: t1(a.value, lang) }) : C(entity.capability === 'shutter' ? 'openTo' : 'setTo', { label, percent: a.percent });
  else line = C(a.op, { label }); // run, on, off, open, close
  return { ok: true, line, action: { ...a, body } };
}

function authSkip(a, deps, auth, now, lang, C) {
  const { settings, tz } = deps;
  let name;
  if (a.ruleId) {
    const rule = deps.ruleStore.get(a.ruleId);
    if (!rule || !rule.enabled || touchesLock(rule) || sendsOut(rule) || !deps.skippable(a.ruleId) || (deps.external && unlocksExternal(rule, deps.ruleStore.cachedList()))) return no('That rule cannot be skipped.');
    name = rule.name;
  } else {
    if (!(settings.skipCategories || []).includes(a.category)) return no('That group cannot be skipped.');
    if (deps.external) {
      const list = deps.ruleStore.cachedList();
      if (list.some((r) => r.category === a.category && !touchesLock(r) && unlocksExternal(r, list))) return no('That group cannot be skipped.');
    }
    name = a.category;
  }
  const by = `${auth.user.name} (chat)`;
  if (a.type === 'unskip') return { ok: true, line: C('unskip', { label: q(name, lang) }), action: { ...a, by } };
  const w = checkWindow(a.from, a.until, now);
  return { ok: true, line: C('skip', { label: q(name, lang), from: when(w.from, tz, lang), until: when(w.until, tz, lang) }), action: { ...a, ...w, by } };
}

function authClimate(a, deps, role, now, lang, C) {
  const { capp, tz } = deps;
  if (!capp || !capp.allowed(role)) return no('Not allowed.');
  const zone = capp.zonesFor(role).find((z) => z.id === a.zoneId);
  if (!zone) return no('Not allowed.');
  if (a.op === 'resume') return { ok: true, line: C('resume', { label: q(zone.name, lang) }), action: { ...a, zone } };
  const value = a.op === 'pause' ? Math.round(zone.setpoints.eco * 2) / 2 : a.value;
  const bad = capp.checkTarget(zone, value);
  if (bad) return no('That temperature is not possible.');
  let until;
  if (a.until !== undefined) until = checkWindow(now, a.until, now).until;
  if (a.op === 'pause' && until === undefined) return no('That needs an end time.');
  const P = { label: q(zone.name, lang), temp: t1(value, lang), until: until ? when(until, tz, lang) : '' };
  const line = C(a.op === 'pause' ? 'pause' : until ? 'setTempUntil' : 'setTemp', P);
  return { ok: true, line, action: { ...a, value, until, zone } };
}

// --- execute ----------------------------------------------------------------------------------------------------------------------
const PRESS = { 429: 'Too many presses, try again later', 502: 'Device did not respond', 403: 'Not allowed any more', 404: 'Not allowed any more' };

// ops: {press, climateTarget, climateResume, climateMode, setVariable, skip, unskip}. Never throws for expected failures.
async function execute(a, ops) {
  const done = (detail = 'Done') => ({ ok: true, detail });
  const fail = (detail) => ({ ok: false, detail });
  try {
    switch (a.type) {
      case 'tile': {
        const r = await ops.press(a.tileId, a.body);
        if (r.status === 200) return done(r.body && r.body.status === 'started' ? 'Started' : 'Done');
        return fail(r.status === 409 ? (r.body && r.body.reason) || 'Not possible right now' : PRESS[r.status] || 'Failed');
      }
      case 'variable': await ops.setVariable(a.varId, a.value); return done();
      case 'skip': await ops.skip({ ruleId: a.ruleId, category: a.category, from: a.from, until: a.until, by: a.by }); return done();
      case 'unskip': return done((await ops.unskip(a.ruleId ? { ruleId: a.ruleId } : { category: a.category })) ? 'Done' : 'Nothing to cancel');
      case 'climate': {
        if (a.op === 'resume') { await ops.climateResume(a.zone.id); return done(); }
        const r = await ops.climateTarget(a.zone, a.value, a.until);
        return r.ok ? done() : fail(r.fail && r.fail.status === 502 ? 'Device did not respond' : 'Not possible right now');
      }
      case 'climateMode': await ops.climateMode(a.mode); return done();
      default: return fail('Failed');
    }
  } catch (err) {
    return fail(err && err.message === 'too many exceptions' ? 'Too many exceptions are active' : 'Failed');
  }
}

module.exports = { INTENT_TYPES, GROUP, CHAT_SCHEMA, IntentError, parseReply, resolveWhen, window, checkWindow, tileOps, tileBody, resolve, authorize, execute, when };
