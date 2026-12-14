import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import vm from 'node:vm';
import { install as installEditorJobs, shutdown as stopEditorJobs } from '../server/editor-jobs.mts';
import type { Server } from '../server/main.mts';
import type { Client } from '../server/session.mts';
import { FILES, coreSource, createHost, startEdwin } from './headless.mts';
import type { Edwin } from './headless.mts';

const ed = await startEdwin(), { Ed, E, L } = ed, jobs = Ed.jobs;
const cancelled = { kind: 'job-cancelled' };
const until = async (ok: () => boolean, timeout = 5000) => {
  const end = performance.now() + timeout;
  while (!ok()) {
    assert.ok(performance.now() < end, 'timed out waiting for editor state');
    await sleep(5);
  }
};

type JobFeed = { t: 'editor-jobs'; rows: EdJobWire[]; retired?: EdJobWire[] };
async function jobFeed(t: TestContext, daemonJobs: EdJobs) {
  let subscribe!: (c: Client) => void;
  const server = {
    Ed: { jobs: daemonJobs },
    buffers: { ofEd: () => null, on: () => () => {} },
    onDisconnect() {},
    onMessage(_type: string, receive: typeof subscribe) { subscribe = receive; },
    defineCommand() {},
  } as unknown as Server;
  await installEditorJobs(server);
  t.after(() => stopEditorJobs(server));
  return () => {
    const messages: JobFeed[] = [];
    const receive = (m: JobFeed) => { messages.push(m); };
    subscribe({ kind: 'frame', caps: { editorJobs: true }, closed: false, send: receive, sendBulkish: receive } as unknown as Client);
    return messages;
  };
}

test('running jobs publish normalized progress and keep output and result after settling', async () => {
  const gate = Promise.withResolvers<string>();
  const observed: unknown[] = [];
  const stop = jobs.subscribe(() => {
    const j = jobs.list().find((j: Edwin) => j.name === 'Rendering');
    observed.push([j.state, j.progress?.fraction, j.output]);
  });
  try {
    const j = jobs.start({ name: 'Rendering', owner: '/proj/' }, (ctx: Edwin) => {
      ctx.progress({ fraction: 2, message: 'Done\nrendering' });
      ctx.write('report\n');
      return gate.promise;
    });
    await until(() => j.output !== '');
    assert.deepEqual(j.progress, { count: undefined, total: undefined, fraction: 1, message: 'Done rendering' });
    gate.resolve('document');
    assert.equal(await j.promise, 'document');
    assert.equal(j.result, 'document');
    assert.deepEqual(observed, [
      ['running', undefined, ''], ['running', 1, ''], ['running', 1, 'report\n'], ['done', 1, 'report\n'],
    ]);
    assert.ok(j.finishedAt >= j.startedAt);
    assert.equal(jobs.list().find((x: Edwin) => x.id === j.id), j);
  } finally { stop(); }
});

test('C-g abandons the foreground wait; cancelling the job runs cleanup and drops late effects', async () => {
  const work = Promise.withResolvers<string>(), entered = Promise.withResolvers<void>();
  let stops = 0;
  const j = jobs.start({ name: 'Wait separately', foreground: true }, async (ctx: Edwin) => {
    ctx.onCancel(() => { stops++; });
    entered.resolve();
    const value = await work.promise;
    ctx.write(value);
    return value;
  });
  await entered.promise;
  const waiter = jobs.wait(j);
  Ed.feedKey('C-g');
  await assert.rejects(waiter, (e: unknown) => L.isQuit(e));
  assert.equal(j.state, 'running');
  assert.equal(stops, 0);
  j.cancel(); j.cancel();
  await assert.rejects(j.promise, cancelled);
  work.resolve('must never arrive');
  await j.workFinished;
  assert.equal(j.state, 'cancelled');
  assert.equal(stops, 1);
  assert.equal(j.output, '');
  assert.equal(j.result, undefined);
});

