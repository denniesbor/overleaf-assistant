import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOST_NAME } from '../bridge/config.js';
import { HOST_FILES, browserHostDirs, extensionIdFromKey, hostManifest, parseArgs, validExtensionId, wrapperScript } from '../bridge/setup.js';
import { HOST_NAME as CLIENT_HOST_NAME } from '../extension/lib/bridge-client.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'extension', 'manifest.json'), 'utf8'));

test('the extension id follows from the manifest key', () => {
  const id = extensionIdFromKey(manifest.key);
  assert.equal(id, 'bjffjfjfgjiahjhamdmbafllmaciglcf');
  assert.ok(validExtensionId(id));
  assert.ok(!validExtensionId('not-an-id'));
  assert.ok(!validExtensionId('q'.repeat(32)));
});

test('the extension and the bridge agree on the host name', () => {
  assert.equal(CLIENT_HOST_NAME, HOST_NAME);
  // Chrome only accepts lowercase letters, digits, underscores and dots.
  assert.match(HOST_NAME, /^[a-z0-9_]+(\.[a-z0-9_]+)*$/);
});

test('the manifest asks only for what the panel uses', () => {
  assert.deepEqual(manifest.permissions.sort(), ['nativeMessaging', 'scripting', 'sidePanel', 'storage']);
  assert.deepEqual(manifest.host_permissions, ['https://www.overleaf.com/*']);
  for (const file of [manifest.background.service_worker, manifest.side_panel.default_path, ...Object.values(manifest.icons)]) {
    assert.ok(fs.existsSync(path.join(root, 'extension', file)), file);
  }
});

test('the host manifest names the launcher and the allowed extension', () => {
  assert.deepEqual(hostManifest('/x/run-host.sh', ['a'.repeat(32)]), {
    name: HOST_NAME,
    description: 'Passes requests from the Overleaf assistant extension to the local Claude Code and Codex command line tools.',
    path: '/x/run-host.sh',
    type: 'stdio',
    allowed_origins: [`chrome-extension://${'a'.repeat(32)}/`],
  });
});

