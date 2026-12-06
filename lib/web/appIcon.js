'use strict';

const zlib = require('zlib');

const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buf) => { let c = 0xFFFFFFFF; for (const b of buf) c = CRC[(c ^ b) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
function chunk(type, data) {
  const t = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
}

const NAVY = [0x0B, 0x12, 0x20];
const TEAL = [0x3D, 0xD6, 0xC6];
const WHITE = [0xFF, 0xFF, 0xFF];

const LOGO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 130 130"><rect width="130" height="130" rx="32" fill="#0B1220"/><path d="M48 36A34 34 0 1 0 82 36" fill="none" stroke="#3DD6C6" stroke-width="9" stroke-linecap="round"/><path d="M53 57L65 47L65 83" fill="none" stroke="#fff" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/></svg>';

// Same drawing inline in HTML: sized, decorative, no ids or title (so it can appear several times on one page).
const logoSvg = (size) => LOGO_SVG.replace('<svg ', `<svg width="${size}" height="${size}" aria-hidden="true" focusable="false" `);

const RING_C = [65, 36 + Math.sqrt(867)];
const dSeg = (px, py, ax, ay, bx, by) => {
  const vx = bx - ax, vy = by - ay;
  const t = Math.min(1, Math.max(0, ((px - ax) * vx + (py - ay) * vy) / (vx * vx + vy * vy)));
  return Math.hypot(px - ax - t * vx, py - ay - t * vy);
};
const cov = (d, px) => Math.min(1, Math.max(0, 0.5 - d / px));

// ponytail: one geometry for SVG and PNG; a bolder 16 px variant only if the owner asks
// Draws the logo (units 0..130) with distance functions and edge anti-aliasing. `square`/`maskable`: full tile, RGB;
// otherwise RGBA with the rounded tile as alpha.
function pngIcon(size, { square = false, maskable = false } = {}) {
  const full = square || maskable;
  const ch = full ? 3 : 4;
  const px = 130 / size;
  const raw = Buffer.alloc((size * ch + 1) * size);
  for (let y = 0; y < size; y++) {
    const row = y * (size * ch + 1);
    for (let x = 0; x < size; x++) {
      const X = (x + 0.5) * px, Y = (y + 0.5) * px;
      const qx = Math.abs(X - 65) - 33, qy = Math.abs(Y - 65) - 33;
      const tile = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - 32;
      const vx = X - RING_C[0], vy = Y - RING_C[1];
      let ring;
      if (Math.abs(Math.atan2(vx, -vy)) < Math.PI / 6) ring = Math.min(Math.hypot(X - 48, Y - 36), Math.hypot(X - 82, Y - 36)) - 4.5;
      else ring = Math.abs(Math.hypot(vx, vy) - 34) - 4.5;
      const one = Math.min(dSeg(X, Y, 53, 57, 65, 47), dSeg(X, Y, 65, 47, 65, 83)) - 5;
      const cr = cov(ring, px), co = cov(one, px);
      const o = row + 1 + x * ch;
      for (let i = 0; i < 3; i++) {
        const v = NAVY[i] + (TEAL[i] - NAVY[i]) * cr;
        raw[o + i] = Math.round(v + (WHITE[i] - v) * co);
      }
      if (!full) raw[o + 3] = Math.round(255 * cov(tile, px));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = full ? 2 : 6; // 8-bit RGB or RGBA
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

module.exports = { pngIcon, LOGO_SVG, logoSvg };
