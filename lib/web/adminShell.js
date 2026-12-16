'use strict';

// One layout for every admin page: navy rail + content, status bar filled by /static/shell.mjs.
// Needs only fs, path, homematic-tools and core/i18n so any page module can require it without cycles.
const fs = require('fs');
const path = require('path');
const { designSystem } = require('homematic-tools');
const i18n = require('../core/i18n');
const { logoSvg } = require('./appIcon');

// Inlined on every page (the login page is served before /static is reachable).
const ADMIN_CSS = fs.readFileSync(path.join(__dirname, 'admin-static', 'admin.css'), 'utf8');

const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// Real routes only. group = catalogue key (nav.<group>), item = [href, label key nav.<area>.<page>, {advanced}|{sub}?]. Pages that do not exist yet stay out.
// A label key keeps its old area name when the page moves to another group (help entries hang on it). sub = heading key shell.<sub> inside a group.
const connection = { sub: 'connections' };
const evaluation = { sub: 'evaluations' };
const NAV = [
  { group: 'home', icon: 'home', items: [['/', 'nav.home.overview'], ['/log', 'nav.home.log']] },
  { group: 'energy', icon: 'chart', items: [['/dashboards/energy', 'nav.energy.dashboardsEnergy'], ['/dashboards/costs', 'nav.energy.dashboardsCosts'], ['/dashboards/climate', 'nav.energy.dashboardsClimate'], ['/dashboards/weather', 'nav.energy.dashboardsWeather'], ['/history', 'nav.energy.history', evaluation], ['/energy-costs', 'nav.energy.costs', evaluation], ['/mail-reports', 'nav.energy.reports', evaluation]] },
  { group: 'devices', icon: 'devices', items: [['/devices', 'nav.devices.all'], ['/groups', 'nav.devices.groups'], ['/hm', 'nav.devices.locks'], ['/hcu', 'nav.system.hcu', connection], ['/shelly', 'nav.devices.add', connection], ['/hue', 'nav.devices.hue', connection], ['/sigenergy', 'nav.devices.solar', connection], ['/ecowitt', 'nav.weather.stations', connection], ['/wunderground', 'nav.weather.wunderground', connection], ['/presence', 'nav.people.presence'], ['/integrations', 'nav.devices.modules', { advanced: true }], ['/integration-guide', 'nav.devices.integrations', { advanced: true }]] },
  { group: 'house', icon: 'gear', items: [['/house', 'nav.house.overview'], ['/tariffs', 'nav.house.tariffs'], ['/calendar', 'nav.automation.calendar'], ['/forecast', 'nav.weather.forecast'], ['/recording', 'nav.energy.storage']] },
  { group: 'automation', icon: 'automation', items: [['/rules', 'nav.automation.rules'], ['/quick', 'nav.automation.quick'], ['/lighting', 'nav.automation.lighting'], ['/keys', 'nav.automation.keys'], ['/dashboards/manager', 'nav.automation.manager'], ['/starter-ideas', 'nav.automation.ideas'], ['/ai', 'nav.automation.ai'], ['/variables', 'nav.automation.variables', { advanced: true }], ['/schedules', 'nav.automation.schedules', { advanced: true }]] },
  { group: 'climate', icon: 'heat', items: [['/climate', 'nav.climate.heating'], ['/shading', 'nav.climate.shading'], ['/sunvent', 'nav.climate.sunvent'], ['/ventilation', 'nav.climate.ventilation'], ['/warnings', 'nav.weather.warnings']] },
  { group: 'people', icon: 'people', items: [['/people', 'nav.people.users'], ['/panels', 'nav.people.panels'], ['/channels', 'nav.people.channels'], ['/push', 'nav.people.push']] },
  { group: 'system', icon: 'system', items: [['/password', 'nav.system.password'], ['/system', 'nav.system.backups'], ['/tls', 'nav.system.tls'], ['/external', 'nav.system.external'], ['/ai-settings', 'nav.system.ai'], ['/about', 'nav.system.about'], ['/setup', 'nav.system.setup', { advanced: true }], ['/migrate', 'nav.system.migrate', { advanced: true }]] },
];

