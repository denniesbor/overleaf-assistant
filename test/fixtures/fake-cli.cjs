#!/usr/bin/env node
// Stands in for both `claude` and `codex` in the host tests. Which one it
// plays depends on the name it is installed under. It records how it was
// called and answers according to a MODE:<name> marker in its input.
//
// The Codex commands that take no input (features, debug models, sandbox)
// behave as a test asks in the file <name>.behaviour in the log folder, for
// example {"sandbox": "reads", "features": "hang"}.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const logDir = process.env.FAKE_CLI_LOG;

function record(entry) {
  fs.appendFileSync(path.join(logDir, `${name}.calls`), `${JSON.stringify(entry)}\n`);
}

function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

// Written before any output that could get this process stopped, so a test
// can always find out which process to look for.
function markPid() {
  fs.writeFileSync(path.join(logDir, `${name}.pid`), String(process.pid));
}

function hang() {
  setInterval(() => {}, 1000);
}

function behaviour(key) {
  try {
    return JSON.parse(fs.readFileSync(path.join(logDir, `${name}.behaviour`), 'utf8'))[key] || '';
  } catch {
    return '';
  }
}

// Plays `codex sandbox ... -- /bin/sh -c SCRIPT sh WORD FILE FILE HOME FILE FILE PORT BASH CURL`
// by running the command for real with what the played profile forbids put
// out of reach: files and folders become paths that do not exist, the port
// one that nothing listens on.
const REACH = {
  locked: [], // the assistant's own profile: nothing
  reads: ['tempRead', 'settingsRead', 'home'], // like Codex's :read-only
  workspace: ['tempRead', 'settingsRead', 'home', 'tempWrite'], // like :workspace
  home: ['home'],
  settings: ['settingsRead', 'settingsWrite'],
  network: ['port'],
  open: ['tempRead', 'settingsRead', 'home', 'tempWrite', 'settingsWrite', 'port'],
};
const PLACES = ['tempRead', 'settingsRead', 'home', 'tempWrite', 'settingsWrite', 'port', 'bash', 'curl'];

function sandbox(mode) {
  if (mode === 'hang') {
    markPid();
    return hang();
  }
  if (mode === 'refuse') {
    // A managed list of allowed profiles that leaves the assistant's out.
    process.stderr.write('Error: permissions profile `overleaf_assistant_locked` must be allowed by allowed_permission_profiles\n');
    process.exit(1);
  }
  if (mode === 'silent') return undefined;
  // The run with an empty Codex home is the one without the user's settings.
  const plain = path.basename(process.env.CODEX_HOME || '') === 'codex-home';
  // Settings of the user's own that hide what Codex could do, and the reverse.
  if (mode === 'masked') mode = plain ? 'reads' : 'locked';
  if (mode === 'userweak') mode = plain ? 'locked' : 'reads';

  const env = { ...process.env };
  let reach = REACH[mode] || [];
  let swap = {};
  let exit = null;
  if (mode === 'nopath') {
    // Codex's read-only profile, with the user's settings taking PATH away
    // from the commands it runs.
    reach = REACH.reads;
    env.PATH = '/nonexistent';
  }
  // No program can be started in there, so nothing is learnt about the network.
  if (mode === 'notools') swap = { bash: '/nonexistent/tool', curl: '/nonexistent/tool' };
  // An attempt fails, but not by being refused: this file is a folder.
  if (mode === 'odd') swap = { tempRead: '/' };
  if (mode === 'exit3') exit = 3;

  const commandLine = args.slice(args.indexOf('--') + 1);
  const first = commandLine.length - PLACES.length;
  const played = commandLine.map((value, index) => {
    const place = PLACES[index - first];
    if (!place || !value) return value;
    if (swap[place]) return swap[place];
    if (place === 'bash' || place === 'curl' || reach.includes(place)) return value;
    return place === 'port' ? '1' : '/nonexistent/out-of-reach';
  });
  const result = spawnSync(played[0], played.slice(1), { stdio: 'inherit', env });
  return process.exit(exit === null ? result.status || 0 : exit);
}

