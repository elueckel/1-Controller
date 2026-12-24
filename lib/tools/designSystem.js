'use strict';

// The "Leitstand Designsystem" shared across the plugin family's embedded web
// UIs: CSS custom-property tokens (colors, fonts, radius, shadow) plus every
// component class built on them (.card, .btn, .badge, .chip, the .rail nav,
// .itemrow/.rulerow list rows, etc). Extracted verbatim from Advanced Rules'
// lib/webui/render.js, the newest and reference implementation of this
// stylesheet (light theme) -- the other plugins currently still ship an
// older, darker theme and are meant to switch to this one. Pure CSS: no
// plugin name, route, or other identity string appears in it, so nothing
// here needs to be a parameter.
//
// Usage: `<style>${DESIGN_SYSTEM_CSS}</style>` inside a plugin's own
// layout()/page shell -- this module owns only the stylesheet text, not the
// HTML shell around it (nav items, page title, etc stay plugin-specific).

const DESIGN_SYSTEM_CSS = `
:root{
  --ink:#0B1520; --paper:#F6F5F2; --surface:#FFFFFF;
  --accent:#00ADD7; --accent-ink:#00495A; --accent-tint:#E3F6FB; --accent-tint-2:#CDEFF7;
  --muted:#63707B; --line:rgba(11,21,32,.12); --line-strong:rgba(11,21,32,.20);
  --ok:#1F8A57; --ok-tint:#E3F5EA; --warn:#9A6B0A; --warn-tint:#FBF0D8;
  --err:#C4433D; --err-tint:#FBE7E5;
  --shadow: 0 1px 2px rgba(11,21,32,.04), 0 6px 16px rgba(11,21,32,.06);
  --radius: 10px;
  --font-display:'Sora',system-ui,-apple-system,sans-serif;
  --font-body:'IBM Plex Sans',system-ui,-apple-system,sans-serif;
  --font-mono:'IBM Plex Mono',ui-monospace,'SF Mono',Consolas,monospace;
}
*{box-sizing:border-box}
body{margin:0; background:var(--paper); color:var(--ink); font-family:var(--font-body);
  font-size:14px; line-height:1.6; -webkit-font-smoothing:antialiased; overflow-x:hidden}
h1,h2,h3{font-family:var(--font-display); text-wrap:balance; margin:0}
code,.mono{font-family:var(--font-mono); font-variant-numeric:tabular-nums}
a{color:var(--accent-ink)}
::selection{background:var(--accent-tint-2)}
:focus-visible{outline:2px solid var(--accent); outline-offset:2px; border-radius:4px}
p{margin:0 0 12px} p:last-child{margin-bottom:0}
form{margin:0}

.kpi{background:var(--surface); border:1px solid var(--line); border-radius:var(--radius); padding:16px 17px; box-shadow:var(--shadow)}
.kpi-label{font-size:11.5px; color:var(--muted); text-transform:uppercase; letter-spacing:.05em}
.kpi-value{font-family:var(--font-mono); font-size:26px; margin:7px 0 4px; font-weight:500}
.kpi-sub{font-size:12px}
.kpi-sub.ok{color:var(--ok)} .kpi-sub.warn{color:var(--warn)} .kpi-sub.muted{color:var(--muted)}

.card{background:var(--surface); border:1px solid var(--line); border-radius:var(--radius); box-shadow:var(--shadow); overflow:hidden}
.card-head{display:flex; align-items:center; gap:10px; padding:13px 18px; border-bottom:1px solid var(--line); background:linear-gradient(var(--paper),var(--surface)); flex-wrap:wrap}
.card-head h3{font-size:13px; font-weight:600; flex:1; font-family:var(--font-body)}
.card-body{padding:18px}
.logrow{display:grid; grid-template-columns:96px 1fr 96px; gap:10px; align-items:start; padding:10px 18px; font-size:12.5px; border-bottom:1px solid var(--line)}
.logrow:last-child{border-bottom:0}
.logrow time{font-family:var(--font-mono); color:var(--muted)}

.badge{justify-self:end; font-size:11px; font-weight:600; padding:2px 9px; border-radius:999px; white-space:nowrap}
.badge.ok{background:var(--ok-tint); color:var(--ok)}
.badge.warn{background:var(--warn-tint); color:var(--warn)}
.badge.err{background:var(--err-tint); color:var(--err)}
.badge.info{background:var(--accent-tint); color:var(--accent-ink)}
.chip{font-size:11px; font-weight:600; padding:3px 11px; border-radius:999px; display:inline-block}
.chip.aktiv{background:var(--ok-tint); color:var(--ok)}
.chip.info{background:var(--accent-tint); color:var(--accent-ink)}
.chip.warn{background:var(--warn-tint); color:var(--warn)}

.statusdot{width:8px;height:8px;border-radius:50%;flex:none; display:inline-block}
.statusdot.aktiv{background:var(--ok)}
.statusdot.lernt{background:var(--warn)}
.statusdot.neu{background:transparent; border:1.5px solid var(--line-strong)}

.btn{font-family:var(--font-body); font-weight:600; font-size:13px; padding:9px 18px; border-radius:8px;
  border:1px solid transparent; cursor:pointer; line-height:1.2}
/* a.btn must look identical to button.btn - links keep their underline and
   link colour otherwise, which reads as a broken button */
a.btn{text-decoration:none; display:inline-flex; align-items:center; justify-content:center; color:var(--ink)}
a.btn.btn-primary{color:#fff}
.btn-primary{background:var(--accent); color:#fff}
.btn-primary:hover{background:var(--accent-ink)}
.btn-ghost{background:transparent; border-color:var(--line-strong); color:var(--ink)}
.btn-ghost:hover{background:var(--paper)}
.btn-danger{background:transparent; border-color:var(--err-tint); color:var(--err)}
.btn-danger:hover{background:var(--err-tint)}
.btn-row{display:flex; gap:10px; flex-wrap:wrap}
.btn-sm{font-size:12px; padding:5px 11px; border-radius:7px}
.savebar{position:sticky; bottom:0; z-index:5; background:var(--surface);
  border-top:1px solid var(--line); box-shadow:0 -6px 16px rgba(11,21,32,.06);
  margin:0 -36px -70px; padding:14px 36px 24px}
@media (max-width:900px){
  .savebar{margin:0 -16px -60px; padding:12px 16px 20px}
}

.fieldset{border:1px solid var(--line); border-radius:var(--radius); padding:16px 18px; display:flex; flex-direction:column; gap:13px; background:var(--surface)}
.fieldset-label{font-size:12px; text-transform:uppercase; letter-spacing:.05em; color:var(--muted); font-weight:600}
.fieldgrid{display:grid; grid-template-columns:repeat(3,1fr); gap:14px}
.field label{display:block; font-size:12px; color:var(--muted); margin-bottom:5px}
.field .input{width:100%}

/* #42: one row per lock, three fixed columns - a .fieldgrid stacks name+chip,
   PIN input and checkbox on top of each other inside one grid cell, so a
   longer device name (more wrapped lines) pushes that lock's PIN/checkbox
   down relative to a lock with a short name. A row component aligns them
   by column instead, independent of name length. */
.lockrow{display:grid; grid-template-columns:1fr 140px 140px; gap:14px; align-items:center; padding:11px 0; border-bottom:1px solid var(--line)}
.lockrow:last-child{border-bottom:0}
.lockrow .name{font-size:13px}

.switch-demo{display:flex; align-items:center; gap:10px}
.switch{width:34px; height:19px; border-radius:999px; background:var(--line-strong); position:relative; flex:none; appearance:none; margin:0; cursor:pointer}
.switch::after{content:""; position:absolute; top:2px; left:2px; width:15px; height:15px; border-radius:50%; background:#fff; box-shadow:0 1px 2px rgba(0,0,0,.25)}
.switch:checked{background:var(--accent)}
.switch:checked::after{left:17px}

.dropzone{border:1.5px dashed var(--line-strong); border-radius:7px; padding:16px; font-size:12.5px; color:var(--muted); text-align:center}
.learned{display:flex; gap:8px; font-size:12px; color:var(--accent-ink); background:var(--accent-tint); border-radius:7px; padding:9px 11px}
.learned.warn{color:var(--warn); background:var(--warn-tint)}
.learned.err{color:var(--err); background:var(--err-tint)}
.learned.ok{color:var(--ok); background:var(--ok-tint)}

table.map{width:100%; border-collapse:collapse; font-size:12.5px}
table.map th, table.map td{text-align:left; padding:8px 10px; border-bottom:1px solid var(--line); vertical-align:top}
table.map th{font-size:11px; text-transform:uppercase; letter-spacing:.04em; color:var(--muted); font-weight:600}
table.map td code{background:var(--accent-tint); color:var(--accent-ink); padding:1px 6px; border-radius:4px; font-size:11.5px}

.eyebrow{font-size:11px; font-weight:600; text-transform:uppercase; letter-spacing:.08em; color:var(--accent-ink); margin-bottom:8px}
.snippet{background:#0B1520; color:#CDEFF7; border-radius:8px; padding:12px 14px; font-family:var(--font-mono);
  font-size:11.5px; overflow-x:auto; white-space:pre-wrap; line-height:1.6}

/* --- module layer: app shell, rows, pickers, trace --- */
.shell{display:flex; min-height:100vh; max-width:1240px; margin:0 auto; background:var(--surface)}
.rail{width:224px; flex:none; background:var(--paper); border-right:1px solid var(--line);
  padding:22px 14px 30px; position:sticky; top:0; align-self:flex-start; height:100vh; overflow-y:auto}
.rail-brand{font-family:var(--font-display); font-weight:700; font-size:16px; padding:0 10px}
.rail-sub{font-size:11.5px; color:var(--muted); padding:0 10px; margin-bottom:20px}
.navitem{display:block; font-size:13px; font-weight:500; color:var(--ink); text-decoration:none;
  padding:8px 12px; border-radius:8px; border-left:2px solid transparent; margin-bottom:2px}
.navitem:hover{background:var(--accent-tint); color:var(--accent-ink)}
.navitem.on{background:var(--accent-tint); color:var(--accent-ink); border-left-color:var(--accent); font-weight:600}
.rail .grp{font-size:10.5px; text-transform:uppercase; letter-spacing:.06em; color:var(--muted); margin:18px 0 5px 12px}
.railfoot{margin-top:22px; padding:10px 12px; border-top:1px solid var(--line); font-size:11px; color:var(--muted)}
.railfoot .mono{font-size:11px}

main{flex:1; min-width:0; padding:30px 36px 70px}
.page > header{margin-bottom:20px}
.page > header h2{font-size:22px; font-weight:600}
.page > header .lede{color:var(--muted); font-size:13.5px; max-width:64ch; margin-top:4px}
.stack{display:flex; flex-direction:column; gap:16px}
.kpis{display:grid; grid-template-columns:repeat(3,1fr); gap:14px}

.input{border:1px solid var(--line-strong); border-radius:7px; height:34px; padding:0 10px;
  font-family:var(--font-mono); font-size:12.5px; background:#fff; color:var(--ink); max-width:100%}
textarea.input{height:auto; padding:8px 10px; font-family:var(--font-body); width:100%}
select.input{appearance:none; cursor:pointer; padding-right:26px;
  background-image:linear-gradient(45deg,transparent 50%,var(--muted) 50%),linear-gradient(135deg,var(--muted) 50%,transparent 50%);
  background-position:calc(100% - 14px) 14px, calc(100% - 9px) 14px; background-size:5px 5px; background-repeat:no-repeat}
.inline{display:flex; gap:8px; flex-wrap:wrap; align-items:center}
.inline .sep{color:var(--muted); font-size:12px}
.grow{flex:1; min-width:160px}

.itemrow{display:grid; grid-template-columns:34px 1fr auto; gap:12px; align-items:center;
  padding:11px 18px; border-bottom:1px solid var(--line)}
.itemrow:last-of-type{border-bottom:0}
.itemrow .n{font-family:var(--font-mono); color:var(--accent-ink); font-weight:600; font-size:12px}
.itemrow .del{background:none; border:0; color:var(--muted); cursor:pointer; font-size:15px; padding:2px 8px; border-radius:6px; line-height:1}
.itemrow .del:hover{background:var(--err-tint); color:var(--err)}
.rowfoot{padding:12px 18px; background:var(--paper); border-top:1px solid var(--line); display:flex; gap:10px; flex-wrap:wrap; align-items:center}
.empty{padding:22px 18px; color:var(--muted); font-size:12.5px; text-align:center}

.sortbar{display:flex; gap:14px; flex-wrap:wrap; padding:9px 18px; background:var(--paper);
  border-bottom:1px solid var(--line); font-size:11.5px; text-transform:uppercase; letter-spacing:.03em}
.sortlink{color:var(--muted); text-decoration:none}
.sortlink:hover{color:var(--accent-ink)}
.sortlink.active{color:var(--accent-ink); font-weight:600}

/* #58: the Rules list has 5 sortable headers over a 6-column .rulerow (the
   status dot and button column carry no label). Giving .sortbar-rules the
   same grid-template-columns as .rulerow lines each header up with the data
   cell it actually describes, instead of drifting as an independent flexbox. */
.sortbar-rules{display:grid; grid-template-columns:14px 1fr 110px 132px 44px 252px; gap:12px}

.rulerow{display:grid; grid-template-columns:14px 1fr 110px 132px 44px 252px; gap:12px; align-items:center;
  padding:12px 18px; border-bottom:1px solid var(--line); font-size:13px}
.rulerow:last-child{border-bottom:0}
.rulerow .name{font-weight:500}
.rulerow .meta{font-size:11.5px; color:var(--muted)}
.rulerow .room{font-size:12px; color:var(--muted)}
.rulerow time{font-family:var(--font-mono); color:var(--muted); font-size:12px}
.rulerow .btn-row{flex-wrap:nowrap; justify-content:flex-end}

/* Non-Rules lists (Gruppen/Zeitprofile/Variablen) used an inline
   style="grid-template-columns:..." on .rulerow instead of a class, which
   defeated the @media(max-width:900px) mobile collapse below (an inline
   style always outranks a class rule). Named modifier classes restore the
   same mobile behaviour .rulerow already has. */
.rulerow-groups{grid-template-columns:14px 1fr 132px 44px 252px}
.rulerow-vars{grid-template-columns:14px 1fr 132px 96px 190px}

.trace{display:grid; grid-template-columns:82px 74px 1fr; gap:12px; align-items:baseline;
  padding:8px 18px; border-bottom:1px solid var(--line); font-size:12.5px}
.trace:last-child{border-bottom:0}
.trace .verdict{font-family:var(--font-mono); font-size:11px; font-weight:600}
.trace.pass .verdict{color:var(--ok)}
.trace.fail .verdict{color:var(--err)}
.trace.skip .verdict{color:var(--muted)}
.trace.sim .verdict{color:var(--accent-ink)}
.trace .scope{font-size:11px; color:var(--muted); text-transform:uppercase; letter-spacing:.04em}
.trace .fact{color:var(--muted); font-family:var(--font-mono); font-size:11.5px}
.trace.fail{background:var(--err-tint)}

.picker{border:1px solid var(--line); border-radius:var(--radius); background:var(--surface); overflow:hidden}
.pickbar{display:flex; gap:10px; flex-wrap:wrap; padding:12px 18px; border-bottom:1px solid var(--line); background:var(--paper); align-items:center}
.grouphead{font-size:11px; text-transform:uppercase; letter-spacing:.05em; color:var(--muted); font-weight:600; padding:9px 18px 4px; background:var(--surface)}
.pickitem{display:grid; grid-template-columns:1fr auto auto; gap:11px; align-items:center;
  padding:7px 18px; font-size:12.5px; border-bottom:1px solid var(--line)}
.pickitem:last-child{border-bottom:0}
.pickitem .dp{font-family:var(--font-mono); font-size:11px; color:var(--muted)}
.pickitem .now{font-family:var(--font-mono); font-size:11px; color:var(--accent-ink); background:var(--accent-tint); padding:1px 7px; border-radius:999px}

/* Farbe steht fuer die ROLLE, nicht fuer den Zweig: Bedingung cyan, Aktion
   gruen, SONST-Kopf bernstein. Jede Karte ist dadurch an derselben Stelle
   gleich eingefaerbt, der Anfang ist ohne Lesen zu finden. Eine eigene Farbe
   je Zweig waere ab dem fuenften Zweig wieder bedeutungslos. */
.branch{border:1px solid var(--line-strong); border-left:3px solid var(--accent);
  border-radius:var(--radius); background:var(--surface); overflow:hidden; box-shadow:var(--shadow)}
.branch.otherwise{border-left-color:var(--warn)}
.branch-head{display:flex; align-items:center; gap:10px; padding:10px 16px; flex-wrap:wrap;
  border-bottom:1px solid var(--line); background:var(--accent-tint)}
.branch.otherwise .branch-head{background:var(--warn-tint)}
.branch-head .no{font-family:var(--font-mono); font-weight:600; font-size:12px; letter-spacing:.04em;
  color:#fff; background:var(--accent); border-radius:999px; padding:2px 10px}
.branch.otherwise .branch-head .no{background:var(--warn); color:#fff}
.branch-head h4{font-size:12.5px; font-weight:500; margin:0; flex:1;
  font-family:var(--font-mono); color:var(--accent-ink)}
.branch.otherwise .branch-head h4{color:var(--warn)}

/* Links Bedingungen, rechts Aktionen. Beide Spalten haben ihren eigenen Fuss
   auf gleicher Hoehe - die Variablen-Zuweisung steht damit neben den Aktionen
   und nicht zwanzig Zeilen darunter. */
.branchbody{display:grid; grid-template-columns:1fr 1fr}
.col{display:flex; flex-direction:column; min-width:0}
.branchbody > .col + .col{border-left:1px solid var(--line)}
.col .rowfoot{margin-top:auto; padding:10px 16px}
.col .itemrow{padding:10px 16px; grid-template-columns:30px 1fr auto}
.col .empty{padding:18px 16px}
.col .inline{gap:6px}
.subhead{display:flex; align-items:center; gap:8px; padding:8px 16px 7px; font-size:12px;
  font-weight:600; border-bottom:1px solid var(--line)}
.subhead .tag{font-family:var(--font-mono); font-size:10.5px; letter-spacing:.04em;
  border-radius:4px; padding:1px 6px}
.col.if .subhead{background:var(--accent-tint); color:var(--accent-ink)}
.col.if .subhead .tag{background:var(--accent); color:#fff}
.col.then .subhead{background:var(--ok-tint); color:var(--ok)}
.col.then .subhead .tag{background:var(--ok); color:#fff}
.col.if .itemrow .n{color:var(--accent-ink)}
.col.then .itemrow .n{color:var(--ok)}
.addbar{display:flex; gap:8px; align-items:center; flex-wrap:wrap; width:100%}
.addbar select{flex:1; min-width:150px}

/* Die gestrichelte Leitung macht sichtbar, dass der naechste Zweig nur dran
   ist, wenn dieser nicht zutrifft. Die negativen Raender zehren die Luecke
   des .stack auf, sonst stuenden 50 px Leere um 30 px Linie. */
.cascade{height:34px; margin:-9px 0 -9px 20px; padding:0 0 0 16px; display:flex;
  align-items:center; border-left:2px dashed var(--line-strong); font-size:11.5px; color:var(--muted)}

/* Beim Bauen einer Regel will man wissen, womit man vergleicht. */
.varstrip{display:flex; gap:8px; flex-wrap:wrap; align-items:center}
.varchip{display:inline-flex; align-items:center; gap:7px; font-size:12px; font-weight:600;
  background:var(--warn-tint); color:var(--warn); border-radius:999px; padding:3px 5px 3px 12px}
.varchip b{font-family:var(--font-mono); font-weight:500; font-size:11.5px; color:var(--ink);
  background:#fff; border-radius:999px; padding:1px 9px}

details.faq{border-bottom:1px solid var(--line)}
details.faq:last-child{border-bottom:0}
details.faq > summary{padding:12px 18px; cursor:pointer; font-weight:500; font-size:13.5px; list-style:none; display:flex; gap:10px}
details.faq > summary::-webkit-details-marker{display:none}
details.faq > summary::before{content:"›"; color:var(--accent); font-weight:700}
details.faq[open] > summary::before{content:"⌄"}
details.faq .a{padding:0 18px 14px 32px; font-size:13px; color:var(--muted)}
details.faq .a code{background:var(--accent-tint); color:var(--accent-ink); padding:1px 5px; border-radius:4px; font-size:11.5px}

.login{max-width:380px; margin:12vh auto; padding:0 20px}
.login .card-body{display:flex; flex-direction:column; gap:14px}

/* Zwei Spalten brauchen Platz. Darunter untereinander - dann steht der Fuss
   der Bedingungen mitten in der Karte, was hier richtig ist. */
@media (max-width:1080px){
  .branchbody{grid-template-columns:1fr}
  .branchbody > .col + .col{border-left:0; border-top:1px solid var(--line)}
  .col .rowfoot{margin-top:0}
}
@media (max-width:900px){
  .shell{flex-direction:column}
  .rail{width:100%; height:auto; position:relative; border-right:0; border-bottom:1px solid var(--line);
    display:flex; gap:6px; overflow-x:auto; padding:12px 14px; -webkit-overflow-scrolling:touch}
  .rail::after{content:''; position:absolute; top:0; right:0; bottom:1px; width:28px; pointer-events:none;
    background:linear-gradient(to right, transparent, var(--paper))}
  .rail-brand,.rail-sub,.rail .grp,.railfoot{display:none}
  .navitem{white-space:nowrap; border-left:0; border-bottom:2px solid transparent; margin:0}
  .navitem.on{border-left-color:transparent; border-bottom-color:var(--accent)}
  main{padding:22px 16px 60px}
  .kpis{grid-template-columns:1fr}
  .fieldgrid{grid-template-columns:1fr}
  .lockrow{grid-template-columns:1fr; row-gap:8px}
  .itemrow{grid-template-columns:30px 1fr auto; padding:11px 14px}
  .sortbar-rules{display:flex; gap:14px}
  .rulerow,.rulerow-groups,.rulerow-vars{grid-template-columns:14px 1fr auto; row-gap:6px; padding:12px 14px}
  .rulerow time,.rulerow .switchcell,.rulerow .room,
  .rulerow-groups time,.rulerow-vars time{grid-column:2}
  /* Drei Knoepfe (Bearbeiten/Duplizieren/Loeschen) passen auf schmalen
     Fenstern nicht in eine Zeile - ohne Umbruch lief "Loeschen" ueber den
     Kartenrand hinaus und war nicht mehr klickbar. */
  .rulerow .btn-row,.rulerow-groups .btn-row,.rulerow-vars .btn-row{grid-column:1/-1; flex-wrap:wrap; justify-content:flex-start}
  .trace{grid-template-columns:74px 1fr; padding:8px 14px}
  .trace .scope{grid-column:2; grid-row:2}
  .logrow{grid-template-columns:70px 1fr; padding:10px 14px}
  .logrow .badge{grid-column:2; justify-self:start}
  .pickitem{grid-template-columns:1fr auto}
}
`;

module.exports = { DESIGN_SYSTEM_CSS };
