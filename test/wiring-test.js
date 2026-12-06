'use strict';
// Wiring guard: a route module that is built, unit-tested and never mounted in index.js answers 404 on the live app
// while every unit test stays green (this happened with /api/v1/alerts). Static scan of index.js, no server started.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const idx = fs.readFileSync(path.join(root, 'index.js'), 'utf8');

// (a) every create* factory index.js imports must be called at least once beyond its require line
const imports = [...idx.matchAll(/^const \{([^}]*)\} = require\('([^']+)'\);/gm)];
let checked = 0;
for (const [, names, from] of imports) {
  for (const raw of names.split(',')) {
    const name = raw.trim().split(/\s*:\s*/).pop();
    if (!/^create[A-Z]\w*$/.test(name)) continue;
    const calls = (idx.match(new RegExp(`\\b${name}\\(`, 'g')) || []).length;
    assert.ok(calls >= 1, `index.js imports ${name} from ${from} but never calls it (not mounted)`);
    checked += 1;
  }
}
assert.ok(checked >= 15, `scan found only ${checked} factories: the regex no longer matches index.js`);

// (b) every route/page module file must be required by index.js
// Exceptions: modules mounted from inside another module, with the reason.
const MOUNTED_ELSEWHERE = {};
const files = [];
for (const [dir, re] of [['lib/web', /(Routes|Api)\.js$|^corePages\.js$/], ['lib/connectors', /^routes\.js$/], ['lib/history', /^routes\.js$/], ['lib/climate', /^routes\.js$/], ['lib/lighting', /^routes\.js$/]]) {
  const walk = (d) => fs.readdirSync(path.join(root, d), { withFileTypes: true }).forEach((e) => {
    if (e.isDirectory() && dir === 'lib/connectors') walk(`${d}/${e.name}`);
    else if (e.isFile() && re.test(e.name)) files.push(`${d}/${e.name}`);
  });
  walk(dir);
}
assert.ok(files.length >= 18, `only ${files.length} route modules found`);
let modules = 0;
for (const f of files) {
  const exp = require(path.join(root, f));
  const factories = Object.keys(exp).filter((k) => /^create\w*(Routes|Pages)$/.test(k));
  if (!factories.length) continue; // helper-only file, nothing to mount
  modules += 1;
  if (MOUNTED_ELSEWHERE[f]) continue;
  assert.ok(idx.includes(`require('./${f.replace(/\.js$/, '')}')`), `${f} exports ${factories.join(', ')} but index.js does not require it`);
  for (const k of factories) assert.ok(new RegExp(`\\b${k}\\(`).test(idx), `${f}: ${k} is never called in index.js`);
}
assert.ok(modules >= 17, `only ${modules} route modules with factories`);
console.log(`wiring-test: ok (${checked} factories, ${modules} route modules)`);
