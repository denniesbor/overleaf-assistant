// pageBridge runs inside the Overleaf page. Here it runs against a small
// stand-in for the page and for CodeMirror's view.

import test from 'node:test';
import assert from 'node:assert/strict';
import { pageBridge } from '../extension/lib/page.js';

class FakeDoc {
  constructor(text) {
    this.text = text;
  }
  get length() {
    return this.text.length;
  }
  get lines() {
    return this.text.split('\n').length;
  }
  sliceString(from, to) {
    return this.text.slice(from, to);
  }
  lineAt(position) {
    return { number: this.text.slice(0, position).split('\n').length };
  }
}

// Where a position ends up after stretches of text were replaced, by
// CodeMirror's rules: `assoc` says which side of text inserted exactly at the
// position it stays on. Changes are given against the document as it was.
const changeList = (changes) => (Array.isArray(changes) ? changes : changes ? [changes] : []).slice().sort((a, b) => a.from - b.from);

function changeSet(changes) {
  const list = changeList(changes);
  return {
    mapPos(position, assoc = -1) {
      let shift = 0;
      for (const { from, to, insert } of list) {
        if (position < from) break;
        if (position > to) {
          shift += insert.length - (to - from);
          continue;
        }
        if (from === to) return shift + (assoc < 0 ? from : from + insert.length);
        if (position === from) return shift + from;
        if (position === to) return shift + from + insert.length;
        return shift + (assoc < 0 ? from : from + insert.length);
      }
      return position + shift;
    },
  };
}

function applyChanges(text, changes) {
  let out = text;
  for (const { from, to, insert } of changeList(changes).reverse()) out = out.slice(0, from) + insert + out.slice(to);
  return out;
}

// Like CodeMirror's view: dispatch() turns a change into a transaction and
// hands it to update(), which is the one place the document is replaced.
function fakeView(text, { anchor = 0, head = anchor, readOnly = false } = {}) {
  const makeState = (doc, a, h) => ({
    doc,
    readOnly,
    selection: { main: { anchor: a, head: h, from: Math.min(a, h), to: Math.max(a, h) } },
  });
  const view = {
    focused: false,
    updates: 0,
    state: makeState(new FakeDoc(text), anchor, head),
    dispatch(spec) {
      const start = view.state;
      const change = changeList(spec.changes).length ? spec.changes : null;
      // A document that is not changed keeps its object.
      const doc = change ? new FakeDoc(applyChanges(start.doc.text, change)) : start.doc;
      const main = spec.selection || start.selection.main;
      const state = makeState(doc, main.anchor, main.head === undefined ? main.anchor : main.head);
      view.update([{ startState: start, state, newDoc: doc, docChanged: Boolean(change), changes: changeSet(change) }]);
    },
    update(transactions) {
      view.updates += 1;
      view.state = transactions[transactions.length - 1].state;
    },
    // Opening another file gives the editor a whole new state.
    setState(value) {
      view.state = makeState(new FakeDoc(value), 0, 0);
    },
    focus() {
      view.focused = true;
    },
  };
  return view;
}

function fakeElement(props = {}) {
  return {
    className: '',
    textContent: '',
    getAttribute: () => null,
    hasAttribute: () => false,
    previousElementSibling: null,
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    getBoundingClientRect: () => ({ width: 800, height: 600 }),
    cloneNode() {
      return fakeElement({ textContent: this.textContent });
    },
    remove() {},
    ...props,
  };
}

// A file tree entry the way Overleaf builds it: the id sits on an inner
// element, and a folder is the tree item just before the list that holds its
// files.
function treeItem(name, { id = '', folders = [] } = {}) {
  const attributes = { 'aria-label': name, role: 'treeitem' };
  const list = folders.reduce(
    (outer, folder) => ({ previousElementSibling: fakeElement({ getAttribute: (key) => ({ 'aria-label': folder, role: 'treeitem' })[key] || null, closest: () => outer }) }),
    { previousElementSibling: null },
  );
  return fakeElement({
    getAttribute: (key) => attributes[key] || null,
    querySelector: (selector) => (selector === '[data-file-id]' && id ? fakeElement({ getAttribute: (key) => (key === 'data-file-id' ? id : null) }) : null),
    closest: () => list,
  });
}

const PROJECT = { origin: 'https://www.overleaf.com', projectId: 'abc123' };

// Installs a fake page, runs the callback, and restores the globals.
// `openDocId` is what Overleaf's own store reports as the open document.
function withPage(
  { editors = [], treeItems = [], title = 'Demo Paper - Online LaTeX Editor Overleaf', logs = [], openDocId = '', pathname = '/project/abc123' },
  run,
) {
  const saved = { document: globalThis.document, location: globalThis.location, window: globalThis.window };
  globalThis.location = { href: `https://www.overleaf.com${pathname}`, origin: 'https://www.overleaf.com', pathname };
  globalThis.window = {
    overleaf: {
      unstable: {
        store: {
          get(key) {
            if (key === 'editor.open_doc_id' && openDocId) return openDocId;
            throw new Error(`unknown key ${key}`);
          },
        },
      },
    },
  };
  globalThis.document = {
    title,
    querySelectorAll(selector) {
      if (selector === '.cm-content') return editors;
      if (selector.includes('treeitem')) return treeItems;
      if (selector.includes('log-entry')) return logs;
      return [];
    },
  };
  try {
    return run();
  } finally {
    globalThis.document = saved.document;
    globalThis.location = saved.location;
    globalThis.window = saved.window;
  }
}

const DOC = '\\section{Intro}\nThe results shows promise.\nMore text.';

