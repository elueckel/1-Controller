'use strict';

// Resolves the LAN-reachable address of the HCU. The container only knows the
// HCU as "host.containers.internal"; the gear-icon WEBLINK needs an address a
// browser on another device can reach. Plugin containers run with host
// networking, so a port opened here is directly reachable under the HCU's own
// LAN IP — found by resolving that hostname.
const dns = require('dns').promises;

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

async function resolveExternalHost(hcuHost) {
  const host = String(hcuHost || '').trim();
  if (!host) return '127.0.0.1';
  if (IPV4.test(host)) return host;
  for (const options of [{ family: 4 }, {}]) {
    try {
      const { address } = await dns.lookup(host, options);
      if (address) return address;
    } catch (_) {
      // try the next option
    }
  }
  return host;
}

function buildWebUiUrl(host, port) {
  const hostPart = String(host).includes(':') ? `[${host}]` : host;
  return `http://${hostPart}:${port}/`;
}

module.exports = { resolveExternalHost, buildWebUiUrl };
