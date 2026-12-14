// The side panel: chat, context from the Overleaf editor, and applying edits.

import { pageBridge } from '../lib/page.js';
import { BridgeClient } from '../lib/bridge-client.js';
import { ACTIONS, DEFAULT_MAX_FILE_CHARS, buildRequest, clampFileChars } from '../lib/prompt.js';
import { parseBlocks, isFileContent } from '../lib/markdown.js';
import { diffWords, diffStats } from '../lib/diff.js';
import { fitReplacement, sameFile } from '../lib/locate.js';
import { EDIT_STATES, looksLikeEditList, parseEditList, planSummary, problemText } from '../lib/editlist.js';
import { parseOrigins, projectOf } from '../lib/site.js';

const PROVIDERS = {
  claude: { label: 'Claude', tool: 'Claude Code' },
  codex: { label: 'ChatGPT', tool: 'Codex' },
};
const SELECTION_ACTIONS = ['improve', 'proofread', 'shorten', 'formal', 'fixlatex', 'explain'];
const FILE_ACTIONS = ['review', 'lint', 'errors', 'summarize'];
const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_LABELS = { minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };
const MAX_STORED_MESSAGES = 60;
const FILE_OFF_NOTE = 'This needs the open file, and sending the file is switched off. Click the file name above the box to switch it on.';

const DEFAULT_SETTINGS = {
  provider: 'claude',
  models: { claude: '', codex: '' },
  efforts: { claude: '', codex: '' },
  includeFile: true,
  maxFileChars: DEFAULT_MAX_FILE_CHARS,
  customInstructions: '',
  extraOrigins: [],
};

const $ = (selector) => document.querySelector(selector);
const els = {
  thread: $('#thread'),
  notice: $('#notice'),
  context: $('#context'),
  actions: $('#actions'),
  form: $('#form'),
  input: $('#input'),
  model: $('#model'),
  effort: $('#effort'),
  send: $('#send'),
  providers: [...document.querySelectorAll('.provider button')],
  settings: $('#settings'),
  includeFile: $('#set-include-file'),
  maxChars: $('#set-max-chars'),
  instructions: $('#set-instructions'),
  origins: $('#set-origins'),
  bridgeStatus: $('#bridge-status'),
};

const state = {
  settings: structuredClone(DEFAULT_SETTINGS),
  bridge: { status: 'connecting', reason: '', info: null },
  models: null,
  tab: null, // {id, project} for the tab the panel is working with
  windowId: null,
  context: null, // latest editor snapshot without the file text
  projectKey: '', // set by the first syncTab, which also loads the saved chat
  loaded: false, // the saved chat for projectKey has been read
  submitting: false, // a request is being put together
  messages: [],
  active: null, // {handle, reply} while a request is running
  codeView: new Map(), // "messageId:blockIndex" -> 'changes' | 'result'
  stick: true,
};

const bridge = new BridgeClient();
const nodes = new Map();
const forcedTabId = Number(new URLSearchParams(location.search).get('tabId')) || 0;
// Goes up every time the panel turns to another conversation. Work that was
// started for one conversation checks it before touching the thread, so that
// nothing from one project ends up in another.
let epoch = 0;
let syncCount = 0;
let contextSignature = '';
let actionsSignature = '';
let noticeTimer = 0;
let frame = 0;

// ---------------------------------------------------------------- helpers

function h(tag, props, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === false || value === null || value === undefined) continue;
    if (key === 'class') element.className = value;
    else if (key === 'text') element.textContent = value;
    else if (key.startsWith('on')) element.addEventListener(key.slice(2), value);
    else element.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) {
    if (child === false || child === null || child === undefined) continue;
    element.append(child);
  }
  return element;
}

function icon(path) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const shape = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  shape.setAttribute('d', path);
  svg.append(shape);
  return svg;
}

const ICON_FILE = 'M4 1.75h5l3 3v9.5H4zM9 1.75v3h3';
const ICON_SELECTION = 'M3 4h10M3 8h10M3 12h6';

function uid() {
  return crypto.randomUUID();
}

function countWords(text) {
  return (String(text).match(/[\p{L}\p{N}]+/gu) || []).length;
}

function lineRange(from, to) {
  return from === to ? `line ${from}` : `lines ${from}–${to}`;
}

function notice(text, kind = 'info', ms = 7000) {
  clearTimeout(noticeTimer);
  els.notice.textContent = text;
  els.notice.className = kind === 'warn' ? 'notice warn' : 'notice';
  els.notice.hidden = false;
  noticeTimer = setTimeout(() => {
    els.notice.hidden = true;
  }, ms);
}

function scrollToEnd() {
  els.thread.scrollTop = els.thread.scrollHeight;
}

// ---------------------------------------------------------------- settings

async function loadSettings() {
  const stored = (await chrome.storage.local.get('settings')).settings || {};
  state.settings = {
    ...structuredClone(DEFAULT_SETTINGS),
    ...stored,
    models: { ...DEFAULT_SETTINGS.models, ...(stored.models || {}) },
    efforts: { ...DEFAULT_SETTINGS.efforts, ...(stored.efforts || {}) },
    extraOrigins: Array.isArray(stored.extraOrigins) ? stored.extraOrigins : [],
  };
  if (!PROVIDERS[state.settings.provider]) state.settings.provider = 'claude';
  state.settings.maxFileChars = clampFileChars(state.settings.maxFileChars);
}

function saveSettings() {
  return chrome.storage.local.set({ settings: state.settings });
}

// ---------------------------------------------------------------- the page

async function findTab() {
  try {
    if (forcedTabId) return await chrome.tabs.get(forcedTabId);
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab || null;
  } catch {
    return null;
  }
}

