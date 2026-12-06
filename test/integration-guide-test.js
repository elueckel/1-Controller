'use strict';
// The "Integration bauen" prompt makes claims about the code; every one is pinned to the real source here.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const i18n = require('../lib/core/i18n');
const { openDb } = require('../lib/core/db');
const { CONTROLLABLE, DEFAULT_PRIORITY } = require('../lib/core/arbiter');
const { SECRET_KEY } = require('../lib/core/backup');
const { createRouter } = require('../lib/connectors/contract');
const { createCorePages } = require('../lib/web/corePages');
const { ENTITY_FIELDS, integrationPrompt } = require('../lib/web/integrationGuide');

const src = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const prompt = integrationPrompt();
const has = (f, s) => assert.ok(src(f).includes(s), `${f} no longer contains: ${s}`);

(async () => {
  // entity fields = the EntityItem typedef
  const typedef = src('lib/connectors/contract.js').split('@typedef {object} EntityItem')[1].split('@typedef {object} Connector')[0];
  const props = [...typedef.matchAll(/@property \{[^}]*\} \[?(\w+)\]?/g)].map((m) => m[1]);
  assert.deepStrictEqual(props, ENTITY_FIELDS);
  for (const f of ENTITY_FIELDS) assert.ok(prompt.includes(f), f);
  // capabilities and sources come from the arbiter
  assert.ok(CONTROLLABLE.size > 0);
  for (const c of CONTROLLABLE) assert.ok(prompt.includes(c), c);
  for (const s of Object.keys(DEFAULT_PRIORITY)) assert.ok(prompt.includes(s), s);
  has('lib/core/arbiter.js', 'async command({ entityId, value');
  has('lib/core/arbiter.js', 'default: 15000');
  assert.ok(prompt.includes('15 s'));
  // registry, router, wiring
  has('lib/core/registry.js', 'sync(connector, items, { full = false } = {})');
  assert.throws(() => createRouter([{ id: 'x' }])({ connector: 'x' }), /accepts no commands/);
  assert.ok(prompt.includes('accepts no commands'));
  for (const s of ["createRouter([", "{ id: 'forecast' }", 'const steps = [', "process.on('SIGTERM'", "registry.sync('shelly'", "['shelly', () => shelly.start()]", 'sigenergy.stop()']) has('index.js', s);
  has('lib/web/admin.js', 'route(req, res, { url, params, rawBody, json })');
  for (const s of ['function fakeShelly', "console.log('shelly-test: ok')"]) has('test/shelly-test.js', s);
  has('lib/connectors/shelly/ShellyConnector.js', 'makeClient');
  has('lib/connectors/shelly/ShellyConnector.js', 'await this.pollDevice(r.id)');
  // secret regex
  assert.ok(prompt.includes(SECRET_KEY.source));
  // wording: the word for the interface contract appears only as the file path
  assert.ok(!/contract/i.test(prompt.split('lib/connectors/contract.js').join('')));
  // the page, in both languages
  const db = openDb(':memory:');
  i18n.init(db);
  const page = createCorePages({});
  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    let html = '';
    const ok = await page({ method: 'GET' }, { writeHead() {}, end(h) { html = h; } }, { url: '/integration-guide' });
    assert.strictEqual(ok, true);
    assert.ok(html.includes('id="ig-prompt-text"') && html.includes('/static/integrations.mjs'));
    assert.ok(!/contract|Vertrag/i.test(html.replace(/<pre\b[\s\S]*?<\/pre>/g, '').replace(/<code>[\s\S]*?<\/code>/g, '')), `${lang}: forbidden word`);
    assert.ok(!/<script(?![^>]*\ssrc=)/.test(html), 'no inline script');
  }
  assert.ok(!src('lib/web/admin-static/integrations.mjs').includes('innerHTML'));
  console.log('integration-guide-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
