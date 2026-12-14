// Word-level diff used to show what an edit changes.

// Words, runs of whitespace, and single punctuation characters. LaTeX
// commands such as \cite split into "\" and "cite", which keeps the diff
// readable when only an argument changes.
const TOKEN = /\s+|[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu;

// Above this many table cells (about 3000 tokens a side) the diff is skipped
// and the whole text is shown as replaced. The cap also keeps every table
// value within 16 bits.
const MAX_CELLS = 9000000;

export function tokenize(text) {
  return String(text).match(TOKEN) || [];
}

// Returns [{type: 'same' | 'del' | 'add', text}], with neighbours of the same
// type merged.
export function diffWords(before, after) {
  const a = tokenize(before);
  const b = tokenize(after);

  // Shared prefix and suffix cost nothing and shrink the table.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const parts = [];
  const push = (type, text) => {
    if (!text) return;
    const last = parts[parts.length - 1];
    if (last && last.type === type) last.text += text;
    else parts.push({ type, text });
  };

  push('same', a.slice(0, start).join(''));
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);

  if (midA.length * midB.length > MAX_CELLS) {
    push('del', midA.join(''));
    push('add', midB.join(''));
  } else {
    for (const part of lcsDiff(midA, midB)) push(part.type, part.text);
  }
  push('same', a.slice(endA).join(''));
  return parts;
}

function lcsDiff(a, b) {
  const rows = a.length + 1;
  const cols = b.length + 1;
  // table[i][j] = length of the longest common subsequence of a[i:] and b[j:].
  const table = new Uint16Array(rows * cols);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * cols + j] =
        a[i] === b[j]
          ? table[(i + 1) * cols + j + 1] + 1
          : Math.max(table[(i + 1) * cols + j], table[i * cols + j + 1]);
    }
  }
  const parts = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      parts.push({ type: 'same', text: a[i] });
      i++;
      j++;
    } else if (table[(i + 1) * cols + j] >= table[i * cols + j + 1]) {
      parts.push({ type: 'del', text: a[i++] });
    } else {
      parts.push({ type: 'add', text: b[j++] });
    }
  }
  while (i < a.length) parts.push({ type: 'del', text: a[i++] });
  while (j < b.length) parts.push({ type: 'add', text: b[j++] });
  return parts;
}

export function diffStats(parts) {
  let added = 0;
  let removed = 0;
  for (const part of parts) {
    const words = (part.text.match(/[\p{L}\p{N}]+/gu) || []).length;
    if (part.type === 'add') added += words;
    if (part.type === 'del') removed += words;
  }
  return { added, removed };
}