test('job failure is echoed once and is inspectable even if a command was waiting', async () => {
  const problem = new Error('formatter returned 7');
  const j = jobs.start({ name: 'Background formatter' }, () => { throw problem; });
  await assert.rejects(jobs.wait(j), error => {
    Ed.reportError(error); // what the command loop does with the rejected wait
    return error === problem;
  });
  assert.equal(j.state, 'failed');
  assert.equal(j.error, problem);
  assert.equal(E.echo, 'Job failed: Background formatter: formatter returned 7');
  assert.equal(Ed.getBuffer('*Messages*').text.split('\n').filter((l: string) => l.includes(problem.message)).length, 1);
});

test('kill-buffer cancels exactly the dead owner, and a changed revision cannot receive a snapshot result', async () => {
  const before = Ed.getBufferCreate('old-result.txt'), work = Promise.withResolvers<string>();
  let stopped = false;
  const dead = jobs.start({ name: 'Dead owner', owner: before }, (ctx: Edwin) => {
    ctx.onCancel(() => { stopped = true; });
    return work.promise;
  });
  await Promise.resolve();
  L.call('kill-buffer', [before]);
  const replacement = Ed.getBufferCreate(before.name);
  assert.notEqual(replacement, before);
  await assert.rejects(dead.promise, cancelled);
  assert.ok(stopped);
  work.resolve('stale');

  const read = Promise.withResolvers<string>();
  const stale = jobs.start({ name: 'Read old text', owner: replacement, revision: replacement.ver }, () => read.promise);
  await Promise.resolve();
  replacement.text = 'new text';
  read.resolve('old text');
  await assert.rejects(stale.promise, cancelled);
  assert.equal(dead.result, undefined);
  assert.equal(stale.result, undefined);
  assert.equal(replacement.text, 'new text');
});

test('a dispatched commit reports its outcome even after cancellation or loss of its owner', async () => {
  const b = Ed.getBufferCreate('*Commit owner*');
  const authorized = Promise.withResolvers<void>(), ack = Promise.withResolvers<void>();
  const lost = new Error('commit outcome unknown');
  let cancelledCommit = false;
  const job = jobs.start({ name: 'Test commit', owner: b, quiet: true }, async (ctx: EdJobContext) => {
    ctx.onCancel(() => { cancelledCommit = true; });
    ctx.beginCommit();
    authorized.resolve();
    await ack.promise;
  });
  await authorized.promise;
  job.cancel();
  L.call('kill-buffer', [b]);
  assert.equal(job.state, 'running');
  assert.equal(cancelledCommit, false);
  ack.reject(lost);
  await assert.rejects(job.promise, error => error === lost);
  assert.equal(job.state, 'failed');
  assert.equal(job.committing, false);

  const retract = Promise.withResolvers<void>(), teardown = Promise.withResolvers<void>();
  const staged = jobs.start({ name: 'Undispatched commit', quiet: true }, async (ctx: EdJobContext) => {
    const release = ctx.beginCommit();
    release();
    retract.resolve();
    ctx.onCancel(teardown.resolve);
    await teardown.promise;
  });
  await retract.promise;
  staged.cancel();
  await assert.rejects(staged.promise, cancelled);
});

test('closing a project tab cancels its jobs but not editor-owned jobs', async () => {
  ed.eval('(set! project-switch-use-tabs #t)');
  Ed.tabs.switchProject('/job-project/');
  const jobGate = Promise.withResolvers<void>(), editorGate = Promise.withResolvers<void>();
  const local = jobs.start({ name: 'Project indexing', owner: '/job-project/' }, () => jobGate.promise);
  const editor = jobs.start({ name: 'Editor task' }, () => editorGate.promise);
  await Promise.resolve();
  ed.eval('(tab-close)');
  await assert.rejects(local.promise, cancelled);
  assert.equal(editor.state, 'running');
  jobGate.resolve(); editorGate.resolve();
  await editor.promise;
  ed.eval('(set! project-switch-use-tabs #f)');
});

