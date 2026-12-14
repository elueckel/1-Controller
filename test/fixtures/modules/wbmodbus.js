'use strict';
// Fixture for the sigenergy-wallbox guard: writes the raw frames it is told to, once outside a command (action 'raw') and once inside one (action 'arm' + onCommand).
module.exports = function start(api) {
  let armed = [];
  const send = async (frames) => {
    const { host, port } = api.settings();
    const s = await api.tcp.connect({ host, port, timeoutMs: 1000 });
    let got = 0;
    let closed = false;
    s.onData(() => { got += 1; });
    s.onClose(() => { closed = true; });
    for (const f of frames) { s.write(Buffer.from(f, 'hex')); await new Promise((r) => setTimeout(r, 60)); }
    await new Promise((r) => setTimeout(r, 200));
    return { got, closed };
  };
  api.onAction('raw', async ({ frames }) => send(frames));
  api.onAction('arm', async ({ frames }) => { armed = frames; return 'ok'; });
  api.onCommand(async () => { await send(armed); return { path: 'fixture' }; });
};
