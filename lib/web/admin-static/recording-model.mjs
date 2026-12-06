// /recording: pure helpers (no DOM, no fetch), tested in test/recording-page-test.js. Browser module recording.mjs does the wiring.
export const TABS = ['rec', 'summaries', 'energy', 'storage'];
export const NO_ROOM = '__none__'; // filter value for "Ohne Raum"

// #tab=rec|summaries|energy|storage, or an element id (#energy-screen, #agg-<id>, #e-pvPower): {tab} or {anchor}.
// The anchor is only ever handed to getElementById; anything else falls back to the first tab.
export function parseRoute(hash) {
  const h = String(hash || '').replace(/^#/, '');
  const tab = /^tab=(\w+)$/.exec(h);
  if (tab) return { tab: TABS.includes(tab[1]) ? tab[1] : TABS[0] };
  return /^[\w.:-]{1,120}$/.test(h) ? { anchor: h } : { tab: TABS[0] };
}

// rows: [{name, room, capability, connector, available, unit}]; f: {q, room ('' = all, NO_ROOM = none), cap, conn, avail ('' | 'yes' | 'no')}
export function filterRows(rows, f = {}) {
  const terms = String(f.q || '').toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter((r) => {
    if (f.room && (f.room === NO_ROOM ? r.room : r.room !== f.room)) return false;
    if (f.cap && r.capability !== f.cap) return false;
    if (f.conn && r.connector !== f.conn) return false;
    if (f.avail === 'yes' && !r.available) return false;
    if (f.avail === 'no' && r.available) return false;
    const hay = `${r.name} ${r.room || ''} ${r.capability || ''} ${r.connector || ''} ${r.unit || ''}`.toLowerCase();
    return terms.every((w) => hay.includes(w));
  });
}

// Policies are {rawDays, hourDays, dayDays}, null = keep for ever. True when the new policy keeps any tier for fewer days than the old one:
// those older rows are deleted for good at the next maintenance run.
const days = (v) => (v === null || v === undefined ? Infinity : Number(v));
export function shortens(oldPolicy, newPolicy) {
  if (!oldPolicy || !newPolicy) return false;
  return ['rawDays', 'hourDays', 'dayDays'].some((k) => days(newPolicy[k]) < days(oldPolicy[k]));
}

// Defaults for a value that is about to be recorded: power every 60 s, counters long, everything else on change.
export function suggest(capability) {
  if (capability === 'power') return { mode: 'interval', intervalS: 60, retention: 'standard' };
  if (capability === 'energy') return { mode: 'on-change', intervalS: 60, retention: 'long' };
  return { mode: 'on-change', intervalS: 60, retention: 'standard' };
}

// Which "where it ends up" notes a new row shows before saving: history always, the other two only as an "also possible" hint.
export function previewFor(capability) {
  return { chips: ['historySoon'], also: capability === 'power' || capability === 'energy' ? ['energy', 'summary'] : ['summary'] };
}
