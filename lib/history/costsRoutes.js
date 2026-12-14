'use strict';

// Admin pages /energy-costs ("Kosten & Ertrag": evaluation) and /tariffs (consumers, battery pool, tariffs, comparison, import of old data, exchange price), and /api/v1/costs/*. Admin port only (login and Host check come from the admin server).
// Import: /api/v1/costs/imports (detect, create, chunk, finish, delete) are normal JSON admin routes (64 KB body limit, so the browser sends the file in pieces); there is no such route on the user port.
const i18n = require('../core/i18n');
const chart = require('./chart');
const { shell, esc, helpButton, field, whoCanSee } = require('../web/adminShell');
const { realDate, validDay, euroSeries } = require('../dashboards/energy');
const { euroBlocks } = require('../dashboards/routes');
const { localDate } = require('../core/astro');

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const parse = (rawBody) => { try { const b = rawBody ? JSON.parse(rawBody) : {}; return b && typeof b === 'object' && !Array.isArray(b) ? b : null; } catch { return null; } };

// Chart of one series: bars = kWh (left axis), line = price in ct/kWh (right axis). One day = 15-minute slots, several days = one point per day.
function detailSection(costs, q, T) {
  const key = q.get('detail');
  const from = q.get('from') || '';
  const to = q.get('to') || '';
  if (!key) return '';
  const data = DATE.test(from) && DATE.test(to) && from <= to && Date.parse(to) - Date.parse(from) <= 400 * 86400000 ? costs.chartData(key, from, to) : null;
  const name = data ? data.name || T(`costs.flow.${key.slice(5)}`) : '';
  let body;
  if (!data) body = `<p class="empty">${esc(T('costs.detail.unknown'))}</p>`;
  else if (!data.points.length) body = `<p class="empty">${esc(T('costs.empty.noData'))}</p>`;
  else {
    const pts = data.points;
    const step = data.mode === 'slots' ? 900 : 86400;
    const series = [{ label: T('costs.detail.bars'), unit: 'kWh', color: 's1', style: 'bar', axis: 'left', points: pts.map((p) => ({ t: p.t, av: p.kWh, mn: p.kWh, mx: p.kWh })) }];
    const price = pts.filter((p) => p.ct !== null);
    if (price.length) series.push({ label: T('costs.detail.price'), unit: 'ct/kWh', color: 's5', style: 'line', axis: 'right', points: price.map((p) => ({ t: p.t, av: p.ct, mn: p.ct, mx: p.ct })) });
    body = `${chart.chart(series, { fromSec: pts[0].t, toSec: pts[pts.length - 1].t + step, timeZone: costs.timeZone(), fallbackLabel: T('costs.detail.bars') })}<p class="hint">${esc(T(price.length ? 'costs.detail.legend' : 'costs.detail.legendNoPrice'))}</p>`;
  }
  return `<section class="card" id="c-detail"><h2>${esc(T('costs.detail.title', { name }))}</h2>${body}</section>`;
}

// € paid and earned of the evaluated period (query from/to, else the running month); empty without a buy tariff. costs.mjs reloads this block.
function moneySection(costs, q, T, nowMs) {
  if (!costs.tariffs().buy.length) return '';
  const tz = costs.timeZone();
  const d = localDate(new Date(nowMs), tz);
  const today = `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
  let from = q.get('from');
  let to = q.get('to');
  if (!realDate(from) || !realDate(to) || from > to || Date.parse(to) - Date.parse(from) > 3660 * 86400000) { from = `${today.slice(0, 8)}01`; to = today; }
  // per month beyond 62 days, like the report's own grouping
  const m = euroSeries(costs, from, to, Date.parse(to) - Date.parse(from) >= 62 * 86400000);
  const body = euroBlocks(m, T, tz, (day) => (validDay(day, nowMs, tz) ? `/dashboards/energy?range=today&day=${day}#d-money` : null));
  return body.includes('<svg') ? `<p class="hint">${esc(T('dboard.money.hint'))}</p>${body}` : body;
}

const opt = (v, label) => `<option value="${esc(v)}">${esc(label)}</option>`;

