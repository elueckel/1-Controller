'use strict';

const { shell, esc, helpButton } = require('./adminShell');
const i18n = require('../core/i18n');
const { currentStep } = require('./adminHealth');

// The interactive parts are built by /static/setup.mjs (createElement only); it fills every [data-step=<id>] box on the page.

function setupPage({ steps = [], status = {}, lang = i18n.household() } = {}) {
  const T = (k, p) => i18n.t(lang, k, p);
  const required = steps.filter((s) => !s.optional);
  const done = required.filter((s) => s.done).length;
  const current = currentStep(steps);
  const li = (s, i) => {
    const k = `setup.${s.extra ? 'more' : 'step'}.${s.id}`;
    const known = T(`${k}.title`) !== `${k}.title`;
    const [title, help] = known ? [T(`${k}.title`), T(`${k}.help`)] : [s.label, ''];
    const badge = s.done ? ['ok', 'setup.badge.done'] : s.skipped ? ['info', 'setup.badge.skipped'] : ['info', s.optional ? 'setup.badge.optional' : 'setup.badge.todo'];
    return `<li id="${esc(s.id)}" data-done="${s.done}" data-skipped="${Boolean(s.skipped)}" class="card${s.id === current ? ' ac-step-current' : ''}"${s.id === current ? ' aria-current="step"' : ''}>
<h2>${i + 1}. ${esc(title)} <span class="badge ${badge[0]}">${esc(T(badge[1]))}</span></h2>
<p>${esc(help)}</p><p class="hint">${esc(s.detail || '')}</p><div data-step="${esc(s.id)}"></div></li>`;
  };
  const list = (group) => group.map(li).join('\n');
  return shell({
    title: T('setup.title'),
    lang,
    active: '/setup',
    lede: T('setup.lede'),
    bodyAttrs: `data-hcu="${status.hm && status.hm.connected ? 'connected' : status.hm && status.hm.waitingForToken ? 'waiting' : 'offline'}"`,
    body: `<p id="msg" role="status" aria-live="polite"></p>
<section class="card"><p><strong>${esc(T('setup.progress', { done, total: required.length }))}</strong> ${helpButton('page.system.setup', T('shell.help'))}</p><progress max="${required.length}" value="${done}" aria-label="${esc(T('setup.progressLabel'))}"></progress></section>
<h2>${esc(T('setup.groupCore'))}</h2>
<ol class="ac-steps">
${list(steps.filter((s) => !s.extra))}
</ol>
<h2>${esc(T('setup.groupMore'))}</h2>
<ol class="ac-steps">
${list(steps.filter((s) => s.extra))}
</ol>
<script type="module" src="/static/setup.mjs"></script>`,
  });
}

// Stand-alone page for the admin password: the same step box setup.mjs fills on /setup.
function passwordPage({ lang = i18n.household() } = {}) {
  const T = (k) => i18n.t(lang, k);
  return shell({
    title: T('nav.system.password'),
    active: '/password',
    lang,
    lede: T('setup.password.lede'),
    body: `<p id="msg" role="status" aria-live="polite"></p>
<section class="card"><p>${esc(T('setup.step.password.help'))} ${helpButton('password.admin', T('shell.help'))}</p><div data-step="password"></div></section>
<script type="module" src="/static/setup.mjs"></script>`,
  });
}

module.exports = { setupPage, passwordPage };
