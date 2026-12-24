'use strict';

// A minimal SMTP client: connect, authenticate, send one message, quit.
//
// Written rather than pulled in, for the same reason `ws` was Advanced Rules'
// only runtime dependency: this plugin family ships as container images onto
// an appliance, and a mail library brings a dependency tree that has to be
// trusted and updated for a feature that is, at bottom, a dozen line-oriented
// commands over a TLS socket. What is *not* hand-rolled is the crypto -- `tls`
// does that.
//
// Supported: implicit TLS (port 465) and STARTTLS (587), AUTH LOGIN and AUTH
// PLAIN. That covers every preset below. Not supported: OAuth2, which is what
// Google and Microsoft increasingly require for their *primary* accounts --
// see PROVIDERS for what that means in practice, and email/msOAuth.js for the
// Microsoft Graph alternative.
//
// Extracted from Advanced Reports' lib/smtp.js. Generalized for the shared
// package: the EHLO identifier used to be the literal string
// 'advanced-reports' (this module now has no idea which plugin is calling
// it), so it is `config.ehloIdentity` now, with a neutral default. The MIME
// boundary prefix was similarly branded ('advrep'); renamed to a generic
// prefix since it is internal wire format, not user-facing, but still not
// this package's business to brand.

const net = require('net');
const tls = require('tls');

const CONNECT_TIMEOUT_MS = 15000;
const COMMAND_TIMEOUT_MS = 30000;
const DEFAULT_EHLO_IDENTITY = 'homematic-tools';

// Presets, so nobody has to look up a host name and guess a port. Ports and
// hostnames are the providers' documented submission endpoints.
const PROVIDERS = {
  gmail: {
    label: 'Google / Gmail',
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    // Gmail rejects an account password here outright; it needs an app
    // password from a 2FA-protected account. Saying so in the UI is the
    // difference between a working setup and an "authentication failed" the
    // user cannot act on.
    hint: 'Google verlangt ein App-Passwort (Konto mit Zwei-Faktor-Anmeldung, dann Sicherheit → App-Passwörter). Das normale Kontopasswort wird abgelehnt.',
  },
  outlook: {
    label: 'Outlook / Microsoft 365',
    host: 'smtp-mail.outlook.com',
    port: 587,
    secure: false,
    hint: 'Bei privaten outlook.com/hotmail.com-Konten ein App-Passwort erzeugen (Konto mit Zwei-Faktor-Anmeldung, dann Sicherheit → App-Kennwörter). Bei einem Firmen- oder Schulkonto (Microsoft 365) lehnt der Server oft mit "basic authentication is disabled" ab -- das ist keine falsche Anmeldung, sondern eine Voreinstellung des Tenants. Nur der Microsoft-365-Administrator kann "Authenticated SMTP" für das Postfach freischalten; manche Tenants erlauben nur noch moderne Anmeldung (OAuth2), die dieses Plugin nicht unterstützt.',
  },
  icloud: {
    label: 'Apple / iCloud Mail',
    host: 'smtp.mail.me.com',
    port: 587,
    secure: false,
    hint: 'Apple verlangt ein App-spezifisches Passwort (appleid.apple.com → Anmeldung und Sicherheit → App-spezifische Passwörter). Das normale Apple-ID-Passwort wird abgelehnt. iCloud bietet nur Port 587 mit STARTTLS an, kein durchgehend verschlüsseltes Postfach auf Port 465.',
  },
  gmx: {
    label: 'GMX',
    host: 'mail.gmx.net',
    port: 465,
    secure: true,
    hint: 'Bei GMX muss der Versand über externe Programme in den Einstellungen freigeschaltet sein (POP3/IMAP-Zugriff).',
  },
  ionos: {
    label: '1&1 / IONOS',
    host: 'smtp.ionos.de',
    port: 465,
    secure: true,
    hint: 'Als Benutzername die vollständige E-Mail-Adresse verwenden.',
  },
  telekom: {
    label: 'Telekom / T-Online',
    host: 'securesmtp.t-online.de',
    port: 465,
    secure: true,
    hint: 'Benutzername ist die vollständige T-Online-Adresse; für externe Programme ist ein eigenes E-Mail-Passwort nötig, nicht das Telekom-Kundenpasswort.',
  },
  custom: {
    label: 'Eigener Server',
    host: '',
    port: 587,
    secure: false,
    hint: '',
  },
};

