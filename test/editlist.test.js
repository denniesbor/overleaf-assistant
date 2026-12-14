import test from 'node:test';
import assert from 'node:assert/strict';
import { EDIT_STATES, countStates, looksLikeEditList, parseEditList, planSummary, problemText } from '../extension/lib/editlist.js';

const LIST = [
  'Edit only main.tex. Replace each text once.',
  '',
  '[01]',
  'REPLACE',
  '\\begin{document}',
  'WITH',
  '\\begin{document}',
  '\\setlength{\\emergencystretch}{9em}',
  'END',
  '',
  '[02]',
  'REPLACE',
  'Results  are shown,  with two spaces.',
  'WITH',
  'First paragraph.',
  '',
  'Second paragraph.',
  'END',
].join('\n');

test('a message with numbered REPLACE, WITH, END blocks is an edit list', () => {
  assert.equal(looksLikeEditList(LIST), true);
  assert.equal(looksLikeEditList('[1]\nREPLACE\na\nWITH\nb\nEND'), true);
  assert.equal(looksLikeEditList('[1]\r\nREPLACE\r\na\r\nWITH\r\nb\r\nEND'), true);
  // Talk about replacing is not a list.
  assert.equal(looksLikeEditList('Please REPLACE the first sentence WITH something shorter.'), false);
  assert.equal(looksLikeEditList('See [12] for details.\nREPLACE is a keyword.'), false);
  assert.equal(looksLikeEditList('REPLACE\na\nWITH\nb\nEND'), false);
  assert.equal(looksLikeEditList(''), false);
  assert.equal(looksLikeEditList(undefined), false);
});

test('the text between the markers is taken exactly as it stands', () => {
  const { edits, problems } = parseEditList(LIST);
  assert.deepEqual(problems, []);
  assert.deepEqual(edits, [
    { id: '01', find: '\\begin{document}', insert: '\\begin{document}\n\\setlength{\\emergencystretch}{9em}' },
    { id: '02', find: 'Results  are shown,  with two spaces.', insert: 'First paragraph.\n\nSecond paragraph.' },
  ]);
});

test('spaces inside the text are kept, and what is outside the blocks is ignored', () => {
  const { edits, problems } = parseEditList('Some instructions.\n[7]\nREPLACE\n  indented, with a trailing space \nWITH\n\ttabbed\n\nEND\nA closing remark.\n');
  assert.deepEqual(problems, []);
  assert.deepEqual(edits, [{ id: '7', find: '  indented, with a trailing space ', insert: '\ttabbed\n' }]);
});

test('markers count only on a line of their own at the left margin', () => {
  const text = '[1]\nREPLACE\nTreat it WITH care.\n END\n  WITH\nWITH  \nReplace it in the END.\nEND\n';
  assert.deepEqual(parseEditList(text), {
    edits: [{ id: '1', find: 'Treat it WITH care.\n END\n  WITH', insert: 'Replace it in the END.' }],
    problems: [],
  });
});

test('line endings from Windows are read as line breaks', () => {
  assert.deepEqual(parseEditList('[1]\r\nREPLACE\r\na\r\nb\r\nWITH\r\nc\r\nEND\r\n').edits, [{ id: '1', find: 'a\nb', insert: 'c' }]);
});

test('an edit may remove text altogether', () => {
  assert.deepEqual(parseEditList('[1]\nREPLACE\nremove me\nWITH\nEND'), { edits: [{ id: '1', find: 'remove me', insert: '' }], problems: [] });
});

