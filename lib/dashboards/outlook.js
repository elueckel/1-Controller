'use strict';

// Pure functions of the 7 day outlook on the dashboards (energy, climate, weather). Display only; no state, no I/O, nothing is switched.
// expectedUse() is the whole consumption model: a later learning stage replaces just this function.

const DAYS = 7;
const TREND_FROM = 3; // days ahead from which a day is only a tendency ("from day 4")
const MIN_HISTORY = 7;
const BEST_OF = 3; // only the days a forecast can be relied on compete for "best day"

const aheadOf = (date, today) => Math.round((Date.parse(date) - Date.parse(today)) / 86400000);
// ponytail: fixed heuristic, not a measured error: +-15 % today / day 1 growing by 5 points a day to +-45 % on day 7; replace with the forecast's own past error once that is recorded
const spread = (ahead) => (15 + 5 * Math.min(DAYS - 1, Math.max(0, ahead))) / 100;
// ponytail: the same idea for temperatures, in kelvin: 1 K up to tomorrow, then 0.5 K more per day
const tempSpread = (ahead) => 1 + Math.max(0, ahead - 1) * 0.5;
const around = (v, u) => [Math.max(0, v * (1 - u)), v * (1 + u)];

// -> 'rain' | 'sun' | 'mixed' | 'cloud' | null (nothing known)
function sky({ precip = null, chance = null, cloud = null }) {
  if (precip >= 1 || chance >= 60) return 'rain';
  if (cloud === null) return null;
  return cloud < 35 ? 'sun' : cloud < 70 ? 'mixed' : 'cloud';
}

// Expected consumption of one day in kWh, or null with too little history.
// history [{date, kWh, heatKWh}] of the last weeks; day {date, hdd|null}; heatPerHdd = kWh per heating degree day or null.
// Mean of the same weekday (of all days while a weekday has fewer than 2); with a heating figure the heating part is taken out of the history and added again from the day's degree days.
function expectedUse(history, day, heatPerHdd = null) {
  const used = history.filter((h) => h.kWh > 0);
  if (used.length < MIN_HISTORY) return null;
  const weekday = (d) => new Date(`${d}T12:00:00Z`).getUTCDay();
  const same = used.filter((h) => weekday(h.date) === weekday(day.date));
  const list = same.length >= 2 ? same : used;
  const split = heatPerHdd !== null && day.hdd !== null;
  const base = list.reduce((a, h) => a + (split ? Math.max(0, h.kWh - (h.heatKWh || 0)) : h.kWh), 0) / list.length;
  return split ? base + heatPerHdd * day.hdd : base;
}

// day balance use - PV as a range: > 0 grid import, < 0 surplus
// ponytail: netted over the whole day, as if a battery moved every surplus into the evening; without one the real import is higher (hourly balance if that matters)
function netRange(pv, use, u) {
  const half = (u * (pv + use)) / 2;
  return [use - pv - half, use - pv + half];
}

// index of the day with the most PV left over, among the reliable days; -1 without PV. skipToday: the day is mostly over.
function bestDay(days, skipToday = false) {
  let best = -1;
  let top = -Infinity;
  days.forEach((d, i) => {
    if (d.ahead >= BEST_OF || (skipToday && d.ahead === 0) || !(d.pv > 0)) return;
    const v = d.pv - (d.use || 0);
    if (v > top) { top = v; best = i; }
  });
  return best;
}

module.exports = { DAYS, TREND_FROM, MIN_HISTORY, aheadOf, spread, tempSpread, around, sky, expectedUse, netRange, bestDay };
