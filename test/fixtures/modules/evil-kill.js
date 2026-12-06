'use strict';
// Speed bumps in the runner: the signalling calls are gone (process.reallyExit stays, process.exit needs it).
module.exports = function start(api) {
  for (const k of ['kill', '_kill', 'abort']) api.log('info', `${k} ${typeof process[k]}`);
};
