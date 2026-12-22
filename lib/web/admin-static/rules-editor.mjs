// Rules page: table actions, form editor, JSON tab, simulator and rule log. All text goes through textContent / attributes.
import { sunventPicks, warnPicks, itemFromWarning, itemFromSunvent, TRIGGERS, CONDITIONS, ACTIONS, ACTION_CAPS, DAY_ORDER, DAY_NAMES, DAY_PRESETS, card, toForm, fromForm, fieldsOf, applyField, newItem, fieldId, errorsByPath, rowOfPath, errorText, errorShort, webhookUrl, move, matchTerms, RULE_SORTS, RULE_SORT_DEFAULT, sortRuleRows, groupRuleRows, filterRuleRows, NO_CAT, layoutMode, importRule, exportRule, copyRule, getPath, parseBoundary, formatBoundary, isPct, isDim, valueHints, boolWords, boolChoices, boolNowKey, typeForEntity, prefill, createHistory, whyNot, VERDICT, holdNotes, parseRoute, routeHash, setupNeeds, visibleTypes } from './rules-model.mjs';
import { loadLang } from './ui.mjs';
import { openPicker } from './rules-picker.mjs';
import { initRulesAi } from './rules-ai.mjs';
import { learnKey } from './keys-learn.mjs';
import { tasterOptions, matchTrigger } from './keys-wizard.mjs';

// the catalogue first: every text below goes through T (t) / TN (tn); the model reads the same module state
const { t: T, tn: TN, fmtAgo, fmtDate } = await loadLang();
const $ = (sel, el) => (el || document).querySelector(sel);
const say = (t) => { $('#msg').textContent = t; };
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
  el.append(...kids.flat().filter((x) => x != null && x !== false));
  return el;
};
async function api(method, url, body) {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.status === 401) { location.reload(); return null; }
  return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) };
}
const when = (ms) => new Date(ms).toLocaleString([], { dateStyle: 'short', timeStyle: 'medium' });
const pretty = (s) => { const t = String(s).replace(/([A-Z])/g, ' $1').toLowerCase(); return t[0].toUpperCase() + t.slice(1); };
// name of a trigger / condition / action type; an unknown type keeps its technical name
const typeName = (sec, type) => { const k = `rules.type.${sec}.${type}`; const v = T(k); return v === k ? pretty(type || '?') : v; };
const FAILED = () => T('rules.ui.failed');

const L = { entities: [], variables: [], groups: [], pushUsers: [], pushGroups: [], events: [], profiles: [], taster: [] }; // taster: learned panels of /keys
let NEEDS = setupNeeds({}); // hide-until-configured: what each option still needs (set after the start-up fetches)
// type -> needs key; existing items of such a type stay visible (see visibleTypes)
const NEED_OF = { push: 'push', email: 'email', holiday: 'holiday', calendarEvent: 'calendarEvent' };
const needLink = (n) => h('a', { href: n.href }, T(n.key));
const typesInRule = (sec) => { // every type of this section already in the open rule, group children included
  const lists = sec === 'triggers' ? [S.form.triggers] : S.form.branches.map((br) => br[sec]);
  const out = new Set();
  const add = (it) => { if (isObj(it)) { out.add(it.type || it.kind); if (Array.isArray(it.conditions)) it.conditions.forEach(add); } };
  for (const l of lists) for (const c of l) add(c.item);
  return out;
};
const S = { trig: null, open: new Set([0]), edit: new Set(), errors: [], sig: '', fresh: true, jump: -1, loaded: false, draft: null, form: null, editId: null, readOnly: false, tab: 'form', multi: false, base: '', baseRule: null, name: '' };
// page views (list | editor | sim | log); declared early so a click before the start-up fetches finish cannot hit the temporal dead zone
const VIEWS = ['list', 'editor', 'sim', 'log'];
const V = { view: 'list' };
const hist = createHistory(50);
const ai = initRulesAi({ api, h, say, getRule, simInputNow, editor: () => ({ id: S.editId, dirty: isDirty(), loaded: S.loaded, readOnly: S.readOnly }) }); // saved test cases and Test with AI
const DEF = { cooldown: 1, hold: '' }; // from /settings/rules and /settings/arbiter
const TABLES = { triggers: TRIGGERS, conditions: CONDITIONS, actions: ACTIONS };

// ---- paths and lookups ------------------------------------------------------------------------------------------
// t = {sec, b, i, j}: section, branch, item, and the position inside a condition group (j only for group children)
const pathOf = (sec, b, i) => (sec === 'triggers' ? `triggers[${i}]` : `branches[${b}].${sec}[${i}]`);
const pathOfT = (t) => (t.j === undefined ? pathOf(t.sec, t.b, t.i) : `${pathOf('conditions', t.b, t.i)}.conditions[${t.j}]`);
const listOf = (sec, b) => (sec === 'triggers' ? S.form.triggers : S.form.branches[b][sec]);
const withIdx = (t, k) => (t.j === undefined ? { ...t, i: k } : { ...t, j: k });
const cardOf = (t) => { const c = listOf(t.sec, t.b)[t.i]; return t.j === undefined ? c : card('conditions', c.item.conditions[t.j], true); };
function setItem(t, item) {
  const c = listOf(t.sec, t.b)[t.i];
  if (t.j === undefined) c.item = item; else c.item = { ...c.item, conditions: c.item.conditions.map((x, k) => (k === t.j ? item : x)) };
}
// fn(list) -> new list; the list holds cards at the top level and plain items inside a group
function mutate(t, fn) {
  if (t.j !== undefined) { const c = listOf('conditions', t.b)[t.i]; c.item = { ...c.item, conditions: fn(c.item.conditions) }; } else if (t.sec === 'triggers') S.form.triggers = fn(S.form.triggers); else S.form.branches[t.b][t.sec] = fn(S.form.branches[t.b][t.sec]);
}
const lenOf = (t) => (t.j === undefined ? listOf(t.sec, t.b).length : listOf('conditions', t.b)[t.i].item.conditions.length);

const EM = new Map(); // entity id -> entity; kept live from the event stream
const isWallbox = (e) => Boolean(e) && e.connector === 'sigenergy' && e.deviceId === 'wallbox' && e.field === 'charging';
const CTX = { isPct: (id) => isPct(EM.get(id)), isDim: (id) => isDim(EM.get(id)), isWallbox: (id) => isWallbox(EM.get(id)) };
const varOf = (id) => L.variables.find((v) => v.id === id);
// display name of a device, group or variable reference; null when it does not exist
function nameOf(id) {
  if (typeof id !== 'string' || !id) return null;
  if (id.startsWith('var:')) { const v = varOf(id.slice(4)); return v ? T('rules.ui.varSuffix', { name: v.name }) : null; }
  const e = EM.get(id);
  if (e) return `${e.alias || e.name}${e.room ? ` · ${e.room}` : ''}`;
  const g = L.groups.find((x) => x.id === id);
  return g ? T('rules.ui.groupSuffix', { name: g.name }) : null;
}
function liveOf(id) {
  if (String(id).startsWith('var:')) { const v = varOf(id.slice(4)); return v ? v.value : undefined; }
  const e = EM.get(id);
  return e && e.state && e.state.available !== false ? e.state.value : undefined;
}
const withVarType = (item, varId) => { const v = varOf(varId); return applyField(item, { key: 'varType', input: 'select', options: [['number'], ['boolean'], ['string']] }, v ? v.type : ''); };

// ---- form controls ------------------------------------------------------------------------------------------------
const opt = (value, label, selected) => h('option', { value, selected }, label);

// the same holiday name exists once per year: the dates tell the entries apart
const isoDay = (iso) => fmtDate(Date.parse(`${iso}T00:00:00Z`), 'UTC');
const eventLabel = (e) => `${e.name} (${e.startDate === e.endDate ? isoDay(e.startDate) : `${isoDay(e.startDate)} – ${isoDay(e.endDate)}`})`;

function selectControl(field, id, cur) {
  let groups;
  const seen = new Set();
  const og = (label, items) => items.length && h('optgroup', { label }, items.map((o) => { seen.add(o.value); return opt(o.value, o.label, o.value === cur); }));
  const flat = (list) => list.map((x) => ({ value: x.id, label: x.name }));
  switch (field.input) {
    case 'variable': groups = [og(T('rules.ui.variables'), flat(L.variables))]; break;
    case 'profile': groups = [og(T('rules.ui.profiles'), flat(L.profiles))]; break;
    case 'calendarEvent': groups = [og(T('rules.ui.events'), L.events.map((e) => ({ value: e.id, label: eventLabel(e) })))]; break;
    case 'pushTarget': groups = [og(T('rules.ui.users'), L.pushUsers.map((u) => ({ value: `user:${u.id}`, label: u.name }))), og(T('rules.ui.groups'), L.pushGroups.map((g) => ({ value: `group:${g.id}`, label: g.name })))]; break;
    default: // select with fixed options
      groups = field.options.map(([v, label]) => { seen.add(String(v)); return opt(String(v), label, String(v) === String(cur)); });
  }
  const blank = cur === undefined || cur === '' || (field.optional && field.def === undefined);
  return h('select', { id, 'data-key': field.key },
    blank && opt('', field.optional ? T('rules.ui.none') : T('rules.ui.choose'), cur === undefined || cur === ''),
    cur !== undefined && cur !== '' && !seen.has(String(cur)) && opt(String(cur), T('rules.ui.notFound', { name: cur }), true),
    groups.filter(Boolean));
}

// time window edge: clock time, or sunrise / sunset with an offset in minutes
function boundaryControl(field, id, cur) {
  const p = parseBoundary(cur);
  return h('span', { id, 'data-key': field.key, 'data-input': 'boundary', role: 'group', 'aria-labelledby': `${id}-l` },
    h('select', { id: `${id}-ref`, 'aria-label': T('rules.ui.b.refAria', { label: field.label }) }, [['fixed', T('rules.ui.b.fixed')], ['sunrise', T('rules.o.astro.sunrise')], ['sunset', T('rules.o.astro.sunset')]].map(([v, n]) => opt(v, n, v === p.ref))), ' ',
    p.ref === 'fixed'
      ? h('input', { id: `${id}-t`, type: !p.fixed || /^\d{2}:\d{2}$/.test(p.fixed) ? 'time' : 'text', value: p.fixed, 'aria-label': T('rules.ui.b.timeAria', { label: field.label }) })
      : [h('input', { id: `${id}-off`, type: 'number', step: '1', value: String(p.offsetMin), 'aria-label': T('rules.ui.b.offsetAria', { label: field.label }) }), ` ${T('rules.ui.b.minNeg')}`]);
}
function boundaryRaw(el) {
  const ref = el.querySelector('select').value;
  if (ref === 'fixed') { const t = el.querySelector('input'); return t ? t.value : '08:00'; }
  const off = el.querySelector('input[type=number]');
  return formatBoundary({ ref, offsetMin: off ? off.value : 0 });
}

// Monday first, with presets; the stored numbers stay 0 = Sunday
function daysControl(field, id, cur) {
  const on = new Set((Array.isArray(cur) ? cur : []).map(String));
  return h('span', { id, 'data-key': field.key, role: 'group', 'aria-labelledby': `${id}-l` },
    DAY_ORDER.map((d, k) => h('span', {}, h('input', { type: 'checkbox', id: `${id}-${k}`, value: d, checked: on.has(String(d)) }), h('label', { for: `${id}-${k}` }, T(DAY_NAMES[d])), ' ')),
    DAY_PRESETS.map(([n, days], k) => h('button', { type: 'button', id: `${id}-p${k}`, class: 'rd-preset', 'data-preset': days.join(',') }, T(n))));
}

