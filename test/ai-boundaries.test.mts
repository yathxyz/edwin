import { after, before, test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AcpPeer } from '../server/ai-acp-protocol.mts';
import { EDWIN, EditClient, makeDir, startEdwind, stopEdwind } from './edit-client.mts';
import type { EdwindChild, Msg, TestDir } from './edit-client.mts';

let dir: TestDir, child: EdwindChild, trace: string;
const q = JSON.stringify;
const typed = `(ai-message 'user "Typed question")`;
const snapshot = '(ai-region (current-buffer) (point-min) (point-max))';
const excerpt = (snap: string) => `(ai-message 'user (assq-ref ${snap} 'text) ${snap})`;
const value = (r: Msg) => { assert.equal(r.error, undefined, q(r.error)); return r.value; };
const form = (c: EditClient, code: string, buf?: string) => c.request({ t: 'call', form: code, buf, ctx: {} }).then(value);
const note = (file: string) => path.join(dir.dirs.notes, file);
const rules = (allow = '', deny = '') => `'(((project . ${q(dir.dirs.notes)}) (allow ${allow}) (deny ${deny})))`;
const backend = (route: string, fileRules = "'()", adapter = 'anthropic', local = adapter === 'llama-infill') =>
  `(ai-backend "Boundary fixture" '${adapter} "${local ? 'http://127.0.0.1' : 'https://model.invalid'}/${route}" "fixture" #f ${fileRules})`;
const options = () => `'((project . ${q(dir.dirs.notes)}))`;
const records = (route: string): Msg[] => fs.readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean)
  .map(s => JSON.parse(s)).filter(r => r.route === `/${route}`);
const request = (messages: string, b: string, opts = "'()") =>
  `(ai-collect (ai-request ${messages} '() ${b} ${opts} cancel) (ai-destination 'value #f))`;
const round = (body: string) => `(assq-ref (job-wait (ai-start "Boundary round" (lambda (cancel) ${body}))) 'reason)`;

before(async () => {
  dir = makeDir();
  trace = path.join(dir.root, 'rounds.jsonl');
  fs.writeFileSync(trace, '');
  const fixture = pathToFileURL(path.join(dir.root, 'recorded-rounds.mjs'));
  fs.writeFileSync(fixture, `
    import fs from 'node:fs';
    import { Models, RoundDelta } from ${q(pathToFileURL(path.join(EDWIN, 'server/models.mts')).href)};
    import { Sequencer } from ${q(pathToFileURL(path.join(EDWIN, 'server/sequencer.mts')).href)};
    const commit = Sequencer.prototype.commit;
    Sequencer.prototype.commit = async function(sb, ...rest) {
      if (sb.id === 'rewrite-fence.txt') {
        const release = ${q(path.join(dir.root, 'release-rewrite'))};
        await new Promise(resolve => {
          const checked = () => { if (fs.existsSync(release)) { watcher.close(); resolve(); } };
          const watcher = fs.watch(${q(dir.root)}, checked);
          fs.writeFileSync(${q(path.join(dir.root, 'entered-rewrite'))}, '');
          checked();
        });
      }
      return commit.call(this, sb, ...rest);
    };
    function* recorded(b, req, checkSend, beginReceive) {
      checkSend();
      const route = new URL(b.endpoint).pathname;
      fs.appendFileSync(${q(trace)}, JSON.stringify({ route, ...req }) + '\\n');
      yield* beginReceive();
      yield new RoundDelta('Recorded reply');
      if (route === '/broken') throw new Error('Recorded transport interruption');
      return { reason: 'done', calls: [], usage: null };
    }
    Models.prototype.singleRoundG = recorded;
    Models.prototype.infillG = recorded;
    Models.prototype.completeG = function* (b, req, hooks) {
      hooks.checkSend();
      if (b.endpoint.endsWith('/fails')) throw new Error('Recorded transport interruption');
      yield* hooks.onTextG('Recorded reply');
      return { text: 'Recorded reply', truncated: false, model: 'fixture', tier: 'default', usage: { input: 1, output: 1 }, rounds: 1 };
    };
  `);
  child = await startEdwind(dir, { env: { CREDENTIALS_DIRECTORY: undefined, NODE_OPTIONS: `--import=${fixture.href}` } });
});
after(async () => {
  if (child) await stopEdwind(child);
  if (dir) fs.rmSync(dir.root, { recursive: true, force: true });
});

