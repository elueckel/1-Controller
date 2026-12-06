'use strict';

// Admin pages for the core data sets (groups now; variables, schedules and calendar get an entry in PAGES later).
// Each page is server-rendered with shell(); its logic lives in /static/<page>.mjs and talks to /api/v1/* (coreApi.js).
const i18n = require('../core/i18n');
const { shell, esc, icon, helpButton, fold, needsSetup, field } = require('./adminShell');
const { REGIONS } = require('../core/holidays');
const { integrationPrompt } = require('./integrationGuide');

const groupsPage = ({ groups }, lang) => {
  const T = (k, p) => i18n.t(lang, k, p);
  const hb = (id) => helpButton(id, T('shell.help'));
  return shell({
    title: T('groups.title'), lede: T('groups.lede'), lang, active: '/groups',
    status: { level: 'info', text: i18n.tn(lang, 'groups.count', groups.list().length) },
    body: `<p id="msg" role="status" aria-live="polite"></p>
<section class="card" id="groups-list" data-help="page.devices.groups"><h2>${esc(T('groups.heading'))}</h2>
<div id="groups-root"></div></section>
<section class="card" id="groups-editor" hidden><h2 id="groups-editor-h">${esc(T('groups.editorNew'))}</h2>${hb('groups.kind')}
<div id="groups-editor-root"></div></section>
<script type="module" src="/static/groups.mjs"></script>`,
  });
};

const variablesPage = ({ variables }, lang) => {
  const T = (k, p) => i18n.t(lang, k, p);
  const hb = (id) => helpButton(id, T('shell.help'));
  return shell({
    title: T('variables.title'), lede: T('variables.lede'), lang, active: '/variables',
    status: { level: 'info', text: i18n.tn(lang, 'variables.count', variables.list().length) },
    body: `<p id="msg" role="status" aria-live="polite"></p>
<section class="card" id="variables-list"><h2>${esc(T('variables.heading'))}</h2>${hb('variables.how')}
<div id="variables-root"></div></section>
<section class="card" id="variables-editor" hidden><h2 id="variables-editor-h">${esc(T('variables.editorNew'))}</h2>${hb('variables.how')}
<div id="variables-editor-root"></div></section>
<script type="module" src="/static/variables.mjs"></script>`,
  });
};

const schedulesPage = ({ calendar }, lang) => {
  const T = (k, p) => i18n.t(lang, k, p);
  const hb = (id) => helpButton(id, T('shell.help'));
  return shell({
    title: T('schedules.title'), lede: T('schedules.lede'), lang, active: '/schedules',
    status: { level: 'info', text: i18n.tn(lang, 'schedules.count', calendar.listTimeProfiles().length) },
    body: `<p id="msg" role="status" aria-live="polite"></p>
<section class="card" id="schedules-list"><h2>${esc(T('schedules.heading'))}</h2>${hb('schedules.how')}
<div id="schedules-root"></div></section>
<section class="card" id="schedules-editor" hidden><h2 id="schedules-editor-h">${esc(T('schedules.editorNew'))}</h2>${hb('schedules.how')}
<div id="schedules-editor-root"></div></section>
<script type="module" src="/static/schedules.mjs"></script>`,
  });
};

