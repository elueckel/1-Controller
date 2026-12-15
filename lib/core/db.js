'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

// Append-only: a shipped migration is never edited, a new one is added.
const MIGRATIONS = [
  `CREATE TABLE entities (
    id TEXT PRIMARY KEY,
    connector TEXT NOT NULL,
    device_id TEXT NOT NULL,
    channel_index INTEGER NOT NULL,
    field TEXT NOT NULL,
    capability TEXT NOT NULL,
    name TEXT NOT NULL,
    alias TEXT,
    room_id TEXT,
    room TEXT NOT NULL DEFAULT '',
    unit TEXT NOT NULL DEFAULT '',
    present INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (connector, device_id, channel_index, field)
  )`,
  `CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE leases (entity_id TEXT PRIMARY KEY, source TEXT NOT NULL, actor TEXT, priority INTEGER NOT NULL, until INTEGER, reason TEXT NOT NULL DEFAULT '', correlation_id TEXT, created_at INTEGER NOT NULL);
  CREATE TABLE command_log (id TEXT PRIMARY KEY, entity_id TEXT NOT NULL, source TEXT NOT NULL, actor TEXT, priority INTEGER NOT NULL, target TEXT, status TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', path TEXT, created_at INTEGER NOT NULL, acked_at INTEGER, echo_at INTEGER);
  CREATE INDEX command_log_created ON command_log(created_at);
  CREATE INDEX command_log_entity ON command_log(entity_id, created_at);`,
  `CREATE TABLE variables (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, value TEXT, updated INTEGER);
  CREATE TABLE entity_groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, members TEXT NOT NULL);
  CREATE TABLE time_profiles (id TEXT PRIMARY KEY, name TEXT NOT NULL, json TEXT NOT NULL);
  CREATE TABLE calendar_events (id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL DEFAULT '', start_date TEXT NOT NULL, end_date TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'manual');
  CREATE TABLE push_users (id TEXT PRIMARY KEY, name TEXT NOT NULL, key TEXT NOT NULL);
  CREATE TABLE push_groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, members TEXT NOT NULL);`,
  `CREATE TABLE rules (id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL DEFAULT 0, schema_version INTEGER NOT NULL, json TEXT NOT NULL, last_fired INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  CREATE TABLE rule_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, rule_id TEXT, rule_name TEXT, verdict TEXT NOT NULL, message TEXT NOT NULL, detail TEXT, trace TEXT);
  CREATE INDEX rule_log_ts ON rule_log(ts);
  CREATE INDEX rule_log_rule ON rule_log(rule_id, ts);
  CREATE TABLE once_fired (rule_id TEXT NOT NULL, trigger_index INTEGER NOT NULL, fired_at INTEGER NOT NULL, PRIMARY KEY (rule_id, trigger_index));
  CREATE TABLE pending_jobs (id TEXT PRIMARY KEY, rule_id TEXT NOT NULL, due_at INTEGER NOT NULL, action TEXT NOT NULL, recheck TEXT, created_at INTEGER NOT NULL);
  CREATE INDEX pending_jobs_due ON pending_jobs(due_at);`,
  `CREATE TABLE appliances (id TEXT PRIMARY KEY, name TEXT NOT NULL, power_entity_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'new', power_threshold_w REAL NOT NULL DEFAULT 8, min_runtime_min REAL NOT NULL DEFAULT 2, finish_delay_min REAL NOT NULL DEFAULT 5, learned TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`,
  `CREATE TABLE shelly_devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, host TEXT NOT NULL, kind TEXT NOT NULL, channels INTEGER NOT NULL DEFAULT 1, password TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, room TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`,
  `CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('admin','user','guest')), pin_hash TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  CREATE UNIQUE INDEX users_name ON users(name COLLATE NOCASE);
  CREATE TABLE user_tokens (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('session','api')), token_hash TEXT NOT NULL UNIQUE, label TEXT NOT NULL DEFAULT '', scopes TEXT NOT NULL, created_at INTEGER NOT NULL, last_used INTEGER, expires_at INTEGER);
  CREATE INDEX user_tokens_user ON user_tokens(user_id);
  CREATE TABLE user_views (user_id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL);
  CREATE TABLE panels (id TEXT PRIMARY KEY, name TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0, draft TEXT NOT NULL, published TEXT, published_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`,
  `CREATE TABLE recorded_entities (entity_id TEXT PRIMARY KEY, mode TEXT NOT NULL DEFAULT 'on-change' CHECK (mode IN ('on-change','interval')), interval_s INTEGER NOT NULL DEFAULT 60 CHECK (interval_s BETWEEN 10 AND 3600), retention TEXT NOT NULL DEFAULT 'standard', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  CREATE TABLE aggregates (id TEXT PRIMARY KEY, name TEXT NOT NULL, source_entity_id TEXT NOT NULL, stat TEXT NOT NULL CHECK (stat IN ('min','max','avg','delta','integral')), window_h INTEGER NOT NULL DEFAULT 24, align TEXT NOT NULL DEFAULT 'rolling' CHECK (align IN ('rolling','today','yesterday')), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`,
  `CREATE TABLE climate_zones (id TEXT PRIMARY KEY, name TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0, json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  CREATE TABLE climate_zone_state (zone_id TEXT PRIMARY KEY, last_target REAL, last_sent_at INTEGER, status TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL);`,
  `CREATE TABLE ai_drafts (id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('rule','scene','panel')), source TEXT NOT NULL CHECK (source IN ('paste','provider','request')), status TEXT NOT NULL CHECK (status IN ('requested','pending','invalid','approved','rejected')), prompt TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '', json TEXT, raw TEXT, errors TEXT NOT NULL DEFAULT '[]', result_id TEXT, created_at INTEGER NOT NULL, decided_at INTEGER, decided_by TEXT);
  CREATE INDEX ai_drafts_created ON ai_drafts(created_at);
  CREATE TABLE ai_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, draft_id TEXT, event TEXT NOT NULL, actor TEXT NOT NULL, result TEXT NOT NULL, prompt_hash TEXT, catalogue_hash TEXT, catalogue_bytes INTEGER, model TEXT, provider_host TEXT, duration_ms INTEGER, response_bytes INTEGER, detail TEXT);
  CREATE INDEX ai_audit_ts ON ai_audit(ts);
  CREATE INDEX ai_audit_event ON ai_audit(event, ts);`,
  `CREATE TABLE push_subscriptions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_id TEXT, endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL, label TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, last_ok INTEGER, last_error TEXT, last_error_at INTEGER);
  CREATE INDEX push_subscriptions_user ON push_subscriptions(user_id);
  CREATE INDEX push_subscriptions_token ON push_subscriptions(token_id);
  ALTER TABLE push_users ADD COLUMN user_id TEXT;
  CREATE UNIQUE INDEX push_users_user ON push_users(user_id) WHERE user_id IS NOT NULL;`,
  // 12: rule_log filtered by verdict (error badge, climate pause lookup 'fired' per rule) no longer scans/sorts by ts alone
  `CREATE INDEX rule_log_rule_verdict ON rule_log(rule_id, verdict, ts);
  CREATE INDEX rule_log_verdict ON rule_log(verdict, ts);`,
  // 13: AI call accounting and saved rule test cases
  `ALTER TABLE ai_audit ADD COLUMN feature TEXT;
  ALTER TABLE ai_audit ADD COLUMN request_bytes INTEGER;
  ALTER TABLE ai_audit ADD COLUMN prompt_tokens INTEGER;
  ALTER TABLE ai_audit ADD COLUMN completion_tokens INTEGER;
  CREATE INDEX ai_audit_actor ON ai_audit(actor, event, ts);
  CREATE TABLE rule_tests (id TEXT PRIMARY KEY, rule_id TEXT NOT NULL, name TEXT NOT NULL, input TEXT NOT NULL, expect TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','ai')), created_at INTEGER NOT NULL);
  CREATE INDEX rule_tests_rule ON rule_tests(rule_id, created_at);`,
  // 14: optional per-user language override (NULL = household language, settings row `ui`)
  `ALTER TABLE users ADD COLUMN lang TEXT;`,
  // 15: events log + alert ack/snooze state (command_log_created already exists from migration 1)
  `CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, level TEXT NOT NULL CHECK (level IN ('info','warn','err')), code TEXT, params TEXT, text TEXT NOT NULL DEFAULT '');
  CREATE INDEX events_ts ON events(ts);
  CREATE TABLE alert_state (key TEXT PRIMARY KEY, first_seen INTEGER NOT NULL, acked_at INTEGER, snoozed_until INTEGER, by TEXT);`,
  // 16: per-user message inbox (copies of pushes sent to app users); rows are private, see docs/emails.md
  `CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, ts INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'message', title TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', link TEXT, read_at INTEGER);
  CREATE INDEX messages_user_ts ON messages(user_id, ts);
  CREATE INDEX messages_ts ON messages(ts);`,
  // 17: external user port: per-user password (first sign-in on a device), realm of a session (int = LAN port, ext = external port),
  // remembered devices (only the sha256 of the device token is stored) and the sign-in attack log
  `ALTER TABLE users ADD COLUMN password_hash TEXT;
  ALTER TABLE user_tokens ADD COLUMN realm TEXT NOT NULL DEFAULT 'int';
  CREATE TABLE user_devices (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, label TEXT NOT NULL DEFAULT '', fails INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_used INTEGER, expires_at INTEGER NOT NULL);
  CREATE INDEX user_devices_user ON user_devices(user_id);
  CREATE TABLE auth_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, ip TEXT NOT NULL, port INTEGER, event TEXT NOT NULL, reason TEXT, until INTEGER, user_id TEXT);
  CREATE INDEX auth_log_ts ON auth_log(ts);
  CREATE INDEX auth_log_ip_ts ON auth_log(ip, ts);`,
  // 18: external sessions remember the device they came from (revoking a device ends them); auth_log (event, ts) for the ban/count queries
  `ALTER TABLE user_tokens ADD COLUMN device_id TEXT;
  CREATE INDEX user_tokens_device ON user_tokens(device_id);
  CREATE INDEX auth_log_event_ts ON auth_log(event, ts);`,
  // 19: Face ID sign-in on the external port: per-person grant (off by default); a passkey session keeps the public session key (JWK, not a secret) that signs its writes
  `ALTER TABLE users ADD COLUMN ext_passkey INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE user_tokens ADD COLUMN pubkey TEXT;`,
  // 20: command_log.hint: display-only guess on 'manual' rows (Hue scene / group command), never read by leases or echo matching
  `ALTER TABLE command_log ADD COLUMN hint TEXT;`,
  // 21: entity_groups.source: manual (made by hand) | hueZone (mirrored from the Hue bridge, read-only, see Groups.syncHue)
  `ALTER TABLE entity_groups ADD COLUMN source TEXT NOT NULL DEFAULT 'manual';`,
  // 22: messages.expires_at: absolute ms after which a temporary inbox row is gone (NULL = normal message); set on insert, so a changed setting only affects new rows
  `ALTER TABLE messages ADD COLUMN expires_at INTEGER;`,
  // 23: energy costs (lib/history/costs.js): series keys, 15-min slots (Wh, quality bits), per-day results (ct gross, REAL)
  `CREATE TABLE energy_series (id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
   CREATE TABLE energy_slot (series_id INTEGER NOT NULL, t INTEGER NOT NULL, wh REAL NOT NULL, q INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (series_id, t)) WITHOUT ROWID;
   CREATE TABLE energy_day (series_id INTEGER NOT NULL, day INTEGER NOT NULL, wh REAL NOT NULL, ct REAL, ct_real REAL, z TEXT, q INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (series_id, day)) WITHOUT ROWID;`,
  // 24: imported energy and exchange prices (lib/history/importStore.js): own tables, never the measured slots; undo deletes only rows of that import
  `CREATE TABLE energy_import (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL CHECK (kind IN ('energy','price')), target TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', sha256 TEXT, state TEXT NOT NULL CHECK (state IN ('open','done')), prefer INTEGER NOT NULL DEFAULT 0, opts TEXT NOT NULL DEFAULT '{}', rows INTEGER NOT NULL DEFAULT 0, rejected INTEGER NOT NULL DEFAULT 0, first_t INTEGER, last_t INTEGER, sum REAL, created_at INTEGER NOT NULL, done_at INTEGER);
   CREATE TABLE import_slot (series_id INTEGER NOT NULL, t INTEGER NOT NULL, v REAL NOT NULL, import_id INTEGER NOT NULL, PRIMARY KEY (series_id, t)) WITHOUT ROWID;
   CREATE INDEX import_slot_import ON import_slot (import_id);
   CREATE TABLE price_slot (t INTEGER PRIMARY KEY, ct REAL NOT NULL, imp INTEGER);
   CREATE INDEX price_slot_imp ON price_slot (imp) WHERE imp IS NOT NULL;`,
  // 25: battery pool and comparison tariff (P4): extra money columns per day and the pool state at the end of every local day (Wh by origin, cost basis and feed-in value in ct)
  `ALTER TABLE energy_day ADD COLUMN ct_pool REAL;
   ALTER TABLE energy_day ADD COLUMN ct_pool_pv REAL;
   ALTER TABLE energy_day ADD COLUMN ct_cmp REAL;
   ALTER TABLE energy_day ADD COLUMN ct_cmp_pool REAL;
   CREATE TABLE energy_pool (day INTEGER PRIMARY KEY, pv REAL NOT NULL, grid REAL NOT NULL, unk REAL NOT NULL, ct REAL NOT NULL, pv_ct REAL NOT NULL, ct_cmp REAL, pv_ct_cmp REAL);`,
  // 26: battery discharge at the buy price, split by origin of the stored energy (lib/history/costs.js): "saved by the sun" and "saved by smart charging"
  `ALTER TABLE energy_day ADD COLUMN ct_bat_sun REAL;
   ALTER TABLE energy_day ADD COLUMN ct_bat_grid REAL;`,
  // 27: energy_day.ct_shift: energy at the day's average buy price minus its cost at the slot price (time shift; the dashboard reads it on flow:gridToHome only)
  `ALTER TABLE energy_day ADD COLUMN ct_shift REAL;`,
  // 28: user_tokens.via: where an API token was created (NULL = at home; 'external' | 'tunnel'); only tokens made outside work outside (owner decision 2026-12-10)
  `ALTER TABLE user_tokens ADD COLUMN via TEXT;`,
  // 29: the MAC addresses of a person's devices for presence detection (JSON list; deleted with the person)
  `ALTER TABLE users ADD COLUMN presence_macs TEXT NOT NULL DEFAULT '[]';`,
  // 30: per-person departure delay in minutes for presence detection (NULL = the global setting)
  `ALTER TABLE users ADD COLUMN presence_depart_min INTEGER;`,
  // 31: the Fritzbox device names of a person's devices for presence detection (JSON list; deleted with the person)
  `ALTER TABLE users ADD COLUMN presence_names TEXT NOT NULL DEFAULT '[]';`,
];

