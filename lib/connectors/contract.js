'use strict';

/**
 * Connector contract.
 *
 * @typedef {object} EntityItem
 * @property {string} deviceId
 * @property {number} channelIndex
 * @property {string} field
 * @property {string} capability
 * @property {string} name
 * @property {string|null} [roomId]
 * @property {string} [room]
 * @property {string} [unit]
 * @property {*} value
 * @property {object} [attrs]
 * @property {boolean} [available]
 *
 * @typedef {object} Connector
 * @property {string} id
 * @property {() => {connected: boolean}} status
 * @property {(entity: object, target: object, state: object) => Promise<{path: string}>} [send]
 *   Optional; connectors without it are read-only.
 * @property {string[]} [writes]
 *   Optional allowlist of capabilities the connector accepts commands for (module proxy connectors).
 *
 * A connector publishes only through the publish(items, {full}) callback it is
 * given, never via the registry directly. `full: true` means "these items are
 * ALL of this connector's entities" (anything else is marked missing).
 */

// -> (entity, target, state) => Promise<{path}>, dispatching on entity.connector.
// resolve(connectorId) -> connector|null: connectors that come and go at runtime (uploaded modules, `x-<id>`); the fixed list wins.
function createRouter(connectors, resolve = () => null) {
  const byId = new Map(connectors.map((c) => [c.id, c]));
  return (entity, target, state) => {
    const c = byId.get(entity.connector) || resolve(entity.connector);
    if (!c) throw new Error(`no connector ${entity.connector}`);
    if (typeof c.send !== 'function') throw new Error(`connector ${c.id} accepts no commands`);
    // a connector that declares `writes` (module proxy connectors, from the manifest) is refused any other capability here, before it is called
    if (Array.isArray(c.writes) && !c.writes.includes(entity.capability)) throw new Error(`connector ${c.id} does not accept ${entity.capability} commands`);
    return c.send(entity, target, state);
  };
}

module.exports = { createRouter };
