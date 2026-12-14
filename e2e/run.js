#!/usr/bin/env node
// Loads the extension into a real Chrome, opens a stand-in Overleaf project
// with a real CodeMirror editor, and drives the panel end to end: reading the
// file and selection, chatting, applying an edit, stopping, and the setup
// states. Chrome starts the real bridge; only the two command line tools are
// replaced by the stand-in from test/fixtures, so no model is called.
//
//   cd e2e && npm install && node run.js
//
// CHROME_PATH   path to a Chrome or Chromium binary
// KEEP=1        keep the temporary folder for inspection

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { DOCUMENT, startFixture } from './fixture.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const outDir = path.join(here, 'out');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const EXPECTED_ID = 'bjffjfjfgjiahjhamdmbafllmaciglcf';
const HOST_FILE = 'com.overleaf_assistant.bridge.json';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-e2e-'));
const profile = path.join(work, 'profile');
const hostsDir = path.join(profile, 'NativeMessagingHosts');
const logDir = path.join(work, 'log');
const bin = path.join(work, 'bin');
const extensionDir = path.join(work, 'extension');
for (const dir of [profile, logDir, bin, path.join(work, 'home'), outDir]) fs.mkdirSync(dir, { recursive: true });

const results = [];
const pageErrors = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function check(condition, message) {
  if (!condition) throw new Error(message);
}

async function step(name, run) {
  try {
    await run();
    results.push(true);
    console.log(`ok   ${name}`);
  } catch (error) {
    results.push(false);
    console.log(`FAIL ${name}\n       ${String(error.message).split('\n')[0]}`);
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function calls(name) {
  const file = path.join(logDir, `${name}.calls`);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
}

// --- the extension under test, plus permission to reach the stand-in site.
// On a site of their own a person gets this permission by pressing "Allow
// these sites" and then Allow in Chrome's own dialog. A script cannot press
// that dialog, so the permission is written in here instead. That the shipped
// manifest lets Chrome ask at all is checked separately, near the end.
fs.cpSync(path.join(root, 'extension'), extensionDir, { recursive: true });
const manifestFile = path.join(extensionDir, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
manifest.host_permissions.push('http://127.0.0.1/*');
fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));

// --- the bridge, installed for this browser profile only, with stand-in tools
for (const name of ['claude', 'codex']) {
  fs.copyFileSync(path.join(root, 'test', 'fixtures', 'fake-cli.cjs'), path.join(bin, name));
  fs.chmodSync(path.join(bin, name), 0o755);
}
execFileSync(process.execPath, [path.join(root, 'bridge', 'install.js'), '--no-browsers', '--dir', hostsDir], {
  env: {
    ...process.env,
    HOME: path.join(work, 'home'),
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    OVERLEAF_ASSISTANT_HOME: path.join(work, 'support'),
  },
});

const fixture = await startFixture();
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  pipe: true,
  enableExtensions: true,
  userDataDir: profile,
  env: { ...process.env, FAKE_CLI_LOG: logDir },
  args: ['--no-first-run', '--no-default-browser-check'],
});

let extension = null;
let extensionId = '';

async function openProject(pathAndQuery) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1000, height: 700 });
  await page.goto(`${fixture.origin}${pathAndQuery}`);
  if (pathAndQuery.startsWith('/project/')) await page.waitForFunction(() => window.__ready === true, { timeout: 10000 });
  return page;
}

// Opens the panel as a tab bound to the tab whose address contains `part`.
async function openPanel(part) {
  const page = await browser.newPage();
  page.on('pageerror', (error) => pageErrors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') pageErrors.push(`console: ${message.text()}`);
  });
  await page.setViewport({ width: 400, height: 780 });
  await page.goto(`chrome-extension://${extensionId}/panel/panel.html`);
  const tabId = await page.evaluate(async (needle, origin) => {
    await chrome.storage.local.set({ settings: { extraOrigins: [origin] } });
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find((entry) => (entry.url || '').includes(needle));
    return tab ? tab.id : 0;
  }, part, fixture.origin);
  check(tabId, `no tab with ${part}`);
  await page.goto(`chrome-extension://${extensionId}/panel/panel.html?tabId=${tabId}`);
  await page.bringToFront();
  return page;
}

function waitText(page, selector, pattern, timeout = 8000) {
  return page.waitForFunction(
    (target, source) => [...document.querySelectorAll(target)].some((element) => new RegExp(source).test(element.textContent)),
    { timeout },
    selector,
    pattern.source,
  );
}

async function click(page, text) {
  const clicked = await page.evaluate((label) => {
    const button = [...document.querySelectorAll('button')].find((entry) => entry.textContent.trim() === label && !entry.disabled);
    if (button) button.click();
    return Boolean(button);
  }, text);
  check(clicked, `no enabled button "${text}"`);
}

async function ask(page, text) {
  await page.type('#input', text);
  await page.keyboard.press('Enter');
}

const select = (page, text) =>
  page.evaluate((needle) => {
    const doc = window.__view.state.doc.toString();
    const from = doc.indexOf(needle);
    window.__view.dispatch({ selection: { anchor: from, head: from + needle.length } });
  }, text);
const docOf = (page) => page.evaluate(() => window.__view.state.doc.toString());

// Asks for an edit of what is selected and waits until the new reply, not an
// earlier one, offers to apply it.
async function requestEdit(panelPage, line) {
  await waitText(panelPage, '#context .chip', new RegExp(`Selection · line ${line}(?!\\d)`));
  const before = (await panelPage.$$('.msg.assistant')).length;
  await panelPage.type('#input', 'MODE:edit');
  await click(panelPage, 'Improve writing');
  await panelPage.waitForFunction(
    (count) => {
      const replies = document.querySelectorAll('.msg.assistant');
      return replies.length === count + 1 && Boolean(replies[replies.length - 1].querySelector('.code-foot .button.primary'));
    },
    { timeout: 8000 },
    before,
  );
}
const applyLast = (panelPage) => panelPage.$eval('.msg.assistant:last-child .code-foot .button.primary', (button) => button.click());
const shot = (page, name) => page.screenshot({ path: path.join(outDir, `${name}.png`) });

