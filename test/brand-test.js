'use strict';
// "1 Controller" branding: logo geometry (PNG + SVG), icon routes before login, names, and the ids that must NOT change.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { pngIcon, LOGO_SVG } = require('../lib/web/appIcon');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

// decode our own PNGs (filter 0 only); returns px(x, y) in 130-unit coordinates
function decode(buf) {
  let off = 8, w = 0, type = 0; const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off); const t = buf.toString('ascii', off + 4, off + 8); const d = buf.subarray(off + 8, off + 8 + len);
    if (t === 'IHDR') { w = d.readUInt32BE(0); type = d[9]; }
    if (t === 'IDAT') idat.push(d);
    off += 12 + len;
  }
  const ch = type === 6 ? 4 : 3; const raw = zlib.inflateSync(Buffer.concat(idat));
  return { ch, px: (ux, uy) => { const x = Math.floor(ux * w / 130), y = Math.floor(uy * w / 130); const o = y * (w * ch + 1) + 1 + x * ch; return [...raw.subarray(o, o + ch)]; } };
}
const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 6);
const NAVY = [0x0B, 0x12, 0x20], TEAL = [0x3D, 0xD6, 0xC6], WHITE = [255, 255, 255];
for (const square of [false, true]) {
  const { ch, px } = decode(pngIcon(130, { square }));
  assert.strictEqual(ch, square ? 3 : 4);
  assert.ok(near(px(31, 65).slice(0, 3), TEAL), 'ring left');
  assert.ok(near(px(65, 99).slice(0, 3), TEAL), 'ring bottom');
  assert.ok(near(px(65, 31).slice(0, 3), NAVY), 'gap on top');
  assert.ok(near(px(65, 75).slice(0, 3), WHITE), 'the 1');
  assert.ok(near(px(45, 65).slice(0, 3), NAVY), 'inside');
  if (square) assert.ok(near(px(2, 2), NAVY), 'square corner'); else assert.strictEqual(px(2, 2)[3], 0, 'round corner is transparent');
}
assert.ok(pngIcon(32).length > 100 && pngIcon(512, { maskable: true }).length > 100);

assert.ok(LOGO_SVG.includes('#3DD6C6') && LOGO_SVG.includes('#0B1220'));
assert.ok(!/<script|href=|\bon\w+=/i.test(LOGO_SVG), 'svg is inert');

