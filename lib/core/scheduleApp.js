'use strict';
// Phone app access to named schedules (time profiles): who sees which one, and temporary skip/shift/off overrides.
// Policy lives here so the admin routes and the user port share one set of checks. No profile id leaves via appList/setOverride:
// the public handle is `sid`. Overrides never reach heating zones, lock rules or rules that message people (see Calendar.profilesOn, Runtime).
const crypto = require('node:crypto');
const astro = require('./astro');
const { addDays } = require('./holidays');
const { canSee, touchesLock, sendsOut, unlocksExternal } = require('../panels/model');

const MAX_DAYS = 31;
const MAX_SHIFT = 180;
const VIEW_KEYS = ['name', 'category', 'mode', 'at', 'days', 'day', 'month', 'dayMode', 'ordinal', 'weekday', 'everyMin', 'onHoliday'];
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.year}-${pad(d.month)}-${pad(d.day)}`;

class ScheduleError extends Error {
  constructor(status, message, code, extra = {}) { super(message); Object.assign(this, { status, code }, extra); }
}
const unknown = () => new ScheduleError(404, 'unknown schedule');

function createScheduleApp({ calendar, ruleStore, usage, log = () => {}, now = Date.now }) {
  const handleOf = (id) => crypto.createHash('sha256').update(`sched:${id}`).digest('base64url').slice(0, 12);
  const todayD = () => astro.localDate(new Date(now()), calendar.timeZone());
  const today = () => ymd(todayD());
  const maxUntil = () => { const t = todayD(); return ymd(addDays(t.year, t.month, t.day, MAX_DAYS)); };
  const realDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && ymd(addDays(+v.slice(0, 4), +v.slice(5, 7), +v.slice(8, 10), 0)) === v;

  // external: the external port also hides schedules of rules that lead to an unlock through variables
  function eligibility(profileId, external = false) {
    const p = calendar.getTimeProfile(profileId);
    if (!p || p.mode === 'once') return { ok: false, blockedBy: [] };
    const blockedBy = [];
    for (const u of usage.usedBy('timeProfile', profileId)) {
      if (u.type === 'zone') { blockedBy.push({ type: u.type, name: u.name, href: u.href }); continue; }
      if (u.type !== 'rule' && u.type !== 'scene') continue;
      const r = ruleStore.get(u.id);
      if (r && (touchesLock(r) || sendsOut(r) || r.managedBy || (external && unlocksExternal(r, ruleStore.cachedList())))) blockedBy.push({ type: u.type, name: u.name, href: u.href });
    }
    return { ok: !blockedBy.length, blockedBy };
  }

  const activeOverride = (id) => { const o = calendar.overrides()[id]; return o && o.until >= today() ? o : null; };

  function validOverride(body, profile) {
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const err = (code, msg) => new ScheduleError(400, msg, code);
    if (!['skip', 'shift', 'off'].includes(b.mode)) throw err('schedule.mode', 'mode must be skip, shift or off');
    const t = today();
    const max = maxUntil();
    const from = b.mode === 'off' ? t : (b.from === undefined ? t : b.from);
    if (!realDate(from) || !realDate(b.until)) throw err('schedule.range', 'from and until must be dates (YYYY-MM-DD)');
    if (from < t || from > b.until || b.until > max) throw err('schedule.range', `dates must lie between today and ${MAX_DAYS} days from now, from not after until`);
    const out = { mode: b.mode, from, until: b.until };
    if (b.mode === 'shift') {
      const s = b.shiftMin;
      if (!Number.isInteger(s) || s === 0 || Math.abs(s) > MAX_SHIFT) throw err('schedule.shift', `shiftMin must be a whole number of minutes, not 0, at most ${MAX_SHIFT} either way`);
      if (!['daily', 'yearly', 'monthly'].includes(profile.mode)) throw err('schedule.shift', 'this schedule cannot be shifted');
      for (const at of [profile.at, profile.onHoliday && profile.onHoliday.at]) {
        const c = /^(\d{1,2}):(\d{2})$/.exec(at || '');
        if (c) { const m = Number(c[1]) * 60 + Number(c[2]) + s; if (m < 0 || m > 1439) throw err('schedule.shift', 'the shifted time must stay within the same day'); }
      }
      out.shiftMin = s;
    }
    return out;
  }

  const stored = (o) => (o ? { mode: o.mode, from: o.from, until: o.until, ...(o.shiftMin ? { shiftMin: o.shiftMin } : {}), by: o.by } : null);

  function adminList() {
    return calendar.listTimeProfiles().map((p) => {
      const e = eligibility(p.id);
      return { id: p.id, name: p.name, visibleTo: calendar.appFlags()[p.id] || null, eligible: e.ok, blockedBy: e.blockedBy, override: stored(activeOverride(p.id)) };
    });
  }

  function logChange(code, text, name, p, o, min) {
    log(text, 'info', { code, params: { name, schedule: p.name, until: o ? o.until : '', min: min || 0 } });
  }

  function setVisibility(id, v) {
    if (v !== null && v !== 'household' && v !== 'admins') throw new ScheduleError(400, 'visibleTo must be household, admins or null', 'schedule.visibility');
    const p = calendar.getTimeProfile(id);
    if (!p) throw new ScheduleError(404, 'not found');
    if (v !== null) {
      const e = eligibility(id);
      if (!e.ok) throw new ScheduleError(409, 'this schedule cannot be shown in the app', 'schedule.notEligible', { usedBy: e.blockedBy });
    } else if (calendar.overrides()[id]) calendar.setOverride(id, null, today());
    calendar.setAppFlag(id, v);
    log('Schedule app visibility changed', 'info', { code: 'schedule.app', params: { name: 'admin', schedule: p.name, until: '', min: 0 } });
  }

  function view(id, p) {
    const o = {};
    for (const k of VIEW_KEYS) if (p[k] !== undefined) o[k] = p[k];
    return { sid: handleOf(id), ...o, canShift: ['daily', 'yearly', 'monthly'].includes(p.mode), override: stored(activeOverride(id)) };
  }

  const visibleIds = (role, external) => Object.entries(calendar.appFlags())
    .filter(([id, flag]) => canSee(role, flag) && calendar.getTimeProfile(id) && eligibility(id, external).ok).map(([id]) => id);

  function appList(role, external = false) {
    const items = visibleIds(role, external).map((id) => view(id, calendar.getTimeProfile(id))).sort((a, b) => a.name.localeCompare(b.name));
    return { today: today(), maxUntil: maxUntil(), maxShiftMin: MAX_SHIFT, items };
  }

  const find = (role, sid, external) => {
    const id = visibleIds(role, external).find((i) => handleOf(i) === sid);
    if (!id) throw unknown();
    return id;
  };

  function setOverride(role, sid, body, actor, external = false) {
    const id = find(role, sid, external);
    const p = calendar.getTimeProfile(id);
    const o = validOverride(body, p);
    const by = String(actor || '').slice(0, 40);
    calendar.setOverride(id, { ...o, by, at: now() }, today());
    logChange(`schedule.${o.mode}`, 'Schedule override set', by, p, o, o.shiftMin);
    return view(id, p);
  }

  function clearOverride(role, sid, actor, external = false) {
    const id = find(role, sid, external);
    const p = calendar.getTimeProfile(id);
    if (calendar.overrides()[id]) calendar.setOverride(id, null, today());
    logChange('schedule.cleared', 'Schedule override cleared', String(actor || '').slice(0, 40), p, null);
    return view(id, p);
  }

  function adminClearOverride(id) {
    const p = calendar.getTimeProfile(id);
    if (!p) throw new ScheduleError(404, 'not found');
    if (calendar.overrides()[id]) calendar.setOverride(id, null, today());
    logChange('schedule.cleared', 'Schedule override cleared', 'admin', p, null);
  }

  return { eligibility, handleOf, today, maxUntil, validOverride, adminList, setVisibility, appList, setOverride, clearOverride, adminClearOverride };
}

module.exports = { createScheduleApp, ScheduleError };
