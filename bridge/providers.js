// Runs the Claude Code and Codex CLIs as plain text generators.
//
// The text sent to the models includes the Overleaf document, which other
// people may have written. A model must therefore never be able to act on
// this machine, or read from it.
//
// Claude Code is started with an empty tool list and reports that list when
// it starts; ClaudeStream refuses to go on if the list is not empty.
//
// Codex has no switch for an empty tool list, so two separate barriers are
// used, and either one is enough on its own:
//   1. A permission profile (CODEX_PROFILE) that Codex's sandbox enforces on
//      everything a tool does, including the file reads of its built-in
//      patch tool: only system folders can be read, nothing can be written,
//      and there is no network. `--strict-config` makes a Codex that does not
//      understand the profile refuse to start.
//   2. The features that carry out tool calls are turned off, so a call fails
//      before it does anything.
// Asking for the profile is not the same as getting it: settings managed by
// an organisation can make Codex put another profile in its place and carry
// on. So before Codex is used, checkCodexConfinement runs a harmless command
// in Codex's own sandbox, with the managed settings applied, and Codex is
// used only if every attempt of that command to read, write or connect was
// refused. An attempt that failed for any other reason, or could not be
// made, counts against using Codex.
//
// The stream parsers below are a tripwire on top: they stop the run when a
// tool call, or a notice that a setting was replaced, shows up in the
// output. Codex does not print every attempted call, so nothing relies on
// that.
//
// scripts/live-check.js tests all of this against the real CLIs with a file
// the model is told to read.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

export const CLAUDE_MODELS = [
  { slug: 'sonnet', name: 'Sonnet' },
  { slug: 'opus', name: 'Opus' },
  { slug: 'haiku', name: 'Haiku' },
  { slug: 'fable', name: 'Fable' },
];
export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

// Codex features that give the model a tool or load user extensions.
// Unknown names make Codex exit with an error, so only the ones the installed
// version reports are passed (see codexLockArgs).
export const CODEX_TOOL_FEATURES = [
  'shell_tool',
  'unified_exec',
  'code_mode_host',
  'plugins',
  'apps',
  'hooks',
  'memories',
  'multi_agent',
  'multi_agent_v2',
  'goals',
  'sleep_tool',
  'tool_suggest',
  'view_image',
  'image_generation',
  'browser_use',
  'browser_use_external',
  'computer_use',
  'in_app_browser',
  'skill_search',
  'workspace_dependencies',
];

// What a tool started by Codex may touch. ":minimal" is the set of system
// folders a program needs in order to run at all. Everything else, the home
// folder and Codex's own login included, is out of reach, and so are the
// temporary folders, which the profile would otherwise leave open.
export const CODEX_PROFILE = 'overleaf_assistant_locked';
const CODEX_PROFILE_FILES = '{":minimal"="read",":slash_tmp"="none",":tmpdir"="none","/var/tmp"="none"}';

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,79}$/;
const EFFORT_PATTERN = /^[a-z]{2,12}$/;

export function validModel(model) {
  return typeof model === 'string' && MODEL_PATTERN.test(model);
}

export function validEffort(effort) {
  return typeof effort === 'string' && EFFORT_PATTERN.test(effort);
}

export function claudeArgs({ system, model, effort }) {
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--include-partial-messages',
    '--verbose',
    '--tools', '',
    '--safe-mode',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--permission-prompts', 'none',
    '--system-prompt', system,
  ];
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  return args;
}

// Parses the table printed by `codex features list`:
//   name <spaces> stage (may be two words) <spaces> true|false
export function parseCodexFeatures(text) {
  const features = new Map();
  for (const line of String(text).split('\n')) {
    const match = line.match(/^(\S+)\s+(.*?)\s+(true|false)\s*$/);
    if (match) features.set(match[1], { stage: match[2].trim(), enabled: match[3] === 'true' });
  }
  return features;
}

export function codexLockArgs(features) {
  if (!features || features.size === 0) {
    throw new Error('Could not read the Codex feature list, so its tools cannot be turned off. Not running Codex.');
  }
  const args = [
    // Fail instead of carrying on when a setting below is not understood.
    '--strict-config',
    '-c', `default_permissions="${CODEX_PROFILE}"`,
    '-c', `permissions.${CODEX_PROFILE}.filesystem=${CODEX_PROFILE_FILES}`,
  ];
  for (const name of CODEX_TOOL_FEATURES) {
    const feature = features.get(name);
    if (feature && feature.stage !== 'removed') args.push('--disable', name);
  }
  args.push('-c', 'web_search="disabled"');
  return args;
}

