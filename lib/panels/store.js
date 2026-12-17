'use strict';

const crypto = require('crypto');
const { isWallboxCharge } = require('../connectors/sigenergy/SigenergyConnector');
const { getSetting } = require('../core/db');
const { REQUIRED, unlocks, unlocksAny, ruleList, touchesWallbox, powerOf, roomValves, SHUTTER_KINDS } = require('./model');

const ACTIONS_BY_CAP = {
  switch: ['toggle', 'none'], dimmer: ['toggle', 'level', 'none'], colour: ['toggle', 'level', 'none'],
  shutter: ['toggle', 'level', 'none'], setpoint: ['setpoint', 'none'], lock: ['toggle', 'none'],
};
const ICONS = ['light', 'blind', 'heat', 'scene', 'power', 'lock', 'value', 'garage', 'gate', 'door', 'car', 'yard', 'doorbell', 'key', 'window', 'awning'];
const LINKS = ['entity', 'fixed', 'scene', 'automation', 'variable', 'spacer']; // spacer: layout only, no id, never addressable
const SIZES = ['half', 'full'];
const MAX_TILES = 60;
// tile.show / tile.shutter (all optional). Attr extras per capability of the linked entity.
const SHOW_ATTRS = { setpoint: ['actual', 'humidity', 'valve', 'window', 'mode'], shutter: ['tilt', 'power'], switch: ['power'], dimmer: ['power'], colour: ['power'] };
const MAX_EXTRA = 3;
const MAX_PRESETS = 3;
const LABEL_MAX = 20;
const ALL_ATTRS = new Set(Object.values(SHOW_ATTRS).flat());
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const fixedValueOk = (cap, v) => {
  if (cap === 'switch') return typeof v === 'boolean';
  if (cap === 'lock') return v === 'LOCKED' || v === 'UNLOCKED';
  if (cap === 'setpoint') return typeof v === 'number' && v >= 5 && v <= 30;
  return ['dimmer', 'colour', 'shutter'].includes(cap) && typeof v === 'number' && v >= 0 && v <= 1;
};
const unit = (v) => typeof v === 'number' && v >= 0 && v <= 1;

