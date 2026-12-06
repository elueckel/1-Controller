// Panel wizard ("Taster anlernen") of /keys: pure state machine, no imports, no DOM, no texts (testable in Node).
// It only listens to the key presses of the admin event stream (data of the "keypress" event) and collects, per key of a panel,
// which channel means "short" and which means "long". The caller translates state().code and saves result() through the keys API.
// ponytail: the times are estimates; the repeat interval of KEY_PRESS_LONG on a real HCU is unknown (check with ARBITER_CAPTURE or the live list).
const SHORT = 'KEY_PRESS_SHORT';
const LONG_STOP = 'KEY_PRESS_LONG_STOP';
const LONG_START = 'KEY_PRESS_LONG_START';
const DEFAULT_EVENTS = [SHORT, LONG_STOP]; // same as DEFAULT_KEYPRESS_EVENTS of the rule engine

// The ONE event that stands for "long" in a rule: release; START only if the key never sent a release. KEY_PRESS_LONG repeats while held and is never used.
export function pickLongEvent(seen) {
  const s = new Set(seen || []);
  if (s.has(LONG_STOP)) return [LONG_STOP];
  if (s.has(LONG_START)) return [LONG_START];
  return null;
}

// pick list entries of the rule editor: [{ value, base, label, deviceId, keyIndex, kind, entityId, events }]
export function tasterOptions(devices, words = { short: 'short', long: 'long' }) {
  const out = [];
  for (const d of devices || []) {
    d.keys.forEach((k, i) => {
      for (const kind of ['short', 'long']) {
        const s = k[kind];
        if (s) out.push({ value: `${d.id}|${i}|${kind}`, base: `${d.name} · ${k.name}`, label: `${d.name} · ${k.name} · ${words[kind]}`, deviceId: d.id, keyIndex: i, kind, entityId: s.entityId, events: s.events });
      }
    });
  }
  return out;
}

// Grouping helpers of the /keys page (pure). Slots/channels are grouped by HCU device + room, in order of first appearance.
const grp = (deviceName, room) => [deviceName, room].filter(Boolean).join(' · ');
// keys of one panel -> [{ label, keys: [index] }]; a key counts for the device of its short (else long) channel, unlearned keys join the previous group
export function groupPanelKeys(keys) {
  const out = [];
  keys.forEach((k, i) => {
    const s = k.short || k.long;
    const label = s ? grp(s.deviceName, s.room) : '';
    let g = out.find((x) => x.label === label) || (!label && out[out.length - 1]);
    if (!g) { g = { label, keys: [] }; out.push(g); }
    g.keys.push(i);
  });
  return out;
}
// all channels (diagnosis list) -> [{ label, name, items }]; needle filters by name/device/room, "match" is true when a needle is set
export function groupChannels(list, needle = '') {
  const n = String(needle).trim().toLowerCase();
  const out = new Map();
  for (const k of list) {
    if (n && !`${k.name} ${k.deviceName} ${k.room}`.toLowerCase().includes(n)) continue;
    const id = `${k.deviceName || k.name}|${k.room || ''}`;
    if (!out.has(id)) out.set(id, { id, label: grp(k.deviceName || k.name, k.room), name: k.deviceName || k.name, items: [], match: !!n });
    out.get(id).items.push(k);
  }
  return [...out.values()];
}

const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

// What a keypress trigger corresponds to: { value: option value or '', both: fires on short and long, other: same channel but different events }
export function matchTrigger(devices, trigger) {
  const none = { value: '', both: false, other: false };
  if (!trigger || !trigger.entityId) return none;
  const opts = tasterOptions(devices, { short: 'short', long: 'long' }).filter((o) => o.entityId === trigger.entityId);
  if (!opts.length) return none;
  const ev = trigger.events && trigger.events.length ? trigger.events : DEFAULT_EVENTS;
  const exact = opts.find((o) => sameSet(o.events, ev));
  if (exact) return { value: exact.value, both: false, other: false };
  const s = opts.find((o) => o.kind === 'short');
  const l = opts.find((o) => o.kind === 'long' && s && o.deviceId === s.deviceId && o.keyIndex === s.keyIndex);
  if (s && l && sameSet([...s.events, ...l.events], ev)) return { value: s.value, both: true, other: false };
  return { value: '', both: false, other: true };
}

