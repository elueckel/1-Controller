// Pure model of the /groups editor: no DOM, no fetch. Imported by groups.mjs and test/groups-page-test.js.
// Entities are the rows of /api/v1/entities ({id, name, alias, room, capability, deviceId, channelIndex, present, state}).
import { matchTerms } from './rules-model.mjs';

export const NO_ROOM = 'No room'; // sentinel, the page translates it
const label = (e) => e.alias || e.name || '';
const room = (e) => e.room || NO_ROOM;
const available = (e) => !(e.state && e.state.available === false);
const present = (e) => e.present !== false;

// id -> {label, room, suffix}. A suffix only where label AND room collide: different devices get the last 4 characters of the
// deviceId, channels of one device get chan(channelIndex). Names are data, never markup: all values stay plain strings.
export function identity(entities, chan = (n) => `#${n}`) {
  const byKey = new Map();
  for (const e of entities) {
    const k = `${room(e)}\u0000${label(e)}`;
    byKey.set(k, [...(byKey.get(k) || []), e]);
  }
  const out = new Map();
  for (const list of byKey.values()) {
    const devs = new Set(list.map((e) => e.deviceId));
    for (const e of list) {
      let suffix = '';
      if (list.length > 1) {
        const sameDev = list.filter((x) => x.deviceId === e.deviceId).length > 1;
        suffix = [devs.size > 1 ? `…${String(e.deviceId || '').slice(-4)}` : '', sameDev ? chan(e.channelIndex) : ''].filter(Boolean).join(' ');
      }
      out.set(e.id, { label: label(e), room: room(e), suffix });
    }
  }
  return out;
}

// What the picker shows: only devices of the group's kind that still exist (never a lock, never another capability).
export function offer(entities, { kind, members = [], q = '', room: roomSel = '', onlyAvailable = false, chan } = {}) {
  const ids = identity(entities, chan);
  const mem = new Set(members);
  const cand = kind !== 'lock' ? entities.filter((e) => e.capability === kind && e.capability !== 'lock' && present(e)) : [];
  const roomNames = [...new Set(cand.map(room))].sort((a, b) => (a === NO_ROOM) - (b === NO_ROOM) || a.localeCompare(b));
  const rows = cand
    .filter((e) => (!onlyAvailable || available(e)) && (!roomSel || room(e) === roomSel) && matchTerms(`${label(e)} ${e.name} ${room(e)}`, q))
    .sort((a, b) => label(a).localeCompare(label(b)) || String(a.id).localeCompare(String(b.id)));
  const rooms = [];
  for (const name of roomNames) {
    const items = rows.filter((e) => room(e) === name).map((e) => ({ id: e.id, label: label(e), suffix: ids.get(e.id).suffix, available: available(e), member: mem.has(e.id) }));
    if (items.length) rooms.push({ name, items, addable: items.filter((i) => !i.member).length });
  }
  return { rooms, total: cand.length, shown: rows.length, roomNames };
}

// members + new ids, never a duplicate, order kept
export const addIds = (members, ids) => [...new Set([...members, ...ids])];

// Members as rows for the list: unknown or no longer present = removed, unreachable = offline; sorted by room then name.
export function memberRows(entities, members, chan) {
  const byId = new Map(entities.map((e) => [e.id, e]));
  const ids = identity(entities.filter(present), chan);
  return members.map((id) => {
    const e = byId.get(id);
    if (!e || !present(e)) return { id, label: '', room: '', suffix: '', cap: '', status: 'removed' };
    const i = ids.get(id);
    return { id, label: i.label, room: e.room || '', suffix: i.suffix, cap: e.capability, status: available(e) ? 'ok' : 'offline' };
  }).sort((a, b) => (a.status === 'removed') - (b.status === 'removed') || a.room.localeCompare(b.room) || a.label.localeCompare(b.label));
}

// Changing the kind keeps only members that exist and have the new kind.
export function dropForKind(entities, members, kind) {
  const byId = new Map(entities.map((e) => [e.id, e]));
  const keep = members.filter((m) => { const e = byId.get(m); return e && present(e) && e.capability === kind; });
  return { keep, drop: members.filter((m) => !keep.includes(m)) };
}

// members that cannot be saved (unknown or not present any more)
export const removedIds = (entities, members) => memberRows(entities, members).filter((r) => r.status === 'removed').map((r) => r.id);

// usage rows for display: only same-site links
export const useRows = (rows) => (rows || []).filter((u) => u && typeof u.href === 'string' && u.href.startsWith('/') && !u.href.startsWith('//')).map((u) => ({ type: ['rule', 'scene', 'panel', 'zone', 'lighting'].includes(u.type) ? u.type : 'other', name: String(u.name), href: u.href }));