test('the function is self-contained, as chrome.scripting requires', () => {
  // Rebuild it from its source alone: any reference to module scope would fail.
  const rebuilt = new Function(`return (${pageBridge.toString()})`)();
  const view = fakeView(DOC, { anchor: 16, head: 42 });
  const result = withPage({ editors: [fakeElement({ cmView: { view } })] }, () => rebuilt('context', { includeDoc: true }));
  assert.equal(result.hasEditor, true);
  assert.equal(result.doc, DOC);
});

test('context reports the file, selection and project', () => {
  const view = fakeView(DOC, { anchor: 42, head: 16 });
  const result = withPage(
    {
      editors: [fakeElement({ cmView: { view } })],
      treeItems: [treeItem('main.tex', { id: 'doc1' })],
      openDocId: 'doc1',
    },
    () => pageBridge('context', { includeDoc: true }),
  );
  assert.equal(result.projectName, 'Demo Paper');
  assert.equal(result.fileName, 'main.tex');
  assert.deepEqual(result.file, { id: 'doc1', path: 'main.tex' });
  assert.equal(result.lineCount, 3);
  assert.equal(result.readOnly, false);
  assert.deepEqual(result.selection, {
    from: 16,
    to: 42,
    head: 16,
    fromLine: 2,
    toLine: 2,
    text: 'The results shows promise.',
    tooLong: false,
  });
  // Nothing is followed, and the editor is left as it is, unless asked.
  assert.equal('docMark' in result, false);
  assert.equal(Object.keys(view).includes('__overleafAssistantFollow'), false);
});

test('the file text is only returned when asked for', () => {
  const view = fakeView(DOC);
  const result = withPage({ editors: [fakeElement({ cmView: { view } })] }, () => pageBridge('context'));
  assert.equal('doc' in result, false);
  assert.equal(result.docLength, DOC.length);
});

test('the view is found through newer CodeMirror internals and through parents', () => {
  const view = fakeView(DOC);
  const viaTile = withPage({ editors: [fakeElement({ cmTile: { view } })] }, () => pageBridge('context'));
  assert.equal(viaTile.hasEditor, true);
  const viaParent = withPage({ editors: [fakeElement({ cmView: { parent: { parent: { view } } } })] }, () => pageBridge('context'));
  assert.equal(viaParent.hasEditor, true);
  const viaLine = withPage(
    { editors: [fakeElement({ querySelector: () => fakeElement({ cmView: { parent: { view } } }) })] },
    () => pageBridge('context'),
  );
  assert.equal(viaLine.hasEditor, true);
});

test('the largest editor on the page is the one used', () => {
  const small = fakeView('small');
  const large = fakeView('large one');
  const result = withPage(
    {
      editors: [
        fakeElement({ cmView: { view: small }, getBoundingClientRect: () => ({ width: 200, height: 40 }) }),
        fakeElement({ cmView: { view: large }, getBoundingClientRect: () => ({ width: 900, height: 700 }) }),
      ],
    },
    () => pageBridge('context', { includeDoc: true }),
  );
  assert.equal(result.doc, 'large one');
});

test('a page without an editor says so', () => {
  const result = withPage({ editors: [fakeElement()] }, () => pageBridge('context', { includeDoc: true }));
  assert.equal(result.hasEditor, false);
  assert.equal(result.ok, true);
  assert.deepEqual(withPage({}, () => pageBridge('replace', { from: 0, to: 1, expected: 'x', insert: 'y', guard: GUARD })), {
    ok: false,
    reason: 'no-editor',
  });
});

// The open file in most tests below.
const OPEN = { openDocId: 'doc1', treeItems: [treeItem('main.tex', { id: 'doc1' })] };
const GUARD = { ...PROJECT, file: { id: 'doc1', path: 'main.tex' } };
const SENTENCE = 'The results shows promise.';
const BETTER = 'The results show promise.';

const on = (view, run, pageState = OPEN) => withPage({ ...pageState, editors: [fakeElement({ cmView: { view } })] }, run);

// Selects `text` (its occurrence at or after `start`) and asks about it the
// way the panel does. Returns what the panel keeps for "Replace selection".
function ask(view, text, start = 0) {
  const from = view.state.doc.text.indexOf(text, start);
  view.dispatch({ selection: { anchor: from, head: from + text.length } });
  const context = on(view, () => pageBridge('context', { track: true }));
  const { selection } = context;
  return { track: selection.track, from: selection.from, to: selection.to, docMark: context.docMark, expected: selection.text, guard: GUARD };
}

const replace = (view, edit, insert = BETTER, pageState = OPEN) => on(view, () => pageBridge('replace', { ...edit, insert }), pageState);

// What the author, or someone else working on the file, does in between.
const type = (view, from, to, insert) => view.dispatch({ changes: { from, to, insert } });

test('asking about a selection has it followed, and marks the file as it was', () => {
  const view = fakeView(DOC);
  const edit = ask(view, SENTENCE);
  assert.match(edit.track, /^[0-9a-f]{24}$/);
  assert.match(edit.docMark, new RegExp(`^[0-9a-f]+-[0-9a-f]+-${DOC.length}$`));
  assert.deepEqual([edit.from, edit.to, edit.expected], [16, 42, SENTENCE]);
  // The same text gives the same mark, any other text another one.
  assert.equal(ask(fakeView(DOC), SENTENCE).docMark, edit.docMark);
  assert.notEqual(ask(fakeView(DOC.replace('More', 'Mroe')), SENTENCE).docMark, edit.docMark);
  // An empty selection is not followed.
  const none = on(fakeView(DOC, { anchor: 5 }), () => pageBridge('context', { track: true }));
  assert.equal('track' in none.selection, false);
});

