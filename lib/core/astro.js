'use strict';
// Sunrise/sunset from the standard sunrise equation (NOAA simplified).
// Pure: no I/O, no timers. Accurate to roughly a minute, which is why every
// astro trigger also carries a user offset in minutes - the knob that absorbs
// both the algorithm's error and the user's own preference.

const RAD = Math.PI / 180;
const J2000 = 2451545;

function toJulian(date) { return date.getTime() / 86400000 + 2440587.5; }
function fromJulian(j) { return new Date((j - 2440587.5) * 86400000); }

// Declination and the equation-of-time-corrected solar transit instant for
// the given date/location - the shared core of sunTimes() and sunPosition().
function solarDeclinationAndTransit(date, latitude, longitude) {
  const lw = -longitude;
  const phi = latitude * RAD;
  const n = Math.round(toJulian(date) - J2000 - 0.0009 - lw / 360);
  const jStar = J2000 + 0.0009 + lw / 360 + n;

  const M = (357.5291 + 0.98560028 * (jStar - J2000)) % 360;
  const Mr = M * RAD;
  const C = 1.9148 * Math.sin(Mr) + 0.02 * Math.sin(2 * Mr) + 0.0003 * Math.sin(3 * Mr);
  const lambda = ((M + 102.9372 + C + 180) % 360) * RAD;

  const jTransit = jStar + 0.0053 * Math.sin(Mr) - 0.0069 * Math.sin(2 * lambda);
  const delta = Math.asin(Math.sin(lambda) * Math.sin(23.44 * RAD));
  return { phi, delta, jTransit };
}

// Returns { sunrise: Date, sunset: Date } in UTC, or null values in polar
// day/night where the sun never crosses the horizon on that date.
function sunTimes(date, latitude, longitude) {
  const { phi, delta, jTransit } = solarDeclinationAndTransit(date, latitude, longitude);

  // -0.83 deg: refraction plus the sun's radius, the usual sunrise definition
  const cosOmega = (Math.sin(-0.83 * RAD) - Math.sin(phi) * Math.sin(delta)) /
                   (Math.cos(phi) * Math.cos(delta));
  if (cosOmega > 1) return { sunrise: null, sunset: null, reason: 'polarNight' };
  if (cosOmega < -1) return { sunrise: null, sunset: null, reason: 'polarDay' };

  const omega = Math.acos(cosOmega) / RAD;
  return {
    sunrise: fromJulian(jTransit - omega / 360),
    sunset: fromJulian(jTransit + omega / 360),
    reason: null,
  };
}

// Sun's elevation (° above horizon, negative = below) and azimuth (compass
// bearing: 0°/360°=North, 90°=East, 180°=South, 270°=West, clockwise) at the
// exact instant `date` (unlike sunTimes()'s `date`, time-of-day matters here).
function sunPosition(date, latitude, longitude) {
  const { phi, delta, jTransit } = solarDeclinationAndTransit(date, latitude, longitude);
  const J = toJulian(date);
  // Hour angle: 0 at solar transit, negative before (morning/east),
  // positive after (afternoon/west) - wrapped defensively to (-180, 180].
  const H = (((J - jTransit) * 360) % 360 + 540) % 360 - 180;
  const Hr = H * RAD;
  const elevation = Math.asin(Math.sin(phi) * Math.sin(delta) +
                               Math.cos(phi) * Math.cos(delta) * Math.cos(Hr)) / RAD;
  // South-based azimuth (atan2 form avoids the acos hemisphere-flip branch
  // and the division-by-zero at the poles/zenith), then rotated to compass
  // bearing (0=N) by +180°.
  const azSouth = Math.atan2(Math.sin(Hr), Math.cos(Hr) * Math.sin(phi) - Math.tan(delta) * Math.cos(phi));
  const azimuth = ((azSouth / RAD) + 180 + 360) % 360;
  return { elevation, azimuth };
}

// Diffuse share of global horizontal radiation from the clearness index kt (Erbs et al. 1982). Moved here from
// sunvent.wallBeam so the PV forecast and the wall beam use the same split.
function diffuseFraction(kt) {
  return kt <= 0.22 ? 1 - 0.09 * kt : kt <= 0.8 ? 0.9511 - 0.1604 * kt + 4.388 * kt ** 2 - 16.638 * kt ** 3 + 12.336 * kt ** 4 : 0.165;
}

// Intl.DateTimeFormat construction is expensive (ICU) and these run on every rules pass: one formatter
// per (kind, zone). A bad zone throws from the constructor, so nothing invalid is ever cached.
const dtfCache = new Map();
function dtf(kind, timeZone, locale, opts) {
  const k = `${kind}|${timeZone}`;
  let f = dtfCache.get(k);
  if (!f) { f = new Intl.DateTimeFormat(locale, { timeZone, ...opts }); dtfCache.set(k, f); }
  return f;
}

// Minutes since local midnight for a UTC instant, in the given IANA zone.
// Intl is the only timezone database available without a dependency.
function localMinutes(date, timeZone) {
  const p = dtf('hm', timeZone, 'en-GB', { hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(date);
  const h = Number(p.find((x) => x.type === 'hour').value);
  const m = Number(p.find((x) => x.type === 'minute').value);
  return h * 60 + m;
}

// 0 = Sunday .. 6 = Saturday, in the given zone.
function localWeekday(date, timeZone) {
  const name = dtf('wd', timeZone, 'en-US', { weekday: 'short' }).format(date);
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(name);
}

// Calendar date for a UTC instant, in the given zone - what 'once' and
// 'yearly' triggers compare against.
function localDate(date, timeZone) {
  const p = dtf('ymd', timeZone, 'en-GB', { year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  return {
    year: Number(p.find((x) => x.type === 'year').value),
    month: Number(p.find((x) => x.type === 'month').value),
    day: Number(p.find((x) => x.type === 'day').value),
  };
}

// What the engine actually asks for: today's astro minutes in local time.
function astroMinutes(nowDate, latitude, longitude, timeZone) {
  const t = sunTimes(nowDate, latitude, longitude);
  return {
    sunriseMin: t.sunrise ? localMinutes(t.sunrise, timeZone) : null,
    sunsetMin: t.sunset ? localMinutes(t.sunset, timeZone) : null,
    reason: t.reason,
  };
}

// Calendar-only, no timezone needed - year/month/day already come from a
// resolved local calendar (localDate()). UTC-based Date math avoids any DST
// surprises while computing weekday-of-month arithmetic.
function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// ordinal 1-4: the Nth occurrence of `weekday` in the month; ordinal 5 (or
// anything else): the LAST occurrence, whichever day that lands on. weekday
// uses the same 0=Sunday..6=Saturday convention as localWeekday().
function nthWeekdayOfMonth(year, month, weekday, ordinal) {
  const firstDow = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const firstOccurrence = 1 + ((weekday - firstDow + 7) % 7);
  const dim = daysInMonth(year, month);
  if (ordinal >= 1 && ordinal <= 4) {
    const day = firstOccurrence + (ordinal - 1) * 7;
    return day <= dim ? day : null;
  }
  let day = firstOccurrence;
  while (day + 7 <= dim) day += 7;
  return day;
}

module.exports = {
  sunTimes, sunPosition, diffuseFraction, dtf, localMinutes, localWeekday, localDate, astroMinutes, nthWeekdayOfMonth,
};