async function connect(t: TestContext, kind = 'cli') {
  const c = new EditClient(dir.cfg.socket, { kind });
  t.after(() => c.close());
  await c.connect();
  assert.equal((await c.hello()).t, 'welcome');
  return c;
}

test('remote typed text needs no review; a hook-added excerpt needs a canonical allow and a live frame', async t => {
  const c = await connect(t);
  fs.writeFileSync(note('Original.txt'), 'Synthetic excerpt\n');
  assert.equal((await c.open('Original.txt')).error, null);
  const run = (route: string, fileRules?: string) =>
    form(c, round(request(`(list ${typed})`, backend(route, fileRules), options())), 'Original.txt');
  assert.equal(await run('typed'), 'done');
  assert.deepEqual(records('typed')[0].messages, [{ role: 'user', content: 'Typed question' }]);

  await form(c, `(begin
    (define boundary-snapshot ${snapshot})
    (define (boundary-add-excerpt messages scope) (cons ${excerpt('boundary-snapshot')} messages))
    (add-hook! 'ai-before-request-hook 'boundary-add-excerpt))`, 'Original.txt');
  try {
    for (const [route, fileRules] of [
      ['no-rule', rules()], ['wrong-case', rules('"original.txt"')],
      ['deny-wins', rules('"Original.txt"', '"Original.txt"')], ['no-frame', rules('"Original.txt"')],
    ]) {
      assert.equal(await run(route, fileRules), 'error');
      assert.deepEqual(records(route), []);
    }
  } finally { await form(c, `(remove-hook! 'ai-before-request-hook 'boundary-add-excerpt)`); }
});

test('remote disclosure shows the canonical source, honors a decline, and rechecks after rename', async t => {
  const frame = await connect(t, 'frame'), cli = await connect(t);
  fs.writeFileSync(note('actual.txt'), 'Reviewed excerpt\n');
  fs.mkdirSync(note('sub'));
  fs.symlinkSync('actual.txt', note('alias.txt'));
  assert.equal((await frame.open(`${note('sub')}/../alias.txt`)).error?.code, 'bad_id');
  const opened = await frame.open('alias.txt');
  assert.equal(opened.error, null);
  const id = opened.moved ?? 'actual.txt';
  const selected = await frame.open(id);
  assert.equal(selected.text, 'Reviewed excerpt\n');
  await form(frame, `(rename-buffer "Cosmetic label")`, id);
  for (const action of ['decline', 'approve', 'rename']) {
    await form(frame, `(define boundary-review-job (ai-start "Boundary disclosure" (lambda (cancel)
      (let ((s ${snapshot})) ${request(`(list ${typed} ${excerpt('s')})`, backend(action, rules('"actual.txt"')), options())}))))`, id);
    await frame.next(m => m.t === 'msg' && m.text.startsWith('AI disclosure ready:'));
    const rid = frame.newRid();
    frame.send({ t: 'call', cmd: 'ai-review-disclosure', rid, ctx: {} });
    const ask = await frame.next(m => m.t === 'ask' && m.rid === rid);
    assert.equal(ask.kind, 'ai-disclosure');
    assert.ok(ask.preview.includes(q(note('actual.txt'))));
    assert.doesNotMatch(ask.preview, /alias\.txt|Cosmetic label|Reviewed excerpt/);
    assert.deepEqual(records(action), []);
    if (action === 'rename') value(await cli.call('rename-file', [{ src: 'actual.txt', dst: 'renamed.txt' }]));
    frame.send({ t: 'answer', rid, value: { review: true, approved: action !== 'decline' } });
    assert.equal(await form(cli, `(assq-ref (job-wait boundary-review-job) 'reason)`), action === 'approve' ? 'done' : 'error');
    assert.deepEqual(records(action).map(r => r.messages), action === 'approve' ? [[
      { role: 'user', content: 'Typed question' }, { role: 'user', content: 'Reviewed excerpt\n' },
    ]] : []);
  }
});

