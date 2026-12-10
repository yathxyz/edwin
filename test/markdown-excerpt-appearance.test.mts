import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, ev, command, openNote, groups } = await excerptFixture();

test('appearance commands affect the view, not the narrowed read-only note or its other pane', async () => {
  const before = 'outside\n```scheme\n(left right)\n```\nafter\n';
  const { source, main, view, pane } = await openNote(before, before.indexOf('(left'));
  const other = Ed.splitWindow(pane, 'below');
  other.pt = 4;
  source.readOnly = true;
  ev('(narrow-to-region 2 9) (goto-char 3)');
  const history = groups(source);
  ed.host.page.setAttr('theme', 'light');
  await command('load-theme');
  assert.equal(E.mini?.prompt, 'Load custom theme: ');
  await ed.type('modus-vivendi');
  await ed.keys('RET');
  assert.equal(ed.host.page.getAttr('theme'), 'dark');
  assert.equal(ev('(car (custom-enabled-themes))').name, 'modus-vivendi-tinted');
  await command('modus-themes-select');
  await ed.keys('C-g');
  assert.equal(ed.host.page.getAttr('theme'), 'dark');
  await command('disable-theme');
  assert.equal(ed.host.page.getAttr('theme'), 'light');
  await command('centered-view-mode');
  await command('visual-line-mode');
  assert.equal(ev("(minor-mode-active-p 'centered-view-mode)"), true);
  assert.equal(ev("(minor-mode-active-p 'visual-line-mode)"), true);
  assert.equal(E.current, view);
  assert.equal(E.sel, pane);
  assert.equal(ev('(point)'), 3);
  assert.equal(other.pt, 4);
  assert.equal(main.buffer, source);
  assert.equal(source.text, before);
  assert.equal(groups(source), history);
});

test('appearance at an inline fence sets the theme on the frame and the mode on the note', async () => {
  const text = 'prose\n> ~~~python\n> value = 1\n> ~~~\nafter\n', at = text.indexOf('value');
  const { source, main, view } = await openNote(text, at);
  Ed.selectWindow(main);
  source.pt = at;
  const history = groups(source);
  await command('load-theme');
  await ed.type('modus-vivendi');
  await ed.keys('RET');
  assert.equal(ed.host.page.getAttr('theme'), 'dark');
  await command('centered-view-mode');
  assert.equal(ev("(minor-mode-active-p 'centered-view-mode)"), true);
  assert.equal(E.current, source);
  assert.equal(source.pt, at);
  assert.equal(source.text, text);
  assert.equal(view.text, 'value = 1');
  assert.equal(groups(source), history);
  await command('disable-theme');
});

test('zoom retains fractional deltas and the frame’s original fractional size', async () => {
  const original = E.frame;
  let px = 13.75;
  const frame = Ed.makeFrame(null, { backend: {
    gui: true, size: () => ({ cols: 80, rows: 24 }), draw() {},
    fontScale: { get current() { return px; }, baseline: px, set(n: number) { px = n; } },
  } });
  try {
    Ed.selectFrame(frame);
    ev('(text-scale-increase 0.5)');
    assert.equal(px, 14.25);
    await ed.keys('C-x C-0');
    assert.equal(px, 13.75);
  } finally {
    if (original) Ed.selectFrame(original);
    Ed.deleteFrame(frame);
  }
});