const LEVEL_ICON = { ok: 'check', warn: 'warn', err: 'error', info: 'info' };
// title and lede are plain text and escaped here. bodyAttrs, css and body are RAW: the caller has already escaped any user text in them.
// actions is RAW HTML shown right of the heading (page-level buttons). status {level,text} and help (data-help key) are optional.
function shell({ title, active = '', lede = '', status = null, help = '', css = '', bodyAttrs = '', body = '', actions = '', nav = true, lang = i18n.household() }) {
  const T = (k, p) => esc(i18n.t(lang, k, p));
  const gi = NAV.findIndex((g) => g.items.some((i) => i[0] === active));
  const cur = gi >= 0 ? NAV[gi] : null;
  const link = ([href, key]) => `<li><a class="navitem${href === active ? ' on' : ''}" href="${href}"${href === active ? ' aria-current="page"' : ''}>${T(key)}</a></li>`;
  const grp = (g, i) => {
    const kind = (x) => (x[2] ? x[2].sub || 'advanced' : '');
    const kinds = [...new Set(g.items.map(kind))];
    const block = (k) => {
      const list = (label) => `<ul aria-labelledby="${label}">${g.items.filter((x) => kind(x) === k).map(link).join('')}</ul>`;
      return k ? `<p class="sub" id="ac-${k}-${i}">${T(`shell.${k}`)}</p>${list(`ac-${k}-${i}`)}` : list(`ac-g-${i}`);
    };
    return `<div class="grpbox${g === cur ? ' cur' : ''}"><p class="grp" id="ac-g-${i}">${T(`nav.${g.group}`)}</p>${kinds.map(block).join('')}</div>`;
  };
  const sections = nav ? `<nav id="ac-sections" class="ac-sections" aria-label="${T('shell.sections')}">${NAV.map((g) => `<a class="sec${g === cur ? ' on' : ''}" href="${g.items[0][0]}"${g === cur ? ' aria-current="true"' : ''}>${icon(g.icon)}<span>${T(`nav.${g.group}`)}</span></a>`).join('')}</nav>\n` : '';
  const rail = nav ? `<header class="ac-top"><button type="button" data-shell="menu" aria-controls="ac-rail" aria-expanded="false">${T('shell.menu')}</button><span class="ac-top-title">${esc(title)}</span></header>
${sections}<div class="shell"><aside class="rail${cur ? '' : ' all'}" id="ac-rail">
<div class="rail-brand">${logoSvg(28)}<span>1 Controller</span></div><div class="rail-sub">Admin</div>
<div class="ac-search"><input type="search" id="ac-search" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="ac-search-list" autocomplete="off" spellcheck="false" enterkeyhint="go" aria-label="${T('shell.search')}" placeholder="${T('shell.searchPlaceholder')}"><div id="ac-search-list" role="listbox" aria-label="${T('shell.searchResults')}" hidden></div></div>
<nav aria-label="${T('shell.pages')}">
${NAV.map(grp).join('\n')}
</nav>
<div class="railfoot"><button type="button" data-shell="theme">${T('shell.theme')}</button> <select id="ac-lang" data-shell="lang" aria-label="${T('shell.language')}">${i18n.LANGS.map((l) => `<option value="${l}"${l === lang ? ' selected' : ''}>${T(`lang.${l}`)}</option>`).join('')}</select> <a id="ac-help-link" href="/help">${T('shell.help')}</a> <a id="ac-logout" href="/logout" hidden>${T('shell.signout')}</a> <a id="ac-userapp" hidden>${T('shell.userapp')}</a></div>
</aside>` : '<div class="shell">';
  const pageItem = cur && cur.items.find((i) => i[0] === active);
  const helpKey = help || (pageItem ? `page.${pageItem[1].replace(/^nav\./, '')}` : 'page.unknown');
  const st = status && status.text ? `<p class="ac-status ${esc(status.level || 'info')}">${icon(LEVEL_ICON[status.level] || 'info')}<span>${esc(status.text)}</span></p>` : '';
  const head = `${nav ? '' : `<p class="ac-brand">${logoSvg(48)}<span>1 Controller</span></p>`}<h1>${esc(title)}</h1>${nav ? helpButton(helpKey, i18n.t(lang, 'shell.help')) : ''}${lede ? `<p class="lede">${esc(lede)}</p>` : ''}${st}`;
  return `<!doctype html><html lang="${esc(lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" type="image/svg+xml" href="/icon.svg"><link rel="icon" type="image/png" href="/icon.png"><title>${esc(title)} - 1 Controller</title>${nav ? '<script src="/static/theme.mjs"></script>' : ''}
<style>${designSystem.DESIGN_SYSTEM_CSS}${ADMIN_CSS}${css}</style></head><body class="ac"${bodyAttrs ? ` ${bodyAttrs}` : ''}>
<a class="ac-skip" href="#main">${T('shell.skip')}</a>
${rail}
<main id="main" class="ac-main" tabindex="-1">
${nav ? `<section id="ac-bar" class="ac-bar" aria-label="${T('shell.status')}"></section>\n` : ''}<header class="ac-head${actions ? ' ac-head-row' : ''}">${head}${actions ? `<div class="ac-head-actions">${actions}</div>` : ''}</header>
${body}
</main></div>
${nav ? '<script type="module" src="/static/shell.mjs"></script>' : ''}
</body></html>`;
}