const calendarPage = ({ calendar }, lang) => {
  const T = (k, p) => i18n.t(lang, k, p);
  const hb = (id) => helpButton(id, T('shell.help'));
  const s = calendar.settings();
  const opt = (v, label, sel) => `<option value="${esc(v)}"${sel ? ' selected' : ''}>${esc(label)}</option>`;
  const regions = `<select id="c-region">${opt('', T('calendar.noRegion'), !s.holidays.region)}${Object.entries(REGIONS).map(([c, list]) => `<optgroup label="${esc(T(`calendar.country.${c}`))}">${list.map((r) => opt(r.code, r.label, r.code === s.holidays.region)).join('')}</optgroup>`).join('')}</select>`;
  const coord = (id, v) => `<input type="number" id="${id}" step="any" value="${v === null || v === undefined ? '' : esc(v)}"${s.location.source === 'manual' ? '' : ' disabled'}>`;
  const month = (k) => field(T(`calendar.season.${k}`), `<input type="number" id="c-${k}" min="1" max="12" step="1" value="${esc(s.seasons[`${k}StartMonth`])}">`);
  return shell({
    title: T('calendar.title'), lede: T('calendar.lede'), lang, active: '/calendar',
    status: { level: 'info', text: i18n.tn(lang, 'calendar.count', calendar.listCalendarEvents().length) },
    body: `<p id="msg" role="status" aria-live="polite"></p>
<section class="card" id="calendar-events" data-help="page.automation.calendar"><h2>${icon('calendar')} ${esc(T('calendar.entries'))}</h2>
<div id="cal-root"></div></section>
<section class="card" id="calendar-editor" data-help="page.automation.calendar" hidden><h2 id="calendar-editor-h">${esc(T('calendar.editorNew'))}</h2>
<div id="cal-editor-root"></div></section>
<section class="card" id="calendar-school"><h2>${esc(T('calendar.school'))}</h2>${hb('calendar.school')}
<div id="school-needs">${needsSetup({ ok: Boolean(s.holidays.region), what: T('calendar.regionWhat'), href: '#calendar-holidays', lang })}</div>
<p class="hint">${esc(T('calendar.schoolHint'))}</p>
<div class="actions"><button type="button" data-act="refresh">${esc(T('calendar.refresh'))}</button></div></section>
<section class="card" id="calendar-location" data-help="page.automation.calendar"><h2>${esc(T('calendar.location'))}</h2>
<div class="fgrid">${field(T('calendar.source'), `<select id="c-source">${opt('hcu', T('calendar.source.hcu'), s.location.source !== 'manual')}${opt('manual', T('calendar.source.manual'), s.location.source === 'manual')}</select>`)}
${field(T('calendar.lat'), coord('c-lat', s.location.latitude))}${field(T('calendar.lon'), coord('c-lon', s.location.longitude))}</div>
<p id="cal-fallback" class="ac-needs" hidden></p>
<p id="cal-today"></p>
<div class="actions"><button type="button" class="primary" data-act="save-location">${esc(T('common.save'))}</button></div></section>
<section class="card" id="calendar-holidays" data-help="page.automation.calendar"><h2>${esc(T('calendar.holidays'))}</h2>
<div class="fgrid">${field(T('calendar.region'), regions, T('calendar.regionHint'))}
<span class="field field-inline"><input type="checkbox" id="c-xmas"${s.holidays.includeChristmasEveAndNewYearsEve ? ' checked' : ''}> <label for="c-xmas">${esc(T('calendar.xmas'))}</label></span></div>
<div class="actions"><button type="button" class="primary" data-act="save-holidays">${esc(T('common.save'))}</button></div></section>
<section class="card" id="calendar-seasons" data-help="page.automation.calendar"><h2>${esc(T('calendar.seasons'))}</h2>
${fold('calendar.seasonsFold', `<p class="hint">${esc(T('calendar.seasonsHint'))}</p><div class="fgrid">${['spring', 'summer', 'autumn', 'winter'].map(month).join('')}</div>
<div class="actions"><button type="button" class="primary" data-act="save-seasons">${esc(T('common.save'))}</button></div>`, lang)}</section>
<script type="module" src="/static/calendar.mjs"></script>`,
  });
};

// path -> render({groups,...}, lang); later slices add their pages here
const migratePage = (_deps, lang) => {
  const T = (k, p) => i18n.t(lang, k, p);
  return shell({
    title: T('migrate.title'), lede: T('migrate.lede'), lang, active: '/migrate',
    body: `<section class="card" id="migrate-rules" data-help="page.system.migrate"><h2>${esc(T('migrate.rules.heading'))}</h2>
<p>${esc(T('migrate.rules.intro'))}</p>
<div class="actions"><button type="button" id="import-legacy">${esc(T('migrate.rules.pick'))}</button><input type="file" id="import-legacy-file" accept=".db,.sqlite,.json,application/json,application/vnd.sqlite3,application/x-sqlite3" multiple hidden></div>
<p class="hint">${esc(T('migrate.rules.files'))}</p>
<progress id="import-progress" hidden></progress></section>
<section id="legacy-settings" class="card" data-help="page.system.migrate" hidden aria-live="polite"></section>
<section id="legacy-report" class="card" data-help="page.system.migrate" hidden aria-live="polite"></section>
<script type="module" src="/static/migrate.mjs"></script>`,
  });
};

const GUIDE_FILES = ['docs/modules.md', 'lib/modules/package.js', 'lib/modules/builtin/sigenergy/manifest.json', 'lib/modules/builtin/sigenergy/module.js', 'lib/modules/builtin/shelly/module.js', 'lib/connectors/contract.js', 'lib/core/registry.js', 'lib/core/arbiter.js', 'lib/connectors/shelly/ShellyConnector.js', 'test/shelly-test.js', 'index.js', 'lib/web/admin.js'];

// Guide only: nothing is installed, uploaded or executed here (GET only, see createCorePages).
const integrationsPage = (_deps, lang) => {
  const T = (k, p) => i18n.t(lang, k, p);
  const hb = (id) => helpButton(id, T('shell.help'));
  return shell({
    title: T('integrations.title'), lede: T('integrations.lede'), lang, active: '/integration-guide',
    status: { level: 'info', text: T('integrations.status') },
    body: `<section class="card" id="ig-what" data-help="page.devices.integrations"><h2>${esc(T('integrations.what.heading'))}</h2>
<p>${esc(T('integrations.what.body'))}</p></section>
<section class="card" id="ig-steps" data-help="integrations.guide"><h2>${esc(T('integrations.steps.heading'))}</h2>${hb('integrations.guide')}
<ol>${[1, 2, 3, 4].map((n) => `<li>${esc(T(`integrations.steps.${n}`))}</li>`).join('')}</ol></section>
<section class="card" id="ig-prompt" data-help="integrations.guide"><h2>${esc(T('integrations.prompt.heading'))}</h2>${hb('integrations.guide')}
<p class="hint">${esc(T('integrations.prompt.note'))}</p>
<pre id="ig-prompt-text">${esc(integrationPrompt())}</pre>
<div class="actions"><button type="button" id="ig-copy">${esc(T('integrations.prompt.copy'))}</button></div></section>
<section class="card" id="ig-files" data-help="integrations.guide">${fold('shell.advanced', `<p>${esc(T('integrations.files.intro'))}</p><ul>${GUIDE_FILES.map((f) => `<li><code>${esc(f)}</code></li>`).join('')}</ul>`, lang)}</section>
<script type="module" src="/static/integrations.mjs"></script>`,
  });
};

