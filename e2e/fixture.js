// A stand-in for an Overleaf project page: a real CodeMirror 6 editor plus
// the bits of page structure the extension reads (file tree, logs pane, and
// the store that names the open document). It is served at /project/<id>,
// like the real thing.
//
// The tree is built the way Overleaf builds it: a file's id sits on an inner
// element, and a folder is a tree item followed by the list of its files.
// There are two files called main.tex, one of them in a folder.
//
// window.__openFile(id) switches the open file the way a click in the tree
// would, without touching the text in the editor.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const modules = path.join(here, 'node_modules');

export const DOCUMENT = [
  '\\documentclass{article}',
  '\\begin{document}',
  '\\section{Introduction}',
  '',
  'The results shows promise.',
  'We evaluate on three datasets \\cite{smith2020}.',
  '\\fooo',
  '\\end{document}',
].join('\n');

function entry(name) {
  const manifest = JSON.parse(fs.readFileSync(path.join(modules, name, 'package.json'), 'utf8'));
  const exported = manifest.exports && (manifest.exports['.'] || manifest.exports);
  const file = (exported && exported.import) || manifest.module || manifest.main;
  return `/node_modules/${name}/${file.replace(/^\.\//, '')}`;
}

// `old` selects a CodeMirror from before its DOM bookkeeping was rewritten.
function importMap(old) {
  return {
    imports: {
      '@codemirror/state': entry('@codemirror/state'),
      '@codemirror/view': entry(old ? 'cm-view-old' : '@codemirror/view'),
      'style-mod': entry('style-mod'),
      'w3c-keyname': entry('w3c-keyname'),
      crelt: entry('crelt'),
      '@marijn/find-cluster-break': entry('@marijn/find-cluster-break'),
    },
  };
}