// --- protocol helpers --------------------------------------------------------

// SMTP replies are line-oriented, and a multi-line reply marks every line but
// the last with a hyphen after the code ("250-SIZE" ... "250 HELP"). Reading
// only the first line would leave the rest in the buffer and desynchronise
// every later command.
function readReply(socket, timeoutMs = COMMAND_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const cleanup = () => {
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      clearTimeout(timer);
    };
    const timer = setTimeout(() => { cleanup(); reject(new Error('Zeitüberschreitung: der Mailserver antwortet nicht.')); }, timeoutMs);
    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      for (let i = 0; i < lines.length - 1; i++) {
        const line = lines[i];
        if (/^\d{3} /.test(line)) {
          cleanup();
          resolve({ code: Number(line.slice(0, 3)), text: buffer.trim() });
          return;
        }
      }
    };
    const onError = (err) => { cleanup(); reject(err); };
    const onClose = () => { cleanup(); reject(new Error('Der Mailserver hat die Verbindung geschlossen.')); };
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

function send(socket, line) {
  socket.write(`${line}\r\n`);
}

async function command(socket, line, expected, { redact = false } = {}) {
  send(socket, line);
  const reply = await readReply(socket);
  if (!expected.includes(Math.floor(reply.code / 100))) {
    // The command is echoed for diagnosis -- except for credentials, which
    // would otherwise end up in the plugin log in base64.
    const shown = redact ? '<Zugangsdaten>' : line;
    throw new Error(`Mailserver lehnte "${shown}" ab: ${reply.text}`);
  }
  return reply;
}

// --- message building --------------------------------------------------------

// RFC 2047 encoded-word, so a subject with an umlaut arrives as one.
function encodeHeader(value) {
  const text = String(value == null ? '' : value);
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7E]*$/.test(text)) return text;
  return `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`;
}

// A header value must never contain a bare CR or LF: an injected newline lets
// anything after it become a new header, which is how a report subject turns
// into an extra Bcc. Folded to a space rather than rejected, so a stray
// newline in a report name does not silently stop the mail going out.
function sanitizeHeader(value) {
  return String(value == null ? '' : value).replace(/[\r\n]+/g, ' ').trim();
}

function chunk76(text) {
  return (text.match(/.{1,76}/g) || []).join('\r\n');
}

/**
 * Builds an RFC 5322 message. HTML body, optional inline images are not used --
 * callers that render reports as inline SVG (which mail clients handle
 * poorly) keep the HTML part self-contained; the plain-text part carries the
 * same content for clients that show it.
 */
function buildMessage({ from, to, subject, html, text, dateMs }) {
  const boundary = `----hmt-mail-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const recipients = (Array.isArray(to) ? to : String(to).split(',')).map((r) => sanitizeHeader(r)).filter(Boolean);
  const headers = [
    `From: ${sanitizeHeader(from)}`,
    `To: ${recipients.join(', ')}`,
    `Subject: ${encodeHeader(sanitizeHeader(subject))}`,
    `Date: ${new Date(dateMs || Date.now()).toUTCString().replace('GMT', '+0000')}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  const body = [
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    chunk76(Buffer.from(text || '', 'utf8').toString('base64')),
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    chunk76(Buffer.from(html || '', 'utf8').toString('base64')),
    `--${boundary}--`,
    '',
  ];
  return { message: headers.concat(body).join('\r\n'), recipients };
}

// A line consisting of a single dot ends the DATA phase, so any body line that
// happens to be "." must be doubled or the message is truncated there.
function dotStuff(message) {
  return message.replace(/\r?\n\./g, '\r\n..');
}

// --- sending ------------------------------------------------------------------

