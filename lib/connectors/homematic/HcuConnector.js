'use strict';

/**
 * HcuConnector.js -- Homematic IP Connect API v1.0.1 (github.com/homematicip/connect-api)
 *
 * One WebSocket does everything this plugin needs. It registers **only what the
 * owner releases** (opt-in per connector and device, setting hcu.publish, see
 * lib/core/hcuPublish.js): by default getDevices() is empty, DISCOVER_REQUEST is
 * answered with an empty device list, and the gear icon in HCUweb gets a single
 * WEBLINK pointing at this plugin's own web UI. Released devices are announced,
 * their status pushed, and CONTROL_REQUESTs handed to onControl (Arbiter only).
 *
 * State arrives by **push**, which the documentation recommends and explicitly
 * prefers over polling ("It is not recommended to poll the system state"). The
 * architecture notes for this plugin family warn about the same header, though:
 * `hmip-system-events: true` was once the only connection-level difference from
 * otherwise working plugins and correlated with repeated install failures. Both
 * things are true, so push is used *with* three guards:
 *
 *   1. `HMIP_SYSTEM_EVENTS=0` in the environment turns it off without a rebuild.
 *      An environment variable, never persisted config -- a stored value would
 *      keep overriding the default after an update, which is exactly how the
 *      port bug in this family happened.
 *   2. A watchdog: if no event arrives within `eventTimeoutMs`, the connector
 *      falls back to polling on its own and says so, visibly, in the System tab.
 *   3. A periodic full resync regardless. Push sends deltas; one missed event
 *      would otherwise leave a wrong value standing forever.
 */

const WebSocket = require('ws');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const SYSTEM_REQUEST_TIMEOUT_MS = 15000;
const DEFAULT_EVENT_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_RESYNC_MS = 15 * 60 * 1000;
const MAX_RECONNECT_DELAY_MS = 60000;
const DEFAULT_ERROR_ANNOUNCE_GAP_MS = 10 * 60 * 1000;

class HcuConnector extends EventEmitter {
  constructor({
    host, port, authToken, pluginId, getConfigTemplate, log,
    useSystemEvents = true,
    eventTimeoutMs = DEFAULT_EVENT_TIMEOUT_MS,
    resyncMs = DEFAULT_RESYNC_MS,
    friendlyName = { de: '1 Controller', en: '1 Controller' },
    onRawEvent = null, // HM_LOG_EVENTS: called with every raw HMIP_SYSTEM_EVENT body
    getStatusDevices = null, // (ids) => devices for STATUS_REQUEST; null = getDevices
    getDevices = () => [], // virtual devices the owner released (HcuPublisher.devices); empty = none
    onControl = null,      // (request) => Promise<{success, error?}>; null = the plugin accepts no commands
    errorAnnounceGapMs = DEFAULT_ERROR_ANNOUNCE_GAP_MS,
  }) {
    super();
    this.host = host;
    this.port = port || 9001; // the HCU always listens on 9001; overridable for tests only
    this.authToken = authToken;
    this.pluginId = pluginId;
    this.getConfigTemplate = getConfigTemplate || (() => ({ groups: {}, properties: {} }));
    this.log = log || console.error;

    this.useSystemEvents = useSystemEvents;
    this.eventTimeoutMs = eventTimeoutMs;
    this.resyncMs = resyncMs;
    this.friendlyName = friendlyName;
    this.onRawEvent = onRawEvent;
    this.getDevices = getDevices;
    this.getStatusDevices = getStatusDevices;
    this.onControl = onControl;
    this.errorAnnounceGapMs = errorAnnounceGapMs;
    this.lastErrorAnnounceAt = -Infinity;

    this.ws = null;
    this.connected = false;
    this.stopped = false;
    this.reconnectDelayMs = 5000;
    this.reconnectTimer = null;

    this.pending = new Map(); // message id -> { resolve, reject, timer }

    // The cached system state the documentation expects a push-mode plugin to
    // maintain. Readers get this rather than issuing a request per lookup.
    this.systemState = null;
    this.lastStateAtMs = 0;
    this.lastEventAtMs = 0;
    this.eventsSeen = 0;
    // Starts true only if push was asked for; the watchdog can turn it off, and
    // only a reconnect turns it back on.
    this.pushActive = useSystemEvents;
    this.fellBackToPolling = false;
  }

