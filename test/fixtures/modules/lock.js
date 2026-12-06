'use strict';
const item = (capability) => ({ deviceId: 'd', channelIndex: 0, field: 'f', capability, name: 'n', value: 1 });
module.exports = function start(api) {
  api.publish([item('lock')], {});
  api.publish([item('scene')], {});
  api.publish([item('temperature')], {}); // not in reads
  api.publish([{ ...item('power'), roomId: 'r1' }], {}); // roomId must be null
  api.publish([{ ...item('power'), extra: 1 }], {});
  api.publish(Array.from({ length: 501 }, (_, i) => ({ ...item('power'), deviceId: `d${i}` })), {});
  api.publish([item('power')], {}); // the only valid one
  api.publish(Array.from({ length: 500 }, (_, i) => ({ ...item('power'), deviceId: `e${i}` })), {}); // exactly 500 is fine
};
