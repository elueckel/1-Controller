// Rules > Simulator: saved test cases (no AI) and "Test with AI". The model only proposes scenarios; the server's simulator
// decides every outcome. Nothing here saves or changes the rule itself. All text goes through textContent / h(), no raw HTML anywhere.
import { whyNot } from './rules-model.mjs';
import { loadLang } from './ui.mjs';

const { t, tn } = await loadLang();

const $ = (sel) => document.querySelector(sel);
const LABEL = (k) => { const key = `rules.ai.label.${k}`; const v = t(key); return v === key ? k : v; };
const expectText = (e) => (e && e.fired ? (e.branchIndex != null ? t('rules.ai.fireBranch', { n: e.branchIndex + 1 }) : t('rules.ui.expFire')) : t('rules.ui.expNoFire'));
const errText = (r) => ((r.data.errors && r.data.errors[0] && `${r.data.errors[0].path ? `${r.data.errors[0].path}: ` : ''}${r.data.errors[0].message}`) || r.data.error || t('rules.ui.failed'));
const inputsText = (s) => [s.when, ...s.values.map((v) => `${v.label} = ${v.value}`), ...(s.unavailable.length ? [t('rules.ai.unavailable', { list: s.unavailable.join(', ') })] : []), ...(s.hold ? [t('rules.ai.hold')] : []), ...(s.keypress ? [t('rules.ai.button', { v: s.keypress })] : []), ...(s.webhook ? [t('rules.ai.webhook', { v: s.webhook })] : [])].join('; ');

