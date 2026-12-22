'use strict';
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const app = (f) => import(pathToFileURL(path.join(__dirname, '../lib/web/app', f)).href);

(async () => {
  const vm = await app('vm.mjs');
  const v = await app('views.mjs');
  const i18n = await app('i18n.mjs');
  const cats = { de: require('../lib/core/i18n').readModuleJson('i18n-de.mjs'), en: require('../lib/core/i18n').readModuleJson('i18n-en.mjs') };
  i18n.setMessages('en', cats.en); // the English assertions below pin the English catalogue; the German block is at the end

  // spanFor: only the last odd tile spans two columns
  assert.deepStrictEqual([0, 1, 2].map((i) => vm.spanFor(i, 3)), [1, 1, 2]);
  assert.deepStrictEqual([0, 1].map((i) => vm.spanFor(i, 2)), [1, 1]);
  assert.strictEqual(vm.spanFor(0, 1), 2);
  // tablet grid: 3 columns, the last tile fills what is left of its row
  assert.deepStrictEqual([0, 1, 2, 3].map((i) => vm.spanFor(i, 4, 3)), [1, 1, 1, 3]);
  assert.deepStrictEqual([0, 1, 2, 3, 4].map((i) => vm.spanFor(i, 5, 3)), [1, 1, 1, 1, 2]);
  assert.deepStrictEqual([0, 1, 2].map((i) => vm.spanFor(i, 3, 3)), [1, 1, 1]);
  assert.strictEqual(vm.spanFor(0, 1, 3), 3);
  assert.deepStrictEqual([vm.colsFor(true), vm.colsFor(false)], [3, 2]);
  assert.strictEqual(vm.backoffMs(0), 1000);
  assert.strictEqual(vm.backoffMs(3), 8000);
  assert.strictEqual(vm.backoffMs(10), 30000);
  assert.strictEqual(vm.nextTheme('dark'), 'light');
  assert.strictEqual(vm.nextTheme('light'), 'dark');
  assert.strictEqual(vm.shutterOpenPct(0), 100);
  assert.strictEqual(vm.shutterOpenPct(1), 0);
  assert.strictEqual(vm.shutterOpenPct(0.25), 75);

  // lockTapState: locking sends at once, unlocking needs a second tap within 4 s
  assert.deepStrictEqual(vm.lockTapState(null, 1000, false), { send: true, armedAt: null });
  assert.deepStrictEqual(vm.lockTapState(null, 1000, true), { send: false, armedAt: 1000 });
  assert.deepStrictEqual(vm.lockTapState(1000, 4000, true), { send: true, armedAt: null });
  assert.deepStrictEqual(vm.lockTapState(1000, 5001, true), { send: false, armedAt: 5001 });

  // install hints
  const ih = (o) => vm.installHint({ secure: true, standalone: false, ios: false, promptAvailable: false, ...o });
  assert.strictEqual(ih({ standalone: true, promptAvailable: true, ios: true }), null, 'already installed');
  assert.strictEqual(ih({}), null, 'nothing to offer');
  assert.deepStrictEqual(ih({ promptAvailable: true }), { kind: 'install', text: 'Install app' });
  assert.deepStrictEqual(ih({ ios: true }), { kind: 'ios', text: 'To install: Share › Add to Home Screen' });
  assert.deepStrictEqual(ih({ ios: true, promptAvailable: true }).kind, 'install');
  const plain = ih({ secure: false, promptAvailable: true, ios: true });
  assert.strictEqual(plain.kind, 'https');
  assert.match(plain.text, /HTTPS/);
  assert.ok(plain.detail.length > 20 && plain.detail.length < 200, 'one short explanation line');
  assert.strictEqual(ih({ secure: false, standalone: true }), null);
  assert.strictEqual(vm.tokenScopeText(['read']), 'Read only');
  assert.strictEqual(vm.tokenScopeText(['read', 'control']), 'Read and control');
  assert.deepStrictEqual([vm.scopesFor('read'), vm.scopesFor('control'), vm.scopesFor('x')], [['read'], ['read', 'control'], ['read']]);
  assert.strictEqual(vm.tokenScopeText(['trigger']), 'Shortcuts only (run scenes and webhooks)');
  assert.deepStrictEqual(vm.scopesFor('trigger'), ['trigger']);
  assert.strictEqual(vm.shortcutsVM(null, 'http://h:1'), null);
  const sc = vm.shortcutsVM({ webhooks: [{ name: 'lights', reply: '', path: '/api/v1/app/webhook/lights' }], scenes: [{ tileId: 't1', label: 'Night', path: '/api/v1/app/scenes/t1/run' }], https: false }, 'http://h:1');
  assert.deepStrictEqual(sc.urls.map((u) => u.url), ['http://h:1/api/v1/app/webhook/lights', 'http://h:1/api/v1/app/scenes/t1/run']);
  assert.ok(sc.httpNote && sc.recipe.length === 5 && !sc.empty);
  assert.strictEqual(vm.shortcutsVM({ webhooks: [], scenes: [], https: true }, 'x').httpNote, '');
  assert.ok(vm.shortcutsVM({ webhooks: [], scenes: [], https: true }, 'x').empty);
  const acct = vm.accountVM({ id: 'u', name: 'Anna', role: 'user' }, { tokens: [{ id: 't1', label: 'Grafana', scopes: ['read'] }], max: 1, newToken: 'abc' }, null);
  assert.deepStrictEqual([acct.tokens, acct.canCreate, acct.newToken], [[{ id: 't1', label: 'Grafana', scopeText: 'Read only' }], false, 'abc']);

  // a model in the real 5a shape
  const tv = (id, kind, extra = {}) => ({ id, label: `L-${id}`, sub: '', icon: 'light', kind, tone: 'warm', ...extra });
  const model = {
    version: 3, user: { id: 'u', name: 'Anna', role: 'user' },
    panels: [
      { id: 'p1', name: 'Living', rooms: ['Wohnzimmer'], values: [tv('temp', 'value', { icon: 'value', tone: 'cool' }), tv('sun', 'value', { icon: 'value' })],
        tiles: [tv('lamp', 'toggle'), tv('dim', 'level'), tv('blind', 'level', { icon: 'blind', tone: 'cool' }), tv('heat', 'setpoint', { icon: 'heat' }), tv('door', 'toggle', { icon: 'lock', tone: 'cool' }), tv('evening', 'scene', { icon: 'scene' }), tv('preset', 'fixed', { icon: 'blind' })] },
      { id: 'p2', name: 'Kitchen', rooms: [], values: [], tiles: [tv('lamp2', 'toggle')] },
    ],
    scenes: [tv('evening', 'scene', { icon: 'scene' })],
    automations: [tv('night', 'automation', { icon: 'scene' })],
  };
  model.panels[1].tiles.push(tv('plug', 'toggle', { icon: 'power', group: 'energy' }), model.automations[0]);
  model.panels[0].values.push(tv('hum', 'value', { icon: 'value', tone: 'cool', group: 'climate' }));
  model.panels[0].tiles[3].group = 'climate';
  const st = (id, extra = {}) => ({ id, on: null, text: '', value: null, min: 0, max: 1, available: true, lastRun: null, ...extra });
  const states = vm.applySnapshot({}, { version: 3, tiles: [
    st('temp', { text: '21.5 °C' }), st('sun', { text: 'Yes' }), st('lamp', { on: true, text: 'On' }), st('dim', { on: true, text: '60 %', value: 0.6 }), st('blind', { on: true, text: '25 % closed', value: 0.25 }),
    st('heat', { text: '20 °C', value: 20, min: 5, max: 30 }), st('door', { on: true, text: 'Locked' }), st('evening'), st('preset'), st('lamp2', { on: false, text: 'Off' }), st('plug', { on: true, text: 'On' }), st('hum', { text: '45 %' }), st('night', { on: true, text: 'On' })] });

  // immutability
  const frozen = Object.freeze({ ...states });
  const next = vm.applyTile(frozen, st('lamp', { on: false, text: 'Off' }));
  assert.notStrictEqual(next, frozen);
  assert.strictEqual(frozen.lamp.on, true);
  assert.strictEqual(next.lamp.on, false);
  assert.strictEqual(next.dim, frozen.dim);
  assert.strictEqual(vm.lightsOn(model, states), 2, 'lamp and dim; lamp2 is off, blind is not a light');
  assert.strictEqual(vm.lightsOn(model, next), 1);
  assert.strictEqual(vm.toneOf(model.panels[0].tiles[0], states.lamp), 'warm');
  assert.strictEqual(vm.toneOf(model.panels[0].tiles[0], next.lamp), 'idle');
  assert.strictEqual(vm.toneOf(model.panels[0].tiles[0], { ...states.lamp, available: false }), 'idle');

  // viewVM add / remove / move
  let items = [{ tileId: 'lamp' }, { tileId: 'temp' }, { tileId: 'gone' }];
  let view = vm.viewVM(model, states, items, true);
  assert.deepStrictEqual(view.tiles.map((t) => t.id), ['lamp', 'temp'], 'unknown tiles are dropped');
  assert.ok(!view.candidates.some((c) => c.id === 'lamp') && view.candidates.some((c) => c.id === 'lamp2'));
  assert.strictEqual(vm.addCandidates(model, []).length, 13, 'every tile once');
  items = vm.moveItem(items, 0, 1);
  assert.deepStrictEqual(items.map((i) => i.tileId), ['temp', 'lamp', 'gone']);
  assert.strictEqual(vm.moveItem(items, 0, -1), items, 'out of range is a no-op');
  // search: fold / matches
  assert.deepStrictEqual(['Küche', 'KÜCHE', 'Ku\u0308che', 'Straße', 'Café'].map(vm.fold), ['kueche', 'kueche', 'kueche', 'strasse', 'cafe']);
  assert.ok(vm.matches('küche licht', 'Licht Kueche') && !vm.matches('kueche bad', 'Licht Kueche') && vm.matches('', 'x') && vm.matches('  ', 'x'));
  // My view filter: label, sub and panel name; span recomputed; edit mode never filters
  const sItems = [{ tileId: 'lamp' }, { tileId: 'lamp2' }, { tileId: 'dim' }];
  let sq = vm.viewVM(model, states, sItems, false, 2, 'kitchen');
  assert.deepStrictEqual([sq.tiles.map((t) => t.id), sq.tiles.map((t) => t.span), sq.total, sq.q], [['lamp2'], [2], 3, 'kitchen']);
  assert.deepStrictEqual(vm.viewVM(model, states, sItems, false, 2, 'living dim').tiles.map((t) => t.id), ['dim']);
  assert.strictEqual(vm.viewVM(model, states, sItems, true, 2, 'kitchen').tiles.length, 3, 'edit shows all');
  sq = vm.viewVM(model, states, [{ tileId: 'lamp' }], false, 2, '', 'kitchen');
  assert.ok(sq.candidates.length > 0 && sq.candidates.every((c) => typeof c.place === 'string'));
  assert.ok(sq.candidates.some((c) => c.id === 'lamp2' && c.place === 'Kitchen') && !sq.candidates.some((c) => c.id === 'dim'));
  sq = vm.viewVM(model, states, [{ tileId: 'lamp' }], false, 2, '', 'zzz');
  assert.ok(sq.candidates.length === 0 && sq.candTotal > 0 && sq.addQ === 'zzz');
  assert.deepStrictEqual(vm.removeItem(items, 'temp').map((i) => i.tileId), ['lamp', 'gone']);
  assert.strictEqual(items.length, 3, 'removeItem does not mutate');
  view = vm.viewVM(model, states, items, false);
  assert.deepStrictEqual(view.tiles.map((t) => [t.canUp, t.canDown]), [[false, true], [true, false]]);
  assert.strictEqual(vm.homeVM(model, states, 99).idx, 1);
  assert.strictEqual(vm.homeVM(model, states, 0).pages[0].hero.text, '21.5 °C');
  assert.deepStrictEqual(vm.homeVM(model, states, 0).pages[0].tiles.map((t) => t.span), [1, 1, 1, 1, 1, 1, 2]);
  // tablet: homeVM marks the selected room and uses 3 columns
  assert.deepStrictEqual(vm.homeVM(model, states, 1).pages.map((p) => p.active), [false, true]);
  assert.deepStrictEqual(vm.homeVM(model, states, 0, 3).pages[0].tiles.map((t) => t.span), [1, 1, 1, 1, 1, 1, 3]);
  assert.deepStrictEqual(vm.homeVM(model, states, 1, 3).pages[1].tiles.map((t) => t.span), [1, 1, 1], 'three tiles fill a row of three');
  // automations in the scenes model, Energy / Climate grouping
  assert.deepStrictEqual(vm.scenesVM(model, states).automations.map((t) => [t.id, t.on, t.text]), [['night', true, 'On']]);
  assert.deepStrictEqual(vm.scenesVM({ ...model, automations: undefined }, states).automations, []);
  assert.deepStrictEqual(vm.groupsPresent(model), ['energy', 'climate']);
  assert.deepStrictEqual(vm.groupsPresent({ panels: [{ values: [], tiles: [tv('x', 'toggle')] }] }), []);
  assert.deepStrictEqual(vm.groupsPresent({ panels: [{ values: [], tiles: [tv('x', 'setpoint', { group: 'climate' })] }] }), ['climate']);
  const en = vm.groupVM(model, states, 'energy');
  assert.deepStrictEqual([en.title, en.sections.map((s) => [s.name, s.tiles.map((t) => t.id), s.values.length])], ['Energy', [['Kitchen', ['plug'], 0]]]);
  const cl = vm.groupVM(model, states, 'climate', 3);
  assert.deepStrictEqual(cl.sections.map((s) => [s.name, s.values.map((t) => t.id), s.tiles.map((t) => t.id)]), [['Living', ['hum'], ['heat']]]);
  assert.strictEqual(vm.allTiles(model).filter((t) => t.id === 'night').length, 1, 'automation counted once');
  assert.strictEqual(vm.levelPct(model.panels[0].tiles[2], 0.25), 75);
  assert.strictEqual(vm.levelValue(model.panels[0].tiles[2], 75), 0.25);

  // a11y: walk the descriptors of every screen
  const chrome = { theme: 'dark', user: model.user, lights: 2, groups: ['energy', 'climate'] };
  const sheet = (account, install) => v.accountDialog(vm.accountVM(model.user, { tokens: [{ id: 't1', label: 'Grafana', scopes: ['read'] }, { id: 't2', label: 'HA', scopes: ['read', 'control'] }], max: 10, ...account }, install));
  // climate payload (GET /app/climate): one heating room, one manual room, one paused room
  const zone = (id, name, extra) => ({ id, name, nowText: '21.5 °C', target: 21, min: 5, max: 30, step: 0.5, heating: false, status: 'comfort', statusText: 'Comfort 21 °C', explain: null, canResume: false, ...extra });
  const cpay = { mode: 'comfort', modes: ['comfort', 'eco', 'away'], canControl: true, outdoorText: '7 °C', summary: 'heating on in 1 room', dryRun: true, zones: [
    zone('office', 'Office', { heating: true, target: 21 }),
    zone('kitchen', 'Kitchen', { status: 'manual', statusText: 'Manual 30 °C by Anna', target: 30, canResume: true }),
    zone('living', 'Living area', { status: 'paused', statusText: 'Paused since 10:00', explain: { title: 'Why is the Living area paused?', text: 'Climate keeps Living area at the Eco temperature because the rule “Sun” asked for a pause.' } }),
  ] };
  const screens = {
    climateApp: v.climateScreen({ ...vm.climateVM(cpay), chrome }),
    climateGuest: v.climateScreen({ ...vm.climateVM({ ...cpay, canControl: false, dryRun: false }), chrome }),
    climateEmpty: v.climateScreen({ ...vm.climateVM({ ...cpay, zones: [] }), chrome }),
    home: v.homeScreen({ ...vm.homeVM(model, states, 0), chrome }),
    homeLight: v.homeScreen({ ...vm.homeVM(model, states, 1), chrome: { ...chrome, theme: 'light' } }),
    homeNoState: v.homeScreen({ ...vm.homeVM(model, {}, 0), chrome }),
    view: v.viewScreen({ ...vm.viewVM(model, states, [{ tileId: 'lamp' }, { tileId: 'dim' }, { tileId: 'heat' }], false), chrome }),
    edit: v.viewScreen({ ...vm.viewVM(model, states, [{ tileId: 'lamp' }, { tileId: 'dim' }, { tileId: 'heat' }], true), adding: true, chrome }),
    viewSearch: v.viewScreen({ ...vm.viewVM(model, states, [{ tileId: 'lamp' }, { tileId: 'dim' }], false, 2, 'zzz'), chrome }),
    addSearch: v.viewScreen({ ...vm.viewVM(model, states, [{ tileId: 'lamp' }], true, 2, '', 'zzz'), adding: true, chrome }),
    scenes: v.scenesScreen({ ...vm.scenesVM(model, states), chrome }),
    energy: v.groupScreen({ ...vm.groupVM(model, states, 'energy'), chrome }),
    climate: v.groupScreen({ ...vm.groupVM(model, states, 'climate', 3), chrome }),
    wide: v.homeScreen({ ...vm.homeVM(model, states, 1, 3), chrome }),
    guestHome: v.homeScreen({ ...vm.homeVM(model, states, 0), chrome: { ...chrome, user: { id: 'g', name: 'Gast', role: 'guest' }, groups: [] } }),
    account: sheet({ newToken: 'deadbeef', error: 'Wrong PIN.', message: 'Token revoked.' }, { kind: 'https', text: 'Installing as an app needs HTTPS.', detail: 'Plain HTTP.' }),
    accountShortcuts: sheet({ shortcuts: { webhooks: [{ name: 'lights', reply: '', path: '/api/v1/app/webhook/lights' }], scenes: [], https: false } }, null),
    accountFull: sheet({ max: 2 }, { kind: 'install', text: 'Install app' }),
    unavailable: v.homeScreen({ ...vm.homeVM(model, { ...states, lamp: st('lamp', { available: false, text: 'Unavailable' }), temp: st('temp', { available: false }) }, 0), chrome }),
    loginHint: v.loginScreen({ users: [], hasGuest: false, selected: null, error: '', install: { kind: 'ios', text: 'To install: Share › Add to Home Screen' } }),
    loginPick: v.loginScreen({ users: [{ id: 'a', name: 'Anna', role: 'user' }, { id: 'g', name: 'Gast', role: 'guest' }], hasGuest: true, selected: null, error: '' }),
    loginPin: v.loginScreen({ users: [], hasGuest: false, selected: { id: 'a', name: 'Anna', role: 'user' }, error: 'Wrong PIN.' }),
    offline: v.offlineScreen(),
  };
  const all = (r) => { const out = []; walk(r, (d) => out.push(d)); return out; };
  const walk = (d, fn, parents = []) => { if (typeof d === 'string') return; fn(d, parents); d.children.forEach((c) => walk(c, fn, [...parents, d])); };
  const text = (d) => (typeof d === 'string' ? d : d.children.map(text).join(''));
  // room chips: one row, no "All rooms" toggle and no wrapped variant any more
  const m3 = { ...model, panels: [...model.panels, { ...model.panels[1], id: 'p3', name: 'Garden' }] };
  const open3 = v.homeScreen({ ...vm.homeVM(m3, states, 0), chrome });
  assert.ok(!all(open3).some((d) => d.attrs['data-act'] === 'rooms-all' || d.attrs.class === 'chips all' || d.attrs.class === 'chips-bar'), 'no all-rooms toggle');
  assert.strictEqual(all(open3).filter((d) => d.attrs.class === 'chips')[0].children.length, 3, 'every room is a chip in the one row');
  let tiles = 0;
  for (const [name, root] of Object.entries(screens)) {
    walk(root, (d) => {
      const at = (what) => `${name}: ${what} (<${d.tag} ${JSON.stringify(d.attrs)}>)`;
      assert.ok(!('style' in d.attrs), at('style attribute'));
      assert.ok(!Object.keys(d.attrs).some((k) => /^on/i.test(k)), at('inline handler'));
      if (d.tag === 'button') {
        assert.ok(['button', 'submit'].includes(d.attrs.type), at('button type'));
        if (!text(d).replace(/\s/g, '')) assert.ok(d.attrs['aria-label'], at('icon-only button needs aria-label'));
        if (/^[−+↑↓×⌫]$/.test(text(d))) assert.ok(d.attrs['aria-label'], at('glyph button needs aria-label'));
      }
      if (d.tag === 'input') assert.ok(d.attrs['aria-label'] || d.attrs.id, at('input needs a label'));
      if (d.tag === 'select') assert.ok(d.attrs.id, at('select needs an id for its label'));
      if (d.tag === 'dialog') { assert.ok(d.attrs['aria-labelledby'], at('dialog needs a label')); assert.ok(all(d).some((x) => x.attrs.id === d.attrs['aria-labelledby']), at('dialog label target exists')); }
      if (['input', 'select'].includes(d.tag) && d.attrs.id && !d.attrs['aria-label']) assert.ok(all(root).some((x) => x.tag === 'label' && x.attrs.for === d.attrs.id), at('label for the control'));
      if (d.tag === 'svg') assert.strictEqual(d.attrs['aria-hidden'], 'true');
      if (d.attrs['data-tile']) {
        tiles++;
        assert.ok(text(d).trim(), at('tile text empty'));
        const buttons = [];
        const inputs = [];
        walk(d, (x) => { if (x.tag === 'button') buttons.push(x); if (x.tag === 'input') inputs.push(x); });
        const kind = (d.attrs.class || '').match(/kind-(\w+)/);
        if (!kind) { assert.ok(!buttons.length, at('value tiles are not interactive')); return; }
        assert.ok(buttons.length > 0 && buttons.every((b) => b.attrs.type === 'button'), at('tile needs type=button buttons'));
        if (kind[1] === 'toggle') assert.ok(['true', 'false'].includes(buttons[0].attrs['aria-pressed']), at('toggle needs aria-pressed'));
        if (kind[1] === 'level') {
          assert.ok(['true', 'false'].includes(buttons[0].attrs['aria-pressed']), at('level button needs aria-pressed'));
          assert.strictEqual(inputs.length, 1);
          assert.strictEqual(inputs[0].attrs.type, 'range');
          assert.match(inputs[0].attrs['aria-label'], /level$/);
          assert.ok(inputs[0].attrs['aria-valuetext']);
          assert.ok(!buttons.some((b) => b.children.some((c) => typeof c === 'object' && c.tag === 'input')), 'range is not nested in the button');
        }
        if (kind[1] === 'scene' || kind[1] === 'fixed') assert.ok(!('aria-pressed' in buttons[0].attrs), at('scene tiles have no aria-pressed'));
        if (kind[1] === 'automation') {
          assert.strictEqual(buttons[0].attrs.role, 'switch', at('automation is a switch'));
          assert.ok(['true', 'false'].includes(buttons[0].attrs['aria-checked']), at('switch needs aria-checked'));
          assert.ok(!('aria-pressed' in buttons[0].attrs), at('a switch is not a toggle button'));
        }
        if (kind[1] === 'setpoint') assert.deepStrictEqual(buttons.map((b) => b.attrs['aria-label']), ['Lower L-heat', 'Raise L-heat']);
        const state = [];
        walk(d, (x) => { if (x.attrs.class === 'tile-state') state.push(text(x)); });
        assert.ok(state.length && state.every((s) => s.trim()), at('state word'));
      }
    });
  }
  assert.ok(tiles > 30);
  assert.ok(all(screens.unavailable).some((d) => d.attrs['aria-disabled'] === 'true' && d.attrs['data-act'] === 'press'));
  assert.ok(text(screens.unavailable).includes('Unavailable'));
  assert.deepStrictEqual(all(screens.home).filter((d) => d.attrs['data-act'] === 'theme').map((d) => d.attrs['aria-label']), ['Switch to light theme']);
  assert.deepStrictEqual(all(screens.homeLight).filter((d) => d.attrs['data-act'] === 'theme').map((d) => d.attrs['aria-label']), ['Switch to dark theme']);
  assert.ok(all(screens.home).some((d) => d.attrs['aria-label'] === 'All lights off'));
  assert.ok(text(screens.edit).includes('Saved to your account on the home hub'));
  assert.ok(all(screens.edit).some((d) => d.attrs['aria-label'] === 'Remove L-lamp'));
  assert.ok(all(screens.edit).some((d) => d.tag === 'dialog'));
  const vq = all(screens.viewSearch).find((d) => d.attrs.id === 'view-q');
  assert.ok(vq && vq.attrs['aria-label'] === 'Search tiles' && !('data-act' in vq.attrs));
  assert.ok(text(screens.viewSearch).includes('No tile matches “zzz”.') && all(screens.viewSearch).some((d) => d.attrs['data-act'] === 'clearq' && d.attrs['data-for'] === 'view'));
  assert.ok(!all(screens.edit).some((d) => d.attrs.id === 'view-q'), 'no filter box while editing');
  assert.ok(all(screens.addSearch).some((d) => d.attrs.id === 'add-q') && all(screens.addSearch).some((d) => d.attrs['data-act'] === 'clearq' && d.attrs['data-for'] === 'add'));
  assert.ok(text(screens.loginPick).includes('Continue as guest') && !text(screens.loginPick).includes('Gast'));
  const pin = all(screens.loginPin);
  assert.ok(pin.some((d) => d.tag === 'input' && d.attrs.inputmode === 'numeric'));
  assert.strictEqual(pin.filter((d) => d.attrs['data-act'] === 'key').length, 10);
  // automation switches, in the scenes screen and with the right state
  const sw = all(screens.scenes).filter((d) => d.attrs.role === 'switch');
  assert.deepStrictEqual(sw.map((d) => d.attrs['aria-checked']), ['true']);
  assert.ok(text(screens.scenes).includes('Automations'));
  assert.deepStrictEqual(all(v.scenesScreen({ ...vm.scenesVM(model, { ...states, night: st('night', { on: false, text: 'Off' }) }), chrome })).filter((d) => d.attrs.role === 'switch').map((d) => d.attrs['aria-checked']), ['false']);
  // nav: Energy and Climate only with tiles; Account for people, Sign out for guests
  const navLinks = (s) => all(s).filter((d) => d.tag === 'a').map((d) => d.attrs.href);
  assert.deepStrictEqual([...new Set(navLinks(screens.home))], ['#/home', '#/me', '#/scenes', '#/energy', '#/climate']);
  assert.deepStrictEqual([...new Set(navLinks(screens.guestHome))], ['#/home', '#/scenes']);
  assert.ok(all(screens.home).some((d) => d.attrs['data-act'] === 'openaccount') && !all(screens.home).some((d) => d.attrs['data-act'] === 'logout'));
  assert.ok(all(screens.guestHome).some((d) => d.attrs['data-act'] === 'logout'));
  assert.ok(text(screens.energy).includes('Kitchen') && !text(screens.energy).includes('L-lamp2'));
  assert.ok(all(screens.climate).some((d) => d.attrs.class === 'pills wrap'));
  assert.strictEqual(all(screens.wide).filter((d) => d.attrs.class === 'page').map((d) => d.attrs['data-active']).join(), 'false,true');
  // account sheet
  const acc = all(screens.account);
  assert.strictEqual(acc[0].attrs['aria-labelledby'], 'account-title');
  assert.ok(acc.some((d) => d.attrs['data-act'] === 'logout') && acc.some((d) => d.attrs['data-form'] === 'pin') && acc.some((d) => d.attrs['data-form'] === 'token'));
  assert.deepStrictEqual(acc.filter((d) => d.attrs['data-act'] === 'revoketoken').map((d) => d.attrs['aria-label']), ['Revoke token Grafana', 'Revoke token HA']);
  assert.ok(text(screens.account).includes('shown only once') && acc.some((d) => d.attrs.id === 'new-token' && d.attrs.value === 'deadbeef' && 'readonly' in d.attrs));
  assert.ok(acc.some((d) => d.attrs['data-act'] === 'copytoken'));
  assert.ok(acc.some((d) => d.attrs.role === 'alert' && text(d) === 'Wrong PIN.'));
  assert.ok(text(screens.account).includes('Installing as an app needs HTTPS.') && text(screens.account).includes('Plain HTTP.'));
  assert.deepStrictEqual(['old-pin', 'new-pin', 'tok-label', 'tok-scope'].filter((id) => !acc.some((d) => d.attrs.id === id)), []);
  assert.ok(acc.filter((d) => d.tag === 'input' && /pin/.test(d.attrs.id)).every((d) => d.attrs.type === 'password' && d.attrs.inputmode === 'numeric'));
  const full = all(screens.accountFull);
  assert.ok(!full.some((d) => d.attrs['data-form'] === 'token') && text(screens.accountFull).includes('limit'), 'no create form at the limit');
  assert.ok(!full.some((d) => d.attrs.id === 'new-token'), 'token is not shown again');
  assert.ok(full.some((d) => d.attrs['data-act'] === 'install'));
  assert.ok(text(screens.loginHint).includes('Add to Home Screen'));
  assert.ok(text(screens.offline).includes('Hub not reachable, retrying'));
  // climate: nav without tiles, climateVM, climateScreen, stepTarget
  assert.deepStrictEqual(vm.groupsPresent({ climate: true, panels: [] }), ['climate'], 'Climate nav without climate tiles');
  assert.deepStrictEqual(vm.groupsPresent({ climate: false, panels: [] }), []);
  const cvm = vm.climateVM(cpay);
  assert.deepStrictEqual(cvm.modeButtons, [{ mode: 'comfort', label: 'Comfort', pressed: true, enabled: true }, { mode: 'eco', label: 'Eco', pressed: false, enabled: true }, { mode: 'away', label: 'Away', pressed: false, enabled: true }]);
  assert.strictEqual(cvm.summary, '7 °C outside, heating on in 1 room');
  assert.ok(cvm.dryRunNote.includes('automatic changes are not being sent to your heating') && !vm.climateVM({ ...cpay, dryRun: false }).dryRunNote);
  assert.deepStrictEqual(cvm.rows.map((r) => [r.id, r.nowText, r.targetText, r.canLower, r.canRaise, r.canResume]), [
    ['office', 'Now 21.5 °C', '21.0 °C', true, true, false], ['kitchen', 'Now 21.5 °C', '30.0 °C', true, false, true], ['living', 'Now 21.5 °C', '21.0 °C', true, true, false]]);
  assert.ok(cvm.rows[2].explain.title === 'Why is the Living area paused?' && !cvm.rows[0].explain);
  assert.ok(vm.climateVM({ ...cpay, canControl: false }).rows.every((r) => !r.canLower && !r.canRaise && !r.canResume), 'read only: no controls');
  assert.deepStrictEqual([vm.climateVM(null).empty, vm.climateVM(null).modeButtons, vm.climateVM({ ...cpay, zones: [{ ...cpay.zones[0], target: null }] }).rows[0].targetText], [true, [], '—']);
  assert.deepStrictEqual([vm.stepTarget({ target: 21, min: 5, max: 30, step: 0.5 }, 1), vm.stepTarget({ target: 30, min: 5, max: 30, step: 0.5 }, 1), vm.stepTarget({ target: 5, min: 5, max: 30, step: 0.5 }, -1), vm.stepTarget({ target: null, min: 5, max: 30, step: 0.5 }, 1)], [21.5, 30, 5, null]);
  const ca = all(screens.climateApp);
  const modeGroup = ca.find((d) => d.attrs['aria-label'] === 'Heating mode');
  assert.strictEqual(modeGroup.attrs.role, 'group');
  assert.deepStrictEqual(all(modeGroup).filter((d) => d.tag === 'button').map((d) => [text(d), d.attrs['aria-pressed'], d.attrs['data-mode']]), [['Comfort', 'true', 'comfort'], ['Eco', 'false', 'eco'], ['Away', 'false', 'away']]);
  assert.deepStrictEqual(ca.filter((d) => d.attrs['data-act'] === 'climatestep').map((d) => d.attrs['aria-label']), ['Lower Office target', 'Raise Office target', 'Lower Kitchen target', 'Raise Kitchen target', 'Lower Living area target', 'Raise Living area target']);
  assert.ok(ca.filter((d) => d.attrs['data-act'] === 'climatestep').every((d) => d.tag === 'button' && d.attrs.type === 'button'));
  assert.deepStrictEqual(ca.filter((d) => d.attrs['data-act'] === 'climatestep' && d.attrs['aria-disabled'] === 'true').map((d) => d.attrs['aria-label']), ['Raise Kitchen target']);
  const exp = ca.filter((d) => d.attrs.class === 'explain');
  assert.strictEqual(exp.length, 1);
  assert.strictEqual(exp[0].attrs.role, 'group');
  assert.ok(all(exp[0]).some((d) => d.tag === 'h2' && d.attrs.id === exp[0].attrs['aria-labelledby'] && text(d) === 'Why is the Living area paused?'));
  assert.deepStrictEqual(ca.filter((d) => d.attrs['data-act'] === 'climateresume').map((d) => d.attrs['aria-label']), ['Resume schedule for Kitchen']);
  assert.ok(text(screens.climateApp).includes('Climate schedule is in preview mode: automatic changes are not being sent to your heating. Your own changes still apply.') && !text(screens.climateGuest).includes('preview mode'));
  assert.ok(text(screens.climateApp).includes('Now 21.5 °C, Paused since 10:00'));
  assert.ok(all(screens.climateGuest).filter((d) => d.attrs['data-act'] === 'climatemode').every((d) => d.attrs['aria-disabled'] === 'true'));
  assert.ok(text(screens.climateEmpty).includes('No rooms yet.'));
  // energy: groupsPresent, energyVM, energyScreen
  assert.deepStrictEqual(vm.groupsPresent({ energy: true, panels: [] }), ['energy'], 'Energy nav without energy tiles');
  assert.deepStrictEqual(vm.groupsPresent({ energy: false, panels: [] }), []);
  const hrs = (kwh, fc) => kwh.map((k, i) => ({ t: i, label: `${String(i).padStart(2, '0')}:00`, kWh: k, forecastKWh: fc ? fc[i] : null }));
  const pad = (a) => a.concat(Array(24 - a.length).fill(0)); // hours 0..23
  const day = pad([0, 0, 0.5, 1, 2, 1, 0, 0]);
  const cfg = { configured: true, history: 'ok', nowIndex: 4, now: { pvW: 3200, homeW: 1900, batteryW: -900, gridW: -1250, socPct: 78 }, today: { producedKWh: 14.24, usedKWh: 9.8, importedKWh: null, exportedKWh: 3.1 } };
  let ev = vm.energyVM({ ...cfg, hours: hrs(day.map((k, i) => (i <= 4 ? k : null))) });
  assert.deepStrictEqual(ev.hero, { label: 'Solar production now', text: '3.2 kW' });
  assert.deepStrictEqual(ev.flows, [{ label: 'Home', text: 'Using 1.9 kW' }, { label: 'Battery', text: 'Discharging 900 W' }, { label: 'Grid', text: 'Exporting 1.3 kW' }]);
  assert.deepStrictEqual(ev.totals.map((t) => `${t.label} ${t.text}`), ['Produced 14.2 kWh', 'Used at home 9.8 kWh', 'Exported 3.1 kWh']);
  assert.deepStrictEqual(ev.soc, { pct: 78, text: '78 %' });
  assert.deepStrictEqual(ev.bars.map((b) => b.label), Array.from({ length: 20 }, (_, i) => `${String(i + 2).padStart(2, '0')}:00`), 'window 02..21: widened to the hours with data');
  assert.deepStrictEqual(ev.bars.slice(0, 5).map((b) => [b.kind, b.pct]), [['past', 25], ['past', 50], ['now', 100], ['future', 2], ['future', 2]]);
  assert.ok(ev.bars.slice(3).every((b) => b.pct === 2 && b.kind === 'future'), 'no forecast: stubs');
  assert.strictEqual(ev.bars[2].detail, '2.0 kWh');
  assert.deepStrictEqual(ev.axis, ['02:00', '11:00', '21:00']);
  assert.strictEqual(new Set(ev.axis).size, ev.axis.length);
  assert.strictEqual(ev.empty, false);
  const fc = pad([0, 0, 0, 0, 0, 1.5, 1, 0.5]);
  ev = vm.energyVM({ ...cfg, hours: hrs(day.map((k, i) => (i <= 4 ? k : null)), fc.map((f, i) => (i <= 4 ? 9 : f))) });
  assert.deepStrictEqual(ev.bars.slice(2, 7).map((b) => b.kind), ['now', 'forecast', 'forecast', 'forecast', 'future']);
  assert.strictEqual(ev.bars[3].detail, 'forecast 1.5 kWh');
  assert.ok(ev.bars.filter((b) => b.kind !== 'forecast').every((b) => !b.detail.startsWith('forecast')), 'forecast only after now');
  // one hour of data: fixed 06..21 window, 16 equal bars, distinct axis, tiny value does not fill the card
  const one = vm.energyVM({ ...cfg, nowIndex: 19, hours: hrs(pad([]).map((k, i) => (i === 19 ? 0.05 : i < 19 ? 0 : null))) });
  assert.strictEqual(one.bars.length, 16);
  assert.deepStrictEqual(one.axis, ['06:00', '13:00', '21:00']);
  assert.deepStrictEqual(one.bars.map((b) => b.kind).filter((k) => k === 'now'), ['now']);
  assert.strictEqual(one.bars.find((b) => b.kind === 'now').pct, 10);
  assert.strictEqual(one.bars.filter((b) => b.pct === 2).length, 15);
  // late evening extends the window; DST days (23/25 entries) work
  const late = vm.energyVM({ ...cfg, nowIndex: 22, hours: hrs(pad([]).map((k, i) => (i <= 22 ? 1 : null))) });
  assert.strictEqual(late.bars[late.bars.length - 1].label, '22:00');
  for (const n of [23, 25]) {
    const d = vm.energyVM({ ...cfg, nowIndex: 10, hours: Array.from({ length: n }, (_, i) => ({ t: i, label: `${String(i % 24).padStart(2, '0')}:00`, kWh: i <= 10 ? 1 : null, forecastKWh: null })) });
    assert.ok(d.bars.length >= 16 && new Set(d.axis).size === d.axis.length, `DST ${n}`);
  }
  // iOS detection from real user agents
  const UA = {
    iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
    ipad: 'Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1',
    ipados: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
    android: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
    chrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  };
  assert.deepStrictEqual([vm.detectIos(UA.iphone, 5), vm.detectIos(UA.ipad, 5), vm.detectIos(UA.ipados, 5)], [true, true, true]);
  assert.deepStrictEqual([vm.detectIos(UA.android, 5), vm.detectIos(UA.chrome, 0), vm.detectIos(UA.ipados, 0), vm.detectIos(UA.ipados, 1), vm.detectIos()], [false, false, false, false, false], 'desktop Safari and Android are not iOS');
  assert.deepStrictEqual(vm.energyVM({ ...cfg, nowIndex: 0, now: { pvW: 5, homeW: null, batteryW: 4, gridW: 1500, socPct: null }, today: {}, hours: [] }).flows, [{ label: 'Battery', text: 'Idle' }, { label: 'Grid', text: 'Importing 1.5 kW' }]);
  for (const e of [null, { configured: false }, { configured: true, history: 'ok', nowIndex: 0, now: {}, today: {}, hours: hrs([null, null]) }]) {
    ev = vm.energyVM(e);
    assert.deepStrictEqual([ev.empty, ev.hero, ev.flows, ev.totals, ev.bars, ev.soc], [true, null, [], [], [], null]);
  }
  assert.ok(vm.energyVM({ ...cfg, history: 'unavailable', hours: [] }).note.includes('unavailable'));
  const es = v.energyScreen({ ...vm.energyVM({ ...cfg, hours: hrs(day.map((k, i) => (i <= 4 ? k : null)), fc) }), sections: [], chrome: { theme: 'dark', user: { name: 'Anna', role: 'user' }, lights: 0, groups: ['energy'] } });
  const ea = all(es);
  assert.ok(text(es).includes('Exporting 1.3 kW') && text(es).includes('Solar production now'));
  assert.deepStrictEqual(ea.filter((d) => /^bar /.test(d.attrs.class || '')).map((d) => d.attrs.class.split(' ')[1]).slice(2, 7), ['now', 'forecast', 'forecast', 'forecast', 'future']);
  assert.strictEqual(ea.filter((d) => /^bar /.test(d.attrs.class || '')).length, 20, 'one bar per window hour');
  const axisSpans = ea.find((d) => d.attrs.class === 'bar-axis');
  assert.strictEqual(text(axisSpans), '02:0011:0021:00');
  assert.ok(ea.filter((d) => d.attrs['data-pct']).every((d) => /^\d+$/.test(d.attrs['data-pct'])));
  assert.ok(ea.some((d) => d.tag === 'table' && d.attrs.class === 'sr-only') && text(es).includes('04:00') && text(es).includes('forecast 1.5 kWh'), 'bars have a text alternative');
  assert.ok(ea.find((d) => d.attrs.class === 'bars').attrs['aria-hidden'] === 'true');
  assert.ok(ea.some((d) => d.attrs.role === 'progressbar' && d.attrs['aria-valuenow'] === '78'));
  assert.ok(ea.some((d) => d.tag === 'a' && d.attrs.href === '#/energy'), 'Energy nav item');
  assert.ok(text(v.energyScreen({ ...vm.energyVM(null), sections: [], chrome: { theme: 'dark', user: null, lights: 0, groups: [] } })).includes('No energy data yet.'));
  assert.strictEqual(vm.energyVM(undefined).empty, false); assert.strictEqual(vm.energyVM(null).empty, true);
  assert.ok(!text(v.energyScreen({ ...vm.energyVM(undefined), sections: [], chrome: { theme: 'dark', user: null, lights: 0, groups: ['energy'] } })).includes('No energy data yet.'), 'first load: placeholder, not the no-data text');
  // "Describe a scene": only when the model says so; labelled input, live status, no ids
  const sv = vm.scenesVM({ ...model, aiRequests: true }, states, { text: ' Movie night ', state: 'sent' });
  assert.deepStrictEqual([sv.aiRequests, sv.ai.canSend, sv.ai.message], [true, true, 'Sent to the admin for review.']);
  assert.strictEqual(vm.scenesVM(model, states).aiRequests, false);
  assert.deepStrictEqual([vm.aiRequestVM('').canSend, vm.aiRequestVM('  ').canSend, vm.aiRequestVM('x'.repeat(301)).canSend, vm.aiRequestVM('x', 'sending').canSend, vm.aiRequestVM('x').canSend], [false, false, false, false, true]);
  assert.strictEqual(vm.aiRequestVM('x', 'limit').message.startsWith('Too many'), true);
  const aiOn = all(v.scenesScreen({ ...sv, chrome }));
  const input = aiOn.find((d) => d.tag === 'input' && d.attrs.id === 'ai-text');
  assert.ok(input && input.attrs.maxlength === '300');
  assert.ok(aiOn.some((d) => d.tag === 'label' && d.attrs.for === 'ai-text' && text(d) === 'Describe a scene to create'));
  assert.ok(aiOn.some((d) => d.attrs.role === 'status' && d.attrs['aria-live'] === 'polite' && text(d) === 'Sent to the admin for review.'));
  assert.ok(aiOn.some((d) => d.tag === 'button' && d.attrs.type === 'submit' && text(d) === 'Send'));
  assert.ok(!all(v.scenesScreen({ ...vm.scenesVM(model, states), chrome })).some((d) => d.attrs['data-form'] === 'ai'), 'no box when off');
  // Web Push section (hints: first match wins)
  const pst = { publicKey: 'x', devices: [{ label: 'iPhone Safari', lastError: null }], events: [{ key: 'door.unlocked', label: 'Door unlocked', on: true }] };
  const okEnv = { secure: true, supported: true, standalone: true, ios: false, permission: 'default' };
  assert.strictEqual(vm.pushVM({ ...okEnv, status: null }), null);
  const iosVm = vm.pushVM({ ...okEnv, ios: true, standalone: false, status: pst });
  assert.ok(/installed app/.test(iosVm.hint) && iosVm.canToggle === false);
  assert.ok(/HTTPS/.test(vm.pushVM({ ...okEnv, secure: false, ios: true, standalone: false, status: pst }).hint), 'HTTPS hint comes first');
  assert.ok(/blocked/.test(vm.pushVM({ ...okEnv, permission: 'denied', status: pst }).hint));
  assert.ok(/iOS 16.4/.test(vm.pushVM({ ...okEnv, ios: true, supported: false, status: pst }).hint));
  const good = vm.pushVM({ ...okEnv, status: pst, here: true });
  assert.deepStrictEqual([good.hint, good.canToggle, good.here, good.canTest], ['', true, true, true]);
  assert.strictEqual(vm.pushVM({ ...okEnv, status: pst, busy: true }).canToggle, false);
  const pushActs = all(v.accountDialog(vm.accountVM(model.user, { tokens: [], max: 10, push: pst, pushHere: true }, null, '', okEnv)));
  for (const a of ['pushtoggle', 'pushtest', 'pushevent']) assert.ok(pushActs.some((d) => d.attrs['data-act'] === a), a);
  assert.ok(pushActs.some((d) => d.attrs['data-act'] === 'pushevent' && d.attrs['data-key'] === 'door.unlocked' && d.attrs['aria-pressed'] === 'true'));
  assert.ok(!all(v.accountDialog(vm.accountVM(model.user, { tokens: [], max: 10 }, null))).some((d) => d.attrs['data-act'] === 'pushtoggle'), 'hidden without server support');
  const rawB = Uint8Array.from([251, 255, 0, 1, 2, 253]);
  assert.deepStrictEqual(vm.b64urlToBytes(Buffer.from(rawB).toString('base64url')), rawB);
  const logAll = (x) => all({ tag: 'ul', attrs: {}, children: v.chatLogItems(x) });
  // chat: Send needs 1..300 characters and no pending answer; a card past validUntil is expired and cannot be confirmed
  const C0 = { items: [], pending: false, text: '', suggestions: ['What is on?'] };
  assert.deepStrictEqual([vm.chatVM(C0).canSend, vm.chatVM({ ...C0, text: '  ' }).canSend, vm.chatVM({ ...C0, text: 'x'.repeat(301) }).canSend, vm.chatVM({ ...C0, text: 'hi', pending: true }).canSend, vm.chatVM({ ...C0, text: 'hi' }).canSend], [false, false, false, false, true]);
  assert.deepStrictEqual(vm.chatVM(C0).suggestions, ['What is on?']);
  const card = { type: 'card', id: 'c1', lines: ['Switch off \u201CLamp\u201D'], validUntil: 5000, state: 'pending' };
  const live = vm.chatVM({ ...C0, items: [{ type: 'me', text: 'off' }, card] }, 4000);
  assert.deepStrictEqual([live.items[1].state, live.items[1].canConfirm, live.nextExpiry, live.suggestions.length], ['pending', true, 5000, 0]);
  const dead = vm.chatVM({ ...C0, items: [card] }, 5000);
  assert.deepStrictEqual([dead.items[0].state, dead.items[0].canConfirm, dead.nextExpiry], ['expired', false, Infinity]);
  const conf = logAll(dead).filter((d) => d.attrs['data-act'] === 'chatconfirm');
  assert.strictEqual(conf.length, 1);
  assert.strictEqual(conf[0].attrs['aria-disabled'], 'true');
  assert.strictEqual(logAll(live).find((d) => d.attrs['data-act'] === 'chatconfirm').attrs['aria-disabled'], undefined);
  assert.deepStrictEqual([503, 429, 410, 0].map((c) => vm.chatErrorText(c)), ['Assistant unavailable right now. Your tiles still work.', 'Too many messages. Try again in a minute.', 'This request expired. Ask again.', 'Hub not reachable.']);
  // results are words, not colour; hostile text stays a plain string
  const evil = '<img src=x onerror=alert(1)>';
  const rs = vm.chatVM({ ...C0, items: [{ ...card, state: 'done', results: [{ text: 'A', ok: true, detail: 'Done' }, { text: evil, ok: false, detail: 'Device did not respond' }] }] }, 1);
  assert.deepStrictEqual(rs.items[0].results.map((r) => r.text), ['\u2713 Done: A', `\u2717 Not done: ${evil} (Device did not respond)`]);
  const pend = logAll(vm.chatVM({ ...C0, pending: true, items: [{ type: 'bot', text: evil }] }));
  assert.ok(pend.some((d) => d.attrs['aria-busy'] === 'true' && text(d) === 'Thinking...') && pend.some((d) => d.tag === 'li' && text(d).endsWith(evil)));
  const dlg = all(v.chatDialog(vm.chatVM(C0)));
  assert.ok(dlg.some((d) => d.attrs.id === 'chat-log' && d.attrs.role === 'log' && d.attrs['aria-live'] === 'polite'));
  assert.ok(dlg.some((d) => d.attrs.id === 'chat-text' && d.attrs.maxlength === '300') && dlg.some((d) => d.tag === 'label' && d.attrs.for === 'chat-text'));
  assert.ok(all(v.header({ theme: 'dark', user: { role: 'user', name: 'A' }, lights: 0, groups: [], chat: true })).some((d) => d.attrs['data-act'] === 'openchat' && d.attrs['aria-label'] === 'Assistant'));
  assert.ok(!all(v.header({ theme: 'dark', user: { role: 'user', name: 'A' }, lights: 0, groups: [] })).some((d) => d.attrs['data-act'] === 'openchat'));
  // ---- German (the default language): same screens, German words, decimal comma
  i18n.setMessages('de', cats.de);
  assert.strictEqual(vm.bootLang({ lang: 'en' }, { lang: 'de' }), 'en', 'the signed-in language wins over the household');
  assert.deepStrictEqual([vm.bootLang(null, { lang: 'en' }), vm.bootLang(null, null), vm.bootLang({ lang: 'fr' }, { lang: 'xx' }), vm.bootLang(), vm.otherLang('de'), vm.otherLang('en')], ['en', 'de', 'de', 'de', 'en', 'de']);
  assert.deepStrictEqual(vm.homeVM(model, {}, 0).pages[0].tiles[0].text, 'Lädt');
  assert.strictEqual(vm.tileVM(model.panels[0].tiles[5], states.evening).text, 'Szene starten');
  assert.strictEqual(vm.tileVM(model.panels[0].tiles[0], { ...states.lamp, available: false }).text, 'Nicht verfügbar');
  assert.strictEqual(vm.tileVM(model.panels[0].tiles[6], states.preset).text, 'Zum Einstellen tippen');
  const deHome = v.homeScreen({ ...vm.homeVM(model, states, 0), chrome });
  assert.ok(text(deHome).includes('2 Lichter an') && text(deHome).includes('Home') && text(deHome).includes('Szenen') && text(deHome).includes('Klima') && text(deHome).includes('Konto'));
  assert.ok(all(deHome).some((d) => d.attrs['aria-label'] === 'Alle Lichter aus') && all(deHome).some((d) => d.attrs['aria-label'] === 'Zum hellen Design wechseln'));
  assert.ok(all(deHome).some((d) => d.attrs['aria-label'] === 'L-heat verringern'));
  assert.ok(text(v.homeScreen({ ...vm.homeVM({ ...model, panels: [] }, {}, 0), chrome })).includes('Für Sie ist noch nichts freigegeben.'));
  // empty Home: the admin gets one more line (text only), user and guest do not
  const emptyHome = (user) => text(v.homeScreen({ ...vm.homeVM({ ...model, panels: [] }, {}, 0), chrome: { ...chrome, user } }));
  assert.ok(emptyHome({ id: 'a', name: 'Anna', role: 'admin' }).includes('Als Administrator legen Sie'));
  assert.ok(!emptyHome({ id: 'u', name: 'Uwe', role: 'user' }).includes('Als Administrator') && !emptyHome({ id: 'g', name: 'Gast', role: 'guest' }).includes('Als Administrator'));
  // bottom bar: icon (aria-hidden svg) plus a short label, in both languages
  const bottom = all(deHome).find((d) => d.tag === 'nav' && d.attrs.class === 'bottom');
  assert.ok(bottom.attrs['aria-label'] === 'Bereiche' && all(bottom).filter((d) => d.tag === 'a').every((a) => a.children[0].tag === 'svg' && a.children[0].attrs['aria-hidden'] === 'true' && a.children[1].attrs.class === 'nav-label'));
  assert.deepStrictEqual(all(bottom).filter((d) => d.attrs.class === 'nav-label').map(text), ['Home', 'Meine Ansicht', 'Szenen', 'Energie', 'Klima']);
  // energy: kW / kWh with the German decimal comma
  const deEv = vm.energyVM({ ...cfg, hours: hrs(day.map((k, i) => (i <= 4 ? k : null)), fc) });
  assert.deepStrictEqual(deEv.hero, { label: 'Solarerzeugung jetzt', text: '3,2 kW' });
  assert.deepStrictEqual(deEv.flows, [{ label: 'Haus', text: 'Verbrauch 1,9 kW' }, { label: 'Batterie', text: 'Entladen 900 W' }, { label: 'Netz', text: 'Einspeisung 1,3 kW' }]);
  assert.deepStrictEqual(deEv.totals.map((x) => `${x.label} ${x.text}`), ['Erzeugt 14,2 kWh', 'Im Haus verbraucht 9,8 kWh', 'Eingespeist 3,1 kWh']);
  assert.strictEqual(deEv.bars[3].detail, 'Prognose 1,5 kWh');
  assert.strictEqual(vm.energyVM({ ...cfg, nowIndex: 0, now: { pvW: 5, batteryW: 4 }, today: {}, hours: [] }).flows[0].text, 'Ruhe');
  assert.ok(text(v.energyScreen({ ...vm.energyVM(null), sections: [], chrome })).includes('Noch keine Energiedaten.'));
  assert.strictEqual(vm.groupVM(model, states, 'energy').title, 'Energie');
  // climate
  const deC = vm.climateVM(cpay);
  assert.deepStrictEqual(deC.modeButtons.map((m) => m.label), ['Komfort', 'Öko', 'Abwesend']);
  assert.strictEqual(deC.rows[0].targetText, '21,0 °C');
  assert.strictEqual(deC.rows[0].nowText, 'Jetzt 21.5 °C', 'the server text itself stays as delivered (known gap)');
  assert.ok(deC.summary.startsWith('7 °C draußen') && deC.dryRunNote.startsWith('Der Klima-Zeitplan ist im Vorschaumodus'));
  const deCa = all(v.climateScreen({ ...deC, chrome }));
  assert.ok(deCa.some((d) => d.attrs['aria-label'] === 'Heizmodus') && deCa.some((d) => d.attrs['aria-label'] === 'Zieltemperatur Office verringern') && deCa.some((d) => d.attrs['aria-label'] === 'Zeitplan für Kitchen fortsetzen'));
  assert.ok(text(v.climateScreen({ ...vm.climateVM({ ...cpay, zones: [] }), chrome })).includes('Noch keine Räume.'));
  // account sheet, language select, login, offline, chat
  const deAcc = all(v.accountDialog(vm.accountVM({ ...model.user, lang: null }, { tokens: [{ id: 't1', label: 'Grafana', scopes: ['read'] }], max: 10, message: 'x' }, { kind: 'install', text: vm.installHint({ secure: true, standalone: false, ios: false, promptAvailable: true }).text })));
  assert.ok(deAcc.some((d) => d.attrs.id === 'account-title' && text(d) === 'Konto: Anna'));
  assert.ok(deAcc.some((d) => d.attrs['aria-label'] === 'Token Grafana widerrufen'));
  assert.ok(text({ tag: 'x', attrs: {}, children: deAcc.filter((d) => d.tag === 'h3') }).includes('PIN ändern'));
  assert.ok(deAcc.some((d) => d.attrs['data-act'] === 'install' && text(d) === 'App installieren'));
  const langSel = deAcc.find((d) => d.tag === 'select' && d.attrs['data-act'] === 'lang');
  assert.strictEqual(langSel.attrs.id, 'lang-select');
  assert.ok(deAcc.some((d) => d.tag === 'label' && d.attrs.for === 'lang-select' && text(d) === 'Sprache'));
  assert.deepStrictEqual(langSel.children.map((o) => [o.attrs.value, text(o), 'selected' in o.attrs]), [['', 'Haushalt (Standard)', true], ['de', 'Deutsch', false], ['en', 'English', false]]);
  const enSel = all(v.accountDialog(vm.accountVM({ ...model.user, lang: 'en' }, { tokens: [], max: 10 }, null))).find((d) => d.tag === 'select' && d.attrs.id === 'lang-select');
  assert.deepStrictEqual(enSel.children.map((o) => 'selected' in o.attrs), [false, false, true], 'the own choice is selected, null = household');
  assert.deepStrictEqual(vm.langOptions(null).value, '');
  // start screen: a hash route always wins, guests never
  assert.strictEqual(vm.startRoute('', 'user', 'me'), 'me');
  assert.strictEqual(vm.startRoute('#/energy', 'user', 'me'), 'home');
  assert.strictEqual(vm.startRoute('#/home', 'admin', 'me'), 'home');
  assert.strictEqual(vm.startRoute('', 'guest', 'me'), 'home');
  assert.strictEqual(vm.startRoute('', 'user', 'home'), 'home');
  assert.strictEqual(vm.startRoute('', 'user', undefined), 'home');
  assert.strictEqual(vm.startRoute('#', 'user', 'me'), 'me');
  const startSel = all(v.accountDialog(vm.accountVM({ ...model.user, role: 'user' }, { tokens: [], max: 10 }, null, '', { start: 'me' }))).find((d) => d.tag === 'select' && d.attrs['data-act'] === 'start');
  assert.strictEqual(startSel.attrs.id, 'start-select');
  assert.deepStrictEqual(startSel.children.map((o) => [o.attrs.value, text(o), 'selected' in o.attrs]), [['home', 'Home', false], ['me', 'Meine Ansicht', true]]);
  const startDlg = all(v.accountDialog(vm.accountVM({ ...model.user, role: 'user' }, { tokens: [], max: 10 }, null, '', { start: 'me' })));
  assert.ok(startDlg.some((d) => d.tag === 'label' && d.attrs.for === 'start-select' && text(d) === 'Beim Öffnen anzeigen'));
  assert.ok(!all(v.accountDialog(vm.accountVM({ ...model.user, role: 'guest' }, { tokens: [], max: 10 }, null, '', { start: 'me' }))).some((d) => d.attrs.id === 'start-select'), 'guests have no start select');
  assert.ok(!all(v.accountDialog(vm.accountVM({ ...model.user, role: 'user' }, { tokens: [], max: 10 }, null))).some((d) => d.attrs.id === 'start-select'), 'hidden until the start is loaded');
  assert.ok(text(v.loginScreen({ users: [{ id: 'a', name: 'Anna', role: 'user' }, { id: 'g', name: 'Gast', role: 'guest' }], hasGuest: true, selected: null, error: '' })).includes('Als Gast fortfahren'));
  const dePin = all(v.loginScreen({ users: [], hasGuest: false, selected: { id: 'a', name: 'Anna', role: 'user' }, error: '' }));
  assert.ok(dePin.some((d) => d.attrs['aria-label'] === 'Letzte Ziffer löschen') && dePin.some((d) => d.attrs.type === 'submit' && text(d) === 'Anmelden'));
  assert.ok(text(v.offlineScreen()).includes('Hub nicht erreichbar, neuer Versuch'));
  assert.strictEqual(vm.tokenScopeText(['read']), 'Nur lesen');
  assert.strictEqual(vm.chatErrorText(503), 'Der Assistent ist gerade nicht verfügbar. Ihre Kacheln funktionieren weiter.');
  assert.strictEqual(vm.aiRequestVM('x', 'sent').message, 'Zur Prüfung an den Admin gesendet.');
  assert.ok(all(v.chatDialog(vm.chatVM(C0))).some((d) => d.tag === 'label' && text(d) === 'Nachricht an den Assistenten'));
  assert.deepStrictEqual(vm.chatVM({ ...C0, items: [{ ...card, state: 'done', results: [{ text: 'A', ok: true, detail: 'Done' }] }] }, 1).items[0].results.map((x) => x.text), ['\u2713 Erledigt: A']);
  assert.strictEqual(vm.shortcutsVM({ webhooks: [], scenes: [{ tileId: 't', label: 'Nacht', path: '/p' }], https: false }, 'http://h').urls[0].label, 'Szene „Nacht“');
  // locks stay a two-tap action whatever the language (the logic does not depend on text)
  assert.deepStrictEqual(vm.lockTapState(null, 1000, true), { send: false, armedAt: 1000 });

  // help sheet: entries for the app only (audience app or both), search, no admin-only entry, no unresolved placeholder
  const INDEX = require('../lib/core/i18n').readModuleJson('help-index.mjs');
  for (const lang of ['de', 'en']) {
    i18n.setMessages(lang, cats[lang]);
    const hv = vm.helpVM(INDEX, '', null, 'http://192.168.1.5:8821');
    const ids = hv.entries.map((e) => e.id);
    assert.deepStrictEqual(ids, Object.keys(INDEX).filter((k) => INDEX[k].audience !== 'admin'), 'exactly the app and both entries, in index order');
    for (const need of ['app.guest', 'app.pin', 'app.install', 'app.tiles', 'app.energy', 'app.climate', 'app.chat', 'app.offline']) assert.ok(ids.includes(need), `${lang} ${need}`);
    assert.ok(!ids.some((id) => INDEX[id].audience === 'admin') && !ids.some((id) => /^page\.|^rules\.|^backup\./.test(id)), 'no admin-only entry');
    for (const e of hv.entries) assert.ok(e.title && e.short && e.long.length >= 1 && ![e.title, e.short, ...e.long].some((x) => /\{\w+\}|^help\./.test(x)), `${lang} ${e.id} resolved`);
    assert.ok(hv.entries.find((e) => e.id === 'app.install').long.some((x) => x.includes('http://192.168.1.5:8821')), 'userAppUrl is the app address');
    assert.ok(!vm.helpVM(INDEX, '', null, '').entries.find((e) => e.id === 'app.install').long.join(' ').includes('{'), 'unresolved placeholder dropped');
    assert.ok(vm.helpVM(INDEX, 'zzzz', null).empty);
    assert.deepStrictEqual(vm.helpVM(INDEX, lang === 'de' ? 'Sprechblase' : 'speech bubble').entries.map((e) => e.id), ['app.chat']);
  }
  i18n.setMessages('de', cats.de);
  assert.deepStrictEqual(vm.helpVM(INDEX, 'sprechblase').entries.map((e) => e.id), ['app.chat']);
  assert.deepStrictEqual(vm.helpVM(INDEX, 'ohne verbindung').entries.map((e) => e.id), ['app.offline']);
  const hd = all(v.helpDialog(vm.helpVM(INDEX, '', 'app.tiles')));
  assert.ok(hd[0].tag === 'dialog' && hd[0].attrs['aria-labelledby'] === 'help-title' && hd.some((d) => d.attrs.id === 'help-title' && text(d) === 'Hilfe'));
  const hq = hd.find((d) => d.tag === 'input' && d.attrs.id === 'help-q');
  assert.ok(hq.attrs.type === 'search' && hd.some((d) => d.tag === 'label' && d.attrs.for === 'help-q' && text(d) === 'Hilfe durchsuchen'));
  assert.ok(hd.some((d) => d.tag === 'details' && d.attrs['data-help'] === 'app.tiles' && 'open' in d.attrs) && hd.filter((d) => d.tag === 'details').length === vm.helpVM(INDEX).entries.length);
  assert.ok(hd.filter((d) => d.tag === 'details').every((d) => d.children[0].tag === 'summary' && d.children.length >= 2));
  assert.ok(hd.some((d) => d.attrs['data-act'] === 'closehelp') && all(deHome).some((d) => d.attrs['data-act'] === 'openhelp' && d.attrs['aria-label'] === 'Hilfe'));
  assert.ok(text(v.helpList(vm.helpVM(INDEX, 'qqqq'))).includes('Nichts gefunden.'));
  // the app source: the language comes from the server, never from the browser; textContent only
  const appSrc = require('node:fs').readFileSync(path.join(__dirname, '../lib/web/app/app.mjs'), 'utf8');
  for (const f of ['app.mjs', 'vm.mjs', 'views.mjs', 'i18n.mjs']) {
    const code = require('node:fs').readFileSync(path.join(__dirname, '../lib/web/app', f), 'utf8').replace(/\/\/.*$/gm, '');
    assert.ok(!/navigator\.(language|languages)|Accept-Language|toLocale/i.test(code), `${f} must not read the browser language or locale`);
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML/.test(code), `${f}: no HTML strings`);
  }
  assert.ok(/bootLang\(body\)/.test(appSrc) && /bootLang\(null, o\)/.test(appSrc) && /import\(`\.\/i18n-\$\{c\}\.mjs`\)/.test(appSrc) && /documentElement\.lang = c/.test(appSrc), 'boot: me.lang / login-options.lang, dynamic catalogue import, html lang');
  assert.ok(/api\('lang', \{ method: 'PUT'/.test(appSrc), 'the select saves through PUT lang');
  // route-change cross-fade: only route() animates, API and reduced-motion guarded; first-load placeholder for Energy/Climate
  assert.deepStrictEqual([...appSrc.matchAll(/\brender\(([^)]+)\)/g)].map((m) => m[1]).filter((a) => a !== 'animate = false'), ['S.route !== prev'], 'only route() animates');
  assert.ok(/document\.startViewTransition && !calm\.matches\) document\.startViewTransition\(draw\)/.test(appSrc) && /prefers-reduced-motion: reduce/.test(appSrc));
  assert.ok(/async function loadEnergy\(\) \{\s*if \(!S\.model\) return;/.test(appSrc) && /async function loadClimate\(\) \{\s*if \(!S\.model\) return;/.test(appSrc));
  assert.ok(/S\.energy = undefined; S\.climate = undefined/.test(appSrc));
  assert.ok(/::view-transition-old\(root\), ::view-transition-new\(root\) \{ animation-duration: \.15s; \}/.test(require('node:fs').readFileSync(path.join(__dirname, '../lib/web/app/app.css'), 'utf8')));
  // flicker fixes: unchanged data does not re-render; the shell survives navigation; no cross-fade on iOS; scroll to top on a route change
  assert.ok(/const before = JSON\.stringify\(S\.energy\);[\s\S]*JSON\.stringify\(S\.energy\) !== before\) render\(\);/.test(appSrc) && /const before = JSON\.stringify\(S\.climate\);[\s\S]*!climateBusy\(\) && JSON\.stringify\(S\.climate\) !== before\) render\(\);/.test(appSrc), 'loads compare before render');
  assert.ok(/addEventListener\('energy'.*JSON\.stringify\(S\.energy\) !== before\) render\(\)/.test(appSrc) && /addEventListener\('climate'.*JSON\.stringify\(S\.climate\) !== before\) render\(\)/.test(appSrc), 'SSE handlers compare before render');
  assert.ok(/patchShell\(root\.firstElementChild, next\)\) root\.replaceChildren\(next\)/.test(appSrc) && !/root\.replaceChildren\(mount\(desc\)\)/.test(appSrc) && /\.replaceWith\(next\.querySelector\(q\)\)/.test(appSrc) && /cn\.replaceWith\(nn\)/.test(appSrc), 'draw patches the shell, nav kept when the links match');
  assert.ok(/animate && !ios && document\.startViewTransition/.test(appSrc) && /const ios = detectIos\(navigator\.userAgent, navigator\.maxTouchPoints\);\s*\n\s*\/\/ ponytail/.test(appSrc), 'no cross-fade on iOS');
  assert.ok(/if \(S\.route !== prev\) window\.scrollTo\(\{ top: 0, behavior: 'instant' \}\);\s*render\(S\.route !== prev\)/.test(appSrc), 'route change scrolls to top instantly');

  // regression: api() prefixes /api/v1/app/, so a leading slash made /api/v1/app//ai/requests (404)
  const src = require('node:fs').readFileSync(path.join(__dirname, '../lib/web/app/app.mjs'), 'utf8');
  assert.ok(!/\bapi\(\s*['"`]\//.test(src), 'api() paths must not start with a slash');
  assert.ok(/api\('ai\/requests'/.test(src));
  // F3 alerts strip: texts from app.alerts.kind.*, hidden when empty, read-only (no acknowledge control), no key/href in the rows
  const NOW = 1700000000000;
  const alertRows = [{ kind: 'battery', level: 'warn', name: 'Lampe', room: 'Wohnzimmer', sinceMs: 3 * 3600000, tileId: 'lamp' }, { kind: 'weather.heat', level: 'warn', name: '', room: '', sinceMs: 60000, tileId: null }, { kind: 'hcu', level: 'err', name: '', room: '', sinceMs: 0, tileId: null }];
  for (const [lang, want] of [['de', ['Batterie schwach: Lampe', 'Hitzewarnung', 'Keine Verbindung zur Zentrale']], ['en', ['Battery low: Lampe', 'Heat warning', 'No connection to the controller']]]) {
    i18n.setMessages(lang, cats[lang]);
    const rows = vm.alertsVM(alertRows, NOW);
    assert.deepStrictEqual(rows.map((r) => r.text), want, lang);
    assert.deepStrictEqual(rows.map((r) => r.icon), ['battery', 'warn', 'warn']);
    assert.deepStrictEqual(rows.map((r) => r.tileId), ['lamp', null, null]);
    assert.ok(rows[0].sinceText && rows[1].sinceText && rows[2].sinceText === '');
    const strip = v.alertsStrip(rows);
    assert.ok(text(strip).includes(want[0]) && text(strip).includes(lang === 'de' ? 'Aktuelle Warnungen' : 'Current warnings') && text(strip).includes('(3)'));
    assert.deepStrictEqual(all(strip).filter((d) => d.tag === 'button').map((d) => d.attrs['data-act']), ['alert'], 'one tappable row, no acknowledge buttons');
    assert.ok(!all(strip).some((d) => d.tag === 'a' || d.attrs.href || d.tag === 'form'));
  }
  // regression: sinceMs is a duration; it was read as a timestamp ("vor 20788 Tagen")
  for (const [lang, want] of [['de', 'vor 20 Minuten'], ['en', '20 minutes ago']]) {
    i18n.setMessages(lang, cats[lang]);
    assert.strictEqual(vm.alertsVM([{ kind: 'window', name: 'Schlafzimmer', sinceMs: 20 * 60000, tileId: 't' }], NOW)[0].sinceText, want, lang);
    for (const bad of [1.7e12, -5, NaN, undefined]) assert.strictEqual(vm.alertsVM([{ kind: 'window', name: 'x', sinceMs: bad, tileId: 't' }], NOW)[0].sinceText, '', String(bad));
    assert.ok(!/\d{4,}/.test(vm.alertsVM(alertRows, NOW).map((r) => r.sinceText).join(' ')));
  }
  assert.strictEqual(v.alertsStrip([]), null, 'strip hidden when empty');
  assert.strictEqual(v.alertsStrip(undefined), null);
  assert.ok(!all(v.homeScreen({ ...vm.homeVM(model, states, 0), alerts: vm.alertsVM(alertRows, NOW), chrome })).some((d) => d.attrs.id === 'alerts-strip'), 'home never shows the strip');
  const inboxOf = (alerts) => all(v.inboxScreen({ ...vm.inboxVM(null, NOW), alerts, chrome }));
  assert.ok(!inboxOf([]).some((d) => d.attrs.id === 'alerts-strip'), 'messages: no strip without warnings');
  assert.ok(inboxOf(vm.alertsVM(alertRows, NOW)).some((d) => d.attrs.id === 'alerts-strip'), 'messages: strip with warnings');
  assert.strictEqual(vm.pageOfTile(model, model.panels[0].tiles[0].id), 0);
  assert.strictEqual(vm.pageOfTile(model, 'nope'), -1);
  // app.mjs: loaded on connect and on the payload-free event, never for guests
  assert.ok(/addEventListener\('alerts'/.test(src) && /api\('alerts'\)/.test(src) && /role === 'guest'\) \{ S\.alerts = \[\]/.test(src));
  // panel-tile extras: shutter tap direction, quick buttons, thermostat big value (phase 3)
  {
    const blind = { id: 'b1', label: 'Raffstore', sub: '', icon: 'blind', kind: 'level', tone: 'cool', shutter: { updown: true, presets: [{ i: 0, label: 'Shade', pct: 80 }, { i: 1, label: 'Gap', pct: 30 }] } };
    const light = { id: 'd1', label: 'Dim', sub: '', icon: 'light', kind: 'level', tone: 'warm' };
    // shutter on = not fully closed: tap closes (1); closed: tap opens (0). A light that is on goes off.
    assert.strictEqual(vm.tapLevel(blind, { on: true }), 1);
    assert.strictEqual(vm.tapLevel(blind, { on: false }), 0);
    assert.strictEqual(vm.tapLevel(blind, {}), 0, 'unknown state opens');
    assert.strictEqual(vm.tapLevel(light, { on: true }), 0);
    // the icon is decoration: shutter config makes an awning behave like a blind; without it the tile is a plain level tile
    const aw = { ...blind, icon: 'awning' };
    assert.strictEqual(vm.tapLevel(aw, { on: true }), 1);
    assert.strictEqual(vm.tapLevel(aw, { on: false }), 0);
    assert.strictEqual(vm.levelPct(aw, 0.25), 75);
    assert.strictEqual(vm.levelValue(aw, 75), 0.25);
    const awPlain = { id: 'a2', label: 'Awn', sub: '', icon: 'awning', kind: 'level', tone: 'cool' };
    assert.strictEqual(vm.levelPct(awPlain, 0.25), 25);
    assert.strictEqual(vm.tapLevel(awPlain, { on: true }), 0);
    {
      const fl = (d, out = []) => { out.push(d); (d.children || []).forEach((c) => typeof c === 'object' && fl(c, out)); return out; };
      const rng = fl(v.tile(vm.tileVM(aw, { id: 'b1', on: true, value: 0.2, available: true, text: '' }))).find((d) => d.attrs && d.attrs.type === 'range');
      assert.ok(rng && rng.attrs['aria-valuetext'] === i18n.t('app.tile.pctOpen', { pct: 80 }), 'awning shutter slider: pctOpen text');
    }
    assert.strictEqual(vm.tapLevel(light, { on: false }), 1);
    assert.deepStrictEqual([vm.shutterBody('level', 'up'), vm.shutterBody('level', 'down')], [{ value: 0 }, { value: 1 }]);
    assert.deepStrictEqual([vm.shutterBody('toggle', 'up'), vm.shutterBody('toggle', 'down')], [{ value: true }, { value: false }], 'toggle link needs booleans');
    assert.deepStrictEqual(vm.shutterBody('level', 'preset', 1), { preset: 1 });
    const bs = { id: 'b1', on: true, text: '20 % closed', value: 0.2, available: true, extra: [{ attr: 'tilt', text: 'Tilt 50 %' }, { label: 'Wind', text: '3 m/s' }, { attr: 'x', text: '' }] };
    const bvm = vm.tileVM(blind, bs);
    assert.deepStrictEqual([bvm.extra, bvm.big, bvm.updown, bvm.presets.map((q) => q.i)], [['Tilt 50 %', '3 m/s'], '', true, [0, 1]]);
    const plain = vm.tileVM(light, null);
    assert.deepStrictEqual([plain.extra, plain.big, plain.updown, plain.presets], [[], '', false, []]);
    // views: buttons are separate from the tile tap, named, carry only the tile id
    const flat = (d, out = []) => { out.push(d); (d.children || []).forEach((c) => typeof c === 'object' && flat(c, out)); return out; };
    const nodes = flat(v.tile(bvm));
    const acts = nodes.filter((d) => d.attrs && d.attrs['data-act'] === 'shutter');
    assert.deepStrictEqual(acts.map((d) => d.attrs['data-do']), ['up', 'down', 'preset', 'preset']);
    assert.ok(acts.every((d) => d.tag === 'button' && d.attrs['aria-label'] && d.attrs['data-id'] === 'b1'));
    assert.ok(/Shade.*80 % closed/.test(acts[2].attrs['aria-label']));
    assert.strictEqual(nodes.filter((d) => d.attrs && d.attrs['data-act'] === 'press').length, 1);
    assert.ok(!nodes.some((d) => d.attrs && d.attrs.class === 'tile-acts' && nodes.find((p) => p.attrs && p.attrs.class === 'tile-btn' && flat(p).includes(d))), 'acts are not inside the tap button');
    assert.ok(nodes.some((d) => d.attrs && d.attrs.class === 'tile-extra'));
    // unavailable: buttons disabled; no shutter config: no group
    assert.ok(flat(v.tile(vm.tileVM(blind, { ...bs, available: false }))).filter((d) => d.attrs && d.attrs['data-act'] === 'shutter').every((d) => d.attrs['aria-disabled'] === 'true'));
    assert.ok(!flat(v.tile(plain)).some((d) => d.attrs && d.attrs.class === 'tile-acts'));
    // stop: its own button after up/down, also when the tile has neither direction buttons nor positions
    assert.deepStrictEqual(vm.shutterBody('level', 'stop'), { stop: true });
    assert.deepStrictEqual(vm.shutterBody('toggle', 'stop'), { stop: true });
    const stopDos = (shutter) => flat(v.tile(vm.tileVM({ ...blind, shutter }, bs))).filter((d) => d.attrs && d.attrs['data-act'] === 'shutter').map((d) => d.attrs['data-do']);
    assert.deepStrictEqual(stopDos({ ...blind.shutter, stop: true }), ['up', 'down', 'stop', 'preset', 'preset']);
    assert.deepStrictEqual(stopDos({ updown: false, presets: [], stop: true }), ['stop']);
    assert.strictEqual(vm.tileVM(blind, bs).stop, false);
    // thermostat: big value replaces the text, stepper kept, extras small
    const heat = { id: 'h1', label: 'Heat', sub: '', icon: 'heat', kind: 'setpoint', tone: 'cool' };
    const hn = flat(v.tile(vm.tileVM(heat, { id: 'h1', text: '21 °C', value: 21, min: 5, max: 30, available: true, big: '19.5 °C', extra: [{ attr: 'humidity', text: '45 %' }] })));
    assert.ok(hn.some((d) => d.attrs && d.attrs.class === 'tile-state tile-big' && d.children[0] === '19.5 °C'));
    assert.strictEqual(hn.filter((d) => d.attrs && d.attrs['data-act'] === 'step').length, 2);
    assert.ok(hn.some((d) => d.attrs && d.attrs.class === 'tile-extra'));
    // no entity or rule ids can appear: only data-id of the tile itself
    assert.ok(nodes.every((d) => !d.attrs || Object.keys(d.attrs).every((k) => !/entity|rule/i.test(k))));
    // app.mjs wiring: tap uses tapLevel (not the old same-state toggle), shutter buttons go through shutterBody with a busy guard
    const appSrc = require('node:fs').readFileSync(path.join(__dirname, '../lib/web/app/app.mjs'), 'utf8');
    assert.ok(/value: tapLevel\(t, s\)/.test(appSrc) && !/value: s\.on \? 0 : 1/.test(appSrc));
    assert.ok(/shutterBody\(t\.kind/.test(appSrc) && /S\.busy\.has\(key\)/.test(appSrc));
  }
  // Liquid Glass additions
  {
    const fs = require('node:fs');
    const kids = (d, fn) => { if (typeof d === 'string') return; fn(d); d.children.forEach((c) => kids(c, fn)); };
    const list = (d) => { const o = []; kids(d, (x) => o.push(x)); return o; };
    const txt = (d) => (typeof d === 'string' ? d : d.children.map(txt).join(''));
    assert.deepStrictEqual([4, 5, 10, 11, 17, 18, 21, 22].map(vm.greetingKey), ['night', 'morning', 'morning', 'day', 'day', 'evening', 'evening', 'night']);
    const cm = { theme: 'dark', user: { id: 'u', name: 'Anna', role: 'user' }, lights: 2, groups: ['energy', 'climate'], hour: 19, date: { day: 1, d: 12, m: 0 } };
    const hv = { pages: [], rooms: [], now: [], scenes: [], alerts: [], chrome: cm };
    i18n.setMessages('de', cats.de);
    const hd = list(v.homeScreen(hv));
    assert.ok(hd.some((d) => d.attrs && d.attrs.class === 'top-greet' && txt(d) === 'Guten Abend, Anna'));
    assert.ok(hd.some((d) => d.attrs && d.attrs.class === 'top-date' && txt(d) === 'Montag, 12. Januar'));
    assert.ok(hd.some((d) => d.attrs && d.attrs.id === 'lights-on') && ['openhelp', 'theme', 'alloff', 'openaccount'].every((a) => hd.some((d) => d.attrs && d.attrs['data-act'] === a)));
    const other = list(v.scenesScreen({ scenes: [], automations: [], chrome: cm }));
    assert.ok(!other.some((d) => d.attrs && d.attrs.class === 'top-greet'), 'greeting only on Home');
    const navs = list(v.nav('home', cm)).filter((d) => d.tag === 'a');
    assert.ok(navs.length >= 4 && navs.every((a) => a.children[0].tag === 'svg' && a.children[1].attrs.class === 'nav-label'));
    assert.deepStrictEqual(v.NAV.map((n) => n[1]), ['home', 'star', 'spark', 'energy', 'thermo']);
    const icons = (await app('icons.mjs')).default;
    assert.ok(['star', 'thermo', 'up', 'down', 'spark'].every((k) => typeof icons[k] === 'string'));
    const sh = { id: 'b1', label: 'Raffstore', sub: '', icon: 'blind', kind: 'level', tone: 'cool', shutter: { updown: true, presets: [{ i: 0, label: 'Shade', pct: 80 }] } };
    const st = list(v.tile(vm.tileVM(sh, { id: 'b1', text: '20 %', value: 0.2, available: true })));
    assert.ok(/\bshutter\b/.test(st[0].attrs.class) && /kind-level/.test(st[0].attrs.class));
    const acts = st.filter((d) => d.attrs && d.attrs['data-act'] === 'shutter');
    assert.deepStrictEqual(acts.map((a) => a.attrs['data-do']), ['up', 'down', 'preset']);
    assert.ok(acts.every((a) => a.children[0].tag === 'svg' && a.children[0].attrs['aria-hidden'] === 'true'));
    const css = fs.readFileSync(path.join(__dirname, '../lib/web/app/app.css'), 'utf8');
    assert.ok(/prefers-reduced-transparency/.test(css) && /prefers-contrast/.test(css));
    assert.ok(!/\.tb-min[^{]*\.nav-label[^{]*\{[^}]*display:\s*none/.test(css), 'shrunk tab bar keeps accessible names');
    assert.ok(!/style=|<style/.test(fs.readFileSync(path.join(__dirname, '../lib/web/app/index.html'), 'utf8')), 'CSP: no inline style');
  }
  // lock confirm dialog, scene confirm badge, heating chip, preset highlight
  {
    i18n.setMessages('en', cats.en);
    const fs = require('node:fs');
    const kids = (d, fn) => { if (typeof d === 'string') return; fn(d); d.children.forEach((c) => kids(c, fn)); };
    const list = (d) => { const o = []; kids(d, (x) => o.push(x)); return o; };
    const txt = (d) => (typeof d === 'string' ? d : d.children.map(txt).join(''));
    const dlg = v.lockDialog({ id: 'door1', label: 'Front door', scene: false });
    assert.ok(dlg.tag === 'dialog' && dlg.attrs.id === 'lock-dialog' && /\balert\b/.test(dlg.attrs.class));
    const title = list(dlg).find((d) => d.tag === 'h2');
    assert.ok(title.attrs.id === dlg.attrs['aria-labelledby'] && txt(title) === 'Unlock Front door?', 'dialog is labelled by its title');
    assert.ok(list(dlg).some((d) => d.attrs && d.attrs.class === 'big-ic'));
    const confirmBtn = list(dlg).find((d) => d.attrs && d.attrs['data-act'] === 'lockconfirm');
    assert.deepStrictEqual(Object.keys(confirmBtn.attrs).filter((k) => k.startsWith('data-')).sort(), ['data-act', 'data-id']);
    assert.strictEqual(confirmBtn.attrs['data-id'], 'door1');
    assert.ok(list(dlg).some((d) => d.attrs && d.attrs['data-act'] === 'lockcancel'));
    assert.strictEqual(txt(list(v.lockDialog({ id: 's', label: 'Away', scene: true })).find((d) => d.tag === 'h2')), 'Run Away?');
    // DENY: opening the dialog must never send; only lockconfirm reaches press(), and it re-checks state first
    const appSrc2 = fs.readFileSync(path.join(__dirname, '../lib/web/app/app.mjs'), 'utf8');
    const onPressSrc = appSrc2.slice(appSrc2.indexOf('function onPress('), appSrc2.indexOf('// Up/Down/preset'));
    assert.ok(onPressSrc.indexOf('openLockDialog(t); return;') > 0 && onPressSrc.indexOf('openLockDialog(t); return;') < onPressSrc.indexOf('press('), 'locked branch returns before press(');
    const confirmSrc = appSrc2.slice(appSrc2.indexOf('function onLockConfirm('), appSrc2.indexOf('function onPress('));
    assert.ok(/s\.available === false\) return/.test(confirmSrc) && /s\.on !== true\) return/.test(confirmSrc), 'confirm re-checks available and still locked');
    assert.ok(!/openLockDialog[^;]*press\(/.test(appSrc2.slice(appSrc2.indexOf('function openLockDialog('), appSrc2.indexOf('const closeLockDialog'))), 'opening sends nothing');
    assert.strictEqual((appSrc2.match(/press\(id, \{\}\)/g) || []).length, 1, 'press(id, {}) appears once: in onLockConfirm');
    assert.ok(/press\(id, \{\}\)/.test(confirmSrc));
    assert.ok(/act === 'lockconfirm'\) onLockConfirm\(id\)/.test(appSrc2));
    // "Open" (pull the latch): the tile button only when the server flagged a lock toggle tile
    {
      const lockT = { id: 'L1', label: 'Door', sub: '', icon: 'lock', kind: 'toggle', lock: true };
      assert.strictEqual(vm.tileVM({ ...lockT, latch: true }, { available: true, on: true }).latch, true);
      assert.strictEqual(vm.tileVM(lockT, { available: true, on: true }).latch, false);
      assert.strictEqual(vm.tileVM({ ...lockT, latch: 'yes' }, null).latch, false);
      assert.strictEqual(vm.tileVM({ ...lockT, lock: undefined, latch: true }, null).latch, false, 'not a lock tile');
      const hasLatch = (x) => list(v.tile(x)).filter((d) => d.attrs && d.attrs['data-act'] === 'latch');
      assert.strictEqual(hasLatch(vm.tileVM(lockT, { available: true, on: true })).length, 0);
      const lb = hasLatch(vm.tileVM({ ...lockT, latch: true }, { available: true, on: true }));
      assert.strictEqual(lb.length, 1);
      assert.strictEqual(lb[0].attrs['data-id'], 'L1');
      assert.strictEqual(lb[0].attrs['aria-label'], 'Open Door (pull the latch)');
      assert.strictEqual(txt(lb[0]), 'Open');
      const both = v.lockDialog({ id: 'L1', label: 'Door', passkey: true, latch: true, unlock: true });
      const lc = list(both).find((d) => d.attrs && d.attrs['data-act'] === 'lockconfirm');
      const ac = list(both).find((d) => d.attrs && d.attrs['data-act'] === 'latchconfirm');
      assert.deepStrictEqual(Object.keys(lc.attrs).filter((k) => k.startsWith('data-')).sort(), ['data-act', 'data-id']);
      assert.deepStrictEqual(Object.keys(ac.attrs).filter((k) => k.startsWith('data-')).sort(), ['data-act', 'data-id']);
      assert.ok(lc.attrs['aria-disabled'] === 'true' && ac.attrs['aria-disabled'] === 'true', 'both wait for the Face ID challenge');
      assert.ok(txt(both).includes('Open also pulls the latch.'));
      const only = v.lockDialog({ id: 'L1', label: 'Door', latch: true, unlock: false });
      assert.ok(!list(only).some((d) => d.attrs && d.attrs['data-act'] === 'lockconfirm'), 'unlocked door: no Unlock button');
      assert.ok(list(only).some((d) => d.attrs && d.attrs['data-act'] === 'latchconfirm'));
      assert.strictEqual(txt(list(only).find((d) => d.tag === 'h2')), 'Open Door?');
      assert.ok(txt(only).includes('Open pulls the latch.'));
      assert.ok(!list(v.lockDialog({ id: 'L1', label: 'Door', scene: false })).some((d) => d.attrs && d.attrs['data-act'] === 'latchconfirm'), 'no latch button without the flag');
      for (const k of ['app.lock.open', 'app.lock.openLabel', 'app.lock.askOpen', 'app.lock.askOpenText', 'app.lock.askOpenTextPk', 'app.lock.openNote', 'panels.latch.on', 'panels.latch.hint', 'panels.err.latchFit']) {
        assert.ok(cats.de[k] && cats.en[k] && cats.de[k] !== cats.en[k], k);
      }
      assert.strictEqual(cats.de['app.lock.open'], 'Öffnen');
      const src = fs.readFileSync(path.join(__dirname, '../lib/web/app/app.mjs'), 'utf8');
      const lconf = src.slice(src.indexOf('function onLatchConfirm('), src.indexOf('function onLockConfirm('));
      assert.ok(!/\bawait\b/.test(lconf) && !/async function onLatchConfirm/.test(src), 'onLatchConfirm stays synchronous');
      assert.ok(/t\.latch !== true/.test(lconf) && /s\.available === false/.test(lconf), 'confirm re-checks the flag and availability');
      assert.ok(lconf.includes('press(id, { latch: true') && lconf.includes('navigator.credentials.get(passkeyGetOptions(pk.opts))'));
      const lopen = src.slice(src.indexOf('function onLatch('), src.indexOf('function onLatchConfirm('));
      assert.ok(!/press\(/.test(lopen) && lopen.includes('openLockDialog(t)'), 'onLatch only opens the dialog');
      assert.ok(/act === 'latch'\) onLatch\(id\)/.test(src) && /act === 'latchconfirm'\) onLatchConfirm\(id\)/.test(src));
    }
    assert.ok(!/lockTapState/.test(appSrc2), 'two-tap logic is gone from the app');
    assert.strictEqual(typeof vm.lockTapState, 'function');
    // scene confirm badge
    const sc = { id: 'sc1', label: 'Away', sub: '', icon: 'scene', kind: 'scene', tone: 'cool' };
    const badge = (t) => list(v.tile(vm.tileVM(t, { id: t.id, available: true }))).filter((d) => d.attrs && d.attrs.class === 'badge');
    assert.deepStrictEqual(badge({ ...sc, confirm: true }).map(txt), ['Confirmation']);
    assert.strictEqual(badge(sc).length, 0, 'a plain scene has no badge');
    assert.strictEqual(vm.tileVM({ ...sc, confirm: 'yes' }, null).confirm, false, 'only boolean true counts');
    // heating chip
    const th = { id: 'th1', label: 'Bath', sub: '', icon: 'heat', kind: 'setpoint', tone: 'cool' };
    const chip = (st) => list(v.tile(vm.tileVM(th, { id: 'th1', value: 21, min: 5, max: 30, text: '21 °C', ...st }))).filter((d) => d.attrs && d.attrs.class === 'orb is-heating');
    assert.deepStrictEqual(chip({ available: true, heating: true }).map(txt), ['Heating']);
    assert.strictEqual(chip({ available: true, heating: false }).length, 0);
    assert.strictEqual(chip({ available: false, heating: true }).length, 0, 'no chip on an unavailable tile');
    // preset highlight: data-active, not aria-pressed
    const bl = { id: 'b1', label: 'Blind', sub: '', icon: 'blind', kind: 'level', tone: 'cool', shutter: { updown: true, presets: [{ i: 0, label: 'Shade', pct: 80 }, { i: 1, label: 'Gap', pct: 30 }] } };
    const presetBtns = (value) => list(v.tile(vm.tileVM(bl, { id: 'b1', text: 'x', value, available: true }))).filter((d) => d.attrs && d.attrs['data-do'] === 'preset');
    assert.deepStrictEqual(presetBtns(0.78).map((b) => b.attrs['data-active']), ['true', undefined]);
    assert.deepStrictEqual(presetBtns(0.83).map((b) => b.attrs['data-active']), [undefined, undefined]);
    assert.ok(presetBtns(0.3).every((b) => !('aria-pressed' in b.attrs)) && presetBtns(0.3)[1].attrs['data-active'] === 'true');
    assert.ok([vm.presetOn(0.8, 80), vm.presetOn(0.82, 80), vm.presetOn(0.83, 80), vm.presetOn(null, 80)].join() === 'true,true,false,false');
    assert.ok(/\.act\[data-active=true\]/.test(fs.readFileSync(path.join(__dirname, '../lib/web/app/app.css'), 'utf8')));
    // German: tab label and dialog texts
    i18n.setMessages('de', cats.de);
    assert.strictEqual(txt(list(v.lockDialog({ id: 'd', label: 'Haustür', scene: false })).find((d) => d.tag === 'h2')), 'Haustür entsperren?');
    assert.deepStrictEqual(list(v.tile(vm.tileVM(th, { id: 'th1', value: 21, min: 5, max: 30, text: 'x', available: true, heating: true }))).filter((d) => d.attrs && d.attrs.class === 'orb is-heating').map(txt), ['Heizt']);
    assert.deepStrictEqual(list(v.tile(vm.tileVM({ ...sc, confirm: true }, { id: 'sc1', available: true }))).filter((d) => d.attrs && d.attrs.class === 'badge').map(txt), ['Bestätigung']);
  }
  // Face ID (WebAuthn): helpers, account section, dialog, and the source rules the click handler must keep
  {
    i18n.setMessages('en', cats.en);
    const bytes = new Uint8Array([251, 255, 0, 1, 62]);
    assert.deepStrictEqual([...(await app('vm.mjs')).b64urlToBytes(vm.bytesToB64url(bytes.buffer))], [...bytes]);
    const go = vm.passkeyGetOptions({ publicKey: { challenge: vm.bytesToB64url(bytes), rpId: 'h.example.test', allowCredentials: [{ type: 'public-key', id: vm.bytesToB64url(bytes) }] } });
    assert.ok(go.publicKey.challenge instanceof Uint8Array && go.publicKey.allowCredentials[0].id instanceof Uint8Array);
    const as = vm.passkeyAssertion({ id: 'x', response: { authenticatorData: bytes, clientDataJSON: bytes, signature: bytes } });
    assert.deepStrictEqual(Object.keys(as.response).sort(), ['authenticatorData', 'clientDataJSON', 'signature']);
    const acct = (passkeys, supported = true) => vm.accountVM({ id: 'u', name: 'A', role: 'user' }, { tokens: [], max: 10, passkeys }, null, '', { passkeySupported: supported });
    assert.strictEqual(acct(undefined).passkeys, null, 'hidden until the server says it works here');
    assert.strictEqual(acct({ available: false, items: [] }).passkeys, null);
    assert.deepStrictEqual(acct({ available: true, items: [{ id: 'c1', label: 'iPhone', createdAt: 1, lastUsed: null }] }).passkeys, { items: [{ id: 'c1', label: 'iPhone' }], supported: true });
    const flat = (d) => (typeof d === 'string' ? [d] : [d, ...d.children.flatMap(flat)]);
    const dlg = flat(v.accountDialog(acct({ available: true, items: [{ id: 'c1', label: 'iPhone' }] })));
    assert.ok(dlg.some((d) => d.attrs && d.attrs['data-act'] === 'pkremove' && d.attrs['data-id'] === 'c1') && dlg.some((d) => d.attrs && d.attrs['data-form'] === 'passkey'));
    const lock = flat(v.lockDialog({ id: 't1', label: 'Door', scene: false, passkey: true })).find((d) => d.attrs && d.attrs['data-act'] === 'lockconfirm');
    assert.strictEqual(lock.attrs['aria-disabled'], 'true', 'confirm waits for the challenge');
    assert.strictEqual(flat(v.lockDialog({ id: 't1', label: 'Door', scene: false })).find((d) => d.attrs && d.attrs['data-act'] === 'lockconfirm').attrs['aria-disabled'], undefined);
    const dTitle = (o) => flat(v.lockDialog({ id: 's', label: 'Gate', scene: true, ...o })).filter((d) => typeof d === 'string').join('|');
    assert.ok(dTitle({ plain: true }).includes(cats.en['app.scene.askTextPlain']) && !dTitle({ plain: true }).includes(cats.en['app.scene.askText']));
    assert.ok(dTitle({ plain: true, passkey: true }).includes(cats.en['app.scene.askTextPkPlain']));
    assert.ok(dTitle({ passkey: true }).includes(cats.en['app.scene.askTextPk']));
    assert.strictEqual(flat(v.lockDialog({ id: 's', label: 'Gate', scene: true, passkey: true, plain: true })).find((d) => d.attrs && d.attrs['data-act'] === 'lockconfirm').attrs['aria-disabled'], 'true', 'passkey scene waits for the challenge');
    const appSrc3 = require('node:fs').readFileSync(require('node:path').join(__dirname, '../lib/web/app/app.mjs'), 'utf8');
    assert.ok(/t\.kind === 'scene' && \(t\.confirm === true \|\| t\.passkey === true\)/.test(appSrc3.slice(appSrc3.indexOf('function onPress('))), 'a Face ID scene opens the dialog');
    const tg = (kind, extra) => ({ kind, icon: 'light', ...extra });
    assert.deepStrictEqual(vm.toggleBody(tg('toggle', { lock: true }), { on: false }), { value: true }, 'lock unlocked -> lock');
    assert.deepStrictEqual(vm.toggleBody(tg('toggle'), { on: true }), { value: false });
    assert.deepStrictEqual(vm.toggleBody(tg('automation'), { on: true }), { value: false });
    assert.deepStrictEqual(vm.toggleBody(tg('automation'), { on: false }), { value: true });
    assert.deepStrictEqual(vm.toggleBody(tg('scene'), { on: false }), {});
    assert.deepStrictEqual(vm.toggleBody(tg('fixed'), { on: false }), {});
    assert.deepStrictEqual(vm.confirmBody(tg('toggle')), { value: false });
    assert.deepStrictEqual(vm.confirmBody(tg('automation')), { value: true });
    assert.deepStrictEqual(vm.confirmBody(tg('scene')), {});
    assert.strictEqual(vm.isLockToggle({ icon: 'lock', kind: 'toggle' }), false, 'the icon alone is not a lock');
    assert.strictEqual(vm.isLockToggle({ icon: 'light', kind: 'toggle', lock: true }), true);
    {
      const src2 = require('node:fs').readFileSync(path.join(__dirname, '../lib/web/app/app.mjs'), 'utf8');
      const body = (n) => src2.slice(src2.indexOf(n), src2.indexOf('\n}\n', src2.indexOf(n)));
      assert.ok(body('function onPress').includes('toggleBody(t, s)'));
      assert.ok(body('function onLockConfirm').includes('...confirmBody(t)'));
      assert.ok(body('function patchShell').includes('a.textContent === na[i].textContent'));
      assert.ok(body('async function setLang').includes('openStream()'));
      assert.ok(body('async function allOff').includes('.filter(Boolean)'));
      for (const l of ['de', 'en']) assert.ok(cats[l]['app.hdr.lightsOffSome'], l);
    }
    const fs = require('node:fs');
    const src = fs.readFileSync(path.join(__dirname, '../lib/web/app/app.mjs'), 'utf8');
    const confirm = src.slice(src.indexOf('function onLockConfirm'), src.indexOf('function onPress'));
    assert.ok(!/\bawait\b/.test(confirm) && !/async function onLockConfirm/.test(src), 'onLockConfirm stays synchronous');
    assert.ok(confirm.includes('navigator.credentials.get(passkeyGetOptions(pk.opts))'), 'credentials.get runs inside the click handler');
    assert.ok(src.slice(src.indexOf('function openLockDialog'), src.indexOf('const closeLockDialog')).includes('/challenge`'), 'the challenge is fetched when the dialog opens');
    assert.ok(!/innerHTML|insertAdjacentHTML/.test(src), 'no innerHTML in the app');
    for (const k of ['app.passkey.required', 'app.passkey.unavailable', 'app.passkey.failed']) assert.ok(cats.en[k] && cats.de[k], k);
  }
  // schedulesVM: status text for none / skip / shift later+earlier / off, DE and EN; dialog and section carry the sid only
  {
    const mk = (override, extra = {}) => ({ today: '2026-11-28', maxUntil: '2026-12-29', maxShiftMin: 180, items: [{ sid: 'abc123def456', name: 'Shutters up', mode: 'daily', at: '06:00', canShift: true, override, ...extra }] });
    const one = (o, x) => vm.schedulesVM(mk(o, x)).items[0];
    assert.deepStrictEqual(vm.schedulesVM(null).items, []);
    assert.strictEqual(one(null).when, 'Daily at 06:00');
    assert.strictEqual(one(null).status, 'Running as planned');
    assert.strictEqual(one(null).by, '');
    assert.strictEqual(one({ mode: 'skip', from: '2026-11-28', until: '2026-12-02', by: 'Anna' }).status, 'Paused until 02/12/2026');
    assert.strictEqual(one({ mode: 'skip', from: '2026-11-28', until: '2026-12-02', by: 'Anna' }).by, 'changed by Anna');
    assert.strictEqual(one({ mode: 'skip', from: '2026-12-01', until: '2026-12-02', by: 'Anna' }).status, 'Paused from 01/12/2026 until 02/12/2026');
    assert.strictEqual(one({ mode: 'shift', from: '2026-11-28', until: '2026-12-02', shiftMin: 30, by: 'A' }).status, '30 min later until 02/12/2026');
    assert.strictEqual(one({ mode: 'shift', from: '2026-11-28', until: '2026-12-02', shiftMin: -45, by: 'A' }).status, '45 min earlier until 02/12/2026');
    assert.strictEqual(one({ mode: 'off', from: '2026-11-28', until: '2026-12-02', by: 'A' }).status, 'Off until 02/12/2026');
    const f = one({ mode: 'shift', from: '2026-11-20', until: '2026-12-02', shiftMin: -45, by: 'A' }).form;
    assert.deepStrictEqual([f.mode, f.from, f.until, f.minutes, f.dir, f.hasOverride], ['shift', '2026-11-28', '2026-12-02', 45, 'earlier', true], 'form prefilled from the override, from clamped to today');
    assert.strictEqual(one(null).form.mode, 'skip');
    assert.strictEqual(one({ mode: 'shift', from: '2026-11-28', until: '2026-12-02', shiftMin: 5, by: 'A' }, { canShift: false }).form.mode, 'skip', 'no shift form for an unshiftable schedule');
    const flat = (d) => JSON.stringify(d);
    const scr = v.scenesScreen({ scenes: [], automations: [], aiRequests: false, schedules: vm.schedulesVM(mk(null)), chrome: { hour: 8, date: { day: 1, d: 1, m: 0 }, theme: 'dark', user: { name: 'A', role: 'user' }, lights: 0, groups: [], chat: false } });
    assert.ok(flat(scr).includes('"data-act":"schedopen","data-id":"abc123def456"'), 'open button carries the sid');
    const dlg = flat(v.scheduleDialog(one(null).form));
    assert.ok(dlg.includes('"data-form":"sched"') && dlg.includes('sched-until') && dlg.includes('"min":"2026-11-28"') && dlg.includes('"max":"2026-12-29"'));
    assert.ok(!dlg.includes('schedreset'), 'no reset without an override');
    assert.ok(flat(v.scheduleDialog(one({ mode: 'off', from: '2026-11-28', until: '2026-12-02', by: 'A' }).form)).includes('schedreset'));
    assert.ok(!flat(v.scheduleDialog(one(null, { canShift: false }).form)).includes('sched-min'), 'no minutes field without canShift');
    assert.strictEqual(one(null, { onHoliday: { school: true, public: false } }).when, 'Daily at 06:00 (not on school holidays)');
    assert.strictEqual(one(null, { onHoliday: { school: true, public: true, at: '09:00' } }).when, 'Daily at 06:00 (on school and public holidays at 09:00)');
    assert.strictEqual(one(null, { onHoliday: { school: false, public: false } }).when, 'Daily at 06:00', 'no flag, no suffix');
    assert.strictEqual(vm.schedulesVM(mk(null, { mode: 'interval', everyMin: 15, at: undefined })).items[0].when, 'Every 15 minutes');
    const code = require('node:fs').readFileSync(path.join(__dirname, '../lib/web/app/app.mjs'), 'utf8');
    assert.ok(code.includes("schedules/${encodeURIComponent(sid)}/override") && !/schedules\/\$\{[^}]*profile/i.test(code), 'schedule calls use the sid only');
    i18n.setMessages('de', cats.de);
    assert.strictEqual(one(null).when, 'Täglich um 06:00');
    assert.strictEqual(one(null).status, 'Läuft wie geplant');
    assert.strictEqual(one({ mode: 'skip', from: '2026-11-28', until: '2026-12-02', by: 'Anna' }).status, 'Ausgesetzt bis 02.12.2026');
    assert.strictEqual(one({ mode: 'shift', from: '2026-11-28', until: '2026-12-02', shiftMin: 30, by: 'A' }).status, '30 Min. später bis 02.12.2026');
    assert.strictEqual(one({ mode: 'shift', from: '2026-11-28', until: '2026-12-02', shiftMin: -45, by: 'A' }).status, '45 Min. früher bis 02.12.2026');
    assert.strictEqual(one({ mode: 'off', from: '2026-11-28', until: '2026-12-02', by: 'A' }).status, 'Aus bis 02.12.2026');
    for (const k of Object.keys(cats.en).filter((x) => x.startsWith('app.sched.'))) assert.ok(cats.de[k] && cats.de[k] !== cats.en[k], k);
    i18n.setMessages('en', cats.en);
  }
  // ---- inbox (en catalogue is active here)
  {
    const fs = require('node:fs');
    const list = (d) => (d && typeof d === 'object' ? [d, ...(d.children || []).flatMap(list)] : []);
    const txt = (d) => (typeof d === 'string' ? d : (d.children || []).map(txt).join(''));
    const now = new Date(2026, 10, 28, 12, 0).getTime();
    const at = (dayOffset, h) => new Date(2026, 10, 28 + dayOffset, h, 30).getTime();
    const data = { unread: 2, messages: [
      { id: 7, ts: at(0, 11), kind: 'door.unlocked', title: 'Door', body: 'Front door', link: 'home', read: false },
      { id: 6, ts: at(0, 8), kind: 'battery.low', title: 'Battery', body: '', link: 'https://evil.example/x', read: false },
      { id: 5, ts: at(-1, 20), kind: 'message', title: 'Hello', body: 'b', link: 'rules', read: true },
      { id: 4, ts: at(-5, 9), kind: 'weird.kind', title: 'Old', body: 'c', link: 'climate', read: true },
    ] };
    const iv = vm.inboxVM(data, now);
    assert.deepStrictEqual(iv.groups.map((g) => [g.key, g.items.map((i) => i.id)]), [['today', [7, 6]], ['yesterday', [5]], ['date', [4]]]);
    assert.deepStrictEqual([iv.groups[0].label, iv.groups[1].label, iv.groups[2].label], ['Today', 'Yesterday', '23/11/2026']);
    assert.deepStrictEqual(iv.groups.flatMap((g) => g.items).map((i) => i.link), ['home', null, null, 'climate'], 'unknown link dropped');
    assert.deepStrictEqual(iv.groups.flatMap((g) => g.items).map((i) => i.icon), ['lock', 'battery', 'info', 'info'], 'icon by kind');
    assert.deepStrictEqual(iv.groups.flatMap((g) => g.items).map((i) => i.isNew), [true, true, false, false]);
    assert.strictEqual(vm.inboxVM(data, now, new Set([5])).groups[1].items[0].isNew, true, 'fresh ids keep the chip for the visit');
    assert.ok(vm.inboxVM({ messages: [], unread: 0 }, now).empty && vm.inboxVM(null, now).empty);
    assert.deepStrictEqual([vm.badgeText(5), vm.badgeText(99), vm.badgeText(100), vm.badgeText(1000)], ['5', '99', '99+', '99+']);
    const c = { theme: 'dark', user: { role: 'user', name: 'A' }, lights: 0, groups: [], unread: 120 };
    const btn = list(v.header(c, 'home')).find((d) => d.attrs && d.attrs.id === 'inbox-btn');
    assert.ok(btn && btn.attrs['data-act'] === 'openinbox' && btn.attrs['aria-label'] === 'Open messages, 120 new' && list(btn).some((d) => d.attrs && d.attrs.class === 'count' && txt(d) === '99+'));
    assert.ok(!list(v.header({ ...c, unread: 0 }, 'home')).some((d) => d.attrs && d.attrs.class === 'count'), 'no badge at 0');
    assert.ok(!list(v.header({ ...c, user: { role: 'guest', name: 'G' } }, 'home')).some((d) => d.attrs && d.attrs.id === 'inbox-btn'), 'no bell for guests');
    assert.deepStrictEqual(v.NAV.map((n) => n[0]), ['home', 'me', 'scenes', 'energy', 'climate'], 'tab bar unchanged');
    const scr = list(v.inboxScreen({ ...iv, chrome: c }));
    const dels = scr.filter((d) => d.attrs && d.attrs['data-act'] === 'inboxdelete');
    assert.deepStrictEqual(dels.map((d) => [d.attrs['data-id'], d.attrs['aria-label']]), [['7', 'Delete message: Door'], ['6', 'Delete message: Battery'], ['5', 'Delete message: Hello'], ['4', 'Delete message: Old']]);
    assert.deepStrictEqual(scr.filter((d) => d.attrs && d.attrs['data-act'] === 'inboxopen').map((d) => d.attrs['data-link']), ['home', 'climate'], 'only whitelisted links are tappable');
    assert.strictEqual(scr.filter((d) => d.attrs && d.attrs.class === 'msg-new').length, 2);
    assert.ok(scr.some((d) => d.attrs && d.attrs['data-act'] === 'inboxclear' && txt(d) === 'Delete all'));
    const keys = new Set(scr.flatMap((d) => Object.keys(d.attrs || {})).filter((k) => k.startsWith('data-') && !['data-act', 'data-id', 'data-link', 'data-new', 'data-route'].includes(k)));
    assert.deepStrictEqual([...keys], [], 'no other data attributes (no entity or rule ids)');
    const empty = list(v.inboxScreen({ ...vm.inboxVM(null, now), chrome: c }));
    assert.ok(empty.some((d) => d.attrs && d.attrs.class === 'empty' && txt(d) === 'No messages yet.') && !empty.some((d) => d.attrs && d.attrs['data-act'] === 'inboxclear'));
    i18n.setMessages('de', cats.de);
    assert.ok(list(v.inboxScreen({ ...iv, chrome: c })).some((d) => d.attrs && d.attrs.class === 'msg-new' && txt(d) === 'Neu'));
    assert.strictEqual(vm.inboxVM(data, now).groups[0].label, 'Heute');
    assert.ok(cats.de['push.col.messages'] && cats.en['push.col.messages'] && cats.de['push.inbox.hint'] !== cats.en['push.inbox.hint']);
    i18n.setMessages('en', cats.en);
    // sources: no innerHTML in the new code, DELETE sends a body, badge feature-detected in try/catch, SSE and sw wired
    const root = path.join(__dirname, '../lib/web');
    const src = (f) => fs.readFileSync(path.join(root, f), 'utf8');
    for (const f of ['app/app.mjs', 'app/views.mjs', 'app/vm.mjs', 'app/sw.js', 'admin-static/push.mjs']) assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML/.test(src(f)), f);
    const code = src('app/app.mjs');
    assert.ok(/method: 'DELETE', body: \{\}/.test(code.slice(code.indexOf('async function inboxDelete'))) && /addEventListener\('messages'/.test(code) && /navigator\.setAppBadge/.test(code) && /try \{ Promise\.resolve\(/.test(code));
    assert.ok(/messages\/read', \{ method: 'POST', body: \{\}/.test(code) && /role === 'guest'\) \{ S\.inbox = null/.test(code));
    assert.ok(/Number\.isInteger\(d\.unread\)/.test(src('app/sw.js')) && /setAppBadge/.test(src('app/sw.js')));
    assert.ok(/'messages'\]/.test(src('admin-static/push.mjs')) && /push\.inbox\.hint/.test(src('admin-static/push.mjs')) && /u\.messages/.test(src('admin-static/push.mjs')));
  }
  i18n.setMessages('de', cats.de);
  { // a model change reopens the stream so freshly added tiles get their state from the snapshot
  const src = require('fs').readFileSync(require('path').join(__dirname, '../lib/web/app/app.mjs'), 'utf8');
  assert.match(src, /addEventListener\('model'[^\n]*openStream\(\);/, 'model event reopens the stream');
}
{ // new-version notice
  const H = '0123456789ab', H2 = 'ba9876543210';
  const table = [[H, H, false], [H, H2, true], ['__VERSION__', H, false], [H, undefined, false], [undefined, H, false], ['ZZZZZZZZZZZZ', H, false], [H, 'abc', false], [H, H.toUpperCase(), false]];
  for (const [a, b, want] of table) assert.strictEqual(vm.updateAvailable(a, b), want, `${a} ${b}`);
  assert.strictEqual(vm.updateVM(false, { ios: true, standalone: true }), null);
  const render = (lang, env) => { i18n.setMessages(lang, cats[lang]); return JSON.stringify(v.homeScreen({ ...vm.homeVM({ panels: [{ id: 'p', name: 'P', tiles: [], values: [] }], scenes: [] }, {}, 0, 2), alerts: null, chrome: { theme: 'dark', user: { name: 'A', role: 'user' }, groups: [], update: vm.updateVM(true, env) } })); };
  for (const lang of ['de', 'en']) {
    i18n.setMessages(lang, cats[lang]);
    const none = JSON.stringify(v.homeScreen({ ...vm.homeVM({ panels: [{ id: 'p', name: 'P', tiles: [], values: [] }], scenes: [] }, {}, 0, 2), alerts: null, chrome: { theme: 'dark', user: { name: 'A', role: 'user' }, groups: [], update: null } }));
    assert.ok(!none.includes('update-banner'), `${lang} no banner without update`);
    const tab = render(lang, { ios: false, standalone: false });
    assert.ok(tab.includes('update-banner') && tab.includes(cats[lang]['app.update.text']) && tab.includes(cats[lang]['app.update.reload']), `${lang} banner text`);
    assert.ok(tab.includes('"data-act":"reload"') && !tab.includes('<details') && !tab.includes('"tag":"details"'), `${lang} browser tab: button only`);
    const ios = render(lang, { ios: true, standalone: true }), and = render(lang, { ios: false, standalone: true });
    assert.ok(ios.includes('"tag":"details"') && ios.includes(cats[lang]['app.update.ios'].slice(0, 20)) && !ios.includes(cats[lang]['app.update.android'].slice(0, 20)), `${lang} iOS hint`);
    assert.ok(and.includes(cats[lang]['app.update.android'].slice(0, 20)) && !and.includes(cats[lang]['app.update.ios'].slice(0, 20)), `${lang} Android hint`);
  }
  assert.notStrictEqual(cats.de['app.update.text'], cats.en['app.update.text']);
  const src = require('fs').readFileSync(require('path').join(__dirname, '../lib/web/app/app.mjs'), 'utf8');
  assert.strictEqual(src.split('__VERSION__').length, 2, '__VERSION__ once in app.mjs');
  assert.ok(src.includes("const BUILD = '__VERSION__';"));
  const body = src.replace(/\/\/.*$/gm, '');
  assert.strictEqual(body.split('location.reload(').length, 2, 'one location.reload(');
  assert.ok(/async function reloadApp\(\) \{[\s\S]*?location\.reload\(\);\n\}/.test(body), 'location.reload only inside reloadApp');
  assert.deepStrictEqual(body.match(/reloadApp\(\)/g).length, 2, 'declaration plus one call');
  assert.ok(/act === 'reload'\) reloadApp\(\);/.test(body), 'reloadApp only via act reload');
  i18n.setMessages('de', cats.de);
}
// ---- handy home page and quick positions (appended block)
{
  const fs = require('node:fs');
  const flat = (d, out = []) => { out.push(d); (d.children || []).forEach((c) => typeof c === 'object' && flat(c, out)); return out; };
  const txt = (d) => (typeof d === 'string' ? d : d.children.map(txt).join(''));
  const pos = (kind, list) => ({ id: 's1', label: 'Rollo', sub: '', icon: 'blind', kind: 'level', tone: 'cool', shutter: { updown: true, kind, presets: list.map(([p, pct], i) => ({ i, label: '', pct, pos: p })) } });
  const sst = { id: 's1', on: true, text: '', value: 1, available: true, extra: [] };
  const buttons = (tile) => flat(v.tile(vm.tileVM(tile, sst))).filter((d) => d.attrs && d.attrs['data-act'] === 'shutter');
  const dos = (tile) => buttons(tile).map((d) => d.attrs['data-do']);
  // venetian blind: Up and three positions, no Down button; awning: positions only; roller shutter: Up, Down and one position
  const blind = pos('raffstore', [['downOpen', 100], ['downClosed', 100], ['downTilt', 100]]);
  assert.deepStrictEqual(dos(blind), ['up', 'preset', 'preset', 'preset']);
  assert.deepStrictEqual(dos(pos('markise', [['out', 100], ['in', 0]])), ['preset', 'preset']);
  assert.deepStrictEqual(dos(pos('rollo', [['shade', 80]])), ['up', 'down', 'preset']);
  assert.deepStrictEqual(dos({ ...blind, shutter: { ...blind.shutter, updown: false } }), ['preset', 'preset', 'preset'], 'updown off hides Up too');
  assert.strictEqual(vm.tileVM(blind, sst).shutterKind, 'raffstore');
  assert.strictEqual(flat(v.tile(vm.tileVM(blind, sst))).find((d) => d.attrs && d.attrs.class && d.attrs.class.startsWith('tile ')).attrs['data-kind'], 'raffstore');
  const legacy = { id: 's2', label: 'Alt', sub: '', icon: 'blind', kind: 'level', tone: 'cool', shutter: { updown: true, presets: [{ i: 0, label: 'Halb', pct: 50 }] } };
  assert.deepStrictEqual(dos(legacy), ['up', 'down', 'preset'], 'no kind: as before');
  assert.ok(!('data-kind' in flat(v.tile(vm.tileVM(legacy, sst)))[0].attrs));
  // icons and texts, de and en
  const icons = (tile) => buttons(tile).map((d) => flat(d).find((x) => x.tag === 'path').attrs.d);
  const set = JSON.parse(fs.readFileSync(path.join(__dirname, '../lib/web/app/icons.mjs'), 'utf8').replace(/^export default /, '').replace(/;\s*$/, ''));
  assert.deepStrictEqual(icons(blind), [set.shUp, set.slatOpen, set.slatClosed, set.slatTilt]);
  assert.deepStrictEqual(icons(pos('markise', [['out', 100], ['in', 0]])), [set.awnOut, set.awnIn]);
  assert.deepStrictEqual(icons(legacy), [set.up, set.down, set.sun]);
  assert.strictEqual(new Set(['shUp', 'shDown', 'shShade', 'slatOpen', 'slatClosed', 'slatTilt', 'awnOut', 'awnIn', 'drop', 'motion', 'more'].map((k) => set[k])).size, 11, 'new icons all distinct');
  for (const [lang, want] of [['de', ['Unten offen', 'Unten zu', 'Unten gekippt']], ['en', ['Down, open', 'Down, closed', 'Down, tilted']]]) {
    i18n.setMessages(lang, cats[lang]);
    assert.deepStrictEqual(buttons(blind).slice(1).map((d) => txt(d)), want, lang);
    assert.deepStrictEqual(buttons(pos('markise', [['out', 100], ['in', 0]])).map((d) => txt(d)), lang === 'de' ? ['Ausfahren', 'Einfahren'] : ['Extend', 'Retract']);
    assert.strictEqual(txt(buttons(pos('rollo', [['shade', 80]]))[2]), lang === 'de' ? '80 % unten' : '80 % down');
  }
  i18n.setMessages('en', cats.en);
  // no highlight for tilt positions, plain ones keep it; body carries pos
  assert.ok(vm.tileVM(blind, { ...sst, value: 1 }).presets.every((q) => !q.on));
  assert.ok(vm.tileVM(pos('rollo', [['shade', 80]]), { ...sst, value: 0.8 }).presets[0].on);
  assert.deepStrictEqual(vm.shutterBody('level', 'preset', 2, 'downTilt'), { preset: 2, pos: 'downTilt' });
  assert.deepStrictEqual(vm.shutterBody('level', 'up'), { value: 0 });
  const appSrc = fs.readFileSync(path.join(__dirname, '../lib/web/app/app.mjs'), 'utf8');
  assert.ok(/shutterBody\(t\.kind, el\.dataset\.do, Number\(el\.dataset\.i\), el\.dataset\.do === 'preset' && t\.shutter/.test(appSrc), 'app sends the position name');

  // sort prefix: display only
  assert.strictEqual(vm.shownName('1 Wohnzimmer'), 'Wohnzimmer');
  assert.strictEqual(vm.shownName('12 Küche'), 'Küche');
  assert.strictEqual(vm.shownName('2 3'), '2 3', 'no letter after the number: stays');
  assert.strictEqual(vm.shownName('7'), '7');
  assert.strictEqual(vm.shownName('1234 Haus'), '1234 Haus', 'only up to three digits');
  assert.strictEqual(vm.shownName('Zimmer 2'), 'Zimmer 2');
  assert.strictEqual(vm.shownName('2. Stock'), '2. Stock');
  const rooms = { ...model, panels: [{ ...model.panels[0], name: '1 Wohnzimmer' }, { ...model.panels[1], name: '2 Küche' }] };
  assert.deepStrictEqual(vm.homeVM(rooms, states, 0).rooms.map((r) => r.name), ['Wohnzimmer', 'Küche']);
  const clash = { ...model, panels: [{ ...model.panels[0], name: '1 Bad' }, { ...model.panels[1], name: '2 Bad' }] };
  assert.deepStrictEqual(vm.homeVM(clash, states, 0).rooms.map((r) => r.name), ['1 Bad', '2 Bad'], 'a collision keeps both full names');
  assert.deepStrictEqual(vm.homeVM(clash, states, 0).pages.map((p) => p.name), ['1 Bad', '2 Bad']);
  assert.strictEqual(vm.tileVM({ ...model.panels[0].tiles[0], label: '3 Lampe' }, null).label, 'Lampe');
  assert.strictEqual(vm.alertsVM([{ kind: 'battery', name: '4 Lampe' }])[0].text, 'Battery low: Lampe');

  // bell: unread + warnings; label says both; app icon badge stays messages only
  const bell = (u, a) => v.inboxButton(u, false, a);
  assert.strictEqual(txt(bell(2, 3)), '5');
  assert.strictEqual(txt(bell(0, 0)), '');
  assert.strictEqual(bell(2, 3).attrs['aria-label'], 'Open messages, 2 new, 3 warnings');
  assert.strictEqual(bell(0, 1).attrs['aria-label'], 'Open messages, 1 warning');
  assert.strictEqual(txt(bell(100, 0)), '99+');
  assert.ok(/setBadge\(S\.inbox \? S\.inbox\.unread : 0\)/.test(appSrc), 'app icon badge counts messages only');
  assert.ok(/alerts: S\.alerts\.length/.test(appSrc), 'chrome carries the warning count');

  // header: greeting, date and lights in one text block; the rest in a popover menu
  const hd = flat(v.header({ theme: 'dark', user: { role: 'user', name: 'Anna' }, hour: 19, date: { day: 1, d: 12, m: 0 }, lights: 2, groups: [], chat: true, unread: 0, alerts: 0 }, 'home'));
  const menu = hd.find((d) => d.attrs && d.attrs.id === 'hdr-more');
  assert.ok(menu && 'popover' in menu.attrs, 'menu is a popover');
  const trigger = hd.find((d) => d.attrs && d.attrs.popovertarget === 'hdr-more');
  assert.ok(trigger && trigger.tag === 'button' && trigger.attrs['aria-label'] === 'More');
  assert.deepStrictEqual(flat(menu).filter((d) => d.tag === 'button').map((d) => d.attrs['data-act']), ['openhelp', 'theme', 'alloff', 'openchat', 'openaccount']);
  assert.ok(flat(menu).filter((d) => d.tag === 'button').every((d) => d.attrs['aria-label']));
  assert.ok(!hd.some((d) => d.attrs && d.attrs.class === 'pill top-sub'));
  assert.ok(/hidePopover/.test(appSrc), 'a tap on an entry closes the menu');
  assert.ok(!flat(v.homeScreen({ ...vm.homeVM(model, states, 0), chrome: { theme: 'dark', user: { role: 'user', name: 'A' }, lights: 0, groups: [], unread: 0, alerts: 2 } })).some((d) => d.attrs && d.attrs.id === 'alerts-strip'));

  // room head: one row with the readings; value tiles get a glyph from the server
  const homeFlat = flat(v.homeScreen({ ...vm.homeVM(model, states, 0), chrome: { theme: 'dark', user: { role: 'user', name: 'A' }, lights: 0, groups: [], unread: 0, alerts: 0 } }));
  const head = homeFlat.find((d) => d.attrs && d.attrs.class === 'room-head');
  assert.ok(head && head.children[0].tag === 'h2' && head.children[0].attrs.class === 'room');
  const rd = v.tile({ ...vm.tileVM({ id: 'v1', label: 'Temperatur', sub: '', icon: 'value', glyph: 'thermo', kind: 'value', tone: 'cool' }, { id: 'v1', text: '21 °C', available: true }), glyph: 'thermo' }, 'reading');
  assert.strictEqual(rd.attrs.class, 'reading');
  assert.ok(flat(rd).some((d) => d.attrs && d.attrs.class === 'sr-only' && txt(d) === 'Temperatur') && flat(rd).some((d) => d.tag === 'path' && d.attrs.d === set.thermo) && flat(rd).some((d) => d.tag === 'b' && txt(d) === '21 °C'));
  const noIcon = v.tile(vm.tileVM({ id: 'v2', label: 'Ein sehr langer Name', sub: '', icon: 'value', kind: 'value', tone: 'cool' }, { id: 'v2', text: '3', available: true }), 'reading');
  assert.ok(flat(noIcon).some((d) => d.attrs && d.attrs.class === 'reading-label' && txt(d).endsWith('…')), 'no icon: shortened label');
  assert.strictEqual(v.tile(vm.tileVM({ id: 'v3', label: 'X', sub: '', icon: 'value', kind: 'value', tone: 'cool' }, null), 'pill').attrs.class, 'pill', 'pill stays for the tablet column');

  // CSS source pins: the glass look stays word for word, only sizes changed
  const css = fs.readFileSync(path.join(__dirname, '../lib/web/app/app.css'), 'utf8');
  const has = (s) => assert.ok(css.includes(s), `css: ${s.slice(0, 70)}`);
  has('.tile { -webkit-backdrop-filter: blur(calc(var(--blur) - 6px)) saturate(2); backdrop-filter: blur(calc(var(--blur) - 6px)) saturate(2); }');
  has('.tile, .card, .solar, .total, .room-row, .explain { position: relative; background: var(--fill); border: 1px solid var(--gline); box-shadow: var(--shadow), inset 0 1px 0 var(--hi); }');
  has('.card, .total, .room-row, .explain { -webkit-backdrop-filter: blur(21px) saturate(2); backdrop-filter: blur(21px) saturate(2); }');
  has('.tile.warm { background: var(--warm); color: var(--amber-ink);');
  has('.tile.cool { background: var(--cool); color: var(--cool-ink);');
  has('background: var(--fill2); -webkit-backdrop-filter: blur(26px) saturate(2); backdrop-filter: blur(26px) saturate(2); box-shadow: var(--shadow), inset 0 1px 0 var(--hi); z-index: 10;');
  has('.tile::before, .bottom::before, .card::before');
  has('--blur:28px;');
  has('dialog { background: var(--fill2); color: var(--ink); border: 1px solid var(--gline); border-radius: 24px;');
  has('-webkit-backdrop-filter: blur(34px) saturate(2); backdrop-filter: blur(34px) saturate(2); box-shadow: 0 -6px 40px rgba(0,0,0,.2)');
  // the new sizes
  has('.grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); grid-auto-rows: minmax(56px, auto); gap: 8px;');
  has('.tile { border-radius: 20px;');
  has('.orb { grid-row: 1 / span 2; width: 28px; height: 28px;');
  has('.tile-label { grid-column: 2; grid-row: 1; align-self: end; font-size: 14px;');
  has('text-overflow: ellipsis');
  has('height: 32px; margin: 0; background: transparent; }');
  has('height: 6px; border-radius: 3px;');
  has('width: 24px; height: 24px; margin-top: -9px;');
  has('.page { min-width: 0; flex: none; width: calc(100% - 28px);');
  has('.act { min-height: 44px; min-width: 44px;');
  has('.step { flex: none; width: 44px; height: 44px;');
  has('.tile.shutter[data-kind] .act[data-do=preset] { grid-column: auto; }');
  has('padding-bottom: calc(96px + max(16px, env(safe-area-inset-bottom)));');
  has('.room { min-width: 0; overflow-wrap: anywhere; font-size: 18px;');
  has('.top-greet { font-size: 20px;');
  assert.ok(!/\.chips\.all|chips-bar/.test(css), 'all-rooms styles are gone');
  assert.ok(/@supports not selector\(:popover-open\)/.test(css), 'inline fallback without popover');
}
{
  // glass switch (Phase D)
  const flat = (d, out = []) => { out.push(d); (d.children || []).forEach((c) => typeof c === 'object' && flat(c, out)); return out; };
  assert.strictEqual(vm.glassOn(undefined), true); assert.strictEqual(vm.glassOn('on'), true); assert.strictEqual(vm.glassOn('x'), true); assert.strictEqual(vm.glassOn('off'), false);
  for (const role of ['user', 'guest']) for (const glass of [true, false]) {
    const m = flat(v.header({ theme: 'dark', glass, user: { role, name: 'A' }, hour: 9, date: { day: 1, d: 1, m: 0 }, lights: 0, groups: [], chat: false, unread: 0, alerts: 0 }, 'home')).find((d) => d.attrs && d.attrs.id === 'hdr-more');
    const sw = flat(m).find((d) => d.tag === 'input' && d.attrs['data-act'] === 'glass');
    assert.ok(sw && sw.attrs.switch !== undefined && sw.attrs.type === 'checkbox' && sw.attrs['aria-label'], 'glass switch in menu');
    assert.strictEqual(sw.attrs.checked === '' || sw.attrs.checked === true, glass, 'switch follows chrome.glass');
    assert.ok(flat(m).some((d) => d.tag === 'label' && d.attrs.class === 'menu-item' && flat(d).includes(sw)), 'input sits in a label');
  }
  const fs = require('node:fs');
  const src = fs.readFileSync(path.join(__dirname, '../lib/web/app/app.mjs'), 'utf8');
  assert.ok(/ac-glass/.test(src) && /dataset\.glass/.test(src), 'glass persisted and applied');
  const css2 = fs.readFileSync(path.join(__dirname, '../lib/web/app/app.css'), 'utf8');
  const decl = (re) => { const m = css2.match(re); assert.ok(m, String(re)); return m[1]; };
  assert.strictEqual(decl(/^:root\[data-glass=off\]\[data-theme=light\] \{(.*)\}$/m), decl(/^ {2}:root\[data-theme=light\] \{(.*)\}$/m), 'light fallback identical');
  assert.strictEqual(decl(/^:root\[data-glass=off\]:not\(\[data-theme=light\]\) \{(.*)\}$/m), decl(/^ {2}:root:not\(\[data-theme=light\]\) \{(.*)\}$/m).replace(/^$/, ''), 'dark fallback identical');
}
{
  // power next to the status (2026-12-03)
  i18n.setMessages('de', cats.de);
  const flat = (d, out = []) => { out.push(d); (d.children || []).forEach((c) => typeof c === 'object' && flat(c, out)); return out; };
  const txt = (d) => (typeof d === 'string' ? d : (d.children || []).map(txt).join(''));
  const cl = (n, c) => n.filter((d) => d.attrs && d.attrs.class === c);
  const R = (t, s) => { const m = vm.tileVM(t, s); return { m, n: flat(v.tile(m)) }; };
  const pw = [{ attr: 'power', text: '83,4 W' }];
  const lamp = { id: 'p1', label: 'Computer Büro', icon: 'light', kind: 'toggle', tone: 'warm' };
  for (const [kind, text] of [['toggle', 'An'], ['level', '60 %']]) {
    const { m, n } = R({ ...lamp, kind }, { available: true, on: true, text, extra: pw });
    assert.strictEqual(m.power, '83,4 W');
    assert.deepStrictEqual(m.extra, ['83,4 W']);
    assert.strictEqual(cl(n, 'tile-extra').length, 0);
    const st = cl(n, 'tile-state');
    assert.strictEqual(st.length, 1);
    assert.strictEqual(txt(st[0]), `${text} · 83,4 W`);
    const pows = cl(flat(st[0]), 'tile-pow');
    assert.strictEqual(pows.length, 1);
    assert.ok(flat(pows[0]).some((d) => d.tag === 'span' && d.attrs['aria-hidden'] === 'true' && d.children[0] === '· '));
    const press = n.find((d) => d.attrs && d.attrs['data-act'] === 'press');
    assert.ok(flat(press).includes(pows[0]), 'power sits inside the tap button');
    assert.ok(n.every((d) => !d.attrs || Object.keys(d.attrs).every((k) => !/entity|rule/i.test(k))));
    assert.ok(n.every((d) => !d.attrs || !d.attrs['data-id'] || d.attrs['data-id'] === 'p1'));
  }
  // deny / regression: everything else stays as before
  let r = R(lamp, { available: true, on: true, text: 'An' });
  assert.strictEqual(r.m.power, ''); assert.strictEqual(cl(r.n, 'tile-pow').length, 0); assert.strictEqual(txt(cl(r.n, 'tile-state')[0]), 'An');
  r = R(lamp, { available: true, on: true, text: 'An', extra: [...pw, { attr: 'energy', text: '2 kWh' }] });
  assert.strictEqual(r.m.power, ''); assert.strictEqual(cl(r.n, 'tile-pow').length, 0);
  assert.strictEqual(cl(r.n, 'tile-extra').length, 1); assert.strictEqual(cl(r.n, 'tile-extra')[0].children.length, 2);
  r = R(lamp, { available: true, on: true, text: 'An', extra: [{ attr: 'humidity', text: '45 %' }] });
  assert.strictEqual(r.m.power, ''); assert.strictEqual(cl(r.n, 'tile-extra').length, 1);
  r = R(lamp, { available: true, on: true, text: 'An', extra: [{ attr: 'power', text: '' }] });
  assert.strictEqual(cl(r.n, 'tile-pow').length, 0); assert.strictEqual(cl(r.n, 'tile-extra').length, 0);
  r = R(lamp, { available: false, on: true, text: 'An', extra: pw });
  assert.strictEqual(r.m.power, ''); assert.strictEqual(cl(r.n, 'tile-pow').length, 0); assert.strictEqual(txt(cl(r.n, 'tile-state')[0]), 'Nicht verfügbar');
  r = R({ ...lamp, icon: 'blind', kind: 'level', shutter: { updown: true, presets: [] } }, { available: true, on: true, text: 'Offen', value: 0, extra: pw });
  assert.strictEqual(r.m.power, ''); assert.strictEqual(cl(r.n, 'tile-pow').length, 0); assert.strictEqual(cl(r.n, 'tile-extra').length, 1);
  r = R({ id: 'p1', label: 'Heizung', icon: 'heat', kind: 'setpoint', tone: 'cool' }, { available: true, text: '21 °C', value: 21, min: 5, max: 30, extra: [{ attr: 'humidity', text: '45 %' }] });
  assert.strictEqual(r.m.power, ''); assert.strictEqual(cl(r.n, 'tile-extra').length, 1);
  const lock = { id: 'p1', label: 'Tür', icon: 'lock', kind: 'toggle', tone: 'cool', lock: true };
  r = R(lock, { available: true, on: true, text: 'Verriegelt', extra: [{ label: 'Kontakt', text: 'zu' }] });
  assert.strictEqual(txt(cl(r.n, 'tile-state')[0]), 'Verriegelt'); assert.strictEqual(cl(r.n, 'tile-extra').length, 1); assert.strictEqual(r.m.locked, true);
  assert.strictEqual(vm.tileVM(lock, { available: true, on: true, text: 'Verriegelt', extra: pw }).power, '');
  const css3 = require('node:fs').readFileSync(path.join(__dirname, '../lib/web/app/app.css'), 'utf8');
  assert.ok(css3.includes('.tile-pow { white-space: nowrap;'));
  i18n.setMessages('en', cats.en);
}
{
  // heating flame (2026-12-03)
  const flat = (d, out = []) => { out.push(d); (d.children || []).forEach((c) => typeof c === 'object' && flat(c, out)); return out; };
  const txt = (d) => (typeof d === 'string' ? d : (d.children || []).map(txt).join(''));
  const cl = (n, c) => n.filter((d) => d.attrs && d.attrs.class === c);
  const R = (t, s) => flat(v.tile(vm.tileVM(t, s)));
  const th = { id: 'th1', label: 'Bath', sub: '', icon: 'heat', kind: 'setpoint', tone: 'cool' };
  const base = { id: 'th1', value: 21, min: 5, max: 30, text: '21 °C' };
  const ICONS = (await app('icons.mjs')).default;
  for (const [lang, word] of [['de', 'Heizt'], ['en', 'Heating']]) {
    i18n.setMessages(lang, cats[lang]);
    const n = R(th, { ...base, available: true, heating: true });
    const chips = cl(n, 'orb is-heating');
    assert.strictEqual(chips.length, 1);
    assert.strictEqual(cl(n, 'orb').length, 0, 'the heating orb replaces the plain one');
    const k = chips[0].children;
    assert.ok(k.every((c) => typeof c !== 'string'));
    assert.deepStrictEqual(k.map((c) => c.tag + (c.attrs.class ? '.' + c.attrs.class : '')), ['svg', 'span.sr-only']);
    assert.strictEqual(flat(k[0]).find((d) => d.tag === 'path').attrs.d, ICONS.heat);
    assert.strictEqual(k[0].attrs['aria-hidden'], 'true');
    assert.strictEqual(txt(k[1]), word);
    assert.strictEqual(chips[0].attrs.title, word);
    assert.ok(n.every((d) => !d.attrs || Object.keys(d.attrs).every((a) => !/entity|rule/i.test(a))));
    assert.ok(n.every((d) => !d.attrs || !d.attrs['data-id'] || d.attrs['data-id'] === 'th1'));
  }
  i18n.setMessages('de', cats.de);
  for (const s of [{ available: true, heating: false }, { available: true }, { available: true, heating: 'true' }, { available: false, heating: true }]) assert.strictEqual(cl(R(th, { ...base, ...s }), 'orb is-heating').length, 0);
  const lamp = { id: 'l1', label: 'L', icon: 'light', kind: 'toggle', tone: 'warm' };
  const lock = { id: 'k1', label: 'K', icon: 'lock', kind: 'toggle', lock: true, tone: 'cool' };
  const sc = { id: 's1', label: 'S', sub: '', icon: 'scene', kind: 'scene', tone: 'cool' };
  const sh = { id: 'r1', label: 'R', icon: 'blind', kind: 'level', tone: 'cool', shutter: { updown: true, presets: [] } };
  for (const t of [lamp, lock, sc, sh]) assert.strictEqual(cl(R(t, { id: t.id, available: true, on: true, locked: true, heating: true }), 'orb is-heating').length, 0, t.id);
  assert.strictEqual(cl(R({ ...sc, confirm: true }, { id: 's1', available: true, heating: true }), 'badge').map(txt)[0], 'Bestätigung');
  assert.strictEqual(cl(R(sc, { id: 's1', available: true, heating: true }), 'badge').length, 0);
  const css4 = require('node:fs').readFileSync(path.join(__dirname, '../lib/web/app/app.css'), 'utf8');
  assert.ok(css4.includes('.orb.is-heating { color:') && css4.includes('.orb.is-heating svg { fill:'));
  assert.ok(!css4.includes('.heat-chip'));
}
{ // inbox: leaving marks read, newest call wins, push tap sends the route before focus
  const fs = require('node:fs'); const path = require('node:path');
  for (const [a, b, c] of [['inbox', 'home', { unread: 2 }]]) assert.strictEqual(vm.inboxLeave(a, b, c), true);
  for (const [a, b, c] of [['inbox', 'inbox', { unread: 2 }], ['home', 'inbox', { unread: 2 }], ['inbox', 'home', { unread: 0 }], ['inbox', 'home', null]]) assert.strictEqual(vm.inboxLeave(a, b, c), false);
  const code = fs.readFileSync(path.join(__dirname, '../lib/web/app/app.mjs'), 'utf8');
  const fn = (n) => code.slice(code.indexOf(n), code.indexOf('\n}', code.indexOf(n)));
  assert.ok(/inboxLeave\(/.test(code.slice(code.indexOf('const route = ()'), code.indexOf("addEventListener('hashchange'"))) && /markInboxRead\(\)/.test(code.slice(code.indexOf('const route = ()'), code.indexOf("addEventListener('hashchange'"))));
  assert.ok(fn('async function loadInbox').includes('seq !== inboxSeq'));
  assert.ok(fn('async function inboxDelete').includes('++inboxSeq') && fn('async function markInboxRead').includes('++inboxSeq'));
  assert.strictEqual(code.split("messages/read', { method: 'POST', body: {}").length - 1, 1);
  const sw = fs.readFileSync(path.join(__dirname, '../lib/web/app/sw.js'), 'utf8');
  const nc = sw.slice(sw.indexOf("'notificationclick'"), sw.indexOf("'pushsubscriptionchange'"));
  assert.ok(nc.indexOf("postMessage({ type: 'route'") > 0 && nc.indexOf("postMessage({ type: 'route'") < nc.indexOf('.focus()') && nc.includes('focus().catch('));
}
{
  // thermostat reads (2026-12-04)
  const flat = (d, out = []) => { out.push(d); (d.children || []).forEach((c) => typeof c === 'object' && flat(c, out)); return out; };
  const txt = (d) => (typeof d === 'string' ? d : (d.children || []).map(txt).join(''));
  const cl = (n, c) => n.filter((d) => d.attrs && d.attrs.class === c);
  const th = { id: 'th1', label: 'Bath', sub: '', icon: 'heat', kind: 'setpoint', tone: 'cool' };
  const rd = [{ attr: 'actual', text: '21,5 °C' }, { attr: 'humidity', text: '45 %' }];
  const base = { id: 'th1', value: 21, min: 5, max: 30, text: '21 °C', available: true, reads: rd };
  const tree = (t, st) => v.tile(vm.tileVM(t, st));
  for (const lang of ['de', 'en']) {
    i18n.setMessages(lang, cats[lang]);
    const n = flat(tree(th, base));
    assert.deepStrictEqual(vm.tileVM(th, base).reads, rd);
    assert.strictEqual(cl(n, 'tile-extra').length, 1);
    const reads = cl(n, 'read');
    assert.deepStrictEqual(reads.map(txt), [`${cats[lang]['app.tile.actual']} 21,5 °C`, `${cats[lang]['app.tile.humidity']} 45 %`]);
    for (const r of reads) {
      assert.strictEqual(r.children[0].tag, 'svg');
      assert.strictEqual(r.children[0].attrs['aria-hidden'], 'true');
      assert.strictEqual(r.children[1].attrs.class, 'sr-only');
    }
    const kids = tree(th, base).children.map((c) => c.attrs && c.attrs.class);
    assert.ok(kids.indexOf('tile-extra') > kids.indexOf('stepper'), 'extra after the stepper');
    assert.ok(n.every((d) => !d.attrs || Object.keys(d.attrs).every((a) => !/entity|rule/i.test(a))));
  }
  i18n.setMessages('de', cats.de);
  // duplicate: humidity in extra and reads -> shown once
  const dup = vm.tileVM(th, { ...base, extra: [{ attr: 'humidity', text: '45 %' }] });
  assert.deepStrictEqual(dup.extra, []);
  assert.strictEqual(dup.reads.filter((r) => r.attr === 'humidity').length, 1);
  assert.deepStrictEqual(vm.tileVM(th, { ...base, extra: [{ attr: 'valve', text: '25 %' }] }).extra, ['25 %']);
  // big shows the actual temperature itself
  assert.deepStrictEqual(vm.tileVM(th, { ...base, big: '21,5 °C' }).reads.map((r) => r.attr), ['humidity']);
  assert.deepStrictEqual(vm.tileVM(th, { ...base, available: false }).reads, []);
  assert.deepStrictEqual(vm.tileVM(th, { ...base, reads: undefined }).reads, []);
  const lampT = { id: 'l1', label: 'L', icon: 'light', kind: 'toggle', tone: 'warm' };
  assert.deepStrictEqual(vm.tileVM(lampT, { available: true, on: true, reads: rd }).reads, []);
  assert.strictEqual(cl(flat(tree(lampT, { available: true, on: true, reads: rd })), 'read').length, 0);
  assert.strictEqual(cl(flat(tree(th, { ...base, heating: true })), 'orb is-heating').length, 1);
  const css5 = require('node:fs').readFileSync(path.join(__dirname, '../lib/web/app/app.css'), 'utf8');
  const rule = (sel) => css5.slice(css5.indexOf(sel), css5.indexOf('}', css5.indexOf(sel)));
  assert.ok(rule('.kind-setpoint.span-1 {').includes('min-height: 194px'));
  assert.ok(rule('.kind-setpoint.span-1 .tile-state {').includes('white-space: nowrap'));
}
{
  // energy 2: heat pump / car rows, solar sum + forecast, scale, report entry and report screen
  i18n.setMessages('en', cats.en);
  const hrs2 = Array.from({ length: 24 }, (_, i) => ({ t: i, label: `${String(i).padStart(2, '0')}:00`, kWh: i === 3 ? 2 : i < 4 ? 0 : null, forecastKWh: i > 3 && i < 8 ? 1 : null }));
  const pay = { configured: true, history: 'ok', nowIndex: 3, hours: hrs2, now: { pvW: 3200, homeW: 1900, batteryW: -900, gridW: -1250, socPct: 78, heatPumpW: 800, carW: 7000 }, today: { producedKWh: 14.24, usedKWh: 9.8, importedKWh: 1, exportedKWh: 3.1, forecastKWh: 22 } };
  const ev2 = vm.energyVM(pay);
  assert.deepStrictEqual(ev2.flows.map((f) => `${f.label}: ${f.text}`).slice(3), ['Heat pump: Using 800 W', 'Car (wallbox): Charging 7.0 kW']);
  assert.deepStrictEqual(vm.energyVM({ ...pay, now: { ...pay.now, heatPumpW: null, carW: 3 } }).flows.map((f) => f.label), ['Home', 'Battery', 'Grid', 'Car (wallbox)']);
  assert.strictEqual(vm.energyVM({ ...pay, now: { ...pay.now, carW: 3 } }).flows.pop().text, 'Idle');
  assert.deepStrictEqual(ev2.solar, { text: '14.2 kWh so far', forecast: 'Forecast for the whole day 22.0 kWh' });
  assert.strictEqual(vm.energyVM({ ...pay, today: { ...pay.today, forecastKWh: null } }).solar.forecast, '');
  assert.strictEqual(ev2.scale, '2.0 kWh');
  assert.deepStrictEqual(ev2.totals.map((t) => t.key), ['produced', 'used', 'imported', 'exported']);
  const asUser = { ...chrome, user: { id: 'u', name: 'Anna', role: 'user' } };
  const asGuest = { ...chrome, user: { id: 'g', name: 'Gast', role: 'guest' } };
  const scrU = v.energyScreen({ ...ev2, sections: [], chrome: asUser });
  assert.deepStrictEqual(all(scrU).filter((d) => d.attrs['data-act'] === 'energyreport').map((d) => d.attrs['data-key']), ['produced', 'used', 'imported', 'exported']);
  assert.ok(all(scrU).filter((d) => d.attrs['data-act'] === 'energyreport').every((d) => d.tag === 'button' && d.attrs.type === 'button'));
  const scrG = v.energyScreen({ ...ev2, sections: [], chrome: asGuest });
  assert.strictEqual(all(scrG).filter((d) => d.attrs['data-act'] === 'energyreport').length, 0, 'guests: plain totals');
  assert.strictEqual(all(scrG).filter((d) => d.attrs.class === 'total').length, 4);
  assert.ok(text(scrU).includes('14.2 kWh so far - Forecast for the whole day 22.0 kWh') && text(scrU).includes('Tallest bar: 2.0 kWh'));
  assert.ok(all(scrU).filter((d) => d.attrs.class === 'bar-scale').every((d) => d.attrs['aria-hidden'] === 'true'));
  assert.strictEqual(all(scrU).filter((d) => /^bar /.test(d.attrs.class || '')).length, ev2.bars.length, 'bar count unchanged by the scale label');
  // report VM
  const day = (date, p, today = false) => ({ date, today, producedKWh: p, usedKWh: null, importedKWh: null, exportedKWh: null });
  const r7 = { configured: true, history: 'ok', recorded: { produced: true, used: false, imported: false, exported: false }, days: [day('2026-11-15', 4), day('2026-11-16', null), day('2026-11-17', 8), day('2026-11-18', 0), day('2026-11-19', 2), day('2026-11-20', 6), day('2026-11-21', 1, true)] };
  const rv = vm.energyReportVM(r7, 'produced', 7);
  assert.strictEqual(rv.bars.length, 7);
  assert.strictEqual(rv.bars[6].kind, 'now');
  assert.strictEqual(rv.bars[2].pct, 100);
  assert.strictEqual(rv.bars[3].pct, 2);
  assert.strictEqual(rv.bars[1].detail, 'no data');
  assert.strictEqual(rv.sum, 'Total 21.0 kWh, 3.5 kWh per day on average');
  assert.strictEqual(rv.axis.length, 3);
  assert.strictEqual(rv.note, '');
  assert.deepStrictEqual(rv.metrics.map((m) => m.pressed), [true, false, false, false]);
  assert.deepStrictEqual(rv.ranges.map((m) => [m.label, m.pressed]), [['7 days', true], ['30 days', false]]);
  assert.strictEqual(vm.energyReportVM(undefined, 'produced', 7).note, '', 'loading: no note');
  assert.strictEqual(vm.energyReportVM({ configured: true, history: 'unavailable', days: [] }, 'produced', 7).note, i18n.t('app.energy.report.off'));
  assert.strictEqual(vm.energyReportVM(r7, 'used', 7).note, i18n.t('app.energy.report.notRecorded'));
  assert.strictEqual(vm.energyReportVM({ ...r7, days: r7.days.map((d) => ({ ...d, producedKWh: null })), recorded: { produced: true } }, 'produced', 7).note, i18n.t('app.energy.report.empty'));
  assert.strictEqual(vm.energyReportVM(null, 'produced', 7).bars.length, 0);
  assert.strictEqual(vm.energyReportVM(r7, 'bogus', 7).metric, 'produced');
  const rs = v.reportScreen({ ...rv, chrome: asUser });
  assert.deepStrictEqual(all(rs).filter((d) => d.attrs['data-act'] === 'reportmetric').map((d) => d.attrs['aria-pressed']), ['true', 'false', 'false', 'false']);
  assert.deepStrictEqual(all(rs).filter((d) => d.attrs['data-act'] === 'reportdays').map((d) => d.attrs['aria-pressed']), ['true', 'false']);
  assert.ok(all(rs).some((d) => d.tag === 'a' && d.attrs.href === '#/energy'));
  assert.ok(all(rs).some((d) => d.tag === 'table' && d.attrs.class === 'sr-only'));
  assert.ok(all(rs).filter((d) => /^bar /.test(d.attrs.class || '')).every((d) => /^\d+$/.test(d.attrs['data-pct'])));
  assert.ok(!JSON.stringify(rs).includes(':8820'), 'no link to the admin port');
  // battery colour: one colour per level, no red
  const cssE = require('node:fs').readFileSync(path.join(__dirname, '../lib/web/app/app.css'), 'utf8');
  const socRule = cssE.slice(cssE.indexOf('.soc-fill {'), cssE.indexOf('@media (min-width: 900px) {\n  .solar'));
  assert.ok(!/#D9534F/i.test(socRule) && socRule.includes('color-mix(') && socRule.includes('linear-gradient('));
}
// alerts "Gesehen": the VM carries the opaque ref; the button (check icon, aria-label with the warning, data-act) exists only for rows with a ref
{
  for (const [lang, seen, aria] of [['de', 'Gesehen', 'Als gesehen markieren: Fenster seit Längerem offen: Schlafzimmer'], ['en', 'Seen', 'Mark as seen: Window open for a while: Schlafzimmer']]) {
    i18n.setMessages(lang, cats[lang]);
    const rows = vm.alertsVM([{ kind: 'window', name: 'Schlafzimmer', sinceMs: 60000, tileId: 'bed', ref: '0123456789abcdef' }, { kind: 'hcu', sinceMs: 0, tileId: null, ref: 'fedcba9876543210' }, { kind: 'backup', tileId: null }], 1700000000000);
    assert.deepStrictEqual(rows.map((r) => r.ref), ['0123456789abcdef', 'fedcba9876543210', null]);
    const strip = v.alertsStrip(rows);
    const seenBtns = all(strip).filter((d) => d.tag === 'button' && d.attrs['data-act'] === 'alertseen');
    assert.deepStrictEqual(seenBtns.map((d) => d.attrs['data-id']), ['0123456789abcdef', 'fedcba9876543210']);
    assert.ok(seenBtns.every((d) => text(d).includes(seen) && d.attrs['aria-label'].startsWith(aria.slice(0, 12))));
    if (lang === 'en') assert.ok(seenBtns[0].attrs['aria-label'].includes('Schlafzimmer'));
    assert.ok(seenBtns[0].attrs.class.includes('alert-seen') && all(seenBtns[0]).some((d) => d.tag === 'svg' || d.tag === 'path' || d.attrs.d));
    assert.ok(all(strip).filter((d) => d.tag === 'button' && d.attrs['data-act'] === 'alert').length === 1, 'tile row stays tappable');
    // counter: unread + alerts shrinks when a row is gone
    const badge = (n) => text(v.inboxButton(0, false, n));
    assert.strictEqual(badge(3), '3'); assert.strictEqual(badge(2), '2');
  }
  const css = require('node:fs').readFileSync(path.join(__dirname, '../lib/web/app/app.css'), 'utf8');
  assert.ok(/\.alert-seen\s*\{[^}]*min-height:\s*44px/.test(css) && /\.alert-seen:focus-visible/.test(css), 'touch target and focus style');
  const de = cats.de, en = cats.en;
  for (const k of ['app.alerts.seen', 'app.alerts.seenAria']) assert.ok(de[k] && en[k], `i18n parity ${k}`);
}
  // consumption card
  {
    i18n.setMessages('de', cats.de);
    const slots = Array.from({ length: 96 }, (_, i) => ({ label: `${String(Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}`, avgW: i < 4 ? 1000 : null, maxW: i < 4 ? 1200 : null }));
    const d = { configured: true, history: 'ok', recorded: true, slotMin: 15, nowIndex: 3, slots, peak: { w: 5100, label: '18:42' }, avgW: 650 };
    const e = { configured: true, now: { homeW: 1400 }, today: { usedKWh: 8.4 } };
    const hv = vm.homeDayVM(d, e);
    assert.strictEqual(hv.bars.length, 96);
    assert.deepStrictEqual(hv.bars.slice(2, 5).map((b) => b.kind), ['past', 'now', 'future']);
    assert.strictEqual(hv.now, '1,4 kW');
    assert.strictEqual(hv.sub, 'Heute 8,4 kWh · Spitze 5,1 kW um 18:42 · Ø 650 W');
    assert.strictEqual(hv.note, '');
    assert.ok(vm.homeDayVM({ ...d, history: 'unavailable', slots: [] }, e).note);
    assert.ok(vm.homeDayVM({ ...d, recorded: false, slots: [] }, e).note);
    assert.ok(vm.homeDayVM({ ...d, slots: slots.map((s) => ({ ...s, avgW: null })) }, e).note, 'empty note');
    assert.strictEqual(vm.homeDayVM(undefined, e).show, false);
    assert.strictEqual(vm.homeDayVM({ configured: false }, e).show, false);
    const scr = (role, home) => v.energyScreen({ ...vm.energyVM(e), home, sections: [], chrome: { theme: 'dark', user: { name: 'X', role }, lights: 0, groups: ['energy'] } });
    assert.ok(text(scr('user', hv)).includes('Verbrauch'));
    assert.ok(all(scr('user', hv)).some((x) => x.attrs.class === 'bars dense'));
    assert.ok(!all(scr('guest', hv)).some((x) => x.attrs.class === 'bars dense'), 'no card for guests');
    assert.ok(!all(scr('user', vm.homeDayVM({ configured: false }, e))).some((x) => x.attrs.class === 'bars dense'));
    for (const k of ['title', 'now', 'sub', 'peakNone', 'perSlot', 'scaleMax', 'empty']) assert.ok(cats.de[`app.energy.homeDay.${k}`] && cats.en[`app.energy.homeDay.${k}`], `i18n parity ${k}`);
  }
  { // inbox: two sections (warnings, messages) and temporary rows
    const fs = require('node:fs');
    const list = (d) => (d && typeof d === 'object' ? [d, ...(d.children || []).flatMap(list)] : []);
    const txt = (d) => (typeof d === 'string' ? d : (d.children || []).map(txt).join(''));
    const now = new Date(2026, 10, 28, 12, 0).getTime();
    const c = { theme: 'dark', user: { role: 'user', name: 'A' }, lights: 0, groups: [], unread: 1 };
    const data = { unread: 1, messages: [
      { id: 9, ts: now - 60000, kind: 'message', title: 'Dryer', body: 'done', link: 'home', read: false, temporary: true, expiresAt: now + 5000 },
      { id: 8, ts: now - 120000, kind: 'message', title: 'Plain', body: 'b', link: null, read: true },
      { id: 7, ts: now - 180000, kind: 'message', title: 'Later', body: 'b', link: null, read: true, temporary: true, expiresAt: now + 3000 },
    ] };
    const iv = vm.inboxVM(data, now);
    assert.strictEqual(iv.count, 3);
    assert.deepStrictEqual(iv.groups.flatMap((g) => g.items).map((i) => i.temporary), [true, false, true]);
    assert.strictEqual(vm.nextExpiry(data.messages), now + 3000);
    assert.strictEqual(vm.nextExpiry([{ id: 1 }, { id: 2, expiresAt: 5 }]), null, 'only temporary rows count');
    assert.strictEqual(vm.nextExpiry([]), null);
    assert.strictEqual(vm.nextExpiry(undefined), null);
    assert.strictEqual(vm.inboxVM(null, now).count, 0);
    for (const lang of ['en', 'de']) {
      i18n.setMessages(lang, cats[lang]);
      const scr = list(v.inboxScreen({ ...iv, alerts: [], chrome: c }));
      const heads = scr.filter((d) => d.tag === 'h2').map(txt);
      assert.ok(heads.some((x) => x === `${cats[lang]['app.alerts.title']} (0)`), `${lang}: warnings heading`);
      assert.ok(heads.some((x) => x === `${cats[lang]['app.inbox.section']} (3)`), `${lang}: messages heading`);
      assert.ok(scr.some((d) => d.attrs && d.attrs.class === 'empty' && txt(d) === cats[lang]['app.alerts.none']), `${lang}: empty warnings`);
      assert.ok(!scr.some((d) => d.attrs && d.attrs.id === 'alerts-strip'), `${lang}: no strip id when empty`);
      const dis = scr.filter((d) => d.attrs && d.attrs['data-act'] === 'inboxdismiss');
      assert.deepStrictEqual(dis.map((d) => String(d.attrs['data-id'])), ['9', '7']);
      assert.ok(dis[0].attrs['aria-label'] === cats[lang]['app.inbox.dismiss'].replace('{title}', 'Dryer'));
      assert.strictEqual(dis[0].attrs['data-link'], 'home');
      assert.strictEqual(scr.filter((d) => d.attrs && d.attrs.class === 'msg-temp' && txt(d) === cats[lang]['app.inbox.temporary']).length, 2);
      assert.strictEqual(scr.filter((d) => d.attrs && d.attrs['data-act'] === 'inboxdelete').length, 3, 'the bin stays');
      const keys = new Set(scr.flatMap((d) => Object.keys(d.attrs || {})).filter((k) => k.startsWith('data-') && !['data-act', 'data-id', 'data-link', 'data-new', 'data-route'].includes(k)));
      assert.deepStrictEqual([...keys], [], `${lang}: no new data attributes`);
    }
    const empty = list(v.inboxScreen({ ...vm.inboxVM(null, now), alerts: [], chrome: c }));
    assert.ok(empty.some((d) => d.attrs && d.attrs.class === 'empty' && txt(d) === cats.de['app.inbox.empty']), 'empty inbox text kept');
    for (const k of ['section', 'temporary', 'dismiss']) assert.ok(cats.de[`app.inbox.${k}`] && cats.en[`app.inbox.${k}`] && cats.de[`app.inbox.${k}`] !== cats.en[`app.inbox.${k}`], k);
    assert.ok(cats.de['app.alerts.none'] && cats.en['app.alerts.none']);
    const code = fs.readFileSync(path.join(__dirname, '../lib/web/app/app.mjs'), 'utf8');
    assert.ok(/act === 'inboxdismiss'/.test(code) && /clearTimeout\(S\.inboxTimer\)/.test(code), 'app.mjs handles the tap and re-arms the expiry timer');
    i18n.setMessages('en', cats.en);
  }
  // costs card and detail (euro values come from the server only for allowed roles): nav, VM, screens, no hard-coded text
  {
    i18n.setMessages('en', cats.en);
    assert.deepStrictEqual(vm.groupsPresent({ energy: false, costs: true, panels: [] }), ['energy'], 'Energy nav with only costs');
    assert.deepStrictEqual(vm.groupsPresent({ energy: false, costs: false, panels: [] }), []);
    const loading = vm.costsVM(undefined, 'today');
    assert.deepStrictEqual([loading.rows.length, loading.note, loading.ranges.map((r) => r.pressed)], [0, '', [true, false, false]]);
    assert.ok(vm.costsVM(null, 'today').note.includes('could not be loaded'));
    assert.ok(vm.costsVM({ configured: false, range: 'today' }, 'today').note.includes('No tariff'));
    const c = vm.costsVM({ configured: true, range: 'month', asOf: Date.UTC(2026, 11, 4, 11, 0), grid: { kWh: 120, eur: 36.5 }, feed: { kWh: 20, eur: 1.6 }, net: 34.9, partial: true,
      consumers: [{ handle: 'abcdefghijkl', name: 'Dryer', room: 'Cellar', kWh: 12.3, eur: 3.69 }], rest: { kWh: 5, eur: 1.5 } }, 'month');
    assert.deepStrictEqual(c.rows.map((r) => [r.label, r.text]), [['Electricity from the grid', '€36.50'], ['Feed-in', '+€1.60'], ['Net', '€34.90']]);
    assert.strictEqual(c.top[0].name, 'Cellar · Dryer');
    assert.strictEqual(c.top[0].text, '€3.69');
    assert.strictEqual(c.note, 'partly estimated');
    assert.ok(c.ranges.find((r) => r.key === 'month').pressed);
    const noEur = vm.costsVM({ configured: true, range: 'today', grid: { kWh: 1.5, eur: null }, feed: null, net: null, consumers: [], rest: null }, 'today');
    assert.deepStrictEqual(noEur.rows.map((r) => r.text), ['1.5 kWh'], 'no euro value: kWh instead of a made-up price');
    const det = vm.costDetailVM({ configured: true, range: 'month', name: 'Dryer', room: 'Cellar', items: [{ label: '2026-12-01', kWh: 2, eur: 0.6 }, { label: '2026-12-02', kWh: 4, eur: 1.2 }], total: { kWh: 6, eur: 1.8, avgCt: 30 }, zones: [{ name: 'Low', pct: 40 }, { name: 'High', pct: 60 }], partial: false }, 'month');
    assert.strictEqual(det.title, 'Cellar · Dryer');
    assert.strictEqual(det.bars.length, 2);
    assert.strictEqual(det.bars[1].pct, 100);
    assert.strictEqual(det.zones, 'Low 40 % · High 60 %');
    assert.ok(det.sum.includes('€1.80') && det.sum.includes('30'));
    assert.strictEqual(vm.costDetailVM({ configured: true, items: [], name: 'x', room: '' }, 'year').note, 'There are no cost values for this period yet.');
    const chrome = { theme: 'dark', user: { name: 'Anna', role: 'user' }, lights: 0, groups: ['energy'] };
    const base = { ...vm.energyVM({ configured: false }), sections: [], chrome };
    const walkAll = (d, out = []) => { if (typeof d === 'string') return out; out.push(d); d.children.forEach((k) => walkAll(k, out)); return out; };
    const scr = v.energyScreen({ ...base, empty: false, costs: c });
    const nodes = walkAll(scr);
    assert.ok(nodes.some((d) => d.attrs && d.attrs['data-act'] === 'costrange' && d.attrs['aria-pressed'] === 'true'), 'range buttons carry aria-pressed');
    assert.ok(nodes.some((d) => d.attrs && d.attrs['data-act'] === 'costdetail' && d.attrs['data-handle'] === 'abcdefghijkl'), 'consumer opens its detail by handle');
    assert.ok(!nodes.some((d) => d.attrs && d.attrs['data-id']), 'no entity id attribute');
    assert.ok(!walkAll(v.energyScreen({ ...base, empty: false })).some((d) => d.attrs && d.attrs['data-act'] === 'costrange'), 'no costs card without the vm');
    const ds = v.costScreen({ ...det, chrome });
    assert.ok(walkAll(ds).some((d) => d.tag === 'table' && d.attrs.class === 'sr-only'), 'detail bars have a hidden table');
    // German: euro format and words come from the catalogue
    i18n.setMessages('de', cats.de);
    assert.strictEqual(vm.costsVM({ configured: true, range: 'today', grid: { kWh: 1, eur: 1.5 }, net: 1.5, consumers: [], rest: null }, 'today').rows[0].text, '1,50 €');
    assert.strictEqual(vm.costsVM(undefined, 'today').ranges[0].label, 'Heute');
    for (const k of Object.keys(cats.de).filter((x) => /^app\.cost\./.test(x))) assert.ok(cats.en[k], `${k} missing in en`);
    for (const k of Object.keys(cats.en).filter((x) => /^(app\.cost|costs)\./.test(x))) assert.ok(cats.de[k], `${k} missing in de`);
    i18n.setMessages('en', cats.en);
  }
  // per-tile sizes and spacers: spansFor
  {
    const T = (size, kind = 'toggle') => ({ kind, ...(size ? { size } : {}) });
    const a = T(); const f = T('full'); const hf = T('half'); const sp = { kind: 'spacer', size: 'half' };
    assert.deepStrictEqual(vm.spansFor([a, a, a]), [1, 1, 2]);
    assert.deepStrictEqual(vm.spansFor([a, f, a]), [2, 2, 2]);
    assert.deepStrictEqual(vm.spansFor([hf, f]), [1, 2]);
    assert.deepStrictEqual(vm.spansFor([hf, hf, hf]), [1, 1, 1]);
    assert.deepStrictEqual(vm.spansFor([a, sp, a]), [1, 1, 2]);
    assert.deepStrictEqual(vm.spansFor([a, f], 3), [3, 3]);
    for (const cols of [2, 3]) for (let n = 1; n <= 6; n++) assert.deepStrictEqual(vm.spansFor(Array.from({ length: n }, () => a), cols), Array.from({ length: n }, (_, i) => vm.spanFor(i, n, cols)), `parity n=${n} cols=${cols}`);
    // homeVM: a spacer becomes {kind, span}; candidates and allTiles never offer it
    const lamp = { id: 'l1', label: 'Lamp', sub: '', icon: 'light', kind: 'toggle', tone: 'warm' };
    const gm = { panels: [{ id: 'p', name: 'P', values: [], tiles: [lamp, sp, { ...lamp, id: 'l2' }] }], scenes: [] };
    assert.deepStrictEqual(vm.homeVM(gm, {}, 0).pages[0].tiles.map((x) => x.kind), ['toggle', 'spacer', 'toggle']);
    assert.deepStrictEqual(vm.homeVM(gm, {}, 0).pages[0].tiles[1], { kind: 'spacer', span: 1 });
    assert.deepStrictEqual(vm.allTiles(gm).map((x) => x.id), ['l1', 'l2']);
    assert.deepStrictEqual(vm.viewVM(gm, {}, []).candidates.map((c) => c.id), ['l1', 'l2']);
    // the spacer is a plain aria-hidden div: no button, tabindex or data-tile
    const sn = v.tile(vm.tileVM(sp, undefined, 2));
    assert.strictEqual(sn.tag, 'div');
    assert.deepStrictEqual(sn.attrs, { class: 'spacer span-2', 'aria-hidden': 'true' });
  }
console.log('app-vm-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
