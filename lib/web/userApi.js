'use strict';

const { webAuth } = require('homematic-tools');
const { ArbiterError } = require('../core/arbiter');
const { MAX_API_TOKENS } = require('../core/users');
const { AiError } = require('../ai/drafts');
const { ChatError } = require('../ai/chat');
const { skippableRules } = require('../ai/context');
const { createClimateApp } = require('../climate/app');
const { viaProxy } = require('./admin');
const i18n = require('../core/i18n');
const { isWallboxCharge } = require('../connectors/sigenergy/SigenergyConnector');
const { WebPushError } = require('../core/webpush');
const { unlocksExternal, touchesWallbox, unlocksAny, tileNeedsPasskey, canSee, appModel, tileState, pressTarget, PressError } = require('../panels/model');
const { Passkeys, PasskeyError, contextFor } = require('../core/passkeys');
const { keyOf } = require('../core/extGuard');
const { ScheduleError } = require('../core/scheduleApp');
const { createExtLogin, signed } = require('./extLogin');
const { forUser, RANGES } = require('../dashboards/energy');
const { userPage, userSignInPage } = require('../dashboards/routes');
const { WEATHER_RANGES } = require('../dashboards/weather');
const { pickPeriod } = require('../dashboards/billing');

const PENDING_CAPS = new Set(['switch', 'dimmer', 'colour']);
const COOKIE = 'ac_user';
const COOKIE_AGE_SEC = 90 * 24 * 3600;
const PREFIX = '/api/v1/app/';
// 'view' and 'account' belong to sessions only; API tokens get read or read+control.
const SCOPES = { admin: ['read', 'control', 'view', 'account'], user: ['read', 'control', 'view', 'account'], guest: ['read', 'control'] };
const TOKEN_SCOPES = [['read'], ['read', 'control'], ['trigger']]; // 'trigger' = Shortcuts only: webhooks and scene tiles, no pressing
const HOOK_PER_TOKEN = 10; // calls per minute
const HOOK_TOTAL = 60;
// outside calls (9821 and tunnel share one window set, like `nonces` in extLogin.js; memory only, resets on restart)
const EXT_HITS = new Map();
const EXT_HOOK_TOTAL = 30;
const slide = (map, key, max, now) => {
  const w = (map.get(key) || []).filter((t) => now - t < 60000);
  if (w.length >= max) { map.set(key, w); return Math.max(1, Math.ceil((w[0] + 60000 - now) / 1000)); }
  w.push(now);
  map.set(key, w);
  return 0;
};