// Runs one editor operation in the Overleaf tab. Resolves with null when the
// tab is not an Overleaf project or cannot be reached. An operation made of
// several steps passes the tab it started with, so that every step goes to
// the same one.
async function page(op, args = {}, tab = state.tab) {
  if (!tab || !tab.project) return null;
  try {
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: pageBridge,
      args: [op, args],
    });
    return injection && injection.result ? injection.result : null;
  } catch {
    return null;
  }
}

// Two descriptions of the same tab showing the same project.
function sameTab(a, b) {
  if (!a || !b) return !a && !b;
  return a.id === b.id && (a.project ? a.project.key : '') === (b.project ? b.project.key : '');
}

async function syncTab() {
  // Several of these can be under way at once. Only the latest one counts.
  const mine = ++syncCount;
  const tab = await findTab();
  if (mine !== syncCount) return;
  const project = tab && tab.url ? projectOf(tab.url, state.settings.extraOrigins) : null;
  const next = tab ? { id: tab.id, project } : null;
  if (!sameTab(next, state.tab)) state.tab = next;
  const key = project ? project.key : 'none';
  if (key !== state.projectKey) await switchConversation(key);
  await refreshContext();
}

// True when what the page reported belongs to the project the panel is on.
function fromThisProject(context, tab) {
  if (!context) return true;
  const project = projectOf(context.url || '', state.settings.extraOrigins);
  return Boolean(project && tab && tab.project && project.key === tab.project.key && project.key === state.projectKey);
}

let refreshing = false;
async function refreshContext() {
  if (refreshing) return;
  refreshing = true;
  const tab = state.tab;
  let context = null;
  try {
    context = await page('context', {}, tab);
  } finally {
    refreshing = false;
  }
  // The tab may have moved on while the page was being read.
  if (!sameTab(tab, state.tab)) {
    await refreshContext();
    return;
  }
  state.context = fromThisProject(context, tab) ? context : null;
  renderContext();
  renderActions();
}

// ---------------------------------------------------------------- bridge

async function connectBridge(attempt = 1) {
  state.bridge = { status: 'connecting', reason: '', info: null };
  try {
    const info = await bridge.connect();
    state.bridge = { status: 'ready', reason: '', info };
    const provider = state.settings.provider;
    const other = provider === 'claude' ? 'codex' : 'claude';
    if (!providerAvailable(provider) && providerAvailable(other)) state.settings.provider = other;
    bridge
      .models()
      .then((models) => {
        state.models = models;
        renderModelSelects();
      })
      .catch(() => {});
  } catch (error) {
    const reason = error.reason || 'closed';
    // An installed bridge that fails to start gets one more try before the
    // panel reports it. A bridge that is not installed will not appear.
    if (attempt === 1 && reason !== 'missing' && reason !== 'forbidden') {
      await new Promise((resolve) => setTimeout(resolve, 600));
      return connectBridge(2);
    }
    state.bridge = { status: 'down', reason, info: null };
  }
  renderBridge();
  return undefined;
}

bridge.onDisconnect = (reason) => {
  state.bridge = { status: 'down', reason, info: null };
  renderBridge();
};

function providerAvailable(provider) {
  const info = state.bridge.info;
  return Boolean(info && info.providers && info.providers[provider] && info.providers[provider].available);
}

function bridgeCard() {
  const { status, reason } = state.bridge;
  if (status !== 'down') return null;
  const retry = h('button', { class: 'button', type: 'button', text: 'Try again', onclick: () => connectBridge() });
  if (reason === 'missing') {
    return h(
      'div',
      { class: 'card setup' },
      h('h2', { text: 'One step left: install the local bridge' }),
      h('p', { text: 'The bridge lets this panel reach Claude Code and Codex on your computer. In a terminal, from the overleaf-assistant folder, run:' }),
      h('pre', { text: 'node bridge/install.js' }),
      retry,
    );
  }
  if (reason === 'forbidden') {
    return h(
      'div',
      { class: 'card setup' },
      h('h2', { text: 'The bridge does not know this copy of the extension' }),
      h('p', { text: 'Register it by running this from the overleaf-assistant folder:' }),
      h('pre', { text: `node bridge/install.js --extension-id ${chrome.runtime.id}` }),
      retry,
    );
  }
  return h(
    'div',
    { class: 'card setup' },
    h('h2', { text: 'The local bridge is not responding' }),
    h('p', { text: 'This can happen after Node is updated or removed. Run the installer again from the overleaf-assistant folder:' }),
    h('pre', { text: 'node bridge/install.js' }),
    retry,
  );
}

function renderBridge() {
  const { status, info } = state.bridge;
  for (const button of els.providers) {
    const provider = button.dataset.provider;
    const missing = status === 'ready' && !providerAvailable(provider);
    button.disabled = missing;
    button.title = missing ? `${PROVIDERS[provider].tool} was not found on this computer.` : '';
    button.setAttribute('aria-checked', String(provider === state.settings.provider));
  }
  if (status === 'ready') {
    const found = Object.keys(PROVIDERS)
      .map((provider) => `${PROVIDERS[provider].tool} ${providerAvailable(provider) ? 'found' : 'not found'}`)
      .join(', ');
    els.bridgeStatus.textContent = `Connected (version ${info.version}). ${found}.`;
  } else {
    els.bridgeStatus.textContent = status === 'connecting' ? 'Connecting.' : 'Not connected.';
  }
  renderModelSelects();
  renderActions();
  renderThread();
}

// ---------------------------------------------------------------- selects

function fillSelect(select, options, value) {
  const list = options.some(([option]) => option === value) ? options : [...options, [value, value]];
  select.replaceChildren(...list.map(([option, label]) => h('option', { value: option, text: label })));
  select.value = value;
}