test('a list that is not well formed is reported, block by block', () => {
  const problem = (text) => parseEditList(text).problems;
  assert.deepEqual(problem('[1]\nREPLACE\na\nEND'), [{ id: '1', problem: 'has no WITH line' }]);
  assert.deepEqual(problem('[1]\nREPLACE\na\nWITH\nb'), [{ id: '1', problem: 'has no END line' }]);
  assert.deepEqual(problem('[1]\nREPLACE\nWITH\nb\nEND'), [{ id: '1', problem: 'has nothing between REPLACE and WITH' }]);
  assert.deepEqual(problem('[1]\nREPLACE\nsame\nWITH\nsame\nEND'), [{ id: '1', problem: 'would change nothing' }]);
  // A block that never ends does not swallow the one after it.
  const run = parseEditList('[1]\nREPLACE\na\nWITH\nb\n\n[2]\nREPLACE\nc\nWITH\nd\nEND');
  assert.deepEqual(run.problems, [{ id: '1', problem: 'has no END line' }]);
  assert.deepEqual(run.edits, [{ id: '2', find: 'c', insert: 'd' }]);
  const cut = parseEditList('[1]\nREPLACE\na\n[2]\nREPLACE\nc\nWITH\nd\nEND');
  assert.deepEqual(cut.problems, [{ id: '1', problem: 'has no WITH line' }]);
  assert.deepEqual(cut.edits, [{ id: '2', find: 'c', insert: 'd' }]);
  // The same number twice: which one is meant?
  const twice = parseEditList('[1]\nREPLACE\na\nWITH\nb\nEND\n[1]\nREPLACE\nc\nWITH\nd\nEND');
  assert.deepEqual(twice.problems, [{ id: '1', problem: 'is in the list more than once' }]);
  assert.deepEqual(twice.edits, [{ id: '1', find: 'a', insert: 'b' }]);
});

// A line that is only a number in brackets or only a marker word.
const MARKER = /^(\[\d+\]|REPLACE|WITH|END)[ \t]*$/;
const clean = (edits) => edits.every((edit) => ![...edit.find.split('\n'), ...edit.insert.split('\n')].some((line) => MARKER.test(line)));

test('a block that is not closed never takes the next block for its text', () => {
  // [01] has no END, and [02] has an empty line under its number.
  // The END of [02] must not close [01].
  const list = '[01]\nREPLACE\na\nWITH\nb\n\n[02]\n\nREPLACE\nc\nWITH\nd\nEND';
  const { edits, problems } = parseEditList(list);
  assert.deepEqual(problems, [{ id: '01', problem: 'has no END line' }]);
  assert.deepEqual(edits, [{ id: '02', find: 'c', insert: 'd' }]);
  assert.equal(looksLikeEditList(list), true);

  // An empty line under the number is fine in a well-formed block.
  assert.deepEqual(parseEditList('[1]\n\n \nREPLACE\na\nWITH\nb\nEND'), { edits: [{ id: '1', find: 'a', insert: 'b' }], problems: [] });
  assert.equal(looksLikeEditList('[1]\n\nREPLACE\na\nWITH\nb\nEND'), true);
});

test('a number or a marker word in the wrong place makes the list malformed', () => {
  const wrong = [
    // Markers inside a text.
    '[1]\nREPLACE\na\nREPLACE\nb\nWITH\nc\nEND',
    '[1]\nREPLACE\na\nWITH\nb\nWITH\nc\nEND',
    '[1]\nREPLACE\na\nWITH\nb\nREPLACE\nc\nEND',
    // A bare number inside a text.
    '[1]\nREPLACE\na\nWITH\nsee\n[2]\nmore\nEND',
    '[1]\nREPLACE\nsee\n[2]\nmore\nWITH\nb\nEND',
    // A number that no block follows, and markers that follow no number.
    '[1]\nsome words\nREPLACE\na\nWITH\nb\nEND',
    '[1]\n[2]\nREPLACE\na\nWITH\nb\nEND',
    '[1]\nREPLACE\na\nWITH\nb\nEND\nEND',
    '[1]\nREPLACE\na\nWITH\nb\nEND\nWITH',
    'REPLACE\na\nWITH\nb\nEND\n[1]\nREPLACE\na\nWITH\nb\nEND',
    '[1]\nREPLACE\na\nWITH\nb\nEND\n[2]',
    '[1]\nREPLACE\na\nWITH\nb\nEND\n[2]\nREPLACE',
  ];
  for (const list of wrong) {
    const { edits, problems } = parseEditList(list);
    assert.ok(problems.length > 0, JSON.stringify(list));
    assert.ok(clean(edits), JSON.stringify(list));
  }
  assert.deepEqual(parseEditList('[1]\nREPLACE\na\nWITH\nb\nEND\nEND').problems, [{ id: '', problem: 'a line reading END stands outside any numbered block' }]);
  assert.deepEqual(parseEditList('[1]\n[2]\nREPLACE\na\nWITH\nb\nEND').problems, [{ id: '1', problem: 'is not followed by REPLACE' }]);
  assert.equal(problemText({ id: '07', problem: 'has no END line' }), 'block [07] has no END line');
  assert.equal(problemText({ id: '', problem: 'a line reading END stands outside any numbered block' }), 'a line reading END stands outside any numbered block');
});