function control(field, id, extra = {}) {
  const cur = field.value ?? field.def;
  const key = { id, 'data-key': field.key };
  switch (field.input) {
    case 'checkbox': return h('input', { ...key, type: 'checkbox', checked: cur === true });
    case 'toggle': return h('input', { ...key, type: 'checkbox', checked: field.value === true });
    case 'entity': {
      const nm = cur ? nameOf(cur) : null;
      return h('button', { ...key, type: 'button', class: 'rd-pick', 'data-pick': true, 'aria-haspopup': 'dialog' }, cur ? nm ?? T('rules.ui.notFound', { name: cur }) : field.optional ? T('rules.ui.none') : T('rules.ui.choose'));
    }
    case 'boundary': return boundaryControl(field, id, cur);
    case 'days': return daysControl(field, id, cur);
    case 'multi': {
      const opts = field.options; // [event, translated text] from fieldsOf
      const on = new Set((Array.isArray(cur) ? cur : []).map(String));
      return h('span', { ...key, role: 'group', 'aria-labelledby': `${id}-l` }, opts.map(([v, n], k) => h('span', {}, h('input', { type: 'checkbox', id: `${id}-${k}`, value: v, checked: on.has(String(v)) }), h('label', { for: `${id}-${k}` }, n), ' ')));
    }
    case 'list': return h('input', { ...key, type: 'text', value: Array.isArray(cur) ? cur.join(', ') : cur === undefined ? '' : String(cur) });
    case 'text': case 'number': case 'date': case 'time': {
      const type = field.input;
      return h('input', { ...key, type, value: cur === undefined ? '' : String(cur), min: field.min, max: field.max, step: field.step || (type === 'number' ? 'any' : null), pattern: field.pattern, maxlength: field.maxlength, list: extra.list || field.list, placeholder: field.key === 'cooldownSeconds' ? T('rules.ui.cooldownDefault', { n: DEF.cooldown }) : null });
    }
    default: return selectControl(field, id, field.input === 'select' && cur !== undefined ? String(cur) : cur);
  }
}

// value fields: suggestions (enums, true/false), the unit and the live reading next to the input
function decor(field, id, item) {
  if (!(field.infer && ['value', 'to', 'recheck.value'].includes(field.key))) return { nodes: [] };
  const ref = field.pctKey ? getPath(item, field.pctKey) : null;
  const e = field.pctKey ? EM.get(ref) : null;
  const v = typeof ref === 'string' && ref.startsWith('var:') ? varOf(ref.slice(4)) : field.pctKey ? null : varOf(item.varId);
  const hint = valueHints(e);
  const options = e ? hint.options : v && v.type === 'boolean' ? ['true', 'false'] : [];
  const words = e ? boolWords(e) : null;
  return { bool: words, list: options.length ? `${id}-dl` : undefined, nodes: [options.length > 0 && h('datalist', { id: `${id}-dl` }, options.map((o) => h('option', { value: o }))), e && hint.unit && h('span', { class: 'rd-unit' }, hint.unit), e && h('span', { class: 'rd-now', 'data-now': e.id }), v && h('span', { class: 'rd-now' }, T('rules.ui.now', { value: v.value }))] };
}

// boolean device value: words instead of a free true/false text; an unknown stored value stays visible as its own entry
function boolSelect(field, id, words) {
  const c = boolChoices(words, field.value ?? field.def);
  return h('select', { id, 'data-key': field.key }, c.value === '' && opt('', T('rules.ui.choose'), true), c.options.map(([v, k]) => opt(v, T(k), v === c.value)), c.extra !== null && opt(c.extra, c.extra, true));
}

function fieldEl(field, base, item, sec) {
  const id = `${base}-${(field.input === 'pushTarget' ? 'recipientId' : field.key).replace(/\./g, '-')}`;
  const grouped = ['days', 'multi', 'boundary'].includes(field.input);
  const dec = decor(field, id, item);
  return h('span', { class: `rd-f rd-in-${field.input}` },
    grouped ? h('span', { id: `${id}-l` }, field.label) : h('label', { for: id }, field.label), ' ', dec.bool ? boolSelect(field, id, dec.bool) : control(field, id, dec), ...dec.nodes,
    field.input === 'entity' && h('span', { class: 'rd-now', 'data-now': field.value || '' }),
    field.input === 'entity' && sec === 'actions' && h('span', { class: 'rd-hold', 'data-hold': field.value || '', hidden: true }),
    field.key === 'respectOverride' && DEF.hold && h('span', { class: 'rd-unit' }, DEF.hold),
    field.key === 'cooldownSeconds' && h('button', { type: 'button', class: 'ac-help', 'data-help': 'rules.cooldown', 'aria-label': T('shell.help') }, '?'),
    ' ', h('span', { id: `${id}-err`, class: 'err' }));
}

// ---- rows, branches, form ----------------------------------------------------------------------------------------
// "+ Add..." list: Device..., the types, and the variables (one step: compare / set / watch a variable)
function addSelect(sec, b, grp) {
  const id = grp === undefined ? `${sec === 'triggers' ? 'f-triggers' : `f-branches-${b}-${sec}`}-type` : `${fieldId(pathOf(sec, b, grp))}-add`;
  const vt = visibleTypes(Object.keys(TABLES[sec]).filter((x) => !(grp !== undefined && x === 'group')), NEEDS, NEED_OF, typesInRule(sec));
  const types = vt.types;
  const sv = sec === 'actions' ? [] : sunventPicks(L.entities); // quick pick of the sun & ventilation module; actions never
  const sel = h('select', { id, 'data-add': true, 'data-sec': sec, 'data-b': b, 'data-grp': grp, 'aria-label': T(`rules.ui.add.${sec}`) },
    opt('', T(`rules.ui.addShort.${sec}`), true), opt('__pick', T('rules.ui.addDevice')),
    h('optgroup', { label: T('rules.ui.addType') }, types.map((x) => opt(x, typeName(sec, x))), sec !== 'actions' && warnPicks(L.entities).length > 0 && opt('warn|', T('rules.ui.addWarning'))),
    L.variables.length > 0 && h('optgroup', { label: T('rules.ui.variables') }, L.variables.map((v) => opt(`var|${v.id}`, v.name))),
    sv.length > 0 && h('optgroup', { label: T('rules.ui.addSunvent') }, sv.map((p) => opt(`sv|${p.id}`, p.label)))); // opt() sets textContent
  if (!vt.missing.length) return sel;
  return h('div', { class: 'rd-addwrap' }, sel, vt.missing.map((n) => h('span', { class: 'rd-needs' }, needLink(n))));
}

function rowEl(t, c, pos, count) {
  const path = pathOfT(t);
  const id = fieldId(path);
  const item = c.item;
  const type = item && (item.type || item.kind);
  const nm = T(`rules.ui.nm.${t.sec}`, { n: pos + 1 });
  const fields = c.editable ? fieldsOf(t.sec, item, CTX) : [];
  const combine = fields.find((x) => x.key === 'combine');
  const btn = (op, text, label, disabled) => h('button', { type: 'button', class: 'rd-op', id: `${id}-${op}`, 'data-op': op, 'aria-label': T(`rules.ui.op.${label}`, { item: nm }), title: T(`rules.ui.op.${label}`, { item: nm }), disabled }, text);
  const compact = t.sec !== 'triggers';
  let lead = h('span', { class: 'n' }, compact ? (t.sec === 'actions' ? T('rules.ui.tag.then') : t.j === undefined && pos === 0 ? T('rules.ui.tag.if') : '') : String(pos + 1));
  if (t.sec === 'conditions' && pos > 0 && combine) {
    const sel = control(combine, `${id}-combine`);
    sel.setAttribute('aria-label', T('rules.ui.combineAria', { item: nm }));
    lead = h('span', { class: 'n' }, sel);
  }
  const shownFields = fields.filter((x) => x.key !== 'combine' && x.input !== 'fixed' && x.input !== 'children' && !(x.input === 'profile' && NEEDS.profile && !item.profileId));
  const body = compact ? [] : [h('div', { class: 'rd-type', id: `${id}-l` }, typeName(t.sec, type))];
  if (c.editable) {
    body.push(h('div', { class: 'rd-fields' }, shownFields.filter((x) => !x.adv).map((x) => fieldEl(x, id, item, t.sec))));
    const adv = shownFields.filter((x) => x.adv);
    if (adv.length) body.push(h('details', { class: 'rd-adv' }, h('summary', {}, T('rules.ui.more')), h('div', { class: 'rd-fields' }, adv.map((x) => fieldEl(x, id, item, t.sec)))));
    if (t.sec === 'triggers') {
      if (item.type === 'webhook' && /^[a-z0-9][a-z0-9_-]*$/.test(item.name || '')) body.push(h('p', { class: 'rd-text' }, `${T('rules.ui.hookCall')} `, h('code', {}, webhookUrl(location, document.body.dataset.port, document.body.dataset.https === 'true', item.name))));
      if (item.type === 'manual') body.push(h('p', { class: 'rd-text' }, T('rules.ui.manualNote')));
      if (item.type === 'keypress') {
        const e = EM.get(item.entityId);
        body.push(h('p', { class: 'rd-text' }, `${T('rules.ui.keyNote')} `, e && e.state && e.state.attrs && e.state.attrs.longPress === false ? T('rules.ui.keyShortOnly') : ''));
        if (L.taster.length) {
          // pick a learned panel key: fills button, events and label together (short = KEY_PRESS_SHORT, long = one long event)
          const m = matchTrigger(L.taster, item);
          const words = { short: T('keys.kind.short'), long: T('keys.kind.long') };
          const picks = tasterOptions(L.taster, words);
          body.push(h('p', { class: 'rd-text' }, h('select', { id: `${id}-taster`, 'data-taster': true, 'aria-label': T('keys.pick.aria') },
            h('option', { value: '' }, T('keys.pick.single')),
            L.taster.map((d) => h('optgroup', { label: d.name }, picks.filter((o) => o.deviceId === d.id).map((o) => h('option', { value: o.value, selected: o.value === m.value }, m.both && o.value === m.value ? `${o.base} · ${T('keys.kind.both')}` : o.label))))),
          m.other && h('span', { class: 'hint' }, ` ${T('keys.pick.other')}`)));
        }
        body.push(h('button', { type: 'button', class: 'rd-link', id: `${id}-learn`, 'data-op': 'learnkey' }, T('keys.learn.button')), h('p', { id: `${id}-learnmsg`, class: 'rd-text', role: 'status', 'aria-live': 'polite' }));
      }
    }
    if (item.kind === 'group') {
      const kids = item.conditions;
      body.push(h('div', { class: 'rd-group' }, h('p', { class: 'rd-text' }, T('rules.ui.groupNote')),
        kids.map((raw, k) => rowEl({ ...t, j: k }, card('conditions', raw, true), k, kids.length)),
        !kids.length && h('p', { class: 'rd-text' }, T('rules.ui.groupEmpty')), addSelect('conditions', t.b, t.i)));
    }
  } else body.push(h('p', { class: 'rd-text' }, T(c.reason, c.params)), !compact && t.j === undefined && h('p', { class: 'rd-text', 'data-text': `${t.sec}|${t.b}|${t.i}` }), h('details', { class: 'rd-adv' }, h('summary', {}, T('rules.json.show')), h('pre', {}, JSON.stringify(item, null, 1))));
  body.push(h('p', { id: `${id}-err`, class: 'err' }));
  const ops = h('div', { class: 'rd-ops' }, btn('up', '↑', 'up', pos === 0), btn('down', '↓', 'down', pos === count - 1), btn('remove', '✕', 'remove'));
  const attrs = { class: `itemrow${compact ? ' rd-c' : ''}`, id, role: 'group', 'aria-labelledby': `${id}-l`, tabindex: '-1', 'data-sec': t.sec, 'data-b': t.b, 'data-i': t.i, 'data-j': t.j };
  if (!compact) return h('div', attrs, lead, h('div', { class: 'rd-body' }, body), ops);
  const open = S.readOnly || S.edit.has(path) || !c.editable;
  const ref = item && (item.entityId || (item.varId ? `var:${item.varId}` : ''));
  return h('div', attrs, lead,
    h('button', { type: 'button', class: 'rd-sum', id: `${id}-l`, 'data-op': 'rtoggle', 'aria-expanded': String(open), 'aria-controls': `${id}-body` },
      h('span', { class: 'rd-type' }, typeName(t.sec, type)), h('span', { class: 'rd-stext', 'data-text': `${t.sec}|${t.b}|${t.i}` }, nameOf(ref) || ''),
      t.sec === 'actions' && item && item.delayS > 0 && h('span', { class: 'rd-delay' }, T('rules.ui.afterS', { n: item.delayS }))),
    h('span', { class: 'rd-ichips' }), ops, h('div', { class: 'rd-body', id: `${id}-body`, hidden: !open }, body));
}

