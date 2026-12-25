import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';
import { sharedFrames } from './excerpt-list-shared-fixture.mts';

const { Ed, L } = await excerptFixture();
const md = (header: string, body: string) => `~~~text ${header}\n${body}\n~~~\n`;
const org = ['#+name: fragment', '#+begin_src text', 'blue', 'green', '#+end_src',
  '#+BEGIN_SRC text :tangle words.txt :noweb yes', 'prefix', '  <<fragment>>', 'tail', '#+END_SRC',
  '#+begin_src text :tangle words.txt', 'last', '#+end_src', ''].join('\r\n');
const expected = 'prefix\n  blue\n  green\ntail\n\nlast\n';

test('an unrelated broken target does not retire or prevent editing a selected preview', () => {
  const b = Ed.getBufferCreate('isolation.md'); b.text = md('tangle=a', 'abc') + md('noweb tangle=b', 'other');
  const v = Ed.makeTanglePreview(b, 'isolation', 'a');
  Ed.applyOps(b, [[b.text.indexOf('other'), 'other', '<<missing>>']]);
  assert.equal(v.text, 'abc\n');
  const again = Ed.makeTanglePreview(b, 'isolation', 'a');
  Ed.setWindowBuffer(v); v.pt = 1;
  Ed.applyOps(v, [[1, 0, 'X']]); assert.equal(again.text, 'aXbc\n');
  assert.throws(() => Ed.makeTanglePreview(b, 'isolation', 'b'), /no block named missing/);
});

test('discovery and multiple target previews share one source snapshot per prose revision', () => {
  const b = Ed.getBufferCreate('shared-index.md'); b.text = md('tangle=a', 'one') + md('tangle=b', 'two');
  let reads = 0;
  Object.defineProperty(b, 'text', { configurable: true, get() { ++reads; return b.rope.toString(); } });
  try {
    L.call('tangle-target-names', [b, 'book']);
    const a = Ed.makeTanglePreview(b, 'book', 'a'), other = Ed.makeTanglePreview(b, 'book', 'b');
    assert.equal(reads, 1, 'one source read for initial discovery and both previews');
    Ed.applyOps(b, [[0, 0, 'prose\n']]);
    assert.equal(reads, 2, 'one more source read for both live previews');
    assert.deepEqual([a.text, other.text], ['one\n', 'two\n']);
  } finally { delete b.text; }
});

test('aggregate generated output is cut off before a later malformed contributor is rendered', () => {
  const b = Ed.getBufferCreate('bounded.md');
  b.text = md('#row', 'x'.repeat(1024)) + md('tangle=b noweb', '<<row>>'.repeat(34)).repeat(2) + md('tangle=b noweb', '<<late>>');
  assert.throws(() => Ed.makeTanglePreview(b, 'bounded', 'b'), /limit|too much|exceeds/i);
});

test('a trailing expansion newline replaced by the final separator is counted only once', () => {
  const b = Ed.getBufferCreate('suffix-budget.md'), size = 65_536; // documented generated-text budget
  const content = 'x'.repeat(size - 1) + '\n';
  b.text = md('#row', content) + md('noweb tangle=b', '<<row>>');
  const v = Ed.makeTanglePreview(b, 'suffix-budget', 'b');
  assert.equal(v.text, content);
  assert.equal(Ed.tangleOrigin(v, size - 1)?.pos, b.text.indexOf('<<row>>'));
});

test('bounded selected planning also charges references that expand to nothing', () => {
  const b = md('#empty', '') + md('noweb tangle=b', '<<empty>>'.repeat(40));
  const index = EdBabelCore.tangleIndex(b, 'book');
  const [block] = index.blocks('b');
  assert.throws(() => index.project('b', { work: block.bodyEnd - block.bodyStart + 10 }), /work/i);
  assert.equal(index.project('b')?.text, '\n', 'a later selection gets its own budget');
});

test('A heading ends an Org source block that has no closer, and the block below it stays its own', () => {
  const plan = (text: string) => EdBabelCore.babelTanglePlan({ text, base: 'n', sourceName: 'n.org' }) as { files?: [string, string][]; error?: string };
  const next = '* Next\n#+begin_src sh :tangle two.sh\necho two\n#+end_src\n';
  assert.deepEqual(plan('#+begin_src sh\necho one\n' + next).files, [['two.sh', 'echo two\n']]);
  const open = plan('#+begin_src sh :tangle one.sh\necho one\n' + next);
  assert.match(open.error ?? '', /Unclosed Org source block/); assert.equal(open.files, undefined);
});

