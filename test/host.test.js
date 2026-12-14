// Runs the real host process and talks to it the way Chrome does. The two
// command line tools are replaced by test/fixtures/fake-cli.cjs, so no model
// is called.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encodeFrame, FrameDecoder } from '../bridge/framing.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const hostPath = path.join(here, '..', 'bridge', 'host.js');
const fakeCli = path.join(here, 'fixtures', 'fake-cli.cjs');
const ORIGIN = 'chrome-extension://bjffjfjfgjiahjhamdmbafllmaciglcf/';
const SYSTEM = 'You are a test assistant.';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check, ms = 5000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const value = check();
    if (value) return value;
    await sleep(25);
  }
  return check();
}

// Starts a host with its own settings and stand-in tools.
function startHost(t, { withCodex = true, origin = ORIGIN } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-host-'));
  const bin = path.join(dir, 'bin');
  const logDir = path.join(dir, 'log');
  fs.mkdirSync(bin);
  fs.mkdirSync(logDir);
  for (const name of ['claude', 'codex']) {
    fs.copyFileSync(fakeCli, path.join(bin, name));
    fs.chmodSync(path.join(bin, name), 0o755);
  }
  const configFile = path.join(dir, 'config.json');
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      claude: path.join(bin, 'claude'),
      codex: withCodex ? path.join(bin, 'codex') : '',
      pathDirs: [],
      allowedOrigins: [ORIGIN],
    }),
  );

  const child = spawn(process.execPath, [hostPath, origin], {
    env: { ...process.env, OVERLEAF_ASSISTANT_CONFIG: configFile, FAKE_CLI_LOG: logDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const decoder = new FrameDecoder();
  const inbox = [];
  const waiters = [];
  child.stdout.on('data', (chunk) => {
    inbox.push(...decoder.push(chunk));
    for (const waiter of [...waiters]) waiter();
  });
  child.stderr.resume();
  child.stdin.on('error', () => {});
  const exited = new Promise((resolve) => child.on('close', (code) => resolve(code)));

  const host = {
    dir,
    logDir,
    exited,
    send: (message) => child.stdin.write(encodeFrame(message)),
    write: (bytes) => child.stdin.write(bytes),
    end: () => child.stdin.end(),
    // Forgets everything received so far.
    drain: () => inbox.splice(0),
    // Resolves with the first message that matches, or null after the wait.
    next(match, ms = 5000) {
      return new Promise((resolve) => {
        const check = () => {
          const index = inbox.findIndex(match);
          if (index === -1) return;
          clearTimeout(timer);
          waiters.splice(waiters.indexOf(check), 1);
          resolve(inbox.splice(index, 1)[0]);
        };
        const timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(check), 1);
          resolve(null);
        }, ms);
        waiters.push(check);
        check();
      });
    },
    // Runs a chat to its end and returns the text and the final message.
    async chat(request) {
      host.send({ type: 'chat', system: SYSTEM, ...request });
      let text = '';
      for (;;) {
        const message = await host.next((entry) => entry.id === request.id);
        if (!message) return { text, last: null };
        if (message.type === 'delta') text += message.text;
        if (message.type === 'done' || message.type === 'error') return { text, last: message };
      }
    },
    calls(name) {
      const file = path.join(logDir, `${name}.calls`);
      if (!fs.existsSync(file)) return [];
      return fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    },
    pid(name) {
      const file = path.join(logDir, `${name}.pid`);
      return fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0;
    },
    // How the stand-in Codex answers the commands that take no input.
    behave(settings) {
      fs.writeFileSync(path.join(logDir, 'codex.behaviour'), JSON.stringify(settings));
    },
    // Files the host left next to its settings.
    leftovers() {
      return fs.readdirSync(dir).filter((entry) => !['bin', 'log', 'config.json'].includes(entry));
    },
  };
  t.after(async () => {
    // Close the connection the way Chrome does, so the host stops whatever it
    // started. Force is only a fallback.
    child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    await exited;
    clearTimeout(timer);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return host;
}

test('hello reports which tools are available', async (t) => {
  const host = startHost(t, { withCodex: false });
  host.send({ type: 'hello' });
  const hello = await host.next((message) => message.type === 'hello');
  assert.equal(hello.version, '0.1.0');
  assert.deepEqual(hello.providers, { claude: { available: true }, codex: { available: false } });

  const { last } = await host.chat({ id: 'c1', provider: 'codex', prompt: 'hi' });
  assert.equal(last.type, 'error');
  assert.equal(last.code, 'cli_missing');
});

test('the model list comes from Codex and leaves out hidden models', async (t) => {
  const host = startHost(t);
  host.send({ type: 'models', id: 'm1' });
  const models = await host.next((message) => message.type === 'models');
  assert.deepEqual(models.codex.models, [{ slug: 'gpt-fake', name: 'GPT Fake', efforts: ['low', 'high'], defaultEffort: 'low' }]);
  assert.deepEqual(models.claude.models.map((model) => model.slug), ['sonnet', 'opus', 'haiku', 'fable']);
});

test('a Claude chat streams text and runs locked down in an empty folder', async (t) => {
  const host = startHost(t);
  const { text, last } = await host.chat({ id: 'c1', provider: 'claude', model: 'sonnet', effort: 'low', prompt: 'Please help.' });
  assert.equal(text, 'Hello from Claude');
  assert.equal(last.type, 'done');

  const [call] = host.calls('claude');
  assert.equal(call.input, 'Please help.');
  assert.equal(call.args[call.args.indexOf('--tools') + 1], '');
  assert.equal(call.args[call.args.indexOf('--system-prompt') + 1], SYSTEM);
  assert.equal(call.args[call.args.indexOf('--model') + 1], 'sonnet');
  assert.equal(call.args[call.args.indexOf('--effort') + 1], 'low');
  for (const flag of ['--safe-mode', '--strict-mcp-config', '--no-session-persistence']) assert.ok(call.args.includes(flag), flag);
  assert.match(path.basename(call.cwd), /^overleaf-assistant-/);
  assert.deepEqual(call.files, []);
});

test('a Codex chat is confined with its tools off, features are read once, and the confinement is checked every time', async (t) => {
  const host = startHost(t);
  const first = await host.chat({ id: 'c1', provider: 'codex', model: 'gpt-fake', effort: 'high', prompt: 'Please help.' });
  assert.equal(first.text, 'Hello from Codex');
  assert.equal(first.last.type, 'done');
  const second = await host.chat({ id: 'c2', provider: 'codex', prompt: 'Again.' });
  assert.equal(second.text, 'Hello from Codex');

  const calls = host.calls('codex');
  assert.equal(calls.filter((call) => call.args[0] === 'features').length, 1);
  const exec = calls.find((call) => call.args[0] === 'exec');
  assert.equal(exec.input, `${SYSTEM}\n\nPlease help.`);
  assert.ok(exec.args.includes('--strict-config'));
  assert.ok(exec.args.includes('default_permissions="overleaf_assistant_locked"'));
  assert.ok(exec.args.some((arg) => arg.startsWith('permissions.overleaf_assistant_locked.filesystem={":minimal"="read"')));
  assert.ok(!exec.args.includes('--sandbox'));
  const disabled = exec.args.filter((_, index) => exec.args[index - 1] === '--disable');
  // Everything the stand-in reports and we want off; nothing it does not know.
  assert.deepEqual(disabled, ['shell_tool', 'unified_exec', 'code_mode_host', 'apps', 'multi_agent']);
  assert.ok(exec.args.includes('web_search="disabled"'));
  assert.ok(exec.args.includes('model_reasoning_effort="high"'));
  assert.ok(exec.args.includes('--ignore-user-config'));
  assert.equal(exec.args.at(-1), '-');

  // Each request was preceded by a run of a harmless command in Codex's
  // sandbox, under the same profile and with managed settings applied.
  // Twice: as Codex is set up for the user, and with an empty Codex home,
  // which leaves the user's config.toml out as the request itself does.
  const order = calls.map((call) => (call.args[0] === 'sandbox' ? `sandbox:${call.codexHome}` : call.args[0]));
  assert.deepEqual(order, ['features', 'sandbox:', 'sandbox:codex-home', 'exec', 'sandbox:', 'sandbox:codex-home', 'exec']);
  const probe = calls.find((call) => call.args[0] === 'sandbox').args;
  assert.equal(probe[probe.indexOf('--permission-profile') + 1], 'overleaf_assistant_locked');
  assert.ok(probe.includes('--include-managed-config'));
  assert.ok(probe.includes(exec.args.find((arg) => arg.startsWith('permissions.overleaf_assistant_locked.filesystem='))), 'the same file rules as the chat');
  assert.deepEqual(probe.slice(probe.indexOf('--') + 1, probe.indexOf('--') + 3), ['/bin/sh', '-c']);
  assert.deepEqual(host.leftovers(), []);
});

// What Codex could do under each stand-in profile, as the host should put it.
const WEAKER = {
  reads: /could read temporary files, read files kept with the assistant's settings, look into your home folder\./,
  workspace: /could read temporary files, read files kept with the assistant's settings, look into your home folder, create temporary files\./,
  home: /could look into your home folder\./,
  settings: /could read files kept with the assistant's settings, create files next to the assistant's settings\./,
  network: /could connect to the network\./,
  open: /could read temporary files, .*, create temporary files, create files next to the assistant's settings, connect to the network\./,
  // Codex's read-only profile with PATH taken away inside the sandbox, where
  // a probe that relied on finding programs would see nothing.
  nopath: /could read temporary files, read files kept with the assistant's settings, look into your home folder\./,
  // Open only with the user's own Codex settings left out, and only with them.
  masked: /could read temporary files, read files kept with the assistant's settings, look into your home folder\./,
  userweak: /could read temporary files, read files kept with the assistant's settings, look into your home folder\./,
};

test('Codex is not used when a weaker profile has taken the place of the assistant\'s', async (t) => {
  // What a managed list of allowed profiles does when it leaves the
  // assistant's profile out: Codex carries on under the managed default.
  const host = startHost(t);
  let id = 0;
  for (const [profile, pattern] of Object.entries(WEAKER)) {
    host.behave({ sandbox: profile });
    const { text, last } = await host.chat({ id: `w${++id}`, provider: 'codex', prompt: 'Please help.' });
    assert.equal(text, '', profile);
    assert.equal(last.type, 'error', profile);
    assert.equal(last.code, 'codex_not_confined', profile);
    assert.match(last.message, pattern, profile);
    assert.match(last.hint, /managed by an organisation/, profile);
  }
  assert.equal(host.calls('codex').filter((call) => call.args[0] === 'exec').length, 0, 'Codex was never given a request');
  assert.deepEqual(host.leftovers(), []);

  // Nothing is remembered: with the profile back in force, Codex is used,
  // and when it is replaced again later, that is noticed too.
  host.behave({ sandbox: 'locked' });
  assert.equal((await host.chat({ id: 'fine', provider: 'codex', prompt: 'Please help.' })).text, 'Hello from Codex');
  host.behave({ sandbox: 'reads' });
  assert.equal((await host.chat({ id: 'again', provider: 'codex', prompt: 'Please help.' })).last.code, 'codex_not_confined');
  // Claude does not depend on any of this.
  assert.equal((await host.chat({ id: 'claude', provider: 'claude', prompt: 'Please help.' })).text, 'Hello from Claude');
});

test('Codex is not used when the check cannot be made', async (t) => {
  const host = startHost(t);
  host.behave({ sandbox: 'refuse' });
  const refused = await host.chat({ id: 'r1', provider: 'codex', prompt: 'Please help.' });
  assert.equal(refused.last.code, 'codex_not_confined');
  assert.match(refused.last.message, /Could not confirm .*allowed_permission_profiles/);
  assert.match(refused.last.hint, /managed by an organisation/);

  host.behave({ sandbox: 'silent' });
  const silent = await host.chat({ id: 'r2', provider: 'codex', prompt: 'Please help.' });
  assert.equal(silent.last.code, 'codex_not_confined');
  assert.match(silent.last.message, /Could not confirm .*Codex did not run the check/);
  assert.match(silent.last.hint, /Update Codex/);

  // Attempts that fail in the sandbox without being refused prove nothing.
  host.behave({ sandbox: 'notools' });
  const blindfolded = await host.chat({ id: 'r3', provider: 'codex', prompt: 'Please help.' });
  assert.equal(blindfolded.last.code, 'codex_not_confined');
  assert.match(blindfolded.last.message, /Could not confirm .*could not be told whether Codex could connect to the network/);
  assert.match(blindfolded.last.hint, /Without that check ChatGPT is not used/);
  host.behave({ sandbox: 'odd' });
  assert.match((await host.chat({ id: 'r4', provider: 'codex', prompt: 'Please help.' })).last.message, /could not be told whether Codex could read temporary files/);
  host.behave({ sandbox: 'exit3' });
  assert.match((await host.chat({ id: 'r5', provider: 'codex', prompt: 'Please help.' })).last.message, /Codex's sandbox ended with code 3/);
  assert.equal(host.calls('codex').filter((call) => call.args[0] === 'exec').length, 0);
  assert.deepEqual(host.leftovers(), []);
});

test('a notice from Codex that a restriction was replaced stops the request', async (t) => {
  for (const mode of ['replaced', 'replacedwarning']) {
    const host = startHost(t);
    const { last } = await host.chat({ id: 'c1', provider: 'codex', prompt: `MODE:${mode}` });
    assert.equal(last.type, 'error', mode);
    assert.equal(last.code, 'codex_not_confined', mode);
    assert.match(last.message, /managed setting replaced/, mode);
    assert.match(last.hint, /managed by an organisation/, mode);
    const pid = await waitFor(() => host.pid('codex'));
    assert.ok(await waitFor(() => !alive(pid)), `${mode}: the process is gone`);
  }
  // A notice that merely reads alike is no reason to stop.
  const host = startHost(t);
  const { text, last } = await host.chat({ id: 'c2', provider: 'codex', prompt: 'MODE:transport' });
  assert.equal(text, 'Hello from Codex');
  assert.equal(last.type, 'done');
});

test('Claude starting with tools is stopped and its process killed', async (t) => {
  const host = startHost(t);
  const { last } = await host.chat({ id: 'c1', provider: 'claude', prompt: 'MODE:tools' });
  assert.equal(last.type, 'error');
  assert.equal(last.code, 'tool_use_blocked');
  const pid = await waitFor(() => host.pid('claude'));
  assert.ok(await waitFor(() => !alive(pid)), 'the tool process is gone');
});

test('Codex running a command is stopped and its process killed', async (t) => {
  const host = startHost(t);
  const { last } = await host.chat({ id: 'c1', provider: 'codex', prompt: 'MODE:tool' });
  assert.equal(last.type, 'error');
  assert.equal(last.code, 'tool_use_blocked');
  assert.match(last.message, /command_execution/);
  const pid = await waitFor(() => host.pid('codex'));
  assert.ok(await waitFor(() => !alive(pid)), 'the tool process is gone');
});

test('a sign-in problem comes with a hint', async (t) => {
  const host = startHost(t);
  const { last } = await host.chat({ id: 'c1', provider: 'claude', prompt: 'MODE:error' });
  assert.equal(last.type, 'error');
  assert.match(last.message, /Not logged in/);
  assert.match(last.hint, /run `claude` and sign in/);
});

test('a tool that dies reports its last words', async (t) => {
  const host = startHost(t);
  const { last } = await host.chat({ id: 'c1', provider: 'claude', prompt: 'MODE:crash' });
  assert.equal(last.type, 'error');
  assert.equal(last.message, 'boom: something broke');
});

test('cancel stops the tool and nothing more arrives', async (t) => {
  const host = startHost(t);
  host.send({ type: 'chat', id: 'c1', provider: 'claude', system: SYSTEM, prompt: 'MODE:hang' });
  const delta = await host.next((message) => message.id === 'c1' && message.type === 'delta');
  assert.equal(delta.text, 'partial');
  const pid = await waitFor(() => host.pid('claude'));
  assert.ok(alive(pid));

  // Only what arrives after the cancel counts.
  host.drain();
  host.send({ type: 'cancel', id: 'c1' });
  assert.ok(await waitFor(() => !alive(pid)), 'the tool process is gone');
  assert.equal(await host.next((message) => message.id === 'c1', 300), null);

  // The id can be used again and the host still works.
  const { text } = await host.chat({ id: 'c1', provider: 'claude', prompt: 'fine now' });
  assert.equal(text, 'Hello from Claude');
});

test('malformed requests are refused before anything is started', async (t) => {
  const host = startHost(t);
  const refused = async (request) => {
    const { last } = await host.chat(request);
    assert.equal(last.type, 'error', JSON.stringify(request));
    assert.equal(last.code, 'bad_request', JSON.stringify(request));
  };
  await refused({ id: 'b1', provider: 'gemini', prompt: 'hi' });
  await refused({ id: 'b2', provider: 'claude', system: '--dangerously-skip-permissions', prompt: 'hi' });
  await refused({ id: 'b3', provider: 'claude', model: '--add-dir=/', prompt: 'hi' });
  await refused({ id: 'b4', provider: 'claude', effort: 'low --x', prompt: 'hi' });
  await refused({ id: 'b5', provider: 'claude', prompt: '   ' });
  await refused({ id: 'b6', provider: 'claude', system: '', prompt: 'hi' });
  await refused({ id: 'b7', provider: 'claude', prompt: { not: 'text' } });
  assert.deepEqual(host.calls('claude'), []);

  host.send({ type: 'nonsense', id: 'b8' });
  const unknown = await host.next((message) => message.id === 'b8');
  assert.equal(unknown.code, 'bad_request');
});

test('a second request with a running id is refused', async (t) => {
  const host = startHost(t);
  host.send({ type: 'chat', id: 'dup', provider: 'claude', system: SYSTEM, prompt: 'MODE:hang' });
  await host.next((message) => message.id === 'dup' && message.type === 'delta');
  host.send({ type: 'chat', id: 'dup', provider: 'claude', system: SYSTEM, prompt: 'again' });
  const refusal = await host.next((message) => message.id === 'dup' && message.type === 'error');
  assert.equal(refusal.code, 'bad_request');
});

test('closing the connection stops running tools, cleans up and exits', async (t) => {
  const host = startHost(t);
  host.send({ type: 'chat', id: 'c1', provider: 'claude', system: SYSTEM, prompt: 'MODE:hang' });
  await host.next((message) => message.id === 'c1' && message.type === 'delta');
  const pid = await waitFor(() => host.pid('claude'));
  const [call] = host.calls('claude');
  assert.ok(fs.existsSync(call.cwd));

  host.end();
  assert.equal(await host.exited, 0);
  assert.ok(await waitFor(() => !alive(pid)), 'the tool process is gone');
  assert.ok(!fs.existsSync(call.cwd), 'the temporary folder is removed');
});

test('a tool that has answered but stays around is stopped when the panel goes away', async (t) => {
  const host = startHost(t);
  const { text, last } = await host.chat({ id: 'c1', provider: 'claude', prompt: 'MODE:linger' });
  assert.equal(text, 'All done');
  assert.equal(last.type, 'done');
  const pid = await waitFor(() => host.pid('claude'));
  assert.ok(alive(pid), 'the tool is still running after its answer');

  // Well before the host would have got round to stopping it by itself.
  host.end();
  assert.equal(await host.exited, 0);
  assert.ok(await waitFor(() => !alive(pid), 1000), 'the tool process is gone');
});

test('a tool that ignores a request to stop is killed when the panel goes away', async (t) => {
  const host = startHost(t);
  host.send({ type: 'chat', id: 'c1', provider: 'claude', system: SYSTEM, prompt: 'MODE:stubborn' });
  await host.next((message) => message.id === 'c1' && message.type === 'delta');
  const pid = await waitFor(() => host.pid('claude'));

  host.send({ type: 'cancel', id: 'c1' });
  await sleep(300);
  assert.ok(alive(pid), 'the tool ignored the request to stop');

  host.end();
  assert.equal(await host.exited, 0);
  assert.ok(await waitFor(() => !alive(pid), 1000), 'the tool process is gone');
});

test('a tool that ignores a request to stop is killed after a short wait while the panel stays', async (t) => {
  const host = startHost(t);
  host.send({ type: 'chat', id: 'c1', provider: 'claude', system: SYSTEM, prompt: 'MODE:stubborn' });
  await host.next((message) => message.id === 'c1' && message.type === 'delta');
  const pid = await waitFor(() => host.pid('claude'));
  host.send({ type: 'cancel', id: 'c1' });
  assert.ok(await waitFor(() => !alive(pid), 4000), 'the tool process is gone');
});

test('the commands that ask Codex about itself are stopped when the panel goes away', async (t) => {
  const cases = [
    ['features', { type: 'chat', id: 'c1', provider: 'codex', system: SYSTEM, prompt: 'Please help.' }],
    ['sandbox', { type: 'chat', id: 'c1', provider: 'codex', system: SYSTEM, prompt: 'Please help.' }],
    ['models', { type: 'models', id: 'm1' }],
  ];
  for (const [command, request] of cases) {
    const host = startHost(t);
    host.behave({ [command]: 'hang' });
    host.send(request);
    const pid = await waitFor(() => host.pid('codex'));
    assert.ok(pid && alive(pid), `${command}: running`);
    host.end();
    assert.equal(await host.exited, 0, command);
    assert.ok(await waitFor(() => !alive(pid), 1000), `${command}: the process is gone`);
    assert.deepEqual(host.leftovers(), [], command);
  }
});

test('a request cancelled while Codex is being looked into says nothing more', async (t) => {
  const host = startHost(t);
  host.behave({ sandbox: 'hang' });
  host.send({ type: 'chat', id: 'c1', provider: 'codex', system: SYSTEM, prompt: 'Please help.' });
  const pid = await waitFor(() => host.pid('codex'));
  assert.ok(alive(pid));
  host.send({ type: 'cancel', id: 'c1' });
  // The same id straight away, for the other assistant.
  const { text } = await host.chat({ id: 'c1', provider: 'claude', prompt: 'fine now' });
  assert.equal(text, 'Hello from Claude');
  host.drain();
  host.end();
  assert.equal(await host.exited, 0);
  assert.ok(await waitFor(() => !alive(pid), 1000), 'the process is gone');
  assert.equal(host.calls('codex').filter((call) => call.args[0] === 'exec').length, 0);
});

test('an extension that is not on the list is turned away', async (t) => {
  const host = startHost(t, { origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/' });
  assert.equal(await host.exited, 1);
});

test('a broken frame from the browser ends the host', async (t) => {
  const host = startHost(t);
  // A correct length followed by bytes that are not JSON.
  const frame = encodeFrame({ text: 'xxxxxxxx' });
  frame.fill(0x7b, 4);
  host.write(frame);
  assert.equal(await host.exited, 1);
});
