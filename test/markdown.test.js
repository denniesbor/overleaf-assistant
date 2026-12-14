import test from 'node:test';
import assert from 'node:assert/strict';
import { isFileContent, parseBlocks, parseInline } from '../extension/lib/markdown.js';

function flat(nodes) {
  return nodes.map((node) => (node.children ? `${node.type}(${flat(node.children)})` : `${node.type}:${node.text}`)).join('|');
}

test('a reply with a latex block and notes', () => {
  const blocks = parseBlocks('Here it is:\n\n```latex\n\\section{Intro}\nText with $x_i$.\n```\n\n- tightened wording\n- fixed a typo');
  assert.deepEqual(
    blocks.map((block) => block.type),
    ['para', 'code', 'list'],
  );
  assert.deepEqual(blocks[1], { type: 'code', lang: 'latex', text: '\\section{Intro}\nText with $x_i$.', closed: true });
  assert.equal(blocks[2].ordered, false);
  assert.equal(blocks[2].items.length, 2);
});

test('a code block still being written is marked open', () => {
  const [block] = parseBlocks('```latex\n\\begin{equation}\n  a = b');
  assert.equal(block.closed, false);
  assert.equal(block.text, '\\begin{equation}\n  a = b');
});

test('Markdown inside a code block is left alone', () => {
  const [block] = parseBlocks('```\n# not a heading\n- not a list\n**not bold**\n```');
  assert.equal(block.text, '# not a heading\n- not a list\n**not bold**');
});

test('a longer fence can hold a shorter one', () => {
  const [block] = parseBlocks('````markdown\n```latex\nx\n```\n````');
  assert.equal(block.text, '```latex\nx\n```');
  assert.equal(block.closed, true);
});

test('headings, rules, quotes and ordered lists', () => {
  const blocks = parseBlocks('## Problems\n\n1. first\n2. second\n   continued\n\n> quoted\n> text\n\n---\n\n3. third');
  assert.deepEqual(
    blocks.map((block) => block.type),
    ['heading', 'list', 'quote', 'rule', 'list'],
  );
  assert.equal(blocks[0].level, 2);
  assert.equal(blocks[1].ordered, true);
  assert.equal(flat(blocks[1].items[1]), 'text:second\ncontinued');
  assert.equal(flat(blocks[2].inline), 'text:quoted\ntext');
  assert.equal(blocks[4].start, 3);
});

test('inline code, bold, italic and links', () => {
  assert.equal(
    flat(parseInline('Use `\\cite{a}` and **bold *nested* text** or *italic*, see [docs](https://example.com/a).')),
    'text:Use |code:\\cite{a}|text: and |bold(text:bold |italic(text:nested)|text: text)|text: or |italic(text:italic)|text:, see |link(text:docs)|text:.',
  );
});

test('LaTeX is not mistaken for emphasis', () => {
  // Underscores never mean emphasis.
  assert.equal(flat(parseInline('rename my_var_name and x_i_j')), 'text:rename my_var_name and x_i_j');
  // Stars with spaces around them are multiplication, not italics.
  assert.equal(flat(parseInline('a * b * c')), 'text:a * b * c');
  // Starred commands stay literal.
  assert.equal(flat(parseInline('use \\section*{A} and \\section*{B}')), 'text:use \\section*{A} and \\section*{B}');
  // Escapes keep their backslash.
  assert.equal(flat(parseInline('50\\% of \\$10 and a\\_b')), 'text:50\\% of \\$10 and a\\_b');
});

test('math is kept verbatim', () => {
  assert.equal(flat(parseInline('so $a_i * b_j * c$ holds')), 'text:so |math:$a_i * b_j * c$|text: holds');
  assert.equal(flat(parseInline('and $$E = mc^2$$ too')), 'text:and |math:$$E = mc^2$$|text: too');
  assert.equal(flat(parseInline('inline \\(x^2\\) here')), 'text:inline |math:\\(x^2\\)|text: here');
  // Prices are not math.
  assert.equal(flat(parseInline('costs $5 and $10 today')), 'text:costs $5 and $10 today');
});

test('only http and https links become links', () => {
  assert.equal(flat(parseInline('[x](javascript:alert(1))')), 'text:[x](javascript:alert(1))');
  assert.equal(flat(parseInline('[x](data:text/html,hi)')), 'text:[x](data:text/html,hi)');
  const [link] = parseInline('[x](https://example.com)');
  assert.equal(link.href, 'https://example.com');
});

test('unclosed markers are plain text', () => {
  assert.equal(flat(parseInline('a `tick and **star')), 'text:a `tick and **star');
});

test('which code blocks count as file content', () => {
  assert.ok(isFileContent({ type: 'code', lang: 'latex' }));
  assert.ok(isFileContent({ type: 'code', lang: '' }));
  assert.ok(isFileContent({ type: 'code', lang: 'bibtex' }));
  assert.ok(!isFileContent({ type: 'code', lang: 'bash' }));
  assert.ok(!isFileContent({ type: 'para' }));
});