function connect({ host, port, secure }) {
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(new Error(`Verbindung zu ${host}:${port} fehlgeschlagen: ${err.message}`));
    const socket = secure
      // Certificates are verified. This is a connection out to the public
      // internet, unlike the HCU's own self-signed local socket -- the reason
      // rejectUnauthorized:false is acceptable there is exactly that it is
      // local and pinned by being on the same machine.
      ? tls.connect({ host, port, servername: host, timeout: CONNECT_TIMEOUT_MS }, () => resolve(socket))
      : net.connect({ host, port, timeout: CONNECT_TIMEOUT_MS }, () => resolve(socket));
    socket.once('error', onError);
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => {
      socket.destroy();
      reject(new Error(`Zeitüberschreitung beim Verbinden mit ${host}:${port}.`));
    });
  });
}

function upgradeToTls(socket, host) {
  return new Promise((resolve, reject) => {
    const secured = tls.connect({ socket, servername: host }, () => resolve(secured));
    secured.once('error', (err) => reject(new Error(`STARTTLS fehlgeschlagen: ${err.message}`)));
  });
}

async function authenticate(socket, greeting, { user, pass }) {
  if (!user) return;
  const capabilities = greeting.text.toUpperCase();
  if (capabilities.includes('AUTH') && capabilities.includes('PLAIN')) {
    const token = Buffer.from(`\0${user}\0${pass}`, 'utf8').toString('base64');
    await command(socket, `AUTH PLAIN ${token}`, [2], { redact: true });
    return;
  }
  await command(socket, 'AUTH LOGIN', [3]);
  await command(socket, Buffer.from(user, 'utf8').toString('base64'), [3], { redact: true });
  await command(socket, Buffer.from(pass || '', 'utf8').toString('base64'), [2], { redact: true });
}

/**
 * The whole SMTP conversation over an already-connected socket.
 *
 * Split out from sendMail so the protocol handling -- multi-line replies, the
 * command sequence, dot-stuffing, credential redaction -- can be tested
 * against a plain fake server. Exercising it through sendMail would need the
 * test to terminate real TLS, which would mean either shipping a test
 * certificate or turning certificate verification off in the code under test;
 * the second is exactly the property worth keeping.
 *
 * `upgrade` performs the STARTTLS handshake and returns the secured socket.
 * Requiring STARTTLS is decided here, not in the caller, so no call path can
 * skip it.
 *
 * `mail` is null for a connection test: EHLO/STARTTLS/AUTH run exactly as for
 * a real send, but MAIL FROM/RCPT TO/DATA are skipped, so a config can be
 * checked without a report or even a recipient at hand.
 *
 * `config.ehloIdentity` is the literal name sent with EHLO -- the container
 * has no resolvable hostname, and servers accept a bare identifier here.
 * Callers should pass their own plugin name; defaults to `homematic-tools`
 * if omitted.
 */
async function runSession(socket, config, mail, { upgrade }) {
  const ehloIdentity = config.ehloIdentity || DEFAULT_EHLO_IDENTITY;
  let active = socket;
  await readReply(active); // server greeting
  let greeting = await command(active, `EHLO ${ehloIdentity}`, [2]);

  if (!config.secure) {
    if (!greeting.text.toUpperCase().includes('STARTTLS')) {
      throw new Error('Der Server bietet kein STARTTLS an. Ohne Verschlüsselung wird nicht gesendet.');
    }
    await command(active, 'STARTTLS', [2]);
    active = await upgrade(active);
    greeting = await command(active, `EHLO ${ehloIdentity}`, [2]);
  }

  await authenticate(active, greeting, { user: config.user, pass: config.pass });

  if (!mail) {
    try { await command(active, 'QUIT', [2]); } catch (_) { /* a rude goodbye does not unsend anything here either */ }
    return { ok: true, reply: greeting.text, socket: active };
  }

  const { message, recipients, from } = mail;
  await command(active, `MAIL FROM:<${from}>`, [2]);
  for (const recipient of recipients) {
    const address = /<([^>]+)>/.test(recipient) ? /<([^>]+)>/.exec(recipient)[1] : recipient;
    await command(active, `RCPT TO:<${address}>`, [2]);
  }
  await command(active, 'DATA', [3]);
  active.write(`${dotStuff(message)}\r\n.\r\n`);
  const result = await readReply(active);
  if (Math.floor(result.code / 100) !== 2) throw new Error(`Der Server hat die Nachricht abgelehnt: ${result.text}`);
  try { await command(active, 'QUIT', [2]); } catch (_) { /* a rude goodbye does not unsend the mail */ }
  return { ok: true, reply: result.text, socket: active };
}

