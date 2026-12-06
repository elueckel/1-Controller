'use strict';

const { localDayStart } = require('./downsample');
const { STATS } = require('./aggregate');

const REFRESH_MS = 5 * 60 * 1000;
const ALIGNS = ['rolling', 'today', 'yesterday'];

const isNumeric = (v) => typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));
// unit of a statistic of a source with unit u: integral of W is Wh, otherwise u + 'h'
const unitFor = (stat, u = '') => (stat === 'integral' ? (u === 'W' ? 'Wh' : u ? `${u}h` : 'h') : u);
const round2 = (v) => Math.round(v * 100) / 100;

// Derived entities (connector 'reports'): one `aggregate` entity per row, the
// statistic of a recorded entity over a window. Rules see it like any sensor.
class Aggregates {
  constructor({ db, registry, recorder, publish, log = () => {}, now = Date.now, getTimeZone = () => 'UTC' }) {
    Object.assign(this, { db, registry, recorder, publish, log, now, getTimeZone });
    this.timer = null;
  }

  _rows() { return this.db.prepare('SELECT * FROM aggregates ORDER BY created_at, id').all(); }

  // [fromSec, toSec] of the window now
  window(r, nowMs = this.now()) {
    const nowSec = Math.floor(nowMs / 1000);
    if (r.align === 'rolling') return [nowSec - r.window_h * 3600, nowSec];
    const today = localDayStart(nowSec, this.getTimeZone());
    if (r.align === 'today') return [today, nowSec];
    return [localDayStart(today - 3600, this.getTimeZone()), today];
  }

  _value(r) {
    if (this.recorder.state !== 'ok') return null;
    try {
      const [from, to] = this.window(r);
      const v = this.recorder.aggregate(r.source_entity_id, r.stat, from, to, Math.floor(this.now() / 1000));
      return v === null || !Number.isFinite(v) ? null : round2(v);
    } catch (err) {
      this.log(`Aggregate ${r.name}: ${err.message}`, 'warn');
      return null;
    }
  }

  _unit(r) {
    const src = this.registry.get(r.source_entity_id);
    const u = src && src.unit ? src.unit : '';
    return unitFor(r.stat, u);
  }

  _item(r) {
    const entityId = this.registry.idFor('reports', r.id, 0, 'value');
    const st = entityId && this.registry.getState(entityId);
    return {
      id: r.id, name: r.name, sourceEntityId: r.source_entity_id, stat: r.stat, windowH: r.window_h, align: r.align,
      entityId, value: st && st.value !== undefined ? st.value : null, unit: this._unit(r), available: Boolean(st && st.available),
    };
  }

  list() { return this._rows().map((r) => this._item(r)); }

  get(id) {
    const r = this.db.prepare('SELECT * FROM aggregates WHERE id = ?').get(id);
    return r ? this._item(r) : null;
  }

  save(a) {
    if (typeof a.name !== 'string' || !a.name.trim()) throw new Error('name is required');
    const src = this.registry.get(a.sourceEntityId);
    if (!src) throw new Error('unknown source entity');
    if (src.connector === 'reports') throw new Error('an aggregate cannot be the source of an aggregate');
    const st = this.registry.getState(a.sourceEntityId);
    if (!this.recorder.get(a.sourceEntityId) && !(st && isNumeric(st.value))) throw new Error('source entity is neither recorded nor numeric');
    if (!STATS.includes(a.stat)) throw new Error(`stat must be one of ${STATS.join(', ')}`);
    const windowH = a.windowH === undefined || a.windowH === null ? 24 : a.windowH;
    if (!Number.isInteger(windowH) || windowH < 1 || windowH > 8760) throw new Error('windowH must be a whole number from 1 to 8760');
    const align = a.align || 'rolling';
    if (!ALIGNS.includes(align)) throw new Error(`align must be one of ${ALIGNS.join(', ')}`);
    const ts = this.now();
    this.db.prepare(`INSERT INTO aggregates (id, name, source_entity_id, stat, window_h, align, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, source_entity_id = excluded.source_entity_id, stat = excluded.stat,
      window_h = excluded.window_h, align = excluded.align, updated_at = excluded.updated_at`)
      .run(a.id, a.name.trim(), a.sourceEntityId, a.stat, windowH, align, ts, ts);
    this.refresh();
    return this.get(a.id);
  }

  delete(id) {
    this.db.prepare('DELETE FROM aggregates WHERE id = ?').run(id);
    this.refresh();
  }

  // recomputes every aggregate and publishes them all
  refresh() {
    const items = this._rows().map((r) => {
      const src = this.registry.get(r.source_entity_id);
      const value = this._value(r);
      return {
        deviceId: r.id, channelIndex: 0, field: 'value', capability: 'aggregate', name: r.name,
        roomId: src ? src.roomId : null, room: src ? src.room : '', unit: this._unit(r),
        value, attrs: { stat: r.stat, align: r.align }, available: this.recorder.state === 'ok' && value !== null,
      };
    });
    this.publish(items, { full: true });
  }

  start() {
    this.refresh();
    const safe = () => { try { this.refresh(); } catch (err) { this.log(`Aggregate refresh failed: ${err.message}`, 'err'); } };
    this.timer = setInterval(safe, REFRESH_MS);
    this.timer.unref();
    if (this.recorder.bus) this.recorder.bus.on('history.maintenance', safe);
  }

  stop() { clearInterval(this.timer); this.timer = null; }
}

module.exports = { Aggregates, ALIGNS, unitFor };
