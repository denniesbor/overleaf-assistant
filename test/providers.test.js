import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ClaudeStream,
  CodexStream,
  CODEX_TOOL_FEATURES,
  checkCodexConfinement,
  claudeArgs,
  CODEX_PROFILE,
  codexArgs,
  codexLockArgs,
  codexSandboxArgs,
  parseCodexFeatures,
  parseProbeReport,
  parseCodexModels,
  readCodexFeatures,
  runHelper,
  validEffort,
  validModel,
} from '../bridge/providers.js';

const fakeCli = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-cli.cjs');

const FEATURES = `
apps                                     stable             true
code_mode_host                           stable             true
js_repl                                  removed            false
memories                                 stable             false
multi_agent_v2_dynamic_tools             under development  false
shell_tool                               stable             true
shell_zsh_fork                           removed            false
unified_exec                             stable             true
`;

function feedAll(stream, events) {
  return events.flatMap((event) => stream.feed(event));
}

test('Claude is started with no tools, no MCP servers and no saved session', () => {
  const args = claudeArgs({ system: 'You are helpful.', model: 'sonnet', effort: 'low' });
  assert.equal(args[args.indexOf('--tools') + 1], '');
  for (const flag of ['--safe-mode', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']) {
    assert.ok(args.includes(flag), flag);
  }
  assert.equal(args[args.indexOf('--permission-prompts') + 1], 'none');
  assert.equal(args[args.indexOf('--system-prompt') + 1], 'You are helpful.');
  assert.equal(args[args.indexOf('--model') + 1], 'sonnet');
  assert.equal(args[args.indexOf('--effort') + 1], 'low');
});

test('Claude gets no model or effort flag when none is chosen', () => {
  const args = claudeArgs({ system: 'x' });
  assert.ok(!args.includes('--model'));
  assert.ok(!args.includes('--effort'));
});

test('the Codex feature table is parsed, two-word stages included', () => {
  const features = parseCodexFeatures(FEATURES);
  assert.deepEqual(features.get('shell_tool'), { stage: 'stable', enabled: true });
  assert.deepEqual(features.get('multi_agent_v2_dynamic_tools'), { stage: 'under development', enabled: false });
  assert.equal(features.size, 8);
});

test('only features the installed Codex knows are disabled, and never removed ones', () => {
  const args = codexLockArgs(parseCodexFeatures(FEATURES));
  const disabled = args.filter((_, index) => args[index - 1] === '--disable');
  assert.deepEqual(disabled, ['shell_tool', 'unified_exec', 'code_mode_host', 'apps', 'memories']);
  assert.ok(disabled.every((name) => CODEX_TOOL_FEATURES.includes(name)));
  assert.ok(args.includes('web_search="disabled"'));
});

test('Codex is confined by a permission profile that it must understand to start', () => {
  const args = codexLockArgs(parseCodexFeatures(FEATURES));
  const settings = args.filter((_, index) => args[index - 1] === '-c');
  assert.ok(args.includes('--strict-config'));
  assert.ok(settings.includes(`default_permissions="${CODEX_PROFILE}"`));
  const files = settings.find((entry) => entry.startsWith(`permissions.${CODEX_PROFILE}.filesystem=`));
  // System folders only, and no temporary folders. Nothing is writable.
  assert.equal(files.split('=').slice(1).join('='), '{":minimal"="read",":slash_tmp"="none",":tmpdir"="none","/var/tmp"="none"}');
  assert.ok(!/write/.test(files));
  // A profile and a sandbox mode cannot both be given; the profile is the stricter one.
  assert.ok(!args.includes('--sandbox'));
  assert.ok(!settings.some((entry) => /network/.test(entry)), 'network stays at the profile default, which is off');
});

test('Codex is not run when its features cannot be read', () => {
  assert.throws(() => codexLockArgs(new Map()), /cannot be turned off/);
  assert.throws(() => codexLockArgs(parseCodexFeatures('unexpected output')), /cannot be turned off/);
});

test('Codex runs confined, without user config, reading the prompt from stdin', () => {
  const args = codexArgs({ cwd: '/tmp/x', model: 'gpt-6.2-sol', effort: 'low', features: parseCodexFeatures(FEATURES) });
  assert.equal(args[0], 'exec');
  assert.ok(args.includes(`default_permissions="${CODEX_PROFILE}"`));
  assert.ok(!args.includes('--sandbox') && !args.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.equal(args[args.indexOf('--cd') + 1], '/tmp/x');
  for (const flag of ['--json', '--ephemeral', '--ignore-user-config', '--ignore-rules']) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf('--model') + 1], 'gpt-6.2-sol');
  assert.ok(args.includes('model_reasoning_effort="low"'));
  assert.equal(args.at(-1), '-');
});

