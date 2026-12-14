// Pure descriptor builders for the user app: h() returns plain objects, app.mjs turns them into DOM.
// Behaviour is wired by app.mjs through data-act / data-id attributes (no handlers, no inline styles here).

import ICONS from './icons.mjs';

import { t as tx, tn } from './i18n.mjs';
import { greetingKey, badgeText } from './vm.mjs'; // tx: many callbacks below name their tile `t`

const BRAND = '1 Controller';
// the logo only on login, external login and offline screens (the signed-in header has none, owner decision)
const logo = (s) => h('img', { src: '/icons/icon.svg', alt: '', width: s, height: s });

export function h(tag, attrs, ...children) {
  const a = {};
  for (const [k, v] of Object.entries(attrs || {})) if (v !== undefined && v !== null && v !== false) a[k] = v === true ? '' : String(v);
  return { tag, attrs: a, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false).map((c) => (typeof c === 'object' ? c : String(c))) };
}

const icon = (name, size = 21) => h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' }, h('path', { d: ICONS[name] || ICONS.value }));

const btn = (attrs, ...kids) => h('button', { type: 'button', ...attrs }, ...kids);
const common = (vm, variant) => ({ 'data-tile': vm.id, 'data-span': vm.span, 'data-variant': variant });

function valueTile(vm, variant) {
  if (variant === 'hero') {
    return h('div', { class: 'hero', ...common(vm, variant) }, h('span', { class: 'hero-value' }, vm.text), h('span', { class: 'hero-label' }, vm.label));
  }
  if (variant === 'reading') {
    // room head: icon + value in one line; the label is for screen readers (without an icon a shortened label stands in)
    const g = vm.glyph || (vm.icon && vm.icon !== 'value' ? vm.icon : '');
    return h('span', { class: 'reading', ...common(vm, variant) }, g ? [icon(g, 16), h('span', { class: 'sr-only' }, vm.label)] : h('span', { class: 'reading-label' }, vm.label.length > 10 ? `${vm.label.slice(0, 9)}…` : vm.label), ' ', h('b', {}, vm.text));
  }
  return h('span', { class: 'pill', ...common(vm, variant) }, vm.label, ' ', h('b', {}, vm.text));
}

const READ_ICON = { actual: 'thermo', humidity: 'drop' };
const extras = (vm) => h('span', { class: 'tile-extra' }, vm.extra.map((x) => h('span', {}, x)));
// Up/Down/preset buttons: separate press targets next to the tile tap. Ids only in data-id (the tile id, as everywhere).
// kind (shutterKind) is set when the server sent positions (pos): awning has no direction buttons, venetian blind only Up (Down is a position)
const POS_ICON = { shade: 'shShade', downOpen: 'slatOpen', downClosed: 'slatClosed', downTilt: 'slatTilt', out: 'awnOut', in: 'awnIn' };
const acts = (vm, off) => {
  const k = vm.shutterKind;
  const dirs = !vm.updown || k === 'markise' ? [] : k === 'raffstore' ? ['up'] : ['up', 'down'];
  return vm.updown || vm.presets.length || vm.stop ? h('span', { class: 'tile-acts', role: 'group', 'aria-label': tx('app.tile.quick', { label: vm.label }) },
    dirs.map((a) => btn({ class: 'act', 'data-act': 'shutter', 'data-do': a, 'data-id': vm.id, 'aria-label': tx(`app.tile.${a}`, { label: vm.label }), 'aria-disabled': off }, icon(k ? (a === 'up' ? 'shUp' : 'shDown') : a, 20), tx(`app.tile.${a}Short`))),
    vm.stop ? btn({ class: 'act', 'data-act': 'shutter', 'data-do': 'stop', 'data-id': vm.id, 'aria-label': tx('app.tile.stop', { label: vm.label }), 'aria-disabled': off }, icon('shStop', 20), tx('app.tile.stopShort')) : null,
    vm.presets.map((q) => {
      const text = q.label || tx(`app.shutter.pos.${q.pos}`, { pct: q.pct });
      return btn({ class: 'act', 'data-act': 'shutter', 'data-do': 'preset', 'data-i': q.i, 'data-id': vm.id, 'aria-label': q.pos ? `${text}, ${vm.label}` : tx('app.tile.preset', { name: q.label, label: vm.label, pct: q.pct }), 'data-active': q.on ? 'true' : undefined, 'aria-disabled': off }, icon(POS_ICON[q.pos] || 'sun', 20), text);
    })) : null;
};

// variant: 'tile' (grid), 'hero' / 'pill' (value tiles only)
export function tile(vm, variant = 'tile') {
  if (vm.kind === 'spacer') return h('div', { class: `spacer span-${vm.span}`, 'aria-hidden': 'true' });
  if (vm.kind === 'value') return valueTile(vm, variant);
  const off = vm.available ? undefined : 'true';
  const head = [h('span', { class: 'orb' }, icon(vm.icon)), h('span', { class: 'tile-label' }, vm.label), h('span', { class: vm.big ? 'tile-state tile-big' : 'tile-state' }, vm.big || vm.text, vm.power ? [' ', h('span', { class: 'tile-pow' }, h('span', { 'aria-hidden': 'true' }, '· '), vm.power)] : null), vm.extra.length && !vm.power ? extras(vm) : null, vm.sub ? h('span', { class: 'tile-sub' }, vm.sub) : null, vm.kind === 'scene' && vm.confirm ? h('span', { class: 'badge' }, tx('app.scene.confirmBadge')) : null];
  const cls = `tile ${vm.tone} span-${vm.span} kind-${vm.kind}${vm.updown || vm.presets.length || vm.stop ? ' shutter' : ''}`;
  if (vm.kind === 'setpoint') {
    return h('div', { class: cls, ...common(vm, variant) },
      h('span', { class: 'tile-head' }, vm.heating ? h('span', { class: 'orb is-heating', title: tx('app.tile.heating') }, icon(vm.icon), h('span', { class: 'sr-only' }, tx('app.tile.heating'))) : h('span', { class: 'orb' }, icon(vm.icon)), h('span', { class: 'tile-label' }, vm.label)),
      h('span', { class: 'stepper' },
        btn({ class: 'step', 'data-act': 'step', 'data-id': vm.id, 'data-dir': -1, 'aria-label': tx('app.tile.lower', { label: vm.label }), 'aria-disabled': off }, '−'),
        h('span', { class: vm.big ? 'tile-state tile-big' : 'tile-state' }, vm.big || vm.text),
        btn({ class: 'step', 'data-act': 'step', 'data-id': vm.id, 'data-dir': 1, 'aria-label': tx('app.tile.raise', { label: vm.label }), 'aria-disabled': off }, '+')),
      vm.reads.length || vm.extra.length ? h('span', { class: 'tile-extra' }, vm.reads.map((r) => h('span', { class: 'read' }, icon(READ_ICON[r.attr], 14), h('span', { class: 'sr-only' }, `${tx('app.tile.' + r.attr)} `), r.text)), vm.extra.map((x) => h('span', {}, x))) : null);
  }
  const press = { class: 'tile-btn', 'data-act': 'press', 'data-id': vm.id, 'aria-disabled': off };
  if (vm.kind === 'toggle' || vm.kind === 'level') press['aria-pressed'] = vm.on ? 'true' : 'false';
  if (vm.kind === 'automation') { press.role = 'switch'; press['aria-checked'] = vm.on ? 'true' : 'false'; }
  const kids = [btn(press, ...head)];
  if (vm.kind === 'level') {
    kids.push(h('input', { type: 'range', min: 0, max: 100, step: 1, value: vm.pct, 'data-pct': vm.pct, 'data-act': 'level', 'data-id': vm.id, 'aria-label': tx('app.tile.level', { label: vm.label }), 'aria-valuetext': vm.openPct ? tx('app.tile.pctOpen', { pct: vm.pct }) : `${vm.pct} %`, disabled: !vm.available }));
  }
  if (vm.updown || vm.presets.length || vm.stop) kids.push(acts(vm, off));
  // Open (pull the latch): only opens the dialog, nothing is sent from here
  if (vm.latch) kids.push(h('span', { class: 'tile-acts' }, btn({ class: 'act', 'data-act': 'latch', 'data-id': vm.id, 'aria-label': tx('app.lock.openLabel', { label: vm.label }), 'aria-disabled': off }, icon('door', 20), tx('app.lock.open'))));
  return h('div', { class: cls, ...common(vm, variant), 'data-kind': vm.shutterKind || undefined }, ...kids);
}

