import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';

const h = await startEdwin({ workers: false });
test('bulk ATX rows agree with the outline grammar and clip line ends to the restriction', () => {
  const b = h.Ed.getBufferCreate('rows.md'); h.Ed.setWindowBuffer(b);
  const text = ['---', '# meta', '---', '# A', 'body # inline', '```md', '## code', '```',
    '####', 'child', '## B', 'body', '# C longer'].join('\n');
  b.text = text; h.eval('(markdown-mode)');
  const row = (title: string, level: number) => {
    const start = text.indexOf(title) + 1; return [start, level, start + title.length];
  };
  const [a, deep, peer, last] = [row('# A', 1), row('####', 4), row('## B', 2), row('# C longer', 1)];
  assert.deepEqual(h.eval('(markdown-outline-headings)'), [a, deep, peer, last]);
  h.eval(`(narrow-to-region ${a[0] + 1} ${last[0] + 3})`);
  assert.deepEqual(h.eval('(markdown-outline-headings)'), [deep, peer, [last[0], 1, last[0] + 3]]);
  h.eval('(markdown-content)');
  assert.deepEqual(h.Ed.getBufferFolds(b), [{ s: deep[2] - 1, e: peer[0] - 2 }, { s: peer[2] - 1, e: last[0] - 2 }]);
  h.eval('(widen) (markdown-overview)');
  assert.deepEqual(h.Ed.getBufferFolds(b), [{ s: a[2] - 1, e: last[0] - 2 }]);
  h.eval('(fundamental-mode)'); assert.deepEqual(h.eval('(markdown-outline-headings)'), []);
});