function renderModelSelects() {
  const provider = state.settings.provider;
  const catalog = (state.models && state.models[provider]) || {};
  const models = catalog.models || [];
  const chosen = state.settings.models[provider] || '';
  fillSelect(els.model, [['', 'Default model'], ...models.map((model) => [model.slug, model.name])], chosen);

  let efforts = catalog.efforts || [];
  if (provider === 'codex') {
    const model = models.find((entry) => entry.slug === chosen);
    efforts = model ? model.efforts : [...new Set(models.flatMap((entry) => entry.efforts || []))];
  }
  efforts = [...efforts].sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
  const effort = state.settings.efforts[provider] || '';
  fillSelect(
    els.effort,
    [['', 'Default effort'], ...efforts.map((level) => [level, `${EFFORT_LABELS[level] || level} effort`])],
    effort,
  );
  els.input.placeholder = `Ask ${PROVIDERS[provider].label} about this file`;
}

// ---------------------------------------------------------------- composer

function renderContext() {
  const context = state.context;
  const hasEditor = Boolean(context && context.hasEditor);
  const selection = hasEditor && context.selection && (context.selection.text || context.selection.tooLong) ? context.selection : null;
  const signature = JSON.stringify([
    Boolean(state.tab && state.tab.project),
    hasEditor,
    hasEditor && context.fileName,
    hasEditor && context.lineCount,
    state.settings.includeFile,
    selection && [selection.from, selection.to, selection.text.length, selection.tooLong],
  ]);
  if (signature === contextSignature) return;
  contextSignature = signature;

  const chips = [];
  if (!state.tab || !state.tab.project) {
    chips.push(h('span', { class: 'chip plain' }, h('span', { text: 'Open a project on Overleaf to work with its files.' })));
  } else if (!hasEditor) {
    chips.push(h('span', { class: 'chip plain' }, h('span', { text: 'No file is open in the editor.' })));
  } else {
    const included = state.settings.includeFile;
    const name = context.fileName || 'Open file';
    chips.push(
      h(
        'button',
        {
          type: 'button',
          class: `chip ${included ? 'on' : 'off'}`,
          'aria-pressed': String(included),
          title: included
            ? 'The open file is sent with each request. Click to stop sending it.'
            : 'The open file is not sent. Click to send it with each request.',
          onclick: () => {
            state.settings.includeFile = !state.settings.includeFile;
            els.includeFile.checked = state.settings.includeFile;
            saveSettings();
            renderContext();
            renderActions();
          },
        },
        icon(ICON_FILE),
        h('span', { text: `${name} · ${context.lineCount} lines` }),
      ),
    );
    if (selection) {
      const label = selection.tooLong
        ? 'Selection is too long to send'
        : `Selection · ${lineRange(selection.fromLine, selection.toLine)} · ${countWords(selection.text)} words`;
      chips.push(h('span', { class: 'chip on', title: 'The selected text is sent with your request.' }, icon(ICON_SELECTION), h('span', { text: label })));
    }
  }
  els.context.replaceChildren(...chips);
}

function renderActions() {
  const context = state.context;
  const hasEditor = Boolean(context && context.hasEditor);
  const hasSelection = Boolean(hasEditor && context.selection && context.selection.text);
  const busy = Boolean(state.active);
  const sharing = state.settings.includeFile;
  const signature = JSON.stringify([hasEditor, hasSelection, busy, sharing]);
  if (signature === actionsSignature) return;
  actionsSignature = signature;

  const keys = !hasEditor ? [] : hasSelection ? SELECTION_ACTIONS : FILE_ACTIONS;
  els.actions.replaceChildren(
    ...keys.map((key) => {
      // These work on the whole file, which the author has said not to send.
      const needsFile = ACTIONS[key].scope === 'file' && !sharing;
      return h('button', {
        type: 'button',
        class: 'chip',
        disabled: busy || needsFile,
        title: needsFile ? FILE_OFF_NOTE : false,
        text: ACTIONS[key].label,
        onclick: () => submit(els.input.value, key),
      });
    }),
  );
}

function setBusy(busy) {
  els.send.classList.toggle('busy', busy);
  els.send.setAttribute('aria-label', busy ? 'Stop' : 'Send');
  els.send.title = busy ? 'Stop' : 'Send';
  renderActions();
}

function growInput() {
  els.input.style.height = 'auto';
  els.input.style.height = `${Math.min(els.input.scrollHeight, 180)}px`;
}

// ---------------------------------------------------------------- thread

function inlineNodes(list) {
  const fragment = document.createDocumentFragment();
  for (const node of list) {
    if (node.type === 'text') fragment.append(node.text);
    else if (node.type === 'code') fragment.append(h('code', { text: node.text }));
    else if (node.type === 'math') fragment.append(h('span', { class: 'math', text: node.text }));
    else if (node.type === 'bold') fragment.append(h('strong', null, inlineNodes(node.children)));
    else if (node.type === 'italic') fragment.append(h('em', null, inlineNodes(node.children)));
    else if (node.type === 'link') {
      fragment.append(h('a', { href: node.href, target: '_blank', rel: 'noopener noreferrer' }, inlineNodes(node.children)));
    }
  }
  return fragment;
}

