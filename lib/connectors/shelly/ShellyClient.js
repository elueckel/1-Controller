'use strict';

/**
 * ShellyClient.js -- HTTP-RPC-Client fuer Shelly Gen2/Gen3-Geraete
 *
 * Protokoll: POST http://<ip>/rpc mit {id, method, params}, Antwort
 * {id, src, dst, result} oder {id, src, dst, error:{code, message}}.
 *
 * Digest-Auth ist bei Shelly eine SHA-256-Variante (nicht Standard-MD5-Digest,
 * und abweichend von der oeffentlichen Doku, die einen HTTP-methodenbasierten
 * ha2 nahelegt -- gegen echte Geraete getestet, nur diese Variante funktioniert):
 *   ha1 = SHA256("admin:<realm>:<passwort>")   (realm = Geraete-ID, erst nach
 *                                                erster 401-Antwort bekannt)
 *   ha2 = SHA256("dummy_method:dummy_uri")     (fixe Konstante, unabhaengig
 *                                                von der tatsaechlichen Methode/URI)
 *   response = SHA256(ha1 + ":" + nonce + ":" + nc + ":" + cnonce + ":auth:" + ha2)
 * nc ist dabei ein reiner hochzaehlender Integer (kein 8-stelliger Hex-String
 * wie beim Standard-HTTP-Digest), cnonce ist Base64 von 16 Zufallsbytes.
 * Der Nonce bleibt laut Shelly-Doku ca. 1h/30000 Requests gueltig, daher wird
 * er pro Geraete-IP gecacht und nur der Request-Zaehler (nc) hochgezaehlt.
 * Erst bei erneuter 401-Antwort (abgelaufener Nonce) wird neu verhandelt.
 *
 * Jeder Aufruf (RPC UND Gen1-GET) wird bei einem reinen Transportfehler
 * (Geraet auf IP-Ebene kurz nicht erreichbar, z.B. WLAN-Hakler oder das
 * Geraet ist gerade mit dem eigentlichen Schaltvorgang beschaeftigt) bis zu
 * zweimal automatisch wiederholt -- siehe _withRetry(). Ein inhaltlicher
 * Fehler (falsches Passwort, RPC-Fehler) wird NICHT wiederholt, da ein
 * erneuter Versuch daran nichts aendern wuerde.
 */

const http = require('http');
const crypto = require('crypto');

const RPC_PATH = '/rpc';
const REQ_DEADLINE_MS = 15000; // whole request, including a device that sends headers and then trickles or stalls (the socket timeout is idle-only)
const MAX_BODY = 256 * 1024; // a Shelly answer is a few KB; a bigger one is a broken or hostile host

// Collects a response body up to MAX_BODY. Too big: destroy the socket and fail with a
// non-transport error (not retried). `done(err, text)` is called once.
function readCapped(res, ip, finish) {
  let text = '';
  let size = 0;
  let over = false;
  let finished = false;
  const done = (err, body) => { if (!finished) { finished = true; finish(err, body); } };
  // a connection that dies after the headers must settle the promise (and so free the per-IP queue): it is a transport error, so it is retried
  const closed = () => done(Object.assign(new Error(`Shelly ${ip}: connection closed`), { transportError: true }));
  res.on('error', closed);
  res.on('aborted', closed);
  res.on('close', closed); // no-op after 'end'
  res.on('data', (chunk) => {
    if (over) return;
    size += chunk.length;
    if (size > MAX_BODY) { over = true; done(new Error(`Shelly ${ip}: Antwort zu gross`)); res.destroy(); return; }
    text += chunk;
  });
  res.on('end', () => { if (!over) done(null, text); });
}

// Only reads. Writes (Switch.Set etc.) go through their own named methods.
const READ_METHODS = new Set(['Shelly.GetDeviceInfo', 'Shelly.GetStatus', 'Switch.GetStatus', 'Cover.GetStatus', 'EM.GetStatus', 'EMData.GetStatus',
  'Input.GetStatus', 'Input.GetConfig', 'Switch.GetConfig', 'Temperature.GetStatus']); // never Shelly.GetConfig (Wi-Fi and MQTT data)

