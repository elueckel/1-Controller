// Pure row texts for /log. commandLine: a command row as plain text (device, what happened, source).
// Rule rows: how a rule run ended, read from the stored log row (verdict 'fired', title "Ausgeführt[ (Zweig)], N von M Aktionen",
// detail "Auslöser: … · <action> [<device>: <status>; …] · … · Bedingungen: …"). Display level only, no stored data changes.
// ponytail: parses the German server text; the upgrade path is a structured outcome column in rule_log.
export const GLYPH = { ok: '✓', partial: '⚠', failed: '✗' };
const BAD = /: (failed|skipped|unconfirmed)(?:: .*| \(.*\))?$/;

export function outcome(r) {
  if (!r || r.verdict !== 'fired') return null;
  const m = /(\d+) von (\d+) Aktionen\s*$/.exec(String(r.title || r.message || ''));
  if (!m) return null;
  const total = Number(m[2]);
  let ok = 0, failed = Number(m[2]) - Number(m[1]); // an action that threw has its own error row and is not counted as done
  let partial = 0;
  for (const seg of String(r.detail || '').split(' · ')) {
    if (/^(Auslöser|Bedingungen): /.test(seg)) continue;
    const b = /\[(.*)\]\s*$/s.exec(seg);
    const lines = b ? b[1].split('; ') : [seg];
    const bad = lines.map((l) => (BAD.exec(l) || [])[1]).filter(Boolean);
    if (!bad.length) ok++;
    else if (bad.length === lines.length && bad.every((x) => x === 'failed')) failed++;
    else partial++;
  }
  if (!total) return { state: 'ok', ok: 0, total: 0 };
  ok = Math.min(ok, Math.max(0, total - failed - partial));
  return { state: failed >= total ? 'failed' : failed || partial ? 'partial' : 'ok', ok, total };
}
export const outcomeOf = (r) => { const o = outcome(r); return o ? o.state : null; };

// "Ausgeführt, 1 von 1 Aktionen" -> "Fehlgeschlagen, 0 von 1 Aktionen"; only a changed state rewrites the stored text.
export function outcomeTitle(r, t) {
  const o = outcome(r);
  const title = String(r.title || '');
  if (!o || o.state === 'ok') return title;
  return title.replace(/^Ausgeführt/, t(`log.outcome.${o.state}`)).replace(/\d+ von \d+ Aktionen\s*$/, `${o.ok} von ${o.total} Aktionen`);
}

const BY = { 'reason.device': 'log.by.device', 'reason.admin': 'log.by.admin', 'reason.chat': 'log.by.chat', 'reason.app': 'log.by.app' };

export function commandLine(r, t) {
  const known = (k) => t(k) !== k;
  const device = r.entityName || r.entityId || '';
  const key = `log.cmd.${r.verdict}`;
  const main = known(key) ? t(key, { device }) : `${device}: ${r.verdict}`;
  const actor = String(r.actor || '');
  let who;
  if (r.source === 'rule') who = r.ruleName ? t('log.by.rule', { name: r.ruleName }) : t('source.rule');
  // codes count only for manual: rule and scene commands pass no reason and are stored as 'set in admin'
  else if (r.source === 'manual' && BY[r.code]) who = t(BY[r.code], { name: actor.replace(/ \(chat\)$/, '') });
  else {
    who = known(`source.${r.source}`) ? t(`source.${r.source}`) : String(r.source || '');
    if (actor && !/^(lighting|manager):/.test(actor)) who += ` (${actor})`;
  }
  const sub = [t('log.by', { who })];
  if (r.title && !r.code) sub.push(r.title);
  if (r.hint && (r.hint.kind === 'scene' || r.hint.kind === 'group')) sub.push(t(`cmd.hint.${r.hint.kind}`, { name: String(r.hint.name || '') }));
  return { main, sub };
}
