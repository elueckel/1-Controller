'use strict';
// /climate dashboard: tabs, overview cards, decision log, 24 h curve, hints; going live stays out of reach of the page (fake registry, fake clock).
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables } = require('../lib/core/variables');
const { RuleStore } = require('../lib/rules/store');
const { zonedMs } = require('../lib/core/time');
const { Climate, hints } = require('../lib/climate/climate');
const { createClimateRoutes } = require('../lib/climate/routes');
const { statusText } = require('../lib/climate/text');
const i18n = require('../lib/core/i18n');
const { esc } = require('../lib/web/adminShell');

const TZ = 'Europe/Berlin';
const MIN = 60000;

(async () => {
  const clock = { t: zonedMs({ year: 2026, month: 1, day: 12 }, 10 * 60, TZ) };
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus, now: () => clock.t });
  const calendar = new Calendar({ db, now: () => clock.t });
  const variables = new Variables({ db, bus });
  const ruleStore = new RuleStore({ db, bus, now: () => clock.t });
  const th = (sp, tc) => ({ deviceId: 'H1', channelIndex: 0, field: 'setPointTemperature', capability: 'setpoint', name: 'Heating', unit: '°C', value: sp, available: true, attrs: { minTemperature: 5, maxTemperature: 30, actualTemperature: tc } });
  const ref = (v) => registry.sync('hm', [{ deviceId: 'T1', channelIndex: 0, field: 'temperature', capability: 'temperature', name: 'Ref', unit: '°C', value: v, available: true, attrs: {} }]);
  registry.sync('hm', [th(21, 21)]); ref(21);
  const sp = registry.idFor('hm', 'H1', 0, 'setPointTemperature');
  const rid = registry.idFor('hm', 'T1', 0, 'temperature');
  let commands = 0;
  const arbiter = new Arbiter({ db, bus, registry, getTimeZone: () => TZ, now: () => clock.t, send: async () => { commands++; return { path: '/p' }; } });
  const realCommand = arbiter.command.bind(arbiter);
  arbiter.command = (...a) => { commands++; return realCommand(...a); };
  const climate = new Climate({ db, bus, registry, calendar, variables, ruleStore, arbiter, publish: (i, o) => registry.sync('climate', i, o), now: () => clock.t });
  const cr = createClimateRoutes({ climate });
  const croute = async (method, url, body) => {
    const out = {};
    const res = { writeHead() {}, end(t) { out.html = t; } };
    out.handled = await cr({ method }, res, { url, rawBody: body === undefined ? '' : JSON.stringify(body), json: (d, s = 200) => { out.status = s; out.json = d; } });
    return out;
  };
  const page = async (l) => { i18n.setHousehold(l); return (await croute('GET', '/climate')).html; };

  // no zones: empty state, no curve, tabs and exactly one unchecked live switch
  for (const l of ['de', 'en']) {
    const h = await page(l);
    assert.ok(h.includes('role="tablist"'), `${l}: tablist`);
    for (const k of ['overview', 'zones', 'weather', 'settings']) {
      assert.ok(h.includes(`id="tab-${k}"`) && h.includes(`id="panel-${k}"`), `${l}: tab and panel ${k}`);
      assert.ok(h.includes(esc(i18n.t(l, `climate.dash.tab.${k}`))), `${l}: tab label ${k}`);
    }
    assert.ok(h.includes(esc(i18n.t(l, 'climate.dash.overview.empty'))) && !h.includes('<svg class="chart') && !h.includes('class="zcard"'), `${l}: empty state without a curve`);
    assert.strictEqual(h.split('id="g-enabled"').length - 1, 1, `${l}: exactly one live switch`);
    assert.ok(!/<input type="checkbox" id="g-enabled"[^>]* checked/.test(h), `${l}: live switch off by default`);
    assert.ok(h.includes('href="#tab=settings"') && !/<a [^>]*go-live[^>]*data-/.test(h), `${l}: go-live is only a link to the settings tab`);
  }
  assert.notStrictEqual(await page('de'), await page('en'));

  // modeBody sends the mode and nothing else
  const mjs = await import(pathToFileURL(path.join(__dirname, '../lib/web/admin-static/climate.mjs')).href);
  for (const m of ['comfort', 'eco', 'away']) assert.deepStrictEqual(Object.keys(mjs.modeBody(m)), ['mode']);

  // a zone (name with markup), ticks every minute
  climate.zoneApi().save({ ...climate.validateZone({ name: '<b>Wohnzimmer</b>', setpointEntityIds: [sp], reference: { entityId: rid } }), id: 'z1' });
  const step = async (n) => { for (let i = 0; i < n; i++) { clock.t += MIN; climate.tick(); await climate.settle(); } };
  climate.tick(); await climate.settle();
  await step(12);
  let dash = climate.dashboard();
  assert.ok(dash.log.length >= 1 && dash.log.length <= 50, 'log has the first decision');
  assert.strictEqual(dash.log.filter((e) => e.zoneId === 'z1').length, dash.log.length);
  const n0 = dash.log.length;
  await step(10);
  assert.strictEqual(climate.dashboard().log.length, n0, 'no new entry while target and status stay the same');
  assert.ok(dash.curves.z1.length >= 2 && dash.curves.z1.length <= 288, 'curve samples every 5 minutes');
  assert.ok(dash.curves.z1.every((p, i, a) => i === 0 || p.t - a[i - 1].t >= 5 * MIN));
  assert.deepStrictEqual(Object.keys(dash.curves.z1[0]).sort(), ['ref', 't', 'target', 'thermo']);

  for (const l of ['de', 'en']) {
    const h = await page(l);
    assert.ok(h.includes('<svg'), `${l}: curve svg after ticks`);
    assert.ok(h.includes('&lt;b&gt;Wohnzimmer&lt;/b&gt;') && !h.includes('<b>Wohnzimmer</b>'), `${l}: zone name escaped`);
    assert.ok(h.includes('id="c-overview" data-help="climate.overview"') && h.includes('id="c-log" data-help="climate.log"'));
    const e = climate.dashboard().log[climate.dashboard().log.length - 1];
    assert.strictEqual(e.statusText, statusText({ key: 'wouldSet', p: { target: e.target } }, l, TZ), `${l}: log in the household language`);
    assert.ok(h.includes(esc(e.statusText)), `${l}: log entry on the page`);
  }
  assert.notStrictEqual((await page('de'), climate.dashboard().log[0].statusText), (await page('en'), climate.dashboard().log[0].statusText));

  // hints: pure function and the stove case through the controller
  assert.deepStrictEqual(hints({ zones: [], outdoorSet: false }), [{ key: 'noOutdoor', p: {} }]);
  assert.deepStrictEqual(hints({ zones: [], outdoorSet: true }), []);
  const z = { name: 'Z', warnings: ['x'], decision: 'unavailable', stove: { suspected: true }, refInfo: { diffK: 3 }, learnLead: true, leadMin: 0, lead: { needOutdoor: false, source: 'manual', n: 2, need: 5 } };
  assert.deepStrictEqual(hints({ zones: [z], outdoorSet: true }).map((h) => h.key), ['auto', 'unavailable', 'stove', 'learning', 'leadCap0']);
  assert.deepStrictEqual(hints({ zones: [{ ...z, warnings: [], decision: '', stove: null, lead: { needOutdoor: true } }], outdoorSet: true }).map((h) => h.key), ['learnOutdoor', 'leadCap0']);
  assert.ok(climate.dashboard().hints.some((h) => h.key === 'noOutdoor'), 'no outdoor source chosen');
  registry.sync('hm', [th(21, 24)]); ref(21);
  await step(2);
  assert.ok(climate.dashboard().hints.some((h) => h.key === 'stove' && h.p.k === 3), 'stove suspicion shows as a hint');
  const hh = await page('de');
  assert.ok(hh.includes(esc(i18n.t('de', 'climate.dash.hint.noOutdoor'))));
  {
    // weather source picker: groups come from the server as data-groups
    const tag = /<select id="in-outdoorTemperature"[^>]*>/.exec(hh)[0];
    assert.ok(/data-input="outdoorTemperature"/.test(tag) && /data-cap="temperature"/.test(tag) && /data-value="/.test(tag));
    const raw = /data-groups="([^"]*)"/.exec(tag)[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    const groups = JSON.parse(raw);
    const other = groups.find((g) => g.source === 'other');
    assert.ok(other && other.options.some((o) => o.id === rid && o.value === 21), 'hm sensor offered under other with its value');
    assert.ok(groups.every((g) => g.options.every((o) => registry.get(o.id).connector !== 'climate')), 'no climate connector option');
  }

  // log ring is capped at 50
  for (let i = 0; i < 70; i++) { climate.dlog.unshift({ at: clock.t, zoneId: 'z1', name: 'n', target: 20, why: null, statusWhy: { key: 'set', p: {} } }); }
  climate._dash({ id: 'z1', name: 'n', setpoints: {} }, { target: 5, why: null }, { key: 'wouldSet', p: { target: 5 } }, {}, null, clock.t);
  assert.strictEqual(climate.dlog.length, 50);

  // DENY: loading the page or the API never changes enabled and never sends a command
  const before = commands;
  await croute('GET', '/climate'); await croute('GET', '/api/v1/climate');
  assert.strictEqual(climate.settings().enabled, false, 'still dry run');
  assert.strictEqual(commands, before, 'no arbiter command from page or API loads');
  assert.strictEqual(commands, 0, 'dry run: no command at all');

  console.log('climate-dashboard: ok');
})().catch((e) => { console.error(e); process.exit(1); });
