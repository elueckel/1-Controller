'use strict';

// Exercises the message handling and the push-event bookkeeping without a
// socket: the connector is driven directly through _handleMessage, which is
// exactly what the HCU does over the wire.

const assert = require('assert');
const { HcuConnector } = require('../lib/connectors/homematic/HcuConnector');

function makeConnector(opts = {}) {
  const sent = [];
  const c = new HcuConnector({
    host: 'x', authToken: 't', pluginId: 'de.test.plugin',
    getConfigTemplate: () => ({ groups: { main: {} }, properties: { webUi: { dataType: 'WEBLINK' } } }),
    log: () => {},
    ...opts,
  });
  c.connected = true;
  c.ws = { send: (raw) => sent.push(JSON.parse(raw)) };
  return { c, sent };
}

// --- this plugin owns no devices, and says so ---------------------------------
{
  const { c, sent } = makeConnector();
  c._handleMessage({ type: 'DISCOVER_REQUEST', id: 'm1' });
  const answer = sent.find((m) => m.type === 'DISCOVER_RESPONSE');
  assert.ok(answer, 'a DISCOVER_REQUEST must always be answered');
  assert.deepStrictEqual(answer.body.devices, [], 'an empty list is the honest answer');
  assert.strictEqual(answer.body.success, true);
  assert.strictEqual(answer.id, 'm1', 'the answer must carry the request id');
}

// --- readiness carries the localized map form, devices would not -------------
{
  const { c, sent } = makeConnector();
  c._handleMessage({ type: 'PLUGIN_STATE_REQUEST', id: 'm2' });
  const state = sent.find((m) => m.type === 'PLUGIN_STATE_RESPONSE');
  assert.strictEqual(state.body.pluginReadinessStatus, 'READY');
  // PluginStateResponse.friendlyName is a Map (doc 6.3.9) -- unlike Device,
  // where a map instead of a String invalidates the whole DISCOVER_RESPONSE.
  assert.strictEqual(typeof state.body.friendlyName, 'object');
  assert.strictEqual(state.body.friendlyName.de, '1 Controller');
}

// --- the gear icon gets its template, and updates get an answer --------------
{
  const { c, sent } = makeConnector();
  c._handleMessage({ type: 'CONFIG_TEMPLATE_REQUEST', id: 'm3' });
  assert.ok(sent.find((m) => m.type === 'CONFIG_TEMPLATE_RESPONSE').body.properties.webUi);
  c._handleMessage({ type: 'CONFIG_UPDATE_REQUEST', id: 'm4' });
  assert.strictEqual(sent.find((m) => m.type === 'CONFIG_UPDATE_RESPONSE').body.status, 'APPLIED');
}

// --- push events are applied in index order, not object order ----------------
{
  const { c } = makeConnector();
  c.systemState = { devices: { A: { id: 'A', label: 'alt' } }, groups: {}, home: {} };

  // Deliberately out of order in the object: "2" removes what "1" added. Applied
  // as written, the device would survive; applied in index order, it is gone.
  c._applyEventTransaction({
    eventTransaction: {
      events: {
        2: { pushEventType: 'DEVICE_REMOVED', id: 'B' },
        1: { pushEventType: 'DEVICE_ADDED', device: { id: 'B', label: 'neu' } },
      },
    },
  });
  assert.strictEqual(c.systemState.devices.B, undefined, 'events must be applied lowest index first');

  // 10 must sort after 9, not before it: string ordering would get this wrong.
  c._applyEventTransaction({
    eventTransaction: {
      events: {
        9: { pushEventType: 'DEVICE_ADDED', device: { id: 'C', label: 'neun' } },
        10: { pushEventType: 'DEVICE_CHANGED', device: { id: 'C', label: 'zehn' } },
      },
    },
  });
  assert.strictEqual(c.systemState.devices.C.label, 'zehn', 'indices sort numerically, not as strings');
}

