// /starter-ideas: fills the pickers of the four idea cards and creates the rule (always switched off). textContent only; texts from the catalogue.
// API: GET /api/v1/starter-ideas, POST /api/v1/starter-ideas/<key> {entityId?, setpointEntityId?, entityIds?}.
import { loadLang, explain, el } from './ui.mjs';

const $ = (s) => document.querySelector(s);
const api = async (method, url, body) => {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.status === 401) { location.reload(); return null; }
  return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) };
};
const { t } = await loadLang();
const say = (...c) => { $('#msg').replaceChildren(...c); };
const MULTI = ['battery', 'sunset']; // these take a list (all devices ticked by default); the others one device per role

function paint(idea) {
  const card = $(`[data-idea="${idea.key}"]`);
  card.querySelector('[data-status]').textContent = t(`ideas.status.${idea.status}`);
  const needs = el('ul', {}, idea.needs.map((n) => el('li', {}, `${t(`ideas.need.${n.what}`)}: `, n.ok ? t('ideas.need.ok') : el('a', { href: n.href }, t('ideas.need.missing')))));
  const pickers = card.querySelector('[data-pickers]');
  const actions = card.querySelector('[data-actions]');
  const picked = {};
  const fields = idea.needs.filter((n) => n.ok).map((n) => {
    const cands = idea.candidates[n.what];
    if (MULTI.includes(idea.key)) {
      const boxes = cands.map((c) => el('label', { class: 'field field-inline' }, el('input', { type: 'checkbox', value: c.id, checked: true }), ` ${c.room ? `${c.name} (${c.room})` : c.name}`));
      picked[n.what] = () => boxes.map((b) => b.querySelector('input')).filter((i) => i.checked).map((i) => i.value);
      return el('div', { class: 'field span-all' }, el('span', {}, t(`ideas.pick.${n.what}`)), boxes);
    }
    const sel = el('select', {}, cands.map((c) => el('option', { value: c.id }, c.room ? `${c.name} (${c.room})` : c.name)));
    picked[n.what] = () => sel.value;
    return el('label', { class: 'field' }, el('span', {}, t(`ideas.pick.${n.what}`)), sel);
  });
  pickers.replaceChildren(needs, ...fields);
  const go = el('button', { type: 'button', disabled: idea.status !== 'none' || idea.needs.some((n) => !n.ok) }, idea.status === 'none' ? t('ideas.create') : t('ideas.exists'));
  go.addEventListener('click', async () => {
    const body = {};
    if (MULTI.includes(idea.key)) body.entityIds = picked[idea.needs[0].what]();
    else { body.entityId = picked[idea.needs[0].what](); if (picked.setpoint) body.setpointEntityId = picked.setpoint(); }
    const r = await api('POST', `/api/v1/starter-ideas/${encodeURIComponent(idea.key)}`, body);
    if (!r) return;
    if (r.ok) { say(t('ideas.created'), ' ', el('a', { href: '/rules' }, t('ideas.check'))); load(); } else say(explain(r.data));
  });
  actions.replaceChildren(go);
  if (idea.status !== 'none') actions.append(' ', el('a', { href: '/rules' }, t('ideas.check'))); // append only when needed: a null child would print the text "null"
}

async function load() {
  const r = await api('GET', '/api/v1/starter-ideas');
  if (r && r.ok) r.data.forEach(paint); else if (r) say(explain(r.data));
}
await load();
