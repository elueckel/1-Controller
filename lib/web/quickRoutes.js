'use strict';

// Quick automations, API part (admin port only; the user port mounts nothing of this). The wizards in
// lib/rules/quick.js build plain rules; this module checks, previews and saves them. Everything is saved
// DISABLED: there is deliberately no enable route here, the owner switches a part on with the normal
// rules route after reading the preview. GET /quick serves the page; clicks live in /static/quick.mjs.
const crypto = require('node:crypto');
const i18n = require('../core/i18n');
const { validateRule } = require('../rules/schema');
const { KINDS, checkParams, build, scenarios, summarize } = require('../rules/quick');
const { formatValue } = require('../core/format');
const { touchesLock, sendsOut } = require('../panels/model');
const { statusText } = require('../connectors/derived/appliances');
const { shell, esc, helpButton, field, fold, needsSetup, emptyState } = require('./adminShell');

const API = '/api/v1/quick';
const QID = /^[a-f0-9]{8}$/;
const RULE_ID = /^quick-([a-f0-9]{8})-([a-z]+)$/;
const label = (e) => e.alias || e.name;

function createQuickRoutes({ ruleStore, registry, groups, variables, calendar, notify, appliances, tools, lighting = null }) {
  const deps = { registry, variables, groups, calendar, notify };

  // the marker counts only if it is well formed and agrees with the rule id (a copied/planted marker is not trusted)
  const markerOf = (r) => {
    const q = r && r.quick;
    return q && typeof q === 'object' && QID.test(q.id) && typeof q.part === 'string' && r.id === `quick-${q.id}-${q.part}` && KINDS.includes(q.kind) ? q : null;
  };

  const view = () => {
    const items = new Map();
    for (const r of ruleStore.list()) {
      const m = RULE_ID.exec(r.id);
      if (!m) continue;
      const it = items.get(m[1]) || { id: m[1], kind: null, name: '', params: null, parts: [], lastFired: null };
      items.set(m[1], it);
      const mk = markerOf(r);
      if (mk && !it.kind) { it.kind = mk.kind; it.params = mk.params; it.name = (mk.params && mk.params.name) || ''; }
      it.parts.push({ part: m[2], ruleId: r.id, name: r.name, enabled: Boolean(r.enabled), detached: !mk });
      if (r.lastFired && !(r.lastFired <= it.lastFired)) it.lastFired = r.lastFired; // latest of the parts
    }
    const lang = i18n.household();
    for (const it of items.values()) {
      if (!it.name) it.name = it.parts[0].name;
      const sm = it.kind && it.params ? summarize(it.kind, it.params, { registry, groups }, lang) : { text: '', devices: [] };
      it.summary = sm.text;
      it.devices = sm.devices;
    }
    return [...items.values()];
  };

  const candidates = () => {
    const out = { sensors: [], buttons: [], lux: [], lamps: [] };
    const lang = i18n.household();
    const row = (e, extra = {}) => { const st = registry.getState(e.id); return { id: e.id, name: label(e), room: e.room || '', available: !st || st.available !== false, capability: e.capability, connector: e.connector || '', text: formatValue(e, st, lang), ...extra }; };
    for (const e of registry.list()) {
      if (e.present === false || e.connector === 'presence') continue;
      if (e.capability === 'motion' || e.capability === 'presence') out.sensors.push(row(e));
      else if (e.capability === 'button') { const st = registry.getState(e.id); out.buttons.push(row(e, { longPress: !(st && st.attrs && st.attrs.longPress === false) })); }
      else if (e.capability === 'illumination') out.lux.push(row(e));
      else if (['switch', 'dimmer', 'colour'].includes(e.capability)) out.lamps.push(row(e, { cap: e.capability, group: false }));
    }
    // groups only of a lamp kind; a lock group can never show up here
    for (const g of groups.list()) if (['switch', 'dimmer', 'colour'].includes(g.kind) && g.members.length) out.lamps.push({ id: g.id, name: g.name, room: '', available: true, capability: g.kind, connector: '', text: '', cap: g.kind, group: true });
    return out;
  };

  const applianceRows = () => {
    const lang = i18n.household();
    const rules = ruleStore.list();
    const grp = notify.getPushGroup('event:appliance.finished');
    return (appliances ? appliances.list() : []).map((a) => {
      const r = rules.find((x) => (x.triggers || []).some((t) => t.type === 'event' && t.entityId === a.entityId && t.to === 'finished'));
      return { id: a.id, entityId: a.entityId, name: a.name, statusText: statusText(a, lang), rule: r ? { exists: true, enabled: Boolean(r.enabled), ruleId: r.id, lastFired: r.lastFired || null } : { exists: false, enabled: false }, recipients: grp ? grp.members.length : 0 };
    });
  };

  // outdoor-lighting areas for the list (links only; nothing here switches them): names of the lamps, never an entity id
  const lightingRows = () => {
    if (!lighting) return [];
    const lang = i18n.household();
    const view = new Map(lighting.areasView(lang).map((v) => [v.id, v]));
    const nameOf = (id) => { const e = registry.get(id); const g = !e && groups.get(id); return e ? (e.capability === 'lock' ? null : label(e)) : g ? g.name : null; };
    return lighting.areas().map((a) => {
      const v = view.get(a.id);
      return { id: a.id, name: a.name, live: Boolean(a.live), now: (v && v.decision && v.decision.text) || '', devices: (a.lamps || []).map((l) => nameOf(l.entityId)).filter(Boolean) };
    });
  };

  // checks the params, builds and validates every part; { fail } or { params, warnings, parts: [{part, id, rule, scen}] }
  const compose = (kind, raw, qid) => {
    const lang = i18n.household();
    const chk = checkParams(kind, raw, { registry, groups, calendar, lang });
    if (chk.errors.length) return { fail: { error: 'invalid parameters', errors: chk.errors } };
    const parts = [];
    for (const { part, rule } of build(kind, chk.params, lang, { registry, groups })) {
      const id = `quick-${qid}-${part}`;
      const v = validateRule({ ...rule, id }, deps);
      if (!v.ok) return { fail: { error: 'generated rule is invalid', errors: v.errors } };
      // belt and braces: the builders cannot produce these
      if (touchesLock(v.rule) || sendsOut(v.rule)) return { fail: { error: 'not allowed' } };
      parts.push({ part, id, rule: v.rule });
    }
    return { params: chk.params, warnings: chk.warnings, parts, scen: scenarios(kind, chk.params, { registry, groups }), lang };
  };

  const save = (kind, qid, c) => {
    for (const p of c.parts) ruleStore.save({ ...p.rule, id: p.id, enabled: false, quick: { id: qid, kind, part: p.part, v: 1, params: c.params } });
    return c.parts.map((p) => p.id);
  };

  const preview = (c) => {
    const sims = c.scen.map((s) => {
      const p = c.parts.find((x) => x.part === s.part);
      const r = tools.simulate({ rule: p.rule, input: s.input }, { log: false });
      const ok = r.fired === s.expect.fired && (s.expect.branchIndex == null || !r.fired || r.branchIndex === s.expect.branchIndex);
      return { name: i18n.t(c.lang, s.nameKey), part: s.part, expect: s.expect, fired: r.fired, branchIndex: r.branchIndex, ok };
    });
    return { rules: c.parts.map((p) => ({ part: p.part, name: p.rule.name, describe: tools.describe(p.rule) })), sims, warnings: c.warnings };
  };

  // Server-rendered wizard shells (the device fields are empty chip fields; /static/quick.mjs fills them from the API, which
  // already filters candidates by capability, so a lock or shutter is never in the data). Kind cards start hidden: the list is the landing.
  const page = (lang) => {
    const T = (k, p) => i18n.t(lang, k, p);
    const hb = (id) => helpButton(id, T('shell.help'));
    const c = candidates();
    const lrows = lightingRows();
    const nm = (x) => (x.room ? `${x.room} / ${x.name}` : x.name);
    // chip field shell: pickField (device-picker.mjs) takes over .pk-host; data-caps is a UX filter, checkParams stays the authority
    const pick = (kind, f, lbl, hint, caps, min, max) => `<div class="field span-all" role="group" aria-labelledby="q-${kind}-${f}-l" data-pick="${f}" data-caps="${caps}" data-min="${min}" data-max="${max}"><span class="lbl" id="q-${kind}-${f}-l">${esc(lbl)}</span><div class="pk-host"><ul class="chips pk-chips"></ul><button type="button" class="pk-add">${esc(T('quick.pick.add'))}</button></div>${hint ? `<span class="hint">${esc(hint)}</span>` : ''}</div>`;
    const select = (f, lbl, list, extra = '') => field(lbl, `<select data-f="${f}">${list.map((x) => `<option value="${esc(x.id)}">${esc(nm(x))}</option>`).join('')}</select>`, extra);
    const opts = (f, lbl, o) => field(lbl, `<select data-f="${f}">${o.map(([v, k]) => `<option value="${v}">${esc(T(k))}</option>`).join('')}</select>`);
    const num = (f, lbl, v, min, max, hint = '', extra = '') => field(lbl, `<input type="number" data-f="${f}" min="${min}" max="${max}" step="1" value="${v}">`, hint).replace('<label class="field"', `<label class="field"${extra}`);
    const check = (f, lbl, on, hint = '') => `<label class="field field-inline"><input type="checkbox" data-f="${f}"${on ? ' checked' : ''}> ${esc(lbl)}${hint ? `<span class="hint">${esc(hint)}</span>` : ''}</label>`;
    const win = () => `${check('useWindow', T('quick.f.window'), false, T('quick.f.window.hint')).replace('field field-inline', 'field field-inline span-all')}
${field(T('quick.f.from'), '<input type="time" data-f="from" value="06:00">')}${field(T('quick.f.to'), '<input type="time" data-f="to" value="23:00">')}`;
    const DIM = ' data-needs="dim" hidden';
    const hcu = `<p class="hint">${esc(T('quick.button.needsHcuRule'))}</p>`;
    // numbered step: 1 is the chooser, so the kind card starts at 2
    const step = (name, n, body) => `<div class="fsec" data-step="${name}"><h3><span class="q-n">${n}</span> ${esc(T(`quick.step.${name}`))}</h3>${body}</div>`;
    const review = (kind) => step('review', 5, `<div class="fgrid">${field(T('quick.f.name'), `<input type="text" data-f="name" maxlength="80" placeholder="${esc(T(`quick.${kind}.defaultName`))}">`)}</div>
<p class="hint" data-edit-hint hidden>${esc(T('quick.edit.hint'))}</p><p class="hint" data-preview-needed>${esc(T('quick.preview.needed'))}</p>
<div class="actions"><button type="button" class="primary" data-act="preview">${esc(T('quick.preview'))}</button>
<button type="button" data-act="create" disabled>${esc(T('quick.create'))}</button>
<button type="button" data-act="save" hidden disabled>${esc(T('quick.save'))}</button>
<button type="button" data-act="cancel">${esc(T('quick.cancel'))}</button></div>
<div data-preview></div>`);
    const strip = () => `<ol class="q-steps" aria-label="${esc(T('quick.steps.aria'))}">${['purpose', 'trigger', 'target', 'when', 'review'].map((s, i) => `<li><button type="button" data-go="${s}"><span class="q-n">${i + 1}</span> ${esc(T(`quick.step.${s}`))}</button></li>`).join('')}</ol>`;
    const stairs = `${step('trigger', 2, `<div class="fgrid">
${pick('stairs', 'sensorIds', T('quick.stairs.sensors'), T('quick.stairs.sensors.hint'), 'motion,presence', 1, 8)}
${c.buttons.length ? pick('stairs', 'buttonIds', T('quick.stairs.buttons'), T('quick.stairs.buttons.hint'), 'button', 0, 8) : ''}</div>${c.buttons.length ? hcu : ''}`)}
${step('target', 3, `<div class="fgrid">
${pick('stairs', 'lampIds', T('quick.f.lamps'), T('quick.stairs.lamps.hint'), 'switch,dimmer,colour', 1, 8)}
${num('dimLevel', T('quick.f.dimFor'), 100, 1, 100, '', DIM)}</div>`)}
${step('when', 4, `<div class="fgrid">
${num('minutes', T('quick.stairs.minutes'), 3, 1, 120, T('quick.stairs.minutes.hint'))}
${check('keepOn', T('quick.stairs.keepOn'), false, T('quick.stairs.keepOn.hint')).replace('field field-inline', 'field field-inline span2')}</div>
<div class="fgrid">
${opts('darkMode', T('quick.stairs.dark'), [['none', 'quick.stairs.dark.none'], ...(c.lux.length ? [['lux', 'quick.stairs.dark.lux']] : []), ['sun', 'quick.stairs.dark.sun']])}
${c.lux.length ? select('luxEntityId', T('quick.stairs.lux'), c.lux).replace('<label class="field"', '<label class="field" data-dark="lux" hidden') : ''}
${num('luxBelow', T('quick.stairs.luxBelow'), 30, 1, 100000, '', ' data-dark="lux" hidden')}
${num('sunBelowDeg', T('quick.stairs.sunBelow'), 0, -18, 20, '', ' data-dark="sun" hidden')}</div>
<div class="fgrid">
${win()}</div>
${fold('common.advanced', `<div class="fgrid">${check('respectOverride', T('quick.f.override'), true, T('quick.stairs.override.hint'))}</div>`, lang)}`)}
${review('stairs')}`;
    const button = `${step('trigger', 2, `<div class="fgrid">${pick('button', 'buttonId', T('quick.button.button'), '', 'button', 1, 1)}</div>
<p class="hint" data-nolong hidden>${esc(T('quick.pick.noLong'))}</p>${hcu}`)}
${step('target', 3, `<div class="fgrid">${pick('button', 'lampIds', T('quick.f.lamps'), '', 'switch,dimmer,colour', 1, 8)}
${num('level', T('quick.f.dimFor'), 100, 1, 100, T('quick.f.level.hint'), DIM)}</div>
<p class="hint">${esc(T('quick.button.directLink'))}</p>`)}
${step('when', 4, `<div class="fgrid">${opts('mode', T('quick.button.mode'), [['shortLong', 'quick.button.mode.shortLong'], ['toggle', 'quick.button.mode.toggle']])}</div>
${fold('common.advanced', `<div class="fgrid">${check('respectOverride', T('quick.button.override'), false, T('quick.f.override.hint'))}</div>`, lang)}`)}
${review('button')}`;
    const brightness = `${step('trigger', 2, `<div class="fgrid">${pick('brightness', 'sensorId', T('quick.brightness.sensor'), '', 'illumination', 1, 1)}</div>`)}
${step('target', 3, `<div class="fgrid">${pick('brightness', 'lampIds', T('quick.f.lamps'), '', 'switch,dimmer,colour', 1, 8)}
${num('level', T('quick.f.dimFor'), 100, 1, 100, T('quick.f.level.hint'), DIM)}</div>`)}
${step('when', 4, `<div class="fgrid">
${num('onBelow', T('quick.brightness.onBelow'), 50, 1, 100000)}
${num('offAbove', T('quick.brightness.offAbove'), 400, 1, 100000, T('quick.brightness.offAbove.hint'))}
${num('dwellMin', T('quick.brightness.dwell'), 5, 0, 120, T('quick.brightness.dwell.hint'))}
${win()}</div>
<p class="hint">${esc(T('quick.brightness.shutters'))} <a href="/shading">${esc(T('nav.climate.shading'))}</a></p>
${fold('common.advanced', `<div class="fgrid">${check('respectOverride', T('quick.f.override'), false, T('quick.f.override.hint'))}${check('restartGuard', T('quick.brightness.guard'), true, T('quick.brightness.guard.hint'))}</div>`, lang)}`)}
${review('brightness')}`;
    // a card shows its form only when the devices it needs exist; otherwise the usual setup link
    const card = (kind, id, helpId, needs, form) => {
      const miss = needs.find(([ok]) => !ok);
      return `<section class="card" id="${id}" data-kind="${kind}" hidden><div class="card-head"><h2>${esc(T(`quick.${kind}.heading`))}</h2>${hb(helpId)}<div class="actions plain"><button type="button" data-act="purpose-change">${esc(T('quick.purpose.change'))}</button></div></div>
<p>${esc(T(`quick.${kind}.what`))}</p>
${miss ? needsSetup({ ok: false, what: T(miss[1]), href: '/devices', lang }) : `<div data-form>${strip()}${form}</div>`}</section>`;
    };
    const rows = applianceRows().map((a) => {
      const st = a.rule.exists ? (a.rule.enabled ? 'on' : 'off') : 'none';
      const btn = !a.rule.exists ? `<button type="button" data-act="appl-create" data-entity="${esc(a.entityId)}">${esc(T('quick.appl.create'))}</button>`
        : !a.rule.enabled ? `<button type="button" data-act="appl-enable" data-rule="${esc(a.rule.ruleId)}">${esc(T('quick.appl.enable'))}</button>` : '';
      return `<div class="ac-app" data-id="${esc(a.id)}"><h3>${esc(a.name)}</h3><p><strong>${esc(a.statusText)}</strong></p>
<p class="hint">${esc(T(`quick.appl.hint.${st}`))}. ${esc(T('quick.appl.recipients', { n: a.recipients }))} <a href="/push">${esc(T('quick.appl.push'))}</a></p>
<div class="actions plain">${btn}<a href="${esc(`/appliances?id=${encodeURIComponent(a.id)}`)}">${esc(T('quick.appl.setup'))}</a></div></div>`;
    });
    const appl = `<section class="card" id="q-appliances" data-kind="appliances" hidden><div class="card-head"><h2>${esc(T('quick.appl.heading'))}</h2>${hb('page.devices.appliances')}<div class="actions plain"><button type="button" data-act="purpose-change">${esc(T('quick.purpose.change'))}</button></div></div>
<p>${esc(T('quick.appl.what'))}</p>
${rows.length ? rows.join('\n') : emptyState({ what: T('quick.appl.empty'), action: { href: '/appliances', label: T('quick.appl.emptyAction') } })}
<p><a href="/appliances">${esc(T('quick.appl.all'))}</a></p></section>`;
    // step 1: what is it for (the lighting card is its own page)
    const missing = { stairs: [[c.sensors.length, 'quick.need.sensors'], [c.lamps.length, 'quick.need.lamps']], button: [[c.buttons.length, 'quick.need.buttons'], [c.lamps.length, 'quick.need.lamps']], brightness: [[c.lux.length, 'quick.need.lux'], [c.lamps.length, 'quick.need.lamps']] };
    const purpose = (key) => {
      const gone = (missing[key] || []).filter(([ok]) => !ok).map(([, k]) => T(k));
      const inner = `<span class="q-ic" aria-hidden="true"></span><strong>${esc(T(`quick.purpose.${key}.title`))}</strong><span>${esc(T(`quick.purpose.${key}.what`))}</span>${key === 'lighting' ? `<span class="hint">${esc(T('quick.purpose.lighting.count', { n: lrows.length, live: lrows.filter((x) => x.live).length }))}</span>` : gone.length ? `<span class="hint">${esc(T('quick.purpose.missing', { what: gone.join(', ') }))}</span>` : ''}`;
      return `<li>${key === 'lighting' ? `<a class="q-purpose" data-purpose="lighting" href="/lighting#new">${inner}</a>` : `<button type="button" class="q-purpose" data-purpose="${key}">${inner}</button>`}</li>`;
    };
    return shell({ title: T('quick.title'), lede: T('quick.lede'), lang, active: '/quick',
      body: `<p id="msg" role="status" aria-live="polite"></p>
<section class="card" id="q-list"><div class="card-head"><h2>${esc(T('quick.list.heading'))}</h2>${hb('quick.how')}<div class="actions plain"><button type="button" class="primary" id="q-add">${esc(T('quick.new'))}</button></div></div>
<div id="q-items"></div>
<div id="q-new" hidden><h3>${esc(T('quick.purpose.heading'))}</h3><ul class="q-purposes">${['stairs', 'button', 'brightness', 'lighting', 'appliances'].map(purpose).join('')}</ul>
<div class="actions plain"><button type="button" data-act="new-cancel">${esc(T('quick.cancel'))}</button></div></div></section>
${card('stairs', 'q-stairs', 'quick.stairs', missing.stairs, stairs)}
${card('button', 'q-button', 'quick.button', missing.button, button)}
${card('brightness', 'q-brightness', 'quick.brightness', missing.brightness, brightness)}
${appl}
<script type="module" src="/static/quick.mjs"></script>` });
  };

  return async (req, res, { url, rawBody, json }) => {
    const path = url.split('?')[0];
    if (req.method === 'GET' && path === '/quick') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(page(i18n.household()));
      return true;
    }
    if (path !== API && !path.startsWith(`${API}/`)) return false;
    const m = req.method;
    if (path === API && m === 'GET') { json({ items: view(), candidates: candidates(), appliances: applianceRows(), lighting: lightingRows() }); return true; }

    const sub = path.slice(API.length + 1);
    const isPut = m === 'PUT' && QID.test(sub || '');
    if (!(m === 'POST' && (path === API || sub === 'preview')) && !(m === 'PUT' && sub)) return false;

    if (m === 'PUT' && !isPut) { json({ error: 'not found' }, 404); return true; }
    let b;
    try { b = JSON.parse(rawBody); } catch { b = null; }
    if (!b || typeof b !== 'object' || Array.isArray(b)) { json({ error: 'invalid JSON' }, 400); return true; }
    if (typeof b.kind !== 'string' || !KINDS.includes(b.kind)) { json({ error: 'unknown kind' }, 404); return true; }

    if (sub === 'preview') {
      const c = compose(b.kind, b.params, '00000000');
      if (c.fail) { json(c.fail, 400); return true; }
      json(preview(c));
      return true;
    }

    if (m === 'POST') {
      let qid;
      do { qid = crypto.randomBytes(4).toString('hex'); } while (ruleStore.list().some((r) => r.id.startsWith(`quick-${qid}-`)));
      const c = compose(b.kind, b.params, qid);
      if (c.fail) { json(c.fail, 400); return true; }
      json({ id: qid, rules: save(b.kind, qid, c) }, 201);
      return true;
    }

    // PUT: regenerate the parts of an existing automation, saved disabled again
    const existing = ruleStore.list().filter((r) => r.id.startsWith(`quick-${sub}-`));
    if (!existing.length) { json({ error: 'not found' }, 404); return true; }
    const known = existing.map(markerOf).find(Boolean);
    if (known && known.kind !== b.kind) { json({ error: 'kind cannot change' }, 400); return true; }
    const c = compose(b.kind, b.params, sub);
    if (c.fail) { json(c.fail, 400); return true; }
    // a part that was edited in the rule editor lost its marker: never overwrite it
    const clash = c.parts.find((p) => { const r = existing.find((x) => x.id === p.id); return r && !markerOf(r); });
    if (clash) { json({ error: 'a part was changed in the rule editor and is no longer managed here' }, 409); return true; }
    const keep = new Set(c.parts.map((p) => p.id));
    for (const r of existing) if (markerOf(r) && !keep.has(r.id)) ruleStore.delete(r.id);
    json({ id: sub, rules: save(b.kind, sub, c) });
    return true;
  };
}

module.exports = { createQuickRoutes };