test('disclosure is owned by the initiating logical frame, not by its connection', async t => {
  const c = await connect(t, 'frame'), cli = await connect(t);
  const file = 'frame-boundary.txt';
  fs.writeFileSync(note(file), 'Frame-owned source');
  assert.equal((await c.open(file)).text, 'Frame-owned source');
  await form(c, `(define frame-boundary-job (ai-start "Frame disclosure" (lambda (cancel)
    (let ((s ${snapshot})) ${request(`(list ${excerpt('s')})`, backend('frame-boundary', rules(q(file))), options())}))))`, file);
  const ready = await c.next(m => m.t === 'msg' && m.text.startsWith('AI disclosure ready:'));
  assert.equal(ready.frame, 1);
  const wrong = await c.request({ t: 'call', frame: 2, buf: file,
    form: `(guard (e (else (condition/report-string e))) (%ai-review-disclosure))` });
  assert.match(value(wrong), /No pending/);
  const rid = c.newRid();
  c.send({ t: 'call', cmd: 'ai-review-disclosure', rid, buf: file });
  assert.equal((await c.next(m => m.t === 'ask' && m.rid === rid)).kind, 'ai-disclosure');
  c.send({ t: 'answer', frame: 2, rid, value: { review: true, approved: true } });
  // Closing frame 1 must retire the pending approval without affecting frame 2.
  c.send({ t: 'editor-frame-close', frame: 1 });
  assert.equal(await form(cli, `(assq-ref (job-wait frame-boundary-job) 'reason)`), 'error');
  assert.deepEqual(records('frame-boundary'), []);
  assert.equal(value(await c.request({ t: 'call', frame: 2, form: '(+ 1 2)' })), '3');
});

test('rewrite refuses a retired owner before editing and resists cancellation during journal commit', { timeout: 15000 }, async t => {
  const c = await connect(t, 'frame'), cli = await connect(t);
  const begin = async (fixture: string, frame: number) => {
    fs.writeFileSync(note(fixture), 'Original');
    assert.equal((await c.open(fixture)).text, 'Original');
    const s = `(let ((s ${snapshot}))
      (ai-start "Boundary rewrite" (lambda (cancel)
        (ai-collect (ai-request (list ${typed}) '() ${backend('edit-proof', "'()", 'anthropic', true)} '() cancel)
          (ai-destination 'region s)))))`;
    value(await c.request({ t: 'call', frame, form: `(define boundary-rewrite ${s})`, buf: fixture }));
    await c.next(m => m.t === 'msg' && m.frame === frame && m.text.startsWith('AI rewrite ready:'));
    const rid = c.newRid();
    c.send({ t: 'call', frame, cmd: 'ai-review-rewrite', rid, buf: fixture });
    assert.equal((await c.next(m => m.t === 'ask' && m.rid === rid)).kind, 'ai-rewrite');
    return { t: 'answer', frame, rid, value: { review: true, approved: true } };
  };
  const first = await begin('rewrite-retired.txt', 1);
  c.sock.write([first, { t: 'editor-frame-close', frame: 1 }].map(message => q(message)).join('\n') + '\n');
  assert.equal(await form(cli, `(assq-ref (job-wait boundary-rewrite) 'applied)`), '#f');
  assert.equal((await cli.open('rewrite-retired.txt')).text, 'Original');

  const gate = path.join(dir.root, 'release-rewrite'), entered = path.join(dir.root, 'entered-rewrite');
  const second = await begin('rewrite-fence.txt', 2);
  try {
    const reported = new Promise<void>(resolve => {
      const check = () => { if (fs.existsSync(entered)) { watcher.close(); resolve(); } };
      const watcher = fs.watch(dir.root, check);
      t.after(() => watcher.close());
      check();
    });
    c.send(second);
    await reported;
    await form(cli, '(job-cancel! boundary-rewrite)');
    assert.equal(await form(cli, '(job-status boundary-rewrite)'), 'running');
  } finally { fs.writeFileSync(gate, ''); }
  assert.equal(await form(cli, `(assq-ref (job-wait boundary-rewrite) 'applied)`), '#t');
  assert.equal((await cli.open('rewrite-fence.txt')).text, 'Recorded reply');
});

