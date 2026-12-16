// "Create as a device in the HCU" card on /shelly, /hue, /sigenergy, /presence. textContent only; texts from the catalogue.
// API: GET/PUT /api/v1/hcu/publish. No data-act and no buttons: the inline script on /shelly catches button[data-act] page-wide.
import { el, loadLang, api } from './ui.mjs';

const { t } = await loadLang();
const card = document.querySelector('#hcu-publish');
const c = card.dataset.connector;
const main = card.querySelector('#hcu-pub-on');
const body = card.querySelector('#hcu-pub-body');
const msg = card.querySelector('#hcu-pub-msg');
const url = `/api/v1/hcu/publish?connector=${encodeURIComponent(c)}`;

function render(v) {
  main.checked = v.on === true;
  const hasEm = v.devices.some((d) => d.em);
  const rows = v.devices.map((d) => {
    const name = d.name || t('hcuPublish.sigenergy.plant');
    const cb = el('input', { type: 'checkbox', 'data-pub-key': d.key, 'aria-label': t('hcuPublish.device', { name }) });
    cb.checked = d.selected === true;
    const sel = d.em ? el('select', { 'data-pub-em': d.key, 'aria-label': t('hcuPublish.em.label', { name }) },
      ...['sum', 'phases'].map((o) => { const op = el('option', { value: o }, t(`hcuPublish.em.${o}`)); op.selected = d.em === o; return op; })) : null;
    return el('tr', {}, el('td', {}, name), el('td', {}, el('label', { class: 'field-inline' }, cb)), ...(hasEm ? [el('td', {}, sel || '')] : []));
  });
  const kids = v.devices.length
    ? [el('table', {}, el('thead', {}, el('tr', {}, el('th', {}, t('hcuPublish.col.name')), el('th', {}, t('hcuPublish.col.publish')), ...(hasEm ? [el('th', {}, t('hcuPublish.col.em'))] : []))), el('tbody', {}, ...rows))]
    : [el('p', { class: 'empty' }, t('hcuPublish.none'))];
  body.replaceChildren(...kids);
  const status = !v.on ? t('hcuPublish.off') : !v.connected ? t('hcuPublish.offline') : t('hcuPublish.status', { n: v.published });
  msg.replaceChildren(status, ...(v.skipped && v.skipped.length ? [el('ul', {}, ...v.skipped.map((s) => el('li', {}, t('hcuPublish.skipped', { name: s.name }))))] : []));
}

async function load() {
  const r = await api('GET', url);
  if (r.ok) render(r.data); else msg.textContent = t('hcuPublish.failed') + ' ' + (r.data.error || '');
}

card.addEventListener('change', async (e) => {
  const x = e.target;
  let payload;
  if (x === main) payload = { connector: c, on: main.checked };
  else if (x.dataset.pubKey !== undefined) payload = { connector: c, device: x.dataset.pubKey, on: x.checked };
  else if (x.dataset.pubEm !== undefined) {
    const row = x.closest('tr').querySelector('[data-pub-key]');
    payload = { connector: c, device: x.dataset.pubEm, on: row.checked, em: x.value };
  } else return;
  const r = await api('PUT', '/api/v1/hcu/publish', payload);
  if (r.ok) { render(r.data); msg.append(' ' + t('hcuPublish.saved')); return; }
  await load(); // reset the controls to the stored state
  msg.append(' ' + t('hcuPublish.failed') + ' ' + (r.data.error || ''));
});

await load();
