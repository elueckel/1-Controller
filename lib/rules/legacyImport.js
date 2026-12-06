'use strict';

// Converts rules (and the tables they use) exported by the old "Advanced Rules" plugin into v2 rules.
// Pure data work against the live registry/stores: it never calls the arbiter or the connector.
// Every rule is stored switched off. Lock steps never keep their target (the admin has to pick it again).
// Input is untrusted: every new item is built by picking known keys, never by spreading the input.

const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { validateRule, OPS, KEY_EVENTS, MAX } = require('./schema');
const { validVariable, validProfile, validEvent } = require('../web/coreApi');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIMITS = { rules: 200, rows: 2000, notes: 100, noteText: 300 };
const COLOUR_ATTRS = ['hue', 'saturationLevel', 'colorTemperature', 'minimalColorTemperature', 'maximumColorTemperature', 'on'];
const STEP = /^(triggers\[\d+\]|branches\[\d+\]\.(conditions\[\d+\](\.conditions\[\d+\])?|actions\[\d+\]))/;
const MAX_DEPTH = 3;

// ponytail: the rules page shows these once per import; keep them short
const GLOBAL_NOTES = [
  { code: 'gDoorPins', message: 'Door PINs are not imported; set them in the new HCU settings.' },
  { code: 'gSettings', message: 'Holiday region, season starts and location are new settings of this plugin.' },
  { code: 'gSmtp', message: 'SMTP and push are set up separately; push recipients are matched by name.' },
  { code: 'gOverride', message: 'Manual-override respect is on: a manual change holds rules off for 120 minutes by default.' },
  { code: 'gButtons', message: 'Buttons must still be linked to something in the HmIP app, or no key events arrive.' },
  { code: 'gOnce', message: 'Triggers with mode "once" fire again if their date is still ahead.' },
];

// Every per-rule and table note has a code, English text and scalar params; the admin UI looks the code up in its
// catalogue (migrate.note.<code>) and falls back to this English text. Params stay scalars (the API echoes them).
const NOTE = {
  refIncomplete: (p) => `incomplete device reference '${p.lab}'`,
  varNotFound: (p) => `variable ${p.name} not found ('${p.lab}'); pick a variable`,
  extUnmapped: (p) => `external value '${p.name}' from the old plugin; pick the matching entity (Reports/Climate/Ecowitt)`,
  extMapped: (p) => `external value '${p.name}' was mapped to '${p.target}'`,
  extAggregate: (p) => `external value '${p.name}' is an average or similar and has no matching entity; check it and pick a value`,
  extAmbiguous: (p) => `external value '${p.name}' matches two different entities; check it and pick the right one`,
  extTargetMissing: (p) => `external value '${p.name}' needs an entity that does not exist yet; set it up on ${p.page}, then import again`,
  mapOtherPlugin: (p) => `cannot map '${p.lab}' (${p.dev}:${p.ch} ${p.fname}): device not found (devices of other plugins only map after switching off "ignore plugin devices" in the HCU settings; then import again)`,
  mapUseDim: (p) => `cannot map '${p.lab}' (${p.dev}:${p.ch} ${p.fname}): use "dim level > 0" instead`,
  mapMissing: (p) => `cannot map '${p.lab}' (${p.dev}:${p.ch} ${p.fname}): this value does not exist in the new plugin`,
  notReported: (p) => `'${p.lab}' is currently not reported by the HCU`,
  ecowittMapped: (p) => `'${p.name}' from the old Ecowitt plugin was mapped to the Ecowitt station value`,
  ecowittUnit: (p) => `'${p.name}' from the old Ecowitt plugin was ${p.unit}; the station reports solar radiation in W/m2 now, so check the threshold`,
  boolValue: (p) => `the comparison '${p.from}' was rewritten to '${p.to}' (warnings are true or false)`,
  boolCompare: (p) => `a warning is true or false; the comparison '${p.op} ${p.value}' was kept, check it`,
  placeholderText: () => 'a {{placeholder}} could not be mapped and stays as text',
  compareVar: () => 'a comparison with a variable is not supported here; pick a device value',
  profileMissing: (p) => `time profile ${p.id} not found; pick a profile or set a time`,
  buttonMissing: (p) => `button '${p.name}' not found; pick a button`,
  unknownTrigger: (p) => `unknown trigger type ${p.type}`,
  notObject: () => 'not an object',
  groupTooDeep: () => 'groups nested too deep; the content was not imported',
  groupNested: () => 'groups nest one level only; flatten this group',
  unknownCondition: (p) => `unknown condition kind ${p.kind}`,
  calendarMissing: (p) => `calendar entry '${p.name}' not found; pick an entry`,
  variableMissing: (p) => `variable '${p.name}' not found; pick a variable`,
  listCut: (p) => `only the first ${p.max} items were imported (${p.total} in the file)`,
  heatingMissing: (p) => `heating group '${p.name}' not found; pick a heating target`,
  lockGroup: (p) => `groups '${p.name}': lock groups are not imported; unlock doors one by one`,
  groupMissing: (p) => `group ${p.id} not found; pick a target`,
  recheckVar: () => 'a recheck on a variable is edited in the Advanced tab',
  lockTarget: (p) => `Lock step imported without its target for safety. Was '${p.label}' (${p.dev}:${p.ch}); suggested lock: '${p.guess}'. Pick the lock again and save.`,
  lockOpen: () => 'OPEN is not supported here; choose LOCKED or UNLOCKED',
  pushMissing: (p) => `push recipient '${p.name}' not found; create it under Notifications`,
  unknownAction: (p) => `unknown action type ${p.type}`,
  newId: () => 'the old id is not a UUID; a new id was assigned',
  nameCut: () => 'name was cut to 120 characters',
  skipped: () => 'a rule with this id was edited or switched on here; left untouched',
  wasEnabled: () => 'it was switched on in the old plugin; it arrives switched off',
  expose: () => 'the virtual HmIP switch ("expose") is not supported',
  room: () => 'the room assignment is not supported',
  dropped: (p) => `removed because this plugin does not use them: ${p.list}`,
  invalid: (p) => p.msg,
  notRule: () => 'not a rule object',
  failed: (p) => `import failed: ${p.msg}`,
  // table problems (tables.problems carries the same text; tables.problemCodes the code and params)
  tblNoId: (p) => `${p.kind}: a row without a valid id was skipped`,
  tblFailed: (p) => `${p.kind} '${p.name}': ${p.msg}`,
  varDup: (p) => `variables '${p.name}': a variable with this name already exists (kept both)`,
  memberMissing: (p) => `groups '${p.name}': member ${p.member} not found`,
  memberKind: (p) => `groups '${p.name}': member '${p.member}' is a ${p.has}, not a ${p.want}`,
  schoolHoliday: (p) => `calendarEvents '${p.name}': school-holiday entry imported as a fixed manual entry (refreshing school holidays will not update it)`,
  rowsCut: (p) => `${p.what}: only the first ${p.max} rows were read`,
  notFound: (p) => `${p.what}: not in the file`,
  badRule: () => 'the rule could not be read (damaged or too large)',
};
const mkNote = (level, path, code, params = {}) => ({ path, level, code, params, message: NOTE[code](params).slice(0, LIMITS.noteText) });
const cut = (v, n) => String(v).slice(0, n);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : undefined);
const scalar = (v) => (typeof v === 'string' ? v.slice(0, 2000) : typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'boolean' ? v : undefined);
const numGe0 = (v) => (v !== '' && v !== null && typeof v !== 'boolean' && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : undefined);
const set = (o, k, v) => { if (v !== undefined) o[k] = v; return o; };
const same = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
const uniqueByName = (list, label) => {
  if (typeof label !== 'string' || !label.trim()) return null;
  const m = list.filter((x) => typeof x.name === 'string' && same(x.name, label));
  return m.length === 1 ? m[0] : null;
};
const fail = (status, message) => Object.assign(new Error(message), { status });

