#!/usr/bin/env node
// Draws the extension icons: a four-point spark on a rounded square.
// No image libraries are needed; the PNG is written by hand.
//
//   node scripts/make-icons.js

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const outDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'extension', 'icons');
const BACKGROUND = [22, 105, 90];
const SPARK = [255, 255, 255];
const SAMPLES = 4; // supersampling per axis, for smooth edges

// Position is in the unit square with the origin at the centre.
function insideSquare(x, y) {
  const half = 0.46;
  const radius = 0.2;
  const dx = Math.max(Math.abs(x) - (half - radius), 0);
  const dy = Math.max(Math.abs(y) - (half - radius), 0);
  return dx * dx + dy * dy <= radius * radius;
}

function insideSpark(x, y, cx, cy, size) {
  const px = Math.abs(x - cx) / size;
  const py = Math.abs(y - cy) / size;
  return Math.pow(px, 0.62) + Math.pow(py, 0.62) <= 1;
}

function render(size) {
  const pixels = Buffer.alloc(size * size * 4);
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      let square = 0;
      let spark = 0;
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const x = (col + (sx + 0.5) / SAMPLES) / size - 0.5;
          const y = (row + (sy + 0.5) / SAMPLES) / size - 0.5;
          if (!insideSquare(x, y)) continue;
          square++;
          if (insideSpark(x, y, -0.04, 0.03, 0.3) || insideSpark(x, y, 0.23, -0.22, 0.12)) spark++;
        }
      }
      const total = SAMPLES * SAMPLES;
      const mix = square ? spark / square : 0;
      const offset = (row * size + col) * 4;
      for (let channel = 0; channel < 3; channel++) {
        pixels[offset + channel] = Math.round(BACKGROUND[channel] * (1 - mix) + SPARK[channel] * mix);
      }
      pixels[offset + 3] = Math.round((square / total) * 255);
    }
  }
  return pixels;
}

// zlib.crc32 only exists in newer Node versions.
function crc32(buffer) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buffer) >>> 0;
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function png(size, pixels) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let row = 0; row < size; row++) {
    pixels.copy(rows, row * (size * 4 + 1) + 1, row * size * 4, (row + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

fs.mkdirSync(outDir, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const file = path.join(outDir, `icon${size}.png`);
  fs.writeFileSync(file, png(size, render(size)));
  console.log(`wrote ${file}`);
}
