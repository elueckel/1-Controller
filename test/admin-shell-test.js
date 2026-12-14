'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { shell, esc, NAV, ADMIN_CSS, icon, helpButton, fold, needsSetup, emptyState, whoCanSee, field } = require('../lib/web/adminShell');

const hrefs = NAV.flatMap((g) => g.items.map((i) => i[0]));
const html = shell({ title: 'Rules', active: '/rules', css: '.x{color:red}', bodyAttrs: 'data-port="0"', body: '<p id="msg"></p>' });
assert.ok(html.startsWith('<!doctype html>'));
assert.ok(html.includes('<title>Rules - 1 Controller</title>'));
assert.ok(shell({ title: '<img src=x>' }).includes('&lt;img src=x&gt;') && !shell({ title: '<img src=x>' }).includes('<img src=x>'));
for (const h of hrefs) assert.ok(html.includes(`href="${h}"`), h);
assert.strictEqual(html.split('aria-current="page"').length - 1, 1);
assert.ok(html.includes('href="/rules" aria-current="page"'));
assert.ok(!shell({ title: 'x', active: '/nope' }).includes('aria-current'));
assert.ok(html.includes('.x{color:red}') && html.includes('data-port="0"') && html.includes('<p id="msg"></p>'));

const bare = shell({ title: 'Sign in', body: 'hi', nav: false });
assert.ok(!bare.includes('<nav') && !bare.includes('/static/shell.mjs'));
assert.ok(html.includes('/static/shell.mjs'));
assert.ok(html.includes('<link rel="icon" type="image/png" href="/icon.png">') && bare.includes('href="/icon.png"'));

for (const s of [html, bare]) assert.ok(!/(src|href)="https?:/.test(s) && !s.includes('@import') && !s.includes('url(http'));
assert.ok(!ADMIN_CSS.includes('url(') && !ADMIN_CSS.includes('@import'));
assert.ok(!html.includes('data-act'));
assert.ok(!/<script(?![^>]*\ssrc=)/.test(html), 'no inline script (rules-page-test forbids it)');
for (const id of html.match(/ id="[^"]+"/g)) if (!/ id="(main|msg)"/.test(id)) assert.ok(id.startsWith(' id="ac-'), id);

const mjs = fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/shell.mjs'), 'utf8') + fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/theme.mjs'), 'utf8');
assert.ok(!mjs.includes('innerHTML'));

// every admin page goes through shell(): no page file builds its own document
const root = path.join(__dirname, '..');
for (const f of ['lib/web/admin.js', 'lib/web/auth.js', 'lib/web/rulesPage.js', 'lib/web/panelsPage.js', 'lib/web/systemRoutes.js', 'lib/web/aiApi.js',
  'lib/climate/routes.js', 'lib/history/routes.js', 'lib/connectors/homematic/routes.js', 'lib/connectors/shelly/routes.js', 'lib/connectors/sigenergy/routes.js',
  'lib/connectors/ecowitt/routes.js', 'lib/connectors/forecast/routes.js', 'lib/connectors/derived/routes.js', 'lib/web/mailReportsRoutes.js']) {
  assert.ok(!/<!doctype/i.test(fs.readFileSync(path.join(root, f), 'utf8')), `${f} builds its own document`);
}

// shared form layout: admin.css defines the classes, pages do not fall back to bare inline <label>Text <input> markup
for (const c of ['.c-fold', '.badge.unsaved', '.fgrid', '.field', '.span2', '.span-all', '.field-inline', '.actions', '.card-head', '.hint']) assert.ok(ADMIN_CSS.includes(c), `admin.css defines ${c}`);
const libDir = path.join(__dirname, '../lib');
const pageFiles = [
  ...fs.readdirSync(path.join(libDir, 'web')).filter((f) => f.endsWith('.js') && f !== 'rulesPage.js').map((f) => `web/${f}`),
  ...fs.readdirSync(path.join(libDir, 'web/admin-static')).filter((f) => f.endsWith('.mjs') && !f.startsWith('rules-')).map((f) => `web/admin-static/${f}`),
  ...fs.readdirSync(path.join(libDir, 'connectors')).filter((d) => fs.existsSync(path.join(libDir, 'connectors', d, 'routes.js'))).map((d) => `connectors/${d}/routes.js`),
  'history/routes.js', 'climate/routes.js',
];
for (const f of pageFiles) {
  const src = fs.readFileSync(path.join(libDir, f), 'utf8');
  assert.ok(!/<label>/.test(src), `${f}: bare <label> (use .field or .field-inline)`);
  assert.ok(!/<\/label> <(input|select|textarea)/.test(src), `${f}: label and control inline (wrap in .field)`);
}

