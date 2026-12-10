import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { Ed, E, ev, command, openNote, groups } = await excerptFixture();
const prefix = 'outside\n```scheme\n', body = '(list a b)', note = prefix + body + '\n```\nafter\n';
const rect = (left: number, top: number, right: number, bottom: number) => ({ getBoundingClientRect: () => ({ left, top, right, bottom }) });

for (const inline of [false, true]) {
  test(`${inline ? 'inline' : 'excerpt'}: window navigation and rotation keep separate points on the same buffer`, async () => {
    const { source, main, view, pane } = await openNote(note, prefix.length);
    const origin = inline ? main : pane, buffer = origin.buffer;
    Ed.selectWindow(origin);
    if (!inline) ev('(narrow-to-region 2 7)');
    const other = Ed.splitWindow(origin, 'right');
    const point = (inline ? prefix.length : 0) + 2;
    buffer.pt = point;
    other.pt = point + 2;
    const distant = inline ? pane : main;
    origin.el = rect(0, 0, 40, 40);
    other.el = rect(40, 0, 80, 40);
    distant.el = rect(70, 30, 110, 70);
    source.readOnly = true;
    const history = groups(source);
    await command('windmove-right');
    assert.equal(E.sel, other, 'select the nearest overlapping window');
    assert.equal(buffer.pt, point + 2);
    await command('windmove-left');
    assert.equal(E.sel, origin);
    assert.equal(buffer.pt, point);
    const windows = Ed.windowList();
    const before = windows.map(w => [w.buffer, w === E.sel ? w.buffer.pt : w.pt]);
    await command('evil-window-rotate-downwards');
    for (let i = 0; i < windows.length; i++) {
      const w = windows[i], [b, p] = before[(i + windows.length - 1) % windows.length];
      assert.equal(w.buffer, b);
      assert.equal(w === E.sel ? w.buffer.pt : w.pt, p);
    }
    await command('tab-new');
    await command('tab-first');
    assert.equal(E.sel, origin);
    assert.equal(ev('(tab-position)'), 1);
    ev('(tab-next -1)');
    assert.equal(ev('(tab-position)'), ev('(tab-count)'), 'negative count wraps backwards');
    await command('tab-next');
    assert.equal(E.sel, origin);
    assert.equal(source.text, note);
    assert.equal(view.text, body);
    assert.equal(groups(source), history);
  });
}
