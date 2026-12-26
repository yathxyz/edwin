import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';

const ed = await startEdwin({ workers: false });
const ev = ed.eval;

test('narrow-to-region clamps point, rejects inaccessible regions and leaves the full text intact', () => {
  ev(`(switch-to-buffer (get-buffer-create "region-narrow.txt"))
      (insert "leftMiddleRight") (narrow-to-region 11 5)`);
  assert.equal(ev('(point)'), 11);
  assert.equal(ev('(buffer-string)'), 'Middle');
  assert.equal(ev('(buffer-size)'), 6);
  assert.equal(ev('(buffer-size #f #t)'), 15);
  assert.throws(() => ev('(narrow-to-region 4 8)'), /range/i);
  ev('(insert "!")');
  assert.equal(ev('(buffer-string)'), 'Middle!');
  ev('(widen)');
  assert.equal(ed.text(), 'leftMiddle!Right');
});

test('replace-region honors read-only, relocates markers by affinity and undoes as one command', async () => {
  ev(`(switch-to-buffer (get-buffer-create "region-replace.txt"))
      (insert "0123456789") (goto-char 9)
      (define before (copy-marker 4)) (define after (copy-marker 5 #t))
      (define-command (replace-digits) (interactive) (replace-region 3 7 "xy"))
      (local-set-key "C-c x" 'replace-digits)
      (set-buffer-read-only! #t)`);
  assert.throws(() => ev('(replace-digits)'), /read.only/i);
  assert.equal(ev('(point)'), 9);
  ev('(set-buffer-read-only! #f)');
  await ed.keys('C-c x');
  const positions = () => ev('(vector (marker-position before) (marker-position after))');
  assert.equal(ed.text(), '01xy6789');
  assert.equal(ev('(point)'), 7);
  assert.deepEqual(positions(), [3, 5]);
  await ed.keys('u');
  assert.equal(ed.text(), '0123456789');
  assert.deepEqual(positions(), [4, 5]);
});

test('a trailing blank in a narrowed subtree belongs to its entry, not to the end of the file', () => {
  for (const [command, title, result] of [
    ['markdown-meta-return', '## Two', '## One\n## Two\n\n## '],
    ['markdown-move-subtree-down', '## One', '## Two\n\n## One'],
  ]) {
    ev(`(switch-to-buffer (get-buffer-create "${command}-narrow.md")) (markdown-mode)
        (insert "# Parent\\n## One\\n## Two\\n\\n# Outside\\n")
        (goto-char 1) (markdown-narrow-to-subtree) (search-forward "${title}")
        (${command}) (widen)`);
    assert.equal(ed.text(), `# Parent\n${result}\n# Outside\n`, command);
  }
});

function headingPage(name: string, text: string, state: 'emacs' | 'normal', start: number, end: number, point: number) {
  ev(`(switch-to-buffer (get-buffer-create "${name}.md")) (markdown-mode)
      (insert ${JSON.stringify(text)}) (evil-${state}-state)
      (narrow-to-region ${start} ${end}) (goto-char ${point})`);
}

test('M-RET refuses to split a heading when part of its suffix is inaccessible', () => {
  for (const point of [5, 4]) {
    headingPage(`clipped-title-${point}`, '# Title', 'emacs', 1, 5, point);
    assert.throws(() => ev('(markdown-meta-return)'), /range/i);
    assert.equal(ev('(point)'), point);
    assert.equal(ev('(buffer-string)'), '# Ti');
    assert.equal(ed.text(), '# Title');
  }
});

test('M-RET at heading start or end need not read the inaccessible suffix', () => {
  // Emacs at BOL inserts before the title. Normal goes to the physical EOL first
  // and appends after the accessible entry, even when that end clips the title.
  for (const [state, expected, accessible, point] of [
    ['emacs', '# \n# Title', '# \n# Ti', 3],
    ['normal', '# Ti\n# tle', '# Ti\n# ', 8],
  ] as const) {
    headingPage(`clipped-start-${state}`, '# Title', state, 1, 5, 1);
    ev('(markdown-meta-return)');
    assert.equal(ed.text(), expected, state);
    assert.equal(ev('(buffer-string)'), accessible, state);
    assert.equal(ev('(point)'), point, state);
    assert.equal(ev('evil-state').name, state === 'normal' ? 'insert' : 'emacs');
  }
});

