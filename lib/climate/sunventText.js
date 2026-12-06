'use strict';

// Server-side text for the sun & ventilation explanation (docs/sunvent-explain-sim-spec.md). PURE: no I/O.
// render(expl | journal entry, lang, tz) -> one sentence in the household language. Numbers get the decimal comma
// of the language, times come from hhmm(ms, tz); only numbers and area words, never entity or rule ids.

const i18n = require('../core/i18n');
const { hhmm } = require('../core/time');

const K = 'sunvent.fact.';

function render(e, lang, tz) {
  try {
    const T = (k, p) => i18n.t(lang, K + k, p);
    const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? i18n.fmtNumber(lang, Math.round(v * 10) / 10) : '?');
    const zone = tz || 'UTC';
    if (e.kind === 'config') return `${T('kind.config')}: ${(e.changes || []).join('; ')}.`; // the caller made the strings (names, no ids)
    const stageName = T(e.key === 'useSun' || e.useSun === true ? 'stage.useSun' : `stage.${Math.min(3, Math.max(0, e.stage | 0))}`);
    let head;
    if (e.kind === 'decision' && e.from !== e.to) head = T('head.change', { from: n(e.from), to: n(e.to), name: stageName });
    else if (e.kind && e.kind !== 'decision') head = T(`kind.${e.kind}`, { stage: n(e.stage), name: stageName });
    else head = T('head', { stage: n(e.stage), name: stageName });
    const p = e.p || {};
    if (e.kind === 'restore') return `${head}.`;
    const main = i18n.t(lang, `climate.sig.sunvent.why.${e.key}`, { c: n(p.c), s: n(p.s), r: n(p.r) });
    const facts = (e.facts || []).map(([code, q]) => {
      let key = code;
      const o = {};
      for (const [k, v] of Object.entries(q || {})) o[k] = typeof v === 'number' ? n(v) : v;
      if (q.sinceMs != null) { o.since = hhmm(q.sinceMs, zone); key += '.since'; }
      if (q.atMs != null) o.at = hhmm(q.atMs, zone);
      if (code === 'geoOff') key += `.${q.side}`;
      else if (code === 'room') key += `.${q.which}`;
      else if (code === 'data') key += `.${q.cause}`;
      else if (code === 'soon' && q.inMin == null) key += '.lead';
      else if (code === 'lage') { o.name = T(`lage.name.${q.w}`); key = q.max == null ? 'lage.cal' : 'lage.max'; }
      return T(key, o);
    });
    return `${head}: ${main}${facts.length ? ` ${facts.join('; ')}.` : ''}`;
  } catch (err) {
    return ''; // an explanation must never break a tick or an API answer
  }
}

// The same for a ventilation area (docs/sunvent-vent-plan.md): an explanation or a journal entry {kind?, level, from?, to?, key, p, facts}.
// Only numbers and the level names, never an id. Returns '' on any error.
const V = 'sunvent.vent.';

function renderVent(e, lang, tz) {
  try {
    const T = (k, p) => i18n.t(lang, V + k, p);
    const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? i18n.fmtNumber(lang, Math.round(v * 10) / 10) : '?');
    const zone = tz || 'UTC';
    const lv = (l) => { const i = Math.min(3, Math.max(0, l | 0)); return e.pos && i > 0 ? T('level.pos', { n: i, top: e.pos.top[i], bottom: e.pos.bottom[i] }) : T(`level.${i}`); };
    if (e.kind === 'config') return `${T('fact.kind.config')}: ${(e.changes || []).join('; ')}.`;
    let head;
    if (e.kind === 'decision' && e.from !== e.to) head = T('fact.head.change', { from: lv(e.from), to: lv(e.to) });
    else if (e.kind && e.kind !== 'decision') head = T(`fact.kind.${e.kind}`, { name: lv(e.level) });
    else head = T('fact.head', { name: lv(e.level) });
    const p = e.p || {};
    const main = T(`why.${e.key}`, { r: n(p.r), o: n(p.o), base: n(p.base) });
    const facts = (e.facts || []).map(([code, q]) => {
      let key = code;
      const o = {};
      for (const [k, v] of Object.entries(q || {})) o[k] = typeof v === 'number' ? n(v) : v;
      if (q.atMs != null) o.at = hhmm(q.atMs, zone);
      if (code === 'presence') key += q.state === 'unknown' ? '.unknown' : `.${q.state}.${q.src}`;
      else if (code === 'cooling') { o.max = o.max ?? '?'; key += q.mode === 'auto' ? (q.on ? '.on' : '.off') : (q.on ? '.fixedOn' : '.fixedOff'); }
      else if (code === 'pending') o.name = lv(q.to);
      else if (code === 'table') key += `.${q.which}.${q.src}`;
      return T(`fact.${key}`, o);
    });
    return `${head}: ${main}${facts.length ? ` ${facts.join('; ')}.` : ''}`;
  } catch (err) {
    return '';
  }
}

module.exports = { render, renderVent };
