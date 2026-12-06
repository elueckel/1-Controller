'use strict';
// /quick page, pure client model (lib/web/admin-static/quick-model.mjs): routes, form <-> params round trip, error path -> step, step progress.
// Plus the server-rendered markup (cards, chip-field shells) and source guards of quick.mjs.
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

(async () => {
  const m = await import(pathToFileURL(path.join(__dirname, '../lib/web/admin-static/quick-model.mjs')).href);

  // routes: junk goes to the list; every route survives a round trip
  for (const [h, r] of [['', { view: 'list' }], ['#', { view: 'list' }], ['#x', { view: 'list' }], ['#new', { view: 'new' }], ['#new=stairs', { view: 'wizard', kind: 'stairs' }], ['#new=appliances', { view: 'wizard', kind: 'appliances' }],
    ['#new=nope', { view: 'list' }], ['#new=', { view: 'list' }], ['#edit=0123abcd', { view: 'edit', id: '0123abcd' }], ['#edit=0123ABCD', { view: 'list' }], ['#edit=../../x', { view: 'list' }], ['#edit=', { view: 'list' }],
    ['#new=stairs&x=1', { view: 'list' }], ['#=', { view: 'list' }], ['#edit=0123abcd0', { view: 'list' }], [undefined, { view: 'list' }], [null, { view: 'list' }]]) assert.deepStrictEqual(m.parseRoute(h), r, String(h));
  for (const h of ['', '#new', '#new=stairs', '#new=button', '#new=brightness', '#new=appliances', '#edit=0123abcd']) { const r = m.parseRoute(h); assert.strictEqual(m.routeHash(r.view, r), h, h); }
  assert.strictEqual(m.routeHash('edit', { id: 'zz' }), '');
  assert.strictEqual(m.routeHash('wizard', { kind: 'lock' }), '');

  // toParams(toForm(p)) round trip per kind (the API params object is the fixed point)
  const P = {
    stairs: [{ name: 'Flur', sensorIds: ['a'], buttonIds: ['b'], lampIds: ['l'], minutes: 3, keepOn: true, dark: { mode: 'lux', luxEntityId: 'x', luxBelow: 30 }, window: { from: '06:00', to: '23:00' }, dimLevel: 80, respectOverride: true },
      { name: 'F', sensorIds: ['a'], buttonIds: [], lampIds: ['l'], minutes: 1, keepOn: false, dark: { mode: 'sun', sunBelowDeg: 0 }, window: null, dimLevel: 100, respectOverride: false },
      { name: 'F', sensorIds: ['a'], buttonIds: [], lampIds: ['l'], minutes: 1, keepOn: false, dark: { mode: 'none' }, window: null, dimLevel: 100, respectOverride: true }],
    button: [{ name: 'T', buttonId: 'b', lampIds: ['l', 'g'], mode: 'toggle', level: 100, respectOverride: false }],
    brightness: [{ name: 'D', sensorId: 's', onBelow: 50, offAbove: 400, dwellMin: 5, lampIds: ['l'], level: 100, window: { from: '17:00', to: '23:00' }, respectOverride: false, restartGuard: true }, { name: 'D', sensorId: 's', onBelow: 50, offAbove: 400, dwellMin: 5, lampIds: ['l'], level: 100, window: null, respectOverride: false, restartGuard: true }],
  };
  for (const [kind, list] of Object.entries(P)) for (const p of list) assert.deepStrictEqual(m.toParams(kind, m.toForm(p)), p, kind);
  // every form field of a kind is known to FIELDS and the reverse
  for (const [kind, list] of Object.entries(P)) { const f = Object.keys(m.toForm(list[0])); for (const k of Object.keys(m.FIELDS[kind])) assert.ok(f.includes(k), `${kind}.${k} present in toForm`); }

  // error path -> step: every path the builders can produce
  const KIND_PATHS = { stairs: ['name', 'sensorIds', 'sensorIds[0]', 'buttonIds', 'buttonIds[1]', 'lampIds', 'lampIds[2]', 'minutes', 'keepOn', 'dark.mode', 'dark.luxEntityId', 'dark.luxBelow', 'dark.sunBelowDeg', 'window', 'dimLevel', 'respectOverride'],
    button: ['name', 'buttonId', 'lampIds', 'lampIds[0]', 'mode', 'level', 'respectOverride'], brightness: ['name', 'sensorId', 'onBelow', 'offAbove', 'dwellMin', 'lampIds', 'level', 'window', 'respectOverride', 'restartGuard'] };
  const src = fs.readFileSync(path.join(__dirname, '../lib/rules/quick.js'), 'utf8');
  for (const [kind, paths] of Object.entries(KIND_PATHS)) for (const p of paths) {
    const head = p.split(/[.[]/)[0];
    assert.ok(src.includes(`'${head}'`) || src.includes(`'${p}'`), `${p} is a real builder path`);
    assert.ok(m.STEPS.includes(m.stepOf(p)), `${kind} ${p}`);
  }
  const want = { sensorIds: 'trigger', 'sensorIds[0]': 'trigger', buttonIds: 'trigger', buttonId: 'trigger', sensorId: 'trigger', lampIds: 'target', 'lampIds[3]': 'target', dimLevel: 'target', level: 'target', minutes: 'when', keepOn: 'when', 'dark.mode': 'when', 'dark.luxEntityId': 'when',
    'dark.luxBelow': 'when', 'dark.sunBelowDeg': 'when', window: 'when', mode: 'when', onBelow: 'when', offAbove: 'when', dwellMin: 'when', respectOverride: 'when', restartGuard: 'when', name: 'review', kind: 'purpose', '': 'review', undefined: 'review', 'zz.yy': 'review' };
  for (const [p, s] of Object.entries(want)) assert.strictEqual(m.stepOf(p === 'undefined' ? undefined : p), s, p);

  // hasDim: dimmer, colour and dimmer groups count, a plain switch does not
  const lamps = [{ id: 's1', capability: 'switch' }, { id: 'd1', capability: 'dimmer' }, { id: 'c1', capability: 'colour' }, { id: 'g1', capability: 'dimmer' }, { id: 'g2', capability: 'switch' }];
  assert.deepStrictEqual([m.hasDim([], lamps), m.hasDim(['s1'], lamps), m.hasDim(['s1', 'd1'], lamps), m.hasDim(['c1'], lamps), m.hasDim(['g1'], lamps), m.hasDim(['g2'], lamps), m.hasDim(['gone'], lamps), m.hasDim(undefined, lamps)], [false, false, true, true, true, false, false, false]);

  // stepsDone: purpose always; review only with a passing preview
  assert.deepStrictEqual(m.stepsDone('stairs', {}), [true, false, false, false, false]);
  assert.deepStrictEqual(m.stepsDone('stairs', { sensorIds: ['a'], lampIds: ['l'], minutes: 3 }), [true, true, true, true, false]);
  assert.deepStrictEqual(m.stepsDone('stairs', { sensorIds: ['a'], lampIds: ['l'], minutes: 3 }, true), [true, true, true, true, true]);
  assert.deepStrictEqual(m.stepsDone('stairs', { sensorIds: ['a'], lampIds: [], minutes: 3 }, true), [true, true, false, false, false]);
  assert.deepStrictEqual(m.stepsDone('stairs', { sensorIds: ['a'], lampIds: ['l'], minutes: 0 }), [true, true, true, false, false]);
  assert.deepStrictEqual(m.stepsDone('button', { buttonId: 'b', lampIds: ['l'], mode: 'toggle' }), [true, true, true, true, false]);
  assert.deepStrictEqual(m.stepsDone('button', { buttonId: 'b', lampIds: ['l'], mode: 'x' }), [true, true, true, false, false]);
  assert.deepStrictEqual(m.stepsDone('brightness', { sensorId: 's', lampIds: ['l'], onBelow: 50, offAbove: 400 }, true), [true, true, true, true, true]);
  assert.deepStrictEqual(m.stepsDone('brightness', { sensorId: 's', lampIds: ['l'], onBelow: 400, offAbove: 50 }, true), [true, true, true, false, false]);
  assert.deepStrictEqual(m.stepsDone('nope', {}), [true, false, false, false, false]);

  // purposes: five, unique keys, lighting is a link to its own page, the others name a wizard kind; no lock or shutter anywhere
  assert.deepStrictEqual(m.PURPOSES.map((p) => p.key), ['stairs', 'button', 'brightness', 'lighting', 'appliances']);
  assert.strictEqual(m.PURPOSES.find((p) => p.key === 'lighting').link, '/lighting#new');
  assert.ok(m.PURPOSES.every((p) => !/lock|shutter|blind/.test(`${p.key}${p.kind}${p.icon}`)));
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|eval\(|document\./.test(fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/quick-model.mjs'), 'utf8')), 'pure module: no DOM, no HTML from strings');

  // ---- markup: server-rendered page, both languages, over a small fake house with a lock and a shutter ----
  const { EventEmitter } = require('node:events');
  const { openDb } = require('../lib/core/db');
  const { Registry } = require('../lib/core/registry');
  const { Variables, Groups } = require('../lib/core/variables');
  const { Calendar } = require('../lib/core/calendar');
  const { Notify } = require('../lib/core/notify');
  const { RuleStore } = require('../lib/rules/store');
  const { createQuickRoutes } = require('../lib/web/quickRoutes');
  const i18n = require('../lib/core/i18n');
  const db = openDb(':memory:');
  i18n.init(db);
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const e = (d, field, capability, value, name) => ({ deviceId: d, channelIndex: 1, field, capability, name, room: 'Flur', value });
  registry.sync('hm', [e('LOCK', 'lockState', 'lock', 'LOCKED', 'Haustuer'), e('M1', 'motion', 'motion', false, 'Bewegung'), e('B1', 'keypress', 'button', null, 'Taster'), e('L', 'on', 'switch', false, 'Flurlicht'), e('LUX', 'illumination', 'illumination', 500, 'Helligkeit'), e('SH', 'shutterLevel', 'shutter', 0, 'Rollladen')]);
  const groups = new Groups({ db, registry });
  const handler = createQuickRoutes({ ruleStore: new RuleStore({ db, bus }), registry, groups, variables: new Variables({ db, bus }), calendar: new Calendar({ db }), notify: new Notify({ db }), appliances: { list: () => [] }, tools: {},
    lighting: { areas: () => [{ id: 'g', name: 'Garten', live: true, lamps: [] }, { id: 'w', name: 'Weg', live: false, lamps: [] }], areasView: () => [] } });
  const page = async () => { let out = ''; await handler({ method: 'GET' }, { writeHead() {}, end(x) { out = x; } }, { url: '/quick' }); return out; };
  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    const h = await page();
    const T = (k, p) => i18n.t(lang, k, p);
    // card order: list first, then one hidden card per kind; the chooser is hidden and lives inside the list card
    const cards = h.split('<section class="card"').slice(1).map((c) => c.split('</section>')[0]);
    assert.deepStrictEqual(cards.map((c) => /id="([^"]+)"/.exec(c)[1]), ['q-list', 'q-stairs', 'q-button', 'q-brightness', 'q-appliances']);
    assert.ok(cards[0].includes('id="q-new" hidden') && cards[0].includes('id="q-items"') && cards[0].includes('id="q-add"') && cards[0].includes('class="primary"'), 'list card: add button, items, hidden chooser');
    assert.ok(cards.slice(1).every((c) => /^ id="q-[a-z]+" data-kind="[a-z]+" hidden/.test(c)), 'kind cards start hidden');
    assert.ok(cards.slice(1, 4).every((c) => c.includes('class="q-steps"') && c.includes('data-step="review"')), 'step strip and review step');
    // chooser: five purposes in order, lighting is a link to its own page with the count
    const keys = [...cards[0].matchAll(/data-purpose="(\w+)"/g)].map((m) => m[1]);
    assert.deepStrictEqual(keys, m.PURPOSES.map((p) => p.key));
    assert.ok(cards[0].includes('href="/lighting#new"') && cards[0].includes(T('quick.purpose.lighting.count', { n: 2, live: 1 })), lang);
    // chip-field shells with the right capability filter; no device checkbox lists any more
    const shell = (name) => new RegExp(`data-pick="${name}" data-caps="([^"]*)" data-min="(\\d+)" data-max="(\\d+)"`).exec(h);
    assert.deepStrictEqual(['sensorIds', 'buttonIds', 'buttonId', 'sensorId', 'lampIds'].map((n) => shell(n).slice(1, 4).join('|')), ['motion,presence|1|8', 'button|0|8', 'button|1|1', 'illumination|1|1', 'switch,dimmer,colour|1|8']);
    assert.strictEqual(h.split('data-pick="lampIds"').length - 1, 3, 'one lamp field per kind');
    assert.ok(!/type="checkbox" data-f="(sensorIds|buttonIds|lampIds)"/.test(h) && !/<select data-f="(buttonId|sensorId)"/.test(h));
    assert.ok(h.includes('data-needs="dim"') && !/data-needs="dim"(?![^>]*hidden)/.test(h), 'dim level hidden until a dimmable lamp is picked');
    // darkness is a normal step field now, not behind the advanced fold
    const adv = (cards[1].match(/<details class="ac-adv">[\s\S]*?<\/details>/) || [''])[0];
    assert.ok(cards[1].includes('data-f="darkMode"') && !adv.includes('darkMode') && adv.includes('respectOverride'));
    assert.ok(cards[1].indexOf('quick.button.needsHcuRule') < 0 && cards[1].includes(T('quick.button.needsHcuRule')) && !cards[3].includes(T('quick.button.needsHcuRule')), 'HCU hint only where buttons are picked');
    // a lock or shutter never appears, no inline script or handler, the module is the only script
    assert.ok(!h.includes('Haustuer') && !h.includes('Rollladen') && !h.includes('LOCK'), 'no lock or shutter in the page');
    assert.ok(!/<script(?![^>]*\bsrc=)/.test(h) && !/\son\w+="/.test(h) && !/\sstyle="/.test(h.slice(h.indexOf('<main'))));
    assert.ok(h.includes('/static/quick.mjs') && !h.includes('quick.lighting.link'));
  }
  i18n.setHousehold('de');

  // ---- every purpose and step has words in both languages (and they differ) ----
  const cat = {};
  for (const lang of ['de', 'en']) cat[lang] = (await import(pathToFileURL(path.join(__dirname, `../lib/web/app/i18n-${lang}.mjs`)).href)).default;
  const need = [...m.STEPS.map((s) => `quick.step.${s}`), 'quick.step.done', 'quick.step.error', 'quick.new', 'quick.status.notActivated', 'quick.f.dimFor', 'quick.pick.add', 'quick.edit.hint', 'quick.preview.needed', 'lighting.quick.link'];
  for (const p of m.PURPOSES) need.push(`quick.purpose.${p.key}.title`, `quick.purpose.${p.key}.what`);
  for (const k of need) {
    assert.ok(typeof cat.de[k] === 'string' && typeof cat.en[k] === 'string', k);
    assert.notStrictEqual(cat.de[k], cat.en[k], `${k}: DE differs from EN`);
    assert.deepStrictEqual((cat.de[k].match(/\{\w+\}/g) || []).sort(), (cat.en[k].match(/\{\w+\}/g) || []).sort(), `${k}: same placeholders`);
  }
  assert.ok(!('quick.lighting.link' in cat.de) && !('quick.lighting.link' in cat.en), 'unused key removed');

  // ---- source guards on quick.mjs ----
  const raw = fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/quick.mjs'), 'utf8');
  const mjs = raw.replace(/^\s*\/\/.*$/gm, '').replace(/ \/\/ .*$/gm, ''); // comments do not count
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML/.test(mjs));
  assert.strictEqual(mjs.split('/enabled').length - 1, 1, 'one enable call, in enable()');
  const act = mjs.slice(mjs.indexOf('async function act('), mjs.indexOf('const enable ='));
  assert.ok(act.length > 200 && !/enable\(|\/enabled/.test(act), 'create/save never switch anything on');
  const calls = mjs.slice(mjs.indexOf('const enable =')).split(/\n(?=async function |function |const \w+ = )/).filter((b) => /\benable\(/.test(b) && !b.startsWith('const enable ='));
  assert.deepStrictEqual(calls.map((b) => /^async function (\w+)/.exec(b)[1]), ['toggleItem', 'togglePart', 'applAct'], 'only the list toggles and the appliance enable switch on');
  assert.ok(!/querySelector\w*\([^)]*(location|hash)/.test(mjs), 'the hash never becomes a selector');
  assert.ok(/parseRoute\(location\.hash\)/.test(mjs) && !/location\.hash[^;]*querySelector/.test(mjs));
  assert.ok(!/<label>[^<]*<input|<\/label> <input/.test(mjs));
  console.log('quick-page: ok');
})().catch((e) => { console.error(e); process.exit(1); });
