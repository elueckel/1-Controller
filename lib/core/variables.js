'use strict';

// Values are stored as text and read back in the declared type.
function rowToVariable(row) {
  let value = row.value;
  if (row.type === 'number') value = row.value === '' ? 0 : Number(String(row.value).replace(',', '.'));
  else if (row.type === 'boolean') value = row.value === 'true' || row.value === '1';
  return { id: row.id, name: row.name, type: row.type, value, raw: row.value, updated: row.updated };
}

const raw = (v) => (v === undefined || v === null ? '' : String(v));

class Variables {
  constructor({ db, bus }) {
    this.db = db;
    this.bus = bus;
    this._values = null; // values() cache; dropped by save/setValue/delete
  }

  list() {
    return this.db.prepare('SELECT * FROM variables ORDER BY name').all().map(rowToVariable);
  }

  get(id) {
    const row = this.db.prepare('SELECT * FROM variables WHERE id=?').get(id);
    return row ? rowToVariable(row) : null;
  }

  save(v) {
    const exists = this.db.prepare('SELECT 1 FROM variables WHERE id=?').get(v.id);
    if (exists) {
      this.db.prepare('UPDATE variables SET name=?, type=?, value=?, updated=? WHERE id=?')
        .run(v.name, v.type, raw(v.value), Date.now(), v.id);
    } else {
      this.db.prepare('INSERT INTO variables (id,name,type,value,updated) VALUES (?,?,?,?,?)')
        .run(v.id, v.name, v.type, raw(v.value), Date.now());
    }
    this._values = null;
    return this.get(v.id);
  }

  setValue(id, value) {
    const prev = this.get(id);
    this.db.prepare('UPDATE variables SET value=?, updated=? WHERE id=?').run(raw(value), Date.now(), id);
    this._values = null;
    const cur = this.get(id);
    if (cur && this.bus) this.bus.emit('variable.changed', { id, value: cur.value, prev: prev ? prev.value : null });
    return cur;
  }

  delete(id) {
    this.db.prepare('DELETE FROM variables WHERE id=?').run(id);
    this._values = null;
  }

  // id -> typed value (a copy of the cache)
  values() {
    if (!this._values) {
      const out = {};
      this.list().forEach((v) => { out[v.id] = v.value; });
      this._values = out;
    }
    return { ...this._values };
  }
}

class Groups {
  constructor({ db, registry }) {
    this.db = db;
    this.registry = registry;
  }

  list() {
    return this.db.prepare('SELECT * FROM entity_groups ORDER BY name').all()
      .map((r) => ({ id: r.id, name: r.name, kind: r.kind, members: JSON.parse(r.members), ...(r.source && r.source !== 'manual' ? { source: r.source } : {}) })); // source only on automatic rows
  }

  get(id) { return this.list().find((g) => g.id === id) || null; }

  save({ id, name, kind, members }) {
    for (const m of members) {
      const e = this.registry.get(m);
      if (!e) throw new Error(`unknown entity ${m}`);
      if (e.capability !== kind) throw new Error(`entity ${m} is ${e.capability}, not ${kind}`);
    }
    const body = JSON.stringify(members);
    const exists = this.db.prepare('SELECT source FROM entity_groups WHERE id=?').get(id);
    if (exists && exists.source !== 'manual') throw new Error('automatic group');
    if (exists) this.db.prepare('UPDATE entity_groups SET name=?, kind=?, members=? WHERE id=?').run(name, kind, body, id);
    else this.db.prepare('INSERT INTO entity_groups (id,name,kind,members) VALUES (?,?,?,?)').run(id, name, kind, body);
    return this.get(id);
  }

  delete(id) { this.db.prepare('DELETE FROM entity_groups WHERE id=?').run(id); }

  // Mirrors Hue zones (mapping.zoneLights) as read-only groups 'hue-<rid>'. Called after every Hue publish, from the cache.
  // ponytail: kind = weakest capability all members share, so every action the validator allows on the group works on each lamp
  // (all colour -> colour; no plain switch among them -> dimmer; otherwise switch). Never touches manual rows.
  syncHue(zones) {
    const next = [];
    for (const z of Array.isArray(zones) ? zones : []) {
      if (!z || typeof z.rid !== 'string') continue;
      const caps = [];
      const members = [];
      for (const rid of Array.isArray(z.lights) ? z.lights : []) {
        const e = this.registry.get(this.registry.idFor('hue', rid, 0, 'light'));
        if (!e || !e.present || e.connector !== 'hue' || !['switch', 'dimmer', 'colour'].includes(e.capability) || members.includes(e.id)) continue;
        members.push(e.id);
        caps.push(e.capability);
      }
      const kind = caps.length && caps.every((c) => c === 'colour') ? 'colour' : caps.includes('switch') ? 'switch' : 'dimmer';
      next.push({ id: `hue-${z.rid}`, name: String(z.name || z.rid).slice(0, 80), kind, members });
    }
    const key = JSON.stringify(next);
    if (key === this._hueLast) return;
    const rows = new Map(this.db.prepare("SELECT id, name, kind, members FROM entity_groups WHERE source='hueZone'").all().map((r) => [r.id, r]));
    this.db.exec('BEGIN');
    try {
      for (const g of next) {
        const cur = rows.get(g.id);
        rows.delete(g.id);
        if (cur) {
          if (g.members.length) this.db.prepare('UPDATE entity_groups SET name=?, kind=?, members=? WHERE id=?').run(g.name, g.kind, JSON.stringify(g.members), g.id);
          else this.db.prepare("UPDATE entity_groups SET members='[]' WHERE id=?").run(g.id); // name and kind stay: rules still point at it
        } else if (g.members.length && !this.db.prepare('SELECT 1 FROM entity_groups WHERE id=?').get(g.id)) {
          this.db.prepare("INSERT INTO entity_groups (id,name,kind,members,source) VALUES (?,?,?,?,'hueZone')").run(g.id, g.name, g.kind, JSON.stringify(g.members));
        }
      }
      for (const id of rows.keys()) this.db.prepare("UPDATE entity_groups SET members='[]' WHERE id=?").run(id); // zone gone
      this.db.exec('COMMIT');
    } catch (err) { this.db.exec('ROLLBACK'); throw err; }
    this._hueLast = key;
  }
}

// kinds a group may have (no lock: one action must never unlock several doors)
const GROUP_KINDS = ['switch', 'dimmer', 'colour', 'shutter', 'setpoint'];

module.exports = { Variables, Groups, GROUP_KINDS };