// -> {ok, errors:[{path,message}], panel}. Lenient for drafts; strict (publish) also checks the references.
// deps: {registry, ruleStore, variables, otherTileIds?: Set}
function validatePanel(p, deps, { strict = false } = {}) {
  const errors = [];
  // code: stable key for the German page text (panels.err.<code>); message stays English for the API and tests
  const err = (path, message, code, params) => errors.push({ path, message, code, ...(params ? { params } : {}) });
  if (!p || typeof p !== 'object' || Array.isArray(p)) return { ok: false, errors: [{ path: '', message: 'panel must be an object', code: 'panelObject' }], panel: null };
  const seen = new Set();
  const other = deps.otherTileIds || new Set();
  const list = (v, path) => (Array.isArray(v) ? v : (err(path, 'must be a list', 'mustList'), []));
  const text = (v) => (typeof v === 'string' ? v.trim() : '');

  const tile = (t, path, isValue) => {
    if (!t || typeof t !== 'object') { err(path, 'tile must be an object', 'tileObject'); return t; }
    const id = typeof t.id === 'string' && t.id ? t.id : crypto.randomUUID();
    if (seen.has(id) || other.has(id)) err(`${path}.id`, 'duplicate tile id', 'dupTileId');
    seen.add(id);
    const out = { id, label: text(t.label), sub: text(t.sub), icon: t.icon, visibleTo: t.visibleTo || 'everyone', link: t.link };
    if (!out.label) err(`${path}.label`, 'label is required', 'tileLabel');
    if (!ICONS.includes(out.icon)) err(`${path}.icon`, `icon must be one of ${ICONS.join(', ')}`, 'tileIcon');
    if (!(out.visibleTo in REQUIRED)) err(`${path}.visibleTo`, 'visibleTo must be everyone, household or admins', 'tileVisibleTo');
    const l = t.link;
    if (!l || typeof l !== 'object' || !LINKS.includes(l.type)) { err(`${path}.link.type`, `link type must be one of ${LINKS.join(', ')}`, 'linkType'); return out; }
    const link = { type: l.type };
    if (l.type === 'entity' || l.type === 'fixed') {
      link.entityId = l.entityId;
      if (typeof l.entityId !== 'string' || !l.entityId) err(`${path}.link.entityId`, 'entityId is required', 'entityId');
    }
    if (l.type === 'entity') {
      link.action = l.action || 'none';
      if (!['toggle', 'level', 'setpoint', 'none'].includes(link.action)) err(`${path}.link.action`, 'action must be toggle, level, setpoint or none', 'linkAction');
    }
    if (l.type === 'fixed') {
      link.value = l.value;
      if (l.tilt !== undefined) link.tilt = l.tilt;
      if (l.value === undefined) err(`${path}.link.value`, 'value is required', 'linkValue');
      if (l.tilt !== undefined && !unit(l.tilt)) err(`${path}.link.tilt`, 'tilt must be a number from 0 to 1', 'linkTilt');
    }
    if (l.type === 'scene' || l.type === 'automation') { link.ruleId = l.ruleId; if (typeof l.ruleId !== 'string' || !l.ruleId) err(`${path}.link.ruleId`, 'ruleId is required', 'ruleId'); }
    if (l.type === 'variable') { link.varId = l.varId; if (typeof l.varId !== 'string' || !l.varId) err(`${path}.link.varId`, 'varId is required', 'varId'); }
    out.link = link;
    if (t.size !== undefined) {
      if (!SIZES.includes(t.size)) err(`${path}.size`, 'size must be half or full', 'tileSize');
      else if (isValue) err(`${path}.size`, 'size only fits a grid tile', 'gridOnly');
      else out.size = t.size;
    }
    if (link.type === 'spacer' && isValue) err(`${path}.link`, 'a spacer only fits the tile grid', 'gridOnly');

    // Per-button flags (scene tiles only): ask before running / require Face ID. Guests can never pass Face ID, so passkey is not for everyone.
    for (const k of ['confirm', 'passkey']) {
      if (t[k] === undefined) continue;
      if (typeof t[k] !== 'boolean') err(`${path}.${k}`, `${k} must be true or false`, `${k}Fit`);
      else if (link.type !== 'scene') err(`${path}.${k}`, `${k} only fits a scene button`, `${k}Fit`);
      else if (t[k]) out[k] = true;
    }
    if (out.passkey && out.visibleTo === 'everyone') err(`${path}.visibleTo`, 'a button that needs Face ID may not be visible to everyone', 'passkeyVisibility');

    // latch (lock toggle tile only): offer "Open" (pull the latch) in the app dialog. Same Face ID/external gates as unlocking.
    if (t.latch !== undefined) {
      if (typeof t.latch !== 'boolean' || isValue || !(link.type === 'entity' && link.action === 'toggle')) err(`${path}.latch`, 'latch only fits a lock tile with toggle', 'latchFit');
      else if (t.latch) out.latch = true;
    }

    // Optional extras: rebuilt from known keys only, so nothing else rides along into storage.
    if (t.shutter !== undefined) {
      const sh = t.shutter;
      const presets = isObj(sh) && Array.isArray(sh.presets) ? sh.presets : null;
      if (!isObj(sh) || typeof sh.updown !== 'boolean' || !presets || presets.length > MAX_PRESETS || (sh.kind !== undefined && !SHUTTER_KINDS.includes(sh.kind))) err(`${path}.shutter`, 'shutter must be {updown, presets (at most 3), kind?: rollo|raffstore|markise}', 'shutterShape');
      else {
        out.shutter = { updown: sh.updown, presets: [], ...(sh.kind ? { kind: sh.kind } : {}) };
        presets.forEach((q, i) => {
          const label = isObj(q) && typeof q.label === 'string' ? q.label.trim() : '';
          const okTilt = isObj(q) && (q.tilt === undefined || unit(q.tilt));
          if (!label || label.length > LABEL_MAX || !Number.isInteger(q.pct) || q.pct < 0 || q.pct > 100 || !okTilt) err(`${path}.shutter.presets[${i}]`, 'preset needs a label (1 to 20 characters), pct 0 to 100 and an optional tilt 0 to 1', 'shutterShape');
          else out.shutter.presets.push({ label, pct: q.pct, ...(q.tilt !== undefined ? { tilt: q.tilt } : {}) });
        });
      }
      if (!(link.type === 'entity' && (link.action === 'toggle' || link.action === 'level'))) err(`${path}.shutter`, 'shutter settings only fit a toggle or level link', 'shutterFit');
    }
    if (t.show !== undefined) {
      const sh = t.show;
      const extra = isObj(sh) && Array.isArray(sh.extra) ? sh.extra : null;
      if (!isObj(sh) || !extra || extra.length > MAX_EXTRA || (sh.primary !== undefined && sh.primary !== 'actual')) err(`${path}.show`, 'show must be {primary?: "actual", extra (at most 3)}', 'showShape');
      else {
        out.show = { ...(sh.primary ? { primary: 'actual' } : {}), extra: [] };
        extra.forEach((x, i) => {
          if (isObj(x) && typeof x.attr === 'string' && ALL_ATTRS.has(x.attr)) out.show.extra.push({ attr: x.attr });
          else if (isObj(x) && typeof x.entityId === 'string' && x.entityId && (x.label === undefined || (typeof x.label === 'string' && x.label.trim().length <= LABEL_MAX))) {
            out.show.extra.push({ entityId: x.entityId, ...(x.label && x.label.trim() ? { label: x.label.trim() } : {}) });
          } else err(`${path}.show.extra[${i}]`, 'extra needs a known attr or an entityId (label up to 20 characters)', 'showShape');
        });
      }
      if (isValue || !(link.type === 'entity' || link.type === 'fixed')) err(`${path}.show`, 'show only fits an entity or fixed link on a grid tile', 'showFit');
    }
    if (!strict) return out;

    if (out.shutter && link.entityId) {
      const e = deps.registry.get(link.entityId);
      if (e && e.capability !== 'shutter') err(`${path}.shutter`, 'shutter settings need a shutter entity', 'shutterFit');
    }
    if (out.latch && link.entityId) {
      const e = deps.registry.get(link.entityId);
      if (e && e.capability !== 'lock') err(`${path}.latch`, 'latch needs a lock entity', 'latchFit');
    }
    if (out.show) {
      const e = link.entityId ? deps.registry.get(link.entityId) : null;
      if (out.show.primary && !(e && e.capability === 'setpoint')) err(`${path}.show.primary`, 'primary actual needs a thermostat entity', 'showFit');
      out.show.extra.forEach((x, i) => {
        if (x.attr) {
          if (!(e && (SHOW_ATTRS[e.capability] || []).includes(x.attr))) err(`${path}.show.extra[${i}]`, `${x.attr} does not fit the linked entity`, 'showFit');
          else if (x.attr === 'power' && !powerOf(e, deps.registry)) err(`${path}.show.extra[${i}]`, 'the linked entity has no power reading', 'showFit');
        } else {
          const xe = deps.registry.get(x.entityId);
          if (!xe) err(`${path}.show.extra[${i}].entityId`, 'unknown entity', 'showEntity');
          else if (xe.connector === 'presence') err(`${path}.show.extra[${i}].entityId`, 'presence may not be shown in the app', 'presenceTile');
          else if (xe.capability === 'lock' || xe.capability === 'button') err(`${path}.show.extra[${i}].entityId`, 'a lock or button may not be an extra', 'showLock');
        }
      });
    }

    if (isValue && link.type !== 'spacer' && !(link.type === 'variable' || (link.type === 'entity' && link.action === 'none'))) err(`${path}.link`, 'a value may only be a read-only link', 'valueReadOnly');
    if (link.entityId) {
      const e = deps.registry.get(link.entityId);
      if (!e) err(`${path}.link.entityId`, 'unknown entity', 'unknownEntity');
      else {
        if (link.type === 'entity' && !(ACTIONS_BY_CAP[e.capability] || ['none']).includes(link.action)) err(`${path}.link.action`, `action ${link.action} does not fit ${e.capability}`, 'actionFit', { action: link.action, cap: e.capability });
        if (link.type === 'fixed' && !fixedValueOk(e.capability, link.value)) err(`${path}.link.value`, `value does not fit ${e.capability}`, 'valueFit', { cap: e.capability });
        if (link.type === 'fixed' && link.tilt !== undefined && e.capability !== 'shutter') err(`${path}.link.tilt`, 'tilt only fits a shutter', 'tiltShutter');
        if (e.connector === 'presence') err(`${path}.link.entityId`, 'presence may not be shown in the app', 'presenceTile'); // whereabouts stay on the admin port
        if (e.capability === 'lock' && out.visibleTo === 'everyone') err(`${path}.visibleTo`, 'a lock may not be visible to everyone', 'lockVisibility');
        if (isWallboxCharge(e) && out.visibleTo === 'everyone') err(`${path}.visibleTo`, 'the wallbox may not be visible to everyone', 'wallboxVisibility');
      }
    }
    if (link.type === 'scene') {
      const r = deps.ruleStore.get(link.ruleId);
      if (!r || !r.branches.some((b) => b.actions.length)) err(`${path}.link.ruleId`, 'unknown rule or rule without actions', 'sceneRule');
      else if (out.visibleTo === 'everyone') {
        // through variables only Face ID doors are refused here; guests are refused at press time for every chain
        if (unlocks(r) || unlocksAny(r, deps.flagged, ruleList(deps.ruleStore))) err(`${path}.visibleTo`, 'a scene that unlocks may not be visible to everyone', 'sceneUnlockVisibility');
        else if (touchesWallbox(r, ruleList(deps.ruleStore), deps.registry, deps.groups)) err(`${path}.visibleTo`, 'the wallbox may not be visible to everyone', 'wallboxVisibility');
      }
    }
    if (link.type === 'automation') {
      if (!deps.ruleStore.get(link.ruleId)) err(`${path}.link.ruleId`, 'unknown rule', 'unknownRule');
      if (out.visibleTo === 'everyone') err(`${path}.visibleTo`, 'an automation may only be visible to household or admins', 'automationVisibility');
    }
    if (link.type === 'variable' && link.varId && !deps.variables.get(link.varId)) err(`${path}.link.varId`, 'unknown variable', 'unknownVar');
    return out;
  };

  const name = text(p.name);
  if (!name) err('name', 'name is required', 'panelName');
  const rooms = list(p.rooms === undefined ? [] : p.rooms, 'rooms');
  if (!rooms.every((r) => typeof r === 'string')) err('rooms', 'rooms must be text', 'roomsText');
  const values = list(p.values === undefined ? [] : p.values, 'values').map((t, i) => tile(t, `values[${i}]`, true));
  const tiles = list(p.tiles === undefined ? [] : p.tiles, 'tiles').map((t, i) => tile(t, `tiles[${i}]`, false));
  if (tiles.length + values.length > MAX_TILES) err('tiles', `at most ${MAX_TILES} tiles`, 'maxTiles', { n: MAX_TILES });
  return { ok: !errors.length, errors, panel: { name, rooms, values, tiles } };
}