test('M-RET at a physical EOL appends after the entry and preserves its final newline', () => {
  for (const [i, text, end, expected] of [
    [1, 'pre\n# A\nbody\n# B', 13, 'pre\n# A\nbody\n# \n# B'],
    [2, 'pre\n# A\nbody\n', 14, 'pre\n# A\nbody\n# \n'],
    [3, 'pre\n# A\nbody', 13, 'pre\n# A\nbody\n# '],
  ] as const) {
    headingPage(`entry-end-${i}`, text, 'emacs', 5, end, 8);
    ev('(markdown-meta-return)');
    assert.equal(ed.text(), expected);
    assert.equal(ev('(point)'), expected.indexOf('# ') + 1 + '# A\nbody\n# '.length);
  }
});

let listPage = 0;
const ret = 'markdown-outline-enter', metaRet = 'markdown-meta-return';
function typeAfterReturn(text: string, command: string, setup = '') {
  ev(`(switch-to-buffer (get-buffer-create "list-${++listPage}.md")) (markdown-mode)
      (insert ${JSON.stringify(text)}) (evil-emacs-state) (goto-char (point-max))
      ${setup} (${command}) (insert "new")`);
  return ed.text();
}

test('both list commands increment decimal markers without adding Scheme reader punctuation', () => {
  for (const command of [ret, metaRet]) {
    assert.equal(typeAfterReturn('9007199254740994) old', command), '9007199254740994) old\n9007199254740996) new');
    assert.equal(typeAfterReturn('\u00a0009.\u00a0old', command), '\u00a0009.\u00a0old\n\u00a010. new');
  }
});

test('RET and M-RET distinguish an empty task, an unchecked sibling, and checkbox-like text', () => {
  for (const [source, afterRet, afterMetaRet] of [
    ['- [X]', 'new', '- [X]\n- new'],
    ['  - [x]\t', '- [x]\tnew', '  - [x]\t\n  - [ ] new'],
    ['- [-]\u00a0task', '- [-]\u00a0task\n- new', '- [-]\u00a0task\n- [ ] new'],
  ]) {
    assert.equal(typeAfterReturn(source, ret), afterRet);
    assert.equal(typeAfterReturn(source, metaRet), afterMetaRet);
  }
});

test('RET respects the configured list marker; M-RET continues literal Markdown prefixes', () => {
  const saved = ev('notes-list-item-regexp');
  try {
    ev('(set! notes-list-item-regexp "^([ ]*)([0-9]+:)[ ]+(.*)$")');
    assert.equal(typeAfterReturn('  09: [x] old', ret), '  09: [x] old\n  10: [ ] new');
    assert.equal(typeAfterReturn('09: old', metaRet), '09: old\n# new');
    assert.equal(typeAfterReturn('- old', ret), '- old\nnew');
    assert.equal(typeAfterReturn('- old', metaRet), '- old\n- new');
  } finally { ev(`(set! notes-list-item-regexp ${JSON.stringify(saved)})`); }
});

test('RET does not continue a fenced list or active selection; M-RET recognizes literal fenced bullets', () => {
  // The opener is hidden, but narrowing does not change Markdown syntax.
  const fenced = '~~~text\n- old';
  assert.equal(typeAfterReturn(fenced, ret, '(narrow-to-region 9 (point-max))'), fenced + '\nnew');
  assert.equal(typeAfterReturn(fenced, metaRet, '(narrow-to-region 9 (point-max))'), fenced + '\n- new');
  assert.equal(typeAfterReturn('- old', ret, '(set-mark 3)'), '- old\nnew');
  assert.equal(typeAfterReturn('- old', ret, '(set-mark (point))'), '- old\n- new');
});

/* TEXT with | at point. Undo starts from it. */
let keyPage = 0;
function pageAt(text: string, state: 'emacs' | 'insert' | 'normal' = 'insert') {
  const at = text.indexOf('|');
  ev(`(switch-to-buffer (get-buffer-create "keys-${++keyPage}.md")) (markdown-mode)
      (insert ${JSON.stringify(text.replace('|', ''))}) (evil-normal-state) (evil-${state}-state) (goto-char ${at + 1})`);
  ed.Ed.clearUndo(ed.E.current);
}
const marked = () => ed.text().slice(0, ed.point()) + '|' + ed.text().slice(ed.point());

