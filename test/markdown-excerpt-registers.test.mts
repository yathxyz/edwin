import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, L, ev, command, openNote, groups } = await excerptFixture();
assert.equal(L.S.mode, process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct');
const prefix = 'outside one\n```scheme\n', suffix = '\n```\noutside two\n';

test('register puts and reports preserve the current excerpt identity, its undo and the other view', async () => {
  const body = 'hidden\none two\nthree four\nhidden';
  const { source, view, pane } = await openNote(prefix + body + suffix, prefix.length);
  const sibling = Ed.splitWindow(pane, 'below');
  const start = body.indexOf('one');
  ev(`(narrow-to-region ${start + 1} ${body.lastIndexOf('hidden') + 1})`);
  ev('(evil-normal-state) (evil-set-register #\\a "XY") (evil-set-register #\\b "X\nYZ" \'block)');
  view.pt = start;
  sibling.pt = start;
  ev('(evil-set-marker #\\a)');
  ev('(evil-set-marker #\\z (- (point-min) 1))');
  const history = groups(source);
  source.readOnly = true;
  await ed.keys('" a P');
  assert.match(E.echo, /read.only/i);
  assert.equal(source.text, prefix + body + suffix);
  assert.equal(groups(source), history);
  source.readOnly = false;
  await ed.keys('" b p');
  assert.equal(source.text, prefix + 'hidden\noX ne two\ntYZhree four\nhidden' + suffix);
  assert.equal(groups(source), history + 1);
  assert.equal(sibling.pt, start);
  assert.equal(E.current, view);
  await command('undo');
  assert.equal(source.text, prefix + body + suffix);
  const afterUndo = groups(source);
  await command('evil-ex-marks');
  assert.match(E.current.text, / a +2 +0 +one two/);
  assert.doesNotMatch(E.current.text, /^ z +/m);
  assert.doesNotMatch(E.current.text, /outside|hidden/);
  assert.equal(E.current.readOnly, true);
  Ed.selectWindow(pane);
  await command('evil-ex-registers');
  assert.match(E.current.text, /b  "b   X\^JYZ/);
  assert.equal(groups(source), afterUndo);
});

for (const inline of [false, true]) {
  const surface = inline ? 'inline' : 'excerpt';
  const body = 'one two\nthree four\nend';
  const physical = (text: string) => text.replace(/^/gm, '>   ');
  const fence = '>   ```scheme\n';
  const close = '\n>   ```\n\noutside two\n';
  const before = 'outside one\n\n' + fence + physical(body) + close + '\n' + fence;

  async function openBody() {
    const note = before + physical(body) + close;
    const { source, view, main, pane } = await openNote(note, before.length + 4);
    if (inline) Ed.selectWindow(main);
    const selected = inline ? main : pane, buffer = inline ? source : view;
    const sibling = Ed.splitWindow(selected, 'below');
    sibling.pt = inline ? note.indexOf('one two') : 0;
    const place = (needle: string, offset = 0) => {
      const start = buffer.text.indexOf(needle, inline ? before.length : 0);
      assert.notEqual(start, -1, needle);
      buffer.pt = start + offset;
    };
    const check = (changed: string) => {
      assert.equal(source.text, before + physical(changed) + close, E.echo);
      assert.equal(view.text, changed);
    };
    ev(`(evil-normal-state)
        (evil-set-register #\\a "XY")
        (evil-set-register #\\b "X\\nYZ" 'block)
        (evil-set-register #\\c "  new\\n" 'line)`);
    return { source, buffer, selected, sibling, place, check };
  }

  test(`${surface}: typed puts leave the other occurrence and window alone and undo in one source step`, async () => {
    const { source, buffer, selected, sibling, place, check } = await openBody();
    const otherPoint = sibling.pt;
    const history = groups(source);
    place('one two');
    source.readOnly = true;
    try {
      await ed.keys('" a P');
      assert.match(E.echo, /read.only/i);
      check(body);
      assert.equal(groups(source), history);
    } finally { source.readOnly = false; }

    await ed.keys('2 " a p');
    check('oXYXYne two\nthree four\nend');
    assert.equal(groups(source), history + 1);
    await command('undo');
    check(body);

    place('end');
    await ed.keys('" c p');
    check(body + '\n  new');
    assert.equal(buffer.text.slice(buffer.pt, buffer.pt + 3), 'new');
    await command('undo');
    check(body);

    place('one two');
    await ed.keys('" c P');
    check('  new\n' + body);
    await command('undo');
    check(body);

    place('end', 2);
    const block = body + 'X\n   YZ';
    await ed.keys('" b p');
    check(block);
    assert.equal(sibling.pt, otherPoint);
    assert.equal(E.current, buffer);
    assert.equal(E.sel, selected);
    await command('undo');
    check(body);
    await command('undo-redo');
    check(block);
  });

  test(`${surface}: Visual puts save the replaced text in the unnamed register`, async () => {
    const { place, check } = await openBody();
    place('one two');
    await ed.keys('v l " a p');
    check('XYe two\nthree four\nend');
    assert.equal(ev('(evil-get-register #\\")'), 'on');
    await command('undo');
    check(body);

    place('end');
    await ed.keys('V " c P');
    check('one two\nthree four\n  new');
    assert.equal(ev('(evil-get-register #\\")'), 'end\n');
    await command('undo');
    check(body);

    place('one two');
    await ed.keys('C-v j " b p');
    check('X ne two\nYZhree four\nend');
    assert.equal(ev('(evil-get-register #\\")'), 'o\nt');
    await command('undo');
    check(body);
  });

  test(`${surface}: C-r cannot finish in another window`, async () => {
    const { source, buffer, selected, sibling, place, check } = await openBody();
    place('one two');
    await ed.keys('i C-r a ESC');
    check('XYone two\nthree four\nend');
    await command('undo');
    check(body);

    place('one two');
    const history = groups(source);
    await ed.keys('i C-r');
    Ed.selectWindow(sibling);
    await ed.keys('a');
    assert.equal(E.current, buffer);
    assert.equal(E.sel, sibling);
    check(body);
    assert.equal(groups(source), history);
    Ed.selectWindow(selected);
    await ed.keys('ESC');
  });

  test(`${surface}: line and block puts preserve CRLF inside a quoted fence`, async () => {
    const opener = 'pre\r\n> ~~~scheme\r\n';
    const closer = '\r\n> ~~~\r\npost\r\n';
    const code = '> abc\r\n> d';
    const { main, source, view } = await openNote(opener + code + closer, opener.length + 2);
    if (inline) Ed.selectWindow(main);
    const buffer = inline ? source : view;
    const offset = inline ? opener.length + 2 : 0;
    const check = (changed: string) => {
      assert.equal(source.text, opener + changed.replace(/(^|\r\n)/g, '$1> ') + closer, E.echo);
      assert.equal(view.text, changed);
    };
    ev(`(evil-normal-state)
        (evil-set-register #\\b "X\\nYZ\\nQ" 'block)
        (evil-set-register #\\c "  new\\r\\n" 'line)`);
    buffer.pt = inline ? source.text.indexOf('> d') + 2 : view.text.indexOf('d');
    await ed.keys('" c p');
    check('abc\r\nd\r\n  new');
    await command('undo');
    check('abc\r\nd');

    buffer.pt = offset + 2;
    await ed.keys('" b p');
    check('abcX\r\nd  YZ\r\n   Q');
    await command('undo');
    check('abc\r\nd');
  });

  test(`${surface}: reports list typed registers and only publish put marks after a successful edit`, async () => {
    const open = 'pre\n>   ```scheme\n';
    const close = '\n>   ```\npost\n';
    const { main, pane, source, view } = await openNote(open + '>   one two' + close, open.length + 4);
    if (inline) Ed.selectWindow(main);
    const win = inline ? main : pane, buffer = inline ? source : view;
    const start = inline ? open.length + 4 : 0;
    buffer.pt = start;
    ev('(evil-normal-state) (evil-set-register #\\a "XY") (evil-set-register #\\b "```\\n")');
    await ed.keys('" a p');
    assert.equal(source.text, open + '>   oXYne two' + close);
    const history = groups(source);
    buffer.pt = start;
    await ed.keys('" b P');
    assert.match(E.echo, /delimiters/i);
    assert.equal(source.text, open + '>   oXYne two' + close);
    assert.equal(groups(source), history);
    if (!inline) assert.equal(source.marks['['], undefined);

    await command('evil-ex-marks');
    assert.equal(E.current.readOnly, true);
    assert.match(E.current.text, inline ? /^ \[ +3 +5 +>   oXYne two/m : /^ \[ +1 +1 +oXYne two/m);
    assert.match(E.current.text, inline ? /^ \] +3 +6 +>   oXYne two/m : /^ \] +1 +2 +oXYne two/m);
    Ed.selectWindow(win);
    await command('evil-ex-registers');
    assert.match(E.current.text, /^c  "a   XY/m);
    assert.equal(groups(source), history);
  });
}

test('inline Visual block put replaces at the displayed columns despite unequal hidden quote prefixes', async () => {
  const note = '> ~~~scheme\n>abc\n> xyz\n> ~~~\n';
  const { main, source, view } = await openNote(note, note.indexOf('abc'));
  Ed.selectWindow(main);
  source.pt = note.indexOf('abc') + 1;
  ev('(evil-normal-state) (evil-set-register #\\b "X\\nY" \'block)');
  await ed.keys('C-v j " b p');
  assert.equal(source.text, '> ~~~scheme\n>aXc\n> Yyz\n> ~~~\n', E.echo);
  assert.equal(view.text, 'aXc\nYyz');
  assert.equal(ev('(evil-get-register #\\")'), 'b\nx');
  await command('undo');
  assert.equal(source.text, note);
});

test('an inline block put whose column reaches a hidden prefix rolls back every row', async () => {
  const note = '> ~~~scheme\n>abc\n> xyz\n> ~~~\n';
  const { main, source, view } = await openNote(note, note.indexOf('abc'));
  Ed.selectWindow(main);
  source.pt = note.indexOf('abc');
  ev('(evil-normal-state) (evil-set-register #\\b "X\\nY" \'block)');
  const history = groups(source);
  await ed.keys('" b P');
  assert.match(E.echo, /column crosses the logical fence body/i);
  assert.equal(source.text, note);
  assert.equal(view.text, 'abc\nxyz');
  assert.equal(groups(source), history);
});