test('a CPU-bound Scheme job does not block key-to-edit or cancellation', { timeout: 15000 }, async t => {
  const b = Ed.getBufferCreate('job-stall.txt');
  Ed.setWindowBuffer(b);
  ed.eval('(fundamental-mode) (evil-emacs-state)');
  const job = ed.eval(`(start-job "CPU-bound job" (lambda ()
    (if (not (in-thread?)) (error "CPU work did not run in an isolate"))
    (display "worker output")
    (thread-report #(1 2 "Computing"))
    (let loop ((n 0)) (loop (+ n 1)))) #f)`);
  t.after(() => job.cancel());
  await until(() => job.progress?.message === 'Computing' || job.state !== 'running');
  assert.equal(job.progress?.message, 'Computing', 'the worker entered the CPU loop');
  await ed.type('responsive');
  assert.equal(b.text, 'responsive');
  assert.equal(job.state, 'running', 'keys were processed before we stopped the worker');
  assert.equal(job.output, 'worker output');
  job.cancel();
  await assert.rejects(job.promise, cancelled);
  const short = ed.eval('(start-job "Result proof" (lambda () (in-thread?)) #f)');
  assert.equal(await short.promise, true, 'the work ran in an isolate');
  assert.equal(L.call('job-result', [short]), true);
});

test('idle and jobs shorter than the reveal delay do not animate or redraw the model frame', async t => {
  const { view, advance, draw } = await clockedEdwin(true);
  let draws = 0, text = '';
  const b = view.getBufferCreate('activity-proof.txt');
  const frame = view.makeFrame(null, { buffer: b, backend: { tty: true,
    size: () => ({ cols: 100, rows: 20 }), draw(model: Edwin) {
      draws++;
      text = model.lines.map((row: Edwin) => row.map((span: Edwin) => span.text).join('')).join('\n');
    },
  } });
  t.after(() => frame.destroy());
  // Selecting the first frame wakes the input loop for a direct redraw, outside nextFrame.
  view.feedKey('<cmd:ignore>');
  await view.whenIdle();
  draw();
  const idleDraws = draws;
  assert.equal(view.jobActivity.timerPending, false);
  const quick = Promise.withResolvers<void>();
  const short = view.jobs.start({ name: 'quick', owner: b }, () => quick.promise);
  advance(1299); draw();
  assert.equal(draws, idleDraws, 'pending short jobs do not redraw before 300 ms');
  quick.resolve();
  await short.promise;
  advance(1300); draw();
  assert.equal(draws, idleDraws, 'quick jobs did not cause any redraws');
  assert.equal(view.jobActivity.timerPending, false);

  const gate = Promise.withResolvers<void>();
  const job = view.jobs.start({ name: 'visible', owner: b }, () => gate.promise);
  t.after(() => { job.cancel(); gate.resolve(); });
  advance(1600); draw();
  assert.match(text, /Jobs /);
  const first = draws;
  advance(1725); draw();
  assert.ok(draws > first, 'visible work animates on the next beat');
  gate.resolve();
  await job.promise;
  draw();
  assert.doesNotMatch(text, /Jobs /);
  const last = draws;
  assert.equal(view.jobActivity.timerPending, false);
  advance(2000); draw();
  assert.equal(draws, last, 'no model frames are drawn after activity goes idle');
});