// Known failure signatures get a plain-language explanation appended, without
// touching the original text the protocol layer produced (tests match on
// that verbatim). Order matters: TLS-record errors and connect timeouts come
// from `connect()`, auth-policy rejections from `command()`.
function explainError(err, config) {
  const msg = err.message || '';
  const port = Number(config.port) || (config.secure ? 465 : 587);
  if (/wrong version number/i.test(msg)) {
    err.message += ' -- das deutet auf den falschen Verschlüsselungsmodus für diesen Port hin: Port 465 braucht "Durchgehend verschlüsselt" aktiviert, Port 587 (und die meisten anderen Ports) erwarten es deaktiviert (STARTTLS).';
  } else if (/Zeitüberschreitung beim Verbinden/i.test(msg)) {
    err.message += ` -- Port ${port} antwortet nicht. Manche Anbieter (z. B. Apple/iCloud) bieten nur Port 587 an, nicht 465.`;
  } else if (/5\.7\.139|authentication is disabled/i.test(msg)) {
    err.message += ' -- der Anbieter hat die Anmeldung per Benutzername/Passwort für dieses Postfach abgeschaltet. Bei Microsoft 365 muss das ein Administrator im Admin-Center freischalten ("Authenticated SMTP"); manche Organisationen erlauben nur noch OAuth2, das dieses Plugin nicht unterstützt.';
  }
  return err;
}

/**
 * Sends one message. Resolves with the server's final reply, rejects with a
 * message meant to be shown to the user rather than only logged.
 *
 * @param {object} config {host, port, secure, user, pass, from, ehloIdentity}
 */
async function sendMail(config, { to, subject, html, text }) {
  const host = String(config.host || '').trim();
  if (!host) throw new Error('Kein SMTP-Server eingetragen.');
  const port = Number(config.port) || (config.secure ? 465 : 587);
  const from = String(config.from || config.user || '').trim();
  if (!from) throw new Error('Keine Absenderadresse eingetragen.');

  const { message, recipients } = buildMessage({ from, to, subject, html, text });
  if (!recipients.length) throw new Error('Keine Empfängeradresse eingetragen.');

  const socket = await connect({ host, port, secure: !!config.secure }).catch((err) => { throw explainError(err, config); });
  socket.setTimeout(0); // the connect timeout must not also fire mid-session
  let secured = socket;
  try {
    const result = await runSession(socket, config, { message, recipients, from }, {
      upgrade: async (s) => { secured = await upgradeToTls(s, host); return secured; },
    });
    return { ok: true, reply: result.reply };
  } catch (err) {
    throw explainError(err, config);
  } finally {
    socket.destroy();
    if (secured !== socket) secured.destroy();
  }
}

/**
 * Checks that a server is reachable and, if credentials are given, that they
 * are accepted -- without sending a message. Used by a "Verbindung testen"
 * button in a plugin's SMTP settings, so a config can be checked before a
 * report or mail job exists to send.
 */
async function testConnection(config) {
  const host = String(config.host || '').trim();
  if (!host) throw new Error('Kein SMTP-Server eingetragen.');
  const port = Number(config.port) || (config.secure ? 465 : 587);

  const socket = await connect({ host, port, secure: !!config.secure }).catch((err) => { throw explainError(err, config); });
  socket.setTimeout(0);
  let secured = socket;
  try {
    await runSession(socket, config, null, {
      upgrade: async (s) => { secured = await upgradeToTls(s, host); return secured; },
    });
    return { ok: true, reply: config.user ? 'Verbindung und Anmeldung erfolgreich.' : 'Verbindung erfolgreich (ohne Anmeldung, kein Benutzername eingetragen).' };
  } catch (err) {
    throw explainError(err, config);
  } finally {
    socket.destroy();
    if (secured !== socket) secured.destroy();
  }
}

module.exports = {
  PROVIDERS, sendMail, testConnection, runSession, buildMessage, explainError,
  encodeHeader, sanitizeHeader, dotStuff, chunk76, DEFAULT_EHLO_IDENTITY,
};
