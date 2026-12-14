// Pure model for the admin "App-Seiten" editor: no DOM, no imports, no fetch. Runs in the browser and in node tests.
// maps = { entities: Map(id -> {name, capability, room}), rules: Map(id -> {name, unlocks, manual}),
//          automations?: Map(id -> {name}) (falls back to rules), variables: Map(id -> {name}) }, as the editor builds them.
// t(key, params) is the page translator. Server stays the authority (validatePanel strict); this only mirrors it for the UI.

const RANK = { guest: 0, user: 1, admin: 2 };
const REQUIRED = { everyone: 0, household: 1, admins: 2 };

// ponytail: mirrors lib/panels/model.js kindOf; panels-editor-test locks the parity
export function kindOf(link) {
  if (link.type === 'spacer') return 'spacer';
  if (link.type === 'scene') return 'scene';
  if (link.type === 'fixed') return 'fixed';
  if (link.type === 'variable') return 'value';
  if (link.type === 'automation') return 'automation';
  return { toggle: 'toggle', level: 'level', setpoint: 'setpoint' }[link.action] || 'value';
}

// ponytail: mirrors lib/panels/model.js canSee (RANK/REQUIRED)
export const canSee = (role, visibleTo) => role in RANK && RANK[role] >= (REQUIRED[visibleTo] ?? 2);

// ponytail: mirrors lib/web/app/vm.mjs spanFor
export const spanFor = (i, n, cols = 2) => (n % cols !== 0 && i === n - 1 ? cols - (n % cols) + 1 : 1);

// ponytail: mirrors lib/web/app/vm.mjs spansFor
export function spansFor(tiles, cols = 2) {
  const out = [];
  let pos = 0;
  let last = -1;
  const close = () => { if (pos && last >= 0 && !tiles[last].size && tiles[last].kind !== 'spacer') out[last] += cols - pos; pos = 0; last = -1; };
  tiles.forEach((x, i) => {
    if (x.size === 'full') { close(); out.push(cols); return; }
    out.push(1); last = i;
    if (++pos === cols) { pos = 0; last = -1; }
  });
  close();
  return out;
}

// ponytail: mirrors lib/panels/starter.js KIND (capability -> [place, icon, action])
const KIND = {
  switch: ['tiles', 'light', 'toggle'], dimmer: ['tiles', 'light', 'toggle'], colour: ['tiles', 'light', 'toggle'],
  shutter: ['tiles', 'blind', 'level'], setpoint: ['tiles', 'heat', 'setpoint'],
  temperature: ['values', 'value', 'none'], humidity: ['values', 'value', 'none'], appliance: ['values', 'value', 'none'],
};

// choice: {type:'entity', capability, name} | {type:'scene'|'automation'|'variable', name}; actions = capability -> allowed actions.
// A lock defaults to a show-only TILE (action none, place tiles, owner decision 2026-11-28): unlocking is never the default, but the lock is visible as a tile it can be switched on later.
export function defaultsFor(choice, actions = {}) {
  const base = { label: choice.name, visibleTo: 'household' };
  if (choice.type === 'scene') return { ...base, place: 'tiles', icon: 'scene', action: 'none' };
  if (choice.type === 'automation') return { ...base, place: 'tiles', icon: 'scene', action: 'none' };
  if (choice.type === 'variable') return { ...base, place: 'values', icon: 'value', action: 'none' };
  const cap = choice.capability;
  const k = KIND[cap];
  if (k) return { ...base, place: k[0], icon: k[1], action: k[2] };
  const action = cap === 'lock' ? 'none' : (actions[cap] && actions[cap][0]) || 'none';
  const icon = cap === 'lock' ? 'lock' : cap === 'power' || cap === 'energy' ? 'power' : cap === 'thermostatSetpoint' ? 'heat' : 'value';
  return { ...base, place: cap === 'lock' || action !== 'none' ? 'tiles' : 'values', icon, action };
}

// ponytail: mirrors syncWho() in lib/web/panelsPage.js; server rules lockVisibility/sceneUnlockVisibility/automationVisibility
export const guestBlocked = (link, ent, rule) => link.type === 'automation'
  || (link.type === 'scene' && Boolean(rule && rule.unlocks))
  || ((link.type === 'entity' || link.type === 'fixed') && Boolean(ent && ent.capability === 'lock'));