function costsPage({ costs, now = Date.now }, lang, q = new URLSearchParams(), path = '/energy-costs') {
  const setup = path === '/tariffs';
  const T = (k, p) => i18n.t(lang, k, p);
  const hb = (id) => helpButton(id, T('shell.help'));
  const st = costs.status();
  let status;
  if (st.recorder === 'off' || st.recorder === 'failed') status = { level: 'warn', text: T('costs.status.noRecorder') };
  else if (!st.hasTariff) status = { level: 'info', text: T('costs.status.noTariff') };
  else if (!st.consumers) status = { level: 'info', text: T('costs.status.noConsumers') };
  else status = { level: 'ok', text: T('costs.status.ok', { n: st.consumers }) };
  const btn = (act, key, extra = '') => `<button type="button" data-act="${act}"${extra}>${esc(T(key))}</button>`;
  return shell({
    title: T(setup ? 'nav.house.tariffs' : 'costs.title'), lede: T(setup ? 'costs.setup.lede' : 'costs.lede'), lang, active: path, status, css: chart.CHART_STYLE,
    body: `${!setup ? `<section class="card" id="c-report"><h2>${esc(T('costs.heading.report'))}</h2>${hb('page.energy.costs')}
<div class="fgrid">${field(T('costs.field.from'), '<input type="date" id="c-from">')}${field(T('costs.field.to'), '<input type="date" id="c-to">')}${field(T('costs.field.group'), `<select id="c-group">${['', 'day', 'week', 'month', 'year'].map((g) => opt(g, T(`costs.group.${g || 'auto'}`))).join('')}</select>`)}</div>
<div class="actions">${btn('month', 'costs.range.month')}${btn('year', 'costs.range.year')}${btn('show', 'costs.range.show')}</div>
<p class="hint"><a href="/tariffs">${esc(T('costs.setup.link'))}</a></p>
<div id="c-money">${moneySection(costs, q, T, now())}</div>
<div id="c-out"></div></section>
${detailSection(costs, q, T)}` : `<section class="card" id="c-consumers"><details class="c-fold" data-fold${!st.consumers ? ' open' : ''}${!st.consumers ? ' data-attn' : ''}><summary><h2>${esc(T('costs.heading.consumers'))}</h2><span class="badge unsaved" data-dirty hidden>${esc(T('costs.fold.unsaved'))}</span></summary>
<p class="hint">${esc(T('costs.hint.consumers'))} ${hb('costs.consumers')}</p>
<div id="c-list"></div>
<div class="fgrid">${st.heatPump.configured ? `<label class="field-inline span-all"><input type="checkbox" id="c-hp"${st.heatPump.inHome ? ' checked' : ''}> ${esc(T('costs.hp.label'))}</label><p class="hint span-all">${esc(T('costs.hp.hint'))}</p>` : ''}${field(T('costs.field.visibleTo'), whoCanSee({ id: 'c-visible', guests: false, lang }), T('costs.hint.visibleTo'))}</div></details></section>
<section class="card" id="c-pool"><details class="c-fold" data-fold><summary><h2>${esc(T('costs.heading.pool'))}</h2><span class="badge unsaved" data-dirty hidden>${esc(T('costs.fold.unsaved'))}</span></summary>
<p class="hint">${esc(T('costs.hint.pool'))} ${hb('costs.pool')}</p>
<div class="fgrid">${field(T('costs.pool.eff'), '<input type="number" id="p-eff" min="50" max="100" step="1">', T('costs.pool.effHint'))}
${field(T('costs.pool.cap'), '<input type="number" id="p-cap" min="0.5" max="1000" step="0.1">', T('costs.pool.capHint'))}
${field(T('costs.pool.solar'), `<select id="p-solar">${opt('feed', T('costs.pool.solar.feed'))}${opt('zero', T('costs.pool.solar.zero'))}</select>`, T('costs.pool.solarHint'))}</div>
<ul id="p-info" role="status"></ul></details></section>
<section class="card" id="c-tariffs"><details class="c-fold" data-fold open${!st.hasTariff ? ' data-attn' : ''}><summary><h2>${esc(T('costs.heading.tariffs'))}</h2><span class="badge unsaved" data-dirty hidden>${esc(T('costs.fold.unsaved'))}</span></summary>
<p class="hint">${esc(T('costs.hint.tariffs'))} ${hb('costs.tariffs')}</p>
<div class="fsec"><h3>${esc(T('costs.side.buy'))}</h3><div id="c-buy"></div>
<div class="actions">${btn('add-buy', 'costs.tariff.add')}</div></div>
<div class="fsec"><h3>${esc(T('costs.side.feed'))}</h3><div id="c-feed"></div>
<div class="actions">${btn('add-feed', 'costs.tariff.add')}</div></div></details></section>
<section class="card" id="c-billing"><details class="c-fold" data-fold><summary><h2>${esc(T('costs.heading.billing'))}</h2><span class="badge unsaved" data-dirty hidden>${esc(T('costs.fold.unsaved'))}</span></summary>
<p class="hint">${esc(T('costs.hint.billing'))} ${hb('costs.billing')}</p>
<div class="fgrid">${field(T('costs.billing.day'), '<input type="number" id="b-day" min="1" max="28" step="1">')}
${field(T('costs.billing.prepay'), '<input type="number" id="b-prepay" min="0" max="10000" step="0.01">', T('costs.billing.prepayHint'))}</div>
<p class="hint"><a href="/dashboards/costs">${esc(T('costs.billing.open'))}</a></p></details></section>
<section class="card" id="c-car"><details class="c-fold" data-fold><summary><h2>${esc(T('costs.heading.car'))}</h2><span class="badge unsaved" data-dirty hidden>${esc(T('costs.fold.unsaved'))}</span></summary>
<p class="hint">${esc(T('costs.hint.car'))} ${hb('costs.car')}</p>
${st.car.configured && st.car.recorded ? '' : `<p class="hint">${esc(T(st.car.configured ? 'costs.car.notRecorded' : 'costs.car.noSource'))} <a href="/recording#energy-screen">${esc(T('costs.car.toSources'))}</a></p>`}
<div class="fgrid">${field(T('costs.car.ev'), '<input type="number" id="car-ev" min="5" max="60" step="0.1">')}
${field(T('costs.car.fuel'), `<select id="car-fuel">${opt('petrol', T('costs.car.fuel.petrol'))}${opt('diesel', T('costs.car.fuel.diesel'))}</select>`)}
${field(T('costs.car.litres'), '<input type="number" id="car-l" min="2" max="30" step="0.1">')}
${field(T('costs.car.price'), '<input type="number" id="car-price" min="0.5" max="5" step="0.001">', T('costs.car.priceHint'))}</div>
<p class="hint"><a href="/dashboards/costs">${esc(T('costs.billing.open'))}</a></p></details></section>
<section class="card" id="c-compare"><details class="c-fold" data-fold><summary><h2>${esc(T('costs.heading.compare'))}</h2><span class="badge unsaved" data-dirty hidden>${esc(T('costs.fold.unsaved'))}</span></summary>
<p class="hint">${esc(T('costs.hint.compare'))} ${hb('costs.compare')}</p>
<div class="fsec"><h3>${esc(T('costs.side.cbuy'))}</h3><div id="c-cbuy"></div>
<div class="actions">${btn('add-cbuy', 'costs.tariff.add')}</div></div>
<div class="fsec"><h3>${esc(T('costs.side.cfeed'))}</h3><div id="c-cfeed"></div>
<div class="actions">${btn('add-cfeed', 'costs.tariff.add')}</div></div></details></section>
<section class="card" id="c-import"><details class="c-fold" data-fold><summary><h2>${esc(T('costs.heading.import'))}</h2><span class="badge unsaved" data-dirty hidden>${esc(T('costs.fold.unsaved'))}</span></summary>
<p class="hint">${esc(T('costs.hint.import'))} ${hb('costs.import')}</p>
<div class="fgrid">${field(T('costs.imp.file'), '<input type="file" id="i-file" accept=".csv,.txt,.tsv,.json,text/csv,text/plain,application/json">', T('costs.imp.fileHint'))}
${field(T('costs.imp.kind'), `<select id="i-kind">${opt('energy', T('costs.imp.kind.energy'))}${opt('price', T('costs.imp.kind.price'))}</select>`)}
${field(T('costs.imp.target'), '<select id="i-target"></select>', T('costs.imp.targetHint'))}
${field(T('costs.imp.unit'), '<select id="i-unit"></select>')}
${field(T('costs.imp.interval'), `<select id="i-interval">${opt('15', T('costs.imp.interval.15'))}${opt('60', T('costs.imp.interval.60'))}${opt('day', T('costs.imp.interval.day'))}</select>`, T('costs.imp.intervalHint'))}
${field(T('costs.imp.stamp'), `<select id="i-stamp">${opt('start', T('costs.imp.stamp.start'))}${opt('end', T('costs.imp.stamp.end'))}</select>`, T('costs.imp.stampHint'))}
${field(T('costs.imp.mode'), `<select id="i-mode">${opt('fill', T('costs.imp.mode.fill'))}${opt('prefer', T('costs.imp.mode.prefer'))}</select>`, T('costs.imp.modeHint'))}
${field(T('costs.imp.timeCol'), '<select id="i-timecol"></select>')}
${field(T('costs.imp.valueCol'), '<select id="i-valuecol"></select>')}
${field(T('costs.imp.name'), '<input type="text" id="i-name" maxlength="60">')}
<label class="field-inline span-all"><input type="checkbox" id="i-header" checked> ${esc(T('costs.imp.header'))}</label></div>
<p class="hint" id="i-detected"></p>
<div class="actions">${btn('imp-upload', 'costs.imp.upload', ' id="i-upload" disabled')}</div>
<p id="i-progress" role="status" aria-live="polite"></p>
<div id="i-preview"></div>
<h3>${esc(T('costs.imp.list'))}</h3><div id="i-list"></div></details></section>
<section class="card" id="c-spot"><details class="c-fold" data-fold><summary><h2>${esc(T('costs.spot.heading'))}</h2><span class="badge unsaved" data-dirty hidden>${esc(T('costs.fold.unsaved'))}</span></summary>
<p class="hint">${esc(T('costs.spot.intro'))} ${hb('costs.spot')}</p>
<div class="fgrid"><label class="field-inline span-all"><input type="checkbox" id="s-enabled"> ${esc(T('costs.spot.enable'))}</label>
${field(T('costs.spot.zone'), '<select id="s-zone"></select>', T('costs.spot.zoneHint'))}</div>
<p class="hint">${esc(T('costs.spot.sends'))}</p>
<p class="hint" id="s-license">${esc(T('costs.spot.license'))}</p>
<div class="actions">${btn('spot-fetch', 'costs.spot.fetch')}</div>
<ul id="s-status" role="status"></ul></details></section>
<div class="savebar rec-savebar" id="c-savebar" hidden><span id="c-dirty" role="status"></span><div class="actions"><button type="button" class="primary" data-act="save-all">${esc(T('common.save'))}</button></div></div>`}
<p id="msg" role="status" aria-live="polite"></p>
<script type="module" src="/static/costs.mjs"></script>`,
  });
}

