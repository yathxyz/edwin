import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { Ed, E, ev, command, openNote, groups } = await excerptFixture();

test('bounded syntax motions report blocked steps without stepping outside narrowing', () => {
  const b = Ed.getBufferCreate('bounded.scm');
  Ed.setWindowBuffer(b);
  ev('(scheme-mode)');
  b.text = '(hidden)\n(a) (bb)\n(after)';
  ev('(narrow-to-region 10 16) (goto-char 10)'); // Right edge is inside bb.
  assert.equal(ev("(scan-syntax 'sexp 10 1)"), 13);
  assert.equal(ev('(point)'), 10);
  assert.throws(() => ev('(backward-sexp)'), /Containing expression ends prematurely/);
  assert.throws(() => ev('(forward-sexp 2)'), /Containing expression ends prematurely/);
  assert.equal(ev('(point)'), 13, 'the completed step is kept');
  assert.throws(() => ev('(transpose-sexps)'), /Don.t have two things/);
  assert.equal(b.text, '(hidden)\n(a) (bb)\n(after)');
  ev('(end-of-defun) (beginning-of-defun 2)');
  assert.equal(ev('(point)'), 10);
});

test('transpose uses the current fence as a bounded object and records one undo group', async () => {
  const prefix = 'before\n```scheme\n', body = '(left right next)\n(untouched)', suffix = '\n```\nafter\n';
  const initial = prefix + body + suffix;
  const { source, main, view, pane } = await openNote(initial, prefix.length);
  const other = Ed.splitWindow(pane, 'below');
  other.pt = 16;
  ev('(narrow-to-region 2 17) (goto-char 6)');
  const history = groups(source);
  source.readOnly = true;
  await command('forward-sexp');
  assert.equal(ev('(point)'), 12);
  ev('(goto-char 6)');
  await command('transpose-sexps');
  assert.match(E.echo, /read.only/i);
  assert.equal(source.text, initial);
  assert.equal(groups(source), history);
  source.readOnly = false;
  ev('(define-command (test-transpose-twice) (interactive) (transpose-sexps 2))');
  await command('test-transpose-twice');
  assert.equal(source.text, prefix + '(right next left)\n(untouched)' + suffix);
  assert.equal(groups(source), history + 1);
  assert.equal(other.pt, 16);
  assert.equal(main.buffer, source);
  assert.equal(E.current, view);
  await command('undo');
  assert.equal(source.text, initial);
});

for (const inline of [false, true]) {
  const surface = inline ? 'inline' : 'excerpt';
  test(`${surface}: Scheme's syntax commands use the Python body, even with quoted and commented brackets`, async () => {
    const prefix = 'prose (before)\r\n> ~~~python\r\n', suffix = '\r\n> ~~~\r\nprose (after)\r\n';
    const rows = ['def first():', '    # ] (fake)', `    value = ["[", (one, two)]`, `    𐐀word 'rhs'`, 'def next(): pass'];
    const physical = (r: string[]) => prefix + r.map(s => '> ' + s).join('\r\n') + suffix;
    const original = physical(rows), { source, main, view } = await openNote(original, original.indexOf('value'));
    if (inline) Ed.selectWindow(main);
    const b = inline ? source : view;
    const at = (needle: string) => {
      const p = b.text.indexOf(needle);
      assert.notEqual(p, -1, needle);
      return p;
    };
    const move = async (name: string, from: number, to: number) => {
      b.pt = from;
      await command(name);
      assert.equal(b.pt, to, `${name}: ${E.echo}`);
      assert.equal(E.current, b);
    };
    const bracket = at('["["'), afterList = at('two)]') + 5;
    await move('down-list', at('# ]'), bracket + 1);
    await move('forward-list', at('# ]'), afterList);
    await move('backward-list', afterList, bracket);
    await move('backward-up-list', at('two'), at('(one'));
    await move('up-list', at('two'), afterList - 1);
    await move('forward-sexp', bracket + 1, bracket + 4);
    await move('backward-sexp', bracket + 4, bracket + 1);
    await move('beginning-of-defun', at('value'), at('def first'));
    await move('end-of-defun', at('value'), at('def next'));

    const before = groups(source);
    b.pt = at('𐐀word') + '𐐀word'.length;
    await command('transpose-sexps');
    const changed = rows.map(s => s.replace("𐐀word 'rhs'", "'rhs' 𐐀word"));
    assert.equal(source.text, physical(changed), E.echo);
    assert.equal(view.text, changed.join('\r\n'));
    assert.equal(groups(source), before + 1);
    await command('undo');
    assert.equal(source.text, original);
    b.pt = at('def first');
    await command('transpose-sexps');
    assert.equal(source.text, original, 'no transposition across the opener');
  });
}

test('narrowing cannot turn half a Python string or identifier into an expression to transpose', async () => {
  const prefix = '~~~python\n', note = prefix + "𐐀word 'string'\n~~~\n";
  const { source, view } = await openNote(note, prefix.length);
  const pivot = view.text.indexOf(' ');
  for (const [lo, hi] of [[2, view.text.length], [0, view.text.length - 2]]) {
    Ed.restrictBuffer(view, lo, hi);
    view.pt = pivot;
    await command('transpose-sexps');
    assert.match(E.echo, /Don't have two things/);
    assert.equal(source.text, note);
  }
});