function createLegacyImporter({ registry, variables, groups, calendar, notify, store, validate = validateRule }) {
  const deps = { registry, variables, groups, calendar, notify };

  // ---- per-rule notes ----------------------------------------------------------------------------------------
  const makeNotes = () => {
    const list = [];
    const dropped = new Set();
    const add = (level) => (path, code, params) => { list.push(mkNote(level, path, code, params)); };
    return { list, dropped, attn: add('attention'), info: add('info') };
  };

  const varBy = (id, label) => (typeof id === 'string' && id.length < 200 && variables.get(id)) || uniqueByName(variables.list(), label);

  // ---- datapoint resolver --------------------------------------------------------------------------------------
  // The old Reports/Climate/Ecowitt values: only these few are mapped, everything else is a note.
  // ponytail: small alias table of the old labels, known ceiling; add rows when a real export shows another one
  const AGG = /\b(mittel|median|durchschnitt|avg|mean|average)\b/i;
  const ALIAS = { 'warnung sturm': 'warner:stormActive', 'warnung frost': 'warner:frostActive', 'warnung hitze': 'warner:heatActive', 'sonne jetzt': 'ecowitt:solar_and_uvi.solar', solarstrahlung: 'ecowitt:solar_and_uvi.solar', uv: 'ecowitt:solar_and_uvi.uvi', 'uv-index': 'ecowitt:solar_and_uvi.uvi', temperatur: 'ecowitt:outdoor.temperature' };
  // ponytail: the old Ecowitt plugin delivered lux, the station now reports W/m2 (hence the unit note)
  const OLD_ECOWITT = { illumination: 'solar_and_uvi.solar', brightness: 'solar_and_uvi.solar', actualTemperature: 'outdoor.temperature', humidity: 'outdoor.humidity' };
  const BOOL_CAPS = ['alarm', 'signal'];

  const extRef = (n, path, src, field, label) => {
    const name = `${cut(src, 40)} \u00b7 ${cut(field, 40)}`;
    const alias = typeof label === 'string' ? label.split(' \u00b7 ').pop().trim() : '';
    const note = (level, code, p) => { if (path) n[level](path, code, p); return null; };
    if (AGG.test(alias) || AGG.test(field)) return note('attn', 'extAggregate', { name });
    const keyHit = /^warner:(storm|frost|heat)Active$/.test(field) || /^ecowitt:[a-z0-9_.]+$/.test(field) ? field : null;
    const aliasHit = Object.hasOwn(ALIAS, alias.toLowerCase()) ? ALIAS[alias.toLowerCase()] : null;
    if (keyHit && aliasHit && keyHit !== aliasHit) return note('attn', 'extAmbiguous', { name });
    const key = keyHit || aliasHit;
    let id = null;
    if (key) {
      const w = /^warner:(\w+)Active$/.exec(key);
      id = w ? registry.idFor('climate', 'signals', 0, `warning.${w[1]}`) : registry.idFor('ecowitt', 'station', 0, key.slice(8));
      if (!id) return note('attn', 'extTargetMissing', { name, page: w ? '/warnings' : '/ecowitt' });
    } else {
      const e = uniqueByName(registry.list().filter((x) => x.connector === 'climate' || x.connector === 'ecowitt'), alias);
      if (!e) return note('attn', 'extUnmapped', { name });
      id = e.id;
    }
    const e = registry.get(id);
    note('info', 'extMapped', { name, target: cut(e.alias || e.name, 80) });
    return { entityId: id, boolFrom01: BOOL_CAPS.includes(e.capability) };
  };

  // -> {entityId, attr?, boolFrom01?} | {varId} | null (with an attention note when a path is given)
  const resolver = (hmDevices) => (n, path, d, ch, field, label, dp) => {
    const lab = cut(typeof label === 'string' && label ? label : `${d}:${ch} ${field}`, 100);
    const bad = (code, params) => { if (path) n.attn(path, code, params); return null; };
    if (typeof d !== 'string' || typeof field !== 'string') return bad('refIncomplete', { lab });
    if (d.startsWith('var:')) {
      const v = varBy(d.slice(4), label);
      return v ? { varId: v.id } : bad('varNotFound', { name: cut(d.slice(4), 40), lab });
    }
    if (d.startsWith('ext:')) return extRef(n, path, d.slice(4), field, label);
    const c = Number(ch);
    const at = (f) => registry.idFor('hm', d, c, f);
    let id = at(field);
    let attr;
    if (!id && field === 'slatsLevel') { id = at('shutterLevel'); attr = 'tilt'; }
    else if (!id && COLOUR_ATTRS.includes(field)) { id = at('dimLevel'); attr = field; if (id && registry.get(id).capability !== 'colour') id = null; }
    if (!id) {
      if (!hmDevices.has(d) && typeof label === 'string' && /\becowitt\b/i.test(label) && Object.hasOwn(OLD_ECOWITT, field)) {
        const eid = registry.idFor('ecowitt', 'station', 0, OLD_ECOWITT[field]);
        if (eid) {
          const lux = field === 'illumination' || field === 'brightness';
          if (path) n[lux ? 'attn' : 'info'](path, lux ? 'ecowittUnit' : 'ecowittMapped', { name: lab, unit: cut(dp && dp.unit ? dp.unit : 'lux', 20) });
          return { entityId: eid };
        }
      }
      const params = { lab, dev: cut(d, 40), ch: cut(ch, 10), fname: cut(field, 40) };
      return bad(!hmDevices.has(d) ? 'mapOtherPlugin' : field === 'on' && at('dimLevel') ? 'mapUseDim' : 'mapMissing', params);
    }
    if (path && !registry.get(id).present) n.info(path, 'notReported', { lab });
    return attr ? { entityId: id, attr } : { entityId: id };
  };

  // ---- placeholders {{deviceId:ch:field}} ----------------------------------------------------------------------
  const rewrite = (n, path, str, entityFor) => {
    if (typeof str !== 'string') return undefined;
    let miss = false;
    const out = str.slice(0, 2000).replace(/\{\{([^}]+)\}\}/g, (all, key) => {
      const parts = key.split(':');
      if (parts.length < 3) return all;
      const r = entityFor(n, null, parts.slice(0, -2).join(':'), parts[parts.length - 2], parts[parts.length - 1]);
      if (!r) { miss = true; return all; }
      return r.varId ? `{{var:${r.varId}}}` : `{{${r.entityId}${r.attr ? `.${r.attr}` : ''}}}`;
    });
    if (miss) n.info(path, 'placeholderText');
    return out;
  };

  // old "group" letters: same letter as the previous condition -> AND, otherwise OR. Missing letter counts as 'A'.
  const withOps = (list) => list.map((c, i) => {
    if (i === 0 || !isObj(c)) return c;
    if (['AND', 'OR'].includes(c.combine)) return c;
    return { ...c, combine: (isObj(list[i - 1]) ? (c.group || 'A') === (list[i - 1].group || 'A') : true) ? 'AND' : 'OR' };
  });

  const pickDp = (n, dp) => {
    if (!isObj(dp)) return undefined;
    const out = {};
    if (['number', 'boolean', 'enum', 'string'].includes(dp.kind)) out.kind = dp.kind;
    set(out, 'unit', dp.unit ? text(dp.unit, 20) : undefined);
    if (Array.isArray(dp.options) && dp.options.length) out.options = dp.options.slice(0, 50).map((o) => String(o).slice(0, 100));
    if ('percent' in dp) n.dropped.add('dp.percent');
    return Object.keys(out).length ? out : undefined;
  };

  // ---- the importer proper (one call per request; stateless) ---------------------------------------------------
  function importLegacy(body) {
    if (!isObj(body)) throw fail(400, 'body must be an object');
    if (!registry.list().some((e) => e.connector === 'hm')) throw fail(409, 'Connect the HCU first: device references cannot be mapped yet');
    const hmDevices = new Set(registry.list().filter((e) => e.connector === 'hm').map((e) => e.deviceId));
    const entityFor = resolver(hmDevices);
    const entityName = (id) => { const e = registry.get(id) || groups.get(id); return e ? (e.alias || e.name) : null; };

    const ref = (n, path, r) => {
      if (!isObj(r)) return undefined;
      const out = {};
      const x = entityFor(n, path, r.deviceId, r.channelIndex, r.field, r.label, r.dp);
      if (x && x.entityId) { out.entityId = x.entityId; set(out, 'attr', x.attr); }
      else if (x && x.varId) { out.entityId = `var:${x.varId}`; n.attn(path, 'compareVar'); }
      set(out, 'label', text(r.label, 120));
      set(out, 'dp', pickDp(n, r.dp));
      return out;
    };

    // a device reference on `old` -> fields on `out`; returns the resolver result (a variable is not copied to `out`)
    const target = (n, path, old, out) => {
      const x = entityFor(n, path, old.deviceId, old.channelIndex, old.field, old.label, old.dp);
      if (x && !x.varId) { out.entityId = x.entityId; set(out, 'attr', x.attr); }
      return x;
    };

    // A warning entity is true/false, the old plugin compared 0/1: rewrite what is clearly the same, flag the rest.
    const boolCmp = (n, path, out, ok, vk) => {
      const op = out[ok];
      const v = out[vk];
      if (op === undefined && v === undefined) return;
      const zero = ['0', 'false'].includes(String(v));
      const one = ['1', 'true'].includes(String(v));
      let nop;
      let nv;
      if ((op === '=' || op === '!=') && (zero || one)) { nop = op; nv = zero ? 'false' : 'true'; }
      else if ((op === '>' && zero) || (op === '>=' && one)) { nop = '='; nv = 'true'; }
      else if ((op === '<' && one) || (op === '<=' && zero)) { nop = '='; nv = 'false'; }
      else { n.attn(path, 'boolCompare', { op: cut(op, 4), value: cut(v, 40) }); return; }
      n.info(path, 'boolValue', { from: `${cut(op, 4)} ${cut(v, 40)}`, to: `${nop} ${nv}` });
      out[ok] = nop;
      out[vk] = nv;
    };

    const trigger = (t, path, n) => {
      if (!isObj(t)) { n.attn(path, 'notObject'); return { type: '?' }; }
      const type = text(t.type, 40);
      const out = { type };
      if (type === 'time') {
        if (typeof t.profileId === 'string' && t.profileId && calendar.getTimeProfile(t.profileId)) { out.profileId = t.profileId; return out; }
        if (t.profileId) n.attn(path, 'profileMissing', { id: cut(t.profileId, 40) });
        for (const k of ['mode', 'at', 'date', 'dayMode']) set(out, k, text(t[k], 20));
        for (const k of ['everyMin', 'month', 'day', 'everyMonth', 'ordinal', 'weekday']) if (t[k] !== undefined && t[k] !== null && t[k] !== '') set(out, k, scalar(t[k]));
        if (Array.isArray(t.days)) out.days = t.days.slice(0, 7).filter((d) => typeof d === 'number');
      } else if (type === 'astro') {
        set(out, 'event', text(t.event, 20));
        if (t.offsetMin !== undefined && t.offsetMin !== null) set(out, 'offsetMin', scalar(t.offsetMin));
      } else if (type === 'event') {
        const x = target(n, path, t, out);
        if (x && x.varId) out.entityId = `var:${x.varId}`;
        if (OPS.includes(t.op)) out.op = t.op;
        if (t.to !== undefined && t.to !== null) set(out, 'to', scalar(t.to));
        if (x && x.boolFrom01) boolCmp(n, path, out, 'op', 'to');
        if (typeof t.repeat === 'boolean') out.repeat = t.repeat;
        set(out, 'label', text(t.label, 120));
        set(out, 'dp', pickDp(n, t.dp));
        set(out, 'ref', ref(n, `${path}.ref`, t.ref));
      } else if (type === 'keypress') {
        const id = registry.idFor('hm', String(t.deviceId), Number(t.channelIndex), 'keypress');
        if (id) out.entityId = id; else n.attn(path, 'buttonMissing', { name: cut(t.label || `${t.deviceId}:${t.channelIndex}`, 60) });
        set(out, 'label', text(t.label, 120));
        if (Array.isArray(t.events)) out.events = t.events.filter((e) => KEY_EVENTS.includes(e));
      } else if (type === 'webhook') { set(out, 'name', text(t.name, 40)); set(out, 'reply', text(t.reply, 120)); }
      else if (type !== 'manual') n.attn(path, 'unknownTrigger', { type: cut(JSON.stringify(type), 40) });
      return out;
    };

    const condition = (c, path, n, depth) => {
      if (!isObj(c)) { n.attn(path, 'notObject'); return { kind: '?' }; }
      const kind = text(c.kind, 40);
      const out = { kind };
      if (kind === 'device' || kind === 'variable') {
        let varId = null;
        let tx = null;
        if (kind === 'device') { tx = target(n, path, c, out); varId = tx && tx.varId ? tx.varId : null; }
        else {
          const v = varBy(c.varId, c.label);
          if (v) varId = v.id; else n.attn(path, 'variableMissing', { name: cut(c.label || c.varId, 60) });
        }
        if (varId) { out.kind = 'variable'; out.varId = varId; }
        if (kind === 'device' && !out.entityId && !varId) set(out, 'label', text(c.label, 120) || `${String(c.deviceId).slice(0, 40)}:${String(c.channelIndex).slice(0, 10)} ${String(c.field).slice(0, 40)}`);
        if (OPS.includes(c.op)) out.op = c.op;
        set(out, 'value', scalar(c.value));
        if (tx && tx.boolFrom01) boolCmp(n, path, out, 'op', 'value');
        if (!out.label) set(out, 'label', text(c.label, 120));
        if (out.kind === 'device') set(out, 'dp', pickDp(n, c.dp));
        else if (kind === 'device') n.dropped.add('dp');
        if (['number', 'boolean', 'string'].includes(c.varType)) out.varType = c.varType;
        set(out, 'ref', ref(n, `${path}.ref`, c.ref));
      } else if (kind === 'time') { set(out, 'from', text(c.from, 20)); set(out, 'to', text(c.to, 20)); }
      else if (kind === 'weekday') { if (Array.isArray(c.days)) out.days = c.days.slice(0, 7).filter((d) => typeof d === 'number'); }
      else if (kind === 'holiday') set(out, 'check', text(c.check, 30));
      else if (kind === 'calendarEvent') {
        const e = (typeof c.eventId === 'string' && c.eventId.length < 200 && calendar.getCalendarEvent(c.eventId)) || uniqueByName(calendar.listCalendarEvents(), c.label);
        if (e) out.eventId = e.id; else n.attn(path, 'calendarMissing', { name: cut(c.label || c.eventId, 60) });
        set(out, 'check', text(c.check, 30));
        if ('label' in c) n.dropped.add('calendarEvent.label');
      } else if (kind === 'sunPosition') { set(out, 'field', text(c.field, 20)); if (OPS.includes(c.op)) out.op = c.op; set(out, 'value', scalar(c.value)); }
      else if (kind === 'season') set(out, 'season', text(c.season, 20));
      else if (kind === 'group') {
        if (depth >= MAX_DEPTH) { n.attn(path, 'groupTooDeep'); out.conditions = []; }
        else out.conditions = Array.isArray(c.conditions) ? list(withOps(c.conditions), MAX.conditions, `${path}.conditions`, n, (x, p) => condition(x, p, n, depth + 1)) : [];
        if (depth >= 1) n.attn(path, 'groupNested');
      } else n.attn(path, 'unknownCondition', { kind: cut(JSON.stringify(kind), 40) });
      if ('group' in c) n.dropped.add('group');
      if (['AND', 'OR'].includes(c.combine)) out.combine = c.combine;
      return out;
    };

    const list = (items, max, path, n, fn) => {
      if (items.length > max) n.attn(path, 'listCut', { max, total: items.length });
      return items.slice(0, max).map((x, i) => fn(x, `${path}[${i}]`));
    };

    // ---- actions ----
    const FIELD = { switch: 'on', dim: 'dimLevel', shutter: 'shutterLevel', slats: 'shutterLevel', color: 'dimLevel', colorTemperature: 'dimLevel', lock: 'lockState' };
    const action = (a, path, n) => {
      if (!isObj(a)) { n.attn(path, 'notObject'); return { type: '?' }; }
      const type = text(a.type, 40);
      const out = { type };
      const label = text(a.label, 120);
      const targetId = () => {
        if (type === 'heating') {
          const id = registry.idFor('hm', String(a.groupId || a.deviceId), 0, 'setPointTemperature');
          if (!id) n.attn(path, 'heatingMissing', { name: cut(a.groupId || a.deviceId, 40) });
          return id;
        }
        if (a.groupId) {
          if (typeof a.groupId === 'string' && groups.get(a.groupId)) return a.groupId;
          n.attn(path, 'groupMissing', { id: cut(a.groupId, 40) });
          return null;
        }
        const id = registry.idFor('hm', String(a.deviceId), Number(a.channelIndex), FIELD[type]);
        if (!id) entityFor(n, path, String(a.deviceId), a.channelIndex, FIELD[type], a.label); // names the problem (e.g. other plugin)
        return id;
      };
      const delayS = numGe0(a.delayS);
      if ((Object.hasOwn(FIELD, type) || type === 'heating') && type !== 'lock') {
        const id = targetId();
        if (id) out.entityId = id;
        set(out, 'label', label);
      }
      switch (type) {
        case 'switch': {
          if (typeof a.on === 'boolean' || a.on === 'toggle') out.on = a.on;
          else if (a.on === 'true' || a.on === 'false') out.on = a.on === 'true';
          if (Number(a.onForMin) > 0) out.onForMin = Number(a.onForMin);
          if (isObj(a.recheck)) {
            const r = condition({ kind: 'device', ...a.recheck }, `${path}.recheck`, n, 1);
            const rc = { kind: r.kind };
            for (const k of ['entityId', 'attr', 'varId', 'op', 'value']) set(rc, k, r[k]);
            if (r.kind === 'variable') n.info(path, 'recheckVar');
            if (Number(a.recheck.extendMin) > 0) rc.extendMin = Number(a.recheck.extendMin);
            out.recheck = rc;
          }
          break;
        }
        case 'dim': set(out, 'level', scalar(a.level)); break;
        case 'shutter': set(out, 'level', scalar(a.level)); if (a.slatsLevel !== undefined && a.slatsLevel !== null && a.slatsLevel !== '') set(out, 'slatsLevel', scalar(a.slatsLevel)); break;
        case 'slats': set(out, 'level', scalar(a.level)); if (a.shutterLevel !== undefined && a.shutterLevel !== null && a.shutterLevel !== '') set(out, 'shutterLevel', scalar(a.shutterLevel)); break;
        case 'color': set(out, 'hue', scalar(a.hue)); set(out, 'saturationLevel', scalar(a.saturationLevel)); if (a.dimLevel !== undefined && a.dimLevel !== null && a.dimLevel !== '') set(out, 'dimLevel', scalar(a.dimLevel)); break;
        case 'colorTemperature': set(out, 'value', scalar(a.value)); if (a.dimLevel !== undefined && a.dimLevel !== null && a.dimLevel !== '') set(out, 'dimLevel', scalar(a.dimLevel)); break;
        case 'heating': set(out, 'setPoint', scalar(a.setPoint)); break;
        case 'lock': {
          // never carries a target: the admin picks the lock again
          set(out, 'targetLockState', text(a.targetLockState, 20));
          set(out, 'label', label);
          let guess = null;
          if (typeof a.groupId === 'string' && groups.get(a.groupId)) guess = entityName(a.groupId);
          else if (a.deviceId !== undefined) guess = entityName(registry.idFor('hm', String(a.deviceId), Number(a.channelIndex), 'lockState'));
          n.attn(path, 'lockTarget', { label: label || '?', dev: cut(a.deviceId || a.groupId, 40), ch: cut(a.channelIndex, 10), guess: cut(guess || 'not found', 80) });
          if (a.targetLockState === 'OPEN') n.attn(path, 'lockOpen');
          break;
        }
        case 'variable': {
          const v = varBy(a.varId, a.label);
          if (v) out.varId = v.id; else n.attn(path, 'variableMissing', { name: cut(a.label || a.varId, 60) });
          out.value = rewrite(n, path, a.value === undefined || a.value === null ? '' : String(a.value), entityFor);
          if ('label' in a || 'varType' in a) n.dropped.add('variable action label/varType');
          break;
        }
        case 'wait': set(out, 'delayS', numGe0(a.delayS)); break;
        case 'message': set(out, 'text', rewrite(n, path, a.text, entityFor)); if (typeof a.userMessage === 'boolean') out.userMessage = a.userMessage; break;
        case 'push': {
          out.recipientType = a.recipientType === 'group' ? 'group' : 'user';
          const get = out.recipientType === 'user' ? (id) => notify.getPushUser(id) : (id) => notify.getPushGroup(id);
          const all = out.recipientType === 'user' ? notify.listPushUsers() : notify.listPushGroups();
          const r = (typeof a.recipientId === 'string' && a.recipientId.length < 200 && get(a.recipientId)) || uniqueByName(all, a.label);
          out.recipientId = r ? r.id : '';
          if (!r) n.attn(path, 'pushMissing', { name: cut(a.label || a.recipientId, 60) });
          set(out, 'label', label);
          set(out, 'title', rewrite(n, path, a.title, entityFor));
          set(out, 'body', rewrite(n, path, a.body, entityFor));
          break;
        }
        case 'email': set(out, 'to', text(a.to, 300)); set(out, 'subject', rewrite(n, path, a.subject, entityFor)); set(out, 'body', rewrite(n, path, a.body, entityFor)); break;
        default: n.attn(path, 'unknownAction', { type: cut(JSON.stringify(type), 40) });
      }
      if (type !== 'wait') set(out, 'delayS', delayS);
      return out;
    };

    // ---- one rule ----
    const countSteps = (r) => r.triggers.length + r.branches.reduce((s, b) => s + b.actions.length
      + b.conditions.reduce((t, c) => t + 1 + (Array.isArray(c.conditions) ? c.conditions.length : 0), 0), 0);

    const convertRule = (raw) => {
      if (!isObj(raw)) return { id: null, name: '(invalid)', status: 'failed', steps: 0, attention: 0, wasEnabled: false, notes: [mkNote('attention', '', 'notRule')] };
      const n = makeNotes();
      const wasId = raw.id;
      const id = typeof wasId === 'string' && UUID.test(wasId) ? wasId : crypto.randomUUID();
      if (id !== wasId) n.info('', 'newId');
      const name = (typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'Imported rule').slice(0, 120);
      if (typeof raw.name === 'string' && raw.name.trim().length > 120) n.info('name', 'nameCut');
      const wasEnabled = raw.enabled === true;
      const existing = store.get(id);
      if (existing && !(Array.isArray(existing.importNotes) && existing.enabled === false && !existing.managedBy)) {
        return { id, name, status: 'skipped', steps: 0, attention: 0, wasEnabled, notes: [mkNote('info', '', 'skipped')] };
      }
      if (wasEnabled) n.info('', 'wasEnabled');
      if (raw.expose) n.info('', 'expose');
      if (raw.roomId) n.info('', 'room');
      const triggersIn = Array.isArray(raw.triggers) ? raw.triggers : [];
      const branchesIn = Array.isArray(raw.branches) && raw.branches.length ? raw.branches : [{ conditions: raw.conditions, actions: raw.actions }];
      const triggers = list(triggersIn, MAX.triggers, 'triggers', n, (t, p) => trigger(t, p, n));
      const branches = list(branchesIn, MAX.branches, 'branches', n, (b, bp) => {
        const bo = isObj(b) ? b : {};
        const conds = Array.isArray(bo.conditions) ? withOps(bo.conditions) : [];
        const acts = Array.isArray(bo.actions) ? bo.actions : [];
        return {
          label: text(bo.label, 120) || '',
          conditions: list(conds, MAX.conditions, `${bp}.conditions`, n, (c, p) => condition(c, p, n, 0)),
          actions: list(acts, MAX.actions, `${bp}.actions`, n, (a, p) => action(a, p, n)),
        };
      });
      const rule = {
        id, name, enabled: false,
        category: (text(raw.category, 120) || '').trim(),
        note: text(raw.note, 2000) || '',
        cooldownSeconds: numGe0(raw.cooldownSeconds) ?? null,
        triggers, branches,
      };
      if (n.dropped.size) n.info('', 'dropped', { list: cut([...n.dropped].join(', '), 200) });
      const v = validate(rule, deps);
      const covered = (p) => n.list.some((x) => x.level === 'attention' && x.path && (p === x.path || p.startsWith(`${x.path}.`) || p.startsWith(`${x.path}[`)));
      for (const e of v.errors) if (!covered(e.path)) n.attn(e.path, 'invalid', { msg: cut(e.message, 250) });
      const notes = n.list.slice(0, LIMITS.notes);
      store.save({ ...v.rule, id, enabled: false, importNotes: notes });
      const steps = new Set(notes.filter((x) => x.level === 'attention').map((x) => (STEP.exec(x.path) || [])[0]).filter(Boolean));
      return { id, name, status: existing ? 'updated' : steps.size || notes.some((x) => x.level === 'attention') ? 'needs-attention' : 'imported', steps: countSteps(rule), attention: steps.size, wasEnabled, notes };
    };

    // ---- tables ----
    const rows = (a) => (Array.isArray(a) ? a.slice(0, LIMITS.rows) : []);
    const tables = { variables: { new: 0, existing: 0, skipped: 0 }, groups: { new: 0, existing: 0, skipped: 0 }, timeProfiles: { new: 0, existing: 0, skipped: 0 }, calendarEvents: { new: 0, existing: 0, skipped: 0 }, problems: [], problemCodes: [] };
    const prob = (code, params) => { tables.problems.push(NOTE[code](params)); tables.problemCodes.push({ code, params }); };
    const one = (kind, row, exists, build, save) => {
      const c = tables[kind];
      if (!isObj(row) || typeof row.id !== 'string' || !UUID.test(row.id)) { c.skipped++; prob('tblNoId', { kind }); return; }
      if (exists(row.id)) { c.existing++; return; }
      try { save(build(row)); c.new++; } catch (err) { c.skipped++; prob('tblFailed', { kind, name: cut(row.name, 60), msg: cut(err.message, 200) }); }
    };
    for (const r of rows(body.variables)) {
      one('variables', r, (id) => variables.get(id), (x) => {
        const v = validVariable({ name: text(x.name, 120), type: x.type, value: scalar(x.raw !== undefined ? x.raw : x.value) });
        if (variables.list().some((o) => same(o.name, v.name))) prob('varDup', { name: v.name.slice(0, 60) });
        return { id: x.id, ...v };
      }, (v) => variables.save(v));
    }
    const KIND = { switch: 'switch', shutter: 'shutter', slats: 'shutter', color: 'colour', colorTemperature: 'colour', dim: null };
    for (const r of rows(body.groups)) {
      if (isObj(r) && r.kind === 'lock') { tables.groups.skipped++; prob('lockGroup', { name: cut(r.name, 60) }); continue; }
      one('groups', r, (id) => groups.get(id), (x) => {
        if (!Object.hasOwn(KIND, x.kind)) throw new Error(`unknown group kind ${JSON.stringify(String(x.kind).slice(0, 20))}`);
        let cap = KIND[x.kind];
        const members = [];
        for (const m of Array.isArray(x.members) ? x.members.slice(0, 200) : []) {
          const id = isObj(m) ? registry.idFor('hm', String(m.deviceId), Number(m.channelIndex), FIELD[x.kind]) : null;
          const e = id && registry.get(id);
          if (!e) { prob('memberMissing', { name: cut(x.name, 60), member: isObj(m) ? `${cut(m.deviceId, 40)}:${cut(m.channelIndex, 10)}` : '?' }); continue; }
          if (!cap) cap = e.capability; // dim: the first member decides
          if (e.capability !== cap) { prob('memberKind', { name: cut(x.name, 60), member: cut(e.name, 80), has: e.capability, want: cap }); continue; }
          members.push(id);
        }
        return { id: x.id, name: String(text(x.name, 120) || 'Group').trim() || 'Group', kind: cap || 'dimmer', members };
      }, (g) => groups.save(g));
    }
    for (const r of rows(body.timeProfiles)) {
      one('timeProfiles', r, (id) => calendar.getTimeProfile(id), (x) => {
        const o = {};
        for (const k of ['name', 'category', 'mode', 'at', 'date', 'dayMode']) set(o, k, text(x[k], 120));
        for (const k of ['everyMin', 'month', 'day', 'everyMonth', 'ordinal', 'weekday']) if (x[k] !== undefined && x[k] !== null) set(o, k, scalar(x[k]));
        if (Array.isArray(x.days)) o.days = x.days.slice(0, 7);
        return { id: x.id, ...validProfile(o) };
      }, (p) => calendar.saveTimeProfile(p));
    }
    for (const r of rows(body.calendarEvents)) {
      one('calendarEvents', r, (id) => calendar.getCalendarEvent(id), (x) => {
        const e = validEvent({ name: text(x.name, 120), category: text(x.category, 120), startDate: x.startDate, endDate: x.endDate });
        if (x.source === 'schoolHolidays') prob('schoolHoliday', { name: e.name.slice(0, 60) });
        return { id: x.id, ...e, source: 'manual' };
      }, (e) => calendar.saveCalendarEvent(e));
    }

    // ---- rules ----
    const inRules = Array.isArray(body.rules) ? body.rules : [];
    if (inRules.length > LIMITS.rules) throw fail(400, `at most ${LIMITS.rules} rules per request`);
    const reports = inRules.map((raw) => {
      try { return convertRule(raw); } catch (err) {
        return { id: null, name: isObj(raw) && typeof raw.name === 'string' ? raw.name.slice(0, 120) : '(invalid)', status: 'failed', steps: 0, attention: 0, wasEnabled: isObj(raw) && raw.enabled === true, notes: [mkNote('attention', '', 'failed', { msg: cut(err.message, 200) })] };
      }
    });
    return { rules: reports, tables, notes: GLOBAL_NOTES.map((x) => x.message), noteCodes: GLOBAL_NOTES.map((x) => ({ code: x.code })) };
  }

  return { importLegacy, noteText: (code, params) => NOTE[code](params) };
}