function codeNode(message, block, index, complete) {
  const key = `${message.id}:${index}`;
  const canApply = complete && isFileContent(block) && block.text.trim().length > 0;
  const original = message.snapshot ? message.snapshot.text : '';
  const canDiff = canApply && Boolean(original);
  const view = canDiff ? state.codeView.get(key) || (message.isEdit ? 'changes' : 'result') : 'result';
  const applied = message.applied && message.applied[index];

  const tab = (name, label) =>
    h('button', {
      type: 'button',
      role: 'tab',
      'aria-selected': String(view === name),
      text: label,
      onclick: () => {
        state.codeView.set(key, name);
        updateMessage(message);
      },
    });

  let body;
  let count = null;
  if (canDiff) {
    const parts = diffWords(original, fitReplacement(original, block.text));
    const stats = diffStats(parts);
    count = h(
      'span',
      { class: 'count', title: 'Words added and removed' },
      h('span', { class: 'plus', text: `+${stats.added}` }),
      ' ',
      h('span', { class: 'minus', text: `−${stats.removed}` }),
    );
    if (view === 'changes') {
      body = h('div', { class: 'diff' }, parts.map((part) => (part.type === 'same' ? part.text : h('span', { class: part.type, text: part.text }))));
    }
  }
  if (!body) body = h('pre', null, h('code', { text: block.text }));

  return h(
    'div',
    { class: 'code' },
    h(
      'div',
      { class: 'code-head' },
      h('span', { text: block.lang || 'text' }),
      count,
      canDiff && h('div', { class: 'tabs', role: 'tablist' }, tab('changes', 'Changes'), tab('result', 'Result')),
    ),
    body,
    h(
      'div',
      { class: 'code-foot' },
      canDiff && h('button', { type: 'button', class: 'button primary', text: 'Replace selection', onclick: () => applyEdit(message, index, block.text, 'replace') }),
      canApply && h('button', { type: 'button', class: 'button', text: 'Insert at cursor', onclick: () => applyEdit(message, index, block.text, 'insert') }),
      h('button', { type: 'button', class: 'button', text: 'Copy', onclick: () => copy(block.text) }),
      applied && h('span', { class: 'applied', text: applied === 'replace' ? 'Replaced. Undo it from the editor.' : 'Inserted. Undo it from the editor.' }),
    ),
  );
}

function bodyNodes(message) {
  const streaming = message.state === 'streaming';
  let codeIndex = 0;
  return parseBlocks(message.text).map((block) => {
    if (block.type === 'code') return codeNode(message, block, codeIndex++, block.closed || !streaming);
    if (block.type === 'heading') return h(`h${Math.min(5, block.level + 2)}`, null, inlineNodes(block.inline));
    if (block.type === 'list') {
      return h(
        block.ordered ? 'ol' : 'ul',
        block.ordered && block.start !== 1 ? { start: String(block.start) } : null,
        block.items.map((item) => h('li', null, inlineNodes(item))),
      );
    }
    if (block.type === 'quote') return h('blockquote', null, inlineNodes(block.inline));
    if (block.type === 'rule') return h('hr');
    return h('p', null, inlineNodes(block.inline));
  });
}

function userText(message) {
  const label = message.action && ACTIONS[message.action] ? ACTIONS[message.action].label : '';
  if (label && message.text) return `${label}: ${message.text}`;
  return message.text || label;
}

// The first words of a passage, on one line.
function gist(text) {
  const line = String(text).replace(/\s+/g, ' ').trim();
  return line.length > 90 ? `${line.slice(0, 90)}…` : line;
}

// A checked edit list: what was found for each edit, and the button that
// makes the ones that can be made. A row opens to show its change.
function editListNode(message) {
  const plan = message.plan || [];
  const byId = new Map((message.edits || []).map((edit) => [edit.id, edit]));
  const ready = plan.filter((entry) => entry.status === 'ready').length;
  const row = (entry) => {
    const edit = byId.get(entry.id) || { find: '', insert: '' };
    const label = entry.status === 'ambiguous' && entry.count ? `Found ${entry.count} times` : EDIT_STATES[entry.status] || entry.status;
    const details = h(
      'details',
      { class: `edit ${entry.status}` },
      h(
        'summary',
        null,
        h('span', { class: 'number', text: entry.id }),
        h('span', { class: 'state', text: label }),
        entry.line && h('span', { class: 'where', text: `line ${entry.line}` }),
        h('span', { class: 'gist', text: gist(edit.find) }),
      ),
    );
    // The change is drawn when the row is first opened: a long list has many.
    details.addEventListener('toggle', () => {
      if (!details.open || details.querySelector('.diff')) return;
      const parts = diffWords(edit.find, edit.insert);
      details.append(h('div', { class: 'diff' }, parts.map((part) => (part.type === 'same' ? part.text : h('span', { class: part.type, text: part.text })))));
    });
    return details;
  };
  return h(
    'div',
    { class: 'msg assistant' },
    h('div', { class: 'who' }, h('strong', { text: 'Edit list' }), message.fileName && h('span', { text: message.fileName })),
    h(
      'div',
      { class: 'code editlist' },
      h('div', { class: 'summary', text: planSummary(plan, message.fileName) }),
      h('div', { class: 'edits' }, plan.map(row)),
      h(
        'div',
        { class: 'code-foot' },
        ready > 0 &&
          h('button', {
            type: 'button',
            class: 'button primary',
            text: ready === 1 ? 'Make 1 replacement' : `Make ${ready} replacements`,
            onclick: () => applyEditList(message),
          }),
        h('button', { type: 'button', class: 'button', text: 'Check again', onclick: () => checkEditListAgain(message) }),
        message.note && h('span', { class: 'applied', text: message.note }),
      ),
    ),
  );
}

