'use strict';

// Pure: HCU model type (HmIP-WTH-2, HmIPW-DRS8, 'HEATING') -> catalogue key and readable text.
// ponytail: short list of common types; an unknown model shows as the raw model string (nothing invented). Extend devtype.* in the catalogues.
function typeKey(model) {
  if (typeof model !== 'string' || !model) return '';
  return model.toUpperCase().replace(/^HM(IP)?W?-/, '').split('-')[0];
}

// T = (key) => text; returns the key itself for an unknown entry (same as i18n.t).
function typeText(T, model) {
  const key = typeKey(model);
  if (!key) return '';
  const k = `devtype.${key}`;
  const r = T(k);
  return r && r !== k ? r : String(model);
}

module.exports = { typeKey, typeText };