test('the launcher survives awkward paths', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "launcher test it's "));
  try {
    const script = path.join(dir, 'echo.js');
    fs.writeFileSync(script, 'console.log(JSON.stringify([process.env.OVERLEAF_ASSISTANT_CONFIG, ...process.argv.slice(2)]));');
    const wrapper = path.join(dir, 'run-host.sh');
    const configFile = path.join(dir, 'config $HOME `x`.json');
    fs.writeFileSync(wrapper, wrapperScript({ nodePath: process.execPath, hostPath: script, configFile }), { mode: 0o755 });
    const output = execFileSync(wrapper, ['chrome-extension://abc/', '--flag'], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(output), [configFile, 'chrome-extension://abc/', '--flag']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('browser folders are listed for macOS and Linux only', () => {
  const mac = browserHostDirs('darwin', '/Users/me');
  assert.ok(mac.some((entry) => entry.dir === '/Users/me/Library/Application Support/Google/Chrome/NativeMessagingHosts'));
  assert.ok(mac.every((entry) => entry.dir === path.join(entry.root, 'NativeMessagingHosts')));
  const linux = browserHostDirs('linux', '/home/me');
  assert.ok(linux.some((entry) => entry.dir === '/home/me/.config/google-chrome/NativeMessagingHosts'));
  assert.deepEqual(browserHostDirs('win32', 'C:\\Users\\me'), []);
});

const OPTIONS = { flags: ['no-browsers'], values: ['dir', 'extension-id'] };

test('command line options', () => {
  assert.deepEqual(parseArgs(['--no-browsers', '--dir', '/a', '--dir=/b', '--extension-id', 'x'], OPTIONS), {
    'no-browsers': true,
    dir: ['/a', '/b'],
    'extension-id': ['x'],
  });
  assert.deepEqual(parseArgs([], OPTIONS), {});
  assert.deepEqual(parseArgs(['--help'], OPTIONS), { help: true });
  assert.deepEqual(parseArgs(['-h', '--no-browsers'], OPTIONS), { help: true, 'no-browsers': true });
});

test('an option that is not understood is an error, not something to skip', () => {
  const wrong = [
    ['--no-browser'], ['--halp'], ['help'], ['-x'], ['--version'], ['--verbose', '--dir', '/a'],
    ['--dir'], ['--dir', '--no-browsers'], ['--dir', '-h'], ['--dir='],
    ['--no-browsers=1'], ['--no-browsers', 'extra'],
  ];
  for (const argv of wrong) {
    assert.throws(() => parseArgs(argv, OPTIONS), /is not an option\.|Unknown option --|needs a value\.|takes no value\./, argv.join(' '));
  }
  // Only what is named is expected.
  assert.throws(() => parseArgs(['--dir', '/a']), /Unknown option --dir\./);
  assert.throws(() => parseArgs(['--dir', '/a'], { flags: ['no-browsers'], values: [] }), /Unknown option --dir\./);
});

test('the list of host files covers everything the host imports', () => {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = fs.readFileSync(path.join(root, 'bridge', file), 'utf8');
    for (const match of source.matchAll(/from '\.\/([^']+)'/g)) visit(match[1]);
  };
  visit('host.js');
  assert.deepEqual([...seen].sort(), [...HOST_FILES].sort());
});

test('install and uninstall write and remove exactly their own files', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-install-'));
  const hostsDir = path.join(home, 'NativeMessagingHosts');
  const support = path.join(home, 'support');
  // A stand-in `claude` first on PATH, so the test does not depend on what is
  // installed. HOME points at the temporary folder so that nothing outside it
  // can be touched.
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\n', { mode: 0o755 });
  const env = { ...process.env, HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH}`, OVERLEAF_ASSISTANT_HOME: support };
  delete env.OVERLEAF_ASSISTANT_CONFIG;
  try {
    const extra = 'c'.repeat(32);
    const out = execFileSync(
      process.execPath,
      [path.join(root, 'bridge', 'install.js'), '--no-browsers', '--dir', hostsDir, '--extension-id', extra],
      { env, encoding: 'utf8' },
    );
    assert.match(out, /Bridge installed/);

    const host = JSON.parse(fs.readFileSync(path.join(hostsDir, `${HOST_NAME}.json`), 'utf8'));
    assert.equal(host.path, path.join(support, 'run-host.sh'));
    assert.deepEqual(host.allowed_origins, [
      'chrome-extension://bjffjfjfgjiahjhamdmbafllmaciglcf/',
      `chrome-extension://${extra}/`,
    ]);
    assert.ok(fs.statSync(host.path).mode & 0o100, 'launcher is executable');

    // The launcher runs a copy of the host kept outside the project folder.
    const launcher = fs.readFileSync(host.path, 'utf8');
    assert.ok(launcher.includes(`'${path.join(support, 'host', 'host.js')}'`), launcher);
    assert.ok(!launcher.includes(root), 'the launcher does not point into the project');
    for (const file of HOST_FILES) {
      assert.equal(
        fs.readFileSync(path.join(support, 'host', file), 'utf8'),
        fs.readFileSync(path.join(root, 'bridge', file), 'utf8'),
        file,
      );
    }
    const hello = execFileSync(process.execPath, ['-e', `
      const { spawn } = require('node:child_process');
      const child = spawn(${JSON.stringify(path.join(support, 'run-host.sh'))}, [], { stdio: ['pipe', 'pipe', 'inherit'] });
      const body = Buffer.from(JSON.stringify({ type: 'hello' }));
      const head = Buffer.alloc(4);
      head.writeUInt32LE(body.length, 0);
      child.stdout.once('data', (data) => { process.stdout.write(data.subarray(4)); child.stdin.end(); });
      child.stdin.write(Buffer.concat([head, body]));
    `], { env, encoding: 'utf8' });
    assert.equal(JSON.parse(hello).type, 'hello', 'the installed copy starts and answers');

    const config = JSON.parse(fs.readFileSync(path.join(support, 'config.json'), 'utf8'));
    assert.deepEqual(config.allowedOrigins, host.allowed_origins);
    assert.equal(config.claude, path.join(bin, 'claude'));
    assert.deepEqual(config.pathDirs, [path.dirname(process.execPath)]);
    assert.equal(fs.statSync(path.join(support, 'config.json')).mode & 0o077, 0, 'settings are private');

    execFileSync(process.execPath, [path.join(root, 'bridge', 'uninstall.js'), '--no-browsers', '--dir', hostsDir], { env, encoding: 'utf8' });
    assert.ok(!fs.existsSync(path.join(hostsDir, `${HOST_NAME}.json`)));
    assert.ok(!fs.existsSync(support));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// A home folder of its own for a run of the installer. HOME points there, so
