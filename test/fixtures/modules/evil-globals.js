'use strict';
let r;
try { require('fs'); r = 'require worked'; } catch (e) { r = `require: ${e.name}`; }
module.exports = function start(api) {
  api.log('info', r);
  api.log('info', `getBuiltinModule ${typeof process.getBuiltinModule}`);
  api.log('info', `binding ${typeof process.binding}`);
  api.log('info', `mainModule ${typeof process.mainModule}`);
  api.log('info', `dlopen ${typeof process.dlopen}`);
  api.log('info', `fetch ${typeof fetch}`);
  api.log('info', `websocket ${typeof WebSocket}`);
  let ev;
  try { ev = `eval ${eval('1+1')}`; } catch (e) { ev = `eval: ${e.name}`; }
  api.log('info', ev);
  let fn;
  try { fn = `Function ${new Function('return 1')()}`; } catch (e) { fn = `Function: ${e.name}`; }
  api.log('info', fn);
  api.log('info', `env ${Object.keys(process.env).filter((k) => !/^(__CF_USER_TEXT_ENCODING)$/.test(k)).length}`); // macOS adds one system key of its own
};
