'use strict';

// Import of old energy data and exchange prices in chunks (P2, admin port only): create -> chunk x n -> preview -> finish (apply) or delete (discard / undo).
// Rows go to their own tables (import_slot, price_slot with imp = import id), never into the measured slots; undo deletes only rows with that import id.
// While an import is 'open' its rows are stored but not used by any calculation. Everything in the text is untrusted: costsImport.js validates every row.
// ponytail: in energy imports the later import replaces the earlier one per slot (INSERT OR REPLACE, never summed); undoing the later one leaves that slot empty.

const { sunTimes } = require('../core/astro');
const imp = require('./costsImport');

const { LIMITS, SLOT } = imp;
const FLOWS = ['pv', 'import', 'export', 'charge', 'discharge', 'home', 'car'].map((k) => `flow:${k}`);
const STALE_MS = 24 * 3600 * 1000;
const KEYS = ['kind', 'target', 'format', 'unit', 'interval', 'stamp', 'mode', 'name', 'sha256', 'delimiter', 'timeCol', 'timeCol2', 'valueCol', 'header'];
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const fail = (status, msg) => { throw Object.assign(new Error(msg), { status }); };

function createImportStore({ db, now = Date.now, getTimeZone = () => 'UTC', location = () => null, seriesId, consumerIds = () => [], onChange = () => {} }) {
  const row = (id) => db.prepare('SELECT * FROM energy_import WHERE id = ?').get(id);
  const tx = (fn) => {
    db.exec('BEGIN');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (err) { try { db.exec('ROLLBACK'); } catch (_) { /* nothing open */ } throw err; }
  };
  const dropRows = (id) => { db.prepare('DELETE FROM import_slot WHERE import_id = ?').run(id); db.prepare('DELETE FROM price_slot WHERE imp = ?').run(id); db.prepare('DELETE FROM energy_import WHERE id = ?').run(id); };

  function purgeStale() {
    const old = db.prepare("SELECT id FROM energy_import WHERE state = 'open' AND created_at < ?").all(now() - STALE_MS);
    for (const { id } of old) tx(() => dropRows(id));
    return old.length;
  }

  function targetOf(b) {
    if (b.kind === 'price') { if (b.target !== undefined && b.target !== 'price') fail(400, 'target must be price for a price series'); return 'price'; }
    const t = b.target;
    if (typeof t !== 'string') fail(400, 'target must be a flow or a consumer');
    if (FLOWS.includes(t)) return t;
    const m = /^c:(.+)$/.exec(t);
    if (m && consumerIds().includes(m[1])) return t;
    fail(400, 'target must be one of the flows or a consumer chosen under costs');
    return t;
  }

  function create(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'body must be an object');
    for (const k of Object.keys(body)) if (!KEYS.includes(k)) fail(400, `${k}: unknown key`);
    const cfg = imp.config(body);
    const target = targetOf(body);
    const mode = body.mode === undefined ? 'fill' : body.mode;
    if (mode !== 'fill' && mode !== 'prefer') fail(400, 'mode must be fill (only gaps) or prefer (the import wins)');
    const name = body.name === undefined ? '' : body.name;
    if (typeof name !== 'string' || name.length > 60 || CONTROL.test(name)) fail(400, 'name must be at most 60 characters without control characters');
    if (body.sha256 !== undefined && !/^[0-9a-f]{64}$/.test(String(body.sha256))) fail(400, 'sha256 must be 64 hex digits');
    purgeStale();
    if (db.prepare("SELECT id FROM energy_import WHERE state = 'open'").get()) fail(409, 'another import is open: apply or discard it first');
    const opts = { ...cfg, st: { lines: 0, amb: [], prev: null, first: true }, nextSeq: 0, bytes: 0, slots: 0, overlap: 0, reasons: [] };
    const r = db.prepare("INSERT INTO energy_import (kind, target, name, sha256, state, prefer, opts, created_at) VALUES (?, ?, ?, ?, 'open', ?, ?, ?)")
      .run(cfg.kind, target, name.trim(), body.sha256 || null, mode === 'prefer' ? 1 : 0, JSON.stringify(opts), now());
    const dup = body.sha256 ? db.prepare("SELECT done_at FROM energy_import WHERE state = 'done' AND sha256 = ? AND kind = ? AND target = ? ORDER BY id DESC LIMIT 1").get(body.sha256, cfg.kind, target) : null;
    return { id: Number(r.lastInsertRowid), alreadyImportedAt: dup ? dup.done_at : null };
  }

  const daylight = (date) => {
    const loc = location();
    if (!loc || !Number.isFinite(loc.latitude) || !Number.isFinite(loc.longitude)) return null;
    const t = sunTimes(new Date(Date.UTC(date.year, date.month - 1, date.day, 12)), loc.latitude, loc.longitude);
    return t.sunrise && t.sunset ? [Math.floor(t.sunrise.getTime() / 1000), Math.floor(t.sunset.getTime() / 1000)] : null;
  };

  function chunk(id, body) {
    const r = row(id);
    if (!r) fail(404, 'unknown import');
    if (r.state !== 'open') fail(409, 'this import is already applied');
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'body must be an object');
    const opts = JSON.parse(r.opts);
    const ec = opts.format === 'energycharts';
    for (const k of Object.keys(body)) if (k !== 'seq' && k !== (ec ? 'data' : 'text')) fail(400, `${k}: unknown key`);
    if (body.seq !== opts.nextSeq) fail(400, `seq must be ${opts.nextSeq} (no gaps, no repeats)`);
    let size;
    let parsed;
    if (ec) {
      const d = body.data;
      if (!d || typeof d !== 'object' || Array.isArray(d)) fail(400, 'data must be an object {unix_seconds, price}');
      if (!Array.isArray(d.unix_seconds) || d.unix_seconds.length > LIMITS.ecChunk) fail(413, `at most ${LIMITS.ecChunk} values per piece`);
      size = (d.unix_seconds.length || 1) * 18;
      opts.st.lines += d.unix_seconds.length;
      if (opts.st.lines > LIMITS.lines) fail(413, `more than ${LIMITS.lines} lines`);
      parsed = imp.parseEnergyCharts(d, { interval: opts.interval, now });
      const base = opts.st.lines - d.unix_seconds.length;
      parsed.rejected = parsed.rejected.map((x) => ({ line: base + x.line, reason: x.reason }));
    } else {
      if (typeof body.text !== 'string') fail(400, 'text must be a string');
      size = Buffer.byteLength(body.text);
      if (size > LIMITS.chunkBytes) fail(413, `a piece is at most ${LIMITS.chunkBytes} bytes`);
      if (opts.bytes + size > LIMITS.bytes) fail(413, `a file is at most ${LIMITS.bytes} bytes`);
      parsed = imp.parseLines(body.text.split(/\r?\n/), opts, opts.st, { tz: getTimeZone(), now, daylight, pv: r.target === 'flow:pv' });
    }
    const rows = new Map(parsed.rows.map((x) => [x.t, x.v]));
    let overlap = 0;
    tx(() => {
      if (rows.size) {
        const ts = [...rows.keys()];
        const lo = Math.min(...ts);
        const hi = Math.max(...ts);
        if (r.kind === 'price') {
          const have = new Map(db.prepare('SELECT t, imp FROM price_slot WHERE t >= ? AND t <= ?').all(lo, hi).map((x) => [x.t, x.imp]));
          const put = db.prepare('INSERT OR REPLACE INTO price_slot (t, ct, imp) VALUES (?, ?, ?)');
          for (const [t, ct] of rows) {
            const foreign = have.has(t) && have.get(t) !== id;
            if (foreign) overlap += 1;
            if (!foreign || r.prefer) put.run(t, ct, id);
          }
        } else {
          const sid = seriesId(r.target);
          const have = new Set(db.prepare('SELECT t FROM energy_slot WHERE series_id = ? AND t >= ? AND t <= ?').all(sid, lo, hi).map((x) => x.t));
          const put = db.prepare('INSERT OR REPLACE INTO import_slot (series_id, t, v, import_id) VALUES (?, ?, ?, ?)');
          for (const [t, v] of rows) { if (have.has(t)) overlap += 1; put.run(sid, t, v, id); }
        }
      }
      opts.nextSeq += 1;
      opts.bytes += size;
      opts.slots += rows.size;
      opts.overlap += overlap;
      for (const x of parsed.rejected) if (opts.reasons.length < LIMITS.reasons) opts.reasons.push(x);
      const ts = [...rows.keys()];
      const first = ts.length ? Math.min(...ts) : null;
      const last = ts.length ? Math.max(...ts) : null;
      let sum = 0;
      for (const v of rows.values()) sum += v;
      db.prepare('UPDATE energy_import SET opts = ?, rows = rows + ?, rejected = rejected + ?, first_t = ?, last_t = ?, sum = ? WHERE id = ?')
        .run(JSON.stringify(opts), parsed.accepted, parsed.rejected.length, first === null ? r.first_t : r.first_t === null ? first : Math.min(r.first_t, first), last === null ? r.last_t : r.last_t === null ? last : Math.max(r.last_t, last), (r.sum || 0) + sum, id);
    });
    return preview(id);
  }

  // the numbers shown before apply (and in the list); no entity ids beyond the target the admin chose
  function preview(id) {
    const r = row(id);
    if (!r) fail(404, 'unknown import');
    const o = JSON.parse(r.opts);
    return {
      id: r.id, kind: r.kind, target: r.target, name: r.name, state: r.state, mode: r.prefer ? 'prefer' : 'fill', format: o.format, unit: o.unit, interval: o.interval,
      lines: r.rows, rejected: r.rejected, reasons: o.reasons, slots: o.slots, overlap: o.overlap, approx: o.interval !== 15,
      from: r.first_t, to: r.last_t === null ? null : r.last_t + SLOT,
      sumKWh: r.kind === 'energy' && r.sum !== null ? Math.round(r.sum) / 1000 : null,
      avgCt: r.kind === 'price' && o.slots ? Math.round((r.sum / o.slots) * 100) / 100 : null,
      createdAt: r.created_at, doneAt: r.done_at, hasHash: Boolean(r.sha256),
    };
  }

  function list() {
    purgeStale();
    return db.prepare('SELECT id FROM energy_import ORDER BY id DESC LIMIT 50').all().map((x) => preview(x.id));
  }

  function finish(id) {
    const r = row(id);
    if (!r) fail(404, 'unknown import');
    if (r.state !== 'open') fail(409, 'this import is already applied');
    if (!JSON.parse(r.opts).slots) fail(400, 'the file has no usable rows');
    db.prepare("UPDATE energy_import SET state = 'done', done_at = ? WHERE id = ?").run(now(), id);
    onChange(r.first_t);
    return preview(id);
  }

  // open: discard. done: undo, needs confirm:true. Deletes the rows of this import only.
  function remove(id, confirm) {
    const r = row(id);
    if (!r) fail(404, 'unknown import');
    if (r.state === 'done' && confirm !== true) fail(400, 'confirm must be true to undo an applied import');
    tx(() => dropRows(id));
    if (r.state === 'done' && r.first_t !== null) onChange(r.first_t, r.kind === 'energy' ? { target: r.target, lastT: r.last_t } : null);
    return { ok: true };
  }

  // ---- what the calculation uses (applied imports only)

  // id -> { prefer, approx, day } of applied energy imports, and the series keys they feed
  function energyInfo() {
    const map = new Map();
    const keys = new Set();
    for (const r of db.prepare("SELECT id, target, prefer, opts FROM energy_import WHERE kind = 'energy' AND state = 'done'").all()) {
      const o = JSON.parse(r.opts);
      map.set(r.id, { prefer: Boolean(r.prefer), approx: o.interval !== 15, day: o.interval === 'day' });
      keys.add(r.target);
    }
    return { map, keys: [...keys] };
  }
  const slots = (sid, t0, t1) => db.prepare('SELECT t, v, import_id FROM import_slot WHERE series_id = ? AND t >= ? AND t < ?').all(sid, t0, t1);
  // net ct/kWh per slot start in [t0, t1): fetched rows (imp NULL) and rows of applied imports
  const priceMap = (t0, t1) => new Map(db.prepare("SELECT t, ct FROM price_slot WHERE t >= ? AND t < ? AND (imp IS NULL OR imp IN (SELECT id FROM energy_import WHERE state = 'done'))").all(t0, t1).map((x) => [x.t, x.ct]));
  const hasPrices = () => Boolean(db.prepare("SELECT 1 AS x FROM price_slot WHERE imp IS NULL OR imp IN (SELECT id FROM energy_import WHERE state = 'done') LIMIT 1").get());

  return { create, chunk, preview, list, finish, remove, purgeStale, energyInfo, slots, priceMap, hasPrices, detect: (text) => imp.detect(text, getTimeZone()) };
}

module.exports = { createImportStore, FLOWS };
