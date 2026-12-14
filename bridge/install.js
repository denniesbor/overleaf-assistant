#!/usr/bin/env node
// Registers the bridge with Chrome (and other Chromium browsers) so the
// extension can start it.
//
//   node bridge/install.js
//
// `--help` lists the options and changes nothing.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST_NAME, configPath, findOnPath, searchDirs, supportDir } from './config.js';
import { HOST_FILES, browserHostDirs, extensionIdFromKey, hostManifest, parseArgs, validExtensionId, wrapperScript } from './setup.js';

const USAGE = `Usage: node bridge/install.js [options]

Registers the bridge with Chrome and the other Chromium browsers in use on
this computer, so that the extension can start it. A normal install needs no
options.

  --extension-id <id>   allow another extension id (repeatable)
  --dir <folder>        also write the host manifest to this folder (repeatable)
  --no-browsers         only write to the folders given with --dir
  --help                show this and change nothing
`;

const here = path.dirname(fileURLToPath(import.meta.url));

function fail(message) {
  console.error(`\n${message}\n`);
  process.exit(1);
}

// Before anything is written: an option that is not understood stops the
// install, it is not skipped.
let options;
try {
  options = parseArgs(process.argv.slice(2), { flags: ['no-browsers'], values: ['extension-id', 'dir'] });
} catch (error) {
  console.error(`\n${error.message} Nothing was installed.\n\n${USAGE}`);
  process.exit(2);
}
if (options.help) {
  console.log(USAGE);
  process.exit(0);
}

if (process.platform !== 'darwin' && process.platform !== 'linux') {
  fail('The installer supports macOS and Linux. On Windows the host has to be registered in the registry by hand.');
}

// 1. Which extension may connect.
const manifest = JSON.parse(fs.readFileSync(path.join(here, '..', 'extension', 'manifest.json'), 'utf8'));
const extensionIds = [extensionIdFromKey(manifest.key)];
for (const id of options['extension-id'] || []) {
  if (!validExtensionId(id)) fail(`"${id}" is not an extension id. An id is 32 letters from a to p.`);
  if (!extensionIds.includes(id)) extensionIds.push(id);
}

// 2. Where the command line tools are.
const dirs = searchDirs();
const claude = findOnPath('claude', dirs);
const codex = findOnPath('codex', dirs);
if (!claude && !codex) {
  fail('Neither `claude` nor `codex` was found on your PATH. Install at least one of them, then run this again.');
}

// 3. Which browsers to register with. Settled before anything is written, so
// that an install that cannot be completed leaves nothing behind.
const targets = [];
if (!options['no-browsers']) {
  for (const entry of browserHostDirs(process.platform, os.homedir())) {
    if (fs.existsSync(entry.marker)) targets.push(entry);
  }
}
for (const dir of options.dir || []) {
  targets.push({ browser: 'Custom folder', dir: path.resolve(dir) });
}
if (!targets.length) {
  fail('No Chromium browser that has been started on this computer was found. Nothing was installed. Start your browser once, or pass its NativeMessagingHosts folder with --dir.');
}

// 4. A copy of the host, its settings and the launcher script.
const home = supportDir();
const configFile = configPath();
const wrapperPath = path.join(home, 'run-host.sh');
const hostDir = path.join(home, 'host');
fs.mkdirSync(home, { recursive: true, mode: 0o700 });
fs.mkdirSync(path.dirname(configFile), { recursive: true });
fs.rmSync(hostDir, { recursive: true, force: true });
fs.mkdirSync(hostDir, { recursive: true });
for (const file of HOST_FILES) fs.copyFileSync(path.join(here, file), path.join(hostDir, file));
// The host is written as ES modules.
fs.writeFileSync(path.join(hostDir, 'package.json'), `${JSON.stringify({ private: true, type: 'module' }, null, 2)}\n`);
fs.writeFileSync(
  configFile,
  `${JSON.stringify(
    {
      claude,
      codex,
      pathDirs: [path.dirname(process.execPath)],
      allowedOrigins: extensionIds.map((id) => `chrome-extension://${id}/`),
    },
    null,
    2,
  )}\n`,
  { mode: 0o600 },
);
fs.writeFileSync(
  wrapperPath,
  wrapperScript({ nodePath: process.execPath, hostPath: path.join(hostDir, 'host.js'), configFile }),
  { mode: 0o755 },
);
fs.chmodSync(wrapperPath, 0o755);

// 5. The manifest each browser reads.
const body = `${JSON.stringify(hostManifest(wrapperPath, extensionIds), null, 2)}\n`;
const written = [];
for (const target of targets) {
  fs.mkdirSync(target.dir, { recursive: true });
  const file = path.join(target.dir, `${HOST_NAME}.json`);
  fs.writeFileSync(file, body);
  written.push(`  ${target.browser}: ${file}`);
}

console.log(`
Bridge installed.

  Claude Code   ${claude || 'not found (the Claude option will be unavailable)'}
  Codex         ${codex || 'not found (the ChatGPT option will be unavailable)'}
  Installed in  ${home}
  Extension id  ${extensionIds.join(', ')}

Registered with:
${written.join('\n')}

Next, load the extension once:
  1. Open chrome://extensions and turn on Developer mode.
  2. Click "Load unpacked" and choose ${path.join(here, '..', 'extension')}
  3. Open a project on overleaf.com and click the extension's toolbar button.

Run this script again after updating this project or changing Node versions.
`);