test('however a well-formed list is damaged, no marker ends up inside a text', () => {
  const good = ['Instructions.', '', '[01]', 'REPLACE', 'one', 'WITH', 'uno', 'END', '', '[02]', '', 'REPLACE', 'two', 'two more', 'WITH', 'dos', '', 'dos mas', 'END', '[03]', 'REPLACE', 'three', 'WITH', 'END'];
  assert.deepEqual(parseEditList(good.join('\n')).problems, []);
  assert.equal(parseEditList(good.join('\n')).edits.length, 3);
  const damaged = [];
  for (let i = 0; i < good.length; i++) {
    // A line lost, a line doubled, a line emptied, two lines swapped.
    damaged.push(good.filter((_, index) => index !== i));
    damaged.push([...good.slice(0, i), good[i], ...good.slice(i)]);
    damaged.push(good.map((line, index) => (index === i ? '' : line)));
    if (i + 1 < good.length) damaged.push([...good.slice(0, i), good[i + 1], good[i], ...good.slice(i + 2)]);
  }
  let refused = 0;
  for (const lines of damaged) {
    const { edits, problems } = parseEditList(lines.join('\n'));
    assert.ok(clean(edits), lines.join('|'));
    if (problems.length) refused += 1;
    // Whenever a marker or a number was the line that was touched, the list
    // is either refused or still says exactly what it said.
    else assert.ok(edits.length <= 3, lines.join('|'));
  }
  assert.ok(refused > 20, `only ${refused} damaged lists were refused`);
});

test('a checked list is summed up with the numbers of the edits left alone', () => {
  const plan = [
    { id: '01', status: 'ready' },
    { id: '02', status: 'ready' },
    { id: '03', status: 'present' },
    { id: '04', status: 'missing' },
    { id: '05', status: 'ambiguous', count: 2 },
    { id: '06', status: 'missing' },
  ];
  assert.deepEqual(countStates(plan), { ready: 2, present: 1, missing: 2, ambiguous: 1 });
  assert.equal(
    planSummary(plan, 'main.tex'),
    '6 edits for main.tex: 2 ready to make, 1 already in the file. Left alone (not found: 04, 06; found more than once: 05).',
  );
  assert.equal(planSummary([{ id: '1', status: 'applied' }], ''), '1 edit for the open file: 1 replacement made.');
  assert.equal(planSummary([{ id: '1', status: 'applied' }, { id: '2', status: 'applied' }], 'a.tex'), '2 edits for a.tex: 2 replacements made.');
  assert.equal(planSummary([{ id: '1', status: 'overlap' }, { id: '2', status: 'overlap' }, { id: '3', status: 'invalid' }], 'a.tex'), '3 edits for a.tex. Left alone (overlapping: 1, 2; nothing to change: 3).');
  // Every state the page can report has a label.
  for (const status of ['ready', 'applied', 'present', 'missing', 'ambiguous', 'overlap', 'invalid']) assert.ok(EDIT_STATES[status], status);
});
