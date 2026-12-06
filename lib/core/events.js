'use strict';
// Persistent event log. Callers pass codes and non-secret params ONLY: never tokens, PINs, passwords or keys.
const DEDUPE_MS = 60000;
const LEVELS = ['info', 'warn', 'err'];

class Events {
  constructor({ db, now = Date.now }) {
    Object.assign(this, { db, now });
    this.recent = new Map(); // dedupe key -> last stored ts
  }

  add({ level = 'info', code = null, params, text = '' } = {}) {
    try {
      if (!LEVELS.includes(level)) level = 'info';
      text = String(text).slice(0, 500);
      const ts = this.now();
      const key = `${level}\n${code}\n${text}`;
      const last = this.recent.get(key);
      if (last !== undefined && ts - last < DEDUPE_MS) return false;
      let p = null;
      if (params !== undefined && params !== null) {
        const j = JSON.stringify(params);
        if (j !== undefined && Buffer.byteLength(j) <= 2048) p = j;
      }
      this.db.prepare('INSERT INTO events (ts, level, code, params, text) VALUES (?,?,?,?,?)').run(ts, level, code, p, text);
      this.recent.set(key, ts);
      // ponytail: prune by age on overflow; a burst of >500 distinct keys within 60 s keeps them all until the next add
      if (this.recent.size > 500) for (const [k, t] of this.recent) if (ts - t >= DEDUPE_MS) this.recent.delete(k);
      return true;
    } catch { return false; }
  }

  purge(days) {
    if (!Number.isInteger(days) || days <= 0) return 0;
    return Number(this.db.prepare('DELETE FROM events WHERE ts < ?').run(this.now() - days * 86400000).changes);
  }

  clear() {
    this.recent.clear();
    return Number(this.db.prepare('DELETE FROM events').run().changes);
  }
}

module.exports = { Events };
