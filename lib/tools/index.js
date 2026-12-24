'use strict';
// Copied from homematic-tools 1.5.0 (269c6a4) on 2026-12-24 so the plugin builds without the private git dependency.
// The library stays the source for other plugins; there is no automatic sync.
module.exports = {
  webAuth: require('./webAuth'),
  designSystem: require('./designSystem'),
  legal: require('./legal'),
  smtp: require('./smtp'),
  archiver: require('./archiver'),
  smbClient: require('./smbClient'),
  rotation: require('./rotation'),
};
