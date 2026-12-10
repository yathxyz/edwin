import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin } from './headless.mts';

const { Ed, E, keys, eval: ev } = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct', workers: false });
let serial = 0;
function buffer(text: string, mode = 'fundamental-mode') {
  const b = Ed.getBufferCreate(`indent-review-${++serial}`);
  Ed.setWindowBuffer(b); b.text = text; b.pt = 0;
  ev(`(${mode}) (evil-normal-state) (setq-local evil-shift-width 2)`);
  return b;
}
function region() { ev('(evil-emacs-state) (goto-char (point-min)) (set-mark (point-max))'); }

test('oversize Python refuses indent-region without changing the body or selection', async () => {
  const snippet = 'if ready:\n    run()\n', body = snippet.indexOf('    ');
  const b = buffer(snippet + '#' + 'x'.repeat(4 * 1024 * 1024), 'python-mode');
  ev(`(evil-emacs-state) (goto-char ${body + 1}) (set-mark ${snippet.length})`);
  const state = [b.ver, b.pt, b.mark, b.markActive];
  await keys('<cmd:indent-region>');
  assert.equal(b.rope.slice(0, snippet.length), snippet);
  assert.match(E.echo, /indentation.*python-mode/i);
  assert.deepEqual([b.ver, b.pt, b.mark, b.markActive], state);
});

test('no-rules indent-region refuses even when narrowing hides the only margin', async () => {
  const b = buffer('  alpha'); ev('(narrow-to-region 3 (point-max))'); region();
  const state = [b.ver, b.pt, b.mark, b.markActive];
  await keys('<cmd:indent-region>');
  assert.match(E.echo, /No indentation rules for fundamental-mode/);
  assert.deepEqual([b.ver, b.pt, b.mark, b.markActive], state);
});

for (const [command, original, want] of [
  ['indent-rigidly', 'x\ny', '   x\n   y'], ['dedent-region', '    x\n      y', ' x\n   y'],
]) {
  test(`${command} receives the interactive region and prefix`, async () => {
    const b = buffer(original); region();
    await keys(`C-u 3 <cmd:${command}>`);
    assert.equal(b.text, want, E.echo);
  });
}

for (const [command, tabs, want] of [
  ['> >', true, '\t  x'], ['< <', false, '      x'], ['rigid', false, '          x'],
] as const) {
  test(`${command} shifts an existing tab by display columns (tabs=${tabs})`, async () => {
    const b = buffer('\tx'); ev(`(setq-local indent-tabs-mode ${tabs ? '#t' : '#f'})`);
    if (command === 'rigid') ev('(indent-rigidly 1 (point-max) 2)');
    else await keys(command);
    assert.equal(b.text, want, E.echo);
  });
}

test('right shift emits a tab when the target reaches a tab stop', async () => {
  const b = buffer('      x'); ev('(setq-local indent-tabs-mode #t)');
  await keys('> >');
  assert.equal(b.text, '\tx', E.echo);
});

for (const [op, before, want] of [
  ['>', 'ab\ncd', 'a  b\nc  d'], ['<', 'a  b\nc d', 'ab\ncd'],
]) {
  test(`Visual block ${op} shifts at the selected column`, async () => {
    const b = buffer(before); b.pt = 1;
    await keys(`C-v j ${op}`);
    assert.equal(b.text, want, E.echo);
    assert.equal(b.pt, 1);
  });
}

test('block shift within a tab preserves cells to the left of the edge', async () => {
  const b = buffer('abcX\n\ty\nabcZ'); b.pt = 3;
  ev('(setq-local indent-tabs-mode #f)');
  await keys('C-v 2 j <');
  assert.equal(b.text, 'abcX\n      y\nabcZ', E.echo);
});

for (const op of ['= =', 'V j =']) {
  test(`${op} without rules refuses without consuming point or Visual state`, async () => {
    const b = buffer('  alpha\n    bravo'); b.pt = 5;
    if (op.startsWith('V')) await keys('V j');
    const prior = [b.ver, b.pt, b.mark, b.markActive, b.visual];
    await keys(op.startsWith('V') ? '=' : op);
    assert.match(E.echo, /No indentation rules for fundamental-mode/);
    assert.deepEqual([b.ver, b.pt, b.mark, b.markActive, b.visual], prior);
  });
}

test('a refused counted dot does not change the count of the next bare dot', async () => {
  const b = buffer('a\nb\nc\nd\ne\nf\ng');
  await keys('> >');
  const original = b.text;
  ev(`(put-text-property ${original.indexOf('c')} ${original.indexOf('c') + 2} 'read-only #t)`);
  b.pt = original.indexOf('b'); await keys('2 .');
  assert.match(E.echo, /read.only/i);
  b.pt = b.text.indexOf('d'); await keys('.');
  assert.equal(b.text.slice(b.text.indexOf('c')), 'c\n  d\ne\nf\ng', E.echo);
  b.pt = b.text.indexOf('e'); await keys('2 .');
  b.pt = b.text.indexOf('f'); await keys('.');
  assert.equal(b.text.slice(b.text.indexOf('d')), 'd\n  e\n    f\n  g', E.echo);
});

test('a refused numbered-register dot retries the same register on the next change', async () => {
  const b = buffer('a\nbcd\ne\nf');
  ev('(evil-set-register #\\1 "A") (evil-set-register #\\2 "B") (evil-set-register #\\3 "C")');
  await keys('" 1 p'); assert.equal(b.text, 'aA\nbcd\ne\nf');
  const at = b.text.indexOf('b'); b.pt = at;
  ev(`(put-text-property ${at + 1} ${at + 4} 'read-only #t)`);
  await keys('.'); assert.match(E.echo, /read.only/i);
  b.pt = b.text.indexOf('e'); await keys('.');
  b.pt = b.text.indexOf('f'); await keys('.');
  assert.equal(b.text, 'aA\nbcd\neB\nfC', E.echo);
});

test('indent-region accepts a direct absolute column in a mode without rules', () => {
  const b = buffer('  one\n    two');
  ev('(indent-region 1 (point-max) 3)');
  assert.equal(b.text, '   one\n   two');
});

for (const column of [4, 0]) {
  test(`indent-region treats interactive prefix ${column} as an absolute column`, async () => {
    const b = buffer(' (begin\n    x)', 'scheme-mode'); region();
    await keys(`C-u ${column} <cmd:indent-region>`);
    assert.equal(b.text, `${' '.repeat(column)}(begin\n${' '.repeat(column)}x)`, E.echo);
  });
}
