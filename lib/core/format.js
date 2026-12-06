'use strict';

const i18n = require('./i18n');

const sentence = (s) => { const t = String(s).toLowerCase(); return t.charAt(0).toUpperCase() + t.slice(1); };
const num = (v, unit) => `${Number(Number(v).toFixed(2))}${unit ? ` ${unit}` : ''}`;

// lang (admin pages only): words come from the catalogue; without it the English text stays, the user port and panels rely on that.
function formatValue(entity, state, lang) {
  const w = (key, en) => (lang ? i18n.t(lang, `val.${key}`) : en);
  const word = (v) => { // LOCKED, TILTED, RUNNING ...: catalogue word, else the sentence-cased value
    if (lang) { const k = `val.${String(v).toLowerCase()}`; const r = i18n.t(lang, k); if (r !== k) return r; }
    return sentence(v);
  };
  if (!state) return w('unknown', 'Unknown');
  if (state.available === false) return w('unavailable', 'Unavailable');
  const v = state.value;
  switch (entity.capability) {
    case 'switch': return v ? w('on', 'On') : w('off', 'Off');
    case 'dimmer':
    case 'colour': return Number(v) === 0 ? w('off', 'Off') : `${Math.round(Number(v) * 100)} %`;
    case 'shutter':
      if (Number(v) === 0) return w('open', 'Open');
      if (Number(v) === 1) return w('closed', 'Closed');
      return lang ? i18n.t(lang, 'val.closedPct', { pct: Math.round(Number(v) * 100) }) : `${Math.round(Number(v) * 100)} % closed`;
    case 'lock':
    case 'appliance': // prep for 4b
    case 'contact': return word(v);
    case 'battery': return v ? w('low', 'Low') : w('ok', 'OK');
    case 'alarm': return v ? w('alarm', 'Alarm') : w('ok', 'OK');
    case 'mode': return sentence(String(v).replace(/_/g, ' '));
    case 'button': return '—';
    case 'motion':
    case 'presence':
    case 'moisture':
    case 'water':
    case 'rain':
    case 'signal': return typeof v === 'boolean' ? (v ? w('yes', 'Yes') : w('no', 'No')) : String(v);
    default: return typeof v === 'number' ? (lang ? `${i18n.fmtNumber(lang, Number(v.toFixed(2)))}${entity.unit ? ` ${entity.unit}` : ''}` : num(v, entity.unit)) : String(v);
  }
}

module.exports = { formatValue, sentence, num };
