'use strict';
// Notification texts come from the catalogue, in the recipient's language (linked app user) or the household's.
const assert = require('node:assert');
const { openDb, setSetting } = require('../lib/core/db');
const { Notify, EVENTS, eventMsg, templateRule } = require('../lib/core/notify');
const { Users } = require('../lib/core/users');
const { Alerts } = require('../lib/core/alerts');
const i18n = require('../lib/core/i18n');

(async () => {
  // every event has title and body keys in both languages, and German differs from English
  for (const e of EVENTS) {
    for (const part of ['title', 'body']) {
      const k = `notify.${e.key}.${part}`;
      const de = i18n.t('de', k); const en = i18n.t('en', k);
      assert.ok(de !== k && en !== k, `${k} missing`);
      assert.notStrictEqual(de, en, `${k} untranslated`);
    }
    assert.notStrictEqual(i18n.t('de', `event.${e.key}`), `event.${e.key}`);
  }

  const db = openDb(':memory:');
  i18n.init(db); // household: German
  const SECRET_PIN = '4711'; const TOKEN = 'tok-fake-9f8e7d6c'; const ENTITY = 'ent-fake-123456';
  setSetting(db, 'hm.lockPins', { [ENTITY]: SECRET_PIN });
  const users = new Users({ db, bus: { emit() {} } });
  const anna = users.save({ name: 'Anna', role: 'user', pin: '2468' });
  users.setLang(anna.id, 'en');
  const sent = [];
  const n = new Notify({ db, fetchImpl: async (url, o) => { sent.push({ url, title: o.headers.Title, body: o.body }); return {}; }, webPush: null });
  n.savePushUser({ id: 'pu-app', name: 'Anna', key: 'k-anna', userId: anna.id });
  n.savePushUser({ id: 'pu-ntfy', name: 'Gast', key: 'k-other' });
  n.savePushGroup({ id: 'event:hcu.offline', name: 'g', members: ['pu-app', 'pu-ntfy'] });
  n.savePushGroup({ id: 'event:backup.failed', name: 'g2', members: ['pu-app', 'pu-ntfy'] });

  const dec = (h) => (h.startsWith('=?UTF-8?B?') ? Buffer.from(h.slice(10, -2), 'base64').toString('utf8') : h);
  await n.alert('hcu.offline', eventMsg('hcu.offline', { min: 7 }));
  const by = (k) => sent.find((s) => s.url.endsWith(k));
  assert.strictEqual(dec(by('k-anna').title), 'Home controller offline');
  assert.strictEqual(by('k-anna').body, 'No connection to the HCU for 7 minutes.');
  assert.strictEqual(dec(by('k-other').title), 'Zentrale nicht erreichbar');
  assert.strictEqual(by('k-other').body, 'Seit 7 Minuten besteht keine Verbindung zur Zentrale.');

  // household switches to English: unlinked recipients follow, the linked user keeps their own choice
  users.setLang(anna.id, 'de');
  i18n.setHousehold('en');
  sent.length = 0;
  await n.alert('backup.failed', eventMsg('backup.failed'));
  assert.strictEqual(dec(by('k-anna').title), 'Sicherung fehlgeschlagen');
  assert.strictEqual(dec(by('k-other').title), 'Backup failed');
  i18n.setHousehold('de');

  // alerts.js battery push: catalogue texts per language, name and room only
  const pushes = [];
  const al = new Alerts({ db, registry: { list: () => [] }, notify: { alert: (k, p) => pushes.push([k, p]) } });
  al._pushBattery({ name: 'Flurlicht', room: 'Flur' });
  al._pushBattery({ name: 'Flurlicht', room: '' });
  assert.strictEqual(pushes[0][1].title('de'), 'Batterie schwach');
  assert.strictEqual(pushes[0][1].body('en'), 'The battery of Flurlicht (Flur) is low.');
  assert.strictEqual(pushes[1][1].body('de'), 'Die Batterie von Flurlicht ist schwach.');

  // rule templates are household language, English on request
  const r = templateRule('door.unlocked', { entityId: ENTITY, name: 'Haustür' });
  assert.strictEqual(r.name, 'Benachrichtigung: Haustür entriegelt');
  assert.strictEqual(templateRule('door.unlocked', { entityId: ENTITY, name: 'Front door' }, 'en').branches[0].actions[0].body, 'Front door was unlocked.');

  // byte search: no notification text of any event, language or variant carries a PIN, token or entity id
  const all = [];
  for (const l of ['de', 'en']) {
    for (const e of EVENTS) for (const b of ['body', 'bodyUnavailable', 'bodyHcu', 'bodyNoRoom']) {
      const m = eventMsg(e.key, { zone: 'Wohnen', min: 5, name: 'Lampe', room: 'Flur' }, b);
      all.push(m.title(l), m.body(l));
    }
    for (const k of ['door.unlocked', 'window.openHeating', 'appliance.finished']) { const a = templateRule(k, { entityId: ENTITY, setpointEntityId: ENTITY, name: 'X' }, l); all.push(a.name, a.branches[0].actions[0].title, a.branches[0].actions[0].body); }
  }
  for (const text of all) for (const s of [SECRET_PIN, TOKEN, ENTITY]) assert.ok(!String(text).includes(s), `text leaks ${s}: ${text}`);
  console.log('notify-text-test: ok');
})().catch((err) => { console.error(err); process.exit(1); });
