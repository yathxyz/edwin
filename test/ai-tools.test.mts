import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AddressInfo } from 'node:net';
import { EDWIN, EditClient, makeDir, startEdwind, stopEdwind } from './edit-client.mts';
import type { EdwindChild, Msg, TestDir } from './edit-client.mts';

const streams: { route: string; body: Msg }[] = [];
const provider = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const body: Msg = JSON.parse(Buffer.concat(chunks).toString()), route = req.url!;
  streams.push({ route, body });
  const openAI = route.startsWith('/openai'), messages: Msg[] = body.messages;
  const last = messages.at(-1);
  const previous = openAI ? (last?.role === 'tool' ? last : null) : (Array.isArray(last?.content)
    ? last.content.find((p: Msg) => p.type === 'tool_result') : null);
  const name = route.includes('edit') ? 'edit_buffer' : route.includes('read-source') ? 'read_buffer'
    : route.includes('memory-add') ? 'second-brain-add' : route.includes('memory') ? 'second-brain-search' : 'tally';
  const args = name === 'edit_buffer' ? { name: 'target.txt', old: 'Before', new: 'After' }
    : name === 'read_buffer' ? { name: 'other.txt' } : name === 'second-brain-add' ? { title: 'Trip', body: 'Pack a map.' }
    : name === 'second-brain-search' ? { query: 'weekend plans' } : route.includes('invalid') ? { text: 7 } : { text: 'alpha beta' };
  const id = `call_${streams.length}`;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (openAI) {
    const emit = (delta: object, finish_reason: string | null = null) => res.write(`data: ${JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', model: body.model, created: 1, choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
    emit({ role: 'assistant', content: previous ? 'Final reply.' : 'Before tools.' });
    if (previous) emit({}, 'stop');
    else {
      emit({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
      emit({}, 'tool_calls');
    }
    res.end('data: [DONE]\n\n');
    return;
  }
  const ev = (type: string, fields: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  ev('message_start', { message: { id: 'fixture', type: 'message', role: 'assistant', model: body.model,
    content: [], stop_reason: null, usage: { input_tokens: 8, output_tokens: 0 } } });
  ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: previous ? 'Final reply.' : 'Before tools.' } });
  ev('content_block_stop', { index: 0 });
  if (!previous) {
    ev('content_block_start', { index: 1, content_block: { type: 'tool_use', id, name, input: {} } });
    ev('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify(args) } });
    ev('content_block_stop', { index: 1 });
  }
  ev('message_delta', { delta: { stop_reason: previous ? 'end_turn' : 'tool_use' }, usage: { output_tokens: 4 } });
  ev('message_stop', {});
  res.end();
});

let dir: TestDir, child: EdwindChild, origin: string, memoryTrace: string;
before(async () => {
  origin = await new Promise(resolve => provider.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(provider.address() as AddressInfo).port}`)));
  dir = makeDir({ brain: { url: 'https://brain.invalid/', credential: 'ai-fixture-key', noteTags: ['prv'] } });
  fs.writeFileSync(path.join(dir.dirs.notes, 'target.txt'), 'Before\n');
  fs.writeFileSync(path.join(dir.dirs.notes, 'other.txt'), 'Private note fixture\n');
  const mock = path.join(dir.root, 'recorded-memory.mjs');
  memoryTrace = path.join(dir.root, 'memory-requests.jsonl');
  fs.writeFileSync(mock, `
    import fs from 'node:fs';
    import { BrainClient } from ${JSON.stringify(pathToFileURL(path.join(EDWIN, 'server/brain.mts')).href)};
    BrainClient.prototype.ask = async function (request, signal) {
      signal.throwIfAborted();
      if (request.path === '/v1/whoami') return { code: 200, answer: { key: { name: 'fixture-agent', sees: ['prv'] }, hiding: { prv: { seals: false } }, does_not_see: [] } };
      fs.appendFileSync(${JSON.stringify(memoryTrace)}, JSON.stringify(request) + '\\n');
      return { code: 200, answer: request.body ? { id: request.body.id, change: 1 } : { found: [{ title: 'Saturday hike', internal_fixture: 'not disclosed' }] } };
    };`);
  child = await startEdwind(dir, { env: { CREDENTIALS_DIRECTORY: undefined, NODE_OPTIONS: `--import=${pathToFileURL(mock).href}` } });
  const c = await connect();
  assert.equal((await c.form(`(define (submit-turn session text tools backend options resolver)
    (ai-start "Tool turn" (lambda (cancel)
      (let* ((r (ai-run-turn session (ai-message 'user text) tools backend options resolver (ai-destination 'value #f) cancel))
             (c (assq-ref r 'condition)))
        (if c (error (condition/report-string c)) r))) session))`)).error, undefined);
  c.close();
});
after(async () => {
  if (child) await stopEdwind(child);
  await new Promise<void>(resolve => provider.close(() => resolve()));
  if (dir) fs.rmSync(dir.root, { recursive: true, force: true });
});
const connect = async (kind = 'cli') => {
  const c = new EditClient(dir.cfg.socket, { kind }); await c.connect(); await c.hello(); return c;
};
const form = (c: EditClient, code: string, buf?: string) => c.request({ t: 'call', form: code, buf, ctx: {} });
const value = (r: Msg) => { assert.equal(r.error, undefined, JSON.stringify(r.error)); return r.value; };
const backend = (adapter: 'anthropic' | 'openai-chat', route: string) => `(ai-backend "Local tools" '${adapter} "${origin}${route}" "fixture" #f '())`;

