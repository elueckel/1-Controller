'use strict';

// Optional automatic day-ahead exchange price (P3). Outbound, owner-approved 2026-12-05, default OFF (setting `costs.spot` {enabled:false, zone:'DE-LU'}).
// ONE host (api.energy-charts.info, no key, no redirect), ONE call shape: GET /price?bzn=<zone>&start=<date>&end=<date>. Sent: the bidding zone and two dates, nothing else
// (no user, house or device data, no cookie, no referrer, a generic user agent). Hard limits: at most 1 call per hour and 24 per day (also for the button), a failure backs off.
// The answer is untrusted: JSON only, 512 KB, 10 s, strict shape (parseEnergyCharts of costsImport.js does the row checks). A failure never throws: status 'failed' with a fixed code;
// the prices then stay missing and the tariff's fallbackCt applies, marked as estimated, until a later call fills them (the days are then recalculated).
// Rows go to price_slot with imp NULL, fill only (INSERT OR IGNORE): a price imported by the owner is never overwritten. Read only for the house: no device write of any kind.
// Data: CC BY 4.0, Bundesnetzagentur | SMARD.de (via Energy-Charts, Fraunhofer ISE); the notice is shown on /tariffs, in the comparison on /energy-costs and in the app detail.

const { getSetting, setSetting } = require('../core/db');
const { zonedMs } = require('../core/time');
const { localDate, localMinutes } = require('../core/astro');
const { addDays } = require('../core/holidays');
const imp = require('./costsImport');

const HOST = 'api.energy-charts.info';
// Bidding zones as Energy-Charts names them: Germany/Luxembourg (default) and the neighbours a German-speaking owner may live in or next to. Anything else is the owner's decision (code change).
const ZONES = ['DE-LU', 'AT', 'CH', 'FR', 'NL', 'BE', 'DK1', 'DK2', 'SE4', 'PL', 'CZ', 'HU', 'IT-North'];
const DEFAULTS = { enabled: false, zone: 'DE-LU' };
const SETTING = 'costs.spot';
const STATE = 'costs.spot.state';
// fullDay: a day counts as covered from 72 of its 96 quarter hours (a few null values are normal; a short day has 92); less is fetched again, within the limits
const L = { bytes: 512 * 1024, timeoutMs: 10000, values: 3500, perDay: 24, gapMs: 3600000, backDays: 7, lastBackoffMs: 6 * 3600000, startMs: 5 * 60000, tickMs: 10 * 60000, publishMin: 13 * 60 + 30, fullDay: 72 };
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const pad = (n) => String(n).padStart(2, '0');
const dstr = (d) => `${d.year}-${pad(d.month)}-${pad(d.day)}`;
const fail = (status, code, msg) => { throw Object.assign(new Error(msg), { status, code }); };
const defaultSleep = (ms) => new Promise((r) => { setTimeout(r, ms).unref(); });

