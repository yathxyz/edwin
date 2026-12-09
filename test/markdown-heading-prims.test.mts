import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';

const ed = await startEdwin({ workers: false });
const ev = (src: string) => ed.eval(src);

function buffer(name: string, text: string) {
  const b = ed.Ed.getBufferCreate(name);
  ed.Ed.setWindowBuffer(b); b.text = text; b.pt = 0;
  return b;
}

test('bounded literal probes in either direction preserve point and match data', () => {
  const prefix = 'outside NEEDLE ', suffix = ' NEEDLE outside';
  const text = prefix + 'x'.repeat(4095) + 'NEEDLE..needle..NEEDLE' + 'x'.repeat(4095) + suffix;
  const b = buffer('literal-positions.txt', text), lo = prefix.length + 1, hi = text.length - suffix.length + 1;
  ed.Ed.restrictBuffer(b, lo - 1, hi - 1);
  ed.Ed.editText(b, lo - 1, 1, 'y'); // Search the edited, multi-chunk rope.
  const first = text.indexOf('NEEDLE', prefix.length) + 1, last = text.lastIndexOf('NEEDLE', hi - 2) + 1;
  const find = (s: string, a: number, z: number) => ev(`(buffer-find-string ${JSON.stringify(s)} ${a} ${z})`);
  ev(`(goto-char ${hi}) (string-match "keep" "keep me")`);
  assert.equal(find('NEEDLE', lo, hi), first);
  assert.equal(find('NEEDLE', hi, lo), last);
  assert.equal(find('NEEDLE', first + 1, last + 5), false, 'neither partial match fits; the lowercase spelling is not exact');
  assert.equal(find('NEEDLE', last + 5, first + 1), false);
  assert.equal(find('NEEDLE', first + 6, first), first);
  assert.equal(find('', hi, lo), hi);
  assert.throws(() => find('outside', lo - 1, hi));
  assert.equal(ev('(point)'), hi);
  assert.equal(ev('(match-string 0 "keep me")'), 'keep');
});

test('buffer operations and outline queries reject fractional positions instead of rounding them down', async t => {
  for (const call of [
    '(buffer-find-string "#" 1.9 5)', '(buffer-find-string "#" 1 5.9)',
    '(replace-region 1.9 5 "!")', '(replace-region 1 5.9 "!")',
    '(narrow-to-region 1.9 5)', '(narrow-to-region 1 5.9)',
    '(markdown-heading-level 1.9)', '(markdown-fence-bounds 5.9)',
  ]) await t.test(call, () => {
    buffer('fractional-positions.md', '# A\n```\ncode');
    ev('(widen) (markdown-mode)');
    assert.throws(() => ev(call), { kind: 'wrong-type-argument' });
  });
});

test('buffer search, restriction and replacement accept live marker endpoints', () => {
  const b = buffer('marker-endpoints.txt', 'xoldy');
  assert.equal(ev(`(let ((a (copy-marker 2)) (z (copy-marker 5 #t)))
                     (narrow-to-region a z)
                     (replace-region a z "new text")
                     (buffer-find-string "text" a z))`), 6);
  assert.equal(b.text, 'xnew texty');
});

test('a fence starting at the narrowed point-max has no accessible opener', () => {
  buffer('hidden-fence.md', '# A\n```\nbody');
  ev('(markdown-mode) (narrow-to-region 1 5)');
  assert.equal(ev('(markdown-fence-bounds (point-max))'), false);
  assert.equal(ev('(markdown-fence-bounds 6)'), false, 'query beyond the restriction');
});

test('outline lexer queries respect derived modes, fences, front matter and narrowed boundaries', () => {
  const text = ['---', '# Metadata', '---', '# Parent', '~~~lang', '## Literal', '~~~',
    '### Child # inline', '```', 'unterminated'].join('\n');
  const b = buffer('lexer-positions.md', text), at = (s: string) => text.indexOf(s) + 1;
  ev('(define-derived-mode heading-test-mode markdown-mode "Heading Test" #f) (heading-test-mode)');
  const open = at('~~~lang'), closeEnd = at('\n~~~\n') + 4;
  const parent = at('# Parent'), child = at('### Child'), end = text.length + 1;
  assert.equal(ev(`(md-next 1)`), parent);
  for (const pos of [at('# Metadata'), at('## Literal'), at('# inline')])
    assert.equal(ev(`(markdown-heading-level ${pos})`), 0);
  assert.equal(ev(`(markdown-heading-level ${child})`), 3);
  for (const pos of [open + 2, at('## Literal') + 3, closeEnd])
    assert.equal(ev(`(equal? (markdown-fence-bounds ${pos}) '(${open} . ${closeEnd}))`), true);
  assert.equal(ev(`(equal? (markdown-fence-bounds ${end}) '(${at('```')} . ${end}))`), true);
  assert.equal(ev(`(markdown-fence-bounds ${child})`), false);
  ed.Ed.restrictBuffer(b, child - 1, end - 1);
  assert.equal(ev(`(md-prev ${child})`), false);
  assert.equal(ev(`(md-current ${end})`), child);
  assert.equal(ev(`(md-next ${child + 1})`), false);
  assert.equal(ev(`(md-level ${parent})`), 0);
  ev(`(goto-char ${child + 5})`);
  assert.equal(ev('(markdown-at-heading-p)'), true);
  ev('(fundamental-mode)');
  assert.equal(ev('(markdown-at-heading-p)'), false);
});

test('headline motions skip descendants, stop at a superior level, and partially satisfy counts', () => {
  const text = '# A\nfirst\n#### deep\n##### deeper\n#### peer\n## shallow\n#### tail\n# B';
  const b = buffer('outline-motions.md', text), at = (s: string) => text.indexOf(s) + 1;
  ev('(markdown-mode)');
  ev(`(goto-char ${at('first')}) (markdown-previous-visible-heading)`);
  assert.equal(ev('(point)'), 1);
  assert.equal(ev(`(equal? (md-children 1) '(${at('#### deep\n')} ${at('#### peer')} ${at('## shallow')} ${at('#### tail')}))`), true);
  ev(`(goto-char ${at('#### deep\n')}) (markdown-forward-heading-same-level 3)`);
  assert.equal(ev('(point)'), at('#### peer'));
  ev('(markdown-backward-heading-same-level) (outline-up-heading 9)');
  assert.equal(b.pt, 0);
  ev(`(goto-char ${at('first')})`);
  assert.throws(() => ev('(outline-up-heading)'), /Already at top level/);
  assert.equal(ev('(point)'), at('first'));
  ev('(markdown-next-visible-heading 100)');
  assert.equal(ev('(point)'), at('# B'));
  assert.throws(() => ev('(markdown-next-visible-heading)'), /No following headline/);
});
