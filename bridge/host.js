#!/usr/bin/env node
// Native messaging host for the Overleaf assistant extension.
//
// Chrome starts this process when the side panel opens and closes its stdin
// when the panel goes away. Messages in both directions are JSON:
//
//   panel -> host   {type:'hello'}
//                   {type:'models', id}
//                   {type:'chat', id, provider, model?, effort?, system, prompt}
//                   {type:'cancel', id}
//   host -> panel   {type:'hello', version, providers}
//                   {type:'models', id, claude, codex}
//                   {type:'status'|'delta', id, text}
//                   {type:'done', id, usage}
//                   {type:'error', id?, code?, message, hint?}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encodeFrame, FrameDecoder } from './framing.js';
import { HOST_VERSION, configPath, loadConfig, childEnv } from './config.js';
import {
  CLAUDE_MODELS,
  CLAUDE_EFFORTS,
  ClaudeStream,
  CodexStream,
  checkCodexConfinement,
  claudeArgs,
  codexArgs,
  readCodexFeatures,
  readCodexModels,
  runCli,
  runHelper,
  validEffort,
  validModel,
} from './providers.js';

// stdout carries the protocol, so nothing else may ever be printed there.
console.log = (...parts) => console.error(...parts);

const MAX_SYSTEM_CHARS = 20000;
const MAX_PROMPT_CHARS = 2000000;
const MAX_ACTIVE = 4;
const MAX_PROCESSES = 8;
const DELTA_CHUNK_CHARS = 100000;

const config = loadConfig();
const env = childEnv(config);
// Requests that have not been answered yet, by id.
const active = new Map();
// Every process this host has started that is still running: the CLIs, and
// the short commands that ask Codex about itself. A process can outlive its
// request: it may answer and stay around, or be slow to stop after a cancel.
const processes = new Set();
// What to remove if the host has to leave while a check of Codex is under way.
const cleanups = new Set();
let workDir = '';
let closing = false;

// Starts a short command that is listed in `processes` while it runs, and
// never once the host has begun to close.
function helper(options) {
  if (closing) return Promise.reject(new Error('The assistant is closing.'));
  return runHelper({ env, registry: processes, ...options });
}

// Shares one run of `task` between everyone who asks while it is under way.
// With `keep`, a result is also kept for everyone who asks later.
function shared(task, keep) {
  let pending = null;
  let kept = null;
  return () => {
    if (kept) return Promise.resolve(kept.value);
    if (!pending) {
      pending = task().then(
        (value) => {
          pending = null;
          if (keep) kept = { value };
          return value;
        },
        (error) => {
          pending = null;
          throw error;
        },
      );
    }
    return pending;
  };
}

const codexFeatures = shared(() => readCodexFeatures(config.codex, helper), true);
const codexModels = shared(() => readCodexModels(config.codex, helper), true);
// Not kept: managed settings can change while the panel is open, so this is
// asked again before every request.
const codexConfinement = shared(
  () => checkCodexConfinement({ command: config.codex, run: helper, env, settingsDir: path.dirname(configPath()), cleanups }),
  false,
);

class RefusedError extends Error {
  constructor(code, message, hint) {
    super(message);
    this.code = code;
    this.hint = hint;
  }
}

const MANAGED_HINT =
  'This happens when Codex settings managed by an organisation replace the restrictions the assistant sets. ChatGPT cannot be used through the assistant on this computer while they do; Claude is not affected.';

// Refuses to go on unless a command started by Codex can do nothing here.
async function requireCodexConfined() {
  const result = await codexConfinement();
  if (result.ok) return;
  if (result.open) {
    throw new RefusedError('codex_not_confined', `Codex is not held to the limits the assistant sets for it: here it could ${result.open.join(', ')}. It was not used.`, MANAGED_HINT);
  }
  let hint = hintFor('codex', result.detail) || CODEX_UPDATE_HINT;
  if (/requirements|allowed_permission_profiles|managed/i.test(result.detail)) hint = MANAGED_HINT;
  if (result.blind || result.unsure) {
    const tools = result.blind && result.blind.includes('connect to the network') ? 'It tests the network with `bash` or `curl`; installing one of them may be all that is missing. ' : '';
    hint = `Without that check ChatGPT is not used through the assistant on this computer. ${tools}Claude is not affected.`;
  }
  throw new RefusedError('codex_not_confined', `Could not confirm that Codex is kept away from this computer's files and network (${result.detail}). It was not used.`, hint);
}