function messageNode(message) {
  if (message.kind === 'editlist') return editListNode(message);
  if (message.role === 'user') {
    const attached = message.attached || [];
    return h(
      'div',
      { class: 'msg user' },
      h('div', { class: 'bubble', text: userText(message) }),
      attached.length > 0 && h('div', { class: 'attached' }, attached.map((item) => h('span', { text: item }))),
    );
  }
  const provider = PROVIDERS[message.provider] || PROVIDERS.claude;
  const streaming = message.state === 'streaming';
  return h(
    'div',
    { class: 'msg assistant' },
    h(
      'div',
      { class: 'who' },
      h('strong', { text: provider.label }),
      message.model && h('span', { text: message.model }),
      !streaming && message.text && h('button', { type: 'button', class: 'link', text: 'Copy reply', onclick: () => copy(message.text) }),
    ),
    message.text && h('div', { class: 'body' }, bodyNodes(message)),
    streaming && h('div', { class: 'working' }, h('i'), h('span', { text: message.status || 'Working' })),
    message.state === 'stopped' && h('div', { class: 'stopped', text: 'Stopped.' }),
    message.state === 'error' &&
      h('div', { class: 'problem' }, message.error ? message.error.message : 'Something went wrong.', message.error && message.error.hint && h('small', { text: message.error.hint })),
  );
}

function emptyState() {
  const provider = PROVIDERS[state.settings.provider];
  return h(
    'div',
    { class: 'empty' },
    h('h1', { text: 'Ask about your document' }),
    h('p', { text: 'Select text in the editor to rewrite or check it, or ask a question about the open file.' }),
    h('p', { text: `Answers come from ${provider.tool} on this computer, through your own login.` }),
  );
}

function renderThread() {
  nodes.clear();
  const children = [];
  const card = bridgeCard();
  if (card) children.push(card);
  if (!state.messages.length) children.push(emptyState());
  for (const message of state.messages) {
    const node = messageNode(message);
    nodes.set(message.id, node);
    children.push(node);
  }
  els.thread.replaceChildren(...children);
  scrollToEnd();
}

function updateMessage(message) {
  const node = messageNode(message);
  const old = nodes.get(message.id);
  nodes.set(message.id, node);
  if (old && old.isConnected) old.replaceWith(node);
  else els.thread.append(node);
  if (state.stick) scrollToEnd();
}

function scheduleUpdate(message) {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    updateMessage(message);
  });
}

// ---------------------------------------------------------------- storage

function storageKey(key) {
  return `chat:${key}`;
}

function save(key, messages) {
  chrome.storage.session.set({ [storageKey(key)]: messages.slice(-MAX_STORED_MESSAGES) }).catch(() => {});
}

function persist() {
  // Nothing to save, and nothing to overwrite, until the saved chat is read.
  if (state.loaded) save(state.projectKey, state.messages);
}

async function switchConversation(key) {
  // The running request belongs to the conversation being left; stop() also
  // saves that conversation under its own key.
  if (state.active) stop();
  const mine = ++epoch;
  state.projectKey = key;
  state.loaded = false;
  state.messages = [];
  state.context = null;
  state.codeView.clear();
  renderThread();
  let stored = [];
  try {
    stored = (await chrome.storage.session.get(storageKey(key)))[storageKey(key)] || [];
  } catch {
    stored = [];
  }
  // A later switch has taken over; its result is the one to show.
  if (mine !== epoch) return;
  state.messages = stored.map((message) => (message.state === 'streaming' ? { ...message, state: 'stopped' } : message));
  state.loaded = true;
  renderThread();
}

// ---------------------------------------------------------------- sending

function historyTurns() {
  return state.messages
    .filter((message) => !message.local && message.kind !== 'editlist')
    .filter((message) => (message.role === 'user' ? true : Boolean(message.text)))
    .map((message) => ({ role: message.role, text: message.role === 'user' ? userText(message) : message.text }));
}

async function submit(typed, actionKey = '') {
  if (state.active || state.submitting || !state.loaded) return;
  state.submitting = true;
  try {
    await prepareAndSend(typed, actionKey);
  } finally {
    state.submitting = false;
  }
}