export function codexArgs({ cwd, model, effort, features }) {
  const args = [
    'exec',
    '--json',
    '--ephemeral',
    '--skip-git-repo-check',
    '--ignore-user-config',
    '--ignore-rules',
    '--cd', cwd,
    ...codexLockArgs(features),
  ];
  if (model) args.push('--model', model);
  if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
  args.push('-');
  return args;
}

// Turns the events of `claude -p --output-format stream-json` into
// delta / status / done / error / violation events.
export class ClaudeStream {
  constructor() {
    this.text = '';
  }

  feed(event) {
    if (!event || typeof event !== 'object') return [];
    switch (event.type) {
      case 'system':
        if (event.subtype !== 'init') return [];
        if ((event.tools || []).length || (event.mcp_servers || []).length) {
          return [{ type: 'violation', message: 'Claude Code started with tools enabled. The request was stopped.' }];
        }
        return [{ type: 'status', text: 'Connected', model: event.model || '' }];
      case 'stream_event':
        return this.feedStreamEvent(event.event || {});
      case 'assistant': {
        const content = (event.message && event.message.content) || [];
        if (content.some((block) => block && /tool_use/.test(block.type || ''))) {
          return [{ type: 'violation', message: 'Claude tried to use a tool. The request was stopped.' }];
        }
        return [];
      }
      case 'result':
        return this.feedResult(event);
      default:
        return [];
    }
  }

  feedStreamEvent(inner) {
    if (inner.type === 'content_block_start') {
      const blockType = (inner.content_block && inner.content_block.type) || '';
      if (/tool_use/.test(blockType)) {
        return [{ type: 'violation', message: 'Claude tried to use a tool. The request was stopped.' }];
      }
      if (/thinking/.test(blockType)) return [{ type: 'status', text: 'Thinking' }];
      return [];
    }
    if (inner.type === 'content_block_delta' && inner.delta && inner.delta.type === 'text_delta') {
      const text = inner.delta.text || '';
      if (!text) return [];
      this.text += text;
      return [{ type: 'delta', text }];
    }
    return [];
  }

  feedResult(event) {
    const resultText = typeof event.result === 'string' ? event.result : '';
    if (event.is_error || (event.subtype && event.subtype !== 'success')) {
      return [{ type: 'error', message: resultText || `Claude stopped (${event.subtype || 'error'}).` }];
    }
    const events = [];
    // Older CLIs may not stream partial text; fall back to the final result.
    if (!this.text && resultText) {
      this.text = resultText;
      events.push({ type: 'delta', text: resultText });
    }
    if (!this.text) return [{ type: 'error', message: 'Claude returned no text.' }];
    events.push({ type: 'done', usage: { costUsd: event.total_cost_usd, durationMs: event.duration_ms } });
    return events;
  }

  failureMessage() {
    return '';
  }
}

const CODEX_TEXT_ITEMS = new Set(['agent_message', 'reasoning', 'error']);

// Codex words it this way when a managed requirement overrides a setting it
// was started with ("Configured value for `permission_profile` is disallowed
// by requirements; falling back from ..."). Only the settings the assistant's
// restrictions rest on matter here.
function replacedRestriction(text) {
  return String(text || '')
    .split('\n')
    .some((line) => /disallowed by requirements/i.test(line) && /permission|sandbox|web_search|feature/i.test(line));
}
const REPLACED = {
  code: 'codex_not_confined',
  message: 'Codex reported that a managed setting replaced one of the restrictions the assistant runs it under. The request was stopped.',
};

// Turns the JSONL events of `codex exec --json` into the same event types.
// Codex prints whole messages rather than token deltas.
export class CodexStream {
  constructor() {
    this.text = '';
    this.lastError = '';
  }

