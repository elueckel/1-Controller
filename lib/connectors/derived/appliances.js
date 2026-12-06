'use strict';

const { FinishDetector, STATE } = require('./FinishDetector');
const {
  createRecording, addSample, analyze, formatDuration, hasStarted, isExpired, isWaitExpired, remainingMs, waitRemainingMs,
} = require('./Calibration');

const { t } = require('../../core/i18n');

const TICK_MS = 20000;

// Limit against an ever-growing list in a UI without search/pagination.
const MAX_ROWS = 5;

const DEFAULTS = { powerThresholdW: 8, minRuntimeMinutes: 2, finishDelayMinutes: 5 };

const LIMITS = {
  powerThresholdW: { min: 0.5, max: 3000 },
  minRuntimeMinutes: { min: 0, max: 240 },
  finishDelayMinutes: { min: 1, max: 240 },
};

function clampNumber(value, fallback, { min, max }) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// Derived entities: one `appliance` entity per row, computed from a power entity.
// Detector and recording state are memory only; a restart goes back to idle.
class Appliances {
  constructor({ db, registry, publish, log = () => {}, now = Date.now }) {
    Object.assign(this, { db, registry, publish, log, now });
    this.detectors = new Map();    // id -> FinishDetector
    this.calibrations = new Map(); // id -> {recording, result, reason}
    this.timer = null;
    // a recording lives in memory only: a row left on `calibrating` has none after a restart
    const n = db.prepare(`UPDATE appliances SET status = CASE WHEN learned IS NOT NULL THEN 'active' ELSE 'new' END WHERE status = 'calibrating'`).run().changes;
    if (n) log(`${n} appliance calibration(s) without a recording reset`, 'warn');
  }

  _rows() { return this.db.prepare('SELECT * FROM appliances ORDER BY created_at, id').all(); }

  // One place for the user-facing stage/reason so the entity attrs and the list agree.
  _view(r, now) {
    if (r.status === 'new') return { stage: 'idle', reason: 'notSetUp', durationMs: 0, finishInMs: null };
    if (r.status === 'calibrating') return { stage: 'idle', reason: 'calibrating', durationMs: 0, finishInMs: null };
    const d = this.detectors.get(r.id);
    if (!d) return { stage: 'idle', reason: this._reading(r) === null ? 'noReading' : 'waiting', durationMs: 0, finishInMs: null };
    const v = d.describe(now);
    return this._reading(r) === null ? { ...v, reason: 'noReading' } : v;
  }

  _item(r) {
    const now = this.now();
    const v = this._view(r, now);
    const w = this._reading(r);
    const entityId = this.registry.idFor('derived', r.id, 0, 'state');
    const st = entityId && this.registry.getState(entityId);
    const d = this.detectors.get(r.id);
    return {
      id: r.id, name: r.name, powerEntityId: r.power_entity_id, status: r.status,
      powerThresholdW: r.power_threshold_w, minRuntimeMinutes: r.min_runtime_min, finishDelayMinutes: r.finish_delay_min,
      learned: r.learned ? JSON.parse(r.learned) : null,
      entityId, state: st && st.value !== undefined ? st.value : 'idle',
      runtimeMin: d ? Math.round(d.runtimeMs / 60000) : 0,
      stage: v.stage, reason: v.reason, durationMin: Math.round(v.durationMs / 60000),
      finishInMin: v.reason === 'pause' ? Math.round(v.finishInMs / 60000) : null,
      powerW: w,
      calibration: this.calibration(r.id),
    };
  }

  list() { return this._rows().map((r) => this._item(r)); }

  get(id) {
    const r = this.db.prepare('SELECT * FROM appliances WHERE id = ?').get(id);
    return r ? this._item(r) : null;
  }

