'use strict';

const { shell, helpButton, fold, icon } = require('./adminShell');
const i18n = require('../core/i18n');
const { MAX } = require('../rules/schema');

const KINDS = ['time', 'astro', 'event', 'keypress', 'manual', 'webhook']; // trigger types with a name in the catalogue (rules.type.triggers.*)

// Look comes from the design system plus these .rd-* rules. ponytail: the editor card must stay overflow:visible or the sticky save bar breaks.
const CSS = `.err{color:var(--err);margin:0}[role=tablist] button[aria-selected=true]{font-weight:bold}
.rd-tools{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:0 0 10px}.rd-tools .rd-grow{flex:1}
.rd-tools h2{margin:0}.rd-tools input[type=search]{width:min(300px,100%)}#viewtabs{margin:0 0 12px}#viewtabs button{font-size:14px;min-height:36px;padding:4px 16px}.rd-backlink{display:inline-flex;align-items:center;justify-content:center;min-width:36px;min-height:36px;font-size:16px;text-decoration:none}.rd-view h2[tabindex]:focus{outline:none}.rd-view h2[tabindex]:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
.rd-list{padding:0;overflow:hidden}.rd-list .rd-q{padding:8px 10px;border-bottom:1px solid var(--line)}.rd-list .rd-q input{width:100%}
.rd-list table{margin:0}.rd-list td{padding:4px 10px;vertical-align:middle}.rd-list tr[hidden]{display:none}.rd-list td.rd-act{white-space:nowrap;text-align:right;width:1%}
.rd-list tr:hover td,.rd-list tr:focus-within td{background:var(--surf2)}
.rd-list .rd-run{opacity:.7;padding:1px 8px;min-height:32px;font-size:14px}.rd-list tr:hover .rd-run,.rd-list tr:focus-within .rd-run,.rd-list .rd-run:focus-visible{opacity:1}
.rd-list [role=switch]{min-height:32px;padding:0;border:0;background:none;font-size:14px}
@media (pointer:coarse){.rd-list .rd-run{opacity:1}.rd-list [role=switch],.rd-list .rd-run{min-height:44px}}
.rd-name{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.rd-name button[data-act=edit],.rd-name button[data-act=view]{border:0;background:none;padding:0;min-height:0;text-align:left;font-weight:600;font-size:14px;border-radius:0}
.rd-tag{font-size:13px;background:var(--surf2);border-radius:999px;padding:0 7px}
.statusdot.on{background:var(--ok)}.statusdot.off{background:var(--line-strong)}.statusdot.broken{background:var(--err)}
.rd-empty{padding:12px 14px;margin:0}
.rd-editor{padding:0;overflow:visible}.rd-editor>*{margin-left:12px;margin-right:12px}
.rd-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:0;padding:8px 12px;border-bottom:1px solid var(--line);position:sticky;top:0;z-index:6;background:var(--surf);border-radius:14px 14px 0 0}.rd-head .rd-grow{flex:1}.rd-head h2{margin:0;font-size:16px}
@media (min-width:901px){.rd-head{top:64px}} /* ponytail: 64px = height of the sticky section bar; read it from the DOM if that bar changes */
.rd-state{font-size:13px;font-weight:600;border-radius:999px;padding:1px 9px;background:var(--surf2)}.rd-state.dirty{background:var(--warn-tint);color:var(--warn)}.rd-state.saved{background:var(--ok-tint);color:var(--ok)}
#editing{margin-top:6px;margin-bottom:0;font-size:13px;color:var(--mute)}#editing:empty{display:none}#rd-summary{margin-top:4px;margin-bottom:0;flex-direction:column;gap:0;font-size:13px}#rd-summary:empty{display:none}
.rd-vars{margin-top:0;margin-bottom:0;font-size:13px}.rd-vars>summary{font-weight:600;color:var(--mute)}.rd-vars .varstrip{min-width:0;gap:4px;flex-wrap:wrap;margin-top:4px}.rd-vars .varchip{flex:none;font-size:13px;padding:1px 4px 1px 9px;gap:5px}
.rd-vars summary{cursor:pointer;color:var(--mute)}.rd-vars .rd-varadd{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:6px}
#errors:empty{display:none}#errors{padding:6px 10px;font-size:14px}#errors p,#errors ul{margin:2px 0}
.rd-badge{border-radius:999px;padding:2px 10px;font-size:13px}.rd-badge.fire{background:var(--ok-tint);color:var(--ok)}.rd-badge.nofire{background:var(--surf2);color:var(--mute)}
.rd-trace{list-style:none;padding:0;margin:8px 0}.rd-holds{margin:6px 0;padding-left:18px;color:var(--warn);font-size:13px}
.rd-text{margin:0 0 4px;font-size:13px;color:var(--mute)}
#sim-ai-table td,#tests-table td{vertical-align:top}.rd-pass{color:var(--ok);font-weight:600}.rd-fail{color:var(--err);font-weight:600}.rd-mismatch{color:var(--warn);font-size:13px}#rd-findings{list-style:none;padding:0;margin:0}#rd-findings li{padding:6px 0;border-top:1px solid var(--line)}.rd-sev-risk{color:var(--err);font-weight:600}.rd-sev-warn{color:var(--warn);font-weight:600}tr.rd-explain td{background:var(--surf2)}.rd-explain-box{margin-top:6px}
[role=tablist]{display:flex;gap:2px;margin-top:8px;margin-bottom:0;border-bottom:1px solid var(--line)}[role=tablist] button{min-height:36px;padding:2px 12px;border:0;border-bottom:2px solid transparent;border-radius:6px 6px 0 0;background:none;font-size:14px;font-weight:500}[role=tablist] button[aria-selected=true]{border-bottom-color:var(--focus);font-weight:700}
@media (pointer:coarse){[role=tablist] button{min-height:44px}}
#form-root{min-width:0;border:0;padding:0;margin:8px 12px 0}.rd-metarow{display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center}.rd-metarow>.rd-in-text{flex:1 1 260px}.rd-metarow>.rd-in-text input{flex:1;min-width:0}
.rd-more{flex:1 1 100%}.rd-more .rd-fields{margin-top:6px}.rd-h{margin:10px 0 4px;font-size:13px;text-transform:uppercase;letter-spacing:.05em;color:var(--mute)}.rd-h .rd-hint{text-transform:none;letter-spacing:0;font-weight:400}
.rd-hint{margin-left:8px;font-weight:400;color:var(--mute);font-size:13px}.rd-badd{margin:8px 0}
.rd-blk{border:1px solid var(--line);border-radius:8px;margin:8px 0;overflow:hidden}.rd-flat{margin:0}.rd-flat .rd-blk{margin:8px 0 0}.rd-flat .branchbody{gap:0 8px}.rd-flat .branchbody>.col+.col{border-left:1px solid var(--line)}
.rd-editor .branchbody{grid-template-columns:repeat(auto-fit,minmax(min(100%,max(520px,calc(50% - 1px))),1fr));gap:1px;background:var(--line)}.rd-editor .branchbody>.col{background:var(--surf)}.rd-editor .branchbody>.col+.col{border-left:0}
.rd-flat .branchbody{background:none;gap:8px}.rd-flat .branchbody>.col{background:none}.rd-flat .branchbody>.col+.col{border-left:1px solid var(--line)}
.rd-editor .subhead{padding:4px 10px;font-size:13px;text-transform:uppercase;letter-spacing:.04em}.rd-editor .col.when .subhead{background:var(--surf2);color:var(--text2)}.rd-editor .subhead .rd-hint{text-transform:none;letter-spacing:0}
.rd-editor .rowfoot{padding:6px 10px;gap:8px}.rd-editor .empty{padding:6px 10px;text-align:left;font-size:13px}
.rd-link{background:none;border:0;color:var(--focus);text-decoration:underline;font-weight:500;padding:0 4px}
.rd-editor .itemrow,.rd-editor .col .itemrow{grid-template-columns:auto minmax(0,1fr) auto;align-items:start;padding:6px 10px;gap:6px 8px}
.rd-editor .itemrow .n select{width:auto;min-width:52px}.rd-body{min-width:0;display:flex;flex-wrap:wrap;align-items:flex-start;gap:4px 12px}.rd-type{font-weight:600;font-size:14px;flex:none;min-width:60px;padding-top:6px}
.rd-body>.rd-text,.rd-body>.err,.rd-body>pre,.rd-body>.rd-adv,.rd-body>.rd-group{flex:1 1 100%}.rd-body>.err:empty{display:none}
.rd-fields{display:flex;flex-wrap:wrap;gap:4px 12px;align-items:center;flex:1 1 0;min-width:0}.rd-f{display:inline-flex;flex-wrap:wrap;align-items:center;gap:4px 6px}.rd-f>label,.rd-f>span:first-child{font-size:14px;color:var(--mute)}.rd-f .err:empty{display:none}
.rd-ops{display:flex;gap:2px;flex-wrap:nowrap;justify-content:flex-end}.rd-op{min-width:28px;padding:1px 6px!important;min-height:28px!important;border-radius:6px!important;font-weight:500!important;border-color:transparent!important;background:none!important;color:var(--mute)}.rd-op:hover:not(:disabled){background:var(--surf2)!important;color:var(--text)}
@media (pointer:coarse){.rd-op{min-height:44px!important;min-width:44px}}
.rd-adv{margin-top:2px}.rd-adv summary,.rd-more summary{cursor:pointer;font-size:13px;color:var(--mute)}
.rd-group{margin:4px 0 0;border-left:2px solid var(--line2);background:var(--surf2);border-radius:0 8px 8px 0}.rd-group>.rd-text{padding:4px 8px 0}.rd-group>select{margin:4px 8px}
.rd-pick{min-width:140px;max-width:100%;text-align:left}.rd-preset{font-size:13px;padding:1px 7px!important;min-height:28px!important;margin-left:2px}
.rd-now,.rd-unit,.rd-hold{font-family:ui-monospace,monospace;font-size:13px;border-radius:999px;padding:0 7px}
.rd-now{background:var(--info-tint);color:var(--focus)}.rd-unit{color:var(--mute)}.rd-hold{background:var(--warn-tint);color:var(--warn)}.rd-now:empty,.rd-hold:empty{display:none}
.rd-bname{display:inline-flex;align-items:center;gap:4px;font-size:14px;color:var(--mute);margin:0;padding:0}.rd-bname input{width:120px}
.rd-editor .branch{box-shadow:none;margin:0}.rd-editor .branch-head{padding:4px 10px;gap:6px 8px}.rd-editor .branch-head button{min-height:32px;padding:0 8px;font-size:14px}.rd-editor .branch-head h4{font-size:14px;min-width:120px}
.rd-editor .cascade{height:16px;margin:0 0 0 18px;padding-left:10px;font-size:13px}
.rd-warn{color:var(--warn);margin:0;padding:3px 10px;font-size:13px}.rd-warn:empty{display:none}
.branch .err,.rd-flat>.err{padding:0 10px}.branch .err:empty,.rd-flat>.err:empty{display:none}.rd-editor .col .rowfoot select{max-width:100%}
.ac .branch-head .no,.ac .col.if .subhead .tag,.ac .col.then .subhead .tag,.ac .branch.otherwise .branch-head .no{color:var(--inv-text)}
.rd-editor .itemrow .n,.rd-editor .subhead .tag,.rd-editor .branch-head .no,.ac .varchip b{font-size:13px}
@media (max-width:600px){.rd-editor .itemrow,.rd-editor .col .itemrow{grid-template-columns:minmax(0,1fr) auto}.rd-editor .itemrow>.n{display:none}.rd-flat .branchbody{grid-template-columns:minmax(0,1fr)}.rd-type{flex:1 1 100%;padding-top:0}.rd-fields{flex:1 1 100%}}`;