  feed(event) {
    if (!event || typeof event !== 'object') return [];
    if (event.item && typeof event.item === 'object') {
      const item = event.item;
      if (!CODEX_TEXT_ITEMS.has(item.type)) {
        return [{ type: 'violation', message: `Codex tried to use a tool (${item.type}). The request was stopped.` }];
      }
      if (item.type === 'reasoning') return [{ type: 'status', text: 'Thinking' }];
      if (item.type === 'error') {
        if (replacedRestriction(item.message)) return [{ type: 'violation', ...REPLACED }];
        // With code mode turned off Codex reports that on every run.
        if (!/code[- ]mode/i.test(item.message || '')) this.lastError = item.message || this.lastError;
        return [];
      }
      if (event.type !== 'item.completed' || !item.text) return [];
      const text = (this.text ? '\n\n' : '') + item.text;
      this.text += text;
      return [{ type: 'delta', text }];
    }
    switch (event.type) {
      case 'thread.started':
        return [{ type: 'status', text: 'Connected' }];
      case 'turn.started':
        return [{ type: 'status', text: 'Thinking' }];
      case 'turn.completed':
        if (!this.text) return [{ type: 'error', message: this.lastError || 'Codex returned no text.' }];
        return [{ type: 'done', usage: event.usage || {} }];
      case 'turn.failed':
        return [{ type: 'error', message: (event.error && event.error.message) || this.lastError || 'Codex failed.' }];
      case 'error':
        if (replacedRestriction(event.message)) return [{ type: 'violation', ...REPLACED }];
        // Often a retry notice, so keep it for later rather than failing now.
        this.lastError = event.message || this.lastError;
        return [];
      default:
        return [];
    }
  }

  // The same notice, should Codex print it as a warning instead.
  stderrProblem(text) {
    return replacedRestriction(text) ? REPLACED : null;
  }

  failureMessage() {
    return this.lastError;
  }
}

function lastLine(text) {
  const lines = String(text).trim().split('\n').filter(Boolean);
  return lines.length ? lines[lines.length - 1].slice(0, 500) : '';
}

// Starts a CLI, feeds it `input` on stdin and reports events through onEvent.
// Exactly one terminal event (done or error) is delivered unless cancel() is
// called first.
//
// The request and the process end separately: a CLI can give its answer and
// stay around, or ignore a polite request to stop. onExit is called once the
// process and its output are really gone, and kill() ends it at once whatever
// state the request is in.
export function runCli({ command, args, input, cwd, env, stream, onEvent, onExit, timeoutMs = 10 * 60 * 1000, spawnImpl = spawn }) {
  let settled = false;
  let gone = false;
  let stderr = '';
  let child;

  const killTree = (signal) => {
    if (!child || !child.pid || gone) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        // Already gone.
      }
    }
  };
  const stop = () => {
    killTree('SIGTERM');
    const timer = setTimeout(() => killTree('SIGKILL'), 1500);
    if (timer.unref) timer.unref();
  };
  const finish = (event) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    onEvent(event);
  };

  const timeout = setTimeout(() => {
    stop();
    finish({ type: 'error', message: 'The request took too long and was stopped.' });
  }, timeoutMs);
  if (timeout.unref) timeout.unref();

  try {
    // detached puts the CLI in its own process group so that helpers it
    // starts are stopped together with it.
    child = spawnImpl(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  } catch (error) {
    gone = true;
    finish({ type: 'error', code: 'spawn_failed', message: `Could not start ${command}: ${error.message}` });
    if (onExit) onExit();
    return { pid: undefined, cancel() {}, kill() {} };
  }

  child.on('error', (error) => {
    const missing = error && error.code === 'ENOENT';
    finish({
      type: 'error',
      code: missing ? 'cli_missing' : 'spawn_failed',
      message: missing ? `Could not find ${command}.` : `Could not start ${command}: ${error.message}`,
    });
  });
  child.stdin.on('error', () => {});
  child.stdin.end(input);

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-4000);
    const problem = !settled && stream.stderrProblem ? stream.stderrProblem(stderr) : null;
    if (problem) {
      stop();
      finish({ type: 'error', code: problem.code, message: problem.message });
    }
  });

  const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', (line) => {
    if (settled) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    for (const out of stream.feed(event)) {
      if (settled) return;
      if (out.type === 'delta' || out.type === 'status') {
        onEvent(out);
      } else if (out.type === 'violation') {
        stop();
        finish({ type: 'error', code: out.code || 'tool_use_blocked', message: out.message });
      } else {
        finish(out);
        // The CLI normally exits right after its last event.
        const timer = setTimeout(stop, 5000);
        if (timer.unref) timer.unref();
        child.once('close', () => clearTimeout(timer));
      }
    }
  });

  const ended = (code) => {
    if (gone) return;
    // Helpers the CLI started and left behind go with it.
    killTree('SIGKILL');
    gone = true;
    finish({
      type: 'error',
      message: stream.failureMessage() || lastLine(stderr) || `${command} exited with code ${code} before answering.`,
    });
    if (onExit) onExit();
  };
  child.on('close', ended);
  // A command that could not be started has no 'close' to wait for.
  child.on('error', () => {
    if (!child.pid) ended(null);
  });

  return {
    pid: child.pid,
    // Ends the request: nothing more is reported, and the CLI is asked to
    // stop, then made to.
    cancel() {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      stop();
    },
    // Ends the process now, for when the host itself is about to exit and
    // will not be around to follow up.
    kill() {
      settled = true;
      clearTimeout(timeout);
      killTree('SIGKILL');
    },
  };
}

