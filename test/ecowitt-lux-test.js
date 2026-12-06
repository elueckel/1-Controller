'use strict';
// Ecowitt illuminance (lx) derived from solar radiation (W/m2): additional value, only from an accepted solar reading.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { itemsFrom, CLIMATE_FIELDS, LUX_PER_WM2 } = require('../lib/connectors/ecowitt/EcowittConnector');
const { parseEcowittPost } = require('../lib/connectors/ecowitt/ecowittPush');

const items = (body) => itemsFrom(parseEcowittPost(body).raw, 'Outdoor');
const lux = (body) => items(body).find((i) => i.field === 'solar_and_uvi.illuminance');
const solar = (body) => items(body).find((i) => i.field === 'solar_and_uvi.solar');

assert.strictEqual(LUX_PER_WM2, 126.7);
assert.strictEqual(lux('solarradiation=0').value, 0);
assert.strictEqual(lux('solarradiation=100').value, 12670);
assert.strictEqual(lux('solarradiation=2000').value, 253400);
assert.strictEqual(lux('solarradiation=123.45').value, Math.round(123.45 * 126.7));
const l = lux('solarradiation=100');
assert.strictEqual(l.capability, 'illumination');
assert.strictEqual(l.unit, 'lx');
// W/m2 stays, unchanged capability
assert.strictEqual(solar('solarradiation=100').value, 100);
assert.strictEqual(solar('solarradiation=100').capability, 'solarRadiation');
// rejected or missing solar -> no lux
for (const b of ['solarradiation=2000.5', 'solarradiation=NaN', 'solarradiation=--', 'solarradiation=', 'solarradiation=-1', 'solarradiation=1e3', 'solarradiation=1&solarradiation=2', 'tempf=50', 'uv=3']) {
  assert.strictEqual(lux(b), undefined, b);
}
assert.strictEqual(solar('solarradiation=2001'), undefined);
// lux is never accepted from the network
assert.strictEqual(parseEcowittPost('solar_and_uvi.illuminance=5&illuminance=5&lux=5').raw.solar_and_uvi, undefined);
assert.strictEqual(lux('illuminance=5&lux=5'), undefined);
// Climate signal mapping unchanged
assert.deepStrictEqual(CLIMATE_FIELDS, {
  outdoorTemperature: 'outdoor.temperature', outdoorHumidity: 'outdoor.humidity', solarRadiation: 'solar_and_uvi.solar',
  rainRate: ['rainfall.rain_rate', 'rainfall_piezo.rain_rate'], raining: 'raining', windSpeed: 'wind.wind_speed',
  windGust: 'wind.wind_gust', windDirection: 'wind.wind_direction',
});
// names in both languages, different
const name = (f, k) => new RegExp(`"ecowitt\\.field\\.${k}": "([^"]+)"`).exec(f)[1];
const de = fs.readFileSync(path.join(__dirname, '../lib/web/app/i18n-de.mjs'), 'utf8');
const en = fs.readFileSync(path.join(__dirname, '../lib/web/app/i18n-en.mjs'), 'utf8');
assert.strictEqual(name(de, 'solar_and_uvi\\.illuminance'), 'Helligkeit (aus Sonneneinstrahlung)');
assert.strictEqual(name(en, 'solar_and_uvi\\.illuminance'), 'Illuminance (from solar radiation)');
console.log('ecowitt-lux: ok');