const summary = (errors) => errors.map((e) => `${e.path}: ${e.message}`).join('; ');

class Panels {
  constructor({ db, bus, registry, ruleStore, variables, groups = null, now = Date.now }) {
    Object.assign(this, { db, bus, registry, ruleStore, variables, groups, now });
    this._pub = null;
    this._tileIndex = null; // key -> [{panel, tile}], built from published()
    this._version = null;
  }

  _deps(exceptId) {
    const otherTileIds = new Set();
    for (const r of this.db.prepare('SELECT id, draft, published FROM panels').all()) {
      if (r.id === exceptId) continue;
      for (const j of [r.draft, r.published]) if (j) { const p = JSON.parse(j); for (const t of [...p.values, ...p.tiles]) otherTileIds.add(t.id); }
    }
    return { registry: this.registry, ruleStore: this.ruleStore, variables: this.variables, groups: this.groups, flagged: this._flagged(), otherTileIds };
  }

  _flagged() { return new Set([].concat(getSetting(this.db, 'hm.passkeyLocks', []))); } // Face ID locks

  deps() { return this._deps(null); }

  _toPanel(r) {
    const draft = JSON.parse(r.draft);
    const published = r.published ? JSON.parse(r.published) : null;
    return { id: r.id, name: r.name, position: r.position, draft, published, publishedAt: r.published_at, dirty: Boolean(published) && r.published !== r.draft };
  }

