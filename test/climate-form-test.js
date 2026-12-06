'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

(async () => {
  const file = path.join(__dirname, '../lib/web/admin-static/climate.mjs');
  assert.ok(!/innerHTML/.test(fs.readFileSync(file, 'utf8')));
  const { zoneToForm, formToZone, simplePoints, shadingToForm, formToShading, pointsWithoutTime } = await import(file);

  const zone = {
    name: 'Living', setpointEntityIds: ['a'], temperatureEntityId: 't', setpoints: { comfort: 21, eco: 18, away: 16 },
    switchPoints: [{ at: '06:00', level: 'comfort' }, { at: '22:00', level: 'eco' }], leadMin: 30,
    coldBoost: { refC: 5, kPerK: 0.1, maxK: 1 }, summerLockout: true, windowEntityIds: ['w'], windowDelayMin: 2,
    presenceEntityId: 'var:home', presenceTimeoutMin: 30, mode: null, visibleTo: 'household',
  };
  // round trip is lossless, coldBoost survives
  assert.deepStrictEqual(formToZone(zone, zoneToForm(zone)), zone);
  // base the form does not know is kept even when the form is blank elsewhere
  const edited = formToZone(zone, { ...zoneToForm(zone), comfort: 22, eco: '', leadMin: '', mode: 'eco' });
  assert.strictEqual(edited.setpoints.comfort, 22);
  assert.strictEqual(edited.setpoints.eco, 18, 'empty number keeps base');
  assert.strictEqual(edited.leadMin, 30);
  assert.strictEqual(edited.mode, 'eco');
  assert.deepStrictEqual(edited.coldBoost, zone.coldBoost);
  // rows are edited
  const f = zoneToForm(zone);
  f.switchPoints = [{ at: '07:00', level: 'comfort' }, { at: '', level: 'eco' }];
  assert.deepStrictEqual(formToZone(zone, f).switchPoints, [{ at: '07:00', level: 'comfort' }]);
  // locked points (profile or weekdays) come from the base
  const locked = { ...zone, switchPoints: [{ profileId: 'p1', level: 'comfort' }, { at: '22:00', days: [1, 2], level: 'eco' }] };
  assert.ok(!simplePoints(locked.switchPoints) && simplePoints(zone.switchPoints) && simplePoints([]));
  assert.ok(zoneToForm(locked).switchLocked);
  const g = zoneToForm(locked);
  g.switchPoints = [];
  assert.deepStrictEqual(formToZone(locked, g).switchPoints, locked.switchPoints);
  // empty zone and cleared optional fields
  assert.deepStrictEqual(Object.keys(formToZone({}, zoneToForm({ name: 'x' }))).includes('comfort'), false);
  assert.strictEqual(formToZone(zone, { ...zoneToForm(zone), temperatureEntityId: '', presenceEntityId: '' }).temperatureEntityId, null);

  // learned lead: off for zones without the field, switched on and off by the checkbox, kept when the field exists
  assert.strictEqual(zoneToForm(zone).learnLead, false);
  assert.ok(!('learnLead' in formToZone(zone, zoneToForm(zone))), 'a zone without the field stays without it');
  assert.strictEqual(formToZone(zone, { ...zoneToForm(zone), learnLead: true }).learnLead, true);
  const learning = { ...zone, learnLead: true };
  assert.strictEqual(zoneToForm(learning).learnLead, true);
  assert.deepStrictEqual(formToZone(learning, zoneToForm(learning)), learning);
  assert.strictEqual(formToZone(learning, { ...zoneToForm(learning), learnLead: false }).learnLead, false);

  // reference sensor: off without the field, written only when chosen, cleared with null when it existed
  assert.strictEqual(zoneToForm(zone).refEntityId, '');
  assert.deepStrictEqual([zoneToForm(zone).refMaxK, zoneToForm(zone).refBaselineK, zoneToForm(zone).refSmoothMin], [2, 0, 30]);
  assert.ok(!('reference' in formToZone(zone, zoneToForm(zone))), 'a zone without the field stays without it');
  const withRef = { ...zone, reference: { entityId: 'ent-ref', maxK: 3, baselineK: 1, smoothMin: 45, always: true } };
  assert.deepStrictEqual(formToZone(withRef, zoneToForm(withRef)), withRef, 'round trip keeps the reference');
  assert.deepStrictEqual(formToZone(zone, { ...zoneToForm(zone), refEntityId: 'ent-ref', refMaxK: '1.5' }).reference, { entityId: 'ent-ref', maxK: 1.5, baselineK: 0, smoothMin: 30, always: false });
  assert.strictEqual(formToZone(withRef, { ...zoneToForm(withRef), refEntityId: '' }).reference, null);
  assert.strictEqual(formToZone({ ...zone, reference: null }, zoneToForm({ ...zone, reference: null })).reference, null);

  // shading rows
  const shading = [{ facadeId: 'south', shutterEntityIds: ['s1'], closedLevel: 80, closeAboveWm2: 250, openBelowWm2: 120, closeDwellMin: 10, openDwellMin: 20, onlyWhenWarm: true, skipOnStorm: true }];
  assert.deepStrictEqual(formToShading(shading, shadingToForm(shading)), shading);
  const rows = shadingToForm(shading);
  rows[0].closeAboveWm2 = '300';
  rows[0].openDwellMin = '';
  const out = formToShading(shading, rows);
  assert.strictEqual(out[0].closeAboveWm2, 300);
  assert.strictEqual(out[0].openDwellMin, 20);
  const grp = [{ ...shading[0], shutterEntityIds: 'grp1' }];
  assert.strictEqual(formToShading(grp, shadingToForm(grp))[0].shutterEntityIds, 'grp1');
  assert.deepStrictEqual(formToShading(shading, []), []);
  // A5: threshold fields over the #rest JSON: an empty or invalid field keeps the base value, unknown base keys survive
  const { formToThresholds, facadesToForm, formToFacades, hasTilt, compassOf, dirLabel, COMPASS } = await import(file);
  const rest = { summer: { onC: 18, offC: 15, dwellMin: 240 }, heatExpected: { maxC: 26, hysteresisK: 1 }, coldAhead: { minC: 0, hysteresisK: 1 }, extra: { keep: 1 } };
  assert.deepStrictEqual(formToThresholds(rest, {}), rest);
  assert.deepStrictEqual(formToThresholds(rest, { 'summer.onC': '19.5', 'summer.offC': '', 'heatExpected.maxC': 'x', 'coldAhead.minC': '-2' }), { ...rest, summer: { onC: 19.5, offC: 15, dwellMin: 240 }, coldAhead: { minC: -2, hysteresisK: 1 } });

  // A6: facade editor rows <-> PUT /api/v1/climate/facades body
  const facades = [{ id: 'south', name: 'Süd', azimuthDeg: 180 }, { id: 'terrace', name: 'Terrasse', azimuthDeg: 200 }, { id: 'north', name: 'Nord', azimuthDeg: 0 }];
  const sh = [
    { facadeId: 'south', shutterEntityIds: ['s1', 's2'], closedLevel: 80, closeAboveWm2: 250, openBelowWm2: 120, closeDwellMin: 10, openDwellMin: 20, onlyWhenWarm: true, skipOnStorm: true, closedTilt: 40, openTilt: null },
    { facadeId: 'terrace', shutterEntityIds: 'grp1', closedLevel: 70, closeAboveWm2: 300, openBelowWm2: 100, closeDwellMin: 5, openDwellMin: 15, onlyWhenWarm: false, skipOnStorm: false, closedTilt: null, openTilt: null },
  ];
  const frows = facadesToForm(facades, sh);
  assert.deepStrictEqual(frows.map((r) => [r.id, r.name, r.deg, r.compass]), [['south', 'Süd', '180', 'S'], ['terrace', 'Terrasse', '200', ''], ['north', 'Nord', '0', 'N']]);
  assert.strictEqual(frows[0].closedTilt, 40); assert.strictEqual(frows[0].openTilt, '');
  const strip = ({ facadeId, ...rest }) => rest;
  assert.deepStrictEqual(formToFacades(frows), [
    { id: 'south', name: 'Süd', azimuthDeg: 180, shading: strip(sh[0]) },
    { id: 'terrace', name: 'Terrasse', azimuthDeg: 200, shading: strip(sh[1]) },
    { id: 'north', name: 'Nord', azimuthDeg: 0, shading: null },
  ], 'round trip; a facade without shutters has shading null');
  // edits: exact degrees win over the compass, empty numbers fall back to the server defaults, a new row sends no id, tilt clears to null
  const ed = facadesToForm(facades, sh);
  ed[0].deg = '135'; ed[0].compass = compassOf('135'); ed[0].closeAboveWm2 = ''; ed[0].closedTilt = ''; ed[0].name = '  Südost ';
  ed.push({ ...facadesToForm([{ id: '', name: 'Neu', azimuthDeg: COMPASS.W }], [])[0], shutterEntityIds: ['s3'], openTilt: '100' });
  const fout = formToFacades(ed);
  assert.deepStrictEqual([fout[0].name, fout[0].azimuthDeg, 'closeAboveWm2' in fout[0].shading, fout[0].shading.closedTilt], ['Südost', 135, false, null]);
  assert.ok(!('id' in fout[3]) && fout[3].azimuthDeg === 270 && fout[3].shading.openTilt === 100 && fout[3].shading.closedTilt === null);
  assert.deepStrictEqual(formToFacades([]), []);
  assert.strictEqual(facadesToForm([], []).length, 0);
  // tilt fields only for shutters that report a tilt (state.attrs.tilt, also 0)
  const ents = [{ id: 'plain', state: { attrs: {} } }, { id: 'blind', state: { attrs: { tilt: 0 } } }, { id: 'nostate' }];
  assert.ok(hasTilt(ents, ['blind']) && hasTilt(ents, ['plain', 'blind']) && !hasTilt(ents, ['plain', 'nostate', 'missing']) && !hasTilt(ents, []));
  // German labels come from the catalogue after setMessages (no hard-coded text in the module)
  const i18n = await import(path.join(__dirname, '../lib/web/app/i18n.mjs'));
  const cats = { de: (await import(path.join(__dirname, '../lib/web/app/i18n-de.mjs'))).default, en: (await import(path.join(__dirname, '../lib/web/app/i18n-en.mjs'))).default };
  i18n.setMessages('de', cats.de);
  assert.deepStrictEqual(['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'].map(dirLabel).map((x) => /\((\w+)\)/.exec(x)[1]), ['N', 'NO', 'O', 'SO', 'S', 'SW', 'W', 'NW']);
  assert.strictEqual(dirLabel('S'), 'Süden (S)');
  i18n.setMessages('en', cats.en);
  assert.strictEqual(dirLabel('SE'), 'Southeast (SE)');
  i18n.setMessages('de', cats.de);
  // zone save pre-check: a switch point without a time is reported (a profile point needs none)
  assert.deepStrictEqual(pointsWithoutTime([{ at: '06:00', level: 'comfort' }, { at: '', level: 'eco' }, { profileId: 'p1', level: 'eco' }, { level: 'comfort' }]), [1, 3]);
  assert.deepStrictEqual(pointsWithoutTime([{ at: '22:00', level: 'eco' }]), []);
  // Raffstore mode: round trip, switching it off sends null, legacy rows send no key, one-line summary in both languages
  {
    const { facadesToForm: f2f, formToFacades: ff, raffstoreSummary } = await import(file);
    const { setMessages } = await import(path.join(__dirname, '../lib/web/app/i18n.mjs'));
    const fac = [{ id: 'south', name: 'Süd', azimuthDeg: 180 }];
    const rso = { tiltPct: 45, sun: 'downTilt', heat: 'downClosed', sunGone: 'up', stormUp: true, frostUp: false };
    const row = { facadeId: 'south', shutterEntityIds: ['s3'], closedLevel: 80, closeAboveWm2: 250, openBelowWm2: 120, closeDwellMin: 10, openDwellMin: 20, onlyWhenWarm: true, skipOnStorm: true, closedTilt: null, openTilt: null, raffstore: rso };
    const rows = f2f(fac, [row]);
    assert.strictEqual(rows[0].rs, true); assert.strictEqual(rows[0].rsTiltPct, 45); assert.strictEqual(rows[0].rsSunGone, 'up'); assert.strictEqual(rows[0].rsFrostUp, false);
    assert.deepStrictEqual(ff(rows)[0].shading.raffstore, rso, 'round trip');
    rows[0].rs = false;
    assert.strictEqual(ff(rows)[0].shading.raffstore, null, 'switched off: null is sent, else the old mode would stay');
    const leg = f2f(fac, [{ ...row, raffstore: undefined, closedTilt: 40 }]);
    assert.strictEqual(leg[0].rs, false); assert.strictEqual(leg[0].rsTiltPct, 40, 'the tilt of the old setup is the starting point');
    assert.ok(!('raffstore' in ff(leg)[0].shading), 'legacy row sends no raffstore key');
    const onNew = f2f(fac, [{ ...row, raffstore: undefined }]); onNew[0].rs = true;
    assert.strictEqual(ff(onNew)[0].shading.raffstore.tiltPct, 60); assert.strictEqual(ff(onNew)[0].shading.closedTilt, null);
    const msgs = async (l) => (await import(path.join(__dirname, `../lib/web/app/i18n-${l}.mjs`))).default;
    setMessages('de', await msgs('de'));
    assert.strictEqual(raffstoreSummary(rows[0]), 'Sonne → Unten gekippt (45 %); Hitze → Unten zu; Sonne weg → Oben; Sturm → Oben');
    setMessages('en', await msgs('en'));
    assert.strictEqual(raffstoreSummary(rows[0]), 'Sun → Down, tilted (45 %); heat → Down, closed; sun gone → Up; storm → Up');
  }
  // Awning mode + slope: round trip, off sends null, no key without it, one-line summary
  {
    const { facadesToForm: f2f, formToFacades: ff, awningSummary } = await import(file);
    const { setMessages } = await import(path.join(__dirname, '../lib/web/app/i18n.mjs'));
    const fac = [{ id: 'roof', name: 'Dach', azimuthDeg: 180, slopeDeg: 15 }, { id: 'wall', name: 'Wand', azimuthDeg: 90 }];
    const mk = { extendedLevel: 100, retractedLevel: 0, frostIn: true, nightIn: false, rainEntityId: 'rain1' };
    const row = { facadeId: 'roof', shutterEntityIds: ['s1'], closedLevel: 80, closeAboveWm2: 150, openBelowWm2: 80, closeDwellMin: 5, openDwellMin: 20, onlyWhenWarm: true, skipOnStorm: true, closedTilt: null, openTilt: null, markise: mk };
    const rows = f2f(fac, [row]);
    assert.strictEqual(rows[0].slope, '15'); assert.strictEqual(rows[1].slope, ''); assert.strictEqual(rows[0].aw, true); assert.strictEqual(rows[0].awRain, 'rain1');
    const out = ff(rows);
    assert.strictEqual(out[0].slopeDeg, 15); assert.ok(!('slopeDeg' in out[1]), 'empty slope: no key');
    assert.deepStrictEqual(out[0].shading.markise, mk, 'round trip');
    rows[0].aw = false;
    assert.strictEqual(ff(rows)[0].shading.markise, null, 'switched off: null is sent');
    const plain = f2f(fac, [{ ...row, markise: undefined }]);
    assert.ok(!('markise' in ff(plain)[0].shading), 'no awning: no key');
    const msgs = async (l) => (await import(path.join(__dirname, `../lib/web/app/i18n-${l}.mjs`))).default;
    setMessages('de', await msgs('de'));
    assert.strictEqual(awningSummary(rows[0]), 'Ausfahren auf 100 %, einfahren auf 0 %. Einfahren bei Sturm; Frost: ja; Regen: ja; Sonnenuntergang: nein.');
    setMessages('en', await msgs('en'));
    assert.ok(/Extend to 100 %, retract to 0 %/.test(awningSummary(rows[0])));
    setMessages('de', await msgs('de'));
  }
  // Raffstore editor sentence: clear option texts, DE and EN differ, 100 % hint text exists
  {
    const { raffstoreSentence } = await import(file);
    const { setMessages, t } = await import(path.join(__dirname, '../lib/web/app/i18n.mjs'));
    const msgs = async (l) => (await import(path.join(__dirname, `../lib/web/app/i18n-${l}.mjs`))).default;
    const r = { rsTiltPct: 100, rsSun: 'downTilt', rsHeat: 'downClosed', rsSunGone: 'downOpen', rsStormUp: true, rsFrostUp: true };
    setMessages('de', await msgs('de'));
    const de = raffstoreSentence(r);
    assert.strictEqual(de, 'Bei Sonne: Unten, Lamellen gekippt auf 100 %. Bei Hitze: Unten, Lamellen ganz zu (100 %). Wenn die Sonne weg ist: Unten, Lamellen offen (0 %). Bei Sturm oder Frost: ganz oben.');
    assert.ok(/dasselbe wie/.test(t('climate.shade.rs.tiltSame')));
    setMessages('en', await msgs('en'));
    const en = raffstoreSentence({ ...r, rsSun: 'downOpen', rsSunGone: 'up', rsStormUp: false, rsFrostUp: false });
    assert.strictEqual(en, 'In sun: Down, slats open (0 %). In heat: Down, slats fully closed (100 %). When the sun is gone: Up (retracted). No raising on storm or frost.');
    assert.notStrictEqual(de, raffstoreSentence(r));
    setMessages('de', await msgs('de'));
  }
  console.log('climate-form: ok');
})().catch((e) => { console.error(e); process.exit(1); });