// Webhook management (opt-in poll hints and button presses): only these methods with exactly these shapes, only names with this prefix for Create/Update.
const HOOK_PREFIX = 'advctl-';
const HOOK_EVENTS = new Set(['switch.on', 'switch.off', 'input.toggle_on', 'input.toggle_off', 'input.button_push', 'input.button_longpush']);
const HOOK_URL = /^http:\/\/(\d{1,3}\.){3}\d{1,3}:\d{1,5}\/hook\/shelly\/[0-9a-f]{32}(\/b\/[0-3]\/(push|long))?$/; // our own admin port path only
function hookParamsOk(method, p) {
  if (!p || typeof p !== 'object') return false;
  const keys = Object.keys(p).sort().join();
  if (method === 'Webhook.List') return keys === '';
  if (method === 'Webhook.Delete') return keys === 'id' && Number.isInteger(p.id);
  if (method !== 'Webhook.Create' && method !== 'Webhook.Update') return false;
  if (keys !== (method === 'Webhook.Create' ? 'cid,enable,event,name,urls' : 'cid,enable,event,id,name,urls')) return false;
  return (method === 'Webhook.Create' || Number.isInteger(p.id)) && Number.isInteger(p.cid) && p.cid >= 0 && p.cid <= 3 && p.enable === true
    && HOOK_EVENTS.has(p.event) && typeof p.name === 'string' && p.name.startsWith(HOOK_PREFIX)
    && Array.isArray(p.urls) && p.urls.length === 1 && typeof p.urls[0] === 'string' && p.urls[0].length <= 300 && HOOK_URL.test(p.urls[0]);
}

// The ONLY device writes: switch on/off, shutter open/close/position/stop, and the own webhooks (rpcHook above). Gen1 paths are matched exactly, never built from free text.
const WRITE_METHODS = new Set(['Switch.Set', 'Cover.GoToPosition', 'Cover.Open', 'Cover.Close', 'Cover.Stop']);
const GEN1_WRITE = /^\/(relay\/[0-3]\?turn=(on|off)|roller\/0\?go=(open|close|stop|to_pos&roller_pos=(\d|[1-9]\d|100)))$/;

// Accepts `host` or `host:port` (port defaults to 80).
// ponytail: IPv6 literals unsupported, add bracket parsing if ever needed
function hostPort(ip) {
  const m = /^(.+?)(?::(\d+))?$/.exec(ip);
  return { host: m[1], port: Number(m[2]) || 80 };
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

const HA2 = sha256Hex('dummy_method:dummy_uri');

function randomCnonce() {
  return crypto.randomBytes(16).toString('base64');
}

/** Parst eine Digest-Challenge aus WWW-Authenticate-Header oder verschachteltem JSON-Fehler. */
function parseChallenge(headers, bodyText) {
  const authHeader = headers['www-authenticate'];
  if (authHeader) {
    const realm = /realm="([^"]+)"/.exec(authHeader);
    const nonce = /nonce="([^"]+)"/.exec(authHeader);
    if (realm && nonce) {
      return { realm: realm[1], nonce: nonce[1] };
    }
  }
  try {
    const body = JSON.parse(bodyText);
    if (body.error && body.error.code === 401 && body.error.message) {
      const challenge = JSON.parse(body.error.message);
      if (challenge.realm && challenge.nonce) {
        return { realm: challenge.realm, nonce: challenge.nonce };
      }
    }
  } catch (err) {
    // Kein verwertbarer JSON-Body -- Ergebnis unten (null) wird vom Aufrufer behandelt
  }
  return null;
}

class ShellyClient {
  /**
   * @param {object} config
   * @param {string} config.password  Gemeinsames Passwort aller Shelly-Geraete
   * @param {Function} [config.log]
   */
  constructor(config) {
    this.password = config.password;
    this.log = config.log || console.log;
    this._auth = new Map(); // ip -> { realm, nonce, ha1, cnonce, nc }
    this._queues = new Map(); // ip -> Promise (Ende der zuletzt eingereihten Anfrage an diese IP)
    this._nextId = 1;
    this.deadlineMs = config.deadlineMs || REQ_DEADLINE_MS;
  }

  // hard overall deadline: ends a request that is still open after deadlineMs as a transport error
  _deadline(req, ip) {
    const t = setTimeout(() => { const err = new Error(`Shelly ${ip}: deadline`); err.transportError = true; req.destroy(err); }, this.deadlineMs);
    t.unref();
    req.on('close', () => clearTimeout(t));
  }

