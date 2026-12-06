'use strict';

// POST /api/v1/rules/import-legacy-db: the old Advanced Rules database (.db) straight from the /migrate page.
// A raw route (own body, own auth, before the 64 KB read) like the backup upload; octet-stream only, so a form post from
// another site cannot reach it. The upload is untrusted: it lands in a fresh temp dir (never DATA_DIR), is checked for the
// SQLite magic, read read-only with fixed SELECTs (readLegacyDb) and deleted again, whatever happens.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { createLegacyImporter, readLegacyDb, GLOBAL_NOTES } = require('../rules/legacyImport');

const MAGIC = Buffer.from('SQLite format 3\0');
const BATCH = 200;
const ROUTE = '/api/v1/rules/import-legacy-db';

function createLegacyUploadRoutes({ auth, store, registry, variables, groups, calendar, notify, maxBytes = 16 * 1024 * 1024, tmpRoot = os.tmpdir() }) {
  const importer = createLegacyImporter({ registry, variables, groups, calendar, notify, store });

  return async function legacyUploadRoute(req, res, url) {
    if (url !== ROUTE) return false;
    const send = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...([401, 413, 415].includes(status) ? { Connection: 'close' } : {}) });
      res.end(JSON.stringify(obj));
    };
    if (req.method !== 'POST') { send(405, { error: 'POST only' }); return true; }
    if (!auth.allowed(req)) { send(401, { error: 'login required' }); return true; }
    if (!/^application\/octet-stream\b/i.test(req.headers['content-type'] || '')) { send(415, { error: 'Content-Type must be application/octet-stream' }); return true; }
    if (Number(req.headers['content-length']) > maxBytes) { send(413, { error: 'file too large', code: 'legacy.tooLarge' }); return true; }

    let dir;
    try {
      dir = fs.mkdtempSync(path.join(tmpRoot, 'ac-legacy-'));
      const file = path.join(dir, 'old.db');
      let n = 0;
      const cap = new Transform({ transform(chunk, enc, cb) { n += chunk.length; cb(n > maxBytes ? Object.assign(new Error('file too large'), { status: 413, code: 'legacy.tooLarge' }) : null, chunk); } });
      await pipeline(req, cap, fs.createWriteStream(file, { flags: 'wx', mode: 0o600 }));
      const head = Buffer.alloc(MAGIC.length);
      const fd = fs.openSync(file, 'r');
      try { fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
      if (!head.equals(MAGIC)) throw Object.assign(new Error('This is not an SQLite database'), { status: 400, code: 'legacy.notSqlite' });

      const d = readLegacyDb(file);
      const first = importer.importLegacy({ variables: d.variables, groups: d.groups, timeProfiles: d.timeProfiles, calendarEvents: d.calendarEvents, rules: d.rules.slice(0, BATCH) });
      const rules = [...first.rules];
      for (let i = BATCH; i < d.rules.length; i += BATCH) {
        await new Promise((r) => setImmediate(r)); // let other requests through between batches
        rules.push(...importer.importLegacy({ rules: d.rules.slice(i, i + BATCH) }).rules);
      }
      rules.push(...d.failed);
      const tables = { ...first.tables, problems: [...first.tables.problems], problemCodes: [...first.tables.problemCodes] };
      for (const p of d.problems) { tables.problems.push(importer.noteText(p.code, p.params)); tables.problemCodes.push(p); }
      send(200, {
        rules, tables, notes: GLOBAL_NOTES.map((x) => x.message), noteCodes: GLOBAL_NOTES.map((x) => ({ code: x.code })),
        source: { counts: { rules: d.rules.length + d.failed.length, variables: d.variables.length, groups: d.groups.length, timeProfiles: d.timeProfiles.length, calendarEvents: d.calendarEvents.length } },
      });
    } catch (err) {
      send(err.status || 500, { error: err.status ? err.message : 'import failed', ...(err.status && err.code ? { code: err.code } : {}) });
    } finally {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
    return true;
  };
}

module.exports = { createLegacyUploadRoutes };