for (const adapter of ['anthropic', 'openai-chat'] as const) {
  test(`${adapter} sends the completed call/result pair; hook replacements are validated and observer errors cannot change the result`, async () => {
    const c = await connect();
    try {
      const route = adapter === 'anthropic' ? '/anthropic/read' : '/openai/read';
      const result = await form(c, `(begin
        (define fixture-calls 0)
        (define fixture-tally (ai-tool 'tally "Count text" '((text . string)) 'read
          (lambda (args scope cancel)
            (set! fixture-calls (+ fixture-calls 1)) (assq-ref args 'text))))
        (define fixture-seen #f)
        (define (fixture-tool-before tool args scope)
          (set! fixture-seen (list (ai-tool-name tool) (ai-tool-tier tool)))
          '((text . "rewritten by hook")))
        (define (fixture-tool-after tool args result scope) (error "observer only"))
        (add-hook! 'ai-before-tool-hook 'fixture-tool-before)
        (add-hook! 'ai-after-tool-hook 'fixture-tool-after)
        (define fixture-tool-session (ai-session "Tools" #f #f))
        (define fixture-tool-job (submit-turn fixture-tool-session "Count test words" (list fixture-tally)
          ${backend(adapter, route)} '() (lambda (tool args scope) '(allow))))
        (let ((r (job-wait fixture-tool-job)))
          (list (assq-ref r 'text) fixture-calls fixture-seen (map (lambda (e) (assq-ref e 'kind)) (ai-session-entries fixture-tool-session)))))`);
      assert.equal(value(result), '("Final reply." 1 ("tally" read) (message reply tool-approval result reply))');
      const wire = streams.filter(s => s.route === route);
      assert.equal(wire.length, 2);
      if (adapter === 'anthropic') {
        const [, call, returned] = wire[1].body.messages;
        const use = call.content.find((b: Msg) => b.type === 'tool_use'), applied = returned.content.find((b: Msg) => b.type === 'tool_result');
        assert.equal(use.id, applied.tool_use_id);
        assert.deepEqual(use.input, { text: 'alpha beta' });
        assert.match(JSON.stringify(applied.content), /rewritten by hook/);
      } else {
        const [, call, returned] = wire[1].body.messages;
        assert.equal(returned.tool_call_id, call.tool_calls[0].id);
        assert.equal(call.tool_calls[0].function.arguments, '{"text":"alpha beta"}');
        assert.match(returned.content, /rewritten by hook/);
      }
    } finally {
      await c.form(`(begin (remove-hook! 'ai-before-tool-hook 'fixture-tool-before) (remove-hook! 'ai-after-tool-hook 'fixture-tool-after))`);
      c.close();
    }
  });
}