test('replace swaps the passage and selects the result', () => {
  const view = fakeView(DOC);
  const edit = ask(view, SENTENCE);
  const result = replace(view, edit);
  assert.deepEqual(result, { ok: true, from: 16, to: 41, track: edit.track, docMark: result.docMark });
  assert.equal(view.state.doc.text, `\\section{Intro}\n${BETTER}\nMore text.`);
  assert.deepEqual([view.state.selection.main.from, view.state.selection.main.to], [16, 41]);
  assert.equal(view.focused, true);
  assert.notEqual(result.docMark, edit.docMark);
});

test('a passage is replaced where it is now, after text was added and removed around it', () => {
  const view = fakeView(DOC);
  const edit = ask(view, SENTENCE);
  type(view, 0, 0, 'A new opening line.\n');
  type(view, view.state.doc.text.indexOf('More'), view.state.doc.length, 'Less.');
  type(view, 0, 2, '');
  assert.equal(replace(view, edit).ok, true);
  assert.equal(view.state.doc.text, `new opening line.\n\\section{Intro}\n${BETTER}\nLess.`);
});

test('among rows that read the same, the selected one is replaced even after a row above it is removed', () => {
  const row = '0 & 0 & 0 \\\\\n';
  const view = fakeView(row.repeat(12));
  const sixth = ask(view, '0 & 0 & 0', row.length * 5);
  assert.equal(sixth.from, 65);
  type(view, 0, row.length, ''); // the first row goes
  const result = replace(view, sixth, '1 & 2 & 3');
  assert.equal(result.ok, true);
  assert.equal(result.from, 52);
  const rows = view.state.doc.text.split('\n');
  assert.equal(rows.length, 12); // eleven rows and the end of the last line
  assert.deepEqual(rows.map((line, index) => (line.startsWith('1 & 2 & 3') ? index : -1)).filter((index) => index >= 0), [4]);

  // A row put in above moves it the other way.
  const other = fakeView(row.repeat(12));
  const second = ask(other, '0 & 0 & 0', row.length);
  type(other, 0, 0, row);
  assert.equal(replace(other, second, '1 & 2 & 3').from, row.length * 2);
});

test('a passage that was rewritten or removed is never mistaken for one that reads the same', () => {
  const twin = 'The model converges quickly.';
  const doc = `Section one opens with a claim. ${twin} The evidence follows.\n\nSection two restates it. ${twin} Nothing else is said.`;

  // The selected one is rewritten; its twin survives untouched.
  let view = fakeView(doc);
  let edit = ask(view, twin);
  type(view, edit.from, edit.to, 'The model converges after two hundred steps.');
  let before = view.state.doc.text;
  assert.deepEqual(replace(view, edit), { ok: false, reason: 'changed' });
  assert.equal(view.state.doc.text, before);

  // The selected one is removed together with the text around it, so that the
  // twin now stands at the very same position.
  const pair = 'ab target cd ab target ef';
  view = fakeView(pair);
  edit = ask(view, 'target');
  type(view, 0, 13, '');
  assert.equal(view.state.doc.text, 'ab target ef');
  assert.deepEqual(replace(view, edit), { ok: false, reason: 'changed' });
  assert.equal(view.state.doc.text, 'ab target ef');

  // Only part of it was changed.
  view = fakeView(doc);
  edit = ask(view, twin);
  type(view, edit.from + 4, edit.from + 9, 'method');
  before = view.state.doc.text;
  assert.deepEqual(replace(view, edit), { ok: false, reason: 'changed' });
  assert.equal(view.state.doc.text, before);
});

test('text typed right before or right after the passage stays outside it', () => {
  const view = fakeView(DOC);
  const edit = ask(view, SENTENCE);
  type(view, edit.from, edit.from, 'Indeed. ');
  type(view, view.state.doc.text.indexOf(SENTENCE) + SENTENCE.length, view.state.doc.text.indexOf(SENTENCE) + SENTENCE.length, ' Truly.');
  assert.equal(replace(view, edit).ok, true);
  assert.equal(view.state.doc.text, `\\section{Intro}\nIndeed. ${BETTER} Truly.\nMore text.`);
});

test('once replaced, the passage can be replaced again, and still be found after more changes', () => {
  const view = fakeView(DOC);
  const edit = ask(view, SENTENCE);
  const first = replace(view, edit);
  type(view, 0, 0, 'Preface.\n');
  // The panel now expects the text it put there.
  const again = replace(view, { ...edit, track: first.track, from: first.from, to: first.to, docMark: first.docMark, expected: BETTER }, 'Third version.');
  assert.equal(again.ok, true);
  assert.equal(view.state.doc.text, 'Preface.\n\\section{Intro}\nThird version.\nMore text.');
  // The suggestion written for the first wording no longer applies.
  assert.deepEqual(replace(view, edit), { ok: false, reason: 'changed' });
});

test('without a record of the changes, an edit applies only to a file that is exactly as it was', () => {
  const row = '0 & 0 & 0 \\\\\n';
  const sixth = ask(fakeView(row.repeat(12)), '0 & 0 & 0', row.length * 5);

  // The page was reloaded: a new editor that knows nothing of the request.
  const same = fakeView(row.repeat(12));
  const result = replace(same, sixth, '1 & 2 & 3');
  assert.equal(result.ok, true);
  assert.equal(result.from, 65);
  // It is followed from here on.
  assert.match(result.track, /^[0-9a-f]{24}$/);
  type(same, 0, row.length, '');
  assert.equal(replace(same, { ...sixth, ...result, expected: '1 & 2 & 3' }, '4 & 5 & 6').from, 52);

  // Reloaded, and a row is gone: the old position now holds another row that
  // reads the same, with the same rows around it.
  const shorter = fakeView(row.repeat(11));
  assert.deepEqual(replace(shorter, sixth, '1 & 2 & 3'), { ok: false, reason: 'unfollowed' });
  assert.equal(shorter.state.doc.text, row.repeat(11));

  // The same length, other text.
  const swapped = fakeView(row.repeat(11) + '0 & 0 & 1 \\\\\n');
  assert.deepEqual(replace(swapped, sixth, '1 & 2 & 3'), { ok: false, reason: 'unfollowed' });

  // No mark of the file at all, as in a chat saved by an older version.
  assert.deepEqual(replace(fakeView(row.repeat(12)), { ...sixth, docMark: undefined }), { ok: false, reason: 'unfollowed' });
  assert.deepEqual(replace(fakeView(row.repeat(12)), { ...sixth, docMark: '' }), { ok: false, reason: 'unfollowed' });
});

