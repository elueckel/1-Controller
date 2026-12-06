'use strict';

const i18n = require('../core/i18n');
const { shell, esc, icon, helpButton, needsSetup } = require('./adminShell');
const { AiError } = require('../ai/drafts');
const { schemas } = require('../ai/schemas');
const { buildMessages } = require('../ai/prompt');

// All catalogue text goes through esc(); /static/ai.mjs only uses textContent. Two pages share the helpers and one module:
// /ai = what an admin does day to day (drafts, requests, generate, paste, prompt); /ai-settings (System) = provider, chat, insights, usage, catalogue, log.
// st = drafts.settingsView() (never holds the key).
function aiPage(catalogue, lang = i18n.household(), st = { enabled: false, ready: false }, page = '/ai') {
  const T = (k, p) => i18n.t(lang, k, p);
  const E = (k, p) => esc(T(k, p));
  const hb = (id) => helpButton(id, T('shell.help'));
  const names = (list) => list.map((x) => `<li>${esc(x.name)}</li>`).join('');
  const kinds = (id) => `<select id="${id}">${['rule', 'scene', 'panel'].map((k) => `<option value="${k}">${E(`ai.kind.${k}`)}</option>`).join('')}</select>`;
  const th = (keys) => `<thead><tr>${keys.map((k) => `<th>${E(k)}</th>`).join('')}</tr></thead>`;
  const chk = (id, key, extra = '', cls = 'field field-inline') => `<p class="${cls}"><input type="checkbox" id="${id}"${extra}> <label for="${id}">${E(key)}</label></p>`;
  const status = !st.enabled ? 'ai.status.off' : st.ready ? 'ai.status.on' : 'ai.status.notReady';
  const adv = `<p class="hint">${E('ai.adv.intro')}</p>
<section class="card" id="provider"><h2>${E('ai.prov.h')}</h2>${hb('ai.provider')}
<p id="aistatus" class="ac-status ${st.ready ? 'ok' : 'info'}" role="status">${icon(st.ready ? 'check' : 'info')}<span>${E(status)}</span></p>
<p class="err hint" id="httpwarn">${E('ai.prov.http')}</p>
<p class="hint">${E('ai.prov.intro')}</p>
<form id="aiset"><div class="fgrid cols2">${chk('aien', 'ai.prov.enable', '', 'field field-inline span-all')}
<div class="field"><label for="aipreset">${E('ai.prov.preset')}</label><select id="aipreset"><option value="custom">${E('ai.preset.custom')}</option><option value="openai">OpenAI</option><option value="ionos">IONOS AI Model Hub${E('ai.preset.unverified')}</option><option value="local">${E('ai.preset.local')}</option><option value="anthropic">${E('ai.preset.anthropic')}</option></select></div>
<p id="aipresetnote" class="hint span-all"></p>
<div class="field span-all"><label for="aiurl">${E('ai.prov.url')}</label><input id="aiurl" type="text" maxlength="200" size="50" autocomplete="off"></div>
<div class="field"><label for="aimodel">${E('ai.prov.model')}</label><input id="aimodel" type="text" maxlength="100" autocomplete="off"><button type="button" id="aimodels">${E('ai.prov.models')}</button><span id="aimodelsout" class="hint" aria-live="polite"></span><span id="aimodellist" class="chips"></span><span class="hint">${E('ai.prov.modelsHint')}</span></div>
<div class="field"><label for="aiauth">${E('ai.prov.auth')}</label><select id="aiauth"><option value="bearer">${E('ai.auth.bearer')}</option><option value="api-key">${E('ai.auth.apikey')}</option><option value="none">${E('ai.auth.none')}</option></select></div>
<div class="field"><label for="aikey">${E('ai.prov.key')}</label><input id="aikey" type="password" maxlength="4096" autocomplete="new-password"><span id="aikeyhint" class="hint"></span><span class="hint">${E('ai.key.where')}</span></div>
<div class="field"><label for="aitimeout">${E('ai.prov.timeout')}</label><input id="aitimeout" type="number" min="5" max="120" step="1"></div>
<div class="field span-all"><label for="aimin">${E('ai.prov.level')}</label><select id="aimin"><option value="names">${E('ai.level.names')}</option><option value="states">${E('ai.level.states')}</option><option value="log">${E('ai.level.log')}</option></select>
<span class="hint">${E('ai.level.hint')}</span></div>
<details class="span-all"><summary>${E('ai.tech.sum')}</summary><p class="hint">${E('ai.tech.intro')}</p><div class="fgrid cols2">
<div>${chk('aitemp', 'ai.tech.temp')}<p class="hint">${E('ai.tech.tempHint')}</p></div>
<div>${chk('aijson', 'ai.tech.json')}<p class="hint">${E('ai.tech.jsonHint')}</p></div>
<div class="field"><label for="aimaxtok">${E('ai.tech.maxtok')}</label><input id="aimaxtok" type="number" min="256" max="16000" step="100"><span class="hint">${E('ai.tech.maxtokHint')}</span></div>
<div class="field"><label for="aitokparam">${E('ai.tech.tokparam')}</label><select id="aitokparam"><option value="max_tokens">max_tokens</option><option value="max_completion_tokens">max_completion_tokens</option></select><span class="hint">${E('ai.tech.tokparamHint')}</span></div>
<div class="field span-all"><label for="aiheaders">${E('ai.tech.headers')}</label><textarea id="aiheaders" rows="3" cols="60" spellcheck="false"></textarea><span class="hint">${E('ai.tech.headersHint')}</span></div></div></details>
<div class="field"><label for="ailim-hour">${E('ai.lim.hour')}</label><input id="ailim-hour" type="number" min="1" max="60"></div>
<div class="field"><label for="ailim-day">${E('ai.lim.day')}</label><input id="ailim-day" type="number" min="1" max="500"></div>
<div class="field"><label for="ailim-actor">${E('ai.lim.actor')}</label><input id="ailim-actor" type="number" min="1" max="60"></div>
<div class="field"><label for="aiprice-in">${E('ai.price.in')}</label><input id="aiprice-in" type="number" min="0" max="1000" step="any"></div>
<div class="field"><label for="aiprice-out">${E('ai.price.out')}</label><input id="aiprice-out" type="number" min="0" max="1000" step="any"></div>
<div class="field"><label for="aicurrency">${E('ai.price.cur')}</label><input id="aicurrency" type="text" maxlength="3" size="4"></div></div>
<div class="actions"><button type="submit" class="primary">${E('ai.prov.save')}</button><button type="button" id="aitest">${E('ai.prov.test')}</button></div>
<p id="aitestout" class="hint" aria-live="polite"></p></form></section>
<section class="card" id="usage-card" data-help="page.system.ai"><h2>${E('ai.usage.h')}</h2>
<table id="usage">${th(['ai.th.period', 'ai.th.calls', 'ai.th.in', 'ai.th.out', 'ai.th.cost'])}<tbody></tbody></table>
<p id="usagenote" class="hint"></p></section>
<section class="card" id="chat"><h2>${E('ai.chat.h')}</h2>${hb('ai.chat')}
<p class="hint">${E('ai.chat.intro')}</p>
<form id="chset"><div class="fgrid cols2">${chk('chen', 'ai.chat.enable', '', 'field field-inline span-all')}
<fieldset class="field span-all"><legend>${E('ai.chat.cmds')}</legend>
${chk('chi-tile', 'ai.chat.cmdTile', ' data-intent="tile"')}
${chk('chi-variable', 'ai.chat.cmdVariable', ' data-intent="variable"')}
${chk('chi-skip', 'ai.chat.cmdSkip', ' data-intent="skip"')}
${chk('chi-climate', 'ai.chat.cmdClimate', ' data-intent="climate"')}</fieldset>
${chk('chlog', 'ai.chat.log', '', 'field field-inline span-all')}</div>
<h3>${E('ai.chat.vars')}</h3>
<table id="chvars">${th(['ai.th.allowed', 'ai.th.variable', 'ai.th.values'])}<tbody></tbody></table>
<h3>${E('ai.chat.rules')}</h3>
<table id="chrules">${th(['ai.th.allowed', 'ai.th.rule', 'ai.th.group'])}<tbody></tbody></table>
<h3>${E('ai.chat.cats')}</h3>
<table id="chcats">${th(['ai.th.allowed', 'ai.th.group'])}<tbody></tbody></table>
<div class="actions"><button type="submit" class="primary">${E('ai.chat.save')}</button></div></form>
<h3>${E('ai.chat.skips')}</h3>
<table id="chskips">${th(['ai.th.what', 'ai.th.from', 'ai.th.until', 'ai.th.by', 'ai.th.actions'])}<tbody></tbody></table>
<h3>${E('ai.chat.usage')}</h3>
<table id="chusage">${th(['ai.th.person', 'ai.th.messages', 'ai.th.tokens', 'ai.th.confirmed'])}<tbody></tbody></table></section>
<section class="card" id="insights" data-help="page.system.ai"><h2>${E('ai.ins.h')}</h2>
<p class="hint">${E('ai.ins.intro')}</p>
<form id="insset"><div class="fgrid">${chk('aiins', 'ai.ins.weekly')}${chk('aiinspush', 'ai.ins.push')}</div>
<div class="actions"><button type="submit" class="primary">${E('common.save')}</button><button type="button" id="insrun">${E('rules.ui.runNow')}</button></div></form>
<p id="insnote" class="hint"></p><div id="insout" aria-live="polite"></div></section>
<section class="card" id="catalogue" data-help="page.system.ai"><h2>${E(catalogue.truncated ? 'ai.cat.hTrunc' : 'ai.cat.h', { n: catalogue.entities.length })}</h2>
<details><summary>${E('ai.cat.sum')}</summary><ul>${names(catalogue.entities)}${names(catalogue.groups)}${names(catalogue.variables)}</ul></details></section>
<section class="card" id="audit-card" data-help="page.system.ai"><h2>${E('ai.audit.h')}</h2>
<div class="tablewrap"><table>${th(['ai.th.time', 'ai.th.event', 'ai.th.actor', 'ai.th.result', 'ai.th.feature', 'ai.th.tokens', 'ai.th.detail'])}<tbody id="audit"></tbody></table></div></section>`;
  if (page === '/ai-settings') {
    return shell({ title: T('nav.system.ai'), lede: T('ai.settings.lede'), active: '/ai-settings', lang, body: `
<p id="msg" role="status" aria-live="polite"></p>
${adv}
<script type="module" src="/static/ai.mjs"></script>` });
  }
  return shell({ title: T('ai.title'), lede: T('ai.lede'), active: '/ai', lang, body: `
<p class="hint">${E('ai.intro')}</p>
<p id="msg" role="status" aria-live="polite"></p>
<p id="aistatus" class="ac-status ${st.ready ? 'ok' : 'info'}" role="status">${icon(st.ready ? 'check' : 'info')}<span>${E(status)}</span></p>
<p class="hint"><a href="/ai-settings">${E('ai.settings.open')}</a></p>
<details class="card" id="what-card"${st.ready ? '' : ' open'}><summary><strong>${E('ai.what.h')}</strong></summary>
<ol>${[1, 2, 3].map((n) => `<li>${E(`ai.what.${n}`)}</li>`).join('')}</ol>
<p class="hint">${E('ai.what.sent')}</p>
<h3>${E('ai.setup.h')}</h3>
<ol>${[1, 2, 3, 4, 5].map((n) => `<li>${E(`ai.setup.${n}`)}${n === 2 ? ` <a href="/ai-settings#provider">${E('ai.setup.2link')}</a>` : ''}</li>`).join('')}</ol></details>
<section class="card" id="drafts-card" data-help="page.automation.ai"><h2>${E('ai.drafts.h')}</h2>
<div class="tablewrap"><table>${th(['ai.th.created', 'ai.th.kind', 'ai.th.state', 'ai.th.summary', 'ai.th.actions'])}<tbody id="drafts"></tbody></table></div>
<div id="view"></div></section>
<section class="card" id="requests-card" data-help="page.automation.ai"><h2>${E('ai.requests.h')}</h2>
<div class="tablewrap"><table>${th(['ai.th.created', 'ai.th.request', 'ai.th.actions'])}<tbody id="requests"></tbody></table></div></section>
<section class="card" id="generate" data-help="page.automation.ai"><h2>${E('ai.gen.h')}</h2>
<div id="genneeds"${st.ready ? ' hidden' : ''}>${needsSetup({ ok: false, what: T('ai.needs.provider'), href: '/ai-settings#provider', lang })}</div>
<p id="genoff" class="hint"></p>
<form id="gen"${st.ready ? '' : ' hidden'}><div class="fgrid"><div class="field"><label for="gkind">${E('ai.f.kind')}</label>${kinds('gkind')}</div>
<div class="field span-all"><label for="greq">${E('ai.f.request')}</label><textarea id="greq" rows="3" cols="80" maxlength="500"></textarea></div></div>
<div class="actions"><button type="submit" id="gbtn" class="primary">${E('ai.gen.btn')}</button></div></form></section>
<section class="card" id="paste-card" data-help="page.automation.ai"><h2>${E('ai.paste.h')}</h2>
<p class="hint">${E('ai.paste.intro')}</p>
<form id="paste"><div class="fgrid"><div class="field"><label for="pkind">${E('ai.f.kind')}</label>${kinds('pkind')}</div>
<div class="field span-all"><label for="ptext">${E('ai.paste.label')}</label><textarea id="ptext" rows="10" cols="80" spellcheck="false"></textarea></div></div>
<div class="actions"><button type="submit" class="primary">${E('ai.paste.btn')}</button></div></form></section>
<section class="card" id="prompt-card" data-help="page.automation.ai"><h2>${E('ai.prompt.h')}</h2>
<p class="hint">${E('ai.prompt.intro')}</p>
<form id="prompt"><div class="fgrid"><div class="field"><label for="qkind">${E('ai.f.kind')}</label>${kinds('qkind')}</div>
<div class="field span-all"><label for="qreq">${E('ai.f.request')}</label><textarea id="qreq" rows="3" cols="80" maxlength="500"></textarea></div></div>
<div class="actions plain"><button type="submit">${E('ai.prompt.btn')}</button></div></form>
<div class="fgrid"><div class="field span-all"><label for="qout">${E('ai.prompt.out')}</label><textarea id="qout" rows="8" cols="80" readonly></textarea></div></div></section>
<script type="module" src="/static/ai.mjs"></script>` });
}