try {
  await step('the extension loads under its fixed id', async () => {
    extension = await browser.installExtension(extensionDir);
    extensionId = extension.id;
    check(extensionId === EXPECTED_ID, `id is ${extensionId}`);
  });

  const project = await openProject('/project/abc123');
  const panel = await openPanel('/project/abc123');

  await step('the toolbar button is set to open the side panel', async () => {
    const behavior = await panel.evaluate(() => chrome.sidePanel.getPanelBehavior());
    check(behavior.openPanelOnActionClick === true, JSON.stringify(behavior));
  });

  await step('the toolbar button opens the real side panel, bound to the active tab', async () => {
    await project.bringToFront();
    await extension.triggerAction(project);
    const address = `chrome-extension://${extensionId}/panel/panel.html`;
    const target = await browser.waitForTarget((entry) => entry.url() === address, { timeout: 8000 });
    const side = await target.asPage();
    await waitText(side, '#context .chip', /main\.tex · 8 lines/);
    await waitText(side, '#bridge-status', /Connected/);
    await panel.bringToFront();
  });

  await step('the panel reads the open file from the main editor, not the small one', async () => {
    await waitText(panel, '#context .chip', /main\.tex · 8 lines/);
  });

  await step('Chrome starts the bridge and both assistants are offered', async () => {
    // Ask Chrome directly first, so a failure here names its cause.
    const answer = await panel.evaluate(
      () =>
        new Promise((resolve) => {
          const port = chrome.runtime.connectNative('com.overleaf_assistant.bridge');
          port.onMessage.addListener((message) => {
            resolve(message.type);
            port.disconnect();
          });
          port.onDisconnect.addListener(() => resolve(chrome.runtime.lastError ? chrome.runtime.lastError.message : 'closed'));
          port.postMessage({ type: 'hello' });
          setTimeout(() => resolve('no answer'), 6000);
        }),
    );
    check(answer === 'hello', `the bridge answered: ${answer}`);
    await panel.waitForFunction(() => [...document.querySelectorAll('#model option')].length > 1, { timeout: 8000 });
    check(!(await panel.$('.card.setup')), 'setup card is showing');
    const disabled = await panel.$$eval('.provider button', (buttons) => buttons.map((button) => button.disabled));
    check(disabled.every((value) => value === false), `providers disabled: ${disabled}`);
    await click(panel, 'ChatGPT');
    await waitText(panel, '#model', /GPT Fake/);
    await click(panel, 'Claude');
    await waitText(panel, '#model', /Sonnet/);
  });

  await step('with nothing selected the file actions are offered', async () => {
    await waitText(panel, '#actions', /Review file.*Check LaTeX.*Explain compile errors.*Summarize/);
    await shot(panel, '1-empty-light');
  });

  await step('a selection in the editor shows up as a chip and switches the actions', async () => {
    await select(project, 'The results shows promise.');
    await waitText(panel, '#context .chip', /Selection · line 5 · 4 words/);
    await waitText(panel, '#actions', /Improve writing.*Fix grammar.*Shorten/);
  });

  await step('a quick action streams a reply and shows the edit as changes', async () => {
    await panel.type('#input', 'MODE:edit');
    await click(panel, 'Improve writing');
    await waitText(panel, '.msg.user .bubble', /Improve writing: MODE:edit/);
    await waitText(panel, '.msg.user .attached', /main\.tex.*Selection, line 5/);
    await waitText(panel, '.code-foot', /Replace selection/);
    const diff = await panel.$eval('.diff', (element) => ({
      removed: [...element.querySelectorAll('.del')].map((node) => node.textContent),
      added: [...element.querySelectorAll('.add')].map((node) => node.textContent),
      text: element.textContent,
    }));
    check(diff.removed.join('|') === 'shows' && diff.added.join('|') === 'show', JSON.stringify(diff));
    await waitText(panel, '.body li', /fixed subject and verb agreement/);
    check(!(await panel.$('.working')), 'still shows as working');
    await shot(panel, '2-edit-light');
  });

  await step('the request went to Claude with the file, the selection and no tools', async () => {
    const call = calls('claude').at(-1);
    check(call.args[call.args.indexOf('--tools') + 1] === '', 'tools flag');
    check(/<file-[0-9a-f]{12} name="main\.tex" lines="8">\n1\| \\documentclass\{article\}/.test(call.input), 'file block');
    check(/<selection-[0-9a-f]{12} lines="5">\nThe results shows promise\.\n<\/selection-/.test(call.input), 'selection block');
    check(call.input.includes('Improve the clarity and flow'), 'action wording');
    check(call.files.length === 0, 'ran in an empty folder');
  });

  await step('Replace selection edits the document in the editor, and only that text', async () => {
    await click(panel, 'Replace selection');
    await waitText(panel, '.code-foot .applied', /Replaced/);
    const doc = await docOf(project);
    check(doc === DOCUMENT.replace('The results shows promise.', 'The results show promise.'), doc);
    const selected = await project.evaluate(() => {
      const range = window.__view.state.selection.main;
      return window.__view.state.doc.sliceString(range.from, range.to);
    });
    check(selected === 'The results show promise.', `selected: ${selected}`);
  });

  await step('the Result tab shows the plain replacement and Insert at cursor adds it', async () => {
    await click(panel, 'Result');
    await waitText(panel, '.code pre', /^The results show promise\.$/);
    await project.evaluate(() => window.__view.dispatch({ selection: { anchor: window.__view.state.doc.length } }));
    await click(panel, 'Insert at cursor');
    await waitText(panel, '.code-foot .applied', /Inserted/);
    check((await docOf(project)).endsWith('\\end{document}The results show promise.'), await docOf(project));
    // Put the document back the way the next steps expect it.
    await project.evaluate((text) => {
      const view = window.__view;
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: 0 } });
    }, DOCUMENT);
  });

  await step('a typed question goes to ChatGPT and its answer is shown', async () => {
    await click(panel, 'ChatGPT');
    await ask(panel, 'What does this file do?');
    await waitText(panel, '.msg.assistant:last-child .body', /Hello from Codex/);
    await waitText(panel, '.msg.assistant:last-child .who', /ChatGPT/);
    const call = calls('codex').filter((entry) => entry.args[0] === 'exec').at(-1);
    check(call.args.includes('default_permissions="overleaf_assistant_locked"') && call.args.includes('--strict-config'), 'permission profile');
    check(!call.args.includes('--sandbox'), 'a sandbox mode would replace the profile');
    check(call.args.includes('shell_tool'), 'shell tool disabled');
    check(call.input.startsWith('You are a writing and LaTeX assistant'), 'instructions lead the prompt');
    check(/<request-[0-9a-f]{12}>\nWhat does this file do\?\n<\/request-/.test(call.input), 'request block');
    check(/<earlier-conversation-[0-9a-f]{12}>/.test(call.input) && call.input.includes('Improve writing: MODE:edit'), 'history');
  });

  await step('compile messages are sent when asked for', async () => {
    await waitText(panel, '#actions', /Explain compile errors/);
    await click(panel, 'Explain compile errors');
    await waitText(panel, '.msg.user:nth-last-child(2) .attached', /2 compile messages$/);
    await waitText(panel, '.msg.assistant:last-child .body', /Hello from Codex/);
    const call = calls('codex').filter((entry) => entry.args[0] === 'exec').at(-1);
    check(
      /<compile-messages-[0-9a-f]{12}>\n\[error\] Undefined control sequence\. \(main\.tex, 7\)\nl\.7 \\fooo\n\n\[info\] Overfull \\hbox \(3\.2pt too wide\) \(main\.tex, 6\)\n<\/compile-messages-/.test(call.input),
      'log block',
    );
    check(!call.input.includes('the whole log') && !call.input.includes('Suggest fix'), 'raw log and buttons are left out');
  });

  await step('Stop ends a running request and the tool behind it', async () => {
    await click(panel, 'Claude');
    await ask(panel, 'MODE:hang');
    await waitText(panel, '.msg.assistant:last-child .body', /partial/);
    check(await panel.$eval('#send', (button) => button.classList.contains('busy')), 'send button is not in its stop state');
    const pid = Number(fs.readFileSync(path.join(logDir, 'claude.pid'), 'utf8'));
    check(alive(pid), 'the tool is not running');
    await panel.click('#send');
    await waitText(panel, '.msg.assistant:last-child .stopped', /Stopped/);
    for (let tries = 0; tries < 80 && alive(pid); tries++) await sleep(50);
    check(!alive(pid), 'the tool is still running');
    check(!(await panel.$eval('#send', (button) => button.classList.contains('busy'))), 'send button is stuck');
  });

  await step('the dark theme renders', async () => {
    await panel.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
    await shot(panel, '3-thread-dark');
    await panel.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  });

  await step('settings are saved and the chat survives reopening the panel', async () => {
    await panel.click('#open-settings');
    await waitText(panel, '#bridge-status', /Connected \(version 0\.1\.0\)\. Claude Code found, Codex found\./);
    await panel.type('#set-instructions', 'Use British spelling.');
    await panel.$eval('#set-instructions', (element) => element.dispatchEvent(new Event('change')));
    await shot(panel, '4-settings-light');
    await panel.click('#close-settings');
    await panel.reload();
    await waitText(panel, '.msg.user .bubble', /Improve writing: MODE:edit/);
    const saved = await panel.evaluate(async () => (await chrome.storage.local.get('settings')).settings.customInstructions);
    check(saved === 'Use British spelling.', `saved: ${saved}`);
    await click(panel, 'Claude');
    await ask(panel, 'check instructions');
    await waitText(panel, '.msg.assistant:last-child .body', /Hello from Claude/);
    const call = calls('claude').at(-1);
    check(call.args[call.args.indexOf('--system-prompt') + 1].includes('Use British spelling.'), 'standing instructions');
  });

  await step('a missing bridge shows the setup note, and Try again recovers', async () => {
    const file = path.join(hostsDir, HOST_FILE);
    fs.renameSync(file, `${file}.off`);
    await panel.click('#open-settings');
    await click(panel, 'Reconnect');
    await panel.click('#close-settings');
    await waitText(panel, '.card.setup', /install the local bridge[\s\S]*node bridge\/install\.js/);
    await shot(panel, '5-setup-light');
    fs.renameSync(`${file}.off`, file);
    await click(panel, 'Try again');
    await panel.waitForFunction(() => !document.querySelector('.card.setup'), { timeout: 8000 });
  });

  await step('new chat clears the thread', async () => {
    await panel.click('#new-chat');
    await waitText(panel, '.empty h1', /Ask about your document/);
    check((await panel.$$('.msg')).length === 0, 'messages remain');
  });

  await step('an older CodeMirror works the same, with its own chat', async () => {
    const oldProject = await openProject('/project/old456?old');
    const oldPanel = await openPanel('/project/old456');
    await waitText(oldPanel, '#context .chip', /main\.tex · 8 lines/);
    await waitText(oldPanel, '.empty h1', /Ask about your document/);
    await select(oldProject, 'The results shows promise.');
    await waitText(oldPanel, '#context .chip', /Selection · line 5/);
    await oldPanel.type('#input', 'MODE:edit');
    await click(oldPanel, 'Fix grammar');
    await waitText(oldPanel, '.code-foot', /Replace selection/);
    await click(oldPanel, 'Replace selection');
    await waitText(oldPanel, '.code-foot .applied', /Replaced/);
    check((await docOf(oldProject)).includes('The results show promise.'), 'document not changed');
    await oldPanel.close();
    await oldProject.close();
  });

  await step('an edit that no longer fits is refused rather than misplaced', async () => {
    await select(project, 'The results shows promise.');
    await requestEdit(panel, 5);
    // The author rewrites the sentence before applying the suggestion.
    await project.evaluate(() => {
      const view = window.__view;
      const from = view.state.doc.toString().indexOf('The results shows promise.');
      view.dispatch({ changes: { from, to: from + 26, insert: 'Completely different now.' } });
    });
    const before = await docOf(project);
    await applyLast(panel);
    await waitText(panel, '#notice', /has been changed since this edit was written/);
    check((await docOf(project)) === before, 'the document was changed');
  });

  const resetDocument = (page, text = DOCUMENT) =>
    page.evaluate((value) => {
      const view = window.__view;
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value }, selection: { anchor: 0 } });
    }, text);

  await step('an edit is not moved to another passage that reads the same', async () => {
    const sentence = 'The results shows promise.';
    const twice = DOCUMENT.replace('\\fooo', `${sentence}\n\\fooo`);
    await resetDocument(project, twice);
    await select(project, sentence); // the first of the two
    await requestEdit(panel, 5);
    // The author rewrites the selected sentence. Its twin two lines down stays.
    await project.evaluate((text) => {
      const view = window.__view;
      const from = view.state.doc.toString().indexOf(text);
      view.dispatch({ changes: { from, to: from + text.length, insert: 'Completely different now.' } });
    }, sentence);
    const before = await docOf(project);
    check(before.includes(sentence), 'the twin is gone');
    await applyLast(panel);
    await waitText(panel, '#notice', /has been changed since this edit was written/);
    check((await docOf(project)) === before, 'the twin was changed');
    await resetDocument(project);
  });

  await step('among rows that read the same, the selected one is replaced after a row above it is removed', async () => {
    const row = '0 & 0 & 0 \\\\\n';
    await resetDocument(project, row.repeat(12));
    // The sixth row.
    await project.evaluate((from, to) => window.__view.dispatch({ selection: { anchor: from, head: to } }), row.length * 5, row.length * 5 + 9);
    await requestEdit(panel, 6);
    // Meanwhile the first row is removed, and a line is added at the end.
    await project.evaluate((length) => {
      const view = window.__view;
      view.dispatch({ changes: { from: 0, to: length, insert: '' } });
      view.dispatch({ changes: { from: view.state.doc.length, insert: 'A closing line.\n' } });
    }, row.length);
    await applyLast(panel);
    await waitText(panel, '.msg.assistant:last-child .code-foot .applied', /Replaced/);
    const rows = (await docOf(project)).split('\n');
    const changed = rows.map((line, index) => (line.startsWith('The results show promise.') ? index : -1)).filter((index) => index >= 0);
    // It was the sixth of twelve and is now the fifth of eleven.
    check(rows.length === 13 && changed.length === 1 && changed[0] === 4, `${rows.length} lines, changed: ${changed.join(', ')}`);
    await resetDocument(project);
  });

  await step('when the changes could not be followed, an edit is applied only to a file that is exactly as it was', async () => {
    const sentence = 'The results shows promise.';
    // The page is reloaded: a new editor, holding the file as it was.
    await select(project, sentence);
    await requestEdit(panel, 5);
    await project.reload();
    await project.waitForFunction(() => window.__ready === true);
    await waitText(panel, '#context .chip', /main\.tex · 8 lines/);
    await applyLast(panel);
    await waitText(panel, '.msg.assistant:last-child .code-foot .applied', /Replaced/);
    check((await docOf(project)) === DOCUMENT.replace(sentence, 'The results show promise.'), await docOf(project));

    // The file is opened again and has a line more at the top. The sentence
    // is still there, but nothing says it is the one that was selected.
    await resetDocument(project);
    await select(project, sentence);
    await requestEdit(panel, 5);
    const reopened = `% a new first line\n${DOCUMENT}`;
    await project.evaluate((text) => window.__reopen(text), reopened);
    await applyLast(panel);
    await waitText(panel, '#notice', /could not be followed/);
    check((await docOf(project)) === reopened, 'the document was changed');
    await resetDocument(project);
  });

  await step('an edit is not applied to another file of the same name with the same text', async () => {
    await select(project, 'The results shows promise.');
    await requestEdit(panel, 5);
    // drafts/main.tex is opened. The stand-in leaves the same text in the editor.
    await project.evaluate(() => window.__openFile('doc2twin'));
    const apply = () => applyLast(panel);
    await apply();
    await waitText(panel, '#notice', /written for main\.tex\. Open that file/);
    check((await docOf(project)) === DOCUMENT, 'the other file was changed');
    // Back in the file it was written for, it applies.
    await project.evaluate(() => window.__openFile('doc1main'));
    await apply();
    await waitText(panel, '.msg.assistant:last-child .code-foot .applied', /Replaced/);
    check((await docOf(project)).includes('The results show promise.'), 'the edit was not applied');
    await resetDocument(project);
  });

  await step('with sending the file switched off, nothing of the file is sent and the file actions are unavailable', async () => {
    await waitText(panel, '#actions', /Review file/);
    await panel.click('#context button.chip');
    await panel.waitForFunction(() => document.querySelector('#context button.chip').classList.contains('off'));
    const actions = () => panel.$$eval('#actions button', (buttons) => Object.fromEntries(buttons.map((button) => [button.textContent, button.disabled])));
    const off = await actions();
    check(off['Review file'] && off['Check LaTeX'] && off['Summarize'], `file actions stay usable: ${JSON.stringify(off)}`);
    check(off['Explain compile errors'] === false, 'the compile messages action is unavailable');

    const sent = calls('claude').length;
    await click(panel, 'Claude');
    await ask(panel, 'What is this about?');
    await waitText(panel, '.msg.assistant:last-child .body', /Hello from Claude/);
    check(calls('claude').length === sent + 1, 'no request was made');
    const question = calls('claude').at(-1).input;
    check(!/<file-[0-9a-f]{12}/.test(question) && !question.includes('\\documentclass'), 'the file was sent with a question');
    check(question.includes('The file itself is not included with this request.'), 'the model is not told the file is missing');
    check((await panel.$eval('.msg.user:nth-last-child(2)', (node) => node.querySelector('.attached'))) === null, 'the message claims an attachment');

    // A selection is still sent, on its own.
    await select(project, 'The results shows promise.');
    await waitText(panel, '#actions', /Improve writing/);
    await click(panel, 'Improve writing');
    await waitText(panel, '.msg.user:nth-last-child(2) .attached', /^Selection, line 5$/);
    await waitText(panel, '.msg.assistant:last-child .body', /Hello from Claude/);
    const edit = calls('claude').at(-1).input;
    check(/<selection-[0-9a-f]{12} lines="5">\nThe results shows promise\./.test(edit), 'the selection was not sent');
    check(!/<file-[0-9a-f]{12}/.test(edit) && !edit.includes('\\documentclass'), 'the file was sent with a selection');

    // Switched back on, the file actions work and send the file.
    await resetDocument(project);
    await waitText(panel, '#actions', /Review file/);
    await panel.click('#context button.chip');
    await panel.waitForFunction(() => document.querySelector('#context button.chip').classList.contains('on'));
    const on = await actions();
    check(Object.values(on).every((disabled) => disabled === false), `actions stay off: ${JSON.stringify(on)}`);
    await click(panel, 'Summarize');
    await waitText(panel, '.msg.user:nth-last-child(2) .attached', /main\.tex/);
    await waitText(panel, '.msg.assistant:last-child .body', /Hello from Claude/);
    check(/<file-[0-9a-f]{12} name="main\.tex"/.test(calls('claude').at(-1).input), 'the file was not sent');
  });

  await step('a request still being prepared is dropped when the tab moves to another project', async () => {
    const moving = await openProject('/project/sw111');
    const movingPanel = await openPanel('/project/sw111');
    await waitText(movingPanel, '#context .chip', /main\.tex · 8 lines/);
    await movingPanel.waitForFunction(() => document.querySelector('#bridge-status').textContent.includes('Connected'));
    // Reading the file takes a while, as it can on a slow page.
    await movingPanel.evaluate(() => {
      const real = chrome.scripting.executeScript.bind(chrome.scripting);
      window.__slowReads = 0;
      chrome.scripting.executeScript = async (details) => {
        if (details.args && details.args[1] && details.args[1].includeDoc) {
          window.__slowReads += 1;
          await new Promise((resolve) => setTimeout(resolve, 1200));
        }
        return real(details);
      };
    });
    const sent = calls('claude').length;
    await ask(movingPanel, 'a question about the first project');
    await movingPanel.waitForFunction(() => window.__slowReads === 1);
    await moving.goto(`${fixture.origin}/project/sw222`);
    await moving.waitForFunction(() => window.__ready === true);
    await waitText(movingPanel, '#context .chip', /main\.tex · 8 lines/);
    await sleep(2200);
    check(calls('claude').length === sent, 'the request was sent after the project changed');
    check((await movingPanel.$$('.msg')).length === 0, 'the other project shows the message');
    const stored = await movingPanel.evaluate(async () => {
      const all = await chrome.storage.session.get(null);
      return Object.entries(all).filter(([key, value]) => /sw111|sw222/.test(key) && value.length).map(([key]) => key);
    });
    check(stored.length === 0, `saved under ${stored.join(', ')}`);
    // The panel is not stuck: the same question can be asked of the new project.
    await movingPanel.evaluate(() => (document.querySelector('#input').value = ''));
    await ask(movingPanel, 'a question about the second project');
    await waitText(movingPanel, '.msg.assistant:last-child .body', /Hello from Claude/);
    const saved = await movingPanel.evaluate(async () => Object.keys(await chrome.storage.session.get(null)).filter((key) => /sw222/.test(key)));
    check(saved.length === 1, 'the chat was not saved under the project it belongs to');
    await movingPanel.close();
    await moving.close();
  });

  await step('a saved chat that loads late does not replace the chat of the project now open', async () => {
    const hopping = await openProject('/project/st111');
    const hoppingPanel = await openPanel('/project/st111');
    await waitText(hoppingPanel, '#context .chip', /main\.tex · 8 lines/);
    await hoppingPanel.evaluate(async (origin) => {
      const message = (text) => [{ id: text, role: 'user', text, action: '', attached: [] }];
      await chrome.storage.session.set({
        [`chat:${origin}/project/st222`]: message('saved in the second project'),
        [`chat:${origin}/project/st333`]: message('saved in the third project'),
      });
      // The second project's chat takes long to come back from storage.
      const real = chrome.storage.session.get.bind(chrome.storage.session);
      chrome.storage.session.get = async (key) => {
        if (typeof key === 'string' && key.endsWith('/st222')) await new Promise((resolve) => setTimeout(resolve, 1500));
        return real(key);
      };
    }, fixture.origin);
    await hopping.goto(`${fixture.origin}/project/st222`);
    await sleep(300);
    await hopping.goto(`${fixture.origin}/project/st333`);
    await waitText(hoppingPanel, '.msg.user .bubble', /saved in the third project/);
    await sleep(2000);
    const shown = await hoppingPanel.$$eval('.msg.user .bubble', (nodes) => nodes.map((node) => node.textContent));
    check(shown.length === 1 && shown[0] === 'saved in the third project', `shows: ${shown.join(' | ')}`);
    await ask(hoppingPanel, 'hello');
    await waitText(hoppingPanel, '.msg.assistant:last-child .body', /Hello from Claude/);
    const stored = await hoppingPanel.evaluate(async (origin) => {
      const all = await chrome.storage.session.get(null);
      return { second: all[`chat:${origin}/project/st222`].length, third: all[`chat:${origin}/project/st333`].length };
    }, fixture.origin);
    check(stored.second === 1 && stored.third === 3, `saved: ${JSON.stringify(stored)}`);
    await hoppingPanel.close();
    await hopping.close();
  });

  await step('New chat while a saved chat is still being read starts an empty chat that works', async () => {
    const fresh = await openProject('/project/nc111');
    const freshPanel = await openPanel('/project/nc111');
    await waitText(freshPanel, '#context .chip', /main\.tex · 8 lines/);
    await freshPanel.waitForFunction(() => document.querySelector('#bridge-status').textContent.includes('Connected'));
    await freshPanel.evaluate(async (origin) => {
      await chrome.storage.session.set({
        [`chat:${origin}/project/nc222`]: [{ id: 'old', role: 'user', text: 'saved earlier', action: '', attached: [] }],
      });
      const real = chrome.storage.session.get.bind(chrome.storage.session);
      window.__slowLoads = 0;
      chrome.storage.session.get = async (key) => {
        if (typeof key === 'string' && key.endsWith('/nc222')) {
          window.__slowLoads += 1;
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
        return real(key);
      };
    }, fixture.origin);
    await fresh.goto(`${fixture.origin}/project/nc222`);
    await fresh.waitForFunction(() => window.__ready === true);
    await freshPanel.waitForFunction(() => window.__slowLoads === 1);
    // The saved chat has not come back yet.
    await freshPanel.click('#new-chat');
    const sent = calls('claude').length;
    await ask(freshPanel, 'hello after new chat');
    await waitText(freshPanel, '.msg.assistant:last-child .body', /Hello from Claude/);
    check(calls('claude').length === sent + 1, 'no request was made');
    // By now it has, and must not turn up in the new chat or replace it.
    await sleep(2000);
    const shown = await freshPanel.$$eval('.msg.user .bubble', (nodes) => nodes.map((node) => node.textContent));
    check(shown.length === 1 && shown[0] === 'hello after new chat', `shows: ${shown.join(' | ')}`);
    const stored = await freshPanel.evaluate(
      async (origin) => (await chrome.storage.session.get(null))[`chat:${origin}/project/nc222`].map((message) => message.text),
      fixture.origin,
    );
    check(stored.length === 2 && stored[0] === 'hello after new chat', `saved: ${JSON.stringify(stored)}`);
    await freshPanel.close();
    await fresh.close();
  });

  await step('a read-only file is left alone', async () => {
    const readOnly = await openProject('/project/ro789?readonly');
    const readOnlyPanel = await openPanel('/project/ro789');
    await select(readOnly, 'The results shows promise.');
    await waitText(readOnlyPanel, '#context .chip', /Selection · line 5/);
    await readOnlyPanel.type('#input', 'MODE:edit');
    await click(readOnlyPanel, 'Improve writing');
    await waitText(readOnlyPanel, '.code-foot', /Replace selection/);
    await click(readOnlyPanel, 'Replace selection');
    await waitText(readOnlyPanel, '#notice', /read-only/);
    check((await docOf(readOnly)) === DOCUMENT, 'the document was changed');
    await readOnlyPanel.close();
    await readOnly.close();
  });

  // ---- edit lists: exact replacements, checked and made by the panel itself

  const EDIT_LIST = [
    'Edit only main.tex in this project. Replace each text once.',
    '',
    '[01]', 'REPLACE', '\\begin{document}', 'WITH', '\\begin{document}', '\\setlength{\\emergencystretch}{9em}', 'END',
    '',
    '[02]', 'REPLACE', 'The results shows promise.', 'WITH', 'The results show promise.', '', 'A second paragraph follows.', 'END',
    '',
    '[03]', 'REPLACE', 'This sentence is not in the file.', 'WITH', 'Nor is this one.', 'END',
    '',
    '[04]', 'REPLACE', 'smith2020', 'WITH', 'smith2021', 'END',
    '',
    '[05]', 'REPLACE', 'document', 'WITH', 'paper', 'END',
    '',
    '[06]', 'REPLACE', '\\fooo', 'WITH', '\\end{document}', 'END',
  ].join('\n');
  const LISTED = DOCUMENT.replace('\\begin{document}', '\\begin{document}\n\\setlength{\\emergencystretch}{9em}')
    .replace('The results shows promise.', 'The results show promise.\n\nA second paragraph follows.')
    .replace('smith2020', 'smith2021');
  // A list is pasted, not typed: Enter in the box would send it line by line.
  const sendList = async (panelPage, text) => {
    await panelPage.evaluate((value) => {
      const input = document.querySelector('#input');
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, text);
    await panelPage.focus('#input');
    await panelPage.keyboard.press('Enter');
  };
  const rowStates = (panelPage) =>
    panelPage.$$eval('.msg.assistant:last-child .edit', (rows) => rows.map((row) => `${row.querySelector('.number').textContent} ${row.querySelector('.state').textContent}`));
  const modelCalls = () => calls('claude').length + calls('codex').filter((entry) => entry.args[0] === 'exec').length;

  const listProject = await openProject('/project/list321');
  const listPanel = await openPanel('/project/list321');

  await step('a pasted edit list is checked against the open file and shown for review, without a model', async () => {
    await waitText(listPanel, '#context .chip', /main\.tex · 8 lines/);
    const asked = modelCalls();
    await sendList(listPanel, EDIT_LIST);
    await waitText(
      listPanel,
      '.editlist .summary',
      /^6 edits for main\.tex: 3 ready to make, 1 already in the file\. Left alone \(not found: 03; found more than once: 05\)\.$/,
    );
    const rows = await rowStates(listPanel);
    check(
      JSON.stringify(rows) === JSON.stringify(['01 Ready', '02 Ready', '03 Not found', '04 Ready', '05 Found 3 times', '06 Already in the file']),
      `rows: ${rows.join(' | ')}`,
    );
    check((await listPanel.$eval('.msg.user:nth-last-child(2) .bubble', (node) => node.textContent)) === 'Edit list, 6 edits', 'the list is not summed up in the thread');
    check((await listPanel.$eval('#input', (input) => input.value)) === '', 'the box was not cleared');
    // A row opens to show its change.
    await listPanel.$eval('.msg.assistant:last-child .edit:nth-child(2) summary', (summary) => summary.click());
    await waitText(listPanel, '.edit:nth-child(2) .diff .add', /show/);
    check((await docOf(listProject)) === DOCUMENT, 'checking the list changed the document');
    await sleep(300);
    check(modelCalls() === asked, 'a model was asked');
    await shot(listPanel, '11-edit-list');
  });

  await step('the ready edits of a list are made exactly as written, and the rest are left alone', async () => {
    await click(listPanel, 'Make 3 replacements');
    await waitText(listPanel, '.editlist .applied', /^3 replacements made\. Undo from the editor takes them back in one step\.$/);
    const text = await docOf(listProject);
    check(text === LISTED, `document: ${JSON.stringify(text)}`);
    await waitText(listPanel, '.editlist .summary', /^6 edits for main\.tex: 3 replacements made, 1 already in the file\. Left alone/);
    const rows = await rowStates(listPanel);
    check(rows[0] === '01 Replaced' && rows[1] === '02 Replaced' && rows[3] === '04 Replaced', `rows: ${rows.join(' | ')}`);
    check(!(await listPanel.$('.msg.assistant:last-child .button.primary')), 'the list can be applied a second time');
    // Checked again, the replacements are found to be in the file.
    await click(listPanel, 'Check again');
    await waitText(listPanel, '.editlist .summary', /^6 edits for main\.tex: 4 already in the file\. Left alone/);
    check((await docOf(listProject)) === LISTED, 'checking again changed the document');
    // The same list sent once more offers nothing to do.
    await sendList(listPanel, EDIT_LIST);
    await listPanel.waitForFunction(() => document.querySelectorAll('.editlist').length === 2, { timeout: 8000 });
    check(!(await listPanel.$('.msg.assistant:last-child .button.primary')), 'a list that is already in the file can be applied');
  });

  await step('a list is not applied to a file that changed after it was checked', async () => {
    await sendList(listPanel, ['[1]', 'REPLACE', 'We evaluate on three datasets', 'WITH', 'We evaluate on four datasets', 'END', '[2]', 'REPLACE', '\\section{Introduction}', 'WITH', '\\section{Intro}', 'END'].join('\n'));
    await waitText(listPanel, '.msg.assistant:last-child .summary', /^2 edits for main\.tex: 2 ready to make\.$/);
    // The author changes one of the passages before applying the list.
    await listProject.evaluate(() => {
      const view = window.__view;
      const from = view.state.doc.toString().indexOf('three');
      view.dispatch({ changes: { from, to: from + 5, insert: '3' } });
    });
    const before = await docOf(listProject);
    await click(listPanel, 'Make 2 replacements');
    await waitText(listPanel, '#notice', /has changed since the list was checked, so nothing was replaced/);
    check((await docOf(listProject)) === before, 'part of the list was applied');
    await waitText(listPanel, '.msg.assistant:last-child .summary', /^2 edits for main\.tex: 1 ready to make\. Left alone \(not found: 1\)\.$/);
    // What is left can be made after a look at the new result.
    await click(listPanel, 'Make 1 replacement');
    await waitText(listPanel, '.msg.assistant:last-child .applied', /^1 replacement made\./);
    check((await docOf(listProject)) === before.replace('\\section{Introduction}', '\\section{Intro}'), 'the remaining edit was not made as written');
  });

  await step('a list is applied only to the file it was checked against', async () => {
    await sendList(listPanel, ['[1]', 'REPLACE', '\\fooo', 'WITH', '\\foo', 'END'].join('\n'));
    await waitText(listPanel, '.msg.assistant:last-child .summary', /^1 edit for main\.tex: 1 ready to make\.$/);
    // drafts/main.tex is opened. The stand-in leaves the same text in the editor.
    await listProject.evaluate(() => window.__openFile('doc2twin'));
    const before = await docOf(listProject);
    await click(listPanel, 'Make 1 replacement');
    await waitText(listPanel, '#notice', /checked against main\.tex\. Open that file and try again/);
    check((await docOf(listProject)) === before, 'the other file was changed');
    await listProject.evaluate(() => window.__openFile('doc1main'));
    await click(listPanel, 'Make 1 replacement');
    await waitText(listPanel, '.msg.assistant:last-child .applied', /^1 replacement made\./);
    check((await docOf(listProject)) === before.replace('\\fooo', '\\foo'), 'the edit was not made');
  });

  await step('a list that is not well formed changes nothing, and stays in the box to be mended', async () => {
    const before = await docOf(listProject);
    const count = (await listPanel.$$('.msg')).length;
    // Block 1 is not closed, and block 2 has an empty line under its number:
    // read carelessly, block 2 and its markers would pass for the text that
    // replaces \foo.
    const broken = ['[1]', 'REPLACE', '\\foo', 'WITH', '\\bar', '', '[2]', '', 'REPLACE', 'Intro', 'WITH', 'Opening', 'END'].join('\n');
    await sendList(listPanel, broken);
    await waitText(listPanel, '#notice', /cannot be used as it is: block \[1\] has no END line\. Nothing was changed\./);
    check((await listPanel.$$('.msg')).length === count, 'a message was added');
    check((await listPanel.$eval('#input', (input) => input.value)) === broken, 'the list was taken out of the box');
    check((await docOf(listProject)) === before, 'the document was changed');
    await listPanel.$eval('#input', (input) => {
      input.value = '';
    });
  });

  await step('an edit list stays out of what a model is told, and survives reopening the panel', async () => {
    await ask(listPanel, 'What does this file say?');
    await waitText(listPanel, '.msg.assistant:last-child .body', /\S/);
    const sent = calls('claude').at(-1).input;
    check(!sent.includes('Edit list,'), 'the list was sent to the model as an earlier turn');
    check(sent.includes('What does this file say?'), 'the question was not sent');
    const again = await openPanel('/project/list321');
    await again.waitForFunction(() => document.querySelectorAll('.editlist').length === 4, { timeout: 8000 });
    const first = await again.$$eval('.editlist .summary', (nodes) => nodes[0].textContent);
    check(/^6 edits for main\.tex: 4 already in the file\./.test(first), `the first list came back as: ${first}`);
    await again.close();
  });

  await step('a list for a read-only file can be checked but is not applied', async () => {
    const readOnly = await openProject('/project/ro790?readonly');
    const readOnlyPanel = await openPanel('/project/ro790');
    await waitText(readOnlyPanel, '#context .chip', /main\.tex/);
    await sendList(readOnlyPanel, ['[1]', 'REPLACE', '\\fooo', 'WITH', '\\foo', 'END'].join('\n'));
    await waitText(readOnlyPanel, '.editlist .summary', /^1 edit for main\.tex: 1 ready to make\.$/);
    await click(readOnlyPanel, 'Make 1 replacement');
    await waitText(readOnlyPanel, '#notice', /read-only/);
    check((await docOf(readOnly)) === DOCUMENT, 'the document was changed');
    await readOnlyPanel.close();
    await readOnly.close();
  });

  await listPanel.close();
  await listProject.close();

  await step('a page that is not a project is recognized as such, and chat still works', async () => {
    const other = await openProject('/other');
    const otherPanel = await openPanel('/other');
    await waitText(otherPanel, '#context', /Open a project on Overleaf/);
    check((await otherPanel.$$('#actions button')).length === 0, 'actions are offered');
    await ask(otherPanel, 'hello');
    await waitText(otherPanel, '.msg.assistant:last-child .body', /Hello from Claude/);
    const call = calls('claude').at(-1);
    check(!/<file-/.test(call.input), 'a file was sent');
    await otherPanel.close();
    await other.close();
  });

  await step('under the shipped manifest Chrome asks about an HTTP site instead of refusing it', async () => {
    // A second browser with the extension exactly as shipped.
    const cleanProfile = path.join(work, 'clean-profile');
    fs.mkdirSync(cleanProfile);
    const clean = await puppeteer.launch({
      executablePath: CHROME,
      headless: true,
      pipe: true,
      enableExtensions: true,
      userDataDir: cleanProfile,
      args: ['--no-first-run', '--no-default-browser-check'],
    });
    try {
      const shipped = await clean.installExtension(path.join(root, 'extension'));
      const page = await clean.newPage();
      await page.setViewport({ width: 400, height: 780 });
      await page.goto(`chrome-extension://${shipped.id}/panel/panel.html`);
      await page.waitForSelector('#open-settings');
      // What Chrome does with a request the manifest does not cover.
      await page.evaluate(() => {
        const button = document.createElement('button');
        button.id = 'probe';
        button.style.cssText = 'position:fixed;top:0;left:0;z-index:9999;width:60px;height:24px';
        button.addEventListener('click', () => {
          chrome.permissions.request({ origins: ['ftp://files.example.edu/*'] }).then(
            (granted) => (window.__probe = `resolved ${granted}`),
            (error) => (window.__probe = error.message),
          );
        });
        document.body.append(button);
      });
      await page.click('#probe');
      await page.waitForFunction(() => typeof window.__probe === 'string', { timeout: 5000 });
      const refused = await page.evaluate(() => window.__probe);
      check(/Only permissions specified in the manifest/.test(refused), `an uncovered request gave: ${refused}`);
      await page.$eval('#probe', (button) => button.remove());

      // The real control, with a plain HTTP site as a self-hosted Overleaf often is.
      await page.click('#open-settings');
      await page.type('#set-origins', 'http://127.0.0.1:8080');
      await page.click('#grant-origins');
      await sleep(2500);
      const state = await page.evaluate(async () => ({
        notice: document.querySelector('#notice').hidden ? '' : document.querySelector('#notice').textContent,
        saved: ((await chrome.storage.local.get('settings')).settings || {}).extraOrigins || [],
        granted: await chrome.permissions.contains({ origins: ['http://127.0.0.1/*'] }),
      }));
      // Chrome is now showing its own dialog and waiting for an answer: the
      // request was neither refused outright nor granted without asking.
      check(!/not allowed/.test(state.notice), `refused at once: ${state.notice}`);
      check(state.saved.length === 0 && state.granted === false, `granted without asking: ${JSON.stringify(state)}`);
    } finally {
      await clean.close().catch(() => {});
    }
  });

  await step('the panel logged no errors', async () => {
    check(pageErrors.length === 0, pageErrors.join(' | '));
  });
} finally {
  await browser.close().catch(() => {});
  fixture.close();
  if (process.env.KEEP) console.log(`kept ${work}`);
  else fs.rmSync(work, { recursive: true, force: true });
}

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed} of ${results.length} steps passed. Screenshots are in ${outDir}`);
process.exit(failed ? 1 : 0);