function projectPage({ old, readOnly }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Demo Paper - Online LaTeX Editor Overleaf</title>
<script type="importmap">${JSON.stringify(importMap(old))}</script>
<style>
  body { margin: 0; font: 14px system-ui, sans-serif; display: grid; grid-template-columns: 180px 1fr; height: 100vh; }
  .file-tree { margin: 0; padding: 12px; list-style: none; background: #f4f5f7; }
  .file-tree li.selected { font-weight: 600; }
  #editor .cm-editor { height: 420px; border-bottom: 1px solid #ddd; }
  #mini .cm-editor { width: 220px; height: 28px; border: 1px solid #ddd; }
</style>
</head>
<body>
<ul class="file-tree" role="tree">
  <li role="treeitem" aria-selected="true" aria-label="main.tex" class="selected"><div class="entity" data-file-id="doc1main" data-file-type="doc"><button class="item-name-button"><span>main.tex</span></button></div></li>
  <li role="treeitem" aria-selected="false" aria-label="refs.bib"><div class="entity" data-file-id="doc3refs" data-file-type="doc"><button class="item-name-button"><span>refs.bib</span></button></div></li>
  <li role="treeitem" aria-selected="false" aria-expanded="true" aria-label="drafts"><div class="entity" data-file-id="folder1" data-file-type="folder"><button class="item-name-button"><span>drafts</span></button></div></li>
  <ul class="file-tree-list" role="tree">
    <li role="treeitem" aria-selected="false" aria-label="main.tex"><div class="entity" data-file-id="doc2twin" data-file-type="doc"><button class="item-name-button"><span>main.tex</span></button></div></li>
  </ul>
</ul>
<main>
  <div id="editor"></div>
  <div id="mini"></div>
  <div class="new-logs-pane hidden" hidden>
    <div class="error-logs new-error-logs tab-content"><div class="logs-pane-content">
      <div class="log-entry">
        <header class="log-entry-header-card"><div class="log-entry-header-button" aria-label="Expand">
          <span class="material-symbols log-entry-expand-icon">chevron_right</span>
          <div class="log-entry-header-content"><h3 class="log-entry-header-text log-entry-header-text-raw">Raw logs</h3></div>
        </div></header>
        <div class="log-entry-content hidden"><pre class="log-entry-content-raw">This is pdfTeX, Version 3.14 (the whole log)</pre></div>
      </div>
      <div class="log-entry">
        <header class="log-entry-header-card"><div class="log-entry-header-button" aria-label="Expand">
          <span class="material-symbols log-entry-expand-icon">chevron_right</span>
          <div class="log-entry-header-content"><h3 class="log-entry-header-text log-entry-header-text-info">Overfull \\hbox (3.2pt too wide)</h3><span class="log-entry-location">main.tex, 6</span></div>
        </div></header>
      </div>
      <div class="log-entry">
        <header class="log-entry-header-card"><div class="log-entry-header-button" aria-label="Expand">
          <span class="material-symbols log-entry-expand-icon">chevron_right</span>
          <div class="log-entry-header-content"><h3 class="log-entry-header-text log-entry-header-text-error">Undefined control sequence.</h3><span class="log-entry-location">main.tex, 7</span></div>
        </div><div class="log-entry-header-actions"><button class="btn"><span class="material-symbols">content_copy</span></button></div></header>
        <div class="log-entry-content">
          <div class="log-entry-formatted-content">The compiler is having trouble understanding a command.</div>
          <button class="ai-error-assistant-hidden-suggest-fix-button btn">Suggest fix</button>
          <div class="log-entry-content-raw-container"><pre class="log-entry-content-raw">l.7 \\fooo</pre></div>
        </div>
      </div>
    </div></div>
  </div>
</main>
<script type="module">
  import { EditorView } from '@codemirror/view';
  import { EditorState } from '@codemirror/state';
  const extensions = ${readOnly ? '[EditorState.readOnly.of(true)]' : '[]'};
  window.__view = new EditorView({
    state: EditorState.create({ doc: ${JSON.stringify(DOCUMENT)}, extensions }),
    parent: document.getElementById('editor'),
  });
  // A second, small editor, as Overleaf has in places. It must be ignored.
  window.__mini = new EditorView({ state: EditorState.create({ doc: 'not the document' }), parent: document.getElementById('mini') });

  let openId = 'doc1main';
  window.__openFile = (id) => {
    openId = id;
    for (const item of document.querySelectorAll('li[role="treeitem"]')) {
      const on = item.querySelector('[data-file-id]').getAttribute('data-file-id') === id;
      item.classList.toggle('selected', on);
      item.setAttribute('aria-selected', String(on));
    }
  };
  // Gives the editor a whole new state, as happens when a file is opened
  // again. Nothing tells the page how the new text relates to the old.
  window.__reopen = (text) => {
    const view = window.__view;
    view.setState(EditorState.create({ doc: text === undefined ? view.state.doc.toString() : text, extensions }));
  };
  // Overleaf's store throws for names it does not know. The older stand-in
  // has no store at all, like a site that predates it.
  if (${old ? 'false' : 'true'}) {
    window.overleaf = {
      unstable: {
        store: {
          get(key) {
            if (key === 'editor.open_doc_id') return openId;
            throw new Error('unknown key ' + key);
          },
        },
      },
    };
  }
  window.__ready = true;
</script>
</body>
</html>`;
}

const TYPES = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json' };

export function startFixture() {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (/^\/project\/[A-Za-z0-9]+$/.test(url.pathname)) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(projectPage({ old: url.searchParams.has('old'), readOnly: url.searchParams.has('readonly') }));
      return;
    }
    if (url.pathname === '/other') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><title>Not a project</title><p>Not a project page.</p>');
      return;
    }
    if (url.pathname.startsWith('/node_modules/')) {
      const file = path.normalize(path.join(here, decodeURIComponent(url.pathname)));
      if (file.startsWith(modules + path.sep) && fs.existsSync(file)) {
        response.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
        fs.createReadStream(file).pipe(response);
        return;
      }
    }
    response.writeHead(404);
    response.end('Not found');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ origin: `http://127.0.0.1:${server.address().port}`, close: () => server.close() });
    });
  });
}
