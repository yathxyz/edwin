import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { freshFrame } from './frame-runtime.mts';
import { fakeProc, type ProcHandler } from './fake-proc.mts';
import type { Edwin } from './headless.mts';

for (const mode of ['direct', 'gen'] as const) test(`native compilation view (${mode})`, async t => {
  const { Ed, EdHost: host, L } = freshFrame(mode), proc = host.proc = fakeProc();
  Ed.boot({ host }); await Ed.whenIdle();
  const owner = Ed.E.current, open = (...args: unknown[]) => L.call('view-stream-open', [owner, [L.intern('compile'), ...args]]);
  const next = (s: Edwin, n = 64) => Ed.callWithEditorIO(L.intern('view-stream-next'), [s, n, 4]);
  const close = (s: Edwin) => L.call('view-stream-close!', [s]);
  const state = () => [owner.text, owner.ver, Ed.E.current, Ed.E.sel, L.get('compile-command'), L.get('next-error--errors'), Ed.getBuffer('*compilation*')];
  const before = state();
  t.after(() => { for (const id of proc.running()) proc.kill(id, 'KILL'); });

  await t.test('bad specs, non-local routes and replay cannot acquire work; failed spawn changes no editor state', async () => {
    for (const args of [[], [''], ['echo x', '/tmp'], ['\0'], ['x'.repeat(65_537)]]) assert.throws(() => open(...args));
    owner.directory = { dir: '/project', served: true };
    try { assert.throws(() => open('echo served'), /local route/); } finally { delete owner.directory; }
    host.kind = 'browser'; try { assert.throws(() => open('echo web')); } finally { host.kind = 'node'; }
    Ed.proc.replay(() => assert.throws(() => open('echo replay')));
    await delay(1);
    assert.equal(proc.calls.length, 0);
    const spawn = proc.spawn;
    proc.spawn = () => { throw new Error('test spawn refused'); };
    try { const s = open('echo build'); await assert.rejects(next(s), /test spawn refused/); }
    finally { proc.spawn = spawn; }
    assert.deepEqual(state(), before);
  });

  await t.test('pages contain ordered line fragments and the actual exit status', async () => {
    const s = open("printf 'one\\ntwo\\ntail'; exit 3"), rows: Edwin[] = [];
    try {
      let more;
      do { const page = await next(s, 1); assert.ok(page[0].length <= 1); rows.push(...page[0]); more = page[1]; } while (more);
      assert.deepEqual(rows.map(r => [r[2][0], r[2][1], r[2][2]]), [
        ['output', 'one', true], ['output', 'two', true], ['output', 'tail', false], ['exit', 3, false],
      ]);
      assert.equal(new Set(rows.map(r => r[0])).size, rows.length);
    } finally { close(s); }
    assert.deepEqual(state(), before);
  });

  await t.test('wide log lines split into reversible, valid UTF-16 fragments', async () => {
    const text = 'x'.repeat(2047) + '𝄞'.repeat(2800), s = open(`printf '%s\\n' '${text}'`);
    const parts: string[] = []; let ends = 0;
    try {
      let more;
      do {
        const page = await next(s);
        for (const [, , [tag, part, newline]] of page[0]) if (tag === 'output') {
          assert.ok(part.length <= 2048 && part.isWellFormed()); parts.push(part); if (newline) ends++;
        }
        more = page[1];
      } while (more);
      assert.equal(parts.join(''), text); assert.equal(ends, 1);
    } finally { close(s); }
  });

  await t.test('closing a build kills descendants holding its pipe, not an independent compilation', async () => {
    const options = { buffer: owner, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } };
    const peer = Ed.makeFrame(null, options), other = await Ed.compile.start('exec sleep 20');
    const ours = Ed.makeFrame(null, options); Ed.selectFrame(ours);
    const s = open('sleep 20 & echo ready; wait');
    try {
      let ready = false; while (!ready) ready = (await next(s))[0].some((r: Edwin) => r[2][1] === 'ready');
      Ed.selectFrame(peer); assert.throws(() => close(s));
      Ed.selectFrame(ours);
      const pending = assert.rejects(next(s)); close(s); await pending;
      const end = Date.now() + 2000;
      while (proc.running().length > 1 && Date.now() < end) await delay(5);
      assert.equal(proc.running().length, 1, 'grandchild no longer holds the stream pipe');
      assert.equal(Ed.compile.running(), true);
    } finally { close(s); other.kill('KILL'); await other.exit; ours.destroy(); peer.destroy(); }
  });

  await t.test('close during direnv kills only the owned lookup; late replies launch no shell', async () => {
    const spawn = proc.spawn, kill = proc.kill, kills: number[] = [], argvs: string[][] = [];
    const ready = Promise.withResolvers<void>(); let event!: ProcHandler;
    proc.spawn = (argv, _opts, on) => { argvs.push(Array.from(argv)); event = on; ready.resolve(); return 7901; };
    proc.kill = id => { kills.push(id); return true; };
    try {
      const s = open('echo LATE'), pending = assert.rejects(next(s)); await ready.promise;
      close(s); event('out', '{"FOO":"late"}'); event('exit', { code: 0, signal: null, truncated: false, timedOut: false });
      await pending; await delay(1);
      assert.deepEqual(argvs, [['direnv', 'export', 'json']]); assert.deepEqual(kills, [7901]);
    } finally { proc.spawn = spawn; proc.kill = kill; }
  });
});
