// Processes through the hub (spec §4.8: R4.43, R4.44, R4.45; R9.22; R14.12; R15.10) against a real edwind and
// a test hub (fake-hub.mts). The argv integration case runs the real pipe adapter in that hub;
// every process requested by edwind is a pty.open on the socket, never a daemon child.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { adapterCommand as command, installRealAdapters, killAdapters } from './process-hub.mts';
import { makeDir, startEdwind, stopEdwind, EditClient } from './edit-client.mts';
import type { TestDir, EdwindChild, ClientOptions, Msg } from './edit-client.mts';
import { FakeHub } from './fake-hub.mts';
import type { PtySession } from './fake-hub.mts';
import { Hub, inputFrames, PTY_INPUT_FRAME } from '../server/hub.mts';
import { COLLECT_MAX_BYTES, newSid } from '../server/process.mts';
import { writeNewFile } from '../server/files.mts';
import { HubPipe, PIPE_CHUNK, PIPE_LIMIT } from '../server/hub-pipe.mts';
import { stripAnsi, exitEvent } from '../src/process-registry.mts';

let dir: TestDir, child: EdwindChild, hub: FakeHub, hubPath: string;
before(async () => {
  dir = makeDir();
  hubPath = path.join(dir.dirs.sock, 'hub.sock');
  fs.writeFileSync(dir.file, JSON.stringify({ ...dir.cfg, hubSocket: hubPath }));
  hub = await new FakeHub(hubPath).start();
  child = await startEdwind(dir);
});
after(async () => { await stopEdwind(child); await hub.stop(); fs.rmSync(dir.root, { recursive: true, force: true }); });
const client = async (opts?: ClientOptions) => { const c = new EditClient(dir.cfg.socket, opts); await c.connect(); const w = await c.hello(); assert.equal(w.t, 'welcome'); return c; };
const resultValue = (r: Msg) => { assert.equal(r.error, undefined, JSON.stringify(r.error)); return r.value; };
const value = (c: EditClient, form: string) => c.form(form).then(resultValue);
const until = async (fn: () => unknown, what: string, ms = 10000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timeout waiting for ' + what); await new Promise(r => setTimeout(r, 25)); } };
const hubUp = (c: EditClient) => until(async () => (await value(c, '(hub-status)')) === 'up', 'the hub to be up');

test('unit: sids, input frames, ANSI stripping and sentinel events', () => {
  for (let i = 0; i < 20; i++) assert.match(newSid(), /^ed-[a-z2-7]{16}$/, 'ed- and 16 base32 characters (R4.43)');
  assert.notEqual(newSid(), newSid());
  const big = 'x'.repeat((1 << 20) + 5) + '\u{1F600}'.repeat(300000);
  const frames = inputFrames(big);
  assert.ok(frames.length >= 3);
  assert.equal(frames.join(''), big);
  for (const f of frames) { assert.ok(Buffer.byteLength(f) <= PTY_INPUT_FRAME, 'each frame fits PTY_INPUT_FRAME'); assert.ok(!/[\ud800-\udbff]$/.test(f), 'no frame ends in a lone high surrogate'); }
  assert.equal(stripAnsi('a\x1b[31mred\x1b[0m\r\nb\x1b]0;title\x07c\x1b(Bd\x07\r'), 'ared\nbcd');
  assert.equal(exitEvent(0, null, 'exited'), 'finished\n');
  assert.equal(exitEvent(3, null, 'exited'), 'exited abnormally with code 3\n');
  assert.equal(exitEvent(null, 9, 'killed'), 'killed\n');
  assert.equal(exitEvent(null, null, 'spawn_failed'), 'failed\n');
});

test('hub pipe decoder separates split UTF-8 streams; fails closed on incomplete or excess output', async () => {
  const error = (_kind: string, message: string) => new Error(message);
  const received: string[] = [];
  const ok = new HubPipe(error, (s, text) => received.push(s + ':' + text));
  const owl = Buffer.from('🦉');
  for (const byte of `o${owl.subarray(0, 2).toString('base64')}\r\neYQ==\r\no${owl.subarray(2).toString('base64')}\r\nx-\r\n`) ok.feed(byte);
  ok.finish(true);
  assert.deepEqual(await ok.done.promise, [false, '🦉', 'a']);
  assert.deepEqual(received, ['stderr:a', 'stdout:🦉']);
  const incomplete = new HubPipe(error);
  incomplete.feed('oY'); incomplete.finish(true);
  await assert.rejects(incomplete.done.promise, /without a complete result/);
  const excess = new HubPipe(error);
  const frame = `e${Buffer.alloc(PIPE_CHUNK).toString('base64')}\n`;
  for (let i = 0; i <= PIPE_LIMIT; i += PIPE_CHUNK) excess.feed(frame);
  await assert.rejects(excess.done.promise, /capture limit/);
});

test('process-report is a daemon call for the list-processes inventory without buffer effects', async t => {
  const c = new EditClient(dir.cfg.socket);
  await c.connect();
  t.after(() => c.close());
  const denied = await c.call('process-report');
  assert.equal(denied.t, 'error');
  assert.equal(denied.code, 'bad_request');
  assert.equal(denied.msg, 'hello comes first');
  assert.equal((await c.hello()).t, 'welcome');
  await hubUp(c);

  const earlierSid = 'ed-earlier-process-report';
  const earlier = hub.addPty(earlierSid, { argv: ['/bin/bash', '-c', 'earlier command'] });
  const id = 'name:*Process List*';
  try {
    const sid = JSON.parse(await value(c, '(process-sid (make-process :name "lister" :command "cat"))'));
    const before = resultValue(await c.call('buffer-list'));
    const report = await c.call('process-report');
    assert.equal(report.t, 'result');
    assert.equal(await value(c, '(get-buffer "*Process List*")'), '#f');
    assert.deepEqual(resultValue(await c.call('buffer-list')), before);

    assert.equal(resultValue(await c.call('list-processes')), JSON.stringify(id));
    const o = await c.open(id);
    assert.equal(o.error, null);
    assert.deepEqual(report, { t: 'result', rid: report.rid, value: { text: o.text } });
    assert.match(o.text!, /^Process +PID +Status +Buffer +Shell +Session +Command\n/);
    assert.match(o.text!, new RegExp(`^lister +\\d+ +run +\\(none\\) +bash +${sid} +cat$`, 'm'));
    assert.match(o.text!, new RegExp(`^\\(earlier run\\) +\\d+ +run +\\(none\\) +bash +${earlierSid} +-c earlier command$`, 'm'));
    assert.equal(o.meta?.readOnly, 'server special buffer');

    const observer = await client({ kind: 'frame' });
    t.after(() => observer.close());
    const shared = resultValue(await c.call('buffer-list'));
    assert.deepEqual(resultValue(await observer.call('process-report')), { text: o.text });
    assert.deepEqual(resultValue(await c.call('buffer-list')), shared, 'no change to the shared buffer or its subscribers');
  } finally {
    hub.sessions.delete(earlierSid);
    hub.gone(earlierSid, earlier.summary.createdAt);
    await value(c, '(let ((p (get-process "lister"))) (when p (delete-process p)))');
    await c.call('kill-buffer', [id]);
  }
});

test('R4.43 make-process spawns through the hub: bash -c, the ed- sid, 120x40, output in the buffer, the sentinel', async () => {
  const c = await client(); await hubUp(c);
  assert.equal(await value(c, "(define events '()) (define p (make-process :name \"hello\" :command \"echo hi\" :buffer \"*hello*\" :sentinel (lambda (p ev) (set! events (cons ev events))))) (process-name p)"), '"hello"');
  const sid = JSON.parse(await value(c, '(process-sid p)'));
  assert.match(sid, /^ed-[a-z2-7]{16}$/);
  const [open] = await hub.waitFor(r => r.t === 'pty.open' && r.sid === sid);
  assert.deepEqual(open.spawn, { argv: ['bash', '-c', 'echo hi'], shell: 'bash' }, 'bash is the default when the hub offers it; no cwd or env unless given');
  assert.equal(open.cols, 120); assert.equal(open.rows, 40);
  assert.equal(await value(c, '(process-wait p 5)'), '0');
  assert.equal(await value(c, '(list (process-status p) (process-exit-status p) (process-live-p p))'), '(exit 0 #f)');
  assert.equal(await value(c, 'events'), '("finished\\n")');
  assert.equal(await value(c, '(with-current-buffer "*hello*" (buffer-string))'), '"hi\r\\n"', 'raw output at the process mark (the writer prints CR raw); with a sentinel, no exit note is inserted');
  assert.equal(await value(c, '(define pn (make-process :name "noted" :command "echo bye" :buffer "*noted*")) (process-wait pn 5) (accept-process-output pn 1) (with-current-buffer "*noted*" (buffer-string))'), '"bye\r\\n\\nProcess noted finished\\n"', 'without a sentinel the exit note goes to the buffer');
  assert.ok(!child.logs.includes('echo hi'), 'R15.10: the command is not logged');
  c.close();
});

test('literal argv future over the hub: live stdout/stderr, touch, completion, cancellation and deadline', {
  skip: process.platform === 'win32' && 'The Workbench process hub runs POSIX PTYs',
}, async () => {
  const c = await client({ kind: 'frame' }); await hubUp(c);
  // Attached M-: sends a live evaluation. A plain frame call suspends in the debugger on an unhandled condition.
  const evaluate = (form: string) => c.request({ t: 'call', form, evaluation: {} });
  const evalValue = (form: string) => evaluate(form).then(resultValue);
  const live = installRealAdapters(hub);
  const gate = path.join(dir.root, 'release-argv-process');
  const literal = "x '\"; $(touch unexpected) `id`\n$HOME";
  const code = `const fs=require('node:fs'); process.stdout.write(process.argv[2]);
    process.stderr.write('first🦉'); const timer=setInterval(()=>{if(fs.existsSync(process.argv[1])) {
      clearInterval(timer); process.stderr.write('last'); process.exitCode=7; }},10);`;
  const form = (args: string[]) => `(list ${args.map(s => JSON.stringify(s)).join(' ')})`;
  try {
    assert.equal(await evalValue(`(define pipe-out "") (define pipe-err "") (define pipe-then #f)
      (define pipe-origin (get-buffer-create "*pipe-origin*"))
      (define pipe-task (with-current-buffer pipe-origin
        (process-run-async ${form([process.execPath, '-e', code, gate, literal])}
          :on-output (lambda (stream text)
            (if (eq? stream 'stdout) (set! pipe-out (string-append pipe-out text))
              (set! pipe-err (string-append pipe-err text)))))))
      (future-then pipe-task (lambda (r) (set! pipe-then r))) (future? pipe-task)`), '#t');
    await until(async () => await evalValue(`(and (equal? pipe-out ${JSON.stringify(literal)})
      (equal? pipe-err "first🦉") (future-running? pipe-task))`) === '#t', 'both output channels before exit');
    assert.equal((await evaluate('(touch pipe-task 0.01)')).error.condition, 'timeout');
    assert.equal(await evalValue('(kill-buffer pipe-origin)'), '#t');
    fs.writeFileSync(gate, '');
    assert.equal(await evalValue(`(let ((r (touch pipe-task 5)))
      (and (equal? r pipe-then) (equal? r (vector 7 ${JSON.stringify(literal)} "first🦉last"))))`), '#t');
    assert.equal(await evalValue('pipe-err'), '"first🦉last"', 'on-output keeps delivering after the launch buffer is killed');
    const running = form(['sleep', '30']);
    assert.equal(await evalValue(`(define pipe-cancel (process-run-async ${running})) (future? pipe-cancel)`), '#t');
    const requests = await hub.waitFor(r => r.t === 'pty.open' && r.spawn?.argv[2] === command, 2);
    await until(() => live.size, 'adapter start');
    assert.equal(await evalValue('(and (future-cancel pipe-cancel) (future-cancelled? pipe-cancel))'), '#t');
    assert.equal((await evaluate('(touch pipe-cancel)')).error.condition, 'thread-cancelled');
    await hub.waitFor(r => r.t === 'pty.kill' && r.sid === requests[1].sid && r.forget);
    await until(() => live.size === 0, 'cancelled adapter to exit');
    assert.equal((await evaluate(`(touch (process-run-async ${running} :timeout 0.2) 5)`)).error.condition, 'timeout');
    await until(() => live.size === 0, 'timed-out adapter to exit');
    // A disconnected hub can't receive edwind's kill. The adapter has the same deadline on
    // its side: even a target ignoring HUP/TERM must not be left listening after the deadline.
    const listener = `const s=require('node:net').createServer(c=>c.end());
      process.on('SIGHUP',()=>{});process.on('SIGTERM',()=>{});
      s.listen(0,'127.0.0.1',()=>process.stdout.write(String(s.address().port)))`;
    assert.equal(await evalValue(`(define pipe-port "")
      (define lost-pipe (process-run-async ${form([process.execPath, '-e', listener])}
        :timeout 2 :on-output (lambda (stream text) (set! pipe-port (string-append pipe-port text)))))
      (future? lost-pipe)`), '#t');
    let port = 0;
    await until(async () => port = Number(JSON.parse(await evalValue('pipe-port'))), 'listening target');
    await hub.stop();
    try {
      assert.equal((await evaluate('(touch lost-pipe)')).error.condition, 'hub-error');
      await until(() => live.size === 0, 'hub-side deadline without a connection');
      await assert.rejects(new Promise<void>((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1', () => { socket.destroy(); resolve(); });
        socket.on('error', reject);
      }), { code: 'ECONNREFUSED' });
    } finally { await hub.start(); await hubUp(c); }
    assert.ok(!child.logs.includes(literal));
  } finally {
    c.close(); hub.programs.delete(command);
    killAdapters(live);
  }
});

test('attachment staging rejects links in the authorised path and cleans up in the pinned directory', {
  skip: process.platform !== 'linux',
}, async () => {
  const root = fs.mkdtempSync(path.join(dir.dirs.notes, 'staging-'));
  const parent = path.join(root, 'parent'), moved = path.join(root, 'renamed');
  const alias = path.join(root, 'alias'), name = 'part.bin', chunks = [Buffer.from('fixture')];
  fs.mkdirSync(path.join(parent, 'parts'), { recursive: true });
  fs.symlinkSync(parent, alias);
  // The writer accepts only an already resolved path, even if a link points inside the writable root.
  await assert.rejects(writeNewFile(path.join(alias, 'parts', name), chunks, () => {}), { code: 'ENOTDIR' });
  await assert.rejects(writeNewFile(path.join(parent, 'parts', name), chunks, () => {
    fs.renameSync(parent, moved);
    fs.mkdirSync(path.join(parent, 'parts'), { recursive: true });
  }), /directory changed/);
  assert.deepEqual(fs.readdirSync(path.join(parent, 'parts')), []);
  assert.deepEqual(fs.readdirSync(path.join(moved, 'parts')), []);
});

test('hub process input is not spawn metadata; raw output is published exclusively by edwind', {
  skip: process.platform === 'win32' && 'The Workbench process hub runs POSIX PTYs',
}, async () => {
  const c = await client(); await hubUp(c);
  const live = installRealAdapters(hub), out = path.join(dir.dirs.notes, 'part.bin');
  const secret = 'fixture-body-🦉', input = `(string-append ${JSON.stringify(secret)} (make-string 70000 #\\a) (string (integer->char 3)) "\\n")`;
  const argv = (js: string) => `(list ${JSON.stringify(process.execPath)} "-e" ${JSON.stringify(js)})`;
  const copy = argv(`process.stderr.write('note'); process.stdout.write(Buffer.from([0xff,0])); process.stdin.pipe(process.stdout)`);
  const run = `(touch (process-run-async ${copy} :input ${input} :output-file "part.bin") 5)`;
  try {
    assert.equal(await value(c, run), '#(0 "" "note")');
    const bytes = Buffer.concat([Buffer.from([255, 0]), Buffer.from(secret + 'a'.repeat(70000) + '\x03\n')]);
    assert.deepEqual(fs.readFileSync(out), bytes);
    assert.ok(!hub.requests.some(r => r.t === 'pty.open' && JSON.stringify(r).includes(secret)));
    assert.ok(!child.logs.includes(secret));
    assert.equal((await c.form(run)).error.condition, 'process-error');
    assert.deepEqual(fs.readFileSync(out), bytes, 'existing file is unchanged');
    fs.unlinkSync(out);
    assert.equal(await value(c, `(touch (process-run-async ${argv(`process.stdout.write('partial'); process.exitCode=1`)} :output-file "part.bin"))`), '#(1 "" "")');
    assert.equal(fs.existsSync(out), false);
    const flood = argv(`process.stdout.write('partial'); process.stderr.write(Buffer.alloc(${PIPE_LIMIT + 1}))`);
    assert.equal((await c.form(`(touch (process-run-async ${flood} :output-file "part.bin"))`)).error.condition, 'process-error');
    assert.equal(fs.existsSync(out), false, 'overflow on either stream prevents publication');
    const forbidden = path.join(dir.dirs.state, 'part.bin');
    assert.equal((await c.form(`(touch (process-run-async ${copy} :output-file ${JSON.stringify(forbidden)}))`)).error.condition, 'process-error');
    assert.equal(fs.existsSync(forbidden), false);
  } finally { c.close(); hub.programs.delete(command); killAdapters(live); }
});

test('a hub pipe and its job are private to the calling future', {
  skip: process.platform === 'win32' && 'The Workbench process hub runs POSIX PTYs',
}, async () => {
  const owner = await client(), observer = await client(); await hubUp(owner);
  const live = installRealAdapters(hub), gate = path.join(dir.root, 'release-private-pipe');
  const input = 'private pipe fixture';
  const copy = `process.stdin.pipe(process.stdout);
    const timer=setInterval(()=>{if(require('node:fs').existsSync(process.argv[1])) clearInterval(timer)},10)`;
  try {
    const count = (await observer.call('status')).value.processes;
    await value(observer, '(define jobs-before-pipe (background-jobs))');
    const argv = [process.execPath, '-e', copy, gate].map(s => JSON.stringify(s)).join(' ');
    const result = owner.form(`(touch (process-run-async (list ${argv}) :input ${JSON.stringify(input)}))`);
    void result.catch(() => {});
    const [{ sid }] = await hub.waitFor(r => r.t === 'pty.input' && r.d === input);
    assert.equal((await observer.call('status')).value.processes, count + 1, 'the hub still tracks the run');
    assert.equal(await value(observer, `(list (get-process "process-run-async")
      (member ${JSON.stringify(sid)} (map process-sid (process-list)))
      (null? (filter (lambda (j) (not (memq j jobs-before-pipe))) (background-jobs))))`), '(#f #f #t)');
    await value(observer, '(%process-list-refresh)');
    const list = await observer.open('name:*Process List*');
    assert.equal(list.error, null);
    const rows = list.text!;
    assert.ok(!rows.includes(sid), 'not even an earlier-run row exposes the private session');
    assert.deepEqual(resultValue(await observer.call('process-report')), { text: rows });
    assert.equal(await value(observer, `(let ((p (make-process :name "process-run-async" :command "true")))
      (let ((public (eq? p (get-process "process-run-async")))) (delete-process p) public))`), '#t');
    fs.writeFileSync(gate, '');
    assert.equal(resultValue(await result), `#(0 ${JSON.stringify(input)} "")`);
    assert.ok(!hub.sessions.has(sid));
    assert.equal((await observer.call('status')).value.processes, count);
  } finally { owner.close(); observer.close(); hub.programs.delete(command); killAdapters(live); }
});

test('R4.43 filters run in order on background threads; accept-process-output; process-send-string and interrupt-process', async () => {
  const c = await client(); await hubUp(c);
  hub.programs.set('chunks', async io => { io.write('one '); await io.delay(10); io.write('two '); await io.delay(10); io.write('three'); return 0; });
  assert.equal(await value(c, "(define got \"\") (define pf (make-process :name \"f\" :command \"chunks\" :filter (lambda (p s) (thread-sleep! 0.02) (set! got (string-append got s))))) (process-wait pf 5)"), '0');
  assert.equal(await value(c, 'got'), '"one two three"', 'process-wait drains the filters in order');
  assert.equal(await value(c, '(process-status pf)'), 'exit');
  assert.equal(await value(c, '(define pc (make-process :name "cat" :command "cat" :buffer (get-buffer-create "*cat*"))) (process-send-string pc "abc\\n") (accept-process-output pc 5)'), '#t');
  const sid = JSON.parse(await value(c, '(process-sid pc)'));
  const inputs = await hub.waitFor(r => r.t === 'pty.input' && r.sid === sid);
  assert.equal(inputs[0].d, 'abc\n');
  assert.equal(await value(c, '(with-current-buffer "*cat*" (buffer-string))'), '"abc\r\\n"');
  assert.equal(await value(c, '(interrupt-process pc) (process-wait pc 5)'), '130');
  const ints = await hub.waitFor(r => r.t === 'pty.input' && r.sid === sid && r.d === '\x03');
  assert.equal(ints.length, 1, 'interrupt-process sends C-c');
  assert.equal(await value(c, '(accept-process-output pc 0.05)'), '#f', 'no output after the exit');
  c.close();
});

test('a sentinel can wait for its own PTY without waiting for itself', async () => {
  const c = await client(); await hubUp(c);
  try {
    assert.equal(await value(c, `(define sentinel-status #f)
      (define sentinel-process (make-process :command "exit 7"
        :sentinel (lambda (p event) (set! sentinel-status (process-wait p 2)))))
      (list (process-wait sentinel-process 5) sentinel-status)`), '(7 7)');
  } finally { c.close(); }
});

test('killing a process owner aborts a blocked filter and drops pending filters and the sentinel', async () => {
  const c = await client(); await hubUp(c);
  try {
    for (const exited of [false, true]) {
      const name = exited ? 'exited-owner' : 'live-owner';
      const sid = JSON.parse(await value(c, `(define owner (get-buffer-create "*${name}*"))
        (define entered-filter (make-mailbox))
        (define release-filter (make-mailbox))
        (define owned-filter #f)
        (define callbacks '())
        (define earlier-jobs (background-jobs))
        (define owned-process (make-process :name "${name}" :command "cat" :buffer owner
          :filter (lambda (p text)
            (set! callbacks (cons text callbacks))
            (when (equal? text "first")
              (set! owned-filter (current-thread))
              (mailbox-send! entered-filter #t)
              (mailbox-receive! release-filter)
              (set! callbacks (cons "resumed" callbacks))))
          :sentinel (lambda (p event) (set! callbacks (cons "sentinel" callbacks)))))
        (define owned-job (car (filter (lambda (j) (not (memq j earlier-jobs))) (background-jobs))))
        (process-sid owned-process)`));
      hub.emitOut(sid, 'first');
      assert.equal(await value(c, '(mailbox-receive! entered-filter 5)'), '#t');
      assert.equal(await value(c, '(thread-state owned-filter)'), 'blocked');
      hub.emitOut(sid, 'second');
      if (exited) {
        hub.exitSession(sid);
        await until(async () => (await value(c, '(job-status owned-job)')) === 'done', 'the job to finish independently of its blocked filter', 5000);
      }
      const waiting = c.form('(process-wait owned-process 5)');
      assert.equal(await value(c, '(kill-buffer owner)'), '#t');
      const result = await waiting;
      assert.equal(result.error, undefined, JSON.stringify(result.error));
      assert.equal(result.value, exited ? '0' : '1');
      assert.equal((await c.form('(thread-join owned-filter 5)')).error?.condition, 'thread-cancelled');
      await value(c, '(mailbox-send! release-filter #t)');
      assert.equal(await value(c, 'callbacks'), '("first")');
      if (!exited) {
        await hub.waitFor(r => r.t === 'pty.kill' && r.sid === sid && r.forget);
        assert.equal(await value(c, '(job-status owned-job)'), 'cancelled');
      } else await value(c, '(kill-process owned-process)');
    }
  } finally { c.close(); }
});

test('R4.43 kill-process and delete-process send pty.kill with forget; the process leaves the list', async () => {
  const c = await client(); await hubUp(c);
  assert.equal(await value(c, `(define killed-event #f)
    (define pk (make-process :name "k" :command "sleep 30" :buffer "*explicit-kill*"
      :sentinel (lambda (p event) (set! killed-event event))))
    (define pd (make-process :name "d" :command "sleep 30"))
    (list (process-live-p pk) (process-live-p pd))`), '(#t #t)');
  const sidK = JSON.parse(await value(c, '(process-sid pk)')), sidD = JSON.parse(await value(c, '(process-sid pd)'));
  await hub.waitFor(r => r.t === 'pty.open' && r.sid === sidD);
  assert.equal(await value(c, '(kill-process pk) (process-status pk)'), 'deleted');
  assert.equal(await value(c, '(process-wait pk 5) killed-event'), '"hangup\\n"', 'an explicit kill still runs the sentinel when its owner is alive');
  const [k1] = await hub.waitFor(r => r.t === 'pty.kill' && r.sid === sidK);
  assert.equal(k1.forget, true);
  assert.ok(!hub.sessions.has(sidK), 'the hub forgot it');
  assert.equal(await value(c, '(delete-process pd) (memq pd (process-list))'), '#f');
  const [k2] = await hub.waitFor(r => r.t === 'pty.kill' && r.sid === sidD);
  assert.equal(k2.forget, true);
  assert.equal(await value(c, '(memq pk (process-list))'), '#f');
  c.close();
});

test('R4.44 call-process: the TERM prefix for POSIX shells, ANSI stripped, exit status, the corpse forgotten', async () => {
  const c = await client(); await hubUp(c);
  hub.programs.set('colors', async io => { io.write('a\x1b[31mred\x1b[0m\r\nb\r\n'); return 3; });
  assert.equal(await value(c, '(with-current-buffer (get-buffer-create "*cp*") (list (call-process "colors" :buffer #t) (buffer-string)))'), '(3 "ared\\nb\\n")');
  const opens = await hub.waitFor(r => r.t === 'pty.open' && r.spawn && r.spawn.argv[2] && r.spawn.argv[2].endsWith('colors'));
  assert.equal(opens[0].spawn.argv[2], 'export TERM=dumb NO_COLOR=1; colors', 'bash is POSIX: the prefix (R4.44)');
  assert.equal(opens[0].spawn.argv[0], 'bash');
  await hub.waitFor(r => r.t === 'pty.kill' && r.sid === opens[0].sid && r.forget === true);
  assert.ok(!hub.sessions.has(opens[0].sid), 'call-process leaves no session behind');
  assert.equal(await value(c, '(shell-command-to-string "echo plain" :shell "nu")'), '"plain\\n"');
  const nu = await hub.waitFor(r => r.t === 'pty.open' && r.spawn && r.spawn.shell === 'nu');
  assert.equal(nu[0].spawn.argv[2], 'echo plain', 'a non-POSIX shell gets no prefix');
  assert.equal(await value(c, `(define earlier-jobs (background-jobs))
    (define command-status (call-process "exit 7"))
    (define failed-command-job (car (filter (lambda (j) (not (memq j earlier-jobs))) (background-jobs))))
    (list command-status (job-status failed-command-job) (job-error failed-command-job))`),
    '(7 failed "exited abnormally with code 7")');
  assert.equal(await value(c, '(call-process "echo cwd" :cwd "/tmp" :env (quote (("FOO" . "bar"))))'), '0');
  const [withEnv] = await hub.waitFor(r => r.t === 'pty.open' && r.spawn && r.spawn.argv[2] && r.spawn.argv[2].endsWith('echo cwd'));
  assert.equal(withEnv.spawn.cwd, '/tmp'); assert.deepEqual(withEnv.spawn.env, { FOO: 'bar' });
  assert.equal((await c.form('(call-process "sleep 30" :timeout 0.2)')).error.condition, 'timeout');
  assert.equal((await c.form('(call-process "x" :cwd "relative")')).error.condition, 'error', 'cwd must be absolute');
  c.close();
});

test('call-process bounds raw UTF-8 output, fails the waiter and job, and cancels the PTY', async () => {
  const c = await client(); await hubUp(c);
  const gate = Promise.withResolvers<void>();
  hub.programs.set('collect-overflow', async () => { await gate.promise; return 0; });
  try {
    await value(c, '(define earlier-jobs (background-jobs))');
    const pending = c.form('(call-process "collect-overflow" :buffer "*overflow-destination*")');
    void pending.catch(() => {});
    const [open] = await hub.waitFor(r => r.t === 'pty.open' && r.spawn?.argv[2]?.endsWith('collect-overflow'));
    assert.equal(await value(c, `(define overflow-job (car (filter (lambda (j) (not (memq j earlier-jobs))) (background-jobs))))
      (job-status overflow-job)`), 'running');
    const chunk = 'λ'.repeat(1 << 18);
    const frames = COLLECT_MAX_BYTES / Buffer.byteLength(chunk);
    for (let i = 1; i < frames; i++) hub.emitOut(open.sid, chunk);
    hub.emitOut(open.sid, chunk.slice(1) + '!!'); // two ASCII bytes, replacing one two-byte code point
    await until(async () => (await value(c, `(let ((text (job-output overflow-job)))
      (and (> (string-length text) 0) (char=? (string-ref text (- (string-length text) 1)) #\\!)))`)) === '#t', 'the exact limit to be accepted');
    assert.equal(hub.sessions.get(open.sid)?.summary.alive, true);

    hub.emitOut(open.sid, 'x');
    const r = await pending;
    assert.equal(r.error?.condition, 'process-error');
    assert.match(r.error.report, new RegExp(`output exceeds ${COLLECT_MAX_BYTES} bytes`));
    assert.equal(await value(c, '(job-status overflow-job)'), 'failed');
    assert.match(await value(c, '(job-error overflow-job)'), /output exceeds/);
    await hub.waitFor(req => req.t === 'pty.kill' && req.sid === open.sid && req.forget);
    assert.equal(hub.sessions.has(open.sid), false);
    assert.equal(await value(c, '(get-buffer "*overflow-destination*")'), '#f', 'no partial Scheme output is published');
  } finally {
    gate.resolve();
    c.close();
  }
});

test('interrupting a call-process wait leaves the hub PTY alive until the job is explicitly cancelled', async () => {
  const f = await client({ kind: 'frame' });
  await hubUp(f);
  const rid = f.newRid();
  const gate = Promise.withResolvers<void>();
  hub.programs.set('held-for-job-test', async () => { await gate.promise; return 0; });
  f.send({ t: 'call', rid, form: '(call-process "held-for-job-test")', ctx: {} });
  const [spawn] = await hub.waitFor(r => r.t === 'pty.open' && r.spawn?.argv[2]?.endsWith('held-for-job-test'));
  f.send({ t: 'interrupt', rid });
  assert.equal((await f.next(m => m.rid === rid && m.t === 'result')).error.condition, 'quit');
  assert.equal(hub.sessions.get(spawn.sid)?.summary.alive, true);
  assert.equal(await value(f, "(define waited-process (car (filter (lambda (j) (eq? (job-status j) 'running)) (background-jobs)))) (job-status waited-process)"), 'running');
  assert.equal(await value(f, '(job-cancel! waited-process) (job-status waited-process)'), 'cancelled');
  await hub.waitFor(r => r.t === 'pty.kill' && r.sid === spawn.sid && r.forget);
  await until(() => !hub.sessions.has(spawn.sid), 'the cancelled run to be forgotten');
  gate.resolve();
  f.close();
});

test('R4.43 a refused spawn is process-error with the hub\'s message; make-process checks its arguments', async () => {
  const c = await client(); await hubUp(c);
  const r = await c.form('(make-process :name "x" :command "true" :shell "fish")');
  assert.equal(r.error.condition, 'process-error'); assert.match(r.error.report, /shell fish not available/);
  hub.programs.set('refuse:boom', { code: 'spawn_failed', message: 'spawn failed: exec' });
  const r2 = await c.form('(make-process :name "x" :command "boom")');
  assert.equal(r2.error.condition, 'process-error'); assert.match(r2.error.report, /spawn failed: exec/);
  assert.equal((await c.form('(make-process :name "x")')).error.condition, 'error');
  assert.equal((await c.form('(make-process :name "x" :command "true" :env (quote (("A" . "1") "junk")))')).error.condition, 'wrong-type-argument');
  assert.equal(await value(c, '(length (process-list))') > '0', true);
  c.close();
});

test('R4.45 edwind started nothing itself: every process was a pty.open on the hub socket', async () => {
  const c = await client();
  const made = Number(await value(c, '(length (process-list))'));
  const opens = hub.requests.filter(r => r.t === 'pty.open' && r.spawn);
  assert.ok(opens.length >= made, 'each process came through the hub');
  assert.ok(opens.every(r => r.spawn.argv[0] === r.spawn.shell && (r.spawn.argv.length === 1 || r.spawn.argv[1] === '-c')), 'the hub runs only its shells, every command through -c');
  assert.ok(!child.logs.includes('colors') && !child.logs.includes('chunks'), 'R15.10: no command in the log');
  const s = (await c.call('status')).value;
  assert.equal(s.hub, 'up'); assert.equal(typeof s.processes, 'number');
  c.close();
});

test('hub down: hub-error, then reconnect with backoff and re-attach to the live process with resume', async () => {
  const c = await client(); await hubUp(c);
  assert.equal(await value(c, '(define pr (make-process :name "resume" :command "cat" :buffer (get-buffer-create "*resume*"))) (process-send-string pr "before\\n") (accept-process-output pr 5)'), '#t');
  const sid = JSON.parse(await value(c, '(process-sid pr)'));
  const sessions = hub.sessions;
  await hub.stop();
  await until(async () => (await value(c, '(hub-status)')) === 'down', 'edwind to notice the hub is gone');
  const r = await c.form('(make-process :name "nohub" :command "true")');
  assert.equal(r.error.condition, 'hub-error');
  assert.equal((await c.form('(process-send-string pr "x")')).error.condition, 'hub-error');
  assert.equal(await value(c, '(process-status pr)'), 'run', 'the last known state while the hub is down');
  /* The hub comes back with the same sessions (the real hub persists them); edwind re-attaches with resume. */
  hub = await new FakeHub(hubPath, { sessions }).start();
  (sessions.get(sid) as PtySession).inputFn = d => hub.emitOut(sid, d.replace(/\n/g, '\r\n'));   // the fake cat, on the new hub
  await until(async () => (await value(c, '(hub-status)')) === 'up', 'the reconnect', 15000);
  const [re] = await hub.waitFor(r => r.t === 'pty.open' && r.sid === sid && !r.spawn);
  assert.deepEqual(Object.keys(re.resume).sort(), ['out', 'stream']);
  assert.equal(await value(c, '(process-send-string pr "after\\n") (accept-process-output pr 5)'), '#t');
  assert.equal(await value(c, '(with-current-buffer "*resume*" (buffer-string))'), '"before\r\\nafter\r\\n"');
  assert.equal(await value(c, '(process-live-p pr)'), '#t');
  c.close();
});

test('no hubSocket: reject before allocating a pending reply or attempting a connection', async t => {
  const hub = new Hub({ log: { info() {} } } as unknown as ConstructorParameters<typeof Hub>[0], null);
  const wait = t.mock.method(hub, 'expect');
  await assert.rejects(hub.request({ t: 'pty.open' }), /no hub configured/);
  assert.equal(wait.mock.callCount(), 0, 'no reply timeout was scheduled');
  const d = makeDir({ logLevel: 'debug' });
  const e = await startEdwind(d);
  try {
    const c = new EditClient(d.cfg.socket); await c.connect(); assert.equal((await c.hello()).t, 'welcome');
    assert.equal(await value(c, '(hub-status)'), 'down');
    const r = await c.form('(make-process :name "nohub" :command "true")');
    assert.equal(r.error.condition, 'hub-error');
    assert.match(r.error.report, /no hub configured/);
    assert.equal((await c.form(`(process-run-async '("true"))`)).error.condition, 'hub-error');
    assert.match(e.logs, /none configured/);
    assert.doesNotMatch(e.logs, /not reachable|connect timeout/, 'no connection was attempted');
    c.close();
  } finally { await stopEdwind(e); fs.rmSync(d.root, { recursive: true, force: true }); }
});
