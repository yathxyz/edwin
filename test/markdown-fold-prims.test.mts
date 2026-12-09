import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';

const ed = await startEdwin({ workers: false });
const ev = ed.eval;

test('bulk visibility merges owner identities with ordered mode ranges, including an EOF fold', () => {
  ev(`(switch-to-buffer (get-buffer-create "fold-merge.txt"))
      (insert "A\nx\nB\ny\nC\nz\nD\nlast")`);
  const b = ed.E.current, owner = { s: 5, e: 7 };
  ed.Ed.setBufferFolds(b, [owner]);
  ev(`(define target-b (owner-fold-at 5)) (define target-c (make-fold 10 12))
      (fold-open target-b)
      (set-fold-ranges! (list '(2 . 4) '(6 . 8) '(10 . 12) (cons 14 (point-max))) #t)`);
  assert.deepEqual(ed.Ed.getBufferFolds(b), [{ s: 1, e: 3 }, owner, { s: 9, e: 11 }, { s: 13, e: b.text.length }]);
  assert.equal(ev(`(equal? (fold-ranges #f #t) (list '(2 . 4) (cons 14 (point-max))))`), true);
  assert.equal(ev('(fold-closed? target-b)'), true);
  assert.equal(ev('(fold-closed? target-c)'), true);
  assert.equal(ev('(eq? (owner-fold-at 11) target-c)'), true, 'the catalogue returns the live Scheme handle');
  assert.equal(ev('(fold-hidden-p (point-max))'), true);
  const before = ed.Ed.getBufferFolds(b);
  assert.throws(() => ev("(set-fold-ranges! '((6 . 8) (2 . 4)) #f)"), /ordered/);
  assert.deepEqual(ed.Ed.getBufferFolds(b), before, 'a rejected batch did not publish its prefix');

  ev('(replace-fold-range! 6 8 #t)');
  assert.equal(ev('(fold-closed? target-b)'), false, 'a native range with the same offsets is not its owner');
  ev('(fold-open target-b)');
  assert.equal(ev("(equal? (closed-fold-at 7) '(6 . 8))"), true);
  assert.equal(ev('(fold-reveal 5)'), false, 'the header is visible');
  assert.equal(ev('(fold-reveal 7)'), true);
  assert.equal(ev('(closed-fold-at 5)'), false);
  assert.equal(ev('(fold-closed? (owner-fold-at 7))'), false, 'opening leaves the owner target intact');

  ed.Ed.setBufferFolds(b, [owner]);
  assert.throws(() => ev('(fold-close target-b)'), /no longer live/);
  assert.throws(() => ev('(fold-close target-c)'), /no longer live/);
  assert.equal(ev('(null? (fold-ranges #f #t))'), true);
  ev('(define replacement (owner-fold-at 6)) (goto-char 1) (insert "!")');
  assert.throws(() => ev('(fold-close replacement)'), /no longer live/);
  assert.deepEqual(ed.Ed.getBufferFolds(b), []);
});

test('narrowed point queries can find and reveal a fold whose header is inaccessible', () => {
  ev(`(switch-to-buffer (get-buffer-create "fold-query-restriction.txt"))
      (insert "A\\na\\nB\\nb\\nC\\nc\\n")
      (define enclosing (make-fold 2 8)) (narrow-to-region 5 11) (goto-char 5)`);
  assert.equal(ev("(equal? (closed-fold-at (point-min)) '(2 . 8))"), true);
  assert.equal(ev('(eq? (owner-fold-at 5) enclosing)'), true);
  assert.equal(ev('(fold-hidden-p)'), true);
  assert.equal(ev('(closed-fold-at (point-max))'), false);
  for (const op of ['closed-fold-at', 'owner-fold-at', 'fold-hidden-p', 'fold-reveal']) {
    for (const pos of [3, 12]) assert.throws(() => ev(`(${op} ${pos})`), /range/i, `${op} ${pos}`);
  }
  assert.equal(ev('(fold-reveal (point-min))'), true, 'failed queries left the enclosing fold closed');
  assert.equal(ev('(fold-hidden-p 5)'), false);
});