async function prepareAndSend(typed, actionKey) {
  const definition = ACTIONS[actionKey] || null;
  const text = String(typed || '').trim();
  if (!definition && !text) return;
  // A list of exact replacements is not a question for a model. The panel
  // checks it against the open file and makes the replacements itself.
  if (!definition && looksLikeEditList(text)) {
    await checkEditList(text);
    return;
  }
  const scope = definition ? definition.scope : '';
  if (scope === 'file' && !state.settings.includeFile) {
    notice(FILE_OFF_NOTE, 'warn', 10000);
    return;
  }

  // Everything below belongs to the conversation and tab of this moment. If
  // the panel turns to another project while a step is awaited, the request
  // is dropped: it would otherwise mix one project's file with another's chat.
  const mine = epoch;
  const tab = state.tab;
  const current = () => mine === epoch && sameTab(tab, state.tab);

  if (state.bridge.status !== 'ready') await connectBridge();
  if (!current()) return;
  if (state.bridge.status !== 'ready') {
    notice('The local bridge is not connected. See the note at the top of the panel.', 'warn');
    return;
  }
  const provider = state.settings.provider;
  if (!providerAvailable(provider)) {
    notice(`${PROVIDERS[provider].tool} was not found on this computer.`, 'warn');
    return;
  }

  const includeFile = state.settings.includeFile;
  // `track` has the page follow the selected text through later changes to
  // the file, so that "Replace selection" changes that passage and no other.
  const context = await page('context', { includeDoc: includeFile, includeLogs: scope === 'logs', track: true }, tab);
  if (!current() || state.active) return;
  if (!fromThisProject(context, tab)) {
    notice('The Overleaf tab changed while the request was being prepared, so it was not sent. Try again.', 'warn');
    return;
  }
  const editor = context && context.hasEditor ? context : null;
  const selection = editor && editor.selection && editor.selection.text ? editor.selection : null;
  if (editor && editor.selection && editor.selection.tooLong) {
    notice('That selection is too long to send. Select a smaller part.', 'warn');
    return;
  }
  if (scope === 'selection' && !selection) {
    notice('Select some text in the editor first.', 'warn');
    return;
  }
  if (scope === 'file' && !(editor && editor.doc)) {
    notice('Open a file in the Overleaf editor first.', 'warn');
    return;
  }
  if (scope === 'logs' && !(context && context.logs && context.logs.length)) {
    notice('No compile messages were found. Open the logs in Overleaf (the button next to Recompile), then try again.', 'warn', 10000);
    return;
  }

  const request = buildRequest({
    text,
    action: actionKey,
    context,
    history: historyTurns(),
    settings: { ...state.settings, includeFile },
  });

  const attached = [];
  if (request.included.file) attached.push(`${request.included.filePartial ? 'Part of ' : ''}${(editor && editor.fileName) || 'the open file'}`);
  if (request.included.selection) attached.push(`Selection, ${lineRange(selection.fromLine, selection.toLine)}`);
  if (request.included.logs) attached.push(context.logs.length === 1 ? '1 compile message' : `${context.logs.length} compile messages`);

  const model = state.settings.models[provider] || '';
  // What "Replace selection" needs to change the same passage in the same
  // file: the page's record of where it is now (track) or, if that record is
  // lost, its old position together with a mark of the file as it was.
  const target = selection
    ? {
        text: selection.text,
        from: selection.from,
        to: selection.to,
        track: selection.track || '',
        docMark: context.docMark || '',
        file: editor.file || null,
        fileName: editor.fileName || '',
      }
    : null;
  const userMessage = { id: uid(), role: 'user', text, action: actionKey, attached };
  const reply = {
    id: uid(),
    role: 'assistant',
    provider,
    model,
    text: '',
    state: 'streaming',
    status: 'Starting',
    isEdit: Boolean(definition && definition.edit),
    snapshot: target, // what the diff is drawn against
    target: target && { ...target }, // where "Replace selection" applies next
    applied: {},
  };

  const first = state.messages.length === 0;
  state.messages.push(userMessage, reply);
  state.stick = true;
  if (first) renderThread();
  else {
    updateMessage(userMessage);
    updateMessage(reply);
  }
  els.input.value = '';
  growInput();

  const finish = () => {
    if (mine !== epoch) return;
    if (state.active && state.active.reply === reply) state.active = null;
    cancelAnimationFrame(frame);
    frame = 0;
    setBusy(false);
    updateMessage(reply);
    persist();
  };

  const handle = bridge.chat(
    { provider, model, effort: state.settings.efforts[provider] || '', system: request.system, prompt: request.prompt },
    {
      onStatus(status) {
        if (mine !== epoch) return;
        reply.status = status;
        scheduleUpdate(reply);
      },
      onDelta(delta) {
        if (mine !== epoch) return;
        reply.text += delta;
        reply.status = 'Writing';
        scheduleUpdate(reply);
      },
      onDone() {
        reply.state = 'done';
        finish();
      },
      onError(error) {
        reply.state = 'error';
        reply.error = { message: error.message || 'The request failed.', hint: error.hint || '' };
        finish();
      },
    },
  );
  state.active = { handle, reply };
  setBusy(true);
}

function stop() {
  const active = state.active;
  if (!active) return;
  active.handle.cancel();
  active.reply.state = 'stopped';
  state.active = null;
  cancelAnimationFrame(frame);
  frame = 0;
  setBusy(false);
  updateMessage(active.reply);
  persist();
}

// ---------------------------------------------------------------- edits

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    notice('Copied.', 'info', 2000);
  } catch {
    notice('Copying was blocked. Select the text and copy it by hand.', 'warn');
  }
}

// Why a change was not made, in the author's terms.
const EDIT_PROBLEMS = {
  'no-editor': 'The Overleaf editor could not be reached. Open the file in the editor and try again.',
  'read-only': 'This file is read-only, so nothing was changed.',
  changed: 'The selected text has been changed since this edit was written, so nothing was replaced. Select the text again and ask again, or use Copy.',
  unfollowed:
    'The file has changed since this edit was written, and the changes could not be followed (the page was reloaded, or another file was open in between), so it is not certain where the edit belongs and nothing was replaced. Select the text again and ask again, or use Copy.',
  'other-project': 'The Overleaf tab now shows another project, so nothing was changed.',
  'other-file': 'Another file is open now, so nothing was changed. Open the file the edit was written for and try again.',
  'file-unknown': 'Could not tell which file is open, so nothing was replaced. Use Insert at cursor or Copy instead.',
};

async function applyEdit(message, index, text, mode) {
  // One conversation, one tab, from the first step to the last.
  const mine = epoch;
  const tab = state.tab;
  if (!tab || !tab.project) {
    notice(EDIT_PROBLEMS['no-editor'], 'warn');
    return;
  }
  const refuse = (reason) => notice(EDIT_PROBLEMS[reason] || 'The edit could not be applied. Use Copy and paste it by hand.', 'warn', 10000);

  // The conversation the message is part of, in case the panel leaves it.
  const key = state.projectKey;
  const messages = state.messages;

  const context = await page('context', {}, tab);
  if (mine !== epoch || !sameTab(tab, state.tab)) return undefined;
  if (!context || !context.hasEditor) return refuse('no-editor');
  if (!fromThisProject(context, tab)) return refuse('other-project');
  if (context.readOnly) return refuse('read-only');

  const guard = { origin: tab.project.origin, projectId: tab.project.id };
  let result;
  let applied = null;
  if (mode === 'replace') {
    const target = message.target;
    if (!target) return undefined;
    const match = sameFile(target.file, context.file);
    if (match === 'unknown') return refuse('file-unknown');
    if (match === 'different') {
      notice(`This edit was written for ${target.fileName || 'another file'}. Open that file, then apply it.`, 'warn', 10000);
      return undefined;
    }
    const insert = fitReplacement(target.text, text);
    // The page finds the passage and changes it in one step.
    result = await page(
      'replace',
      { track: target.track, from: target.from, to: target.to, docMark: target.docMark, expected: target.text, insert, guard: { ...guard, file: target.file } },
      tab,
    );
    if (result && result.ok) {
      applied = { ...target, text: insert, from: result.from, to: result.to, track: result.track || '', docMark: result.docMark || '' };
    }
  } else {
    result = await page('insert', { text: text.replace(/\n+$/, ''), guard: { ...guard, file: context.file } }, tab);
  }

  if (!result || !result.ok) return refuse(result ? result.reason : 'no-editor');
  // The change is in the document. The rest only updates this conversation,
  // which the panel may have left in the meantime.
  if (applied) message.target = applied;
  message.applied = { ...(message.applied || {}), [index]: mode };
  if (mine !== epoch) {
    // Left for another project: record it in the conversation it belongs to.
    if (key !== state.projectKey) save(key, messages);
    return undefined;
  }
  updateMessage(message);
  persist();
  refreshContext();
  return undefined;
}