// strict form check for migrated modules
for (const f of ['web/systemRoutes.js', 'web/admin-static/system.mjs', 'web/admin-static/push.mjs', 'web/panelsPage.js', 'web/admin-static/climate.mjs']) {
  const src = fs.readFileSync(path.join(libDir, f), 'utf8');
  assert.ok(!/<label class="field">[^<\n]*<input/.test(src), `${f}: <label class="field">Text <input`);
  assert.ok(!/el\('label', \{ ?className: 'field' ?\}, '/.test(src), `${f}: el('label', {className:'field'}, 'text'`);
}

// one Who-can-see control: panels, climate zones and the energy screen use the catalogue labels, not their own words
{
  const de = require('../lib/core/i18n');
  const labels = ['household', 'everyone', 'admins'].map((k) => de.t('de', `shell.who.${k}`));
  assert.deepStrictEqual(labels, ['Familie', 'Familie und Gäste', 'Nur Admins']);
  const pp = require('../lib/web/panelsPage').panelsPage({ entities: [], rules: [], variables: [], actions: {}, userPort: 1 }, esc);
  for (const l of labels) assert.ok(pp.includes(`>${l}</option>`), `panels page: ${l}`);
  assert.ok(pp.includes('Wer sieht das') && !pp.includes('>Household<') && !pp.includes('>Everyone<'));
  const cz = fs.readFileSync(path.join(libDir, 'web/admin-static/climate.mjs'), 'utf8');
  assert.ok(cz.includes("t('shell.who.household')") && cz.includes("t('shell.who.admins')") && cz.includes("t('who.label')") && !/Admin only|'Household'/.test(cz));
  const hr = fs.readFileSync(path.join(libDir, 'history/routes.js'), 'utf8');
  assert.ok(hr.includes("whoCanSee({ id: 'e-visibleTo'") && !hr.includes('admins only'));
}

// two-level navigation
const secNav = html.match(/<nav id="ac-sections"[\s\S]*?<\/nav>/)[0];
assert.strictEqual(secNav.split('class="sec').length - 1, 8);
assert.strictEqual(secNav.split('<svg').length - 1, 8, 'icon per section');
assert.ok(!secNav.includes('aria-current="page"') && secNav.split('aria-current="true"').length - 1 === 1);
assert.ok(html.includes('class="grpbox cur"') && html.split('grpbox cur').length === 2);
assert.ok(html.includes('class="sub"') && html.includes('Erweitert'), 'Advanced sub-heading');
assert.ok(html.includes('<html lang="de">') && shell({ title: 'x', lang: 'en' }).includes('<html lang="en">') && shell({ title: 'x', lang: 'en' }).includes('Skip to content'));
assert.ok(html.includes('class="ac-help" data-help="page.automation.rules"') && shell({ title: 'x', help: 'k.y' }).includes('data-help="k.y"'));
const unk = shell({ title: 'x', active: '/nope' });
assert.ok(!unk.includes('aria-current') && !unk.includes('grpbox cur') && unk.includes('rail all'));
assert.ok(shell({ title: 'x', status: { level: 'ok', text: 'Fine' } }).includes('class="ac-status ok"'));
assert.ok(html.includes('href="/help"') && !html.includes('href="/help" aria-current'), 'S6a: Help link in the rail footer, not a NAV page');
for (const g of NAV) assert.ok(icon(g.icon), `icon ${g.icon} exists in icons.mjs`);

// helpers
assert.strictEqual(needsSetup({ ok: true, what: 'x', href: '/x' }), '');
assert.ok(needsSetup({ ok: false, what: 'Shelly', href: '/shelly', lang: 'en' }).includes('Set up Shelly first'));
assert.ok(whoCanSee({ id: 'ac-w', guests: false }).includes('value="everyone" disabled'));
assert.ok(!whoCanSee({ id: 'ac-w' }).includes('disabled') && whoCanSee({ id: 'ac-w', value: 'everyone' }).includes('value="everyone" selected'));
const xss = '<img src=x onerror=alert(1)>';
for (const out of [fold(xss, ''), emptyState({ what: xss, action: { label: xss, href: xss } }), field(xss, '', xss), needsSetup({ ok: false, what: xss, href: xss }), helpButton(xss, xss), whoCanSee({ id: xss })]) assert.ok(!out.includes('<img'), out);
assert.ok(fold('shell.advanced', '<p>b</p>', 'en').includes('<summary>Advanced</summary><p>b</p>') && field('L', '<input>', 'h').includes('class="field"'));
// uniformity block (audit 2026-11-27): shared CSS rules and the shared browser helpers
{
  const fs = require('fs');
  for (const c of ['button.danger', '.card > h2:has(+ .ac-help)', 'button.ac-empty-action', 'td.row-actions', ':is(p,div)[role=alert]', '#msg { position:sticky']) assert.ok(ADMIN_CSS.includes(c), `admin.css has ${c}`);
  assert.ok(!ADMIN_CSS.includes('url(') && !ADMIN_CSS.includes('@import'));
  const dir = path.join(libDir, 'web/admin-static');
  const ui = fs.readFileSync(path.join(dir, 'ui.mjs'), 'utf8');
  for (const n of ['api', 'say', 'field', 'emptyState']) assert.ok(new RegExp(`export (async )?(function|const) ${n}\\b`).test(ui), `ui.mjs exports ${n}`);
  // the field helper wraps the control in its label, so every control has a connected label
  assert.ok(/el\('label', \{ class: `field \$\{cls\}`/.test(ui));
  // log filter: every control goes through the shared field(); no local copies
  const log = fs.readFileSync(path.join(dir, 'log.mjs'), 'utf8');
  assert.ok(/import \{[^}]*\bfield\b[^}]*\} from '\.\/ui\.mjs'/.test(log) && !/const (field|api|say) =/.test(log));
  const filter = log.slice(log.indexOf('async function renderFilter'), log.indexOf('async function renderKeep'));
  assert.strictEqual((filter.match(/\bfield\(/g) || []).length, 7, 'seven log filter controls, each wrapped by field()');
  assert.ok(!/el\('label'/.test(filter));
}
assert.ok(NAV.find((g) => g.group === 'devices').items.some((i) => i[0] === '/sigenergy'), 'sigenergy is in the devices group');
assert.ok(!NAV.find((g) => g.group === 'energy').items.some((i) => i[0] === '/sigenergy'), 'sigenergy is not in the energy group');
// device picker dialog sits outside .ac-main: own control sizes (close button, group-by select, checkbox labels), 44px on touch
for (const c of ['.ac-pk button, .ac-pk input:not([type=checkbox])', '.ac-pk select {', '.ac-pk .pk-close', '.ac-pk .rd-pk-tools .pk-opt { align-self:center; display:inline-flex']) assert.ok(ADMIN_CSS.includes(c), `admin.css has picker rule ${c}`);
assert.ok(/pointer: coarse\) \{ \.ac-pk button[^}]*min-height:44px/.test(ADMIN_CSS), 'picker controls 44px on touch');
console.log('admin-shell: ok');

{
  const fg = ADMIN_CSS.match(/\.ac-main \.fgrid \{[^}]*\}/)[0];
  assert.ok(!fg.includes('align-items:end'), 'fgrid not bottom-aligned');
  assert.ok(/\.savebar \{ margin:0;/.test(ADMIN_CSS), 'savebar margin reset');
  assert.ok(ADMIN_CSS.includes('#g-picker .pickitem'));
  assert.ok(ADMIN_CSS.includes(':where(.ac) :where(button,input,select,textarea) { font-family:inherit; }'));
  assert.ok(ADMIN_CSS.includes('.ac-main input[type=search] {'));
  const sr = ADMIN_CSS.match(/\.ac-main input\[type=search\] \{[^}]*\}/)[0];
  assert.ok(sr.includes('border:1px solid var(--mute)') && sr.includes('background-color:var(--surf)'), 'search input contrast');
  assert.ok(/\.rd-tag\.rd-cat \{[^}]*border:1px solid var\(--mute\)/.test(ADMIN_CSS), 'category tag has a visible border');
}
{
  const a = shell({ title: 'X', actions: '<button id="x">Go</button>' });
  assert.ok(a.includes('class="ac-head-actions"') && a.includes('<button id="x">Go</button>') && a.includes('ac-head ac-head-row'), 'actions rendered');
  assert.ok(!html.includes('class="ac-head-actions"') && !html.includes('ac-head ac-head-row'), 'no actions container without actions');
}
// batch 3/4 markup contracts: primary on main actions, danger on deletes, row-actions div in a plain td, per-row aria-labels, shared helpers
{
  const dir = path.join(__dirname, '../lib/web/admin-static');
  const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
  for (const f of ['groups', 'variables', 'schedules', 'calendar', 'channels', 'push']) {
    const src = read(`${f}.mjs`);
    assert.ok(!/class: 'row-actions'\s*\}?,?\s*\n?/.test(src.replace(/el\('div', \{ class: 'row-actions' \}/g, '')), `${f}: no td with class row-actions`);
    assert.ok(!/const (api|field) =|async function api\b/.test(src) && (['calendar', 'channels'].includes(f) || !/const say =/.test(src)), `${f}: uses the shared ui.mjs helpers (calendar/channels keep a thin say wrapper over the shared one)`);
    assert.ok(/import \{[^}]*\bapi\b[^}]*\} from '\.\/ui\.mjs'/.test(src), `${f}: imports api from ui.mjs`);
    for (const m of src.matchAll(/el\('button', \{([^}]*)\}[^\n]*?t\('common\.delete'\)/g)) assert.ok(/class: 'danger'/.test(m[1]) && /'aria-label': t\('aria\.delete'/.test(m[1]), `${f}: delete button is danger with a per-row aria-label`);
  }
  for (const f of ['groups', 'variables', 'schedules', 'calendar']) assert.ok(/class: 'primary', 'data-act': 'save'/.test(read(`${f}.mjs`)), `${f}: Save is primary`);
  assert.ok(/class: 'primary', 'data-act': 'new'/.test(read('groups.mjs')));
  const { channelsPage } = require('../lib/web/channelsRoutes');
  const { createCorePages } = require('../lib/web/corePages');
  const ch = channelsPage({ notify: { settings: () => ({ smtp: { host: '' } }), listPushUsers: () => [] } }, 'de');
  for (const a of ['save-url', 'save-recipient', 'save-group', 'save-smtp']) assert.ok(ch.includes(`class="primary" data-act="${a}"`), `channels: ${a} is primary`);
  assert.strictEqual((ch.match(/id="msg"/g) || []).length, 1, 'channels: one #msg');
  assert.ok(ch.indexOf('id="msg"') < ch.indexOf('<section class="card"'), 'channels: #msg before the first card');
  assert.ok(!/id="(ntfy|groups|smtp)-msg"/.test(ch));
  assert.strictEqual(typeof createCorePages, 'function');
  const cp = fs.readFileSync(path.join(__dirname, '../lib/web/corePages.js'), 'utf8');
  for (const a of ['save-location', 'save-holidays', 'save-seasons']) assert.ok(cp.includes(`class="primary" data-act="${a}"`), `calendar: ${a} is primary`);
  assert.ok(!/id="(school|location|holidays|seasons)-msg"/.test(cp), 'calendar: one status line');
  // per-row aria-label keys exist in both catalogues with a {name} placeholder
  for (const lang of ['de', 'en']) {
    const cat = fs.readFileSync(path.join(__dirname, `../lib/web/app/i18n-${lang}.mjs`), 'utf8');
    for (const k of ['edit', 'delete', 'remove', 'set', 'test']) assert.ok(new RegExp(`"aria\\.${k}": "[^"]*\\{name\\}`).test(cat), `aria.${k} in ${lang}`);
  }
}

// every browser module must at least parse (a stray brace once left six admin pages blank while all source-level tests stayed green)
{
  const { execFileSync } = require('node:child_process');
  for (const dir of ['../lib/web/admin-static', '../lib/web/app']) {
    for (const f of fs.readdirSync(path.join(__dirname, dir)).filter((n) => n.endsWith('.mjs'))) {
      execFileSync(process.execPath, ['--check', path.join(__dirname, dir, f)], { stdio: 'pipe' });
    }
  }
}
{
  const fs = require('node:fs'), path = require('node:path');
  const css = fs.readFileSync(path.join(__dirname, '..', 'lib/web/admin-static/admin.css'), 'utf8');
  assert.ok(/input\[type=checkbox\], input\[type=radio\] \{ width:20px; height:20px;/.test(css), 'central checkbox size rule');
  const model = fs.readFileSync(path.join(__dirname, '..', 'lib/web/admin-static/rules-model.mjs'), 'utf8');
  const line = model.split('\n').find((l) => l.includes("keypress: [")); assert.ok(line && !/adv: true/.test(line.split("f('events'")[1] || 'x'), 'keypress events field is not adv');
}