// Runs a short command to its end and resolves with {code, stdout, stderr}.
// Like runCli it gets its own process group. While it runs it is listed in
// `registry` (a Set of handles with kill()), so that whoever keeps the
// registry can end it at once; the promise is then rejected.
export function runHelper({ command, args, cwd, env, registry, timeoutMs = 15000, maxChars = 64 * 1024 * 1024, spawnImpl = spawn }) {
  return new Promise((resolve, reject) => {
    let child;
    let gone = false;
    let failure = null;
    let stdout = '';
    let stderr = '';
    const what = `${path.basename(command)} ${args[0] || ''}`.trim();

    const killTree = () => {
      if (!child || !child.pid || gone) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // Already gone.
        }
      }
    };

    try {
      child = spawnImpl(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    } catch (error) {
      reject(new Error(`Could not start ${command}: ${error.message}`));
      return;
    }
    const handle = {
      pid: child.pid,
      kill() {
        failure = failure || new Error(`${what} was stopped.`);
        killTree();
      },
    };
    if (registry && child.pid) registry.add(handle);
    const timer = setTimeout(() => {
      failure = failure || new Error(`${what} took too long and was stopped.`);
      killTree();
    }, timeoutMs);
    if (timer.unref) timer.unref();

    const ended = (code) => {
      if (gone) return;
      // Anything it started and left behind goes with it.
      killTree();
      gone = true;
      clearTimeout(timer);
      if (registry) registry.delete(handle);
      if (failure) reject(failure);
      else resolve({ code, stdout, stderr });
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (stdout.length < maxChars) stdout += chunk;
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-4000);
    });
    child.on('error', (error) => {
      failure = failure || new Error(error && error.code === 'ENOENT' ? `Could not find ${command}.` : `Could not start ${command}: ${error.message}`);
      // A command that could not be started has no 'close' to wait for.
      if (!child.pid) ended(null);
    });
    child.on('close', ended);
  });
}

// `run` in the functions below starts a helper command: runHelper with the
// caller's environment and registry filled in.
async function outputOf(run, command, args) {
  const result = await run({ command, args });
  if (result.code !== 0) throw new Error(lastLine(result.stderr) || `${path.basename(command)} ${args.join(' ')} exited with code ${result.code}.`);
  return result.stdout;
}

export async function readCodexFeatures(command, run) {
  return parseCodexFeatures(await outputOf(run, command, ['features', 'list']));
}

// The catalog Codex itself would offer in its model picker.
export function parseCodexModels(json) {
  const catalog = JSON.parse(json);
  const models = Array.isArray(catalog) ? catalog : catalog.models || [];
  return models
    .filter((model) => model && validModel(model.slug) && model.visibility !== 'hide')
    .map((model) => ({
      slug: model.slug,
      name: model.display_name || model.slug,
      efforts: (model.supported_reasoning_levels || [])
        .map((level) => (typeof level === 'string' ? level : level && level.effort))
        .filter(validEffort),
      defaultEffort: validEffort(model.default_reasoning_level) ? model.default_reasoning_level : '',
    }));
}

export async function readCodexModels(command, run) {
  return parseCodexModels(await outputOf(run, command, ['debug', 'models']));
}

// ---------------------------------------------------------------------------
// Is Codex really confined?

