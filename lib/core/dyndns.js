'use strict';

// Opt-in dynamic DNS: keeps ONE existing A record (the host of tls.acme.hostname) on the public IPv4 of the house.
// Default OFF: while disabled tick() makes zero outbound calls. Outbound (docs/flows.md section 11): the Cloudflare trace
// (1.1.1.1, 1.0.0.1: the house IP is looked up there) and api.cloudflare.com (key, host name, IP), nothing else.
// The Cloudflare key is the one of tls.acme: reused here, never returned, never logged, never stored in dyndns.state.
// Writes: only PATCH of that one record with {content, ttl, proxied:false} (or POST of it when createIfMissing). AAAA is only read.
// Not verified against the real Cloudflare or the real trace endpoint.

const net = require('net');
const { getSetting, setSetting } = require('./db');
const { cloudflare, req, ID, scrub, AcmeError } = require('./acme');
const tls = require('./tls');

const TRACE = ['https://1.1.1.1/cdn-cgi/trace', 'https://1.0.0.1/cdn-cgi/trace'];
const TRACE_HOSTS = new Set(['1.1.1.1', '1.0.0.1']);
const DEFAULTS = { enabled: false, intervalMin: 5, ttl: 120, createIfMissing: false, source: 'cloudflare' };
const MIN = 60000;
const DAY = 86400000;
const RATE_MS = 10000;

// not routable on the internet: a write of such an address would break the name, so nothing is written
const BL = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]]) BL.addSubnet(a, p, 'ipv4');
const CGNAT = new net.BlockList();
CGNAT.addSubnet('100.64.0.0', 10, 'ipv4');
const nonPublic = (ip) => BL.check(ip, 'ipv4') || CGNAT.check(ip, 'ipv4');

class DynError extends Error {
  constructor(code, detail = '', status = 200) { super(code); this.code = code; this.detail = detail; this.status = status; }
}
const MAP = { 'acme.cfAuth': 'dyndns.cfAuth', 'acme.zone': 'dyndns.zone', 'acme.dns': 'dyndns.dns', 'acme.timeout': 'dyndns.timeout', 'acme.network': 'dyndns.network' };
const toDyn = (e) => (e instanceof DynError ? e : new DynError(e instanceof AcmeError ? (MAP[e.code] || 'dyndns.network') : 'dyndns.network', e instanceof AcmeError ? e.detail : ''));