test('request and transport hooks reject exceptions; only the transport hook accepts an arbitrary return', async t => {
  const c = await connect(t);
  for (const [hook, result, reason] of [
    ['ai-before-request-hook', '(error "fixture exception")', 'error'],
    ['ai-before-request-hook', '42', 'error'],
    ['ai-transport-before-hook', '(error "fixture exception")', 'error'],
    ['ai-transport-before-hook', "'(deny \"fixture veto\")", 'error'],
    ['ai-transport-before-hook', '42', 'done'],
  ]) {
    const route = `${hook}-${result === '42' ? 'number' : result.startsWith('(error') ? 'throw' : 'deny'}`;
    await form(c, `(begin (define (boundary-hook a b . rest) ${result}) (add-hook! '${hook} 'boundary-hook))`);
    try {
      assert.equal(await form(c, round(request(`(list ${typed})`, backend(route)))), reason);
      assert.deepEqual(records(route).map(r => r.messages), reason === 'done' ? [[{ role: 'user', content: 'Typed question' }]] : []);
    } finally { await form(c, `(remove-hook! '${hook} 'boundary-hook)`); }
  }
});

test('an activated write procedure still needs exact live approval for each run', async t => {
  const frame = await connect(t, 'frame'), cli = await connect(t);
  fs.writeFileSync(note('procedure.txt'), 'Original');
  assert.equal((await frame.open('procedure.txt')).text, 'Original');
  assert.equal((await cli.open('procedure.txt')).text, 'Original');
  await form(frame, `(begin
    (define boundary-proc-session (ai-session "Review procedure" #f #f))
    (define boundary-proc-target (current-buffer))
    (define boundary-proc-tool (ai-tool 'append-label "Append label to the test buffer"
      '((text . string)) 'write (lambda (args scope cancel)
        (with-current-buffer boundary-proc-target
          (goto-char (point-max)) (insert (assq-ref args 'text))) "Appended")))
    (define boundary-proc-tools (list boundary-proc-tool))
    (define boundary-proc-proposal (ai-procedure-propose! boundary-proc-session
      (list '(name . label) '(version . 1) (list 'steps
        (list '(tool . append-label) (cons 'version (ai-tool-version boundary-proc-tool))
          (list 'arguments '(text literal " label")))))))
    (define (boundary-rewrite-arg tool args scope) '((text . " reviewed")))
    (add-hook! 'ai-before-tool-hook 'boundary-rewrite-arg)
    (define boundary-proc-activation (ai-start "Activate fixture" (lambda (cancel)
      (ai-procedure-activate! boundary-proc-session boundary-proc-proposal boundary-proc-tools cancel)) boundary-proc-session)))`, 'procedure.txt');
  const review = async (approve: boolean, inspect: (preview: string) => Promise<void> | void) => {
    await frame.next(m => m.t === 'msg' && m.text.startsWith('AI tool ready:'));
    const rid = frame.newRid();
    frame.send({ t: 'call', cmd: 'ai-review-tool', rid, ctx: {} });
    const ask = await frame.next(m => m.t === 'ask' && m.rid === rid);
    await inspect(ask.preview);
    frame.send({ t: 'answer', rid, value: { review: true, approved: approve } });
  };
  const text = () => form(cli, '(buffer-string)', 'procedure.txt');
  try {
    await review(true, preview => assert.match(preview, /append-label.*write/));
    assert.match(await form(cli, '(job-wait boundary-proc-activation)'), /procedure-activation/);
    await form(frame, `(define (boundary-run-proc session)
      (ai-start "Run fixture" (lambda (cancel)
        (ai-procedure-run! session 'label boundary-proc-tools (lambda (tool args scope) '(allow)) cancel)) session))`);
    for (const [approve, before, after] of [
      [false, 'Original', 'Original'], [true, 'Original', 'Original reviewed'], [false, 'Original reviewed', 'Original reviewed'],
    ] as const) {
      await form(frame, `(define boundary-proc-run (boundary-run-proc boundary-proc-session))`);
      await review(approve, async preview => {
        assert.match(preview, /"text": " reviewed"/);
        assert.doesNotMatch(preview, /" label"/);
        assert.equal(await text(), q(before));
      });
      assert.equal(await form(cli, `(assq-ref (job-wait boundary-proc-run) 'outcome)`), approve ? 'ok' : 'denied');
      assert.equal(await text(), q(after));
    }
    assert.equal(await form(frame, `(let ((child (ai-fork! boundary-proc-session "Child")))
      (assq-ref (job-wait (boundary-run-proc child)) 'outcome))`), 'denied');
    assert.equal(await text(), '"Original reviewed"');
    assert.equal(fs.readFileSync(note('procedure.txt'), 'utf8'), 'Original');
  } finally { await form(frame, `(remove-hook! 'ai-before-tool-hook 'boundary-rewrite-arg)`); }
});