// route and icon (shared set); the label is tx('app.nav.<route>')
export const NAV = [['home', 'home'], ['me', 'star'], ['scenes', 'spark'], ['energy', 'energy'], ['climate', 'thermo']];
// Energy and Climate only when the model has tiles for them (chrome.groups)
const navItems = (chrome) => NAV.filter(([r]) => (r === 'me' ? chrome.user && chrome.user.role !== 'guest' : r === 'energy' || r === 'climate' ? (chrome.groups || []).includes(r) : true));

export function nav(route, chrome, label = tx('app.nav.label'), cls = 'bottom') {
  return h('nav', { class: cls, 'aria-label': label }, navItems(chrome).map(([r, ic]) => h('a', { href: `#/${r}`, 'aria-current': r === route ? 'page' : undefined }, icon(ic, 22), h('span', { class: 'nav-label' }, tx(`app.nav.${r}`)))));
}

// Bell in the header (non-guests): count badge up to 99+; the label carries the count, so colour is never the only cue
// The number is unread messages plus current warnings (alerts); the label spells both out.
export const inboxButton = (unread, current, alerts = 0) => btn({ class: 'round', id: 'inbox-btn', 'data-act': 'openinbox', 'aria-current': current ? 'page' : undefined, 'aria-label': [unread > 0 ? tn('app.inbox.openN', unread) : tx('app.inbox.open'), alerts > 0 ? tn('app.inbox.alertsN', alerts) : ''].filter(Boolean).join(', ') }, icon('bell', 22), unread + alerts > 0 ? h('span', { class: 'count', 'aria-hidden': 'true' }, badgeText(unread + alerts)) : null);

export function header(chrome, route) {
  const dark = chrome.theme === 'dark';
  const greet = route === 'home' && chrome.hour !== undefined && chrome.user;
  const dt = chrome.date;
  return h('header', { class: 'top' },
    h('div', { class: 'top-text' },
      greet ? h('h1', { class: 'top-greet' }, tx(`app.hdr.greet.${greetingKey(chrome.hour)}`, { name: chrome.user.name })) : null,
      h('p', { class: 'top-line' },
        greet && dt ? [h('span', { class: 'top-date' }, `${tx(`app.day.${dt.day}`)}, ${tx('app.hdr.date', { d: dt.d, m: tx(`app.month.${dt.m}`) })}`), ' · '] : null,
        h('span', { id: 'lights-on' }, tn('app.hdr.lightsOn', chrome.lights)))),
    h('span', { class: 'top-btns' },
      chrome.user && chrome.user.role !== 'guest' ? inboxButton(chrome.unread || 0, route === 'inbox', chrome.alerts || 0) : null,
      // the rest sits in a popover menu; without popover support (iOS before 17) app.css shows the buttons inline instead
      btn({ class: 'round', 'data-act': 'more', popovertarget: 'hdr-more', 'aria-label': tx('app.hdr.more') }, icon('more', 22)),
      h('div', { id: 'hdr-more', class: 'hdr-menu', popover: true },
        btn({ class: 'menu-item', 'data-act': 'openhelp', 'aria-label': tx('app.help') }, icon('help', 22), h('span', {}, tx('app.help'))),
        btn({ class: 'menu-item', 'data-act': 'theme', 'aria-label': tx(dark ? 'app.hdr.themeLight' : 'app.hdr.themeDark') }, icon(dark ? 'sun' : 'moon', 22), h('span', {}, tx(dark ? 'app.hdr.themeLight' : 'app.hdr.themeDark'))),
        h('label', { class: 'menu-item' }, icon('spark', 22), h('span', {}, tx('app.hdr.glass')), h('input', { type: 'checkbox', switch: true, 'data-act': 'glass', checked: chrome.glass !== false, 'aria-label': tx('app.hdr.glass') })),
        btn({ class: 'menu-item', 'data-act': 'alloff', 'aria-label': tx('app.hdr.allOff') }, icon('power', 22), h('span', {}, tx('app.hdr.allOff'))),
        chrome.chat ? btn({ class: 'menu-item', 'data-act': 'openchat', 'aria-label': tx('app.hdr.assistant') }, icon('chat', 22), h('span', {}, tx('app.hdr.assistant'))) : null,
        chrome.user && chrome.user.role !== 'guest'
          ? btn({ class: 'menu-item', 'data-act': 'openaccount', 'aria-label': tx('app.hdr.accountOf', { name: chrome.user.name }) }, icon('people', 22), h('span', {}, tx('app.hdr.account')))
          : btn({ class: 'menu-item', 'data-act': 'logout', 'aria-label': chrome.user ? tx('app.hdr.signOutOf', { name: chrome.user.name }) : tx('app.hdr.signOut') }, icon('close', 22), h('span', {}, tx('app.hdr.signOut'))))));
}

// New-version notice; the button is the only way to reload (no automatic reload, it could drop a half-typed PIN).
const updateBanner = (u) => (u ? h('section', { class: 'card update-banner', role: 'status' }, h('p', {}, u.text), btn({ class: 'chip primary', 'data-act': 'reload' }, tx('app.update.reload')),
  u.how ? h('details', {}, h('summary', {}, tx('app.update.how')), h('p', {}, u.how)) : null) : null);

function shell(route, vm, main, extra = {}) {
  const c = vm.chrome;
  return h('div', { class: 'app', 'data-route': route },
    h('div', { class: 'rail' },
      h('div', { class: 'rail-time' }, h('span', { id: 'clock-day', class: 'rail-day' }, tx('app.clock.today')), h('span', { id: 'clock-time', class: 'rail-clock' }, '--:--')),
      extra.rooms ? h('nav', { class: 'rail-rooms', 'aria-label': tx('app.rooms') }, extra.rooms.map((r) => btn({ class: 'rail-room', 'data-act': 'room', 'data-i': r.index, 'data-room': r.index, 'aria-current': r.active ? 'true' : undefined }, r.name))) : null,
      nav(route, c, tx('app.nav.label'), 'rail-links')),
    h('div', { class: 'main' }, header(c, route), h('main', { id: 'main' }, updateBanner(c.update), ...main), nav(route, c)),
    extra.right ? h('aside', { class: 'right', 'aria-label': tx('app.rightNow') }, h('h2', {}, tx('app.rightNow')), extra.right) : null);
}

// Strip of current alerts; absent when there are none. Rows with a tile jump to it; "Gesehen" (check) only acknowledges, it never commands.
export const alertsStrip = (rows) => (rows && rows.length ? h('section', { class: 'card alerts-strip', id: 'alerts-strip', 'aria-label': tx('app.alerts.title') },
  h('h2', { class: 'sect' }, tx('app.alerts.title'), ' ', h('span', { class: 'alerts-count' }, `(${rows.length})`)),
  h('ul', { class: 'alerts-list' }, rows.map((r) => h('li', {}, r.tileId
    ? btn({ class: 'chip wide alert-row', 'data-act': 'alert', 'data-id': r.tileId }, icon(r.icon, 18), ' ', r.text, r.sinceText ? ` (${r.sinceText})` : '')
    : h('span', { class: 'alert-row' }, icon(r.icon, 18), ' ', r.text, r.sinceText ? ` (${r.sinceText})` : ''),
  r.ref ? btn({ class: 'alert-seen', 'data-act': 'alertseen', 'data-id': r.ref, 'aria-label': tx('app.alerts.seenAria', { text: r.text }) }, icon('check', 18), h('span', {}, tx('app.alerts.seen'))) : null)))) : null);