function createCostsRoutes({ costs, now = Date.now }) {
  return async (req, res, { url: path, params: q = new URLSearchParams(), rawBody, json }) => {
    if (req.method === 'GET' && (path === '/energy-costs' || path === '/tariffs')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(costsPage({ costs, now }, i18n.household(), q, path));
      return true;
    }
    if (!path.startsWith('/api/v1/costs/')) return false;
    const sub = path.slice('/api/v1/costs/'.length);
    if (req.method === 'GET' && sub === 'status') { json(costs.status()); return true; }
    if (req.method === 'GET' && sub === 'settings') { json({ settings: costs.settings(), candidates: costs.candidates(), status: costs.status(), pool: costs.poolInfo() }); return true; }
    if (req.method === 'PUT' && sub === 'settings') {
      try { costs.saveSettings(parse(rawBody)); } catch (err) { json({ error: err.message, code: 'costs.invalid' }, 400); return true; }
      json({ settings: costs.settings(), candidates: costs.candidates(), status: costs.status() });
      return true;
    }
    if (sub === 'spot' || sub === 'spot/fetch') {
      if (req.method === 'GET' && sub === 'spot') { json(costs.spot.status()); return true; }
      if (req.method === 'PUT' && sub === 'spot') {
        try { costs.spot.saveSettings(parse(rawBody)); } catch (err) { json({ error: err.message, code: 'costs.invalid' }, 400); return true; }
        json(costs.spot.status());
        return true;
      }
      if (req.method === 'POST' && sub === 'spot/fetch') {
        const b = parse(rawBody);
        if (!b || Object.keys(b).length) { json({ error: 'body must be empty', code: 'costs.invalid' }, 400); return true; }
        const r = await costs.spot.fetchNow({ manual: true });
        if (!r.performed) { json({ error: `no call: ${r.code}`, code: `costs.spot.${r.code}`, retryAt: r.retryAt || null }, r.code.startsWith('rate') || r.code === 'busy' ? 429 : 409); return true; }
        json({ ok: r.ok, code: r.code, status: costs.spot.status() });
        return true;
      }
    }
    if (req.method === 'GET' && sub === 'tariffs') { json({ tariffs: costs.tariffs() }); return true; }
    if (req.method === 'PUT' && sub === 'tariffs') {
      try { costs.saveTariffs(parse(rawBody)); } catch (err) { json({ error: err.message, code: 'costs.invalid' }, 400); return true; }
      json({ tariffs: costs.tariffs(), status: costs.status() });
      return true;
    }
    if (req.method === 'GET' && sub === 'compare') { json({ tariffs: costs.compareTariffs() }); return true; }
    if (req.method === 'PUT' && sub === 'compare') {
      try { costs.saveCompare(parse(rawBody)); } catch (err) { json({ error: err.message, code: 'costs.invalid' }, 400); return true; }
      json({ tariffs: costs.compareTariffs() });
      return true;
    }
    if (req.method === 'GET' && sub === 'report') {
      const from = q.get('from');
      const to = q.get('to');
      if (!DATE.test(from || '') || !DATE.test(to || '') || from > to || Date.parse(to) - Date.parse(from) > 3660 * 86400000) { json({ error: 'from and to must be dates YYYY-MM-DD, from not after to, at most 10 years', code: 'costs.invalid' }, 400); return true; }
      const group = q.get('group') || undefined;
      if (group !== undefined && !['day', 'week', 'month', 'year'].includes(group)) { json({ error: 'group must be day, week, month or year', code: 'costs.invalid' }, 400); return true; }
      if (group === 'day' && Date.parse(to) - Date.parse(from) >= 400 * 86400000) { json({ error: 'group day: at most 400 days', code: 'costs.invalid' }, 400); return true; }
      json({ ...costs.report(from, to, group), unpriced: costs.unpriced(from, to) });
      return true;
    }
    if (req.method === 'POST' && sub === 'rebuild') {
      const b = parse(rawBody);
      if (!b || Object.keys(b).some((k) => k !== 'from')) { json({ error: 'body must be {from: YYYY-MM-DD}', code: 'costs.invalid' }, 400); return true; }
      try { costs.rebuild(b.from); } catch (err) { json({ error: err.message, code: 'costs.invalid' }, err.status || 400); return true; }
      json({ ok: true });
      return true;
    }
    const im = sub === 'imports' || sub.startsWith('imports/') ? /^imports(?:\/(detect)|\/(\d{1,9})(?:\/(chunk|finish))?)?$/.exec(sub) : null;
    if (im) {
      const [, detect, idStr, act] = im;
      const id = idStr === undefined ? null : Number(idStr);
      const run = (fn, status = 200) => { try { json(fn(), status); } catch (err) { json({ error: err.message, code: 'costs.invalid' }, err.status || 500); } return true; };
      const imports = costs.imports;
      if (req.method === 'GET' && sub === 'imports') return run(() => ({ imports: imports.list() }));
      if (req.method === 'POST' && detect) return run(() => imports.detect((parse(rawBody) || {}).text));
      if (req.method === 'POST' && sub === 'imports') return run(() => imports.create(parse(rawBody)), 201);
      if (id !== null && req.method === 'GET' && !act) return run(() => imports.preview(id));
      if (id !== null && req.method === 'POST' && act === 'chunk') return run(() => imports.chunk(id, parse(rawBody)));
      if (id !== null && req.method === 'POST' && act === 'finish') return run(() => imports.finish(id));
      if (id !== null && req.method === 'DELETE' && !act) return run(() => imports.remove(id, (parse(rawBody) || {}).confirm));
    }
    return false;
  };
}

module.exports = { createCostsRoutes, costsPage };
