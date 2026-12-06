'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pngIcon, LOGO_SVG } = require('./appIcon');

const DIR = path.join(__dirname, 'app');
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml' };
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

// Reads every app file once. Only exact names in the returned Map are ever served (no path joining at request time).
function loadApp(dir = DIR) {
  const files = new Map();
  const names = fs.readdirSync(dir).sort();
  const hash = crypto.createHash('sha256');
  for (const n of names) {
    const body = fs.readFileSync(path.join(dir, n));
    hash.update(n).update(body);
    files.set(n === 'index.html' ? '/' : `/${n}`, { body, type: TYPES[path.extname(n)] || 'application/octet-stream' });
  }
  hash.update(LOGO_SVG); // the generated icons change with it
  const version = hash.digest('hex').slice(0, 12);
  const sw = files.get('/sw.js');
  if (sw) { // the PWA directory only
    for (const f of [sw, files.get('/app.mjs')]) if (f) f.body = Buffer.from(f.body.toString('utf8').replace('__VERSION__', version)); // app.mjs knows its own build; the hash above is over the raw files
    for (const [name, opts] of [['icon-32', {}], ['icon-180', { square: true }], ['icon-192', {}], ['icon-512', {}], ['icon-maskable-512', { maskable: true }]]) {
      files.set(`/icons/${name}.png`, { body: pngIcon(Number(/\d+$/.exec(name)[0]), opts), type: TYPES['.png'] });
    }
    files.set('/icons/icon.svg', { body: Buffer.from(LOGO_SVG), type: 'image/svg+xml' });
    files.set('/favicon.ico', files.get('/icons/icon-32.png')); // browsers ask for it unprompted; PNG bytes are accepted
  }
  for (const f of files.values()) f.etag = `"${crypto.createHash('sha256').update(f.body).digest('hex').slice(0, 20)}"`;
  return { files, version };
}

// true when the request was an app asset (and has been answered)
function serveApp(files, req, res, url, cache = 'no-cache') {
  const f = (req.method === 'GET' || req.method === 'HEAD') && files.get(url);
  if (!f) return false;
  const h = { ETag: f.etag, 'Cache-Control': cache, 'Content-Type': f.type };
  if (url === '/sw.js') h['Service-Worker-Allowed'] = '/';
  if (req.headers['if-none-match'] === f.etag) { res.writeHead(304, h); res.end(); return true; }
  res.writeHead(200, { ...h, 'Content-Length': f.body.length });
  res.end(req.method === 'HEAD' ? undefined : f.body);
  return true;
}

// Set on every response of the user port.
function secureHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', CSP);
}

module.exports = { loadApp, serveApp, secureHeaders, CSP };
