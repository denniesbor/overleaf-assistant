#!/usr/bin/env node
// Removes everything install.js wrote.
//
//   node bridge/uninstall.js
//
// `--help` lists the options and changes nothing.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOST_NAME, configPath, supportDir } from './config.js';
import { HOST_FILES, browserHostDirs, parseArgs } from './setup.js';

const USAGE = `Usage: node bridge/uninstall.js [options]

Removes what bridge/install.js wrote: the bridge's entry in each browser's
NativeMessagingHosts folder, and the bridge's own folder with its settings.

  --dir <folder>   also remove the host manifest from this folder (repeatable)
  --no-browsers    only look in the folders given with --dir
  --help           show this and change nothing
`;

// Before anything is removed.
let options;
try {
  options = parseArgs(process.argv.slice(2), { flags: ['no-browsers'], values: ['dir'] });
} catch (error) {
  console.error(`\n${error.message} Nothing was removed.\n\n${USAGE}`);
  process.exit(2);
}
if (options.help) {
  console.log(USAGE);
  process.exit(0);
}

const removed = [];

function remove(file) {
  try {
    fs.unlinkSync(file);
    removed.push(file);
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(`Could not remove ${file}: ${error.message}`);
  }
}

const dirs = options['no-browsers'] ? [] : browserHostDirs(process.platform, os.homedir()).map((entry) => entry.dir);
for (const dir of options.dir || []) dirs.push(path.resolve(dir));
for (const dir of dirs) remove(path.join(dir, `${HOST_NAME}.json`));

const home = supportDir();
remove(configPath());
remove(path.join(home, 'run-host.sh'));
for (const file of [...HOST_FILES, 'package.json']) remove(path.join(home, 'host', file));
for (const dir of [path.join(home, 'host'), home]) {
  try {
    fs.rmdirSync(dir);
  } catch {
    // Not empty or already gone.
  }
}

console.log(removed.length ? `Removed:\n${removed.map((file) => `  ${file}`).join('\n')}` : 'Nothing to remove.');
console.log('To finish, remove the extension itself at chrome://extensions.');
