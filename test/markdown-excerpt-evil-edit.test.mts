import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, ev, command, openNote, groups } = await excerptFixture();
const prefix = 'outside\n```scheme\n', body = 'abcd one\nabcd two\n', note = prefix + body + '```\nafter\n';

for (const inline of [false, true]) {
  const surface = inline ? 'inline' : 'excerpt';
  test(`${surface}: word operators respect accessible bounds and undo in one step`, async () => {
    const { source, main, pane, view } = await openNote(note, prefix.length);
    const origin = inline ? main : pane, b = origin.buffer, offset = inline ? prefix.length : 0;
    Ed.selectWindow(origin);
    const other = Ed.splitWindow(origin, 'right');
    const otherPoint = offset + body.indexOf('two') + 1;
    other.pt = otherPoint;
    b.pt = offset + 2;
    ev(`(narrow-to-region ${offset + 2} (min (point-max) ${offset + body.length + 1})) (evil-normal-state)`);
    source.readOnly = true;
    const history = groups(source);
    await ed.keys('d i w');
    assert.equal(source.text, note);
    assert.equal(groups(source), history);
    source.readOnly = false;
    await ed.keys('d i w');
    assert.equal(source.text, note.replace('abcd one', 'a one'));
    if (!inline) assert.equal(view.text, body.replace('abcd one', 'a one').trimEnd());
    assert.equal(groups(source), history + 1);
    const currentOther = Ed.excerptSourcePoint(other.buffer, other.pt);
    assert.equal(currentOther ?? other.pt, prefix.length + body.indexOf('two') + 1 - 3);
    await command('undo');
    assert.equal(source.text, note);
    assert.equal(E.sel, origin);
  });

  test(`${surface}: Visual-block delete stays in the fence and undoes both rows together`, async () => {
    const { source, main, pane, view } = await openNote(note, prefix.length);
    const origin = inline ? main : pane, b = origin.buffer, offset = inline ? prefix.length : 0;
    Ed.selectWindow(origin);
    const other = Ed.splitWindow(origin, 'right');
    other.pt = offset + body.indexOf('two');
    b.pt = offset + 1;
    ev('(evil-normal-state)');
    const history = groups(source);
    await ed.keys('C-v j l d');
    const result = 'ad one\nad two';
    assert.equal(view.text, result);
    assert.equal(source.text, prefix + result + '\n```\nafter\n');
    assert.equal(groups(source), history + 1);
    assert.equal(other.buffer, b);
    await command('undo');
    assert.equal(source.text, note);
    assert.equal(E.sel, origin);
  });

  test(`${surface}: delimiter objects use syntax, grow Visual selections, and stay in the narrowed body`, async () => {
    const body = '(begin (list \"a)b\" other))', note = prefix + body + '\n```\nafter\n';
    const { source, main, pane, view } = await openNote(note, prefix.length);
    const origin = inline ? main : pane, b = origin.buffer, offset = inline ? prefix.length : 0;
    Ed.selectWindow(origin);
    const other = Ed.splitWindow(origin, 'right');
    const point = offset + body.indexOf('a)');
    other.pt = offset + body.indexOf('other');
    b.pt = point;
    ev('(evil-normal-state)');
    const history = groups(source);
    await ed.keys('d i "');
    assert.equal(source.text, note.replace('a)b', ''));
    assert.equal(view.text, body.replace('a)b', ''));
    assert.equal(groups(source), history + 1);
    assert.equal(other.pt, offset + body.indexOf('other') - 3);
    await command('undo');
    assert.equal(source.text, note);
    b.pt = point;
    await ed.keys('v a ( a (');
    assert.equal(source.text, note);
    assert.equal(b.mark, offset, 'the second a( grows to the outer form');
    await ed.keys('ESC');
    b.pt = point;
    ev(`(narrow-to-region ${offset + body.indexOf('(list') + 2} ${offset + body.length})`);
    await ed.keys('d i (');
    assert.equal(source.text, note, 'the opening delimiter is inaccessible');
  });
}