// /integrations: the module runtime (docs/modules.md). Static markup only; /static/modules.mjs fills it from GET /api/v1/modules (textContent only).
const modulesPage = (_deps, lang) => {
  const T = (k, p) => i18n.t(lang, k, p);
  const hb = (id) => helpButton(id, T('shell.help'));
  return shell({
    title: T('modules.title'), lede: T('modules.lede'), lang, active: '/integrations',
    body: `<section class="card" id="mod-list" data-help="page.devices.modules"><h2>${esc(T('modules.list.heading'))}</h2>${hb('page.devices.modules')}
<p class="hint">${esc(T('modules.list.intro'))}</p>
<div id="mod-items" aria-live="polite"></div></section>
<section class="card" id="mod-switch" data-help="modules.switch"><h2>${esc(T('modules.switch.heading'))}</h2>${hb('modules.switch')}
<p class="hint">${esc(T('modules.switch.intro'))}</p>
<div id="mod-switch-rows"></div></section>
<section class="card" id="mod-selfcheck" data-help="modules.selfcheck"><h2>${esc(T('modules.selfcheck.heading'))}</h2>${hb('modules.selfcheck')}
<p class="hint">${esc(T('modules.selfcheck.intro'))}</p>
<div class="actions"><button type="button" id="mod-run">${esc(T('modules.selfcheck.run'))}</button></div>
<div id="mod-check" aria-live="polite"></div></section>
<section class="card" id="mod-upload" data-help="modules.upload"><h2>${esc(T('modules.upload.heading'))}</h2>${hb('modules.upload')}
<p class="hint">${esc(T('modules.upload.intro'))}</p>
<div class="fgrid"><label class="field field-inline"><input type="checkbox" id="mod-uploads-on"> ${esc(T('modules.upload.switch'))}</label></div>
<div class="actions"><button type="button" id="mod-uploads-apply">${esc(T('modules.switch.apply'))}</button></div>
<div id="mod-upload-form" hidden><div class="fgrid"><label class="field"><span>${esc(T('modules.upload.file'))}</span><input type="file" id="mod-file" accept=".json,application/json"></label></div>
<div class="actions"><button type="button" id="mod-upload-go">${esc(T('modules.upload.go'))}</button></div></div>
<div id="mod-perm" aria-live="polite"></div></section>
<p id="msg" role="status" aria-live="polite"></p>
<script type="module" src="/static/modules.mjs"></script>`,
  });
};

// /integrations/<id>: one uploaded or bundled module. Static markup; /static/module-detail.mjs builds the settings form from the manifest fields (textContent only).
const moduleDetailPage = (_deps, lang) => {
  const T = (k, p) => i18n.t(lang, k, p);
  const hb = (id) => helpButton(id, T('shell.help'));
  return shell({
    title: T('modules.detail.title'), lede: T('modules.detail.lede'), lang, active: '/integrations',
    body: `<section class="card" id="md-head" data-help="modules.detail"><h2 id="md-name"></h2>${hb('modules.detail')}
<p class="hint" id="md-desc"></p><div id="md-facts"></div></section>
<section class="card" id="md-settings" data-help="modules.detail"><h2>${esc(T('modules.detail.settings'))}</h2>
<form id="md-form" class="fgrid" autocomplete="off"></form>
<div class="actions"><button type="button" id="md-save">${esc(T('common.save'))}</button></div></section>
<section class="card" id="md-status" data-help="modules.detail"><h2>${esc(T('modules.detail.status'))}</h2><div id="md-status-body"></div></section>
<section class="card" id="md-log" data-help="modules.detail"><h2>${esc(T('modules.log'))}</h2><pre id="md-log-text"></pre></section>
<p id="msg" role="status" aria-live="polite"></p>
<script type="module" src="/static/module-detail.mjs"></script>`,
  });
};

const PAGES = { '/integrations': modulesPage, '/integration-guide': integrationsPage, '/migrate': migratePage, '/groups': groupsPage, '/variables': variablesPage, '/schedules': schedulesPage, '/calendar': calendarPage };

function createCorePages({ registry, groups, variables, calendar, usage }) {
  const deps = { registry, groups, variables, calendar, usage };
  return async (req, res, { url }) => {
    const page = req.method === 'GET' ? (Object.hasOwn(PAGES, url) ? PAGES[url] : /^\/integrations\/[a-z][a-z0-9-]{1,30}$/.test(url) ? moduleDetailPage : null) : null;
    if (!page) return false;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(page(deps, i18n.household()));
    return true;
  };
}

module.exports = { createCorePages };
