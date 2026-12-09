import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import v8 from 'node:v8';
import { excerptFixture } from './excerpt-fixture.mts';

const { Ed, E, L, ev, openNote, paste } = await excerptFixture();
test('keeping an unavailable view open does not keep a killed source, rope, or undo tree alive', async () => {
  const { view, retired, refs } = await (async () => {
    const fence = '```js\nx\n```\n', text = fence + fence + 'p'.repeat(256 * 1024);
    const { source, view } = await openNote(text, 6);
    const retired = Ed.makeFenceExcerpt(source, fence.length + 6, 'Other fence');
    Ed.applyOps(source, [[fence.length, '`', '']]);
    assert.equal(retired.text, '');
    await paste('y');
    const refs = [source, source.rope, source._history.tree].map(x => new WeakRef(x));
    L.call('kill-buffer', [source]);
    return { view, retired, refs };
  })();
  assert.ok(E.buffers.includes(view)); assert.equal(ev('(excerpt-source-buffer)'), false);
  v8.setFlagsFromString('--expose-gc');
  const gc = vm.runInNewContext('gc');
  for (let i = 0; i < 5; i++) {
    // WeakRef targets stay alive through the turn that created or dereferenced them.
    await new Promise<void>(resolve => setImmediate(resolve)); gc();
    if (refs.every(ref => !ref.deref())) break;
  }
  assert.deepEqual(refs.map(ref => !!ref.deref()), [false, false, false], 'retained: [source, rope, undo tree]');
  for (const b of [view, retired]) {
    assert.ok(E.buffers.includes(b)); assert.equal(b.text, '');
    assert.equal(b.modified, false); assert.equal(b.readOnly, true);
  }
});
