'use strict';
module.exports = function start(api) { api.publish([{ deviceId: 'a', name: 'x'.repeat(700000) }], {}); };