// Routes of the user port. Commands are addressed by tile id only; no response carries an entity or rule id.
function createUserApi({ users, panels, registry, variables, ruleStore, arbiter, runtime, hub, tls, energy, costs = null, climate, alerts, ai, chat = null, webPush, notify, log = () => {}, passkeys = new Passkeys({ db: users.db }), scheduleApp = null, external = null, weatherView = null, climateView = null, billingView = null, dashboards = null }) {
  // external: { settings, guard, names, adminOn } when this instance is the external port (see user.js); null on the LAN port
  const secure = Boolean(tls) || Boolean(external && external.tunnel); // the tunnel origin is plain HTTP, the browser sees HTTPS (Face ID origin)
  const extLogin = external ? createExtLogin({ users, ext: external, scopesOf: (role) => SCOPES[role] }) : null;
  const capp = climate ? createClimateApp(climate) : null;
  // passkeyIds: lock entities that need Face ID to unlock, read fresh (the admin flag takes effect at once)
  const deps = { registry, variables, ruleStore, get passkeyIds() { return passkeys.flagged(); } };
  const cookie = (req, res, value, maxAge) => res.setHeader('Set-Cookie',
    `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${tls ? '; Secure' : ''}`);

  const energyOn = (role) => Boolean(energy && energy.configured() && energy.allowed(role));
  // Euro values: a tariff exists, the role is allowed (never guests); same gate on the model flag and on the routes
  const costsOn = (role) => Boolean(costs && role !== 'guest' && costs.allowed(role) && costs.hasTariff());
  // in-memory sliding windows for the webhook and scene-run routes (reset on restart)
  const hits = new Map();
  const hit = (key, max, now) => slide(hits, key, max, now);
  const aiOn = (role) => Boolean(ai && ai.enabled() && role !== 'guest');
  const climateOn = (role) => Boolean(capp && capp.hasZones(role));
  // tabs of the read-only dashboard, in page order. Costs: page only, no JSON route. Climate: members who see at least one zone; weather has no visibility setting of its own: household only. Never guests for either.
  const dashTabs = (role) => [
    ...(energy && energy.allowed(role) ? ['energy'] : []),
    ...(billingView && energy && energy.allowed(role) && costsOn(role) ? ['costs'] : []), // euro only, never guests
    ...(climateView && role !== 'guest' && climateOn(role) ? ['climate'] : []),
    ...(weatherView && role !== 'guest' ? ['weather'] : []),
  ];
  // chat: needs the account scope (non-guest sessions only: guests and API tokens never have it)
  const chatOn = (a) => Boolean(chat && chat.enabled() && a && a.user.role !== 'guest' && a.scopes.includes('account'));

  // Shared by the HTTP routes (and later chat): same checks, returns {status, body, headers} instead of writing.
  async function climateTarget(auth, zone, value, { actor = auth.user.name, reason = 'set in app', holdUntil } = {}) {
    let ok = 0;
    let fail = null;
    for (const entityId of zone.setpointEntityIds) {
      try {
        const r = await arbiter.command({ entityId, value, source: 'manual', actor, reason, ...(holdUntil !== undefined ? { holdUntil } : {}) });
        if (r.status === 'failed') fail = fail || { status: 502, error: 'Device did not respond' }; else ok++;
      } catch (err) {
        if (!(err instanceof ArbiterError)) throw err;
        fail = fail || { status: err.httpStatus, error: err.message };
      }
    }
    return { ok, fail };
  }

  // pk: {ctx} only from the HTTP press route (rp id + origin of this request). Chat and everything else passes none and so can never unlock a protected door.
  async function pressTile(auth, tileId, b, { actor = auth.user.name, reason = 'set in app', pk = null } = {}) {
    const res = (status, body, headers = {}) => ({ status, body, headers });
    // Face ID gate for unlocking a flagged lock: null = go on, else the refusal. Fails closed, no PIN fallback; generic texts, no ids.
    const gate = () => {
      const refuse = (code, error) => res(403, { error, code });
      if (!pk) return refuse('passkey.required', 'Face ID is required to unlock this door');
      if (!pk.ctx || auth.kind !== 'session' || auth.user.role === 'guest' || !passkeys.has(auth.user.id, pk.ctx.rpId)) return refuse('passkey.unavailable', 'Face ID is not set up for this device');
      if (!b.assertion) return refuse('passkey.required', 'Face ID is required to unlock this door');
      try { passkeys.verify({ user: auth.user, tokenId: auth.tokenId, tileId, ctx: pk.ctx, assertion: b.assertion }); } catch (err) {
        if (!(err instanceof PasskeyError)) throw err;
        log('Face ID check failed', 'warn', { code: 'webauthn.failed', params: { name: auth.user.name } });
        return refuse('passkey.failed', 'Face ID check failed');
      }
      log('Face ID unlock approved', 'info', { code: 'webauthn.unlock', params: { name: auth.user.name } });
      return null;
    };
    // external port: unlocking is refused outright, except a Face ID lock when the setting allows it (the normal gate still applies)
    const noUnlock = () => res(403, { error: 'Unlocking is not possible from outside', code: 'external.noUnlock' });
    const extLockOk = (entityId) => external.settings().unlock === 'passkey' && passkeys.flagged().has(entityId);
    const lang = i18n.langFor(auth.user);
    const found = panels.tile(tileId);
    if (!found) return res(404, { error: 'unknown tile' });
    const { tile } = found;
    if (!canSee(auth.user.role, tile.visibleTo)) return res(403, { error: 'not allowed' });
    const link = tile.link;
    try {
      if (link.type === 'scene') {
        if (!ruleStore.get(link.ruleId)) return res(404, { error: 'unknown tile' });
        if (auth.user.role === 'guest' && (unlocksExternal(ruleStore.get(link.ruleId), ruleStore.cachedList()) || touchesWallbox(ruleStore.get(link.ruleId), ruleStore.cachedList(), registry, runtime && runtime.groups))) return res(403, { error: 'not allowed' });
        if (external && unlocksExternal(ruleStore.get(link.ruleId), ruleStore.cachedList())) return noUnlock();
        // Face ID gate (flagged lock or the tile's own flag) comes before the rate limit and runNow
        if (found.tile.passkey === true || unlocksAny(ruleStore.get(link.ruleId), passkeys.flagged(), ruleStore.cachedList())) { const g = gate(); if (g) return g; }
        // runNow ignores the cooldown on purpose, so presses share the webhook limiter
        const now = Date.now();
        const wait = hit(auth.tokenId, HOOK_PER_TOKEN, now) || hit('all', HOOK_TOTAL, now);
        if (wait) return res(429, { error: 'Too many presses. Try again later.' }, { 'Retry-After': String(wait) });
        const r = runtime.runNow(link.ruleId, { source: 'scene', actor });
        return res(r.ok ? 200 : 409, { status: r.ok ? 'started' : 'skipped', reason: i18n.t(lang, r.code ? 'reply.ruleNeedsAdmin' : r.ok ? 'reply.sceneStarted' : 'reply.sceneNotRun'), tile: tileState(tile, deps, lang) });
      }
      if (link.type === 'automation') {
        const rule = ruleStore.get(link.ruleId);
        if (!rule) return res(404, { error: 'unknown tile' });
        if (auth.user.role === 'guest' && unlocksExternal(rule, ruleStore.cachedList())) return res(403, { error: 'not allowed' });
        const next = typeof b.value === 'boolean' ? b.value : !rule.enabled;
        if (external && next && unlocksExternal(rule, ruleStore.cachedList())) return noUnlock();
        if (next && unlocksAny(rule, passkeys.flagged(), ruleStore.cachedList())) { const g = gate(); if (g) return g; }
        // managed and not-yet-validated imported rules need an admin first (same guard as the admin port)
        if (runtime.blocked(rule, next ? 'enable' : 'disable')) return res(409, { status: 'skipped', reason: i18n.t(lang, 'reply.ruleNeedsAdmin'), tile: tileState(tile, deps, lang) });
        ruleStore.setEnabled(link.ruleId, next);
        return res(200, { status: 'ok', reason: '', tile: tileState(tile, deps, lang) });
      }
      if (link.type === 'variable') throw new PressError(403, 'read-only tile');
      const entity = registry.get(link.entityId);
      if (!entity) return res(404, { error: 'unknown tile' });
      const target = pressTarget(tile, entity, registry.getState(entity.id), b);
      // latch (Open): a human on a session via the HTTP press route (pk is null for chat); never tokens, guests
      if (target.latch && (!pk || auth.kind !== 'session' || auth.user.role === 'guest')) return res(403, { error: 'not allowed' });
      if (external && entity.capability === 'lock' && target.value !== 'LOCKED' && !extLockOk(entity.id)) return noUnlock();
      if (entity.capability === 'lock' && target.value !== 'LOCKED' && passkeys.flagged().has(entity.id)) { const g = gate(); if (g) return g; }
      const r = await arbiter.command({ entityId: entity.id, ...target, source: 'manual', actor, reason });
      // ponytail: command_log keeps the real reason; the user port only gets a generic, translated one
      const why = r.status === 'failed' ? i18n.t(lang, isWallboxCharge(entity) && String(r.reason).startsWith('wallbox:') ? 'reply.wallboxRefused' : 'reply.deviceNoResponse') : r.status === 'skipped' ? i18n.t(lang, 'reply.deviceSkipped') : '';
      let shown = tileState(tile, deps, lang);
      if (r.status === 'acked' && PENDING_CAPS.has(entity.capability) && !isWallboxCharge(entity)) { // the wallbox shows only what was read: 42000 cannot be read back
        // ponytail: acked = no echo yet; answer with the target so the tile does not flip back. The next state event replaces it.
        const reg = Object.create(registry);
        reg.getState = (id) => { const s = registry.getState(id); return id === entity.id ? { ...(s || { attrs: {} }), value: target.value } : s; };
        shown = { ...tileState(tile, { ...deps, registry: reg }, lang), pending: true };
      }
      return res({ skipped: 409, failed: 502 }[r.status] || 200, { status: r.status, reason: why, tile: shown });
    } catch (err) {
      if (err instanceof PressError) return res(err.status, { error: err.message });
      if (err instanceof ArbiterError) return res(err.httpStatus, { error: err.message });
      throw err;
    }
  }

  // What chat gets: the same stack the HTTP routes use, read fresh on every call (confirm re-authorizes with it).
  function chatDeps(auth) {
    const settings = chat.settings();
    const skip = skippableRules({ role: auth.user.role, panels, ruleStore, settings });
    return { panels, ruleStore, registry, variables, capp, energy: energyOn(auth.user.role) ? energy : null, runtime, users, settings, level: chat.drafts.config().minimise,
      external: Boolean(external), flagged: passkeys.flagged(), groups: runtime.groups,
      tz: runtime.calendar.timeZone(), skippable: (id) => skip.has(id) };
  }

  // Chat commands count as the user's own manual action (the confirmation card is the approval); command_log shows "<name> (chat)".
  function chatOps(auth) {
    const actor = `${auth.user.name} (chat)`;
    return {
      press: (id, b) => pressTile(auth, id, b, { actor, reason: 'via chat' }),
      climateTarget: async (zone, v, holdUntil) => {
        const r = await climateTarget(auth, zone, v, { actor, reason: 'via chat', holdUntil });
        if (r.ok) climate.tick();
        await climate.settle();
        return r;
      },
      climateResume: async (id) => { climate.resume(id); await climate.settle(); },
      climateMode: async (mode) => { climate.saveSettings({ mode }); await climate.settle(); },
      setVariable: (id, v) => variables.setValue(id, v),
      skip: (s) => runtime.addSkip(s),
      unskip: (qy) => runtime.removeSkips(qy),
    };
  }

  function authenticate(req) {
    if (external) { // only the session cookie of this port; bearer tokens and the LAN cookie are never looked at
      const a = users.resolve(extLogin.token(req), 'ext');
      return a && a.user.role !== 'guest' ? a : null;
    }
    const h = req.headers.authorization || '';
    const bearer = /^Bearer (\S+)$/i.exec(h);
    let token = bearer && bearer[1];
    if (!bearer) { try { token = webAuth.parseCookies(req)[COOKIE]; } catch { token = null; } }
    const a = token ? users.resolve(token) : null;
    // guests have no PIN: a guest session never works through a proxy or tunnel
    return a && a.user.role === 'guest' && viaProxy(req) ? null : a;
  }

  return async function handle(req, res, { url, rawBody, local = false }) {
    const m = req.method;
    const path = url.slice(PREFIX.length);
    const json = (obj, status = 200, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
      res.end(JSON.stringify(obj));
    };
    const body = () => { try { const b = JSON.parse(rawBody); return b && typeof b === 'object' && !Array.isArray(b) ? b : null; } catch { return null; } };

    if (external) {
      // not on this port, whatever the session: tokens, PIN change, Face ID management, webhooks, scene-run (404 before any auth)
      // tokens, webhooks, shortcuts and scene-run only while the admin switch external.shortcuts is on (owner exception 2026-12-10); PIN and Face ID management never
      const sc = external.settings().shortcuts === true;
      if ((!sc && (path === 'tokens' || path.startsWith('tokens/') || path.startsWith('webhook/') || path === 'shortcuts' || /^scenes\/[^/]+\/run$/.test(path))) || (m === 'PUT' && path === 'pin') || (path.startsWith('passkeys') && m !== 'GET')) { json({ error: 'not found' }, 404); return; }
      // set-up of Face ID from outside (code + PIN): through the tunnel only while the owner allows it (Cloudflare would see code and PIN)
      if (external.tunnel && (path === 'enrol' || path.startsWith('enrol/')) && external.settings().enrolViaTunnel !== true) { json({ error: 'not found' }, 404); return; }
      if (await extLogin.handle(req, res, { path, body, json })) return;
    }
    if (!external && m === 'GET' && path === 'login-options') {
      const list = users.list().filter((u) => !(u.role === 'guest' && viaProxy(req)));
      json({ users: list.map((u) => ({ id: u.id, name: u.name, role: u.role })), hasGuest: list.some((u) => u.role === 'guest'), lang: i18n.household() });
      return;
    }
    if (!external && m === 'POST' && path === 'login') {
      const b = body();
      if (!b || typeof b.userId !== 'string') { json({ error: 'userId is required' }, 400); return; }
      const r = users.verifyPin(b.userId, typeof b.pin === 'string' ? b.pin : '', req.socket && req.socket.remoteAddress);
      if (!r.ok) {
        if (r.retryAfterMs > 0) {
          const sec = Math.ceil(r.retryAfterMs / 1000);
          json({ error: 'Too many attempts. Try again later.', retryAfterSec: sec }, 429, { 'Retry-After': String(sec) });
        } else json({ error: 'Wrong PIN.' }, 401);
        return;
      }
      if (r.user.role === 'guest' && viaProxy(req)) { json({ error: 'Guest access works only at home.' }, 403); return; }
      const t = users.createToken(r.user.id, { kind: 'session', label: 'app', scopes: SCOPES[r.user.role] });
      cookie(req, res, t.token, COOKIE_AGE_SEC);
      json({ user: r.user, ...(b.bearer === true ? { token: t.token } : {}) });
      return;
    }
    if (m === 'POST' && path === 'logout') {
      const a = authenticate(req);
      if (a) users.revoke(a.tokenId);
      if (external) res.setHeader('Set-Cookie', extLogin.clearSession()); else cookie(req, res, '', 0);
      json({ ok: true });
      return;
    }

    // Webhook and scene-run: a Bearer API token only. Cookies are ignored here, so a browser can never be tricked into calling them.
    const hook = m === 'POST' && (/^webhook\/([^/]+)$/.exec(path) || /^scenes\/([^/]+)\/run$/.exec(path));
    if (hook) {
      let hl = i18n.household(); // before login: the household's language, afterwards the token owner's
      const text = (status, key, headers = {}) => {
        res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
        res.end(i18n.t(hl, key));
      };
      const addr = external ? extLogin.addr(req) : null;
      if (external) { const w = external.guard.blockedFor(addr, { password: false }); if (w) { text(429, 'reply.tooManyCalls', { 'Retry-After': String(w) }); return; } } // banned address: even a good token waits
      const bearer = /^Bearer (\S+)$/i.exec(req.headers.authorization || '');
      const a = bearer && users.resolve(bearer[1]);
      // outside: only a trigger-only API token that was created outside, whose owner still has outside access (password or Face ID); the cookie is never read
      const row = external && a ? users._row(a.user.id) : null;
      const outOk = !external || Boolean(a && a.kind === 'api' && a.scopes.length === 1 && a.scopes[0] === 'trigger' && (a.via === 'external' || a.via === 'tunnel') && a.user.role !== 'guest' && row && (row.password_hash || row.ext_passkey));
      if (!a || a.kind !== 'api' || !outOk) {
        // a ban only when a header was sent: a cross-site no-cors POST carries none and must not get a victim's address banned
        if (external && req.headers.authorization) external.guard.fail(addr, 'bad_token', null, external.port);
        text(401, 'reply.loginRequired');
        return;
      }
      const isHook = path.startsWith('webhook/');
      hl = i18n.langFor(a.user);
      if (!a.scopes.includes('trigger') && (isHook || !a.scopes.includes('control'))) { text(403, 'reply.notAllowed'); return; }
      const now = Date.now();
      const wait = external ? slide(EXT_HITS, a.tokenId, HOOK_PER_TOKEN, now) || slide(EXT_HITS, 'all', EXT_HOOK_TOTAL, now) : hit(a.tokenId, HOOK_PER_TOKEN, now) || hit('all', HOOK_TOTAL, now); // per token first, like presses
      const actor = external ? `${a.user.name} (extern)` : a.user.name;
      if (wait) { text(429, 'reply.tooManyCalls', { 'Retry-After': String(wait) }); return; }
      const arg = decodeURIComponent(hook[1]);
      if (isHook) { const r = runtime.webhook(arg, { actor, lang: hl, external: Boolean(external) }); res.writeHead(r.status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(r.reply); return; }
      const found = panels.tile(arg);
      if (!found) { text(404, 'reply.unknownScene'); return; }
      if (!canSee(a.user.role, found.tile.visibleTo)) { text(403, 'reply.notAllowed'); return; }
      const link = found.tile.link;
      if (link.type !== 'scene' || !ruleStore.get(link.ruleId)) { text(404, 'reply.unknownScene'); return; }
      if (a.user.role === 'guest' && (unlocksExternal(ruleStore.get(link.ruleId), ruleStore.cachedList()) || touchesWallbox(ruleStore.get(link.ruleId), ruleStore.cachedList(), registry, runtime && runtime.groups))) { text(403, 'reply.notAllowed'); return; }
      if (found.tile.passkey === true || unlocksAny(ruleStore.get(link.ruleId), passkeys.flagged(), ruleStore.cachedList())) { text(403, 'reply.notAllowed'); return; } // Face ID doors open from the app only
      if (external && unlocksExternal(ruleStore.get(link.ruleId), ruleStore.cachedList())) { text(403, 'reply.notAllowed'); return; } // doors never open from outside, also via variables
      const r = runtime.runNow(link.ruleId, { source: 'scene', actor });
      text(r.ok ? 200 : 409, r.ok ? 'reply.done' : r.code ? 'reply.ruleNeedsAdmin' : 'reply.sceneNotRun');
      return;
    }

    const auth = authenticate(req);
    // a Face ID session signs every write with its session key (reads and the event stream ride on the cookie)
    if (external && auth && auth.pubkey && m !== 'GET' && m !== 'HEAD' && !signed(req, auth, rawBody)) {
      external.guard.fail(extLogin.addr(req), 'sig', auth.user.id, external.port);
      json({ error: 'login required', code: 'session.unsigned' }, 401);
      return;
    }
    const need = (scope) => {
      if (!auth) { json({ error: 'login required' }, 401); return false; }
      if (scope && !auth.scopes.includes(scope)) { json({ error: 'not allowed' }, 403); return false; }
      return true;
    };

    // read-only dashboard (Energy, Climate, Weather): local network only (404 otherwise, before any sign-in question), no write route exists here
    if (path === 'dash/page' || path === 'dash/energy' || path === 'dash/climate' || path === 'dash/weather') {
      if (!dashboards || !local || external || m !== 'GET') { json({ error: 'not found' }, 404); return; }
      const page = path === 'dash/page';
      const html = (status, text) => { res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(text); };
      if (page && !auth) { html(401, userSignInPage(i18n.household())); return; }
      if (!need('read')) return;
      const role = auth.user.role;
      const guest = role === 'guest';
      const query = new URL(req.url, 'http://x').searchParams;
      const asked = query.get('range');
      const tabs = dashTabs(role);
      // the page without a (known) tab shows the first one this user may see
      const wanted = page ? query.get('tab') : path.slice(5);
      const tab = ['energy', 'costs', 'climate', 'weather'].includes(wanted) ? wanted : tabs[0] || 'energy';
      if ((tab === 'weather' && !weatherView) || (tab === 'climate' && !climateView) || (tab === 'costs' && !billingView)) { json({ error: 'not found' }, 404); return; }
      if (!tabs.includes(tab)) { json({ error: 'not allowed' }, 403); return; }
      const lang = i18n.langFor(auth.user);
      const short = WEATHER_RANGES.includes(asked) ? asked : WEATHER_RANGES[0];
      const money = !guest && costsOn(role);
      if (tab === 'costs') { // reachable as a page only: there is no dash/costs route
        html(200, userPage({ billingView, billing: pickPeriod(query), tab, tabs, lang, money, guest }));
        return;
      }
      if (tab === 'weather') {
        if (page) html(200, userPage({ weather: weatherView, tab, tabs, range: short, lang, guest }));
        else json(weatherView.data());
        return;
      }
      if (tab === 'climate') {
        // only the zones this role sees; heat sources and their energy follow the Energy screen's visibility
        const opts = { zones: capp.zonesFor(role), money, sources: Boolean(energy && energy.allowed(role)) };
        const roomKey = opts.zones.some((z) => z.id === query.get('room')) ? query.get('room') : null; // never echo a room this user does not see
        if (page) html(200, userPage({ climateView, climateOpts: { ...opts, roomKey }, tab, tabs, range: short, lang, money, guest }));
        else json(climateView.data(opts));
        return;
      }
      const range = !guest && RANGES.includes(asked) ? asked : 'today';
      // a past day belongs to the price card: only for who may see euro (never guests); moneyChart validates the value
      if (page) html(200, userPage({ view: dashboards, climateView, tabs, range, lang, money, guest, day: money && !guest ? query.get('day') : null }));
      else json(forUser(dashboards.data(range), { money, guest }));
      return;
    }

    if (m === 'GET' && path === 'me') {
      if (need()) json({ user: auth.user, scopes: auth.scopes, lang: i18n.langFor(auth.user), ...(external ? { external: true } : {}) });
      return;
    }
    if (m === 'PUT' && path === 'lang') {
      if (!need('account')) return;
      const b = body();
      if (!b || !('lang' in b) || (b.lang !== null && !i18n.LANGS.includes(b.lang))) { json({ error: 'lang must be "de", "en" or null' }, 400); return; }
      json({ lang: i18n.langFor(users.setLang(auth.user.id, b.lang)) });
      return;
    }
    if (m === 'GET' && path === 'shortcuts') {
      if (!need('account')) return;
      const role = auth.user.role;
      if (role === 'guest') { json({ error: 'not allowed' }, 403); return; }
      const names = new Map();
      for (const r of ruleStore.list()) for (const t of r.triggers) if (t.type === 'webhook' && !names.has(t.name)) names.set(t.name, t.reply || '');
      const scenes = [];
      for (const p of panels.published()) for (const t of [...p.values, ...p.tiles]) {
        if (t.link.type === 'scene' && !t.passkey && canSee(role, t.visibleTo) && !(external && unlocksExternal(ruleStore.get(t.link.ruleId), ruleStore.cachedList())) && !scenes.some((s) => s.tileId === t.id)) scenes.push({ tileId: t.id, label: t.label, path: `${PREFIX}scenes/${encodeURIComponent(t.id)}/run` });
      }
      json({ webhooks: [...names].map(([name, reply]) => ({ name, reply, path: `${PREFIX}webhook/${name}` })), scenes, https: secure });
      return;
    }
    if (m === 'GET' && path === 'model') {
      if (!need('read')) return;
      const model = appModel(panels.published(), auth.user.role, { ...deps, version: panels.version(), user: auth.user, energy: energyOn(auth.user.role), costs: costsOn(auth.user.role), climate: climateOn(auth.user.role), aiRequests: aiOn(auth.user.role), chat: chatOn(auth) });
      // the app links to /dashboard only where that page answers: home network, and a tab this user may see
      json(dashboards && local && !external && dashTabs(auth.user.role).length ? { ...model, dashboard: true } : model);
      return;
    }
    if (m === 'POST' && path === 'ai/requests') {
      if (!need('control')) return;
      if (!aiOn(auth.user.role)) { json({ error: 'not allowed' }, 403); return; }
      const b = body();
      if (!b || typeof b.text !== 'string' || !b.text.trim()) { json({ error: 'text is required' }, 400); return; }
      try {
        ai.request({ text: b.text, actor: `app:${auth.user.name}` }); // stored for the admin; never answers with an id
      } catch (err) {
        if (!(err instanceof AiError)) throw err;
        json({ error: err.message }, err.status);
        return;
      }
      json({ message: i18n.t(i18n.langFor(auth.user), 'reply.aiSent') });
      return;
    }
    // Guests get nothing; no alert key, entity id or link leaves here (rows carry an opaque ref). POST alerts/seen only sets the shared "seen" flag.
    if (m === 'GET' && path === 'alerts' && alerts) {
      if (!need('read')) return;
      if (auth.user.role === 'guest') { json({ error: 'not allowed' }, 403); return; }
      json({ alerts: alerts.forRole(auth.user.role) });
      return;
    }
    // "Gesehen": the same global acknowledge as the admin centre (hides the alert for everyone until the problem ends). Never touches devices, locks or rules.
    if (path === 'alerts/seen' && m === 'POST' && alerts) {
      if (!need('account')) return;
      if (auth.kind !== 'session' || auth.user.role === 'guest') { json({ error: 'not allowed' }, 403); return; }
      const wait = hit(`alertseen:${auth.user.id}`, 60, Date.now());
      if (wait) { json({ error: 'Too many requests. Try again later.' }, 429, { 'Retry-After': String(wait) }); return; }
      const b = body();
      if (!b || Object.keys(b).some((k) => k !== 'id') || typeof b.id !== 'string' || !/^[0-9a-f]{16}$/.test(b.id)) { json({ error: 'body must be {"id": "<alert ref>"}' }, 400); return; }
      if (!alerts.ackRef(auth.user.role, b.id, `app:${auth.user.name}`)) { json({ error: 'not found' }, 404); return; }
      json({ ok: true });
      return;
    }
    if (m === 'GET' && path === 'energy') {
      if (!need('read')) return;
      if (!energy || !energy.allowed(auth.user.role)) { json({ error: 'not allowed' }, 403); return; }
      json(energy.payload());
      return;
    }
    // report view: daily totals, never for guests (even when the screen is visible to everyone); no entity ids in the answer
    const ed = m === 'GET' && /^energy\/days\/(\d+)$/.exec(path);
    if (ed) {
      if (!need('read')) return;
      if (auth.user.role === 'guest' || !energy || !energy.allowed(auth.user.role)) { json({ error: 'not allowed' }, 403); return; }
      if (ed[1] !== '7' && ed[1] !== '30') { json({ error: 'not found' }, 404); return; }
      json(energy.days(Number(ed[1])));
      return;
    }
    // today's consumption bars: same gates as the report (never guests); no entity ids
    if (m === 'GET' && path === 'energy/home') {
      if (!need('read')) return;
      if (auth.user.role === 'guest' || !energy || !energy.allowed(auth.user.role)) { json({ error: 'not allowed' }, 403); return; }
      json(energy.homeDay());
      return;
    }
    // costs (euro values): admins and users only, never guests, never in the energy payload; consumers are addressed by handle, never by entity id
    const ec = m === 'GET' && /^energy\/costs(?:\/([\w-]{1,24}))?$/.exec(path);
    if (ec) {
      if (!need('read')) return;
      if (!costs || auth.user.role === 'guest' || !costs.allowed(auth.user.role)) { json({ error: 'not allowed' }, 403); return; }
      const range = new URL(req.url, 'http://x').searchParams.get('range');
      const out = ec[1] ? costs.detail(ec[1], range) : costs.summary(range || 'today');
      if (!out) { json({ error: 'not found' }, 404); return; }
      json(out);
      return;
    }
    if (path === 'climate' && m === 'GET') {
      if (!need('read')) return;
      if (!capp || !capp.allowed(auth.user.role)) { json({ error: 'not allowed' }, 403); return; }
      json(capp.payload(auth.user.role, auth.scopes, i18n.langFor(auth.user)));
      return;
    }
    const cl = capp && /^climate\/(mode|zones\/([^/]+)\/(target|resume))$/.exec(path);
    if (cl && m === 'POST') {
      if (!need('control')) return;
      const role = auth.user.role;
      if (role === 'guest' || !capp.allowed(role)) { json({ error: 'not allowed' }, 403); return; }
      const b = rawBody ? body() : {};
      if (!b) { json({ error: 'body must be a JSON object' }, 400); return; }
      if (cl[1] === 'mode') {
        if (!capp.MODES.includes(b.mode)) { json({ error: 'mode must be comfort, eco or away' }, 400); return; }
        climate.saveSettings({ mode: b.mode });
      } else {
        const zone = capp.zonesFor(role).find((z) => z.id === decodeURIComponent(cl[2]));
        if (!zone) { json({ error: 'unknown zone' }, 404); return; }
        if (cl[3] === 'resume') climate.resume(zone.id);
        else {
          const bad = capp.checkTarget(zone, b.value, i18n.langFor(auth.user));
          if (bad) { json({ error: bad }, 400); return; }
          const { ok, fail } = await climateTarget(auth, zone, b.value);
          if (!ok && fail) { json({ error: fail.error }, fail.status); return; }
          climate.tick();
        }
      }
      await climate.settle();
      json(capp.payload(role, auth.scopes, i18n.langFor(auth.user)));
      return;
    }
    if (m === 'GET' && path === 'events') {
      if (need('read')) hub.connect(req, res, auth);
      return;
    }

    const press = m === 'POST' && /^tiles\/([^/]+)\/press$/.exec(path);
    if (press) {
      if (!need('control')) return;
      const found = panels.tile(decodeURIComponent(press[1]));
      if (!found) { json({ error: 'unknown tile' }, 404); return; }
      const { tile } = found;
      if (!canSee(auth.user.role, tile.visibleTo)) { json({ error: 'not allowed' }, 403); return; }
      const b = rawBody ? body() : {};
      if (!b) { json({ error: 'body must be a JSON object' }, 400); return; }
      const r = await pressTile(auth, tile.id, b, { pk: { ctx: contextFor(req.headers.host, secure) } });
      json(r.body, r.status, r.headers);
      return;
    }

    // Face ID challenge for one tile that would unlock a protected lock: sessions only, bound to this session and tile.
    const chal = m === 'POST' && /^tiles\/([^/]+)\/challenge$/.exec(path);
    if (chal) {
      if (!need('control')) return;
      if (auth.kind !== 'session' || auth.user.role === 'guest') { json({ error: 'not allowed' }, 403); return; }
      const found = panels.tile(decodeURIComponent(chal[1]));
      if (!found || !canSee(auth.user.role, found.tile.visibleTo)) { json({ error: 'unknown tile' }, 404); return; }
      if (external) { // same policy as pressing: only a flagged lock, and only when the setting allows it
        const l = found.tile.link;
        const rule = l.type === 'scene' || l.type === 'automation' ? ruleStore.get(l.ruleId) : null;
        const lock = l.type === 'entity' || l.type === 'fixed' ? registry.get(l.entityId) : null;
        if (unlocksExternal(rule, ruleStore.cachedList()) || (lock && lock.capability === 'lock' && !(external.settings().unlock === 'passkey' && passkeys.flagged().has(lock.id)))) { json({ error: 'Unlocking is not possible from outside', code: 'external.noUnlock' }, 403); return; }
      }
      if (!tileNeedsPasskey(found.tile, passkeys.flagged(), deps)) { json({ error: 'this tile needs no Face ID' }, 400); return; }
      const wait = hit(`pkc:${auth.user.id}`, 10, Date.now());
      if (wait) { json({ error: 'Too many attempts. Try again later.' }, 429, { 'Retry-After': String(wait) }); return; }
      const ctx = contextFor(req.headers.host, secure);
      if (!ctx || !passkeys.has(auth.user.id, ctx.rpId)) { json({ error: 'Face ID is not set up for this device', code: 'passkey.unavailable' }, 403); return; }
      // ponytail: purpose 'unlock' is reused for tile-flag Face ID; the challenge is still bound to this tile id, so it cannot move to another tile
      json(passkeys.assertionOptions({ user: auth.user, tokenId: auth.tokenId, tileId: found.tile.id, ctx }));
      return;
    }

    // Face ID credentials: sessions only (account scope), never guests or API tokens. Public keys stay on the server; responses carry label and dates.
    if (path === 'passkeys' || path.startsWith('passkeys/')) {
      if (!need('account')) return;
      if (auth.kind !== 'session' || auth.user.role === 'guest') { json({ error: 'not allowed' }, 403); return; }
      const uid = auth.user.id;
      const ctx = contextFor(req.headers.host, secure);
      if (m === 'GET' && path === 'passkeys') { json({ available: Boolean(ctx), items: ctx ? passkeys.list(uid, ctx.rpId) : [] }); return; }
      const wait = hit(`pk:${uid}`, 10, Date.now());
      if (wait) { json({ error: 'Too many attempts. Try again later.' }, 429, { 'Retry-After': String(wait) }); return; }
      if (m === 'POST' && path === 'passkeys/options') {
        if (!ctx) { json({ error: 'Face ID needs this app to be opened by a host name over HTTPS', code: 'passkey.unavailable' }, 403); return; }
        json(passkeys.registerOptions({ user: auth.user, tokenId: auth.tokenId, ctx }));
        return;
      }
      if (m === 'POST' && path === 'passkeys') {
        const b = body();
        const label = b && typeof b.label === 'string' ? b.label.trim() : '';
        if (!label || label.length > 40 || typeof b.pin !== 'string' || !b.credential) { json({ error: 'label (1 to 40 characters), pin and credential are required' }, 400); return; }
        if (!ctx) { json({ error: 'Face ID needs this app to be opened by a host name over HTTPS', code: 'passkey.unavailable' }, 403); return; }
        // the PIN is checked again (shared lockout), so a stolen session cookie alone cannot add a credential
        const r = users.verifyPin(uid, b.pin, req.socket && req.socket.remoteAddress);
        if (!r.ok) {
          if (r.retryAfterMs > 0) {
            const sec = Math.ceil(r.retryAfterMs / 1000);
            json({ error: 'Too many attempts. Try again later.', retryAfterSec: sec }, 429, { 'Retry-After': String(sec) });
          } else json({ error: 'Wrong PIN.' }, 403); // not 401: the app reads that as a lost session
          return;
        }
        try { const c = passkeys.register({ user: auth.user, tokenId: auth.tokenId, ctx, label, credential: b.credential }); log('Face ID credential added', 'info', { code: 'webauthn.added', params: { name: auth.user.name } }); json({ id: c.id, label: c.label }, 201); } catch (err) {
          if (!(err instanceof PasskeyError)) throw err;
          log('Face ID credential could not be added', 'warn', { code: 'webauthn.failed', params: { name: auth.user.name } });
          json({ error: err.message }, err.status);
        }
        return;
      }
      const del = m === 'DELETE' && /^passkeys\/([^/]+)$/.exec(path);
      if (del) {
        if (!passkeys.remove(uid, decodeURIComponent(del[1]))) { json({ error: 'unknown credential' }, 404); return; }
        users.dropPasskeySessions(uid, decodeURIComponent(del[1])); // external sessions that came in with this credential end with it
        log('Face ID credential removed', 'info', { code: 'webauthn.removed', params: { name: auth.user.name } });
        json({ ok: true });
        return;
      }
    }

    // Face ID set-up on the external port: the admin issued a one-time code for this person; session + code + PIN + a fresh credential.
    // Failures go to auth_log without a ban (guard.log, not guard.fail): the code itself is the brake (5 tries), the address brake still applies.
    if (external && (path === 'enrol' || path.startsWith('enrol/'))) {
      if (!need('account')) return;
      if (auth.kind !== 'session' || auth.user.role === 'guest') { json({ error: 'not allowed' }, 403); return; }
      const uid = auth.user.id;
      const addr = extLogin.addr(req);
      const ctx = contextFor(req.headers.host, secure);
      const gaveUp = (reason) => external.guard.log('enrol_failed', addr, reason, uid, null, external.port);
      if (m === 'GET' && path === 'enrol') { json({ available: Boolean(ctx), items: ctx ? passkeys.list(uid, ctx.rpId).map((c) => ({ label: c.label })) : [] }); return; }
      if (m !== 'POST' || (path !== 'enrol' && path !== 'enrol/options')) { json({ error: 'not found' }, 404); return; }
      const wait = hit(`enrol:${uid}`, 10, Date.now()) || external.guard.blockedFor(addr, { password: false });
      if (wait) { json({ error: 'Too many attempts. Try again later.', retryAfterSec: wait }, 429, { 'Retry-After': String(wait) }); return; }
      if (!ctx) { json({ error: 'Face ID needs this app to be opened by a host name over HTTPS', code: 'passkey.unavailable' }, 403); return; }
      if (path === 'enrol/options') { json(passkeys.registerOptions({ user: auth.user, tokenId: auth.tokenId, ctx })); return; }
      const b = body();
      const label = b && typeof b.label === 'string' ? b.label.trim() : '';
      if (!label || label.length > 40 || typeof b.code !== 'string' || b.code.length > 20 || typeof b.pin !== 'string' || b.pin.length > 64 || !b.credential || typeof b.credential !== 'object') { json({ error: 'label (1 to 40 characters), code, pin and credential are required' }, 400); return; }
      const c = passkeys.checkCode(uid, b.code);
      if (!c) { gaveUp('none'); json({ error: 'No set-up code is active for you.', code: 'enrol.noCode' }, 403); return; }
      if (!c.ok) { gaveUp(c.left ? 'code' : 'locked'); json({ error: 'Wrong code.', code: 'enrol.failed', left: c.left }, 403); return; }
      const r = users.verifyPin(uid, b.pin, keyOf(addr));
      if (!r.ok) {
        if (r.retryAfterMs > 0) { const sec = Math.ceil(r.retryAfterMs / 1000); json({ error: 'Too many attempts. Try again later.', retryAfterSec: sec }, 429, { 'Retry-After': String(sec) }); return; }
        const left = passkeys.failCode(uid);
        gaveUp(left ? 'pin' : 'locked');
        json({ error: 'Wrong PIN.', code: 'enrol.failed', left }, 403);
        return;
      }
      try {
        const cr = passkeys.register({ user: auth.user, tokenId: auth.tokenId, ctx, label, credential: b.credential, via: external.tunnel ? 'tunnel' : 'external' });
        passkeys.dropCode(uid);
        external.guard.log('enrol', addr, null, uid, null, external.port);
        log('Face ID credential added', 'info', { code: 'webauthn.added', params: { name: auth.user.name } });
        json({ id: cr.id, label: cr.label }, 201);
      } catch (err) {
        if (!(err instanceof PasskeyError)) throw err;
        const left = err.status === 409 ? passkeys.codeState(uid) && passkeys.codeState(uid).left : passkeys.failCode(uid);
        gaveUp(left ? 'credential' : 'locked');
        log('Face ID credential could not be added', 'warn', { code: 'webauthn.failed', params: { name: auth.user.name } });
        json({ error: err.message, code: 'enrol.failed', left: left || 0 }, err.status === 409 ? 409 : 403);
      }
      return;
    }

    // Face ID step-up for creating a token outside: its own purpose and no tile, so an unlock challenge cannot be reused here
    if (external && m === 'POST' && path === 'tokens/challenge') {
      if (!need('account')) return;
      if (auth.kind !== 'session' || auth.user.role === 'guest' || !auth.pubkey) { json({ error: 'Face ID is not set up for this device', code: 'passkey.unavailable' }, 403); return; }
      const wait = hit(`tokc:${auth.user.id}`, 10, Date.now());
      if (wait) { json({ error: 'Too many attempts. Try again later.' }, 429, { 'Retry-After': String(wait) }); return; }
      const ctx = contextFor(req.headers.host, secure);
      if (!ctx || !passkeys.has(auth.user.id, ctx.rpId)) { json({ error: 'Face ID is not set up for this device', code: 'passkey.unavailable' }, 403); return; }
      json(passkeys.assertionOptions({ user: auth.user, tokenId: auth.tokenId, tileId: null, ctx, purpose: 'token' }));
      return;
    }
    if (path === 'tokens' && (m === 'GET' || m === 'POST')) {
      if (!need('account')) return;
      if (m === 'GET') { json({ tokens: users.apiTokens(auth.user.id), max: MAX_API_TOKENS }); return; }
      const b = body();
      const label = b && typeof b.label === 'string' ? b.label.trim() : '';
      const scopes = b && Array.isArray(b.scopes) ? TOKEN_SCOPES.find((s) => s.length === b.scopes.length && s.every((x, i) => x === b.scopes[i])) : null;
      if (!label || label.length > 40 || !scopes) { json({ error: 'label (1 to 40 characters) and scopes ["read"], ["read","control"] or ["trigger"] are required' }, 400); return; }
      if (external) { // outside: trigger-only, step-up by the sign-in of this session (Face ID assertion, else the PIN again), tokens remember where they were made
        if (auth.kind !== 'session' || auth.user.role === 'guest') { json({ error: 'not allowed' }, 403); return; }
        if (scopes.length !== 1 || scopes[0] !== 'trigger') { json({ error: 'Only Shortcut tokens can be created from outside', code: 'external.triggerOnly' }, 403); return; }
        const uid = auth.user.id;
        const addr = extLogin.addr(req);
        const wait = hit(`tok:${uid}`, 5, Date.now()) || external.guard.blockedFor(addr, { password: false });
        if (wait) { json({ error: 'Too many attempts. Try again later.', retryAfterSec: wait }, 429, { 'Retry-After': String(wait) }); return; }
        if (auth.pubkey) {
          const ctx = contextFor(req.headers.host, secure);
          if (!ctx) { json({ error: 'Face ID is not set up for this device', code: 'passkey.unavailable' }, 403); return; }
          if (!b.assertion) { json({ error: 'Face ID is required to create a token', code: 'passkey.required' }, 403); return; }
          try { passkeys.verify({ user: auth.user, tokenId: auth.tokenId, tileId: null, ctx, assertion: b.assertion, purpose: 'token' }); } catch (err) {
            if (!(err instanceof PasskeyError)) throw err;
            external.guard.fail(addr, 'passkey', uid, external.port);
            json({ error: 'Face ID check failed', code: 'passkey.failed' }, 403);
            return;
          }
        } else {
          if (typeof b.pin !== 'string' || b.pin.length > 64) { json({ error: 'pin is required' }, 400); return; }
          const r = users.verifyPin(uid, b.pin, keyOf(addr)); // shared lockout, like enrol
          if (!r.ok) {
            if (r.retryAfterMs > 0) { const sec = Math.ceil(r.retryAfterMs / 1000); json({ error: 'Too many attempts. Try again later.', retryAfterSec: sec }, 429, { 'Retry-After': String(sec) }); return; }
            external.guard.fail(addr, 'bad_pin', uid, external.port);
            json({ error: 'Wrong PIN.' }, 403); // not 401: the app reads that as a lost session
            return;
          }
        }
      }
      if (users.apiTokens(auth.user.id).length >= MAX_API_TOKENS) { json({ error: `at most ${MAX_API_TOKENS} tokens` }, 409); return; }
      const t = users.createToken(auth.user.id, { kind: 'api', label, scopes, ...(external ? { via: external.tunnel ? 'tunnel' : 'external' } : {}) });
      if (external) external.guard.log('token_created', extLogin.addr(req), null, auth.user.id, null, external.port); // guard.log, not log(): its filter drops text with "token"

      json({ id: t.id, label, scopes, token: t.token }, 201); // the only time the token is shown
      return;
    }
    const delTok = m === 'DELETE' && /^tokens\/([^/]+)$/.exec(path);
    if (delTok) {
      if (!need('account')) return;
      if (!users.revokeApiToken(auth.user.id, decodeURIComponent(delTok[1]))) { json({ error: 'unknown token' }, 404); return; }
      json({ ok: true });
      return;
    }
    if (m === 'PUT' && path === 'pin') {
      if (!need('account')) return;
      const b = body();
      if (!b || typeof b.oldPin !== 'string' || typeof b.newPin !== 'string') { json({ error: 'oldPin and newPin are required' }, 400); return; }
      if (!/^\d{4,8}$/.test(b.newPin)) { json({ error: 'PIN must be 4 to 8 digits' }, 400); return; }
      const r = users.verifyPin(auth.user.id, b.oldPin, req.socket && req.socket.remoteAddress); // shares the login lockout
      if (!r.ok) {
        if (r.retryAfterMs > 0) {
          const sec = Math.ceil(r.retryAfterMs / 1000);
          json({ error: 'Too many attempts. Try again later.', retryAfterSec: sec }, 429, { 'Retry-After': String(sec) });
        } else json({ error: 'Wrong PIN.' }, 403); // not 401: the app reads that as a lost session
        return;
      }
      users.setPin(auth.user.id, b.newPin, auth.tokenId);
      json({ ok: true });
      return;
    }

    // Web Push: sessions only (account scope), so guests and API tokens get nothing. No response carries an endpoint or key.
    if (webPush && notify && path.startsWith('push/')) {
      if (!need('account')) return;
      const uid = auth.user.id;
      const now = Date.now();
      // label through event.<key>; the English label from notify.js stays as the fallback
      const optIns = (list) => list.map((e) => { const l = i18n.t(i18n.langFor(auth.user), `event.${e.key}`); return { ...e, label: l === `event.${e.key}` ? e.label : l }; });
      const fail = (err) => {
        if (!(err instanceof WebPushError)) throw err;
        json({ error: err.message }, err.status);
      };
      if (m === 'GET' && path === 'push/status') {
        json({ publicKey: webPush.publicKey(), devices: webPush.list(uid), events: optIns(notify.optIns(auth.user)), https: Boolean(tls) });
        return;
      }
      if ((m === 'POST' || m === 'DELETE') && path === 'push/subscribe') {
        const wait = hit(`push:${uid}`, 10, now);
        if (wait) { json({ error: 'Too many attempts. Try again later.' }, 429, { 'Retry-After': String(wait) }); return; }
        const b = body();
        if (!b) { json({ error: 'invalid JSON' }, 400); return; }
        if (m === 'DELETE') { webPush.unsubscribe(uid, b.endpoint); json({ ok: true }); return; } // same answer either way: no probing
        try {
          const n = webPush.subscribe(uid, auth.tokenId, b.subscription, req.headers['user-agent'], b.replaces);
          notify.ensureAppPushUser(auth.user);
          json({ ok: true, devices: n }, 201);
        } catch (err) { fail(err); }
        return;
      }
      if (m === 'POST' && path === 'push/test') {
        const wait = hit(`pushtest:${uid}`, 3, now);
        if (wait) { json({ error: 'Too many tests. Try again later.' }, 429, { 'Retry-After': String(wait) }); return; }
        if (!webPush.count(uid)) { json({ error: 'No device receives notifications yet.' }, 409); return; }
        const r = await webPush.sendToUser(uid, { title: i18n.t(i18n.langFor(auth.user), 'notify.test.title'), body: i18n.t(i18n.langFor(auth.user), 'notify.test.body'), tag: 'test', url: '/', ttlS: 60 });
        if (!r.sent) { json({ error: 'Not delivered' }, 502); return; }
        json({ sent: r.sent, total: r.total });
        return;
      }
      if (m === 'PUT' && path === 'push/events') {
        const b = body();
        if (!b || typeof b.key !== 'string' || typeof b.on !== 'boolean') { json({ error: 'key and on are required' }, 400); return; }
        try { json({ events: optIns(notify.setOptIn(auth.user, b.key, b.on)) }); } catch (err) { fail(err); }
        return;
      }
    }

    // Message inbox: browser sessions of non-guests only (account scope); API tokens and guests get nothing. Ids are message numbers of the caller's own rows.
    if (notify && (path === 'messages' || path === 'messages/read' || path.startsWith('messages/'))) {
      if (!need('account')) return;
      if (auth.kind !== 'session' || auth.user.role === 'guest') { json({ error: 'not allowed' }, 403); return; }
      const uid = auth.user.id;
      if (m === 'GET' && path === 'messages') { json({ messages: notify.messages(uid), unread: notify.unread(uid) }); return; }
      const mid = /^messages\/(\d{1,12})$/.exec(path);
      const ok = (m === 'POST' && path === 'messages/read') || (m === 'DELETE' && (path === 'messages' || mid));
      if (!ok) { json({ error: 'not found' }, 404); return; }
      const wait = hit(`msg:${uid}`, 60, Date.now());
      if (wait) { json({ error: 'Too many requests. Try again later.' }, 429, { 'Retry-After': String(wait) }); return; }
      if (m === 'POST') {
        const b = body();
        if (!b || Object.keys(b).some((k) => k !== 'id') || (b.id !== undefined && (typeof b.id !== 'string' || !/^\d{1,12}$/.test(b.id)))) { json({ error: 'body must be {} or {"id": "<message id>"}' }, 400); return; }
        if (b.id !== undefined && !notify.readMessages(uid, Number(b.id))) { json({ error: 'not found' }, 404); return; }
        if (b.id === undefined) notify.readMessages(uid);
        json({ unread: notify.unread(uid) });
        return;
      }
      if (mid && !notify.deleteMessages(uid, Number(mid[1]))) { json({ error: 'not found' }, 404); return; }
      if (!mid) notify.deleteMessages(uid);
      json({ unread: notify.unread(uid) });
      return;
    }

    if (path === 'view' && (m === 'GET' || m === 'PUT')) {
      if (!need('view')) return;
      const visible = (id) => { const f = panels.tile(id); return Boolean(f) && canSee(auth.user.role, f.tile.visibleTo); };
      if (m === 'GET') { const v = users.getView(auth.user.id); json({ items: v.items.filter((i) => visible(i.tileId)), start: v.start === 'me' ? 'me' : 'home' }); return; }
      const b = body();
      if (!b || !Array.isArray(b.items) || !b.items.every((i) => i && typeof i.tileId === 'string' && visible(i.tileId))) {
        json({ error: 'items must be a list of visible tile ids' }, 400);
        return;
      }
      try { json({ items: users.saveView(auth.user.id, b).items }); } catch (err) { json({ error: err.message }, 400); }
      return;
    }

    if (m === 'PUT' && path === 'view/start') {
      if (!need('view')) return;
      const b = body();
      try { json({ start: users.setStart(auth.user.id, b && b.start) }); } catch (err) { json({ error: err.message }, 400); }
      return;
    }

    // Chat: the kill switch answers 404 before any login check, so a switched-off chat is invisible.
    if (path === 'chat' || path.startsWith('chat/')) {
      if (!chat || !chat.enabled()) { json({ error: 'not found' }, 404); return; }
      if (!need('account')) return;
      if (auth.user.role === 'guest') { json({ error: 'not allowed' }, 403); return; }
      const fail = (err) => {
        if (!(err instanceof ChatError)) throw err;
        json({ error: err.message }, err.status, err.retryAfterSec ? { 'Retry-After': String(err.retryAfterSec) } : {});
      };
      const b = m === 'POST' ? (rawBody ? body() : {}) : {};
      if (m === 'POST' && !b) { json({ error: 'body must be a JSON object' }, 400); return; }
      try {
        if (m === 'GET' && path === 'chat') {
          if (!need('read')) return;
          json({ turns: chat.turns(auth.tokenId), suggestions: chat.suggestions({ auth, deps: chatDeps(auth) }), max: 300 });
          return;
        }
        if (m === 'POST' && path === 'chat/messages') {
          if (!need('read')) return;
          if (typeof b.text !== 'string') { json({ error: 'text is required' }, 400); return; }
          const wait = hit(`chat:${auth.user.id}`, 6, Date.now());
          if (wait) { json({ error: 'Too many messages. Try again in a minute.' }, 429, { 'Retry-After': String(wait) }); return; }
          json(await chat.ask({ auth, text: b.text, deps: chatDeps(auth) }));
          return;
        }
        if (m === 'POST' && path === 'chat/confirm') {
          if (!need('control')) return;
          json(await chat.confirm({ auth, id: b.id, deps: chatDeps(auth), ops: chatOps(auth) }));
          return;
        }
        if (m === 'POST' && path === 'chat/cancel') { json(chat.cancel({ auth, id: b.id })); return; }
        if (m === 'POST' && path === 'chat/clear') { chat.clear(auth.tokenId); json({ ok: true }); return; }
      } catch (err) { fail(err); return; }
    }

    // Schedules (time profiles) the admin showed in the app: list for read, temporary override for browser sessions only (no API tokens, no guests).
    // Handles are `sid`; an unknown, hidden or ineligible one answers the same 404.
    if (scheduleApp && (path === 'schedules' || /^schedules\/[^/]+\/override$/.test(path))) {
      const role = auth && auth.user.role;
      if (m === 'GET' && path === 'schedules') {
        if (!need('read')) return;
        if (role === 'guest') { json({ error: 'not allowed' }, 403); return; }
        json(scheduleApp.appList(role, Boolean(external)));
        return;
      }
      if ((m === 'PUT' || m === 'DELETE') && path !== 'schedules') {
        if (!need('control')) return;
        if (auth.kind !== 'session' || role === 'guest') { json({ error: 'not allowed' }, 403); return; }
        const wait = hit(`sched:${auth.user.id}`, 20, Date.now());
        if (wait) { json({ error: 'Too many changes. Try again later.' }, 429, { 'Retry-After': String(wait) }); return; }
        const b = m === 'PUT' ? body() : {};
        if (!b) { json({ error: 'body must be a JSON object' }, 400); return; }
        const sid = decodeURIComponent(path.split('/')[1]);
        try {
          json(m === 'PUT' ? scheduleApp.setOverride(role, sid, b, auth.user.name, Boolean(external)) : scheduleApp.clearOverride(role, sid, auth.user.name, Boolean(external)));
        } catch (err) {
          if (!(err instanceof ScheduleError)) throw err;
          json({ error: err.message, ...(err.status === 400 && err.code ? { code: err.code } : {}) }, err.status);
        }
        return;
      }
    }

    json({ error: 'not found' }, 404);
  };
}

module.exports = { createUserApi };