test('a change the record did not see makes it worthless, and it is not used', () => {
  const row = '0 & 0 & 0 \\\\\n';
  // Another file is opened and then this one again, one row shorter.
  let view = fakeView(row.repeat(12));
  let sixth = ask(view, '0 & 0 & 0', row.length * 5);
  view.setState('Another file.');
  view.setState(row.repeat(11));
  assert.deepEqual(replace(view, sixth, '1 & 2 & 3'), { ok: false, reason: 'unfollowed' });
  assert.equal(view.state.doc.text, row.repeat(11));

  // The same, but changes follow before the edit is applied: the record must
  // not carry on from a document it never saw.
  view = fakeView(row.repeat(12));
  sixth = ask(view, '0 & 0 & 0', row.length * 5);
  view.setState(row.repeat(11));
  type(view, 0, 0, 'x');
  type(view, 0, 1, '');
  assert.deepEqual(replace(view, sixth, '1 & 2 & 3'), { ok: false, reason: 'unfollowed' });

  // Opened again exactly as it was, the old position is right.
  view = fakeView(row.repeat(12));
  sixth = ask(view, '0 & 0 & 0', row.length * 5);
  view.setState('Another file.');
  view.setState(row.repeat(12));
  assert.equal(replace(view, sixth, '1 & 2 & 3').from, 65);

  // The editor's update method was replaced by someone else after us.
  view = fakeView(row.repeat(12));
  sixth = ask(view, '0 & 0 & 0', row.length * 5);
  const ours = view.update;
  view.update = (transactions) => ours.call(view, transactions);
  type(view, 0, row.length, '');
  assert.equal(replace(view, sixth, '1 & 2 & 3').from, 52, 'still followed through the other wrapper');
  view = fakeView(row.repeat(12));
  sixth = ask(view, '0 & 0 & 0', row.length * 5);
  view.update = (transactions) => {
    view.state = transactions[transactions.length - 1].state; // ours is cut out
  };
  type(view, 0, row.length, '');
  assert.deepEqual(replace(view, sixth, '1 & 2 & 3'), { ok: false, reason: 'unfollowed' });
  // Asking again starts a new record, which sees what comes next.
  const fifth = ask(view, '0 & 0 & 0', row.length * 4);
  type(view, 0, row.length, '');
  assert.equal(replace(view, fifth, '1 & 2 & 3').from, row.length * 3);
});

test('following never gets in the way of the editor', () => {
  const view = fakeView(DOC);
  const edit = ask(view, SENTENCE);
  const before = view.updates;
  // A transaction of a shape that cannot be followed is still applied.
  const start = view.state;
  const odd = { ...start, doc: new FakeDoc('Something else.') };
  view.update([{ startState: start, state: odd, newDoc: odd.doc, docChanged: true, changes: null }]);
  assert.equal(view.updates, before + 1);
  assert.equal(view.state.doc.text, 'Something else.');
  assert.deepEqual(replace(view, edit), { ok: false, reason: 'unfollowed' });
  // The editor's own errors pass through untouched.
  const broken = fakeView(DOC);
  ask(broken, SENTENCE);
  assert.throws(() => broken.update(null), TypeError);
  // No more than a fixed number of passages is kept.
  const busy = fakeView(DOC);
  const first = ask(busy, SENTENCE);
  for (let i = 0; i < 200; i++) ask(busy, SENTENCE);
  type(busy, 0, 0, 'x');
  assert.deepEqual(replace(busy, first), { ok: false, reason: 'unfollowed' });
});

test('replace refuses when the text is no longer what was expected', () => {
  const view = fakeView(DOC);
  const edit = ask(view, SENTENCE);
  assert.equal(replace(view, { ...edit, expected: 'Something else entirely!!!' }).reason, 'changed');
  assert.equal(replace(view, { ...edit, expected: undefined }).reason, 'changed');
  assert.equal(replace(view, { ...edit, expected: '' }).reason, 'changed');
  // Going by the old position, which must be a real one.
  const fresh = (args) => replace(fakeView(DOC), { ...edit, ...args });
  assert.equal(fresh({ to: 9999 }).reason, 'changed');
  assert.equal(fresh({ from: -1, to: 3 }).reason, 'changed');
  assert.equal(fresh({ from: '16' }).reason, 'changed');
  assert.equal(fresh({ from: 17 }).reason, 'changed');
  assert.equal(fresh({}).ok, true);
  assert.equal(view.state.doc.text, DOC);
});