// Chrome passes the calling extension's origin as an argument. The manifest
// already restricts who may connect; this is a second check.
const callerOrigin = process.argv.slice(2).find((arg) => arg.startsWith('chrome-extension://'));
if (callerOrigin && config.allowedOrigins.length && !config.allowedOrigins.includes(callerOrigin)) {
  console.error(`Refusing connection from ${callerOrigin}.`);
  process.exit(1);
}

function send(message) {
  try {
    process.stdout.write(encodeFrame(message));
  } catch (error) {
    console.error('Could not send a message:', error.message);
  }
}

function emptyWorkDir() {
  if (!workDir) workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'overleaf-assistant-'));
  return workDir;
}

const CODEX_UPDATE_HINT =
  'This version of Codex does not accept the restrictions the assistant runs it under, so it was not used. Update Codex (`npm install -g @openai/codex`) and try again.';

function hintFor(provider, message) {
  const text = String(message || '');
  if (/log ?in|logged in|api key|unauthori[sz]ed|authenticat|401/i.test(text)) {
    return provider === 'claude'
      ? 'Open a terminal, run `claude` and sign in, then try again.'
      : 'Open a terminal, run `codex login` and sign in, then try again.';
  }
  if (/rate limit|usage limit|quota|429/i.test(text)) {
    return 'Your plan limit for this model was reached. Try the other assistant or wait for the limit to reset.';
  }
  if (provider === 'codex' && /disallowed by requirements|managed setting/i.test(text)) return MANAGED_HINT;
  if (provider === 'codex' && /strict-config|default_permissions|permission-profile|permissions\.|unknown (configuration|field|key)|unexpected argument/i.test(text)) {
    return CODEX_UPDATE_HINT;
  }
  return '';
}

function providerInfo() {
  return {
    claude: { available: Boolean(config.claude) },
    codex: { available: Boolean(config.codex) },
  };
}

async function handleModels(message) {
  let codex = [];
  if (config.codex) {
    try {
      codex = await codexModels();
    } catch (error) {
      console.error('Could not list Codex models:', error.message);
    }
  }
  send({
    type: 'models',
    id: message.id,
    claude: { models: config.claude ? CLAUDE_MODELS : [], efforts: CLAUDE_EFFORTS },
    codex: { models: codex },
  });
}

function validateChat(message) {
  if (typeof message.id !== 'string' || !message.id || message.id.length > 64) return 'The request has no id.';
  if (message.provider !== 'claude' && message.provider !== 'codex') return 'Unknown assistant.';
  if (typeof message.system !== 'string' || !message.system.trim() || message.system.length > MAX_SYSTEM_CHARS) {
    return 'The instructions are missing or too long.';
  }
  // The instructions are passed to Claude Code as an argument value.
  if (message.system.startsWith('-')) return 'The instructions are not valid.';
  if (typeof message.prompt !== 'string' || !message.prompt.trim()) return 'The request is empty.';
  if (message.prompt.length > MAX_PROMPT_CHARS) return 'The request is too long. Include less of the file.';
  if (message.model && !validModel(message.model)) return 'The model name is not valid.';
  if (message.effort && !validEffort(message.effort)) return 'The effort level is not valid.';
  if (active.has(message.id)) return 'A request with this id is already running.';
  if (active.size >= MAX_ACTIVE || processes.size >= MAX_PROCESSES) return 'Too many requests are running. Wait for one to finish.';
  return '';
}

