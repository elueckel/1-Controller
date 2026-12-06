'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { Arbiter } = require('../lib/core/arbiter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { createAiRoutes } = require('../lib/web/aiApi');
const { build } = require('./ai-fixture');
const i18n = require('../lib/core/i18n');

// same logic as checkSource in i18n-pages-test.js (that file runs on require, so it cannot be imported): a text literal handed to a visible sink must be translated
const BRANDS = /\b(?:AI|API|HCU|HTTP|JSON|URL|PIN)\b/g;
const hasWords = (x) => /\p{L}{3,}/u.test(x.replace(BRANDS, ' ').replace(/https?:\/\/\S+/g, ' '));
function checkSource(file, src) {
  const s = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
  const Q = '([\'"`])((?:\\\\.|(?!\\1)[^\\\\])*)\\1';
  const sinks = [
    `textContent\\s*[:=]\\s*${Q}`, `\\bsay\\(\\s*${Q}`, `\\bel\\(\\s*['"][\\w-]+['"]\\s*,\\s*(?:\\{[^{}]*\\}|null|undefined)\\s*,\\s*${Q}`,
    `\\b(?:placeholder|title|aria-label)['"]?\\s*:\\s*${Q}`, `\\bconfirm\\(\\s*${Q}`,
  ];
  for (const re of sinks) for (const m of s.matchAll(new RegExp(re, 'g'))) if (hasWords(m[2].replace(/\$\{[^}]*\}/g, ' '))) assert.fail(`${file}: hard-coded text ${m[0].slice(0, 80)}`);
  // h(tag, attrs, 'literal') is this module's el(): scan it as well
  for (const m of s.matchAll(/\bh\(\s*['"][\w-]+['"]\s*,\s*(?:\{[^{}]*\}|null|undefined)\s*,\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g)) if (hasWords(m[2].replace(/\$\{[^}]*\}/g, ' '))) assert.fail(`${file}: hard-coded text ${m[0].slice(0, 80)}`);
}

(async () => {
  const { db, bus, registry, variables, drafts, ids } = build();
  registry.sync('hm', [{ deviceId: 'X', channelIndex: 1, field: 'on', capability: 'switch', name: '<img src=x onerror=alert(1)>', room: 'Bad', value: false }]);
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth: createAuth({ db }), captureFile: null, routes: [createAiRoutes({ drafts })] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = (method, p, obj, raw) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { 'Content-Type': 'application/json' } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: d.startsWith('{') || d.startsWith('[') ? JSON.parse(d) : d }));
    });
    r.on('error', reject);
    r.end(raw !== undefined ? raw : obj === undefined ? undefined : JSON.stringify(obj));
  });
  const A = '/api/v1/ai';
  const lamp = (await call('GET', `${A}/catalogue`)).body.entities.find((e) => e.name === 'Dimmer').a;
  const text = (extra) => JSON.stringify({ name: 'Dim it', triggers: [{ type: 'manual' }], branches: [{ conditions: [], actions: [{ type: 'dim', entityId: lamp, level: 30 }] }], ...extra });

  // page
  const page = await call('GET', '/ai');
  assert.strictEqual(page.status, 200);
  // German by default; was English text ('AI drafts', 'Run now'): the page is now catalogue text, so the pin is a catalogue lookup
  assert.ok(page.body.includes(i18n.t('de', 'ai.title')) && page.body.includes('/static/ai.mjs') && page.body.includes(i18n.t('de', 'rules.ui.runNow')));
  assert.ok(page.body.includes('<html lang="de"'));
  const INDEX = i18n.readModuleJson('help-index.mjs');
  const cats = { de: i18n.readModuleJson('i18n-de.mjs'), en: i18n.readModuleJson('i18n-en.mjs') };
  // layout (owner-approved re-pointing): /ai keeps drafts, requests, generate, paste, prompt; /ai-settings has provider, usage, chat, insights, catalogue, log; no fold on either; every card has a help button that resolves
  const checkLayout = (aiHtml, setHtml, lang) => {
    for (const h of [aiHtml, setHtml]) assert.ok(!h.includes('<details class="ac-adv">'), 'no Erweitert fold');
    for (const id of ['drafts-card', 'requests-card', 'generate', 'paste-card', 'prompt-card']) assert.ok(aiHtml.includes(`id="${id}"`) && !setHtml.includes(`id="${id}"`), `${id} on /ai`);
    for (const id of ['provider', 'usage-card', 'chat', 'insights', 'catalogue', 'audit-card']) assert.ok(setHtml.includes(`id="${id}"`) && !aiHtml.includes(`id="${id}"`), `${id} on /ai-settings`);
    const both = aiHtml + setHtml;
    for (const id of ['aien', 'aikey', 'aitest', 'chen', 'chlog', 'chskips', 'chvars', 'chrules', 'chcats', 'chusage', 'gbtn', 'insrun', 'drafts', 'requests', 'audit', 'view', 'qout']) assert.ok(both.includes(`id="${id}"`), `pinned id ${id}`);
    assert.ok(/id="aikey" type="password"/.test(setHtml), 'key field is a password field');
    const cardsOf = (h) => h.split('<section class="card"').slice(1);
    assert.strictEqual(cardsOf(aiHtml).length, 5, '5 cards on /ai');
    assert.strictEqual(cardsOf(setHtml).length, 6, '6 cards on /ai-settings');
    for (const c of [...cardsOf(aiHtml), ...cardsOf(setHtml)]) {
      const m = /data-help="([^"]*)"/.exec(c.split('</section>')[0]);
      assert.ok(m && INDEX[m[1]], `card without a resolving data-help: ${c.slice(0, 60)}`);
      for (const l of ['de', 'en']) assert.ok(cats[l][`help.${m[1]}.title`] && cats[l][`help.${m[1]}.long`], `help ${m[1]} in ${l}`);
    }
    for (const [pg, html] of [['/ai', aiHtml], ['/ai-settings', setHtml]]) for (const [id, e] of Object.entries(INDEX)) if (e.page === pg && e.anchor) assert.ok(html.includes(`id="${e.anchor}"`), `anchor ${e.anchor} of ${id}`);
    assert.ok(/href="\/ai-settings#provider"/.test(aiHtml), 'generate card links to /ai-settings#provider');
    for (const h of [aiHtml, setHtml]) {
      assert.ok(h.includes(i18n.t(lang, 'ai.status.off')), 'status in words while the provider is off');
      assert.ok(!/<script(?![^>]*\ssrc=)/.test(h), 'no inline script');
    }
    assert.ok(aiHtml.includes('href="/ai-settings"') && setHtml.includes('id="msg"'));
  };
  const setPage = await call('GET', '/ai-settings');
  assert.strictEqual(setPage.status, 200);
  checkLayout(page.body, setPage.body, 'de');
  i18n.setHousehold('en');
  const pageEn = await call('GET', '/ai');
  const setEn = await call('GET', '/ai-settings');
  i18n.setHousehold('de');
  assert.ok(pageEn.body.includes('<html lang="en"') && pageEn.body.includes(i18n.t('en', 'ai.drafts.h')) && !pageEn.body.includes(i18n.t('de', 'ai.drafts.h') + '</h2>'));
  assert.ok(setEn.body.includes('<html lang="en"') && setEn.body.includes(i18n.t('en', 'ai.prov.h')));
  checkLayout(pageEn.body, setEn.body, 'en');
  assert.ok(setPage.body.includes('&lt;img src=x onerror=alert(1)&gt;') && !setPage.body.includes('<img src=x') && !page.body.includes('<img src=x'), 'hostile name only escaped (catalogue list now on /ai-settings)');
  assert.ok((await call('GET', '/')).body.includes('href="/ai"'));
  assert.ok((await call('GET', '/')).body.includes('href="/ai-settings"'));
  const mod = await call('GET', '/static/ai.mjs');
  assert.strictEqual(mod.status, 200);
  assert.ok(mod.body.includes("location.replace('/ai-settings'"), 'old /ai#provider bookmarks are forwarded');

  // read routes
  const cat = await call('GET', `${A}/catalogue`);
  assert.strictEqual(cat.status, 200);
  assert.ok(!JSON.stringify(cat.body).includes(ids.sw));
  assert.deepStrictEqual(Object.keys((await call('GET', `${A}/schemas`)).body), ['rule', 'panel', 'zone']);
  const pr = await call('POST', `${A}/prompt`, { kind: 'rule', request: 'turn the lamp on at 7' });
  assert.strictEqual(pr.status, 200);
  assert.ok(pr.body.messages.length === 2 && pr.body.promptHash);
  assert.strictEqual((await call('POST', `${A}/prompt`, { kind: 'bogus', request: 'x' })).status, 400);
  assert.strictEqual((await call('POST', `${A}/prompt`, undefined, 'nope')).status, 400);

  // drafts
  assert.strictEqual((await call('POST', `${A}/drafts`, { kind: 'rule' })).status, 400);
  assert.strictEqual((await call('POST', `${A}/drafts`, { kind: 'zone', text: '{}' })).status, 400);
  assert.strictEqual((await call('POST', `${A}/drafts`, undefined, '[1]')).status, 400);
  const inv = await call('POST', `${A}/drafts`, { kind: 'rule', text: '{nope' });
  assert.strictEqual(inv.status, 201);
  assert.strictEqual(inv.body.status, 'invalid');
  const good = await call('POST', `${A}/drafts`, { kind: 'rule', text: text() });
  assert.strictEqual(good.status, 201, JSON.stringify(good.body));
  assert.strictEqual(good.body.status, 'pending');
  assert.strictEqual((await call('GET', `${A}/drafts`)).body.length, 2);
  assert.strictEqual((await call('GET', `${A}/drafts?status=pending`)).body.length, 1);
  assert.strictEqual((await call('GET', `${A}/drafts/${good.body.id}`)).body.json.name, 'Dim it');
  assert.strictEqual((await call('GET', `${A}/drafts/nope`)).status, 404);

  // approve / reject
  assert.strictEqual((await call('POST', `${A}/drafts/nope/approve`)).status, 404);
  assert.strictEqual((await call('POST', `${A}/drafts/${inv.body.id}/approve`)).status, 409);
  const ap = await call('POST', `${A}/drafts/${good.body.id}/approve`);
  assert.strictEqual(ap.status, 200, JSON.stringify(ap.body));
  assert.strictEqual(ap.body.created.type, 'rule');
  assert.strictEqual(ap.body.draft.status, 'approved');
  assert.strictEqual((await call('POST', `${A}/drafts/${good.body.id}/approve`)).status, 409);
  const stale = await call('POST', `${A}/drafts`, { kind: 'rule', text: JSON.stringify({ name: 'V', triggers: [{ type: 'manual' }], branches: [{ conditions: [], actions: [{ type: 'variable', varId: 'var-1', value: 'true' }] }] }) });
  assert.strictEqual(stale.body.status, 'pending');
  variables.delete('var-1');
  const f = await call('POST', `${A}/drafts/${stale.body.id}/approve`);
  assert.strictEqual(f.status, 422);
  assert.ok(f.body.errors.length);
  assert.strictEqual((await call('POST', `${A}/drafts/${stale.body.id}/reject`)).status, 200);
  assert.strictEqual((await call('POST', `${A}/drafts/${stale.body.id}/reject`)).status, 409);
  assert.strictEqual((await call('POST', `${A}/drafts/nope/reject`)).status, 404);

  // audit
  const au = await call('GET', `${A}/audit`);
  assert.strictEqual(au.status, 200);
  const events = au.body.rows.map((r) => r.event);
  for (const e of ['catalogue-export', 'prompt-export', 'draft-created', 'approved', 'approve-failed', 'rejected']) assert.ok(events.includes(e), e);
  assert.ok(au.body.rows.every((r) => /^admin@/.test(r.actor)));
  assert.strictEqual((await call('DELETE', `${A}/drafts/${good.body.id}`)).status, 404, 'drafts cannot be edited or deleted');
  assert.strictEqual((await call('PUT', `${A}/drafts/${good.body.id}`, {})).status, 404);

  // static guards
  const dir = path.join(__dirname, '..', 'lib', 'web', 'admin-static');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|eval/.test(fs.readFileSync(path.join(dir, 'ai.mjs'), 'utf8')));
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|eval/.test(fs.readFileSync(path.join(dir, 'rules-ai.mjs'), 'utf8')));
  // no hard-coded visible text in the two browser modules (checkSource logic, replicated); self-check first
  assert.throws(() => checkSource('fake.mjs', "el('button', {}, 'Save');"), /hard-coded/);
  assert.throws(() => checkSource('fake.mjs', "h('td', {}, 'Delete');"), /hard-coded/);
  assert.throws(() => checkSource('fake.mjs', "say('Done');"), /hard-coded/);
  for (const f of ['ai.mjs', 'rules-ai.mjs']) checkSource(f, fs.readFileSync(path.join(dir, f), 'utf8'));
  assert.ok(fs.readFileSync(path.join(dir, 'rules-editor.mjs'), 'utf8').includes('ai-draft'));
  // password on and no session: the login page, not the AI page
  assert.strictEqual((await call('POST', '/api/v1/auth/password', { password: 'longenough', password2: 'longenough' })).status, 200);
  await call('POST', '/api/v1/auth/confirm', {});
  const locked = await call('GET', '/ai');
  assert.ok(locked.body.includes('type="password"') && !locked.body.includes('id="drafts-card"'), 'login page instead of /ai');
  const lockedSet = await call('GET', '/ai-settings');
  assert.ok(lockedSet.body.includes('type="password"') && !lockedSet.body.includes('id="aiset"'), 'login page instead of /ai-settings');
  server.close();
  console.log('ai-api-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