test('a change the editor turned down or altered is not reported as made', () => {
  // An editor that drops what it is given, as a filter of its own might.
  const deaf = fakeView(DOC);
  const edit = ask(deaf, SENTENCE);
  const real = deaf.dispatch;
  deaf.dispatch = (spec) => real({ selection: spec.selection });
  assert.equal(replace(deaf, edit).reason, 'failed');
  assert.equal(on(deaf, () => pageBridge('insert', { text: ' NEW', guard: GUARD })).reason, 'failed');
  assert.equal(deaf.state.doc.text, DOC);

  // One that writes something else than it was asked to.
  const other = fakeView(DOC);
  const second = ask(other, SENTENCE);
  const plain = other.dispatch;
  other.dispatch = (spec) => plain({ ...spec, changes: { ...spec.changes, insert: spec.changes.insert.toUpperCase() } });
  assert.equal(replace(other, second).reason, 'failed');

  // One that makes the change and also alters text it does not touch.
  for (const run of [(view) => replace(view, ask(view, SENTENCE)), (view) => on(view, () => pageBridge('insert', { text: ' NEW', guard: GUARD }))]) {
    const meddling = fakeView(DOC);
    const fair = meddling.dispatch;
    meddling.dispatch = (spec) => fair(spec.changes ? { ...spec, changes: [spec.changes, { from: 1, to: 2, insert: 'S' }] } : spec);
    assert.equal(run(meddling).reason, 'failed');
    assert.ok(meddling.state.doc.text.includes('\\Section'));
  }
});

test('replace is refused unless the same file is open in the same project', () => {
  const view = fakeView(DOC);
  const edit = ask(view, SENTENCE);
  const run = (pageState, guard = GUARD) =>
    withPage({ editors: [fakeElement({ cmView: { view } })], ...pageState }, () => pageBridge('replace', { ...edit, insert: BETTER, guard }));

  // Another file, even one with the same text at the same place.
  assert.equal(run({ openDocId: 'doc2', treeItems: [treeItem('main.tex', { id: 'doc2' })] }).reason, 'other-file');
  // The same name in another folder, on a site that gives no ids.
  const byPath = { ...PROJECT, file: { id: '', path: 'main.tex' } };
  assert.equal(run({ treeItems: [treeItem('main.tex', { folders: ['drafts'] })] }, byPath).reason, 'other-file');
  // Another project in the same tab.
  assert.equal(run({ ...OPEN, pathname: '/project/zzz999' }).reason, 'other-project');
  assert.equal(run({ ...OPEN, pathname: '/learn' }).reason, 'other-project');
  // No way to tell which file is open, or which one the edit was meant for.
  assert.equal(run({}).reason, 'file-unknown');
  assert.equal(run(OPEN, PROJECT).reason, 'file-unknown');
  assert.equal(run(OPEN, null).reason, 'file-unknown');
  assert.equal(run(OPEN, { ...PROJECT, file: { id: '', path: '' } }).reason, 'file-unknown');
  assert.equal(view.state.doc.text, DOC);

  assert.equal(run({ treeItems: [treeItem('main.tex')] }, byPath).ok, true);
});

test('the open file is identified by Overleaf\'s own id, and by folder and name', () => {
  const view = fakeView(DOC);
  const identity = (pageState) => withPage({ editors: [fakeElement({ cmView: { view } })], ...pageState }, () => pageBridge('context')).file;

  assert.deepEqual(identity({ openDocId: 'doc7', treeItems: [treeItem('intro.tex', { id: 'doc7', folders: ['paper', 'sections'] })] }), {
    id: 'doc7',
    path: 'paper/sections/intro.tex',
  });
  // Without the store, the id in the tree is used.
  assert.deepEqual(identity({ treeItems: [treeItem('intro.tex', { id: 'doc7' })] }), { id: 'doc7', path: 'intro.tex' });
  // The tree already points at another file while the editor still shows
  // this one: the editor is believed, and the tree's path is not used.
  assert.deepEqual(identity({ openDocId: 'doc7', treeItems: [treeItem('other.tex', { id: 'doc8' })] }), { id: 'doc7', path: '' });
  // Nothing, or more than one file, selected in the tree.
  assert.deepEqual(identity({}), { id: '', path: '' });
  assert.deepEqual(identity({ treeItems: [treeItem('a.tex', { id: 'a' }), treeItem('b.tex', { id: 'b' })] }), { id: '', path: '' });
});

test('a read-only file is never changed', () => {
  const view = fakeView(DOC, { readOnly: true });
  const run = (op, args) => withPage({ editors: [fakeElement({ cmView: { view } })] }, () => pageBridge(op, args));
  assert.equal(run('replace', { from: 0, to: 1, expected: '\\', insert: 'x', guard: GUARD }).reason, 'read-only');
  assert.equal(run('insert', { text: 'x' }).reason, 'read-only');
  assert.equal(view.state.doc.text, DOC);
});

test('insert puts text at the cursor without replacing the selection', () => {
  const view = fakeView('abc def', { anchor: 0, head: 3 });
  const result = withPage({ ...OPEN, editors: [fakeElement({ cmView: { view } })] }, () => pageBridge('insert', { text: ' NEW', guard: GUARD }));
  assert.deepEqual(result, { ok: true, from: 3, to: 7 });
  assert.equal(view.state.doc.text, 'abc NEW def');
});

test('insert never goes into another project, or a file other than the one that was open', () => {
  const view = fakeView('abc def', { anchor: 3 });
  const run = (pageState, guard) =>
    withPage({ editors: [fakeElement({ cmView: { view } })], ...pageState }, () => pageBridge('insert', { text: ' NEW', guard }));
  assert.equal(run({ ...OPEN, pathname: '/project/zzz999' }, GUARD).reason, 'other-project');
  assert.equal(run({ openDocId: 'doc2' }, GUARD).reason, 'other-file');
  assert.equal(view.state.doc.text, 'abc def');
  // Where the file cannot be identified, the cursor is all there is to go by.
  assert.equal(run({}, { ...PROJECT, file: { id: '', path: '' } }).ok, true);
});

// Builds a stand-in for one entry of Overleaf's logs pane.
function logEntry({ level, title, where = '', raw = '', formatted = '' }) {
  const part = (text, className = '') => fakeElement({ textContent: text, className });
  return fakeElement({
    className: 'log-entry',
    querySelector(selector) {
      if (selector.includes('header-text')) return part(title, `log-entry-header-text log-entry-header-text-${level}`);
      if (selector.includes('log-entry-location')) return where ? part(where) : null;
      if (selector.includes('content-raw')) return raw ? part(raw) : null;
      if (selector.includes('formatted-content')) return formatted ? part(formatted) : null;
      return null;
    },
  });
}

