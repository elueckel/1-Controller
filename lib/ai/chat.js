'use strict';

// User-app chat. A question gets an answer; a wish gets a confirmation card written by the server, and nothing runs until the same
// user confirms it in the same session. History and cards are in memory only (a restart drops them, which fails safe).
const crypto = require('crypto');
const { getSetting, setSetting } = require('../core/db');
const { AiError } = require('./drafts');
const { touchesLock, sendsOut } = require('../panels/model');
const { sanitize } = require('./catalogue');
const { buildChatMessages } = require('./prompt');
const { buildChatContext } = require('./context');
const i18n = require('../core/i18n');
const { INTENT_TYPES, CHAT_SCHEMA, parseReply, resolve, authorize, execute } = require('./intents');

const MAX_TEXT = 300;
const PER_DAY = 30;
const CARD_MS = 120000;
const MAX_CARDS = 200;
const MAX_TURNS = 6;
const IDLE_MS = 24 * 3600000;
const DAY = 86400000;
const UNDERSTOOD = 'Sorry, I did not understand that. Please say it another way.';

class ChatError extends Error {
  constructor(status, message, retryAfterSec) { super(message); this.status = status; this.retryAfterSec = retryAfterSec; }
}

const blocked = (r) => (touchesLock(r) ? 'touches a lock' : sendsOut(r) ? 'sends alerts' : null);

class AiChat {
  constructor({ db, bus, drafts, runtime = null, now = Date.now, log = () => {} }) {
    Object.assign(this, { db, bus, drafts, runtime, now, log });
    this.convs = new Map(); // tokenId -> {at, userId, turns}
    this.cards = new Map(); // id -> card
    if (bus) {
      bus.on('user.revoked', ({ tokenId }) => { this.convs.delete(tokenId); for (const [id, c] of this.cards) if (c.tokenId === tokenId) this.cards.delete(id); });
      bus.on('user.changed', ({ userId }) => { for (const [k, c] of this.convs) if (c.userId === userId) this.convs.delete(k); for (const [id, c] of this.cards) if (c.userId === userId) this.cards.delete(id); });
    }
  }

  // --- settings (admin) -------------------------------------------------------------------------------------------------------
  settings() {
    return { enabled: false, intents: [...INTENT_TYPES], variables: [], skipRules: [], skipCategories: [], logText: false, ...getSetting(this.db, 'ai.chat', {}) };
  }

  // chat is on only when the admin switched it on AND the provider is fully set up (the kill switch of every provider call)
  enabled() { return this.settings().enabled === true && this.drafts.ready(); }

  settingsView() {
    const { variables, ruleStore } = this.drafts;
    const rules = ruleStore.list();
    return {
      settings: this.settings(), providerReady: this.drafts.ready(), level: this.drafts.config().minimise,
      options: {
        variables: variables.list().filter((v) => !v.id.startsWith('climate-pause-')).map((v) => ({ id: v.id, name: v.name, type: v.type })),
        rules: rules.map((r) => ({ id: r.id, name: r.name, category: r.category || '', blocked: blocked(r) })),
        categories: [...new Set(rules.map((r) => r.category).filter(Boolean))],
      },
    };
  }

  saveSettings(b, actor) {
    const bad = (m) => { throw new AiError(400, m); };
    const cur = this.settings();
    const next = { ...cur };
    if (b.enabled !== undefined) {
      if (typeof b.enabled !== 'boolean') bad('enabled must be true or false');
      if (b.enabled && !this.drafts.ready()) bad('switch on the AI provider first');
      next.enabled = b.enabled;
    }
    if (b.logText !== undefined) { if (typeof b.logText !== 'boolean') bad('logText must be true or false'); next.logText = b.logText; }
    if (b.intents !== undefined) {
      if (!Array.isArray(b.intents) || !b.intents.every((i) => INTENT_TYPES.includes(i))) bad(`intents must be a list of ${INTENT_TYPES.join(', ')}`);
      next.intents = [...new Set(b.intents)];
    }
    if (b.variables !== undefined) {
      if (!Array.isArray(b.variables) || b.variables.length > 20) bad('variables must be a list of at most 20 entries');
      next.variables = b.variables.map((e) => {
        const v = e && typeof e.id === 'string' ? this.drafts.variables.get(e.id) : null;
        if (!v) bad('unknown variable');
        if (v.id.startsWith('climate-pause-')) bad('climate pause variables cannot be used');
        let values = [true, false];
        if (v.type !== 'boolean') {
          const ok = Array.isArray(e.values) && e.values.length >= 1 && e.values.length <= 10
            && e.values.every((x) => (v.type === 'number' ? typeof x === 'number' && Number.isFinite(x) : typeof x === 'string' && x.length >= 1 && x.length <= 60));
          if (!ok) bad(`${v.name}: give 1 to 10 allowed values of type ${v.type}`);
          values = [...new Set(e.values)];
        }
        return { id: v.id, values };
      });
    }
    if (b.skipRules !== undefined) {
      if (!Array.isArray(b.skipRules) || b.skipRules.length > 50) bad('skipRules must be a list of at most 50 rules');
      next.skipRules = b.skipRules.map((id) => {
        const r = typeof id === 'string' ? this.drafts.ruleStore.get(id) : null;
        if (!r) bad('unknown rule');
        if (blocked(r)) bad(`${r.name} ${blocked(r)} and can never be skipped`);
        return r.id;
      });
    }
    if (b.skipCategories !== undefined) {
      if (!Array.isArray(b.skipCategories) || b.skipCategories.length > 20 || !b.skipCategories.every((c) => typeof c === 'string' && c.length >= 1 && c.length <= 60)) bad('skipCategories must be a list of at most 20 texts of 1 to 60 characters');
      next.skipCategories = [...new Set(b.skipCategories)];
    }
    setSetting(this.db, 'ai.chat', next);
    this.drafts.audit({ event: 'chat-settings-changed', actor, result: 'ok', detail: `enabled=${next.enabled} intents=${next.intents.join(',')} vars=${next.variables.length} rules=${next.skipRules.length} categories=${next.skipCategories.length} logText=${next.logText}` });
    return this.settingsView();
  }