function createSpot({ db, now = Date.now, fetchImpl = fetch, sleep = defaultSleep, getTimeZone = () => 'UTC', hasSpotTariff = () => false, onChange = () => {}, log = () => {} }) {
  let busy = false;
  let started = false;
  const timers = [];

  const settings = () => {
    const s = getSetting(db, SETTING, {});
    return { enabled: s.enabled === true, zone: ZONES.includes(s.zone) ? s.zone : DEFAULTS.zone };
  };
  const loadState = () => ({ lastAt: null, ok: null, code: null, fails: 0, nextAt: null, day: null, calls: 0, rows: 0, ...getSetting(db, STATE, {}) });
  const dayKey = () => dstr(localDate(new Date(now()), getTimeZone()));
  const callsToday = (st) => (st.day === dayKey() ? st.calls : 0);

  function saveSettings(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'costs.invalid', 'body must be an object');
    for (const k of Object.keys(body)) if (k !== 'enabled' && k !== 'zone') fail(400, 'costs.invalid', `${k}: unknown key`);
    const cur = settings();
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') fail(400, 'costs.invalid', 'enabled must be true or false');
    if (body.zone !== undefined && !ZONES.includes(body.zone)) fail(400, 'costs.invalid', `zone must be one of ${ZONES.join(', ')}`);
    const next = { enabled: body.enabled === undefined ? cur.enabled : body.enabled, zone: body.zone === undefined ? cur.zone : body.zone };
    setSetting(db, SETTING, next);
    if (next.zone !== cur.zone) { const st = loadState(); st.fails = 0; st.nextAt = null; setSetting(db, STATE, st); } // another zone starts clean (the limits stay)
    return next;
  }

  const slotCount = (t0, t1) => db.prepare("SELECT COUNT(*) AS n FROM price_slot WHERE t >= ? AND t < ? AND (imp IS NULL OR imp IN (SELECT id FROM energy_import WHERE state = 'done'))").get(t0, t1).n;
  const daySec = (d) => Math.round(zonedMs(d, 0, getTimeZone()) / 1000);
  const published = () => localMinutes(new Date(now()), getTimeZone()) >= L.publishMin; // the day-ahead result is out around 13:00 CET

  // the local days that should have prices and have none (or part of a day): today-7 .. today (.. tomorrow after the publish time)
  function missing() {
    const today = localDate(new Date(now()), getTimeZone());
    const last = published() ? 1 : 0;
    const out = [];
    for (let n = -L.backDays; n <= last; n += 1) {
      const d = addDays(today.year, today.month, today.day, n);
      if (slotCount(daySec(d), daySec(addDays(d.year, d.month, d.day, 1))) < L.fullDay) out.push(d);
    }
    return out;
  }

  function status() {
    const st = loadState();
    const s = settings();
    const today = localDate(new Date(now()), getTimeZone());
    const tomorrow = addDays(today.year, today.month, today.day, 1);
    const has = (d) => slotCount(daySec(d), daySec(addDays(d.year, d.month, d.day, 1))) >= L.fullDay;
    const last = db.prepare("SELECT MAX(t) AS t FROM price_slot WHERE imp IS NULL OR imp IN (SELECT id FROM energy_import WHERE state = 'done')").get().t;
    return {
      ...s, zones: ZONES, hasSpotTariff: hasSpotTariff(), running: busy, lastAt: st.lastAt, ok: st.ok, code: st.code, fails: st.fails, nextAt: st.nextAt,
      callsToday: callsToday(st), maxPerDay: L.perDay, lastRows: st.rows, coverage: { today: has(today), tomorrow: has(tomorrow), until: last === null ? null : last + imp.SLOT },
      source: HOST, license: 'CC BY 4.0',
    };
  }

  // the body, capped while streaming (a fake fetch may only have text())
  async function readText(res) {
    const len = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : 0);
    if (len > L.bytes) throw Object.assign(new Error('size'), { code: 'size' });
    if (!res.body || typeof res.body.getReader !== 'function') { const t = await res.text(); if (t.length > L.bytes) throw Object.assign(new Error('size'), { code: 'size' }); return t; }
    const rd = res.body.getReader();
    const dec = new TextDecoder();
    let text = '';
    let n = 0;
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      n += value.length;
      if (n > L.bytes) { try { await rd.cancel(); } catch { /* aborted anyway */ } throw Object.assign(new Error('size'), { code: 'size' }); }
      text += dec.decode(value, { stream: true });
    }
    return text;
  }

  // one call for the span of the missing days -> rows stored. Throws { code } with a fixed code; nothing from the answer is quoted.
  async function call(zone, days) {
    const a = dstr(days[0]);
    const b = dstr(days[days.length - 1]);
    const url = `https://${HOST}/price?bzn=${zone}&start=${a}&end=${b}`;
    if (!ZONES.includes(zone) || !DATE.test(a) || !DATE.test(b) || new URL(url).hostname !== HOST) throw Object.assign(new Error('host'), { code: 'host' });
    let res;
    try {
      res = await fetchImpl(url, { method: 'GET', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(L.timeoutMs), headers: { Accept: 'application/json', 'User-Agent': 'AdvancedController' } });
    } catch (e) { throw Object.assign(new Error('network'), { code: e && e.name === 'TimeoutError' ? 'timeout' : 'network' }); }
    if (res.url && (() => { try { return new URL(res.url).hostname !== HOST; } catch { return true; } })()) throw Object.assign(new Error('host'), { code: 'host' });
    if (res.status !== 200) throw Object.assign(new Error('http'), { code: 'http' });
    const type = String((res.headers && typeof res.headers.get === 'function' && res.headers.get('content-type')) || '');
    if (!/^application\/json\b/i.test(type)) throw Object.assign(new Error('type'), { code: 'type' });
    let json;
    let text;
    try { text = await readText(res); } catch (e) { throw Object.assign(new Error('size'), { code: e && e.code === 'size' ? 'size' : 'network' }); }
    try { json = JSON.parse(text); } catch { throw Object.assign(new Error('format'), { code: 'format' }); }
    const ts = json && json.unix_seconds;
    const pr = json && json.price;
    if (!json || typeof json !== 'object' || Array.isArray(json) || !Array.isArray(ts) || !Array.isArray(pr) || ts.length !== pr.length || ts.length < 1 || ts.length > L.values) throw Object.assign(new Error('format'), { code: 'format' });
    if (typeof json.unit !== 'string' || !/^eur\s*\/\s*mwh$/i.test(json.unit)) throw Object.assign(new Error('format'), { code: 'format' });
    // a regular grid (15 min, or hourly for old days), ascending, and a window that fits the request
    const step = ts.length > 1 ? ts[1] - ts[0] : 900;
    const lo = daySec(days[0]) - 2 * 86400;
    const hi = daySec(addDays(days[days.length - 1].year, days[days.length - 1].month, days[days.length - 1].day, 1)) + 3 * 86400;
    if ((step !== 900 && step !== 3600) || ts.some((t, i) => !Number.isInteger(t) || t < lo || t > hi || (i > 0 && t - ts[i - 1] !== step))) throw Object.assign(new Error('format'), { code: 'format' });
    let parsed;
    try { parsed = imp.parseEnergyCharts(json, { interval: step / 60, now }); } catch { throw Object.assign(new Error('format'), { code: 'format' }); }
    if (!parsed.rows.length) throw Object.assign(new Error('empty'), { code: 'empty' });
    let added = 0;
    let first = null;
    db.exec('BEGIN');
    try {
      const put = db.prepare('INSERT OR IGNORE INTO price_slot (t, ct, imp) VALUES (?, ?, NULL)');
      for (const r of parsed.rows) if (put.run(r.t, r.v).changes) { added += 1; first = first === null ? r.t : Math.min(first, r.t); }
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch (_) { /* nothing open */ } throw Object.assign(new Error('store'), { code: 'store' }); }
    if (first !== null) onChange(first); // the days from there are recalculated (estimated prices become real)
    return added;
  }

  // One attempt. manual: the "fetch now" button (not delayed by the failure back-off, still bound by 1/h and 24/day). Returns { performed, ok, code }; never throws.
  async function fetchNow({ manual = false } = {}) {
    const s = settings();
    if (!s.enabled) return { performed: false, code: 'off' };
    if (!hasSpotTariff()) return { performed: false, code: 'noTariff' };
    if (busy) return { performed: false, code: 'busy' };
    const st = loadState();
    const t = now();
    if (st.lastAt !== null && t - st.lastAt < L.gapMs) return { performed: false, code: 'rate.hour', retryAt: st.lastAt + L.gapMs };
    if (callsToday(st) >= L.perDay) return { performed: false, code: 'rate.day' };
    if (!manual && st.nextAt !== null && t < st.nextAt) return { performed: false, code: 'backoff' };
    const days = missing();
    if (!days.length) return { performed: false, code: 'covered' };
    busy = true;
    // counted before the call: a crash or a hang still counts against the limit
    st.calls = callsToday(st) + 1; st.lastAt = t; st.day = dayKey();
    setSetting(db, STATE, st);
    try {
      const added = await call(s.zone, days);
      st.ok = true; st.code = null; st.fails = 0; st.nextAt = null; st.rows = added;
    } catch (e) {
      st.ok = false; st.code = e && typeof e.code === 'string' ? e.code : 'network'; st.fails += 1; st.nextAt = t + Math.min(L.lastBackoffMs, 3600000 * 2 ** st.fails);
      log(`spot prices: call failed (${st.code})`, 'warn', { code: 'costs.spotFailed' });
    } finally { busy = false; }
    setSetting(db, STATE, st);
    return { performed: true, ok: st.ok, code: st.code };
  }

  const tick = () => fetchNow().catch(() => {});
  function start() {
    if (started) return;
    started = true;
    // delayed first look (no burst after a restart or restore), then every 10 minutes; the 1-per-hour gap is kept by fetchNow, the timer only has to look often enough
    sleep(L.startMs).then(() => { if (started) tick(); });
    const every = setInterval(() => { if (started && settings().enabled) tick(); }, L.tickMs);
    every.unref();
    timers.push(every);
  }
  function stop() { started = false; for (const t of timers) clearInterval(t); timers.length = 0; }

  return { settings, saveSettings, status, fetchNow, start, stop, ZONES };
}

module.exports = { createSpot, ZONES, HOST, LIMITS: L };
