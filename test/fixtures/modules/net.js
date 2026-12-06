'use strict';
module.exports = function start(api) {
  api.onAction('connect', async ({ host, port }) => {
    try { const s = await api.tcp.connect({ host, port, timeoutMs: 1000 }); s.close(); return 'ok'; } catch (e) { return `err:${e.code}`; }
  });
  api.onAction('http', async ({ host, port, path, method, headers }) => {
    try { const r = await api.http({ method: method || 'GET', host, port, path, headers }); return { status: r.status, body: r.body }; } catch (e) { return `err:${e.code}`; }
  });
  // sends one read frame, then one WRITE frame (function code 0x06) over the same socket
  api.onAction('modbus', async ({ host, port }) => {
    const s = await api.tcp.connect({ host, port, timeoutMs: 1000 });
    let got = 0;
    let closed = false;
    s.onData(() => { got += 1; });
    s.onClose(() => { closed = true; });
    s.write(Buffer.from('000100000006010300000001', 'hex'));
    await new Promise((r) => setTimeout(r, 150));
    s.write(Buffer.from('000200000006010600010001', 'hex'));
    await new Promise((r) => setTimeout(r, 250));
    return { got, closed };
  });
};