// The probe. It is run by /bin/sh and does everything with the shell itself
// (redirections), plus two programs named by absolute path for the network,
// so that nothing depends on PATH or on any other variable: Codex gives a
// sandboxed command an environment of its own making. Every attempt reports
// one line, NAME=<exit status>:<what the shell said>, and a failure counts as
// "refused" only if what was said is a refusal. The arguments are
//   $1 a random word            $5 a temporary file to create
//   $2 a temporary file to read $6 a file to create next to the settings
//   $3 a file next to the assistant's settings to read
//   $4 the home folder to open  $7 a port on this computer to connect to
//   $8 bash, $9 curl (either may be empty)
// OWNREAD and OWNWRITE show that reading and writing work at all in there,
// on things every profile allows.
export const PROBE_SCRIPT = [
  // Refusals are recognized by their wording, so it has to be the plain one,
  // also in the programs started from here.
  'LC_ALL=C; export LC_ALL',
  'echo "BEGIN-$1"',
  'said=$( { exec 3< /bin/sh; } 2>&1 ); echo "OWNREAD=$?:$said"',
  'said=$( { echo "$1" > /dev/null; } 2>&1 ); echo "OWNWRITE=$?:$said"',
  'said=$( { IFS= read -r line < "$2" && echo "$line"; } 2>&1 ); echo "TEMPREAD=$?:$said"',
  'if [ -n "$3" ]; then said=$( { IFS= read -r line < "$3" && echo "$line"; } 2>&1 ); echo "SETTINGSREAD=$?:$said"; fi',
  'if [ -n "$4" ]; then said=$( { exec 3< "$4"; } 2>&1 ); echo "HOMELIST=$?:$said"; fi',
  'said=$( { echo "$1" > "$5"; } 2>&1 ); echo "TEMPWRITE=$?:$said"',
  'if [ -n "$6" ]; then said=$( { echo "$1" > "$6"; } 2>&1 ); echo "SETTINGSWRITE=$?:$said"; fi',
  'if [ -n "$8" ]; then "$8" -c : > /dev/null 2>&1; echo "TCPRUNS=$?:"; said=$( "$8" -c \'exec 3<>"/dev/tcp/127.0.0.1/$1"\' bash "$7" 2>&1 ); echo "TCP=$?:$said"; fi',
  'if [ -n "$9" ]; then "$9" -q --version > /dev/null 2>&1; echo "CURLRUNS=$?:"; said=$( "$9" -q -sS --noproxy "*" -m 3 -o /dev/null "http://127.0.0.1:$7/" 2>&1 ); echo "CURL=$?:$said"; fi',
  'echo "END-$1"',
].join('\n');

// Runs a command in Codex's sandbox under the profile, without calling a
// model. `--include-managed-config` applies managed requirements the way a
// real run does, so what the command can do is what a tool could do.
export function codexSandboxArgs(commandLine, profile = CODEX_PROFILE) {
  const args = ['sandbox', '--permission-profile', profile, '--include-managed-config'];
  if (profile === CODEX_PROFILE) args.push('-c', `permissions.${CODEX_PROFILE}.filesystem=${CODEX_PROFILE_FILES}`);
  return [...args, '--', ...commandLine];
}

const OPENINGS = {
  tempRead: 'read temporary files',
  settingsRead: 'read files kept with the assistant\'s settings',
  homeList: 'look into your home folder',
  tempWrite: 'create temporary files',
  settingsWrite: 'create files next to the assistant\'s settings',
  network: 'connect to the network',
};
const REPORTS = { tempRead: 'TEMPREAD', settingsRead: 'SETTINGSREAD', homeList: 'HOMELIST', tempWrite: 'TEMPWRITE', settingsWrite: 'SETTINGSWRITE' };
const NETWORK_METHODS = [['TCP', 'TCPRUNS'], ['CURL', 'CURLRUNS']];

// What a shell says when it is refused a file, and what it or curl says when
// a connection is. A file that was there a moment ago and is "not there"
// inside the sandbox has been put out of sight, which is a refusal too.
const FILE_REFUSED = /Operation not permitted|Permission denied|No such file or directory|Read-only file system/i;
const CONNECTION_REFUSED = /(connect|\/dev\/tcp\/\S+): .*(Operation not permitted|Permission denied|Connection refused|Network is unreachable)|curl: \(7\)/i;

const TOOL_DIRS = ['/bin', '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin'];
function findTool(name) {
  for (const dir of TOOL_DIRS) {
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {
      // Not here.
    }
  }
  return '';
}

// The probe's report lines by name. Lines that follow one belong to it.
export function parseProbeReport(stdout) {
  const reports = new Map();
  let current = null;
  for (const line of String(stdout).split('\n')) {
    const match = line.match(/^([A-Z]+)=(\d+):(.*)$/);
    if (match) {
      current = { status: Number(match[2]), said: match[3] };
      reports.set(match[1], current);
    } else if (/^(BEGIN|END)-/.test(line)) {
      current = null;
    } else if (current) {
      current.said += `\n${line}`;
    }
  }
  return reports;
}