// vm = inboxVM(...) + chrome. Item ids are the caller's own message numbers (data-id); no entity or rule ids exist here.
export function inboxScreen(vm) {
  const item = (m) => h('li', { class: 'inbox-item', 'data-new': m.isNew ? 'true' : undefined },
    // a temporary row is dismissed by tapping it (then follows its link, if any); the bin stays
    (m.temporary ? (a, ...k) => btn({ ...a, 'data-act': 'inboxdismiss', 'data-id': m.id, 'data-link': m.link || undefined, 'aria-label': tx('app.inbox.dismiss', { title: m.title }) }, ...k) : m.link ? (a, ...k) => btn({ ...a, 'data-act': 'inboxopen', 'data-id': m.id, 'data-link': m.link }, ...k) : (a, ...k) => h('div', a, ...k))({ class: 'inbox-body' },
      h('span', { class: 'orb' }, icon(m.icon)),
      h('span', { class: 'inbox-text' }, h('span', { class: 'inbox-head' }, h('b', {}, m.title), m.isNew ? h('span', { class: 'msg-new' }, tx('app.inbox.new')) : null, m.temporary ? h('span', { class: 'msg-temp' }, tx('app.inbox.temporary')) : null), m.body ? h('span', { class: 'inbox-msg' }, m.body) : null, h('span', { class: 'inbox-time' }, m.time))),
    btn({ class: 'round', 'data-act': 'inboxdelete', 'data-id': m.id, 'aria-label': tx('app.inbox.delete', { title: m.title }) }, icon('trash', 20)));
  return shell('inbox', vm, [
    h('div', { class: 'page-head' }, h('h1', {}, tx('app.inbox.title')), vm.empty ? null : btn({ class: 'chip', 'data-act': 'inboxclear' }, tx('app.inbox.clear'))),
    // always two sections; the empty warnings card has no #alerts-strip
    alertsStrip(vm.alerts) || h('section', { class: 'card alerts-empty' }, h('h2', { class: 'sect' }, tx('app.alerts.title'), ' ', h('span', { class: 'alerts-count' }, '(0)')), h('p', { class: 'empty' }, tx('app.alerts.none'))),
    h('section', { class: 'inbox-messages' }, h('h2', { class: 'sect' }, tx('app.inbox.section'), ' ', h('span', { class: 'alerts-count' }, `(${vm.count || 0})`)),
      vm.empty ? h('p', { class: 'empty' }, tx('app.inbox.empty')) : vm.groups.map((g) => h('section', { class: 'inbox-day', 'aria-label': g.label }, h('h3', { class: 'sect' }, g.label), h('ul', { class: 'inbox-list' }, g.items.map(item))))),
  ]);
}

// read-only dashboard of the home network (vm.dashboard is only set where /dashboard answers)
const dashLink = (vm, query = '') => (vm.dashboard ? h('a', { class: 'back-link', href: `/dashboard${query}` }, tx('app.energy.dashboard')) : null);

export function homeScreen(vm) {
  if (!vm.pages.length) return shell('home', vm, [h('p', { class: 'empty' }, tx('app.home.empty')), vm.chrome && vm.chrome.user && vm.chrome.user.role === 'admin' ? h('p', { class: 'empty' }, tx('app.home.emptyAdmin')) : null, dashLink(vm)]);
  const chips = h('div', { class: 'chips', role: 'group', 'aria-label': tx('app.rooms') }, vm.rooms.map((r) => btn({ class: 'chip', 'data-act': 'room', 'data-i': r.index, 'data-room': r.index, 'aria-pressed': r.active ? 'true' : 'false' }, r.name)));
  const pager = h('div', { class: 'pager', id: 'pager' }, vm.pages.map((p) => h('section', { class: 'page', 'aria-label': p.name, 'data-active': String(p.active) },
    h('div', { class: 'room-head' }, h('h2', { class: 'room' }, p.name),
      p.hero || p.pills.length ? h('div', { class: 'readings' }, [p.hero, ...p.pills].filter(Boolean).map((t) => tile(t, 'reading'))) : null),
    h('div', { class: 'grid' }, p.tiles.map((t) => tile(t))))));
  const right = [h('div', { class: 'pills col' }, vm.now.map((t) => tile(t, 'pill'))), vm.scenes.length ? h('div', { class: 'grid one' }, vm.scenes.map((t) => tile(t))) : null];
  return shell('home', vm, [chips, pager, dashLink(vm)], { rooms: vm.rooms, right });
}

const clearChip = (f) => btn({ class: 'chip', 'data-act': 'clearq', 'data-for': f }, tx('app.view.clearSearch'));

export function viewList(vm) {
  const items = vm.tiles.map((t) => (vm.edit
    ? h('div', { class: `edit-item span-${t.span}` }, tile(t),
      h('span', { class: 'edit-ctl' },
        btn({ class: 'round', 'data-act': 'up', 'data-id': t.id, 'aria-label': tx('app.view.up', { label: t.label }), 'aria-disabled': t.canUp ? undefined : 'true' }, '↑'),
        btn({ class: 'round', 'data-act': 'down', 'data-id': t.id, 'aria-label': tx('app.view.down', { label: t.label }), 'aria-disabled': t.canDown ? undefined : 'true' }, '↓'),
        btn({ class: 'round', 'data-act': 'remove', 'data-id': t.id, 'aria-label': tx('app.view.remove', { label: t.label }) }, '×')))
    : tile(t)));
  if (items.length) return h('div', { class: 'grid' }, items);
  return vm.total ? h('div', {}, h('p', { class: 'empty' }, tx('app.view.noMatch', { q: vm.q })), clearChip('view')) : h('p', { class: 'empty' }, tx('app.view.none'));
}

export function addList(vm) {
  if (!vm.candTotal) return h('p', {}, tx('app.view.allAdded'));
  if (!vm.candidates.length) return h('div', {}, h('p', {}, tx('app.view.noMatch', { q: vm.addQ })), clearChip('add'));
  return h('ul', { class: 'cands' }, vm.candidates.map((c) => { const sub = [c.sub, c.place].filter(Boolean).join(' · '); return h('li', {}, btn({ class: 'chip wide', 'data-act': 'add', 'data-id': c.id }, h('span', { class: 'orb' }, icon(c.icon || 'value')), h('span', { class: 'nm' }, h('b', {}, c.label), sub ? ' ' : null, sub ? h('span', { class: 'sub' }, sub) : null), icon('plus', 20))); }));
}

