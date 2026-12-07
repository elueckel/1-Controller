'use strict';

// Pure: one draft phone page per room, built from what the registry already knows. Drafts only, never published.
// Allowlist by capability: anything not listed (lock above all) never becomes a tile; no scene/automation tiles.
const { MAX_TILES, SHOW_ATTRS } = require('./store');
const { powerOf } = require('./model');
const { isGroupReading } = require('../connectors/homematic/mapping');

const KIND = {
  switch: ['tiles', 'light', 'toggle', 'lights'], dimmer: ['tiles', 'light', 'toggle', 'lights'], colour: ['tiles', 'light', 'toggle', 'lights'],
  shutter: ['tiles', 'blind', 'level', 'shutters'], setpoint: ['tiles', 'heat', 'setpoint', 'heating'],
  temperature: ['values', 'value', 'none', 'values'], humidity: ['values', 'value', 'none', 'values'], appliance: ['values', 'value', 'none', 'values'],
};

// lang is accepted for symmetry with the page text; the draft labels are the device names as they are.
function starterPanels(registry, { existingNames = [], lang } = {}) { // eslint-disable-line no-unused-vars
  const have = new Set(existingNames.map((n) => String(n).trim().toLowerCase()));
  const byRoom = new Map();
  for (const e of registry.list()) {
    const k = KIND[e.capability];
    if (!e.present || !k || !e.room || e.room === 'No room' || isGroupReading(e, registry)) continue; // group readings: the thermostat tile shows them already
    if (!byRoom.has(e.room)) byRoom.set(e.room, { name: e.room, rooms: [e.room], values: [], tiles: [], counts: { lights: 0, shutters: 0, heating: 0, values: 0 } });
    const p = byRoom.get(e.room);
    // ponytail: a room over MAX_TILES keeps its first devices; split into several pages if that ever matters
    if (p.tiles.length + p.values.length >= MAX_TILES) continue;
    const tile = { label: e.alias || e.name, sub: '', icon: k[1], visibleTo: 'household', link: { type: 'entity', entityId: e.id, action: k[2] } };
    // pre-ticked like the editor does: power only with a sibling (strict validation needs it), humidity when the thermostat reports it
    const extra = [];
    if (k[0] === 'tiles' && SHOW_ATTRS[e.capability]) {
      if (SHOW_ATTRS[e.capability].includes('power') && powerOf(e, registry)) extra.push({ attr: 'power' });
      if (e.capability === 'setpoint' && ((registry.getState(e.id) || {}).attrs || {}).humidity !== undefined) extra.push({ attr: 'humidity' });
    }
    if (extra.length) tile.show = { extra };
    p[k[0]].push(tile);
    p.counts[k[3]] += 1;
  }
  return [...byRoom.values()].filter((p) => p.tiles.length + p.values.length > 0 && !have.has(p.name.toLowerCase()));
}

module.exports = { starterPanels };
