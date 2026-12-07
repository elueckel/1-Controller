'use strict';
// "What uses this thing?" for groups, variables, time profiles, calendar events and push users/groups.
// One generic deep walk per stored object; read only (never mutates what the stores return).
// ponytail: O(rules x refs) scan on every call, fine at this size; index by id if it ever matters.
const { pauseId } = require('../climate/climate');

const KINDS = ['group', 'variable', 'timeProfile', 'calendarEvent', 'pushUser', 'pushGroup', 'entity'];

// Does this plain object reference (kind, id)? Field names are the real ones from rules/schema.js,
// panels/store.js, climate/zones.js.
// 'entity': a registry entity id (e.g. a Kennwert) named by entityId / *EntityId fields or *EntityIds arrays
const isEntityRef = (id, k, v) => (/(^|[a-z])[eE]ntityId$/.test(k) && v === id) || (/EntityIds$|^entityIds$/.test(k) && Array.isArray(v) && v.includes(id));
function hits(kind, id, o) {
  if (kind === 'entity') return Object.entries(o).some(([k, v]) => isEntityRef(id, k, v));
  switch (kind) {
    case 'group': return o.entityId === id;
    case 'variable': return o.varId === id || o.entityId === `var:${id}` || o.presenceEntityId === `var:${id}`;
    case 'timeProfile': return o.profileId === id;
    case 'calendarEvent': return o.eventId === id;
    case 'pushUser': return o.recipientType === 'user' && o.recipientId === id;
    case 'pushGroup': return o.recipientType === 'group' && o.recipientId === id;
    default: return false;
  }
}

function walk(kind, id, v) {
  if (!v || typeof v !== 'object') return false;
  if (Array.isArray(v)) return v.some((x) => walk(kind, id, x));
  return hits(kind, id, v) || Object.values(v).some((x) => walk(kind, id, x));
}

function createUsage({ ruleStore, panels, climate, notify, lighting = null, manager = null }) {
  function usedBy(kind, id) {
    if (!KINDS.includes(kind) || typeof id !== 'string' || !id) return [];
    const out = [];
    for (const r of ruleStore.cachedList()) {
      if (!walk(kind, id, r)) continue;
      const scene = (r.triggers || []).some((t) => t && t.type === 'manual');
      out.push({ type: scene ? 'scene' : 'rule', id: r.id, name: r.name, href: `/rules#rule=${r.id}` });
    }
    for (const p of panels.list()) {
      if (walk(kind, id, p.draft) || walk(kind, id, p.published)) out.push({ type: 'panel', id: p.id, name: p.name, href: '/panels' });
    }
    for (const z of climate.zoneStore.list()) {
      if (walk(kind, id, z) || (kind === 'variable' && pauseId(z.id) === id)) out.push({ type: 'zone', id: z.id, name: z.name, href: '/climate' });
    }
    // outdoor-lighting areas name lamps by entity or group id (lamps[].entityId)
    if (lighting) for (const a of lighting.areas()) if (walk(kind, id, a)) out.push({ type: 'lighting', id: a.id, name: a.name, href: '/lighting' });
    // energy manager consumers name a switch (consumers[].switchEntityId)
    if (manager && walk(kind, id, manager.settings().consumers)) out.push({ type: 'manager', id: 'manager', name: 'Manager', href: '/dashboards/manager' });
    // A push group uses its member users, not other kinds.
    if (kind === 'pushUser') {
      for (const g of notify.listPushGroups()) {
        if ((g.members || []).includes(id)) out.push({ type: 'pushGroup', id: g.id, name: g.name, href: '/channels#groups' });
      }
    }
    return out;
  }

  // Every id that is used -> number of users. Candidates come from the same walk would be
  // costly to derive, so counts() collects ids by scanning the stores for the kind's fields.
  function counts(kind) {
    const ids = new Set();
    const collect = (v) => {
      if (!v || typeof v !== 'object') return;
      if (Array.isArray(v)) { v.forEach(collect); return; }
      for (const c of candidates(kind, v)) ids.add(c);
      Object.values(v).forEach(collect);
    };
    ruleStore.cachedList().forEach(collect);
    for (const p of panels.list()) { collect(p.draft); collect(p.published); }
    const zones = climate.zoneStore.list();
    zones.forEach(collect);
    if (lighting) lighting.areas().forEach(collect);
    if (manager) collect(manager.settings().consumers);
    if (kind === 'variable') zones.forEach((z) => ids.add(pauseId(z.id)));
    if (kind === 'pushUser') for (const g of notify.listPushGroups()) (g.members || []).forEach((m) => ids.add(m));
    const res = {};
    for (const id of ids) { const n = usedBy(kind, id).length; if (n) res[id] = n; }
    return res;
  }

  return { usedBy, counts };
}

// Ids an object could be referencing for this kind (inverse of hits()).
function candidates(kind, o) {
  const out = [];
  const s = (x) => typeof x === 'string' && x;
  const v = (x) => (s(x) && x.startsWith('var:') ? x.slice(4) : null);
  if (kind === 'group' && s(o.entityId)) out.push(o.entityId);
  if (kind === 'entity') for (const [k, x] of Object.entries(o)) { if (/(^|[a-z])[eE]ntityId$/.test(k) && s(x)) out.push(x); else if (/EntityIds$|^entityIds$/.test(k) && Array.isArray(x)) x.forEach((y) => s(y) && out.push(y)); }
  if (kind === 'variable') [s(o.varId), v(o.entityId), v(o.presenceEntityId)].forEach((x) => x && out.push(x));
  if (kind === 'timeProfile' && s(o.profileId)) out.push(o.profileId);
  if (kind === 'calendarEvent' && s(o.eventId)) out.push(o.eventId);
  if (kind === 'pushUser' && o.recipientType === 'user' && s(o.recipientId)) out.push(o.recipientId);
  if (kind === 'pushGroup' && o.recipientType === 'group' && s(o.recipientId)) out.push(o.recipientId);
  return out;
}

module.exports = { createUsage, KINDS };