// Admin port only. drafts: AiDrafts.
function createAiRoutes({ drafts, assist = null, chat = null, clientIp = (req) => req.socket.remoteAddress }) {
  return async (req, res, { url, params, rawBody, json }) => {
    if (url !== '/ai' && url !== '/ai-settings' && url !== '/api/v1/settings/ai' && url !== '/api/v1/settings/ai-chat' && !url.startsWith('/api/v1/ai/')) return false;
    const m = req.method;
    const actor = `admin@${clientIp(req)}`;
    const body = () => { try { const b = JSON.parse(rawBody); return isObj(b) ? b : null; } catch { return null; } };
    const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
    try {
      if ((url === '/ai' || url === '/ai-settings') && m === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(aiPage(drafts.catalogue().catalogue, i18n.household(), drafts.settingsView(), url));
        return true;
      }
      if (url === '/api/v1/ai/catalogue' && m === 'GET') {
        const c = drafts.catalogue();
        drafts.audit({ event: 'catalogue-export', actor, result: 'ok', catalogueHash: c.hash, catalogueBytes: c.bytes });
        json(c.catalogue);
        return true;
      }
      if (url === '/api/v1/settings/ai' && m === 'GET') { json(drafts.settingsView()); return true; }
      if (url === '/api/v1/settings/ai' && m === 'PUT') {
        const b = body();
        if (!b) { json({ error: 'body must be an object' }, 400); return true; }
        json(drafts.saveSettings(b, actor));
        return true;
      }
      // chat in the user app (admin port, so ids are fine here); only reachable when index.js builds the routes with chat
      if (chat && url === '/api/v1/settings/ai-chat' && m === 'GET') { json(chat.settingsView()); return true; }
      if (chat && url === '/api/v1/settings/ai-chat' && m === 'PUT') {
        const b = body();
        if (!b) { json({ error: 'body must be an object' }, 400); return true; }
        json(chat.saveSettings(b, actor));
        return true;
      }
      if (chat && url === '/api/v1/ai/chat/usage' && m === 'GET') { json(chat.usage()); return true; }
      if (chat && url === '/api/v1/ai/chat/skips' && m === 'GET') { json(chat.skipsView()); return true; }
      const sk = chat && m === 'DELETE' && /^\/api\/v1\/ai\/chat\/skips\/([^/]+)$/.exec(url);
      if (sk) {
        if (chat.cancelSkip(decodeURIComponent(sk[1]), actor)) json({ ok: true }); else json({ error: 'not found' }, 404);
        return true;
      }
      if (url === '/api/v1/ai/test-connection' && m === 'POST') {
        if (!body()) { json({ error: 'body must be an object' }, 400); return true; }
        json(await drafts.ping(actor));
        return true;
      }
      if (url === '/api/v1/ai/models' && m === 'POST') {
        const b = body();
        if (!b) { json({ error: 'body must be an object' }, 400); return true; }
        json(await drafts.models(b, actor));
        return true;
      }
      if (url === '/api/v1/ai/usage' && m === 'GET') { json(drafts.usage(actor)); return true; }
      if (url === '/api/v1/ai/generate' && m === 'POST') {
        const b = body();
        if (!b || !['rule', 'scene', 'panel'].includes(b.kind) || typeof b.prompt !== 'string') { json({ error: 'body must contain kind (rule, scene or panel) and prompt (text)' }, 400); return true; }
        json(await drafts.generate({ kind: b.kind, prompt: b.prompt, actor }), 201);
        return true;
      }
      // rule testing: read-only, each needs assist (index.js builds it without any way to run a rule)
      if (assist && (url === '/api/v1/ai/rules/scenarios' || url === '/api/v1/ai/rules/scenarios/summary') && m === 'POST') {
        const b = body();
        if (!b || !isObj(b.rule)) { json({ error: 'body must contain a rule object' }, 400); return true; }
        json(url.endsWith('/summary') ? await assist.summarise({ rule: b.rule, scenarios: b.scenarios, actor }) : await assist.scenarios({ rule: b.rule, n: b.n === undefined ? 6 : b.n, actor }));
        return true;
      }
      // feedback: explain and review are text, apply makes a pending draft (never touches the rule), insights are weekly counts
      if (assist && url === '/api/v1/ai/rules/explain' && m === 'POST') {
        const b = body();
        if (!b || !(Number.isInteger(b.logId) || isObj(b.rule))) { json({ error: 'body must contain logId (whole number) or a rule object' }, 400); return true; }
        json(await assist.explain(Number.isInteger(b.logId) ? { logId: b.logId, actor } : { rule: b.rule, input: b.input, actor }));
        return true;
      }
      if (assist && (url === '/api/v1/ai/rules/review' || url === '/api/v1/ai/rules/review/apply') && m === 'POST') {
        const b = body();
        if (!b || !isObj(b.rule)) { json({ error: 'body must contain a rule object' }, 400); return true; }
        if (url.endsWith('/apply')) json(assist.applySuggestion({ rule: b.rule, patch: b.patch, actor }), 201);
        else json(await assist.review({ rule: b.rule, actor }));
        return true;
      }
      if (assist && url === '/api/v1/ai/insights' && m === 'GET') { const c = drafts.config(); json({ last: assist.lastInsights(), enabled: c.insights === true, push: c.insightsPush === true }); return true; }
      if (assist && url === '/api/v1/ai/insights/run' && m === 'POST') {
        if (!body()) { json({ error: 'body must be an object' }, 400); return true; }
        json(await assist.insights({ actor }));
        return true;
      }
      if (url === '/api/v1/ai/requests' && m === 'GET') { json(drafts.list({ status: 'requested' })); return true; }
      const dm = /^\/api\/v1\/ai\/requests\/([^/]+)\/dismiss$/.exec(url);
      if (dm && m === 'POST') {
        const d = drafts.get(decodeURIComponent(dm[1]));
        if (!d || d.source !== 'request') { json({ error: 'not found' }, 404); return true; }
        json(drafts.reject(d.id, actor));
        return true;
      }
      if (url === '/api/v1/ai/schemas' && m === 'GET') { json(schemas()); return true; }
      if (url === '/api/v1/ai/prompt' && m === 'POST') {
        const b = body();
        if (!b || !['rule', 'scene', 'panel'].includes(b.kind) || typeof b.request !== 'string') { json({ error: 'body must contain kind (rule, scene or panel) and request (text)' }, 400); return true; }
        const c = drafts.catalogue();
        const out = buildMessages({ kind: b.kind, request: b.request, catalogue: c.catalogue, schema: b.kind === 'panel' ? schemas().panel : schemas().rule });
        drafts.audit({ event: 'prompt-export', actor, result: 'ok', promptHash: out.promptHash, catalogueHash: c.hash, catalogueBytes: c.bytes });
        json(out);
        return true;
      }
      if (url === '/api/v1/ai/audit' && m === 'GET') { json(drafts.queryAudit({ limit: Number(params.get('limit')) || 100, offset: Number(params.get('offset')) || 0, event: params.get('event') || undefined, feature: params.get('feature') || undefined })); return true; }
      if (url === '/api/v1/ai/drafts' && m === 'GET') { json(drafts.list({ status: params.get('status') || undefined })); return true; }
      if (url === '/api/v1/ai/drafts' && m === 'POST') {
        const b = body();
        if (!b || !['rule', 'scene', 'panel'].includes(b.kind) || typeof b.text !== 'string') { json({ error: 'body must contain kind (rule, scene or panel) and text' }, 400); return true; }
        json(drafts.ingest({ kind: b.kind, source: 'paste', text: b.text, actor }), 201);
        return true;
      }
      const mm = /^\/api\/v1\/ai\/drafts\/([^/]+)(?:\/(approve|reject))?$/.exec(url);
      if (mm) {
        const id = decodeURIComponent(mm[1]);
        if (!mm[2] && m === 'GET') {
          const d = drafts.get(id);
          if (d) json(d); else json({ error: 'not found' }, 404);
          return true;
        }
        if (mm[2] === 'approve' && m === 'POST') { json(drafts.approve(id, actor)); return true; }
        if (mm[2] === 'reject' && m === 'POST') { json(drafts.reject(id, actor)); return true; }
      }
    } catch (err) {
      if (!(err instanceof AiError)) throw err;
      json({ error: err.message, ...(err.errors ? { errors: err.errors } : {}) }, err.status);
      return true;
    }
    return false;
  };
}

module.exports = { createAiRoutes, aiPage };
