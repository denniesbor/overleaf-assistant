#!/usr/bin/env node
// One real request to each assistant, sent from the panel in a real Chrome.
//
// Unlike run.js this uses the real `claude` and `codex` and your logins.
// Chrome is started with the bare environment it gets when opened from the
// Dock (no shell PATH), which is the situation the bridge has to cope with:
// it must find Node for Codex and reach the stored sign-in on its own.
//
//   cd e2e && npm install && node real.js

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-real-'));
const profile = path.join(work, 'profile');
fs.mkdirSync(profile);

// The bridge is installed for this throwaway browser profile only.
execFileSync(process.execPath, [path.join(root, 'bridge', 'install.js'), '--no-browsers', '--dir', path.join(profile, 'NativeMessagingHosts')], {
  env: { ...process.env, OVERLEAF_ASSISTANT_HOME: path.join(work, 'support') },
});

const bare = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
for (const name of ['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'SHELL', 'LANG']) {
  if (process.env[name]) bare[name] = process.env[name];
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  pipe: true,
  enableExtensions: true,
  userDataDir: profile,
  env: bare,
  args: ['--no-first-run', '--no-default-browser-check'],
});

let failures = 0;
try {
  const extension = await browser.installExtension(path.join(root, 'extension'));
  const page = await browser.newPage();
  await page.setViewport({ width: 400, height: 780 });
  await page.goto(`chrome-extension://${extension.id}/panel/panel.html`);
  await page.waitForFunction(() => /Connected/.test(document.querySelector('#bridge-status').textContent), { timeout: 15000 });
  console.log(`ok   bridge: ${await page.$eval('#bridge-status', (element) => element.textContent)}`);

  for (const [label, name] of [['Claude', 'Claude'], ['ChatGPT', 'ChatGPT']]) {
    const started = Date.now();
    try {
      await page.evaluate((text) => {
        [...document.querySelectorAll('.provider button')].find((button) => button.textContent === text).click();
      }, label);
      await page.type('#input', 'Reply with exactly these two words and nothing else: bridge works');
      await page.keyboard.press('Enter');
      await page.waitForFunction(
        () => {
          const last = document.querySelector('.msg.assistant:last-child');
          return last && !last.querySelector('.working');
        },
        { timeout: 120000 },
      );
      const reply = await page.$eval('.msg.assistant:last-child', (element) => ({
        who: element.querySelector('.who strong').textContent,
        text: (element.querySelector('.body') || { textContent: '' }).textContent.trim(),
        problem: (element.querySelector('.problem') || { textContent: '' }).textContent.trim(),
      }));
      const ok = reply.who === name && /bridge works/i.test(reply.text) && !reply.problem;
      if (!ok) failures++;
      console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: "${reply.text || reply.problem}" in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    } catch (error) {
      failures++;
      console.log(`FAIL ${label}: ${String(error.message).split('\n')[0]}`);
    }
  }
} finally {
  await browser.close().catch(() => {});
  fs.rmSync(work, { recursive: true, force: true });
}
process.exit(failures ? 1 : 0);
