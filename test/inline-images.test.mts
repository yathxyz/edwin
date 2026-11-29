import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { startEdwin } from './headless.mts';

const { Ed, E, L, eval: ev } = await startEdwin({ workers: false });
const requests: string[] = [], released: number[] = [];
const backend = {
  gui: true,
  size: () => ({ cols: 100, rows: 25 }),
  draw() {},
  async loadImage(path: string) {
    requests.push(path);
    if (path.endsWith('broken.png')) return { error: 'Broken image\nextra' };
    return { id: requests.length, width: 200, height: 80 };
  },
  releaseImage(id: number) { released.push(id); },
};
const redraw = async () => { Ed.render(); await setImmediate(); Ed.render(); };
const rowText = (f: { lastModel: { lines: { text: string }[][] } }) => f.lastModel.lines.map(row => row.map(s => s.text).join('')).join('\n');

test('links are opt-in, reserve rows in each split, and never request a URL or leak to a second frame', async t => {
  const source = '# Source\n![first](local.png) ![second](broken.png)\n![web](https://example.invalid/web.png)\n~~~md\n![example](sample.png)\n~~~\nend';
  const b = Ed.getBufferCreate('inline-links.md');
  b.file = 'notes/inline-links.md'; b.text = source;
  const a = Ed.makeFrame(null, { backend, buffer: b });
  const other = Ed.makeFrame(null, { backend, buffer: b });
  t.after(() => { a.destroy(); other.destroy(); });
  Ed.selectFrame(a); E.current = b;
  ev('(markdown-mode)');
  await redraw();
  assert.deepEqual(requests, []);
  assert.equal(a.lastModel.images, undefined);
  assert.equal(ev('(image-toggle-inline #t)'), true);
  await redraw(); await redraw();
  assert.deepEqual(requests, ['notes/local.png', 'notes/broken.png']);
  assert.equal(other.lastModel.images, undefined);
  assert.match(rowText(a), /Broken image extra/);
  assert.match(rowText(a), /Only local image files are allowed/);
  assert.doesNotMatch(rowText(other), /Only local image files are allowed/);
  assert.equal(a.lastModel.images?.length, 1);
  ev('(split-window-right)');
  Ed.render();
  const pics = a.lastModel.images;
  assert.equal(pics.length, 2);
  assert.equal(pics[0].id, pics[1].id, 'one decode for both splits');
  assert.ok(pics[1].x >= pics[0].x + pics[0].w);
  assert.ok(pics[0].h > 1, 'image reserves more than one physical row');
  assert.equal(Ed.display.posAt(a, pics[0].x, pics[0].y).pos, source.indexOf('!['));
  assert.equal(b.text, source);
  ev('(image-remove #t)');
  Ed.render();
  assert.equal(a.lastModel.images, undefined);
  assert.deepEqual(released, [1]);
});

test('replacement always reveals the editable source on the point line and follows edits', async t => {
  const b = Ed.getBufferCreate('inline-replace.org');
  b.text = 'start\n[[file:local.png]]\nend';
  const f = Ed.makeFrame(null, { backend, buffer: b });
  t.after(() => f.destroy());
  Ed.selectFrame(f); E.current = b;
  f.setPoint(8);
  assert.equal(ev('(image-display #f #t)'), true);
  await redraw();
  assert.match(rowText(f), /file:local\.png/);
  const below = f.lastModel.images[0].y;
  f.setPoint(0);
  Ed.render();
  assert.doesNotMatch(rowText(f), /file:local\.png/);
  assert.equal(f.lastModel.images[0].y, below - 1);
  ev('(add-cursor 9)');
  Ed.render();
  assert.match(rowText(f), /file:local\.png/, 'a secondary cursor also reveals the editable source');
  assert.equal(f.lastModel.images[0].y, below);
  ev('(remove-cursor 9)');
  Ed.insertText(b, 0, 'new\n');
  f.setPoint(0);
  Ed.render();
  const moved = f.lastModel.images[0];
  assert.equal(Ed.display.posAt(f, moved.x, moved.y).pos, b.text.indexOf('[[file:'));
  Ed.replaceText(b, b.text.indexOf('local.png'), b.text.indexOf('local.png') + 9, 'else.png');
  Ed.render();
  assert.equal(f.lastModel.images, undefined, 'editing the source link cannot leave a stale preview');
  assert.match(rowText(f), /file:else\.png/);
});

test('Markdown previews share image token bounds with font-lock for point and toggle-all', async t => {
  const balanced = 'plot(1(nested)).png', angle = 'space) file.png';
  const source = [
    '---', 'example: ![front](front.png)', '---',
    `# ![plot](${balanced}) ###`,
    String.raw`![escaped \] in the label](<${angle}> "caption (copy)")`,
    String.raw`\![escaped](ignored.png)`, '`![inline code](code.png)`', '``x ` ![long span](code2.png)``',
    String.raw`\[[file:escaped-org.png]]`, '`[[file:org-code.png]]`',
    '````md', '```', '![fenced](fence.png)', '````',
    '![unbalanced](bad(1.png)', String.raw`![escaped parens](literal\(1\).png)`,
    '[[file:ignored.txt]] [[FILE:org.jpeg][description]]',
  ].join('\n');
  const b = Ed.getBufferCreate('syntax-links.md');
  b.file = 'notes/syntax-links.md'; b.text = source;
  const f = Ed.makeFrame(null, { backend, buffer: b });
  t.after(() => f.destroy());
  Ed.selectFrame(f); E.current = b;
  ev('(markdown-mode)');
  const before = requests.length;
  f.setPoint(source.indexOf(balanced) + balanced.length - 1);
  assert.equal(ev('(image-display #f #f)'), true, 'point past the first close-paren is still in the token');
  await redraw();
  assert.deepEqual(requests.slice(before), [`notes/${balanced}`]);
  assert.equal(ev('(image-remove #t)'), true);
  f.setPoint(source.indexOf('![inline code]'));
  assert.throws(() => ev('(image-display #f #f)'), /No image link at point/);
  const next = requests.length;
  assert.equal(ev('(image-toggle-inline #t)'), true);
  await redraw(); await redraw(); await redraw();
  assert.deepEqual(requests.slice(next), [`notes/${balanced}`, `notes/${angle}`, 'notes/literal(1).png', 'notes/org.jpeg']);
  assert.equal(b.text, source);
});

test('a native comparison suppresses inline image rows but leaves the preview enabled', async t => {
  const left = Ed.getBufferCreate('image-diff-left.md'), right = Ed.getBufferCreate('image-diff-right.md');
  left.text = 'start\n![sample](sample.png)\nanchor\n';
  right.text = 'start\nreplacement\nanchor\n';
  const f = Ed.makeFrame(null, { backend, buffer: left });
  t.after(() => f.destroy());
  Ed.selectFrame(f);
  f.setPoint(8);
  assert.equal(ev('(image-display #f #t)'), true);
  f.setPoint(0);
  await redraw();
  assert.ok(f.lastModel.images?.[0].h > 1);
  await L.call('diff-start', [left, right]);
  Ed.render();
  assert.equal(f.lastModel.images, undefined);
  assert.match(rowText(f), /sample\.png/);
  assert.match(rowText(f), /anchor.*│.*anchor/);
  ev('(diff-close)');
  await redraw();
  assert.ok(f.lastModel.images?.[0].h > 1);
});
