'use strict';
// Sun & ventilation, ventilation phase L2 (docs/sunvent-vent-plan.md): PUT /vents, POST /vents/test, POST /vents/:id/rules, the page
// cards, the starter rules (three, always off), the quick pick and the browser code. Fake clock, in-memory DB, no device, no network.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { RuleStore } = require('../lib/rules/store');
const { validateRule } = require('../lib/rules/schema');
const { mockFields, dryRun } = require('../lib/rules/simulator');
const { checkRule } = require('../lib/ai/policy');
const i18n = require('../lib/core/i18n');
const { esc } = require('../lib/web/adminShell');
const { createClimateRoutes } = require('../lib/climate/routes');
const { mkVentWorld, at } = require('./fixtures/vent-world');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

(async () => {
  const w = mkVentWorld();
  const { climate, registry, db, bus, variables, clock } = w;
  i18n.init(db);
  const ruleStore = new RuleStore({ db, bus, now: () => clock.t });
  const groups = new Groups({ db, registry });
  const notify = new Notify({ db });
  Object.assign(climate, { ruleStore, groups, notify });
  // window actuators live on their own connector, so w.set() (a full sync of 'hm') leaves them alone
  const shutter = (d, name) => ({ deviceId: d, channelIndex: 1, field: 'level', capability: 'shutter', name, unit: '', room: 'Wintergarten', value: 0, available: true, attrs: {} });
  registry.sync('hmx', [
    shutter('S1', 'Fenster oben 1'), shutter('S2', 'Fenster oben 2'), shutter('B1', 'Fenster unten'),
    { deviceId: 'L1', channelIndex: 0, field: 'lockState', capability: 'lock', name: 'Haustuer', unit: '', room: 'Flur', value: 'LOCKED', available: true, attrs: {} },
    { deviceId: 'W1', channelIndex: 0, field: 'on', capability: 'switch', name: 'Lampe', unit: '', room: 'Flur', value: false, available: true, attrs: {} },
    { deviceId: 'ST', channelIndex: 0, field: 'storm', capability: 'signal', name: 'Sturm', unit: '', room: '', value: false, available: true, attrs: {} },
  ]);
  const hid = (d, f = 'level', ch = 1) => registry.idFor('hmx', d, ch, f);
  const [s1, s2, b1, lock, lamp] = [hid('S1'), hid('S2'), hid('B1'), hid('L1', 'lockState', 0), hid('W1', 'on', 0)];
  groups.save({ id: 'g-top', name: 'Oben', kind: 'shutter', members: [s1, s2] });
  groups.save({ id: 'g-lamps', name: 'Lampen', kind: 'switch', members: [lamp] });

  w.setup(null);
  const ids = w.ids();
  const cr = createClimateRoutes({ climate });
  const call = async (method, url, body) => {
    const out = {};
    const res = { writeHead() {}, end(t) { out.html = t; } };
    out.handled = await cr({ method }, res, { url, rawBody: typeof body === 'string' ? body : body === undefined ? '' : JSON.stringify(body), json: (d, s = 200) => { out.status = s; out.json = d; } });
    return out;
  };
  const dump = () => JSON.stringify(db.prepare("SELECT key, value FROM settings WHERE key <> 'ui' ORDER BY key").all());
  const area = { id: 'v', name: 'Wintergarten', roomEntityId: ids.room, homeVarId: 'home' };
  w.home(true);

  // ---------------------------------------------------------------- PUT /vents: 200, 400 with a path, nothing written on 400
  {
    const before = dump();
    const bad = async (body, why) => {
      const r = await call('PUT', '/api/v1/climate/sunvent/vents', body);
      assert.strictEqual(r.status, 400, why);
      assert.ok(typeof r.json.error === 'string' && typeof r.json.path === 'string', `${why}: error and path`);
      assert.strictEqual(dump(), before, `${why}: nothing written`);
      return r;
    };
    assert.strictEqual((await bad('{x', 'bad JSON')).json.path, '');
    assert.strictEqual((await bad({ vents: [{ ...area, bogus: 1 }] }, 'unknown key')).json.path, 'vents[0].bogus');
    assert.strictEqual((await bad({ vents: [{ ...area, roomEntityId: lamp }] }, 'wrong capability')).json.path, 'vents[0].roomEntityId');
    assert.strictEqual((await bad({ vents: [{ ...area, homeVarId: 'nope' }] }, 'unknown variable')).json.path, 'vents[0].homeVarId');
    await bad({ vents: [{ ...area, hotC: 99 }] }, 'range');
    await bad({ vents: [area, area] }, 'duplicate ids');
    await bad({ other: 1 }, 'unknown top-level key');
    const r = await call('PUT', '/api/v1/climate/sunvent/vents', { vents: [area] });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.strictEqual(r.json.vent.settings.vents[0].id, 'v');
    assert.strictEqual(r.json.vent.items[0].id, 'v');
    assert.ok(registry.idFor('climate', 'vent:v', 0, 'top'), 'the entities exist after the save');
  }

  // ---------------------------------------------------------------- probe: pure, de/en text
  {
    const before = dump();
    const n = w.pubs.n;
    const probe = (b) => call('POST', '/api/v1/climate/sunvent/vents/test', b);
    let r = await probe({ vent: 'v', rIn: 29, rOut: 15, presence: 'home' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.ok(r.json.allowed === true && r.json.level >= 2 && r.json.text.length > 10, 'warm room, cool outside: windows open');
    r = await probe({ vent: 'v', rIn: 29, rOut: 15, presence: 'home', rain: true });
    assert.deepStrictEqual([r.json.allowed, r.json.level, r.json.key], [false, 0, 'rain']);
    r = await probe({ rIn: 29, rOut: 15, presence: 'unknown' });
    assert.deepStrictEqual([r.json.allowed, r.json.key], [false, 'presenceUnknown'], 'unknown presence closes');
    r = await probe({ rIn: 29, rOut: 15, presence: 'home', rain: null });
    assert.strictEqual(r.json.key, 'rainUnknown');
    assert.strictEqual((await probe({ rIn: 29, rOut: 15, presence: 'home', pause: true })).json.key, 'pause');
    for (const l of ['de', 'en']) {
      i18n.setHousehold(l);
      const t = (await probe({ rIn: 29, rOut: 15, presence: 'home' })).json.text;
      assert.ok(/\d/.test(t) && !/[{}]/.test(t), `${l}: text with numbers, no placeholder left`);
    }
    i18n.setHousehold('de');
    for (const b of [{ vent: 'zz' }, { rIn: 'x' }, { rain: 'yes' }, { presence: 'maybe' }, { pause: 1 }, { bogus: 1 }, []]) assert.strictEqual((await probe(b)).status, 400, JSON.stringify(b));
    assert.strictEqual(dump(), before, 'the probe stores nothing');
    assert.strictEqual(w.pubs.n, n, 'and publishes nothing');
  }

  // ---------------------------------------------------------------- the page: cards, help, no storm / frost, no inline script
  const index = i18n.readModuleJson('help-index.mjs');
  const cats = { de: i18n.readModuleJson('i18n-de.mjs'), en: i18n.readModuleJson('i18n-en.mjs') };
  {
    const pages = {};
    for (const l of ['de', 'en']) {
      i18n.setHousehold(l);
      const h = (await call('GET', '/ventilation')).html;
      for (const x of ['id="sv-vent-head"', 'data-help="sunvent.vent"', 'id="sv-vent-add"', 'id="sv-vent-missing"', 'id="sv-vents"']) assert.ok(h.includes(x), `${l}: ${x}`);
      assert.ok(h.indexOf('id="sv-vents"') < h.indexOf('id="sv-sim"'), `${l}: vents before the simulator`);
      assert.ok(!/Sturm|Frost|storm|frost/i.test(h.replace(/<style>[\s\S]*?<\/style>/, '')), `${l}: no storm or frost`);
      assert.ok(!/<script(?![^>]*src=)[^>]*>/.test(h), `${l}: no inline script`);
      for (const c of h.split('<section class="card"').slice(1)) { const m = /data-help="([^"]*)"/.exec(c.split('</section>')[0]); assert.ok(m && index[m[1]], `${l}: known help id`); }
      assert.ok(h.includes(esc(i18n.t(l, 'sunvent.vent.head.title'))), `${l}: card title`);
      pages[l] = h;
    }
    i18n.setHousehold('de');
    assert.notStrictEqual(pages.de, pages.en);
    // missing: no detector and a variable -> fine; none of both -> presence; never storm / frost
    const v = (await call('GET', '/api/v1/climate/sunvent')).json.vent;
    assert.ok(!v.missing.some((k) => /storm|frost|sturm/i.test(k)));
    await call('PUT', '/api/v1/climate/sunvent/vents', { vents: [{ ...area, homeVarId: null }] });
    assert.ok((await call('GET', '/api/v1/climate/sunvent')).json.vent.missing.includes('presence'), 'no variable and no detector: said so');
    await call('PUT', '/api/v1/climate/sunvent/vents', { vents: [area] });
  }

  // ---------------------------------------------------------------- starter rules: 404, 400 (nothing saved), 409, the three rules
  const post = (id, b) => call('POST', `/api/v1/climate/sunvent/vents/${id}/rules`, b);
  const top = [s1, s2];
  const body = { topEntityIds: top, bottomEntityIds: [b1], positions: { topClosed: 100, topHalf: 40, topOpen: 0, bottomClosed: 100, bottomOpen: 0 } };
  const vid = (f) => registry.idFor('climate', 'vent:v', 0, f);
  {
    const n0 = ruleStore.list().length;
    assert.strictEqual((await post('nope', body)).status, 404, 'unknown area');
    assert.strictEqual((await call('POST', '/api/v1/climate/sunvent/vents/v/rules', '{x')).status, 400);
    assert.strictEqual((await call('POST', '/api/v1/climate/sunvent/vents/v/rules', '[]')).status, 400);
    const cases = {
      lock: { ...body, topEntityIds: [lock] }, lockAmong: { ...body, topEntityIds: [s1, lock] }, lamp: { ...body, topEntityIds: [lamp] }, switchGroup: { ...body, topEntityIds: ['g-lamps'] },
      lockBottom: { ...body, bottomEntityIds: [lock] }, noTop: { ...body, topEntityIds: [] }, unknown: { ...body, topEntityIds: ['zz'] }, both: { ...body, bottomEntityIds: [s1] },
      noPos: { ...body, positions: { topClosed: 100, topHalf: 40 } }, range: { ...body, positions: { ...body.positions, topHalf: 120 } }, extraPos: { ...body, positions: { ...body.positions, bogus: 1 } },
      same: { ...body, positions: { ...body.positions, topOpen: 100 } }, noBottomPos: { ...body, positions: { topClosed: 100, topHalf: 40, topOpen: 0 } },
      opt: { ...body, options: { storm: 'yes' } }, optKey: { ...body, options: { frost: true } }, extra: { ...body, extra: 1 },
    };
    for (const [k, b] of Object.entries(cases)) {
      const r = await post('v', b);
      assert.strictEqual(r.status, 400, k);
      assert.ok(typeof r.json.error === 'string' && 'path' in r.json, `${k}: error with path`);
    }
    assert.strictEqual(ruleStore.list().length, n0, 'a 400 saves nothing');
  }
  const dep = { registry, variables, groups, calendar: w.calendar, notify };
  let safety;
  {
    const r = await post('v', { ...body, options: { storm: true } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.deepStrictEqual(r.json.rules.map((x) => x.id), ['sunvent-vent-v-top', 'sunvent-vent-v-bottom', 'sunvent-vent-v-safety']);
    assert.deepStrictEqual(r.json.notes, ['stormMissing'], 'storm asked for, no warning entity: said so');
    const [rt, rb, rs] = r.json.rules.map((x) => ruleStore.get(x.id));
    safety = rs;
    for (const x of [rt, rb, rs]) {
      assert.ok(validateRule(x, dep).ok, `${x.id} valid`);
      assert.strictEqual(x.enabled, false, 'created switched off');
      assert.strictEqual(x.cooldownSeconds, 0);
      assert.strictEqual(x.category, 'Sonne & Lüften');
      assert.ok(!JSON.stringify(x).includes('"op":"!="'), `${x.id}: no !=`);
      assert.ok(x.note.length > 10);
    }
    assert.deepStrictEqual([rt.respectOverride, rb.respectOverride, rs.respectOverride], [true, true, false], 'the safety rule is not skipped under a manual lock');
    assert.deepStrictEqual(rt.triggers, [{ type: 'event', entityId: vid('top') }]);
    assert.deepStrictEqual(rt.branches.map((b) => [b.conditions[0].value, b.actions.map((a) => a.level)]), [[0, [100, 100]], [50, [40, 40]], [100, [0, 0]]], 'top 0/50/100');
    assert.deepStrictEqual(rb.branches.map((b) => [b.conditions[0].value, b.actions.map((a) => [a.entityId, a.level])]), [[0, [[b1, 100]]], [100, [[b1, 0]]]]);
    assert.deepStrictEqual(rs.triggers, [{ type: 'event', entityId: vid('allowed') }, { type: 'time', mode: 'interval', everyMin: 10 }], 'allowed changes + 10 minute check');
    assert.strictEqual(rs.branches.length, 1);
    assert.deepStrictEqual(rs.branches[0].actions.map((a) => [a.entityId, a.level]), [[s1, 100], [s2, 100], [b1, 100]], 'closes every window');
    assert.strictEqual((await post('v', body)).status, 409, 'again: exists');
    assert.strictEqual(ruleStore.list().filter((x) => x.id.startsWith('sunvent-vent-')).length, 3);
  }
  // no lower windows, no re-check, a group on top, a warning entity: two rules; storm branch + trigger
  {
    for (const x of ['top', 'bottom', 'safety']) ruleStore.delete(`sunvent-vent-v-${x}`);
    const st = hid('ST', 'storm', 0);
    climate.warnerEntity = (k) => (k === 'storm' ? st : null);
    const r = await post('v', { topEntityIds: ['g-top'], positions: { topClosed: 0, topHalf: 60, topOpen: 100 }, options: { storm: true, recheck: false } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.deepStrictEqual([r.json.rules.map((x) => x.id), r.json.notes], [['sunvent-vent-v-top', 'sunvent-vent-v-safety'], []]);
    const rt = ruleStore.get('sunvent-vent-v-top');
    const rs = ruleStore.get('sunvent-vent-v-safety');
    assert.deepStrictEqual([rt.branches[0].conditions[0].entityId, rt.branches[0].actions.length], [st, 0], 'storm on: first branch, no action');
    assert.deepStrictEqual(rs.triggers, [{ type: 'event', entityId: vid('allowed') }, { type: 'event', entityId: st }], 'no interval trigger');
    assert.ok(rs.branches[0].conditions[1].conditions.every((c) => c.op === '>'), 'closed = 0 and open = 100: "not closed" is above 0 (any window of the group)');
    assert.deepStrictEqual(rs.branches[0].conditions[0].conditions.map((c) => [c.entityId, c.value, c.combine || null]), [[vid('allowed'), false, null], [st, true, 'OR']]);
    delete climate.warnerEntity;
    for (const x of ['top', 'safety']) ruleStore.delete(`sunvent-vent-v-${x}`);
  }
  // rule simulation of the safety rule (the one from the first run, rebuilt)
  {
    const r = await post('v', body);
    assert.strictEqual(r.status, 200);
    const rule = ruleStore.get('sunvent-vent-v-safety');
    const ms = at(6, 21, 12);
    const sim = (allowed, pos) => dryRun(rule, { ...w.calendar.context(ms), fields: mockFields(rule).filter((f) => f.key === vid('allowed') || f.key === s1).map((f) => (f.key === s1 ? { ...f, kind: 'number', value: pos } : { ...f, kind: 'boolean', value: allowed })), time: '12:00', variables: {}, nowMs: ms });
    let s = sim(false, 0.5);
    assert.deepStrictEqual([s.fired, s.actions.length], [true, 3], 'locked and a window open: close all');
    s = sim(false, 1);
    assert.strictEqual(s.actions.length, 0, 'locked but already closed: nothing');
    s = sim(true, 0.5);
    assert.strictEqual(s.actions.length, 0, 'allowed: nothing');
    for (const x of ['top', 'bottom', 'safety']) ruleStore.delete(`sunvent-vent-v-${x}`);
  }

  // ---------------------------------------------------------------- rules menu: quick pick and condition value
  {
    const m = await import('../lib/web/admin-static/rules-model.mjs');
    const e = (o) => ({ id: 'x', connector: 'climate', deviceId: 'vent:v', field: 'top', capability: 'measurement', name: 'Lüftung: Fenster oben', alias: null, ...o });
    const picks = m.sunventPicks([e({ id: 't' }), e({ id: 'b', field: 'bottom', name: 'Lüftung: Fenster unten' }), e({ id: 'a', field: 'allowed', capability: 'signal', name: 'Lüftung: erlaubt' })]);
    assert.deepStrictEqual(picks.map((p) => p.field).sort(), ['allowed', 'bottom', 'top']);
    for (const bad of [{ capability: 'signal' }, { field: 'allowed', capability: 'measurement' }, { field: 'level' }, { connector: 'hm' }, { deviceId: 'zone:v' }, { deviceId: null }]) assert.deepStrictEqual(m.sunventPicks([e(bad)]), [], `refused ${JSON.stringify(bad)}`);
    assert.strictEqual(m.itemFromSunvent('conditions', { id: 'a', field: 'allowed' }).value, true, 'allowed = on');
    assert.strictEqual(m.itemFromSunvent('conditions', { id: 't', field: 'top' }).value, 0);
    assert.strictEqual(m.itemFromSunvent('conditions', { id: 's', field: 'useSun' }).value, true);
    assert.strictEqual(m.itemFromSunvent('actions', { id: 'a', field: 'allowed' }), null);
    assert.deepStrictEqual(m.itemFromSunvent('triggers', { id: 'a', field: 'allowed' }), { type: 'event', entityId: 'a' });
  }

  // ---------------------------------------------------------------- an AI draft may not touch the pause switch
  {
    const errs = checkRule({ branches: [{ actions: [{ type: 'variable', varId: 'climate-pause-vent-v' }] }] }, 'rule', dep);
    assert.ok(errs.some((x) => /pause/.test(x.message)), 'the ventilation pause variable is closed to AI drafts');
  }

  // ---------------------------------------------------------------- browser code and the catalogue
  {
    const mjs = read('lib/web/admin-static/sunvent.mjs');
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/.test(mjs), 'no innerHTML');
    assert.ok(!/fetch\(/.test(mjs), 'only the shared api helper');
    assert.ok(!/\/api\/v1\/(entities\/[^'`]*\/command|rules|scenes)/.test(mjs), 'no command, rule or scene call');
    assert.ok(mjs.search(/^const ventCards = new Map\(/m) >= 0 && mjs.search(/^const ventCards = new Map\(/m) < mjs.search(/^const sim = initSim\(/m), 'ventCards before initSim');
    assert.ok(!fs.existsSync(path.join(__dirname, '..', 'lib/web/admin-static/sunvent-vent.mjs')), 'no new module without the owner approving the test line');
    for (const f of ['lib/climate/sunventRules.js', 'lib/web/admin-static/sunvent.mjs', 'lib/climate/pages.js', 'lib/climate/sunventText.js']) assert.ok(!/arbiter/i.test(read(f)), `${f}: no arbiter`);
    const keys = new Set([...mjs.matchAll(/\bt\('([\w.]+)'/g)].map((m) => m[1]));
    const dyn = (prefix, list) => list.forEach((x) => keys.add(`${prefix}${x}`));
    dyn('sunvent.vent.chip.', ['closed', 'half', 'open', 'both', 'locked', 'pause', 'changes']);
    dyn('sunvent.vent.now.presence.', ['home', 'away', 'unknown']);
    dyn('sunvent.vent.coolMode.', ['auto', 'on', 'off']);
    dyn('sunvent.vent.test.rain.', ['none', 'no', 'yes', 'unknown']);
    dyn('sunvent.vent.test.presence.', ['home', 'away', 'unknown']);
    dyn('sunvent.vent.dlg.pos.', ['topClosed', 'topHalf', 'topOpen', 'bottomClosed', 'bottomOpen']);
    dyn('sunvent.vent.dlg.pick.', ['top', 'bottom']);
    dyn('sunvent.vent.dlg.', ['stormMissing']);
    dyn('sunvent.vent.missing.', ['none', 'room', 'outdoor', 'forecast', 'location', 'presence']);
    dyn('sunvent.vent.test.', ['pause', 'night', 'cooling']);
    dyn('climate.sunvent.vent.rule.', ['category', 'name.top', 'name.bottom', 'name.safety', 'note.top', 'note.bottom', 'note.safety', 'branch.warn', 'branch.closed', 'branch.half', 'branch.open', 'branch.safety']);
    for (const k of ['head.title', 'intro', 'add', 'empty']) keys.add(`sunvent.vent.${k}`);
    for (const k of ['sunvent.vent', 'sunvent.ventRules']) { assert.strictEqual(index[k].page, '/sunvent', k); for (const p of ['title', 'short', 'long']) keys.add(`help.${k}.${p}`); }
    for (const k of Object.keys(cats.de).filter((x) => /^sunvent\.vent\./.test(x))) keys.add(k);
    assert.ok(keys.size > 80, 'many ventilation keys');
    for (const k of keys) {
      for (const l of ['de', 'en']) assert.ok(typeof cats[l][k] === 'string' && cats[l][k].trim(), `${l} ${k} missing`);
      assert.notStrictEqual(cats.de[k], cats.en[k], `${k}: de equals en`);
      assert.ok(!/Entity|Release|Override/.test(cats.de[k] + cats.en[k]), `${k}: forbidden word`);
      assert.strictEqual([...cats.de[k].matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(), [...cats.en[k].matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(), `${k}: placeholders`);
    }
    for (const l of ['de', 'en']) assert.ok(/gesperrt|dauerhaft|closed for good|permanently|for good/.test(cats[l]['sunvent.vent.missing.presence']), `${l}: the missing-presence hint says the ventilation stays closed`);
    const lines = (k) => cats.de[k].split('\n').length;
    assert.ok(lines('help.sunvent.vent.long') <= 6 && lines('help.sunvent.ventRules.long') <= 6);
  }

  // ---------------------------------------------------------------- the real admin server: 401 with a password
  {
    const { createAuth } = require('../lib/web/auth');
    const { createAdminServer } = require('../lib/web/admin');
    const adb = openDb(':memory:');
    const abus = new EventEmitter();
    let reached = 0;
    const server = createAdminServer({ registry: new Registry({ db: adb, bus: abus }), bus: abus, getStatus: () => ({}), arbiter: { command: async () => ({}) }, auth: createAuth({ db: adb }), captureFile: null, routes: [async (req, res, c) => { if (c.url.startsWith('/api/v1/climate/sunvent')) reached++; return cr(req, res, c); }] });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const hreq = (method, p, b) => new Promise((resolve, reject) => { const q = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers: { 'Content-Type': 'application/json' } }, (res) => { let d = ''; res.on('data', (x) => { d += x; }); res.on('end', () => resolve({ status: res.statusCode, body: d })); }); q.on('error', reject); q.end(b); });
    await hreq('POST', '/api/v1/auth/password', JSON.stringify({ password: 'longenough', password2: 'longenough' }));
    await hreq('POST', '/api/v1/auth/confirm', '{}');
    reached = 0;
    assert.strictEqual((await hreq('PUT', '/api/v1/climate/sunvent/vents', JSON.stringify({ vents: [] }))).status, 401);
    assert.strictEqual((await hreq('POST', '/api/v1/climate/sunvent/vents/test', '{}')).status, 401);
    assert.strictEqual((await hreq('POST', '/api/v1/climate/sunvent/vents/v/rules', JSON.stringify(body))).status, 401);
    assert.strictEqual(reached, 0, 'no route reached without a session');
    server.close();
  }

  console.log('sunvent-vent-routes: ok');
})().catch((e) => { console.error(e); process.exit(1); });