test('compile messages are read from the logs pane, errors first', () => {
  const logs = [
    logEntry({ level: 'raw', title: 'Raw logs', raw: 'This is pdfTeX...' }),
    logEntry({ level: 'info', title: 'Overfull \\hbox', where: 'main.tex, 40' }),
    logEntry({ level: 'warning', title: 'Citation undefined', where: 'main.tex, 88', formatted: 'Reference `x` is not defined.' }),
    logEntry({ level: 'error', title: 'Undefined control sequence.', where: 'main.tex, 12', raw: 'l.12 \\foo\n   bar', formatted: 'ignored when raw exists' }),
  ];
  const result = withPage({ logs }, () => pageBridge('context', { includeLogs: true }));
  assert.deepEqual(result.logs, [
    { level: 'error', title: 'Undefined control sequence.', where: 'main.tex, 12', detail: 'l.12 \\foo\n   bar' },
    { level: 'warning', title: 'Citation undefined', where: 'main.tex, 88', detail: 'Reference `x` is not defined.' },
    { level: 'info', title: 'Overfull \\hbox', where: 'main.tex, 40', detail: '' },
  ]);
});

test('layout notes do not crowd out errors and warnings', () => {
  const logs = [
    ...Array.from({ length: 90 }, (_, index) => logEntry({ level: 'info', title: `Overfull box ${index}` })),
    ...Array.from({ length: 30 }, (_, index) => logEntry({ level: 'error', title: `Error ${index}` })),
    ...Array.from({ length: 30 }, (_, index) => logEntry({ level: 'warning', title: `Warning ${index}` })),
  ];
  const result = withPage({ logs }, () => pageBridge('context', { includeLogs: true }));
  const count = (level) => result.logs.filter((entry) => entry.level === level).length;
  assert.deepEqual([count('error'), count('warning'), count('info')], [20, 15, 3]);
  assert.equal(result.logs[0].title, 'Error 0');

  const onlyNotes = withPage({ logs: logs.slice(0, 90) }, () => pageBridge('context', { includeLogs: true }));
  assert.equal(onlyNotes.logs.length, 10);
});

// ---- edit lists

const PAPER = [
  '\\begin{document}',
  'Alpha one. Alpha one.',
  'Beta two is here.',
  'Gamma three, long form.',
  'Delta four.',
  '\\end{document}',
].join('\n');

const listed = (view, edits, extra = {}, pageState = OPEN) => on(view, () => pageBridge('editList', { edits, guard: GUARD, ...extra }), pageState);
const states = (result) => Object.fromEntries(result.edits.map((entry) => [entry.id, entry.status]));

test('an edit list is checked against the file without changing it', () => {
  const view = fakeView(PAPER);
  const result = listed(view, [
    { id: '1', find: 'Beta two is here.', insert: 'Beta 2.' },
    { id: '2', find: 'Alpha one.', insert: 'Alpha 1.' },
    { id: '3', find: 'Epsilon', insert: 'E' },
    { id: '4', find: 'Delta four.', insert: 'Gamma three, long form.' },
    { id: '5', find: '', insert: 'x' },
    { id: '6', find: 'Delta', insert: 'Delta' },
    { id: '6', find: 'four', insert: '4' },
    { id: '7', find: 'four', insert: 4 },
  ]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.edits, [
    { id: '1', status: 'ready', line: 3 },
    { id: '2', status: 'ambiguous', line: 2, count: 2 },
    { id: '3', status: 'missing' },
    // The replacement is in the file already: nothing to do.
    { id: '4', status: 'present', line: 4 },
    { id: '5', status: 'invalid' },
    { id: '6', status: 'invalid' },
    { id: '6', status: 'invalid' },
    { id: '7', status: 'invalid' },
  ]);
  assert.deepEqual(result.file, { id: 'doc1', path: 'main.tex' });
  assert.equal(result.fileName, 'main.tex');
  assert.equal(result.readOnly, false);
  assert.equal(view.state.doc.text, PAPER);
  assert.equal(view.updates, 0);
});

test('nothing is matched loosely', () => {
  const view = fakeView(PAPER);
  const result = listed(view, [
    { id: '1', find: 'Beta  two is here.', insert: 'x' },
    { id: '2', find: 'beta two is here.', insert: 'x' },
    { id: '3', find: 'Beta two is here. ', insert: 'x' },
    { id: '4', find: 'Beta two is here.\nGamma', insert: 'x' },
    { id: '5', find: 'Beta two is here.\n\nGamma', insert: 'x' },
  ]);
  assert.deepEqual(states(result), { 1: 'missing', 2: 'missing', 3: 'missing', 4: 'ready', 5: 'missing' });
});

test('a replacement that is part of the text it replaces is not taken for "already there"', () => {
  // The edit only removes words, so its replacement is inside the text to find.
  const view = fakeView(PAPER);
  const shorten = [{ id: '1', find: 'Gamma three, long form.', insert: 'Gamma three' }];
  assert.deepEqual(states(listed(view, shorten)), { 1: 'ready' });
  assert.equal(listed(view, shorten, { apply: true, only: ['1'] }).ok, true);
  assert.equal(view.state.doc.text, PAPER.replace('Gamma three, long form.', 'Gamma three'));
  // Now it is there in its own right, and the edit is done with.
  assert.deepEqual(states(listed(view, shorten)), { 1: 'present' });
  // When it also stands somewhere else, it is already present.
  const twice = fakeView(`${PAPER}\nGamma three`);
  assert.deepEqual(states(listed(twice, shorten)), { 1: 'present' });
});