test('an invalid argument, nonadvertised version and reused provider call never run tool code', async () => {
  const c = await connect();
  try {
    const report = value(await c.form(`(begin
      (define invalid-calls 0)
      (define (body args scope cancel) (set! invalid-calls (+ invalid-calls 1)) "ran")
      (define tally-a (ai-tool 'tally "count" '((text . string)) 'read body))
      (define tally-b (ai-tool 'tally "count again" '((text . string)) 'read body))
      (define (allow tool args scope) '(allow))
      (define (one backend run-tool retry?)
        (let ((s (ai-session "One" #f #f)))
          (job-wait (ai-start "One" (lambda (cancel)
            (let* ((reply (ai-collect (ai-request (list (ai-message 'user "Test"))
                                    (list (ai-tool-spec tally-a)) backend '() cancel) (ai-destination 'value #f)))
                   (call (car (assq-ref reply 'calls)))
                   (result (ai-dispatch! s (list run-tool) call allow cancel)))
              (list (assq-ref result 'outcome)
                    (and retry? (guard (e (else 'already-spent)) (assq-ref (ai-dispatch! s (list run-tool) call allow cancel) 'outcome)))))) s))))
      (let* ((invalid (one ${backend('anthropic', '/anthropic/invalid')} tally-a #f))
             (other (one ${backend('anthropic', '/anthropic/substitution')} tally-b #f))
             (used (one ${backend('anthropic', '/anthropic/retry')} tally-a #t)))
        (list invalid other used invalid-calls)))`));
    assert.match(report, /^\(\((?:denied|error) #f\) \(denied #f\) \(ok (?:already-spent|denied)\) 1\)$/);
  } finally { c.close(); }
});

test('write approval is exact, frame-owned and invalidated by a change then undo', { timeout: 10000 }, async () => {
  const frame = await connect('frame'), cli = await connect();
  try {
    await frame.open('target.txt'); await cli.open('target.txt'); await cli.open('other.txt');
    const root = dir.dirs.notes;
    for (const action of ['no', 'stale', 'yes']) {
      value(await form(frame, `(begin
        (define edit-fixture-session (ai-session "Edit" #f #f))
        (define edit-fixture-job (submit-turn edit-fixture-session "Replace Before with After" (ai-editor-tools)
          ${backend('anthropic', '/anthropic/edit')}
          (list (cons 'project ${JSON.stringify(root)}) (cons 'resources (list (current-buffer))))
          (lambda (t a s) '(allow))))
        (job? edit-fixture-job))`, 'target.txt'));
      const completion = cli.form('(job-wait edit-fixture-job)');
      const started = await Promise.race([completion.then(r => ({ error: r.error ?? r.value })),
        frame.next(m => m.t === 'msg' && m.text.startsWith('AI tool ready:'))]);
      assert.equal(started.error, undefined, JSON.stringify(started.error));
      assert.match(value(await cli.form('(guard (e (else (condition/report-string e))) (%ai-review-tool))')), /No pending/);
      const rid = frame.newRid();
      frame.send({ t: 'call', cmd: 'ai-review-tool', rid, ctx: {} });
      const ask = await frame.next(m => m.t === 'ask' && m.rid === rid);
      assert.equal(ask.kind, 'ai-tool');
      assert.match(ask.preview, /target\.txt/);
      assert.match(ask.preview, /- Before[\s\S]*\+ After/);
      assert.equal(value(await form(cli, '(buffer-string)', 'target.txt')), '"Before\\n"');
      if (action === 'stale') value(await form(cli,
        '(begin (goto-char (point-max)) (insert "!") (delete-region (- (point-max) 1) (point-max)))', 'target.txt'));
      frame.send({ t: 'answer', rid, value: { review: true, approved: action !== 'no' } });
      assert.match(value(await completion), /Final reply/);
      const text = action === 'yes' ? 'After' : 'Before';
      assert.equal(value(await form(cli, '(buffer-string)', 'target.txt')), `"${text}\\n"`);
      assert.equal(fs.readFileSync(path.join(dir.dirs.notes, 'target.txt'), 'utf8'), 'Before\n');
    }
    const returned = streams.filter(s => s.route === '/anthropic/edit' && s.body.messages.at(-1)?.content?.[0]?.type === 'tool_result');
    assert.equal(returned.length, 3);
    assert.equal(returned[0].body.messages.at(-1).content[0].is_error, true);
    assert.equal(returned[1].body.messages.at(-1).content[0].is_error, true);
    assert.match(JSON.stringify(returned[2].body.messages.at(-1)), /Replaced 6 characters with 5/);
  } finally { frame.close(); cli.close(); }
});

test('second-brain calls are separately reviewed against the service; only approved requests reach its adapter', async () => {
  const frame = await connect('frame'), cli = await connect();
  try {
    for (const [operation, approved] of [['search', false], ['search', true], ['add', false], ['add', true]] as const) {
      value(await frame.form(`(begin
        (define memory-session (ai-session "Memory fixture" #f #f))
        (define memory-job (submit-turn memory-session "Search memory" (ai-brain-tools)
          ${backend('anthropic', `/anthropic/memory-${operation}`)} '() (lambda (t a s) '(allow))))
        (job? memory-job))`));
      const wait = cli.form('(job-wait memory-job)');
      const ready = await Promise.race([wait.then(r => ({ error: r.error ?? r.value })),
        frame.next(m => m.t === 'msg' && m.text.startsWith('AI tool ready:'))]);
      assert.equal(ready.error, undefined, JSON.stringify(ready.error));
      const rid = frame.newRid();
      frame.send({ t: 'call', cmd: 'ai-review-tool', rid, ctx: {} });
      const ask = await frame.next(m => m.t === 'ask' && m.rid === rid);
      assert.match(ask.preview, /second-brain identity: \{"name":"fixture-agent","sees":\["prv"\]/);
      if (operation === 'search') {
        assert.match(ask.preview, /https:\/\/brain\.invalid\/v1\/find/);
        assert.match(ask.preview, /weekend plans/);
        assert.equal(fs.existsSync(memoryTrace), false);
      } else {
        assert.match(ask.preview, /https:\/\/brain\.invalid\/v1\/save/);
        assert.match(ask.preview, /Pack a map\./);
        assert.equal(fs.readFileSync(memoryTrace, 'utf8').trim().split('\n').length, 1);
      }
      frame.send({ t: 'answer', rid, value: { review: true, approved } });
      assert.match(value(await wait), /Final reply/);
    }
    const requests = fs.readFileSync(memoryTrace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.match(requests[1].body.id, /^[\da-f]{8}-/);
    assert.deepEqual(requests, [{ method: 'GET', path: '/v1/find?words=weekend%20plans&limit=5' },
      { method: 'POST', path: '/v1/save', body: { id: requests[1].body.id, body: { title: 'Trip', text: 'Pack a map.', tags: ['note', 'prv'] } } }]);
    const wire = JSON.stringify(streams.findLast(s => s.route === '/anthropic/memory-search')!.body.messages);
    assert.match(wire, /Saturday hike/);
    assert.doesNotMatch(wire, /internal_fixture|ai-brain-memory-source|brain\.invalid|fixture-agent/);
  } finally { frame.close(); cli.close(); }
});

test('a guarded child starts with no parent history or active procedures, even when linked to its head', async () => {
  const c = await connect();
  try {
    const r = await c.form(`(begin
      (define fork-parent (ai-session "Parent" #f #f))
      (define fork-head (ai-append! fork-parent 'message (ai-message 'user "Not inherited")))
      (define (block-fork s label) (if (string=? label "Denied") '(deny "fixture") #f))
      (add-hook! 'ai-sub-agent-spawn-hook 'block-fork)
      (define fork-child (ai-fork! fork-parent "Child"))
      (define empty-first (null? (ai-history fork-child)))
      (define child-head (ai-append! fork-child 'message (ai-message 'user "Only child")))
      (define child-denied (guard (e (else #t)) (ai-fork! fork-parent "Denied") #f))
      (list empty-first child-denied
            (equal? (assq-ref child-head 'parent) (assq-ref fork-head 'id))
            (assq-ref (car (ai-history fork-child)) 'text)))`);
    assert.equal(value(r), '(#t #t #t "Only child")');
  } finally { await c.form("(remove-hook! 'ai-sub-agent-spawn-hook 'block-fork)"); c.close(); }
});

test('versioned data procedures need live activation, then replay a revocation to the previous version', async () => {
  const frame = await connect('frame'), cli = await connect();
  try {
    assert.equal(value(await frame.form(`(begin
      (define proc-fixture (ai-session "Procedures" #f #f))
      (define proc-ref (ai-tool 'plus-one "Add one" '((n . integer)) 'read
        (lambda (args scope cancel) (+ 1 (assq-ref args 'n)))))
      (define proc-tools (list proc-ref))
      (define (proc-policy t a s) '(allow))
      (define (propose-fixture version start)
        (let ((v (ai-tool-version proc-ref)))
          (ai-procedure-propose! proc-fixture
            (list '(name . two-increments) (cons 'version version)
              (cons 'steps (list
                (list '(tool . plus-one) (cons 'version v) (list 'arguments (list 'n 'literal start)))
                (list '(tool . plus-one) (cons 'version v) (list 'arguments '(n result 1)))))))))
      (define (proc-work s action)
        (job-wait (ai-start "Procedure" action s)))
      (define (proc-value s)
        (proc-work s (lambda (c)
          (let ((r (ai-procedure-run! s 'two-increments proc-tools proc-policy c)))
            (if (eq? (assq-ref r 'outcome) 'ok) (assq-ref r 'value) (assq-ref r 'outcome))))))
      (proc-value proc-fixture))`)), 'denied');

    for (const [version, start] of [[1, 10], [2, 20]]) {
      value(await frame.form(`(begin
        (define proposal-fixture (propose-fixture ${version} ${start}))
        (define activate-fixture (ai-start "Review version" (lambda (cancel)
          (ai-procedure-activate! proc-fixture proposal-fixture proc-tools cancel)) proc-fixture))
        (job? activate-fixture))`));
      const wait = cli.form('(job-wait activate-fixture)');
      const ready = await Promise.race([wait.then(r => ({ error: r.error ?? r.value })),
        frame.next(m => m.t === 'msg' && m.text.startsWith('AI tool ready:'))]);
      assert.equal(ready.error, undefined, JSON.stringify(ready.error));
      const rid = frame.newRid();
      frame.send({ t: 'call', cmd: 'ai-review-tool', rid, ctx: {} });
      const ask = await frame.next(m => m.t === 'ask' && m.rid === rid);
      assert.ok(ask.preview.includes(`→ version ${version}`));
      assert.match(ask.preview, /plus-one.*read/);
      assert.match(ask.preview, /\(n result 1\)/);
      frame.send({ t: 'answer', rid, value: { review: true, approved: true } });
      assert.match(value(await wait), /procedure-activation/);
      assert.equal(value(await cli.form('(proc-value proc-fixture)')), String(start + 2));
    }
    const restored = await frame.form(`(begin
      (proc-work proc-fixture (lambda (c) (ai-procedure-revoke! proc-fixture 'two-increments c)))
      (define proc-copy (ai-session-replay "Replayed" (ai-session-entries proc-fixture)))
      (define proc-child (ai-fork! proc-fixture "No inherit"))
      (list (proc-value proc-fixture) (proc-value proc-copy) (proc-value proc-child)))`);
    assert.equal(value(restored), '(12 12 denied)');
  } finally { frame.close(); cli.close(); }
});

test('file denies win before editor tool access and again before a recorded result is sent', async () => {
  const c = await connect();
  const root = JSON.stringify(dir.dirs.notes), route = `${origin}/anthropic/read-source`;
  const denied = `(ai-backend "No private file" 'anthropic "${route}" "fixture" #f
      '(((project . ${root}) (deny "other.txt"))))`;
  await c.open('other.txt');
  try {
    assert.match(value(await form(c, `(begin
      (define (run-source b)
        (let ((s (ai-session "Source fixture" #f #f)))
          (job-wait (submit-turn s "Read scoped text" (ai-editor-tools) b
            (list (cons 'project ${root}) (cons 'resources (list (current-buffer)))) (lambda (t a s) '(allow))))
          s))
      (define source-denied (run-source ${denied}))
      (define source-open (run-source ${backend('anthropic', '/anthropic/read-source')}))
      (map (lambda (e) (assq-ref e 'kind)) (ai-session-entries source-open)))`, 'other.txt')), /result/);
    const calls = streams.filter(s => s.route === '/anthropic/read-source');
    assert.equal(calls.length, 4);
    assert.doesNotMatch(JSON.stringify(calls[1].body), /Private note fixture/);
    assert.match(JSON.stringify(calls[3].body), /Private note fixture/);
    const prior = await c.form(`(assq-ref
      (job-wait (ai-start "Recheck output" (lambda (cancel)
        (ai-collect (ai-request (ai-history source-open) '() ${denied} '((project . ${root})) cancel)
                    (ai-destination 'value #f))) source-open)) 'reason)`);
    assert.equal(value(prior), 'error');
    assert.equal(streams.filter(s => s.route === '/anthropic/read-source').length, 4);
  } finally { c.close(); }
});
