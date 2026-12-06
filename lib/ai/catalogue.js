'use strict';

// What an external assistant may know about the house: names and aliases, never ids, values, history or locks.
const crypto = require('crypto');
const { getSetting, setSetting } = require('../core/db');

const MAX_ENTITIES = 600;
const MAX_BYTES = 60 * 1024;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

// whitespace-like controls become a space first so words never fuse; bidi controls vanish
const sanitize = (s, max) => String(s == null ? '' : s)
  .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
  .replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
  .replace(/\s+/g, ' ').trim().slice(0, max);

// not a secret: it only keeps aliases from being guessable across houses
function aliasSalt(db) {
  let salt = getSetting(db, 'ai.aliasSalt', null);
  if (!salt) { salt = crypto.randomBytes(16).toString('hex'); setSetting(db, 'ai.aliasSalt', salt); }
  return salt;
}

const LETTER = { entity: 'e', group: 'g', variable: 'v', rule: 'r', user: 'u', pushgroup: 'p', profile: 't', event: 'c' };

function buildCatalogue({ registry, groups, variables, ruleStore, notify, calendar, salt }) {
  const aliases = new Map();
  const al = (kind, id) => {
    // 32-bit alias; on a collision with another target the later one is widened (deterministic, so stable per build)
    const h = sha(salt + kind + id);
    let a;
    for (let n = 8; n <= h.length; n += 2) {
      a = LETTER[kind] + h.slice(0, n);
      const hit = aliases.get(a);
      if (!hit || (hit.kind === kind && hit.id === id)) break;
    }
    aliases.set(a, { kind, id });
    return a;
  };
  const name = (s) => sanitize(s, 60);
  const catalogue = {
    v: 1, truncated: false,
    entities: registry.list().filter((e) => e.present !== false && e.capability !== 'lock').map((e) => {
      const o = { a: al('entity', e.id), name: name(e.alias || e.name), room: name(e.room), cap: e.capability, unit: name(e.unit) };
      const at = (registry.getState(e.id) || {}).attrs || {};
      if (e.capability === 'setpoint') {
        if (at.minTemperature != null) o.min = Number(at.minTemperature);
        if (at.maxTemperature != null) o.max = Number(at.maxTemperature);
      }
      return o;
    }),
    groups: groups.list().filter((g) => g.kind !== 'lock').map((g) => ({ a: al('group', g.id), name: name(g.name), kind: g.kind })),
    variables: variables.list().map((v) => ({ a: al('variable', v.id), name: name(v.name), type: v.type })),
    rules: ruleStore.list().map((r) => ({ a: al('rule', r.id), name: name(r.name), scene: (r.triggers || []).some((t) => t.type === 'manual') })),
    push: [
      ...notify.listPushUsers().map((u) => ({ a: al('user', u.id), name: name(u.name), type: 'user' })),
      ...notify.listPushGroups().map((g) => ({ a: al('pushgroup', g.id), name: name(g.name), type: 'group' })),
    ],
    timeProfiles: calendar.listTimeProfiles().map((p) => ({ a: al('profile', p.id), name: name(p.name) })),
    calendarEvents: calendar.listCalendarEvents().map((e) => ({ a: al('event', e.id), name: name(e.name) })),
  };
  // over the caps: drop from the end and say so. Dropped items stay in `aliases` (harmless: only resolves what a human pasted).
  if (catalogue.entities.length > MAX_ENTITIES) { catalogue.entities.length = MAX_ENTITIES; catalogue.truncated = true; }
  let json = JSON.stringify(catalogue);
  while (Buffer.byteLength(json) > MAX_BYTES) {
    const longest = Object.values(catalogue).filter(Array.isArray).sort((a, b) => b.length - a.length)[0];
    longest.pop();
    catalogue.truncated = true;
    json = JSON.stringify(catalogue);
  }
  return { catalogue, aliases, bytes: Buffer.byteLength(json), hash: sha(json) };
}

// key -> accepted alias kinds
const KEYS = { entityId: ['entity', 'group', 'variable'], varId: ['variable'], eventId: ['event'], profileId: ['profile'], recipientId: ['user', 'pushgroup'], ruleId: ['rule'] };

// Returns a copy. Wrong-kind or unknown aliases stay as they are, so the validator reports them; real ids pass through.
function resolveAliases(obj, aliases) {
  if (Array.isArray(obj)) return obj.map((x) => resolveAliases(x, aliases));
  if (!obj || typeof obj !== 'object') return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const hit = KEYS[k] && typeof v === 'string' ? aliases.get(v) : null;
    if (hit && KEYS[k].includes(hit.kind)) out[k] = hit.kind === 'variable' && k === 'entityId' ? `var:${hit.id}` : hit.id;
    else out[k] = resolveAliases(v, aliases);
  }
  return out;
}

