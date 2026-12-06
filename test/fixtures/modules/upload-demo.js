'use strict';
// An uploaded module as a third party would write it: no require, no network. Publishes a read-only value and one switch,
// answers commands, and shows its settings in the status. Used by test/modules-upload-test.js.
module.exports = function start(api) {
  const show = () => api.status({ health: 'ok', message: 'demo', details: { host: api.settings().host || '' }, table: { columns: ['a'], rows: [['x']] } });
  api.publish([
    { deviceId: 'dev1', channelIndex: 0, field: 'level', capability: 'power', name: 'Demo power', unit: 'W', value: 42 },
    { deviceId: 'dev1', channelIndex: 1, field: 'relay', capability: 'switch', name: 'Demo relay', value: false },
  ], { full: true });
  show();
  api.onSettings(async () => { show(); });
  api.onCommand(async ({ capability, value }) => ({ path: `cmd:${capability}:${value}` }));
  api.log('info', 'demo started');
};
