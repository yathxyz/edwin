import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { freshFrame } from './frame-runtime.mts';

for (const mode of ['direct', 'gen'] as const) test(`checked jobs commands (${mode})`, { timeout: 8000 }, async t => {
  const { Ed, EdHost, L } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const make = (name: string) => Ed.makeFrame(null, { buffer: Ed.getBufferCreate(name),
    backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  const a = make('jobs user A'), b = make('jobs user B');
  const work = Promise.withResolvers<string>();
  const start = (name: string, hidden = false) => Ed.jobs.start({ name, private: hidden }, () => work.promise);
  const jobs = Array.from({ length: 20 }, (_, i) => start(`page item ${i + 1};`));
  const hidden = start('private work', true);
  t.after(() => { work.resolve('finished'); b.destroy(); a.destroy(); });
  const key = async (k: string) => { Ed.feedKey(k, true); await Ed.whenIdle(); };
  const waitText = async (buf: { text: string }, s: RegExp) => {
    const end = performance.now() + 2000;
    while (!s.test(buf.text)) { assert.ok(performance.now() < end, `waiting for ${s}: ${buf.text}`); await sleep(5); }
  };
  Ed.selectFrame(a);
  const collision = Ed.getBufferCreate('*Jobs*'); collision.text = 'not a report';
  // A non-suspending Scheme caller can still ask to display the report.
  L.evalText('(list-jobs)'); await Ed.whenIdle();
  assert.equal(Ed.E.current.mode, 'jobs-mode');
  await key('<cmd:list-jobs>');
  const listA = Ed.E.current;
  assert.notEqual(listA, collision); assert.equal(collision.text, 'not a report');
  assert.match(listA.text, /page item 1;/); assert.doesNotMatch(listA.text, /page item 17;|private work/);
  L.call('evil-emacs-state', []); await key('g');
  assert.equal(listA.evilState, 'emacs', 'refresh leaves the chosen editing state alone');
  L.call('evil-normal-state', []);
  await key(']'); assert.match(listA.text, /page item 17;/); assert.doesNotMatch(listA.text, /page item 1;/);
  await key('['); assert.match(listA.text, /page item 1;/);
  const before = [listA.ver, listA.text, listA.pt], provider = Ed.jobsView;
  Ed.jobsView = (...args: unknown[]) => {
    const source = provider(...args), read = source.read.bind(source);
    source.read = async (...budget: unknown[]) => {
      const page = await read(...budget);
      page.rows[0][2][0] = 'not a single\nline';
      return page;
    };
    return source;
  };
  await key(']');
  assert.deepEqual([listA.ver, listA.text, listA.pt], before, 'a refused new page did not replace any of the old one');
  Ed.jobsView = provider;
  await key(']'); assert.match(listA.text, /page item 17;/); await key('[');
  listA.pt = Ed.lineStartB(listA, 4); // item 2
  jobs[0].cancel(); await waitText(listA, /page item 17;/);
  assert.match(listA.text.slice(listA.pt).split('\n')[0], /page item 2;/);
  Ed.selectFrame(b); Ed.setWindowBuffer(listA);
  await key('c'); assert.equal(jobs[1].state, 'running');
  await key('q'); assert.ok(Ed.bufferLive(listA));
  await key('<cmd:list-jobs>'); const listB = Ed.E.current;
  assert.notEqual(listB, listA); assert.doesNotMatch(listB.text, /private work/);
  await key('c'); assert.equal(jobs[1].state, 'cancelled'); assert.equal(hidden.state, 'running');
  await waitText(listB, /page item 2;  \[editor\]  cancelled/);
  assert.match(listB.text.slice(listB.pt).split('\n')[0], /page item 2;/, 'follow the selected job into recent history');
  await key('q'); assert.equal(Ed.bufferLive(listB), false);
  Ed.selectFrame(a);
  if (!listA.text.includes('page item 3;')) await key('[');
  const pending = Promise.withResolvers<string>(), requested = Promise.withResolvers<void>(); let calls = 0;
  const peer = { buffer: () => undefined, request: async () => { calls++; requested.resolve(); return pending.promise; } };
  const row = { name: 'mirror job', id: 1, elapsed: 0, owner: null, progress: null, state: 'running', kind: 'work', foreground: false };
  Ed.jobs.syncPeer([row], peer);
  await key(']'); await waitText(listA, /mirror job/);
  assert.equal(calls, 0, 'listing did not request output');
  const line = listA.text.split('\n').findIndex((s: string) => s.includes('mirror job')) + 1;
  listA.pt = Ed.lineStartB(listA, line);
  Ed.feedKey('RET', true); await requested.promise;
  Ed.jobs.disconnectPeer(peer); Ed.jobs.syncPeer([{ ...row, name: 'another incarnation' }], peer);
  pending.resolve('stale output'); await Ed.whenIdle();
  assert.equal(Ed.E.current, listA); assert.ok(!Ed.E.buffers.some((buf: { text: string }) => buf.text.includes('stale output')));
  Ed.jobs.disconnectPeer(peer);
});

for (const mode of ['direct', 'gen'] as const) test(`jobs refresh while another command waits (${mode})`, { timeout: 5000 }, async t => {
  const { Ed, EdHost, L } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const gate = Promise.withResolvers<string>();
  const job = Ed.jobs.start({ name: 'live update' }, () => gate.promise); t.after(() => gate.resolve('done'));
  Ed.feedKey('<cmd:list-jobs>'); await Ed.whenIdle();
  const list = Ed.E.current;
  L.evalText('(define-command (jobs-wait-probe) (y-or-n-p "Wait?")) (set-command-cooperative! (quote jobs-wait-probe))');
  Ed.feedKey('<cmd:jobs-wait-probe>', true);
  try {
    const until = async (good: () => boolean) => {
      const end = performance.now() + 1500;
      while (!good()) { assert.ok(performance.now() < end, 'report did not update while prompt was active'); await sleep(5); }
    };
    await until(() => !!Ed.E.prompt);
    gate.resolve('done'); await job.promise;
    await until(() => /live update  \[editor\]  done/.test(list.text));
  } finally { Ed.feedKey('y', true); await Ed.whenIdle(); }
});

for (const mode of ['direct', 'gen'] as const) test(`an output read keeps its frame and verifies its job incarnation (${mode})`, { timeout: 5000 }, async t => {
  const { Ed, EdHost, L } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const make = () => Ed.makeFrame(null, { backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  const a = make(), b = make(); t.after(() => { b.destroy(); a.destroy(); });
  const result = Promise.withResolvers<string>(), reading = Promise.withResolvers<void>();
  const peer = { buffer: () => undefined, request: async () => { reading.resolve(); return result.promise; } };
  const row = { id: 33, name: 'mirror A', state: 'running', kind: 'work', foreground: false, elapsed: 0, progress: null, owner: null };
  Ed.selectFrame(a); Ed.jobs.syncPeer([row], peer); t.after(() => Ed.jobs.disconnectPeer(peer));
  const call = (name: string) => Ed.callWithEditorIO(L.intern(name), []);
  const list = await call('list-jobs'), original = Ed.jobs.list()[0];
  const foreign = b.sel.buffer, output = call('jobs-show-output');
  await reading.promise; Ed.selectFrame(b);
  const firstText = list.text;
  const end = performance.now() + 2000;
  while (list.text === firstText) { assert.ok(performance.now() < end, 'elapsed time did not tick'); await sleep(10); }
  result.resolve('remote text'); const shown = await output;
  assert.equal(Ed.E.frame, b); assert.equal(Ed.E.current, foreign);
  assert.equal(a.sel.buffer, shown); assert.match(shown.text, /mirror A \(running\)\n\nremote text/);
  Ed.selectFrame(a); Ed.setWindowBuffer(list);
  const pin = L.call('%jobs-selection', []);
  Ed.jobs.syncPeer([{ ...row, name: 'reused by B' }], peer);
  assert.throws(() => L.call('%jobs-cancel!', [pin]));
  await assert.rejects(L.call('job-output', [original]), /no longer/);
});
