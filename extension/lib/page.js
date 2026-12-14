// Runs inside the Overleaf page (through chrome.scripting, in the page's own
// JavaScript world) to read from and write to the editor.
//
// The function is sent to the page as source text, so it must be fully
// self-contained: no imports and no references to anything outside its body.
//
// Operations
//   pageBridge('context', {includeDoc, includeLogs, track})
//   pageBridge('replace', {track, from, to, docMark, expected, insert, guard})
//   pageBridge('insert',  {text, guard})
//   pageBridge('editList', {edits: [{id, find, insert}], apply, only, guard})
//
// `guard` names the project and file a change was prepared for:
// {origin, projectId, file: {id, path}}. The change is made only if the page
// still shows exactly that, checked in the same step as the change itself.
//
// `track` asks 'context' to follow the selected passage through every later
// change to the file (see `follower` below). 'replace' then changes the place
// the passage is at now. Without that record it goes by the old position, and
// only if the file is exactly as it was (`docMark`).

export function pageBridge(op, args) {
  args = args || {};
  const MAX_DOC_CHARS = 2000000;
  const MAX_SELECTION_CHARS = 200000;
  const MAX_FOLLOWED = 200;
  const MAX_LIST_EDITS = 2000;
  const MAX_COUNTED = 64;
  const FOLLOW_KEY = '__overleafAssistantFollow';

  // Overleaf's editor is CodeMirror 6. Its view object is not exposed as a
  // global, but CodeMirror links its DOM nodes back to it.
  const isView = (value) => {
    try {
      return (
        !!value &&
        typeof value.dispatch === 'function' &&
        !!value.state &&
        !!value.state.doc &&
        typeof value.state.doc.sliceString === 'function' &&
        !!value.state.selection
      );
    } catch (error) {
      return false;
    }
  };

  const viewFromNode = (node) => {
    if (!node) return null;
    const walk = (start) => {
      let current = start;
      for (let depth = 0; current && typeof current === 'object' && depth < 16; depth++) {
        if (isView(current.view)) return current.view;
        if (isView(current.editorView)) return current.editorView;
        current = current.parent;
      }
      return null;
    };
    // cmView up to @codemirror/view 6.38, cmTile from 6.39.
    const keys = ['cmView', 'cmTile'];
    for (const key of Object.keys(node)) {
      if (/^cm[A-Z]/.test(key) && keys.indexOf(key) === -1) keys.push(key);
    }
    for (const key of keys) {
      let found = null;
      try {
        found = walk(node[key]);
      } catch (error) {
        found = null;
      }
      if (found) return found;
    }
    return null;
  };

  // The main editor is the largest visible CodeMirror instance on the page.
  const findView = () => {
    let best = null;
    let bestArea = -1;
    const contents = document.querySelectorAll('.cm-content');
    for (let i = 0; i < contents.length; i++) {
      const content = contents[i];
      const view = viewFromNode(content) || viewFromNode(content.querySelector('.cm-line'));
      if (!view) continue;
      const box = (content.closest('.cm-editor') || content).getBoundingClientRect();
      const area = Math.max(0, box.width) * Math.max(0, box.height);
      if (area > bestArea) {
        best = view;
        bestArea = area;
      }
    }
    return best;
  };

  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();

  // Text of an element without icon ligatures such as "description".
  const labelText = (element) => {
    if (!element) return '';
    const copy = element.cloneNode(true);
    const icons = copy.querySelectorAll('.material-symbols, .material-symbols-outlined, .material-icons, i, svg, [aria-hidden="true"]');
    for (let i = 0; i < icons.length; i++) icons[i].remove();
    return clean(copy.textContent);
  };

  const fileName = () => {
    const selected = document.querySelectorAll('[role="treeitem"][aria-selected="true"], .file-tree li.selected');
    if (selected.length === 1) {
      const item = selected[0];
      const named = clean(item.getAttribute('aria-label'));
      if (named) return named;
      const button = item.querySelector('.item-name-button');
      if (button) return labelText(button);
    }
    const crumbs = document.querySelectorAll('.ol-cm-breadcrumbs > div, .ol-cm-breadcrumbs > span');
    if (crumbs.length) return labelText(crumbs[crumbs.length - 1]);
    return '';
  };

  // Which file is open, in a form that does not change when the file is
  // renamed and that tells apart files of the same name in different folders.
  // The id is Overleaf's own id for the open document. The tree is only
  // believed when it agrees with the editor.
  const fileIdentity = () => {
    let id = '';
    let known = false;
    try {
      const store = window.overleaf && window.overleaf.unstable && window.overleaf.unstable.store;
      const value = store && store.get('editor.open_doc_id');
      if (typeof value === 'string' && value) {
        id = value;
        known = true;
      }
    } catch (error) {
      id = '';
    }
    let path = '';
    const selected = document.querySelectorAll('[role="treeitem"][aria-selected="true"], .file-tree li.selected');
    if (selected.length === 1) {
      const item = selected[0];
      const entity = item.hasAttribute('data-file-id') ? item : item.querySelector('[data-file-id]');
      const treeId = clean(entity && entity.getAttribute('data-file-id'));
      if (known && treeId && treeId !== id) return { id, path: '' };
      if (!known) id = treeId;
      // Folders are tree items followed by the list of what they hold.
      const names = [clean(item.getAttribute('aria-label')) || labelText(item.querySelector('.item-name-button'))];
      let list = item.closest('ul');
      for (let depth = 0; list && depth < 32; depth++) {
        const folder = list.previousElementSibling;
        if (!folder || folder.getAttribute('role') !== 'treeitem') break;
        names.unshift(clean(folder.getAttribute('aria-label')));
        list = folder.closest('ul');
      }
      if (names.every((name) => name)) path = names.join('/');
    }
    return { id, path };
  };

  const sameFile = (a, b) => {
    if (!a || !b) return false;
    if (a.id && b.id) return a.id === b.id;
    if (a.path && b.path) return a.path === b.path;
    return false;
  };

  // Why a prepared change must not be made on this page, or '' if it may.
  const guardProblem = (guard, needsFile) => {
    if (!guard) return needsFile ? 'file-unknown' : '';
    if (guard.origin || guard.projectId) {
      const match = location.pathname.match(/^\/project\/([A-Za-z0-9]+)(?:\/|$)/);
      if (location.origin !== guard.origin || !match || match[1] !== guard.projectId) return 'other-project';
    }
    if (!guard.file) return needsFile ? 'file-unknown' : '';
    const now = fileIdentity();
    const comparable = (guard.file.id && now.id) || (guard.file.path && now.path);
    if (!comparable) return needsFile ? 'file-unknown' : '';
    return sameFile(guard.file, now) ? '' : 'other-file';
  };

  const projectName = () => {
    const title = clean(document.title);
    const trimmed = title.replace(/\s[-–—]\s(Online LaTeX Editor\s)?Overleaf.*$/i, '');
    return trimmed === title && /overleaf/i.test(title) ? '' : trimmed;
  };

  // Text of an element without its buttons and icons.
  const plainText = (element, max) => {
    if (!element) return '';
    const copy = element.cloneNode(true);
    const extras = copy.querySelectorAll('button, .material-symbols, svg, img, [aria-hidden="true"]');
    for (let i = 0; i < extras.length; i++) extras[i].remove();
    return String(copy.textContent || '').trim().slice(0, max);
  };

  // Overleaf keeps the compile messages in the page even while the logs pane
  // is closed. Each one is a .log-entry whose heading carries its level:
  //   h3.log-entry-header-text.log-entry-header-text-error | -warning | -info
  // A typical paper has a hundred of them, nearly all layout notes, so errors
  // come first, then warnings, and only a few of the rest.
  const compileLog = () => {
    const found = [];
    const nodes = document.querySelectorAll('.new-logs-pane .log-entry, .logs-pane .log-entry');
    for (let i = 0; i < nodes.length && i < 600; i++) {
      const node = nodes[i];
      const heading = node.querySelector('.log-entry-header-text, .log-entry-header-title');
      const marks = String((heading && heading.className) || '') + ' ' + String(node.className || '');
      // The entry that holds the entire raw log is far too long to be useful.
      if (/header-text-raw\b/.test(marks)) continue;
      const level = /error/i.test(marks) ? 'error' : /warning/i.test(marks) ? 'warning' : 'info';
      const title = labelText(heading);
      const where = labelText(node.querySelector('.log-entry-location, .log-entry-header-link'));
      const detail =
        plainText(node.querySelector('.log-entry-content-raw'), 1500) ||
        plainText(node.querySelector('.log-entry-formatted-content'), 600);
      if (title || detail) found.push({ level, title, where, detail });
    }
    const pick = (level, max) => found.filter((entry) => entry.level === level).slice(0, max);
    const errors = pick('error', 20);
    const warnings = pick('warning', 15);
    return errors.concat(warnings, pick('info', errors.length || warnings.length ? 3 : 10));
  };

  const view = findView();

  const newId = () => {
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    let id = '';
    for (let i = 0; i < bytes.length; i++) id += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    return id;
  };

  // A mark that is the same only for the same text: two running checksums
  // over every character, and the length.
  const fingerprint = (doc) => {
    const text = doc.sliceString(0, doc.length);
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ code, 2654435761);
      h2 = Math.imul(h2 ^ code, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16) + '-' + (h1 >>> 0).toString(16) + '-' + text.length;
  };

  // Following a passage through later changes.
  //
  // Text alone cannot say where a passage went: a file can hold the same
  // words with the same words around them more than once (rows of a table),
  // and when a line is removed above them, or the selected one is rewritten,
  // the others look exactly like it. What does say it is the editor's own
  // account of each change. CodeMirror applies every change to the document,
  // the author's typing and a collaborator's alike, as a transaction passed
  // to view.update, and a transaction can say where any position ends up. A
  // wrapper around that method moves each remembered range along.
  //
  // The record is believed only while it has seen every change. It keeps the
  // document object it saw last, and CodeMirror makes a new object for each
  // change, so a change that arrived some other way (another file was opened,
  // the editor was rebuilt) shows as a different object, and the ranges are
  // dropped instead of trusted.
  const follower = (create) => {
    if (!view) return null;
    let record = view[FOLLOW_KEY];
    if (record && record.version !== 1) record = null;
    if (record && record.doc !== view.state.doc) {
      // Something changed the file without the record seeing it.
      record.ranges.clear();
      if (view.update === record.wrapper) record.doc = view.state.doc;
      // The wrapper is no longer in place, so this record will not see what
      // comes next either. Start again.
      else record = null;
    }
    if (!record && create) {
      const original = view.update;
      if (typeof original !== 'function') return null;
      const made = { version: 1, doc: view.state.doc, ranges: new Map(), wrapper: null };
      made.wrapper = function (transactions) {
        const result = original.apply(this, arguments);
        try {
          let doc = made.doc;
          const list = Array.isArray(transactions) ? transactions : [];
          for (let i = 0; i < list.length; i++) {
            const tr = list[i];
            if (!doc || !tr || !tr.startState || tr.startState.doc !== doc || !tr.changes) {
              doc = null;
              break;
            }
            if (tr.docChanged) {
              // Text typed right at either end stays outside the passage.
              made.ranges.forEach((range) => {
                range.from = tr.changes.mapPos(range.from, 1);
                range.to = Math.max(range.from, tr.changes.mapPos(range.to, -1));
              });
            }
            doc = tr.newDoc;
          }
          if (!doc || doc !== this.state.doc) made.ranges.clear();
        } catch (error) {
          made.ranges.clear();
        }
        made.doc = this.state.doc;
        return result;
      };
      try {
        view.update = made.wrapper;
        view[FOLLOW_KEY] = made;
      } catch (error) {
        return null;
      }
      if (view.update !== made.wrapper || view[FOLLOW_KEY] !== made) return null;
      record = made;
    }
    return record;
  };

  const follow = (record, id, from, to) => {
    record.ranges.delete(id);
    record.ranges.set(id, { from, to });
    while (record.ranges.size > MAX_FOLLOWED) record.ranges.delete(record.ranges.keys().next().value);
  };

  if (op === 'context') {
    const result = {
      ok: true,
      hasEditor: !!view,
      url: location.href,
      fileName: fileName(),
      file: fileIdentity(),
      projectName: projectName(),
    };
    if (args.includeLogs) result.logs = compileLog();
    if (!view) return result;

    const state = view.state;
    const main = state.selection.main;
    const fromLine = state.doc.lineAt(main.from).number;
    const toLine = state.doc.lineAt(main.to).number;
    const tooLong = main.to - main.from > MAX_SELECTION_CHARS;
    result.readOnly = !!state.readOnly;
    result.docLength = state.doc.length;
    result.lineCount = state.doc.lines;
    result.selection = {
      from: main.from,
      to: main.to,
      head: main.head,
      fromLine,
      toLine,
      text: tooLong ? '' : state.doc.sliceString(main.from, main.to),
      tooLong,
    };
    if (args.track && result.selection.text) {
      result.docMark = fingerprint(state.doc);
      const record = follower(true);
      if (record) {
        result.selection.track = newId();
        follow(record, result.selection.track, main.from, main.to);
      }
    }
    if (args.includeDoc) {
      result.doc = state.doc.sliceString(0, Math.min(state.doc.length, MAX_DOC_CHARS));
      result.docTruncated = state.doc.length > MAX_DOC_CHARS;
    }
    return result;
  }

  if (op === 'replace' || op === 'insert') {
    if (!view) return { ok: false, reason: 'no-editor' };
    if (view.state.readOnly) return { ok: false, reason: 'read-only' };
    // Replacing text needs to know the file; inserting at the cursor goes
    // where the author is looking, but never into another project.
    const problem = guardProblem(args.guard, op === 'replace');
    if (problem) return { ok: false, reason: problem };
    const doc = view.state.doc;
    const length = doc.length;
    const before = doc.sliceString(0, length);
    let from;
    let to;
    let followed = null;
    const insert = String(op === 'replace' ? args.insert : args.text);
    if (op === 'replace') {
      const record = follower(false);
      followed = record && typeof args.track === 'string' && args.track ? record.ranges.get(args.track) || null : null;
      if (followed) {
        // Where the passage is now, whatever was changed around it.
        from = followed.from;
        to = followed.to;
      } else {
        // The passage was not followed (the page was reloaded, or another
        // file was open in between). Its old position is right only if the
        // file is exactly as it was; otherwise there is no telling.
        if (typeof args.docMark !== 'string' || !args.docMark || fingerprint(doc) !== args.docMark) {
          return { ok: false, reason: 'unfollowed' };
        }
        from = args.from;
        to = args.to;
      }
      const inRange = Number.isInteger(from) && Number.isInteger(to) && from >= 0 && to >= from && to <= length;
      // The passage itself must still read as it did when the edit was written.
      if (!inRange || typeof args.expected !== 'string' || !args.expected || doc.sliceString(from, to) !== args.expected) {
        return { ok: false, reason: 'changed' };
      }
    } else {
      from = to = view.state.selection.main.head;
    }
    try {
      view.dispatch({
        changes: { from, to, insert },
        selection: { anchor: from, head: from + insert.length },
        scrollIntoView: true,
      });
      view.focus();
    } catch (error) {
      return { ok: false, reason: 'failed', message: String((error && error.message) || error) };
    }
    const end = from + insert.length;
    // The editor has the last word on a change, and may turn it down, alter
    // it, or change something else along with it. Report what is in the
    // file, not what was asked for: it must read as it did, with this one
    // change and nothing more.
    const now = view.state.doc;
    const expected = before.slice(0, from) + insert + before.slice(to);
    if (now.length !== expected.length || now.sliceString(0, now.length) !== expected) {
      return { ok: false, reason: 'failed', message: 'The editor did not make the change as asked.' };
    }
    if (op === 'insert') return { ok: true, from, to: end };
    // The passage, now holding the new text, stays followed, so that it can
    // be replaced again.
    const result = { ok: true, from, to: end, track: '', docMark: fingerprint(now) };
    const record = follower(true);
    if (record) {
      result.track = followed ? args.track : newId();
      follow(record, result.track, from, end);
    }
    return result;
  }

  // A list of exact replacements, each made once or not at all.
  //
  // Every edit names the text to find and the text to put in its place. The
  // file is searched for both, as they stand: nothing is matched loosely, so
  // a difference of one space is 'missing'. Each edit ends as one of
  //   ready      the text to find is in the file exactly once
  //   present    the replacement is already in the file: nothing to do
  //   missing    the text to find is not in the file
  //   ambiguous  it is there more than once (`count`)
  //   overlap    its place overlaps that of another edit in the list
  //   invalid    nothing to find, nothing would change, or a number used twice
  // and, after `apply`, 'applied'. Without `apply` this only reports. With
  // it, the edits named in `only` are made in one step (one undo), and only
  // if every one of them is ready at that moment: the list is checked again
  // against the file as it is then, never against an earlier reading.
  if (op === 'editList') {
    if (!view) return { ok: false, reason: 'no-editor' };
    const problem = guardProblem(args.guard, true);
    if (problem) return { ok: false, reason: problem };
    const list = Array.isArray(args.edits) ? args.edits : [];
    if (!list.length || list.length > MAX_LIST_EDITS) return { ok: false, reason: 'bad-list' };
    const doc = view.state.doc;
    const text = doc.sliceString(0, doc.length);
    const places = (needle) => {
      const found = [];
      for (let at = text.indexOf(needle); at !== -1 && found.length < MAX_COUNTED; at = text.indexOf(needle, at + 1)) found.push(at);
      return found;
    };

    const plan = [];
    const used = {};
    for (let i = 0; i < list.length; i++) {
      const edit = list[i] || {};
      const entry = { id: String(edit.id), status: 'invalid', find: edit.find, insert: edit.insert };
      plan.push(entry);
      const twice = Object.prototype.hasOwnProperty.call(used, entry.id);
      used[entry.id] = true;
      if (twice || typeof entry.find !== 'string' || typeof entry.insert !== 'string' || !entry.find || entry.find === entry.insert) continue;
      const finds = places(entry.find);
      if (entry.insert) {
        // "Already there" means there in its own right. A replacement that is
        // a part of the text it replaces (an edit that only removes words) is
        // of course inside that text, and that does not count.
        const puts = places(entry.insert);
        let present = -1;
        for (let p = 0; p < puts.length && present === -1; p++) {
          let inside = false;
          for (let f = 0; f < finds.length && !inside; f++) {
            inside = finds[f] <= puts[p] && puts[p] + entry.insert.length <= finds[f] + entry.find.length;
          }
          if (!inside) present = puts[p];
        }
        if (present !== -1) {
          entry.status = 'present';
          entry.line = doc.lineAt(present).number;
          continue;
        }
      }
      if (!finds.length) {
        entry.status = 'missing';
      } else if (finds.length > 1) {
        entry.status = 'ambiguous';
        entry.count = finds.length;
        entry.line = doc.lineAt(finds[0]).number;
      } else {
        entry.status = 'ready';
        entry.from = finds[0];
        entry.to = finds[0] + entry.find.length;
        entry.line = doc.lineAt(finds[0]).number;
      }
    }

    // Two edits that claim the same stretch of text cannot both be made.
    const ready = plan.filter((entry) => entry.status === 'ready').sort((a, b) => a.from - b.from || a.to - b.to);
    let last = null;
    for (let i = 0; i < ready.length; i++) {
      if (last && ready[i].from < last.to) {
        ready[i].clash = true;
        last.clash = true;
      }
      if (!last || ready[i].to > last.to) last = ready[i];
    }
    for (let i = 0; i < ready.length; i++) if (ready[i].clash) ready[i].status = 'overlap';

    const report = () =>
      plan.map((entry) => {
        const out = { id: entry.id, status: entry.status };
        if (entry.line) out.line = entry.line;
        if (entry.count) out.count = entry.count;
        return out;
      });

    if (!args.apply) return { ok: true, edits: report(), readOnly: !!view.state.readOnly, file: fileIdentity(), fileName: fileName() };

    if (view.state.readOnly) return { ok: false, reason: 'read-only' };
    const only = Array.isArray(args.only) ? args.only.map(String) : [];
    const chosen = plan.filter((entry) => only.indexOf(entry.id) !== -1).sort((a, b) => a.from - b.from);
    // The author approved a particular set. If any of it can no longer be
    // made, the file is not as it was when they looked, and nothing is done.
    if (!only.length || chosen.length !== only.length || chosen.some((entry) => entry.status !== 'ready')) {
      return { ok: false, reason: 'changed', edits: report() };
    }
    try {
      view.dispatch({ changes: chosen.map((entry) => ({ from: entry.from, to: entry.to, insert: entry.insert })) });
    } catch (error) {
      return { ok: false, reason: 'failed', message: String((error && error.message) || error) };
    }
    // The editor has the last word, and may turn a change down, alter it, or
    // change something else along with it. The file must now read exactly as
    // the old text does with these replacements made and nothing more.
    const now = view.state.doc;
    let expected = '';
    let copied = 0;
    for (let i = 0; i < chosen.length; i++) {
      expected += text.slice(copied, chosen[i].from) + chosen[i].insert;
      copied = chosen[i].to;
    }
    expected += text.slice(copied);
    if (now.length !== expected.length || now.sliceString(0, now.length) !== expected) {
      return { ok: false, reason: 'failed', message: 'The editor did not make the changes as asked. Look at the file before going on.' };
    }
    let shift = 0;
    for (let i = 0; i < chosen.length; i++) {
      chosen[i].status = 'applied';
      chosen[i].line = now.lineAt(chosen[i].from + shift).number;
      shift += chosen[i].insert.length - (chosen[i].to - chosen[i].from);
    }
    return { ok: true, applied: chosen.length, edits: report() };
  }

  return { ok: false, reason: 'unknown-operation' };
}
