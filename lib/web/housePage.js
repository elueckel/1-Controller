'use strict';

// /house "Mein Haus > Grundwerte": read-only overview of the values that are set once and used in many places, with a link to the
// place that edits each one. No form, no script, nothing saved or switched. Only counts, booleans and plain household values are
// rendered: never a password, key, PIN, host name, recipient or entity id.
const { shell, esc, helpButton } = require('./adminShell');
const { getSetting } = require('../core/db');
const i18n = require('../core/i18n');
const { REGIONS } = require('../core/holidays');
const { FIELDS } = require('../history/energy');
const { totalKWp, pvConfigured } = require('../connectors/forecast/pv');

// -> [{group, id, state: 'ok'|'missing'|'fallback'|'off'|'info', text, href}]
function houseFacts({ db, calendar, energy, costs, forecast, manager = null, climate, ecowitt, wunderground, recorder, notify, mailReports }, lang = i18n.household()) {
  const T = (k, p) => i18n.t(lang, `house.v.${k}`, p);
  const num = (v, d = 0) => i18n.fmtNumber(lang, v, d);
  const out = [];
  const add = (group, id, state, text, href = '') => out.push({ group, id, state, text, href });
  const count = (group, id, n, set, none, href, empty = 'off') => add(group, id, n ? 'ok' : empty, n ? T(set, { n }) : T(none), href);

  const loc = calendar.location();
  const cal = calendar.settings();
  const at = { lat: num(loc.latitude, 2), lon: num(loc.longitude, 2) };
  const manual = cal.location.source === 'manual' && cal.location.latitude !== null;
  add('home', 'location', loc.fallback ? 'fallback' : 'ok', T(loc.fallback ? 'location.fallback' : manual ? 'location.manual' : 'location.hcu', at), '/calendar#calendar-location');
  add('home', 'timeZone', 'info', loc.timeZoneId);
  const region = Object.values(REGIONS).flat().find((r) => r.code === cal.holidays.region);
  add('home', 'holidays', region ? 'ok' : 'missing', region ? region.label : T('holidays.none'), '/calendar#calendar-holidays');

  const es = energy.settings();
  const cs = costs.settings();
  const mapped = Object.keys(FIELDS).filter((k) => es[k]).length;
  add('energy', 'meters', mapped ? 'ok' : 'missing', T('meters', { n: mapped, of: Object.keys(FIELDS).length }), '/recording#tab=energy');
  const pv = forecast.settings().pv;
  add('energy', 'pv', pvConfigured(pv) ? 'ok' : 'missing', pvConfigured(pv) ? T('pv.set', { kwp: num(totalKWp(pv), 1), n: pv.arrays.length }) : T('pv.none'), '/forecast#provider');
  const bat = cs.battery;
  add('energy', 'battery', bat.capacityKWh ? 'ok' : 'missing', T(bat.capacityKWh ? 'battery.set' : 'battery.none', { kwh: bat.capacityKWh ? num(bat.capacityKWh, 1) : '', eff: num(bat.efficiencyPct) }), '/tariffs#c-pool');
  if (manager) {
    const m = manager.settings().battery;
    const stored = Boolean((getSetting(db, 'manager', {}) || {}).battery);
    add('energy', 'batteryPlan', stored ? 'ok' : 'fallback', T('batteryPlan', { reserve: num(m.reservePct), kw: num(m.maxChargeKW, 1) }), '/dashboards/manager#m-battery');
  }
  const tariff = costs.hasTariff();
  add('energy', 'tariff', tariff ? 'ok' : 'missing', T(tariff ? 'tariff.set' : 'tariff.none'), '/tariffs#c-tariffs');
  const spot = costs.spot.settings();
  add('energy', 'spot', spot.enabled ? 'ok' : 'off', spot.enabled ? T('spot.on', { zone: spot.zone }) : T('off'), '/tariffs#c-spot');
  const bill = cs.billing;
  add('energy', 'billing', 'info', T(bill.prepayEur ? 'billing.prepay' : 'billing.set', { day: bill.day, eur: bill.prepayEur ? num(bill.prepayEur, 2) : '' }), '/tariffs#c-billing');
  count('energy', 'consumers', cs.consumers.length, 'chosen', 'noneChosen', '/tariffs#c-consumers');

  add('heat', 'heatPump', es.heatPumpPower ? 'ok' : 'off', T(!es.heatPumpPower ? 'heatPump.none' : cs.heatPumpInHome ? 'heatPump.inHome' : 'heatPump.separate'), '/recording#tab=energy');
  count('heat', 'heatSources', (((getSetting(db, 'dashboards', {}) || {}).climate || {}).heatSources || []).length, 'chosen', 'noneChosen', '/dashboards/climate#d-hsources');
  const cl = climate.settings();
  add('heat', 'climateMode', 'info', T(cl.enabled ? 'climate.live' : 'climate.test', { n: climate.status().zones }), '/climate#tab=settings');
  count('heat', 'facades', cl.facades.length, 'entered', 'noneEntered', '/shading');

  count('weather', 'inputs', Object.values(cl.inputs).filter(Boolean).length, 'chosen', 'noneChosen', '/climate#tab=weather', 'missing');
  const own = Object.values((((getSetting(db, 'dashboards', {}) || {}).weather || {}).sources) || {}).filter(Boolean).length;
  add('weather', 'dashboardWeather', own ? 'ok' : 'info', own ? T('chosen', { n: own }) : T('automatic'), '/dashboards/weather#d-wsources');
  const fc = forecast.settings();
  add('weather', 'forecast', fc.enabled ? 'ok' : 'off', fc.enabled ? T('forecast.on', { provider: fc.provider === 'wunderground' ? 'Wunderground' : 'Open-Meteo' }) : T('off'), '/forecast#provider');
  const station = ecowitt.status().hasStation;
  add('weather', 'ecowitt', station ? 'ok' : 'off', T(station ? 'ecowitt.seen' : 'ecowitt.none'), '/ecowitt');
  const key = wunderground.status().hasApiKey;
  add('weather', 'wunderground', key ? 'ok' : 'off', T(key ? 'wu.key' : 'wu.none'), '/wunderground');

  const dead = recorder.state === 'off' || recorder.state === 'failed';
  const series = dead ? 0 : recorder.list().length;
  add('messages', 'recording', series ? 'ok' : 'missing', dead ? T('recording.stopped') : T('recording.series', { n: series }), '/recording#tab=rec');
  const smtp = Boolean(notify.settings().smtp.host);
  add('messages', 'email', smtp ? 'ok' : 'off', T(smtp ? 'email.set' : 'email.none'), '/channels');
  count('messages', 'ntfy', notify.listPushUsers().length, 'recipients', 'noneEntered', '/channels');
  count('messages', 'push', db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get().n, 'devices', 'noneEntered', '/push');
  const reports = mailReports.settings().enabled;
  add('messages', 'reports', reports ? 'ok' : 'off', T(reports ? 'on' : 'off'), '/mail-reports');
  return out;
}

