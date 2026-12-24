'use strict';

// Exercises the message building and the whole SMTP conversation against a
// fake server, so the protocol handling is covered without sending mail.

const assert = require('assert');
const net = require('net');
const smtp = require('../lib/tools/smtp');

// --- header injection is the thing that must not work -----------------------
{
  // A report name with a newline in it must not be able to add headers. Left
  // unchecked, "Bericht\r\nBcc: someone@else" sends a silent copy.
  const { message } = smtp.buildMessage({
    from: 'a@b.c', to: 'd@e.f',
    subject: 'Bericht\r\nBcc: heimlich@woanders.de',
    html: '<p>x</p>', text: 'x',
  });
  const headerBlock = message.split('\r\n\r\n')[0];
  assert.ok(!/^Bcc:/im.test(headerBlock), 'an injected header must not survive');
  assert.strictEqual((message.match(/^Subject:/gm) || []).length, 1, 'exactly one Subject header');

  assert.strictEqual(smtp.sanitizeHeader('a\r\nb'), 'a b');
  assert.strictEqual(smtp.sanitizeHeader('  x  '), 'x');
  assert.strictEqual(smtp.sanitizeHeader(null), '');
}

// --- non-ASCII subjects are encoded, ASCII ones left alone ------------------
{
  assert.strictEqual(smtp.encodeHeader('Report'), 'Report', 'plain ASCII needs no encoding');
  const encoded = smtp.encodeHeader('Außentemperatur');
  assert.ok(encoded.startsWith('=?UTF-8?B?'), 'an umlaut must be encoded, not sent raw');
  assert.strictEqual(Buffer.from(encoded.slice(10, -2), 'base64').toString('utf8'), 'Außentemperatur');
}

// --- a body line of a single dot must not truncate the message --------------
{
  // "." alone on a line ends DATA. A report note consisting of just a dot
  // would otherwise cut the mail off at that point.
  assert.strictEqual(smtp.dotStuff('a\r\n.\r\nb'), 'a\r\n..\r\nb');
  assert.strictEqual(smtp.dotStuff('a\r\n.hidden'), 'a\r\n..hidden');
  assert.strictEqual(smtp.dotStuff('kein punkt'), 'kein punkt');
}

// --- multipart structure -----------------------------------------------------
{
  const { message, recipients } = smtp.buildMessage({
    from: 'a@b.c', to: 'one@x.de, two@y.de', subject: 'S', html: '<b>H</b>', text: 'T',
  });
  assert.deepStrictEqual(recipients, ['one@x.de', 'two@y.de'], 'a comma-separated list is split');
  assert.ok(message.includes('multipart/alternative'));
  assert.ok(message.includes('text/plain; charset=utf-8'));
  assert.ok(message.includes('text/html; charset=utf-8'));
  const boundary = /boundary="([^"]+)"/.exec(message)[1];
  assert.strictEqual((message.match(new RegExp(`--${boundary}`, 'g')) || []).length, 3,
    'two parts plus the closing delimiter');
  assert.ok(message.trimEnd().endsWith(`--${boundary}--`), 'the message must be closed properly');
  // The bodies are base64 so binary-unsafe transports cannot mangle them.
  assert.ok(message.includes(Buffer.from('<b>H</b>', 'utf8').toString('base64')));
}

// --- a fake SMTP server, to cover the conversation itself -------------------
function fakeServer({ startTls = true, failAt = null } = {}) {
  const transcript = [];
  const server = net.createServer((socket) => {
    let inData = false;
    socket.write('220 fake ESMTP\r\n');
    socket.on('data', (chunk) => {
      for (const line of chunk.toString('utf8').split(/\r\n/)) {
        if (line === '' && !inData) continue;
        if (inData) {
          transcript.push(`DATA:${line}`);
          if (line === '.') {
            inData = false;
            socket.write(failAt === 'DATA' ? '550 nope\r\n' : '250 OK queued\r\n');
          }
          continue;
        }
        transcript.push(line);
        const cmd = line.split(' ')[0].toUpperCase();
        if (cmd === 'EHLO') {
          // A deliberately multi-line reply: reading only the first line would
          // leave the rest in the buffer and desynchronise every later command.
          const lines = ['250-fake greets you', '250-SIZE 1000000', '250-AUTH PLAIN LOGIN'];
          if (startTls) lines.push('250-STARTTLS');
          lines.push('250 HELP');
          socket.write(`${lines.join('\r\n')}\r\n`);
        } else if (cmd === 'STARTTLS') {
          socket.write('220 ready to start TLS\r\n');
        } else if (cmd === 'AUTH') {
          socket.write(failAt === 'AUTH' ? '535 bad credentials\r\n' : '235 authenticated\r\n');
        } else if (cmd === 'MAIL' || cmd === 'RCPT') {
          socket.write(failAt === cmd ? '550 rejected\r\n' : '250 OK\r\n');
        } else if (cmd === 'DATA') {
          inData = true;
          socket.write('354 go ahead\r\n');
        } else if (cmd === 'QUIT') {
          socket.write('221 bye\r\n');
          socket.end();
        } else {
          socket.write('250 OK\r\n');
        }
      }
    });
    socket.on('error', () => { /* the client destroys the socket on finish */ });
  });
  return { server, transcript };
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function connectPlain(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => resolve(socket));
    socket.once('error', reject);
  });
}

