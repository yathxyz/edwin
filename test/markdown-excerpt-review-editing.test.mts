import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';
import type { Edwin } from './headless.mts';

const { ed, Ed, E, L, ev, command, groups } = await excerptFixture();
const hasReplay = !!L.get('call-with-buffer-edit-plan!');
let serial = 0;
function buffer(text: string) {
  const b = Ed.getBufferCreate(`review-edit-${++serial}`);
  b.text = text;
  return b;
}
function show(b: Edwin, normal = false) {
  Ed.setWindowBuffer(b);
  b.pt = 0;
  ev(normal ? '(evil-normal-state)' : '(evil-emacs-state)');
  return b;
}
const open = (text: string, normal = false) => show(buffer(text), normal);
function occurrence(text: string) {
  const source = buffer(text);
  return { source, view: show(Ed.makeExcerptList('review edit hits', [{ source, start: 0, end: text.length }])) };
}
function snapshot(b: Edwin) {
  return [b.text, b.ver, b.excerptList ? null : groups(b), b.pt, b.mark, b.markActive, b.evilState, b.lastVisual, { ...b.marks },
    E.killRing.slice(), { ...E.registers }, ed.host.clipboard];
}

for (const other of [false, true]) {
  test(`1: a caught replay write to ${other ? 'another buffer' : 'its live owner'} aborts the entire draft`, { skip: !hasReplay }, async () => {
    const owner = open('owner'), target = other ? buffer('peer') : owner;
    L.set('review-target', target);
    ev(`(define-command (review-outside-replay)
          (call-with-buffer-edit-plan!
           (lambda () (insert "staged")
             (guard (e (else #f)) (with-current-buffer review-target (insert "X"))))))
        (set-command-cooperative! 'review-outside-replay)`);
    const before = [snapshot(owner), snapshot(target)];
    await command('review-outside-replay');
    assert.deepEqual([snapshot(owner), snapshot(target)], before, E.echo);
    assert.match(E.echo, /outside|refused|not applied/i);
  });
}

test('2: a change hook editing the first yank cannot authorize yank-pop over unrelated bytes', async () => {
  const b = open('');
  ev(`(set! kill-ring (list "new" "old"))
      (define (review-yank-hook . ignored)
        (remove-hook! 'after-change-functions 'review-yank-hook)
        (goto-char 1) (insert "!"))
      (add-hook! 'after-change-functions 'review-yank-hook)`);
  try {
    await ed.keys('C-y');
    assert.equal(b.text, '!new', E.echo);
    await ed.keys('M-y');
    assert.equal(b.text, '!new', E.echo);
    assert.match(E.echo, /last yank|no longer|not a yank/i);
  } finally { ev("(remove-hook! 'after-change-functions 'review-yank-hook)"); }
});

for (const stale of [false, true]) {
  test(`4: caught ${stale ? 'stale' : 'unavailable'} yank-pop poisons the preceding mapped splice`, async () => {
    const { source, view } = occurrence('abcd');
    ev('(set! kill-ring (list "new" "old"))');
    if (stale) await ed.keys('C-y');
    else E.lastCommand = false;
    ev(`(define-command (review-caught-pop)
          (insert "Z")
          (guard (e (else #f)) (yank-pop 1)))`);
    const before = [snapshot(source), snapshot(view)];
    await command('review-caught-pop');
    assert.deepEqual([snapshot(source), snapshot(view)], before, E.echo);
    assert.match(E.echo, /not applied/i);
  });
}

test('5: copying before a caught refusal publishes neither a register, ring entry nor clipboard write', async () => {
  const { source, view } = occurrence('abcd');
  ev(`(kill-new "keep") (evil-set-register #\\a "named") (set-mark 2)
      (define-command (review-caught-copy)
        (kill-ring-save 1 2)
        (guard (e (else #f)) (kill-region 0 2)))`);
  const before = [snapshot(source), snapshot(view)], prior = ed.host.setClipboard, writes: string[] = [];
  ed.host.setClipboard = value => { writes.push(value); prior.call(ed.host, value); };
  try {
    await command('review-caught-copy');
    assert.deepEqual([snapshot(source), snapshot(view)], before, E.echo);
    assert.deepEqual(writes, []);
    ev('(set-mark 2)');
    await ed.keys('M-w'); // A copy-only command still publishes on success.
    assert.equal(ev('(current-kill 0)'), 'a', E.echo);
    assert.deepEqual(writes, ['a']);
  } finally { ed.host.setClipboard = prior; }
});

