import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, ev, command, paste, openNote, groups } = await excerptFixture();
const prefix = 'outside\n```scheme\n', body = '(list a b c)', suffix = '\n```\nafter\n';
const note = prefix + body + suffix;
const changedBody = '(li!st a b c)', changedNote = prefix + changedBody + suffix;
const submit = async (keys: string, text: string) => {
  await ed.keys(keys);
  await ed.type(text);
  await ed.keys('RET');
};

for (const inline of [false, true]) {
  test(`${inline ? 'inline' : 'excerpt'}: tab policy preserves a narrowed, read-only fence and both view points`, async t => {
    const frame = Ed.makeFrame(null, { backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
    Ed.selectFrame(frame);
    t.after(() => frame.destroy());
    const { source, main, view, pane } = await openNote(note, prefix.length);
    const origin = inline ? main : pane, buffer = origin.buffer, offset = inline ? prefix.length : 0;
    Ed.selectWindow(origin);
    buffer.pt = offset + 3;
    await paste('!');
    assert.equal(source.text, changedNote);
    const history = groups(source);
    const work = frame.tab;
    await command('tab-new');
    const first = frame.tab;
    await command('tab-new');
    const last = frame.tab;
    ev('(tab-position 1)');

    const other = Ed.splitWindow(origin, 'right');
    const point = offset + 4, otherPoint = offset + 8;
    const min = offset + 2, max = offset + body.length;
    ev(`(narrow-to-region ${min} ${max}) (evil-emacs-state)`);
    buffer.pt = point;
    other.pt = otherPoint;
    source.readOnly = true;
    const paneText = view.text;

    await submit('C-x t r', '  Fence review  ');
    assert.equal(Ed.tabs.items(frame)[0].label, 'Fence review');
    await submit('C-x t m', '2');
    assert.equal(frame.tabs[1], work);
    assert.equal(E.sel, origin);
    ev('(evil-normal-state)');
    await submit(':', 'tabmove');
    assert.equal(frame.tabs[2], work, 'an omitted Ex address moves to the end');
    await submit(':', 'tabmove 0');
    assert.equal(frame.tabs[0], work);
    ev('(evil-tab-move " +2 ")');
    assert.deepEqual(frame.tabs, [first, work, last], 'Ex uses the target’s position before the move');
    assert.throws(() => ev('(tab-move "1e0")'), /Tab number must be an integer from 1 to 3/);
    assert.throws(() => ev('(tab-close 0)'), /Tab number must be an integer from 1 to 3/);
    await submit(':', 'tabrename');
    assert.equal(Ed.tabs.items(frame)[1].label, buffer.name);
    await submit(':', 'tabclose 1');
    assert.deepEqual(frame.tabs, [work, last]);
    assert.equal(E.sel, origin, 'closing a background tab preserves the active window');
    ev('(evil-emacs-state)');
    await ed.keys('C-x t 0');
    assert.equal(frame.tab, last);
    assert.throws(() => ev('(tab-close)'), /Cannot close the sole tab/);
    await command('tab-undo');
    assert.equal(frame.tab, work);
    assert.equal(E.sel, origin);
    assert.equal(buffer.pt, point);
    assert.equal(other.buffer, buffer);
    assert.equal(other.pt, otherPoint);
    Ed.selectWindow(other);
    assert.equal(buffer.pt, otherPoint);
    assert.equal(ev('(point-min)'), min);
    assert.equal(ev('(point-max)'), max);
    assert.equal(source.text, changedNote);
    assert.equal(view.text, paneText);
    assert.equal(source.readOnly, true);
    assert.equal(groups(source), history);

    source.readOnly = false;
    await command('undo');
    assert.equal(source.text, note, 'the edit preceding the tab commands is still the next undo');
    if (inline) ev('(widen)');
    assert.equal(view.text, body);
  });
}