test('Org :tangle preview discovers named text; CRLF, repeated prefixes and separators have exact origins', () => {
  const b = Ed.getBufferCreate('literal.org'); b.text = org;
  assert.equal(L.S.write(L.call('tangle-target-names', [b, 'literal'])), '("words.txt")');
  const v = Ed.makeTanglePreview(b, 'literal', 'words.txt');
  assert.deepEqual(Buffer.from(v.text, 'utf8'), Buffer.from(expected, 'utf8'));
  const at = (out: number, src: number) => assert.equal(Ed.tangleOrigin(v, out)?.pos, src);
  at(0, org.indexOf('prefix')); at(6, org.indexOf('prefix') + 6);
  at(expected.indexOf('blue'), org.indexOf('<<fragment>>'));
  at(expected.indexOf('  green'), org.indexOf('  <<fragment>>'));
  at(expected.indexOf('green'), org.indexOf('<<fragment>>'));
  at(expected.indexOf('\n\n'), org.lastIndexOf('#+begin_src'));
  at(expected.lastIndexOf('\n'), org.indexOf('last') + 4);
  Ed.setWindowBuffer(v); v.pt = expected.indexOf('blue') + 1;
  assert.throws(() => Ed.applyOps(v, [[expected.indexOf('blue') + 1, 0, 'Q']]), /writable|live excerpt/i);
  v.pt = 1;
  Ed.applyOps(v, [[1, 0, 'Z']]); assert.equal(b.text, org.replace('prefix', 'pZrefix'));
  assert.equal(v.text, expected.replace('prefix', 'pZrefix'));
});

test('Org opener and closer keyword spans cannot be retyped to inherit a writable preview', () => {
  for (const token of ['#+BEGIN_SRC', '#+END_SRC']) {
    const b = Ed.getBufferCreate(`identity-${token}.org`); b.text = org;
    const v = Ed.makeTanglePreview(b, 'identity', 'words.txt'), at = org.indexOf(token) + token.length - 1;
    Ed.applyOps(b, [[at, org[at], ''], [at, 0, org[at]]]);
    assert.match(v.text, /unavailable.*reopen/i); assert.equal(Ed.tangleOrigin(v, 1), null);
  }
});

test('Org refuses evaluation-bearing headers and noweb calls, including those on named dependencies', () => {
  for (const [header, body] of [[':var x=other()', 'word'], [':noweb yes', '<<other()>>']]) {
    const text = `#+name: part\n#+begin_src text ${header}\n${body}\n#+end_src\n#+begin_src text :tangle x :noweb yes\n<<part>>\n#+end_src`;
    const plan = EdBabelCore.babelTanglePlan({ text, base: 'safe', sourceName: 'safe.org' });
    assert.ok('error' in plan); assert.match(plan.error, /unsupported|cannot evaluate/i);
  }
});

test('reviewing an Org target includes all physically affiliated header text', () => {
  const header = '#+name: main\n#+header: :tangle words.txt\n#+begin_src text\n';
  const text = 'prose\n' + header + 'words\n#+end_src\n';
  const [block] = EdBabelCore.tangleIndex(text, 'paper', 'paper.org').blocks('words.txt');
  assert.equal(text.slice(block.headerStart, block.bodyStart), header);
});

test('Org inherited evaluation headers cannot silently produce a literal export', () => {
  for (const prefix of ['#+property: header-args :var n=other()\n', '* Section\n:PROPERTIES:\n:header-args: :var n=other()\n:END:\n']) {
    const text = prefix + '#+begin_src text :tangle words.txt\nword\n#+end_src\n';
    const plan = EdBabelCore.babelTanglePlan({ text, base: 'book', sourceName: 'book.org' });
    assert.ok('error' in plan); assert.match(plan.error, /unsupported.*header/i);
  }
});