// Server-side copy of the shared icon set (lib/web/app/icons.mjs is JSON in an ES module, same trick as lib/core/i18n.js).
const ICON_PATHS = JSON.parse(require('node:fs').readFileSync(require('node:path').join(__dirname, 'app', 'icons.mjs'), 'utf8').trim().replace(/^export default /, '').replace(/;$/, ''));
const icon = (name) => (Object.hasOwn(ICON_PATHS, name)
  ? `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="${ICON_PATHS[name]}"/></svg>`
  : '');

// Small pure helpers for pages (later slices). Text params are already translated strings; html params are RAW (caller escaped).
const helpButton = (id, label) => `<button type="button" class="ac-help" data-help="${esc(id)}" aria-label="${esc(label)}">?</button>`;
const fold = (label, html, lang = i18n.household()) => `<details class="ac-adv"><summary>${esc(i18n.t(lang, label))}</summary>${html}</details>`;
const needsSetup = ({ ok, what, href, lang = i18n.household() }) => (ok ? '' : `<p class="ac-needs">${icon('info')}<a href="${esc(href)}">${esc(i18n.t(lang, 'shell.needsSetup', { what }))}</a></p>`);
const emptyState = ({ what, action }) => `<div class="ac-empty"><p>${esc(what)}</p>${action ? `<a class="ac-empty-action" href="${esc(action.href)}">${esc(action.label)}</a>` : ''}</div>`;
function whoCanSee({ id, value = 'household', guests = true, adminValue = 'admins', lang = i18n.household() }) {
  const o = (v, k, dis) => `<option value="${esc(v)}"${v === value ? ' selected' : ''}${dis ? ' disabled' : ''}>${esc(i18n.t(lang, k))}</option>`;
  return `<select id="${esc(id)}">${o('household', 'shell.who.household')}${o('everyone', 'shell.who.everyone', guests === false)}${o(adminValue, 'shell.who.admins')}</select>`;
}
const field = (label, controlHtml, hint = '') => `<label class="field"><span>${esc(label)}</span>${controlHtml}${hint ? `<span class="hint">${esc(hint)}</span>` : ''}</label>`;

// Shared "create as device in the HCU" card; logic in /static/hcu-publish.mjs (GET/PUT /api/v1/hcu/publish).
// ponytail: one shared card per page; a column in each device table if the owner wants it inline
function hcuPublishCard({ connector, help, lang = i18n.household() }) {
  const T = (k) => esc(i18n.t(lang, k));
  return `<section class="card" id="hcu-publish" data-connector="${esc(connector)}" data-help="${esc(help)}"><h2>${T('hcuPublish.heading')}</h2>${helpButton(help, i18n.t(lang, 'shell.help'))}<p class="hint">${T('hcuPublish.intro')}</p><p class="hint">${T(`hcuPublish.note.${connector}`)}</p><p class="hint">${T('hcuPublish.remove')}</p><div class="fgrid"><p class="field field-inline span-all"><input type="checkbox" id="hcu-pub-on"> <label for="hcu-pub-on">${T('hcuPublish.main')}</label></p></div><div id="hcu-pub-body"></div><p class="hint" id="hcu-pub-msg" role="status" aria-live="polite"></p><p class="hint">${T('hcuPublish.loop')}</p></section><script type="module" src="/static/hcu-publish.mjs"></script>`;
}

module.exports = { shell, esc, icon, NAV, ADMIN_CSS, helpButton, fold, needsSetup, emptyState, whoCanSee, field, hcuPublishCard };
