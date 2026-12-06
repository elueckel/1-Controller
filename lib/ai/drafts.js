'use strict';

// AI drafts: inert data until a human approves one. The only network call is generate() (an admin pressing Generate, provider enabled);
// ingest never touches rules or panels.
const crypto = require('crypto');
const { getSetting, setSetting } = require('../core/db');
const { chatComplete, listModels, ProviderError, PRESETS, DEFAULT_PROFILE, isLocalHost } = require('./provider');
const { buildMessages } = require('./prompt');
const { schemas, extractJson, CUT_HINT } = require('./schemas');
const { validateRule } = require('../rules/schema');
const { validatePanel } = require('../panels/store');
const { checkRule, checkPanel, LEVELS } = require('./policy');
const { aliasSalt, buildCatalogue, resolveAliases, sanitize, sha } = require('./catalogue');

const MAX_TEXT = 32 * 1024;
const MAX_RAW = 16 * 1024;
const MAX_OPEN = 200;
const KINDS = ['rule', 'scene', 'panel'];
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const HOUR = 3600000;
const DAY = 24 * HOUR;
const REQUESTS_PER_ACTOR = 5;
const REQUESTS_TOTAL = 20;
const STRIP = ['id', 'enabled', 'managedBy', 'position', 'lastFired', 'schemaVersion'];

class AiError extends Error {
  constructor(status, message, errors) { super(message); this.status = status; this.errors = errors; }
}

const SECRET_HEADER = /(pass(word|key)?|secret|token|api[_-]?key|pins?)$/i; // same idea as the backup redaction regex
const BAD_HEADERS = /^(authorization|proxy-.*|api-key|host|cookie|connection|transfer-encoding|content-.*)$/i;
const DEFAULTS = {
  enabled: false, url: '', model: '', apiKey: '', preset: 'custom', ...DEFAULT_PROFILE, timeoutMs: 30000, maxTokens: 6000, minimise: 'names',
  limits: { perHour: 10, perDay: 40, perActorHour: 10 }, price: { in: 0, out: 0, currency: 'EUR' }, insights: false, insightsPush: false,
};
const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

const AUDIT_COLS = { draftId: 'draft_id', promptHash: 'prompt_hash', catalogueHash: 'catalogue_hash', catalogueBytes: 'catalogue_bytes', model: 'model', providerHost: 'provider_host', durationMs: 'duration_ms', responseBytes: 'response_bytes', feature: 'feature', requestBytes: 'request_bytes', promptTokens: 'prompt_tokens', completionTokens: 'completion_tokens' };

class AiDrafts {
  // auth: createAuth() (isOn); fetchImpl: tests only
  constructor({ db, registry, groups, variables, calendar, notify, ruleStore, panels, auth = null, fetchImpl = fetch, log = () => {}, now = Date.now }) {
    Object.assign(this, { db, registry, groups, variables, calendar, notify, ruleStore, panels, auth, fetchImpl, log, now });
    this.busy = false;
  }

  // settings key 'ai': off by default, empty URL / key / model. apiKey is a secret (backup redaction matches the key name).
  config() {
    const c = getSetting(this.db, 'ai', {});
    return { ...DEFAULTS, ...c, extraHeaders: { ...(c.extraHeaders || {}) }, limits: { ...DEFAULTS.limits, ...c.limits }, price: { ...DEFAULTS.price, ...c.price } };
  }
  enabled() { return this.config().enabled === true; }

  // fully set up and the admin password is on (the kill switch for every provider call)
  ready(c = this.config()) {
    return Boolean(c.enabled === true && c.url && c.model && (c.apiKey || c.auth === 'none') && this.auth && this.auth.isOn());
  }

  settingsView() {
    const { apiKey, ...c } = this.config();
    return { ...c, apiKey: '', hasKey: Boolean(apiKey), passwordOn: Boolean(this.auth && this.auth.isOn()), ready: this.ready(), presets: PRESETS };
  }