  // --- connection ----------------------------------------------------------

  connect() {
    this.stopped = false;
    const headers = { authtoken: this.authToken, 'plugin-id': this.pluginId };
    if (this.useSystemEvents) headers['hmip-system-events'] = 'true';

    this.ws = new WebSocket(`wss://${this.host}:${this.port}`, {
      rejectUnauthorized: false, // the HCU's local certificate is self-signed
      headers,
    });

    this.ws.on('open', () => {
      this.connected = true;
      this.reconnectDelayMs = 5000;
      // READY first, before anything that could take time. The HCU waits for
      // this during installation, and a slow answer becomes an install timeout
      // with no usable error message.
      this._send('PLUGIN_STATE_RESPONSE', {
        pluginReadinessStatus: 'READY',
        friendlyName: this.friendlyName,
      });
      this.pushActive = this.useSystemEvents;
      this.fellBackToPolling = false;
      this.lastEventAtMs = Date.now(); // give the watchdog a fair starting point
      this.emit('connected');
    });

    this.ws.on('message', (data) => {
      let message;
      try { message = JSON.parse(data); } catch (_) { return; }
      try {
        this._handleMessage(message);
      } catch (err) {
        // One bad message must never take the plugin down.
        this.log(`HCU message handling failed (${message && message.type}): ${err.message}`);
      }
    });

    this.ws.on('close', () => this._onClose());

    this.ws.on('error', (err) => {
      this.log(`HCU WebSocket error: ${err.code || err.message || err}`);
    });
  }

  _onClose() {
    this.connected = false;
    // The cache is stale from now on; a delta arriving after reconnect but before the full
    // refresh would be applied on top of it and replayed as a change (manual lease).
    this.systemState = null;
    this._failAllPending('WebSocket getrennt');
    this.emit('disconnected');
    this._scheduleReconnect();
  }