test('RET before a list marker opens a line above the item; at its text, the item keeps its checkbox', async () => {
  for (const [before, after] of [
    ['|- foo\n', '\n|- foo\n'],
    ['- foo\n|  - bar\n', '- foo\n\n|  - bar\n'],
    ['- foo\n  |- bar\n', '- foo\n  \n  |- bar\n'],
    ['-| foo\n', '-\n| foo\n'],
    ['- [| ] foo\n', '- [ ] \n- [| ] foo\n'],
    ['- [x|] foo\n', '- [ ] \n- [x|] foo\n'],
    ['- [x]| foo\n', '- [ ] \n- [x]| foo\n'],
    ['- |foo\n', '- \n- |foo\n'],
    ['9. |foo\n', '9. \n10. |foo\n'],
    ['- [x] |foo\n', '- [ ] \n- [x] |foo\n'],
    ['- |[x] foo\n', '- [ ] \n- |[x] foo\n'],
    ['  1. |[ ] \n', '  1. [ ] \n  2. |[ ] \n'],
    ['- [x] fo|o\n', '- [x] fo\n- [ ] |o\n'],
    ['- [x] fo|[o]\n', '- [x] fo\n- [ ] |[o]\n'],
  ]) {
    pageAt(before); await ed.keys('RET');
    assert.equal(marked(), after, before);
    await ed.keys('ESC u'); assert.equal(ed.text(), before.replace('|', ''));
  }
});

test('RET and M-RET in a quote go on with it; RET on an empty line of it leaves the innermost quote', async () => {
  for (const state of ['insert', 'emacs'] as const) for (const [before, afterRet, afterMetaRet] of [
    ['> foo|\n', '> foo\n> |\n'],
    ['> a\r\n> fo|o\r\n', '> a\r\n> fo\r\n> |o\r\n'],
    ['- a\n  > b|\n', '- a\n  > b\n  > |\n'],
    ['> > foo|\n', '> > foo\n> > |\n'],
    ['>   foo|\n', '>   foo\n>   |\n'],
    ['> |foo\n', '> \n> |foo\n'],
    ['|> foo\n', '\n|> foo\n', '> \n> |foo\n'],
    ['> foo\n> |\n', '> foo\n|\n', '> foo\n> \n> |\n'],
    ['> > |\n', '> |\n', '> > \n> > |\n'],
    ['> - foo|\n', '> - foo\n> - |\n'],
    ['> 9. [x] fo|o\n', '> 9. [x] fo\n> 10. [ ] |o\n'],
    ['> - |\n', '> |\n', '> - \n> - |\n'],
    ['>   - |\n', '> - |\n', '>   - \n>   - |\n'],
    // An empty line of code in a quote is code, and a > in code that is not quoted is text.
    ['> ```\n> |\n> ```\n', '> ```\n> \n> |\n> ```\n'],
    ['> ```\n>|\n> ```\n', '> ```\n>\n>|\n> ```\n'],
    ['```\n> foo|\n```\n', '```\n> foo\n|\n```\n', '```\n> foo\n# |\n```\n'],
  ]) for (const [key, after] of [['RET', afterRet], ['M-RET', afterMetaRet ?? afterRet]]) {
    pageAt(before, state); await ed.keys(key);
    assert.equal(marked(), after, `${state} ${key} ${before}`);
  }
  pageAt('> fo|o\n', 'normal'); await ed.keys('M-RET'); assert.equal(marked(), '> foo\n> |\n');
});

test('RET, TAB and S-TAB have their Markdown commands with Evil off too', async () => {
  pageAt('- foo|\n', 'emacs'); ev('(evil-mode -1)');
  try {
    await ed.keys('RET'); assert.equal(marked(), '- foo\n- |\n');
    await ed.keys('TAB'); assert.equal(ed.text(), '- foo\n  - \n');
    pageAt('# A|\nbody\n', 'emacs'); await ed.keys('S-TAB');
    assert.equal(ev('this-command')?.name ?? ed.E.lastCommand, 'markdown-global-cycle');
  } finally { ev('(evil-mode 1)'); }
});

test('a new item above leaves point alone in a read-only buffer and takes the line ending of its line', async () => {
  for (const key of ['RET', 'M-RET']) {
    pageAt('1. |foo\r\n'); await ed.keys(key); assert.equal(marked(), '1. \r\n2. |foo\r\n');
    pageAt('- |foo\n'); ev('(set-buffer-read-only! #t)');
    await ed.keys(key); assert.equal(marked(), '- |foo\n', key);
    pageAt('>| foo\n'); ev('(set-buffer-read-only! #t)');
    await ed.keys(key); assert.equal(marked(), '>| foo\n', key);
  }
});

