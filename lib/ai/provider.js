'use strict';

// The outbound calls of the AI feature: /chat/completions (chatComplete, via AiDrafts.call() only) and GET /models (listModels, via AiDrafts.models()); both human-triggered. No tools, no streaming, no redirects.
const net = require('node:net');
const { sanitize } = require('./catalogue');
const MAX_REQUEST = 128 * 1024;

class ProviderError extends Error {
  // detail: short provider error text (scrubbed); shown by Test connection only, never stored in the audit
  constructor(code, message, status, detail) { super(message); this.code = code; this.status = status; this.detail = detail; }
}

// Exactly today's request: Bearer key, temperature 0, max_tokens.
const DEFAULT_PROFILE = { auth: 'bearer', temperature: true, tokenParam: 'max_tokens', json: false, extraHeaders: {} };

// UNVERIFIED: values for IONOS, Anthropic, OpenAI reasoning models and Ollama/LM Studio JSON mode are from memory. The form fields are what gets stored.
const PRESETS = {
  custom: { url: '', ...DEFAULT_PROFILE, note: 'Any OpenAI-compatible /chat/completions server.' },
  openai: { url: 'https://api.openai.com/v1', auth: 'bearer', temperature: false, tokenParam: 'max_completion_tokens', json: true, extraHeaders: {}, note: 'Newer models reject temperature and max_tokens. Untested.' },
  ionos: { url: 'https://openai.inference.de-txl.ionos.com/v1', auth: 'bearer', temperature: true, tokenParam: 'max_tokens', json: false, extraHeaders: {}, note: 'EU-hosted. URL and model names from memory, UNVERIFIED: check the IONOS AI Model Hub docs (GET /v1/models lists the models).' },
  local: { url: 'http://192.168.x.y:11434/v1', auth: 'none', temperature: true, tokenParam: 'max_tokens', json: false, extraHeaders: {}, note: 'Ollama :11434, LM Studio :1234. Inside the HCU container 127.0.0.1 is the container itself; use the LAN address. No key, own network only. JSON mode support varies, untested.' },
  anthropic: { url: 'https://api.anthropic.com/v1', auth: 'bearer', temperature: true, tokenParam: 'max_tokens', json: false, extraHeaders: {}, note: 'Anthropic OpenAI-compatibility endpoint or a gateway such as LiteLLM/OpenRouter. UNVERIFIED.' },
};

// Keyless servers must be on the own network: IP literal (loopback, private, link-local, ULA) or a local-looking name. No DNS lookup.
function isLocalHost(hostname) {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, '');
  const v = net.isIP(h);
  if (v === 4) { const [a, b] = h.split('.').map(Number); return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254); }
  if (v === 6) return h === '::1' || /^f[cd]/.test(h) || h.startsWith('fe80:');
  return /\.(local|lan)$|\.home\.arpa$/.test(h) || !h.includes('.');
}


const LENGTH_HINT = 'the answer was cut off before any text: raise the token limit on the AI page or choose a model without long thinking';
const count = (n) => (Number.isFinite(n) ? Math.max(0, Math.floor(n)) : null);