const look = (m, k) => (m && m.get ? m.get(k) : undefined);

// ponytail: ports describe() of lib/web/panelsPage.js, plus the capability word so equal channel names stay apart
export function describe(tile, maps, t) {
  const l = tile.link;
  if (l.type === 'spacer') return t('panels.d.spacer', { size: t('panels.size.' + (tile.size || 'half')) });
  const nm = (m, k) => (look(m, k) ? look(m, k).name : '?');
  if (l.type === 'scene') return t('panels.d.scene', { name: nm(maps.rules, l.ruleId) });
  if (l.type === 'automation') return t('panels.d.automation', { name: nm(maps.automations || maps.rules, l.ruleId) });
  if (l.type === 'variable') return t('panels.d.variable', { name: nm(maps.variables, l.varId) });
  const e = look(maps.entities, l.entityId);
  const name = nm(maps.entities, l.entityId);
  const cap = e && e.capability ? ' (' + t('cap.' + e.capability) + ')' : '';
  if (l.type === 'fixed') return t(l.tilt === undefined ? 'panels.d.fixed' : 'panels.d.fixedTilt', { value: l.value, tilt: Math.round(l.tilt * 100), name }) + cap;
  return '"' + name + '"' + cap + ': ' + t('panels.act.' + l.action);
}

// Mirror of SHUTTER_DEFAULTS / posOf in lib/panels/model.js (like SHOW_ATTRS below): what the app shows for a shutter button.
export const SHUTTER_DEFAULTS = {
  rollo: { updown: true, presets: [{ pct: 80 }] },
  raffstore: { updown: 'upOnly', presets: [{ pct: 100, tilt: 0 }, { pct: 100, tilt: 1 }, { pct: 100, tilt: 0.5 }] },
  markise: { updown: false, presets: [{ pct: 100 }, { pct: 0 }] },
};
export const posOf = (kind, q) => (kind === 'raffstore' && typeof q.tilt === 'number' ? (q.tilt <= 0.1 ? 'downOpen' : q.tilt >= 0.9 ? 'downClosed' : 'downTilt')
  : kind === 'markise' ? (q.pct >= 50 ? 'out' : 'in') : 'shade');
// -> null | {up, down, presets}. Stored without kind: as saved. With kind, or no config on a shutter: the default positions.
function shutterPreview(tile, ent) {
  const sh = tile.shutter;
  if (sh && !sh.kind) return { up: sh.updown, down: sh.updown, presets: sh.presets };
  const l = tile.link;
  if (!sh && !(ent && ent.capability === 'shutter' && l.type === 'entity' && (l.action === 'toggle' || l.action === 'level'))) return null;
  const kind = sh ? sh.kind : ent.hasTilt ? 'raffstore' : 'rollo';
  const d = SHUTTER_DEFAULTS[kind];
  const list = sh && sh.presets.length ? sh.presets : d.presets;
  const ud = sh ? sh.updown : Boolean(d.updown);
  return { up: kind !== 'markise' && ud, down: kind === 'rollo' && ud, presets: list.filter((q) => (ent && ent.hasTilt) || q.tilt === undefined).map((q) => ({ ...q, pos: posOf(kind, q) })) };
}