async function handleChat(message) {
  const problem = validateChat(message);
  if (problem) {
    send({ type: 'error', id: typeof message.id === 'string' ? message.id : undefined, code: 'bad_request', message: problem });
    return;
  }
  const { id, provider } = message;
  const command = config[provider];
  if (!command) {
    const name = provider === 'claude' ? 'Claude Code' : 'Codex';
    send({
      type: 'error',
      id,
      code: 'cli_missing',
      message: `The ${name} command line tool was not found on this computer.`,
      hint: 'Install it, then run `node bridge/install.js` again.',
    });
    return;
  }

  // Reserve the id before any await so that cancel and duplicate checks work.
  const entry = { cancelled: false, handle: null };
  active.set(id, entry);

  let args;
  let stream;
  let input;
  try {
    const cwd = emptyWorkDir();
    if (provider === 'claude') {
      args = claudeArgs({ system: message.system, model: message.model, effort: message.effort });
      stream = new ClaudeStream();
      input = message.prompt;
    } else {
      const features = await codexFeatures();
      if (entry.cancelled) return;
      await requireCodexConfined();
      args = codexArgs({ cwd, model: message.model, effort: message.effort, features });
      stream = new CodexStream();
      // Codex has no flag for instructions, so they lead the prompt.
      input = `${message.system}\n\n${message.prompt}`;
    }
    if (entry.cancelled) return;

    let pending = '';
    let flushTimer = null;
    const flush = () => {
      clearTimeout(flushTimer);
      flushTimer = null;
      if (entry.cancelled) pending = '';
      while (pending) {
        send({ type: 'delta', id, text: pending.slice(0, DELTA_CHUNK_CHARS) });
        pending = pending.slice(DELTA_CHUNK_CHARS);
      }
    };

    let handle = null;
    handle = runCli({
      command,
      args,
      input,
      cwd,
      env,
      stream,
      onExit() {
        if (handle) processes.delete(handle);
      },
      onEvent(event) {
        if (event.type === 'delta') {
          pending += event.text;
          if (!flushTimer) flushTimer = setTimeout(flush, 40);
          return;
        }
        if (event.type === 'status') {
          send({ type: 'status', id, text: event.text, model: event.model });
          return;
        }
        flush();
        active.delete(id);
        if (event.type === 'done') {
          send({ type: 'done', id, usage: event.usage || {} });
        } else {
          send({
            type: 'error',
            id,
            code: event.code || 'provider_error',
            message: event.message,
            hint: hintFor(provider, event.message),
          });
        }
      },
    });
    entry.handle = handle;
    if (handle.pid) processes.add(handle);
  } catch (error) {
    // A request that was cancelled meanwhile has nothing more to say, and
    // its id may already be in use by the next one.
    if (entry.cancelled) return;
    if (active.get(id) === entry) active.delete(id);
    send({ type: 'error', id, code: error.code || 'provider_error', message: error.message, hint: error.hint || hintFor(provider, error.message) });
  }
}

function handleCancel(message) {
  const entry = active.get(message.id);
  if (!entry) return;
  entry.cancelled = true;
  if (entry.handle) entry.handle.cancel();
  active.delete(message.id);
}

function handle(message) {
  if (closing || !message || typeof message !== 'object') return;
  switch (message.type) {
    case 'hello':
      send({ type: 'hello', version: HOST_VERSION, providers: providerInfo() });
      break;
    case 'models':
      handleModels(message).catch((error) => console.error(error));
      break;
    case 'chat':
      handleChat(message).catch((error) => console.error(error));
      break;
    case 'cancel':
      handleCancel(message);
      break;
    default:
      send({ type: 'error', id: message.id, code: 'bad_request', message: `Unknown message type: ${message.type}` });
  }
}

function shutdown(code = 0) {
  if (closing) return;
  closing = true;
  for (const entry of active.values()) entry.cancelled = true;
  active.clear();
  // Every process, whether or not its request was already answered or
  // cancelled: nothing may be left running once the panel is gone.
  for (const handle of [...processes]) handle.kill();
  for (const tidy of [...cleanups]) {
    try {
      tidy();
    } catch {
      // Left for the system to clean up.
    }
  }
  if (workDir) {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // Left for the system to clean up.
    }
  }
  // Leave once they are seen to be gone, which also lets whatever was waiting
  // on them tidy up after itself, or after a moment at the latest.
  const latest = Date.now() + 1000;
  const leave = () => {
    if (processes.size === 0 || Date.now() >= latest) process.exit(code);
    else setTimeout(leave, 10);
  };
  setTimeout(leave, 10);
}

const decoder = new FrameDecoder();
process.stdin.on('data', (chunk) => {
  let messages;
  try {
    messages = decoder.push(chunk);
  } catch (error) {
    console.error('Bad input from the browser:', error.message);
    shutdown(1);
    return;
  }
  for (const message of messages) handle(message);
});
process.stdin.on('end', () => shutdown(0));
process.stdout.on('error', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));