  saveSettings(b, actor) {
    const bad = (m) => { throw new AiError(400, m); };
    const cur = this.config();
    const url = b.url === undefined ? cur.url : b.url;
    const model = b.model === undefined ? cur.model : b.model;
    if (typeof url !== 'string' || typeof model !== 'string' || (b.apiKey !== undefined && typeof b.apiKey !== 'string')) bad('url, model and apiKey must be text');
    for (const k of ['enabled', 'temperature', 'json', 'insights', 'insightsPush']) if (b[k] !== undefined && typeof b[k] !== 'boolean') bad(`${k} must be true or false`);
    const pick = (k, list) => { const v = b[k] === undefined ? cur[k] : b[k]; if (!list.includes(v)) bad(`${k} must be one of ${list.join(', ')}`); return v; };
    const preset = pick('preset', Object.keys(PRESETS));
    const auth = pick('auth', ['bearer', 'api-key', 'none']);
    const tokenParam = pick('tokenParam', ['max_tokens', 'max_completion_tokens']);
    const maxTokens = b.maxTokens === undefined ? cur.maxTokens : b.maxTokens;
    if (!int(maxTokens, 256, 16000)) bad('maxTokens must be 256 to 16000');
    const minimise = pick('minimise', LEVELS);
    let host = '';
    let hostname = '';
    if (url) {
      let u;
      try { u = new URL(url); } catch { bad('url is not a valid URL'); }
      if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || url.length > 200) bad('url must be http(s), at most 200 characters, without a user name or password');
      host = u.host;
      hostname = u.hostname;
    }
    if (auth === 'none' && url && !isLocalHost(hostname)) bad('a server without a key must be on your own network');
    if (model && !/^[\w.:/-]{1,100}$/.test(model)) bad('model contains characters that are not allowed');
    if (b.apiKey && b.apiKey.length > 4096) bad('apiKey is too long (max 4096)');
    let extraHeaders = cur.extraHeaders;
    if (b.extraHeaders !== undefined) {
      const e = b.extraHeaders;
      if (!e || typeof e !== 'object' || Array.isArray(e) || Object.keys(e).length > 4) bad('extraHeaders must be an object with at most 4 entries');
      for (const [k, v] of Object.entries(e)) {
        if (!/^[A-Za-z0-9-]{1,40}$/.test(k)) bad(`header name "${k.slice(0, 40)}" is not allowed`);
        if (BAD_HEADERS.test(k) || SECRET_HEADER.test(k)) bad(`header "${k}" is not allowed here; use the API key field for secrets`);
        if (typeof v !== 'string' || v.length > 200 || /[\r\n]/.test(v)) bad(`header "${k}" needs a text value of at most 200 characters without line breaks`);
      }
      extraHeaders = { ...e };
    }
    const timeoutMs = b.timeoutMs === undefined ? cur.timeoutMs : b.timeoutMs;
    if (!int(timeoutMs, 5000, 120000)) bad('timeoutMs must be 5000 to 120000');
    const l = { ...cur.limits, ...(b.limits && typeof b.limits === 'object' ? b.limits : {}) };
    if (!int(l.perHour, 1, 60) || !int(l.perDay, 1, 500) || !int(l.perActorHour, 1, 60)) bad('limits: perHour 1-60, perDay 1-500, perActorHour 1-60');
    const pr = { ...cur.price, ...(b.price && typeof b.price === 'object' ? b.price : {}) };
    if (![pr.in, pr.out].every((x) => typeof x === 'number' && x >= 0 && x <= 1000) || !/^[A-Z]{3}$/.test(pr.currency)) bad('price: in and out 0 to 1000 per 1M tokens, currency like EUR');
    let apiKey = auth === 'none' ? '' : b.apiKey || cur.apiKey; // blank keeps the stored key ...
    if (auth !== 'none' && !b.apiKey && cur.apiKey && host !== (cur.url ? new URL(cur.url).host : '')) {
      if (host) bad('enter the API key again when changing the server');
      apiKey = ''; // ... except when the server is cleared
    }
    const enabled = b.enabled === undefined ? cur.enabled : b.enabled;
    if (enabled && !(url && model && (apiKey || auth === 'none'))) bad('set the URL, the model and the API key before switching this on');
    if (enabled && !(this.auth && this.auth.isOn())) bad('turn on the admin password before switching this on');
    const insights = b.insights === undefined ? cur.insights : b.insights; // lowering the level needs insights:false in the same save
    if (insights && minimise !== 'log') bad('weekly insights need the data level "log"');
    setSetting(this.db, 'ai', {
      enabled, url, model, apiKey, preset, auth, temperature: b.temperature === undefined ? cur.temperature : b.temperature, tokenParam,
      json: b.json === undefined ? cur.json : b.json, extraHeaders, timeoutMs, maxTokens, minimise, limits: l, price: pr, insights,
      insightsPush: b.insightsPush === undefined ? cur.insightsPush : b.insightsPush,
    });
    this.audit({ event: 'settings-changed', actor, result: 'ok', detail: `enabled=${enabled} host=${host} auth=${auth} level=${minimise}` });
    return this.settingsView();
  }

  _checkLimits(actor, c) {
    const n = (ms, byActor) => this.db.prepare(`SELECT COUNT(*) AS n FROM ai_audit WHERE event = 'provider-call' AND ts > ?${byActor ? ' AND actor = ?' : ''}`).get(...[this.now() - ms, ...(byActor ? [actor] : [])]).n;
    if (n(HOUR) >= c.limits.perHour || n(DAY) >= c.limits.perDay || n(HOUR, true) >= c.limits.perActorHour) throw new AiError(429, 'too many provider calls; try again later');
  }

  // The one seam to the provider, shared by every feature (feature = name for accounting). meta: extra audit columns.
  // requireEnabled=false (Test connection): needs a complete config and the password, not the enabled switch.
  async call({ feature, actor, messages, maxTokens, json = true, meta = {}, requireEnabled = true }) {
    const c = this.config();
    if (!this.ready(requireEnabled ? c : { ...c, enabled: true })) throw new AiError(409, 'the AI provider is off or not fully set up');
    this._checkLimits(actor, c);
    // structured features ask for the setting itself; short ones pass a base and still get half of it as room for hidden reasoning
    if (feature !== 'ping') maxTokens = maxTokens ? Math.min(c.maxTokens, Math.max(maxTokens, Math.floor(c.maxTokens / 2))) : c.maxTokens; // the connection test keeps its fixed small limit
    if (this.busy) throw new AiError(429, 'a request is already running');
    this.busy = true; // set before the first await, so two presses cannot both pass
    try {
      const base = { ...meta, feature, model: c.model, providerHost: new URL(c.url).host };
      let r;
      try {
        r = await chatComplete({ url: c.url, apiKey: c.apiKey, model: c.model, messages, profile: c, json, maxTokens, timeoutMs: c.timeoutMs, fetchImpl: this.fetchImpl });
      } catch (err) {
        if (!(err instanceof ProviderError)) throw err;
        this.audit({ ...base, event: 'provider-call', actor, result: err.code, detail: err.message });
        this.log(`AI provider call failed (${err.code})`, 'err');
        throw Object.assign(new AiError(502, `the AI provider call failed (${err.code})`), { provider: { code: err.code, httpStatus: err.status, detail: err.detail } });
      }
      const auditId = this.audit({ ...base, model: r.model || c.model, event: 'provider-call', actor, result: 'ok', durationMs: r.ms, responseBytes: r.bytes, requestBytes: r.requestBytes,
        promptTokens: r.usage ? r.usage.prompt : null, completionTokens: r.usage ? r.usage.completion : null });
      return { ...r, auditId };
    } finally { this.busy = false; }
  }

  setAuditResult(id, result, detail) {
    this.db.prepare('UPDATE ai_audit SET result = ?, detail = ? WHERE id = ?').run(result, detail == null ? null : String(detail).slice(0, 300), id);
  }

  // Test connection: fixed text, no house data. Never includes the key.
  async ping(actor) {
    const messages = [{ role: 'system', content: 'Connection test.' }, { role: 'user', content: 'Reply with the JSON object {"ok":true}.' }];
    try {
      const r = await this.call({ feature: 'ping', actor, messages, maxTokens: 400, json: true, requireEnabled: false });
      let jsonOk = false;
      try { jsonOk = JSON.parse(r.content.replace(/^\s*```(?:json)?\s*|\s*```\s*$/gi, '')).ok === true; } catch { /* not JSON */ }
      return { ok: true, status: 'ok', httpStatus: 200, ms: r.ms, model: r.model, jsonOk, usage: r.usage };
    } catch (err) {
      if (!(err instanceof AiError) || err.status !== 502) throw err;
      const p = err.provider;
      return { ok: false, status: p.code, ...(p.httpStatus ? { httpStatus: p.httpStatus } : {}), ms: null, error: p.detail || err.message };
    }
  }

  // Fetch models button: GET <url>/models. b = the form values, typed but not saved. Counts toward the shared provider-call limits.
  // The stored key is only used for the stored host; a typed key always wins. Needs the admin password on, not the enabled switch.
  async models(b, actor) {
    const bad = (m) => { throw new AiError(400, m); };
    const c = this.config();
    const url = b.url === undefined ? c.url : b.url;
    const auth = b.auth === undefined ? c.auth : b.auth;
    if (typeof url !== 'string' || (b.apiKey !== undefined && typeof b.apiKey !== 'string') || !['bearer', 'api-key', 'none'].includes(auth)) bad('url and apiKey must be text, auth one of bearer, api-key, none');
    if (!url) bad('set the URL first');
    let u;
    try { u = new URL(url); } catch { bad('url is not a valid URL'); }
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || url.length > 200) bad('url must be http(s), at most 200 characters, without a user name or password');
    if (auth === 'none' && !isLocalHost(u.hostname)) bad('a server without a key must be on your own network');
    if (b.apiKey && b.apiKey.length > 4096) bad('apiKey is too long (max 4096)');
    const sameHost = Boolean(c.url) && new URL(c.url).host === u.host;
    const apiKey = auth === 'none' ? '' : b.apiKey || (sameHost ? c.apiKey : '');
    if (auth !== 'none' && !apiKey) bad('enter the API key first');
    if (!(this.auth && this.auth.isOn())) throw new AiError(409, 'turn on the admin password first');
    this._checkLimits(actor, c);
    if (this.busy) throw new AiError(429, 'a request is already running');
    this.busy = true;
    try {
      const base = { feature: 'models', providerHost: u.host };
      try {
        const r = await listModels({ url, apiKey, profile: { ...c, auth }, timeoutMs: c.timeoutMs, fetchImpl: this.fetchImpl });
        this.audit({ ...base, event: 'provider-call', actor, result: 'ok', responseBytes: r.bytes, detail: `${r.models.length} models` });
        return { ok: true, status: 'ok', models: r.models, total: r.total };
      } catch (err) {
        if (!(err instanceof ProviderError)) throw err;
        this.audit({ ...base, event: 'provider-call', actor, result: err.code, detail: err.message });
        this.log(`AI model list failed (${err.code})`, 'err');
        return { ok: false, status: err.code, ...(err.status ? { httpStatus: err.status } : {}), error: err.detail || err.message };
      }
    } finally { this.busy = false; }
  }

  usage(actor) {
    const c = this.config();
    const now = this.now();
    const n = (ms, byActor) => this.db.prepare(`SELECT COUNT(*) AS n FROM ai_audit WHERE event = 'provider-call' AND ts > ?${byActor ? ' AND actor = ?' : ''}`).get(...[now - ms, ...(byActor ? [actor] : [])]).n;
    const win = (ms) => {
      const r = this.db.prepare("SELECT COUNT(*) AS calls, SUM(prompt_tokens) AS p, SUM(completion_tokens) AS c FROM ai_audit WHERE event = 'provider-call' AND ts > ?").get(now - ms);
      return { calls: r.calls, promptTokens: r.p || 0, completionTokens: r.c || 0, cost: r.p == null && r.c == null ? null : ((r.p || 0) * c.price.in + (r.c || 0) * c.price.out) / 1e6 };
    };
    return {
      limits: c.limits, used: { hour: n(HOUR), day: n(DAY), actorHour: n(HOUR, true) }, last24h: win(DAY), last30d: win(30 * DAY),
      byFeature: this.db.prepare("SELECT COALESCE(feature, 'generate') AS feature, COUNT(*) AS calls, COALESCE(SUM(COALESCE(prompt_tokens,0) + COALESCE(completion_tokens,0)),0) AS tokens FROM ai_audit WHERE event = 'provider-call' AND ts > ? GROUP BY 1 ORDER BY calls DESC").all(now - 30 * DAY),
      price: c.price,
    };
  }

  // Admin presses Generate -> one provider call -> the answer goes through the same ingest pipeline as a pasted draft.
  async generate({ kind, prompt, actor }) {
    if (!KINDS.includes(kind)) throw new AiError(400, 'kind must be rule, scene or panel');
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 500) throw new AiError(400, 'prompt must be 1 to 500 characters');
    const c = this.config();
    if (!this.ready(c)) throw new AiError(409, 'the AI provider is off or not fully set up');
    const cat = this.catalogue();
    const clean = sanitize(prompt, 500);
    const { messages, promptHash } = buildMessages({ request: clean, catalogue: cat.catalogue, schema: kind === 'panel' ? schemas().panel : schemas().rule });
    const r = await this.call({ feature: 'generate', actor, messages, json: false, meta: { promptHash, catalogueHash: cat.hash, catalogueBytes: cat.bytes } });
    return this.ingest({ kind, source: 'provider', text: r.content, prompt: clean, model: c.model, actor, finishReason: r.finishReason });
  }

  // A user's wish for the admin to look at. Never calls the provider.
  request({ text, actor }) {
    const t = sanitize(text, 300);
    if (!t) throw new AiError(400, 'text is required');
    const n = (sql, ...a) => this.db.prepare(sql).get(...a).n;
    const since = this.now() - DAY;
    if (n("SELECT COUNT(*) AS n FROM ai_audit WHERE event = 'request-created' AND actor = ? AND ts > ?", actor, since) >= REQUESTS_PER_ACTOR
      || n("SELECT COUNT(*) AS n FROM ai_drafts WHERE source = 'request' AND created_at > ?", since) >= REQUESTS_TOTAL
      || n("SELECT COUNT(*) AS n FROM ai_drafts WHERE status IN ('pending','requested')") >= MAX_OPEN) throw new AiError(429, 'Too many requests today.');
    const id = crypto.randomUUID();
    this.db.prepare("INSERT INTO ai_drafts (id,kind,source,status,prompt,created_at) VALUES (?, 'scene', 'request', 'requested', ?, ?)").run(id, t, this.now());
    this.audit({ draftId: id, event: 'request-created', actor, result: 'ok' });
    return this.get(id);
  }

  catalogue() {
    const { registry, groups, variables, ruleStore, notify, calendar } = this;
    return buildCatalogue({ registry, groups, variables, ruleStore, notify, calendar, salt: aliasSalt(this.db) });
  }

  _row(r) {
    return r && { id: r.id, kind: r.kind, source: r.source, status: r.status, prompt: r.prompt, model: r.model, json: r.json ? JSON.parse(r.json) : null,
      raw: r.raw, errors: JSON.parse(r.errors), resultId: r.result_id, createdAt: r.created_at, decidedAt: r.decided_at, decidedBy: r.decided_by };
  }

  get(id) { return this._row(this.db.prepare('SELECT * FROM ai_drafts WHERE id = ?').get(id)); }

  list({ status } = {}) {
    const rows = status ? this.db.prepare('SELECT * FROM ai_drafts WHERE status = ? ORDER BY created_at DESC, rowid DESC').all(status)
      : this.db.prepare('SELECT * FROM ai_drafts ORDER BY created_at DESC, rowid DESC').all();
    return rows.map((r) => this._row(r));
  }

  audit(f) {
    const detail = f.detail == null ? null : String(f.detail).slice(0, 300);
    const c = (k) => (f[k] === undefined ? null : f[k]);
    return Number(this.db.prepare('INSERT INTO ai_audit (ts,draft_id,event,actor,result,prompt_hash,catalogue_hash,catalogue_bytes,model,provider_host,duration_ms,response_bytes,detail,feature,request_bytes,prompt_tokens,completion_tokens) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(this.now(), c('draftId'), f.event, f.actor, f.result, c('promptHash'), c('catalogueHash'), c('catalogueBytes'), c('model'), c('providerHost'), c('durationMs'), c('responseBytes'), detail, c('feature'), c('requestBytes'), c('promptTokens'), c('completionTokens')).lastInsertRowid);
  }

  queryAudit({ limit = 100, offset = 0, event, feature } = {}) {
    const where = [event && 'event = ?', feature && 'feature = ?'].filter(Boolean);
    const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
    const args = [event, feature].filter(Boolean);
    return {
      rows: this.db.prepare(`SELECT * FROM ai_audit${clause} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset),
      total: this.db.prepare(`SELECT COUNT(*) AS n FROM ai_audit${clause}`).get(...args).n,
    };
  }

  purge(days = 365) {
    return Number(this.db.prepare('DELETE FROM ai_audit WHERE ts < ?').run(this.now() - days * 86400000).changes || 0);
  }

  // resolve -> validator -> policy, on an already parsed object. -> {json, errors, denied}
  _check(kind, input, aliases) {
    const obj = resolveAliases(input, aliases);
    if (kind === 'panel') {
      const v = validatePanel(obj, this.panels.deps(), { strict: true });
      const strip = (l) => (Array.isArray(l) ? l.map((t) => { if (!isObj(t)) return t; const { id, ...rest } = t; return rest; }) : l);
      const json = v.panel && { ...v.panel, values: strip(v.panel.values), tiles: strip(v.panel.tiles) };
      const policy = checkPanel(v.panel, this.panels.deps());
      return { json, errors: [...v.errors, ...policy], denied: !v.errors.length && policy.length > 0 };
    }
    const v = validateRule(obj, this);
    const { id, enabled, schemaVersion, ...json } = v.rule;
    const policy = checkRule(v.rule, kind, this);
    return { json, errors: [...v.errors, ...policy], denied: !v.errors.length && policy.length > 0 };
  }

  ingest({ kind, source, text, prompt = '', model = '', actor, meta = {}, finishReason = null }) {
    if (!KINDS.includes(kind)) throw new AiError(400, 'kind must be rule, scene or panel');
    if (typeof text !== 'string') throw new AiError(400, 'text must be a string');
    if (this.db.prepare("SELECT COUNT(*) AS n FROM ai_drafts WHERE status IN ('pending','requested')").get().n >= MAX_OPEN) throw new AiError(429, 'too many open drafts; approve or reject some first');
    let json = null;
    let raw = null;
    let errors = [];
    let result = 'ok';
    const fail = (message) => { raw = text.slice(0, MAX_RAW); errors = [{ path: '', message }]; result = 'invalid'; };
    if (Buffer.byteLength(text) > MAX_TEXT) fail('text is larger than 32 KB');
    else {
      let obj = extractJson(text);
      if (obj === undefined) fail(finishReason === 'length' ? `the answer was cut off${CUT_HINT}` : 'not valid JSON');
      if (result === 'ok' && !isObj(obj)) fail('the JSON must be one object');
      if (result === 'ok') {
        const env = kind === 'panel' ? 'panel' : 'rule';
        if (isObj(obj[env])) obj = obj[env];
        obj = { ...obj };
        for (const k of STRIP) delete obj[k];
        const c = this._check(kind, obj, this.catalogue().aliases);
        ({ json, errors } = c);
        if (errors.length) result = c.denied ? 'denied' : 'invalid';
      }
    }
    const id = crypto.randomUUID();
    const status = result === 'ok' ? 'pending' : 'invalid';
    this.db.prepare('INSERT INTO ai_drafts (id,kind,source,status,prompt,model,json,raw,errors,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(id, kind, source, status, prompt, model, json ? JSON.stringify(json) : null, raw, JSON.stringify(errors), this.now());
    this.audit({ ...meta, draftId: id, event: 'draft-created', actor, result, model: model || null, promptHash: prompt ? sha(prompt) : null, detail: errors.map((e) => `${e.path}: ${e.message}`).join('; ') });
    return this.get(id);
  }

  // The only path to a real object, and it is created disabled / unpublished.
  approve(id, actor) {
    const d = this.get(id);
    if (!d) throw new AiError(404, 'not found');
    if (d.status !== 'pending') throw new AiError(409, `draft is ${d.status}, not pending`);
    const c = this._check(d.kind, d.json, this.catalogue().aliases);
    if (c.errors.length) {
      this.db.prepare('UPDATE ai_drafts SET errors = ? WHERE id = ?').run(JSON.stringify(c.errors), id);
      this.audit({ draftId: id, event: 'approve-failed', actor, result: 'failed', detail: c.errors.map((e) => `${e.path}: ${e.message}`).join('; ') });
      throw new AiError(422, 'the draft no longer passes the checks', c.errors);
    }
    let created;
    if (d.kind === 'panel') {
      const p = this.panels.save(c.json);
      if (this.panels.get(p.id).published !== null) { this.panels.unpublish(p.id); throw new AiError(500, 'panel was published; undone'); }
      created = { type: 'panel', id: p.id };
    } else {
      const newId = crypto.randomUUID();
      this.ruleStore.save({ ...c.json, id: newId, enabled: false, category: 'AI draft', note: `${c.json.note || ''} (AI draft ${id.slice(0, 8)})`.trim() });
      if (this.ruleStore.get(newId).enabled !== false) { this.ruleStore.delete(newId); throw new AiError(500, 'rule was not disabled; undone'); }
      created = { type: 'rule', id: newId };
    }
    this.db.prepare("UPDATE ai_drafts SET status = 'approved', result_id = ?, decided_by = ?, decided_at = ? WHERE id = ?").run(created.id, actor, this.now(), id);
    this.audit({ draftId: id, event: 'approved', actor, result: 'ok', detail: `${created.type} ${created.id}` });
    return { draft: this.get(id), created };
  }

  reject(id, actor) {
    const d = this.get(id);
    if (!d) throw new AiError(404, 'not found');
    if (!['pending', 'invalid', 'requested'].includes(d.status)) throw new AiError(409, `draft is ${d.status}`);
    this.db.prepare("UPDATE ai_drafts SET status = 'rejected', decided_by = ?, decided_at = ? WHERE id = ?").run(actor, this.now(), id);
    this.audit({ draftId: id, event: 'rejected', actor, result: 'ok' });
    return this.get(id);
  }
}

module.exports = { AiDrafts, AiError };
