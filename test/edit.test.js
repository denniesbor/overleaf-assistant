import test from 'node:test';
import assert from 'node:assert/strict';
import { diffStats, diffWords, tokenize } from '../extension/lib/diff.js';
import { fitReplacement, sameFile } from '../extension/lib/locate.js';
import fs from 'node:fs';
import { parseOrigins, projectOf } from '../extension/lib/site.js';

const join = (parts, drop) => parts.filter((part) => part.type !== drop).map((part) => part.text).join('');

test('tokens rebuild the text exactly', () => {
  const text = 'We show that $x_i$ holds~\\cite{smith2020},  see Fig.\u00a03.\n\nNext.';
  assert.equal(tokenize(text).join(''), text);
});

test('a diff reproduces both versions', () => {
  const before = 'The results clearly shows that the method are effective \\cite{a}.';
  const after = 'The results show that the method is effective \\cite{a}.';
  const parts = diffWords(before, after);
  assert.equal(join(parts, 'add'), before);
  assert.equal(join(parts, 'del'), after);
  assert.deepEqual(diffStats(parts), { added: 2, removed: 3 });
  // Untouched text, including the citation, is not marked.
  assert.ok(parts.some((part) => part.type === 'same' && part.text.includes('\\cite{a}.')));
});

test('identical text has no changes', () => {
  assert.deepEqual(diffWords('same text', 'same text'), [{ type: 'same', text: 'same text' }]);
});

test('accented words stay whole', () => {
  const parts = diffWords('naïve café', 'naïve cafés');
  assert.deepEqual(parts, [
    { type: 'same', text: 'naïve ' },
    { type: 'del', text: 'café' },
    { type: 'add', text: 'cafés' },
  ]);
});

test('very large inputs fall back to a whole replacement but stay correct', () => {
  const before = Array.from({ length: 4000 }, (_, index) => `a${index}`).join(' ');
  const after = Array.from({ length: 4000 }, (_, index) => `b${index}`).join(' ');
  const parts = diffWords(before, after);
  assert.equal(join(parts, 'add'), before);
  assert.equal(join(parts, 'del'), after);
});

test('files are compared by id, or by folder and name where there is no id', () => {
  assert.equal(sameFile({ id: 'a1', path: 'main.tex' }, { id: 'a1', path: 'renamed.tex' }), 'same');
  assert.equal(sameFile({ id: 'a1', path: 'main.tex' }, { id: 'b2', path: 'main.tex' }), 'different');
  assert.equal(sameFile({ id: '', path: 'main.tex' }, { id: '', path: 'main.tex' }), 'same');
  assert.equal(sameFile({ id: '', path: 'main.tex' }, { id: '', path: 'drafts/main.tex' }), 'different');
  assert.equal(sameFile({ id: 'a1', path: '' }, { id: '', path: 'main.tex' }), 'unknown');
  assert.equal(sameFile({ id: '', path: '' }, { id: '', path: '' }), 'unknown');
  assert.equal(sameFile(null, { id: 'a1', path: 'main.tex' }), 'unknown');
  assert.equal(sameFile(undefined, undefined), 'unknown');
});

test('a replacement keeps the whitespace around the selection', () => {
  assert.equal(fitReplacement('  Old sentence.\n', 'New sentence.'), '  New sentence.\n');
  assert.equal(fitReplacement('\n\nOld.\n\n', '\nNew.\n'), '\n\nNew.\n\n');
  assert.equal(fitReplacement('Old.', 'New.\n'), 'New.');
  // Indentation inside the replacement is the model's to choose.
  assert.equal(fitReplacement('\\begin{x}\nold\n\\end{x}', '\\begin{x}\n  new\n\\end{x}\n'), '\\begin{x}\n  new\n\\end{x}');
});

test('project pages are recognized', () => {
  assert.deepEqual(projectOf('https://www.overleaf.com/project/64f0c2a1b2c3d4e5f6a7b8c9'), {
    origin: 'https://www.overleaf.com',
    id: '64f0c2a1b2c3d4e5f6a7b8c9',
    key: 'https://www.overleaf.com/project/64f0c2a1b2c3d4e5f6a7b8c9',
  });
  assert.ok(projectOf('https://www.overleaf.com/project/abc123/detached'));
  assert.equal(projectOf('https://www.overleaf.com/project'), null);
  assert.equal(projectOf('https://www.overleaf.com/learn'), null);
  assert.equal(projectOf('https://evil.example/project/abc123'), null);
  assert.equal(projectOf('https://www.overleaf.com.evil.example/project/abc123'), null);
  assert.equal(projectOf('not a url'), null);
  assert.ok(projectOf('https://tex.example.edu/project/abc123', ['https://tex.example.edu']));
});

test('extra site addresses are reduced to origins', () => {
  assert.deepEqual(parseOrigins('tex.example.edu\nhttps://latex.lab.org/project/1\n\nhttp://localhost:8080\nhttps://www.overleaf.com'), {
    origins: ['https://tex.example.edu', 'https://latex.lab.org', 'http://localhost:8080'],
    invalid: [],
  });
  assert.deepEqual(parseOrigins('ftp://files.example.edu\nhttps://ok.example').invalid, ['ftp://files.example.edu']);
});

// Chrome match patterns of the simple kinds a manifest uses for hosts.
function patternMatches(pattern, origin) {
  const match = pattern.match(/^(\*|https?):\/\/(\*|\*\.[^/]+|[^/*]+)\/\*$/);
  if (!match) return false;
  const url = new URL(origin);
  const scheme = url.protocol.slice(0, -1);
  if (match[1] !== '*' && match[1] !== scheme) return false;
  if (match[2] === '*') return true;
  if (match[2].startsWith('*.')) return url.hostname === match[2].slice(2) || url.hostname.endsWith(match[2].slice(1));
  return url.hostname === match[2];
}

test('every site address the settings accept can be granted under the shipped manifest', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
  const patterns = [...manifest.host_permissions, ...manifest.optional_host_permissions];
  const { origins, invalid } = parseOrigins('tex.example.edu\nhttps://latex.lab.org:8443\nhttp://localhost:8080\nhttp://overleaf.lab.example\nhttp://192.168.1.20');
  assert.deepEqual(invalid, []);
  assert.equal(origins.length, 5);
  for (const origin of origins) {
    assert.ok(patterns.some((pattern) => patternMatches(pattern, origin)), `${origin} is not covered by ${patterns.join(', ')}`);
  }
  // The check itself can fail: plain HTTP is not covered by an HTTPS pattern.
  assert.equal(patternMatches('https://*/*', 'http://localhost:8080'), false);
});
