// Where the bridge keeps its settings, and how it finds the two CLIs.
//
// Chrome starts the host with a minimal PATH, so the installer records the
// absolute paths it found in the user's shell.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOST_NAME = 'com.overleaf_assistant.bridge';
export const HOST_VERSION = '0.1.0';

export function supportDir() {
  if (process.env.OVERLEAF_ASSISTANT_HOME) return process.env.OVERLEAF_ASSISTANT_HOME;
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'overleaf-assistant');
  }
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'overleaf-assistant');
}

export function configPath() {
  return process.env.OVERLEAF_ASSISTANT_CONFIG || path.join(supportDir(), 'config.json');
}

const STANDARD_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];

function isExecutableFile(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

// Looks a command up on a PATH-style list of directories.
export function findOnPath(command, dirs) {
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    if (isExecutableFile(candidate)) return candidate;
  }
  return '';
}

export function searchDirs(extra = []) {
  const home = os.homedir();
  const fromEnv = (process.env.PATH || '').split(path.delimiter);
  const common = [path.join(home, '.local', 'bin'), path.join(home, '.claude', 'local'), path.join(home, 'bin')];
  return unique([...extra, ...fromEnv, ...common, ...STANDARD_DIRS]);
}

function unique(list) {
  return [...new Set(list.filter(Boolean))];
}

// Settings written by install.js are taken as they are: a tool it did not
// find stays unavailable until the installer is run again. Only when there
// are no settings at all (running the host by hand) is PATH searched.
export function loadConfig() {
  let saved = null;
  try {
    saved = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  } catch {
    saved = null;
  }
  if (!saved || typeof saved !== 'object') {
    const dirs = searchDirs();
    return { claude: findOnPath('claude', dirs), codex: findOnPath('codex', dirs), pathDirs: [], allowedOrigins: [] };
  }
  const pick = (file) => (typeof file === 'string' && isExecutableFile(file) ? file : '');
  return {
    claude: pick(saved.claude),
    codex: pick(saved.codex),
    pathDirs: Array.isArray(saved.pathDirs) ? saved.pathDirs.filter((dir) => typeof dir === 'string') : [],
    allowedOrigins: Array.isArray(saved.allowedOrigins) ? saved.allowedOrigins.filter((origin) => typeof origin === 'string') : [],
  };
}

// The environment for the CLIs. Codex is a Node script, so the directory of
// the running Node binary has to be on PATH.
export function childEnv(config) {
  const dirs = unique([
    path.dirname(process.execPath),
    config.claude && path.dirname(config.claude),
    config.codex && path.dirname(config.codex),
    ...config.pathDirs,
    ...STANDARD_DIRS,
  ]);
  return { ...process.env, PATH: dirs.join(path.delimiter), NO_COLOR: '1' };
}