for (const closed of ['#t', '#f']) test(`narrowed interval replacement (${closed}) checks both endpoints`, () => {
  ev(`(switch-to-buffer (get-buffer-create "fold-restriction-${closed}.txt"))
      (insert "A\\na\\nB\\nb\\nC\\nc\\n")
      (make-fold 2 8) (narrow-to-region 5 11)`);
  for (const [s, e] of [[2, 4], [2, 8], [6, 12]])
    assert.throws(() => ev(`(replace-fold-range! ${s} ${e} ${closed})`), /range/i);
  assert.equal(ev("(equal? (fold-ranges) '((2 . 8)))"), true);
  ev('(replace-fold-range! 6 8 #f) (replace-fold-range! 10 (point-max) #t)');
  assert.equal(ev("(equal? (fold-ranges) '((10 . 11)))"), true, 'accessible intervals can open an enclosing fold and close at a cut line');
});

test('narrowed bulk replacement validates every input before publishing the whole catalogue', () => {
  ev(`(switch-to-buffer (get-buffer-create "fold-bulk-restriction.txt"))
      (insert "A\\na\\nB\\nb\\nC\\nc\\nD\\nd\\n")
      (define outside (make-fold 14 16)) (replace-fold-range! 2 4 #t)
      (narrow-to-region 5 11)`);
  for (const ranges of ['((2 . 4) (6 . 8))', '((6 . 8) (14 . 16))']) {
    assert.throws(() => ev(`(set-fold-ranges! '${ranges} #t)`), /range/i);
    assert.equal(ev("(equal? (fold-ranges) '((2 . 4) (14 . 16)))"), true);
  }
  ev("(set-fold-ranges! '((6 . 8) (10 . 11)) #f)");
  assert.equal(ev("(equal? (fold-ranges) '((6 . 8) (10 . 11)))"), true);
  assert.equal(ev('(fold-closed? outside)'), false, 'bulk replacement opens inaccessible owner targets too');
  ev("(set-fold-ranges! '() #t)");
  assert.equal(ev("(equal? (fold-ranges) '((14 . 16)))"), true, 'the whole owner catalogue can still be closed');
});

test('edited headers keep a mode fold only while the mode accepts the new line', () => {
  ev(`(switch-to-buffer (get-buffer-create "fold-edit.txt"))
      (insert "HH\nbody")
      (replace-fold-range! 3 (point-max) #t (lambda (h) (string=? "H" (buffer-substring h (+ h 1)))))
      (goto-char 2) (insert "!")`);
  assert.equal(ev('(fold-hidden-p (point-max))'), true);
  assert.equal(ev("(equal? (closed-fold-at 2) (cons 4 (point-max)))"), true);
  ev('(delete-region 1 2)');
  assert.equal(ev('(fold-hidden-p (point-max))'), false);
  assert.deepEqual(ed.Ed.getBufferFolds(ed.E.current), []);
});

test('a failing mode header predicate opens its fold but does not interrupt the edit', () => {
  ev(`(switch-to-buffer (get-buffer-create "fold-error.txt"))
      (insert "HH\nbody")
      (define mark-after-body (copy-marker (point-max)))
      (replace-fold-range! 3 (point-max) #t (lambda (h) (error "broken header predicate")))
      (goto-char 2) (insert "!")`);
  assert.equal(ed.text(), 'H!H\nbody');
  assert.equal(ev('(marker-position mark-after-body)'), 9);
  assert.equal(ev('(fold-hidden-p 5)'), false);
  assert.match(ed.Ed.getBuffer('*Messages*').text, /broken header predicate/);
});

test('empty external no-op preserves a CHILDREN cycle, but catalogue installation resets it', async () => {
  await ed.type(':e fold-cycle-reset.md\n');
  ev('(insert "# H\\ntext\\n## C\\n# Q\\nq\\n") (goto-char 1)');
  const b = ed.E.current;
  await ed.keys('TAB'); await ed.keys('TAB'); // C has no body: CHILDREN has no closed ranges.
  ed.Ed.setBufferFolds(b, []);
  await ed.keys('TAB');
  assert.equal(ev('(fold-hidden-p 6)'), false, 'the third TAB shows the whole subtree');
  await ed.keys('TAB'); await ed.keys('TAB');
  ed.Ed.setBufferFolds(b, [{ s: b.text.indexOf('\nq'), e: b.text.lastIndexOf('\n') }]);
  ed.Ed.setBufferFolds(b, []);
  await ed.keys('TAB');
  assert.equal(ev('(fold-hidden-p 6)'), true, 'the first TAB after replacement starts by folding again');
});
