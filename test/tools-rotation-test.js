'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { FakeSmbClient } = require('../lib/tools/smbClient');
const { rotateBackups, parseBackupDate } = require('../lib/tools/rotation');

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rotation-test-'));
  const client = new FakeSmbClient(root);
  await client.ensureDir('backups');

  const now = new Date('2026-09-02T12:00:00');
  const names = {
    tooOld: 'hcu-rules-2026-01-01.tar.gz',
    borderlineOld: 'hcu-rules-2026-08-01.tar.gz', // >30 days before now
    recent: 'hcu-rules-2026-09-01.tar.gz',
    mismatch: 'not-a-backup-file.txt',
    // New date+time format (issue #46) must rotate exactly like the old
    // date-only one.
    tooOldWithTime: 'hcu-rules-2026-01-01_10-00-00.tar.gz',
    recentWithTime: 'hcu-rules-2026-09-01_23-59-59.tar.gz',
  };

  for (const name of Object.values(names)) {
    fs.writeFileSync(path.join(root, 'backups', name), 'x');
  }

  const result = await rotateBackups(client, 'backups', 30, now);

  assert.deepStrictEqual(
    result.deleted.sort(),
    [names.borderlineOld, names.tooOld, names.tooOldWithTime].sort()
  );
  assert.ok(result.kept.includes(names.recent));
  assert.ok(result.kept.includes(names.recentWithTime));
  assert.ok(result.kept.includes(names.mismatch), 'non-matching filename must be left alone');
  assert.strictEqual(result.failed.length, 0);

  const remaining = fs.readdirSync(path.join(root, 'backups'));
  assert.ok(remaining.includes(names.recent));
  assert.ok(remaining.includes(names.recentWithTime));
  assert.ok(remaining.includes(names.mismatch));
  assert.ok(!remaining.includes(names.tooOld));
  assert.ok(!remaining.includes(names.borderlineOld));
  assert.ok(!remaining.includes(names.tooOldWithTime));

  assert.strictEqual(parseBackupDate('garbage'), null);
  assert.ok(parseBackupDate('hcu-x-2026-01-01.tar.gz') instanceof Date);
  assert.ok(parseBackupDate('hcu-x-2026-01-01_10-00-00.tar.gz') instanceof Date);

  // A delete failure on one file must not stop rotation of the others.
  const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'rotation-test-fail-'));
  const client2 = new FakeSmbClient(root2);
  await client2.ensureDir('backups');
  const oldA = 'hcu-rules-2026-01-01.tar.gz';
  const oldB = 'hcu-rules-2026-01-02.tar.gz';
  fs.writeFileSync(path.join(root2, 'backups', oldA), 'x');
  fs.writeFileSync(path.join(root2, 'backups', oldB), 'x');
  const originalDelete = client2.deleteFile.bind(client2);
  client2.deleteFile = async (remotePath) => {
    if (remotePath.endsWith(oldA)) throw new Error('boom');
    return originalDelete(remotePath);
  };
  const result2 = await rotateBackups(client2, 'backups', 30, now);
  assert.strictEqual(result2.deleted.length, 1);
  assert.strictEqual(result2.deleted[0], oldB);
  assert.strictEqual(result2.failed.length, 1);
  assert.strictEqual(result2.failed[0].fileName, oldA);
  fs.rmSync(root2, { recursive: true, force: true });

  fs.rmSync(root, { recursive: true, force: true });

  console.log('tools-rotation: ok');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