  skipsView() {
    if (!this.runtime) return [];
    return this.runtime.skips().map((s) => {
      const r = s.ruleId ? this.drafts.ruleStore.get(s.ruleId) : null;
      return { id: s.id, target: r ? r.name : s.category || '(deleted rule)', kind: s.ruleId ? 'rule' : 'category', from: s.from, until: s.until, by: s.by };
    });
  }

  cancelSkip(id, actor) {
    const n = this.runtime ? this.runtime.removeSkips({ id }) : 0;
    if (n) this.drafts.audit({ event: 'chat-skip-cancelled', actor, result: 'ok', detail: `skip ${String(id).slice(0, 12)}` });
    return n > 0;
  }

  usage(days = 30) {
    const since = this.now() - days * DAY;
    const calls = this.db.prepare("SELECT actor, COUNT(*) AS calls, COALESCE(SUM(COALESCE(prompt_tokens,0) + COALESCE(completion_tokens,0)),0) AS tokens FROM ai_audit WHERE feature = 'chat' AND event = 'provider-call' AND ts > ? GROUP BY actor").all(since);
    const conf = new Map(this.db.prepare("SELECT actor, COUNT(*) AS n FROM ai_audit WHERE event = 'chat-confirm' AND ts > ? GROUP BY actor").all(since).map((r) => [r.actor, r.n]));
    return calls.map((r) => ({ actor: r.actor, calls: r.calls, tokens: r.tokens, confirmed: conf.get(r.actor) || 0 }));
  }

  // message text is only ever in audit detail when logText is on; it is dropped after a week
  purgeText(days = 7) {
    return Number(this.db.prepare("UPDATE ai_audit SET detail = NULL WHERE feature = 'chat' AND event = 'provider-call' AND detail IS NOT NULL AND ts < ?").run(this.now() - days * DAY).changes || 0);
  }

  // --- conversation -----------------------------------------------------------------------------------------------------------
  turns(tokenId) { const c = this.convs.get(tokenId); return c ? c.turns.map((t) => ({ ...t })) : []; }
  clear(tokenId) { this.convs.delete(tokenId); for (const [id, c] of this.cards) if (c.tokenId === tokenId && c.state === 'pending') c.state = 'cancelled'; }

  _push(auth, role, text) {
    let c = this.convs.get(auth.tokenId);
    if (!c) { c = { at: 0, userId: auth.user.id, turns: [] }; this.convs.set(auth.tokenId, c); }
    c.at = this.now();
    c.turns.push({ role, text: sanitize(text, role === 'user' ? MAX_TEXT : 400) });
    c.turns = c.turns.slice(-MAX_TURNS);
  }

  _prune() {
    const now = this.now();
    for (const [k, c] of this.convs) if (now - c.at > IDLE_MS) this.convs.delete(k);
    for (const [id, c] of this.cards) if (c.expiresAt < now - 10 * 60000) this.cards.delete(id);
    while (this.cards.size >= MAX_CARDS) this.cards.delete(this.cards.keys().next().value);
  }

  suggestions({ auth, deps }) {
    return buildChatContext({ ...deps, auth, now: this.now() }).suggestions;
  }