async function chatComplete({ url, apiKey, model, messages, profile = DEFAULT_PROFILE, json = false, maxTokens = 1500, timeoutMs = 30000, maxBytes = 65536, fetchImpl = fetch }) {
  // the key must never surface in a message, whatever the platform puts into its own errors
  const scrub = (s) => (apiKey ? String(s).split(apiKey).join('***') : String(s));
  const fail = (code, msg, status, detail) => new ProviderError(code, scrub(msg), status, detail === undefined ? undefined : scrub(detail));
  const body = JSON.stringify({
    model, messages, stream: false,
    ...(profile.temperature ? { temperature: 0 } : {}),
    [profile.tokenParam]: maxTokens,
    ...(json && profile.json ? { response_format: { type: 'json_object' } } : {}),
  });
  const requestBytes = Buffer.byteLength(body);
  if (requestBytes > MAX_REQUEST) throw fail('oversize', 'request is larger than 128 KB');
  const headers = { 'Content-Type': 'application/json', ...(profile.extraHeaders || {}) };
  if (profile.auth === 'api-key') headers['api-key'] = apiKey;
  else if (profile.auth !== 'none') headers.Authorization = `Bearer ${apiKey}`;
  const t0 = Date.now();
  let res;
  try {
    res = await fetchImpl(`${String(url).replace(/\/+$/, '')}/chat/completions`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs), headers, body });
    if (!res.ok) {
      let text = '';
      try {
        const reader = res.body.getReader();
        while (text.length < 512) { const { done, value } = await reader.read(); if (done) break; text += Buffer.from(value).toString('utf8'); }
        await reader.cancel().catch(() => {});
      } catch { /* body unreadable */ }
      text = text.slice(0, 512);
      let detail = text;
      try { const e = JSON.parse(text); detail = (e && e.error && (e.error.message || e.error)) || e.message || text; } catch { /* plain text, maybe cut off */ }
      throw fail('http', `provider answered HTTP ${res.status}`, res.status, sanitize(scrub(typeof detail === 'string' ? detail : JSON.stringify(detail)), 200));
    }
    const reader = res.body.getReader();
    const chunks = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > maxBytes) { await reader.cancel().catch(() => {}); throw fail('oversize', `response is larger than ${maxBytes} bytes`); }
      chunks.push(value);
    }
    let data;
    try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw fail('format', 'response is not JSON'); }
    const ch = data && Array.isArray(data.choices) && data.choices[0];
    const msg = ch && ch.message;
    if (!ch) throw fail('format', 'response has no text answer', undefined, 'no choices in the response');
    if (msg && Array.isArray(msg.tool_calls) && msg.tool_calls.length) throw fail('format', 'response has no text answer', undefined, 'the answer contains a tool call');
    // multi-part content (OpenAI style): join the text parts; vLLM-style servers also send tool_calls: [] on normal answers
    if (msg && Array.isArray(msg.content)) msg.content = msg.content.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('');
    // reasoning models may put their thinking into the text (<think>...</think>, or never closed when cut off): drop it before anything parses
    if (msg && typeof msg.content === 'string') msg.content = msg.content.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '').replace(/<think(?:ing)?>[\s\S]*$/i, '').trim();
    if (!msg || typeof msg.content !== 'string' || msg.content === '') {
      const fr = typeof ch.finish_reason === 'string' ? ch.finish_reason.slice(0, 40) : 'none';
      // reasoning models spend a small token budget on hidden reasoning and return no text
      if (msg && (msg.content == null || typeof msg.content === 'string') && ch.finish_reason === 'length') throw fail('length', LENGTH_HINT);
      throw fail('format', 'response has no text answer', undefined, `the answer has no text (finish reason: ${fr})`);
    }
    const u = data.usage && typeof data.usage === 'object' ? { prompt: count(data.usage.prompt_tokens), completion: count(data.usage.completion_tokens) } : null;
    return {
      content: msg.content, model: typeof data.model === 'string' ? data.model.slice(0, 100) : model, bytes, requestBytes, ms: Date.now() - t0,
      usage: u && (u.prompt !== null || u.completion !== null) ? u : null,
      finishReason: typeof ch.finish_reason === 'string' ? ch.finish_reason.slice(0, 40) : null,
    };
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) throw fail('timeout', `no answer within ${timeoutMs} ms`);
    throw fail('network', `request failed (${(err && err.cause && err.cause.code) || (err && err.name) || 'error'})`);
  }
}

// Second provider call, also human-triggered (Fetch models button): GET <url>/models, ids only. Same safeguards as chatComplete.
// ponytail: only the OpenAI shape { data: [{ id }] }; Ollama's native /api/tags is not read.
async function listModels({ url, apiKey, profile = DEFAULT_PROFILE, timeoutMs = 30000, maxBytes = 256 * 1024, fetchImpl = fetch }) {
  const scrub = (s) => (apiKey ? String(s).split(apiKey).join('***') : String(s));
  const fail = (code, msg, status, detail) => new ProviderError(code, scrub(msg), status, detail === undefined ? undefined : scrub(detail));
  const headers = { ...(profile.extraHeaders || {}) };
  if (profile.auth === 'api-key') headers['api-key'] = apiKey;
  else if (profile.auth !== 'none') headers.Authorization = `Bearer ${apiKey}`;
  try {
    const res = await fetchImpl(`${String(url).replace(/\/+$/, '')}/models`, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(timeoutMs), headers });
    const reader = res.body.getReader();
    const chunks = [];
    let bytes = 0;
    const cap = res.ok ? maxBytes : 512; // an error body is only read for a short hint
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      chunks.push(value);
      if (bytes > cap) { await reader.cancel().catch(() => {}); if (res.ok) throw fail('oversize', `response is larger than ${maxBytes} bytes`); break; }
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (!res.ok) {
      let detail = text.slice(0, 512);
      try { const e = JSON.parse(text); detail = (e && e.error && (e.error.message || e.error)) || e.message || detail; } catch { /* plain or cut off */ }
      throw fail('http', `provider answered HTTP ${res.status}`, res.status, sanitize(scrub(typeof detail === 'string' ? detail : JSON.stringify(detail)), 200));
    }
    let data;
    try { data = JSON.parse(text); } catch { throw fail('format', 'response is not JSON'); }
    if (!data || !Array.isArray(data.data)) throw fail('format', 'response has no model list');
    // same charset the Model field accepts, so a click always fills a valid value
    const ids = [...new Set(data.data.map((x) => x && x.id).filter((id) => typeof id === 'string' && /^[\w.:/-]{1,100}$/.test(id) && !(apiKey && id.includes(apiKey))))].sort();
    return { models: ids.slice(0, 200), total: ids.length, bytes };
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) throw fail('timeout', `no answer within ${timeoutMs} ms`);
    throw fail('network', `request failed (${(err && err.cause && err.cause.code) || (err && err.name) || 'error'})`);
  }
}

module.exports = { chatComplete, listModels, ProviderError, PRESETS, DEFAULT_PROFILE, isLocalHost };
