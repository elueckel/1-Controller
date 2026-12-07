'use strict';
// /recording (Analyse): pure model, usesOf chips, additive API fields, tabbed markup in DE and EN, source guards, catalogue keys.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Recorder } = require('../lib/history/recorder');
const { Aggregates } = require('../lib/history/aggregates');
const { createHistoryRoutes, usesOf } = require('../lib/history/routes');
const { createEnergy, FIELDS } = require('../lib/history/energy');
const { createUsage, KINDS } = require('../lib/core/usage');
const i18n = require('../lib/core/i18n');
const ds = require('../lib/history/downsample');

const root = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');

(async () => {
  // ---- pure model
  const RM = await import(pathToFileURL(path.join(root, 'lib/web/admin-static/recording-model.mjs')).href);
  const rows = [
    { name: 'Bad / Heizung', room: 'Bad', capability: 'temperature', connector: 'hm', available: true, unit: '°C' },
    { name: 'Küche / Steckdose', room: 'Küche', capability: 'power', connector: 'shelly', available: false, unit: 'W' },
    { name: 'Zähler', room: '', capability: 'energy', connector: 'sigenergy', available: true, unit: 'kWh' },
    { name: 'Lampe', room: 'Bad', capability: 'switch', connector: 'hue', available: true, unit: '' },
  ];
  const names = (f) => RM.filterRows(rows, f).map((r) => r.name);
  assert.strictEqual(names({}).length, 4);
  assert.deepStrictEqual(names({ q: 'bad heiz' }), ['Bad / Heizung'], 'every word must match');
  assert.deepStrictEqual(names({ q: 'BAD' }), ['Bad / Heizung', 'Lampe'], 'case-insensitive, room is searched');
  assert.deepStrictEqual(names({ room: '__none__' }), ['Zähler'], 'no room');
  assert.deepStrictEqual(names({ room: 'Bad' }), ['Bad / Heizung', 'Lampe']);
  assert.deepStrictEqual(names({ cap: 'power' }), ['Küche / Steckdose']);
  assert.deepStrictEqual(names({ conn: 'hue' }), ['Lampe']);
  assert.deepStrictEqual(names({ avail: 'no' }), ['Küche / Steckdose']);
  assert.strictEqual(names({ avail: 'yes' }).length, 3);
  assert.deepStrictEqual(names({ q: 'kwh', cap: 'energy', avail: 'yes' }), ['Zähler']);
  assert.deepStrictEqual(names({ q: 'nothing at all' }), []);
  // shortens: every ordered pair of the real table, against an independent reading of "keeps some tier for fewer days"
  const inf = (v) => (v === null ? Infinity : v);
  for (const [a, pa] of Object.entries(ds.RETENTION)) {
    for (const [b, pb] of Object.entries(ds.RETENTION)) {
      const want = inf(pb.rawDays) < inf(pa.rawDays) || inf(pb.hourDays) < inf(pa.hourDays) || inf(pb.dayDays) < inf(pa.dayDays);
      assert.strictEqual(RM.shortens(pa, pb), want, `${a} -> ${b}`);
    }
  }
  assert.ok(RM.shortens(ds.RETENTION.standard, ds.RETENTION.lean) && !RM.shortens(ds.RETENTION.lean, ds.RETENTION.standard) && !RM.shortens(ds.RETENTION.standard, ds.RETENTION.all) && RM.shortens(ds.RETENTION.all, ds.RETENTION.raw30));
  assert.ok(!RM.shortens(null, ds.RETENTION.lean) && !RM.shortens(ds.RETENTION.lean, undefined));
  assert.deepStrictEqual(RM.suggest('power'), { mode: 'interval', intervalS: 60, retention: 'standard' });
  assert.strictEqual(RM.suggest('energy').retention, 'long');
  assert.deepStrictEqual([RM.suggest('temperature').mode, RM.suggest('temperature').retention], ['on-change', 'standard']);
  assert.ok(RM.previewFor('power').also.includes('energy') && !RM.previewFor('temperature').also.includes('energy'));
  assert.deepStrictEqual(RM.TABS, ['rec', 'summaries', 'energy', 'storage']);
  assert.deepStrictEqual(RM.parseRoute('#tab=energy'), { tab: 'energy' });
  assert.deepStrictEqual(RM.parseRoute('#energy-screen'), { anchor: 'energy-screen' });
  assert.deepStrictEqual(RM.parseRoute('#e-pvPower'), { anchor: 'e-pvPower' });
  for (const junk of ['', '#', '#tab=bogus', '#tab=', '#<img src=x onerror=1>', '#a b', "#x'];alert(1)//", '#' + 'a'.repeat(300), undefined]) assert.deepStrictEqual(RM.parseRoute(junk), { tab: 'rec' }, String(junk));

  // ---- fixtures
  const T0 = Date.UTC(2026, 10, 21, 10, 0, 0);
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus, now: () => T0 });
  const it = (deviceId, o) => ({ deviceId, channelIndex: 0, field: 'v', capability: 'power', name: deviceId, unit: 'W', value: 100, attrs: {}, available: true, room: 'Bad', ...o });
  registry.sync('hm', [it('P1', { name: '<i>Plug</i>' }), it('G1', { name: 'Grid' }), it('N1', { capability: 'temperature', unit: '°C', value: 20, name: 'Zimmer' }), it('U1', { capability: 'temperature', unit: '°C', value: 18, name: 'Unrecorded', room: '', available: false })]);
  const id = (d) => registry.list().find((e) => e.deviceId === d).id;
  const [pid, gid, nid, uid] = ['P1', 'G1', 'N1', 'U1'].map(id);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-rp-'));
  const rec = new Recorder({ db, bus, registry, file: path.join(dir, 'timeseries.db'), now: () => T0, flushMs: 1e9 });
  rec.start();
  rec.save({ entityId: pid });
  rec.save({ entityId: gid });
  rec.save({ entityId: nid });
  rec.buffer.add(pid, Math.floor(T0 / 1000) - 600, 5);
  rec.flush('t');
  const aggregates = new Aggregates({ db, registry, recorder: rec, publish: (i, o) => registry.sync('reports', i, o), now: () => T0 });
  const energy = createEnergy({ db, recorder: rec, registry, now: () => T0 });
  energy.save({ gridPower: gid });
  const mail = { enabled: false, energy: true, heating: true };
  const climate = { zonesView: () => [{ name: 'Bad', temperatureEntityId: nid }, { name: 'Flur', temperatureEntityId: uid }] };
  const rule = { id: 'r1', name: 'Wärme', triggers: [{ type: 'manual' }], actions: [] };
  const panel = { id: 'pn1', name: 'Seite', draft: { tiles: [] }, published: null };
  const usage = createUsage({ ruleStore: { cachedList: () => [rule] }, panels: { list: () => [panel] }, climate: { zoneStore: { list: () => [] } }, notify: { listPushGroups: () => [] } });
  const route = createHistoryRoutes({ recorder: rec, aggregates, registry, db, energy, climate, mailReports: { settings: () => mail }, usage, now: () => T0 });
  const call = async (method, url, body) => {
    let out; let html;
    const res = { writeHead() {}, end(x) { html = x; } };
    const [u, q = ''] = url.split('?');
    await route({ method }, res, { url: u, params: new URLSearchParams(q), rawBody: body === undefined ? '' : JSON.stringify(body), json: (o, status = 200) => { out = { status, o }; } });
    return { out, html };
  };

  // ---- usesOf (pure)
  const T = (k, p) => i18n.t('de', k, p);
  const base = { T, energy: { gridPower: 'E' }, aggregates: [{ id: 'a1', name: 'Spitze', sourceEntityId: 'E' }], mail: null, zones: [{ name: 'Bad', temperatureEntityId: 'E' }] };
  const kinds = (c) => usesOf('E', { ...base, ...c }).map((u) => u.kind);
  let u = usesOf('E', { ...base, recorded: true, hasData: true });
  assert.deepStrictEqual(u.map((x) => x.kind), ['history', 'energy', 'aggregate']);
  assert.deepStrictEqual([u[0].href, u[0].tone, u[0].text], ['/history?entity=E', '', 'Verlauf']);
  assert.deepStrictEqual([u[1].href, u[1].text], ['#e-gridPower', 'Energie-App: Netzleistung (+ Bezug)']);
  assert.deepStrictEqual([u[2].href, u[2].text], ['#agg-a1', 'Kennwert „Spitze“']);
  u = usesOf('E', { ...base, recorded: true, hasData: false });
  assert.deepStrictEqual([u[0].tone, u[0].text], ['muted', T('recording.use.historySoon')], 'no data yet: muted history chip');
  assert.ok(!kinds({ recorded: false, hasData: false }).includes('history'), 'not recorded and no data: no history chip');
  u = usesOf('E', { ...base, recorded: false, hasData: false });
  assert.ok(u.some((x) => x.kind === 'notRecorded' && x.tone === 'warn' && x.href === '#agg-a1') && !u.some((x) => x.kind === 'aggregate'), 'unrecorded Kennwert source: warn chip');
  assert.ok(!kinds({ recorded: true, hasData: true }).some((k) => k.startsWith('mail')), 'mail chips absent while the reports are off');
  assert.ok(!kinds({ recorded: true, mail: { enabled: false, energy: true, heating: true } }).some((k) => k.startsWith('mail')));
  assert.deepStrictEqual(kinds({ recorded: true, hasData: true, mail: { enabled: true, energy: true, heating: true } }).filter((k) => k.startsWith('mail')), ['mailEnergy', 'mailHeating']);
  u = usesOf('E', { ...base, recorded: true, mail: { enabled: true, energy: true, heating: true } }).find((x) => x.kind === 'mailHeating');
  assert.ok(u.href === '/mail-reports' && u.text.includes('Bad'));
  assert.deepStrictEqual(kinds({ recorded: true, mail: { enabled: true, energy: false, heating: false } }).filter((k) => k.startsWith('mail')), [], 'parts switched off');
  assert.ok(!kinds({ recorded: false, hasData: true, mail: { enabled: true, energy: false, heating: true } }).includes('mailHeating'), 'heating part needs a recorded zone temperature');
  assert.deepStrictEqual(usesOf('X', { T, recorded: false, hasData: false }), [], 'nothing to say');

  // ---- API: additive fields, usage kind
  let r = await call('GET', '/api/v1/recording');
  const row = (x) => r.out.o.find((y) => y.entityId === x);
  assert.ok(r.out.o.length >= 4 && row(uid), 'the API still lists every candidate, recorded or not');
  assert.deepStrictEqual([row(pid).room, row(pid).connector, row(pid).available, row(pid).label], ['Bad', 'hm', true, '<i>Plug</i>']);
  assert.strictEqual(row(uid).available, false);
  assert.ok(Array.isArray(row(uid).uses) && row(uid).uses.length === 0 && row(uid).recorded === false);
  assert.ok(row(pid).uses.some((x) => x.kind === 'history' && x.tone === ''), 'recorded value with data');
  assert.ok(row(gid).uses.some((x) => x.kind === 'energy' && x.href === '#e-gridPower'));
  assert.ok(row(nid).uses.some((x) => x.kind === 'history' && x.tone === 'muted'));
  const agg = (await call('POST', '/api/v1/aggregates', { name: 'Spitze', sourceEntityId: pid, stat: 'max', windowH: 6 })).out.o;
  const agg2 = (await call('POST', '/api/v1/aggregates', { name: 'Kalt', sourceEntityId: uid, stat: 'min', windowH: 6 })).out.o;
  assert.strictEqual(agg2.name, 'Kalt');
  r = await call('GET', '/api/v1/aggregates');
  const a1 = r.out.o.find((x) => x.id === agg.id);
  const a2 = r.out.o.find((x) => x.id === agg2.id);
  assert.deepStrictEqual([a1.sourceRecorded, a2.sourceRecorded, Array.isArray(a1.uses)], [true, false, true]);
  assert.ok(a1.name === 'Spitze' && a1.sourceName && a1.value !== undefined, 'existing fields stay');
  assert.ok((await call('GET', '/api/v1/recording')).out.o.find((x) => x.entityId === pid).uses.some((x) => x.kind === 'aggregate' && x.href === `#agg-${agg.id}`));
  // usage: an entity id (here the Kennwert's own entity) is found in a rule and in a panel
  rule.actions = [{ type: 'set', entityId: a1.entityId }];
  panel.draft = { tiles: [{ link: { entityId: a1.entityId } }] };
  assert.deepStrictEqual(usage.usedBy('entity', a1.entityId).map((x) => x.type).sort(), ['panel', 'scene']);
  assert.deepStrictEqual(usage.usedBy('entity', 'nothing'), []);
  assert.deepStrictEqual(usage.usedBy('bogus', a1.entityId), [], 'unknown kind finds nothing (the route answers 400, core-api-test)');
  assert.ok(KINDS.includes('entity') && !KINDS.includes('bogus'));
  assert.ok(Object.keys(usage.counts('entity')).includes(a1.entityId));
  r = await call('GET', '/api/v1/aggregates');
  assert.deepStrictEqual(r.out.o.find((x) => x.id === agg.id).uses.map((x) => x.type).sort(), ['panel', 'scene']);
  assert.ok(r.out.o.every((x) => x.uses.every((y) => Object.keys(y).sort().join() === 'href,name,type')));

  // ---- markup, German and English
  const page = async (lang) => { i18n.setHousehold(lang); try { return (await call('GET', '/recording')).html; } finally { i18n.setHousehold('de'); } };
  const html = { de: await page('de'), en: await page('en') };
  for (const l of ['de', 'en']) {
    const h = html[l];
    const L = (k, p) => i18n.t(l, k, p);
    assert.ok(h.includes(`lang="${l}"`));
    const tl = /<div role="tablist"[^>]*id="rtabs"[^>]*>/.exec(h);
    assert.ok(tl && /\shidden>/.test(tl[0]), `${l}: tablist is server-rendered hidden`);
    for (const k of RM.TABS) {
      assert.ok(new RegExp(`role="tab" id="tab-${k}"[^>]*aria-controls="panel-${k}"`).test(h), `${l}: tab ${k}`);
      assert.ok(h.includes(`role="tabpanel" id="panel-${k}" data-panel="${k}"`), `${l}: panel ${k}`);
    }
    assert.strictEqual(h.split('role="tab" ').length - 1, 4);
    const at = (s) => h.indexOf(s);
    assert.ok(at('id="panel-rec"') < at('id="recording-entities"') && at('id="recording-entities"') < at('id="panel-summaries"') && at('id="panel-summaries"') < at('id="recording-summaries"') && at('id="recording-summaries"') < at('id="panel-energy"') && at('id="panel-energy"') < at('id="energy-screen"') && at('id="energy-screen"') < at('id="panel-storage"') && at('id="panel-storage"') < at('id="recording-state"'), `${l}: cards sit in their panels`);
    assert.ok(!/<script(?![^>]*\ssrc=)/.test(h) && h.includes('<script type="module" src="/static/recording.mjs"></script>'), `${l}: no inline script`);
    assert.ok(h.includes('class="ac-status ok"') && h.includes(L('recording.statusShort', { state: L('recording.state.ok'), series: '', mb: '' }).split(' · ')[0]), `${l}: status line`);
    for (const pin of ['id="rec-add"', 'id="rec-filter"', 'id="rf-q"', 'id="rf-room"', 'id="rf-cap"', 'id="rf-conn"', 'id="rf-avail"', 'id="rf-count"', 'id="rf-reset"', 'id="asource-pick"', 'id="asource"', 'id="arec"', 'id="apreview"', 'id="rec-tpl"', 'data-pick="pvPower"', 'data-pick="batterySoc"', 'data-act="agg-add"', 'data-act="energy-save"', 'data-act="rec-stop"', 'data-act="hist-delete"', 'data-act="agg-delete"', 'data-act="rec-save-all"', 'data-action="vacuum"', 'data-action="run"', 'data-action="flush"', 'data-act="reset"', 'class="ac-adv"']) assert.ok(h.includes(pin), `${l}: ${pin}`);
    assert.ok(h.includes('data-act="rec-remove-new"') && h.includes(`id="agg-${agg.id}"`));
    assert.ok(/<div class="savebar rec-savebar" id="rec-savebar" hidden>[\s\S]*class="primary"/.test(h), `${l}: save bar hidden until dirty, with a primary button`);
    for (const k of Object.keys(FIELDS)) assert.ok(h.includes(`id="e-${k}" data-field="${k}"`) && h.includes(`id="e-${k}-rec"`), `${l}: energy field ${k}`);
    assert.ok(h.includes('whoCanSee') === false && h.includes('id="e-visibleTo"'));
    // the table lists recorded values only; the unrecorded numeric entity exists in the API but not here
    const tbody = h.slice(h.indexOf('<tbody id="rec-body">'), h.indexOf('</tbody>', h.indexOf('<tbody id="rec-body">')));
    assert.ok(tbody.includes('&lt;i&gt;Plug') && !tbody.includes('<i>Plug') && !tbody.includes('Unrecorded') && tbody.includes('Grid') && tbody.includes('Zimmer'), `${l}: recorded only, escaped`);
    assert.ok(!h.includes('<i>Plug'), `${l}: XSS escaped everywhere`);
    assert.ok(/<tr data-id="[^"]+" data-recorded="1" data-room="Bad" data-cap="power" data-conn="hm" data-avail="1" data-mode="on-change" data-interval="60" data-retention="standard">/.test(tbody), `${l}: row data attributes`);
    assert.ok(tbody.includes('class="rec-grp"') && tbody.includes('href="/history?entity='), `${l}: grouped by room, history chip links`);
    // retention: select options carry the short label and the day counts, the legend carries every description
    assert.ok(h.includes(`<option value="standard" data-raw="7" data-hour="90" data-day="" selected>${L('retention.standard.label')}</option>`) && h.includes('data-raw="3" data-hour="3" data-day="3"'), `${l}: option labels and policy data`);
    assert.ok(h.includes('<option value="tier6m" data-raw="30" data-hour="210" data-day="">'), `${l}: tier6m option`);
    for (const k of Object.keys(ds.RETENTION)) {
      assert.ok(h.includes(`<dt>${L(`retention.${k}.label`)}</dt><dd>${L(`retention.${k}.desc`)}</dd>`), `${l}: legend ${k}`);
      assert.ok(!h.includes(`>${k}</option>`) && !h.includes(`>${L(`retention.${k}.desc`)}</option>`), `${l}: options are label only`);
    }
    // the card heads carry a help button that exists
    for (const c of h.split('<section class="card"').slice(1)) assert.ok(/data-help="[\w.]+"/.test(c.split('</section>')[0]), `${l}: card without data-help`);
    assert.ok(h.includes('data-help="recording.where"') && h.includes('id="recording-entities"'));
  }
  assert.notStrictEqual(html.de, html.en);
  assert.ok(html.de.includes('Wird angezeigt in') && html.en.includes('Shown in') && html.de.includes('Kennwerte') && html.de.includes('Energie in der App'));
  assert.ok(html.de.includes('class="rec-badge warn">nicht aufgezeichnet') && html.de.includes('Kennwert „Spitze“'), 'Kennwerte tab: warn chip for the unrecorded source, usage chips');
  assert.ok(html.de.includes('Szene „Wärme“') && html.de.includes('App-Seite „Seite“'), 'Kennwert usage chips');
  assert.ok(html.de.includes('noch nirgends verwendet'));
  // mail chips only while the reports are on
  assert.ok(!html.de.includes('Bericht per E-Mail'));
  mail.enabled = true;
  assert.ok((await page('de')).includes('Bericht per E-Mail (Energie)') && (await page('de')).includes('Bericht per E-Mail (Heizung „Bad“)'));
  mail.enabled = false;
  // an unreachable recorded value gets the badge
  rec.save({ entityId: uid });
  assert.ok((await page('de')).includes('class="rec-badge warn">nicht erreichbar'));
  assert.ok((await page('de')).includes('data-room=""') && (await page('de')).includes('value="__none__"'), 'no-room group and filter option');
  rec.delete(uid);
  // no recorded value at all: the empty hint is visible, the table stays for added rows
  for (const e of [pid, gid, nid]) rec.delete(e);
  assert.ok((await page('de')).includes('Aufzeichnung beendet') && (await page('de')).includes('data-act="rec-resume"'), 'stopped value with history stays listed with "Wieder aufzeichnen"');
  rec.deleteHistory(pid);
  assert.ok(!/id="rec-empty" hidden/.test(await page('de')) && (await page('de')).includes('id="rec-table"'));

  // ---- the rules page and the picker module keep working
  const dp = read('lib/web/admin-static/device-picker.mjs');
  assert.ok(/export function openPicker/.test(dp) && /export const connName/.test(dp) && /export const capName/.test(dp) && dp.includes('hide = new Set()') && dp.includes('usedLabel'));
  assert.ok(read('lib/web/admin-static/rules-editor.mjs').includes("from './rules-picker.mjs'") && read('lib/web/admin-static/quick.mjs').includes("from './device-picker.mjs'"));
  assert.ok(!dp.includes('innerHTML'));

  // ---- source guards
  for (const f of [...fs.readdirSync(path.join(root, 'lib/history')).filter((x) => x.endsWith('.js')).map((x) => `lib/history/${x}`), 'lib/web/admin-static/recording.mjs', 'lib/web/admin-static/recording-model.mjs']) {
    assert.ok(!/\.command\(|arbiter|connector\.send|sendHm|systemRequest/i.test(read(f)), `${f}: recording never writes to a device`);
  }
  const mjs = read('lib/web/admin-static/recording.mjs');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|eval\(|new Function/.test(mjs), 'textContent only');
  for (const k of ['deleteHistoryConfirm', 'deleteSummaryConfirm', 'vacuumConfirm', 'resetConfirm', 'shortenConfirm']) assert.ok(new RegExp(`confirm\\(t\\('recording\\.${k}'`).test(mjs), `confirm( with ${k}`);
  const save = mjs.slice(mjs.indexOf('async function saveAll'), mjs.indexOf('// ---- candidates'));
  assert.ok(save.includes('RM.shortens(') && save.indexOf('RM.shortens(') < save.indexOf("api('PUT'") && save.indexOf('confirm(') < save.indexOf("api('PUT'") && save.indexOf('confirm(') < save.indexOf("api('POST'"), 'the shorter-retention confirm comes before any request');
  assert.ok(!/querySelector\(\s*location|\$\(\s*location|querySelector\(`?[^)]*hash/.test(mjs) && mjs.includes('document.getElementById(r.anchor)'), 'the hash only reaches getElementById');
  assert.ok(/power' \? \{ mode: 'interval', intervalS: 60 \}/.test(read('lib/history/energy.js')) && /retention: 'long'/.test(read('lib/history/energy.js')), 'energy auto-recording keeps 60 s / long (the status line says so)');
  const routes = read('lib/history/routes.js');
  assert.ok(routes.includes("whoCanSee({ id: 'e-visibleTo'") && !/<script(?![^>]*\ssrc=)/.test(routes.replace(/`<script type="module"[^`]*`/g, '')), 'no inline script left in routes.js');
  assert.ok(read('lib/web/admin-static/admin.css').includes('/* recording page'));

  // ---- catalogue: every key the page and the module use exists in both languages, differs, same placeholders
  const cats = { de: i18n.readModuleJson('i18n-de.mjs'), en: i18n.readModuleJson('i18n-en.mjs') };
  const used = new Set();
  for (const src of [routes, mjs]) for (const m of src.matchAll(/\b(?:T|t|tn)\(\s*['`]((?:recording|energy\.where|help\.recording|cap|rules\.ui\.pk\.conn|panels\.all)[\w.${}]*)/g)) used.add(m[1]);
  assert.ok(used.size > 60, `found ${used.size} keys`);
  const expand = (k) => (k.includes('${') ? [] : [k]);
  const keys = new Set([...used].flatMap(expand));
  for (const s of ds.RETENTION ? Object.keys(ds.RETENTION) : []) { keys.add(`retention.${s}.label`); keys.add(`retention.${s}.desc`); }
  for (const f of Object.keys(FIELDS)) { keys.add(`energy.where.${f}`); keys.add(`energy.field.${f}`); }
  for (const s of ['min', 'max', 'avg', 'delta', 'integral']) keys.add(`recording.stat.${s}`);
  for (const k of ['soc', 'windDirection']) keys.add(`cap.${k}`);
  for (const k of ['derived', 'climate', 'forecast', 'hue']) keys.add(`rules.ui.pk.conn.${k}`);
  for (const p of ['title', 'short', 'long']) keys.add(`help.recording.where.${p}`);
  const ph = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join();
  for (const k of keys) {
    if (/^(recording\.(pick|filter)|recording\.use|recording\.dirty|recording\.energy)\.?$/.test(k)) continue;
    const base = [k];
    for (const key of base) {
      const present = key in cats.de || `${key}.one` in cats.de;
      assert.ok(present && (key in cats.en || `${key}.one` in cats.en), `missing key ${key}`);
      if (key in cats.de) { assert.notStrictEqual(cats.de[key], cats.en[key], `${key} DE == EN`); assert.strictEqual(ph(cats.de[key]), ph(cats.en[key]), `${key} placeholders`); }
    }
  }
  for (const gone of ['colUnit', 'colStatus', 'colLast', 'notRecorded', 'start', 'startOf', 'noEntities', 'failed']) assert.ok(!(`recording.${gone}` in cats.de) && !(`recording.${gone}` in cats.en), `recording.${gone} was removed`);
  assert.strictEqual(cats.de['cap.aggregate'], 'Kennwert');
  for (const l of ['de', 'en']) {
    assert.ok(!/Speicher|Storage/.test(cats[l]['history.recordingLink']) && !/Speicher|Storage/.test(cats[l]['help.page.energy.storage.title']));
    assert.ok(/nie Ihre Geräte|never your devices/.test(cats[l]['help.page.energy.storage.long']) && /endgültig|for good/.test(cats[l]['help.page.energy.storage.long']));
  }

  rec.stop();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('recording-page-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
