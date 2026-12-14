// Device list filter on /devices. textContent only. The SSE `entity` event reloads the page, so the filter lives in sessionStorage.
export function matches({ text = '', room = '', cap = '', available = true, hold = false }, { q = '', cap: c = '', unavailable = false, holds = false } = {}) {
  const needle = q.trim().toLowerCase();
  if (needle && !`${text} ${room}`.toLowerCase().includes(needle)) return false;
  if (c && cap !== c) return false;
  if (unavailable && available) return false;
  if (holds && !hold) return false;
  return true;
}

// "0 Flur" and "Flur" are the same room: propose {Flur: '0 Flur'}. Several numbered twins of one name: no proposal.
export function suggestRoomAliases(names) {
  const found = new Map(); // other name -> numbered names
  for (const n of names) {
    const m = /^\d+\s+(.+)$/.exec(n);
    if (!m) continue;
    const twins = names.filter((o) => o !== n && o.toLowerCase() === m[1].toLowerCase());
    if (twins.length === 1) found.set(twins[0], [...(found.get(twins[0]) || []), n]);
  }
  return Object.fromEntries([...found].filter(([, to]) => to.length === 1).map(([from, to]) => [from, to[0]]));
}

if (typeof document !== 'undefined') {
  const rooms = document.getElementById('rooms-card');
  if (rooms) {
    const sels = [...rooms.querySelectorAll('select[data-from]')];
    const msg = document.getElementById('msg');
    const sug = document.getElementById('rooms-suggest');
    sug.addEventListener('click', () => { // fills empty selects only and never builds a chain
      let filled = 0;
      for (const [from, to] of Object.entries(suggestRoomAliases(sels.map((s) => s.dataset.from)))) {
        const sel = sels.find((s) => s.dataset.from === from);
        if (sel.value || sels.some((s) => s.value === from || (s.dataset.from === to && s.value))) continue;
        sel.value = to;
        if (sel.value === to) filled++;
      }
      msg.textContent = filled ? '' : sug.dataset.none;
    });
    document.getElementById('rooms-save').addEventListener('click', async () => {
      const { api, explain } = await import('./ui.mjs');
      const r = await api('PUT', '/api/v1/settings/rooms', { aliases: Object.fromEntries(sels.filter((s) => s.value).map((s) => [s.dataset.from, s.value])) });
      if (r.ok) location.reload();
      else if (r.status !== 401) msg.textContent = explain(r.data);
    });
  }
  const dm = document.getElementById('detect-manual');
  if (dm) {
    dm.addEventListener('change', async () => { // PUT the new value; revert the box when the server refuses
      const { api } = await import('./ui.mjs');
      const r = await api('PUT', '/api/v1/settings/arbiter', { detectManual: dm.checked });
      if (!r.ok) dm.checked = !dm.checked;
    });
  }
  const KEY = 'ac-dev-filter';
  const q = document.getElementById('dev-q');
  const capSel = document.getElementById('dev-cap');
  const un = document.getElementById('dev-unavail');
  const hd = document.getElementById('dev-holds');
  const count = document.getElementById('dev-count');
  if (q && capSel && un && hd && count) {
    try {
      const f = JSON.parse(sessionStorage.getItem(KEY) || '{}');
      q.value = typeof f.q === 'string' ? f.q : '';
      capSel.value = typeof f.cap === 'string' ? f.cap : '';
      un.checked = f.unavailable === true;
      hd.checked = f.holds === true;
    } catch { /* ignore a corrupt value */ }
    const pre = new URLSearchParams(location.search).get('q'); // link from an alert row: ?q=<device name> beats the stored filter
    if (pre) q.value = pre;
    if (new URLSearchParams(location.search).get('unavailable') === '1') un.checked = true; // link from the Overview alert "n devices unreachable": beats the stored filter
    if (new URLSearchParams(location.search).get('holds') === '1') hd.checked = true; // link from the holds tile
    const apply = () => {
      const f = { q: q.value, cap: capSel.value, unavailable: un.checked, holds: hd.checked };
      try { sessionStorage.setItem(KEY, JSON.stringify(f)); } catch { /* storage may be blocked */ }
      const searching = f.q.trim() !== '' || f.unavailable || f.holds; // an active filter opens the rooms that have hits
      let shown = 0;
      let total = 0;
      for (const d of document.querySelectorAll('#devices details.ac-room')) {
        let hits = 0;
        for (const row of d.querySelectorAll('tr[data-id]')) {
          total++;
          const ok = matches({ text: [...row.cells[0].querySelectorAll('.dev-name, .dev-sub')].map((n) => n.textContent).join(' '), room: d.dataset.room, cap: row.dataset.cap, available: row.dataset.avail !== 'false', hold: row.dataset.hold === 'true' }, f);
          row.hidden = !ok;
          if (ok) hits++;
        }
        d.hidden = hits === 0;
        if (searching && hits) d.open = true;
        shown += hits;
      }
      count.textContent = (shown === total ? count.dataset.all : count.dataset.some).replace('{shown}', shown).replace('{total}', total); // templates come from the page (catalogue)
    };
    for (const el of [q, capSel, un, hd]) el.addEventListener('input', apply);
    document.addEventListener('ac-dev-hold', apply);
    // Rename: ui.mjs is imported on demand (this file is also loaded in Node by a test). The server's SSE `entity` event reloads the page.
    document.addEventListener('click', async (ev) => {
      const x = ev.target.closest('button[data-act="expect"], button[data-act="unexpect"]');
      if (x) { // mark a gone device as expected offline (or undo): the server decides, then the page reloads
        const { api, explain } = await import('./ui.mjs');
        const r = await api('POST', '/api/v1/alerts/expected', { entityId: x.closest('tr').dataset.id, expected: x.dataset.act === 'expect' });
        if (r.ok) location.reload();
        else if (r.status !== 401) document.getElementById('msg').textContent = explain(r.data);
        return;
      }
      const b = ev.target.closest('button[data-act="alias"]');
      if (!b) return;
      const { editAlias } = await import('./ui.mjs');
      await editAlias(b.closest('tr').dataset.id, b.dataset.alias, b.dataset.name);
    });
    apply();
  }
}
