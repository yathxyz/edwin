import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mode, sharedFrames, until } from './excerpt-list-shared-fixture.mts';

test('a 2,000-key backlog keeps its list target without rechecking the remaining keys on every receipt', async t => {
  const { author, peer, note, stop } = await sharedFrames({}); t.after(stop);
  const id = 'many-keys.txt', count = 2000, head = 'hidden[', tail = ']hidden';
  note(id, head + 'ab' + tail);
  const a = await author.sync.open(id), b = await peer.sync.open(id);
  const view = author.list('Burst', [a, head.length, head.length + 2]);
  view.pt = 1;
  // Count actual source-map lookups. Unlike elapsed time this detects repeated
  // visits to the unconsumed backlog independently of fsync speed and CPU load.
  const map = view.excerptList;
  let visits = 0;
  for (const key of ['occurrence', 'occurrenceAt']) {
    const lookup = map[key].bind(map);
    map[key] = (...args: unknown[]) => { visits++; return lookup(...args); };
  }
  const start = performance.now();
  for (let i = 0; i < count; i++) author.Ed.feedKey('x');
  await author.Ed.whenIdle();
  await until(() => b.sver === a.sver, 'two settled frames');
  const ms = performance.now() - start;
  const text = head + 'a' + 'x'.repeat(count) + 'b' + tail;
  assert.equal(a.text, text); assert.equal(b.text, text);
  t.diagnostic(`${mode}: ${count} queued keys, ${a.sver} commits, ${visits} occurrence lookups, ${ms.toFixed(1)} ms`);
  assert.ok(visits < count * 30, `${visits} occurrence lookups for ${count} keys`);
});