// --- each event type touches the right part of the cache ---------------------
{
  const { c } = makeConnector();
  c.systemState = { devices: {}, groups: {}, home: { timeZoneId: 'Europe/Berlin' } };

  c._applyEventTransaction({ eventTransaction: { events: {
    1: { pushEventType: 'DEVICE_CHANGED', device: { id: 'D1', label: 'Lampe' } },
    2: { pushEventType: 'GROUP_ADDED', group: { id: 'G1', type: 'META', label: 'Flur' } },
    3: { pushEventType: 'HOME_CHANGED', home: { timeZoneId: 'Europe/Vienna' } },
    4: { pushEventType: 'CLIENT_CHANGED', client: { id: 'X' } },
    5: { pushEventType: 'SOMETHING_NEW', payload: 1 },
  } } });

  assert.strictEqual(c.systemState.devices.D1.label, 'Lampe');
  assert.strictEqual(c.systemState.groups.G1.label, 'Flur');
  assert.strictEqual(c.systemState.home.timeZoneId, 'Europe/Vienna');
  // Unknown and irrelevant event types must be ignored quietly, not throw.
  assert.strictEqual(c.eventsSeen, 5);

  c._applyEventTransaction({ eventTransaction: { events: {
    1: { pushEventType: 'GROUP_REMOVED', id: 'G1' },
  } } });
  assert.strictEqual(c.systemState.groups.G1, undefined);
}

// --- malformed transactions must not throw -----------------------------------
{
  const { c } = makeConnector();
  c.systemState = { devices: {}, groups: {} };
  c._applyEventTransaction(undefined);
  c._applyEventTransaction({});
  c._applyEventTransaction({ eventTransaction: {} });
  c._applyEventTransaction({ eventTransaction: { events: { 1: null, 2: {}, 3: { pushEventType: 'DEVICE_ADDED' } } } });
  assert.deepStrictEqual(c.systemState.devices, {}, 'a device event without a device adds nothing');
}

// --- an event before the first full state must not fabricate one --------------
{
  const { c } = makeConnector();
  assert.strictEqual(c.getCachedState(), null);
  c._applyEventTransaction({ eventTransaction: { events: {
    1: { pushEventType: 'DEVICE_CHANGED', device: { id: 'A' } },
  } } });
  assert.strictEqual(c.getCachedState(), null,
    'a delta without a base must not become a half-empty system state');
  assert.ok(c.lastEventAtMs > 0, 'the event still counts for the watchdog');
}

// --- the watchdog falls back, and push recovers on its own -------------------
{
  const { c } = makeConnector({ eventTimeoutMs: 1000 });
  const now = Date.now();
  c.lastEventAtMs = now;

  assert.strictEqual(c.checkEventWatchdog(now + 500), false, 'still within the timeout');
  assert.strictEqual(c.pushActive, true);

  assert.strictEqual(c.checkEventWatchdog(now + 1500), true, 'silence past the timeout means poll');
  assert.strictEqual(c.pushActive, false);
  assert.strictEqual(c.status().fellBackToPolling, true, 'the fallback must be visible in the UI');

  // Still stalled on the next check -- the caller keeps polling.
  assert.strictEqual(c.checkEventWatchdog(now + 1600), true);

  // An event arriving later takes it back out of fallback by itself.
  c.systemState = { devices: {} };
  c._applyEventTransaction({ eventTransaction: { events: {
    1: { pushEventType: 'DEVICE_CHANGED', device: { id: 'A' } },
  } } });
  assert.strictEqual(c.pushActive, true, 'push must recover without a restart');
  assert.strictEqual(c.checkEventWatchdog(Date.now()), false);
}

// --- with push switched off the watchdog never claims a stall ----------------
{
  const { c } = makeConnector({ useSystemEvents: false });
  assert.strictEqual(c.checkEventWatchdog(Date.now() + 1e9), false,
    'polling mode has no push to lose');
  assert.strictEqual(c.status().pushRequested, false);
}

// --- a disconnected connector reports no stall, only no connection -----------
{
  const { c } = makeConnector({ eventTimeoutMs: 1 });
  c.connected = false;
  assert.strictEqual(c.checkEventWatchdog(Date.now() + 1e6), false);
}