function createDynDns({ db, log = () => {}, onProblem = () => {}, fetchImpl = fetch, now = Date.now }) {
  let running = false;
  let nextAt = 0;
  let info = null; // last check/run, memory only: { at, code, zones, aaaa }
  const last = { check: 0, update: 0 };
  const cfg = () => ({ ...DEFAULTS, ...(getSetting(db, 'dyndns', {}) || {}) });
  const stateRow = () => ({ lastIp: null, lastUpdate: null, lastVerify: null, code: null, detail: '', fails: 0, ...(getSetting(db, 'dyndns.state', {}) || {}) });
  const acme = () => getSetting(db, 'tls.acme', {}) || {};

  async function publicIp() {
    let err = new DynError('dyndns.network');
    for (const u of TRACE) {
      try {
        const r = await req(fetchImpl, u, { hosts: TRACE_HOSTS, method: 'GET', headers: { Accept: 'text/plain' } });
        const m = r.status === 200 && /^ip=(\S+)$/m.exec(r.text);
        if (!m) { err = new DynError('dyndns.ip'); continue; }
        if (!net.isIPv4(m[1])) throw new DynError('dyndns.ip');
        if (CGNAT.check(m[1], 'ipv4')) throw new DynError('dyndns.cgnat');
        if (BL.check(m[1], 'ipv4')) throw new DynError('dyndns.notPublic');
        return m[1];
      } catch (e) { if (e instanceof DynError) throw e; err = toDyn(e); }
    }
    throw err;
  }

  // One pass. write=false is the dry run (GET only). -> { ip, action, current, zones, aaaa, wrote }; throws DynError
  async function run({ write, confirm = false, needCf = true }, c) {
    const a = acme();
    const host = String(a.hostname || '').toLowerCase();
    const token = a.cfApiToken;
    if (!host) throw new DynError('dyndns.noHost');
    let v;
    try { v = tls.validateNames([host]); } catch { throw new DynError('dyndns.noHost'); }
    if (v.hosts.length !== 1 || v.hosts[0] !== host) throw new DynError('dyndns.noHost');
    if (!token) throw new DynError('dyndns.noToken');
    const out = { ip: null, action: 'none', current: null, zones: 0, aaaa: false, wrote: false, cf: false };
    try {
      out.ip = await publicIp();
      const st = stateRow();
      if (!needCf && out.ip === st.lastIp && !st.code && st.lastVerify && now() - st.lastVerify < DAY) return out;
      out.cf = true;
      const cf = cloudflare({ fetchImpl, cfToken: token });
      const zl = await cf.call('GET', '/zones?per_page=50');
      const zones = (Array.isArray(zl.result) ? zl.result : []).filter((x) => x && typeof x.name === 'string');
      out.zones = zones.length;
      const zone = zones.filter((x) => host === x.name || host.endsWith(`.${x.name}`)).sort((x, y) => y.name.length - x.name.length)[0];
      if (!zone) throw new DynError('dyndns.zone');
      if (!ID.test(String(zone.id))) throw new DynError('dyndns.dns', 'unexpected zone id');
      if (host === zone.name) throw new DynError('dyndns.apex');
      const base = `/zones/${zone.id}/dns_records`;
      const find = async (type) => ((await cf.call('GET', `${base}?type=${type}&name=${encodeURIComponent(host)}&per_page=5`)).result || []);
      const recs = (await find('A')).filter((r) => r && r.type === 'A' && r.name === host && ID.test(String(r.id)));
      if (!write) { try { out.aaaa = (await find('AAAA')).some((r) => r && r.type === 'AAAA'); } catch { /* a hint only */ } }
      const body = { content: out.ip, ttl: c.ttl, proxied: false };
      const done = (j) => {
        const r = j && j.result;
        if (!r || r.content !== out.ip || r.proxied !== false) throw new DynError('dyndns.dns', 'unexpected answer');
        out.wrote = true;
      };
      if (recs.length === 0) {
        out.action = 'create';
        if (!c.createIfMissing) throw new DynError('dyndns.noRecord');
        if (write) done(await cf.call('POST', base, { type: 'A', name: host, ...body }));
        return out;
      }
      if (recs.length > 1) throw new DynError('dyndns.multiple');
      const rec = recs[0];
      out.current = { content: String(rec.content), ttl: rec.ttl, proxied: rec.proxied === true };
      if (rec.proxied === true) throw new DynError('dyndns.proxied');
      if (net.isIPv4(rec.content) && nonPublic(rec.content) && !confirm) throw new DynError('dyndns.lanRecord');
      if (rec.content === out.ip) return out;
      out.action = 'update';
      if (write) done(await cf.call('PATCH', `${base}/${rec.id}`, body));
      return out;
    } catch (e) {
      const d = toDyn(e);
      d.out = out;
      d.detail = scrub(d.detail, token);
      throw d;
    }
  }

  async function guarded(kind, fn) {
    if (running) throw new DynError('dyndns.busy', '', 409);
    const t = now();
    if (last[kind] && t - last[kind] < RATE_MS) throw new DynError('dyndns.rate', '', 429);
    last[kind] = t;
    running = true;
    try { return await fn(); } finally { running = false; }
  }

  const fail = (e) => ({ ok: false, code: e.code, detail: e.detail || '', ip: e.out ? e.out.ip : null, action: e.out ? e.out.action : 'none', current: e.out ? e.out.current : null, zones: e.out ? e.out.zones : 0, aaaa: e.out ? e.out.aaaa : false });
  const good = (o) => ({ ok: true, ip: o.ip, action: o.action, current: o.current, zones: o.zones, aaaa: o.aaaa });

  // dry run: reads only, works while disabled, writes nothing
  const check = () => guarded('check', async () => {
    try {
      const o = await run({ write: false }, cfg());
      info = { at: now(), code: null, zones: o.zones, aaaa: o.aaaa };
      return good(o);
    } catch (e) { const r = fail(toDyn(e)); info = { at: now(), code: r.code, zones: r.zones, aaaa: r.aaaa }; return r; }
  });

  // after a pass with a write or a verify: state row only when it changed
  function remember(next) {
    const cur = stateRow();
    const merged = { ...cur, ...next };
    if (JSON.stringify(merged) !== JSON.stringify(cur)) setSetting(db, 'dyndns.state', merged);
  }

  const update = ({ confirm = false } = {}) => guarded('update', async () => {
    try {
      const o = await run({ write: true, confirm: confirm === true }, cfg());
      const t = now();
      remember({ lastIp: o.ip, lastVerify: t, ...(o.wrote ? { lastUpdate: t } : {}), code: null, detail: '', fails: 0 });
      if (o.wrote) log('Dynamic DNS record updated', 'info', { code: 'dyndns.updated' });
      info = { at: t, code: null, zones: o.zones, aaaa: false };
      return good(o);
    } catch (e) { const r = fail(toDyn(e)); if (r.code === 'dyndns.lanRecord') last.update = 0; /* the confirmed retry follows at once */ log('Dynamic DNS update failed', 'warn', { code: r.code }); info = { at: now(), code: r.code, zones: r.zones, aaaa: false }; return r; }
  });

  async function tick() {
    const c = cfg();
    if (!c.enabled) return 'off';
    if (running) return 'busy';
    const t = now();
    if (t < nextAt) return 'wait';
    running = true;
    try {
      let o;
      try {
        o = await run({ write: true, needCf: false }, c);
      } catch (e) {
        const d = toDyn(e);
        const st = stateRow();
        const fails = st.fails + 1;
        nextAt = t + Math.min(60 * MIN, c.intervalMin * MIN * 2 ** fails);
        remember({ code: d.code, detail: d.detail, fails });
        info = { at: t, code: d.code, zones: d.out ? d.out.zones : 0, aaaa: false };
        log('Dynamic DNS update failed', 'warn', { code: d.code });
        if (fails === 3) onProblem();
        return 'failed';
      }
      nextAt = t + c.intervalMin * MIN;
      info = { at: t, code: null, zones: o.zones, aaaa: false };
      if (o.cf) remember({ lastIp: o.ip, lastVerify: t, ...(o.wrote ? { lastUpdate: t } : {}), code: null, detail: '', fails: 0 });
      if (o.wrote) log('Dynamic DNS record updated', 'info', { code: 'dyndns.updated' });
      return o.wrote ? 'updated' : 'ok';
    } finally { running = false; }
  }

  function validate(b) {
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw new DynError('invalid body', '', 400);
    const n = { ...cfg() };
    const bad = (f) => new DynError(`invalid ${f}`, '', 400);
    for (const k of ['enabled', 'createIfMissing']) if (k in b) { if (typeof b[k] !== 'boolean') throw bad(k); n[k] = b[k]; }
    for (const [k, lo, hi] of [['intervalMin', 1, 60], ['ttl', 60, 300]]) if (k in b) { if (!Number.isInteger(b[k]) || b[k] < lo || b[k] > hi) throw bad(k); n[k] = b[k]; }
    if ('source' in b) { if (b.source !== 'cloudflare') throw bad('source'); n.source = b.source; }
    return { enabled: n.enabled, intervalMin: n.intervalMin, ttl: n.ttl, createIfMissing: n.createIfMissing, source: n.source };
  }

  return {
    view: () => { const a = acme(); return { settings: cfg(), hostname: String(a.hostname || ''), hasToken: Boolean(a.cfApiToken), state: { ...stateRow(), lastCheck: info }, running }; },
    save(body) { const n = validate(body); setSetting(db, 'dyndns', n); nextAt = 0; return this.view(); },
    check,
    update,
    tick,
    flags: () => ({ failing: cfg().enabled === true && stateRow().fails >= 3 }),
  };
}

module.exports = { createDynDns, DynError, TRACE, TRACE_HOSTS, DEFAULTS };
