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
    const windows: (typeof origin)[] = Ed.windowList();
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

  test(`${inline ? 'inline' : 'excerpt'}: scroll and read-only toggles do not edit the fence or move another view`, async () => {
    const body = 'list\n'.repeat(30) + 'last', note = prefix + body + '\n```\nafter\n';
    const { source, main, pane } = await openNote(note, prefix.length);
    const origin = inline ? main : pane, b = origin.buffer, offset = inline ? prefix.length : 0;
    Ed.selectWindow(origin);
    const other = Ed.splitWindow(origin, 'right');
    const lo = offset + 5, hi = offset + 6 * 5;
    origin.rows = 20;
    other.pt = lo + 10;
    b.pt = lo;
    if (!inline) ev(`(narrow-to-region ${lo + 1} ${hi + 1})`);
    const history = groups(source);
    await command('read-only-mode');
    assert.match(E.echo, /Read-Only mode enabled/);
    if (!inline) assert.ok(b.readOnly);
    await command('evil-scroll-page-down');
    assert.ok(b.pt > lo && b.pt <= (inline ? offset + body.length : hi));
    assert.equal(other.pt, lo + 10);
    await command('evil-scroll-line-to-top');
    if (!inline) assert.equal(E.recenter, 'top');
    await command('read-only-mode');
    if (!inline) assert.equal(b.readOnly, false);
    assert.equal(source.text, note);
    assert.equal(groups(source), history);
  });
}