  stop() {
    this.stopped = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.ws) { try { this.ws.close(); } catch (_) { /* already gone */ } }
  }

  _scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS);
      this.connect();
    }, this.reconnectDelayMs);
  }

  _send(type, body, id) {
    if (!this.connected || !this.ws) return null;
    const messageId = id || crypto.randomUUID();
    this.ws.send(JSON.stringify({ id: messageId, pluginId: this.pluginId, type, body }));
    return messageId;
  }

  _devices(status = false, ids = null) {
    try {
      const d = status && this.getStatusDevices ? this.getStatusDevices(ids) : this.getDevices();
      return Array.isArray(d) ? d : [];
    } catch (err) {
      this.log(`HCU device list failed: ${err.message}`);
      return [];
    }
  }

  // Unsolicited DISCOVER_RESPONSE: the released list changed.
  announce() { return this._send('DISCOVER_RESPONSE', { success: true, devices: this._devices() }); }

  statusEvent(deviceId, features) { return this._send('STATUS_EVENT', { deviceId, features }); }

  // --- incoming ------------------------------------------------------------

  _handleMessage(message) {
    switch (message.type) {
      case 'PLUGIN_STATE_REQUEST':
        this._send('PLUGIN_STATE_RESPONSE', {
          pluginReadinessStatus: 'READY',
          friendlyName: this.friendlyName,
        }, message.id);
        break;

      // Only released devices (none by default); an empty list keeps HCUweb from waiting for devices that never arrive.
      case 'DISCOVER_REQUEST':
        this._send('DISCOVER_RESPONSE', { success: true, devices: this._devices() }, message.id);
        this.emit('discoverAnswered'); // lets the host defer its own startup work until this is out
        break;

      case 'STATUS_REQUEST': {
        const ids = message.body && Array.isArray(message.body.deviceIds) ? message.body.deviceIds : null;
        this._send('STATUS_RESPONSE', { success: true, devices: this._devices(true, ids).filter((d) => !ids || ids.includes(d.deviceId)) }, message.id);
        break;
      }

      case 'CONTROL_REQUEST': {
        const b = message.body || {};
        const deviceId = typeof b.deviceId === 'string' ? b.deviceId : '';
        const respond = (body) => this._send('CONTROL_RESPONSE', { deviceId, ...body }, message.id);
        if (!this.onControl || !deviceId || !Array.isArray(b.features)) {
          respond({ success: false, error: { code: 'UNKNOWN_DEVICE', message: 'unknown device' } });
          break;
        }
        Promise.resolve().then(() => this.onControl({ deviceId, features: b.features })).then((r) => {
          if (r && r.success === true) respond({ success: true });
          else if (r) respond({ success: false, error: { code: String((r.error && r.error.code) || 'CONTROL_FAILED'), message: String((r.error && r.error.message) || 'control failed') } });
          else respond({ success: false, error: { code: 'CONTROL_FAILED', message: 'control failed' } });
        }).catch(() => respond({ success: false, error: { code: 'CONTROL_FAILED', message: 'control failed' } }));
        break;
      }

      // The HCU did not take the device list: say it again, at most once per gap (a loop otherwise).
      case 'ERROR_RESPONSE':
        if (this._devices().length > 0 && Date.now() - this.lastErrorAnnounceAt >= this.errorAnnounceGapMs) {
          this.lastErrorAnnounceAt = Date.now();
          this.log('ERROR_RESPONSE from the HCU: device list sent again');
          this.announce();
        }
        break;

      case 'CONFIG_TEMPLATE_REQUEST':
        this._send('CONFIG_TEMPLATE_RESPONSE', this.getConfigTemplate(), message.id);
        break;

      case 'CONFIG_UPDATE_REQUEST':
        // The template is a single read-only WEBLINK: nothing to apply, but a
        // response is still expected.
        this._send('CONFIG_UPDATE_RESPONSE', { status: 'APPLIED' }, message.id);
        break;

      case 'HMIP_SYSTEM_RESPONSE':
        this._resolvePending(message);
        break;

      case 'HMIP_SYSTEM_EVENT':
        if (this.onRawEvent) this.onRawEvent(message.body);
        this._applyEventTransaction(message.body);
        break;

      // INCLUSION_EVENT is ignored on purpose: re-announcing on it would be a loop.
      default:
        break;
    }
  }

  // Applies a push transaction to the cached system state.
  //
  // The events map is keyed by an index that states the order they must be
  // applied in ("lowest index first"). Iterating the object as it happens to
  // come out would apply a DEVICE_REMOVED before the DEVICE_ADDED it follows.
  _applyEventTransaction(body) {
    const transaction = (body && body.eventTransaction) || {};
    const events = transaction.events || {};
    const ordered = Object.keys(events)
      .sort((a, b) => Number(a) - Number(b))
      .map((k) => events[k]);

    this.lastEventAtMs = Date.now();
    this.eventsSeen += ordered.length;
    // Button presses etc. carry no state; forward them even before the first full state.
    for (const event of ordered) {
      if (event && event.pushEventType === 'DEVICE_CHANNEL_EVENT') {
        this.emit('channelEvent', {
          deviceId: event.deviceId, channelIndex: event.channelIndex, channelEventType: event.channelEventType,
        });
      }
    }
    if (!this.pushActive) {
      // Events resumed after a fallback -- take them again and say so.
      this.pushActive = true;
      this.fellBackToPolling = false;
      this.log('Event delivery resumed; polling mode ended.');
    }
    if (!this.systemState) return; // nothing cached yet; the initial resync will fill it

    let changed = false;
    const touched = new Set(); // devices whose data changed; the consumer re-extracts only these...
    let wide = false;          // ...unless a group/home event changed what every device derives from
    for (const event of ordered) {
      if (!event || !event.pushEventType) continue;
      switch (event.pushEventType) {
        case 'DEVICE_ADDED':
        case 'DEVICE_CHANGED':
          if (event.device && event.device.id) {
            this.systemState.devices = this.systemState.devices || {};
            this.systemState.devices[event.device.id] = event.device;
            touched.add(event.device.id);
            changed = true;
          }
          break;
        case 'DEVICE_REMOVED':
          if (event.id && this.systemState.devices) {
            delete this.systemState.devices[event.id];
            changed = true;
          }
          break;
        case 'GROUP_ADDED':
        case 'GROUP_CHANGED':
          if (event.group && event.group.id) {
            this.systemState.groups = this.systemState.groups || {};
            this.systemState.groups[event.group.id] = event.group;
            wide = true;
            changed = true;
          }
          break;
        case 'GROUP_REMOVED':
          if (event.id && this.systemState.groups) {
            delete this.systemState.groups[event.id];
            wide = true;
            changed = true;
          }
          break;
        case 'HOME_CHANGED':
          if (event.home) { this.systemState.home = event.home; wide = true; changed = true; }
          break;
        default:
          // CLIENT_* and SECURITY_JOURNAL_CHANGED carry nothing this plugin records.
          break;
      }
    }
    if (changed) {
      this.lastStateAtMs = Date.now();
      // 3rd argument: touched device ids (undefined = extract everything, as before); kept out of `opts`, which
      // the registry and existing listeners treat as {full}
      this.emit('stateChanged', this.systemState, { full: false }, wide ? undefined : [...touched]);
    }
  }

  // --- watchdog ------------------------------------------------------------

  // Returns true when push has gone quiet for longer than the timeout. The
  // caller polls in that case; recording at a coarser resolution is a far
  // better outcome than a chart that quietly stops at the moment push died.
  checkEventWatchdog(nowMs = Date.now()) {
    if (!this.useSystemEvents || !this.connected) return false;
    if (!this.pushActive) return true;
    if (nowMs - this.lastEventAtMs < this.eventTimeoutMs) return false;
    this.pushActive = false;
    this.fellBackToPolling = true;
    this.log(`No event from the HCU for ${Math.round((nowMs - this.lastEventAtMs) / 1000)} s; falling back to polling.`);
    this.emit('pushStalled');
    return true;
  }

  sendUserMessage({ userMessageId, title, message, category = 'INFO', behaviorType = 'DISMISSIBLE' }) {
    this._send('CREATE_USER_MESSAGE_REQUEST', {
      userMessageId, messageCategory: category, behaviorType,
      title: { de: title, en: title },
      message: { de: message, en: message },
      timestamp: Date.now(),
    });
  }

  // --- system state --------------------------------------------------------

  systemRequest(path, body = {}) {
    return new Promise((resolve, reject) => {
      const id = this._send('HMIP_SYSTEM_REQUEST', { path, body });
      if (!id) { reject(new Error('Not connected to the HCU')); return; }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout waiting for ${path}`));
      }, SYSTEM_REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
    });
  }

  _resolvePending(message) {
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    clearTimeout(entry.timer);
    const body = message.body || {};
    if (body.code && body.code >= 300) {
      entry.reject(new Error(`HCU answered with code ${body.code}`));
      return;
    }
    entry.resolve(body.body || {});
  }

  _failAllPending(reason) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    this.pending.clear();
  }

  // Full state, cached. Push keeps the cache current between calls.
  async refreshSystemState() {
    const state = await this.systemRequest('/hmip/home/getSystemState');
    this.systemState = state;
    this.lastStateAtMs = Date.now();
    this.emit('stateChanged', state, { full: true });
    return state;
  }

  getCachedState() {
    return this.systemState;
  }

  // What the System tab shows. Kept here because this object is the only thing
  // that knows whether push is genuinely working.
  status() {
    return {
      connected: this.connected,
      pushRequested: this.useSystemEvents,
      pushActive: this.pushActive,
      fellBackToPolling: this.fellBackToPolling,
      eventsSeen: this.eventsSeen,
      lastEventAtMs: this.lastEventAtMs,
      lastStateAtMs: this.lastStateAtMs,
      deviceCount: this.systemState && this.systemState.devices
        ? Object.keys(this.systemState.devices).length : 0,
    };
  }
}

module.exports = { HcuConnector, DEFAULT_EVENT_TIMEOUT_MS, DEFAULT_RESYNC_MS };
