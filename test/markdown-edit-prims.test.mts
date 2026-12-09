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