// Text for the read-only features (testing, explain, review): nothing that identifies a person, a credential or an id may stay in it.
// -> (string) => string. ponytail: the regexes are rebuilt per request, fine at ~600 entities; cache by registry version if it is not.
function buildRedactor({ db, registry, groups, variables, ruleStore, notify, aliases = new Map() }) {
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const alt = (list) => (list.length ? list.sort((a, b) => b.length - a.length).map(esc).join('|') : null);
  const back = new Map(); // id -> alias
  for (const [a, { kind, id }] of aliases) back.set(kind === 'variable' ? `var:${id}` : id, a);
  const ids = [...registry.list().map((e) => e.id), ...groups.list().map((g) => g.id), ...variables.list().flatMap((v) => [v.id, `var:${v.id}`]), ...ruleStore.list().map((r) => r.id),
    ...notify.listPushUsers().map((u) => u.id), ...notify.listPushGroups().map((g) => g.id), ...db.prepare('SELECT id FROM users').all().map((u) => u.id)]
    .filter((x) => typeof x === 'string' && x.length >= 3);
  const idAlt = alt([...new Set(ids)]);
  const pinAlt = alt(Object.values(getSetting(db, 'hm.lockPins', {})).filter((v) => typeof v === 'string' && v.length >= 4));
  const nameAlt = alt([...new Set([...db.prepare('SELECT name FROM users').all(), ...notify.listPushUsers()].map((u) => String(u.name || '').trim()).filter((n) => n.length >= 2).map((n) => n.toLowerCase()))]);
  const re = (a, f, pre = '', post = '') => (a ? new RegExp(`${pre}(?:${a})${post}`, f) : null);
  const pins = re(pinAlt, 'g');
  const idRe = re(idAlt, 'g');
  const names = re(nameAlt, 'giu', '(?<![\\p{L}\\p{N}])', '(?![\\p{L}\\p{N}])');
  return (text) => {
    let t = String(text);
    if (pins) t = t.replace(pins, '••••');
    if (idRe) t = t.replace(idRe, (m) => back.get(m) || '[id]');
    if (names) t = t.replace(names, 'someone');
    return t.replace(/[^\s@<>"']+@[^\s@<>"']+\.[A-Za-z]{2,}/g, '[address]').replace(/[A-Za-z0-9_\-+/=]{32,}/g, '[redacted]');
  };
}

// The reverse of resolveAliases, for showing a stored rule to the model: ids -> catalogue aliases; ids the catalogue does not know
// (locks, deleted items) -> x1, x2... (deterministic: first use in document order). restore(obj) swaps the placeholders back.
// Strips what is not part of a draft, and e-mail addresses.
const SHOWN_STRIP = ['id', 'enabled', 'managedBy', 'position', 'lastFired', 'schemaVersion', 'importNotes', 'quick'];
function toAliases(rule, aliases) {
  const fwd = new Map();
  for (const [a, { kind, id }] of aliases) fwd.set(kind === 'variable' ? `var:${id}` : id, a);
  const back = new Map();
  const place = new Map();
  const swap = (v) => {
    if (fwd.has(v)) return fwd.get(v);
    if (!place.has(v)) { const x = `x${place.size + 1}`; place.set(v, x); back.set(x, v); }
    return place.get(v);
  };
  const walk = (o) => {
    if (Array.isArray(o)) return o.map(walk);
    if (!o || typeof o !== 'object') return o;
    const out = {};
    for (const [k, v] of Object.entries(o)) {
      if (KEYS[k] && typeof v === 'string') out[k] = k === 'varId' && fwd.has(`var:${v}`) ? fwd.get(`var:${v}`) : swap(v);
      else if (k === 'to' && typeof v === 'string' && v.includes('@')) out[k] = '[address]';
      else out[k] = walk(v);
    }
    return out;
  };
  const json = walk(Object.fromEntries(Object.entries(rule).filter(([k]) => !SHOWN_STRIP.includes(k))));
  const restore = (o) => {
    if (Array.isArray(o)) return o.map(restore);
    if (!o || typeof o !== 'object') return o;
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, KEYS[k] && typeof v === 'string' && back.has(v) ? back.get(v) : restore(v)]));
  };
  return { json, back, restore };
}

module.exports = { sanitize, aliasSalt, buildCatalogue, resolveAliases, sha, buildRedactor, toAliases };
