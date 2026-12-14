// Chrome native messaging framing: every message is a 32-bit length in the
// machine's byte order followed by that many bytes of UTF-8 JSON.

import os from 'node:os';

// Limits Chrome enforces: 1 MB from the host, 64 MiB to the host.
export const MAX_OUTGOING_BYTES = 1024 * 1024;
export const MAX_INCOMING_BYTES = 64 * 1024 * 1024;

const LITTLE_ENDIAN = os.endianness() === 'LE';

function readLength(buffer) {
  return LITTLE_ENDIAN ? buffer.readUInt32LE(0) : buffer.readUInt32BE(0);
}

export function encodeFrame(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  if (body.length > MAX_OUTGOING_BYTES) {
    throw new RangeError(`Message of ${body.length} bytes is over the 1 MB native messaging limit.`);
  }
  const header = Buffer.alloc(4);
  if (LITTLE_ENDIAN) header.writeUInt32LE(body.length, 0);
  else header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

export class FrameDecoder {
  constructor(maxBytes = MAX_INCOMING_BYTES) {
    this.maxBytes = maxBytes;
    this.chunks = [];
    this.buffered = 0;
  }

  // Adds bytes and returns every message they complete. Throws on a frame
  // that is too large or is not valid JSON: the stream cannot be trusted
  // after either, so the caller should stop reading.
  push(chunk) {
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    const messages = [];
    for (;;) {
      if (this.buffered < 4) break;
      const header = this.peek(4);
      const length = readLength(header);
      if (length > this.maxBytes) {
        throw new RangeError(`Incoming frame of ${length} bytes is over the limit.`);
      }
      if (this.buffered < 4 + length) break;
      const frame = this.take(4 + length);
      messages.push(JSON.parse(frame.subarray(4).toString('utf8')));
    }
    return messages;
  }

  peek(size) {
    if (this.chunks[0].length >= size) return this.chunks[0];
    this.chunks = [Buffer.concat(this.chunks)];
    return this.chunks[0];
  }

  take(size) {
    const all = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
    const frame = all.subarray(0, size);
    const rest = all.subarray(size);
    this.chunks = rest.length ? [rest] : [];
    this.buffered = rest.length;
    return frame;
  }
}
