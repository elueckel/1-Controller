'use strict';

const { localMinutes, localDate, dtf } = require('./astro');
const { addDays } = require('./holidays');

// UTC ms of local wall-clock {year,month,day} + minute in the zone. Starts from
// the zone-less guess and corrects twice by the observed local offset, which
// settles across DST changes.
function zonedMs({ year, month, day }, minute, tz) {
  const target = Date.UTC(year, month - 1, day) / 60000 + minute; // "local minutes" since epoch
  let ms = target * 60000;
  for (let i = 0; i < 2; i++) {
    const d = new Date(ms);
    const l = localDate(d, tz);
    const got = Date.UTC(l.year, l.month - 1, l.day) / 60000 + localMinutes(d, tz);
    ms += (target - got) * 60000;
  }
  return ms;
}

// Last millisecond of the local day.
function endOfDay(nowMs, tz) {
  const t = localDate(new Date(nowMs), tz);
  return zonedMs(addDays(t.year, t.month, t.day, 1), 0, tz) - 1;
}

function hhmm(ms, tz) {
  return dtf('hhmm', tz, 'en-GB', { hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(ms));
}

module.exports = { localMinutes, zonedMs, endOfDay, hhmm };
