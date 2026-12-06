'use strict';

// Web Push admin page and API (admin port only). Nothing here is mounted on the user port.
const { randomUUID } = require('crypto');
const i18n = require('../core/i18n');
const { shell, esc, helpButton, fold, field } = require('./adminShell');
const { WebPushError } = require('../core/webpush');
const { EVENTS, templateRule } = require('../core/notify');
const { validateRule } = require('../rules/schema');

const CAPS = { lock: ['lock'], window: ['contact'], setpoint: ['setpoint', 'thermostatSetpoint'], appliance: ['appliance'] };
const TEMPLATE_CAP = { lock: 'lock', window: 'contact', appliance: 'appliance', weather: 'alarm' };

// The page frame is rendered here (German by default); /static/push.mjs fills the tables from GET /api/v1/webpush (createElement and textContent only).
// Secrets never reach the page: the VAPID private key and device endpoints are not in adminView; only the public key is shown.
const page = ({ webPush }, lang) => {
  const T = (k, p) => i18n.t(lang, k, p);
  const hb = (id) => helpButton(id, T('shell.help'));
  const n = webPush.adminView().users.reduce((sum, u) => sum + u.devices, 0);
  const status = { level: n ? 'ok' : 'warn', text: n ? T('push.status.ready', { n }) : T('push.status.none') };
  return shell({
    title: T('push.title'), lede: T('push.lede'), lang, active: '/push', status,
    body: `<p id="msg" role="status" aria-live="polite"></p>
<section class="card" id="people"><h2>${esc(T('push.people.heading'))}</h2>${hb('page.people.push')}
<p class="hint">${esc(T('push.people.intro'))} <a href="/people">${esc(T('push.people.manage'))}</a></p>
<div id="people-root"></div></section>
<section class="card" id="events"><h2>${esc(T('push.events.heading'))}</h2>${hb('push.events')}
<p class="hint">${esc(T('push.events.intro'))}</p>
<div id="events-root"></div></section>
<section class="card" id="settings"><h2>${esc(T('push.settings.heading'))}</h2>${hb('push.https')}
<p class="hint">${esc(T('push.settings.intro'))}</p>
<div class="fgrid">${field(T('push.offline.label'), '<input type="number" id="p-min" min="1" max="1440" step="1">', T('push.offline.hint'))}
${field(T('push.inbox.tempHours.label'), '<input type="number" id="p-temp-h" min="1" max="168" step="1">', T('push.inbox.tempHours.hint'))}</div>
${fold('common.advanced', `<p class="hint">${esc(T('push.advanced.intro'))}</p>
<div class="fgrid">${field(T('push.subject.label'), '<input type="text" id="p-subject" maxlength="200" autocomplete="off">', T('push.subject.hint'))}
<label class="field span-all"><span>${esc(T('push.hosts.label'))}</span><textarea id="p-hosts" rows="4" autocomplete="off"></textarea><span class="hint">${esc(T('push.hosts.hint'))}</span></label>
<div class="field span-all"><span>${esc(T('push.key.label'))}</span><code id="p-key"></code></div></div>`, lang)}
<div class="actions"><button type="button" class="primary" id="p-save">${esc(T('common.save'))}</button></div></section>
<script type="module" src="/static/push.mjs"></script>`,
  });
};

function createPushRoutes({ webPush, notify, ruleStore, registry, variables, groups, calendar }) {
  const testMsg = (lang) => ({ title: i18n.t(lang, 'notify.test.title'), body: i18n.t(lang, 'notify.test.body'), tag: 'test', url: '/', ttlS: 60 });
  const candidates = () => {
    const by = (caps) => registry.list().filter((e) => caps.includes(e.capability)).map((e) => ({ id: e.id, name: e.alias || e.name, room: e.room || '' }));
    return { lock: by(CAPS.lock), window: by(CAPS.window), setpoint: by(CAPS.setpoint), appliance: by(CAPS.appliance), weather: by(['alarm']) };
  };
  const view = () => ({
    ...webPush.adminView(),
    events: EVENTS.map((e) => {
      const g = notify.getPushGroup(`event:${e.key}`);
      return { key: e.key, label: e.label, roles: e.roles, template: e.template || null, members: g ? g.members.length : 0 };
    }),
    candidates: candidates(),
  });

  return async (req, res, { url, rawBody, json }) => {
    const m = req.method;
    const body = () => { try { const b = JSON.parse(rawBody); return b && typeof b === 'object' && !Array.isArray(b) ? b : {}; } catch { return null; } };
    if (url === '/push' && m === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(page({ webPush }, i18n.household()));
      return true;
    }
    if (url === '/api/v1/webpush' && m === 'GET') { json(view()); return true; }
    if (url === '/api/v1/settings/webpush' && m === 'PUT') {
      const b = body();
      if (!b) { json({ error: 'invalid JSON' }, 400); return true; }
      try { webPush.saveSettings(b); } catch (err) {
        if (!(err instanceof WebPushError)) throw err;
        json({ error: err.message }, err.status);
        return true;
      }
      json(view());
      return true;
    }
    if (url === '/api/v1/webpush/test' && m === 'POST') {
      const b = body();
      if (!b || typeof b.userId !== 'string') { json({ error: 'userId is required' }, 400); return true; }
      if (!webPush.adminView().users.some((u) => u.id === b.userId)) { json({ error: 'unknown user' }, 404); return true; }
      if (!webPush.count(b.userId)) { json({ error: 'This user has no device yet.' }, 409); return true; }
      const r = await webPush.sendToUser(b.userId, testMsg(notify.langOfAppUser(b.userId)));
      json({ sent: r.sent, total: r.total });
      return true;
    }
    const t = m === 'POST' && /^\/api\/v1\/webpush\/templates\/([\w.]+)$/.exec(url);
    if (t) {
      const key = t[1];
      const ev = EVENTS.find((e) => e.key === key && e.template);
      const b = body();
      if (!ev) { json({ error: 'no template for this event' }, 404); return true; }
      if (!b) { json({ error: 'invalid JSON' }, 400); return true; }
      const ent = (id, caps) => { const e = typeof id === 'string' ? registry.get(id) : null; return e && caps.includes(e.capability) ? e : null; };
      const main = ent(b.entityId, [TEMPLATE_CAP[ev.template]]);
      const sp = ev.template === 'window' ? ent(b.setpointEntityId, CAPS.setpoint) : null;
      if (!main || (ev.template === 'window' && !sp)) { json({ error: 'pick a matching device' }, 400); return true; }
      notify.eventGroup(key);
      const v = validateRule({ ...templateRule(key, { entityId: main.id, setpointEntityId: sp && sp.id, name: main.alias || main.name }, i18n.household()), id: randomUUID() }, { registry, variables, groups, calendar, notify });
      if (!v.ok) { json({ error: 'template is invalid', errors: v.errors }, 400); return true; }
      const saved = ruleStore.save(v.rule); // always disabled: the admin reviews and enables it on /rules
      json({ id: saved.id, name: saved.name }, 201);
      return true;
    }
    return false;
  };
}

module.exports = { createPushRoutes };
