'use strict';

// A small but representative HCU system state. Always a fresh deep copy.
const dev = (id, label, modelType, channels) => ({
  id, label, modelType,
  functionalChannels: Object.fromEntries(Object.entries(channels).map(([i, c]) =>
    [i, { index: Number(i), deviceId: id, groups: [], ...c }])),
});
const ch0 = (extra = {}) => ({ unreach: false, ...extra });

function systemState() {
  return JSON.parse(JSON.stringify({
    groups: {
      R1: { id: 'R1', type: 'META', label: 'Wohnzimmer' },
      R2: { id: 'R2', type: 'META', label: 'Bad' },
      H1: { id: 'H1', type: 'HEATING', label: 'Heizung Bad', metaGroupId: 'R2', setPointTemperature: 21, minTemperature: 5, maxTemperature: 30 },
    },
    devices: {
      LAMP: dev('LAMP', 'Lampe', 'HmIP-PS', { 0: ch0(), 1: { on: false, groups: ['R1'] } }),
      DIMMER: dev('DIMMER', 'Dimmer', 'HmIP-BDT', { 0: ch0(), 1: { dimLevel: 0.5, on: true, groups: ['R1'] } }),
      HUE: dev('HUE', 'Farblampe', 'HUE', { 0: ch0(), 1: { dimLevel: 0.6, hue: 30, saturationLevel: 0.65, groups: ['R1'] } }),
      SHUTTER: dev('SHUTTER', 'Rollladen', 'HmIP-BROLL', { 0: ch0(), 1: { shutterLevel: 0.25, slatsLevel: 0.1, groups: ['R2'] } }),
      THERMO: dev('THERMO', 'Thermostat', 'HmIP-WTH', {
        0: ch0({ lowBat: false }),
        1: { actualTemperature: 21.5, humidity: 45, setPointTemperature: 20, groups: ['H1'] },
      }),
      CONTACT: dev('CONTACT', 'Fensterkontakt', 'HmIP-SWDO', { 0: ch0(), 1: { windowState: 'OPEN' } }),
      PSM: dev('PSM', 'Steckdose', 'HmIP-PSM', {
        0: ch0(), 1: { on: true, currentPowerConsumption: 12.3, energyCounter: 4.56, groups: ['R1'] },
      }),
      LOCK: dev('LOCK', 'Haustuer', 'HmIP-DLD', { 0: ch0(), 1: { lockState: 'LOCKED' } }),
      OFFLINE: dev('OFFLINE', 'Offline', 'HmIP-PS', { 0: ch0({ unreach: true }), 1: { on: true } }),
      PLUGIN: { ...dev('PLUGIN', 'Fremdplugin Lampe', 'PLUGIN_EXTERNAL', { 0: ch0(), 1: { dimLevel: 0.3, on: true } }), type: 'PLUGIN_EXTERNAL' },
      EVIL: dev('EVIL', '<img src=x onerror=alert(1)>', 'HmIP-PS', { 0: ch0(), 1: { on: true } }),
    },
    home: { timeZoneId: 'Europe/Berlin' },
  }));
}

module.exports = { systemState };