test('omission cannot settle a remote wait or lose its placeholder revision', async t => {
  const b = Ed.getBufferCreate('remote-job-position');
  b.sver = 7; b.queue = [];
  const peer: EdJobPeer = { buffer: id => id === 'target' ? b : undefined, request: async () => assert.fail('unexpected peer request') };
  const row: EdJobWire = {
    id: 1, name: 'remote job fixture', state: 'running', kind: 'work',
    foreground: false, elapsed: 10, owner: null, progress: null,
    placeholder: { buffer: 'target', ver: 7, pos: 3 },
  };
  t.after(() => jobs.disconnectPeer(peer));
  jobs.syncPeer([row], peer);
  const current = () => (jobs.list() as readonly EdJob<unknown>[]).find(j => j.name === row.name);
  const view = current();
  assert.ok(view);
  assert.equal(view.placeholder?.position(), 3);
  const wait = jobs.wait(view);
  void wait.catch(() => {});

  jobs.syncPeer([], peer);
  assert.equal(current(), view);
  assert.equal(view.state, 'running');
  b.sver = 8;
  assert.equal(view.placeholder?.position(), -1);
  jobs.syncPeer([{ ...row, placeholder: { buffer: 'target', ver: 8, pos: 5 } }], peer);
  assert.equal(current(), view);
  assert.equal(view.placeholder?.position(), 5);
  b.queue.push({});
  assert.equal(view.placeholder?.position(), -1);
  b.queue.length = 0;

  const rejected = assert.rejects(wait, /actual job failure/);
  jobs.syncPeer([], peer, [{ ...row, state: 'failed', error: 'actual job failure', placeholder: undefined }]);
  await rejected;
  assert.equal(view.state, 'failed');
  assert.equal(current(), undefined);

  jobs.syncPeer([{ ...row, id: 2, state: 'done', placeholder: undefined }], peer);
  const completed = current();
  assert.ok(completed);
  await completed.promise;
  jobs.syncPeer([], peer);
  assert.equal(completed.state, 'done');
  assert.equal(current(), undefined);

  jobs.syncPeer([{ ...row, id: 3 }], peer);
  const detached = current();
  assert.ok(detached);
  jobs.disconnectPeer(peer);
  await assert.rejects(detached.promise, cancelled);
  assert.equal(current(), undefined);
});

test('bounded job snapshots deliver terminal updates to frames that saw the running job', async t => {
  const done = Promise.withResolvers<void>(), failed = Promise.withResolvers<void>(), held = Promise.withResolvers<void>();
  const gates = [done, failed];
  const active: EdJob<void>[] = Array.from({ length: 129 }, (_, i) =>
    jobs.start({ name: `wire job ${i}`, quiet: true }, () => (gates[i] ?? held).promise));
  t.after(() => { for (const job of active) job.cancel(); held.resolve(); });
  const subscribe = await jobFeed(t, jobs);
  const early = subscribe();
  assert.equal(early[0].rows.length, 128);
  assert.equal(early[0].rows.at(-1)?.id, active[127].id);

  done.resolve();
  await active[0].promise;
  assert.ok(jobs.list().includes(active[0]), 'the first terminal row is retained locally');
  const late = subscribe();
  assert.equal(late[0].rows.at(-1)?.id, active[128].id);
  assert.equal(late[0].retired, undefined);
  await until(() => early.length === 2);
  assert.equal(late.length, 1, 'the later frame did not see the retired job and its snapshot did not change');
  assert.equal(early[1].rows.length, 128);
  assert.equal(early[1].rows.at(-1)?.id, active[128].id);
  assert.ok(!early[1].rows.some(row => row.id === active[0].id));
  assert.deepEqual(early[1].retired?.map(row => [row.id, row.state]), [[active[0].id, 'done']]);

  failed.reject(new Error('wire job failed'));
  await assert.rejects(active[1].promise, /wire job failed/);
  await Promise.all(Array.from({ length: 33 }, () => jobs.start({ name: 'history churn' }, () => undefined).promise));
  assert.ok(!jobs.list().includes(active[1]), 'the second terminal row fell out of local history before flush');
  await until(() => early.length === 3 && late.length === 2);
  for (const message of [early[2], late[1]]) {
    assert.equal(message.rows.length, 128);
    assert.ok(!message.rows.some(row => row.id === active[1].id));
    assert.deepEqual(message.retired?.map(row => [row.id, row.state, row.error]), [[active[1].id, 'failed', 'wire job failed']]);
  }
});

