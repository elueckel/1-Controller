import { loadLang, explain, api, say, field } from './ui.mjs';
// Setup wizard: createElement/textContent only. Uses existing admin APIs; nothing is switched on without a click.
// Deliberately no climate-live toggle here (safety rule 7). Texts come from the catalogue (t).
let t = (k) => k;
const $ = (s, el = document) => el.querySelector(s);
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
const actions = (...k) => el('div', { className: 'actions plain' }, ...k);
const para = (...k) => el('p', {}, ...k);
const link = (href, text) => el('a', { href, textContent: text });
const btn = (key, type = 'button') => el('button', { type, textContent: t(key) });
// run a call, reload on success, else show what happened, why and what to do next
async function done(promise) {
  const r = await promise;
  if (!r) return;
  if (r.ok) location.reload(); else say(explain(r.data));
}

async function password(box) {
  const r = await api('GET', '/api/v1/auth');
  if (!r) return;
  box.textContent = '';
  if (r.data.mode === 'on') {
    const off = btn('setup.pw.off');
    off.addEventListener('click', () => { if (confirm(t('setup.pw.offConfirm'))) done(api('POST', '/api/v1/auth/off')); });
    box.append(para(t('setup.pw.on') + ' ', link('/logout', t('shell.signout'))), para(off));
    return;
  }
  const form = el('form', { className: 'fgrid' },
    field(t('setup.pw.new'), el('input', { type: 'password', name: 'password', autocomplete: 'new-password' }), '', t('setup.pw.hint')),
    field(t('setup.pw.repeat'), el('input', { type: 'password', name: 'password2', autocomplete: 'new-password' })),
    actions(btn('setup.pw.set', 'submit')));
  box.append(form);
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = new FormData(form);
    const p = await api('POST', '/api/v1/auth/password', { password: f.get('password'), password2: f.get('password2') });
    if (!p) return;
    if (!p.ok) { say(explain(p.data)); return; }
    say('');
    box.textContent = '';
    const yes = btn('setup.pw.confirm');
    const no = btn('setup.pw.discard');
    yes.addEventListener('click', async () => { await api('POST', '/api/v1/auth/confirm'); location.reload(); });
    no.addEventListener('click', async () => { await api('POST', '/api/v1/auth/discard'); password(box); });
    box.append(t('setup.pw.recovery') + ' ', el('code', { textContent: p.data.recoveryUrl }), ' ', yes, ' ', no);
  });
}

function hcu(box) {
  const s = document.body.dataset.hcu;
  box.append(para(t(s === 'connected' ? 'setup.hcu.connected' : s === 'waiting' ? 'setup.hcu.waiting' : 'setup.hcu.offline')), para(link('/hm', t('setup.hcu.open'))));
}

async function imp(box) {
  const r = await api('GET', '/api/v1/hm/settings');
  const cb = el('input', { type: 'checkbox', checked: !r || r.data.ignorePluginDevices !== false });
  const save = btn('common.save');
  save.addEventListener('click', () => done(api('PUT', '/api/v1/hm/settings', { ignorePluginDevices: cb.checked })));
  box.append(el('div', { className: 'fgrid' }, field(t('setup.import.ignore'), cb), actions(save)),
    para(t('setup.import.more') + ' ', link('/shelly', t('nav.devices.add')), ', ', link('/sigenergy', t('nav.devices.solar')), ', ', link('/ecowitt', t('nav.weather.stations')), ', ', link('/forecast', t('nav.weather.forecast')), '.'));
}

function user(box) {
  const name = el('input', { type: 'text', autocomplete: 'off' });
  const role = el('select', {}, new Option(t('setup.user.roleUser'), 'user'), new Option(t('setup.user.roleAdmin'), 'admin'), new Option(t('setup.user.roleGuest'), 'guest'));
  const pin = el('input', { type: 'password', inputMode: 'numeric', autocomplete: 'new-password' });
  const pinLabel = field(t('setup.user.pin'), pin);
  role.addEventListener('change', () => { pinLabel.hidden = role.value === 'guest'; });
  const form = el('form', { className: 'fgrid' }, field(t('setup.user.name'), name), field(t('setup.user.role'), role), pinLabel, actions(btn('setup.user.add', 'submit')));
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const body = { name: name.value, role: role.value };
    if (role.value !== 'guest') body.pin = pin.value;
    done(api('POST', '/api/v1/users', body));
  });
  box.append(form, para(link('/panels#panels-starter', t('setup.user.starter'))), para(link('/panels', t('setup.user.more'))));
}

async function backup(box) {
  const r = await api('GET', '/api/v1/settings/backup');
  const s = (r && r.data) || {};
  const cb = el('input', { type: 'checkbox', checked: s.enabled === true });
  const at = el('input', { type: 'time', value: s.at || '03:00' });
  const form = el('form', { className: 'fgrid' }, field(t('setup.backup.daily'), cb), field(t('setup.backup.at'), at), actions(btn('common.save', 'submit')));
  form.addEventListener('submit', (ev) => { ev.preventDefault(); done(api('PUT', '/api/v1/settings/backup', { enabled: cb.checked, at: at.value })); });
  // the Netzlaufwerk (SMB) password is never asked for here; its form lives on /system
  box.append(form, para(link('/system#ac-smb', t('setup.backup.smb'))), para(link('/system', t('setup.backup.more'))));
}


// household language: the same call the language switch uses; the time zone is read-only here (set on /system)
function household(box) {
  const sel = el('select', {}, new Option('Deutsch', 'de'), new Option('English', 'en'));
  sel.value = document.documentElement.lang === 'en' ? 'en' : 'de';
  const save = btn('common.save');
  save.addEventListener('click', () => done(api('PUT', '/api/v1/settings/ui', { lang: sel.value })));
  box.append(el('div', { className: 'fgrid' }, field(t('setup.more.household.lang'), sel), actions(save)), para(link('/system', t('setup.more.household.tz'))));
}
// links only: nothing here switches a weather source or the forecast on
const weather = (box) => box.append(para(link('/ecowitt', t('nav.weather.stations')), ' | ', link('/forecast', t('nav.weather.forecast')), ' | ', link('/wunderground', t('nav.weather.wunderground'))));
const notify = (box) => box.append(para(link('/channels', t('nav.people.channels')), ' | ', link('/push', t('nav.people.push'))));
const ideas = (box) => box.append(para(link('/starter-ideas', t('nav.automation.ideas'))));

// Skip / Resume: only on /setup (the box sits in a step <li>); "done" stays the real state, this only remembers "not now"
function skipButton(box) {
  const li = box.closest('li');
  if (!li || li.dataset.done === 'true') return;
  const skipped = li.dataset.skipped === 'true';
  const b = btn(skipped ? 'setup.resume' : 'setup.skip');
  b.addEventListener('click', () => {
    const now = [...document.querySelectorAll('li[data-skipped=true]')].map((x) => x.id).filter((id) => id !== li.id);
    if (!skipped) now.push(li.id);
    done(api('PUT', '/api/v1/settings/setup', { skipped: now }));
  });
  box.append(para(b));
}

const steps = { password, hcu, import: imp, user, backup, household, weather, notify, ideas };
if (typeof document !== 'undefined') {
  const m = await loadLang();
  t = m.t;
  for (const [id, fn] of Object.entries(steps)) { const box = $(`[data-step=${id}]`); if (box) { fn(box); skipButton(box); } }
}