// ---- the old plugin's SQLite file -> the same body shape as the JSON export -----------------------------------------
// The file is untrusted: opened read-only, fixed SELECTs only (no SQL built from file content), views refused,
// and the tables that hold secrets or runtime state (push_users, push_groups, log, once_fired, pending_jobs) are never read.
const MAX_RULE_JSON = 256 * 1024;
const badRuleReport = (name) => ({ id: null, name: cut(name || '(invalid)', 120), status: 'failed', steps: 0, attention: 0, wasEnabled: false, notes: [mkNote('attention', '', 'badRule')] });
function readLegacyDb(file, { limit = LIMITS.rows } = {}) {
  const notAdvanced = (msg) => Object.assign(fail(400, msg), { code: 'legacy.notAdvancedRules' });
  const problems = [];
  const failed = [];
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA trusted_schema=OFF');
    const kinds = new Map(db.prepare('SELECT name, type FROM sqlite_master').all().map((r) => [r.name, r.type]));
    if (kinds.get('rules') !== 'table') throw notAdvanced('This is not a database of the old Advanced Rules plugin');
    const all = (name, sql) => {
      if (kinds.get(name) !== 'table') { problems.push({ code: 'notFound', params: { what: name } }); return []; }
      let rows;
      try { rows = db.prepare(sql).all(limit + 1); } catch { problems.push({ code: 'notFound', params: { what: name } }); return []; }
      if (rows.length > limit) { problems.push({ code: 'rowsCut', params: { what: name, max: limit } }); rows = rows.slice(0, limit); }
      return rows;
    };
    const parsed = (r) => {
      if (typeof r.json !== 'string' || r.json.length > MAX_RULE_JSON) return null;
      try { const o = JSON.parse(r.json); return isObj(o) ? o : null; } catch { return null; }
    };
    const jsonRows = (name, sql) => all(name, sql).map((r) => ({ ...(parsed(r) || {}), id: r.id, name: r.name }));
    const out = {
      variables: all('variables', 'SELECT id, name, type, value FROM variables LIMIT ?').map((r) => ({ id: r.id, name: r.name, type: r.type, value: r.value })),
      groups: jsonRows('device_groups', 'SELECT id, name, json FROM device_groups LIMIT ?'),
      timeProfiles: jsonRows('time_profiles', 'SELECT id, name, json FROM time_profiles LIMIT ?'),
      calendarEvents: all('calendar_events', 'SELECT id, name, category, start_date, end_date, source FROM calendar_events LIMIT ?')
        .map((r) => ({ id: r.id, name: r.name, category: r.category, startDate: r.start_date, endDate: r.end_date, source: r.source })),
      rules: [],
    };
    const ruleRows = db.prepare('SELECT * FROM rules ORDER BY position, rowid LIMIT ?').all(limit + 1);
    if (ruleRows.length > limit) { problems.push({ code: 'rowsCut', params: { what: 'rules', max: limit } }); ruleRows.length = limit; }
    for (const r of ruleRows) {
      const o = parsed(r);
      if (!o) { failed.push(badRuleReport(r.name)); continue; }
      out.rules.push({ ...o, id: r.id, name: r.name, enabled: !!r.enabled, expose: !!r.expose, category: r.category, roomId: r.room_id });
    }
    return { ...out, problems, failed };
  } catch (err) {
    if (err.status) throw err;
    throw Object.assign(fail(400, 'The file could not be read as a database'), { code: 'legacy.notSqlite' });
  } finally {
    try { if (db) db.close(); } catch { /* already closed */ }
  }
}

module.exports = { createLegacyImporter, readLegacyDb, badRuleReport, GLOBAL_NOTES, NOTE };