  save(a) {
    const power = this.registry.get(a.powerEntityId);
    if (!power) throw new Error('unknown power entity');
    if (power.capability !== 'power') throw new Error('entity is not a power entity');
    if (typeof a.name !== 'string' || !a.name.trim()) throw new Error('name is required');
    const t = (k) => clampNumber(a[k], DEFAULTS[k], LIMITS[k]);
    const ts = this.now();
    const cur = this.db.prepare('SELECT id FROM appliances WHERE id = ?').get(a.id);
    if (cur) {
      this.db.prepare('UPDATE appliances SET name=?, power_entity_id=?, power_threshold_w=?, min_runtime_min=?, finish_delay_min=?, updated_at=? WHERE id=?')
        .run(a.name.trim(), a.powerEntityId, t('powerThresholdW'), t('minRuntimeMinutes'), t('finishDelayMinutes'), ts, a.id);
    } else {
      if (this._rows().length >= MAX_ROWS) throw new Error(`at most ${MAX_ROWS} appliances`);
      this.db.prepare('INSERT INTO appliances (id, name, power_entity_id, power_threshold_w, min_runtime_min, finish_delay_min, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(a.id, a.name.trim(), a.powerEntityId, t('powerThresholdW'), t('minRuntimeMinutes'), t('finishDelayMinutes'), ts, ts);
    }
    this._publish();
    return this.get(a.id);
  }

  delete(id) {
    this.db.prepare('DELETE FROM appliances WHERE id = ?').run(id);
    this.detectors.delete(id);
    this.calibrations.delete(id);
    this._publish();
  }

  _detector(r) {
    const th = { powerThresholdW: r.power_threshold_w, minRuntimeMinutes: r.min_runtime_min, finishDelayMinutes: r.finish_delay_min };
    let d = this.detectors.get(r.id);
    if (!d) { d = new FinishDetector(th); this.detectors.set(r.id, d); } else d.configure(th);
    return d;
  }

  _publish() {
    const items = this._rows().map((r) => {
      const power = this.registry.get(r.power_entity_id);
      const ps = power && this.registry.getState(r.power_entity_id);
      const d = this.detectors.get(r.id);
      const v = this._view(r, this.now());
      return {
        deviceId: r.id, channelIndex: 0, field: 'state', capability: 'appliance', name: r.name,
        roomId: power ? power.roomId : null, room: power ? power.room : '', unit: '',
        value: r.status === 'active' && d ? d.state.toLowerCase() : 'idle',
        attrs: {
          status: r.status, stage: v.stage, reason: v.reason,
          runtimeMin: d ? Math.round(d.runtimeMs / 60000) : 0, durationMin: Math.round(v.durationMs / 60000),
        },
        available: Boolean(ps && ps.available),
      };
    });
    this.publish(items, { full: true });
  }

  _setStatus(id, status) { this.db.prepare('UPDATE appliances SET status = ?, updated_at = ? WHERE id = ?').run(status, this.now(), id); }

  _reading(r) {
    const s = this.registry.getState(r.power_entity_id);
    return s && s.available && typeof s.value === 'number' ? s.value : null;
  }

  _finishCalibration(id, reason) {
    const c = this.calibrations.get(id);
    if (!c || c.result !== undefined) return;
    c.result = analyze(c.recording);
    c.reason = reason;
    this.log(`Appliance ${id}: calibration evaluated (${reason}), ${c.result ? 'suggestion available' : 'no run detected'}`);
  }

  startCalibration(id) {
    const r = this.db.prepare('SELECT * FROM appliances WHERE id = ?').get(id);
    if (!r) throw new Error('not found');
    const now = this.now();
    const recording = createRecording(now);
    const w = this._reading(r);
    if (w !== null) addSample(recording, w, now); // idle power even before the next tick
    this.calibrations.set(id, { recording, result: undefined });
    this._setStatus(id, 'calibrating');
    this._publish();
  }

  evaluateCalibration(id) { this._finishCalibration(id, 'manual'); }

  applyCalibration(id, values) {
    const r = this.db.prepare('SELECT * FROM appliances WHERE id = ?').get(id);
    if (!r) throw new Error('not found');
    const c = this.calibrations.get(id);
    const res = c && c.result;
    const v = {
      powerThresholdW: clampNumber(values.powerThresholdW, r.power_threshold_w, LIMITS.powerThresholdW),
      minRuntimeMinutes: clampNumber(values.minRuntimeMinutes, r.min_runtime_min, LIMITS.minRuntimeMinutes),
      finishDelayMinutes: clampNumber(values.finishDelayMinutes, r.finish_delay_min, LIMITS.finishDelayMinutes),
    };
    const learned = res
      ? JSON.stringify({ idlePowerW: res.idlePowerW, longestPauseMinutes: res.longestPauseMinutes, runtimeMinutes: res.runtimeMinutes, thresholdW: v.powerThresholdW, at: this.now() })
      : r.learned;
    this.calibrations.delete(id);
    this.db.prepare(`UPDATE appliances SET status='active', power_threshold_w=?, min_runtime_min=?, finish_delay_min=?, learned=?, updated_at=? WHERE id=?`)
      .run(v.powerThresholdW, v.minRuntimeMinutes, v.finishDelayMinutes, learned, this.now(), id);
    const d = this.detectors.get(id);
    if (d) d.reset();
    this._publish();
  }

  cancelCalibration(id) {
    this.calibrations.delete(id);
    this.db.prepare(`UPDATE appliances SET status = CASE WHEN learned IS NOT NULL THEN 'active' ELSE 'new' END WHERE id = ? AND status = 'calibrating'`).run(id);
    this._publish();
  }

  calibration(id) {
    const c = this.calibrations.get(id);
    if (!c) return null;
    const now = this.now();
    return {
      started: hasStarted(c.recording), remainingMs: remainingMs(c.recording, now), waitRemainingMs: waitRemainingMs(c.recording, now),
      hasResult: c.result !== undefined, result: c.result === undefined ? null : c.result, reason: c.reason || null,
      sampleCount: c.recording.samples.length,
    };
  }

  curve(id) {
    const c = this.calibrations.get(id);
    return c ? c.recording.samples.slice() : [];
  }

  reset(id) {
    const d = this.detectors.get(id);
    if (d) d.reset();
    this._publish();
  }

  tick(now = this.now()) {
    for (const r of this._rows()) {
      const w = this._reading(r);
      const c = this.calibrations.get(r.id);
      if (r.status === 'calibrating' && c && c.result === undefined) {
        if (w !== null) addSample(c.recording, w, now);
        if (isExpired(c.recording, now)) this._finishCalibration(r.id, 'timeLimit');
        else if (isWaitExpired(c.recording, now)) this._finishCalibration(r.id, 'noStart');
      }
      const d = this._detector(r);
      if (w !== null && r.status === 'active') d.update(w, now);
    }
    this._publish();
  }

  start() {
    this._publish();
    this.timer = setInterval(() => {
      try { this.tick(); } catch (err) { this.log(`Appliance tick failed: ${err.message}`, 'err'); }
    }, TICK_MS);
    this.timer.unref();
  }

  stop() { clearInterval(this.timer); this.timer = null; }
}

// Pure sentence for the UI/notifications; minutes come from Calibration.formatDuration.
function statusText(item, lang) {
  const params = { min: formatDuration((item.finishInMin || 0) * 60000), duration: formatDuration((item.durationMin || 0) * 60000) };
  return `${t(lang, `appliances.stage.${item.stage}`)}: ${t(lang, `appliances.reason.${item.reason}`, params)}`;
}

module.exports = { Appliances, statusText, STATE, MAX_ROWS, DEFAULTS, LIMITS, clampNumber };
