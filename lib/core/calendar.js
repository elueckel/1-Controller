'use strict';

const { getSetting, setSetting } = require('./db');
const astro = require('./astro');

const DEFAULTS = {
  location: { source: 'hcu', latitude: null, longitude: null },
  holidays: { region: '', includeChristmasEveAndNewYearsEve: false },
  seasons: { springStartMonth: 3, summerStartMonth: 6, autumnStartMonth: 9, winterStartMonth: 12 },
};
const SEASONS = ['spring', 'summer', 'autumn', 'winter'];

// One temporary app override applied to a profile copy (the stored profile is never touched).
// ponytail: a clock time that would cross midnight is clamped to 00:00/23:59; the app validation refuses such shifts up front.
function applyOverride(p, o) {
  if (o.mode === 'skip' || o.mode === 'off') return { ...p, suspended: o.mode, overrideUntil: o.until };
  const shift = Number(o.shiftMin) || 0;
  if (o.mode !== 'shift' || p.mode === 'interval' || !shift) return p;
  const at = shiftAt(p.at, shift);
  const out = at === p.at ? p : { ...p, at };
  if (p.onHoliday && p.onHoliday.at) return { ...out, onHoliday: { ...p.onHoliday, at: shiftAt(p.onHoliday.at, shift) } };
  return out;
}
function shiftAt(at, shift) {
  const c = /^(\d{1,2}):(\d{2})$/.exec(at || '');
  if (c) {
    const m = Math.min(1439, Math.max(0, Number(c[1]) * 60 + Number(c[2]) + shift));
    return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  }
  const a = /^(sunrise|sunset)([+-]\d+)?$/.exec(at || '');
  if (!a) return at;
  const off = Number(a[2] || 0) + shift;
  return `${a[1]}${off ? (off > 0 ? '+' : '') + off : ''}`;
}
const ymdOf = (d) => `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;

// Whichever season's start month is the latest one <= month wins (winter wraps for free).
function seasonOf(month, starts = DEFAULTS.seasons) {
  const order = SEASONS.map((k) => [k, Number(starts[`${k}StartMonth`]) || DEFAULTS.seasons[`${k}StartMonth`]])
    .sort((a, b) => a[1] - b[1]);
  let cur = order[order.length - 1][0];
  for (const [k, start] of order) { if (start <= month) cur = k; else break; }
  return cur;
}

function homeLocationOf(state) {
  const loc = (state && state.home && state.home.location) || {};
  return {
    // The HCU packs the whole address into one comma-separated string without
    // spaces ("35619,Braunfels,Deutschland"); shown raw it reads as broken.
    city: String(loc.city || '').split(',').map((part) => part.trim()).filter(Boolean).join(', '),
    latitude: Number(loc.latitude),
    longitude: Number(loc.longitude),
    timeZoneId: (state && state.home && state.home.timeZoneId) || 'Europe/Berlin',
  };
}

function rowToCalendarEvent(row) {
  return { id: row.id, name: row.name, category: row.category || '',
           startDate: row.start_date, endDate: row.end_date, source: row.source || 'manual' };
}

class Calendar {
  constructor({ db, now = Date.now }) {
    this.db = db;
    this.now = now;
    this.home = { latitude: NaN, longitude: NaN, timeZoneId: 'Europe/Berlin' };
    // Read-mostly caches for the rules pass (every state change). Each is dropped by its writer below;
    // nothing else writes these tables/rows (restore applies at boot, before the db opens).
    this._settings = null;
    this._location = null;
    this._profiles = null;
    this._profilesById = null;
    this._events = null;
    this._eventsById = null;
    this._flags = null;
    this._ov = null;
    this._on = null;
  }

  settings() {
    // A copy per call: callers (routes) may mutate what they get.
    if (!this._settings) this._settings = this._readSettings();
    return structuredClone(this._settings);
  }

  _readSettings() {
    const s = getSetting(this.db, 'calendar', {});
    return {
      location: { ...DEFAULTS.location, ...s.location },
      holidays: { ...DEFAULTS.holidays, ...s.holidays },
      seasons: { ...DEFAULTS.seasons, ...s.seasons },
    };
  }

  setSettings(patch) {
    const cur = this.settings();
    const next = {};
    for (const k of Object.keys(DEFAULTS)) next[k] = { ...cur[k], ...(patch && patch[k]) };
    setSetting(this.db, 'calendar', next);
    this._settings = null;
    this._location = null;
    return next;
  }

  setHome({ latitude, longitude, timeZoneId }) {
    this.home = { latitude: Number(latitude), longitude: Number(longitude), timeZoneId: timeZoneId || 'Europe/Berlin' };
    this._location = null;
  }

  location() {
    if (!this._location) this._location = this._computeLocation();
    return { ...this._location };
  }

  _computeLocation() {
    if (!this._settings) this._settings = this._readSettings();
    const { location } = this._settings;
    const manual = location.source === 'manual';
    const latitude = manual && location.latitude !== null ? location.latitude : this.home.latitude;
    const longitude = manual && location.longitude !== null ? location.longitude : this.home.longitude;
    return {
      latitude: Number.isFinite(latitude) ? latitude : 52.52,
      longitude: Number.isFinite(longitude) ? longitude : 13.405,
      timeZoneId: this.home.timeZoneId || 'Europe/Berlin',
      fallback: !Number.isFinite(latitude),
    };
  }

  timeZone() { return this.location().timeZoneId; }

  context(ms = this.now()) {
    const loc = this.location();
    if (!this._settings) this._settings = this._readSettings();
    const s = this._settings; // read-only here
    const when = new Date(ms);
    const { sunriseMin, sunsetMin } = astro.astroMinutes(when, loc.latitude, loc.longitude, loc.timeZoneId);
    const date = astro.localDate(when, loc.timeZoneId);
    const pos = astro.sunPosition(when, loc.latitude, loc.longitude);
    return {
      nowMs: ms,
      nowMinute: astro.localMinutes(when, loc.timeZoneId),
      weekday: astro.localWeekday(when, loc.timeZoneId),
      year: date.year, month: date.month, day: date.day,
      sunriseMin, sunsetMin,
      sunElevationDeg: pos.elevation,
      sunAzimuthDeg: pos.azimuth,
      holidayRegion: s.holidays.region,
      holidayIncludeChristmasEveAndNewYearsEve: s.holidays.includeChristmasEveAndNewYearsEve,
      seasonStarts: s.seasons,
      timeProfiles: this.profilesOn(date),
      baseTimeProfiles: this.timeProfilesById(),
      calendarEvents: this.calendarEventsById(),
    };
  }

  // --- time profiles ----------------------------------------------------------
  listTimeProfiles() {
    if (!this._profiles) {
      this._profiles = this.db.prepare('SELECT * FROM time_profiles ORDER BY name').all()
        .map((r) => ({ id: r.id, name: r.name, ...JSON.parse(r.json) }));
    }
    return structuredClone(this._profiles);
  }

  getTimeProfile(id) { return this.listTimeProfiles().find((p) => p.id === id) || null; }

  saveTimeProfile(profile) {
    const { id, name, ...fields } = profile;
    const body = JSON.stringify(fields);
    const exists = this.db.prepare('SELECT 1 FROM time_profiles WHERE id=?').get(id);
    if (exists) this.db.prepare('UPDATE time_profiles SET name=?, json=? WHERE id=?').run(name, body, id);
    else this.db.prepare('INSERT INTO time_profiles (id,name,json) VALUES (?,?,?)').run(id, name, body);
    this._profiles = this._profilesById = null;
    return this.getTimeProfile(id);
  }

  deleteTimeProfile(id) {
    this.db.prepare('DELETE FROM time_profiles WHERE id=?').run(id);
    this._profiles = this._profilesById = null;
    this.setAppFlag(id, null);
    if (this.overrides()[id]) this.setOverride(id, null);
  }

  // --- app visibility and temporary overrides (settings rows timeProfiles.app / timeProfiles.overrides) ---
  appFlags() { return this._flags || (this._flags = getSetting(this.db, 'timeProfiles.app', {})); }

  setAppFlag(id, v) {
    const cur = this.appFlags();
    if (v === null ? !(id in cur) : cur[id] === v) return;
    const next = { ...cur };
    if (v === null) delete next[id]; else next[id] = v;
    setSetting(this.db, 'timeProfiles.app', next);
    this._flags = next;
  }

  // Raw rows (expired ones included: callers compare `until` with today). Same object until the next write.
  overrides() { return this._ov || (this._ov = getSetting(this.db, 'timeProfiles.overrides', {})); }

  setOverride(id, o, todayYmd) {
    const next = {};
    for (const [k, v] of Object.entries(this.overrides())) if (k !== id && (!todayYmd || v.until >= todayYmd)) next[k] = v;
    if (o) next[id] = o;
    setSetting(this.db, 'timeProfiles.overrides', next);
    this._ov = next;
    this._on = null;
  }

  // The profiles as they apply on one local date. Hands out the shared base object when no override covers
  // the date (the common case: nothing is copied in the rules pass), else a copy with the affected entries replaced.
  profilesOn(date) {
    const base = this.timeProfilesById();
    const ov = this.overrides();
    const key = ymdOf(date);
    const c = this._on;
    if (c && c.key === key && c.base === base && c.ov === ov) return c.map;
    let map = base;
    for (const [id, o] of Object.entries(ov)) {
      if (!base[id] || o.from > key || o.until < key) continue;
      if (map === base) map = { ...base };
      map[id] = applyOverride(base[id], o);
    }
    this._on = { key, base, ov, map };
    return map;
  }

  timeProfileCategories() {
    return [...new Set(this.listTimeProfiles().map((p) => (p.category || '').trim()).filter(Boolean))].sort();
  }

  // Shared, read-only (context() hands it to the engine every pass); copy before mutating.
  timeProfilesById() {
    if (!this._profilesById) {
      const out = {};
      this.listTimeProfiles().forEach((p) => { out[p.id] = p; });
      this._profilesById = out;
    }
    return this._profilesById;
  }

  // --- calendar events --------------------------------------------------------
  // `source` distinguishes user-entered rows ('manual') from rows the school
  // holiday refresh writes and replaces ('schoolHolidays').
  listCalendarEvents() {
    if (!this._events) this._events = this.db.prepare('SELECT * FROM calendar_events ORDER BY start_date, name').all().map(rowToCalendarEvent);
    return this._events.map((e) => ({ ...e }));
  }

  getCalendarEvent(id) {
    const row = this.db.prepare('SELECT * FROM calendar_events WHERE id=?').get(id);
    return row ? rowToCalendarEvent(row) : null;
  }

  saveCalendarEvent(e) {
    const source = e.source === 'schoolHolidays' ? 'schoolHolidays' : 'manual';
    const exists = this.db.prepare('SELECT 1 FROM calendar_events WHERE id=?').get(e.id);
    if (exists) {
      this.db.prepare('UPDATE calendar_events SET name=?, category=?, start_date=?, end_date=?, source=? WHERE id=?')
        .run(e.name, e.category || '', e.startDate, e.endDate, source, e.id);
    } else {
      this.db.prepare('INSERT INTO calendar_events (id,name,category,start_date,end_date,source) VALUES (?,?,?,?,?,?)')
        .run(e.id, e.name, e.category || '', e.startDate, e.endDate, source);
    }
    this._events = this._eventsById = null;
    return this.getCalendarEvent(e.id);
  }

  deleteCalendarEvent(id) {
    this.db.prepare('DELETE FROM calendar_events WHERE id=?').run(id);
    this._events = this._eventsById = null;
  }

  deleteCalendarEventsBySource(source) {
    this.db.prepare('DELETE FROM calendar_events WHERE source=?').run(source);
    this._events = this._eventsById = null;
  }

  calendarEventCategories() {
    return [...new Set(this.listCalendarEvents().map((e) => (e.category || '').trim()).filter(Boolean))].sort();
  }

  // Shared, read-only like timeProfilesById().
  calendarEventsById() {
    if (!this._eventsById) {
      const out = {};
      this.listCalendarEvents().forEach((e) => { out[e.id] = e; });
      this._eventsById = out;
    }
    return this._eventsById;
  }
}

module.exports = { Calendar, applyOverride, homeLocationOf, seasonOf };