// --- system requests resolve by id and unwrap the envelope -------------------
{
  const { c, sent } = makeConnector();
  const p = c.systemRequest('/hmip/home/getSystemState');
  const id = sent.find((m) => m.type === 'HMIP_SYSTEM_REQUEST').id;
  c._handleMessage({ type: 'HMIP_SYSTEM_RESPONSE', id, body: { code: 200, body: { devices: { A: {} } } } });
  p.then((state) => {
    assert.deepStrictEqual(Object.keys(state.devices), ['A']);

    // full flag: true on refresh, false on push; channel events pass before the first state
    const { c: c4, sent: sent4 } = makeConnector();
    const seen = [];
    const channelEvents = [];
    c4.on('stateChanged', (st, opts) => seen.push(opts));
    c4.on('channelEvent', (e) => channelEvents.push(e));
    c4._handleMessage({ type: 'HMIP_SYSTEM_EVENT', body: { eventTransaction: { events: {
      1: { pushEventType: 'DEVICE_CHANNEL_EVENT', deviceId: 'W', channelIndex: 2, channelEventType: 'KEY_PRESS_SHORT' },
    } } } });
    assert.deepStrictEqual(channelEvents, [{ deviceId: 'W', channelIndex: 2, channelEventType: 'KEY_PRESS_SHORT' }]);
    assert.strictEqual(seen.length, 0, 'no state yet, no stateChanged');
    const pr = c4.refreshSystemState();
    c4._handleMessage({ type: 'HMIP_SYSTEM_RESPONSE', id: sent4.find((m) => m.type === 'HMIP_SYSTEM_REQUEST').id, body: { code: 200, body: { devices: {} } } });
    return pr.then(() => {
      c4._handleMessage({ type: 'HMIP_SYSTEM_EVENT', body: { eventTransaction: { events: {
        1: { pushEventType: 'DEVICE_CHANGED', device: { id: 'A' } },
      } } } });
      assert.deepStrictEqual(seen, [{ full: true }, { full: false }]);
    });
  }).then(() => {

    // An error code must reject rather than resolve with an empty object.
    const { c: c2, sent: sent2 } = makeConnector();
    const p2 = c2.systemRequest('/hmip/home/getSystemState');
    const id2 = sent2.find((m) => m.type === 'HMIP_SYSTEM_REQUEST').id;
    c2._handleMessage({ type: 'HMIP_SYSTEM_RESPONSE', id2: null, id: id2, body: { code: 500 } });
    return p2.then(
      () => { throw new Error('a 500 must not resolve'); },
      (err) => assert.ok(/500/.test(err.message))
    );
  }).then(() => {
    // A disconnect must reject everything still waiting, or the promises leak.
    const { c: c3, sent: sent3 } = makeConnector();
    const p3 = c3.systemRequest('/x');
    assert.ok(sent3.length);
    c3._failAllPending('getrennt');
    return p3.then(
      () => { throw new Error('a pending request must not survive a disconnect'); },
      (err) => assert.strictEqual(err.message, 'getrennt')
    );
  }).then(() => {
    console.log('hcu-connector-test: ok');
  }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

// --- reconnect: stale cache is dropped, deltas before the full refresh are ignored ---
{
  const { c } = makeConnector();
  c.stopped = true; // no reconnect timer
  c.systemState = { devices: { A: { id: 'A', label: 'alt' } }, groups: {}, home: {} };
  c._onClose();
  assert.strictEqual(c.getCachedState(), null, 'cache cleared on close');
  c.connected = true;
  let changes = 0;
  c.on('stateChanged', () => { changes++; });
  c._applyEventTransaction({ eventTransaction: { events: { 0: { pushEventType: 'DEVICE_CHANGED', device: { id: 'A', label: 'neu' } } } } });
  assert.strictEqual(changes, 0, 'delta before the full refresh must not emit stateChanged');
  assert.strictEqual(c.getCachedState(), null);
}
console.log('hcu-connector-test: reconnect cache ok');
