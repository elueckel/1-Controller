'use strict';

const { crud } = require('../web/coreApi');
const { heatingPage, shadingPage, sunventPage, ventilationPage } = require('./pages');
const { INPUTS, sourceGroups } = require('./signals');
const { formatValue } = require('../core/format');
const i18n = require('../core/i18n');

function createClimateRoutes({ climate }) {
  const view = () => ({ settings: climate.settings(), signals: climate.signals(), suggestions: climate.suggestions(), zones: climate.zonesView() });
  // page-only extras (the JSON API keeps its shape): live value of each chosen weather source, a translated note per zone
  // whose thermostat also follows the HCU's own heating profile, and what is still missing per feature
  const pageView = () => {
    const v = view();
    const reg = climate.registry;
    const lang = i18n.household();
    const inputInfo = {};
    for (const k of Object.keys(INPUTS)) {
      const id = v.settings.inputs[k];
      const e = id && reg.get(id);
      inputInfo[k] = e ? { available: climate.read(id) !== null, text: formatValue(e, reg.getState(id), lang) } : {};
    }
    const zones = v.zones.map((z) => ({ ...z, autoWarn: z.setpointEntityIds.filter((id) => ((reg.getState(id) || {}).attrs || {}).controlMode === 'AUTOMATIC').map((id) => (reg.get(id) || {}).alias || (reg.get(id) || {}).name || id) }));
    return { ...v, zones, inputInfo, sources: Object.fromEntries(Object.keys(INPUTS).map((k) => [k, sourceGroups(reg, k, lang)])), needs: climate.needs(), dash: climate.dashboard(), shading: climate.shadingView() };
  };
  const zones = crud('/api/v1/climate/zones', climate.zoneApi(), (b) => climate.validateZone(b));
  return async (req, res, ctx) => {
    const { url, rawBody, json } = ctx;
    if (req.method === 'GET' && (url === '/climate' || url === '/shading')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end((url === '/climate' ? heatingPage : shadingPage)(pageView()));
      return true;
    }
    if (req.method === 'GET' && (url === '/sunvent' || url === '/ventilation')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end((url === '/sunvent' ? sunventPage : ventilationPage)({ settings: climate.settings(), sunvent: climate.sunventView() }));
      return true;
    }
    if (req.method === 'GET' && url === '/api/v1/climate') { json(view()); return true; }
    if (req.method === 'PUT' && url === '/api/v1/climate/settings') {
      let clamped;
      try {
        let b;
        try { b = JSON.parse(rawBody); } catch { throw new Error('invalid JSON'); }
        clamped = climate.saveSettings(b).clamped;
      } catch (err) { json({ error: err.message }, 400); return true; }
      json({ ...view(), clamped });
      return true;
    }
    if (req.method === 'PUT' && url === '/api/v1/climate/facades') {
      try {
        let b;
        try { b = JSON.parse(rawBody); } catch { throw new Error('invalid JSON'); }
        json(climate.saveFacades(b));
      } catch (err) { json({ error: err.message }, 400); }
      return true;
    }
    if (/^\/api\/v1\/climate\/shading(\/regenerate)?$/.test(url) && ['GET', 'PUT', 'POST'].includes(req.method) && (req.method === 'POST') === url.endsWith('/regenerate')) {
      try {
        if (req.method === 'PUT') {
          let b;
          try { b = JSON.parse(rawBody); } catch { throw new Error('invalid JSON'); }
          climate.saveShading(b);
        } else if (req.method === 'POST') climate.regenerateShading();
        json(climate.shadingView());
      } catch (err) { json({ error: err.message }, 400); }
      return true;
    }
    if (req.method === 'POST' && url === '/api/v1/climate/shading/enabled') {
      let b;
      try { b = JSON.parse(rawBody); } catch { b = null; }
      if (!b || typeof b !== 'object' || Array.isArray(b) || typeof b.facadeId !== 'string' || typeof b.enabled !== 'boolean') { json({ error: 'facadeId (string) and enabled (boolean) required' }, 400); return true; }
      if (climate.setShadingEnabled(b.facadeId, b.enabled) === null) { json({ error: 'unknown facade' }, 404); return true; }
      json(climate.shadingView());
      return true;
    }
    // sun & ventilation (admin port only; ids of entities are fine here, this is not the user port)
    if (url === '/api/v1/climate/sunvent' && ['GET', 'PUT'].includes(req.method)) {
      try {
        if (req.method === 'PUT') {
          let b;
          try { b = JSON.parse(rawBody); } catch { throw new Error('invalid JSON'); }
          climate.saveSunvent(b);
        }
        json(climate.sunventView());
      } catch (err) { json({ error: err.message, path: err.path || '' }, 400); }
      return true;
    }
    if (req.method === 'GET' && url === '/api/v1/climate/sunvent/log') {
      const r = climate.sunventLog(ctx.params || new URLSearchParams());
      json(r.body, r.status);
      return true;
    }
    if (req.method === 'POST' && url === '/api/v1/climate/sunvent/test') {
      try {
        let b;
        try { b = JSON.parse(rawBody); } catch { throw new Error('invalid JSON'); }
        json(climate.sunventTest(b));
      } catch (err) { json({ error: err.message, path: err.path || '' }, 400); }
      return true;
    }
    if (req.method === 'POST' && url === '/api/v1/climate/sunvent/simulate') {
      let b;
      try { b = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON', path: '' }, 400); return true; }
      try {
        const r = await climate.sunventSimulate(b);
        json(r.body, r.status);
      } catch (err) { json({ error: err.message, path: '' }, 500); }
      return true;
    }
    const sr = /^\/api\/v1\/climate\/sunvent\/areas\/([^/]+)\/rules$/.exec(url);
    if (req.method === 'POST' && sr) {
      try {
        const id = decodeURIComponent(sr[1]);
        if (!climate.sunvent().areas.some((a) => a.id === id)) { json({ error: 'unknown area' }, 404); return true; }
        let b;
        try { b = JSON.parse(rawBody); } catch { throw new Error('invalid JSON'); }
        json(climate.createSunventRules(id, b));
      } catch (err) { json({ error: err.message, path: err.path || '' }, err.status || 400); }
      return true;
    }
    // ventilation areas (admin port only)
    if (req.method === 'PUT' && url === '/api/v1/climate/sunvent/vents') {
      try {
        let b;
        try { b = JSON.parse(rawBody); } catch { throw new Error('invalid JSON'); }
        json(climate.saveVents(b));
      } catch (err) { json({ error: err.message, path: err.path || '' }, 400); }
      return true;
    }
    if (req.method === 'POST' && url === '/api/v1/climate/sunvent/vents/test') {
      try {
        let b;
        try { b = JSON.parse(rawBody); } catch { throw new Error('invalid JSON'); }
        json(climate.ventTest(b));
      } catch (err) { json({ error: err.message, path: err.path || '' }, 400); }
      return true;
    }
    if (req.method === 'GET' && url === '/api/v1/climate/sunvent/vents/log') {
      const r = climate.ventLog(ctx.params || new URLSearchParams());
      json(r.body, r.status);
      return true;
    }
    if (req.method === 'POST' && url === '/api/v1/climate/sunvent/vents/simulate') {
      let b;
      try { b = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON', path: '' }, 400); return true; }
      try {
        const r = await climate.ventSimulate(b);
        json(r.body, r.status);
      } catch (err) { json({ error: err.message, path: '' }, 500); }
      return true;
    }
    const vr = /^\/api\/v1\/climate\/sunvent\/vents\/([^/]+)\/rules$/.exec(url);
    if (req.method === 'POST' && vr) {
      try {
        const id = decodeURIComponent(vr[1]);
        if (!climate.vents().vents.some((a) => a.id === id)) { json({ error: 'unknown area' }, 404); return true; }
        let b;
        try { b = JSON.parse(rawBody); } catch { throw new Error('invalid JSON'); }
        json(climate.createVentRules(id, b));
      } catch (err) { json({ error: err.message, path: err.path || '' }, err.status || 400); }
      return true;
    }
    const m = /^\/api\/v1\/climate\/zones\/([^/]+)\/resume$/.exec(url);
    if (req.method === 'POST' && m) {
      if (!climate.resume(decodeURIComponent(m[1]))) { json({ error: 'not found' }, 404); return true; }
      await climate.settle();
      json(view());
      return true;
    }
    const lr = /^\/api\/v1\/climate\/zones\/([^/]+)\/learn\/reset$/.exec(url);
    if (req.method === 'POST' && lr) {
      if (!climate.learnReset(decodeURIComponent(lr[1]))) { json({ error: 'not found' }, 404); return true; }
      json(view());
      return true;
    }
    if (req.method === 'POST' && url === '/api/v1/climate/evaluate') {
      climate.tick();
      await climate.settle();
      json(view());
      return true;
    }
    return zones(req, res, ctx);
  };
}

module.exports = { createClimateRoutes };
