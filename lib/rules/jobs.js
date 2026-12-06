'use strict';
// #9/#10: persisted follow-up actions ("switch on for X minutes" / "switch on
// until <condition no longer holds>"). Extracted the same way lib/simulator.js
// is - dependencies arrive as parameters, not through globals, so this runs
// under a plain test without the plugin or an HCU connection.

// Runs from the existing tick/poll loop (evaluateAll()), not a new timer.
function runDueJobs({ store, buildContext, runAction, evalCondition, now = Date.now() }) {
  for (const job of store.dueJobs(now)) {
    // a follow-up is only ever "off" (switch off, or dim to level 0); a planted or restored row of any other shape is discarded
    const a = job.action;
    const isDim = Boolean(a) && a.type === 'dim' && a.level === 0;
    if (!(a && ((a.type === 'switch' && a.on === false) || isDim))) {
      store.deleteJob(job.id);
      store.append({ verdict: 'error', ruleId: job.ruleId, message: 'Geplante Aktion verworfen', detail: 'nur Ausschalten erlaubt' });
      continue;
    }
    job.action = { type: isDim ? 'dim' : 'switch', entityId: a.entityId, ...(isDim ? { level: 0 } : { on: false }), ...(typeof a.label === 'string' ? { label: a.label } : {}) };
    if (job.recheck) {
      const r = evalCondition(job.recheck, buildContext(), 'Nachprüfung');
      if (r.pass) {
        store.rescheduleJob(job.id, now + (Number(job.recheck.extendMin) || 5) * 60000);
        store.append({ verdict: 'info', ruleId: job.ruleId, message: 'Ausstehende Aktion verlängert', detail: r.fact });
        continue;
      }
    }
    const rule = store.get(job.ruleId);
    // Deleted before running: at-most-once semantics, matching this codebase's
    // existing tolerance elsewhere for a narrow crash window.
    store.deleteJob(job.id);
    if (!rule) continue;
    runAction(job.action, rule, buildContext())
      .then((what) => store.append({ verdict: 'fired', ruleId: rule.id, ruleName: rule.name, message: 'Geplante Aktion ausgeführt', detail: what }))
      .catch((err) => store.append({ verdict: 'error', ruleId: rule.id, ruleName: rule.name, message: 'Geplante Aktion fehlgeschlagen', detail: err.message }));
  }
}

// Called after a switch action turns something ON, or a dim action sets a level above 0
// (the follow-up of a dim is a level-0 dim; the Arbiter turns that into off).
function scheduleFollowUp(store, rule, action, now = Date.now()) {
  const offAction = action.type === 'dim'
    ? { type: 'dim', entityId: action.entityId, label: action.label, level: 0 }
    : { type: 'switch', entityId: action.entityId, label: action.label, on: false };
  // ponytail: cancelJobs is optional so stub stores in tests keep working
  if (store.cancelJobs) store.cancelJobs(rule.id, offAction);
  let first = null;
  if (action.onForMin || action.onForS) {
    first = now + (Number(action.onForMin || 0) * 60 + Number(action.onForS || 0)) * 1000;
    store.scheduleJob({ ruleId: rule.id, dueAt: first, action: offAction, recheck: null });
  }
  if (action.recheck) {
    const extendMin = Number(action.recheck.extendMin) || 5;
    const due = now + extendMin * 60000;
    store.scheduleJob({ ruleId: rule.id, dueAt: due, action: offAction, recheck: action.recheck });
    if (first === null || due < first) first = due;
  }
  return first; // earliest due time, so the runtime can wake up for it
}

module.exports = { runDueJobs, scheduleFollowUp };
