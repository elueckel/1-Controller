'use strict';

// Opt-in daily / weekly summary by e-mail (settings key 'mailReports'; 'reports' is the aggregates connector).
// Built only from numbers the app already has: energyToday for the energy totals, recorder.aggregate for zone temperatures.
// The recipient is ONLY the stored address: no route or caller may pass one in.
const { getSetting, setSetting } = require('../core/db');
const i18n = require('../core/i18n');
const { localDate } = require('../core/astro');
const { addDays, weekdayOf } = require('../core/holidays');
const { zonedMs, localMinutes } = require('../core/time');
const { energyToday } = require('./energy');
const { ADDRESS } = require('../web/channelsRoutes');
const { esc } = require('../web/adminShell');

const DEFAULTS = { enabled: false, to: '', at: '07:00', daily: false, weekly: true, weekday: 1, energy: true, heating: true };
const KINDS = ['daily', 'weekly'];
const BOOLS = ['enabled', 'daily', 'weekly', 'energy', 'heating'];
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.year}-${pad(d.month)}-${pad(d.day)}`;

function validate(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Error('body must be an object');
  for (const k of Object.keys(b)) if (!(k in DEFAULTS)) throw new Error(`unknown field ${k}`);
  const out = { ...DEFAULTS, ...b };
  if (typeof out.to !== 'string' || out.to.length > 200 || (out.to !== '' && !ADDRESS.test(out.to))) throw new Error('to must be one e-mail address');
  if (typeof out.at !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(out.at)) throw new Error('at must be HH:MM');
  if (!Number.isInteger(out.weekday) || out.weekday < 0 || out.weekday > 6) throw new Error('weekday must be 0-6');
  for (const k of BOOLS) if (typeof out[k] !== 'boolean') throw new Error(`${k} must be true or false`);
  return out;
}

// data: {fromMs, toMs, energy?: {state, days:[{ms, p, u, i, e}]}, heating?: {testMode, zones:[{name, status, min, avg, max}]}} -> {subject, text, html}
function formatReport(data, { kind = 'daily', lang = i18n.household(), tz = 'UTC', test = false } = {}) {
  const T = (k, p) => i18n.t(lang, k, p);
  const num = (v, d) => (typeof v === 'number' ? i18n.fmtNumber(lang, v, d) : '-');
  const from = i18n.fmtDate(lang, data.fromMs, tz);
  const to = i18n.fmtDate(lang, data.toMs - 1, tz);
  const subject = (test ? T('mailReports.mail.testPrefix') : '') + (kind === 'weekly' ? T('mailReports.subject.weekly', { from, to }) : T('mailReports.subject.daily', { date: from }));
  const lines = [];
  const e = data.energy;
  if (e) {
    lines.push(T('mailReports.mail.energy.heading'));
    if (e.state === 'notSet') lines.push(T('mailReports.mail.energy.notSet'));
    else if (e.state === 'noHistory') lines.push(T('mailReports.mail.energy.noHistory'));
    else {
      const sum = (k) => (e.days.some((d) => typeof d[k] === 'number') ? e.days.reduce((a, d) => a + (d[k] || 0), 0) : null);
      for (const [k, key] of [['p', 'produced'], ['u', 'used'], ['i', 'imported'], ['e', 'exported']]) lines.push(T(`mailReports.mail.energy.${key}`, { v: num(sum(k), 2) }));
      if (e.days.length > 1) for (const d of e.days) lines.push(T('mailReports.mail.energy.dayLine', { date: i18n.fmtDate(lang, d.ms, tz), p: num(d.p, 2), u: num(d.u, 2), i: num(d.i, 2), e: num(d.e, 2) }));
    }
    lines.push('');
  }
  const h = data.heating;
  if (h) {
    lines.push(T('mailReports.mail.heating.heading'));
    if (!h.zones.length) lines.push(T('mailReports.mail.heating.noZones'));
    for (const z of h.zones) {
      lines.push(typeof z.avg === 'number' ? T('mailReports.mail.heating.zone', { name: z.name, min: num(z.min, 1), max: num(z.max, 1), avg: num(z.avg, 1) }) : T('mailReports.mail.heating.zoneNoTemp', { name: z.name }));
      if (z.status) lines.push(T('mailReports.mail.heating.status', { status: z.status }));
    }
    if (h.testMode) lines.push(T('mailReports.mail.heating.testMode'));
    lines.push('');
  }
  lines.push(T('mailReports.mail.footer'));
  const text = lines.join('\n');
  return { subject, text, html: `<pre>${esc(text)}</pre>` };
}

class MailReports {
  constructor({ db, notify, energy, recorder, registry, climate, calendar, log = () => {}, now = Date.now }) {
    Object.assign(this, { db, notify, energy, recorder, registry, climate, calendar, log, now });
    this.timer = null;
  }

  settings() { return { ...DEFAULTS, ...getSetting(this.db, 'mailReports', {}) }; }
  save(b) { const s = validate(b); setSetting(this.db, 'mailReports', s); return s; }
  last() { return getSetting(this.db, 'mailReports.last', {}); }

  // daily = the previous local day, weekly = the 7 local days ending yesterday (zonedMs keeps DST days at 23/25 h)
  period(kind, nowMs) {
    const tz = this.calendar.timeZone();
    const t = localDate(new Date(nowMs), tz);
    return { fromMs: zonedMs(addDays(t.year, t.month, t.day, kind === 'weekly' ? -7 : -1), 0, tz), toMs: zonedMs(t, 0, tz), t };
  }

  gather(kind, nowMs) {
    const s = this.settings();
    const tz = this.calendar.timeZone();
    const { fromMs, toMs, t } = this.period(kind, nowMs);
    const data = { fromMs, toMs };
    if (s.energy) {
      const es = this.energy.settings();
      const days = [];
      let state = 'ok';
      for (let i = kind === 'weekly' ? -7 : -1; i <= -1 && state === 'ok'; i += 1) {
        const dayStart = zonedMs(addDays(t.year, t.month, t.day, i), 0, tz);
        const r = energyToday({ recorder: this.recorder, registry: this.registry, settings: es, tz, nowMs: zonedMs(addDays(t.year, t.month, t.day, i + 1), 0, tz) - 1 });
        if (!r.configured) state = 'notSet';
        else if (r.history !== 'ok') state = 'noHistory';
        else days.push({ ms: dayStart, p: r.today.producedKWh, u: r.today.usedKWh, i: r.today.importedKWh, e: r.today.exportedKWh });
      }
      data.energy = { state, days };
    }
    if (s.heating) {
      const fromSec = Math.round(fromMs / 1000);
      const toSec = Math.round(toMs / 1000);
      const zones = this.climate.zonesView().map((z) => {
        const o = { name: z.name, status: z.statusText || '' };
        const id = z.temperatureEntityId;
        if (id && this.recorder.state === 'ok' && this.recorder.get(id)) {
          for (const st of ['min', 'avg', 'max']) o[st] = this.recorder.aggregate(id, st, fromSec, toSec);
        }
        return o;
      });
      data.heating = { zones, testMode: !this.climate.settings().enabled };
    }
    return data;
  }

  build(kind, { nowMs = this.now(), test = false } = {}) {
    return formatReport(this.gather(kind, nowMs), { kind, lang: i18n.household(), tz: this.calendar.timeZone(), test });
  }

  async send(kind, { test = false } = {}) {
    const to = this.settings().to;
    const fail = (code) => Object.assign(new Error(code), { code });
    if (!to) throw fail('mailReports.noAddress');
    if (!this.notify.settings().smtp.host) throw fail('smtp.noHost');
    const r = this.build(kind, { test });
    await this.notify.email({ to, subject: r.subject, body: r.html, text: r.text });
  }

  // ponytail: same shape as Backups.tick; last[kind] is written BEFORE sending, so a restart never double-sends
  // and a failure is not retried every minute (the next try is the next day).
  async tick() {
    const s = this.settings();
    if (!s.enabled) return;
    const nowMs = this.now();
    const tz = this.calendar.timeZone();
    const t = localDate(new Date(nowMs), tz);
    const today = ymd(t);
    const late = localMinutes(new Date(nowMs), tz) - (Number(s.at.slice(0, 2)) * 60 + Number(s.at.slice(3, 5)));
    if (late < 0 || late >= 10) return;
    for (const kind of KINDS) {
      if (!s[kind] || (kind === 'weekly' && weekdayOf(t.year, t.month, t.day) !== s.weekday)) continue;
      if (this.last()[kind] === today) continue;
      setSetting(this.db, 'mailReports.last', { ...this.last(), [kind]: today, at: nowMs, ok: null, code: null, error: null });
      try {
        await this.send(kind);
        setSetting(this.db, 'mailReports.last', { ...this.last(), ok: true });
      } catch (err) {
        const pass = this.notify.settings().smtp.pass;
        const msg = String(err.message || 'failed');
        this.log('Mail report failed', 'warn', { code: 'mailreports.failed' });
        setSetting(this.db, 'mailReports.last', { ...this.last(), ok: false, code: err.code || 'smtp.failed', error: (pass ? msg.split(pass).join('***') : msg).slice(0, 200) });
      }
    }
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { this.tick().catch(() => {}); }, 60000);
    this.timer.unref();
  }

  stop() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }

  status() {
    const s = this.settings();
    let next = null;
    if (s.enabled && (s.daily || s.weekly)) {
      const nowMs = this.now();
      const tz = this.calendar.timeZone();
      const t = localDate(new Date(nowMs), tz);
      const mins = Number(s.at.slice(0, 2)) * 60 + Number(s.at.slice(3, 5));
      for (let d = 0; d <= 7 && !next; d += 1) {
        const day = addDays(t.year, t.month, t.day, d);
        if ((d > 0 || localMinutes(new Date(nowMs), tz) < mins) && (s.daily || weekdayOf(day.year, day.month, day.day) === s.weekday)) next = `${ymd(day)} ${s.at}`;
      }
    }
    return { enabled: s.enabled, next, last: this.last() };
  }
}

module.exports = { DEFAULTS, validate, formatReport, MailReports };
