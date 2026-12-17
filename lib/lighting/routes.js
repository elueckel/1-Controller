'use strict';

// Outdoor lighting, admin port only (the user port mounts nothing of this). Save never touches `live`
// (Lighting.saveArea ignores it); POST .../live is the only switch and needs confirm:true to go live.
// Preview validates and computes, it never saves and never commands (it has no Arbiter at all).
const i18n = require('../core/i18n');
const astro = require('../core/astro');
const { zonedMs } = require('../core/time');
const { addDays } = require('../core/holidays');
const M = require('./model');
const { formatValue } = require('../core/format');
const { shell, esc, helpButton, field, fold } = require('../web/adminShell');

const API = '/api/v1/lighting';
const AREA = new RegExp(`^${API}/areas/([\\w-]{1,64})(?:/(live|resume))?$`);
const LAMP_CAPS = ['switch', 'dimmer', 'colour'];
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const toMin = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));

function createLightingRoutes({ lighting, ruleStore = null, hue = null }) {
  const { registry, groups, calendar, db } = lighting;
  const ctx = () => ({ registry, groups, otherAreas: [] });
  const label = (e) => e.alias || e.name;

  const candidates = () => {
    const out = { lamps: [], motion: [], lux: [], scenes: [] };
    const lang = i18n.household();
    // capability, connector and text feed the shared device picker (device-picker.mjs); additive to the old row shape
    const row = (e, extra = {}) => { const st = registry.getState(e.id); return { id: e.id, name: label(e), room: e.room || '', available: !st || st.available !== false, capability: e.capability, connector: e.connector || '', text: formatValue(e, st, lang), ...extra }; };
    for (const e of registry.list()) {
      if (e.present === false || e.connector === 'presence') continue;
      if (e.capability === 'motion' || e.capability === 'presence') out.motion.push(row(e));
      else if (e.capability === 'illumination') out.lux.push(row(e));
      else if (e.capability === 'scene' && e.connector === 'hue') out.scenes.push(row(e)); // only for the event look's scene select
      else if (LAMP_CAPS.includes(e.capability)) out.lamps.push(row(e, { cap: e.capability, group: false }));
    }
    // groups only of a lamp kind: a lock group can never be offered
    for (const g of groups.list()) if (LAMP_CAPS.includes(g.kind) && g.members.length) out.lamps.push({ id: g.id, name: g.name, room: '', available: true, capability: g.kind, connector: '', text: '', cap: g.kind, group: true });
    return out;
  };

  // read-only starters for the motion light (button, lock, contact); never offered as lamps, so a lock stays out of `candidates`
  const triggers = () => {
    const lang = i18n.household();
    return registry.list().filter((e) => e.present !== false && M.TRIGGER_CAPS.includes(e.capability)).map((e) => {
      const st = registry.getState(e.id);
      return { id: e.id, name: label(e), room: e.room || '', available: !st || st.available !== false, capability: e.capability, connector: e.connector || '', text: formatValue(e, st, lang) };
    });
  };

  const lampText = (a) => M.expandLamps(a.lamps, ctx(), { strict: false });
  const looks = (a) => [a.baseline, a.motion.look, ...a.events.map((e) => e.look)];

  // [{code, params}] shown as hints; texts live in the catalogue (lighting.warn.<code>)
  function warningsFor(a) {
    const out = [];
    const flat = lampText(a);
    const ids = new Set(flat.map((l) => l.entityId));
    const name = (id) => { const e = registry.get(id); return e ? label(e) : id; };
    if (ruleStore) {
      for (const r of ruleStore.cachedList()) {
        if (!r.enabled) continue;
        const hit = [];
        for (const b of r.branches || []) for (const x of b.actions || []) {
          const g = x.entityId && !registry.get(x.entityId) && groups.get ? groups.get(x.entityId) : null;
          for (const id of g ? g.members : [x.entityId]) if (ids.has(id)) hit.push(id);
        }
        if (hit.length) out.push({ code: 'rule', params: { rule: r.name, lamp: name(hit[0]) } });
      }
    }
    const names = new Map();
    for (const e of registry.list()) if (e.present !== false && LAMP_CAPS.includes(e.capability)) names.set(`${label(e).trim().toLowerCase()}|${e.connector}`, true);
    const seen = new Set();
    for (const id of ids) {
      const e = registry.get(id);
      const k = e && label(e).trim().toLowerCase();
      if (!e || seen.has(k)) continue;
      if ([...names.keys()].some((n) => n.startsWith(`${k}|`) && n !== `${k}|${e.connector}`)) { seen.add(k); out.push({ code: 'duplicateName', params: { name: label(e) } }); }
    }
    if (ids.size) {
      const since = lighting.now() - 7 * 86400000;
      const n = db.prepare(`SELECT COUNT(*) AS n FROM command_log WHERE status = 'manual' AND created_at >= ? AND entity_id IN (${[...ids].map(() => '?').join(',')})`).get(since, ...ids).n;
      if (n) out.push({ code: 'manual7d', params: { n } });
    }
    if (hue && hue.automationsTouching) {
      for (const id of ids) {
        const e = registry.get(id);
        if (!e || e.connector !== 'hue') continue;
        for (const nm of hue.automationsTouching(e.deviceId) || []) out.push({ code: 'hueAuto', params: { name: nm, lamp: label(e) } });
      }
    }
    // scenes on any look: unusable (gone, unavailable, no member lamp in this area) and lamps outside the area that the recall also switches
    const lang = i18n.household();
    const lookRefs = [[a.baseline, 'sceneMissingLook', { look: i18n.t(lang, 'lighting.look.base') }], [a.motion.look, 'sceneMissingLook', { look: i18n.t(lang, 'lighting.look.motion') }], ...a.events.map((ev) => [ev.look, 'sceneMissing', { event: ev.name }])];
    for (const [lk, code, params] of lookRefs) {
      const sid = lk.sceneEntityId;
      if (!sid) continue;
      const se = registry.get(sid);
      const st = se && registry.getState(sid);
      const members = se && se.present && st && st.available !== false ? lighting.sceneMembers(se) : [];
      if (!members.some((id) => ids.has(id))) { out.push({ code, params }); continue; }
      const outside = members.filter((id) => !ids.has(id)).length;
      if (outside) out.push({ code: 'sceneOutside', params: { scene: label(se), n: outside } });
    }
    const kinds = flat.map((l) => { const e = registry.get(l.entityId); return M.lampKind(e, (registry.getState(l.entityId) || {}).attrs || {}, l.use); });
    if (kinds.includes('ct') && looks(a).some((l) => l.colour && !l.ctK)) out.push({ code: 'ctColourOnly', params: {} });
    if (a.motion.enabled && ![...a.motionIds, ...(a.triggerIds || [])].some((id) => { const s = registry.getState(id); return s && s.available !== false; })) out.push({ code: 'noMotion', params: {} });
    if (a.dark.mode === 'lux' && a.dark.luxAbove < a.dark.luxBelow * 1.5) out.push({ code: 'luxClose', params: {} });
    return out;
  }

  const lookText = (look, lang) => {
    const txt = M.whatText(M.lampTarget(look, look.colour ? 'colour' : look.ctK ? 'ct' : 'level', {}), lang);
    const se = look.sceneEntityId && registry.get(look.sceneEntityId);
    return se ? `${txt} (${label(se)})` : txt;
  };

  function parseDate(s) {
    const m = typeof s === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (!m) return null;
    const d = { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
    const t = new Date(Date.UTC(d.year, d.month - 1, d.day));
    return t.getUTCFullYear() === d.year && t.getUTCMonth() === d.month - 1 && t.getUTCDate() === d.day ? d : null;
  }

  function preview(body) {
    if (!isObj(body) || !isObj(body.area)) throw new M.LightingError('area must be an object');
    const lang = i18n.household();
    const tz = calendar.timeZone();
    const loc = calendar.location();
    const stored = lighting.areas();
    const a = M.validateArea({ ...body.area, live: false }, { registry, groups, otherAreas: stored.filter((x) => x.id !== body.area.id) });
    const nowMs = lighting.now();
    const at = body.at === undefined ? nowMs : body.at;
    if (typeof at !== 'number' || !Number.isFinite(at)) throw new M.LightingError('at must be a number');
    if (body.lux !== undefined && (typeof body.lux !== 'number' || !Number.isFinite(body.lux))) throw new M.LightingError('lux must be a number');
    if (body.motion !== undefined && typeof body.motion !== 'boolean') throw new M.LightingError('motion must be true or false');
    let date = body.date === undefined ? null : parseDate(body.date);
    if (body.date !== undefined && !date) throw new M.LightingError('date must be YYYY-MM-DD');
    if (!date) { const c = calendar.context(nowMs); date = { year: c.year, month: c.month, day: c.day }; }

    const elev = (ms) => astro.sunPosition(new Date(ms), loc.latitude, loc.longitude).elevation;
    // lux mode uses the sun as a stand-in for the timeline and the table (the preview says so); a given lux value decides at `at`
    const decisionAt = (ms, { lux, motion }) => {
      const sunDark = elev(ms) < a.dark.sunBelowDeg;
      const dark = a.dark.mode === 'lux' && typeof lux === 'number' ? (lux < a.dark.luxBelow ? true : lux > a.dark.luxAbove ? false : sunDark) : sunDark;
      const cf = M.curfewActive(a.curfew, ms, tz);
      return M.decide(a, { dark, curfew: cf ? a.curfew : null, event: M.eventFor(a, ms, tz), motion: motion ? { active: true, until: ms + a.motion.holdMin * 60000 } : { active: false, until: null } });
    };

    const d = decisionAt(at, { lux: body.lux, motion: body.motion === true });
    const sceneE = d.look.sceneEntityId ? registry.get(d.look.sceneEntityId) : null;
    const sceneIds = sceneE && sceneE.present ? lighting.sceneMembers(sceneE) : [];
    const lamps = lampText(a).map((l) => {
      const e = registry.get(l.entityId);
      if (sceneIds.includes(l.entityId)) return { entityId: l.entityId, name: label(e), kind: 'scene', target: null, text: M.statusText({ key: 'wouldScene', p: { name: label(sceneE) } }, lang, tz) };
      const attrs = (registry.getState(l.entityId) || {}).attrs || {};
      const kind = M.lampKind(e, attrs, l.use);
      const target = M.lampTarget(d.look, kind, attrs);
      return { entityId: l.entityId, name: label(e), kind, target, text: M.statusText({ key: 'wouldSet', p: { target } }, lang, tz) };
    });

    const segs = M.timeline(a, { date, tz, elevationAt: elev });
    const timeline = {
      date, viaSun: a.dark.mode === 'lux', text: M.timelineText(segs, lang, tz),
      segments: segs.map((s) => ({ fromMs: s.fromMs, toMs: s.toMs, kind: s.kind, label: s.label, what: lookText(s.look, lang), text: i18n.t(lang, `lighting.tl.${s.label}`) })),
    };

    const noon = zonedMs(date, 720, tz);
    const sunset = calendar.context(noon).sunsetMin;
    const row = (id, ms, motion) => {
      const x = decisionAt(ms, { motion });
      return { id, at: ms, kind: x.kind, what: lookText(x.look, lang), reason: M.reasonText(x.reason, lang, tz) };
    };
    const outcomes = [row('noon', noon, false)];
    if (typeof sunset === 'number' && sunset < 1380) {
      outcomes.push(row('dusk', zonedMs(date, sunset + 60, tz), false));
      outcomes.push(row('duskMotion', zonedMs(date, sunset + 60, tz), true));
    }
    if (a.curfew.enabled) outcomes.push(row('curfewMotion', zonedMs(date, toMin(a.curfew.from) + 30, tz), true));
    const ev = a.events.find((e) => e.enabled);
    if (ev) {
      const [fm, fd] = ev.from.split('-').map(Number);
      const [tm, td] = ev.to.split('-').map(Number);
      const first = { year: date.year, month: fm, day: fd };
      if (new Date(Date.UTC(first.year, fm - 1, fd)).getUTCMonth() === fm - 1) outcomes.push(row('eventFirst', zonedMs(first, 1200, tz), false));
      const last = { year: date.year + (ev.from > ev.to ? 1 : 0), month: tm, day: td };
      if (new Date(Date.UTC(last.year, tm - 1, td)).getUTCMonth() === tm - 1) outcomes.push(row('eventAfter', zonedMs(addDays(last.year, tm, td, 1), 1200, tz), false));
    }
    return {
      decision: { at, kind: d.kind, look: d.look, reason: d.reason, text: M.reasonText(d.reason, lang, tz) },
      lamps, warnings: warningsFor(a), timeline, outcomes,
    };
  }

  // Server-rendered skeleton; /static/lighting.mjs fills the lists and builds the look editors.
  function page(lang) {
    const T = (k, p) => i18n.t(lang, k, p);
    const hb = (id) => helpButton(id, T('shell.help'));
    const num = (f, label, min, max, hint = '', step = 1) => field(label, `<input type="number" data-f="${f}" min="${min}" max="${max}" step="${step}">`, hint);
    const check = (f, label, hint = '') => `<label class="field field-inline"><input type="checkbox" data-f="${f}"> ${esc(label)}${hint ? `<span class="hint">${esc(hint)}</span>` : ''}</label>`;
    const sel = (f, label, opts, hint = '') => field(label, `<select data-f="${f}">${opts.map(([v, k]) => `<option value="${v}">${esc(T(k))}</option>`).join('')}</select>`, hint);
    const btn = (id, key, cls = '') => `<button type="button" id="${id}"${cls ? ` class="${cls}"` : ''}>${esc(T(key))}</button>`;
    // chip field shell: pickField (device-picker.mjs) takes over .pk-host; data-caps is a UX filter, the server validation stays the authority
    // ponytail: same shell as quickRoutes pick(); move to adminShell when a third page needs it
    const pick = (f, lbl, hint, caps, min, max) => `<div class="field span-all" role="group" aria-labelledby="l-${f.replace(/\W/g, '-')}-l" data-pick="${f}" data-caps="${caps}" data-min="${min}" data-max="${max}"><span class="lbl" id="l-${f.replace(/\W/g, '-')}-l">${esc(lbl)}</span><div class="pk-host"><ul class="chips pk-chips"></ul><button type="button" class="pk-add">${esc(T('quick.pick.add'))}</button></div>${hint ? `<span class="hint">${esc(hint)}</span>` : ''}</div>`;
    const span = (h) => h.replace('field field-inline', 'field field-inline span-all');
    const step = (name, n, body) => `<div class="fsec" data-step="${name}"><h3><span class="q-n">${n}</span> ${esc(T(`lighting.step.${name}`))}</h3>${body}</div>`;
    const strip = `<ol class="q-steps" aria-label="${esc(T('lighting.steps.aria'))}">${['lamps', 'dark', 'light', 'times', 'review'].map((s, i) => `<li><button type="button" data-go="${s}"><span class="q-n">${i + 1}</span> ${esc(T(`lighting.step.${s}`))}</button></li>`).join('')}</ol>`;
    const edit = `<section class="card" id="l-edit" data-help="lighting.how" hidden><div class="card-head"><h2 tabindex="-1">${esc(T('lighting.edit.heading'))}</h2>${hb('lighting.how')}</div>
${strip}
${step('lamps', 1, `<div class="fgrid">${field(T('lighting.f.name'), '<input type="text" data-f="name" maxlength="80">')}
${pick('lamps', T('lighting.f.lamps'), T('lighting.f.lamps.hint'), LAMP_CAPS.join(','), 1, 8)}</div>
${fold('lighting.adv.lamps', '<div id="l-uses" class="fgrid"></div>', lang)}`)}
${step('dark', 2, `${hb('lighting.dark')}<div class="fgrid">${sel('dark.mode', T('lighting.f.darkMode'), [['sun', 'lighting.mode.sun'], ['lux', 'lighting.mode.lux']])}
${num('dark.sunBelowDeg', T('lighting.f.sunBelow'), -18, 10, T('lighting.f.sunBelow.hint'))}</div>
<div class="fgrid" data-dark="lux" hidden>${pick('dark.luxEntityId', T('lighting.f.luxEntity'), '', 'illumination', 0, 1)}
${num('dark.luxBelow', T('lighting.f.luxBelow'), 0, 100000)}${num('dark.luxAbove', T('lighting.f.luxAbove'), 0, 100000, T('lighting.f.luxAbove.hint'))}
${num('dark.dwellMin', T('lighting.f.dwell'), 0, 120)}
${span(check('dark.sunGuard', T('lighting.f.sunGuard')))}</div>`)}
${step('light', 3, `<div class="l-cols"><div><h4>${esc(T('lighting.sec.baseline'))}</h4><div data-look="baseline"></div></div>
<div><h4>${esc(T('lighting.sec.motion'))}</h4>${hb('lighting.motion')}
<div class="fgrid">${span(check('motion.enabled', T('lighting.f.motionOn')))}</div>
<div data-when="motion.enabled" hidden><div class="fgrid">${pick('motionIds', T('lighting.f.sensors'), '', 'motion,presence', 0, 8)}
${pick('triggerIds', T('lighting.f.triggers'), T('lighting.f.triggers.hint'), M.TRIGGER_CAPS.join(','), 0, 8)}
${num('motion.holdMin', T('lighting.f.hold'), 1, 60)}${check('motion.onlyWhenDark', T('lighting.f.onlyDark'))}</div>
<div data-look="motion.look"></div></div></div></div>
${fold('common.advanced', `<div class="fgrid">${num('motion.ignoreAfterOwnS', T('lighting.f.ignoreOwn'), 0, 30, T('lighting.f.ignoreOwn.hint'))}</div>`, lang)}`)}
${step('times', 4, `<h4>${esc(T('lighting.sec.curfew'))}</h4>${hb('lighting.curfew')}
<div class="fgrid">${span(check('curfew.enabled', T('lighting.f.curfewOn')))}</div>
<div data-when="curfew.enabled" hidden><div class="fgrid">${field(T('lighting.f.from'), '<input type="time" data-f="curfew.from">')}${field(T('lighting.f.to'), '<input type="time" data-f="curfew.to">')}
${sel('curfew.baseline', T('lighting.f.curfewBase'), [['keep', 'lighting.curfew.keep'], ['off', 'lighting.curfew.off']])}
${sel('curfew.motion', T('lighting.f.curfewMotion'), [['off', 'lighting.curfew.noMotion'], ['on', 'lighting.curfew.motion']])}</div></div>
<h4>${esc(T('lighting.sec.events'))}</h4>${hb('lighting.events')}
<div id="l-events"></div>
<div class="actions plain">${btn('l-ev-halloween', 'lighting.ev.addHalloween')} ${btn('l-ev-christmas', 'lighting.ev.addChristmas')} ${btn('l-ev-custom', 'lighting.ev.addCustom')}</div>
${fold('common.advanced', `<div class="fgrid">${check('nightBelongsToEvening', T('lighting.f.nightEvening'), T('lighting.f.nightEvening.hint'))}</div>`, lang)}`)}
${step('review', 5, `<div class="fgrid">${field(T('lighting.f.date'), '<input type="date" id="l-date">')}</div>
<div id="l-warn"></div><div id="l-timeline"></div><div id="l-outcome"></div>`)}
<div class="actions">${btn('l-back', 'lighting.btn.back')} ${btn('l-next', 'lighting.btn.next')} ${btn('l-preview', 'lighting.btn.preview', 'primary')} ${btn('l-save', 'lighting.btn.save')} ${btn('l-cancel', 'lighting.btn.cancel')}</div></section>`;
    return shell({
      title: T('lighting.title'), lede: T('lighting.lede'), lang, active: '/lighting',
      body: `<p id="msg" role="status" aria-live="polite"></p>
<section class="card" id="l-areas" data-help="lighting.how"><div class="card-head"><h2>${esc(T('lighting.areas.heading'))}</h2>${hb('lighting.how')}<div class="actions plain">${btn('l-add', 'lighting.btn.add', 'primary')}</div></div>
<p class="hint">${esc(T('lighting.areas.intro'))} <a href="/quick">${esc(T('lighting.quick.link'))}</a></p><p class="hint">${esc(T('mode.explain'))} ${esc(T('lighting.mode.how'))}</p><div id="l-list"></div></section>
${edit}
<section class="card" id="l-log" data-help="lighting.how"><h2>${esc(T('lighting.log.heading'))}</h2>${hb('lighting.how')}<div id="l-log-body"></div></section>
<script type="module" src="/static/lighting.mjs"></script>`,
    });
  }

  const body = (rawBody) => { try { const b = JSON.parse(rawBody); return isObj(b) ? b : null; } catch { return null; } };

  return async (req, res, { url, rawBody, json }) => {
    const p = url.split('?')[0];
    const m = req.method;
    if (m === 'GET' && p === '/lighting') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(page(i18n.household()));
      return true;
    }
    if (p !== API && !p.startsWith(`${API}/`)) return false;
    try {
      if (m === 'GET' && p === API) {
        const lang = i18n.household();
        const areas = lighting.areas();
        json({ areas, view: lighting.areasView(lang), warnings: Object.fromEntries(areas.map((a) => [a.id, warningsFor(a)])), candidates: candidates(), triggers: triggers(), log: lighting.decisionLog(lang), timeZone: calendar.timeZone(), defaults: M.defaultArea() });
        return true;
      }
      if (m === 'POST' && p === `${API}/preview`) {
        const b = body(rawBody);
        if (!b) { json({ error: 'invalid JSON' }, 400); return true; }
        json(preview(b));
        return true;
      }
      if (m === 'POST' && p === `${API}/areas`) {
        const b = body(rawBody);
        if (!b) { json({ error: 'invalid JSON' }, 400); return true; }
        const { id, live, ...rest } = b; // a POST always creates: an id or live in the body is dropped
        json(lighting.saveArea(rest), 201);
        return true;
      }
      const am = AREA.exec(p);
      if (!am) return false;
      const [, id, sub] = am;
      if (!sub && m === 'PUT') {
        const b = body(rawBody);
        if (!b) { json({ error: 'invalid JSON' }, 400); return true; }
        if (!lighting.areas().some((a) => a.id === id)) { json({ error: 'not found' }, 404); return true; }
        json(lighting.saveArea({ ...b, id })); // saveArea keeps the stored `live`
        return true;
      }
      if (!sub && m === 'DELETE') {
        if (!lighting.deleteArea(id)) { json({ error: 'not found' }, 404); return true; }
        json({ deleted: true });
        return true;
      }
      if (sub === 'resume' && m === 'POST') {
        const n = lighting.resume(id);
        if (n === null) { json({ error: 'not found' }, 404); return true; }
        json({ released: n });
        return true;
      }
      if (sub === 'live' && m === 'POST') {
        const b = body(rawBody);
        if (!b || typeof b.live !== 'boolean') { json({ error: 'live must be true or false' }, 400); return true; }
        if (b.live && b.confirm !== true) { json({ error: 'confirm must be true to switch an area live' }, 400); return true; }
        const a = lighting.setLive(id, b.live);
        if (!a) { json({ error: 'not found' }, 404); return true; }
        json(a);
        return true;
      }
      return false;
    } catch (err) {
      if (err instanceof M.LightingError) { json({ error: err.message, ...(err.field ? { field: err.field } : {}) }, err.httpStatus || 400); return true; }
      lighting.log(`Lighting route failed: ${err.message}`, 'err');
      json({ error: 'internal error' }, 500);
      return true;
    }
  };
}

module.exports = { createLightingRoutes };
