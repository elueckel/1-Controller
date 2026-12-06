// ported from Advanced Climate 2.15, keep in sync
'use strict';

// Pure 'HH:MM' helpers, no I/O, no config knowledge. Extracted because
// HeatWarning's time-gated triggers and index.js#checkForecastSchedule's
// poll-time comparison both need identical local-time-of-day arithmetic —
// three independent copies of "compare against HH:MM in the home's
// timezone" is exactly the kind of drift that caused checkForecastSchedule
// to compare against the CONTAINER's clock (effectively UTC) instead of the
// home's, unlike every other time check in this codebase.

function parseTimeToMinutes(hhmm) {
  if (typeof hhmm !== 'string') return null;
  const m = hhmm.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function minutesToTime(mins) {
  const wrapped = ((mins % 1440) + 1440) % 1440;
  const h = Math.floor(wrapped / 60);
  const m = wrapped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function localMinutesOfDay(ms, timeZone) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timeZone || 'UTC', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(ms));
  const h = Number(parts.find((p) => p.type === 'hour').value);
  const m = Number(parts.find((p) => p.type === 'minute').value);
  return h * 60 + m;
}

function addMinutes(hhmm, mins) {
  const base = parseTimeToMinutes(hhmm);
  if (base === null) return hhmm;
  return minutesToTime(base + mins);
}

function laterTime(a, b) {
  const ma = parseTimeToMinutes(a);
  const mb = parseTimeToMinutes(b);
  if (ma === null) return b;
  if (mb === null) return a;
  return ma >= mb ? a : b;
}

module.exports = { parseTimeToMinutes, minutesToTime, localMinutesOfDay, addMinutes, laterTime };
