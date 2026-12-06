'use strict';

// Display-only note on Hue 'manual' command rows: "probably a Hue scene (<name>)" or "probably a group command".
// Never reads or changes leases, pending commands or echo matching; it only calls arbiter.annotate on the row.
// Evaluated in a microtask so annotate never emits inside the insert emit (the admin SSE listener would overwrite it).
// ponytail: naive time-window guess (3 s, >=3 distinct lamps), unverified against a real bridge; tune with ARBITER_CAPTURE data, display only
function createHueManualHint({ bus, registry, arbiter, membersOf, now = Date.now, log = () => {}, windowMs = 3000, groupMin = 3 }) {
  let rows = []; // { id, entityId, at, kind: null|'group'|'scene' }
  let scenes = []; // { at, entityId, name }
  let queued = false;

  const safe = (fn) => { try { return fn(); } catch (err) { log(`hue manual hint failed: ${err.message}`, 'warn'); return undefined; } };

  function evaluate() {
    queued = false;
    const t = now() - windowMs;
    rows = rows.filter((r) => r.at >= t);
    scenes = scenes.filter((s) => s.at >= t);
    for (const s of scenes) {
      let members = [];
      try { members = membersOf(registry.get(s.entityId)) || []; } catch { members = []; }
      for (const r of rows) {
        if (r.kind === 'scene' || Math.abs(s.at - r.at) > windowMs || !members.includes(r.entityId)) continue;
        if (arbiter.annotate(r.id, { kind: 'scene', name: s.name })) r.kind = 'scene';
      }
    }
    const cand = rows.filter((r) => r.kind !== 'scene');
    for (const r of cand) {
      if (r.kind) continue;
      const ids = new Set(cand.filter((o) => Math.abs(o.at - r.at) <= windowMs).map((o) => o.entityId));
      if (ids.size >= groupMin && arbiter.annotate(r.id, { kind: 'group' })) r.kind = 'group';
    }
  }

  function schedule() {
    if (queued) return;
    queued = true;
    queueMicrotask(() => { safe(evaluate); queued = false; });
  }

  bus.on('command.logged', (c) => safe(() => {
    if (!c || c.status !== 'manual' || c.actor !== 'device' || c.hint) return;
    const e = registry.get(c.entityId);
    if (!e || e.connector !== 'hue' || e.field !== 'light') return;
    if (rows.some((r) => r.id === c.correlationId)) return;
    rows.push({ id: c.correlationId, entityId: c.entityId, at: c.createdAt, kind: null });
    schedule();
  }));

  bus.on('state.changed', (s) => safe(() => {
    if (!s || s.value !== 'active' || !s.prev || s.prev.value === 'active' || s.prev.available === false || s.available === false) return;
    const e = registry.get(s.entityId);
    if (!e || e.connector !== 'hue' || e.field !== 'scene') return;
    scenes.push({ at: now(), entityId: s.entityId, name: String(e.alias || e.name).slice(0, 80) });
    schedule();
  }));
}

module.exports = { createHueManualHint };
