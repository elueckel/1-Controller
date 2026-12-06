'use strict';
const assert = require('node:assert');
const { sunTimes, sunPosition, astroMinutes, localMinutes, localWeekday } = require('../lib/core/astro');

// At the equator on an equinox the sun rises near 06:00 and sets near 18:00
// local solar time. This checks the implementation, not the last minute of
// accuracy - the algorithm itself is good to a few minutes, which is why every
// astro trigger carries an adjustable offset.
const equinox = new Date('2026-03-20T12:00:00Z');
const eq = sunTimes(equinox, 0, 0);
const riseUtc = eq.sunrise.getUTCHours() * 60 + eq.sunrise.getUTCMinutes();
const setUtc = eq.sunset.getUTCHours() * 60 + eq.sunset.getUTCMinutes();
assert.ok(Math.abs(riseUtc - 360) < 15, `Sonnenaufgang am Aequator ~06:00 UTC, war ${riseUtc}`);
assert.ok(Math.abs(setUtc - 1080) < 15, `Sonnenuntergang am Aequator ~18:00 UTC, war ${setUtc}`);

// Northern summer: long day. Northern winter: short day. Same place.
const summer = sunTimes(new Date('2026-06-21T12:00:00Z'), 53.55, 9.99);
const winter = sunTimes(new Date('2026-12-21T12:00:00Z'), 53.55, 9.99);
const dayLength = (t) => (t.sunset - t.sunrise) / 3600000;
assert.ok(dayLength(summer) > 16, `Hamburg im Juni ueber 16 h, war ${dayLength(summer).toFixed(1)}`);
assert.ok(dayLength(winter) < 8, `Hamburg im Dezember unter 8 h, war ${dayLength(winter).toFixed(1)}`);

// Polar night must report "no sunrise" rather than a nonsense time.
const polar = sunTimes(new Date('2026-12-21T12:00:00Z'), 78, 15);
assert.strictEqual(polar.sunrise, null);
assert.strictEqual(polar.reason, 'polarNight');
const midnightSun = sunTimes(new Date('2026-06-21T12:00:00Z'), 78, 15);
assert.strictEqual(midnightSun.reason, 'polarDay');

// astroMinutes returns local minutes, so summer time has to be applied.
const berlinSummer = astroMinutes(new Date('2026-06-21T12:00:00Z'), 53.55, 9.99, 'Europe/Berlin');
const utcSummer = astroMinutes(new Date('2026-06-21T12:00:00Z'), 53.55, 9.99, 'UTC');
assert.strictEqual(((berlinSummer.sunriseMin - utcSummer.sunriseMin) + 1440) % 1440, 120,
  'MESZ liegt zwei Stunden vor UTC');

// Timezone helpers
assert.strictEqual(localMinutes(new Date('2026-08-25T04:30:00Z'), 'Europe/Berlin'), 6 * 60 + 30);
assert.strictEqual(localWeekday(new Date('2026-08-25T12:00:00Z'), 'Europe/Berlin'), 2, '25.08.2026 ist ein Dienstag');

// sunPosition: Berlin at 10:00 UTC on the summer solstice. Solar noon there
// falls near 11:06 UTC (longitude 13.405E is ~53.6 min of arc east of
// Greenwich noon), so 10:00 UTC is roughly 66 min - about 16.5 deg of hour
// angle - before transit, not AT transit. Hand-computed via the elevation
// formula (sin(elev) = sin(phi)sin(delta) + cos(phi)cos(delta)cos(H), phi=
// 52.52, delta=23.44, H=-16.5) gives ~58.3 deg, matching the implementation
// (not the naively-assumed ~60.9 deg at-transit figure).
const berlinPos = sunPosition(new Date('2026-06-21T10:00:00Z'), 52.52, 13.405);
assert.ok(Math.abs(berlinPos.elevation - 58.06) < 1, `Berlin Sonnenhoehe ~58 Grad, war ${berlinPos.elevation.toFixed(2)}`);
assert.ok(Math.abs(berlinPos.azimuth - 148.9) < 2, `Berlin Azimut ~149 Grad (noch vor Sonnenmittag), war ${berlinPos.azimuth.toFixed(2)}`);

// sunPosition: equator, spring equinox, 09:00 UTC - three hours before the
// ~12:00 UTC transit implied by sunTimes()'s own equinox sunrise/sunset
// numbers above, so elevation is well under the transit's ~90 deg-delta.
const eqPos = sunPosition(new Date('2026-03-20T09:00:00Z'), 0, 0);
assert.ok(Math.abs(eqPos.elevation - 43) < 2, `Aequator Sonnenhoehe ~43 Grad, war ${eqPos.elevation.toFixed(2)}`);
assert.ok(Math.abs(eqPos.azimuth - 90) < 2, `Aequator Azimut ~90 Grad (Osten, vormittags), war ${eqPos.azimuth.toFixed(2)}`);

// Polar day: sunTimes() reports no crossing at all, but sunPosition() must
// still return a finite, sensible (sun-is-up) elevation for the same instant
// - no crash, no NaN, no special-casing needed.
const polarPos = sunPosition(new Date('2026-06-21T00:00:00Z'), 78, 15);
assert.ok(Number.isFinite(polarPos.elevation) && Number.isFinite(polarPos.azimuth),
  'Sonnenstand bei Mitternachtssonne muss endliche Werte liefern');
assert.ok(polarPos.elevation > 0, `Mitternachtssonne steht ueber dem Horizont, war ${polarPos.elevation.toFixed(2)}`);

console.log('astro-test: alle Pruefungen bestanden');