  _changed() { this._pub = this._tileIndex = this._version = null; this.bus.emit('panels.changed', { version: this.version() }); }

  list() { return this.db.prepare('SELECT * FROM panels ORDER BY position, name').all().map((r) => this._toPanel(r)); }

  get(id) { const r = this.db.prepare('SELECT * FROM panels WHERE id = ?').get(id); return r ? this._toPanel(r) : null; }

  save({ id = crypto.randomUUID(), ...body }) {
    const v = validatePanel(body, this._deps(id));
    if (!v.ok) throw new Error(summary(v.errors));
    const draft = JSON.stringify(v.panel);
    const ts = this.now();
    if (this.get(id)) this.db.prepare('UPDATE panels SET name=?, draft=?, updated_at=? WHERE id=?').run(v.panel.name, draft, ts, id);
    else {
      const next = this.db.prepare('SELECT COALESCE(MAX(position),0)+1 AS p FROM panels').get().p;
      this.db.prepare('INSERT INTO panels (id,name,position,draft,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id, v.panel.name, next, draft, ts, ts);
    }
    return this.get(id);
  }

  delete(id) { this.db.prepare('DELETE FROM panels WHERE id = ?').run(id); this._changed(); }

  reorder(ids) {
    ids.forEach((id, i) => this.db.prepare('UPDATE panels SET position = ? WHERE id = ?').run(i + 1, id));
    this._changed();
  }

  publish(id) {
    const row = this.db.prepare('SELECT * FROM panels WHERE id = ?').get(id);
    if (!row) return { ok: false, errors: [{ path: '', message: 'not found' }] };
    const v = validatePanel(JSON.parse(row.draft), this._deps(id), { strict: true });
    if (!v.ok) return { ok: false, errors: v.errors };
    this.db.prepare('UPDATE panels SET published = ?, published_at = ? WHERE id = ?').run(JSON.stringify(v.panel), this.now(), id);
    // keep the draft identical to what went out, so "dirty" means a real edit
    this.db.prepare('UPDATE panels SET draft = published WHERE id = ?').run(id);
    this._changed();
    return { ok: true, errors: [] };
  }

  unpublish(id) {
    this.db.prepare('UPDATE panels SET published = NULL, published_at = NULL WHERE id = ?').run(id);
    this._changed();
  }

  published() {
    if (!this._pub) {
      this._pub = this.db.prepare('SELECT id, published FROM panels WHERE published IS NOT NULL ORDER BY position, name').all()
        .map((r) => ({ id: r.id, ...JSON.parse(r.published) }));
    }
    return this._pub;
  }

  // Memoised: it hashes every published panel and runs on each SSE connect. Only publish/unpublish/delete change
  // it, and all of them go through _changed().
  version() {
    if (this._version === null) {
      const h = crypto.createHash('sha1');
      for (const r of this.db.prepare('SELECT id, published FROM panels WHERE published IS NOT NULL ORDER BY id').all()) h.update(`${r.id}\n${r.published}\n`);
      this._version = h.digest('hex').slice(0, 12);
    }
    return this._version;
  }

  tile(id) {
    for (const panel of this.published()) {
      // a spacer is layout only: never addressable by press, view, chat or intent
      const tile = [...panel.values, ...panel.tiles].find((t) => t.id === id && t.link.type !== 'spacer');
      if (tile) return { panel, tile };
    }
    return null;
  }

  // key: entityId | 'var:'+id | 'rule:'+id
  // Indexed by key (built once per publish change) instead of walking every tile on every state change.
  // Moves a tile between pages (or within one) in the drafts only; the tile keeps its id. Both drafts are written
  // in one transaction. A tile still published on the source page is refused (tileLiveElsewhere): unpublish that page first.
  moveTile(tileId, toPanelId, list, index) {
    const fail = (message, code) => Object.assign(new Error(message), { code });
    if (!['tiles', 'values'].includes(list)) throw fail('list must be tiles or values', 'badRequest');
    const rows = this.db.prepare('SELECT id, draft, published FROM panels').all();
    const src = rows.find((r) => [...JSON.parse(r.draft).values, ...JSON.parse(r.draft).tiles].some((t) => t.id === tileId));
    const dst = rows.find((r) => r.id === toPanelId);
    if (!src) throw fail('unknown tile', 'notFound');
    if (!dst) throw fail('unknown panel', 'notFound');
    if (src.published && [...JSON.parse(src.published).values, ...JSON.parse(src.published).tiles].some((t) => t.id === tileId)) {
      throw fail('tile is live on its page; unpublish that page first', 'tileLiveElsewhere');
    }
    const drafts = new Map([[src.id, JSON.parse(src.draft)], [dst.id, JSON.parse(dst.draft)]]);
    let moved;
    for (const k of ['values', 'tiles']) {
      const d = drafts.get(src.id);
      const i = d[k].findIndex((t) => t.id === tileId);
      if (i >= 0) [moved] = d[k].splice(i, 1);
    }
    const target = drafts.get(dst.id)[list];
    target.splice(Number.isInteger(index) ? Math.max(0, Math.min(index, target.length)) : target.length, 0, moved);
    // Per panel: tile ids of every OTHER page (new draft for the involved ones, plus every published snapshot),
    // never the panel's own published snapshot (that would collide the draft with itself).
    const othersFor = (id) => {
      const s = new Set();
      for (const r of rows) {
        if (r.id === id) continue;
        const d = drafts.get(r.id) || (r.draft && JSON.parse(r.draft));
        for (const p of [d, r.published && JSON.parse(r.published)]) if (p) for (const t of [...p.values, ...p.tiles]) s.add(t.id);
      }
      return s;
    };
    const ts = this.now();
    const checked = [...drafts].map(([id, d]) => {
      const v = validatePanel(d, { registry: this.registry, ruleStore: this.ruleStore, variables: this.variables, groups: this.groups, flagged: this._flagged(), otherTileIds: othersFor(id) });
      if (!v.ok) throw fail(summary(v.errors), 'invalid');
      return [id, v.panel];
    });
    this.db.exec('BEGIN');
    try {
      for (const [id, p] of checked) this.db.prepare('UPDATE panels SET draft=?, updated_at=? WHERE id=?').run(JSON.stringify(p), ts, id);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return { from: this.get(src.id), to: this.get(dst.id) };
  }

  tilesFor(key) {
    if (!this._tileIndex) {
      const idx = new Map();
      for (const panel of this.published()) {
        for (const tile of [...panel.values, ...panel.tiles]) {
          const l = tile.link;
          const keys = new Set([l.entityId, ...((tile.show && tile.show.extra) || []).map((x) => x.entityId), l.entityId && (tile.show && tile.show.extra || []).some((x) => x.attr === 'power') && (powerOf(this.registry.get(l.entityId), this.registry) || {}).id, ...((l.entityId && this.registry.get(l.entityId) || {}).capability === 'setpoint' ? roomValves(this.registry.get(l.entityId), this.registry).map((v) => v.id) : []), // ponytail: valves of the room as of index build; a new valve counts after a panel change/restart
            l.varId && `var:${l.varId}`, l.ruleId && `rule:${l.ruleId}`].filter(Boolean));
          for (const k of keys) { if (!idx.has(k)) idx.set(k, []); idx.get(k).push({ panel, tile }); }
        }
      }
      this._tileIndex = idx;
    }
    return (this._tileIndex.get(key) || []).slice();
  }
}

module.exports = { Panels, validatePanel, ACTIONS_BY_CAP, ICONS, LINKS, SIZES, MAX_TILES, SHOW_ATTRS, MAX_EXTRA, MAX_PRESETS, LABEL_MAX };