test('inline completion sends a bounded current-file window and only explicitly added context', async t => {
  const frame = await connect(t, 'frame');
  const before = 'excluded start' + 'p'.repeat(4096), after = 's'.repeat(1024) + 'excluded end';
  fs.writeFileSync(note('inline.txt'), before + after);
  fs.writeFileSync(note('extra.txt'), 'Explicit context');
  const opened = await frame.open('inline.txt');
  assert.equal(opened.text, before + after);
  assert.equal((await frame.open('extra.txt')).text, 'Explicit context');
  for (const include of [false, true]) {
    const route = include ? 'inline-with-extra' : 'inline-only';
    const transform = include ? `(list (lambda (messages scope)
      (let ((s (with-current-buffer (get-buffer "extra.txt") ${snapshot})))
        (cons ${excerpt('s')} messages))))` : "'()";
    await form(frame, `(set! ai-inline-controller (ai-inline
      (ai-register-backend! ${backend(route, "'()", 'llama-infill')}) ${transform} ${options()}))`);
    const ticket = include ? 'f2' : 'f1';
    assert.equal(value(await frame.call('ai-inline-start', [ticket, opened.ver, before.length, 'manual'], {}, 'inline.txt')), true);
    const preview = await frame.next(m => m.t === 'ai.inline' && m.ticket === ticket && (m.final || m.phase === 'clear'));
    assert.equal(preview.phase, 'item');
    const calls = records(route);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].prefix, 'p'.repeat(4096));
    assert.equal(calls[0].suffix, 's'.repeat(1024));
    assert.deepEqual(calls[0].context, include ? [{ role: 'user', content: 'Explicit context' }] : []);
  }
});

test('an imported pi turn stays out of the next remote prompt', async t => {
  const frame = await connect(t, 'frame');
  const piDir = path.join(dir.dirs.state, 'pi');
  fs.mkdirSync(piDir, { recursive: true });
  fs.writeFileSync(path.join(piDir, 'archived.json'), q({ messages: [
    { role: 'user', content: 'Archived question' },
    { role: 'assistant', content: 'Archived answer.' },
  ] }), { mode: 0o600 });
  const id = value(await frame.call('ai-chat-import-pi-view', ['archived']));
  assert.match((await frame.open(id)).text!, /Archived question[\s\S]*Archived answer/);
  assert.equal(await form(frame, `(assq-ref (job-wait (ai-chat-submit (ai-chat-session)
    "Fresh question" ${backend('after-import')})) 'reason)`, id), 'done');
  assert.deepEqual(records('after-import').map(r => r.messages), [[{ role: 'user', content: 'Fresh question' }]]);
});

test('an answer that is complete stays where it is in the chat, so that its reader keeps his place', async t => {
  const frame = await connect(t, 'frame'), id = value(await frame.call('ai-chat-new-view', ['Kept place']));
  await frame.open(id);
  assert.equal(await form(frame, `(assq-ref (job-wait (ai-chat-submit (ai-chat-session) "Fresh question" ${backend('kept-place')})) 'reason)`, id), 'done');
  const ops = frame.queue.filter(m => m.t === 'edits' && m.buf === id).flatMap(m => m.ops as [number, string, string][]);
  assert.ok(ops.some(([, , ins]) => ins.includes('Recorded reply'))); assert.ok(!ops.some(([, del]) => del.includes('Recorded reply')), q(ops));
  assert.match((await frame.open(id)).text!, /\nAssistant:\nRecorded reply\n$/);
});

