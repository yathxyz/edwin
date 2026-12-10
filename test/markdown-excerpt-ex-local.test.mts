import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, ev, command, openNote, groups } = await excerptFixture();
const prefix = 'outside\n```scheme\n', body = '(list a b)', note = prefix + body + '\n```\nafter\n';

for (const inline of [false, true]) {
  test(`${inline ? 'inline' : 'excerpt'}: Ex options and buffer cycling leave a read-only fence untouched`, async () => {
    const { source, main, view, pane } = await openNote(note, prefix.length);
    const origin = inline ? main : pane;
    Ed.selectWindow(origin);
    const buffer = origin.buffer, neighbor = Ed.getBufferCreate('ex-cycle-neighbor'), history = groups(source);
    const point = (inline ? prefix.length : 0) + 2;
    if (!inline) ev('(narrow-to-region 2 6)');
    const other = Ed.splitWindow(origin, 'below');
    other.pt = point + 2;
    buffer.pt = point;
    source.readOnly = true;
    ev('(evil-normal-state)');
    const ex = async (text: string) => { await ed.keys(':'); await ed.type(text); await ed.keys('RET'); };
    await ex('set nornu nu rnu nonu nornu sw=4 sw?');
    assert.equal(ev('display-line-numbers'), false, 'disabling both options leaves the absolute gutter off');
    assert.match(E.echo, /shiftwidth=4/);
    await ex('set wrap! wrap?');
    assert.match(E.echo, /wrap/);
    assert.equal(E.current, buffer);
    assert.equal(buffer.pt, point);
    await command('evil-next-buffer');
    assert.equal(E.current, inline ? view : neighbor);
    await command('evil-prev-buffer');
    assert.equal(E.current, buffer);
    assert.equal(other.buffer, buffer);
    assert.equal(other.pt, point + 2);
    assert.equal(source.text, note);
    assert.equal(view.text, body);
    assert.equal(groups(source), history);
  });
}