// nothing outside it can be touched, and a stand-in `claude` comes first on
// PATH, so the run does not depend on what is installed.
function ownHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-install-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\n', { mode: 0o755 });
  const support = path.join(home, 'support');
  const env = { ...process.env, HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH}`, OVERLEAF_ASSISTANT_HOME: support };
  delete env.OVERLEAF_ASSISTANT_CONFIG;
  return { home, support, env };
}

// Every file and folder below `dir`.
function everything(dir) {
  const found = [];
  const walk = (folder) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name);
      found.push(path.relative(dir, file));
      if (entry.isDirectory()) walk(file);
    }
  };
  walk(dir);
  return found.sort();
}

const script = (name, args, env) => spawnSync(process.execPath, [path.join(root, 'bridge', name), ...args], { env, encoding: 'utf8' });
const supported = process.platform === 'darwin' || process.platform === 'linux';

test('asking for help, or an option that is not understood, installs and removes nothing', { skip: !supported }, (t) => {
  const { home, support, env } = ownHome(t);
  // A browser in use, so that an install would have somewhere to write.
  const browser = browserHostDirs(process.platform, home)[0];
  fs.mkdirSync(browser.root, { recursive: true });
  fs.writeFileSync(browser.marker, '{}');
  const before = everything(home);

  for (const args of [['--help'], ['-h'], ['--no-browsers', '--help'], ['--help', '--dir', path.join(home, 'elsewhere')]]) {
    const result = script('install.js', args, env);
    assert.equal(result.status, 0, args.join(' '));
    assert.match(result.stdout, /^Usage: node bridge\/install\.js/);
    assert.deepEqual(everything(home), before, args.join(' '));
  }
  for (const args of [['--halp'], ['--no-browser'], ['help'], ['--version'], ['--dir'], ['--dir', path.join(home, 'elsewhere'), '--oops']]) {
    const result = script('install.js', args, env);
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, /Nothing was installed\./);
    assert.match(result.stderr, /Usage: node bridge\/install\.js/);
    assert.equal(result.stdout, '');
    assert.deepEqual(everything(home), before, args.join(' '));
  }

  // The same run without any of that does install: the above is not luck.
  const done = script('install.js', [], env);
  assert.equal(done.status, 0, done.stderr);
  const registration = path.join(browser.dir, `${HOST_NAME}.json`);
  assert.ok(fs.existsSync(registration));
  assert.ok(fs.existsSync(path.join(support, 'config.json')));
  const installed = everything(home);

  for (const args of [['--help'], ['-h']]) {
    const result = script('uninstall.js', args, env);
    assert.equal(result.status, 0, args.join(' '));
    assert.match(result.stdout, /^Usage: node bridge\/uninstall\.js/);
    assert.deepEqual(everything(home), installed, args.join(' '));
  }
  for (const args of [['--purge'], ['all'], ['--no-browser'], ['--extension-id', 'c'.repeat(32)]]) {
    const result = script('uninstall.js', args, env);
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, /Nothing was removed\./);
    assert.deepEqual(everything(home), installed, args.join(' '));
  }
  assert.equal(script('uninstall.js', [], env).status, 0);
  assert.ok(!fs.existsSync(registration));
  assert.ok(!fs.existsSync(support));
});

test('the bridge is registered only with browsers that have been started', { skip: !supported }, (t) => {
  const { home, support, env } = ownHome(t);
  const [used, unused, absent] = browserHostDirs(process.platform, home);
  fs.mkdirSync(used.root, { recursive: true });
  fs.writeFileSync(used.marker, '{}');
  // What another program's installer leaves behind for a browser that is not
  // on the computer: the folder, and its own entry in it.
  fs.mkdirSync(unused.dir, { recursive: true });
  fs.writeFileSync(path.join(unused.dir, 'com.example.other.json'), '{}');

  const result = script('install.js', [], env);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(path.join(used.dir, `${HOST_NAME}.json`)));
  assert.deepEqual(fs.readdirSync(unused.dir), ['com.example.other.json']);
  assert.ok(!fs.existsSync(absent.root));
  assert.ok(result.stdout.includes(`Registered with:\n  ${used.browser}: ${path.join(used.dir, `${HOST_NAME}.json`)}\n\n`), result.stdout);
  assert.equal(script('uninstall.js', [], env).status, 0);

  // With no browser in use the installer says so and leaves nothing behind.
  fs.rmSync(used.marker);
  const before = everything(home);
  const none = script('install.js', [], env);
  assert.equal(none.status, 1);
  assert.match(none.stderr, /No Chromium browser that has been started on this computer was found\. Nothing was installed\./);
  assert.deepEqual(everything(home), before);
  assert.ok(!fs.existsSync(support));
});
