'use strict';

// Admin page /about: version, project licence, third-party software in the image and the release notes (CHANGELOG.md, shown as plain text).
// Server-rendered from files that ship with the plugin: no script of its own, no form, no outbound call.
const fs = require('node:fs');
const path = require('node:path');
const { legal } = require('homematic-tools');
const i18n = require('../core/i18n');
const pkg = require('../../package.json');
const { shell, esc, helpButton, fold } = require('./adminShell');

// Everything the image ships or the plugin shows data from. test/about-test.js wants a row for every package of package-lock.json.
// version '' = only known from the built image (third_party/apk-installed.txt, written by the Dockerfile) or not applicable.
const THIRD_PARTY = [
  { id: 'ws', name: 'ws', version: require('ws/package.json').version, spdx: 'MIT', duty: 'permissive' },
  { id: 'homematic-tools', name: 'homematic-tools', version: require('homematic-tools/package.json').version, spdx: 'SEE LICENSE IN LICENSE', duty: 'own' },
  { id: 'node', name: 'Node.js', version: process.versions.node, spdx: 'MIT', duty: 'permissive', link: `https://github.com/nodejs/node/blob/v${process.versions.node}/LICENSE` },
  { id: 'cloudflared', name: 'cloudflared', version: '2026.11.2', spdx: 'Apache-2.0', duty: 'apache' }, // same pin as the Dockerfile (about-test)
  { id: 'musl', name: 'musl (Alpine, ghcr.io/homematicip/alpine-node-simple)', version: '', spdx: 'MIT', duty: 'permissive' },
  { id: 'busybox', name: 'BusyBox, alpine-baselayout, apk-tools', version: '', spdx: 'GPL-2.0', duty: 'gpl' },
  { id: 'cacerts', name: 'ca-certificates', version: '', spdx: 'MPL-2.0 AND MIT', duty: 'mpl' },
  { id: 'git', name: 'git', version: '', spdx: 'GPL-2.0-only', duty: 'gpl' },
  { id: 'samba', name: 'samba-client (smbclient)', version: '', spdx: 'GPL-3.0-or-later', duty: 'gpl' },
  { id: 'sambalibs', name: 'talloc, tevent, tdb, ldb, GnuTLS, nettle', version: '', spdx: 'LGPL', duty: 'lgpl' },
  { id: 'openssl', name: 'OpenSSL', version: '', spdx: 'Apache-2.0', duty: 'apache' },
  { id: 'openmeteo', name: 'Open-Meteo', version: '', spdx: 'CC-BY-4.0', duty: 'ccby' },
  { id: 'energycharts', name: 'Energy-Charts / SMARD', version: '', spdx: 'CC-BY-4.0', duty: 'ccby' },
];

function aboutPage(root, lang) {
  const T = (k, p) => i18n.t(lang, k, p);
  const read = (file) => { try { return fs.readFileSync(path.join(root, file), 'utf8'); } catch { return null; } };
  const pre = (text) => `<pre class="about-pre">${esc(text)}</pre>`;
  const code = (v) => (v ? `<code>${esc(v)}</code>` : '–');
  const card = (id, heading, html) => `<section class="card" id="${id}"><h2>${esc(T(heading))}</h2>${helpButton('page.system.about', T('shell.help'))}\n${html}</section>`;
  const licence = read('LICENSE');
  const apk = read('third_party/apk-installed.txt');
  const changelog = read('CHANGELOG.md');
  const rows = THIRD_PARTY.map((r) => `<tr><td>${code(r.name)}</td><td>${code(r.version)}</td><td>${code(r.spdx)}${r.link ? ` <a href="${esc(r.link)}" rel="noopener noreferrer" target="_blank">${esc(T('about.third.text'))}</a>` : ''}</td><td>${esc(T(`about.use.${r.id}`))}</td><td>${esc(T(`about.duty.${r.duty}`))}</td></tr>`).join('\n');
  const head = ['name', 'version', 'licence', 'use', 'duty'].map((c) => `<th scope="col">${esc(T(`about.third.col.${c}`))}</th>`).join('');
  return shell({
    title: T('about.title'), lede: T('about.lede'), lang, active: '/about',
    body: [
      card('about-version', 'about.version.h', `<dl><dt>${esc(T('about.version.plugin'))}</dt><dd>${code(pkg.version)}</dd><dt>${esc(T('about.version.build'))}</dt><dd>${process.env.BUILD_DATE ? code(process.env.BUILD_DATE) : esc(T('about.version.unknown'))}</dd><dt>${esc(T('about.version.node'))}</dt><dd>${code(process.version)}</dd></dl>`),
      card('about-licence', 'about.licence.h', `<p><code>${esc(legal.LICENSE_NAME)}</code></p><p class="hint">${esc(T('about.licence.owner'))}</p>${licence === null ? '' : fold('about.licence.full', pre(licence), lang)}`),
      card('about-third', 'about.third.h', `<div class="tablewrap"><table><thead><tr>${head}</tr></thead><tbody>\n${rows}\n</tbody></table></div><p class="hint">${esc(T('about.copyleft'))}</p>${apk === null ? `<p class="hint">${esc(T('about.apk.missing'))}</p>` : fold('about.apk.h', pre(apk), lang)}`),
      card('about-release', 'about.release.h', changelog === null ? `<p class="empty">${esc(T('about.release.none'))}</p>` : pre(changelog)),
    ].join('\n'),
  });
}

function createAboutRoutes({ root = path.join(__dirname, '../..') } = {}) {
  return async (req, res, { url }) => {
    if (req.method !== 'GET' || url !== '/about') return false;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(aboutPage(root, i18n.household()));
    return true;
  };
}

module.exports = { createAboutRoutes, THIRD_PARTY };