  async ask({ auth, text, deps }) {
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT) throw new ChatError(400, `Write 1 to ${MAX_TEXT} characters.`);
    const actor = `app:${auth.user.name}`;
    const now = this.now();
    this._prune();
    const used = this.db.prepare("SELECT COUNT(*) AS n FROM ai_audit WHERE event = 'provider-call' AND feature = 'chat' AND actor = ? AND ts > ?").get(actor, now - DAY).n;
    if (used >= PER_DAY) throw new ChatError(429, 'Daily limit for the assistant reached. Try again tomorrow.');
    const ctx = buildChatContext({ ...deps, auth, now });
    const { messages, promptHash } = buildChatMessages({ nowText: ctx.data.now, data: ctx.data, history: this.turns(auth.tokenId), text, schema: CHAT_SCHEMA });
    let r;
    try {
      r = await this.drafts.call({ feature: 'chat', actor, messages, maxTokens: 400, json: true, meta: { promptHash } });
    } catch (err) {
      if (!(err instanceof AiError)) throw err;
      if (err.status === 409) throw new ChatError(404, 'not found'); // provider switched off meanwhile: same as the kill switch
      if (err.status === 429) throw new ChatError(429, 'The assistant is busy or at its limit. Try again later.', 60);
      throw new ChatError(503, 'Assistant unavailable');
    }
    const logText = this.settings().logText ? ` text=${sanitize(text, 200)}` : '';
    const p = parseReply(r.content);
    this._push(auth, 'user', text);
    if (!p.ok) {
      this.drafts.setAuditResult(r.auditId, 'invalid', `invalid answer${logText}`);
      this._push(auth, 'assistant', UNDERSTOOD);
      return { reply: UNDERSTOOD, choices: [], card: null, refused: [] };
    }
    const choices = [...new Set(p.choices.filter((c) => ctx.labels.has(c)).map((c) => sanitize(ctx.labels.get(c), 60)))];
    const actions = [];
    const lines = [];
    const refused = [];
    if (!choices.length) {
      for (const i of p.intents) {
        const a = resolve(i, ctx.refs, { now, tz: deps.tz });
        if (a.error) { refused.push(a.error); continue; }
        const v = authorize(a, { ...deps, lang: i18n.langFor(auth.user) }, auth, now);
        if (v.ok) { actions.push(a); lines.push(v.line); } else refused.push(v.why);
      }
    }
    let card = null;
    if (actions.length) {
      for (const c of this.cards.values()) if (c.tokenId === auth.tokenId && c.state === 'pending') c.state = 'superseded';
      card = { id: crypto.randomBytes(16).toString('base64url'), userId: auth.user.id, tokenId: auth.tokenId, actions, lines, expiresAt: now + CARD_MS, state: 'pending', results: null };
      this.cards.set(card.id, card);
    }
    this.drafts.setAuditResult(r.auditId, card ? 'card' : 'ok', `intents=${[...new Set(p.intents.map((i) => i.type))].join(',')} refused=${refused.length}${logText}`);
    this._push(auth, 'assistant', p.reply);
    return { reply: p.reply, choices, card: card ? { id: card.id, lines, validUntil: card.expiresAt } : null, refused };
  }

  _card(auth, id) {
    const c = typeof id === 'string' ? this.cards.get(id) : null;
    if (!c || c.userId !== auth.user.id || c.tokenId !== auth.tokenId) throw new ChatError(404, 'not found'); // no oracle for other people's cards
    return c;
  }

  async confirm({ auth, id, deps, ops }) {
    if (!this.enabled()) throw new ChatError(404, 'not found');
    const card = this._card(auth, id);
    const now = this.now();
    const actor = `app:${auth.user.name}`;
    if (card.state === 'running') throw new ChatError(409, 'Already running.');
    if (card.state === 'done') return { results: card.results, replayed: true };
    if (card.state !== 'pending') throw new ChatError(410, 'This request is no longer valid. Ask again.');
    if (card.expiresAt <= now) {
      card.state = 'cancelled';
      this.drafts.audit({ event: 'chat-confirm', actor, result: 'expired', feature: 'chat' });
      throw new ChatError(410, 'This request expired. Ask again.');
    }
    card.state = 'running'; // synchronously, before the first await: a second confirm gets 409
    const results = [];
    let denied = 0;
    const tally = [];
    try {
      for (let n = 0; n < card.actions.length; n++) {
        const a = card.actions[n];
        const v = authorize(a, { ...deps, lang: i18n.langFor(auth.user) }, auth, this.now()); // everything again, with fresh role, scopes and data
        if (!v.ok) { denied++; results.push({ text: card.lines[n], ok: false, detail: v.why }); tally.push(`${a.type}:denied`); continue; }
        const x = await execute(v.action, ops);
        results.push({ text: v.line, ok: x.ok, detail: x.detail });
        tally.push(`${a.type}:${x.ok ? 'ok' : 'failed'}`);
      }
    } finally {
      card.results = results;
      card.state = 'done';
    }
    const okN = results.filter((r) => r.ok).length;
    const result = okN === results.length ? 'ok' : okN ? 'partial' : denied === results.length ? 'denied' : 'failed';
    this.drafts.audit({ event: 'chat-confirm', actor, result, detail: tally.join(' '), feature: 'chat' });
    this._push(auth, 'assistant', `Confirmed: ${results.map((r) => `${r.text} - ${r.ok ? 'done' : r.detail}`).join('; ')}`);
    return { results };
  }

  cancel({ auth, id }) {
    const card = this._card(auth, id);
    if (card.state === 'running' || card.state === 'done') throw new ChatError(409, 'Already done.');
    if (card.state !== 'pending' && card.state !== 'cancelled') throw new ChatError(410, 'This request is no longer valid.');
    card.state = 'cancelled';
    return { ok: true };
  }
}

module.exports = { AiChat, ChatError };