// ---------------------------------------------------------------- edit lists

const plural = (count, one, many) => (count === 1 ? `1 ${one}` : `${count} ${many}`);

// Why a list was not checked or applied.
const LIST_PROBLEMS = {
  'file-unknown': 'Could not tell which file is open, so the list was left alone.',
  'other-file': 'Another file is open now, so the list was left alone. Open the file it is for and try again.',
  'bad-list': 'The list is empty or too long. It can hold 2,000 edits at most.',
};
const listProblem = (result) => {
  const reason = result ? result.reason : 'no-editor';
  return (result && result.message) || LIST_PROBLEMS[reason] || EDIT_PROBLEMS[reason] || 'The list could not be checked against the open file.';
};

// Reads a pasted list, has the page check it against the open file, and
// shows what it found. Nothing is changed here.
async function checkEditList(text) {
  const mine = epoch;
  const tab = state.tab;
  const current = () => mine === epoch && sameTab(tab, state.tab);

  const { edits, problems } = parseEditList(text);
  if (problems.length) {
    // Not even the blocks that are well formed: a block that is not closed
    // makes it uncertain where every text after it begins and ends.
    const more = problems.length > 1 ? ` (and ${plural(problems.length - 1, 'more problem', 'more problems')} after it)` : '';
    notice(`This edit list cannot be used as it is: ${problemText(problems[0])}${more}. Nothing was changed.`, 'warn', 15000);
    return;
  }
  if (!tab || !tab.project) {
    notice(EDIT_PROBLEMS['no-editor'], 'warn');
    return;
  }
  const context = await page('context', {}, tab);
  if (!current()) return;
  if (!context || !context.hasEditor) {
    notice('Open the file the list is for in the Overleaf editor, then send the list again.', 'warn', 10000);
    return;
  }
  if (!fromThisProject(context, tab)) {
    notice('The Overleaf tab changed while the list was being read, so it was not checked. Try again.', 'warn');
    return;
  }
  const guard = { origin: tab.project.origin, projectId: tab.project.id, file: context.file };
  const result = await page('editList', { edits, guard }, tab);
  if (!current()) return;
  if (!result || !result.ok) {
    notice(listProblem(result), 'warn', 10000);
    return;
  }

  const fileName = context.fileName || '';
  const userMessage = { id: uid(), role: 'user', local: true, text: `Edit list, ${plural(edits.length, 'edit', 'edits')}`, attached: [fileName || 'the open file'] };
  const reply = { id: uid(), role: 'assistant', kind: 'editlist', state: 'done', text: '', edits, plan: result.edits, file: context.file || null, fileName, note: '' };
  const first = state.messages.length === 0;
  state.messages.push(userMessage, reply);
  state.stick = true;
  if (first) renderThread();
  else {
    updateMessage(userMessage);
    updateMessage(reply);
  }
  els.input.value = '';
  growInput();
  persist();
}

// The steps shared by applying a list and checking it again: the same tab,
// the same project and the same file as when the list was first checked.
async function editListTarget(message, tab, mine) {
  const refuse = (text) => {
    notice(text, 'warn', 10000);
    return null;
  };
  if (!tab || !tab.project) return refuse(EDIT_PROBLEMS['no-editor']);
  const context = await page('context', {}, tab);
  if (mine !== epoch || !sameTab(tab, state.tab)) return null;
  if (!context || !context.hasEditor) return refuse(EDIT_PROBLEMS['no-editor']);
  if (!fromThisProject(context, tab)) return refuse(EDIT_PROBLEMS['other-project']);
  const match = sameFile(message.file, context.file);
  if (match === 'unknown') return refuse('Could not tell which file is open, so the list was left as it is.');
  if (match === 'different') return refuse(`This list was checked against ${message.fileName || 'another file'}. Open that file and try again.`);
  return { context, guard: { origin: tab.project.origin, projectId: tab.project.id, file: message.file } };
}

// After a change to the document, or a fresh reading of it, the rest only
// updates the conversation, which the panel may have left in the meantime.
function editListUpdated(message, mine, key, messages) {
  if (mine !== epoch) {
    if (key !== state.projectKey) save(key, messages);
    return;
  }
  updateMessage(message);
  persist();
  refreshContext();
}

