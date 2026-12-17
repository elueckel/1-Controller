'use strict';

// What the chat model may know, built per request for ONE user: per-request refs (t1, z2 ...) instead of ids, locks left out entirely,
// other users' names scrubbed. The refs map is how the server finds the real ids again; it never leaves the server.
const { canSee, tileState, touchesLock, sendsOut } = require('../panels/model');
const { LEVELS } = require('./policy');
const { sanitize } = require('./catalogue');
const { tileOps, when } = require('./intents');

const MAX_BYTES = 24 * 1024;
const MAX_TILES = 120;
const DAY = 86400000;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// whole-word, case-insensitive replacement of other people's names (3+ characters)
function scrub(text, names) {
  let t = String(text == null ? '' : text);
  for (const n of names) if (n.length >= 3) t = t.replace(new RegExp(`(?<![\\p{L}\\p{N}])${esc(n)}(?![\\p{L}\\p{N}])`, 'giu'), 'someone');
  return t;
}

// ids of rules a role may skip from chat: the admin's list and categories, plus rules behind automation tiles it can see; never lock or alert rules
function skippableRules({ role, panels, ruleStore, settings }) {
  const ids = new Set(settings.skipRules || []);
  const cats = new Set(settings.skipCategories || []);
  for (const p of panels.published()) for (const t of [...p.values, ...p.tiles]) if (t.link.type === 'automation' && canSee(role, t.visibleTo)) ids.add(t.link.ruleId);
  const out = new Set();
  for (const r of ruleStore.list()) if ((ids.has(r.id) || (r.category && cats.has(r.category))) && !touchesLock(r) && !sendsOut(r)) out.add(r.id);
  return out;
}

// -> {data, refs, labels, suggestions}
function buildChatContext({ auth, panels, registry, variables, ruleStore, capp, energy, runtime, users, settings, level, tz, now, flagged, groups }) {
  const role = auth.user.role;
  const idx = LEVELS.indexOf(level);
  const states = idx >= 1;
  const names = users ? users.list().filter((u) => u.id !== auth.user.id).map((u) => u.name) : [];
  const txt = (s, n = 60) => scrub(sanitize(s, n), names);
  const refs = new Map();
  const labels = new Map();
  const add = (prefix, n, entry, label) => { const r = `${prefix}${n}`; refs.set(r, entry); labels.set(r, label); return r; };
  const deps = { registry, variables, ruleStore };

  const tiles = [];
  const seen = new Set();
  for (const p of panels.published()) {
    for (const tile of [...p.values, ...p.tiles]) {
      if (tile.link.type === 'spacer' || seen.has(tile.id) || !canSee(role, tile.visibleTo)) continue;
      seen.add(tile.id);
      const rule = tile.link.ruleId ? ruleStore.get(tile.link.ruleId) : null;
      const entity = tile.link.entityId ? registry.get(tile.link.entityId) : null;
      if ((rule && touchesLock(rule)) || (entity && entity.capability === 'lock')) continue; // locks never appear
      if (tiles.length >= MAX_TILES) continue;
      const ops = tileOps(tile, entity, rule, { registry, ruleStore, flagged, groups }) || [];
      const ref = add('t', tiles.length + 1, { kind: 'tile', id: tile.id, sig: JSON.stringify(tile.link) }, tile.label);
      const o = { ref, label: txt(tile.label), room: txt(p.name), kind: ops.length ? tile.link.type : 'value', ops };
      if (states) { const s = tileState(tile, deps); if (s.text) o.state = txt(s.text); }
      tiles.push(o);
    }
  }
  const data = { now: when(now, tz), tiles, zones: [], variables: [], rules: [], categories: [] };

  let zn = 0;
  if (capp && capp.allowed(role)) {
    const pay = capp.payload(role, auth.scopes);
    for (const z of pay.zones) {
      const ref = add('z', ++zn, { kind: 'zone', id: z.id }, z.name);
      data.zones.push({ ref, name: txt(z.name), ...(states ? { now: z.nowText || undefined, target: z.target ?? undefined, status: txt(z.statusText, 100) || undefined, heating: z.heating } : {}) });
    }
    if (pay.zones.length && states) { data.climateMode = pay.mode; if (pay.dryRun) data.dryRun = true; }
  }

  let vn = 0;
  for (const e of settings.variables || []) {
    const v = variables.get(e.id);
    if (!v || String(e.id).startsWith('climate-pause-')) continue;
    const ref = add('v', ++vn, { kind: 'var', id: v.id }, v.name);
    data.variables.push({ ref, name: txt(v.name), values: e.values, ...(states ? { value: v.value } : {}) });
  }

  const skippable = skippableRules({ role, panels, ruleStore, settings });
  const skips = runtime ? runtime.skips(now) : [];
  let rn = 0;
  for (const r of ruleStore.list()) {
    if (!skippable.has(r.id) || !r.enabled) continue;
    const s = skips.find((x) => x.ruleId === r.id);
    const ref = add('r', ++rn, { kind: 'rule', id: r.id }, r.name);
    data.rules.push({ ref, name: txt(r.name), ...(s ? { skippedUntil: when(s.until, tz) } : {}) });
  }
  let kn = 0;
  for (const c of settings.skipCategories || []) {
    const ref = add('k', ++kn, { kind: 'cat', id: c }, c);
    const s = skips.find((x) => x.category === c);
    data.categories.push({ ref, name: txt(c), ...(s ? { skippedUntil: when(s.until, tz) } : {}) });
  }

  if (energy && states && energy.configured() && energy.allowed(role)) {
    const e = energy.payload();
    if (e.configured) data.energy = { ...e.today, pvW: e.now.pvW, homeW: e.now.homeW, gridW: e.now.gridW, socPct: e.now.socPct };
  }
  if (idx >= 2) {
    const log = ruleStore.queryLog({ verdict: 'fired', limit: 80, count: false }).rows;
    data.ruleLog = log.filter((r) => r.ts > now - DAY && !touchesLock(ruleStore.get(r.ruleId))).slice(0, 30).map((r) => ({ at: when(r.ts, tz), rule: txt(r.ruleName) }));
  }

  // size cap: rule log first, then read-only value tiles, then tiles from the end
  const size = () => JSON.stringify(data).length;
  if (size() > MAX_BYTES) delete data.ruleLog;
  if (size() > MAX_BYTES) data.tiles = data.tiles.filter((t) => t.ops.length);
  while (size() > MAX_BYTES && data.tiles.length) data.tiles.length = Math.floor(data.tiles.length / 2);
  const kept = new Set([...data.tiles, ...data.zones, ...data.variables, ...data.rules, ...data.categories].map((x) => x.ref));
  for (const r of [...refs.keys()]) if (!kept.has(r)) { refs.delete(r); labels.delete(r); }

  const suggestions = ['What is on right now?'];
  const zone = data.zones[0];
  const scene = data.tiles.find((t) => t.kind === 'scene');
  const flag = data.variables.find((v) => v.values.includes(true));
  if (zone) suggestions.push(`Pause heating in ${zone.name} for 2 hours`);
  if (scene) suggestions.push(`Run ${scene.label}`);
  if (flag) suggestions.push(`Turn on ${flag.name}`);
  return { data, refs, labels, suggestions: suggestions.slice(0, 4) };
}

module.exports = { buildChatContext, skippableRules, scrub };
