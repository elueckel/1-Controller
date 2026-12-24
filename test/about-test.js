'use strict';
// Admin page /about: version, licences, third-party rows and CHANGELOG.md as escaped text. No network, temp dirs only.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAboutRoutes, THIRD_PARTY } = require('../lib/web/aboutRoutes');
const i18n = require('../lib/core/i18n');
const pkg = require('../package.json');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

(async () => {
  const get = async (routes, url = '/about', method = 'GET') => {
    const out = { status: 0, body: '' };
    out.handled = await routes({ method }, { writeHead: (s) => { out.status = s; }, end: (b) => { out.body = b; } }, { url });
    return out;
  };

  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    const r = await get(createAboutRoutes());
    assert.ok(r.handled && r.status === 200, lang);
    assert.ok(r.body.includes(`<code>${pkg.version}</code>`) && r.body.includes('PolyForm'), `${lang}: version and licence`);
    assert.ok(r.body.includes('href="/about" aria-current="page"') && r.body.includes(i18n.t(lang, 'nav.system.about')), `${lang}: nav`);
    assert.ok(r.body.includes(i18n.t(lang, 'about.copyleft').slice(0, 30)) && !/about\.(use|duty|third)\./.test(r.body), `${lang}: no untranslated key`);
  }
  assert.strictEqual((await get(createAboutRoutes(), '/about', 'POST')).handled, false);
  assert.strictEqual((await get(createAboutRoutes(), '/other')).handled, false);

  // a new dependency cannot ship without a licence row
  for (const k of Object.keys(JSON.parse(read('package-lock.json')).packages).filter(Boolean)) {
    const name = k.slice(k.lastIndexOf('node_modules/') + 'node_modules/'.length);
    assert.ok(THIRD_PARTY.some((r) => r.id === name), `no THIRD_PARTY row for ${name}`);
  }
  assert.ok(read('CHANGELOG.md').includes(`## [${pkg.version}]`), 'CHANGELOG.md has a section for the current version');

  // the files are shown as text; missing ones do not break the page
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-about-'));
  try {
    let r = await get(createAboutRoutes({ root: tmp }));
    assert.ok(r.status === 200 && r.body.includes('class="empty"') && r.body.includes(i18n.t('en', 'about.apk.missing')));
    fs.writeFileSync(path.join(tmp, 'CHANGELOG.md'), '<script>x()</script>');
    fs.mkdirSync(path.join(tmp, 'third_party'));
    fs.writeFileSync(path.join(tmp, 'third_party', 'apk-installed.txt'), 'git-1.0 <b>');
    r = await get(createAboutRoutes({ root: tmp }));
    assert.ok(r.body.includes('&lt;script&gt;x()') && !r.body.includes('<script>x()') && r.body.includes('git-1.0 &lt;b&gt;') && !r.body.includes('class="empty"'));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }

  const docker = read('Dockerfile');
  for (const line of ['apk list -I', 'COPY CHANGELOG.md LICENSE ./', 'COPY third_party/ ./third_party/']) assert.ok(docker.includes(line), `Dockerfile: ${line}`);
  assert.ok(docker.includes(`ARG CLOUDFLARED_VERSION=${THIRD_PARTY.find((r) => r.id === 'cloudflared').version}\n`), 'cloudflared row matches the pin');
  assert.ok(!/fetch\(|http\.request|https\.request/.test(read('lib/web/aboutRoutes.js')), 'the page never calls out');
  // the library is bundled in lib/tools; no file may require the private package again
  const bad = new RegExp('require\\([\'"]' + 'homematic-' + 'tools');
  const walk = (d) => fs.readdirSync(path.join(root, d), { withFileTypes: true }).flatMap((e) => (e.name === 'node_modules' ? [] : e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const f of [...walk('lib'), ...walk('test'), 'index.js', 'generate-metadata.js', 'build.sh'].filter((x) => /\.(m?js|sh)$/.test(x))) assert.ok(!bad.test(read(f)), `${f} requires the removed package`);
  console.log('about: ok');
})().catch((e) => { console.error(e); process.exit(1); });