const GROUPS = ['home', 'energy', 'heat', 'weather', 'messages'];

function housePage(deps, lang = i18n.household()) {
  const T = (k, p) => esc(i18n.t(lang, k, p));
  const facts = houseFacts(deps, lang);
  const counted = facts.filter((f) => ['ok', 'missing', 'fallback'].includes(f.state));
  const row = (f) => {
    const label = T(`house.f.${f.id}`);
    const act = T(f.state === 'off' || f.state === 'info' ? 'house.view' : 'house.edit');
    return `<li data-fact="${f.id}" data-state="${f.state}"><b>${label}</b><span class="val">${esc(f.text)}</span><span class="state">${T(`house.state.${f.state}`)}</span>${f.href ? `<a href="${esc(f.href)}" aria-label="${act}: ${label}">${act}</a>` : ''}</li>`;
  };
  return shell({
    title: i18n.t(lang, 'nav.house.overview'), active: '/house', lang,
    lede: i18n.t(lang, 'house.lede', { n: counted.filter((f) => f.state === 'ok').length, of: counted.length }),
    body: GROUPS.map((g) => `<section class="card" id="h-${g}" data-help="page.house.overview"><h2>${T(`house.group.${g}`)}</h2>${helpButton('page.house.overview', i18n.t(lang, 'shell.help'))}<ul class="facts">${facts.filter((f) => f.group === g).map(row).join('')}</ul></section>`).join('\n'),
  });
}

function createHouseRoutes(deps) {
  return (req, res, { url }) => {
    if (url !== '/house' || req.method !== 'GET') return false;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(housePage(deps));
    return true;
  };
}

module.exports = { createHouseRoutes, houseFacts, housePage };
