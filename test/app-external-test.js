'use strict';
// Phone app on the external port: login screen branches (name + password, remembered device + PIN, "another account"), code ->
// text mapping, home-only account sheet, no innerHTML, no ids on the sign-in screens, list-mode login untouched.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const app = (f) => import(pathToFileURL(path.join(__dirname, '../lib/web/app', f)).href);
const read = (f) => fs.readFileSync(path.join(__dirname, '../lib/web/app', f), 'utf8');

(async () => {
  const vm = await app('vm.mjs');
  const v = await app('views.mjs');
  const i18n = await app('i18n.mjs');
  const core = require('../lib/core/i18n');
  const cats = { de: core.readModuleJson('i18n-de.mjs'), en: core.readModuleJson('i18n-en.mjs') };
  const walk = (d, f) => { if (typeof d === 'string') return; f(d); d.children.forEach((c) => walk(c, f)); };
  const all = (r) => { const out = []; walk(r, (d) => out.push(d)); return out; };
  const text = (d) => (typeof d === 'string' ? d : d.children.map(text).join(''));
  const base = { users: [], hasGuest: false, selected: null, error: '', external: true, device: false, deviceName: '' };

  for (const lang of ['de', 'en']) {
    i18n.setMessages(lang, cats[lang]);
    const T = (k, p) => i18n.t(k, p);
    // first sign-in on a device: name + password, no name list, no PIN pad, enrolment hint
    const pw = v.loginScreen(base);
    const nodes = all(pw);
    const name = nodes.find((d) => d.tag === 'input' && d.attrs.id === 'ext-name');
    const pass = nodes.find((d) => d.tag === 'input' && d.attrs.id === 'ext-pw');
    assert.ok(name && name.attrs.autocomplete === 'username' && name.attrs.type === 'text', `${lang} name field`);
    assert.ok(pass && pass.attrs.autocomplete === 'current-password' && pass.attrs.type === 'password', `${lang} password field`);
    assert.ok(nodes.some((d) => d.tag === 'form' && d.attrs['data-form'] === 'extpw'));
    assert.ok(text(pw).includes(T('app.login.ext.hint')), `${lang} enrolment hint`);
    assert.ok(!nodes.some((d) => d.attrs && (d.attrs['data-act'] === 'pick' || d.attrs['data-act'] === 'guest' || d.attrs['data-act'] === 'key')), 'no list, guest or keypad');
    assert.ok(!JSON.stringify(pw).includes('data-id'), 'no id on the password screen');
    // remembered device: greets the stored name, PIN, "another account" chip
    const dev = v.loginScreen({ ...base, device: true, deviceName: 'Anna' });
    const dn = all(dev);
    assert.ok(text(dev).includes(T('app.login.hello', { name: 'Anna' })), `${lang} greeting`);
    assert.ok(dn.some((d) => d.tag === 'form' && d.attrs['data-form'] === 'extpin'));
    const pin = dn.find((d) => d.tag === 'input' && d.attrs.id === 'pin');
    assert.ok(pin && pin.attrs.autocomplete === 'current-password' && pin.attrs.inputmode === 'numeric');
    const chip = dn.find((d) => d.tag === 'button' && d.attrs['data-act'] === 'forget');
    assert.ok(chip && text(chip) === T('app.login.ext.else'), `${lang} another-account chip`);
    assert.ok(!dn.some((d) => d.attrs && d.attrs['data-form'] === 'extpw') && !JSON.stringify(dev).includes('data-id'));
    // errors show as an alert
    assert.ok(all(v.loginScreen({ ...base, error: 'x' })).some((d) => d.tag === 'p' && d.attrs.role === 'alert'));
  }
  i18n.setMessages('de', cats.de);
  assert.ok(text(v.loginScreen({ ...base, device: true, deviceName: 'Anna' })).includes('Hallo Anna') && text(v.loginScreen({ ...base, device: true, deviceName: 'Anna' })).includes('Anderes Konto'));
  assert.ok(text(v.loginScreen(base)).includes('Passwort') && text(v.loginScreen(base)).includes('Anmelden'), 'German words');
  for (const k of ['app.login.ext.title', 'app.login.ext.hint', 'app.login.ext.failed', 'app.external.noUnlock', 'app.acct.homeOnly', 'app.login.ext.deviceUnknown']) assert.notStrictEqual(cats.de[k], cats.en[k], k);

  // list-mode login stays as it was (external flag absent or false)
  const list = v.loginScreen({ users: [{ id: 'a', name: 'Anna', role: 'user' }], hasGuest: false, selected: null, error: '' });
  assert.ok(all(list).some((d) => d.attrs && d.attrs['data-act'] === 'pick') && !all(list).some((d) => d.attrs && d.attrs.id === 'ext-pw'));
  assert.ok(all(v.loginScreen({ users: [], hasGuest: false, selected: { id: 'a', name: 'Anna', role: 'user' }, error: '', external: false })).some((d) => d.attrs && d.attrs['data-form'] === 'login'));

  // codes and failures -> localized text; unknown codes (also prototype names) -> nothing
  assert.strictEqual(vm.extCodeText({ code: 'external.noUnlock' }), cats.de['app.external.noUnlock']);
  assert.strictEqual(vm.extCodeText({ code: 'device.unknown' }), cats.de['app.login.ext.deviceUnknown']);
  for (const c of [{ code: '__proto__' }, { code: 'toString' }, { code: 'nope' }, { code: 5 }, {}, null, undefined]) assert.strictEqual(vm.extCodeText(c), '', JSON.stringify(c));
  assert.strictEqual(vm.extLoginText(401, { error: 'Sign-in failed.' }), cats.de['app.login.ext.failed']);
  assert.strictEqual(vm.extLoginText(401, { code: 'device.unknown' }), cats.de['app.login.ext.deviceUnknown']);
  assert.strictEqual(vm.extLoginText(401, { code: 'device.revoked', left: 0 }), cats.de['app.login.ext.deviceRevoked']);
  assert.ok(vm.extLoginText(401, { error: 'Wrong PIN.', left: 3 }).includes('3'));
  assert.strictEqual(vm.extLoginText(503, {}), cats.de['app.login.ext.busy']);
  assert.ok(vm.extLoginText(429, { retryAfterSec: 42 }).includes('42'));
  assert.strictEqual(vm.extLoginText(undefined, null), cats.de['app.hubDown'], 'hub down');
  for (const bad of [vm.extLoginText(401, { error: 'Sign-in failed.' }), vm.extLoginText(401, { error: 'Wrong PIN.', left: 2 })]) assert.ok(!/Sign-in failed|Wrong PIN/.test(bad), 'server English text is never shown');

  // account sheet: on the external port the home-only sections are gone and a hint says why
  const user = { id: 'u', name: 'Anna', role: 'user', lang: null };
  const acct = { tokens: [{ id: 't1', label: 'Grafana', scopes: ['read'] }], max: 10, passkeys: { available: true, items: [{ id: 'p', label: 'iPhone' }] }, shortcuts: { webhooks: [{ name: 'lights', reply: '', path: '/api/v1/app/webhook/lights' }], scenes: [], https: true } };
  const hid = all(v.accountDialog(vm.accountVM(user, acct, null, '', { external: true, passkeySupported: true })));
  assert.ok(!hid.some((d) => d.attrs && (d.attrs['data-form'] === 'pin' || d.attrs['data-form'] === 'token' || d.attrs['data-form'] === 'passkey' || d.attrs['data-act'] === 'revoketoken' || d.attrs['data-act'] === 'pkremove')), 'no home-only controls');
  assert.ok(hid.some((d) => d.tag === 'p' && text(d) === cats.de['app.acct.homeOnly']), 'hint');
  assert.ok(hid.some((d) => d.attrs && d.attrs['data-act'] === 'logout'), 'sign out stays');
  const home = all(v.accountDialog(vm.accountVM(user, acct, null, '', { passkeySupported: true })));
  assert.ok(home.some((d) => d.attrs && d.attrs['data-form'] === 'pin') && home.some((d) => d.attrs && d.attrs['data-form'] === 'token') && !home.some((d) => d.tag === 'p' && text(d) === cats.de['app.acct.homeOnly']), 'at home nothing changes');

  // wiring in app.mjs and the server: textContent only, API tokens never asked for on the external port, a failed 401 does not loop into showLogin
  const src = read('app.mjs');
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML/.test(src + read('views.mjs') + read('vm.mjs')), 'no innerHTML');
  assert.ok(/bootLang\(null, o\)/.test(src) && /bootLang\(body\)/.test(src), 'language boot pins stay');
  assert.ok(/!\/\^login\(\\\/\|\$\)\/\.test\(path\)/.test(src), 'login/* 401s do not reopen the login');
  assert.ok(/if \(!S\.external\) \{ try \{ const d = \(await api\('tokens'\)\)/.test(src) && /if \(!S\.external\) await loadPasskeys\(\)/.test(src), 'no token/passkey calls on the external port');
  assert.ok(/'login\/password'/.test(src) && /'login\/pin'/.test(src) && /login\/forget/.test(src) && /login\/device/.test(src));
  assert.ok(/credentials: 'same-origin'/.test(src));
  assert.ok(!/localStorage\.setItem\([^)]*(password|ext-pw)/i.test(src), 'password never stored');
  assert.ok(/\.\.\.\(external \? \{ external: true \} : \{\}\)/.test(fs.readFileSync(path.join(__dirname, '../lib/web/userApi.js'), 'utf8')), 'me tells the app it is the external port');
  console.log('app-external: ok');
})().catch((e) => { console.error(e); process.exit(1); });
