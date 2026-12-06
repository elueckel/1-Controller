'use strict';

// Pure unit conversion helpers (subset of the Climate plugin's units.js).

function fToC(f) { return (f - 32) * 5 / 9; }
function inToMm(inches) { return inches * 25.4; }
function inHgToHpa(inHg) { return inHg / 0.0295299830714; }
function mphToKmh(mph) { return mph * 1.609344; }

module.exports = { fToC, inToMm, inHgToHpa, mphToKmh };
