'use strict';

// "Ideen zum Starten": four ready-made rules the owner can create with one click. Admin port only.
// Every idea is saved DISABLED and without managedBy, so the owner reviews and enables it on /rules
// (there is deliberately no enable, PUT or DELETE route here). Id `starter-<key>` and the category mark them.
const i18n = require('../core/i18n');
const { shell, esc, helpButton } = require('./adminShell');
const { templateRule } = require('../core/notify');
const { validateRule, MAX } = require('../rules/schema');
const { touchesLock } = require('../panels/model');

// capability allowlist per role: a lock can never be offered or accepted
const ROLE_CAPS = { battery: ['battery'], contact: ['contact'], setpoint: ['setpoint'], appliance: ['appliance'], shutter: ['shutter'] };
// roles: needs of the idea; event: push event whose group the rule sends to (null = no push)
const IDEAS = {
  battery: { roles: ['battery'], event: 'battery.low' },
  window: { roles: ['contact', 'setpoint'], event: 'window.openHeating' },
  appliance: { roles: ['appliance'], event: 'appliance.finished' },
  sunset: { roles: ['shutter'], event: null },
};
const ruleId = (key) => `starter-${key}`;
const label = (e) => e.alias || e.name;

// picks: { entityId, setpointEntityId, entityIds } already resolved to registry entities: { main, setpoint, list }.
function buildIdea(key, picks, lang = i18n.household()) {
  const T = (k, p) => i18n.t(lang, k, p);
  const base = { id: ruleId(key), enabled: false, category: T('ideas.category'), note: T(`ideas.${key}.note`) };
  if (key === 'window' || key === 'appliance') {
    const ev = key === 'window' ? 'window.openHeating' : 'appliance.finished';
    return { ...templateRule(ev, { entityId: picks.main.id, setpointEntityId: picks.setpoint && picks.setpoint.id, name: label(picks.main) }, lang), ...base };
  }
  if (key === 'battery') {
    const list = picks.list.slice(0, MAX.conditions); // ponytail: more than 40 battery devices are cut; the owner can add the rest on /rules
    return { ...base, name: T('ideas.battery.title'),
      triggers: [{ type: 'time', mode: 'daily', at: '10:00', days: [6] }],
      // OR over all batteries: a lowBat entity is boolean true when low
      branches: [{ conditions: list.map((e) => ({ kind: 'device', entityId: e.id, op: '=', value: 'true', combine: 'OR' })),
        actions: [{ type: 'push', recipientType: 'group', recipientId: 'event:battery.low', label: T('event.battery.low'), title: T('event.battery.low'), body: T('ideas.battery.msg') }] }] };
  }
  if (key === 'sunset') {
    // shutter level 100 = closed (value 1 in the registry)
    return { ...base, name: T('ideas.sunset.title'), respectOverride: true,
      triggers: [{ type: 'astro', event: 'sunset', offsetMin: 0 }],
      branches: [{ conditions: [], actions: picks.list.slice(0, MAX.actions).map((e) => ({ type: 'shutter', entityId: e.id, level: 100, label: label(e) })) }] };
  }
  throw new Error('unknown idea');
}

const createdCount = (ruleStore) => ruleStore.list().filter((r) => r.id.startsWith('starter-')).length;

function createIdeasRoutes({ ruleStore, registry, variables, groups, calendar, notify }) {
  const byCap = (role) => registry.list().filter((e) => ROLE_CAPS[role].includes(e.capability));
  const status = (key) => { const r = ruleStore.get(ruleId(key)); return r ? (r.enabled ? 'on' : 'off') : 'none'; };
  const view = () => Object.entries(IDEAS).map(([key, def]) => {
    const candidates = {};
    for (const role of def.roles) candidates[role] = byCap(role).map((e) => ({ id: e.id, name: label(e), room: e.room || '' }));
    return { key, status: status(key), needs: def.roles.map((what) => ({ what, ok: candidates[what].length > 0, href: '/devices' })), candidates };
  });

  const page = (lang) => {
    const T = (k, p) => i18n.t(lang, k, p);
    const hb = (id) => helpButton(id, T('shell.help'));
    const cards = Object.keys(IDEAS).map((key) => `<section class="card" data-idea="${key}"><h2>${esc(T(`ideas.${key}.title`))}</h2>${hb('ideas.how')}
<p><strong>${esc(T('ideas.h.what'))}</strong> ${esc(T(`ideas.${key}.what`))}</p>
<p><strong>${esc(T('ideas.h.needs'))}</strong> ${esc(T(`ideas.${key}.needs`))}</p>
<p class="hint" data-status>${esc(T(`ideas.status.${status(key)}`))}</p>
<div class="fgrid" data-pickers></div>
<div class="actions" data-actions></div></section>`).join('\n');
    return shell({ title: T('ideas.title'), lede: T('ideas.lede'), lang, active: '/starter-ideas',
      body: `${cards}\n<p id="msg" role="status" aria-live="polite"></p>\n<script type="module" src="/static/ideas.mjs"></script>` });
  };

  return async (req, res, { url, rawBody, json }) => {
    const path = url.split('?')[0];
    if (req.method === 'GET' && path === '/starter-ideas') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(page(i18n.household()));
      return true;
    }
    if (req.method === 'GET' && path === '/api/v1/starter-ideas') { json(view()); return true; }
    const m = req.method === 'POST' && /^\/api\/v1\/starter-ideas\/(\w+)$/.exec(path);
    if (!m) return false;
    const key = m[1];
    const def = Object.hasOwn(IDEAS, key) ? IDEAS[key] : null;
    if (!def) { json({ error: 'unknown idea' }, 404); return true; }
    let b;
    try { b = rawBody ? JSON.parse(rawBody) : {}; } catch { b = null; }
    if (!b || typeof b !== 'object' || Array.isArray(b)) { json({ error: 'invalid JSON' }, 400); return true; }
    const one = (id, role) => { const e = typeof id === 'string' ? registry.get(id) : null; return e && ROLE_CAPS[role].includes(e.capability) ? e : null; };
    const picks = {};
    if (key === 'window' || key === 'appliance') {
      picks.main = one(b.entityId, def.roles[0]);
      picks.setpoint = key === 'window' ? one(b.setpointEntityId, 'setpoint') : null;
      if (!picks.main || (key === 'window' && !picks.setpoint)) { json({ error: 'pick a matching device' }, 400); return true; }
    } else {
      const role = def.roles[0];
      if (b.entityIds !== undefined && !(Array.isArray(b.entityIds) && b.entityIds.length <= 200)) { json({ error: 'entityIds must be a list' }, 400); return true; }
      picks.list = b.entityIds === undefined ? byCap(role) : b.entityIds.map((id) => one(id, role));
      if (!picks.list.length || picks.list.includes(null)) { json({ error: 'pick matching devices' }, 400); return true; }
    }
    if (ruleStore.get(ruleId(key))) { json({ error: 'this idea already exists' }, 409); return true; }
    if (def.event) notify.eventGroup(def.event);
    const v = validateRule(buildIdea(key, picks, i18n.household()), { registry, variables, groups, calendar, notify });
    if (!v.ok) { json({ error: 'idea is invalid', errors: v.errors }, 400); return true; }
    if (touchesLock(v.rule)) { json({ error: 'not allowed' }, 400); return true; }
    const saved = ruleStore.save({ ...v.rule, enabled: false }); // always disabled: the owner enables it on /rules
    json({ id: saved.id, name: saved.name }, 201);
    return true;
  };
}

module.exports = { createIdeasRoutes, IDEAS, buildIdea, createdCount };
