import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, L, openNote } = await excerptFixture();
const frame = Ed.makeFrame(null, { backend: { size: () => ({ cols: 80, rows: 24 }), draw() {},
  clipboard: { read: async () => 'new' } } });
const note = 'pre\n> ~~~python\n> x\n> ~~~\npost\n';

async function startYank() {
  Ed.selectFrame(frame);
  const pair = await openNote(note, note.indexOf('> x') + 2);
  L.call('kill-new', ['old']); L.call('kill-new', ['new']);
  pair.view.pt = 0;
  await ed.keys('C-y');
  assert.equal(pair.source.text, note.replace('> x', '> newx'), E.echo);
  return pair;
}

test('native C-y M-y replaces just the committed excerpt yank and can rotate again', async () => {
  const { source } = await startYank();
  await ed.keys('M-y'); assert.equal(source.text, note.replace('> x', '> oldx'), E.echo);
  await ed.keys('M-y'); assert.equal(source.text, note.replace('> x', '> newx'), E.echo);
});

for (const interrupt of ['source edit', 'focus out and back', 'native blur and refocus']) {
  test(`native yank-pop does not outlive its target: ${interrupt}`, async () => {
    const { main, pane, source } = await startYank();
    if (interrupt === 'source edit') Ed.editText(source, 0, 0, 'extra ');
    else if (interrupt === 'native blur and refocus') {
      Ed.display.input(frame, { type: 'focus', focused: false });
      Ed.display.input(frame, { type: 'focus', focused: true });
    }
    else { Ed.selectWindow(main); Ed.selectWindow(pane); }
    const after = source.text;
    await ed.keys('M-y'); assert.equal(source.text, after); assert.match(E.echo, /last yank|cancel/i);
  });
}