// flat: the one-branch view, no badge or branch buttons; the blocks use the same ids and data-* as a branch card
function colEl(br, b, cls, tag, title, sec, empty, flat) {
  const list = br[sec];
  return h('div', { class: `col ${cls}${flat ? ' rd-blk' : ''}` }, flat && h('div', { class: 'subhead' }, title),
    list.length ? list.map((c, i) => rowEl({ sec, b, i }, c, i, list.length)) : h('div', { class: 'empty' }, empty[0]),
    h('div', { class: 'rowfoot' }, addSelect(sec, b), flat && sec === 'actions' && h('button', { type: 'button', class: 'rd-link', 'data-op': 'bmulti' }, T('rules.ui.addCase'))));
}

function branchEl(br, b) {
  const total = S.form.branches.length;
  const isElse = !br.conditions.length && b === total - 1 && total > 1;
  const bid = `f-branches-${b}`;
  const op = (name, text, disabled) => h('button', { type: 'button', class: 'rd-op', id: `${bid}-${name}`, 'data-op': name, 'data-b': b, 'aria-label': T(`rules.ui.bop.${name}`, { n: b + 1 }), title: T(`rules.ui.bop.${name}`, { n: b + 1 }), disabled }, text);
  const open = S.readOnly || S.open.has(b);
  return h('div', { class: `branch${isElse ? ' otherwise' : ''}`, id: bid, tabindex: '-1', 'data-sec': 'branch', 'data-b': b },
    h('div', { class: 'branch-head' },
      h('button', { type: 'button', class: 'rd-btog', id: `${bid}-tog`, 'data-op': 'btoggle', 'data-b': b, 'aria-expanded': String(open), 'aria-controls': `${bid}-body` },
        h('span', { class: 'rd-caret', 'aria-hidden': 'true' }, '▸'), h('span', { class: 'no', 'data-badge': b }, br.label || (isElse ? T('rules.ui.else') : T('rules.ui.ifN', { n: b + 1 }))),
        h('span', { class: 'rd-bexpr', 'data-expr': b }), h('span', { class: 'rd-bcount' }, `${TN('rules.ui.nCond', br.conditions.length)} · ${TN('rules.ui.nAct', br.actions.length)}`), h('span', { class: 'rd-ichip bad', 'data-slot': b, hidden: true })),
      h('span', { class: 'rd-ops' }, op('bup', '↑', b === 0), op('bdown', '↓', b === total - 1), op('bdup', '⧉'), op('bremove', '✕'))),
    h('div', { class: 'branchbody', id: `${bid}-body`, hidden: !open },
      h('div', { class: 'rd-bname' }, h('label', { for: `${bid}-label` }, T('rules.ui.bname')), ' ', h('input', { id: `${bid}-label`, type: 'text', 'data-key': 'label', value: br.label || '', placeholder: T('rules.ui.optional') })),
      colEl(br, b, 'if', T('rules.ui.tag.if'), T('rules.f.conditions'), 'conditions', [isElse ? T('rules.ui.emptyElse') : T('rules.ui.noCond')]),
      colEl(br, b, 'then', T('rules.ui.tag.then'), T('rules.ui.actions'), 'actions', [T('rules.ui.noAction')]),
      h('p', { id: `${bid}-warn`, class: 'rd-warn' }), h('p', { id: `${bid}-err`, class: 'err' })));
}

function flatEl(br) {
  return h('div', { class: 'rd-flat', id: 'f-branches-0', tabindex: '-1', 'data-sec': 'branch', 'data-b': 0 },
    h('div', { class: 'branchbody' },
      colEl(br, 0, 'if', T('rules.ui.tag.if'), T('rules.ui.onlyIf'), 'conditions', [T('rules.ui.noCond'), T('rules.ui.hintCond')], true),
      colEl(br, 0, 'then', T('rules.ui.tag.then'), T('rules.ui.then'), 'actions', [T('rules.ui.noAction'), T('rules.ui.hintThen')], true)),
    h('p', { id: 'f-branches-0-warn', class: 'rd-warn' }), h('p', { id: 'f-branches-0-err', class: 'err' }));
}

function render() {
  const active = document.activeElement && document.activeElement.id;
  const f = S.form;
  const metaFields = fieldsOf('meta', f.meta).filter((x) => x.key !== 'name' && x.key !== 'category'); // name and category live in the header (#f-name, #f-category)
  const metaRow = (x) => fieldEl(x, 'f', f.meta, 'meta');
  const meta = h('div', { class: 'rd-metarow', 'data-sec': 'meta', role: 'group', 'aria-label': T('rules.ui.ruleGroup') }, metaFields.slice(0, 1).map(metaRow), h('details', { class: 'rd-more' }, h('summary', {}, T('rules.ui.moreOptions')), h('div', { class: 'rd-fields' }, metaFields.slice(1).map(metaRow))));
  const nameEl = $('#f-name');
  if (document.activeElement !== nameEl) nameEl.value = typeof f.meta.name === 'string' ? f.meta.name : '';
  const catEl = $('#f-category');
  if (document.activeElement !== catEl) catEl.value = typeof f.meta.category === 'string' ? f.meta.category : '';
  const nOf = (i) => nameOf(f.triggers[i].item && f.triggers[i].item.entityId);
  const chipText = (c, i) => (S.desc && S.desc.triggers[i]) || `${typeName('triggers', c.item && c.item.type)}${nOf(i) ? ` ${nOf(i)}` : ''}`;
  const trig = f.triggers.map((c, i) => rowEl({ sec: 'triggers', b: 0, i }, c, i, f.triggers.length));
  trig.forEach((el, i) => { el.hidden = !(S.readOnly || S.trig === i); });
  const triggers = h('div', { class: 'col when' },
    h('div', { class: 'rd-trow', id: 'f-triggers', tabindex: '-1' }, h('span', { class: 'rd-lead' }, T('rules.ui.when')),
      f.triggers.map((c, i) => h('button', { type: 'button', class: 'rd-tchip', id: `f-triggers-${i}-chip`, 'data-op': 'topen', 'data-i': i, 'aria-expanded': String(S.readOnly || S.trig === i), 'aria-controls': `f-triggers-${i}` }, chipText(c, i))),
      !f.triggers.length && h('span', { class: 'rd-text' }, T('rules.ui.needTrigger')), addSelect('triggers', 0)),
    h('div', { class: 'rd-tedit' }, trig));
  const last = f.branches[f.branches.length - 1];
  const flat = layoutMode(f) === 'flat' && !S.multi;
  const branches = flat ? [flatEl(f.branches[0])] : f.branches.map((br, b) => branchEl(br, b));
  const root = h('fieldset', { id: 'form-root', disabled: S.readOnly }, h('legend', { class: 'sr-only' }, T('rules.ui.formLegend')), triggers,
    branches,
    !flat && h('p', { class: 'rd-badd' }, h('button', { type: 'button', 'data-op': 'badd' }, T('rules.ui.addBranch')), ' ', h('button', { type: 'button', 'data-op': 'belse', disabled: !last.conditions.length }, T('rules.ui.addElse'))), meta);
  $('#form').replaceChildren(root);
  const el = active && document.getElementById(active);
  if (el && $('#form').contains(el)) el.focus();
  paintLive();
  if (S.desc) showDescribe(S.desc);
  paintIssues();
}

// live readings and manual-hold chips; also called from the event stream
function paintLive() {
  for (const el of document.querySelectorAll('[data-now]')) {
    const id = el.dataset.now;
    const v = id.startsWith('var:') ? varOf(id.slice(4)) : null;
    const e = EM.get(id);
    const bk = e && e.state && e.state.available !== false ? boolNowKey(boolWords(e), e.state.value) : null;
    el.textContent = bk ? T('rules.ui.now', { value: T(bk) }) : v ? T('rules.ui.now', { value: v.value }) : e && e.text ? T('rules.ui.now', { value: e.text }) : '';
  }
  const respect = S.form && S.form.meta && S.form.meta.respectOverride !== false;
  for (const el of document.querySelectorAll('[data-hold]')) {
    const e = EM.get(el.dataset.hold);
    const l = respect && e && e.lease;
    el.hidden = !l;
    el.textContent = l ? (l.until ? T('rules.ui.holdChipUntil', { until: new Date(l.until).toLocaleTimeString([], { timeStyle: 'short' }) }) : T('rules.ui.holdChip')) : '';
  }
}

// ---- validation display ------------------------------------------------------------------------------------------
function resolve(id) {
  for (let s = id; s.length > 2; s = s.slice(0, s.lastIndexOf('-'))) { const el = document.getElementById(s); if (el && $('#rd-card').contains(el)) return el; }
  return null;
}