// cfg: { count, names, lang (learn long presses too), existing ([{short,long}] of a stored panel), taken (Map "entityId|kind" -> label of another panel),
//        entities (Map entityId -> { name, deviceName, channelIndex, room, longPress }), only ([{key, kind}] steps to learn again), opts, now, setTimer, clearTimer, onChange }
export function createWizard(cfg) {
  const { count, lang = true, existing = null, taken = new Map(), entities = new Map(), only = null, onChange = () => {} } = cfg;
  const names = Array.from({ length: count }, (_, i) => (cfg.names && cfg.names[i]) || `${i + 1}`);
  const o = { stepMs: 60000, settleMs: 1200, longQuietMs: 1500, tailMs: 2000, ...(cfg.opts || {}) };
  const now = cfg.now || Date.now;
  const setT = cfg.setTimer || ((f, ms) => setTimeout(f, ms));
  const clearT = cfg.clearTimer || ((h) => clearTimeout(h));

  const steps = [];
  for (let i = 0; i < count; i++) {
    for (const kind of lang ? ['short', 'long'] : ['short']) {
      const prev = existing && existing[i] && existing[i][kind];
      const redo = !existing || !only || only.some((x) => x.key === i && x.kind === kind);
      if (redo) { steps.push({ key: i, kind, status: 'todo', result: null, info: null }); continue; }
      const ent = prev ? entities.get(prev.entityId) : null;
      steps.push({ key: i, kind, status: prev ? 'done' : 'skipped', info: null,
        result: prev ? { entityId: prev.entityId, events: prev.events, name: ent ? ent.name : '', room: ent ? ent.room : '', device: ent ? ent.deviceName : '', channelIndex: ent ? ent.channelIndex : null, seen: [] } : null });
    }
  }

  let phase = 'idle'; // until start()
  let cur = -1;
  let code = null;
  let info = null;
  let pending = null;
  let first = null;
  let seen = [];
  let deadline = 0;
  let tail = null; // { entityId, until }: late long events of the step just taken
  const timers = { step: null, settle: null };

  const clear = () => { for (const k of Object.keys(timers)) { if (timers[k] !== null) clearT(timers[k]); timers[k] = null; } };
  const notify = () => { try { onChange(); } catch { /* a UI error must not break the state machine */ } };
  const step = () => steps[cur];

  function listen() {
    clear();
    phase = 'listen'; code = null; info = null; pending = null; first = null; seen = [];
    deadline = now() + o.stepMs;
    timers.step = setT(() => block('timeout'), o.stepMs);
    notify();
  }

  function block(c, i = null) {
    clear();
    phase = 'blocked'; code = c; info = i; pending = null;
    step().status = 'error';
    step().info = { code: c, ...(i || {}) };
    notify();
  }

  function next() {
    clear();
    let idx = steps.findIndex((s, i) => i > cur && s.status === 'todo');
    if (idx < 0) idx = steps.findIndex((s) => s.status === 'todo');
    if (idx < 0) { phase = 'review'; code = null; info = null; pending = null; first = null; notify(); return; }
    cur = idx;
    listen();
  }

  function take(result) {
    const s = step();
    s.status = 'done'; s.result = result; s.info = result.hint ? { hint: result.hint } : null;
    if (s.kind === 'long') tail = { entityId: result.entityId, until: now() + o.tailMs };
    if (s.kind === 'short' && lang && entities.get(result.entityId) && entities.get(result.entityId).longPress === false) {
      const l = steps.find((x) => x.key === s.key && x.kind === 'long' && x.status === 'todo');
      if (l) { l.status = 'skipped'; l.info = { reason: 'shortOnly' }; }
    }
    next();
  }

  // checks in this order: used twice in this run, belongs to another panel, long on another channel than short, other HCU device (hint only)
  function candidate(events) {
    const s = step();
    const id = first.entityId;
    const dup = steps.find((x, i) => i !== cur && x.status === 'done' && x.kind === s.kind && x.result.entityId === id);
    if (dup) return block('duplicate', { key: dup.key, kind: dup.kind });
    const other = taken.get(`${id}|${s.kind}`);
    if (other) return block('taken', { label: other });
    const result = { entityId: id, events, name: first.name || '', room: first.room || '', device: first.device || '', channelIndex: first.channelIndex == null ? null : first.channelIndex, seen: [...seen] };
    const mate = s.kind === 'long' ? steps.find((x) => x.key === s.key && x.kind === 'short' && x.status === 'done') : null;
    if (mate && mate.result.entityId !== id) {
      clear(); phase = 'confirm'; code = 'otherEntity'; info = { short: mate.result.name, long: result.name }; pending = result; step().status = 'error'; step().info = { code, ...info };
      return notify();
    }
    const dev = steps.find((x, i) => i !== cur && x.status === 'done' && x.result.device && result.device && x.result.device !== result.device);
    if (dev) result.hint = 'otherDevice';
    return take(result);
  }

  function endLong() {
    const ev = pickLongEvent(seen);
    if (!ev) return block('longUnusable');
    return candidate(ev);
  }

  // one press of the admin event stream: { entityId|null, eventType, name, device, channelIndex, room }
  function event(d) {
    if (phase !== 'listen' && phase !== 'settle' && phase !== 'settleLong') return; // blocked/confirm/review: everything is ignored
    if (!d || typeof d.eventType !== 'string') return;
    const t = d.eventType;
    const isShort = t === SHORT;
    const isLong = t.startsWith('KEY_PRESS_LONG');
    if (!isShort && !isLong) return;
    const s = step();
    if (phase === 'listen') {
      if (!d.entityId) return block('unknown', { device: d.device, channel: d.channelIndex });
      if (isLong && tail && tail.entityId === d.entityId && now() < tail.until) return; // late long/stop of the step just taken
      if (s.kind === 'short') {
        if (!isShort) return block('wrongKind', { want: 'short' });
        clear(); first = d; phase = 'settle';
        timers.settle = setT(() => candidate([SHORT]), o.settleMs);
        return notify();
      }
      if (!isLong) return block('wrongKind', { want: 'long' });
      clear(); first = d; phase = 'settleLong'; seen = [t];
      if (t === LONG_STOP) return endLong();
      timers.settle = setT(endLong, o.longQuietMs);
      return notify();
    }
    if (!d.entityId) return;
    if (d.entityId !== first.entityId) return block('multiple', { names: [first.name, d.name] });
    if (phase === 'settle' || !isLong) return; // a second short press (double press) or a short press during a hold
    if (!seen.includes(t)) seen.push(t);
    if (t === LONG_STOP) return endLong();
    if (timers.settle !== null) clearT(timers.settle);
    timers.settle = setT(endLong, o.longQuietMs); // every further long event restarts the quiet time (debounce)
    return notify();
  }

  const w = {
    event,
    start() { if (cur < 0) next(); },
    retry() { if (phase === 'blocked' || phase === 'confirm') { step().status = 'todo'; step().info = null; listen(); } },
    skip() { if (phase === 'blocked' || phase === 'confirm' || phase === 'listen') { step().status = 'skipped'; step().result = null; step().info = null; next(); } },
    // long step only: "this key has no long press"
    shortOnly() { if (cur >= 0 && step().kind === 'long' && ['blocked', 'confirm', 'listen'].includes(phase)) { step().status = 'skipped'; step().result = null; step().info = { reason: 'shortOnly' }; next(); } },
    accept() { if (phase === 'confirm') take(pending); },
    relearn(key, kind) {
      const s = steps.find((x) => x.key === key && x.kind === kind);
      if (phase !== 'review' || !s) return;
      s.status = 'todo'; s.result = null; s.info = null;
      cur = steps.indexOf(s);
      listen();
    },
    cancel() { clear(); phase = 'cancelled'; code = null; notify(); },
    offline() { clear(); phase = 'cancelled'; code = 'offline'; notify(); },
    setName(i, n) { if (i >= 0 && i < count) names[i] = n; }, // quiet: the page reads the inputs when saving
    canSave: () => steps.some((s) => s.status === 'done'),
    // keys for POST/PUT of the keys API
    result() {
      const slot = (i, kind) => { const s = steps.find((x) => x.key === i && x.kind === kind); return s && s.status === 'done' ? { entityId: s.result.entityId, events: s.result.events } : null; };
      return names.map((name, i) => ({ name, short: slot(i, 'short'), long: slot(i, 'long') }));
    },
    state() {
      return { phase, cur, total: steps.length, code, info, pending, deadline, names: [...names], canSave: w.canSave(),
        canShortOnly: cur >= 0 && steps[cur].kind === 'long' && ['blocked', 'confirm', 'listen'].includes(phase),
        steps: steps.map((s) => ({ ...s })) };
    },
  };
  return w;
}