export function viewScreen(vm) {
  return shell('me', vm, [
    h('div', { class: 'page-head' }, h('h1', {}, tx('app.nav.me')), btn({ class: 'chip', 'data-act': 'edit', 'aria-pressed': vm.edit ? 'true' : 'false' }, tx(vm.edit ? 'app.view.done' : 'app.view.edit'))),
    !vm.edit && vm.total > 0 ? h('input', { id: 'view-q', type: 'search', value: vm.q || '', 'aria-label': tx('app.view.search'), placeholder: tx('app.view.searchPh'), autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', enterkeyhint: 'search' }) : null,
    h('div', { id: 'view-list' }, viewList(vm)),
    vm.edit ? h('div', { class: 'edit-foot' }, btn({ class: 'chip', 'data-act': 'openadd' }, tx('app.view.add')), h('p', { class: 'note' }, tx('app.view.saved'))) : null,
    vm.adding ? h('dialog', { id: 'add-dialog', 'aria-labelledby': 'add-title' }, h('h2', { id: 'add-title' }, tx('app.view.add')),
      h('input', { id: 'add-q', type: 'search', value: vm.addQ || '', 'aria-label': tx('app.view.search'), placeholder: tx('app.view.searchPh'), autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', enterkeyhint: 'search' }),
      h('div', { id: 'add-list' }, addList(vm)),
      btn({ class: 'chip', 'data-act': 'closeadd' }, tx('app.close'))) : null,
  ]);
}

export function scenesScreen(vm) {
  const autos = vm.automations || [];
  return shell('scenes', vm, [h('h1', {}, tx('app.nav.scenes')),
    vm.scenes.length ? h('div', { class: 'grid' }, vm.scenes.map((t) => tile(t))) : autos.length ? null : h('p', { class: 'empty' }, tx('app.scenes.none')),
    autos.length ? [h('h2', { class: 'sect' }, tx('app.scenes.automations')), h('div', { class: 'grid' }, autos.map((t) => tile(t)))] : null,
    vm.schedules && vm.schedules.items.length ? [h('h2', { class: 'sect' }, tx('app.sched.title')), vm.schedules.items.map((s) => h('section', { class: 'card sched', 'data-sched': s.sid },
      h('h3', {}, s.name), h('p', { class: 'note' }, s.when), h('p', { class: s.override ? 'sched-status active' : 'sched-status' }, s.status, s.by ? ` · ${s.by}` : ''),
      btn({ class: 'chip', 'data-act': 'schedopen', 'data-id': s.sid }, tx('app.sched.change'))))] : null,
    vm.aiRequests ? aiBox(vm.ai) : null]);
}

// Override sheet for one schedule. vm = items[n].form from schedulesVM. Fields for other modes stay in the DOM but hidden; app.mjs toggles them (data-modes).
export function scheduleDialog(vm) {
  const modes = vm.canShift ? ['skip', 'shift', 'off'] : ['skip', 'off'];
  const field = (id, label, modeList, ...ctl) => h('div', { class: 'field', 'data-modes': modeList.join(' '), hidden: !modeList.includes(vm.mode) }, h('label', { for: id }, label), ...ctl);
  return h('dialog', { id: 'sched-dialog', 'aria-labelledby': 'sched-title' },
    h('h2', { id: 'sched-title' }, tx('app.sched.dialogTitle', { name: vm.name })),
    h('form', { class: 'sheet-form', 'data-form': 'sched', 'data-id': vm.sid },
      h('fieldset', {}, modes.map((m) => h('label', { class: 'radio' }, h('input', { type: 'radio', name: 'sched-mode', value: m, checked: vm.mode === m, 'data-act': 'schedmode' }), ' ', tx(`app.sched.mode.${m}`)))),
      field('sched-from', tx('app.sched.from'), ['skip', 'shift'], h('input', { id: 'sched-from', type: 'date', value: vm.from, min: vm.today, max: vm.maxUntil })),
      field('sched-until', tx('app.sched.until'), ['skip', 'shift', 'off'], h('input', { id: 'sched-until', type: 'date', value: vm.until, min: vm.today, max: vm.maxUntil, required: true })),
      vm.canShift ? field('sched-min', tx('app.sched.shiftMin'), ['shift'], h('input', { id: 'sched-min', type: 'number', inputmode: 'numeric', min: 5, max: vm.maxShift, step: 5, value: vm.minutes }),
        h('select', { id: 'sched-dir', 'aria-label': tx('app.sched.shiftDir') }, ['later', 'earlier'].map((d) => h('option', { value: d, selected: vm.dir === d }, tx(`app.sched.dir.${d}`)))),
        h('p', { class: 'note' }, tx('app.sched.shiftHint'))) : null,
      h('p', { class: 'note' }, tx('app.sched.maxHint')),
      h('p', { id: 'sched-err', class: 'error', role: 'alert' }),
      h('div', { class: 'actions' },
        h('button', { type: 'submit', class: 'chip primary' }, tx('app.sched.save')),
        vm.hasOverride ? btn({ class: 'chip', 'data-act': 'schedreset', 'data-id': vm.sid }, tx('app.sched.reset')) : null,
        btn({ class: 'chip', 'data-act': 'schedclose' }, tx('app.close')))));
}

// Suggestion box for the admin; nothing is created from it. Plain form, wired by app.mjs (data-form="ai").
const aiBox = (ai) => h('form', { class: 'card ai-box sheet-form', 'data-form': 'ai' },
  h('label', { for: 'ai-text' }, tx('app.ai.label')),
  h('input', { id: 'ai-text', type: 'text', maxlength: ai.max, value: ai.text, autocomplete: 'off', 'data-act': 'aitext' }),
  h('button', { type: 'submit', class: 'chip primary', 'aria-disabled': ai.canSend ? undefined : 'true' }, tx('app.send')),
  h('p', { class: 'note', role: 'status', 'aria-live': 'polite' }, ai.message));

// Energy / Climate: the group's tiles, one section per panel. vm = groupVM(...) plus chrome.
const sections = (list) => list.map((s) => [
  h('h2', { class: 'sect' }, s.name),
  s.values.length ? h('div', { class: 'pills wrap' }, s.values.map((t) => tile(t, 'pill'))) : null,
  s.tiles.length ? h('div', { class: 'grid' }, s.tiles.map((t) => tile(t))) : null]);
export const groupScreen = (vm) => shell(vm.group, vm, [h('h1', {}, vm.title), dashLink(vm), sections(vm.sections)]);

// Consumption card: vm = homeDayVM(...). Bars have a hidden table (past slots with data only).
function homeCard(vm) {
  const rows = vm.bars.filter((b) => b.kind !== 'future');
  return h('section', { class: 'card', 'aria-labelledby': 'home-title' },
    h('h2', { id: 'home-title' }, tx('app.energy.homeDay.title')),
    vm.now ? h('p', { class: 'home-now' }, h('span', {}, tx('app.energy.homeDay.now')), ' ', h('b', {}, vm.now)) : null,
    vm.sub ? h('p', { class: 'solar-sum' }, vm.sub) : null,
    vm.note ? h('p', { class: 'note', role: 'status' }, vm.note) : null,
    vm.bars.length ? [
      h('span', { class: 'bar-scale', 'aria-hidden': 'true' }, tx('app.energy.homeDay.scaleMax', { kw: vm.scale })),
      h('div', { class: 'bars dense', 'aria-hidden': 'true' }, vm.bars.map((b) => h('span', { class: `bar ${b.kind}`, 'data-pct': b.pct }))),
      h('div', { class: 'bar-axis', 'aria-hidden': 'true' }, vm.axis.map((l) => h('span', {}, l))),
      h('table', { class: 'sr-only' }, h('caption', {}, tx('app.energy.homeDay.perSlot')),
        h('tbody', {}, rows.map((b) => h('tr', {}, h('th', { scope: 'row' }, b.label), h('td', {}, b.detail)))))] : null);
}

// Costs card: vm = costsVM(...). Euro values come from the server only for non-guests.
// Short by default: the sum, what it is made of, the saving and the 3 biggest consumers; the rest behind "show all" (state, not <details>: redraws would close it).
function costsCard(vm) {
  const line = (x) => h('li', { class: 'flow' }, x.name || x.label, ' ', h('b', {}, x.text));
  const consumer = (x) => h('li', {}, btn({ class: 'cost-row', 'data-act': 'costdetail', 'data-handle': x.handle, 'aria-label': `${x.name} ${x.text}` }, h('span', {}, x.name), h('b', {}, x.text)),
    h('span', { class: 'cost-bar', 'aria-hidden': 'true' }, h('span', { class: 'cost-fill', 'data-pct': x.pct })));
  const hero = vm.hero;
  const problem = !vm.rows.length && !vm.top.length;
  const more = vm.top.length > 3 || Boolean(vm.rest) || Boolean(hero && vm.rows.length);
  const shown = vm.all ? vm.top : vm.top.slice(0, 3);
  return h('section', { class: 'card', 'aria-labelledby': 'costs-title' },
    h('h2', { id: 'costs-title' }, tx('app.cost.title')),
    h('div', { class: 'seg', role: 'group', 'aria-label': tx('app.cost.range') },
      vm.ranges.map((r) => btn({ class: 'seg-btn', 'data-act': 'costrange', 'data-key': r.key, 'aria-pressed': r.pressed ? 'true' : 'false' }, r.label))),
    vm.note && problem ? h('p', { class: 'note', role: 'status' }, vm.note) : null,
    hero ? [h('p', { class: 'note' }, hero.label), h('p', { class: 'cost-hero' }, hero.text), hero.avg ? h('p', { class: 'note' }, hero.avg) : null,
      hero.lines.length ? h('ul', { class: 'cost-lines' }, hero.lines.map((x) => h('li', {}, h('span', {}, x.label), h('b', {}, x.text)))) : null,
      hero.saved ? h('p', { class: 'cost-saved' }, hero.saved) : null]
      : vm.rows.length ? h('ul', { class: 'flows' }, vm.rows.map(line)) : null,
    shown.length ? [h('h3', {}, tx('app.cost.biggest')), h('ul', { class: 'cost-top' }, shown.map(consumer))] : null,
    more ? btn({ class: 'chip', 'data-act': 'costall', 'aria-expanded': vm.all ? 'true' : 'false' }, tx(vm.all ? 'app.cost.less' : 'app.cost.all')) : null,
    vm.all && vm.rest ? h('ul', { class: 'flows' }, line(vm.rest)) : null,
    vm.all && hero && vm.rows.length ? h('ul', { class: 'flows' }, vm.rows.map(line)) : null,
    vm.note && !problem ? h('p', { class: 'hint', role: 'status' }, vm.note) : null,
    vm.asOf ? h('p', { class: 'hint' }, vm.asOf) : null);
}

// vm = costDetailVM(...) plus chrome. Month/year buttons are aria-pressed; the bars have a hidden table.
export function costScreen(vm) {
  return shell('energy', vm, [h('h1', {}, vm.title || tx('app.cost.title')),
    h('a', { class: 'back-link', href: '#/energy' }, tx('app.energy.report.back')),
    h('div', { class: 'seg', role: 'group', 'aria-label': tx('app.cost.range') },
      vm.ranges.map((r) => btn({ class: 'seg-btn', 'data-act': 'costdetailrange', 'data-key': r.key, 'aria-pressed': r.pressed ? 'true' : 'false' }, r.label))),
    vm.note ? h('p', { class: 'note', role: 'status' }, vm.note) : null,
    vm.bars.length ? h('section', { class: 'card', 'aria-labelledby': 'costd-title' },
      h('h2', { id: 'costd-title' }, tx(vm.range === 'year' ? 'app.cost.perMonth' : 'app.cost.perDay')),
      vm.scale ? h('span', { class: 'bar-scale', 'aria-hidden': 'true' }, tx('app.cost.scaleMax', { v: vm.scale })) : null,
      h('div', { class: 'bars', 'aria-hidden': 'true' }, vm.bars.map((b) => h('span', { class: `bar ${b.kind}`, 'data-pct': b.pct }))),
      h('div', { class: 'bar-axis', 'aria-hidden': 'true' }, vm.axis.map((l) => h('span', {}, l))),
      h('table', { class: 'sr-only' }, h('caption', {}, tx(vm.range === 'year' ? 'app.cost.perMonth' : 'app.cost.perDay')),
        h('tbody', {}, vm.bars.map((b) => h('tr', {}, h('th', { scope: 'row' }, b.label), h('td', {}, b.detail))))),
      vm.sum ? h('p', { class: 'solar-sum' }, vm.sum) : null,
      vm.real ? h('p', { class: 'hint' }, vm.real) : null,
      vm.compare ? h('p', { class: 'hint' }, vm.compare) : null,
      vm.zones ? h('p', { class: 'hint' }, vm.zones) : null) : null,
    vm.source ? h('p', { class: 'hint' }, vm.source) : null]);
}

// vm = energyVM(...) plus sections (groupVM(...).sections, may be empty) and chrome. State is always in words; the bars have a hidden table.
export function energyScreen(vm) {
  const bars = vm.bars;
  const canReport = Boolean(vm.chrome && vm.chrome.user && vm.chrome.user.role !== 'guest');
  return shell('energy', vm, [h('h1', {}, tx('app.nav.energy')),
    vm.empty ? h('p', { class: 'empty' }, tx('app.energy.none')) : null,
    vm.note ? h('p', { class: 'note', role: 'status' }, vm.note) : null,
    dashLink(vm),
    vm.hero || vm.flows.length ? h('section', { class: 'solar', 'aria-label': tx('app.rightNow') },
      vm.hero ? [h('span', { class: 'solar-label' }, vm.hero.label), h('span', { class: 'solar-value' }, vm.hero.text)] : null,
      vm.flows.length ? h('ul', { class: 'flows' }, vm.flows.map((f) => h('li', { class: 'flow' }, f.label, ' ', h('b', {}, f.text)))) : null) : null,
    bars.length ? h('section', { class: 'card', 'aria-labelledby': 'bars-title' },
      h('h2', { id: 'bars-title' }, tx('app.energy.solarToday')),
      vm.solar ? h('p', { class: 'solar-sum' }, vm.solar.text, vm.solar.forecast ? [' - ', vm.solar.forecast] : null) : null,
      vm.scale ? h('span', { class: 'bar-scale', 'aria-hidden': 'true' }, tx('app.energy.scaleMax', { kwh: vm.scale })) : null,
      h('div', { class: 'bars', 'aria-hidden': 'true' }, bars.map((b) => h('span', { class: `bar ${b.kind}`, 'data-pct': b.pct }))),
      h('div', { class: 'bar-axis', 'aria-hidden': 'true' }, vm.axis.map((l) => h('span', {}, l))),
      h('table', { class: 'sr-only' }, h('caption', {}, tx('app.energy.perHour')),
        h('tbody', {}, bars.map((b) => h('tr', {}, h('th', { scope: 'row' }, b.label), h('td', {}, b.detail)))))) : null,
    vm.home && vm.home.show && canReport ? homeCard(vm.home) : null,
    vm.costs && vm.costs.show ? costsCard(vm.costs) : null,
    vm.totals.length ? h('ul', { class: 'totals', 'aria-label': tx('app.energy.totals') }, vm.totals.map((t) => {
      const kids = [h('span', { class: 'total-label' }, t.label), h('b', {}, t.text)];
      // not for guests: the report is a user feature (the server refuses guests too)
      return canReport ? h('li', { class: 'total-li' }, btn({ class: 'total', 'data-act': 'energyreport', 'data-key': t.key }, ...kids)) : h('li', { class: 'total' }, ...kids);
    })) : null,
    vm.soc ? h('div', { class: 'card soc-row' }, h('span', { id: 'soc-title' }, tx('app.energy.battery')),
      h('span', { class: 'soc-wrap' },
        h('span', { class: 'soc', role: 'progressbar', 'aria-labelledby': 'soc-title', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': vm.soc.pct, 'aria-valuetext': vm.soc.text }, h('span', { class: 'soc-fill', 'data-pct': vm.soc.pct })),
        h('b', {}, vm.soc.text))) : null,
    sections(vm.sections || [])]);
}

// vm = energyReportVM(...) plus chrome. Two aria-pressed groups (metric, range); the bars have a hidden table.
export function reportScreen(vm) {
  const group = (label, act, items, attr) => h('div', { class: 'seg', role: 'group', 'aria-label': label },
    items.map((i) => btn({ class: 'seg-btn', 'data-act': act, [attr]: i.key || i.days, 'aria-pressed': i.pressed ? 'true' : 'false' }, i.label)));
  return shell('energy', vm, [h('h1', {}, tx('app.energy.report.title')),
    h('a', { class: 'back-link', href: '#/energy' }, tx('app.energy.report.back')),
    group(tx('app.energy.report.metric'), 'reportmetric', vm.metrics, 'data-key'),
    group(tx('app.energy.report.range'), 'reportdays', vm.ranges, 'data-days'),
    vm.note ? h('p', { class: 'note', role: 'status' }, vm.note) : null,
    vm.bars.length ? h('section', { class: 'card', 'aria-labelledby': 'report-title' },
      h('h2', { id: 'report-title' }, tx('app.energy.report.perDay')),
      vm.scale ? h('span', { class: 'bar-scale', 'aria-hidden': 'true' }, tx('app.energy.scaleMax', { kwh: vm.scale })) : null,
      h('div', { class: 'bars', 'aria-hidden': 'true' }, vm.bars.map((b) => h('span', { class: `bar ${b.kind}`, 'data-pct': b.pct }))),
      h('div', { class: 'bar-axis', 'aria-hidden': 'true' }, vm.axis.map((l) => h('span', {}, l))),
      h('table', { class: 'sr-only' }, h('caption', {}, tx('app.energy.report.perDay')),
        h('tbody', {}, vm.bars.map((b) => h('tr', {}, h('th', { scope: 'row' }, b.label), h('td', {}, b.detail))))),
      vm.sum ? h('p', { class: 'solar-sum' }, vm.sum) : null) : null]);
}

// vm = climateVM(...) plus chrome. Status is always in words; the mode control is a group of aria-pressed buttons.
export function climateScreen(vm) {
  const row = (r, k) => h('div', { class: `room-row${r.heating ? ' heating' : ''}`, 'data-zone': r.id },
    h('span', { class: 'room-info' }, h('span', { class: 'room-name' }, r.name), h('span', { class: 'room-status' }, [r.nowText, r.statusText].filter(Boolean).join(', ')), r.plannedText ? h('span', { class: 'room-status' }, r.plannedText) : null),
    h('span', { class: 'room-ctl' },
      btn({ class: 'step', 'data-act': 'climatestep', 'data-id': r.id, 'data-dir': -1, 'aria-label': tx('app.climate.lowerTarget', { name: r.name }), 'aria-disabled': r.canLower ? undefined : 'true' }, '−'),
      h('span', { class: 'room-target' }, r.targetText),
      btn({ class: 'step', 'data-act': 'climatestep', 'data-id': r.id, 'data-dir': 1, 'aria-label': tx('app.climate.raiseTarget', { name: r.name }), 'aria-disabled': r.canRaise ? undefined : 'true' }, '+')),
    r.canResume ? btn({ class: 'chip', 'data-act': 'climateresume', 'data-id': r.id, 'aria-label': tx('app.climate.resumeFor', { name: r.name }) }, tx('app.climate.resume')) : null);
  const explain = (r, k) => h('section', { class: 'explain', role: 'group', 'aria-labelledby': `explain-${k}` }, h('h2', { id: `explain-${k}` }, r.explain.title), h('p', {}, r.explain.text));
  return shell('climate', vm, [h('h1', {}, tx('app.nav.climate')),
    dashLink(vm, '?tab=climate'),
    vm.summary ? h('p', { class: 'note' }, vm.summary) : null,
    vm.dryRunNote ? h('p', { class: 'note' }, vm.dryRunNote) : null,
    h('div', { class: 'seg', role: 'group', 'aria-label': tx('app.climate.mode') },
      vm.modeButtons.map((m) => btn({ class: 'seg-btn', 'data-act': 'climatemode', 'data-mode': m.mode, 'aria-pressed': m.pressed ? 'true' : 'false', 'aria-disabled': m.enabled ? undefined : 'true' }, m.label))),
    vm.empty ? h('p', { class: 'empty' }, tx('app.climate.none')) : h('div', { class: 'rooms' }, vm.rows.map(row)),
    vm.rows.map((r, k) => (r.explain ? explain(r, k) : null))]);
}

export function installBlock(hint) {
  if (!hint) return null;
  return h('div', { class: 'install' },
    hint.kind === 'install' ? btn({ class: 'chip', 'data-act': 'install' }, hint.text) : h('p', {}, hint.text),
    hint.detail ? h('p', { class: 'note' }, hint.detail) : null);
}

const field = (id, label, attrs) => [h('label', { for: id }, label), h('input', { id, ...attrs })];
// vm = accountVM(...). Rendered into the sheet container, labelled by its title.
const pkHowto = (first, open) => h('details', { open }, h('summary', {}, tx('app.passkey.howto')), h('ol', {}, [first, 'app.passkey.step.2', 'app.passkey.step.3', 'app.passkey.step.4'].map((k) => h('li', {}, tx(k)))));
function pushSection(p) {
  return h('section', { 'aria-labelledby': 'push-title' }, h('h3', { id: 'push-title' }, tx('app.push.title')),
    p.hint ? h('p', { class: 'note' }, p.hint) : null,
    btn({ class: 'chip', 'data-act': 'pushtoggle', 'aria-pressed': String(p.here), ...(p.canToggle ? {} : { 'aria-disabled': 'true' }) }, tx('app.push.here', { state: tx(p.here ? 'app.on' : 'app.off') })),
    btn({ class: 'chip', 'data-act': 'pushtest', ...(p.canTest ? {} : { 'aria-disabled': 'true' }) }, tx('app.push.test')),
    p.events.length ? h('fieldset', {}, h('legend', {}, tx('app.push.about')),
      p.events.map((e) => btn({ class: 'chip', 'data-act': 'pushevent', 'data-key': e.key, 'aria-pressed': String(e.on) }, e.label))) : null,
    p.devices.length ? h('ul', { class: 'cands' }, p.devices.map((d) => h('li', {}, d.text))) : h('p', { class: 'note' }, tx('app.push.noDevice')));
}
export function accountDialog(vm) {
  return h('dialog', { id: 'account-dialog', 'aria-labelledby': 'account-title' },
    h('h2', { id: 'account-title' }, tx('app.acct.title', { name: vm.user.name })),
    h('div', { class: 'lang-row' }, h('label', { for: 'lang-select' }, tx('app.lang.label')),
      h('select', { id: 'lang-select', 'data-act': 'lang' }, vm.lang.options.map(([v, label]) => h('option', { value: v, selected: v === vm.lang.value }, label)))),
    vm.start ? h('div', { class: 'lang-row' }, h('label', { for: 'start-select' }, tx('app.start.label')),
      h('select', { id: 'start-select', 'data-act': 'start' }, vm.start.options.map(([v, l]) => h('option', { value: v, selected: v === vm.start.value }, l)))) : null,
    vm.error ? h('p', { class: 'error', role: 'alert' }, vm.error) : null,
    vm.message ? h('p', { class: 'note', role: 'status' }, vm.message) : null,
    vm.external ? h('p', { class: 'note' }, tx(vm.extTokens ? 'app.acct.homeOnlySc' : 'app.acct.homeOnly')) : null,
    vm.external ? null : h('form', { class: 'sheet-form', 'data-form': 'pin' }, h('h3', {}, tx('app.acct.changePin')),
      field('old-pin', tx('app.acct.oldPin'), { type: 'password', inputmode: 'numeric', autocomplete: 'current-password', maxlength: 8 }),
      field('new-pin', tx('app.acct.newPin'), { type: 'password', inputmode: 'numeric', autocomplete: 'new-password', maxlength: 8 }),
      h('p', { class: 'note' }, tx('app.acct.otherDevices')),
      h('button', { type: 'submit', class: 'chip primary' }, tx('app.acct.changePin'))),
    vm.external && !vm.extTokens ? null : h('section', { 'aria-labelledby': 'tok-title' }, h('h3', { id: 'tok-title' }, tx('app.acct.tokens')),
      vm.external ? h('p', { class: 'note' }, tx('app.acct.extTokenNote')) : null,
      vm.newToken ? h('div', { class: 'newtok' }, h('p', {}, tx('app.acct.copyNow')),
        h('input', { id: 'new-token', type: 'text', readonly: true, value: vm.newToken, 'aria-label': tx('app.acct.newToken') }),
        btn({ class: 'chip', 'data-act': 'copytoken' }, tx('app.copy'))) : null,
      vm.tokens.length ? h('ul', { class: 'cands' }, vm.tokens.map((t) => h('li', { class: 'tok' }, h('span', {}, `${t.label} (${t.scopeText})${t.via ? ` · ${t.via}` : ''}`),
        btn({ class: 'chip', 'data-act': 'revoketoken', 'data-id': t.id, 'aria-label': tx('app.acct.revokeToken', { label: t.label }) }, tx('app.revoke'))))) : h('p', { class: 'note' }, tx('app.acct.noTokens')),
      vm.canCreate ? h('form', { class: 'sheet-form', 'data-form': 'token' },
        ...field('tok-label', tx('app.acct.label'), { type: 'text', maxlength: 40 }),
        h('label', { for: 'tok-scope' }, tx('app.acct.access')),
        h('select', { id: 'tok-scope' }, vm.external ? null : [h('option', { value: 'read' }, tx('app.token.readOnly')), h('option', { value: 'control' }, tx('app.token.control'))], h('option', { value: 'trigger' }, tx('app.token.shortcuts'))),
        ...(vm.external && !vm.faceSession ? field('tok-pin', tx('app.acct.tokenPin'), { type: 'password', inputmode: 'numeric', autocomplete: 'current-password', maxlength: 8 }) : []),
        h('button', { type: 'submit', class: 'chip primary' }, tx('app.acct.create'))) : h('p', { class: 'note' }, tx('app.acct.limit'))),
    vm.passkeys ? h('section', { 'aria-labelledby': 'pk-title' }, h('h3', { id: 'pk-title' }, tx('app.passkey.title')), h('p', { class: 'note' }, tx('app.passkey.intro')), h('p', { class: 'note' }, tx('app.passkey.away')), pkHowto('app.passkey.step.1', !vm.passkeys.items.length),
      vm.passkeys.items.length ? h('ul', { class: 'cands' }, vm.passkeys.items.map((p) => h('li', { class: 'tok' }, h('span', {}, p.label),
        btn({ class: 'chip', 'data-act': 'pkremove', 'data-id': p.id, 'aria-label': tx('app.passkey.removeLabel', { label: p.label }) }, tx('app.passkey.remove'))))) : h('p', { class: 'note' }, tx('app.passkey.none')),
      vm.passkeys.supported ? h('form', { class: 'sheet-form', 'data-form': 'passkey' },
        ...field('pk-label', tx('app.passkey.label'), { type: 'text', autocomplete: 'off', maxlength: 40 }),
        ...field('pk-pin', tx('app.passkey.pin'), { type: 'password', inputmode: 'numeric', autocomplete: 'current-password', maxlength: 8 }),
        h('button', { type: 'submit', class: 'chip primary' }, tx('app.passkey.add'))) : h('p', { class: 'note' }, tx('app.passkey.unsupported'))) : null,
    vm.enrol ? h('section', { 'aria-labelledby': 'enr-title' }, h('h3', { id: 'enr-title' }, tx('app.passkey.title')),
      vm.enrol.off ? h('p', { class: 'note' }, tx('app.enrol.tunnelOff')) : [
        h('p', { class: 'note' }, tx('app.enrol.intro')), pkHowto('app.enrol.step.1', !vm.enrol.items.length),
        vm.enrol.items.length ? h('ul', { class: 'cands' }, vm.enrol.items.map((p) => h('li', { class: 'tok' }, h('span', {}, p.label)))) : null,
        vm.enrol.available && vm.enrol.supported ? h('form', { class: 'sheet-form', 'data-form': 'enrol' },
          ...field('enr-label', tx('app.passkey.label'), { type: 'text', autocomplete: 'off', maxlength: 40 }),
          ...field('enr-code', tx('app.enrol.code'), { type: 'text', autocomplete: 'one-time-code', autocapitalize: 'characters', spellcheck: 'false', maxlength: 9 }),
          h('p', { class: 'note' }, tx('app.enrol.codeHint')),
          ...field('enr-pin', tx('app.passkey.pin'), { type: 'password', inputmode: 'numeric', autocomplete: 'off', maxlength: 8 }),
          h('p', { class: 'note' }, tx('app.enrol.pinHint')),
          h('button', { type: 'submit', class: 'chip primary' }, tx('app.passkey.add'))) : h('p', { class: 'note' }, tx('app.passkey.unsupported'))]) : null,
    vm.shortcuts ? h('section', { 'aria-labelledby': 'sc-title' }, h('h3', { id: 'sc-title' }, tx('app.sc.title')),
      vm.shortcuts.empty ? h('p', { class: 'note' }, tx('app.sc.empty'))
        : h('ul', { class: 'cands' }, vm.shortcuts.urls.map((u) => h('li', {}, h('span', {}, u.label), h('code', { class: 'url' }, u.url)))),
      vm.shortcuts.httpNote ? h('p', { class: 'note' }, vm.shortcuts.httpNote) : null,
      h('details', {}, h('summary', {}, tx('app.sc.howto')), h('ol', {}, vm.shortcuts.recipe.map((s) => h('li', {}, s))))) : null,
    vm.push ? pushSection(vm.push) : null,
    installBlock(vm.install),
    h('div', { class: 'sheet-foot' }, btn({ class: 'chip', 'data-act': 'logout' }, tx('app.hdr.signOut')), btn({ class: 'chip', 'data-act': 'closeaccount' }, tx('app.close'))));
}

// Confirm alert for a locked lock or a scene that touches a lock. vm = {id, label, scene}. The confirm button carries only the tile id.
export const lockDialog = (vm, openOnly = vm.unlock === false) => h('dialog', { id: 'lock-dialog', class: 'alert', 'aria-labelledby': 'lock-title' },
  h('span', { class: 'big-ic' }, icon('lock', 26)),
  h('h2', { id: 'lock-title' }, tx(vm.scene ? 'app.scene.ask' : openOnly ? 'app.lock.askOpen' : 'app.lock.ask', { label: vm.label })),
  h('p', {}, tx(vm.scene ? (vm.passkey ? (vm.plain ? 'app.scene.askTextPkPlain' : 'app.scene.askTextPk') : (vm.plain ? 'app.scene.askTextPlain' : 'app.scene.askText')) : openOnly ? (vm.passkey ? 'app.lock.askOpenTextPk' : 'app.lock.askOpenText') : (vm.passkey ? 'app.lock.askTextPk' : 'app.lock.askText'))),
  vm.latch && !openOnly ? h('p', { class: 'hint' }, tx('app.lock.openNote')) : null,
  h('div', { class: 'ab' },
    btn({ class: 'chip', 'data-act': 'lockcancel' }, tx('app.lock.cancel')),
    // with Face ID the button stays disabled until the challenge has arrived (the prompt must start inside the click)
    openOnly ? null : btn({ class: 'chip primary', 'data-act': 'lockconfirm', 'data-id': vm.id, ...(vm.passkey ? { 'aria-disabled': 'true' } : {}) }, tx(vm.scene ? 'app.scene.run' : 'app.lock.unlock')),
    vm.latch ? btn({ class: 'chip primary', 'data-act': 'latchconfirm', 'data-id': vm.id, ...(vm.passkey ? { 'aria-disabled': 'true' } : {}) }, tx('app.lock.open')) : null));

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
// vm: {users, hasGuest, selected: user|null, error}
export function loginScreen(vm) {
  if (vm.external) return extLoginScreen(vm);
  const people = vm.users.filter((u) => u.role !== 'guest');
  const body = vm.selected
    ? h('form', { class: 'pin', 'data-form': 'login', 'data-id': vm.selected.id },
      h('h2', {}, tx('app.login.hello', { name: vm.selected.name })),
      h('label', { for: 'pin' }, 'PIN'),
      h('input', { id: 'pin', name: 'pin', type: 'password', inputmode: 'numeric', pattern: '[0-9]*', autocomplete: 'current-password', maxlength: 12 }),
      h('div', { class: 'keys' }, KEYS.map((k) => btn({ class: 'key', 'data-act': 'key', 'data-k': k }, k)),
        btn({ class: 'key', 'data-act': 'back', 'aria-label': tx('app.login.delete') }, '⌫'), btn({ class: 'key', 'data-act': 'key', 'data-k': '0' }, '0'), h('button', { type: 'submit', class: 'key go' }, tx('app.login.signIn'))),
      btn({ class: 'chip', 'data-act': 'unpick' }, tx('app.login.else')))
    : h('div', { class: 'people' }, h('h2', {}, tx('app.login.who')),
      people.map((u) => btn({ class: 'chip wide', 'data-act': 'pick', 'data-id': u.id }, u.name)),
      vm.hasGuest ? btn({ class: 'chip wide', 'data-act': 'guest' }, tx('app.login.guest')) : null);
  return h('main', { class: 'login' }, h('h1', { class: 'brand' }, logo(44), BRAND), body, vm.error ? h('p', { class: 'error' }, vm.error) : null, installBlock(vm.install));
}

const faceBlock = (vm) => [
  btn({ class: 'chip primary', 'data-act': 'extpasskey', 'aria-disabled': 'true' }, tx('app.login.ext.faceId')),
  h('p', { class: 'note' }, tx(vm.faceId === false ? 'app.login.ext.faceIdUnsupported' : 'app.login.ext.faceIdHint'))];

// External port: no name list. Face ID first; the password form (old way) sits in a fold. A remembered device greets its stored name and asks for the PIN.
function extLoginScreen(vm) {
  const body = vm.device
    ? h('form', { class: 'pin', 'data-form': 'extpin' },
      h('h2', {}, tx('app.login.hello', { name: vm.deviceName })),
      h('label', { for: 'pin' }, 'PIN'),
      h('input', { id: 'pin', name: 'pin', type: 'password', inputmode: 'numeric', pattern: '[0-9]*', autocomplete: 'current-password', maxlength: 12 }),
      h('div', { class: 'keys' }, KEYS.map((k) => btn({ class: 'key', 'data-act': 'key', 'data-k': k }, k)),
        btn({ class: 'key', 'data-act': 'back', 'aria-label': tx('app.login.delete') }, '⌫'), btn({ class: 'key', 'data-act': 'key', 'data-k': '0' }, '0'), h('button', { type: 'submit', class: 'key go' }, tx('app.login.signIn'))),
      btn({ class: 'chip', 'data-act': 'forget' }, tx('app.login.ext.else')),
      ...faceBlock(vm))
    : h('div', { class: 'pin' }, h('h2', {}, tx('app.login.ext.title')), ...faceBlock(vm),
      h('details', {}, h('summary', {}, tx('app.login.ext.passwordFold')),
        h('form', { class: 'sheet-form', 'data-form': 'extpw' },
          h('label', { for: 'ext-name' }, tx('app.login.ext.name')),
          h('input', { id: 'ext-name', name: 'username', type: 'text', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', maxlength: 100 }),
          h('label', { for: 'ext-pw' }, tx('app.login.ext.password')),
          h('input', { id: 'ext-pw', name: 'password', type: 'password', autocomplete: 'current-password', maxlength: 256 }),
          h('p', { class: 'note' }, tx('app.login.ext.hint')),
          h('button', { type: 'submit', class: 'chip primary' }, tx('app.login.signIn')))));
  return h('main', { class: 'login' }, h('h1', { class: 'brand' }, logo(44), BRAND), body, vm.error ? h('p', { class: 'error', role: 'alert' }, vm.error) : null, installBlock(vm.install));
}

export const offlineScreen = () => h('main', { class: 'login' }, h('h1', { class: 'brand' }, logo(44), BRAND), h('p', {}, tx('app.hubDown')));

// ---- chat sheet: a log (aria-live), suggestion chips and one form. Text always arrives as text nodes.
export function chatLogItems(vm) {
  const out = vm.items.map((it) => {
    if (it.type === 'me' || it.type === 'bot') return h('li', { class: `msg ${it.type}` }, h('span', { class: 'sr-only' }, tx(it.type === 'me' ? 'app.chat.you' : 'app.chat.assistant')), it.text);
    if (it.type === 'note') return h('li', { class: 'msg note-msg' }, it.text);
    if (it.type === 'choices') return h('li', { class: 'chat-choices' }, it.labels.map((l) => btn({ class: 'chip', 'data-act': 'chatsuggest', 'data-text': l }, l)));
    if (it.state === 'done') return h('li', {}, h('section', { class: 'chat-card', 'aria-label': tx('app.chat.result') }, h('h3', {}, tx('app.chat.result')), h('ul', { class: 'chat-results' }, it.results.map((r) => h('li', { class: r.ok ? 'ok' : 'bad' }, r.text)))));
    const label = ['cancelled', 'superseded', 'expired'].includes(it.state) ? tx(`app.chat.${it.state}`) : '';
    return h('li', {}, h('section', { class: `chat-card ${it.state}`, 'aria-label': tx('app.chat.confirmation') },
      h('h3', {}, tx('app.chat.iWill')), h('ul', {}, it.lines.map((l) => h('li', {}, l))),
      label ? h('p', { class: 'note' }, label) : h('p', { class: 'note' }, it.state === 'confirming' ? tx('app.chat.working') : tx('app.chat.validUntil', { time: it.until })),
      ['pending', 'confirming', 'expired'].includes(it.state) ? h('div', { class: 'chat-actions' },
        btn({ class: 'chip primary', 'data-act': 'chatconfirm', 'data-id': it.id, 'aria-disabled': it.canConfirm ? undefined : 'true' }, tx('app.chat.confirm')),
        btn({ class: 'chip', 'data-act': 'chatcancel', 'data-id': it.id, 'aria-disabled': it.canConfirm ? undefined : 'true' }, tx('app.chat.cancel'))) : null));
  });
  if (vm.pending) out.push(h('li', { class: 'msg bot', 'aria-busy': 'true' }, tx('app.chat.thinking')));
  return out;
}
export function chatDialog(vm) {
  return h('dialog', { id: 'chat-dialog', class: 'chat', 'aria-labelledby': 'chat-title' },
    h('div', { class: 'chat-head' }, h('h2', { id: 'chat-title' }, tx('app.hdr.assistant')),
      btn({ class: 'chip', 'data-act': 'chatclear' }, tx('app.chat.newChat')), btn({ class: 'chip', 'data-act': 'closechat' }, tx('app.close'))),
    h('ol', { id: 'chat-log', class: 'chat-log', role: 'log', 'aria-live': 'polite' }, chatLogItems(vm)),
    h('form', { id: 'chat-form', class: 'chat-form', 'data-form': 'chat' },
      h('div', { id: 'chat-suggest', class: 'chat-choices' }, vm.suggestions.map((t) => btn({ class: 'chip', 'data-act': 'chatsuggest', 'data-text': t }, t))),
      h('label', { for: 'chat-text', class: 'sr-only' }, tx('app.chat.message')),
      h('div', { class: 'chat-row' },
        h('input', { id: 'chat-text', type: 'text', maxlength: vm.max, enterkeyhint: 'send', autocomplete: 'off', value: vm.text }),
        h('button', { id: 'chat-send', type: 'submit', class: 'chip primary', disabled: !vm.canSend }, tx('app.send')))));
}

// ---- help sheet. vm = helpVM(...). The list is its own function so typing in the search box only redraws the list.
export const helpList = (vm) => (vm.empty ? h('p', { class: 'empty' }, tx('app.help.none'))
  : h('ul', { class: 'help-list' }, vm.entries.map((e) => h('li', {}, h('details', { 'data-help': e.id, open: e.open },
    h('summary', {}, h('span', { class: 'help-title' }, e.title), h('span', { class: 'note' }, e.short)),
    e.long.map((line) => h('p', {}, line)))))));
export function helpDialog(vm) {
  return h('dialog', { id: 'help-dialog', 'aria-labelledby': 'help-title' }, h('h2', { id: 'help-title' }, tx('app.help')),
    h('label', { for: 'help-q' }, tx('app.help.search')),
    h('input', { id: 'help-q', type: 'search', value: vm.query, autocomplete: 'off', 'data-act': 'helpq' }),
    h('div', { id: 'help-body' }, helpList(vm)),
    btn({ class: 'chip', 'data-act': 'closehelp' }, tx('app.close')));
}
