'use strict';

const { shell, whoCanSee, helpButton, emptyState, fold } = require('./adminShell');
const i18n = require('../core/i18n');
const { ICONS } = require('../panels/store');
const TILE_KINDS = ['shutter', 'heating', 'light', 'sensor', 'lock', 'scene', 'value']; // ponytail: same list as TILE_KINDS in panels-model.mjs; panels-page-test pins it
const POOL_KINDS = ['shutter', 'heating', 'light', 'sensor', 'lock']; // ponytail: same list as POOL_KINDS in panels-model.mjs (browser module); panels-editor-test pins it // ponytail: same list as POOL_KINDS in panels-model.mjs (browser module); panels-editor-test pins it


// Server-rendered shell; the browser module (/static/panels.mjs) renders only via textContent. Data is embedded as JSON with "<" escaped.
function panelsPage({ entities, rules, variables, automations = [], actions, userPort, userHttps = false, passkeyLocks = [], passkeyReady = false, counts = null, starter = [], view = 'pages', lang = i18n.household() }, esc) {
  const T = (k, p) => i18n.t(lang, k, p);
  const hb = (id) => helpButton(id, T('shell.help'));
  const rooms = [...new Set(entities.map((e) => e.room).filter(Boolean))].sort();
  const data = JSON.stringify({ entities, rules, variables, automations, actions, userPort, userHttps, passkeyLocks, passkeyReady }).replace(/</g, '\\u003c');
  const opts = (list) => list.map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join('');
  const status = counts && counts.published + counts.draft > 0
    ? { level: 'ok', text: T('panels.status.some', { pub: counts.published, draft: counts.draft }) }
    : { level: 'info', text: T('panels.status.none') };
  const part = (k, n) => (n ? i18n.tn(lang, `panels.starter.${k}`, n) : '');
  const roomLine = (p) => T('panels.starter.room', { room: p.name, parts: ['lights', 'shutters', 'heating', 'values'].map((k) => part(k, p.counts[k])).filter(Boolean).join(', ') });
  // only while nothing is visible in the app yet; the lines are server-rendered and escaped
  const starterCard = counts && counts.published === 0 && starter.length
    ? `<section class="card" id="panels-starter"><h2>${esc(T('panels.starter.heading'))}</h2>${hb('panels.starter')}
<p class="hint">${esc(T('panels.starter.intro'))}</p>
<ul>${starter.map((p) => `<li>${esc(roomLine(p))}</li>`).join('')}</ul>
<div class="actions"><button type="button" id="starter-create">${esc(T('panels.starter.create'))}</button></div>
<div class="field field-inline"><input type="checkbox" id="starter-hide"><label for="starter-hide">${esc(T('panels.starter.hide'))}</label></div></section>` : '';
  // /panels shows the pages panel, /people the people panel; the other one is rendered hidden (panels.mjs needs both element sets)
  // ponytail: role/id shape kept because panels-page-test pins `<div hidden role="tabpanel" id="panel-pages"`
  const panel = (k, html, hide) => `<div${hide ? ' hidden' : ''} role="tabpanel" id="panel-${k}" data-panel="${k}">\n${html}\n</div>`;
  const pagesTab = `${starterCard}
<section class="card" id="panels-card"><h2>${esc(T('panels.pages'))}</h2>${hb('page.people.panels')}
<div class="actions ptoolbar"><button type="button" id="newpanel">${esc(T('panels.new'))}</button> <button type="button" id="publishall" hidden>${esc(T('panels.publishAll'))}</button></div>
<div id="panels-empty">${emptyState({ what: T('panels.empty') })}</div>
<div id="ptabs" class="tabs" role="group" aria-label="${esc(T('panels.tabs'))}"></div></section>
<section class="card" id="editor" hidden><h2>${esc(T('panels.edit'))}</h2>${hb('panels.tiles')}
<div class="phead"><label class="sr-only" for="pname">${esc(T('panels.pname'))}</label><input id="pname" type="text"><p id="pstate" class="pstate"></p>
<details class="rd-menu" id="pmenu"><summary aria-label="${esc(T('panels.moreActions'))}" title="${esc(T('panels.moreActions'))}">⋯</summary><div class="rd-menu-list"><button type="button" id="pearlier">${esc(T('panels.pageEarlier'))}</button><button type="button" id="plater">${esc(T('panels.pageLater'))}</button><button type="button" id="pdelete" class="danger">${esc(T('panels.deletePage'))}</button></div></details></div>
<p id="publishhint" class="hint"></p>
<div class="peditor"><div class="pform">
<div class="fsec"><h3>${esc(T('panels.values'))}</h3><p class="hint">${esc(T('panels.valuesHint'))}</p><ol id="vlist" class="tlist"></ol>
<h3>${esc(T('panels.tiles'))}</h3>
<div id="tfilter" class="tfilter" hidden><div class="field"><label for="tfq">${esc(T('panels.filter.q'))}</label><input id="tfq" type="search"></div>
<div class="field"><label for="tfroom">${esc(T('panels.filter.room'))}</label><select id="tfroom">${opts([['', T('panels.allRooms')], ...rooms.map((r) => [r, r])])}</select></div>
<div class="field"><label for="tfkind">${esc(T('panels.filter.kind'))}</label><select id="tfkind">${opts([['', T('panels.allKinds')], ...TILE_KINDS.map((k) => [k, T(`panels.kind.${k}`)])])}</select></div>
<span id="tcount" class="hint" role="status"></span></div>
<ol id="tlist" class="tlist"></ol>
<div id="ttool" class="fgrid" hidden><span id="twho" class="hint span-all"></span>
<div class="field"><label for="mvto">${esc(T('panels.moveTo'))}</label><select id="mvto"></select></div>
<div class="actions plain"><button type="button" id="mvgo">${esc(T('panels.moveGo'))}</button></div></div>
<p id="plive" class="plive" role="status" aria-live="polite"></p>
<div class="actions plain"><button type="button" id="pickopen" aria-controls="picker" aria-expanded="false">${esc(T('panels.picker.open'))}</button> <button type="button" id="addspacer">${esc(T('panels.addSpacer'))}</button></div>
<p class="hint">${esc(T('panels.spacerHint'))}</p></div>
<section id="tedit" class="drawer" aria-labelledby="tedit-h" hidden><h3 id="tedit-h"></h3>
<div class="fgrid">
<div class="field"><label for="elabel">${esc(T('panels.label'))}</label><input id="elabel" type="text"></div>
<div class="field"><label for="esub">${esc(T('panels.sub'))}</label><input id="esub" type="text"></div>
<div class="field"><label for="eicon">${esc(T('panels.icon'))}</label><select id="eicon">${opts(ICONS.map((i) => [i, T(`panels.icon.${i}`)]))}</select></div>
<div class="field"><label for="evis">${esc(i18n.t(lang, 'who.label'))}</label>${whoCanSee({ id: 'evis', lang })}<span id="evishint" class="hint" hidden>${esc(i18n.t(lang, 'who.lockHint'))}</span></div>
<div class="field"><label for="esize">${esc(T('panels.size'))}</label><select id="esize">${opts([['', T('panels.size.auto')], ['half', T('panels.size.half')], ['full', T('panels.size.full')]])}</select><span class="hint">${esc(T('panels.sizeHint'))}</span></div></div>
<div id="eshutter" class="fsec" hidden></div>
<div id="eshow" class="fsec" hidden></div>
<div id="elockact" class="fsec" hidden><div class="fgrid"><div class="field span-all"><label for="elockactsel">${esc(T('panels.lockAct'))}</label><select id="elockactsel">${opts([['none', T('panels.lockAct.none')], ['toggle', T('panels.lockAct.toggle')]])}</select></div></div>
<p id="elockhint" class="hint" hidden>${esc(T('panels.lockAct.hint'))}</p>
<div id="elatch" class="fgrid" hidden><div class="field field-inline span-all"><input id="elatchon" type="checkbox"><label for="elatchon">${esc(T('panels.latch.on'))}</label></div>
<p class="hint span-all">${esc(T('panels.latch.hint'))}</p></div></div>
<div id="epasskey" class="fsec" hidden><div class="fgrid"><div class="field field-inline span-all"><input id="epasskeyon" type="checkbox"><label for="epasskeyon">${esc(T('panels.passkey.require'))}</label></div></div>
<p class="hint">${esc(T('panels.passkey.hint'))}</p></div>
<div id="escene" class="fsec" hidden><div class="fgrid"><div class="field field-inline span-all"><input id="esceneconfirm" type="checkbox"><label for="esceneconfirm">${esc(T('panels.scene.confirm'))}</label></div>
<div class="field field-inline span-all"><input id="escenepk" type="checkbox"><label for="escenepk">${esc(T('panels.scene.passkey'))}</label></div></div>
<p class="hint">${esc(T('panels.scene.confirmHint'))}</p><p class="hint">${esc(T('panels.scene.passkeyHint'))}</p><p id="escenepkforced" class="hint" hidden>${esc(T('panels.scene.passkeyForced'))}</p></div>
<p id="epasskeyhost" class="hint" hidden>${esc(T('panels.passkey.needsHost'))}</p>
<p id="epasskeynote" class="hint" hidden>${esc(T('panels.passkey.sceneNote'))}</p>
<p id="eerr" class="ferr" role="alert"></p>
<div class="actions end"><button type="button" id="ecancel">${esc(T('panels.editCancel'))}</button> <button type="button" id="eapply">${esc(T('panels.editApply'))}</button></div></section>
<div id="picker" class="drawer" hidden>
<div class="fsec pcard" id="pool-sec"><h3>${esc(T('panels.pool'))}</h3>
<div class="fgrid"><div class="field span2"><label for="poolq">${esc(T('panels.poolSearch'))}</label><input id="poolq" type="search"></div></div>
<span id="proom-l" class="hint">${esc(T('panels.rooms'))}</span>
<div id="proom" class="chips" role="group" aria-labelledby="proom-l">${[['', T('panels.allRooms')], ...rooms.map((r) => [r, r])].map(([r, n]) => `<button type="button" class="chip" data-room="${esc(r)}" aria-pressed="${r === '' ? 'true' : 'false'}">${esc(n)}</button>`).join('')}</div>
<span id="pkind-l" class="hint">${esc(T('panels.poolType'))}</span>
<div id="pkind" class="chips" role="group" aria-labelledby="pkind-l">${[['', T('panels.allKinds')], ...POOL_KINDS.map((k) => [k, T(`panels.kind.${k}`)])].map(([k, n]) => `<button type="button" class="chip" data-kind="${esc(k)}" aria-pressed="${k === '' ? 'true' : 'false'}">${esc(n)}</button>`).join('')}</div>
<ul id="pool" class="tlist pool" aria-label="${esc(T('panels.pool'))}"></ul>
<p class="hint">${esc(T('panels.poolHint'))}</p></div>
<div class="fsec pcard"><h3>${esc(T('panels.addTile'))}</h3>
<div class="fgrid"><div class="field span2"><label for="ttarget">${esc(T('panels.target'))}</label><select id="ttarget"></select><span id="tsummary" class="hint"></span></div></div>
${fold('panels.more', `<div class="fgrid">
<div class="field"><label for="tlabel">${esc(T('panels.label'))}</label><input id="tlabel" type="text"></div>
<div class="field"><label for="tsub">${esc(T('panels.sub'))}</label><input id="tsub" type="text"></div>
<div class="field"><label for="ticon">${esc(T('panels.icon'))}</label><select id="ticon">${opts(ICONS.map((i) => [i, T(`panels.icon.${i}`)]))}</select></div>
<div class="field"><label for="tvis">${esc(i18n.t(lang, 'who.label'))}</label>${whoCanSee({ id: 'tvis', lang })}<span id="tvishint" class="hint" hidden>${esc(i18n.t(lang, 'who.lockHint'))}</span></div>
<div id="actrow" class="field"><label for="taction">${esc(T('panels.action'))}</label><select id="taction"></select></div>
<div id="fixrow" class="contents"><div class="field span2"><label for="tvalue">${esc(T('panels.value'))}</label><input id="tvalue" type="text" size="8"><span class="hint">${esc(T('panels.valueHint'))}</span></div> <div class="field"><label for="ttilt">${esc(T('panels.tilt'))}</label><input id="ttilt" type="text" size="4"></div></div>
<div class="field"><label for="tplace">${esc(T('panels.addTo'))}</label><select id="tplace">${opts([['tiles', T('panels.tiles')], ['values', T('panels.placeValues')]])}</select></div>
</div>`, lang)}
<div class="actions"><button type="button" id="addtile">${esc(T('panels.add'))}</button></div></div></div>
<div id="errors" role="alert"></div>
<div class="actions savebar"><button type="button" id="save">${esc(T('panels.save'))}</button> <button type="button" id="publish" class="primary">${esc(T('panels.publish'))}</button> <button type="button" id="unpublish">${esc(T('panels.unpublish'))}</button>${hb('panels.publish')}</div></div>
<aside class="ppreview"><h3>${esc(T('panels.preview'))}</h3>
<div id="pview" class="chips" role="group" aria-label="${esc(T('panels.viewAs'))}">${['user', 'guest', 'admin'].map((r) => `<button type="button" class="chip" data-role="${r}" aria-pressed="${r === 'user' ? 'true' : 'false'}">${esc(T(`panels.role.${r}`))}</button>`).join('')}</div>
<div id="ppreview" class="phone" aria-hidden="true"></div>
${fold('panels.howto', `<p class="hint">${esc(T('panels.dndHint'))}</p><p class="hint">${esc(T('panels.previewHint'))}</p>`, lang)}</aside></div></section>
`;
  const peopleTab = `<section class="card" id="users-card" data-help="panels.people"><h2>${esc(T('panels.users'))}</h2>${hb('app.pin')}
<div id="users-empty" hidden>${emptyState({ what: T('panels.usersEmpty') })}</div>
<table id="users"><thead><tr><th>${esc(T('panels.colName'))}</th><th>${esc(T('panels.colRole'))}</th><th>PIN</th><th>${esc(T('panels.colSessions'))}</th><th>${esc(T('panels.colViews'))}</th><th>${esc(T('panels.colActions'))}</th></tr></thead><tbody></tbody></table>
<form id="adduser"><h3 class="zone-title">${esc(T('panels.addUser'))}</h3><div class="fgrid">
<div class="field"><label for="uname">${esc(T('panels.uname'))}</label><input id="uname" type="text"></div>
<div class="field"><label for="urole">${esc(T('panels.urole'))}</label><select id="urole">${opts(['user', 'admin', 'guest'].map((r) => [r, T(`panels.role.${r}`)]))}</select></div>
<div class="field"><label for="upin">${esc(T('panels.upin'))}</label><input id="upin" type="password" inputmode="numeric" autocomplete="new-password"></div>
<div class="actions plain"><button type="submit">${esc(T('panels.addUserBtn'))}</button></div></div></form>
<div id="usererrors" role="alert"></div></section>`;
  const open = `<span class="hint"><a id="userapp" href="#">${esc(T('panels.openApp'))}</a> <span id="userurl"></span></span>`;
  // ponytail: the /people view reuses this page (panels.mjs needs the pages elements, so that panel stays rendered but hidden); split into people.mjs once the Personen tab on /panels goes
  const people = view === 'people';
  return shell({ title: people ? T('people.title') : T('panels.title'), lede: people ? T('people.lede') : T('panels.lede'), status: people ? null : status, lang, active: people ? '/people' : '/panels', actions: open, body: `
<p id="msg" role="status" aria-live="polite"></p>
${panel('pages', pagesTab, people)}
${panel('people', peopleTab, !people)}
<script type="application/json" id="data">${data}</script>
<script type="module" src="/static/panels.mjs"></script>` });
}

module.exports = { panelsPage };