test('explicit Org tangle writes exact UTF-8 bytes but Org is not admitted to block execution', async t => {
  const { dir, note, oracle, stop } = await sharedFrames({}); t.after(stop);
  const id = 'paper.org'; note(id, org); await oracle.open(id);
  const reply = await oracle.reviewedTangle({ buf: id, cmd: 'babel-tangle' }, [join(dir.dirs.notes, 'words.txt')]);
  assert.equal(reply.error, undefined, JSON.stringify(reply.error));
  assert.deepEqual(readFileSync(join(dir.dirs.notes, 'words.txt')), Buffer.from(expected));
  const denied = await oracle.request({ t: 'call', buf: id, cmd: 'babel-execute-src-block', args: [] });
  assert.match(denied.error?.report ?? '', /Markdown|No source block/);
});

const orgFiles = (text: string) => {
  const plan = EdBabelCore.babelTanglePlan({ text, base: 'n', sourceName: 'n.org' });
  return 'error' in plan ? plan.error : Object.fromEntries(plan.files);
};
const orgBlock = (body: string, header = ':tangle o.txt') => `#+begin_src text ${header}\n${body}\n#+end_src\n`;

test('Org drops the quoting comma of an indented row, and the preview keeps every other character\'s origin', () => {
  const text = orgBlock('- a\n  ,* b\n  ,#+c\n  ,,* d\n  ,e');
  assert.deepEqual(orgFiles(text), { 'o.txt': '- a\n  * b\n  #+c\n  ,* d\n  ,e\n' });
  const b = Ed.getBufferCreate('comma.org'); b.text = text;
  const v = Ed.makeTanglePreview(b, 'comma', 'o.txt'), at = v.text.indexOf('* b');
  assert.deepEqual([at - 2, at, at + 2].map(p => Ed.tangleOrigin(v, p)?.pos), [text.indexOf('  ,* b'), text.indexOf('* b'), text.indexOf('* b') + 2]);
  Ed.setWindowBuffer(v); v.pt = at + 2;
  Ed.applyOps(v, [[at + 2, 0, 'Q']]);
  assert.equal(b.text, text.replace('* b', '* Qb')); assert.equal(v.text, '- a\n  * Qb\n  #+c\n  ,* d\n  ,e\n');
});

test(':tangle yes names Emacs Lisp output .el', () => {
  assert.deepEqual(orgFiles('#+begin_src emacs-lisp :tangle yes\n(a)\n#+end_src\n#+begin_src elisp :tangle yes\n(b)\n#+end_src\n'), { 'n.el': '(a)\n\n(b)\n' });
});

test(':tangle yes names a shell block after its shell, as Emacs does', () => {
  assert.deepEqual(orgFiles(['sh', 'bash', 'zsh'].map(l => `#+begin_src ${l} :tangle yes\necho ${l}\n#+end_src\n`).join('')),
    { 'n.sh': 'echo sh\n', 'n.bash': 'echo bash\n', 'n.zsh': 'echo zsh\n' });
});

test('Org source inside a quote, a special block or after an unclosed block is exported; verbatim blocks hide theirs', () => {
  const src = orgBlock('in');
  for (const type of ['quote', 'center', 'details'])
    assert.deepEqual(orgFiles(`#+begin_${type}\n${src}#+end_${type}\n`), { 'o.txt': 'in\n' }, type);
  for (const type of ['example', 'export', 'comment', 'verse'])
    assert.deepEqual(orgFiles(`#+begin_${type}\n${src}#+end_${type}\n`), {}, type);
  for (const open of ['#+begin_quote\n', '#+begin_example\n', '#+begin_example\n* Next\n'])
    assert.deepEqual(orgFiles(`${open}${src}`), { 'o.txt': 'in\n' }, open);
  assert.deepEqual(orgFiles(`#+begin_example\n* Next\n${src}* Last\n#+end_example\n`), { 'o.txt': 'in\n' }, 'a heading ends the example');
});