(async () => {
  // admin: icons are answered before login, the Host check still applies
  const { openDb } = require('../lib/core/db');
  const { Registry } = require('../lib/core/registry');
  const { Arbiter } = require('../lib/core/arbiter');
  const { createAdminServer } = require('../lib/web/admin');
  const db = openDb(':memory:'); const bus = new EventEmitter(); const registry = new Registry({ db, bus });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const auth = { handle: async (req, res) => { res.writeHead(401); res.end('no'); return true; }, allowed: () => false, isOn: () => true, tracked: () => 0 };
  const admin = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null });
  await new Promise((r) => admin.listen(0, '127.0.0.1', r));
  const get = (server, p, headers = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method: 'GET', path: p, headers }, (res) => {
      let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d }));
    });
    r.on('error', reject); r.end();
  });
  const svg = await get(admin, '/icon.svg');
  assert.strictEqual(svg.status, 200);
  assert.strictEqual(svg.headers['content-type'], 'image/svg+xml');
  assert.strictEqual(svg.headers['x-content-type-options'], 'nosniff');
  assert.strictEqual((await get(admin, '/icon.png')).status, 200);
  assert.strictEqual((await get(admin, '/')).status, 401, 'pages stay behind the login');
  assert.strictEqual((await get(admin, '/icon.svg', { Host: 'evil.example' })).status, 421);
  admin.close();

  // user app: logo, manifest, index.html
  const { createUserServer } = require('../lib/web/user');
  const user = createUserServer({});
  await new Promise((r) => user.listen(0, '127.0.0.1', r));
  const us = await get(user, '/icons/icon.svg');
  assert.strictEqual(us.status, 200);
  assert.strictEqual(us.headers['content-type'], 'image/svg+xml');
  const man = JSON.parse((await get(user, '/manifest.webmanifest')).body);
  assert.strictEqual(man.name, '1 Controller');
  assert.ok(man.icons.some((i) => i.purpose === 'maskable'));
  const index = (await get(user, '/')).body;
  assert.ok(index.includes('1 Controller') && index.includes('apple-mobile-web-app-title') && /rel="icon" type="image\/svg\+xml"/.test(index));
  user.close();

  // admin shell
  const { shell } = require('../lib/web/adminShell');
  const page = shell({ title: 'Rules', active: '/rules', body: '<p>x</p>' });
  assert.ok(page.includes('- 1 Controller</title>'));
  assert.ok(/class="rail-brand"><svg[^>]*aria-hidden="true"/.test(page));
  assert.ok(shell({ title: 'Login', nav: false, body: '' }).includes('ac-brand'));

  // old name gone from display code
  for (const f of ['lib/web/adminShell.js', 'lib/web/app/index.html', 'lib/web/app/manifest.webmanifest', 'lib/web/app/views.mjs', 'lib/web/app/sw.js', 'lib/web/app/i18n-de.mjs', 'lib/web/app/i18n-en.mjs', 'lib/connectors/homematic/HcuConnector.js', 'lib/core/passkeys.js', 'lib/core/tls.js', 'lib/ai/schemas.js', 'lib/web/integrationGuide.js']) {
    assert.ok(!/Advanced Controller/.test(read(f)), `old name in ${f}`);
  }
  // identifiers that must stay (plugin id, image, db, backup format)
  const idx = read('index.js');
  assert.ok(idx.includes('de.lueckel.advanced-controller') && idx.includes('advanced-controller.db'));
  const docker = read('Dockerfile');
  assert.ok(/ENTRYPOINT .*de\.lueckel\.advanced-controller/.test(docker) && docker.includes('"pluginId":"de.lueckel.advanced-controller"'));
  const build = read('build.sh');
  assert.ok(build.includes('PLUGIN_ID="de.lueckel.advanced-controller"') && build.includes('IMAGE="advanced-controller"') && build.includes('OUTPUT="AdvancedController_${VERSION}.tar.gz"'));
  assert.ok(read('lib/core/backup.js').includes("'advanced-controller-backup'"));
  delete process.env.PLUGIN_ID;
  const { metadata } = require('../generate-metadata');
  assert.strictEqual(metadata.pluginId, 'de.lueckel.advanced-controller');
  assert.strictEqual(metadata.friendlyName.de, '1 Controller');
  const img = Buffer.from(metadata.image, 'base64');
  assert.strictEqual(img.subarray(1, 4).toString(), 'PNG');
  // Phase C: WCAG contrast pins on the admin tokens (light block, data-theme=dark block)
  {
    const css = fs.readFileSync(path.join(__dirname, '..', 'lib', 'web', 'admin-static', 'admin.css'), 'utf8');
    const light = css.match(/^:root \{ --bg[^}]*\}/m)[0];
    const dark = css.match(/^:root\[data-theme=dark\] \{[^}]*\}/m)[0];
    const tok = (b, n) => b.match(new RegExp('--' + n + ':(#[0-9A-Fa-f]{6})'))[1];
    const lum = (hex) => {
      const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
        .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    };
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
    const pin = (name, b, fg, bg) => {
      const r = ratio(tok(b, fg), tok(b, bg));
      console.log('contrast ' + name + ' ' + fg + '/' + bg + ' ' + r.toFixed(2));
      assert.ok(r >= 4.5, name + ' ' + fg + ' on ' + bg + ' = ' + r.toFixed(2));
    };
    for (const [name, b] of [['light', light], ['dark', dark]]) {
      pin(name, b, 'rail-on-text', 'rail-on');
      pin(name, b, 'rail-text', 'rail');
      for (const k of ['ok', 'warn', 'err']) pin(name, b, k, k + '-tint');
      pin(name, b, 'inv-text', 'focus');
    }
    pin('dark', dark, 'focus', 'bg');
    pin('dark', dark, 'focus', 'surf');
  }
  console.log('brand: ok');
})().catch((e) => { console.error(e); process.exit(1); });