// Phone preview of a draft for one role. No entity, rule or variable ids in the output; i is the index in the draft list.
export function previewVM(draft, maps, role, t) {
  const item = (list, tile, i) => {
    const l = tile.link;
    const ent = look(maps.entities, l.entityId);
    const rule = look(maps.rules, l.ruleId);
    const state = l.type === 'scene' ? t('app.tile.runScene') : l.type === 'fixed' ? t('app.tile.tapToSet') : l.type === 'entity' && ent ? t('cap.' + ent.capability) : '—';
    const sh = shutterPreview(tile, ent);
    const acts = sh ? [...(sh.up ? [t('panels.pv.up')] : []), t('panels.pv.stop'), ...(sh.down ? [t('panels.pv.down')] : []), ...sh.presets.map((q) => (q.pos ? `${q.label || t('app.shutter.pos.' + q.pos, { pct: q.pct })}` : `${q.label} ${q.pct} %`))] : [];
    const extras = tile.show ? tile.show.extra.map((x) => (x.attr ? t('panels.show.' + x.attr) : x.label || (look(maps.entities, x.entityId) || {}).name || '?')) : [];
    return { list, i, acts, extras, big: Boolean(tile.show && tile.show.primary), icon: tile.icon, label: tile.label, sub: tile.sub || '', kind: kindOf(l), size: tile.size, span: 1, state, lock: Boolean(ent && ent.capability === 'lock'), who: tile.visibleTo, _hide: (role === 'guest' && guestBlocked(l, ent, rule)) || !canSee(role, tile.visibleTo) };
  };
  const pick = (list) => (draft[list] || []).map((tile, i) => item(list, tile, i)).filter((x) => !x._hide).map(({ _hide, ...x }) => x);
  const values = pick('values');
  const shown = pick('tiles');
  while (shown.length && shown[shown.length - 1].kind === 'spacer') shown.pop(); // same as the app: a trailing spacer is dropped
  const spans = spansFor(shown);
  const tiles = shown.map((x, k) => ({ ...x, span: spans[k] }));
  return { name: draft.name || '', hero: values[0] || null, pills: values.slice(1), tiles, empty: !values.length && !tiles.length };
}

// New array with the item at `from` moved to `to`; out-of-range input returns the original array.
export function moveTo(list, from, to) {
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0 || from >= list.length || to >= list.length) return list;
  const out = list.slice();
  out.splice(to, 0, out.splice(from, 1)[0]);
  return out;
}

// ---- builder helpers (pool, drop, tile edit). Limits mirror lib/panels/store.js; the server stays the authority.
export const MAX_TILES = 60;
export const MAX_EXTRA = 3;
export const MAX_PRESETS = 3;
export const LABEL_MAX = 20;
export const SHOW_ATTRS = { setpoint: ['actual', 'humidity', 'valve', 'window', 'mode'], shutter: ['tilt', 'power'], switch: ['power'], dimmer: ['power'], colour: ['power'] };
export const SHUTTER_KINDS = ['rollo', 'raffstore', 'markise'];
export const POOL_KINDS = ['shutter', 'heating', 'light', 'sensor', 'lock'];

// Device pool type chip of an entity.
export function poolKind(e) {
  const c = e && e.capability;
  if (c === 'shutter') return 'shutter';
  if (c === 'setpoint') return 'heating';
  if (c === 'switch' || c === 'dimmer' || c === 'colour') return 'light';
  if (c === 'lock') return 'lock';
  return 'sensor';
}

// f = {room, kind, q}; empty means all. Search looks at name and room.
export function filterPool(entities, f = {}) {
  const q = (f.q || '').trim().toLowerCase();
  return entities.filter((e) => (!f.room || e.room === f.room) && (!f.kind || poolKind(e) === f.kind)
    && (!q || `${e.name} ${e.room || ''}`.toLowerCase().includes(q)));
}

// New draft with `tile` inserted at `index` (clamped, missing = end) of `list`; null when the page is full or the list is unknown.
export function dropInto(draft, list, index, tile) {
  if (!['tiles', 'values'].includes(list) || draft.tiles.length + draft.values.length >= MAX_TILES) return null;
  const arr = draft[list].slice();
  arr.splice(Number.isInteger(index) ? Math.max(0, Math.min(index, arr.length)) : arr.length, 0, tile);
  return { ...draft, [list]: arr };
}

// Move one entry to the other list (end). New draft, or {error} ('kind' = cannot be shown as a value, 'max' = page full).
// To values: action none, tile-only extras dropped; scenes, automations and fixed links stay tiles (the server allows only read-only values).
// Never leaves visibleTo 'everyone' on something guests may not see (lock, unlocking scene, automation).
export function moveAcross(draft, from, i, maps = {}) {
  const to = from === 'values' ? 'tiles' : 'values';
  const src = draft[from] && draft[from][i];
  if (!src || !['tiles', 'values'].includes(from)) return { error: 'kind' };
  if (draft.tiles.length + draft.values.length > MAX_TILES) return { error: 'max' };
  const tile = { ...src, link: { ...src.link } };
  if (to === 'values') {
    if (tile.link.type === 'scene' || tile.link.type === 'automation' || tile.link.type === 'fixed' || tile.link.type === 'spacer') return { error: 'kind' };
    if (tile.link.type === 'entity') tile.link.action = 'none';
    delete tile.shutter;
    delete tile.show;
    delete tile.latch;
    delete tile.size; // values have no grid sizes
  }
  if (tile.visibleTo === 'everyone' && guestBlocked(tile.link, look(maps.entities, tile.link.entityId), look(maps.rules, tile.link.ruleId))) tile.visibleTo = 'household';
  return { draft: { ...draft, [from]: draft[from].filter((_, k) => k !== i), [to]: [...draft[to], tile] }, to, j: draft[to].length };
}