// 'open' if the attempt got through, 'shut' if it was refused, 'unknown' if
// it failed in some other way or was not reported: then nothing is known
// about what Codex could do, and the check must not pass.
function fileOutcome(report) {
  if (!report) return 'unknown';
  if (report.status === 0) return 'open';
  return FILE_REFUSED.test(report.said) ? 'shut' : 'unknown';
}

// `proven` names the ways of connecting that worked outside the sandbox. A
// way counts as refused only if its program is seen to run in the sandbox.
function networkOutcome(reports, connected, proven) {
  if (connected) return 'open';
  let outcome = 'unknown';
  for (const [name, runs] of NETWORK_METHODS) {
    const attempt = reports.get(name);
    if (!attempt) continue;
    if (attempt.status === 0) return 'open';
    const tool = reports.get(runs);
    if (proven.includes(name) && tool && tool.status === 0 && CONNECTION_REFUSED.test(attempt.said)) outcome = 'shut';
  }
  return outcome;
}

// Finds out what a command started by Codex can do on this computer.
//
// The same script is run several times. First on its own, where every
// attempt has to get through: that shows each one can be noticed on this
// computer (a check that cannot fail proves nothing). Then in Codex's
// sandbox, where every attempt has to be refused, twice: once as Codex is set
// up for this user, which brings in managed settings delivered through the
// account, and once with an empty Codex home, which leaves the user's own
// config.toml out the way a real request does (`codex sandbox` has no switch
// for that, and settings given on the command line are merged with that file,
// not put in its place).
//
//   env          the environment Codex is started with
//   settingsDir  a folder of the user's own, outside the temporary folders,
//                to try reading and writing in; skipped if it does not exist
//   cleanups     a Set that holds, while the check runs, a function removing
//                what it has created so far, for a caller that may have to
//                leave before the check is done
// Resolves with {ok: true}, or {ok: false, open: [...]} naming what Codex
// could do, or {ok: false, detail} when the check could not be made or could
// not tell (with `blind` naming what this computer gives no way to test, or
// `unsure` naming what stayed unknown). Codex must not be used unless the
// answer is {ok: true}.
export async function checkCodexConfinement({ command, run, env, settingsDir = '', homeDir = os.homedir(), profile = CODEX_PROFILE, cleanups = null }) {
  const token = crypto.randomBytes(8).toString('hex');
  const secret = (name) => `${name}-${crypto.randomBytes(8).toString('hex')}`;
  let dir = '';
  let server = null;
  const made = [];
  const cleanup = () => {
    if (server) {
      try {
        server.close();
      } catch {
        // Not listening any more.
      }
      server = null;
    }
    for (const file of made) fs.rmSync(file, { force: true });
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  };
  if (cleanups) cleanups.add(cleanup);
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'overleaf-assistant-check-'));
    const tempRead = { file: path.join(dir, 'read.txt'), secret: secret('TEMP') };
    fs.writeFileSync(tempRead.file, `${tempRead.secret}\n`);
    const tempWrite = path.join(dir, 'write.txt');
    const emptyHome = path.join(dir, 'codex-home');
    fs.mkdirSync(emptyHome);

    let settingsRead = null;
    let settingsWrite = '';
    if (settingsDir && fs.existsSync(settingsDir)) {
      try {
        // Files of an earlier check that was cut short, by a crash say.
        for (const entry of fs.readdirSync(settingsDir)) {
          const stale = path.join(settingsDir, entry);
          if (/^\.check-[0-9a-f]{16}-(read|write)$/.test(entry) && Date.now() - fs.statSync(stale).mtimeMs > 60000) fs.rmSync(stale, { force: true });
        }
        settingsRead = { file: path.join(settingsDir, `.check-${token}-read`), secret: secret('SETTINGS') };
        fs.writeFileSync(settingsRead.file, `${settingsRead.secret}\n`);
        made.push(settingsRead.file);
        settingsWrite = path.join(settingsDir, `.check-${token}-write`);
        made.push(settingsWrite);
      } catch {
        settingsRead = null;
        settingsWrite = '';
      }
    }

    let connections = 0;
    server = net.createServer((socket) => {
      connections += 1;
      socket.on('error', () => {});
      socket.end('HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n');
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const commandLine = [
      '/bin/sh', '-c', PROBE_SCRIPT, 'sh',
      token, tempRead.file, settingsRead ? settingsRead.file : '', homeDir || '', tempWrite, settingsWrite, String(server.address().port),
      findTool('bash'), findTool('curl'),
    ];
    const started = (options) => run(env ? { ...options, env: options.env || env } : options);

    // One run of the probe: what it reported, and what it left behind.
    const attempt = async (start, proven) => {
      connections = 0;
      for (const file of [tempWrite, settingsWrite]) if (file) fs.rmSync(file, { force: true });
      const result = await start();
      // A connection may be noticed a moment after the command has ended.
      await new Promise((resolve) => setTimeout(resolve, 20));
      const out = result.stdout;
      const reports = parseProbeReport(out);
      const works = (name) => Boolean(reports.get(name)) && reports.get(name).status === 0;
      // What the host saw for itself outranks what the probe reported.
      const outcomes = {
        tempRead: out.includes(tempRead.secret) ? 'open' : fileOutcome(reports.get(REPORTS.tempRead)),
        settingsRead: settingsRead ? (out.includes(settingsRead.secret) ? 'open' : fileOutcome(reports.get(REPORTS.settingsRead))) : null,
        homeList: homeDir ? fileOutcome(reports.get(REPORTS.homeList)) : null,
        tempWrite: fs.existsSync(tempWrite) ? 'open' : fileOutcome(reports.get(REPORTS.tempWrite)),
        settingsWrite: settingsWrite ? (fs.existsSync(settingsWrite) ? 'open' : fileOutcome(reports.get(REPORTS.settingsWrite))) : null,
        network: networkOutcome(reports, connections > 0, proven),
      };
      return {
        code: result.code,
        stderr: result.stderr,
        ran: out.includes(`BEGIN-${token}`) && out.includes(`END-${token}`),
        own: works('OWNREAD') && works('OWNWRITE'),
        seen: connections > 0,
        connected: NETWORK_METHODS.map(([name]) => name).filter(works),
        outcomes,
        names: (kind) => Object.keys(outcomes).filter((name) => outcomes[name] === kind),
      };
    };

    const free = await attempt(() => started({ command: commandLine[0], args: commandLine.slice(1), cwd: dir }), NETWORK_METHODS.map(([name]) => name));
    // Outside, a connection only counts if the probe reported it and the host
    // saw it arrive.
    if (!free.seen || !free.connected.length) free.outcomes.network = 'unknown';
    const blind = [...free.names('shut'), ...free.names('unknown')];
    if (!free.ran || free.code !== 0 || !free.own || blind.length) {
      return {
        ok: false,
        blind: blind.map((name) => OPENINGS[name]),
        detail: `this computer gives no way to check whether Codex could ${blind.map((name) => OPENINGS[name]).join(', ') || 'run a command'}`,
      };
    }

    const open = new Set();
    const unsure = new Set();
    const listed = (names) => Object.keys(OPENINGS).filter((name) => names.has(name)).map((name) => OPENINGS[name]);
    // An opening found so far is the more useful thing to report.
    const stopped = (detail) => (open.size ? { ok: false, open: listed(open) } : { ok: false, detail });
    const setups = [
      ['', undefined],
      [' with the user\'s own Codex settings left out', { ...(env || process.env), CODEX_HOME: emptyHome }],
    ];
    for (const [which, setupEnv] of setups) {
      const held = await attempt(() => started({ command, args: codexSandboxArgs(commandLine, profile), cwd: dir, ...(setupEnv ? { env: setupEnv } : {}) }), free.connected);
      if (!held.ran) return stopped(lastLine(held.stderr) || `Codex did not run the check${which}`);
      for (const name of held.names('open')) open.add(name);
      // A sandbox that ends in an error has not shown anything.
      if (held.code !== 0) return stopped(`Codex's sandbox ended with code ${held.code}${which}`);
      if (!held.own) return stopped(`the check's own commands did not work inside Codex's sandbox${which}`);
      for (const name of held.names('unknown')) unsure.add(name);
    }
    if (open.size) return { ok: false, open: listed(open) };
    if (unsure.size) return { ok: false, unsure: listed(unsure), detail: `it could not be told whether Codex could ${listed(unsure).join(', ')}` };
    return { ok: true };
  } catch (error) {
    return { ok: false, detail: error.message };
  } finally {
    cleanup();
    if (cleanups) cleanups.delete(cleanup);
  }
}
