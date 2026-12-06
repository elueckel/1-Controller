'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

function execFileAsync(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout);
    });
  });
}

// files: array of { name, path } (stream from disk) or { name, data: Buffer }
// (already in memory). Both land in a staging dir, then get tar/gzip'd via
// execFile with array args -- never a shell string, so a filename/path with
// spaces, `;`, `$()` etc can never be interpreted as a command.
async function createArchive(files, outputPath) {
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hcu-archive-'));
  try {
    for (const file of files) {
      const dest = path.join(stagingDir, file.name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (file.data !== undefined) {
        fs.writeFileSync(dest, file.data);
      } else {
        fs.copyFileSync(file.path, dest);
      }
    }
    await execFileAsync('tar', ['-czf', outputPath, '-C', stagingDir, ...files.map((f) => f.name)]);
    return outputPath;
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

async function extractArchive(archivePath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  await execFileAsync('tar', ['-xzf', archivePath, '-C', destDir]);
}

async function listArchiveContents(archivePath) {
  const stdout = await execFileAsync('tar', ['-tzf', archivePath]);
  return stdout.split('\n').filter((line) => line.length > 0);
}

module.exports = { createArchive, extractArchive, listArchiveContents };