// Keyboard/button move: new index for an arrow key in a list of n, or -1 when it cannot move that way.
export function moveTarget(i, n, key) {
  const j = i + ({ ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[key] || 0);
  return j === i || j < 0 || j >= n ? -1 : j;
}

// Other pages a tile can be moved to (saved pages only: the server moves by id).
export const pageTargets = (panels, curId) => panels.filter((p) => p.id !== curId).map((p) => ({ id: p.id, name: p.name, live: Boolean(p.published) }));

// Layout-only filler tile (no link target); the server stores the link as {type:'spacer'} only.
export const spacerTile = (label) => ({ label, sub: '', icon: 'value', visibleTo: 'household', size: 'half', link: { type: 'spacer' } });

export const defaultShutter = (label) => ({ updown: true, presets: [{ label, pct: 80 }] });

// Pre-tick what a new grid tile can show anyway: the power reading of a switch/dimmer/shutter (only when the entity has one: the server rejects the rest) and the humidity of a thermostat. Never for the values list or other links.
export function withPowerExtra(tile, ent, list) {
  if (list !== 'tiles' || !ent || !tile.link || tile.link.type !== 'entity') return tile;
  const fits = (a, has) => has && (SHOW_ATTRS[ent.capability] || []).includes(a);
  const extra = [fits('power', ent.hasPower) && { attr: 'power' }, fits('humidity', ent.hasHumidity) && { attr: 'humidity' }].filter(Boolean);
  return extra.length ? { ...tile, show: { extra } } : tile;
}

// Tile for a pool entity dropped into `list`. The values list is show-only (action none), like the server demands.
export function tileForEntity(e, list, actions, presetLabel) {
  const d = defaultsFor({ type: 'entity', capability: e.capability, name: e.name }, actions);
  const action = list === 'values' ? 'none' : d.action;
  const tile = { label: d.label, sub: '', icon: d.icon, visibleTo: 'household', link: { type: 'entity', entityId: e.id, action } };
  if (list === 'tiles' && e.capability === 'shutter' && (action === 'toggle' || action === 'level')) tile.shutter = defaultShutter(presetLabel);
  return withPowerExtra(tile, e, list);
}

// Which edit sections a tile gets. Grid tiles only.
export function editSections(tile, list, entity) {
  const l = tile.link;
  const ent = entity || null;
  const grid = list === 'tiles';
  return {
    shutter: grid && l.type === 'entity' && (l.action === 'toggle' || l.action === 'level') && Boolean(ent && ent.capability === 'shutter'),
    show: grid && (l.type === 'entity' || l.type === 'fixed') && Boolean(ent),
    primary: Boolean(ent && ent.capability === 'setpoint'),
    attrs: ent ? (SHOW_ATTRS[ent.capability] || []).filter((a) => (a !== 'tilt' || ent.hasTilt) && (a !== 'power' || ent.hasPower)) : [],
  };
}

// Entities offered as "another sensor": never a lock or button, never the tile's own entity.
export const extraEntities = (entities, ownId) => entities.filter((e) => e.id !== ownId && e.capability !== 'lock' && e.capability !== 'button');

// show helpers: new object, or null when it would exceed the limit.
const cleanShow = (s) => (s.primary || s.extra.length ? s : undefined);
export function setExtraAttr(show, attr, on) {
  const cur = show || { extra: [] };
  const rest = cur.extra.filter((x) => x.attr !== attr);
  if (on && rest.length >= MAX_EXTRA) return null;
  return cleanShow({ ...cur, extra: on ? [...rest, { attr }] : rest });
}
export function addExtraEntity(show, entityId) {
  const cur = show || { extra: [] };
  return cur.extra.length >= MAX_EXTRA ? null : { ...cur, extra: [...cur.extra, { entityId }] };
}
export function dropExtra(show, idx) {
  const cur = show || { extra: [] };
  return cleanShow({ ...cur, extra: cur.extra.filter((_, k) => k !== idx) });
}
export function setPrimary(show, on) {
  const { primary, ...rest } = show || { extra: [] };
  return cleanShow(on ? { ...rest, primary: 'actual' } : rest);
}

// Tile ready to store: trimmed preset labels, empty show removed. Returns {tile, ok}; ok false when a preset has no usable label.
export function cleanTile(tile) {
  const out = { ...tile, label: (tile.label || '').trim(), sub: tile.sub || '' };
  let ok = Boolean(out.label);
  // confirm / passkey only mean something on a scene button
  for (const k of ['confirm', 'passkey']) if (out.link && out.link.type !== 'scene' || out[k] !== true) delete out[k];
  // latch only on an entity toggle tile
  if (out.latch !== true || !out.link || out.link.type !== 'entity' || out.link.action !== 'toggle') delete out.latch;
  if (out.shutter) {
    const presets = out.shutter.presets.map((q) => ({ ...q, label: (q.label || '').trim(), pct: Math.max(0, Math.min(100, Math.round(Number(q.pct) || 0))) }));
    ok = ok && presets.length <= MAX_PRESETS && presets.every((q) => q.label && q.label.length <= LABEL_MAX);
    out.shutter = { updown: Boolean(out.shutter.updown), presets, ...(SHUTTER_KINDS.includes(out.shutter.kind) ? { kind: out.shutter.kind } : {}) };
  }
  if (out.show && !out.show.primary && !out.show.extra.length) delete out.show;
  else if (out.show) ok = ok && out.show.extra.length <= MAX_EXTRA && out.show.extra.every((x) => !x.label || x.label.length <= LABEL_MAX);
  return { tile: out, ok };
}

// ---- page route (admin port only: panel ids appear in the hash, never on the user port)
// #tab=pages|people, #tab=pages&page=<id>, or a bare element id (#panels-starter). Junk falls back to the pages tab.
const ID_RE = /^[\w-]{1,64}$/;
export function parseRoute(hash) {
  const out = { tab: 'pages', page: null, anchor: null };
  const h = String(hash || '').replace(/^#/, '');
  if (/^tab=/.test(h)) {
    const q = Object.fromEntries(h.split('&').map((kv) => { const [k, ...v] = kv.split('='); return [k, v.join('=')]; }));
    if (q.tab === 'people') out.tab = 'people';
    if (out.tab === 'pages' && ID_RE.test(q.page || '')) out.page = q.page;
  } else if (/^[A-Za-z][\w:.-]{0,63}$/.test(h)) out.anchor = h;
  return out;
}
export function routeHash(r = {}) {
  if (r.tab === 'people') return '#tab=people';
  return '#tab=pages' + (ID_RE.test(r.page || '') ? '&page=' + r.page : '');
}

// ---- tile list filter (the tile list gets a filter bar on long pages)
export const TILE_KINDS = ['shutter', 'heating', 'light', 'sensor', 'lock', 'scene', 'value'];

// Kind chip of a tile: scenes/automations 'scene', variables and tiles whose entity is gone 'value', entities by poolKind.
export function tileKind(tile, entity) {
  const t = tile.link.type;
  if (t === 'scene' || t === 'automation') return 'scene';
  if (t === 'variable') return 'value';
  return entity ? poolKind(entity) : 'value';
}

// f = {room, kind, q}; returns [{tile, i}] with i the ORIGINAL index in `list` (moves and edits address that index).
// maps.entities = Map(id -> entity). Scene/variable tiles have no room and drop out when a room is chosen.
export function filterTiles(list, maps, f = {}) {
  const q = (f.q || '').trim().toLowerCase();
  const out = [];
  list.forEach((tile, i) => {
    const ent = tile.link.entityId && maps.entities ? maps.entities.get(tile.link.entityId) : undefined;
    if (f.room && !(ent && ent.room === f.room)) return;
    if (f.kind && tileKind(tile, ent) !== f.kind) return;
    if (q && !`${tile.label} ${tile.sub || ''} ${ent ? ent.name + ' ' + (ent.room || '') : ''}`.toLowerCase().includes(q)) return;
    out.push({ tile, i });
  });
  return out;
}