async function applyEditList(message) {
  const mine = epoch;
  const tab = state.tab;
  const key = state.projectKey;
  const messages = state.messages;
  const target = await editListTarget(message, tab, mine);
  if (!target) return;
  if (target.context.readOnly) {
    notice(EDIT_PROBLEMS['read-only'], 'warn', 10000);
    return;
  }
  // Exactly the edits shown as ready. The page checks them once more against
  // the file as it is at that moment, and makes all of them or none.
  const only = (message.plan || []).filter((entry) => entry.status === 'ready').map((entry) => entry.id);
  if (!only.length) return;
  const result = await page('editList', { edits: message.edits, apply: true, only, guard: target.guard }, tab);
  if (result && result.ok) {
    message.plan = result.edits;
    message.note = `${plural(result.applied, 'replacement', 'replacements')} made. Undo from the editor takes them back in one step.`;
  } else if (result && result.reason === 'changed' && result.edits) {
    message.plan = result.edits;
    message.note = '';
    notice('The file has changed since the list was checked, so nothing was replaced. The list has been checked again: look it over, then apply it.', 'warn', 15000);
  } else {
    notice(listProblem(result), 'warn', 12000);
    return;
  }
  editListUpdated(message, mine, key, messages);
}

async function checkEditListAgain(message) {
  const mine = epoch;
  const tab = state.tab;
  const key = state.projectKey;
  const messages = state.messages;
  const target = await editListTarget(message, tab, mine);
  if (!target) return;
  const result = await page('editList', { edits: message.edits, guard: target.guard }, tab);
  if (!result || !result.ok) {
    notice(listProblem(result), 'warn', 10000);
    return;
  }
  message.plan = result.edits;
  message.note = '';
  editListUpdated(message, mine, key, messages);
}

// ---------------------------------------------------------------- settings sheet

function openSettings() {
  els.includeFile.checked = state.settings.includeFile;
  els.maxChars.value = String(state.settings.maxFileChars);
  els.instructions.value = state.settings.customInstructions;
  els.origins.value = state.settings.extraOrigins.join('\n');
  els.settings.hidden = false;
  $('#close-settings').focus();
}

function closeSettings() {
  els.settings.hidden = true;
  $('#open-settings').focus();
}

function wireSettings() {
  $('#open-settings').addEventListener('click', openSettings);
  $('#close-settings').addEventListener('click', closeSettings);
  els.includeFile.addEventListener('change', () => {
    state.settings.includeFile = els.includeFile.checked;
    saveSettings();
    renderContext();
  });
  els.maxChars.addEventListener('change', () => {
    state.settings.maxFileChars = clampFileChars(els.maxChars.value);
    els.maxChars.value = String(state.settings.maxFileChars);
    saveSettings();
  });
  els.instructions.addEventListener('change', () => {
    state.settings.customInstructions = els.instructions.value.trim();
    saveSettings();
  });
  $('#grant-origins').addEventListener('click', async () => {
    const { origins, invalid } = parseOrigins(els.origins.value);
    if (invalid.length) {
      notice(`"${invalid[0]}" is not a web address.`, 'warn');
      return;
    }
    // Asking for permission has to happen directly in the click.
    let granted = true;
    if (origins.length) {
      try {
        granted = await chrome.permissions.request({ origins: origins.map((origin) => `${origin}/*`) });
      } catch {
        granted = false;
      }
    }
    if (!granted) {
      notice('Access was not allowed, so the sites were not saved.', 'warn');
      return;
    }
    state.settings.extraOrigins = origins;
    els.origins.value = origins.join('\n');
    await saveSettings();
    await syncTab();
    notice(origins.length ? 'Saved. Reload the Overleaf tab if it was already open.' : 'Saved.');
  });
  $('#reconnect').addEventListener('click', () => {
    bridge.disconnect();
    connectBridge();
  });
}

// ---------------------------------------------------------------- wiring

function wire() {
  for (const button of els.providers) {
    button.addEventListener('click', () => {
      state.settings.provider = button.dataset.provider;
      saveSettings();
      renderBridge();
    });
  }
  els.model.addEventListener('change', () => {
    state.settings.models[state.settings.provider] = els.model.value;
    saveSettings();
    renderModelSelects();
  });
  els.effort.addEventListener('change', () => {
    state.settings.efforts[state.settings.provider] = els.effort.value;
    saveSettings();
  });

  els.form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (state.active) stop();
    else submit(els.input.value);
  });
  els.input.addEventListener('input', growInput);
  els.input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (!state.active) submit(els.input.value);
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (!els.settings.hidden) closeSettings();
    else if (state.active) stop();
  });

  $('#new-chat').addEventListener('click', () => {
    if (state.active) stop();
    // Anything still being prepared for the old thread is dropped. That
    // includes a saved chat that is still being read: it is not waited for,
    // the new chat starts empty now and takes its place.
    epoch++;
    state.messages = [];
    if (state.projectKey) state.loaded = true;
    state.codeView.clear();
    persist();
    renderThread();
    els.input.focus();
  });

  els.thread.addEventListener('scroll', () => {
    state.stick = els.thread.scrollHeight - els.thread.scrollTop - els.thread.clientHeight < 48;
  });

  // Keep the file and selection chips in step with the editor.
  document.documentElement.addEventListener('pointerenter', () => refreshContext());
  window.addEventListener('focus', () => refreshContext());
  setInterval(() => {
    if (document.visibilityState === 'visible') refreshContext();
  }, 2000);

  chrome.tabs.onActivated.addListener((info) => {
    if (!forcedTabId && (state.windowId === null || info.windowId === state.windowId)) syncTab();
  });
  chrome.tabs.onUpdated.addListener((tabId, change) => {
    if (state.tab && tabId === state.tab.id && (change.url || change.status === 'complete')) syncTab();
  });
}

async function start() {
  wire();
  wireSettings();
  await loadSettings();
  try {
    state.windowId = (await chrome.windows.getCurrent()).id;
  } catch {
    state.windowId = null;
  }
  renderBridge();
  await syncTab();
  await connectBridge();
  els.input.focus();
}

start();
