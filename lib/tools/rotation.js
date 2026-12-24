'use strict';

// Strict match for the family's backup naming convention:
// hcu-{pluginName}-{YYYY-MM-DD}.tar.gz (old) or
// hcu-{pluginName}-{YYYY-MM-DD}_{HH-MM-SS}.tar.gz (new, since issue #46) --
// anything else is left alone rather than risk deleting something unrelated
// that happens to share the dir. The time part is optional and NOT captured
// so backups already on a share in the old format stay parseable, and the
// capture group's date-only granularity (all that rotation's age comparison
// needs) is unchanged for either format.
const NAME_RE = /^hcu-[A-Za-z0-9_-]+-(\d{4}-\d{2}-\d{2})(?:_\d{2}-\d{2}-\d{2})?\.tar\.gz$/;

function parseBackupDate(fileName) {
  const match = NAME_RE.exec(fileName);
  if (!match) return null;
  const date = new Date(`${match[1]}T00:00:00`);
  return Number.isNaN(date.getTime()) ? null : date;
}

// Never let one file's delete failure stop the rest -- collect errors, keep
// going, report what succeeded/failed at the end.
async function rotateBackups(smbClient, remoteDir, retentionDays, now = new Date()) {
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
  const files = await smbClient.listFiles(remoteDir);

  const deleted = [];
  const failed = [];
  const kept = [];

  for (const fileName of files) {
    const fileDate = parseBackupDate(fileName);
    if (fileDate === null || fileDate >= cutoff) {
      kept.push(fileName);
      continue;
    }
    try {
      await smbClient.deleteFile(`${remoteDir}/${fileName}`);
      deleted.push(fileName);
    } catch (err) {
      failed.push({ fileName, error: err });
    }
  }

  return { deleted, failed, kept };
}

module.exports = { rotateBackups, parseBackupDate };
