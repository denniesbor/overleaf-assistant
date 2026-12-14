import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeFrame, FrameDecoder, MAX_OUTGOING_BYTES } from '../bridge/framing.js';

test('a frame survives a round trip', () => {
  const message = { type: 'delta', id: 'a', text: 'héllo \u{1F600} \\textbf{x}' };
  const decoder = new FrameDecoder();
  assert.deepEqual(decoder.push(encodeFrame(message)), [message]);
});

test('frames split across chunks are reassembled', () => {
  const first = { n: 1, text: 'x'.repeat(5000) };
  const second = { n: 2 };
  const bytes = Buffer.concat([encodeFrame(first), encodeFrame(second)]);
  const decoder = new FrameDecoder();
  const seen = [];
  // Feed one byte at a time through the header, then uneven pieces.
  for (let i = 0; i < 6; i++) seen.push(...decoder.push(bytes.subarray(i, i + 1)));
  seen.push(...decoder.push(bytes.subarray(6, 2000)));
  seen.push(...decoder.push(bytes.subarray(2000)));
  assert.deepEqual(seen, [first, second]);
});

test('several frames in one chunk are all returned', () => {
  const decoder = new FrameDecoder();
  const bytes = Buffer.concat([encodeFrame({ a: 1 }), encodeFrame({ b: 2 }), encodeFrame({ c: 3 })]);
  assert.deepEqual(decoder.push(bytes), [{ a: 1 }, { b: 2 }, { c: 3 }]);
});

test('an oversized incoming frame is refused', () => {
  const decoder = new FrameDecoder(16);
  assert.throws(() => decoder.push(encodeFrame({ text: 'x'.repeat(100) })), RangeError);
});

test('an outgoing message over 1 MB is refused', () => {
  assert.throws(() => encodeFrame({ text: 'x'.repeat(MAX_OUTGOING_BYTES) }), RangeError);
});

test('a frame that is not JSON is an error', () => {
  const frame = encodeFrame({ text: 'xxxxxxxx' });
  frame.fill(0x7b, 4);
  assert.throws(() => new FrameDecoder().push(frame), SyntaxError);
});