// All user text goes through esc(); the editor module only ever uses textContent. The editor itself is /static/rules-editor.mjs.
// Texts come from the catalogue (rules.ui.*) in the page language; the help buttons point at existing topics (docs/automation.md).
function rulesPage({ rules, variables, userPort = 0, userHttps = false, lang = i18n.household() }, esc) {
  const T = (k, p) => i18n.t(lang, k, p);
  const E = (k, p) => esc(T(k, p));
  const help = (id) => helpButton(id, T('shell.help'));
  const branchesOf = (r) => (Array.isArray(r.branches) && r.branches.length ? r.branches : [{ actions: r.actions || [] }]);
  const rows = rules.map((r) => {
    const triggers = Array.isArray(r.triggers) ? r.triggers : [];
    const kinds = [...new Set(triggers.map((t) => (KINDS.includes(t && t.type) ? T(`rules.type.triggers.${t.type}`) : T('rules.ui.kindOther'))))].join(' · ');
    const noAction = !branchesOf(r).some((b) => b && Array.isArray(b.actions) && b.actions.length);
    const iss = r.issues && typeof r.issues.count === 'number' ? r.issues : null;
    // chip: validator issues first (server count), then a rule without action; without issues data (older callers) the old three-way text
    const chipText = iss && iss.count > 0 ? T(iss.code === 'device' ? 'rules.ui.iss.device' : iss.code === 'variable' ? 'rules.ui.iss.variable' : 'rules.ui.iss.open', { n: iss.count })
      : !triggers.length ? T('rules.ui.incompleteTrigger') : noAction ? T('rules.ui.incompleteAction')
      : !iss && Array.isArray(r.importNotes) && r.importNotes.some((x) => x && x.level === 'attention') ? T('rules.ui.importAttention')
      : iss && iss.notes > 0 ? T('rules.ui.iss.notes', { n: iss.notes }) : '';
    const broken = iss ? iss.count > 0 : Boolean(chipText);
    const act = r.managedBy ? 'view' : 'edit';
    const state = T(r.enabled ? 'rules.ui.stateOn' : 'rules.ui.stateOff');
    return `<tr data-id="${esc(r.id)}" data-name="${esc(r.name)}" data-cat="${esc(r.category || '')}" data-enabled="${r.enabled ? 1 : 0}" data-pos="${esc(r.position ?? '')}" data-fired="${esc(r.lastFired || '')}">
<td><div class="rd-name"><span class="statusdot ${broken ? 'broken' : r.enabled ? 'on' : 'off'}" aria-hidden="true"></span><button type="button" data-act="${act}" aria-label="${esc(T(r.managedBy ? 'rules.ui.view' : 'rules.ui.edit', { name: r.name }))}">${esc(r.name)}</button>${r.category ? ` <span class="rd-tag rd-cat">${esc(r.category)}</span>` : ''}${r.managedBy ? ` <em>${E('rules.ui.managed')}</em>` : ''}<span class="sr-only">${esc(kinds)}</span></div></td>
<td class="rd-iss">${chipText ? `<span class="rd-inc${iss && iss.count > 0 ? ' bad' : ''}" title="${esc(chipText)}">${esc(chipText)}</span>` : ''}</td>
<td class="rd-when"><span class="fired" data-ts="${esc(r.lastFired || '')}"></span></td>
<td class="rd-act">${r.managedBy ? `<span>${esc(state)}</span>` : `<button type="button" role="switch" aria-pressed="${r.enabled}" aria-label="${E('rules.ui.enabledAria', { name: r.name })}" data-act="enable"><span class="rd-sw" aria-hidden="true"></span></button>`}
<button type="button" class="rd-run" data-act="run" aria-label="${E('rules.ui.runAria', { name: r.name })}" title="${E('rules.ui.runNow')}">${icon('play')}</button>${r.managedBy ? '' : ` <a class="rd-toapp" href="/panels?addRule=${encodeURIComponent(r.id)}" aria-label="${E('rules.ui.toAppAria')}">${E('rules.ui.toApp')}</a>`}${r.managedBy ? ` <button type="button" data-act="convert" aria-label="${E('rules.ui.convertAria', { name: r.name })}">${E('rules.ui.convert')}</button>` : ''}</td></tr>`;
  }).join('\n');
  const chip = (v) => `<span class="varchip" title="${E('rules.ui.varChipTip', { name: v.name, value: v.value })}">${esc(v.name)} <b>${esc(v.value)}</b></span>`;
  const cats = [...new Set(rules.map((r) => r.category).filter(Boolean))];
  // ponytail: filter only when some rule has a category; value '__none__' = rules without one
  const catFilter = cats.length ? `<div class="field rd-sort"><label class="sr-only" for="rd-cat">${E('rules.ui.cat')}</label><select id="rd-cat"><option value="">${E('rules.ui.catAll')}</option>${[...cats].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true })).map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('')}${rules.some((r) => !r.category) ? `<option value="__none__">${E('rules.ui.catNone')}</option>` : ''}</select></div>` : '';
  const legacy = `<button type="button" id="import-legacy">${E('rules.ui.importLegacy')}</button><input type="file" id="import-legacy-file" accept="application/json,.json" hidden>`;
  const actions = `<button type="button" id="import">${icon('upload')}<span class="rd-lbl">${E('rules.ui.importJson')}</span></button><input type="file" id="import-file" accept="application/json,.json" hidden>${fold('rules.ui.more', legacy, lang)}<button type="button" id="new" class="primary">${icon('plus')}<span class="rd-lbl">${E('rules.ui.newRule')}</span></button>`;
  const th = (k) => `<th>${E(k)}</th>`;
  return shell({ title: T('rules.ui.title'), active: '/rules', lang, lede: '', css: CSS, actions, bodyAttrs: `data-port="${esc(userPort)}" data-https="${userHttps}"`, body: `
<p id="msg" role="status" aria-live="polite"></p>
<div role="tablist" id="viewtabs" aria-label="${E('rules.ui.viewsAria')}">
<button type="button" role="tab" id="vtab-list" aria-selected="true" aria-controls="view-list">${E('rules.ui.tab.list')}</button>
<button type="button" role="tab" id="vtab-editor" aria-selected="false" aria-controls="view-editor" tabindex="-1">${E('rules.ui.tab.editor')}</button>
<button type="button" role="tab" id="vtab-sim" aria-selected="false" aria-controls="view-sim" tabindex="-1">${E('rules.ui.tab.sim')}</button>
<button type="button" role="tab" id="vtab-log" aria-selected="false" aria-controls="view-log" tabindex="-1">${E('rules.ui.tab.log')}</button>
</div>
<datalist id="rd-categories">${cats.map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
<datalist id="rd-kelvin"><option value="2700"><option value="3000"><option value="4000"><option value="5000"><option value="6500"></datalist>
<div role="tabpanel" id="view-list" class="rd-view" aria-labelledby="vtab-list">
<h2 id="list-h" tabindex="-1" class="sr-only">${E('rules.ui.allRules')}</h2>
<div class="rd-tools"><label class="sr-only" for="rd-q">${E('rules.ui.search')}</label><input type="search" id="rd-q" placeholder="${E('rules.ui.search')}">${catFilter}${rules.length > 1 ? `<div class="field rd-sort"><label class="sr-only" for="rd-sort">${E('rules.ui.sort')}</label><select id="rd-sort">${['position', 'name', 'lastFired', 'enabled', 'category'].map((k) => `<option value="${k}">${E('rules.ui.sortBy.' + k)}</option>`).join('')}</select></div><button type="button" id="rd-dir" aria-pressed="false" aria-label="${E('rules.ui.sortAsc')}" title="${E('rules.ui.sortAsc')}">↑</button>` : ''}<span class="rd-grow"></span><span id="rd-count" class="rd-count" aria-live="polite">${E('rules.ui.countOf', { shown: rules.length, total: rules.length })}</span></div>
<section class="card rd-list" data-help="rules.how" aria-label="${E('rules.ui.rulesAria')}">
${rules.length ? `<table id="rules" aria-label="${E('rules.ui.rulesAria')}"><tbody>
${rows}
</tbody></table>` : `<div class="rd-empty"><p>${E('rules.ui.emptyList')} ${E('rules.ui.emptyExample')}</p><p class="rd-tools"><button type="button" id="empty-new" class="primary">${E('rules.ui.newRule')}</button><a href="/ai">${E('rules.ui.aiDrafts')}</a></p></div>`}
</section>
</div>
<div role="tabpanel" id="view-editor" class="rd-view" aria-labelledby="vtab-editor" hidden>
<section id="rd-empty" class="card" data-help="rules.how"><h2 id="rd-empty-h" tabindex="-1">${E('rules.ui.pickOrNew')}</h2><p class="rd-text">${E('rules.ui.pickHint')}</p><p class="rd-tools"><button type="button" id="rd-empty-list">${E('rules.ui.openList')}</button><button type="button" id="rd-empty-new" class="primary">${E('rules.ui.newRule')}</button></p></section>
<section class="card rd-editor" id="rd-card" data-help="rules.conditions" aria-label="${E('rules.ui.editorAria')}" hidden>
<div class="rd-head" data-sec="meta"><a href="/rules" id="rd-back" class="rd-backlink" aria-label="${E('rules.ui.allRules')}" title="${E('rules.ui.allRules')}">←</a><h2 id="rd-title" class="sr-only" tabindex="-1">${E('rules.ui.newRule')}</h2><label class="sr-only" for="f-name">${E('rules.f.ruleName')}</label><input id="f-name" data-key="name" class="rd-hname" type="text" maxlength="${MAX.name}"><label class="sr-only" for="f-category">${E('rules.f.category')}</label><input id="f-category" data-key="category" class="rd-hcat" type="text" list="rd-categories" maxlength="${MAX.name}" placeholder="${E('rules.f.category')}"><span id="rd-state" class="rd-state">${E('rules.ui.state.new')}</span><button type="button" id="rd-pchip" class="rd-chip bad" hidden></button><button type="button" id="rd-wchip" class="rd-chip warn" hidden></button><span class="rd-grow"></span><button type="button" id="undo" aria-label="${E('rules.ui.undoAria')}" disabled>↶</button><button type="button" id="redo" aria-label="${E('rules.ui.redoAria')}" disabled>↷</button><button type="button" id="simulate">${icon('play')}<span class="rd-lbl">${E('rules.ui.simulate')}</span></button><button type="button" id="save" class="primary">${icon('check')}<span class="rd-lbl">${E('rules.ui.save')}</span></button><button type="button" id="cancel">${E('rules.ui.cancel')}</button><details class="rd-menu" id="rd-menu"><summary aria-label="${E('rules.ui.moreActions')}" title="${E('rules.ui.moreActions')}">⋯</summary><div class="rd-menu-list"><button type="button" id="run">${E('rules.ui.runNow')}</button><button type="button" id="dup">${E('rules.ui.dup')}</button><button type="button" id="export">${E('rules.ui.export')}</button><button type="button" id="delete">${E('rules.ui.delete')}</button><button type="button" id="review" hidden>${E('rules.ui.review')}</button></div></details>${help('rules.conditions')}</div>
<p id="editing"></p>
<div class="rd-folds">
<details class="rd-sumfold"><summary>${E('rules.ui.summary')}</summary><div id="rd-summary" class="learned" aria-live="polite"></div></details>
<details class="rd-vars"><summary>${E('rules.ui.variables')} (<span id="rd-varcount">${variables.length}</span>)</summary><p class="hint">${E('rules.ui.varHelp')}</p><div class="varstrip" id="rd-varstrip">${variables.length ? variables.map(chip).join('\n') : ''}</div>
<details><summary>${E('rules.ui.varNew')}</summary>
<div class="rd-varadd"><label for="rv-name">${E('rules.ui.varNewLabel')}</label><input id="rv-name" type="text" maxlength="60" placeholder="${E('rules.ui.varName')}"><label class="sr-only" for="rv-type">${E('rules.ui.varType')}</label><select id="rv-type"><option value="boolean">${E('rules.o.varType.boolean')}</option><option value="number">${E('rules.o.varType.number')}</option><option value="string">${E('rules.o.varType.string')}</option></select><label class="sr-only" for="rv-value">${E('rules.ui.varStart')}</label><input id="rv-value" type="text" placeholder="${E('rules.ui.varStart')}"><button type="button" id="rv-add">${E('rules.ui.varAdd')}</button></div></details></details>
</div>
<div role="tablist" id="tablist" aria-label="${E('rules.ui.editorTabsAria')}">
<button type="button" role="tab" id="tab-form" aria-selected="true" aria-controls="panel-form">${E('rules.ui.tab.form')}</button>
<button type="button" role="tab" id="tab-json" aria-selected="false" aria-controls="panel-json" tabindex="-1">${E('rules.ui.tab.json')}</button>
</div>
<div role="tabpanel" id="panel-form" aria-labelledby="tab-form"><div id="form"></div></div>
<div role="tabpanel" id="panel-json" aria-labelledby="tab-json" hidden>
<p><label for="json">${E('rules.ui.jsonLabel')}</label></p>
<textarea id="json" rows="16" cols="80" spellcheck="false"></textarea>
</div>
<div id="errors" role="alert" tabindex="-1" class="rd-ibar"></div>
<section id="rd-review" class="fsec" hidden aria-live="polite"><h3>${E('rules.ui.aiReview')}</h3><p class="hint">${E('rules.ui.aiHint')}</p><ul id="rd-findings"></ul></section>
</section>
</div>
<div role="tabpanel" id="view-sim" class="rd-view" aria-labelledby="vtab-sim" hidden>
<section id="sim-empty" class="card" data-help="rules.testrun"><h2 id="sim-empty-h" tabindex="-1">${E('rules.ui.pickOrNew')}</h2><p class="rd-text">${E('rules.ui.simHint')}</p><p class="rd-tools"><button type="button" id="sim-empty-list">${E('rules.ui.openList')}</button></p></section>
<section id="sim-card" class="card" data-help="rules.testrun" hidden><div class="rd-tools"><h2 id="sim-title" tabindex="-1">${E('rules.ui.tab.sim')}</h2><span id="sim-rule" class="rd-state"></span><span class="rd-grow"></span><button type="button" id="sim-back">${E('rules.ui.backEditor')}</button>${help('rules.testrun')}</div><div id="sim"></div>
<section id="sim-ai" class="fsec" hidden><h3>${E('rules.ui.aiTest')}</h3><p id="sim-ai-hint" class="hint"></p>
<div class="fgrid"><div class="field"><label for="sim-ai-n">${E('rules.ui.scenarios')}</label><input id="sim-ai-n" type="number" min="1" max="10" value="6"></div></div>
<div class="actions"><button type="button" id="sim-ai-go" class="primary">${E('rules.ui.aiTest')}</button><button type="button" id="sim-ai-sum" disabled>${E('rules.ui.aiSum')}</button><button type="button" id="sim-ai-save" disabled>${E('rules.ui.aiSave')}</button></div>
<div class="tablewrap"><table id="sim-ai-table" hidden><thead><tr>${th('rules.ui.th.save')}${th('rules.ui.th.scenario')}${th('rules.ui.th.inputs')}${th('rules.ui.th.aiExpected')}${th('rules.ui.th.simResult')}${th('rules.ui.th.why')}</tr></thead><tbody></tbody></table></div>
<ul id="sim-ai-rejected" class="hint"></ul>
<div id="sim-ai-summary" aria-live="polite"></div></section>
<section id="sim-tests" class="fsec"><h3>${E('rules.ui.tests')}</h3><p id="sim-tests-hint" class="hint">${E('rules.ui.testsHint')}</p>
<div class="fgrid cols2"><div class="field"><label for="tests-name">${E('rules.ui.testsName')}</label><input id="tests-name" type="text" maxlength="80"></div>
<div class="field"><label for="tests-expect">${E('rules.ui.expected')}</label><select id="tests-expect"><option value="">${E('rules.ui.expNow')}</option><option value="fire">${E('rules.ui.expFire')}</option><option value="nofire">${E('rules.ui.expNoFire')}</option></select></div></div>
<div class="actions"><button type="button" id="tests-save">${E('rules.ui.testsSave')}</button><button type="button" id="tests-run">${E('rules.ui.testsRun')}</button></div>
<div class="tablewrap"><table id="tests-table"><thead><tr>${th('rules.ui.th.testName')}${th('rules.ui.expected')}${th('rules.ui.th.lastRun')}<th><span class="sr-only">${E('rules.ui.th.actions')}</span></th></tr></thead><tbody></tbody></table></div>
<p id="tests-empty" class="empty" hidden>${E('rules.ui.testsEmpty')}</p></section></section>
</div>
<div role="tabpanel" id="view-log" class="rd-view" aria-labelledby="vtab-log" hidden>
<section class="card" data-help="rules.log"><div class="rd-tools"><h2 id="log-h" tabindex="-1">${E('rules.ui.ruleLog')}</h2><span class="rd-grow"></span>${help('rules.log')}</div>
<p><input type="checkbox" id="log-only"> <label for="log-only">${E('rules.ui.logOnly')}</label></p>
<table><thead><tr>${th('rules.ui.th.time')}${th('rules.ui.th.rule')}${th('rules.ui.th.result')}${th('rules.ui.th.message')}${th('rules.ui.th.detail')}<th><span class="sr-only">${E('rules.ui.th.explain')}</span></th></tr></thead><tbody id="log"></tbody></table></section>
</div>
<script type="module" src="/static/rules-editor.mjs"></script>` });
}

module.exports = { rulesPage };
