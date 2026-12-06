// "Learn a button": waits for the next key press on the admin event stream and resolves with the key it came from.
// No imports (testable in Node), no texts: the caller translates result.code. Read-only: it only listens.
// resolves: { ok:true, entityId, name, room } | { ok:false, code: 'multiple'|'unknown'|'timeout'|'offline'|'cancelled', ... }
export function learnKey(es, { ms = 30000, settleMs = 1500, onTick } = {}) {
  let done;
  let cancel = () => {};
  const promise = new Promise((resolve) => {
    const started = Date.now();
    let first = null;
    let settle = null;
    let tick = null;
    let t = null;
    const finish = (res) => {
      es.removeEventListener('keypress', onPress);
      es.removeEventListener('error', onErr);
      clearTimeout(t); clearTimeout(settle); clearInterval(tick);
      if (!done) { done = true; resolve(res); }
    };
    function onPress(m) {
      let d;
      try { d = JSON.parse(m.data); } catch { return; }
      if (!d) return; // the stream is live: everything arriving after the listener starts is a new press
      if (!d.entityId) { if (!first) finish({ ok: false, code: 'unknown', device: d.device, channel: d.channelIndex }); return; }
      if (!first) { first = d; settle = setTimeout(() => finish({ ok: true, entityId: first.entityId, name: first.name, room: first.room }), settleMs); return; }
      if (d.entityId !== first.entityId) finish({ ok: false, code: 'multiple', names: [first.name, d.name] });
    }
    function onErr() { if (es.readyState === 2) finish({ ok: false, code: 'offline' }); }
    es.addEventListener('keypress', onPress);
    es.addEventListener('error', onErr);
    t = setTimeout(() => finish({ ok: false, code: 'timeout' }), ms);
    if (onTick) { tick = setInterval(() => onTick(Math.max(0, Math.ceil((ms - (Date.now() - started)) / 1000))), 1000); onTick(Math.ceil(ms / 1000)); }
    if (es.readyState === 2) finish({ ok: false, code: 'offline' });
    cancel = () => finish({ ok: false, code: 'cancelled' });
  });
  return { promise, cancel: () => cancel() };
}