function migrate(db, migrations = MIGRATIONS) {
  const cur = db.prepare('PRAGMA user_version').get().user_version;
  if (cur > migrations.length) throw new Error('database is newer than this module');
  for (let i = cur; i < migrations.length; i++) {
    db.exec('BEGIN');
    try {
      db.exec(migrations[i]);
      db.exec(`PRAGMA user_version = ${i + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch (_) { /* nothing open */ }
      throw new Error(`migration ${i + 1} failed: ${err.message}`);
    }
  }
  return migrations.length;
}

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  migrate(db);
  return db;
}

function getSetting(db, key, fallback) {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return r ? JSON.parse(r.value) : fallback;
}

function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value));
}

// In-memory stand-in when the real file will not open. Admin auth must not fail open: carry the stored
// auth row over (read-only, no migration), and if the file exists but cannot be read, lock the admin.
function openFallbackDb(file) {
  const mem = openDb(':memory:');
  if (!fs.existsSync(file)) return mem;
  let src;
  try {
    src = new DatabaseSync(file, { readOnly: true });
    const r = src.prepare("SELECT value FROM settings WHERE key = 'auth'").get();
    if (r) setSetting(mem, 'auth', JSON.parse(r.value));
  } catch (_) {
    setSetting(mem, 'auth', { mode: 'locked' });
  } finally {
    try { if (src) src.close(); } catch (_) { /* already closed */ }
  }
  return mem;
}

module.exports = { openFallbackDb, getSetting, setSetting, openDb, migrate, MIGRATIONS };