test('a refused ordinary read-only kill is not an implicit copy', async () => {
  const b = open('abcd');
  ev('(kill-new "keep") (set-mark 2)');
  b.readOnly = true;
  const before = snapshot(b);
  await ed.keys('C-w');
  assert.match(E.echo, /read.only/i);
  assert.deepEqual(snapshot(b), before);
});

test('9: a throwing publication observer does not fail the edit or skip later observers', { skip: !hasReplay }, async () => {
  const b = open('base'), prior = Ed.hooks.postCommand;
  const status: boolean[] = [];
  Ed.hooks.postCommand = (def: Edwin, body: Edwin, failed: boolean) => {
    if (L.cmdName(def) === 'review-publication') status.push(failed);
    prior?.(def, body, failed);
  };
  try {
    ev(`(define review-notified #f)
        (define-command (review-publication)
          (call-with-buffer-edit-plan!
            (lambda () (insert "X")
              (after-buffer-edit! (lambda () (error "broken publication observer")))
              (after-buffer-edit! (lambda () (set! review-notified #t))))))
        (set-command-cooperative! 'review-publication)`);
    const before = groups(b);
    await command('review-publication');
    assert.equal(b.text, 'Xbase');
    assert.equal(groups(b), before + 1);
    assert.deepEqual(status, [false]);
    assert.equal(ev('review-notified'), true);
    assert.match(E.echo, /broken publication observer/);
  } finally { Ed.hooks.postCommand = prior; }
});

test('10: equal map replacements advance yank-pop without creating a source undo group', async () => {
  const { source } = occurrence('abcd');
  ev('(set! kill-ring (list "x" "x" "y"))');
  await ed.keys('C-y');
  assert.equal(source.text, 'xabcd', E.echo);
  const before = groups(source);
  await ed.keys('M-y');
  assert.equal(source.text, 'xabcd', E.echo);
  assert.equal(groups(source), before);
  await ed.keys('M-y');
  assert.equal(source.text, 'yabcd', E.echo);
  assert.equal(groups(source), before + 1);
});

test('13: checked global delete publishes its final named edit marks', async () => {
  const b = open('keep\nhit\ntail\n', true);
  await ed.keys(': g / ^ h i t / d RET');
  assert.equal(b.text, 'keep\ntail\n', E.echo);
  assert.equal(b.marks['['], 5);
  assert.ok(b.marks[']'] !== undefined && b.marks[']'] <= b.text.length);
});

test('14: checked replay shifts protected text only once between splices', { skip: !hasReplay }, async () => {
  const b = open('abXy');
  ev(`(put-text-property 3 4 'read-only #t)
      (define-command (review-shift-protection)
        (call-with-buffer-edit-plan! (lambda () (insert "!") (delete-region 5 6))))
      (set-command-cooperative! 'review-shift-protection)`);
  await command('review-shift-protection');
  assert.equal(b.text, '!abX', E.echo);
  assert.equal(ev("(get-text-property 4 'read-only)"), true);
});

test('20a: batch editing rejects numeric gaps from markers owned by a different buffer', async () => {
  const a = buffer('abc'), b = open('xyz');
  L.set('review-foreign-start', a.marker(1)); L.set('review-foreign-end', a.marker(2));
  const before = [snapshot(a), snapshot(b)];
  assert.throws(() => ev('(apply-buffer-edits! (vector (vector review-foreign-start review-foreign-end "Q")))'), /marker|buffer/i);
  assert.deepEqual([snapshot(a), snapshot(b)], before);
});

test('a pinned edit cannot splice half of a UTF-16 scalar', () => {
  const b = open('😀z'), before = snapshot(b);
  assert.throws(() => ev('(apply-buffer-edits! #(#(1 2 "")) (capture-buffer-edit-target))'),
    /Unicode scalar/);
  assert.deepEqual(snapshot(b), before);
});