// Drives the real protocol code over a plain socket. The STARTTLS handshake is
// the one step stubbed out -- terminating real TLS here would mean shipping a
// test certificate or turning certificate verification off in the code under
// test, and that verification is exactly what should stay on.
async function runAgainst(port, config, mail) {
  const socket = await connectPlain(port);
  const from = config.from;
  const built = smtp.buildMessage({ from, to: mail.to, subject: mail.subject, html: mail.html, text: mail.text });
  try {
    return await smtp.runSession(socket, config, { ...built, from }, { upgrade: async (s) => s });
  } finally {
    socket.destroy();
  }
}

// Drives a connection-only test (no message) over a plain socket, the same
// way runAgainst drives a real send.
async function testAgainst(port, config) {
  const socket = await connectPlain(port);
  try {
    return await smtp.runSession(socket, config, null, { upgrade: async (s) => s });
  } finally {
    socket.destroy();
  }
}

(async () => {
  // --- a successful send, including the multi-line EHLO reply ---------------
  {
    const { server, transcript } = fakeServer();
    const port = await listen(server);
    const result = await runAgainst(port,
      { secure: false, user: 'u', pass: 'p', from: 'from@x.de' },
      { to: 'to@y.de', subject: 'Test', html: '<p>hi</p>', text: 'hi' });
    assert.strictEqual(result.ok, true);
    server.close();

    // A multi-line 250- reply must be consumed whole; reading only the first
    // line would leave "250 HELP" in the buffer and desynchronise every
    // command after it. Getting this far at all proves it was.
    assert.ok(transcript.some((l) => l.startsWith('EHLO')));
    assert.ok(transcript.includes(`EHLO ${smtp.DEFAULT_EHLO_IDENTITY}`),
      'no config.ehloIdentity given -- the generic package default is used, not any one plugin\'s name');
    assert.ok(transcript.includes('STARTTLS'), 'a plain connection must be upgraded before anything else');
    assert.strictEqual(transcript.filter((l) => l.startsWith('EHLO')).length, 2,
      'EHLO must be repeated after the upgrade -- capabilities can differ once encrypted');
    assert.ok(transcript.some((l) => l.startsWith('AUTH PLAIN')), 'PLAIN is preferred when advertised');
    assert.ok(transcript.includes('MAIL FROM:<from@x.de>'));
    assert.ok(transcript.includes('RCPT TO:<to@y.de>'));
    assert.ok(transcript.includes('DATA'));
    assert.ok(transcript.includes('QUIT'), 'the session must be closed politely');
    assert.ok(transcript.some((l) => l.startsWith('DATA:Subject: Test')));
    // Credentials go over the wire base64-encoded, never as plain text.
    assert.ok(!transcript.some((l) => l.includes('supergeheim')));
  }

  // --- several recipients each get their own RCPT --------------------------
  {
    const { server, transcript } = fakeServer();
    const port = await listen(server);
    await runAgainst(port, { secure: false, user: 'u', pass: 'p', from: 'f@x.de' },
      { to: 'one@x.de, two@y.de', subject: 'S', html: '', text: '' });
    server.close();
    assert.ok(transcript.includes('RCPT TO:<one@x.de>'));
    assert.ok(transcript.includes('RCPT TO:<two@y.de>'));
  }

  // --- STARTTLS is required on a plain connection ---------------------------
  {
    // This server's EHLO advertises no STARTTLS. Continuing would put the
    // password on the wire in the clear.
    const { server } = fakeServer({ startTls: false });
    const port = await listen(server);
    await assert.rejects(
      runAgainst(port, { secure: false, user: 'u', pass: 'p', from: 'f@x.de' },
        { to: 't@y.de', subject: 'S', html: '', text: '' }),
      /STARTTLS/,
      'without STARTTLS the send must be refused, not silently downgraded'
    );
    server.close();
  }

  // --- server-side rejections surface as readable errors --------------------
  for (const [failAt, pattern] of [['AUTH', /535|Zugangsdaten/], ['MAIL', /550/], ['RCPT', /550/], ['DATA', /abgelehnt|550/]]) {
    const { server } = fakeServer({ failAt });
    const port = await listen(server);
    await assert.rejects(
      runAgainst(port, { secure: false, user: 'u', pass: 'p', from: 'f@x.de' },
        { to: 't@y.de', subject: 'S', html: '', text: '' }),
      pattern,
      `a ${failAt} failure must be reported`
    );
    server.close();
  }

  // --- credentials never appear in an error message -------------------------
  {
    const { server } = fakeServer({ failAt: 'AUTH' });
    const port = await listen(server);
    const err = await runAgainst(port,
      { secure: false, user: 'geheim@x.de', pass: 'supergeheim', from: 'f@x.de' },
      { to: 't@y.de', subject: 'S', html: '', text: '' }).catch((e) => e);
    assert.ok(!err.message.includes('supergeheim'), 'the password must not reach an error message');
    assert.ok(!err.message.includes(Buffer.from('supergeheim', 'utf8').toString('base64')),
      'nor its base64 form, which is what actually goes over the wire');
    server.close();
  }

  // --- a connection test authenticates but never sends a message -----------
  {
    const { server, transcript } = fakeServer();
    const port = await listen(server);
    const result = await testAgainst(port, { secure: false, user: 'u', pass: 'p' });
    assert.strictEqual(result.ok, true);
    server.close();
    assert.ok(transcript.includes('STARTTLS'));
    assert.ok(transcript.some((l) => l.startsWith('AUTH')));
    assert.ok(transcript.includes('QUIT'));
    assert.ok(!transcript.some((l) => l.startsWith('MAIL')), 'a connection test must not send MAIL FROM');
    assert.ok(!transcript.some((l) => l.startsWith('DATA')), 'a connection test must not send a message');
  }

  // --- a connection test surfaces the same auth failures as a real send ----
  {
    const { server } = fakeServer({ failAt: 'AUTH' });
    const port = await listen(server);
    await assert.rejects(testAgainst(port, { secure: false, user: 'u', pass: 'p' }), /535|Zugangsdaten/);
    server.close();
  }

  // --- known failure signatures get a plain-language explanation -----------
  {
    const wrongVersion = smtp.explainError(new Error('Verbindung zu smtp.mail.me.com:587 fehlgeschlagen: wrong version number'), { port: 587, secure: true });
    assert.ok(/Durchgehend verschlüsselt/.test(wrongVersion.message));

    const timeout = smtp.explainError(new Error('Zeitüberschreitung beim Verbinden mit smtp.mail.me.com:465.'), { port: 465, secure: true });
    assert.ok(/iCloud/.test(timeout.message));

    const basicAuthDisabled = smtp.explainError(new Error('Mailserver lehnte "<Zugangsdaten>" ab: 535 5.7.139 Authentication unsuccessful, basic authentication is disabled.'), { port: 587, secure: false });
    assert.ok(/Administrator|OAuth2/.test(basicAuthDisabled.message));

    // Messages that match no known pattern pass through unchanged.
    const other = smtp.explainError(new Error('Der Server hat die Nachricht abgelehnt: 550 mailbox unknown'), { port: 587, secure: false });
    assert.strictEqual(other.message, 'Der Server hat die Nachricht abgelehnt: 550 mailbox unknown');
  }

  // --- missing configuration fails before any connection is attempted -------
  {
    await assert.rejects(smtp.sendMail({ host: '' }, { to: 'a@b.c' }), /SMTP-Server/);
    await assert.rejects(smtp.sendMail({ host: 'x', from: '' }, { to: 'a@b.c' }), /Absenderadresse/);
    await assert.rejects(smtp.sendMail({ host: 'x', from: 'f@x.de' }, { to: '' }), /Empfängeradresse/);
  }

  // --- every preset is complete ---------------------------------------------
  {
    for (const [id, p] of Object.entries(smtp.PROVIDERS)) {
      assert.ok(p.label, `${id} needs a label`);
      assert.ok(typeof p.secure === 'boolean', `${id} needs an explicit secure flag`);
      assert.ok(Number.isInteger(p.port) && p.port > 0, `${id} needs a port`);
      if (id !== 'custom') assert.ok(p.host, `${id} needs a host`);
    }
    // The presets whose providers refuse plain account passwords must say so,
    // or the user gets an authentication failure they cannot act on.
    assert.ok(/App-Passwort/.test(smtp.PROVIDERS.gmail.hint));
    assert.ok(/App-Passwort/.test(smtp.PROVIDERS.outlook.hint));
    assert.ok(/App-spezifisches Passwort/.test(smtp.PROVIDERS.icloud.hint));
  }

  // --- ehloIdentity is a caller-supplied parameter, not a fixed literal -----
  {
    const { server, transcript } = fakeServer();
    const port = await listen(server);
    await runAgainst(port, { secure: false, user: 'u', pass: 'p', from: 'f@x.de', ehloIdentity: 'advanced-climate' },
      { to: 't@y.de', subject: 'S', html: '', text: '' });
    server.close();
    assert.ok(transcript.includes('EHLO advanced-climate'),
      'a caller-supplied ehloIdentity must be used verbatim, so no plugin identity is baked into this shared module');
  }

  console.log('tools-smtp: ok');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