test('a replacement that contains the text it replaces is made once and then skipped', () => {
  const view = fakeView(PAPER);
  const add = [{ id: '01', find: '\\begin{document}', insert: '\\begin{document}\n\\setlength{\\emergencystretch}{9em}' }];
  assert.deepEqual(states(listed(view, add)), { '01': 'ready' });
  const done = listed(view, add, { apply: true, only: ['01'] });
  assert.deepEqual(done.edits, [{ id: '01', status: 'applied', line: 1 }]);
  assert.equal(view.state.doc.text, PAPER.replace('\\begin{document}', '\\begin{document}\n\\setlength{\\emergencystretch}{9em}'));
  // Sent again, it is found to be there and is not made a second time.
  assert.deepEqual(states(listed(view, add)), { '01': 'present' });
  assert.equal(listed(view, add, { apply: true, only: ['01'] }).reason, 'changed');
  assert.equal(view.state.doc.text.split('emergencystretch').length - 1, 1);
});

test('the ready edits are made together, in one step, and each is where it belongs', () => {
  const view = fakeView(PAPER);
  const edits = [
    { id: '3', find: 'Delta four.', insert: 'Delta 4, at more length than before.' },
    { id: '1', find: 'Beta two is here.', insert: 'B.' },
    { id: '2', find: 'Gamma three, long form.', insert: 'Gamma\n\nthree.' },
    { id: '4', find: 'Alpha one.', insert: 'A.' },
    { id: '5', find: 'Zeta', insert: 'Z' },
  ];
  const plan = listed(view, edits);
  assert.deepEqual(states(plan), { 1: 'ready', 2: 'ready', 3: 'ready', 4: 'ambiguous', 5: 'missing' });
  const only = plan.edits.filter((entry) => entry.status === 'ready').map((entry) => entry.id);
  const result = listed(view, edits, { apply: true, only });
  assert.equal(result.ok, true);
  assert.equal(result.applied, 3);
  assert.deepEqual(result.edits, [
    { id: '3', status: 'applied', line: 7 },
    { id: '1', status: 'applied', line: 3 },
    { id: '2', status: 'applied', line: 4 },
    { id: '4', status: 'ambiguous', line: 2, count: 2 },
    { id: '5', status: 'missing' },
  ]);
  assert.equal(
    view.state.doc.text,
    ['\\begin{document}', 'Alpha one. Alpha one.', 'B.', 'Gamma', '', 'three.', 'Delta 4, at more length than before.', '\\end{document}'].join('\n'),
  );
  // One transaction: one step to undo.
  assert.equal(view.updates, 1);
});

test('only the edits the author approved are made, and only if all of them still can be', () => {
  const view = fakeView(PAPER);
  const edits = [
    { id: '1', find: 'Beta two is here.', insert: 'B.' },
    { id: '2', find: 'Delta four.', insert: 'D.' },
  ];
  // A subset.
  assert.equal(listed(view, edits, { apply: true, only: ['2'] }).applied, 1);
  assert.equal(view.state.doc.text, PAPER.replace('Delta four.', 'D.'));

  // The file changes between the look and the click: one of the approved
  // edits cannot be made any more, so none is.
  const moved = fakeView(PAPER);
  assert.deepEqual(states(listed(moved, edits)), { 1: 'ready', 2: 'ready' });
  type(moved, moved.state.doc.text.indexOf('two'), moved.state.doc.text.indexOf('two') + 3, '2');
  const refused = listed(moved, edits, { apply: true, only: ['1', '2'] });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'changed');
  assert.deepEqual(states(refused), { 1: 'missing', 2: 'ready' });
  assert.equal(moved.state.doc.text, PAPER.replace('two', '2'));

  // A copy of the passage turns up elsewhere: which one was meant?
  const doubled = fakeView(PAPER);
  type(doubled, doubled.state.doc.length, doubled.state.doc.length, '\nDelta four.');
  assert.equal(listed(doubled, edits, { apply: true, only: ['1', '2'] }).reason, 'changed');

  // Nothing approved, or a number the list does not hold.
  assert.equal(listed(fakeView(PAPER), edits, { apply: true }).reason, 'changed');
  assert.equal(listed(fakeView(PAPER), edits, { apply: true, only: [] }).reason, 'changed');
  assert.equal(listed(fakeView(PAPER), edits, { apply: true, only: ['1', '9'] }).reason, 'changed');
});

test('edits that claim the same stretch of text are both left alone', () => {
  const view = fakeView(PAPER);
  const edits = [
    { id: '1', find: 'Beta two is here.\nGamma', insert: 'B\nG' },
    { id: '2', find: 'Gamma three', insert: 'G3' },
    { id: '3', find: 'Delta four.', insert: 'D.' },
    // Side by side is not overlapping.
    { id: '4', find: 'Alpha one. Alpha one.\n', insert: 'A.\n' },
    { id: '5', find: '\\begin{document}\n', insert: '\\begin{document}\n% start\n' },
  ];
  const plan = listed(view, edits);
  assert.deepEqual(states(plan), { 1: 'overlap', 2: 'overlap', 3: 'ready', 4: 'ready', 5: 'ready' });
  assert.equal(listed(view, edits, { apply: true, only: ['1', '3'] }).reason, 'changed');
  assert.equal(listed(view, edits, { apply: true, only: ['3', '4', '5'] }).applied, 3);
  assert.equal(view.state.doc.text, ['\\begin{document}', '% start', 'A.', 'Beta two is here.', 'Gamma three, long form.', 'D.', '\\end{document}'].join('\n'));

  // One edit inside another, and three in a row.
  const nested = listed(fakeView(PAPER), [
    { id: '1', find: 'Beta two is here.', insert: 'x' },
    { id: '2', find: 'two', insert: 'y' },
    { id: '3', find: 'here.\nGamma', insert: 'z' },
  ]);
  assert.deepEqual(states(nested), { 1: 'overlap', 2: 'overlap', 3: 'overlap' });
});