test('daemon output is bounded before transport and explicit actions exclude private jobs', async t => {
  const actions = new Map<string, (client: Client, args: unknown[]) => { value: unknown }>();
  const server = {
    Ed: { jobs }, buffers: { on: () => () => {} }, onDisconnect() {}, onMessage() {},
    defineCommand(name: string, fn: (client: Client, args: unknown[]) => { value: unknown }) { actions.set(name, fn); },
  } as unknown as Server;
  await installEditorJobs(server); t.after(() => stopEditorJobs(server));
  const eligible = { kind: 'frame', caps: { editorJobs: true } } as unknown as Client;
  const get = actions.get('editor-job-output')!, stop = actions.get('editor-job-cancel')!;
  const held = Promise.withResolvers<string>();
  const secret = jobs.start({ name: 'not public', private: true }, () => held.promise);
  t.after(() => held.resolve('hidden result'));
  const long = jobs.start({ name: 'long result' }, () => 'prefix' + 'x'.repeat(64 << 10));
  await long.promise;
  assert.throws(() => get({ ...eligible, caps: {} } as Client, [long.id]), /Invalid/);
  assert.throws(() => get(eligible, [secret.id]), /no longer/);
  assert.throws(() => stop(eligible, [secret.id]), /no longer/);
  assert.equal(secret.state, 'running');
  assert.equal(get(eligible, [long.id]).value, 'x'.repeat(64 << 10));
});

test('a job started for one principal\'s command is not read or cancelled by another principal', async t => {
  const actions = new Map<string, (client: Client, args: unknown[]) => { value?: unknown; error?: { condition: string } }>();
  const threads: { current: { client: { principal: string } } | null } = { current: null };
  const server = {
    Ed: { jobs }, threads, buffers: { on: () => () => {} }, onDisconnect() {}, onMessage() {},
    defineCommand(name: string, fn: (client: Client, args: unknown[]) => { value: unknown }) { actions.set(name, fn); },
  } as unknown as Server;
  await installEditorJobs(server); t.after(() => stopEditorJobs(server));
  const client = (principal: string) => ({ kind: 'frame', caps: { editorJobs: true }, principal }) as unknown as Client;
  const held = Promise.withResolvers<void>();
  threads.current = { client: { principal: 'a' } };
  const job = jobs.start({ name: 'owned by A' }, () => held.promise);
  threads.current = null; t.after(() => held.resolve());
  for (const action of ['output', 'cancel']) assert.equal(actions.get(`editor-job-${action}`)!(client('b'), [job.id]).error?.condition, 'not-owner', action);
  assert.equal(job.state, 'running');
  assert.equal(actions.get('editor-job-cancel')!(client('a'), [job.id]).value, true);
});

// Start the redraw fixture on the controlled clock too: boot may queue a render unrelated to jobs.
async function clockedEdwin(clockFrames = false) {
  let now = 1000, clocked = clockFrames;
  const pending = new Map<symbol, { at: number; run: () => void }>();
  const host = createHost({ workers: false });
  const frames: (() => void)[] = [];
  if (clockFrames) host.nextFrame = run => frames.push(run);
  const ctx = vm.createContext({
    EdHost: host, console, performance: { now: () => now }, queueMicrotask, TextEncoder, TextDecoder,
    setTimeout(run: () => void, ms: number) {
      // Page reads yield to input; only wall-clock deadlines use the controlled clock.
      if (!clocked || !ms) return setTimeout(run, ms);
      const token = Symbol();
      pending.set(token, { at: now + ms, run });
      return token;
    },
    clearTimeout(timer: symbol | NodeJS.Timeout | undefined) {
      if (typeof timer === 'symbol') pending.delete(timer);
      else clearTimeout(timer);
    },
  });
  for (const name of FILES) {
    const { text, filename } = coreSource(name);
    vm.runInContext(text, ctx, { filename });
  }
  const { Ed: view } = ctx as { Ed: Edwin };
  view.boot({ host });
  await view.whenIdle();
  clocked = true;
  const draw = () => { for (const run of frames.splice(0)) run(); };
  const advance = (time: number) => {
    now = time;
    for (const [token, timer] of [...pending]) if (timer.at <= now && pending.delete(token)) timer.run();
  };
  return { view, advance, draw, pending };
}