test('a chat shows its new summary, also when that shares half an emoji with what it replaces', async t => {
  const c = await connect(t), id = value(await c.call('ai-chat-new-view', ['Emoji']));
  for (const [first, summary] of [['one 🤔', 'both 🔔'], ['first', 'both 😀'], ['second', 'both 😁']]) {
    await form(c, `(let* ((s (ai-chat-session)) (cut (ai-append! s 'message (ai-message 'user ${q(first)}))))
      (ai-append! s 'message (ai-message 'user "kept")) (ai-compact! s cut ${q(summary)}))`, id);
    assert.equal((await c.open(id)).text, `AI chat — Emoji\n\nContext:\n${summary}\n\nYou:\nkept\n`);
  }
});

test('a frame is told how its gptel request ended, also when it failed', async t => {
  const frame = await connect(t, 'frame'), other = await connect(t, 'frame');
  fs.writeFileSync(note('asked.txt'), 'Say hello');
  assert.equal((await frame.open('asked.txt')).error, null);
  for (const [route, told] of [['answers', /^gptel: fixture answered/], ['fails', /^gptel: AI request failed/]] as const) {
    await form(frame, `(begin (ai-register-backend! ${backend(route, "'()", 'anthropic', true)}) (set! gptel-backend "Boundary fixture"))`);
    const r = await frame.request({ t: 'call', cmd: 'gptel-send', args: [], ctx: { point: 10 }, buf: 'asked.txt' });
    assert.match(r.msg ?? '', /asking Boundary fixture/, q(r));
    assert.match((await frame.next(m => m.t === 'msg')).text, told);
    while (await form(frame, '(%gptel-running? (current-buffer))', 'asked.txt') !== '#f'); // The request ends just after it has told.
  }
  assert.deepEqual(other.queue.filter(m => m.t === 'msg'), []);
});

test('a failed round drops the streamed reply but retains its input in replayed history', async t => {
  const c = await connect(t);
  const local = backend('broken', "'()", 'anthropic', true);
  assert.equal(await form(c, `(begin
    (define boundary-journal '())
    (define boundary-failed-session
      (ai-session "Failed chat" #f (lambda (entry)
        (set! boundary-journal (cons entry boundary-journal)) #t)))
    (guard (e (else 'failed))
      (job-wait (ai-chat-submit boundary-failed-session "Retained input" ${local}))))`), 'failed');
  assert.equal(records('broken').length, 1);
  assert.equal(await form(c, `(map (lambda (entry) (assq-ref entry 'kind)) boundary-journal)`), '(message)');
  assert.equal(await form(c, `(map (lambda (m) (assq-ref m 'text))
    (ai-history (ai-session-replay "Replayed failure" (reverse boundary-journal))))`), '("Retained input")');
});

test('ACP refuses editor file, terminal, and browser RPCs without dispatching them', async t => {
  const outbound: Msg[] = [], inbound: Msg[] = [];
  const refused = ['fs/read_text_file', 'fs/write_text_file', 'terminal/create', 'terminal/output',
    'terminal/wait_for_exit', 'terminal/kill', 'terminal/release', 'browser/open'];
  const peer = new AcpPeer({
    write(line) {
      const m = JSON.parse(line);
      outbound.push(m);
      const result = (r: Msg) => inbound.push({ jsonrpc: '2.0', id: m.id, result: r });
      if (m.method === 'initialize') result({ protocolVersion: 1 });
      if (m.method === 'session/new') result({ sessionId: 'fixture' });
      if (m.method === 'session/prompt') {
        refused.forEach((method, i) => inbound.push({ jsonrpc: '2.0', id: `peer-${i}`, method, params: {} }));
        result({ stopReason: 'end_turn' });
      }
    },
    async next() { const m = inbound.shift(); return m ? q(m) + '\n' : null; },
    close() {},
  });
  t.after(() => peer.close());
  assert.equal((await peer.call('initialize', { protocolVersion: 1 }).next()).done, true);
  assert.equal((await peer.call('session/new', { cwd: dir.dirs.notes, mcpServers: [] }).next()).done, true);
  const turn = peer.call('session/prompt', { sessionId: 'fixture', prompt: [{ type: 'text', text: 'Typed question' }] });
  assert.deepEqual(await turn.next(), { done: true, value: { stopReason: 'end_turn' } });
  assert.deepEqual(outbound.slice(3), refused.map((_, i) => ({ jsonrpc: '2.0', id: `peer-${i}`,
    error: { code: -32601, message: 'Method not found' } })));
});
