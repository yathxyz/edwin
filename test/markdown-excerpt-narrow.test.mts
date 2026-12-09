import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { Ed, ev, command, paste, openNote } = await excerptFixture();
const open = '```js\n', close = '\n```\nafter';

test('a masked excerpt restriction follows the same characters through source edits', async () => {
  const { source, main, pane } = await openNote(open + 'abcd' + close, open.length);
  ev('(narrow-to-region 2 4)'); // bc
  Ed.selectWindow(main); Ed.restrictBuffer(source, open.length, open.length + 4);
  source.pt = open.length; await paste('X');
  Ed.selectWindow(pane); assert.equal(ev('(buffer-string)'), '');
  Ed.selectWindow(main); ev('(widen)'); Ed.selectWindow(pane);
  const selection = ev('(buffer-string)');
  ev('(replace-region (point-min) (point-max) "BC")');
  assert.deepEqual([selection, source.text], ['bc', open + 'XaBCd' + close]);
  await command('undo'); assert.equal(ev('(buffer-string)'), 'bc');
});