test('a list is applied only to the file and project it was checked for', () => {
  const view = fakeView(PAPER);
  const edits = [{ id: '1', find: 'Delta four.', insert: 'D.' }];
  const run = (pageState, guard = GUARD, extra = {}) =>
    withPage({ editors: [fakeElement({ cmView: { view } })], ...pageState }, () => pageBridge('editList', { edits, guard, ...extra }));
  for (const extra of [{}, { apply: true, only: ['1'] }]) {
    assert.equal(run({ openDocId: 'doc2', treeItems: [treeItem('main.tex', { id: 'doc2' })] }, GUARD, extra).reason, 'other-file');
    assert.equal(run({ ...OPEN, pathname: '/project/zzz999' }, GUARD, extra).reason, 'other-project');
    assert.equal(run({}, GUARD, extra).reason, 'file-unknown');
    assert.equal(run(OPEN, PROJECT, extra).reason, 'file-unknown');
    assert.equal(run(OPEN, null, extra).reason, 'file-unknown');
  }
  assert.equal(view.state.doc.text, PAPER);
  assert.equal(withPage({ editors: [] }, () => pageBridge('editList', { edits, guard: GUARD })).reason, 'no-editor');
});

test('a read-only file can be checked but not changed', () => {
  const view = fakeView(PAPER, { readOnly: true });
  const edits = [{ id: '1', find: 'Delta four.', insert: 'D.' }];
  const plan = listed(view, edits);
  assert.equal(plan.readOnly, true);
  assert.deepEqual(states(plan), { 1: 'ready' });
  assert.equal(listed(view, edits, { apply: true, only: ['1'] }).reason, 'read-only');
  assert.equal(view.state.doc.text, PAPER);
});

test('an empty list, or one that is too long, is refused', () => {
  const view = fakeView(PAPER);
  assert.equal(listed(view, []).reason, 'bad-list');
  assert.equal(listed(view, undefined).reason, 'bad-list');
  assert.equal(listed(view, 'Delta').reason, 'bad-list');
  const many = Array.from({ length: 2001 }, (_, index) => ({ id: String(index), find: `x${index}`, insert: 'y' }));
  assert.equal(listed(view, many).reason, 'bad-list');
  assert.equal(listed(view, many.slice(0, 2000)).ok, true);
});

test('replacements the editor turned down or altered are not reported as made', () => {
  const edits = [
    { id: '1', find: 'Beta two is here.', insert: 'B.' },
    { id: '2', find: 'Delta four.', insert: 'D.' },
  ];
  const all = { apply: true, only: ['1', '2'] };
  // An editor that drops what it is given.
  const deaf = fakeView(PAPER);
  deaf.dispatch = () => {};
  assert.equal(listed(deaf, edits, all).reason, 'failed');
  // One that makes only some of the changes.
  const partial = fakeView(PAPER);
  const real = partial.dispatch;
  partial.dispatch = (spec) => real({ ...spec, changes: spec.changes.slice(0, 1) });
  assert.equal(listed(partial, edits, all).reason, 'failed');
  // One that writes something else of the same length.
  const other = fakeView(PAPER);
  const plain = other.dispatch;
  other.dispatch = (spec) => plain({ ...spec, changes: spec.changes.map((change) => ({ ...change, insert: change.insert.toUpperCase() })) });
  assert.equal(listed(other, [{ id: '1', find: 'Delta four.', insert: 'delta 4.' }], { apply: true, only: ['1'] }).reason, 'failed');
  // One that makes the changes and adds something of its own further down.
  const extra = fakeView(PAPER);
  const honest = extra.dispatch;
  extra.dispatch = (spec) => honest({ ...spec, changes: [...spec.changes, { from: PAPER.length, to: PAPER.length, insert: '\n% added' }] });
  assert.equal(listed(extra, edits, all).reason, 'failed');
  // An unrelated edit can leave the total length unchanged.
  const kept = `${PAPER}\nkeep=1`;
  const meddling = fakeView(kept);
  const fair = meddling.dispatch;
  meddling.dispatch = (spec) => fair({ ...spec, changes: [...spec.changes, { from: kept.length - 1, to: kept.length, insert: '2' }] });
  assert.equal(listed(meddling, edits, all).reason, 'failed');
  assert.ok(meddling.state.doc.text.endsWith('keep=2'));
  // One that throws.
  const broken = fakeView(PAPER);
  broken.dispatch = () => {
    throw new Error('no');
  };
  assert.deepEqual(listed(broken, edits, all), { ok: false, reason: 'failed', message: 'no' });
});

test('a passage being followed keeps its place when a list changes the text around it', () => {
  const view = fakeView(PAPER);
  const edit = ask(view, 'Gamma three, long form.');
  const applied = listed(
    view,
    [
      { id: '1', find: 'Beta two is here.', insert: 'A much longer line about beta, two, and where it is.' },
      { id: '2', find: 'Delta four.', insert: 'D.' },
    ],
    { apply: true, only: ['1', '2'] },
  );
  assert.equal(applied.ok, true);
  assert.equal(replace(view, edit, 'G3.').ok, true);
  assert.equal(
    view.state.doc.text,
    ['\\begin{document}', 'Alpha one. Alpha one.', 'A much longer line about beta, two, and where it is.', 'G3.', 'D.', '\\end{document}'].join('\n'),
  );
});

test('an unknown operation is refused', () => {
  assert.deepEqual(withPage({}, () => pageBridge('eval', { code: 'x' })), { ok: false, reason: 'unknown-operation' });
});
