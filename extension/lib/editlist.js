// Edit lists: exact replacements written out in full, for the open file.
//
// A message is an edit list when it holds numbered blocks of this shape, each
// marker on a line of its own, starting at the left margin:
//
//   [01]
//   REPLACE
//   the text to find, exactly as it is in the file
//   WITH
//   the text to put in its place
//   END
//
// Anything outside the blocks (a line of instructions above them, say) is not
// part of the list. The text between the markers is taken as it stands, line
// breaks and spacing included. It cannot itself hold a line that is only a
// number in brackets or only one of the three marker words. An edit list is
// not sent to a model: the panel checks it against the file and makes the
// replacements itself, so that what goes into the file is the text of the
// list and nothing else.

const HEADER = /^\[(\d{1,6})\]$/;

// A marker line may carry spaces after it (they come with copying), but none
// before it.
const bare = (line) => String(line).replace(/[ \t]+$/, '');

// What a line is: the number of a block, one of the three marker words, or
// text. The marker words and a bare number in brackets are never text: a
// list in which one of them turns up where it does not belong is malformed,
// whatever was meant.
function kindOf(line) {
  const value = bare(line);
  if (HEADER.test(value)) return 'number';
  if (value === 'REPLACE' || value === 'WITH' || value === 'END') return value;
  return 'text';
}

const linesOf = (text) => String(text || '').replace(/\r\n?/g, '\n').split('\n');

// A number, then REPLACE on the next line that is not empty.
function startsBlock(lines, index) {
  if (kindOf(lines[index]) !== 'number') return false;
  let next = index + 1;
  while (next < lines.length && lines[next].trim() === '') next++;
  return next < lines.length && kindOf(lines[next]) === 'REPLACE';
}

export function looksLikeEditList(text) {
  const lines = linesOf(text);
  for (let i = 0; i < lines.length - 1; i++) if (startsBlock(lines, i)) return true;
  return false;
}

// Returns {edits: [{id, find, insert}], problems: [{id, problem}]}.
//
// A list with problems must not be applied, not even in part. The danger is
// a block that is not closed: the lines after it, markers and all, would pass
// for its replacement text and be written into the file. So every line is
// classed first, and a number or a marker word in the wrong place is a
// problem wherever it stands: inside a text, between blocks, or missing.
export function parseEditList(text) {
  const lines = linesOf(text);
  const edits = [];
  const problems = [];
  const seen = new Set();
  // Where the reading stands: outside any block, after a number, in the text
  // to find, or in the replacement.
  let at = 'outside';
  let id = '';
  let find = [];
  let insert = [];
  const fail = (problem, number = id) => problems.push({ id: number, problem });
  const open = (line) => {
    id = bare(line).match(HEADER)[1];
    find = [];
    insert = [];
    at = 'number';
  };
  const close = () => {
    const edit = { id, find: find.join('\n'), insert: insert.join('\n') };
    if (seen.has(id)) fail('is in the list more than once');
    else if (!edit.find) fail('has nothing between REPLACE and WITH');
    else if (edit.find === edit.insert) fail('would change nothing');
    else edits.push(edit);
    seen.add(id);
    at = 'outside';
  };

  for (const line of lines) {
    const kind = kindOf(line);
    if (at === 'outside') {
      if (kind === 'number') open(line);
      else if (kind !== 'text') fail(`a line reading ${kind} stands outside any numbered block`, '');
    } else if (at === 'number') {
      if (kind === 'REPLACE') at = 'find';
      else if (kind === 'number') {
        fail('is not followed by REPLACE');
        open(line);
      } else if (kind !== 'text' || line.trim() !== '') {
        fail('is not followed by REPLACE');
        at = 'outside';
      }
    } else if (at === 'find') {
      if (kind === 'WITH') at = 'insert';
      else if (kind === 'text') find.push(line);
      else {
        fail('has no WITH line');
        if (kind === 'number') open(line);
        else at = 'outside';
      }
    } else if (kind === 'END') {
      close();
    } else if (kind === 'text') {
      insert.push(line);
    } else {
      fail('has no END line');
      if (kind === 'number') open(line);
      else at = 'outside';
    }
  }
  if (at === 'number') fail('is not followed by REPLACE');
  else if (at === 'find') fail('has no WITH line');
  else if (at === 'insert') fail('has no END line');
  return { edits, problems };
}

// A problem in words, for the author.
export function problemText(entry) {
  return entry.id ? `block [${entry.id}] ${entry.problem}` : entry.problem;
}

// What the page found for each edit. `ready` edits are the ones that will be
// made; the rest are left alone and say why.
export const EDIT_STATES = {
  ready: 'Ready',
  applied: 'Replaced',
  present: 'Already in the file',
  missing: 'Not found',
  ambiguous: 'Found more than once',
  overlap: 'Overlaps another edit',
  invalid: 'Nothing to change',
};

export function countStates(plan) {
  const counts = {};
  for (const entry of plan || []) counts[entry.status] = (counts[entry.status] || 0) + 1;
  return counts;
}

const plural = (count, one, many) => (count === 1 ? `1 ${one}` : `${count} ${many}`);
const numbers = (plan, status) =>
  (plan || [])
    .filter((entry) => entry.status === status)
    .map((entry) => entry.id)
    .join(', ');

// One or two sentences on a checked list, with the numbers of the edits that
// were left alone, since those are the ones to look at.
export function planSummary(plan, fileName) {
  const counts = countStates(plan);
  const total = (plan || []).length;
  const file = fileName || 'the open file';
  const parts = [];
  if (counts.applied) parts.push(`${plural(counts.applied, 'replacement', 'replacements')} made`);
  if (counts.ready) parts.push(`${counts.ready} ready to make`);
  if (counts.present) parts.push(`${counts.present} already in the file`);
  const left = [];
  if (counts.missing) left.push(`not found: ${numbers(plan, 'missing')}`);
  if (counts.ambiguous) left.push(`found more than once: ${numbers(plan, 'ambiguous')}`);
  if (counts.overlap) left.push(`overlapping: ${numbers(plan, 'overlap')}`);
  if (counts.invalid) left.push(`nothing to change: ${numbers(plan, 'invalid')}`);
  let text = `${plural(total, 'edit', 'edits')} for ${file}`;
  if (parts.length) text += `: ${parts.join(', ')}`;
  text += '.';
  if (left.length) text += ` Left alone (${left.join('; ')}).`;
  return text;
}
