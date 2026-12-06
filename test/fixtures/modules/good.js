'use strict';
// A well-behaved module: publishes one item, reports a status, takes settings and a command.
module.exports = function start(api) {
  const publish = () => api.publish([{ deviceId: 'dev1', channelIndex: 0, field: 'level', capability: 'power', name: 'Probe', unit: 'W', value: 42, attrs: { a: 1 } }], { full: true });
  publish();
  api.status({ health: 'ok', message: 'fine', details: { failures: 0, seen: api.settings().host || '' }, table: { columns: ['a', 'b'], rows: [['x', 1]] } });
  api.onSettings(async (s) => { api.log('info', `settings ${s.host}`); api.status({ health: 'ok', message: '', details: { host: s.host } }); });
  api.onCommand(async ({ capability, value }) => ({ path: `cmd:${capability}:${value}` }));
  api.onAction('echo', async (args) => ({ echo: args }));
};
