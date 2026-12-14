import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeClient, classifyDisconnect } from '../extension/lib/bridge-client.js';

// A stand-in for the port chrome.runtime.connectNative returns.
function fakePort() {
  const port = {
    sent: [],
    disconnected: false,
    messageListeners: [],
    disconnectListeners: [],
    onMessage: { addListener: (listener) => port.messageListeners.push(listener) },
    onDisconnect: { addListener: (listener) => port.disconnectListeners.push(listener) },
    postMessage(message) {
      if (port.disconnected) throw new Error('Attempting to use a disconnected port object');
      port.sent.push(message);
    },
    disconnect() {
      port.disconnected = true;
    },
    receive(message) {
      for (const listener of port.messageListeners) listener(message);
    },
    drop() {
      port.disconnected = true;
      for (const listener of port.disconnectListeners) listener();
    },
  };
  return port;
}

function setup() {
  const port = fakePort();
  let lastError = '';
  const client = new BridgeClient({ connectNative: () => port, lastError: () => lastError });
  return { port, client, setLastError: (text) => (lastError = text) };
}

const HELLO = { type: 'hello', version: '0.1.0', providers: { claude: { available: true }, codex: { available: false } } };

async function connected() {
  const context = setup();
  const pending = context.client.connect();
  context.port.receive(HELLO);
  await pending;
  return context;
}

test('disconnect messages from Chrome are classified', () => {
  assert.equal(classifyDisconnect('Specified native messaging host not found.'), 'missing');
  assert.equal(classifyDisconnect('Access to the specified native messaging host is forbidden.'), 'forbidden');
  assert.equal(classifyDisconnect('Native host has exited.'), 'crashed');
  assert.equal(classifyDisconnect('Error when communicating with the native messaging host.'), 'crashed');
  assert.equal(classifyDisconnect(''), 'closed');
});

test('connect sends hello and resolves with the answer', async () => {
  const { port, client } = setup();
  const pending = client.connect();
  assert.deepEqual(port.sent, [{ type: 'hello' }]);
  port.receive(HELLO);
  assert.deepEqual(await pending, HELLO);
  // A second call reuses the connection.
  assert.deepEqual(await client.connect(), HELLO);
  assert.equal(port.sent.length, 1);
});

test('a host that is not installed rejects with the reason', async () => {
  const { port, client, setLastError } = setup();
  const pending = client.connect();
  setLastError('Specified native messaging host not found.');
  port.drop();
  await assert.rejects(pending, (error) => error.reason === 'missing');
  assert.equal(client.port, null);
});

test('chat events reach their handlers in order', async () => {
  const { port, client } = await connected();
  const seen = [];
  const { id } = client.chat(
    { provider: 'claude', model: 'sonnet', effort: '', system: 'You are helpful.', prompt: 'Hi' },
    {
      onStatus: (text) => seen.push(['status', text]),
      onDelta: (text) => seen.push(['delta', text]),
      onDone: (usage) => seen.push(['done', usage]),
      onError: (error) => seen.push(['error', error]),
    },
  );
  assert.deepEqual(port.sent.at(-1), { type: 'chat', id, provider: 'claude', system: 'You are helpful.', prompt: 'Hi', model: 'sonnet' });
  port.receive({ type: 'status', id, text: 'Thinking' });
  port.receive({ type: 'delta', id, text: 'Hel' });
  port.receive({ type: 'delta', id: 'someone-else', text: 'XXX' });
  port.receive({ type: 'delta', id, text: 'lo' });
  port.receive({ type: 'done', id, usage: { costUsd: 0.01 } });
  port.receive({ type: 'delta', id, text: 'late' });
  assert.deepEqual(seen, [
    ['status', 'Thinking'],
    ['delta', 'Hel'],
    ['delta', 'lo'],
    ['done', { costUsd: 0.01 }],
  ]);
});

test('an error ends the request and carries the hint', async () => {
  const { port, client } = await connected();
  const errors = [];
  const { id } = client.chat({ provider: 'codex', system: 's', prompt: 'p' }, { onError: (error) => errors.push(error) });
  port.receive({ type: 'error', id, code: 'provider_error', message: 'Not logged in', hint: 'Run codex login.' });
  assert.deepEqual(errors, [{ code: 'provider_error', message: 'Not logged in', hint: 'Run codex login.' }]);
  assert.equal(client.requests.size, 0);
});

test('cancel tells the host and silences the request', async () => {
  const { port, client } = await connected();
  const seen = [];
  const handle = client.chat({ provider: 'claude', system: 's', prompt: 'p' }, { onDelta: (text) => seen.push(text) });
  handle.cancel();
  assert.deepEqual(port.sent.at(-1), { type: 'cancel', id: handle.id });
  port.receive({ type: 'delta', id: handle.id, text: 'late' });
  assert.deepEqual(seen, []);
  // Cancelling twice sends nothing more.
  const count = port.sent.length;
  handle.cancel();
  assert.equal(port.sent.length, count);
});

test('losing the host fails what is running and reports the reason', async () => {
  const { port, client, setLastError } = await connected();
  const errors = [];
  let reported = '';
  client.onDisconnect = (reason) => (reported = reason);
  client.chat({ provider: 'claude', system: 's', prompt: 'p' }, { onError: (error) => errors.push(error.code) });
  setLastError('Native host has exited.');
  port.drop();
  assert.deepEqual(errors, ['disconnected']);
  assert.equal(reported, 'crashed');
  assert.equal(client.port, null);

  // Chatting without a connection fails cleanly rather than throwing.
  const later = await new Promise((resolve) => client.chat({ provider: 'claude', system: 's', prompt: 'p' }, { onError: resolve }));
  assert.equal(later.code, 'disconnected');
});

test('the model list is requested and returned', async () => {
  const { port, client } = await connected();
  const pending = client.models();
  const request = port.sent.at(-1);
  assert.equal(request.type, 'models');
  port.receive({ type: 'models', id: request.id, claude: { models: [], efforts: [] }, codex: { models: [] } });
  assert.deepEqual((await pending).codex, { models: [] });
});
