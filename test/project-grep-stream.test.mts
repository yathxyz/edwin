import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freshFrame } from './frame-runtime.mts';
import type { Edwin } from './headless.mts';

for (const mode of ['direct', 'gen'] as const) test(`project grep pages (${mode})`, async () => {
  const { Ed, L, EdHost } = freshFrame(mode), E = Ed.E;
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const origin = Ed.getBufferCreate('grep origin'), target = Ed.getBufferCreate('build.log');
  Ed.setWindowBuffer(origin); target.file = 'project/build.log';
  target.text = Array.from({ length: 150 }, (_, i) => `error in unit ${i}`).join('\n');
  L.set('project-root', 'project');
  const reader = (fn: string, ...args: Edwin[]) => Ed.callWithEditorIO(L.intern(fn), args);
  const open = (...args: Edwin[]) => L.call('view-stream-open', [origin, [L.intern('project-grep'), ...args]]);
  for (const bad of [[], [''], ['x'.repeat(4097)], ['ok', '/another/project']]) assert.throws(() => open(...bad));
  assert.equal(E.current, origin);
  let stream = open('error');
  try {
    const [page, next] = await reader('view-stream-next', stream, 1, 4);
    assert.equal(page.length, 1); assert.equal(next, stream);
    const row = page[0];
    row[2][0] = 'outside-project'; row[2][1] = 100;
    await reader('%project-grep-visit!', stream, row[0], row[1]);
    assert.equal(E.win, target); assert.equal(target.pt, 0, 'edited row data is not authority');
  } finally { L.call('view-stream-close!', [stream]); }
  Ed.setWindowBuffer(origin); stream = open('error');
  try {
    const [[row]] = await reader('view-stream-next', stream, 1, 4);
    target.text = 'replaced\n' + target.text;
    await assert.rejects(reader('%project-grep-visit!', stream, row[0], row[1]), /stale/i);
    assert.equal(E.win, origin);
  } finally { L.call('view-stream-close!', [stream]); }
  Ed.Store.set('project/saved.log', 'disk-only match\n');
  stream = open('disk-only');
  try {
    const [[r], next] = await reader('view-stream-next', stream, 1, 4);
    assert.equal(next, false, 'a page ending at the final hit must not offer More matches');
    Ed.Store.del('project/saved.log'); Ed.Store.set('project/saved.log', 'disk-only match\n');
    await assert.rejects(reader('%project-grep-visit!', stream, r[0], r[1]), /stale/i);
    assert.equal(E.current, origin);
    assert.equal(Ed.getBuffer('project/saved.log'), null);
  } finally { L.call('view-stream-close!', [stream]); }
  const keys = async (...ks: string[]) => { for (const k of ks) Ed.feedKey(k, true); await Ed.whenIdle(); };
  await keys('<cmd:project-find-regexp>'); await keys(...'error', 'RET');
  const first: string[] = Ed.miniCandidates();
  assert.ok(first.length > 1 && first.length <= 65);
  await keys(...'More', 'RET');
  const second: string[] = Ed.miniCandidates();
  assert.notEqual(first[0], second[0]);
  await keys('RET');
  assert.equal(E.win, target);
  assert.ok(target.pt >= target.text.indexOf('error in unit 1\n'));
});