  /**
   * Reiht `fn` in eine reine FIFO-Warteschlange PRO GERAETE-IP ein, damit nie
   * zwei Anfragen gleichzeitig an dasselbe Geraet laufen (z.B. ein Status-Read
   * aus dem Poll-Zyklus und ein Schaltbefehl aus einem CONTROL_REQUEST). Der
   * eingebaute HTTP-Server eines Shelly-Geraets ist nicht darauf ausgelegt,
   * mehrere Anfragen parallel zu verarbeiten -- ueberlappende Requests koennen
   * zu vertauschten/fehlinterpretierten Antworten fuehren. Verschiedene
   * Geraete (unterschiedliche IPs) bleiben davon unberuehrt und laufen weiter
   * parallel.
   */
  _enqueue(ip, fn) {
    const prevTail = this._queues.get(ip) || Promise.resolve();
    const result = prevTail.then(fn, fn);
    this._queues.set(ip, result.then(() => {}, () => {}));
    return result;
  }

  /**
   * Ruft `fn` auf und wiederholt bei einem reinen Transportfehler (siehe
   * `transportError`-Markierung in `_post`/`_getGen1`) bis zu `attempts - 1`
   * mal mit kurzer Pause. Inhaltliche Fehler (falsches Passwort, RPC-Fehler)
   * werden sofort durchgereicht, da ein erneuter Versuch daran nichts aendert.
   */
  async _withRetry(label, fn, attempts = 3, delayMs = 400) {
    for (let i = 0; i < attempts; i++) {
      try {
        return await fn();
      } catch (err) {
        if (!err.transportError || i === attempts - 1) throw err;
        this.log(`[ShellyClient] ${label}: Transportfehler (${err.message}), Versuch ${i + 1}/${attempts} -- wiederhole in ${delayMs}ms.`);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  /**
   * Fuehrt einen RPC-Aufruf gegen ein Shelly-Geraet aus, inkl. Digest-Auth-
   * Handshake und Transport-Retry. Wird pro Geraete-IP serialisiert (siehe
   * _enqueue), damit sich z.B. ein Poll-Read und ein Schaltbefehl nie
   * ueberlappen.
   */
  _rpcCall(ip, method, params) {
    return this._enqueue(ip, () => this._withRetry(`${method} ${ip}`, () => this._rpcCallOnce(ip, method, params)));
  }

  async _rpcCallOnce(ip, method, params) {
    const cached = this._auth.get(ip);
    const first = await this._post(ip, method, params, cached);
    if (first.status !== 401) {
      return this._unwrap(ip, first);
    }

    const challenge = parseChallenge(first.headers, first.bodyText);
    if (!challenge) {
      throw new Error(`Shelly ${ip}: 401-Antwort ohne verwertbare Digest-Challenge`);
    }

    const ha1 = sha256Hex(`admin:${challenge.realm}:${this.password}`);
    const entry = {
      realm: challenge.realm,
      nonce: challenge.nonce,
      ha1,
      cnonce: randomCnonce(),
      nc: 1,
    };
    this._auth.set(ip, entry);

    const second = await this._post(ip, method, params, entry);
    if (second.status === 401) {
      this._auth.delete(ip);
      throw new Error(`Shelly ${ip}: Authentifizierung fehlgeschlagen (Passwort pruefen)`);
    }
    return this._unwrap(ip, second);
  }

  _unwrap(ip, response) {
    let body;
    try {
      body = JSON.parse(response.bodyText);
    } catch (err) {
      throw new Error(`Shelly ${ip}: ungueltige Antwort (${response.status})`);
    }
    if (body.error) {
      throw new Error(`Shelly ${ip}: RPC error ${body.error.code}: ${body.error.message}`);
    }
    return body.result;
  }

  _buildAuthBlock(entry) {
    if (!entry) return undefined;
    const nc = entry.nc;
    const response = sha256Hex(`${entry.ha1}:${entry.nonce}:${nc}:${entry.cnonce}:auth:${HA2}`);
    entry.nc += 1;
    return {
      realm: entry.realm,
      username: 'admin',
      nonce: entry.nonce,
      cnonce: entry.cnonce,
      nc,
      response,
      algorithm: 'SHA-256',
    };
  }

  /**
   * GET-Request gegen ein aelteres Shelly-Geraet (Gen1, z.B. das urspruengliche
   * Shelly 3EM). Gen1 kennt kein /rpc/JSON-RPC und keinen SHA-256-Digest-Handshake,
   * sondern klassisches HTTP-Basic-Auth (Nutzer "admin", nur gesetzt wenn ein
   * Passwort konfiguriert ist -- ein Geraet ohne aktivierten Zugriffsschutz
   * beantwortet die Anfrage auch ohne Header).
   */
  _getGen1(ip, urlPath, auth = true) {
    return this._enqueue(ip, () => this._withRetry(`GET ${urlPath} ${ip}`, () => this._getGen1Once(ip, urlPath, auth)));
  }

  _getGen1Once(ip, urlPath, auth = true) {
    return new Promise((resolve, reject) => {
      const headers = {};
      if (auth && this.password) {
        headers.Authorization = `Basic ${Buffer.from(`admin:${this.password}`).toString('base64')}`;
      }
      const req = http.request(
        { ...hostPort(ip), path: urlPath, method: 'GET', headers, timeout: 5000 },
        (res) => {
          readCapped(res, ip, (capErr, bodyText) => {
            if (capErr) { req.destroy(); reject(capErr); return; }
            if (res.statusCode === 401) {
              reject(new Error(`Shelly ${ip}: Authentifizierung fehlgeschlagen (Passwort pruefen)`));
              return;
            }
            if (res.statusCode >= 400) {
              reject(new Error(`Shelly ${ip}: HTTP ${res.statusCode}`));
              return;
            }
            try {
              resolve(JSON.parse(bodyText));
            } catch (err) {
              reject(new Error(`Shelly ${ip}: ungueltige Antwort (${res.statusCode})`));
            }
          });
        }
      );
      req.on('error', (err) => { err.transportError = true; reject(err); });
      req.on('timeout', () => {
        const err = new Error(`Shelly ${ip}: timeout`);
        err.transportError = true;
        req.destroy(err);
      });
      this._deadline(req, ip);
      req.end();
    });
  }

  _post(ip, method, params, authEntry) {
    return new Promise((resolve, reject) => {
      const id = this._nextId++;
      const payload = { id, method, params };
      const auth = this._buildAuthBlock(authEntry);
      if (auth) payload.auth = auth;

      const data = JSON.stringify(payload);
      const req = http.request(
        {
          ...hostPort(ip),
          path: RPC_PATH,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(data),
          },
          timeout: 5000,
        },
        (res) => {
          readCapped(res, ip, (capErr, bodyText) => {
            if (capErr) { req.destroy(); reject(capErr); return; }
            resolve({ status: res.statusCode, headers: res.headers, bodyText });
          });
        }
      );
      // transportError markiert Fehler, bei denen das Geraet gar nicht erst
      // erreicht wurde (TCP-Ebene) -- im Unterschied zu Fehlern, die erst
      // NACH einer Antwort entstehen (falsches Passwort, RPC-Fehler etc.).
      // checkConnectivity() nutzt das, um rot (nicht erreichbar) von
      // gelb (erreichbar, aber Problem) zu unterscheiden.
      req.on('error', (err) => { err.transportError = true; reject(err); });
      req.on('timeout', () => {
        const err = new Error(`Shelly ${ip}: timeout`);
        err.transportError = true;
        req.destroy(err);
      });
      this._deadline(req, ip);
      req.write(data);
      req.end();
    });
  }

  // -----------------------------------------------------------------------
  // Oeffentliche RPC-Methoden
  // -----------------------------------------------------------------------

  /**
   * Prueft die Erreichbarkeit UND (falls auf dem Geraet aktiviert) die
   * Authentifizierung fuer die "Ampel" in der Weboberflaeche. Nutzt bewusst
   * denselben Aufruf wie das eigentliche Polling (Switch.GetStatus/EM.GetStatus),
   * NICHT Shelly.GetDeviceInfo -- letzteres antwortet auch ohne gueltige
   * Digest-Authentifizierung, wuerde also ein falsches Passwort nicht erkennen.
   *
   * @param {string} kind 'plug' oder 'em3'
   * @param {boolean} legacy bei kind='em3': Gen1-Kompatibilitaetsmodus (aelteres Shelly 3EM)
   * @returns {Promise<{status: 'green'|'yellow'|'red', message: string}>}
   *   green  = erreichbar und (falls noetig) erfolgreich authentifiziert
   *   yellow = Geraet hat geantwortet, aber z.B. Passwort falsch oder RPC-Fehler
   *   red    = Geraet auf IP-Ebene nicht erreichbar (Timeout, Verbindung abgelehnt, ...)
   */
  async checkConnectivity(ip, kind = 'plug', legacy = false) {
    try {
      if (kind === 'gen1') {
        await this._getGen1(ip, '/status');
      } else if (kind === 'input') {
        await this.rpc(ip, 'Input.GetStatus', { id: 0 });
      } else if (kind === 'cover') {
        await this.getCoverStatus(ip);
      } else if (kind === 'em3') {
        if (legacy) {
          await this._getGen1(ip, '/status');
        } else {
          await this.getEmStatus(ip);
        }
      } else {
        await this.getSwitchStatus(ip);
      }
      return { status: 'green', message: 'Erreichbar und konfiguriert.' };
    } catch (err) {
      if (err.transportError) {
        return { status: 'red', message: err.message };
      }
      return { status: 'yellow', message: err.message };
    }
  }

  // Read-only generic RPC; anything outside READ_METHODS is refused before a request is made.
  rpc(ip, method, params = {}) {
    if (!READ_METHODS.has(method)) return Promise.reject(new Error(`Shelly RPC method ${String(method)} is not an allowed read`));
    return this._rpcCall(ip, method, params);
  }

  // Writes: only through ShellyConnector.send (Arbiter command). Anything outside WRITE_METHODS / GEN1_WRITE is refused before a request is made.
  rpcWrite(ip, method, params = {}) {
    if (!WRITE_METHODS.has(method)) return Promise.reject(new Error(`Shelly RPC method ${String(method)} is not an allowed write`));
    return this._rpcCall(ip, method, params);
  }

  // Own webhooks only: anything else is refused before a request is made. Which ids are deleted is the connector's job.
  rpcHook(ip, method, params = {}) {
    if (!hookParamsOk(method, params)) return Promise.reject(new Error(`Shelly RPC method ${String(method)} is not an allowed webhook call`));
    return this._rpcCall(ip, method, params);
  }

  gen1Write(ip, urlPath) {
    if (typeof urlPath !== 'string' || !GEN1_WRITE.test(urlPath)) return Promise.reject(new Error('Shelly Gen1 path is not an allowed write'));
    return this._getGen1(ip, urlPath);
  }

  // Unauthenticated identity (Gen1 and Gen2 both answer GET /shelly). Plain http, no retry queue needed beyond _getGen1.
  getInfo(ip) { return this._getGen1(ip, '/shelly', false); }

  getStatusGen1(ip) { return this._getGen1(ip, '/status'); }

  getSettingsGen1(ip) { return this._getGen1(ip, '/settings'); }

  getCoverStatus(ip, id = 0) { return this.rpc(ip, 'Cover.GetStatus', { id }); }

  getSwitchStatus(ip, id = 0) {
    return this._rpcCall(ip, 'Switch.GetStatus', { id });
  }

  setSwitch(ip, on, id = 0) {
    return this._rpcCall(ip, 'Switch.Set', { id, on });
  }

  getEmStatus(ip, id = 0) {
    return this._rpcCall(ip, 'EM.GetStatus', { id });
  }

  getEmDataStatus(ip, id = 0) {
    return this._rpcCall(ip, 'EMData.GetStatus', { id });
  }

  /**
   * Liest Schaltzustand + Verbrauch der Shelly Plug S in einem normalisierten
   * Objekt. energyKWh ist der reine Verbrauchswert (aenergy.total, Wh->kWh);
   * die Zuordnung zu Homematics EnergyCounter-Feldern "in"/"out" (in = Energie
   * von "Zuhause" zum Geraet, hier also der Verbrauch) erfolgt beim Aufrufer.
   */
  async readPlugMetering(ip) {
    const status = await this.getSwitchStatus(ip);
    return {
      on: !!status.output,
      powerW: status.apower ?? 0,
      energyKWh: (status.aenergy && status.aenergy.total ? status.aenergy.total : 0) / 1000,
    };
  }

  /**
   * Liest Momentanleistung + kumulierte Energie aller 3 Phasen und die Summe
   * des Pro 3EM. Die Summe stammt aus EMDatas eigenem total_act/total_act_ret
   * (dem tatsaechlichen Zaehlerstand), nicht aus der Summierung der Phasen.
   *
   * energyInKWh/energyOutKWh folgen Homematics GRID_CONNECTION_POINT-Semantik:
   * "in" = Energie die von Zuhause ins Netz fliesst (Einspeisung, hier aus
   * total_act_ret_energy), "out" = Energie die aus dem Netz kommt (Bezug, aus
   * total_act_energy). Das gilt fuer die Summe UND die Einzelphasen, weil beide
   * denselben Netzanschluss messen.
   */
  async readEm3Metering(ip) {
    const [em, emData] = await Promise.all([
      this.getEmStatus(ip),
      this.getEmDataStatus(ip),
    ]);

    // Phasen: null statt 0, wenn das Geraet den Wert nicht meldet (dann "nicht verfuegbar" statt falscher 0)
    const num = (v) => (Number.isFinite(v) ? v : null);
    const kwh = (v) => (Number.isFinite(v) ? v / 1000 : null);
    const phases = ['a', 'b', 'c'].map((phase) => ({
      powerW: num(em[`${phase}_act_power`]),
      energyInKWh: kwh(emData[`${phase}_total_act_ret_energy`]),
      energyOutKWh: kwh(emData[`${phase}_total_act_energy`]),
    }));

    const aggregate = {
      powerW: em.total_act_power ?? 0,
      energyInKWh: (emData.total_act_ret ?? 0) / 1000,
      energyOutKWh: (emData.total_act ?? 0) / 1000,
    };

    return { phases, aggregate };
  }

  /**
   * Wie readEm3Metering(), aber fuer das aeltere Shelly 3EM (Gen1): kein /rpc,
   * stattdessen GET /status mit HTTP-Basic-Auth. Das emeters-Array liefert
   * `total`/`total_returned` in Watt-MINUTEN (nicht Watt-Stunden wie bei Gen2/3),
   * daher /60000 statt /1000 fuer kWh. Gen1 hat keinen eigenen Aggregat-
   * Zaehlerstand (kein total_act/total_act_ret-Aequivalent) -- die Summe wird
   * deshalb, anders als bei Gen2/3, aus den drei Roh-Phasenwerten aufaddiert
   * (fehlend/ungueltig = 0). `phases` hat dagegen null fuer fehlende Werte
   * oder Phasen mit is_valid === false.
   */
  async readEm3MeteringGen1(ip) {
    const status = await this._getGen1(ip, '/status');
    const emeters = status.emeters || [];

    // Summe aus den ROHWERTEN mit 0-Fallback (nicht aus den null-Phasen), damit sie bei einer ungueltigen Phase nicht rueckwaerts springt
    const raw = [0, 1, 2].map((i) => ({
      powerW: emeters[i] && emeters[i].power ? emeters[i].power : 0,
      energyInKWh: (emeters[i] && emeters[i].total_returned ? emeters[i].total_returned : 0) / 60000,
      energyOutKWh: (emeters[i] && emeters[i].total ? emeters[i].total : 0) / 60000,
    }));
    // Phasen: null, wenn die Phase fehlt oder is_valid === false
    const num = (i, v, div) => (emeters[i] && emeters[i].is_valid !== false && Number.isFinite(v) ? v / div : null);
    const phases = [0, 1, 2].map((i) => ({
      powerW: num(i, emeters[i] && emeters[i].power, 1),
      energyInKWh: num(i, emeters[i] && emeters[i].total_returned, 60000),
      energyOutKWh: num(i, emeters[i] && emeters[i].total, 60000),
    }));

    const aggregate = {
      powerW: status.total_power ?? raw.reduce((sum, p) => sum + p.powerW, 0),
      energyInKWh: raw.reduce((sum, p) => sum + p.energyInKWh, 0),
      energyOutKWh: raw.reduce((sum, p) => sum + p.energyOutKWh, 0),
    };

    return { phases, aggregate };
  }
}

ShellyClient.HOOK_PREFIX = HOOK_PREFIX;
ShellyClient.hookParamsOk = hookParamsOk; // also the module host's webhook guard
module.exports = ShellyClient;