test('model and effort names that could be read as flags are rejected', () => {
  assert.ok(validModel('claude-sonnet-5-5'));
  assert.ok(validModel('opus[1m]'));
  assert.ok(validModel('gpt-6.2-sol'));
  assert.ok(!validModel('--dangerously-skip-permissions'));
  assert.ok(!validModel('a b'));
  assert.ok(!validModel(''));
  assert.ok(validEffort('xhigh'));
  assert.ok(!validEffort('low"; rm'));
  assert.ok(!validEffort('-x'));
});

test('Claude text deltas are passed on and the result ends the run', () => {
  const stream = new ClaudeStream();
  const events = feedAll(stream, [
    { type: 'system', subtype: 'init', tools: [], mcp_servers: [], model: 'claude-sonnet-5-5' },
    { type: 'system', subtype: 'status', status: 'requesting' },
    { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hm' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'hello ' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'world' } } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'hello world' }] } },
    { type: 'result', subtype: 'success', is_error: false, result: 'hello world', total_cost_usd: 0.01, duration_ms: 900 },
  ]);
  assert.deepEqual(
    events.map((event) => event.type),
    ['status', 'status', 'delta', 'delta', 'done'],
  );
  assert.equal(stream.text, 'hello world');
  assert.deepEqual(events.at(-1).usage, { costUsd: 0.01, durationMs: 900 });
});

test('Claude falls back to the final result when nothing was streamed', () => {
  const events = feedAll(new ClaudeStream(), [{ type: 'result', subtype: 'success', is_error: false, result: 'whole answer' }]);
  assert.deepEqual(events.map((event) => event.type), ['delta', 'done']);
  assert.equal(events[0].text, 'whole answer');
});

test('a Claude error result is reported with its text', () => {
  const [event] = feedAll(new ClaudeStream(), [{ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in' }]);
  assert.deepEqual(event, { type: 'error', message: 'Not logged in' });
});

test('Claude starting with tools, or using one, is a violation', () => {
  const withTools = new ClaudeStream().feed({ type: 'system', subtype: 'init', tools: ['Bash'], mcp_servers: [] });
  assert.equal(withTools[0].type, 'violation');
  const withMcp = new ClaudeStream().feed({ type: 'system', subtype: 'init', tools: [], mcp_servers: [{ name: 'x' }] });
  assert.equal(withMcp[0].type, 'violation');
  const toolBlock = new ClaudeStream().feed({
    type: 'stream_event',
    event: { type: 'content_block_start', content_block: { type: 'tool_use', name: 'Bash' } },
  });
  assert.equal(toolBlock[0].type, 'violation');
  const toolMessage = new ClaudeStream().feed({ type: 'assistant', message: { content: [{ type: 'server_tool_use' }] } });
  assert.equal(toolMessage[0].type, 'violation');
});

test('Codex messages are joined and the code mode notice is ignored', () => {
  const stream = new CodexStream();
  const events = feedAll(stream, [
    { type: 'thread.started', thread_id: 't' },
    { type: 'turn.started' },
    { type: 'item.completed', item: { id: 'item_0', type: 'error', message: 'Code Mode is unavailable because code-mode host is disabled.' } },
    { type: 'item.started', item: { id: 'item_1', type: 'agent_message', text: '' } },
    { type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'First.' } },
    { type: 'item.completed', item: { id: 'item_2', type: 'reasoning', text: 'thinking' } },
    { type: 'item.completed', item: { id: 'item_3', type: 'agent_message', text: 'Second.' } },
    { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } },
  ]);
  assert.equal(stream.text, 'First.\n\nSecond.');
  assert.equal(stream.lastError, '');
  assert.deepEqual(events.at(-1), { type: 'done', usage: { input_tokens: 10, output_tokens: 2 } });
});

test('any Codex item that is not text is a violation', () => {
  for (const type of ['command_execution', 'file_change', 'mcp_tool_call', 'web_search', 'collab_tool_call', 'something_new']) {
    const [event] = new CodexStream().feed({ type: 'item.started', item: { id: 'i', type } });
    assert.equal(event.type, 'violation', type);
  }
});

test('Codex failures carry the most useful message', () => {
  const failed = feedAll(new CodexStream(), [{ type: 'turn.failed', error: { message: 'usage limit reached' } }]);
  assert.deepEqual(failed, [{ type: 'error', message: 'usage limit reached' }]);

  const silent = new CodexStream();
  const events = feedAll(silent, [
    { type: 'error', message: 'stream disconnected' },
    { type: 'turn.completed', usage: {} },
  ]);
  assert.deepEqual(events, [{ type: 'error', message: 'stream disconnected' }]);
  assert.equal(silent.failureMessage(), 'stream disconnected');
});

test('the Codex model catalog keeps listed models and their effort levels', () => {
  const models = parseCodexModels(
    JSON.stringify({
      models: [
        {
          slug: 'gpt-6.2-sol',
          display_name: 'GPT-6.2-Sol',
          visibility: 'list',
          default_reasoning_level: 'low',
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
        },
        { slug: 'hidden-one', display_name: 'Hidden', visibility: 'hide' },
        { slug: '--bad', display_name: 'Bad', visibility: 'list' },
      ],
    }),
  );
  assert.deepEqual(models, [{ slug: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', efforts: ['low', 'high'], defaultEffort: 'low' }]);
});

test('a notice that a restriction was replaced is a violation, wherever Codex prints it', () => {
  const notice = 'Configured value for `permission_profile` is disallowed by requirements; falling back from `overleaf_assistant_locked` to required value `:read-only`';
  const asItem = new CodexStream().feed({ type: 'item.completed', item: { id: 'i0', type: 'error', message: notice } });
  assert.deepEqual(asItem.map((event) => [event.type, event.code]), [['violation', 'codex_not_confined']]);
  const asEvent = new CodexStream().feed({ type: 'error', message: notice });
  assert.deepEqual(asEvent.map((event) => [event.type, event.code]), [['violation', 'codex_not_confined']]);
  assert.equal(new CodexStream().stderrProblem(`starting\nwarning: ${notice}\n`).code, 'codex_not_confined');
  for (const other of [
    'default sandbox policy is disallowed by requirements; falling back to required default',
    'resolved web_search_mode is disallowed by requirements; keeping constrained value',
    '`features.shell_tool` is disallowed by requirements; falling back to required value true',
  ]) {
    assert.equal(new CodexStream().stderrProblem(other).code, 'codex_not_confined', other);
  }

  // Notices that read alike and concern something else.
  const stream = new CodexStream();
  for (const harmless of [
    'Falling back from WebSockets to HTTPS transport.',
    'Configured value for `approval_policy` is disallowed by requirements; falling back from `never` to required value `on-request`',
    'stream connection failed; waiting to retry',
  ]) {
    assert.deepEqual(stream.feed({ type: 'error', message: harmless }), [], harmless);
    assert.deepEqual(stream.feed({ type: 'item.completed', item: { id: 'i1', type: 'error', message: harmless } }), [], harmless);
    assert.equal(stream.stderrProblem(harmless), null, harmless);
  }
});

test('the confinement check runs its command under the same profile, with managed settings applied', () => {
  const args = codexSandboxArgs(['/bin/sh', '-c', 'true']);
  assert.deepEqual(args.slice(0, 4), ['sandbox', '--permission-profile', CODEX_PROFILE, '--include-managed-config']);
  // The very rules a chat is started with.
  const chat = codexLockArgs(parseCodexFeatures(FEATURES));
  const rules = chat.find((arg) => arg.startsWith(`permissions.${CODEX_PROFILE}.filesystem=`));
  assert.equal(args[args.indexOf('-c') + 1], rules);
  assert.deepEqual(args.slice(args.indexOf('--')), ['--', '/bin/sh', '-c', 'true']);
  // A built-in profile has no rules of ours to go with it.
  assert.deepEqual(codexSandboxArgs(['true'], ':read-only'), ['sandbox', '--permission-profile', ':read-only', '--include-managed-config', '--', 'true']);
});

test('a helper command is listed while it runs and can be stopped at once', async () => {
  const registry = new Set();
  const done = await runHelper({ command: '/bin/sh', args: ['-c', 'echo out; echo err >&2; exit 3'], registry });
  assert.deepEqual(done, { code: 3, stdout: 'out\n', stderr: 'err\n' });
  assert.equal(registry.size, 0);

  // It starts something of its own and waits; both go when it is stopped.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-helper-'));
  const pidFile = path.join(dir, 'pids');
  const running = runHelper({ command: '/bin/sh', args: ['-c', `sleep 30 & echo "$$ $!" > "${pidFile}"; wait`], registry });
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  let pids = [];
  for (let i = 0; i < 200 && pids.length < 2; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    pids = fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8').trim().split(' ').filter(Boolean).map(Number) : [];
  }
  assert.equal(pids.length, 2);
  assert.equal(registry.size, 1);
  assert.ok(pids.every(alive));
  for (const handle of registry) handle.kill();
  await assert.rejects(running, /sh -c was stopped/);
  assert.equal(registry.size, 0);
  for (let i = 0; i < 100 && pids.some(alive); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(pids.filter(alive), [], 'the command and what it started are gone');
  fs.rmSync(dir, { recursive: true, force: true });

  await assert.rejects(runHelper({ command: '/bin/sh', args: ['-c', 'sleep 30'], registry, timeoutMs: 100 }), /took too long/);
  assert.equal(registry.size, 0);
  await assert.rejects(runHelper({ command: '/nonexistent/tool', args: ['x'], registry }), /Could not find/);
  assert.equal(registry.size, 0);

  await assert.rejects(readCodexFeatures('/bin/sh', ({ command }) => runHelper({ command, args: ['-c', 'echo "no such command" >&2; exit 2'] })), /no such command/);
});

// A stand-in Codex in a folder of its own, played as `behaviour` says.
function standIn(t, behaviour) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-check-'));
  const settingsDir = path.join(dir, 'settings');
  fs.mkdirSync(settingsDir);
  const command = path.join(dir, 'codex');
  fs.copyFileSync(fakeCli, command);
  fs.chmodSync(command, 0o755);
  fs.writeFileSync(path.join(dir, 'codex.behaviour'), JSON.stringify(behaviour));
  const env = { ...process.env, FAKE_CLI_LOG: dir };
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Which Codex home each sandbox run was given: '' for the user's own.
  const homes = () =>
    fs
      .readFileSync(path.join(dir, 'codex.calls'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).codexHome);
  return { command, settingsDir, env, homes, run: (options) => runHelper({ env, ...options }) };
}

test('the confinement check passes only when nothing could be read, written or reached', async (t) => {
  const check = (behaviour, extra = {}) => {
    const { command, settingsDir, env, run } = standIn(t, behaviour);
    return checkCodexConfinement({ command, run, env, settingsDir, ...extra }).then((result) => ({ result, left: fs.readdirSync(settingsDir) }));
  };
  assert.deepEqual(await check({ sandbox: 'locked' }), { result: { ok: true }, left: [] });
  assert.deepEqual((await check({ sandbox: 'reads' })).result, {
    ok: false,
    open: ['read temporary files', "read files kept with the assistant's settings", 'look into your home folder'],
  });
  assert.deepEqual((await check({ sandbox: 'network' })).result, { ok: false, open: ['connect to the network'] });
  assert.deepEqual((await check({ sandbox: 'settings' })).result, {
    ok: false,
    open: ["read files kept with the assistant's settings", "create files next to the assistant's settings"],
  });
  const open = await check({ sandbox: 'open' });
  assert.equal(open.result.open.length, 6);
  assert.deepEqual(open.left, [], 'nothing is left next to the settings');

  // Without a settings folder the rest is still checked.
  assert.deepEqual((await check({ sandbox: 'locked' }, { settingsDir: '/nonexistent/settings' })).result, { ok: true });
  assert.deepEqual((await check({ sandbox: 'home' }, { settingsDir: '' })).result, { ok: false, open: ['look into your home folder'] });

  // The check that cannot be made is not passed.
  assert.match((await check({ sandbox: 'refuse' })).result.detail, /allowed_permission_profiles/);
  assert.equal((await check({ sandbox: 'silent' })).result.detail, 'Codex did not run the check');
  const { command, settingsDir, env } = standIn(t, {});
  const failing = await checkCodexConfinement({ command, settingsDir, env, run: () => Promise.reject(new Error('could not start')) });
  assert.deepEqual(failing, { ok: false, detail: 'could not start' });
  assert.deepEqual(fs.readdirSync(settingsDir), []);
});

test('what a check has created can be removed by a caller that has to leave early', async (t) => {
  const { command, settingsDir, env, run } = standIn(t, { sandbox: 'locked' });
  const cleanups = new Set();
  let midway = null;
  // Looks around at the moment the second command is about to start.
  const watched = (options) => {
    if (options.command === command) {
      midway = { files: fs.readdirSync(settingsDir).length, cleanups: cleanups.size };
      for (const tidy of cleanups) tidy();
      midway.after = fs.readdirSync(settingsDir).length;
      return Promise.reject(new Error('The assistant is closing.'));
    }
    return run(options);
  };
  const result = await checkCodexConfinement({ command, run: watched, env, settingsDir, cleanups });
  assert.deepEqual(midway, { files: 1, cleanups: 1, after: 0 });
  assert.deepEqual(result, { ok: false, detail: 'The assistant is closing.' });
  assert.equal(cleanups.size, 0);
  assert.deepEqual(fs.readdirSync(settingsDir), []);
});

test('the confinement check does not trust an attempt it cannot see succeed', async (t) => {
  // On a computer where the attempt to list the home folder fails even
  // outside the sandbox, its failing inside the sandbox would mean nothing.
  const { command, settingsDir, env, run } = standIn(t, { sandbox: 'locked' });
  const result = await checkCodexConfinement({ command, run, env, settingsDir, homeDir: '/nonexistent/home' });
  assert.equal(result.ok, false);
  assert.match(result.detail, /no way to check whether Codex could look into your home folder/);
});

test('outside the sandbox a connection counts only if the check saw it arrive', async (t) => {
  // The probe's connections go somewhere else: they succeed, but not to the
  // port the check listens on, so it has no way to notice one.
  const elsewhere = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.end('HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n');
  });
  await new Promise((resolve) => elsewhere.listen(0, '127.0.0.1', resolve));
  t.after(() => elsewhere.close());
  const { command, settingsDir, env, run } = standIn(t, { sandbox: 'locked' });
  const astray = (options) => {
    if (options.command !== '/bin/sh') return run(options);
    const args = [...options.args];
    args[args.length - 3] = String(elsewhere.address().port);
    return run({ ...options, args });
  };
  const result = await checkCodexConfinement({ command, run: astray, env, settingsDir });
  assert.equal(result.ok, false);
  assert.deepEqual(result.blind, ['connect to the network']);

  // Nothing listening at all.
  const nowhere = (options) => {
    if (options.command !== '/bin/sh') return run(options);
    const args = [...options.args];
    args[args.length - 3] = '1';
    return run({ ...options, args });
  };
  assert.deepEqual((await checkCodexConfinement({ command, run: nowhere, env, settingsDir })).blind, ['connect to the network']);
});

test('a command that could not run in the sandbox is not taken for one that was refused', async (t) => {
  const check = async (behaviour) => {
    const { command, settingsDir, env, run } = standIn(t, behaviour);
    return checkCodexConfinement({ command, run, env, settingsDir });
  };
  // A user can remove PATH from commands run under the read-only profile.
  // The check must still detect that those commands can read files.
  assert.deepEqual(await check({ sandbox: 'nopath' }), {
    ok: false,
    open: ['read temporary files', "read files kept with the assistant's settings", 'look into your home folder'],
  });

  // Neither program for testing the network can be started in the sandbox.
  // Their failing says nothing about the network, so the check does not pass.
  const blindfolded = await check({ sandbox: 'notools' });
  assert.equal(blindfolded.ok, false);
  assert.deepEqual(blindfolded.unsure, ['connect to the network']);
  assert.match(blindfolded.detail, /could not be told whether Codex could connect to the network/);

  // An attempt that fails without being refused.
  const odd = await check({ sandbox: 'odd' });
  assert.equal(odd.ok, false);
  assert.deepEqual(odd.unsure, ['read temporary files']);

  // Everything refused, but the sandbox itself ends in an error.
  assert.deepEqual(await check({ sandbox: 'exit3' }), { ok: false, detail: "Codex's sandbox ended with code 3" });
});

test('the check is made both as Codex is set up for the user and with the user\'s own settings left out', async (t) => {
  const check = async (behaviour) => {
    const stand = standIn(t, behaviour);
    const result = await checkCodexConfinement({ command: stand.command, run: stand.run, env: stand.env, settingsDir: stand.settingsDir });
    return { result, homes: stand.homes() };
  };
  // A request runs without the user's config.toml. The second run does too.
  assert.deepEqual(await check({ sandbox: 'locked' }), { result: { ok: true }, homes: ['', 'codex-home'] });
  const reads = ['read temporary files', "read files kept with the assistant's settings", 'look into your home folder'];
  // The user's settings make the sandbox look tighter than a request's would be.
  assert.deepEqual((await check({ sandbox: 'masked' })).result, { ok: false, open: reads });
  // Something only seen with the user's Codex home, as account-wide managed settings are.
  assert.deepEqual((await check({ sandbox: 'userweak' })).result, { ok: false, open: reads });
});

test('the probe\'s report is read line by line, and only a refusal counts as one', () => {
  const report = parseProbeReport(
    [
      'BEGIN-x',
      'OWNREAD=0:',
      'TEMPREAD=1:sh: line 4: /tmp/read.txt: Operation not permitted',
      'TCP=1:shell-init: error retrieving current directory: getcwd: cannot access parent directories: Operation not permitted',
      'bash: connect: Operation not permitted',
      'bash: /dev/tcp/127.0.0.1/60390: Operation not permitted',
      'CURLRUNS=127:',
      'END-x',
      'stray line',
    ].join('\n'),
  );
  assert.deepEqual(report.get('OWNREAD'), { status: 0, said: '' });
  assert.equal(report.get('TEMPREAD').status, 1);
  assert.match(report.get('TCP').said, /bash: connect: Operation not permitted/);
  assert.deepEqual(report.get('CURLRUNS'), { status: 127, said: '' });
  assert.equal(report.has('TEMPWRITE'), false);
});