test('M-RET before the text of an item or a heading inserts the sibling above it and splits no marker', async () => {
  for (const [before, after] of [
    ['|- foo\n', '- |\n- foo\n'],
    ['-| foo\n', '- |\n- foo\n'],
    ['  |- foo\n', '  - |\n  - foo\n'],
    ['- [|x] foo\n', '- [ ] |\n- [x] foo\n'],
    ['|3) foo\n', '3) |\n4) foo\n'],
    ['- [x] |foo\n', '- [ ] \n- [x] |foo\n'],
    ['- [x] foo|\n', '- [x] foo\n- [ ] |\n'],
    ['> - a|\n', '> - a\n> - |\n'],
    ['> - a|b\n', '> - a\n> - |b\n'],
    ['> > 1. [x] a|\n', '> > 1. [x] a\n> > 2. [ ] |\n'],
    ['|> - foo\n', '> - |\n> - foo\n'],
    ['> - |foo\n', '> - \n> - |foo\n'],
    ['#|# foo\nbody\n', '## |\n## foo\nbody\n'],
    ['##| foo\nbody\n', '## |\n## foo\nbody\n'],
    ['## |foo\nbody\n', '## \n## |foo\nbody\n'],
  ]) {
    pageAt(before); await ed.keys('M-RET');
    assert.equal(marked(), after, before);
    await ed.keys('ESC u'); assert.equal(ed.text(), before.replace('|', ''));
  }
});

test('a partly done [-] checkbox is toggled to done and not counted as done', async () => {
  pageAt('- P\n  - [-] a|\n  - [-] b\n  - [x] c\n', 'normal');
  await ed.keys('C-c C-x C-b'); assert.equal(ed.text(), '- P (2/3)\n  - [x] a\n  - [-] b\n  - [x] c\n');
  await ed.keys('C-c C-x C-b'); assert.equal(ed.text(), '- P (1/3)\n  - [ ] a\n  - [-] b\n  - [x] c\n');
});

test('checkboxes are counted past blank lines and code between the items of one list', async () => {
  for (const [before, after] of [
    ['- P\n\n  - [ ] a|\n\n  - [x] b\n\n- Q\n  - [ ] c\n', '- P (2/2)\n\n  - [x] a\n\n  - [x] b\n\n- Q\n  - [ ] c\n'],
    ['- P (1/2)\n  - [x] a\n    ```\n    - [ ] code\n    ```\n  - [ ] b|\n', '- P (2/2)\n  - [x] a\n    ```\n    - [ ] code\n    ```\n  - [x] b\n'],
    ['- P\n\nText\n\n  - [ ] a|\n', '- P\n\nText\n\n  - [x] a\n'],
  ]) {
    pageAt(before, 'normal'); await ed.keys('C-c C-x C-b'); assert.equal(ed.text(), after);
  }
});

test('checking the items of a long list at the left margin does not search for a parent', () => {
  pageAt('|' + '- [ ] a\n\n'.repeat(3000), 'normal');
  ev('(evil-visual-line) (goto-char (point-max)) (markdown-toggle-checkbox)');
  assert.equal(ed.text(), '- [x] a\n\n'.repeat(3000));
});

test('indenting a selection leaves its blank lines empty', async () => {
  pageAt('|- a\n\n- b\n', 'normal'); await ed.keys('V 2 j TAB');
  assert.equal(ed.text(), '  - a\n\n  - b\n');
});

test('edits at the end of a narrowed region of whole lines keep the line outside it apart', async () => {
  for (const [command, point, result] of [
    ['M-j', 1, '# B\nb\n# A\na\n# C\nc\n'],
    ['M-RET', 7, '# A\na\n# B\nb\n# \n# C\nc\n'],
  ] as const) {
    pageAt('|# A\na\n# B\nb\n# C\nc\n', 'normal');
    ev(`(narrow-to-region 1 13) (goto-char ${point})`);
    await ed.keys(command); ev('(widen)');
    assert.equal(ed.text(), result, command);
    await ed.keys('ESC u'); assert.equal(ed.text(), '# A\na\n# B\nb\n# C\nc\n', command);
  }
});