export function initRulesAi({ api, h, say, getRule, simInputNow, editor }) {
  let cfg = null;
  let rows = []; // one per scenario row on screen: { s, check, expect }
  let tests = [];
  const noId = (r) => { const { id, ...rest } = r; return rest; };

  // a saved case belongs to the stored rule, so the open rule must be saved and unchanged
  const stored = () => {
    const ed = editor();
    if (!ed.id || ed.dirty || ed.readOnly) { say(t('rules.ai.saveFirst')); return null; }
    return ed.id;
  };
  const url = (id, tail = '') => `/api/v1/rules/${encodeURIComponent(id)}/tests${tail}`;

  async function hint() {
    const u = await api('GET', '/api/v1/ai/usage');
    const left = u && u.ok ? t('rules.ai.left', { n: Math.max(0, u.data.limits.perHour - u.data.used.hour), max: u.data.limits.perHour }) : '';
    $('#sim-ai-hint').textContent = t('rules.ai.hint', { left, values: cfg.minimise !== 'names' ? t('rules.ai.values') : '' });
  }

  // ---- saved test cases -------------------------------------------------------------------------------------------
  function paintTests(results) {
    const by = new Map(((results && results.results) || []).map((r) => [r.id, r]));
    $('#tests-empty').hidden = tests.length > 0;
    $('#tests-table').hidden = tests.length === 0;
    $('#tests-table tbody').replaceChildren(...tests.map((x) => {
      const r = by.get(x.id);
      return h('tr', {}, h('td', {}, x.name, x.source === 'ai' ? h('span', { class: 'rd-tag' }, t('rules.ai.tag')) : null), h('td', {}, expectText(x.expect)),
        h('td', {}, r ? h('span', { class: r.pass ? 'rd-pass' : 'rd-fail' }, r.pass ? t('rules.ai.pass') : t('rules.ai.fail')) : '', r && !r.pass ? ` ${r.reason || t('rules.ai.actual', { what: expectText(r.actual) })}` : ''),
        h('td', {}, h('button', { type: 'button', 'data-del': x.id }, t('common.delete'))));
    }));
  }

  async function loadTests() {
    const ed = editor();
    tests = [];
    $('#tests-empty').textContent = ed.id ? t('rules.ui.testsEmpty') : t('rules.ai.saveFirstEmpty');
    for (const id of ['tests-save', 'tests-run']) $(`#${id}`).disabled = !ed.id;
    if (ed.id) { const r = await api('GET', url(ed.id)); if (r && r.ok) tests = r.data; }
    paintTests();
  }

  async function runTests() {
    const id = stored();
    if (!id) return;
    const r = await api('POST', url(id, '/run'), {});
    if (!r || !r.ok) { say((r && r.data.error) || t('rules.ui.failed')); return; }
    paintTests(r.data);
    say(r.data.total ? t('rules.ai.regression', { p: r.data.passed, n: r.data.total }) : t('rules.ai.noneToRun'));
  }

  async function save(list, source) {
    const id = stored();
    if (!id) return false;
    const r = await api('POST', url(id), { tests: list.map((x) => ({ ...x, source })) });
    if (!r || !r.ok) { say(errText(r || { data: {} })); return false; }
    tests = r.data;
    paintTests();
    say(tn('rules.ai.saved', list.length));
    return true;
  }

  $('#tests-run').addEventListener('click', runTests);
  $('#tests-table').addEventListener('click', async (ev) => {
    const id = ev.target.dataset && ev.target.dataset.del;
    if (!id || !stored() || !confirm(t('rules.ai.delConfirm'))) return;
    const r = await api('DELETE', url(editor().id, `/${encodeURIComponent(id)}`));
    if (r && r.ok) { tests = tests.filter((x) => x.id !== id); paintTests(); say(t('rules.ai.deleted')); } else say((r && r.data.error) || t('rules.ui.failed'));
  });

  // non-AI: the simulator inputs as they are on screen, expectation = chosen or what the simulator says now
  $('#tests-save').addEventListener('click', async () => {
    if (!stored()) return;
    const rule = getRule(true);
    if (!rule) return;
    const input = simInputNow();
    const now = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    if (!input.date) { input.date = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())}`; $('#simdate').value = input.date; } // saved as shown, not "today"
    if (!input.time) { input.time = `${p2(now.getHours())}:${p2(now.getMinutes())}`; $('#simtime').value = input.time; }
    const sel = $('#tests-expect').value;
    let expect = { fired: sel === 'fire' };
    if (!sel) {
      const r = await api('POST', '/api/v1/rules/simulate', { rule: noId(rule), input });
      if (!r || !r.ok) { say((r && r.data.error) || t('rules.ui.failed')); return; }
      expect = { fired: r.data.fired, ...(r.data.fired ? { branchIndex: r.data.branchIndex } : {}) };
    }
    if (await save([{ name: $('#tests-name').value.trim() || t('rules.ai.testName', { n: tests.length + 1 }), input, expect }], 'manual')) $('#tests-name').value = '';
  });

  // ---- Test with AI ---------------------------------------------------------------------------------------------------
  const busy = (on) => { for (const id of ['sim-ai-go', 'sim-ai-sum']) $(`#${id}`).disabled = on || (id === 'sim-ai-sum' && !rows.length); };

  function paintScenarios(data) {
    rows = data.scenarios.map((s) => ({ s, check: h('input', { type: 'checkbox', checked: true, 'aria-label': t('rules.ai.saveAria', { name: s.name }) }), expect: h('select', { 'aria-label': t('rules.ai.expectAria', { name: s.name }) }, h('option', { value: 'fire', selected: s.result.fired }, t('rules.ai.expectFire')), h('option', { value: 'nofire', selected: !s.result.fired }, t('rules.ai.expectNoFire'))) }));
    $('#sim-ai-table').hidden = !rows.length;
    $('#sim-ai-table tbody').replaceChildren(...rows.map(({ s, check, expect }) => {
      const r = s.result;
      const differs = (s.expect === 'fire' && !r.fired) || (s.expect === 'no-fire' && r.fired);
      return h('tr', {}, h('td', {}, check), h('td', {}, s.name), h('td', {}, inputsText(s.shown)), h('td', {}, LABEL(s.expect)),
        h('td', {}, h('strong', { class: `rd-badge ${r.fired ? 'fire' : 'nofire'}` }, r.fired ? t('rules.ui.expFire') : t('rules.ui.expNoFire')), r.held ? t('rules.ai.held') : '', differs ? h('div', { class: 'rd-mismatch' }, t('rules.ai.differs')) : null, h('div', {}, expect)),
        h('td', {}, s.why, r.fired ? '' : ` ${whyNot(r)}`));
    }));
    $('#sim-ai-rejected').replaceChildren(...data.rejected.map((x) => h('li', {}, t('rules.ai.rejected', { n: x.index + 1, errs: x.errors.join('; ') }))));
    $('#sim-ai-summary').replaceChildren();
    $('#sim-ai-save').disabled = !rows.length;
    busy(false);
  }

  $('#sim-ai-go').addEventListener('click', async () => {
    const rule = getRule(true);
    if (!rule) return;
    busy(true);
    say(t('rules.ai.asking'));
    const r = await api('POST', '/api/v1/ai/rules/scenarios', { rule: noId(rule), n: Math.min(10, Math.max(1, Number($('#sim-ai-n').value) || 6)) });
    if (!r) return;
    if (!r.ok) { say(errText(r)); busy(false); return; } // the table stays as it was
    paintScenarios(r.data);
    say(r.data.rejected.length ? tn('rules.ai.ranRej', r.data.scenarios.length, { r: r.data.rejected.length }) : tn('rules.ai.ran', r.data.scenarios.length));
    hint();
  });

  $('#sim-ai-sum').addEventListener('click', async () => {
    const rule = getRule(true);
    if (!rule || !rows.length) return;
    busy(true);
    say(t('rules.ai.asking'));
    const r = await api('POST', '/api/v1/ai/rules/scenarios/summary', { rule: noId(rule), scenarios: rows.map(({ s }) => ({ name: s.name, expect: s.expect, input: s.input })) });
    busy(false);
    if (!r) return;
    if (!r.ok) { say(errText(r)); return; } // the scenario table stays
    $('#sim-ai-summary').replaceChildren(h('p', { class: 'rd-text' }, t('rules.ai.summary')), h('p', {}, r.data.summary), h('ul', {}, r.data.points.map((x) => h('li', {}, x))));
    say('');
    hint();
  });

  $('#sim-ai-save').addEventListener('click', async () => {
    const picked = rows.filter((x) => x.check.checked);
    if (!picked.length) { say(t('rules.ai.tickOne')); return; }
    await save(picked.map(({ s, expect }) => {
      const fired = expect.value === 'fire';
      return { name: s.name, input: s.input, expect: { fired, ...(fired && s.result.fired ? { branchIndex: s.result.branchIndex } : {}) } };
    }), 'ai');
  });

  // ---- explain and review: text only, nothing here changes a rule ----------------------------------------------------------
  const level = () => ['names', 'states', 'log'].indexOf((cfg && cfg.minimise) || 'names');
  const answer = (d) => [h('p', { class: 'rd-text' }, t('rules.ai.explanation')), h('p', {}, d.summary), h('ul', {}, d.points.map((x) => h('li', {}, x)))];

  // after the simulator drew its result: "Explain this" needs the level "values" (it sends the trace facts)
  function afterSim(out, rule, input) {
    if (!cfg || level() < 1) return;
    const box = h('div', { class: 'rd-explain-box', 'aria-live': 'polite' });
    const btn = h('button', { type: 'button' }, t('rules.ai.explainThis'));
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      say(t('rules.ai.asking'));
      const r = await api('POST', '/api/v1/ai/rules/explain', { rule: noId(rule), input });
      btn.disabled = false;
      if (!r) return;
      if (!r.ok) { say(errText(r)); return; } // what is on screen stays
      box.replaceChildren(...answer(r.data));
      say('');
    });
    out.append(h('p', {}, btn), box);
  }

  // a rule log row: the button is hidden until settings say the level is "log"
  function logCell(e) {
    return h('td', {}, e.id ? h('button', { type: 'button', 'data-explain': String(e.id), hidden: !(cfg && level() === 2) }, t('rules.ui.th.explain')) : null);
  }
  $('#log').addEventListener('click', async (ev) => {
    const btn = ev.target.closest && ev.target.closest('[data-explain]');
    if (!btn) return;
    const tr = btn.closest('tr');
    const next = tr.nextElementSibling;
    if (next && next.dataset.explainFor === btn.dataset.explain) { next.remove(); return; }
    btn.disabled = true;
    say(t('rules.ai.asking'));
    const r = await api('POST', '/api/v1/ai/rules/explain', { logId: Number(btn.dataset.explain) });
    btn.disabled = false;
    if (!r) return;
    if (!r.ok) { say(errText(r)); return; }
    say('');
    tr.after(h('tr', { class: 'rd-explain', 'data-explain-for': btn.dataset.explain, 'data-rule': tr.dataset.rule || '' }, h('td', { colspan: '6' }, ...answer(r.data))));
  });

  const sevTag = (s) => { const k = `rules.ai.sev.${s}`; return h('span', { class: `rd-tag rd-sev-${s}` }, t(k) === k ? s : t(k)); };
  async function review() {
    const rule = getRule(true);
    if (!rule) { say(t('rules.ai.fixJson')); return; }
    const btn = $('#review');
    btn.disabled = true;
    say(t('rules.ai.asking'));
    const r = await api('POST', '/api/v1/ai/rules/review', { rule });
    btn.disabled = false;
    if (!r) return;
    if (!r.ok) { say(errText(r)); return; } // the previous findings stay
    say('');
    $('#rd-review').hidden = false;
    $('#rd-findings').replaceChildren(...(r.data.findings.length ? r.data.findings.map((f) => {
      const li = h('li', {}, sevTag(f.severity), ' ', h('span', { class: 'rd-tag' }, f.topic), f.path ? h('code', {}, ` ${f.path}`) : null, h('div', {}, f.message), f.suggestion ? h('div', { class: 'hint' }, t('rules.ai.suggestion', { s: f.suggestion })) : null, f.patchError ? h('div', { class: 'hint' }, t('rules.ai.noFix', { e: f.patchError })) : null);
      if (f.patch) {
        const b = h('button', { type: 'button' }, t('rules.ai.createDraft'));
        b.addEventListener('click', async () => {
          b.disabled = true;
          const a = await api('POST', '/api/v1/ai/rules/review/apply', { rule, patch: f.patch }); // the rule as it was reviewed
          if (!a) return;
          if (!a.ok) { b.disabled = false; say(errText(a)); return; }
          const d = a.data;
          say(d.status === 'pending' ? t('rules.ai.draftCreated') : t('rules.ai.draftFailed', { e: (d.errors[0] && d.errors[0].message) || d.status }));
          b.replaceWith(h('span', {}, d.status === 'pending' ? t('rules.ai.draftMade') : t('rules.ai.draftRejected'), h('a', { href: `/rules#ai-draft=${encodeURIComponent(d.id)}` }, t('rules.ai.view')), ' ', h('a', { href: '/ai' }, t('rules.ai.approveOnAi'))));
        });
        li.append(h('div', {}, b));
      }
      return li;
    }) : [h('li', {}, t('rules.ai.noFindings'))]), ...(r.data.dropped ? [h('li', { class: 'hint' }, tn('rules.ai.dropped', r.data.dropped))] : []));
  }
  $('#review').addEventListener('click', review);

  // ---- start-up -----------------------------------------------------------------------------------------------------
  api('GET', '/api/v1/settings/ai').then((r) => {
    if (!r || !r.ok) return;
    if (!r.data.ready) { // provider off or password off: no AI buttons (saved tests still work), but say what is missing
      $('#sim-ai').before(h('p', { class: 'ac-needs', id: 'sim-ai-needs' }, h('a', { href: '/ai-settings#provider' }, t('shell.needsSetup', { what: t('ai.needs.provider') }))));
      return;
    }
    cfg = r.data;
    $('#sim-ai').hidden = false;
    $('#review').hidden = false;
    for (const b of document.querySelectorAll('#log [data-explain]')) b.hidden = level() !== 2;
    hint();
  });

  return {
    afterSim,
    logCell,
    async onLoad() {
      $('#rd-review').hidden = true;
      $('#rd-findings').replaceChildren();
      rows = [];
      $('#sim-ai-table').hidden = true;
      $('#sim-ai-table tbody').replaceChildren();
      $('#sim-ai-rejected').replaceChildren();
      $('#sim-ai-summary').replaceChildren();
      $('#sim-ai-save').disabled = true;
      $('#sim-ai-sum').disabled = true;
      await loadTests();
      // the rule was just saved: run its test cases so a regression shows right away
      const id = editor().id;
      if (id && sessionStorage.getItem('rd-tests-after-save') === id) {
        sessionStorage.removeItem('rd-tests-after-save');
        if (tests.length) runTests();
      }
    },
  };
}