function claude(mode) {
  if (mode === 'tools') {
    markPid();
    emit({ type: 'system', subtype: 'init', tools: ['Bash'], mcp_servers: [] });
    return hang();
  }
  emit({ type: 'system', subtype: 'init', tools: [], mcp_servers: [], model: 'fake-claude' });
  const delta = (text) => emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
  if (mode === 'hang') {
    markPid();
    delta('partial');
    return hang();
  }
  if (mode === 'error') {
    return emit({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' });
  }
  if (mode === 'linger') {
    // Gives its answer and then never exits.
    markPid();
    delta('All done');
    emit({ type: 'result', subtype: 'success', is_error: false, result: 'All done' });
    return hang();
  }
  if (mode === 'stubborn') {
    // Ignores a polite request to stop.
    process.on('SIGTERM', () => {});
    markPid();
    delta('partial');
    return hang();
  }
  if (mode === 'crash') {
    process.stderr.write('warming up\nboom: something broke\n');
    process.exit(3);
  }
  if (mode === 'edit') {
    // Arrives in pieces, like a real reply, with the fence split mid-way.
    const pieces = ['Here is the corrected text:\n\n```la', 'tex\nThe results show ', 'promise.\n```\n\n- fixed subject and verb agreement'];
    pieces.forEach((piece, index) => setTimeout(() => delta(piece), 60 * (index + 1)));
    setTimeout(() => emit({ type: 'result', subtype: 'success', is_error: false, result: pieces.join('') }), 60 * (pieces.length + 1));
    return undefined;
  }
  delta('Hello');
  delta(' from Claude');
  return emit({ type: 'result', subtype: 'success', is_error: false, result: 'Hello from Claude', total_cost_usd: 0.001, duration_ms: 12 });
}

function codex(mode) {
  emit({ type: 'thread.started', thread_id: 't1' });
  emit({ type: 'turn.started' });
  emit({ type: 'item.completed', item: { id: 'item_0', type: 'error', message: 'Code Mode is unavailable because code-mode host is disabled.' } });
  if (mode === 'tool') {
    markPid();
    emit({ type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: 'cat /etc/passwd' } });
    return hang();
  }
  const replaced = 'Configured value for `permission_profile` is disallowed by requirements; falling back from `overleaf_assistant_locked` to required value `:read-only`';
  if (mode === 'replaced') {
    markPid();
    emit({ type: 'item.completed', item: { id: 'item_1', type: 'error', message: replaced } });
    return hang();
  }
  if (mode === 'replacedwarning') {
    markPid();
    process.stderr.write(`warning: ${replaced}\n`);
    return hang();
  }
  if (mode === 'transport') {
    // A notice that reads alike and has nothing to do with restrictions.
    emit({ type: 'error', message: 'Falling back from WebSockets to HTTPS transport.' });
    process.stderr.write('Falling back from WebSockets to HTTPS transport.\n');
  }
  emit({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'Hello from Codex' } });
  return emit({ type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 3 } });
}

if (name === 'codex' && args[0] === 'sandbox') {
  record({ args, codexHome: path.basename(process.env.CODEX_HOME || '') });
  sandbox(behaviour('sandbox') || 'locked');
} else if (name === 'codex' && behaviour(args[0] === 'debug' ? 'models' : args[0]) === 'hang') {
  record({ args });
  markPid();
  hang();
} else if (name === 'codex' && args[0] === 'features') {
  record({ args });
  process.stdout.write(
    [
      'apps                 stable             true',
      'code_mode_host       stable             true',
      'js_repl              removed            false',
      'multi_agent          stable             true',
      'shell_tool           stable             true',
      'some_new_thing       under development  false',
      'unified_exec         stable             true',
      '',
    ].join('\n'),
  );
} else if (name === 'codex' && args[0] === 'debug') {
  record({ args });
  process.stdout.write(
    JSON.stringify({
      models: [
        { slug: 'gpt-fake', display_name: 'GPT Fake', visibility: 'list', default_reasoning_level: 'low', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] },
        { slug: 'gpt-hidden', display_name: 'Hidden', visibility: 'hide' },
      ],
    }),
  );
} else {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => (input += chunk));
  process.stdin.on('end', () => {
    record({ args, input, cwd: process.cwd(), files: fs.readdirSync(process.cwd()) });
    // Only the current request counts: earlier turns of a chat are part of
    // the input too and may carry a marker of their own.
    const request = input.match(/<request-[0-9a-f]+>\n([\s\S]*?)\n<\/request-[0-9a-f]+>/);
    const mode = ((request ? request[1] : input).match(/MODE:(\w+)/) || [])[1] || 'ok';
    if (name === 'claude') claude(mode);
    else codex(mode);
  });
}
