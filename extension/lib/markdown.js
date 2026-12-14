// A small Markdown parser for model replies.
//
// It returns a plain tree (no HTML strings), which the panel turns into DOM
// nodes with textContent. Model output can therefore never inject markup.
//
// LaTeX is full of characters Markdown cares about, so the inline rules are
// deliberately narrow: underscores never mean emphasis, and math spans are
// kept verbatim.

const FENCE = /^(\s{0,3})(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;

// Blocks: {type:'code', lang, text, closed}
//         {type:'heading', level, inline}
//         {type:'list', ordered, start, items:[inline, ...]}
//         {type:'quote', inline}
//         {type:'rule'}
//         {type:'para', inline}
export function parseBlocks(source) {
  const lines = String(source).replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let paragraph = [];

  const flush = () => {
    if (paragraph.length) blocks.push({ type: 'para', inline: parseInline(paragraph.join('\n')) });
    paragraph = [];
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];

    const fence = line.match(FENCE);
    if (fence) {
      flush();
      const marker = fence[2];
      const body = [];
      let closed = false;
      for (index++; index < lines.length; index++) {
        const inner = lines[index];
        const closing = inner.trim();
        if (closing.startsWith(marker) && /^(`+|~+)$/.test(closing)) {
          closed = true;
          break;
        }
        body.push(inner);
      }
      blocks.push({ type: 'code', lang: fence[3].toLowerCase(), text: body.join('\n'), closed });
      continue;
    }

    if (!line.trim()) {
      flush();
      continue;
    }

    const heading = line.match(/^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      flush();
      blocks.push({ type: 'heading', level: heading[1].length, inline: parseInline(heading[2]) });
      continue;
    }

    if (/^ {0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      blocks.push({ type: 'rule' });
      continue;
    }

    const item = line.match(/^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/);
    if (item) {
      flush();
      const ordered = /\d/.test(item[2]);
      const items = [];
      let current = [item[3]];
      let look = index + 1;
      for (; look < lines.length; look++) {
        const next = lines[look];
        const nextItem = next.match(/^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/);
        if (nextItem && /\d/.test(nextItem[2]) === ordered) {
          items.push(current.join('\n'));
          current = [nextItem[3]];
        } else if (next.trim() && /^\s{2,}/.test(next) && !next.match(FENCE)) {
          // An indented line continues the item above it.
          current.push(next.trim());
        } else {
          break;
        }
      }
      items.push(current.join('\n'));
      blocks.push({
        type: 'list',
        ordered,
        start: ordered ? parseInt(item[2], 10) : 1,
        items: items.map((text) => parseInline(text)),
      });
      index = look - 1;
      continue;
    }

    const quote = line.match(/^ {0,3}>\s?(.*)$/);
    if (quote) {
      flush();
      const body = [quote[1]];
      while (index + 1 < lines.length) {
        const more = lines[index + 1].match(/^ {0,3}>\s?(.*)$/);
        if (!more) break;
        body.push(more[1]);
        index++;
      }
      blocks.push({ type: 'quote', inline: parseInline(body.join('\n')) });
      continue;
    }

    paragraph.push(line);
  }
  flush();
  return blocks;
}

// Inline nodes: {type:'text'|'code'|'math', text}
//               {type:'bold'|'italic', children}
//               {type:'link', href, children}
export function parseInline(source) {
  const text = String(source);
  const nodes = [];
  let plain = '';

  const pushPlain = () => {
    if (plain) nodes.push({ type: 'text', text: plain });
    plain = '';
  };

  for (let at = 0; at < text.length; ) {
    const char = text[at];

    // A backslash keeps the next character literal. This also keeps LaTeX
    // such as \$ and \_ intact, so the backslash itself is preserved.
    if (char === '\\' && at + 1 < text.length) {
      const next = text[at + 1];
      if (next === '(' || next === '[') {
        const close = text.indexOf(next === '(' ? '\\)' : '\\]', at + 2);
        if (close !== -1) {
          pushPlain();
          nodes.push({ type: 'math', text: text.slice(at, close + 2) });
          at = close + 2;
          continue;
        }
      }
      plain += char + next;
      at += 2;
      continue;
    }

    if (char === '`') {
      const run = text.slice(at).match(/^`+/)[0];
      const close = text.indexOf(run, at + run.length);
      if (close !== -1) {
        pushPlain();
        nodes.push({ type: 'code', text: text.slice(at + run.length, close).replace(/^ (.*) $/s, '$1') });
        at = close + run.length;
        continue;
      }
    }

    if (char === '$') {
      const double = text[at + 1] === '$';
      const open = double ? 2 : 1;
      const close = findMathEnd(text, at + open, double);
      if (close !== -1) {
        pushPlain();
        nodes.push({ type: 'math', text: text.slice(at, close + open) });
        at = close + open;
        continue;
      }
    }

    // A star right after a letter, digit or backslash is LaTeX (\section*,
    // a*b), not the start of emphasis.
    if (char === '*' && !(at > 0 && /[\p{L}\p{N}\\]/u.test(text[at - 1]))) {
      const strong = text[at + 1] === '*';
      const marker = strong ? '**' : '*';
      const close = findEmphasisEnd(text, at + marker.length, marker);
      if (close !== -1) {
        pushPlain();
        nodes.push({
          type: strong ? 'bold' : 'italic',
          children: parseInline(text.slice(at + marker.length, close)),
        });
        at = close + marker.length;
        continue;
      }
    }

    if (char === '[') {
      const link = text.slice(at).match(/^\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/);
      if (link) {
        pushPlain();
        nodes.push({ type: 'link', href: link[2], children: parseInline(link[1]) });
        at += link[0].length;
        continue;
      }
    }

    plain += char;
    at++;
  }
  pushPlain();
  return nodes;
}

// Inline math must close on the same line and may not start or end with a
// space, which keeps prices such as "$5 and $10" as plain text.
function findMathEnd(text, from, double) {
  if (from >= text.length || (!double && /\s/.test(text[from]))) return -1;
  for (let at = from; at < text.length; at++) {
    const char = text[at];
    if (char === '\\') {
      at++;
      continue;
    }
    if (!double && char === '\n') return -1;
    if (char === '$') {
      if (double) {
        if (text[at + 1] === '$') return at;
        continue;
      }
      if (at === from || /\s/.test(text[at - 1])) return -1;
      return at;
    }
  }
  return -1;
}

// Emphasis must hug its text: "*word*" yes, "a * b * c" no.
function findEmphasisEnd(text, from, marker) {
  if (from >= text.length || /\s/.test(text[from]) || text[from] === '*') return -1;
  for (let at = from; at < text.length; at++) {
    const char = text[at];
    if (char === '\n' && text[at + 1] === '\n') return -1;
    if (char === '\\' || char === '`') {
      if (char === '`') {
        const close = text.indexOf('`', at + 1);
        if (close !== -1) at = close;
      } else {
        at++;
      }
      continue;
    }
    if (text.startsWith(marker, at) && !/\s/.test(text[at - 1])) {
      // "**bold**" must not close on the first star of a longer run.
      if (marker === '*' && text[at + 1] === '*') {
        at++;
        continue;
      }
      // Emphasis ends at a word boundary, so "*a*b" does not close here.
      if (/[\p{L}\p{N}]/u.test(text[at + marker.length] || '')) continue;
      return at;
    }
  }
  return -1;
}

// True for a code block whose content is meant for the file rather than, say,
// a shell command or a log excerpt.
export function isFileContent(block) {
  return block.type === 'code' && ['', 'latex', 'tex', 'bibtex', 'bib', 'text', 'plaintext', 'markdown', 'md'].includes(block.lang);
}
