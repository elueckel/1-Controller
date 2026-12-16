'use strict';

// Admin-port routes for presence (never mounted on the user port). The password is never in a response (hasPassword).

const { shell, esc, helpButton, field, hcuPublishCard } = require('../../web/adminShell');
const i18n = require('../../core/i18n');

function page(lang) {
  const T = (k) => i18n.t(lang, k);
  const hb = () => helpButton('page.people.presence', T('shell.help'));
  const card = (id, key, html) => `<section class="card" id="${id}" data-help="page.people.presence"><h2>${esc(T(key))}</h2>${hb()}${html}</section>`;
  const input = (id, attrs) => `<input id="${id}" ${attrs}>`;
  return shell({
    title: T('presence.title'), lede: T('presence.lede'), lang, active: '/presence',
    body: `<p id="msg" role="status" aria-live="polite"></p>
${card('presence-box', 'presence.box.heading', `<p class="field field-inline span-all"><input type="checkbox" id="pr-enabled"> <label for="pr-enabled">${esc(T('presence.f.enabled'))}</label></p>
<div class="fgrid">
${field(T('presence.f.host'), input('pr-host', 'type="text" maxlength="15" autocomplete="off"'), T('presence.f.hostHint'))}
${field(T('presence.f.port'), input('pr-port', 'type="number" min="1" max="65535"'))}
${field(T('presence.f.user'), input('pr-user', 'type="text" maxlength="64" autocomplete="off"'))}
${field(T('presence.f.pass'), input('pr-pass', 'type="password" maxlength="128" autocomplete="new-password"'), T('presence.f.passHint'))}
${field(T('presence.f.depart'), input('pr-depart', 'type="number" min="5" max="120"'), T('presence.f.departHint'))}
${field(T('presence.f.alert'), input('pr-alert', 'type="number" min="0" max="1440"'), T('presence.f.alertHint'))}
</div>
<div class="actions"><button type="button" id="pr-save" class="primary">${esc(T('common.save'))}</button> <button type="button" id="pr-test">${esc(T('presence.test'))}</button></div>`)}
${card('presence-status', 'presence.status.heading', '<div id="pr-status"></div>')}
${card('presence-groups', 'presence.groups.heading', `<p class="hint">${esc(T('presence.groups.hint'))}</p>
<div id="pr-groups"></div>
<div class="actions"><button type="button" id="pr-group-add">${esc(T('presence.groups.add'))}</button> <button type="button" id="pr-groups-save" class="primary">${esc(T('presence.groups.save'))}</button></div>`)}
${hcuPublishCard({ connector: 'presence', help: 'page.people.presence', lang })}
${card('presence-setup', 'presence.setup.heading', ['user', 'phone', 'people', 'safety'].map((k) => `<p class="hint">${esc(T(`presence.setup.${k}`))}</p>`).join('\n'))}
<script type="module" src="/static/presence.mjs"></script>`,
  });
}

function createPresenceRoutes({ presence }) {
  return async (req, res, ctx) => {
    const { url, rawBody, json } = ctx;
    const m = req.method;
    if (url === '/presence' && m === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(page(i18n.household()));
      return true;
    }
    if (url === '/api/v1/presence/settings' && m === 'GET') { json(presence.settings()); return true; }
    if (url === '/api/v1/presence/settings' && m === 'PUT') {
      let b; try { b = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON' }, 400); return true; }
      try { json(await presence.saveSettings(b)); } catch (err) { json({ error: err.message }, 400); }
      return true;
    }
    if (url === '/api/v1/presence/groups' && m === 'PUT') {
      let b; try { b = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON' }, 400); return true; }
      try { json(presence.saveGroups(b)); } catch (err) { json({ error: err.message }, 400); }
      return true;
    }
    if (url === '/api/v1/presence/test' && m === 'POST') { json(await presence.test()); return true; }
    if (url === '/api/v1/presence/status' && m === 'GET') { json({ ...presence.status(), hosts: presence.hosts() }); return true; }
    return false;
  };
}

module.exports = { createPresenceRoutes };