const BRANCH_RE = /^branches\[(\d+)\]/;
const ROW_RE = /^(triggers|branches)\[/;
// paints S.errors (validate / save) and S.desc.warnings: field text, row chips, branch counts, the issues bar and the header chips
// first: the result of a validation after a load (the first one picks the branches to open)
function paintIssues(first) {
  const card = $('#rd-card');
  const errs = Array.isArray(S.errors) ? S.errors : [];
  const warns = (S.desc && S.desc.warnings) || [];
  const form = S.tab === 'form';
  if (first && S.fresh) {
    S.fresh = false;
    const bs = [...new Set(errs.map((e) => BRANCH_RE.exec(String(e.path))).filter(Boolean).map((m) => Number(m[1])))];
    if (form && bs.length) { S.open = new Set(bs); render(); return; } // render() paints again
  }
  for (const el of card.querySelectorAll('[aria-invalid]')) { el.removeAttribute('aria-invalid'); el.removeAttribute('aria-describedby'); }
  for (const el of card.querySelectorAll('.err, .rd-warn')) el.textContent = '';
  for (const el of card.querySelectorAll('.rd-bad')) el.classList.remove('rd-bad');
  for (const el of card.querySelectorAll('.rd-tchip.bad')) { el.classList.remove('bad'); el.removeAttribute('title'); }
  for (const el of card.querySelectorAll('.rd-ichip:not([data-slot])')) el.remove();
  for (const el of card.querySelectorAll('.rd-ichip[data-slot]')) { el.hidden = true; el.textContent = ''; }
  const chipIn = (row, cls, text, title) => {
    const box = row.querySelector(':scope > .rd-ichips');
    if (box && !box.querySelector('.rd-ichip')) box.append(h('span', { class: `rd-ichip ${cls}`, title }, text));
  };
  const rowOf = (path) => { const rp = rowOfPath(path); return ROW_RE.test(rp) ? document.getElementById(fieldId(rp)) : null; };
  const mapped = new Map(); // error -> id of its control
  if (form) {
    const perBranch = new Map();
    for (const [id, msgs] of errorsByPath(errs)) {
      const el = resolve(id);
      if (!el) continue;
      el.setAttribute('aria-invalid', 'true');
      const err = document.getElementById(`${el.id}-err`);
      if (err) { el.setAttribute('aria-describedby', err.id); err.textContent = [err.textContent, ...msgs.map(errorText)].filter(Boolean).join('; '); }
    }
    for (const e of errs) {
      const path = String(e.path || '');
      const el = resolve(errorsByPath([e]).keys().next().value);
      if (el) mapped.set(e, el.id);
      const bm = BRANCH_RE.exec(path);
      if (bm) perBranch.set(Number(bm[1]), (perBranch.get(Number(bm[1])) || 0) + 1);
      const row = rowOf(path);
      if (!row) continue;
      row.classList.add('rd-bad');
      const tc = document.getElementById(`${row.id}-chip`);
      if (tc) { tc.classList.add('bad'); tc.title = errorText(e.message); }
      chipIn(row, 'bad', errorShort(e.message), errorText(e.message));
    }
    for (const [b, n] of perBranch) { const s = card.querySelector(`.rd-ichip[data-slot="${b}"]`); if (s) { s.hidden = false; s.textContent = TN('rules.ui.nProblems', n); } }
    for (const w of warns) {
      const path = String(w.path || '');
      const bm = BRANCH_RE.exec(path);
      const wel = bm && document.getElementById(`f-branches-${bm[1]}-warn`);
      if (wel) wel.textContent = [wel.textContent, warnText(w)].filter(Boolean).join('; ');
      const row = rowOf(path);
      if (row) chipIn(row, 'warn', T('rules.ui.chipNote'), warnText(w));
    }
  }
  // header chips
  const pc = $('#rd-pchip');
  const wc = $('#rd-wchip');
  pc.hidden = !errs.length;
  pc.textContent = errs.length ? TN('rules.ui.nProblems', errs.length) : '';
  pc.title = errs.map((e) => errorText(e.message)).join('\n');
  wc.hidden = !warns.length;
  wc.textContent = warns.length ? TN('rules.ui.nHints', warns.length) : '';
  wc.title = warns.map(warnText).join('\n');
  // the bar; ponytail: rebuilt only when errors, warnings or the tab change
  const sig = JSON.stringify([S.tab, errs, warns]);
  if (sig === S.sig) return;
  S.sig = sig;
  const out = $('#errors');
  const was = $('#rd-idet');
  out.replaceChildren();
  if (!errs.length && !warns.length) return;
  const loose = errs.filter((e) => !mapped.has(e));
  const line = (e) => `${e.path ? `${e.path}: ` : ''}${errorText(e.message)}`;
  const det = h('details', { id: 'rd-idet' }, h('summary', {}, T('rules.ui.showDetails')), h('ul', {},
    errs.filter((e) => mapped.has(e)).map((e) => h('li', {}, h('a', { href: `#${mapped.get(e)}`, 'data-target': mapped.get(e) }, line(e)))),
    loose.length > 0 && h('li', { class: 'rd-ihead' }, T('rules.ui.unmapped')),
    loose.map((e) => h('li', {}, errorText(e.message), ' ', h('code', {}, String(e.path || '')))),
    warns.map((w) => h('li', { class: 'rd-iwarn' }, warnText(w)))));
  if ((was && was.open) || (errs.length > 0 && loose.length === errs.length)) det.open = true;
  out.append(h('p', { class: 'rd-isum' }, [errs.length && TN('rules.ui.nProblems', errs.length), warns.length && TN('rules.ui.nHints', warns.length)].filter(Boolean).join(' · ')), det);
}

// open what hides the control (a branch, a row, a trigger editor, a "more options" fold), then focus it
function reveal(id) {
  let el = document.getElementById(id);
  if (!el) return;
  const row = el.closest('[data-sec]');
  if (row && S.tab === 'form' && el.closest('[hidden]')) {
    const d = row.dataset;
    if (d.sec === 'triggers') S.trig = Number(d.i);
    else if (d.sec !== 'meta') {
      const b = Number(d.b || 0);
      S.open.add(b);
      if (d.sec !== 'branch') {
        S.edit.add(pathOfT(target(el)));
        if (d.j !== undefined && d.j !== '') S.edit.add(pathOfT({ sec: d.sec, b, i: Number(d.i) }));
      }
    }
    render();
    el = document.getElementById(id) || el;
  }
  for (let p = el.parentElement; p; p = p.parentElement) if (p.tagName === 'DETAILS') p.open = true;
  el.focus();
  if (el.scrollIntoView) el.scrollIntoView({ block: 'center' });
}

// the header problem chip: next marked row or field, round and round
function jumpNext() {
  if (S.tab !== 'form') return;
  const list = [...$('#rd-card').querySelectorAll('.rd-bad, [aria-invalid]')].filter((el) => { const r = el.closest('.rd-bad'); return !(el.hasAttribute('aria-invalid') && r && r !== el); });
  if (!list.length) return;
  S.jump = (S.jump + 1) % list.length;
  reveal(list[S.jump].id);
}
$('#rd-pchip').addEventListener('click', jumpNext);
$('#rd-wchip').addEventListener('click', () => { const d = $('#rd-idet'); if (d) d.open = true; $('#errors').focus(); });
$('#errors').addEventListener('click', (ev) => {
  const a = ev.target.closest('a[data-target]');
  if (!a) return;
  ev.preventDefault();
  reveal(a.dataset.target);
});

// ---- rule source and validation ----------------------------------------------------------------------------------------
function getRule(quiet) {
  if (S.tab === 'form') return fromForm(S.form);
  try { return JSON.parse($('#json').value); } catch (err) { if (!quiet) showText(T('rules.json.badJson', { msg: err.message })); return null; }
}
const showText = (t) => { S.sig = ''; $('#errors').replaceChildren(h('p', {}, t)); };

let timer = null;
let seq = 0;
function touch() {
  chip();
  clearTimeout(timer);
  timer = setTimeout(async () => {
    const rule = getRule(true);
    if (rule === null) return;
    const n = ++seq;
    const [r, d] = await Promise.all([api('POST', '/api/v1/rules/validate', rule), api('POST', '/api/v1/rules/describe', rule)]);
    if (d && d.ok && n === seq) showDescribe(d.data);
    if (r && r.ok && n === seq) { S.errors = r.data.errors || []; paintIssues(true); }
    refreshSim(rule);
  }, 400);
}

// ---- unsaved changes, state chip, readable summary ------------------------------------------------------------------
const snap = (rule) => JSON.stringify(fromForm(toForm(rule)));
function isDirty() {
  if (S.readOnly || !S.form) return false; // no form yet: the module is still starting
  const r = getRule(true);
  return r === null ? true : !isObj(r) || snap(r) !== S.base;
}
function chip() {
  const dirty = isDirty();
  const el = $('#rd-state');
  el.textContent = T(S.readOnly ? 'rules.ui.state.ro' : dirty ? 'rules.ui.state.dirty' : S.editId ? 'rules.ui.state.saved' : 'rules.ui.state.new');
  el.className = `rd-state${dirty ? ' dirty' : S.editId && !S.readOnly ? ' saved' : ''}`;
  const name = isObj(S.form.meta) && S.form.meta.name;
  $('#rd-title').textContent = S.tab === 'form' && name ? name : S.name || (S.editId ? T('rules.ui.titleRule') : T('rules.ui.newRule'));
  $('#sim-rule').textContent = $('#rd-title').textContent;
}
const discardOk = () => !isDirty() || confirm(T('rules.ui.discard'));
window.addEventListener('beforeunload', (ev) => { if (isDirty()) { ev.preventDefault(); ev.returnValue = ''; } });

// validator warnings carry a code: the catalogue text first, the English API message as the fallback
function warnText(w) {
  if (w.code === 'import' && w.note) {
    const nk = `migrate.note.${w.note.code}`;
    const nv = T(nk, w.note.params);
    if (nv !== nk) return T('rules.warn.import', { msg: nv });
  }
  const k = `rules.warn.${w.code}`;
  const v = w.code ? T(k, w.params) : k;
  return v === k ? `${w.path ? `${w.path}: ` : ''}${w.message}` : v;
}
function showDescribe(d) {
  S.desc = d;
  const sum = $('#rd-summary');
  const lines = [];
  if (d.triggers.length) lines.push(T('rules.ui.sumWhen', { list: d.triggers.join('; ') }));
  d.branches.forEach((b) => lines.push(`${b.label}: ${b.when}${b.actions.length ? ` → ${b.actions.join('; ')}` : ` → ${T('rules.ui.noActionYet')}`}`));
  sum.replaceChildren(...lines.map((t) => h('span', {}, t)));
  for (const el of document.querySelectorAll('.rd-tchip')) { const x = d.triggers[Number(el.dataset.i)]; if (x) el.textContent = x; }
  for (const el of document.querySelectorAll('[data-badge]')) { const b = d.branches[Number(el.dataset.badge)]; if (b) el.textContent = b.label; }
  for (const el of document.querySelectorAll('[data-expr]')) { const b = d.branches[Number(el.dataset.expr)]; el.textContent = b ? b.when : ''; }
  for (const el of document.querySelectorAll('[data-text]')) {
    const [sec, b, i] = el.dataset.text.split('|');
    const txt = (sec === 'triggers' ? d.triggers[i] : d.branches[b] && d.branches[b][sec][i]) || '';
    if (txt || !el.closest('.rd-sum')) el.textContent = txt; // a summary keeps its type/device fallback
  }
}

// ---- undo / redo ---------------------------------------------------------------------------------------------------------
// rec() snapshots the form before a change (form tab only; the JSON tab has the textarea's own undo)
const rec = (typing) => { if (S.tab === 'form' && !S.readOnly) { hist.record(JSON.stringify(S.form), { typing }); undoState(); } };
function undoState() {
  const on = S.tab === 'form' && !S.readOnly;
  $('#undo').disabled = !on || !hist.canUndo;
  $('#redo').disabled = !on || !hist.canRedo;
}
function stepHistory(redo) {
  if (S.tab !== 'form' || S.readOnly) return;
  const snap = redo ? hist.redo(JSON.stringify(S.form)) : hist.undo(JSON.stringify(S.form));
  if (snap === null) return;
  S.form = JSON.parse(snap);
  render();
  undoState();
  touch();
}
$('.rd-head').addEventListener('input', onField); // the rule name input
$('#undo').addEventListener('click', () => stepHistory(false));
$('#redo').addEventListener('click', () => stepHistory(true));

// ---- editing events ---------------------------------------------------------------------------------------------
const formEl = $('#form');
function target(el) {
  const card = el.closest('[data-sec]');
  const n = (k) => (card.dataset[k] === undefined || card.dataset[k] === '' ? undefined : Number(card.dataset[k]));
  return { card, sec: card.dataset.sec, b: n('b') ?? 0, i: n('i'), j: n('j') };
}

function onField(ev) {
  const el = ev.target.closest('[data-key]');
  if (!el || S.readOnly) return;
  const { sec, b, i, j } = target(el);
  const key = el.dataset.key;
  const boundary = el.dataset.input === 'boundary';
  let raw = el.value;
  if (boundary) raw = boundaryRaw(el);
  else if (el.getAttribute('role') === 'group') raw = [...el.querySelectorAll('input:checked')].map((x) => x.value).sort((a, c) => a - c).join(',');
  else if (el.type === 'checkbox') raw = String(el.checked);
  // selects and checkboxes are applied once, on change; text on every input; a time window re-renders only when its reference changes
  const structural = boundary ? ev.target.tagName === 'SELECT' : el.tagName === 'SELECT' || el.type === 'checkbox' || el.getAttribute('role') === 'group';
  if (structural !== (ev.type === 'change')) return;
  rec(!structural);
  if (sec === 'meta') {
    const field = fieldsOf('meta', S.form.meta).find((x) => x.key === key);
    if (field) S.form.meta = applyField(S.form.meta, field, raw);
  } else if (sec === 'branch') { if (raw.trim()) S.form.branches[b].label = raw.trim(); else delete S.form.branches[b].label; } else {
    const t = { sec, b, i, j };
    let item = cardOf(t).item;
    const field = fieldsOf(sec, item, CTX).find((x) => x.key === key);
    if (!field) return;
    item = applyField(item, field, raw);
    if (sec === 'conditions' && key === 'varId') item = withVarType(item, raw); // the simulator needs the variable's type
    setItem(t, item);
  }
  if (structural) render();
  touch();
}
formEl.addEventListener('input', onField);
formEl.addEventListener('change', onField);
formEl.addEventListener('change', (ev) => { if (ev.target.matches('select[data-add]')) addItem(ev.target); });
formEl.addEventListener('change', (ev) => {
  const sel = ev.target.closest('select[data-taster]');
  if (!sel || S.readOnly || !sel.value) return;
  const o = tasterOptions(L.taster, { short: T('keys.kind.short'), long: T('keys.kind.long') }).find((x) => x.value === sel.value);
  if (!o) return;
  const t = target(sel);
  rec();
  setItem(t, { ...cardOf(t).item, entityId: o.entityId, events: [...o.events], label: o.label });
  render();
  const again = document.getElementById(sel.id);
  if (again) again.focus();
  touch();
});

// ---- picker, add list ---------------------------------------------------------------------------------------------------
function usedIds() {
  const s = new Set();
  const walk = (o) => {
    if (Array.isArray(o)) o.forEach(walk);
    else if (isObj(o)) for (const [k, v] of Object.entries(o)) { if (k === 'entityId' && typeof v === 'string') s.add(v); else if (k === 'varId' && typeof v === 'string') s.add(`var:${v}`); else walk(v); }
  };
  walk(fromForm(S.form));
  return s;
}
const extraFor = ({ groups, vars, caps }) => [
  ...(groups ? L.groups.map((g) => ({ id: g.id, label: g.name, room: g.source ? T(`groups.src.${g.source}`) : T('rules.ui.groups'), capability: g.kind })) : []),
  ...(vars ? L.variables.map((v) => ({ id: `var:${v.id}`, label: v.name, room: T('rules.ui.variables'), capability: 'variable', text: String(v.value) })) : []),
].filter((x) => !caps || !caps.length || caps.includes(x.capability));

// a picked id -> a ready item of the right type (device, group or variable); null when it does not fit here
function itemFromPick(sec, id) {
  const isVar = id.startsWith('var:');
  const picked = isVar ? id : EM.get(id) || L.groups.find((g) => g.id === id);
  const type = picked ? typeForEntity(sec, picked) : null;
  if (!type) { say(T('rules.ui.cannotUse', { name: nameOf(id) || id, what: T(`rules.ui.sec.${sec}`) })); return null; }
  let item = newItem(sec, type);
  if (!isVar) item = { ...item, entityId: id };
  else if (sec === 'triggers') item = { ...item, entityId: id };
  else item = { ...item, varId: id.slice(4) };
  if (isVar && sec === 'conditions') item = withVarType(item, id.slice(4));
  return sec === 'conditions' ? prefill(sec, item, liveOf(id)) : item;
}

async function addItem(sel) {
  const { sec } = sel.dataset;
  const b = Number(sel.dataset.b || 0);
  const grp = sel.dataset.grp === undefined ? undefined : Number(sel.dataset.grp);
  const v = sel.value;
  sel.value = '';
  if (!v || S.readOnly) return;
  let item;
  const caps = sec === 'actions' ? [...new Set(Object.values(ACTION_CAPS).flat()), 'variable'] : undefined; // actions: only things that can be set
  if (v.startsWith('sv|')) {
    const p = sunventPicks(L.entities).find((x) => x.id === v.slice(3));
    item = p && itemFromSunvent(sec, p);
    if (!item) return;
  } else if (v === 'warn|') {
    const id = await openPicker({ title: T('rules.ui.pickAdd', { what: T(`rules.ui.add.${sec}`) }), entities: warnPicks(L.entities), note: T('rules.ui.pickNote'), used: usedIds() }); // picker offers warnings only
    if (!id) { sel.focus(); return; }
    item = itemFromWarning(sec, id);
    if (!item) return;
  } else if (v === '__pick' || v.startsWith('var|')) {
    const id = v.startsWith('var|') ? `var:${v.slice(4)}` : await openPicker({
      title: T('rules.ui.pickAdd', { what: T(`rules.ui.add.${sec}`) }), entities: L.entities, caps,
      extra: extraFor({ groups: sec === 'actions', vars: true, caps }),
      note: T('rules.ui.pickNote'), used: usedIds(), link: sec === 'actions' && NEEDS.groups ? { href: NEEDS.groups.href, text: T(NEEDS.groups.key) } : undefined });
    if (!id) { sel.focus(); return; }
    item = itemFromPick(sec, id);
    if (!item) return;
  } else item = newItem(sec, v);
  rec();
  let focus;
  if (grp === undefined) {
    const list = listOf(sec, b);
    list.push(card(sec, item));
    if (sec === 'triggers') S.trig = list.length - 1; // the new trigger opens for editing
    focus = fieldId(pathOf(sec, b, list.length - 1));
    if (sec !== 'triggers') S.edit.add(pathOf(sec, b, list.length - 1));
  } else {
    S.edit.add(pathOf('conditions', b, grp));
    const c = listOf('conditions', b)[grp];
    c.item = { ...c.item, conditions: [...c.item.conditions, item] };
    S.edit.add(pathOfT({ sec: 'conditions', b, i: grp, j: c.item.conditions.length - 1 }));
    focus = fieldId(pathOfT({ sec: 'conditions', b, i: grp, j: c.item.conditions.length - 1 }));
  }
  render();
  const el = document.getElementById(focus);
  if (el) el.focus();
  touch();
}

async function pickField(btn) {
  const t = target(btn);
  const key = btn.dataset.key;
  const item = cardOf(t).item;
  const field = fieldsOf(t.sec, item, CTX).find((x) => x.key === key);
  if (!field) return;
  const keypress = t.sec === 'triggers' && item.type === 'keypress';
  const id = await openPicker({ title: field.label, entities: L.entities, extra: extraFor(field), caps: field.caps, hint: keypress ? ['button'] : undefined,
    note: keypress ? T('rules.ui.pickKeyNote') : field.groups ? T('rules.ui.pickGroupNote') : '', used: usedIds(), current: getPath(item, key) || '', link: field.groups && NEEDS.groups ? { href: NEEDS.groups.href, text: T(NEEDS.groups.key) } : undefined });
  if (id === null) { btn.focus(); return; }
  rec();
  let next = applyField(item, field, id);
  if (key === 'entityId' && t.sec === 'conditions') next = prefill('conditions', next, liveOf(id));
  setItem(t, next);
  render();
  const el = document.getElementById(btn.id);
  if (el) el.focus();
  touch();
}

// "Learn a button": the next key press on the admin event stream fills the trigger's button field (view/pick only until a press arrives).
let learning = null; // the one running learn { btn, cancel }
async function learnField(btn) {
  if (learning) { const same = learning.btn === btn; learning.cancel(); if (same) return; }
  const t = target(btn);
  const item = cardOf(t).item;
  const field = fieldsOf(t.sec, item, CTX).find((x) => x.key === 'entityId');
  if (!field) return;
  const id = btn.id.replace(/-learn$/, '');
  const msg = document.getElementById(`${id}-learnmsg`);
  const idle = btn.textContent;
  const l = learnKey(es, { onTick: (n) => { msg.textContent = T('keys.learn.wait', { n }); } });
  learning = { btn, cancel: l.cancel };
  btn.textContent = T('keys.learn.cancel');
  const res = await l.promise;
  learning = null;
  btn.textContent = idle;
  if (!res.ok) { msg.textContent = T(`keys.learn.${res.code}`, { device: res.device, n: res.channel, names: (res.names || []).join(', ') }); return; }
  rec();
  let next = applyField(item, field, res.entityId);
  if (!next.label) next = { ...next, label: res.name };
  setItem(t, next);
  render();
  const again = document.getElementById(`${id}-learnmsg`);
  if (again) again.textContent = T('keys.learn.done', { name: res.name, room: res.room });
  const b = document.getElementById(btn.id);
  if (b) b.focus();
  touch();
}

formEl.addEventListener('click', (ev) => {
  if (S.readOnly) return;
  const pick = ev.target.closest('button[data-pick]');
  if (pick) { pickField(pick); return; }
  const preset = ev.target.closest('button[data-preset]');
  if (preset) {
    const root = preset.closest('[data-key]');
    const t = target(root);
    const item = cardOf(t).item;
    rec();
    setItem(t, applyField(item, fieldsOf(t.sec, item, CTX).find((x) => x.key === 'days'), preset.dataset.preset));
    render();
    const el = document.getElementById(preset.id);
    if (el) el.focus();
    touch();
    return;
  }
  const bt = ev.target.closest('button[data-op]');
  if (!bt) return;
  const op = bt.dataset.op;
  if (op === 'learnkey') { learnField(bt); return; }
  const f = S.form;
  let focus = null;
  if (op === 'topen') { const i = Number(bt.dataset.i); S.trig = S.trig === i ? null : i; render(); const c = document.getElementById(`f-triggers-${i}-chip`); if (c) c.focus(); return; } // view only
  if (op === 'btoggle' || op === 'rtoggle') { // in place: no re-render, focus stays
    const open = bt.getAttribute('aria-expanded') !== 'true';
    const key = op === 'btoggle' ? Number(bt.dataset.b) : pathOfT(target(bt));
    (op === 'btoggle' ? S.open : S.edit)[open ? 'add' : 'delete'](key);
    bt.setAttribute('aria-expanded', String(open));
    document.getElementById(bt.getAttribute('aria-controls')).hidden = !open;
    return;
  }
  if (op === 'bmulti') { S.multi = true; render(); const el0 = document.getElementById('f-branches-0'); if (el0) el0.focus(); return; } // view only: the data does not change
  rec();
  if (op === 'badd' || op === 'belse') {
    const last = f.branches[f.branches.length - 1];
    if (op === 'badd' && f.branches.length > 1 && !last.conditions.length) { f.branches.splice(f.branches.length - 1, 0, { conditions: [], actions: [] }); focus = `f-branches-${f.branches.length - 2}`; } else { f.branches.push({ conditions: [], actions: [] }); focus = `f-branches-${f.branches.length - 1}`; }
  } else if (op === 'bremove' || op === 'bup' || op === 'bdown' || op === 'bdup') {
    const b = Number(bt.dataset.b);
    if (op === 'bremove') { f.branches.splice(b, 1); if (!f.branches.length) f.branches.push({ conditions: [], actions: [] }); if (f.branches.length === 1) S.multi = false; focus = `f-branches-${Math.min(b, f.branches.length - 1)}`; } else if (op === 'bdup') {
      const copy = JSON.parse(JSON.stringify(f.branches[b]));
      delete copy.label;
      f.branches.splice(b + 1, 0, copy);
      focus = `f-branches-${b + 1}`;
    } else {
      const d = op === 'bup' ? -1 : 1;
      f.branches = move(f.branches, b, d);
      focus = `f-branches-${b + d}-${op}`;
    }
  } else {
    const t = target(bt);
    const idx = t.j === undefined ? t.i : t.j;
    if (op === 'remove') {
      mutate(t, (l) => l.filter((_, k) => k !== idx));
      if (t.sec === 'triggers') S.trig = null;
      const len = lenOf(t);
      focus = len ? fieldId(pathOfT(withIdx(t, Math.min(idx, len - 1)))) : t.j === undefined ? `${t.sec === 'triggers' ? 'f-triggers' : `f-branches-${t.b}-${t.sec}`}-type` : `${fieldId(pathOf('conditions', t.b, t.i))}-add`;
    } else {
      const d = op === 'up' ? -1 : 1;
      mutate(t, (l) => move(l, idx, d));
      if (t.sec === 'triggers') S.trig = idx + d;
      focus = `${fieldId(pathOfT(withIdx(t, idx + d)))}-${op}`;
    }
  }
  render();
  let el = document.getElementById(focus);
  if (!el || el.disabled) el = document.getElementById(focus.replace(/-(up|down|bup|bdown)$/, ''));
  if (el) el.focus();
  touch();
});

// ---- tabs ----------------------------------------------------------------------------------------------------------
const TABS = ['form', 'json'];
function selectTab(name) {
  if (name === S.tab) return true;
  if (name === 'json') $('#json').value = JSON.stringify(fromForm(S.form), null, 2);
  else {
    let r;
    try { r = JSON.parse($('#json').value); if (!isObj(r)) throw new Error(T('rules.ui.mustBeObject')); } catch (err) { showText(T('rules.json.badJson', { msg: err.message })); return false; }
    S.form = toForm(r);
  }
  S.tab = name;
  for (const t of TABS) {
    $(`#tab-${t}`).setAttribute('aria-selected', String(t === name));
    $(`#tab-${t}`).tabIndex = t === name ? 0 : -1;
    $(`#panel-${t}`).hidden = t !== name;
  }
  $('#f-name').readOnly = S.readOnly || name === 'json';
  $('#f-category').readOnly = S.readOnly || name === 'json';
  if (name === 'form') { S.errors = []; render(); } else paintIssues();
  undoState();
  touch();
  return true;
}
for (const t of TABS) $(`#tab-${t}`).addEventListener('click', () => selectTab(t));
$('#tablist').addEventListener('keydown', (ev) => {
  const i = TABS.indexOf(S.tab);
  const next = { ArrowRight: (i + 1) % TABS.length, ArrowLeft: (i + TABS.length - 1) % TABS.length, Home: 0, End: TABS.length - 1 }[ev.key];
  if (next === undefined) return;
  ev.preventDefault();
  if (selectTab(TABS[next])) $(`#tab-${TABS[next]}`).focus();
});
$('#json').addEventListener('input', touch);

// ---- load / save -------------------------------------------------------------------------------------------------
const BLANK = { name: '', enabled: false, triggers: [], branches: [{ conditions: [], actions: [] }] };
// dirty: the rule is not saved yet (a copy or an import), so it starts as "Unsaved changes"
function load(rule, label, readOnly, { dirty = false, extra = null, draft = null } = {}) {
  S.loaded = true;
  S.draft = draft;
  S.editId = rule.id || null;
  S.readOnly = readOnly;
  S.form = toForm(rule);
  S.baseRule = rule;
  S.base = dirty ? '' : snap(rule);
  S.name = rule.name || '';
  S.desc = null;
  S.multi = false;
  S.open = new Set([0]); S.edit = new Set(); S.trig = null; S.errors = []; S.fresh = true; S.jump = -1;
  sim.values = {};
  sim.keys = '';
  hist.clear();
  undoState();
  $('#json').value = JSON.stringify(rule, null, 2);
  $('#json').readOnly = readOnly;
  $('#f-name').value = typeof rule.name === 'string' ? rule.name : '';
  $('#f-name').readOnly = readOnly || S.tab === 'json';
  $('#f-category').value = typeof rule.category === 'string' ? rule.category : '';
  $('#f-category').readOnly = readOnly || S.tab === 'json';
  for (const id of ['save', 'delete']) $(`#${id}`).disabled = readOnly || (id === 'delete' && !S.editId);
  $('#run').disabled = !S.editId;
  $('#dup').disabled = !S.editId && !dirty;
  $('#editing').replaceChildren(label, extra || '');
  paintIssues();
  if (S.tab === 'form') { render(); const n = $('#f-name'); if (n) n.focus(); } else $('#json').focus();
  chip();
  logFilter();
  touch();
  ai.onLoad();
}
for (const id of ['new', 'rd-empty-new', 'empty-new']) if ($(`#${id}`)) $(`#${id}`).addEventListener('click', () => { if (S.loaded && !discardOk()) return; load(BLANK, '', false); show('editor', { push: true, focus: true }); });

$('#save').addEventListener('click', async () => {
  const rule = getRule();
  if (!rule) return;
  const r = await api(S.editId ? 'PUT' : 'POST', `/api/v1/rules${S.editId ? `/${encodeURIComponent(S.editId)}` : ''}`, rule);
  if (!r) return;
  if (r.ok) { sessionStorage.setItem('rd-tests-after-save', r.data.id); S.base = snap(rule); S.readOnly = true; location.hash = `#rule=${encodeURIComponent(r.data.id)}`; location.reload(); return; } // readOnly only silences the unload guard
  const errors = r.data.errors || [{ path: '', message: r.data.error || FAILED() }];
  S.errors = errors;
  paintIssues();
  $('#errors').focus();
});

// overflow menu: closes after an item, on Escape (focus back to the summary) and on a click outside
const menu = $('#rd-menu');
menu.addEventListener('click', (ev) => { if (ev.target.closest('.rd-menu-list button')) menu.open = false; });
menu.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && menu.open) { menu.open = false; $('summary', menu).focus(); } });
document.addEventListener('click', (ev) => { if (menu.open && !menu.contains(ev.target)) menu.open = false; });

