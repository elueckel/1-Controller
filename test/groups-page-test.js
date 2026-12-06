'use strict';
// /groups page: pure model (groups-model.mjs), source guards of groups.mjs and the server-rendered shell (DE and EN).
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { GROUP_KINDS } = require('../lib/core/variables');

const read = (f) => fs.readFileSync(path.join(__dirname, '../lib/web/admin-static', f), 'utf8');

(async () => {
  const m = await import(pathToFileURL(path.join(__dirname, '../lib/web/admin-static/groups-model.mjs')).href);
  const E = (id, o) => ({ id, name: id, room: 'Bad', capability: 'switch', deviceId: `dev${id}`, channelIndex: 1, present: true, state: { available: true }, ...o });
  const ents = [
    E('s1', { name: 'Lamp' }), E('s2', { name: 'Lamp', room: 'Flur' }), E('s3', { name: 'Off', state: { available: false } }),
    E('lk', { capability: 'lock', name: 'Lamp door' }), E('d1', { capability: 'dimmer', name: 'Lamp dim' }), E('gone', { name: 'Gone', present: false }),
    E('x1', { name: '<img src=x onerror=alert(1)>' }),
  ];

  // offer: only the group's kind, never a lock, even when the search matches a lock's name
  for (const kind of GROUP_KINDS) {
    const r = m.offer(ents, { kind, q: 'lamp' });
    for (const room of r.rooms) for (const it of room.items) assert.strictEqual(ents.find((e) => e.id === it.id).capability, kind);
  }
  assert.strictEqual(m.offer(ents, { kind: 'lock' }).shown, 0);
  const all = m.offer(ents, { kind: 'switch', members: ['s1'] });
  assert.ok(!all.rooms.some((r) => r.items.some((i) => i.id === 'gone')), 'present:false never offered');
  assert.strictEqual(all.total, 4);
  const bad = all.rooms.find((r) => r.name === 'Bad');
  assert.ok(bad.items.find((i) => i.id === 's1').member);
  assert.strictEqual(bad.addable, bad.items.length - 1, 'members are not addable');
  assert.deepStrictEqual(m.offer(ents, { kind: 'switch', room: 'Flur' }).rooms.map((r) => r.name), ['Flur']);
  assert.ok(!m.offer(ents, { kind: 'switch', onlyAvailable: true }).rooms.some((r) => r.items.some((i) => i.id === 's3')));
  assert.strictEqual(m.offer(ents, { kind: 'switch', q: 'zzz' }).shown, 0);
  assert.strictEqual(m.offer(ents, { kind: 'switch', q: 'lamp' }).shown, 2);
  assert.ok(all.roomNames.includes('Bad') && all.roomNames.includes('Flur'));
  // a hostile name stays a plain string
  const x = m.offer(ents, { kind: 'switch' }).rooms.flatMap((r) => r.items).find((i) => i.id === 'x1');
  assert.strictEqual(typeof x.label, 'string');
  assert.strictEqual(x.label, '<img src=x onerror=alert(1)>');

  // addIds never duplicates
  assert.deepStrictEqual(m.addIds(['a', 'b'], ['b', 'c', 'c']), ['a', 'b', 'c']);

  // dropForKind
  assert.deepStrictEqual(m.dropForKind(ents, ['s1', 'd1', 'gone', 'nope'], 'switch'), { keep: ['s1'], drop: ['d1', 'gone', 'nope'] });

  // identity: same name in different rooms gets no suffix; same room: deviceId tail or channel
  const rl = [E('a', { name: 'RL Garten', room: '1 Bad', deviceId: 'AAAA3F2A' }), E('b', { name: 'RL Garten', room: '0 Flur', deviceId: 'BBBB3F2A' }),
    E('c', { name: 'RL Garten', room: '0 Kueche', deviceId: 'CCCC3F2A' }), E('d', { name: 'RL Garten', room: '0 Kueche', deviceId: 'DDDD9C01' }),
    E('e', { name: 'Ch', room: 'R', deviceId: 'ONE', channelIndex: 1 }), E('f', { name: 'Ch', room: 'R', deviceId: 'ONE', channelIndex: 2 })];
  const id = m.identity(rl, (n) => `Kanal ${n}`);
  assert.strictEqual(id.get('a').suffix, '');
  assert.strictEqual(id.get('b').suffix, '');
  assert.strictEqual(id.get('c').suffix, '…3F2A');
  assert.strictEqual(id.get('d').suffix, '…9C01');
  assert.strictEqual(id.get('e').suffix, 'Kanal 1');
  assert.strictEqual(id.get('f').suffix, 'Kanal 2');

  // memberRows
  const rows = m.memberRows(ents, ['gone', 's3', 'nope', 's1']);
  const st = Object.fromEntries(rows.map((r) => [r.id, r.status]));
  assert.deepStrictEqual(st, { gone: 'removed', s3: 'offline', nope: 'removed', s1: 'ok' });
  assert.strictEqual(rows[rows.length - 1].status, 'removed');
  assert.deepStrictEqual(m.removedIds(ents, ['gone', 's1', 'nope']).sort(), ['gone', 'nope']);

  // useRows: only same-site hrefs
  assert.deepStrictEqual(m.useRows([{ type: 'rule', name: 'R', href: '/rules#rule=1' }, { name: 'E', href: 'https://evil.example/' }, { type: 'x', name: 'P', href: '//evil.example' }, { type: 'foo', name: 'Q', href: '/q' }]),
    [{ type: 'rule', name: 'R', href: '/rules#rule=1' }, { type: 'other', name: 'Q', href: '/q' }]);

  // source guards
  for (const f of ['groups.mjs', 'groups-model.mjs']) {
    const src = read(f);
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(src), `${f}: no HTML sinks`);
    assert.ok(!/querySelector(All)?\(\s*`/.test(src), `${f}: no querySelector from a template literal`);
  }
  const g = read('groups.mjs');
  const kinds = [...(/const KINDS = \[([^\]]*)\]/.exec(g)[1]).matchAll(/'(\w+)'/g)].map((x) => x[1]);
  assert.deepStrictEqual(kinds, GROUP_KINDS.filter((k) => k !== 'lock'));
  assert.ok(/class: 'primary', 'data-act': 'save'/.test(g) && /class: 'primary', 'data-act': 'new'/.test(g));

  // server markup, both languages
  const { createCorePages } = require('../lib/web/corePages');
  const { EventEmitter } = require('node:events');
  const { openDb } = require('../lib/core/db');
  const { Registry } = require('../lib/core/registry');
  const { Groups, Variables } = require('../lib/core/variables');
  const { Calendar } = require('../lib/core/calendar');
  const i18n = require('../lib/core/i18n');
  const db = openDb(':memory:');
  i18n.init(db);
  const registry = new Registry({ db, bus: new EventEmitter() });
  const groups = new Groups({ db, registry });
  const route = createCorePages({ registry, groups, variables: new Variables({ db, bus: new EventEmitter() }), calendar: new Calendar({ db }) });
  const render = async (lang) => {
    i18n.setHousehold(lang);
    let body = '';
    assert.ok(await route({ method: 'GET' }, { writeHead() {}, end: (b) => { body = b; } }, { url: '/groups' }));
    return body;
  };
  const de = await render('de');
  const en = await render('en');
  for (const body of [de, en]) {
    assert.ok(/<section class="card" id="groups-editor" hidden>/.test(body), 'editor hidden');
    assert.ok(body.includes('data-help="page.devices.groups"') && body.includes('id="groups-root"') && body.includes('id="groups-editor-root"'));
    assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/.test(body), 'no inline script');
  }
  assert.notStrictEqual(de, en);
  console.log('groups-page: ok');
})().catch((e) => { console.error(e); process.exit(1); });
