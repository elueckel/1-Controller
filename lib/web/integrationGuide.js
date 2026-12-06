'use strict';

// Text for the "Integration bauen" guide page (/integration-guide): a prompt the user pastes into Claude.
// Pure: it only reads constants, nothing is installed, uploaded or executed. Test: test/integration-guide-test.js pins every claim to the code.
const { CONTROLLABLE, DEFAULT_PRIORITY } = require('../core/arbiter');
const { SECRET_KEY } = require('../core/backup');

// Same names as the EntityItem typedef in lib/connectors/contract.js (the test compares them).
const ENTITY_FIELDS = ['deviceId', 'channelIndex', 'field', 'capability', 'name', 'roomId', 'room', 'unit', 'value', 'attrs', 'available'];

function integrationPrompt() {
  const caps = [...CONTROLLABLE].join(', ');
  const sources = Object.entries(DEFAULT_PRIORITY).map(([k, v]) => `${k} (${v})`).join(', ');
  return `You are writing a new integration as a module package for "1 Controller", a Node 22 plugin for a Homematic IP home controller (HCU).
Stack: CommonJS, 'use strict', 2-space indent, single quotes, no TypeScript, no build step, no dependencies.
I will paste the API documentation of the device or service below this text. Build only what that documentation supports.

## What you write
A folder with manifest.json, module.js and a short README.md. Nothing else.
module.js is CommonJS WITHOUT require: 'use strict'; module.exports = function start(api) { ... }. It runs in a sandboxed child process: no require, no fs, no process, no fetch.
Examples: lib/modules/builtin/sigenergy and lib/modules/builtin/shelly. Rules and the validator: docs/modules.md and lib/modules/package.js.

## manifest.json (strict: unknown keys are rejected)
- id: lowercase letters, digits and dashes, 2 to 31 characters, not starting with x-, and not hm, shelly, sigenergy, hue, ecowitt, forecast, wunderground, sigencloud, climate, reports or derived.
- version: MAJOR.MINOR.PATCH. apiVersion: 1. name and description: { de, en }.
- reads: the capabilities you publish. writes: a subset of switch, dimmer, colour, shutter, setpoint; empty means read only. lock and scene are never allowed in either list.
- net: [{ proto: 'tcp' or 'http', host: '<settings field>', port: '<settings field>' or a number }]. The module reaches only the hosts the owner types into its settings (private LAN only, no internet).
- settings.fields: [{ key, type: text | number | boolean | select | host | port | secret, label: { de, en } }], optional hint, required, min, max, options, default.
- A secret field has type secret and no default. Its key must match the backup redaction regex /${SECRET_KEY.source}/i. Secrets are shown masked as hasX and are never logged.
- actions: optional [{ id, label: { de, en } }] for admin buttons.

## The api object (complete)
api.settings(), api.onSettings(async fn), api.publish(items, { full }), api.status({ health, message, details, table }), api.onCommand(async fn), api.onAction(name, async fn), api.http({ method, host, port, path, headers, body }), api.tcp.connect({ host, port }), api.log(level, text), api.now().
There is no way to command an entity and no timer object: use setTimeout and setInterval.

## Publishing entities
Publish only through api.publish(items, { full }). Each item has these fields: ${ENTITY_FIELDS.join(', ')} (required: deviceId, channelIndex, field, capability, name, value; roomId stays null). The fields are the EntityItem typedef in lib/connectors/contract.js.
- capability must be listed in reads or writes.
- full: true means "these items are ALL of my entities"; every other entity of this module is marked missing. Never send full: true from an empty cache.
- available: false means the device is unreachable; the entity keeps its last value.
- The entities get the connector id x-<id>; the entity id is created by the registry. Do not invent ids.

## Commands
Controllable capabilities: ${caps}. Everything else is read-only. A module with an empty writes list answers "accepts no commands".
Your module never decides to write. Every write goes through arbiter.command({ entityId, value, source, actor, ... }) with a source of: ${sources}; the host then calls your onCommand with one command, which you translate into one device request and answer with { path }.
Echo window: the arbiter waits 15 s by default (longer for shutters and locks) for the device to report the new state. Publish the new state before onCommand answers.
Locks and scenes: never, a module cannot even declare them. Never write to a real device in tests.

## Tests
Test the logic in-process with a fake api: require('./module.js')(fakeApi) with settings, publish, status and http or tcp stubs and a fake clock (api.now). Use node:assert, no real device, and end with console.log('<name>: ok'). test/modules-host-test.js shows the real sandbox runner with createModuleHost and a fake device on 127.0.0.1.

## Pack and install
node lib/modules/package.js pack <folder> out.json builds and validates the package. The owner installs it on the admin page /integrations: uploads switch on, the sandbox check passed, then the permission screen and a second click to approve. Nothing is fetched from a URL.

## Safety
- Never test against a real device or service.
- Every outbound host comes from the module settings and is listed in docs/flows.md section 11.
- External data (device replies, names) is untrusted: validate it, never build paths or HTML from it.

Return the full code of manifest.json, module.js and the test, then the list of steps I must check.`;
}

module.exports = { ENTITY_FIELDS, integrationPrompt };
