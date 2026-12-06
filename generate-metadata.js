'use strict';
// Prints the de.eq3.hmip.plugin.metadata label as single-line JSON; build.sh
// passes it via --label. Deliberately not a multi-line LABEL in the Dockerfile:
// escaping plus base64 icon data makes that fragile.
const pkg = require('./package.json');
const { legal } = require('homematic-tools');
const { pngIcon } = require('./lib/web/appIcon');

// The logo PNG comes from the same code as the app icons (lib/web/appIcon.js): no dependency, no asset to maintain.
const buildIcon = (size = 128) => pngIcon(size, { square: true }).toString('base64');

const metadata = {
  // Same id scheme as the sibling plugins that install cleanly.
  pluginId: process.env.PLUGIN_ID || 'de.lueckel.advanced-controller',
  issuer: legal.AUTHOR,
  version: pkg.version,
  hcuMinVersion: '1.4.7',
  scope: 'LOCAL',                      // no internet needed: everything is local
  friendlyName: { de: '1 Controller', en: '1 Controller' },
  description: {
    de: 'Einheitliche Übersicht aller Homematic-IP-Geräte: Entitäten, Zustände und Weboberfläche.',
    en: 'Unified overview of all Homematic IP devices: entities, states and a web interface.',
  },
  // settings is an ARRAY, and there is no changelog field: both taken from the
  // sibling plugin that the HCU accepts. An object here, or an extra field,
  // makes the upload fail with "Plugin nicht valide".
  settings: [],
  image: buildIcon(),
  logsEnabled: true,
};

if (require.main === module) process.stdout.write(JSON.stringify(metadata));
module.exports = { metadata, buildIcon };
