'use strict';
// Buffers bypass --max-old-space-size: only the RSS check of the host (Linux /proc) catches this
module.exports = function start() { const keep = []; setInterval(() => { keep.push(Buffer.alloc(8 * 1024 * 1024, 1)); }, 5); };
