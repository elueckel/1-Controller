'use strict';

const { crud } = require('./coreApi');
const { esc } = require('./admin');
const { panelsPage } = require('./panelsPage');
const { ACTIONS_BY_CAP } = require('../panels/store');
const { unlocks, unlocksAny, touchesWallbox, reach, unlockedIds, powerOf } = require('../panels/model');
const { Passkeys } = require('../core/passkeys');
const { starterPanels } = require('../panels/starter');
const { getSetting, setSetting } = require('../core/db');
const crypto = require('crypto');
const { passwordProblem } = require('../core/users');

// no 0/O/1/l/I look-alikes; 20 characters of 54 are far above the policy minimum
const PW_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
function generatePassword(name) {
  for (;;) {
    const pw = Array.from({ length: 20 }, () => PW_ALPHABET[crypto.randomInt(PW_ALPHABET.length)]).join('');
    if (!passwordProblem(pw, name)) return pw;
  }
}

const USER_PORT = () => Number(process.env.USER_PORT) || 8821;

// Admin-port routes for users and panels.
// passkeyReady(): the app is reachable by a host name over HTTPS (Face ID can work); passkeys: shared with the user port
function createPanelsRoutes({ users, panels, registry, ruleStore, variables, userHttps = false, passkeyReady = () => false, passkeys = new Passkeys({ db: users.db }), extGuard = null, onPresenceChange = () => {} }) {
  const panelCounts = () => { const all = panels.list(); return { published: all.filter((p) => p.published).length, draft: all.filter((p) => !p.published).length }; };
  // Preview rows: the rooms that would get a page, plus the rooms that already have a page of that name.
  const starterPlan = () => starterPanels(registry, { existingNames: panels.list().map((p) => p.name) });
  const starterPreview = () => starterPanels(registry).map((p) => ({ name: p.name, counts: p.counts, exists: panels.list().some((x) => x.name.trim().toLowerCase() === p.name.toLowerCase()) }));
  const routes = [
    crud('/api/v1/users', users, (b) => ({ name: b.name, role: b.role, pin: b.pin })),
    crud('/api/v1/panels', panels, (b) => ({ name: b.name, rooms: b.rooms, values: b.values, tiles: b.tiles })),
  ];
  // New pages go live at once (owner decision 2026-11-27); strict validation (refs, locks, visibility) still decides.
  // If it refuses, the page stays a draft. Same panels.publish as the publish route (it fires _changed, so the user port sees it).
  const tryPublish = (id) => { try { return panels.publish(id).ok; } catch { return false; } };
  return async (req, res, ctx) => {
    const { url, rawBody, json } = ctx;
    const m = req.method;
    // create only (not PUT): publish after save; the response says when it stayed a draft
    if (url === '/api/v1/panels' && m === 'POST') {
      return routes[1](req, res, { ...ctx, json: (b, status) => json(status === 201 && b && b.id && !tryPublish(b.id) ? { ...b, publishError: 'invalid' } : status === 201 && b && b.id ? panels.get(b.id) : b, status) });
    }
    // before the crud loop: crud would read "starter" as a panel id. Pages are published right after saving when valid; the body is ignored.
    if (url === '/api/v1/panels/starter' && m === 'GET') { json(starterPreview()); return true; }
    // owner choice: "do not show again" on the starter card (setting row panelsUi.hideStarter)
    if (url === '/api/v1/panels/starter/hidden' && m === 'PUT') {
      let b; try { b = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON' }, 400); return true; }
      if (!b || typeof b.hidden !== 'boolean') { json({ error: 'hidden must be a boolean' }, 400); return true; }
      setSetting(users.db, 'panelsUi', { ...getSetting(users.db, 'panelsUi', {}), hideStarter: b.hidden });
      json({ hidden: b.hidden }); return true;
    }
    // One click for every page that is not visible (draft or dirty). Each page goes through the same strict panels.publish; a refused page stays as it was.
    if (url === '/api/v1/panels/publish-all') {
      if (m !== 'POST') return false;
      const out = { published: [], failed: [], unchanged: 0 };
      for (const p of panels.list()) {
        if (p.published && !p.dirty) { out.unchanged++; continue; }
        let r;
        try { r = panels.publish(p.id); } catch { r = { ok: false, errors: [{ message: 'invalid panel' }] }; }
        if (r.ok) out.published.push({ id: p.id, name: p.name });
        else { const e = (r.errors || [])[0] || {}; out.failed.push({ id: p.id, name: p.name, error: e.message || 'invalid panel', code: e.code, params: e.params, path: e.path }); }
      }
      json(out); return true;
    }
    if (url === '/api/v1/panels/starter' && m === 'POST') {
      const created = starterPlan().map((p) => { const r = panels.save({ name: p.name, rooms: p.rooms, values: p.values, tiles: p.tiles }); return { id: r.id, name: r.name, published: tryPublish(r.id) }; });
      json({ created, skipped: starterPreview().filter((p) => p.exists && !created.some((c) => c.name === p.name)).map((p) => p.name) });
      return true;
    }
    if ((url === '/panels' || url === '/people') && m === 'GET') {
      const entities = registry.list().filter((e) => e.present && e.connector !== 'presence').map((e) => ({ id: e.id, name: e.alias || e.name, room: e.room, capability: e.capability, dev: `${e.connector}|${e.deviceId}`, hasPower: Boolean(powerOf(e, registry)), hasTilt: e.capability === 'shutter' && ((registry.getState(e.id) || {}).attrs || {}).tilt !== undefined, hasHumidity: e.capability === 'setpoint' && ((registry.getState(e.id) || {}).attrs || {}).humidity !== undefined }));
      const list = ruleStore.cachedList();
      // `unlocks` only greys out "everyone" (also for wallbox scenes); unlockIds drives the Face ID note. Both follow variables (`unlocks`: for Face ID locks only, like the validator).
      const rules = ruleStore.list().filter((r) => r.branches.some((b) => b.actions.length))
        .map((r) => ({ id: r.id, name: r.name, manual: (r.triggers || []).some((t) => t.type === 'manual'), unlocks: unlocks(r) || unlocksAny(r, passkeys.flagged(), list) || touchesWallbox(r, list, registry, panels.groups), unlockIds: [...new Set(reach(r, list).flatMap(unlockedIds))] }))
        .sort((a, b) => Number(b.manual) - Number(a.manual) || a.name.localeCompare(b.name));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(panelsPage({ entities, rules, variables: variables.list().map((v) => ({ id: v.id, name: v.name })), automations: ruleStore.list().map((r) => ({ id: r.id, name: r.name })), actions: ACTIONS_BY_CAP, userPort: USER_PORT(), userHttps, passkeyLocks: [...passkeys.flagged()], passkeyReady: Boolean(passkeyReady()), counts: panelCounts(), starter: getSetting(users.db, 'panelsUi', {}).hideStarter ? [] : starterPreview().filter((p) => !p.exists), view: url === '/people' ? 'people' : 'pages' }, esc));
      return true;
    }
    // Admin port only. Takes effect at once (not publish-gated): the flag sits on the lock, so every tile and scene that opens it follows.
    if (url === '/api/v1/locks/passkey' && m === 'PUT') {
      let b;
      try { b = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON' }, 400); return true; }
      if (!b || typeof b.entityId !== 'string' || typeof b.on !== 'boolean') { json({ error: 'entityId and on (true or false) are required' }, 400); return true; }
      const e = registry.get(b.entityId);
      if (!e) { json({ error: 'not found' }, 404); return true; }
      if (e.capability !== 'lock') { json({ error: 'only locks can need Face ID' }, 400); return true; }
      passkeys.setFlag(e.id, b.on);
      json({ entityId: e.id, on: b.on });
      return true;
    }
    const mm = /^\/api\/v1\/(panels|users)\/([^/]+)\/(publish|unpublish|revoke|revoke-passkeys)$/.exec(url);
    if (mm && m === 'POST') {
      const id = decodeURIComponent(mm[2]);
      if (mm[1] === 'panels' && (mm[3] === 'publish' || mm[3] === 'unpublish')) {
        if (!panels.get(id)) { json({ error: 'not found' }, 404); return true; }
        if (mm[3] === 'unpublish') panels.unpublish(id);
        else {
          const r = panels.publish(id);
          if (!r.ok) { json({ error: 'invalid panel', errors: r.errors }, 400); return true; }
        }
        json(panels.get(id));
        return true;
      }
      if (mm[1] === 'users' && mm[3] === 'revoke') {
        if (!users.get(id)) { json({ error: 'not found' }, 404); return true; }
        passkeys.dropCode(id);
        json({ revoked: users.revokeUser(id) });
        return true;
      }
      if (mm[1] === 'users' && mm[3] === 'revoke-passkeys') {
        if (!users.get(id)) { json({ error: 'not found' }, 404); return true; }
        passkeys.dropCode(id);
        const n = passkeys.revokeUser(id);
        users.dropPasskeySessions(id); // the Face ID sessions on the external port end with the credentials
        json({ revoked: n });
        return true;
      }
    }
    // Face ID set-up code for the external port (memory only, 10 minutes). Returned once, by POST only; never listed, never logged.
    const fc = /^\/api\/v1\/users\/([^/]+)\/(face-code|passkeys)$/.exec(url);
    if (fc) {
      const id = decodeURIComponent(fc[1]);
      const u = users.get(id);
      if (!u) { json({ error: 'not found' }, 404); return true; }
      if (fc[2] === 'passkeys' && m === 'GET') { json({ items: passkeys.audit(id), code: passkeys.codeState(id) }); return true; }
      if (fc[2] === 'face-code' && m === 'POST') {
        if (u.role === 'guest') { json({ error: 'guests cannot use Face ID' }, 400); return true; }
        const c = passkeys.issueCode(id);
        if (extGuard) extGuard.log('enrol_code_issued', '-', null, id);
        json(c, 201);
        return true;
      }
      if (fc[2] === 'face-code' && m === 'DELETE') { passkeys.dropCode(id); json({ ok: true }); return true; }
    }
    // MAC addresses of one person's devices for presence detection (admin port only)
    const pm = /^\/api\/v1\/users\/([^/]+)\/presence$/.exec(url);
    if (pm && (m === 'GET' || m === 'PUT')) {
      const id = decodeURIComponent(pm[1]);
      if (!users.get(id)) { json({ error: 'not found' }, 404); return true; }
      const shape = () => { const d = users.presenceDepartMin(id); const n = users.presenceNames(id); return { macs: users.presenceMacs(id), ...(n.length ? { names: n } : {}), ...(d === null ? {} : { departMin: d }) }; };
      if (m === 'GET') { json(shape()); return true; }
      let b; try { b = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON' }, 400); return true; }
      try {
        const has = (k) => Boolean(b && typeof b === 'object' && k in b);
        if (['macs', 'names', 'departMin'].filter(has).length > 1) { json({ error: 'send one of macs, names or departMin' }, 400); return true; }
        if (has('departMin')) users.setPresenceDepartMin(id, b.departMin);
        else if (has('names')) users.setPresenceNames(id, b.names);
        else users.setPresenceMacs(id, b && b.macs);
        onPresenceChange(); // entities follow at once, not at the next poll
        json(shape());
      } catch (err) { json({ error: err.message }, 400); }
      return true;
    }
    // External-port password and remembered devices (backend only; the page comes later). Never logs or returns the hash; a generated password is returned once.
    const pw = /^\/api\/v1\/users\/([^/]+)\/(password|devices|external)(?:\/([^/]+))?$/.exec(url);
    if (pw) {
      const id = decodeURIComponent(pw[1]);
      if (!users.get(id)) { json({ error: 'not found' }, 404); return true; }
      const adminLog = (reason, n) => { if (extGuard && n) extGuard.log('device_revoked', '-', reason, id); };
      if (pw[2] === 'password' && !pw[3] && m === 'POST') {
        let b; try { b = JSON.parse(rawBody); } catch { b = null; }
        if (!b || typeof b !== 'object' || Array.isArray(b) || (b.generate !== true && typeof b.password !== 'string')) { json({ error: 'generate (true) or password is required' }, 400); return true; }
        const had = users.devicesOf(id).length;
        const name = users.get(id).name;
        const password = b.generate === true ? generatePassword(name) : b.password;
        try { users.setPassword(id, password); } catch (err) { json({ error: err.message }, 400); return true; }
        passkeys.dropCode(id);
        adminLog('password_changed', had);
        json(b.generate === true ? { password } : { ok: true });
        return true;
      }
      if (pw[2] === 'password' && !pw[3] && m === 'DELETE') {
        const had = users.devicesOf(id).length;
        users.clearPassword(id);
        passkeys.dropCode(id);
        adminLog('password_changed', had);
        json({ ok: true });
        return true;
      }
      // Face ID sign-in from outside, per person, off by default. Strict boolean; off ends the Face ID sessions (password devices stay).
      if (pw[2] === 'external' && !pw[3] && m === 'PUT') {
        let b; try { b = JSON.parse(rawBody); } catch { b = null; }
        if (!b || typeof b !== 'object' || typeof b.passkey !== 'boolean') { json({ error: 'passkey (true or false) is required' }, 400); return true; }
        try { users.setExtPasskey(id, b.passkey); } catch (err) { json({ error: err.message }, 400); return true; }
        if (!b.passkey) passkeys.dropCode(id);
        if (!b.passkey && extGuard) extGuard.log('device_revoked', '-', 'admin', id);
        json({ passkey: b.passkey });
        return true;
      }
      if (pw[2] === 'devices' && !pw[3] && m === 'GET') { json(users.devicesOf(id)); return true; }
      if (pw[2] === 'devices' && m === 'DELETE') {
        passkeys.dropCode(id);
        const n = users.deleteDevices(id, pw[3] ? decodeURIComponent(pw[3]) : undefined);
        if (pw[3] && !n) { json({ error: 'not found' }, 404); return true; }
        adminLog('admin', n);
        json({ removed: n });
        return true;
      }
    }
    // Draft-only move of one tile between pages; the tile keeps its id. 409 while it is still published on the source page.
    if (url === '/api/v1/panels-move' && m === 'POST') {
      let b;
      try { b = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON' }, 400); return true; }
      if (!b || typeof b.tileId !== 'string' || typeof b.toPanelId !== 'string' || !['tiles', 'values'].includes(b.list) || (b.index !== undefined && !Number.isInteger(b.index))) { json({ error: 'tileId, toPanelId, list (tiles or values) and an integer index are required' }, 400); return true; }
      try { json(panels.moveTile(b.tileId, b.toPanelId, b.list, b.index)); } catch (err) {
        if (!err.code) throw err;
        json({ error: err.message, code: err.code }, { notFound: 404, tileLiveElsewhere: 409 }[err.code] || 400);
      }
      return true;
    }
    if (url === '/api/v1/panels-order' && m === 'PUT') {
      let b;
      try { b = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON' }, 400); return true; }
      if (!b || !Array.isArray(b.ids) || !b.ids.every((i) => typeof i === 'string')) { json({ error: 'ids must be a list of panel ids' }, 400); return true; }
      panels.reorder(b.ids);
      json(panels.list());
      return true;
    }
    for (const r of routes) if (await r(req, res, ctx)) return true;
    return false;
  };
}

module.exports = { createPanelsRoutes };
