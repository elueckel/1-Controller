'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { FakeSmbClient, SmbClient, validateRemotePath, assertSafeLocalPath, parseLsOutput } = require('../lib/tools/smbClient');

async function fakeClientTest() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'smb-client-test-'));
  const localFile = path.join(root, 'local.txt');
  fs.writeFileSync(localFile, 'payload');

  const client = new FakeSmbClient(root);
  await client.connect({});

  assert.deepStrictEqual(await client.listFiles('backups'), [], 'missing remote dir lists empty');

  await client.ensureDir('backups');
  await client.putFile('backups/one.txt', localFile);
  assert.deepStrictEqual(await client.listFiles('backups'), ['one.txt']);
  assert.strictEqual(fs.readFileSync(path.join(root, 'backups', 'one.txt'), 'utf8'), 'payload');

  await client.deleteFile('backups/one.txt');
  assert.deepStrictEqual(await client.listFiles('backups'), []);

  await client.disconnect();

  fs.rmSync(root, { recursive: true, force: true });
  console.log('tools-smb-client: FakeSmbClient Pruefungen bestanden');
}

// --- allowlist validator ----------------------------------------------------

function validatorTest() {
  assert.strictEqual(validateRemotePath('backups', 'directory'), 'backups');
  assert.strictEqual(validateRemotePath('backups/2026', 'directory'), 'backups/2026');
  assert.strictEqual(validateRemotePath('hcu-rules-2026-08-01.tar.gz', 'path'), 'hcu-rules-2026-08-01.tar.gz');
  assert.strictEqual(validateRemotePath('My Backup File.txt', 'path'), 'My Backup File.txt');

  assert.throws(() => validateRemotePath('', 'path'), /non-empty/);
  assert.throws(() => validateRemotePath('a;rm -rf /', 'path'), /only letters/);
  assert.throws(() => validateRemotePath('name"with"quote', 'path'), /only letters/);
  assert.throws(() => validateRemotePath('name\x00withctrl', 'path'), /only letters/);
  assert.throws(() => validateRemotePath('backups/../../etc', 'path'), /\.\./);
  assert.throws(() => validateRemotePath('..', 'path'), /\.\./);

  assert.strictEqual(assertSafeLocalPath('/tmp/hcu-backup-xyz/hcu-rules-2026-08-01.tar.gz'), '/tmp/hcu-backup-xyz/hcu-rules-2026-08-01.tar.gz');
  assert.throws(() => assertSafeLocalPath('/tmp/evil"; del *'), /must not contain/);
  assert.throws(() => assertSafeLocalPath('/tmp/evil; del *'), /must not contain/);

  console.log('tools-smb-client: Positivliste Pruefungen bestanden');
}

// --- ls output parser --------------------------------------------------------

function lsParserTest() {
  const sample = [
    '  .                                   D        0  Mon Sep  1 08:00:00 2026',
    '  ..                                  D        0  Mon Sep  1 08:00:00 2026',
    '  hcu-rules-2026-08-01.tar.gz         A    45231  Sat Aug  1 02:00:03 2026',
    '  My Report Aug.txt                   A     1024  Sun Aug  2 02:00:03 2026',
    '  archive                             D        0  Sun Aug  2 02:00:03 2026',
    '',
    '              9563184 blocks of size 1024. 4522112 blocks available',
    '',
  ].join('\n');

  assert.deepStrictEqual(parseLsOutput(sample), [
    'hcu-rules-2026-08-01.tar.gz',
    'My Report Aug.txt',
    'archive',
  ]);

  console.log('tools-smb-client: ls-Parser Pruefungen bestanden');
}

// --- "exit 0 but a sub-command failed" detection -----------------------------

async function subCommandFailureTest() {
  // Fake execFile: matches Node's execFile(cmd, args, opts, callback) shape.
  // Returns exit code 0 (no err) but stdout contains an NT_STATUS_* line, as
  // smbclient does when e.g. a `cd` inside a `-c` chain hits a missing dir.
  const fakeExecFileFn = (_cmd, _args, _opts, callback) => {
    callback(null, 'cd \\missing: NT_STATUS_OBJECT_NAME_NOT_FOUND listing \\missing\\*\n', '');
  };

  const client = new SmbClient({ execFileFn: fakeExecFileFn });
  await client.connect({ host: '192.168.1.1', share: 'Dokumente', username: 'hm-backup', password: 'secret' });

  await assert.rejects(
    () => client.listFiles('missing'),
    (err) => {
      assert.match(err.message, /NT_STATUS_OBJECT_NAME_NOT_FOUND/);
      assert.doesNotMatch(err.message, /secret/);
      return true;
    },
  );

  // Sanity check the opposite case: exit 0, no NT_STATUS line -> success.
  const okExecFileFn = (_cmd, _args, _opts, callback) => {
    callback(null, '  one.txt                             A       10  Sat Aug  1 02:00:03 2026\n', '');
  };
  const okClient = new SmbClient({ execFileFn: okExecFileFn });
  await okClient.connect({ host: '192.168.1.1', share: 'Dokumente', username: 'hm-backup', password: 'secret' });
  assert.deepStrictEqual(await okClient.listFiles('backups'), ['one.txt']);

  console.log('tools-smb-client: NT_STATUS-Fehlerkennung Pruefungen bestanden');
}

async function realClientArgsAndConfigTest() {
  const calls = [];
  const fakeExecFileFn = (cmd, args, opts, callback) => {
    calls.push({ cmd, args, opts });
    callback(null, '', '');
  };
  const client = new SmbClient({ execFileFn: fakeExecFileFn });

  await assert.rejects(() => client.ensureDir('backups'), /connect\(\) must be called/);

  await client.connect({ host: '192.168.1.1', share: 'Dokumente', username: 'hm-backup', password: 'p@ss;word"' });
  await client.putFile('backups/hcu-rules-2026-08-01.tar.gz', '/tmp/staging/hcu-rules-2026-08-01.tar.gz').catch(() => {});

  const call = calls[calls.length - 1];
  assert.strictEqual(call.cmd, 'smbclient');
  assert.deepStrictEqual(call.args.slice(0, 5), ['//192.168.1.1/Dokumente', '-U', 'hm-backup%p@ss;word"', '-m', 'SMB3']);
  // The password only ever appears inside the -U argument, never inside the
  // -c command string.
  const cIndex = call.args.indexOf('-c');
  assert.ok(!call.args[cIndex + 1].includes('p@ss;word"'));

  console.log('tools-smb-client: Konfiguration/Argumente Pruefungen bestanden');
}

async function main() {
  await fakeClientTest();
  validatorTest();
  lsParserTest();
  await subCommandFailureTest();
  await realClientArgsAndConfigTest();
  console.log('tools-smb-client: ok');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
