'use strict';

// /help: the interactive part (search, topic list, full text) is built by /static/help-page.mjs; the glossary is plain HTML so it works without it.
const { shell, esc, NAV } = require('./adminShell');
const i18n = require('../core/i18n');

const cats = Object.fromEntries(i18n.LANGS.map((l) => [l, i18n.readModuleJson(`i18n-${l}.mjs`)]));

function helpPage({ lang = i18n.household() } = {}) {
  const T = (k, p) => esc(i18n.t(lang, k, p));
  const terms = Object.keys(cats[lang] || {}).filter((k) => /^glossary\.\w+\.term$/.test(k)).map((k) => k.slice(0, -5));
  // href -> section, in menu order; the topic list is grouped and sorted by it
  const groups = Object.fromEntries(NAV.flatMap((g) => g.items.map((i) => [i[0], g.group])));
  return shell({
    title: i18n.t(lang, 'help.title'),
    lang,
    active: '',
    help: 'page.help',
    lede: i18n.t(lang, 'help.lede'),
    body: `<p id="msg" role="status" aria-live="polite"></p>
<section class="card" id="ac-topics" data-groups="${esc(JSON.stringify(groups))}"><h2>${T('help.topics')}</h2>
<div class="fgrid"><div class="field span-all"><label for="ac-help-q">${T('help.search')}</label><input type="search" id="ac-help-q" placeholder="${T('help.searchPlaceholder')}" autocomplete="off"></div></div>
<div class="ac-helpgrid"><ul id="ac-help-list"></ul><article id="ac-help-detail" aria-live="polite"><p class="empty">${T('help.pick')}</p></article></div></section>
<section class="card" id="ac-glossary"><h2>${T('help.glossary')}</h2>
<dl>${terms.map((k) => `<dt>${T(`${k}.term`)}</dt><dd>${T(`${k}.def`)}</dd>`).join('')}</dl></section>
<script type="module" src="/static/help-page.mjs"></script>`,
  });
}

module.exports = { helpPage };
