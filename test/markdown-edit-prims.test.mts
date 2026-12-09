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