test('Org exports nothing from COMMENT and ARCHIVE subtrees, but their named text can be used', () => {
  for (const title of ['COMMENT old', 'COMMENT', 'TODO [#A] COMMENT old', 'old :ARCHIVE:', 'old  :a:ARCHIVE:b:'])
    assert.deepEqual(orgFiles(`* ${title}\n${orgBlock('old')}** Kid\n${orgBlock('kid')}* New\n${orgBlock('new')}`), { 'o.txt': 'new\n' }, title);
  for (const title of ['Comment old', 'COMMENTS', 'old COMMENT', 'ARCHIVE', 'old :ARCHIVED:'])
    assert.deepEqual(orgFiles(`* ${title}\n${orgBlock('in')}`), { 'o.txt': 'in\n' }, title);
  assert.deepEqual(orgFiles(`* COMMENT parts\n#+name: part\n${orgBlock('named', '')}* Use\n${orgBlock('<<part>>', ':tangle o.txt :noweb yes')}`), { 'o.txt': 'named\n' });
});

test('Org indentation is removed by columns, so a tab beside spaces stays', () => {
  const text = '  #+begin_src makefile :tangle o.txt\n  all: x\n\tcc\n\t  ,* dd\n  \tee\n \n  #+end_src\n';
  assert.deepEqual(orgFiles(text), { 'o.txt': 'all: x\n\tcc\n\t  * dd\n\tee\n' });
  const b = Ed.getBufferCreate('tabs.org'); b.text = text;
  const v = Ed.makeTanglePreview(b, 'tabs', 'o.txt');
  for (const s of ['all', '\tcc', '* dd', '\tee']) assert.equal(Ed.tangleOrigin(v, v.text.indexOf(s))?.pos, text.indexOf(s), s);
});

test('An Org #+header: row counts more than the arguments of the block below it, and the last row most', () => {
  assert.deepEqual(orgFiles(`#+header: :tangle a.txt\n#+header: :tangle b.txt\n${orgBlock('in')}`), { 'b.txt': 'in\n' });
  assert.deepEqual(orgFiles(`#+header: :tangle no\n${orgBlock('in')}`), {});
});

test('Org headings are read as Org reads them, or a block in use would be left out', () => {
  const titles = (todo: string, words: string[], expected: Record<string, string>) => {
    for (const title of words) assert.deepEqual(orgFiles(`${title}\n${orgBlock('in')}${todo}`), expected, title);
  };
  titles('', ['* a :b-c:ARCHIVE:', '*\tCOMMENT a', '* COMMENT\ta', '* NEXT COMMENT a'], { 'o.txt': 'in\n' });
  titles('', ['* a :b::ARCHIVE:', '* a :é:ARCHIVE:', '* TODO [#12] COMMENT a'], {});
  const own = '#+TODO: NEXT(n) WAIT(w@/!) | OK\n#+seq_todo: LATER\n';
  titles(own, ['* NEXT COMMENT a', '* WAIT [#A] COMMENT a', '* OK COMMENT', '* LATER COMMENT a'], {});
  titles(own, ['* TODO COMMENT a'], { 'o.txt': 'in\n' });
});

test('Org names may hold spaces, for the block and for the reference', () => {
  assert.deepEqual(orgFiles(`#+header: :tangle a.txt\n#+name: my part\n#+begin_src text\nblue\ngreen\n#+end_src\n${orgBlock('x\n  <<my part>>', ':tangle o.txt :noweb yes')}`),
    { 'a.txt': 'blue\ngreen\n', 'o.txt': 'x\n  blue\n  green\n' });
  assert.deepEqual(orgFiles(orgBlock('x<<1 + y>>2', ':tangle o.txt :noweb yes')), { 'o.txt': 'x<<1 + y>>2\n' }, 'an operator is not a reference');
});

test('Org keywords attached to a source block do not cut its name and headers off', () => {
  const block = '#+begin_src text\nin\n#+end_src\n';
  const attached = ['#+caption: One', '#+CAPTION[s]: One', '#+attr_html: :width 3', '#+results:', '#+plot: x'].join('\n') + '\n';
  assert.deepEqual(orgFiles(`#+header: :tangle o.txt\n${attached}${block}`), { 'o.txt': 'in\n' });
  assert.deepEqual(orgFiles(`#+name: part\n${attached}${block}${orgBlock('<<part>>', ':tangle o.txt :noweb yes')}`), { 'o.txt': 'in\n' });
  assert.deepEqual(orgFiles(`#+header: :tangle o.txt\n#+title: Paper\n${block}`), {}, 'a keyword of the file stands alone');
});
