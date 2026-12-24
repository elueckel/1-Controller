'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createArchive, extractArchive, listArchiveContents } = require('../lib/tools/archiver');

async function main() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archiver-test-'));
  const realFilePath = path.join(workDir, 'real-source.txt');
  fs.writeFileSync(realFilePath, 'from a real file on disk');

  const trickyName = 'weird; $(rm -rf /) name with spaces.txt';
  const trickyContent = 'still just plain content';

  const files = [
    { name: 'from-path.txt', path: realFilePath },
    { name: 'from-buffer.json', data: Buffer.from(JSON.stringify({ ok: true })) },
    { name: trickyName, data: Buffer.from(trickyContent) },
  ];

  const archivePath = path.join(workDir, 'out.tar.gz');
  await createArchive(files, archivePath);
  assert.ok(fs.existsSync(archivePath), 'archive must be created');

  const listing = await listArchiveContents(archivePath);
  for (const f of files) {
    assert.ok(listing.includes(f.name), `listing must include ${f.name}`);
  }

  const destDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archiver-test-extract-'));
  await extractArchive(archivePath, destDir);

  assert.strictEqual(
    fs.readFileSync(path.join(destDir, 'from-path.txt'), 'utf8'),
    'from a real file on disk',
  );
  assert.strictEqual(
    fs.readFileSync(path.join(destDir, 'from-buffer.json'), 'utf8'),
    JSON.stringify({ ok: true }),
  );
  assert.strictEqual(
    fs.readFileSync(path.join(destDir, trickyName), 'utf8'),
    trickyContent,
    'shell-metacharacter-like filename must survive the round trip byte-for-byte',
  );

  fs.rmSync(workDir, { recursive: true, force: true });
  fs.rmSync(destDir, { recursive: true, force: true });

  console.log('tools-archiver: ok');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
