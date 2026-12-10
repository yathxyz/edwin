import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, L, ev, command, openNote, groups } = await excerptFixture();
const open = (text: string) => {
  Ed.deleteOtherWindows(E.sel);
  const b = L.call('find-file', ['lispy-policy.scm']);
  b.text = text;
  ev('(evil-normal-state) (widen)');
  return b;
};

test('structural edits cannot use datums cut by accessible bounds', async () => {
  const text = '(outer alpha "bravo" (x y))\n(tail)';
  const b = open(text);
  for (const [needle, offset, length] of [['alpha', 1, 4], ['alpha', 0, 3], ['"bravo"', 1, 4], ['(x y)', 0, 4]] as const) {
    const start = text.indexOf(needle) + offset;
    ev(`(widen) (narrow-to-region ${start + 1} ${start + length + 1})`);
    b.pt = start;
    const history = groups(b);
    await command('lispy-wrap-round');
    assert.equal(b.text, text, `${needle}, offset ${offset}`);
    assert.equal(b.pt, start);
    assert.equal(b.evilState, 'normal');
    assert.equal(groups(b), history);
  }
});

test('join and split use the accessible list bounds and retain reader prefixes', async () => {
  const text = '(outer #(a) #(b))\n(tail)';
  const b = open(text);
  ev(`(narrow-to-region ${text.indexOf('#') + 1} ${text.indexOf('))') + 2})`);
  b.pt = text.indexOf(')');
  await ed.keys('M-J');
  const joined = '(outer #(a b))\n(tail)';
  assert.equal(b.text, joined);
  b.pt = joined.indexOf(' b') + 1;
  await ed.keys('M-S');
  assert.equal(b.text, '(outer #(a)\n       #(b))\n(tail)');
  await command('undo');
  assert.equal(b.text, joined);
  await command('undo');
  assert.equal(b.text, text);

  const strings = '(outer "left" "right")\n(tail)';
  b.text = strings;
  const start = strings.indexOf('"right"');
  ev(`(widen) (narrow-to-region ${start + 1} ${start + 8})`);
  b.pt = start + 3;
  await ed.keys('M-J');
  assert.equal(b.text, strings);
  assert.equal(b.pt, start + 3);
});

test('counted boundary moves stop at narrowing, take leading comments with the datum, and undo once', async () => {
  const text = '(f a\n   ;; travels\n   b)\nc\n(hidden)';
  const b = open(text);
  ev(`(narrow-to-region 1 ${text.indexOf('(hidden)') + 1})`);
  b.pt = text.indexOf(')');
  await ed.keys('2 >');
  const slurped = '(f a\n   ;; travels\n   b\n   c)\n(hidden)';
  assert.equal(b.text, slurped);
  assert.equal(b.pt, slurped.indexOf(')'));

  await ed.keys('2 <');
  assert.equal(b.text, '(f a)\n;; travels\nb\nc\n(hidden)');
  assert.equal(b.pt, '(f a'.length);
  await command('undo');
  assert.equal(b.text, slurped);
  await command('undo');
  assert.equal(b.text, text);
});

const body = '(begin\n  (outer (inner alpha\n                 beta))\n  (untouched))';
const note = (code: string) => 'Prose "(\n\n> - ```scheme\n' + code.split('\n').map(line => '>   ' + line).join('\n') + '\n>   ```\n\noutside\n';
const original = note(body);

for (const inline of [true, false]) {
  test(`${inline ? 'inline' : 'explicit'} Lisp body: count, read-only, undo, and independent view point`, async () => {
    const { source, main, view, pane } = await openNote(original, original.indexOf('beta'));
    const origin = inline ? main : pane;
    Ed.selectWindow(origin);
    ev('(evil-normal-state)');
    if (!inline) ev(`(narrow-to-region ${body.indexOf('(outer') + 1} ${body.length})`);
    const b = origin.buffer, sibling = Ed.splitWindow(origin, 'below');
    const beta = b.text.indexOf('beta');
    sibling.pt = b.text.indexOf('untouched');
    const before = groups(source);
    b.pt = beta + 1;
    source.readOnly = true;
    try {
      await ed.keys('2 M-r');
      assert.match(E.echo, /read.only/i);
      assert.equal(source.text, original);
      assert.equal(b.pt, beta + 1);
      assert.equal(groups(source), before);
    } finally { source.readOnly = false; }

    await ed.keys(inline ? '2 M-r' : '3 M-r');
    const raised = '(begin\n  beta\n  (untouched))';
    assert.equal(source.text, note(raised));
    assert.equal(view.text, raised);
    assert.equal(b.pt, b.text.indexOf('beta') + 1);
    assert.equal(b.text.slice(sibling.pt, sibling.pt + 9), 'untouched');
    assert.equal(groups(source), before + 1);
    await command('undo');
    assert.equal(source.text, original);

    b.pt = b.text.indexOf('(inner');
    await ed.keys('M-(');
    const wrapped = body.replace('(inner alpha\n                 beta)', '( (inner alpha\n                  beta))');
    assert.equal(source.text, note(wrapped));
    assert.equal(b.text.slice(b.pt, b.pt + 8), ' (inner ');
    await ed.keys('ESC');
    await command('undo');
    assert.equal(source.text, original);

    b.pt = b.text.indexOf('alpha');
    await command('lispy-clone');
    const cloned = body.replace('alpha\n', 'alpha\n                alpha\n');
    assert.equal(source.text, note(cloned));
    assert.equal(view.text, cloned);
    assert.equal(b.pt, b.text.indexOf('alpha'));
    await command('undo');
    assert.equal(source.text, original);
    assert.equal(E.sel, origin);
  });
}
