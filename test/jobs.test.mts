import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { startEdwin } from './headless.mts';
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
  await sleep(0);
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

test('a Scheme worker doing 900 ms of CPU work keeps key-to-edit latency below 400 ms', { timeout: 6000 }, async () => {
  const b = Ed.getBufferCreate('job-stall.txt');
  Ed.setWindowBuffer(b);
  ed.eval('(fundamental-mode) (evil-emacs-state)');
  const job = ed.eval(`(start-job "CPU-bound job" (lambda ()
    (thread-report #(1 2 "Computing"))
    (display "worker output")
    (let ((until (+ 900 (thread-elapsed))))
      (let loop ((n 0))
        (if (< (thread-elapsed) until) (loop (+ n 1)) (in-thread?))))) #f)`);
  await until(() => job.progress?.message === 'Computing');
  const start = performance.now();
  await ed.type('responsive');
  const delay = performance.now() - start;
  assert.equal(b.text, 'responsive');
  assert.equal(job.state, 'running', 'the edit finished before the CPU work');
  assert.ok(delay < 400, `editor stalled for ${delay.toFixed(1)} ms`);
  assert.equal(await job.promise, true, 'the work ran in an isolate');
  assert.equal(job.output, 'worker output');
  assert.equal(L.call('job-result', [job]), true);
});

test('idle and sub-300 ms jobs do not animate or redraw the model frame', { timeout: 4000 }, async t => {
  let draws = 0, text = '';
  const b = Ed.getBufferCreate('activity-proof.txt');
  const frame = Ed.makeFrame(null, { buffer: b, backend: { tty: true,
    size: () => ({ cols: 100, rows: 20 }), draw(model: Edwin) {
      draws++;
      text = model.lines.map((row: Edwin) => row.map((span: Edwin) => span.text).join('')).join('\n');
    },
  } });
  t.after(() => frame.destroy());
  await sleep(30);
  const idleDraws = draws;
  assert.equal(Ed.jobActivity.timerPending, false);
  await jobs.start({ name: 'quick', owner: b }, () => 1).promise;
  await sleep(325);
  assert.equal(draws, idleDraws, 'quick jobs did not cause any redraws');
  assert.equal(Ed.jobActivity.timerPending, false);

  const gate = Promise.withResolvers<void>();
  const job = jobs.start({ name: 'visible', owner: b }, () => gate.promise);
  t.after(() => { job.cancel(); gate.resolve(); });
  await until(() => text.includes('Jobs '));
  const first = draws;
  await until(() => draws > first);
  gate.resolve();
  await job.promise;
  await until(() => !text.includes('Jobs '));
  const last = draws;
  assert.equal(Ed.jobActivity.timerPending, false);
  await sleep(325);
  assert.equal(draws, last, 'no model frames are drawn after activity goes idle');
});

test('shutdown closes admission, awaits cooperative cancellation and is bounded for uncooperative work', async () => {
  let cleaned = false;
  const j = jobs.start({ name: 'Uncooperative I/O' }, (ctx: Edwin) => {
    ctx.onCancel(async () => { await sleep(10); cleaned = true; });
    return Promise.withResolvers<void>().promise;
  });
  await Promise.resolve();
  const start = performance.now();
  await jobs.shutdown(50);
  assert.ok(performance.now() - start < 500, 'shutdown waited past its bound');
  assert.ok(cleaned);
  await assert.rejects(j.promise, cancelled);
  await assert.rejects(jobs.start({ name: 'After exit' }, () => assert.fail('started after shutdown')).promise, cancelled);
});