// ---- toolbar: import, run, simulate, duplicate, export, delete ---------------------------------------------------------
$('#import').addEventListener('click', () => $('#import-file').click());
$('#import-file').addEventListener('change', async (ev) => {
  const file = ev.target.files[0];
  ev.target.value = '';
  if (!file || !discardOk()) return;
  const r = importRule(await file.text());
  if (r.error) { say(r.error); return; }
  load(r.rule, `${T('rules.ui.importedFrom', { file: file.name })}${r.note ? ` ${r.note}` : ''}`, false, { dirty: true });
  show('editor', { push: true, focus: true });
});

// ---- import from the old Advanced Rules plugin lives on /migrate now ----
// ponytail: the hidden file input stays in the markup only because test/rules-page-test.js pins it
$('#import-legacy').addEventListener('click', () => { location.href = '/migrate'; });

$('#run').addEventListener('click', async () => {
  if (!S.editId) return;
  const r = await api('POST', `/api/v1/rules/${encodeURIComponent(S.editId)}/run`);
  if (r) say(r.data.message || r.data.error || FAILED());
});
$('#simulate').addEventListener('click', () => { show('sim', { push: true, focus: true }); $('#simgo').click(); });
$('#dup').addEventListener('click', () => {
  const rule = getRule();
  if (rule && isObj(rule) && discardOk()) { load(copyRule(rule, T('rules.copySuffix')), T('rules.ui.dupNote'), false, { dirty: true }); show('editor', { push: false }); }
});
$('#export').addEventListener('click', () => {
  const rule = getRule();
  if (!rule) return;
  const { name, text } = exportRule(rule);
  const a = h('a', { href: URL.createObjectURL(new Blob([text], { type: 'application/json' })), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
$('#delete').addEventListener('click', async () => {
  if (!S.editId || !confirm(T('rules.ui.deleteConfirm', { name: S.name || S.editId }))) return;
  const r = await api('DELETE', `/api/v1/rules/${encodeURIComponent(S.editId)}`);
  if (!r) return;
  if (r.ok) { S.readOnly = true; history.replaceState(null, '', location.pathname); location.reload(); } else say(r.data.error || FAILED());
});
document.addEventListener('keydown', (ev) => {
  if (!(ev.ctrlKey || ev.metaKey)) return;
  const k = ev.key.toLowerCase();
  if (k === 's') { ev.preventDefault(); if (S.loaded && !S.readOnly) $('#save').click(); return; }
  // text fields keep their own undo; the shortcut works from buttons, selects, checkboxes and the page
  const a = document.activeElement;
  if (k === 'z' && !(a && (a.isContentEditable || a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && !['checkbox', 'radio', 'button'].includes(a.type))))) { ev.preventDefault(); stepHistory(ev.shiftKey); }
});

// ---- inline new variable ------------------------------------------------------------------------------------------------
$('#rv-add').addEventListener('click', async () => {
  const name = $('#rv-name').value.trim();
  if (!name) { say(T('rules.ui.varNeedName')); $('#rv-name').focus(); return; }
  const body = { name, type: $('#rv-type').value };
  if ($('#rv-value').value.trim() !== '') body.value = $('#rv-value').value.trim();
  const r = await api('POST', '/api/v1/variables', body);
  if (!r) return;
  if (!r.ok) { say(r.data.error || FAILED()); return; }
  L.variables.push(r.data);
  $('#rd-varstrip').append(h('span', { class: 'varchip', title: T('rules.ui.varChipTip', { name: r.data.name, value: String(r.data.value) }) }, `${r.data.name} `, h('b', {}, String(r.data.value))));
  $('#rd-varcount').textContent = String(L.variables.length);
  $('#rv-name').value = '';
  $('#rv-value').value = '';
  say(T('rules.ui.varAdded', { name: r.data.name }));
  if (S.tab === 'form') render(); // the pickers now offer it
});

// ---- simulator -------------------------------------------------------------------------------------------------------
const sim = { values: {}, keys: '', fields: [] };
function buildSim() {
  $('#sim').replaceChildren(
    h('div', { id: 'sim-fields' }),
    h('p', {}, h('label', { for: 'simdate' }, T('rules.f.date')), ' ', h('input', { type: 'date', id: 'simdate' }), ' ', h('label', { for: 'simtime' }, T('rules.ui.sim.time')), ' ', h('input', { type: 'time', id: 'simtime' })),
    h('p', {}, h('label', { for: 'simkey' }, T('rules.type.triggers.keypress')), ' ', h('select', { id: 'simkey' }), ' ', h('label', { for: 'simhook' }, T('rules.ui.sim.hook')), ' ', h('select', { id: 'simhook' })),
    h('p', {}, h('button', { type: 'button', id: 'simgo' }, T('rules.ui.simulate')), ' ', h('button', { type: 'button', id: 'simlive' }, T('rules.ui.sim.live')), ' ', h('button', { type: 'button', id: 'simreset' }, T('rules.ui.sim.reset')), ' ',
      h('input', { type: 'checkbox', id: 'simauto' }), h('label', { for: 'simauto' }, T('rules.ui.sim.auto'))),
    h('div', { id: 'simout', 'aria-live': 'polite' }));
}
const entityName = (id) => { const e = L.entities.find((x) => x.id === id); return e ? e.alias || e.name : id; };

const keyText = (e) => { const k = `rules.key.${e}`; const v = T(k); return v === k ? String(e) : v; };
function paintSimFields() {
  const box = $('#sim-fields');
  box.replaceChildren(sim.fields.length ? h('p', {}, T('rules.ui.sim.values')) : h('p', {}, T('rules.ui.sim.noValues')));
  sim.fields.forEach((fld, k) => {
    const id = `simf-${k}`;
    if (!(fld.key in sim.values)) sim.values[fld.key] = fld.value;
    const v = sim.values[fld.key];
    let input;
    if (fld.kind === 'boolean' || typeof v === 'boolean') input = h('input', { type: 'checkbox', id, checked: v === true });
    else if (fld.options && fld.options.length) input = h('select', { id }, fld.options.map((o) => opt(String(o), String(o), String(o) === String(v))));
    else input = h('input', { type: 'text', id, value: v === undefined || v === null ? '' : String(v) });
    input.dataset.key = fld.key;
    box.append(h('p', {}, h('label', { for: id }, `${fld.label}${fld.unit ? ` (${fld.unit})` : ''}`), ' ', input, fld.isTrigger && h('span', { class: 'rd-tag' }, T('rules.ui.sim.trigger'))));
  });
}

async function refreshSim(rule, force) {
  if (!rule || !isObj(rule)) return;
  const triggers = Array.isArray(rule.triggers) ? rule.triggers.filter(isObj) : [];
  const fill = (sel, first, items) => {
    const el = $(sel);
    const cur = el.value;
    el.replaceChildren(opt('', first), items.map(([v, l]) => opt(v, l)));
    el.value = items.some(([v]) => v === cur) ? cur : '';
  };
  fill('#simkey', T('rules.ui.sim.noKey'), triggers.flatMap((t, i) => (t.type === 'keypress' ? ((t.events && t.events.length) ? t.events : ['KEY_PRESS_SHORT', 'KEY_PRESS_LONG_STOP']).map((e) => [`${i}|${e}`, `${t.label || entityName(t.entityId)}: ${keyText(e)}`]) : [])));
  fill('#simhook', T('rules.ui.sim.noHook'), [...new Set(triggers.filter((t) => t.type === 'webhook' && t.name).map((t) => t.name))].map((n) => [n, n]));
  const r = await api('POST', '/api/v1/rules/mock-fields', { rule });
  if (!r || !r.ok || !Array.isArray(r.data)) return;
  const keys = JSON.stringify(r.data.map((x) => x.key));
  sim.fields = r.data;
  if (force) for (const f of r.data) sim.values[f.key] = f.value;
  if (keys === sim.keys && !force) { if ($('#simauto').checked) runSim(true); return; } // same fields: keep what was typed
  sim.keys = keys;
  paintSimFields();
  if ($('#simauto').checked) runSim(true);
}

// the simulator inputs as they are on screen (also used to save a test case)
function simInputNow() {
  const input = { values: {} };
  for (const el of $('#sim-fields').querySelectorAll('[data-key]')) input.values[el.dataset.key] = el.type === 'checkbox' ? el.checked : el.value;
  if ($('#simdate').value) input.date = $('#simdate').value;
  if ($('#simtime').value) input.time = $('#simtime').value;
  if ($('#simkey').value) { const [index, channelEventType] = $('#simkey').value.split('|'); input.keypress = { index: Number(index), channelEventType }; }
  if ($('#simhook').value) input.webhook = $('#simhook').value;
  return input;
}

// live: the rule goes without its id, so the server writes no log row
async function runSim(live) {
  const rule = getRule(live);
  if (!rule || !isObj(rule)) return;
  const input = simInputNow();
  const body = live ? (({ id, ...rest }) => rest)(rule) : rule;
  const n = ++simSeq;
  const r = await api('POST', '/api/v1/rules/simulate', { rule: body, input });
  if (!r || n !== simSeq) return;
  const out = $('#simout');
  if (!r.ok) { out.replaceChildren(h('p', {}, r.data.error || FAILED())); return; }
  const d = r.data;
  const fired = d.fired;
  const acts = fired && Array.isArray(rule.branches) && rule.branches[d.branchIndex] ? rule.branches[d.branchIndex].actions : [];
  const reason = fired ? (acts.length ? TN('rules.ui.sim.matchedActs', acts.length, { b: d.branchIndex + 1 }) : T('rules.ui.sim.matched', { b: d.branchIndex + 1 })) : `${whyNot(d)}.`;
  const holds = holdNotes(acts, L.entities, L.groups, rule.respectOverride);
  out.replaceChildren(
    h('p', {}, h('strong', { class: `rd-badge ${fired ? 'fire' : 'nofire'}` }, T(fired ? 'rules.ui.sim.fire' : 'rules.ui.sim.noFire')), ' ', h('span', { class: 'rd-text' }, reason)),
    holds.length > 0 && h('ul', { class: 'rd-holds' }, holds.map((t) => h('li', {}, t))),
    h('ol', { class: 'rd-trace' }, d.trace.map((t) => {
      const [en, cls] = VERDICT[t.verdict] || [String(t.verdict), 'skip'];
      const word = VERDICT[t.verdict] ? T(`rules.verdict.${t.verdict}`) : en;
      return h('li', { class: `trace ${cls}` }, h('span', { class: 'verdict' }, word), h('span', { class: 'scope' }, t.scope == null ? '' : String(t.scope)), h('span', {}, String(t.text == null ? '' : t.text), t.fact ? ' ' : '', t.fact ? h('span', { class: 'fact' }, String(t.fact)) : ''));
    })));
  ai.afterSim(out, rule, input);
}
let simSeq = 0;
let simTimer = null;
const simInput = (ev) => {
  if (ev.target.dataset.key) sim.values[ev.target.dataset.key] = ev.target.type === 'checkbox' ? ev.target.checked : ev.target.value;
  if ($('#simauto').checked && ev.target.id !== 'simauto' && (ev.type === 'change' || ev.target.type === 'text')) { clearTimeout(simTimer); simTimer = setTimeout(() => runSim(true), 300); }
};
$('#sim').addEventListener('input', simInput);
$('#sim').addEventListener('change', (ev) => { simInput(ev); if (ev.target.id === 'simauto' && ev.target.checked) runSim(true); });
$('#sim').addEventListener('click', async (ev) => {
  if (ev.target.id === 'simgo') runSim(false);
  else if (ev.target.id === 'simlive') await refreshSim(getRule(true), true);
  else if (ev.target.id === 'simreset') {
    for (const id of ['simdate', 'simtime', 'simkey', 'simhook']) $(`#${id}`).value = '';
    await refreshSim(getRule(true), true);
    $('#simout').replaceChildren();
  }
});

// ---- rules table and log ------------------------------------------------------------------------------------------------
document.querySelectorAll('.fired').forEach((td) => { const ts = Number(td.dataset.ts); td.textContent = ts ? fmtAgo(ts, Date.now()) : T('rules.ui.never'); if (ts) td.title = when(ts); });
document.addEventListener('click', async (ev) => {
  const b = ev.target.closest('button[data-act]');
  if (!b) return;
  const tr = b.closest('tr');
  const id = tr.dataset.id;
  if (b.dataset.act === 'enable') {
    const r = await api('POST', `/api/v1/rules/${encodeURIComponent(id)}/enabled`, { enabled: b.getAttribute('aria-pressed') !== 'true' });
    if (r && r.ok) {
      tr.dataset.enabled = r.data.enabled ? '1' : '0'; applySort();
      b.setAttribute('aria-pressed', String(r.data.enabled));
      const dot = tr.querySelector('.statusdot');
      if (dot && !dot.classList.contains('broken')) dot.className = `statusdot ${r.data.enabled ? 'on' : 'off'}`;
      if (id === S.editId && !S.readOnly) syncEnabled(r.data.enabled);
    } else if (r) say(r.data.error || FAILED());
  } else if (b.dataset.act === 'run') {
    const r = await api('POST', `/api/v1/rules/${encodeURIComponent(id)}/run`);
    if (r) say(r.data.message || r.data.error || FAILED());
  } else if (b.dataset.act === 'convert') {
    if (!confirm(T('rules.ui.convertConfirm'))) return;
    const r = await api('POST', `/api/v1/rules/${encodeURIComponent(id)}/convert`);
    if (r && r.ok) location.reload(); else if (r) say(r.data.error || FAILED());
  } else if (b.dataset.act === 'edit' || b.dataset.act === 'view') {
    go({ view: 'editor', rule: id });
  }
});

async function openRule(id) {
  const r = await api('GET', `/api/v1/rules/${encodeURIComponent(id)}`);
  if (!r || !r.ok) { say(r ? r.data.error || T('rules.ui.ruleMissing') : FAILED()); return; }
  const ro = Boolean(r.data.managedBy);
  load(r.data, ro ? T('rules.ui.viewing', { name: r.data.name }) : '', ro);
}

// the list toggle changed the rule that is open: keep the form and its clean snapshot in step so it does not look edited
function syncEnabled(on) {
  S.baseRule = { ...S.baseRule, enabled: on };
  const rule = getRule(true);
  if (rule === null || !isObj(rule)) return;
  const was = isDirty();
  const next = { ...rule, enabled: on };
  S.form = toForm(next);
  $('#json').value = JSON.stringify(next, null, 2);
  S.base = was ? snap(S.baseRule) : snap(next);
  if (S.tab === 'form') render();
  chip();
}

// search + category filter: both only toggle tr.hidden (sorting only reorders), so they compose
const catSel = document.querySelector('#rd-cat');
function applyFilter() {
  const rows = [...document.querySelectorAll('#rules tbody tr[data-id]')];
  const keep = new Set(filterRuleRows(rows.map((tr) => ({ tr, cat: tr.dataset.cat, hay: `${tr.dataset.name} ${tr.dataset.cat} ${tr.cells[0].textContent}` })), { q: $('#rd-q').value, cat: catSel ? catSel.value : '' }).map((x) => x.tr));
  for (const tr of rows) tr.hidden = !keep.has(tr);
  regroup(); count();
}
// category group headers (rows are already sorted); shown only when some rule has a category
function regroup() {
  const tbody = document.querySelector('#rules tbody');
  if (!tbody) return;
  for (const g of tbody.querySelectorAll('tr.rd-grp')) g.remove();
  const table = document.querySelector('#rules');
  table.classList.toggle('rd-grouped', Boolean(catSel));
  if (!catSel) return;
  const trs = [...tbody.querySelectorAll('tr[data-id]')];
  const groups = groupRuleRows(trs.map((tr) => ({ tr, cat: tr.dataset.cat })));
  const frag = [];
  for (const g of groups) {
    const th = h('th', { colspan: '4', scope: 'rowgroup' }, `${g.cat || T('rules.ui.catNone')} · ${g.rows.filter((x) => !x.tr.hidden).length}`);
    const head = h('tr', { class: 'rd-grp' }, th);
    head.hidden = !g.rows.some((x) => !x.tr.hidden);
    frag.push(head, ...g.rows.map((x) => x.tr));
  }
  tbody.append(...frag);
}
function count() {
  const el = $('#rd-count'), trs = document.querySelectorAll('#rules tbody tr[data-id]');
  if (el) el.textContent = T('rules.ui.countOf', { shown: [...trs].filter((tr) => !tr.hidden).length, total: trs.length });
}
$('#rd-q').addEventListener('input', applyFilter);
if (catSel) {
  try { const c = localStorage.getItem('rd-cat'); if (c && [...catSel.options].some((o) => o.value === c)) catSel.value = c; } catch { /* private mode */ }
  catSel.addEventListener('change', () => { applyFilter(); try { localStorage.setItem('rd-cat', catSel.value); } catch { /* private mode */ } });
}

// list sorting: reorders the tr elements only (search just toggles tr.hidden, so both compose); choice kept in localStorage
const sortSel = document.querySelector('#rd-sort'), sortDir = document.querySelector('#rd-dir');
let sortState = { key: RULE_SORT_DEFAULT, dir: 'asc' };
try { const s = JSON.parse(localStorage.getItem('rd-sort')); if (s && RULE_SORTS.includes(s.key) && (s.dir === 'asc' || s.dir === 'desc')) sortState = { key: s.key, dir: s.dir }; } catch { /* private mode / bad JSON */ }
function applySort() {
  const tbody = document.querySelector('#rules tbody');
  if (!tbody || !sortSel) return;
  const items = [...tbody.querySelectorAll('tr[data-id]')].map((tr) => ({ tr, name: tr.dataset.name, cat: tr.dataset.cat, enabled: tr.dataset.enabled === '1', pos: tr.dataset.pos, fired: tr.dataset.fired }));
  tbody.append(...sortRuleRows(items, sortState.key, sortState.dir).map((x) => x.tr));
  regroup(); count();
}
if (sortSel) {
  const paint = () => { sortSel.value = sortState.key; const lab = T(sortState.dir === 'asc' ? 'rules.ui.sortAsc' : 'rules.ui.sortDesc'); sortDir.textContent = sortState.dir === 'asc' ? '↑' : '↓'; sortDir.setAttribute('aria-label', lab); sortDir.title = lab; sortDir.setAttribute('aria-pressed', String(sortState.dir === 'desc')); };
  const save = () => { paint(); applySort(); try { localStorage.setItem('rd-sort', JSON.stringify(sortState)); } catch { /* private mode */ } };
  sortSel.addEventListener('change', () => { sortState.key = sortSel.value; save(); });
  sortDir.addEventListener('click', () => { sortState.dir = sortState.dir === 'asc' ? 'desc' : 'asc'; save(); });
  paint(); applySort();
}
applyFilter(); // first paint: restored category filter, group headers, count

// "Only the open rule": hide log rows of other rules (a new, unsaved rule has no rows)
function logFilter() {
  const only = $('#log-only').checked;
  for (const tr of $('#log').children) tr.hidden = only && tr.dataset.rule !== (S.editId || '\0');
}
$('#log-only').addEventListener('change', logFilter);
function logRow(e) {
  const tr = h('tr', { 'data-rule': e.ruleId || '' }, [when(e.ts), e.ruleName || '', e.verdict, e.message, e.detail || ''].map((x) => h('td', {}, String(x))).concat(ai.logCell(e)));
  $('#log').prepend(tr);
  logFilter();
  while ($('#log').children.length > 100) $('#log').lastChild.remove();
}
api('GET', '/api/v1/rule-log?limit=50').then((r) => { if (r) r.data.rows.slice().reverse().forEach(logRow); });
const es = new EventSource('/api/v1/events');
es.addEventListener('rulelog', (m) => logRow(JSON.parse(m.data)));
es.addEventListener('state', (m) => { // live readings in the form
  const s = JSON.parse(m.data);
  const e = EM.get(s.entityId);
  if (e) { e.state = { ...(e.state || {}), value: s.value, attrs: s.attrs, available: s.available }; e.text = s.text; paintLive(); }
});
es.addEventListener('leases', async () => { // manual-hold chips (the stream sends all leases)
  const l = await get('/api/v1/leases');
  const by = new Map(l.map((x) => [x.entityId, x]));
  for (const e of EM.values()) e.lease = by.get(e.id) || null;
  paintLive();
});

// ---- start ------------------------------------------------------------------------------------------------------------------
buildSim();
const get = async (url) => { const r = await api('GET', url); return r && r.ok && Array.isArray(r.data) ? r.data : []; };
const getObj = async (url) => { const r = await api('GET', url); return r && r.ok && isObj(r.data) ? r.data : {}; };
let notifySettings, calendarSettings, keysData;
[L.entities, L.variables, L.groups, L.pushUsers, L.pushGroups, L.events, L.profiles, notifySettings, calendarSettings, keysData] = await Promise.all(
  ['/api/v1/entities', '/api/v1/variables', '/api/v1/groups', '/api/v1/push-users', '/api/v1/push-groups', '/api/v1/calendar-events', '/api/v1/time-profiles'].map(get)
    .concat([getObj('/api/v1/settings/notify'), getObj('/api/v1/settings/calendar'), getObj('/api/v1/keys')]));
L.taster = Array.isArray(keysData.devices) ? keysData.devices : [];
NEEDS = setupNeeds({ pushUsers: L.pushUsers, pushGroups: L.pushGroups, notifySettings, calendarSettings, calendarEvents: L.events, timeProfiles: L.profiles, groups: L.groups });
for (const e of L.entities) EM.set(e.id, e);
{ // placeholders: the rule cooldown default and how long a manual hold lasts
  const [rs, ar] = await Promise.all([api('GET', '/api/v1/settings/rules'), api('GET', '/api/v1/settings/arbiter')]);
  if (rs && rs.ok && Number.isFinite(rs.data.cooldownSeconds)) DEF.cooldown = rs.data.cooldownSeconds;
  const mh = ar && ar.ok && ar.data.manualHold;
  if (mh) DEF.hold = mh.mode === 'end_of_day' ? T('rules.ui.holdDay') : T('rules.ui.holdMin', { n: mh.minutes });
}

// ---- views: list | editor | sim | log. Switching only toggles panels; the editor state (form, undo, dirty, live mode) is never reset. ----
function show(view, { push = false, focus = false } = {}) {
  V.view = view;
  for (const v of VIEWS) {
    $(`#view-${v}`).hidden = v !== view;
    const t = $(`#vtab-${v}`);
    t.setAttribute('aria-selected', String(v === view));
    t.tabIndex = v === view ? 0 : -1;
  }
  for (const id of ['rd-card', 'sim-card']) $(`#${id}`).hidden = !S.loaded;
  for (const id of ['rd-empty', 'sim-empty']) $(`#${id}`).hidden = S.loaded;
  const hash = routeHash(view, { id: S.editId, draft: S.draft, loaded: S.loaded });
  if (hash !== location.hash) history[push ? 'pushState' : 'replaceState'](null, '', location.pathname + location.search + hash);
  if (focus) { const hd = [...$(`#view-${view}`).querySelectorAll('h2[tabindex]')].find((e) => !e.closest('[hidden]')); if (hd) hd.focus(); }
}
// Loads what the route names, if it is not already open. Resolves false when the user keeps their edits.
async function apply(r) {
  const open = r.rule ? S.loaded && S.editId === r.rule : r.draft ? S.loaded && S.draft === r.draft : r.isNew ? S.loaded && !S.editId && !S.draft && !S.readOnly : true;
  if (open) return true;
  if (S.loaded && !discardOk()) return false;
  if (r.rule) await openRule(r.rule);
  else if (r.draft) await loadDraft(r.draft);
  else load(BLANK, '', false);
  return true;
}
async function go(r) { if (await apply(r)) show(r.view, { push: true, focus: true }); }
// a draft opened from /ai (#ai-draft=ID, see parseRoute): read only, the simulator works on it
async function loadDraft(id) {
  const r = await api('GET', `/api/v1/ai/drafts/${encodeURIComponent(id)}`);
  if (!(r && r.ok && r.data.json)) return;
  // the draft itself stays untouched; the copy is a new, switched-off rule that goes through the normal validate and save path
  const copy = h('button', { type: 'button', id: 'draft-copy' }, T('rules.ui.draftCopy'));
  copy.addEventListener('click', () => { if (discardOk()) { load(copyRule(r.data.json, T('rules.copySuffix')), T('rules.ui.draftCopyNote'), false, { dirty: true }); show('editor'); } });
  load(r.data.json, `${T('rules.ui.draftView')} `, true, { extra: copy, draft: id });
}
window.addEventListener('popstate', async () => {
  const r = parseRoute(location.hash);
  if (await apply(r)) show(r.view); else show(V.view);
});
$('#viewtabs').addEventListener('click', (ev) => { const t = ev.target.closest('[role=tab]'); if (t) show(t.id.slice(5), { push: true, focus: true }); });
$('#viewtabs').addEventListener('keydown', (ev) => {
  const i = VIEWS.indexOf(V.view);
  const n = { ArrowRight: (i + 1) % 4, ArrowLeft: (i + 3) % 4, Home: 0, End: 3 }[ev.key];
  if (n === undefined) return;
  ev.preventDefault();
  show(VIEWS[n], { push: true });
  $(`#vtab-${VIEWS[n]}`).focus();
});
// Cancel: drop the open rule (asks first when it has unsaved changes) and go back to the list
$('#cancel').addEventListener('click', () => { if (!discardOk()) return; load(BLANK, '', false); S.loaded = false; show('list', { push: true, focus: true }); });
for (const [id, view] of [['rd-back', 'list'], ['sim-back', 'editor'], ['rd-empty-list', 'list'], ['sim-empty-list', 'list']]) {
  $(`#${id}`).addEventListener('click', (ev) => { ev.preventDefault(); show(view, { push: true, focus: true }); });
}

// ---- open the view the hash names -------------------------------------------------------------------------------------------------------------------
load(BLANK, '', false);
S.loaded = false; // nothing is open until a route or New rule says so
await apply(parseRoute(location.hash));
show(parseRoute(location.hash).view);