test('one retention timer removes idle jobs from the open list and daemon feed', async t => {
  const { view, advance, pending } = await clockedEdwin();
  const frame = view.makeFrame(null, { backend: { tty: true, size: () => ({ cols: 100, rows: 20 }), draw() {} } });
  t.after(() => frame.destroy());

  await view.jobs.start({ name: 'old result' }, () => 'old output').promise;
  advance(2000);
  await view.jobs.start({ name: 'new result' }, () => 'new output').promise;
  const subscribe = await jobFeed(t, view.jobs);
  const messages = subscribe();
  view.feedKey('<cmd:list-jobs>');
  await view.whenIdle();
  const list = view.E.current;
  assert.equal(list.name, '*Jobs*');
  assert.match(list.text, /old result/);
  assert.match(list.text, /new result/);
  assert.equal(messages[0].rows.length, 2);
  assert.deepEqual(Array.from(pending.values(), timer => timer.at), [61_000]);

  advance(61_000);
  await until(() => !list.text.includes('old result'));
  assert.doesNotMatch(list.text, /old result/);
  assert.match(list.text, /new result/);
  assert.deepEqual(Array.from(pending.values(), timer => timer.at), [62_000]);
  await until(() => messages.length === 2);
  assert.deepEqual(Array.from(messages[1].rows, row => row.name), ['new result']);

  advance(62_000);
  await until(() => !list.text.includes('new result'));
  assert.doesNotMatch(list.text, /new result/);
  assert.equal(pending.size, 0, 'no retention timer remains with empty history');
  await until(() => messages.length === 3);
  assert.equal(messages[2].rows.length, 0);
});

test('shutdown closes admission, awaits cleanup and bounds uncooperative work', { timeout: 5000 }, async () => {
  const { view: cooperative, pending: cooperativeTimers } = await clockedEdwin();
  const done = Promise.withResolvers<void>(), cleaned = Promise.withResolvers<void>();
  const short = cooperative.jobs.start({ name: 'Cooperative cleanup' }, (ctx: Edwin) => {
    ctx.onCancel(() => { done.resolve(); return cleaned.promise; });
    return done.promise;
  });
  await Promise.resolve();
  let finished = false;
  const stopping = cooperative.jobs.shutdown(50).then(() => { finished = true; });
  await assert.rejects(short.promise, cancelled);
  await short.workFinished;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(finished, false, 'shutdown does not ignore unfinished cleanup');
  cleaned.resolve();
  await stopping;
  assert.ok(![...cooperativeTimers.values()].some(timer => timer.at === 1050), 'cooperative shutdown clears the grace timer');

  const { view, advance, pending } = await clockedEdwin();
  const j = view.jobs.start({ name: 'Uncooperative I/O' }, () => Promise.withResolvers<void>().promise);
  await Promise.resolve();
  let stopped = false;
  const shutdown = view.jobs.shutdown(50).then(() => { stopped = true; });
  await assert.rejects(j.promise, cancelled);
  await assert.rejects(view.jobs.start({ name: 'After exit' }, () => assert.fail('started after shutdown')).promise, cancelled);
  advance(1049);
  await Promise.resolve();
  assert.equal(stopped, false, 'uncooperative work still owns the grace period');
  assert.ok([...pending.values()].some(timer => timer.at === 1050), 'shutdown scheduled the requested deadline');
  advance(1050);
  await shutdown;
});
