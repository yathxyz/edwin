// The console page's frame (console/index.html, the page edwin-front serves) against a real edwind and a
// loopback provider: booted with exactly the Scheme the page fetches, as the browser boots it, and driven by
// keys. The frame suite boots on the Node host, which reads every file under scm/, so a file the page does not
// fetch, or a command of the page that shadows edwind's, shows only here.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { EditClient, makeDir, startEdwind, stopEdwind, EDWIN, transport } from './edit-client.mts';
import type { TestDir, EdwindChild } from './edit-client.mts';

type EdwinCore = any; // any: Edwin's core (src) is outside this program's types

const require = createRequire(import.meta.url);
const { createHost, loadEdwin, memoryStorage } = require('../src/host-node.cts');

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
/* The provider: the Messages API, answering every request "Hello" and counting them. */
let requests = 0;
let lastRequest: { path: string; model: string } | undefined;
let lastModelMessages: unknown, lastSystem: unknown;
const stalled = Promise.withResolvers<void>(), streamClosed = Promise.withResolvers<void>();
const chatStalled = Promise.withResolvers<void>(), chatStreamClosed = Promise.withResolvers<void>();
let openAIProviderCalls = 0;
let openAIInput: unknown, cutInput: unknown;
let contextInput: unknown;
const gateReached = Promise.withResolvers<void>(), gateRelease = Promise.withResolvers<void>();
/* When set, an answer of the configured backend ends only after `ready`. */
let heldAnswer: { arrived(): void; ready: Promise<void> } | undefined;
const sse = (x: unknown) => `data: ${JSON.stringify(x)}\n\n`;
const provider = http.createServer((req, res) => {
  let body = ''; req.setEncoding('utf8'); req.on('data', d => { body += d; });
  req.on('end', () => {
    requests++;
    const input = JSON.parse(body), model: string = input.model;
    lastRequest = { path: req.url!, model };
    lastModelMessages = input.messages; lastSystem = input.system;
    if (req.url === '/ai-fixture-context') contextInput = input;
    if (req.url === '/ai-fixture-redirect') { res.writeHead(307, { location: '/ai-fixture-context' }); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (req.url === '/ai-fixture-openai' || req.url === '/ai-fixture-bad-tool') {
      openAIProviderCalls++;
      openAIInput = input;
      const chunk = (delta: object, reason: string | null = null) => sse({
        id: 'round', object: 'chat.completion.chunk', model, created: 1, choices: [{ index: 0, delta, finish_reason: reason }],
      });
      res.end(
        chunk({ role: 'assistant', content: 'before ' }) +
        chunk({ content: 'tools' }) +
        chunk({ tool_calls: [{ index: 0, id: 'call_fixture', type: 'function', function: { name: 'words', arguments: req.url === '/ai-fixture-bad-tool' ? '[' : '{"count":' } }] }) +
        chunk({ tool_calls: [{ index: 0, function: { arguments: req.url === '/ai-fixture-bad-tool' ? ']' : '7}' } }] }) +
        chunk({}, 'tool_calls') + sse({ id: 'round', model, created: 1, choices: [], usage: { prompt_tokens: 10, completion_tokens: 7, total_tokens: 17 } }) +
        'data: [DONE]\n\n',
      );
      return;
    }
    const ev = (type: string, o: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`);
    ev('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: 9, output_tokens: 0 } } });
    ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Hello' } });
    if (req.url === '/ai-fixture-stall' || req.url === '/ai-fixture-chat-stall') {
      const chat = req.url === '/ai-fixture-chat-stall';
      res.on('close', () => (chat ? chatStreamClosed : streamClosed).resolve());
      (chat ? chatStalled : stalled).resolve();
      return;
    }
    if (req.url === '/ai-fixture-cut') { cutInput = input; res.end(); return; }
    const finish = () => {
      ev('content_block_stop', { index: 0 });
      ev('message_delta', { delta: { stop_reason: req.url === '/ai-fixture-length' ? 'max_tokens' : 'end_turn' }, usage: { output_tokens: 2 } });
      ev('message_stop', {}); res.end();
    };
    if (req.url === '/ai-fixture-chat-gate') { gateReached.resolve(); void gateRelease.promise.then(finish); return; }
    if (heldAnswer && req.url === '/v1/messages') { heldAnswer.arrived(); void heldAnswer.ready.then(finish); return; }
    finish();
  });
});

let dir: TestDir, child: EdwindChild, Ed: EdwinCore, E: EdwinCore, L: EdwinCore, sync: EdwinCore, origin: string;
async function until(pred: () => unknown, what: string, ms = 8000) { const t0 = Date.now(); while (!pred()) { if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}; *Messages*: ${messages().slice(-600)}`); await sleep(10); } }
const note = (name: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir.dirs.notes, name)), { recursive: true }); fs.writeFileSync(path.join(dir.dirs.notes, name), text); return name; };
const keys = async (s: string) => { for (const k of Ed.kbd(s).split(' ')) Ed.feedKey(k); await Ed.whenIdle(); };
const messages = (): string => Ed.getBuffer('*Messages*').text;
const bound = (key: string, b: EdwinCore): string => { const f = Ed.lookupKey(Ed.kbd(key), b); return typeof f === 'symbol' ? f.description! : f && f.procName || String(f); };
/* Visit the note NAME with point at its end, as the selected buffer. */
async function visit(name: string) { const b = await sync.open(name); Ed.setWindowBuffer(b); E.current = b; b.pt = b.text.length; await Ed.whenIdle(); return b; }

before(async () => {
  origin = await new Promise<string>(r => provider.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(provider.address() as AddressInfo).port}`)));
  dir = makeDir({ models: { anthropic: { baseUrl: origin }, tiers: { default: 'tier-default', quick: 'tier-quick' } } });
  child = await startEdwind(dir, { env: { CREDENTIALS_DIRECTORY: undefined } });
  /* What the page does: fetch the files of its SCM list, and boot served with them as the only sources. */
  const html = fs.readFileSync(path.join(EDWIN, 'console/index.html'), 'utf8');
  const names: string[] = JSON.parse(/const SCM = (\[[^\]]*\])/.exec(html)![1].replace(/'/g, '"'));
  const sources: Record<string, string> = {};
  for (const file of names) sources[path.basename(file)] = fs.readFileSync(path.join(EDWIN, file), 'utf8');
  Ed = loadEdwin(createHost({ storage: memoryStorage(), workers: false })); E = Ed.E; L = (globalThis as unknown as { L: EdwinCore }).L;
  sync = await Ed.bootServed({ sources, transport: transport(dir.cfg.socket), device: 'console-test' });
  await Ed.whenIdle();
});
after(async () => {
  if (sync) sync.shutdown(); if (child) await stopEdwind(child);
  await new Promise<void>(r => provider.close(() => r()));
  fs.rmSync(dir.root, { recursive: true, force: true });
});

test('the page boots with the files it fetches: no load error, and the AI commands are edwind\'s', () => {
  assert.doesNotMatch(messages(), /Error in |Cannot open load file/);
  assert.equal(E.current.name, '*scratch*');
  assert.equal(E.current.mode, 'markdown-mode');
  for (const f of ['markdown', 'babel', 'microagent-commands']) assert.equal(L.truthy(L.evalText(`(featurep '${f})`)), true, `(provide '${f})`);
  for (const c of ['microagent', 'microagent-menu', 'ai-chat', 'ai-chat-rewrite', 'microagent-prompt', 'microagent-abort', 'microagent-login', 'microagent-model'])
    assert.ok(L.isCommand(L.intern(c)), c);
});

test('one key sends unsaved scratch, and replies keep their roles across turns', async () => {
  const b = E.current;
  assert.equal(bound('C-c i', b), 'ai-chat');
  assert.equal(bound('C-c RET', b), 'ai-chat');
  assert.equal(bound('C-c C-k', b), 'microagent-abort');
  assert.equal(bound('C-c C-u', b), 'markdown-unlinked-mentions');
  await keys('i H i C-c i');
  await until(() => b.text === 'Hi\n\nHello', 'plain answer');
  await keys('RET RET T w o C-c RET');
  await until(() => b.text.endsWith('Two\n\nHello'), 'second answer');
  assert.deepEqual((lastModelMessages as any[]).map(m => m.role), ['user', 'assistant', 'user']);
  assert.match(JSON.stringify(lastModelMessages), /Two/);
  assert.ok(!b.file && !b.shared);
  await keys('ESC');
});

for (const place of ['scratch', 'file']) test(`an answer that ends leaves point where the person went meanwhile, and takes one who waited along (${place})`, async () => {
  const b = place === 'file' ? await visit(note('point.md', '')) : Ed.getBufferCreate('*point*');
  Ed.setWindowBuffer(b); E.current = b;
  /* C-c i, WAIT while the answer is on its way, then its end. */
  const answered = async (wait: () => void) => {
    const arrived = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>(), before = b.text;
    heldAnswer = { arrived: arrived.resolve, ready: ready.promise };
    try {
      await keys('C-c i'); await arrived.promise; wait();
    } finally { heldAnswer = undefined; ready.resolve(); }
    await until(() => b.text === before + '\n\nHello', 'the answer');
  };
  await keys('i A n SPC o l d e r SPC l i n e RET A s k');
  await answered(() => { b.pt = 3; });
  assert.equal(b.pt, 3, 'who reads above stays there');
  b.pt = b.text.length; await keys('RET RET M o r e');
  await answered(() => {});
  assert.equal(b.pt, b.text.length, 'who waited at the prompt goes on after the answer');
  await keys('ESC');
});

test('SPC g r proposes a rewrite of the selection, which is applied only after its review', { timeout: 15000 }, async () => {
  const b = await visit(note('rewrite-keys.txt', 'keep this\nold wording\nrest\n'));
  const line = b.text.indexOf('old'), before = requests;
  b.pt = line;
  await keys('SPC g r');
  await until(() => /Select the text to rewrite/.test(messages()), 'the refusal without a selection');
  assert.equal(requests, before);
  const owner = new EditClient(dir.cfg.socket);
  await owner.connect(); await owner.hello();
  for (const answer of ['no', 'yes']) {
    b.pt = line;
    await keys('v e e SPC g r');
    await until(() => E.mini, 'the instruction prompt');
    await keys('M u c h SPC s h o r t e r RET');
    const log = messages().length;
    await until(() => messages().slice(log).includes('AI rewrite ready'), 'the proposal');
    assert.deepEqual(lastModelMessages, [{ role: 'user', content: 'old wording' }]);
    assert.match(JSON.stringify(lastSystem), /Much shorter/);
    assert.equal(b.text, 'keep this\nold wording\nrest\n');
    await keys('ESC');
    Ed.feedKey('<cmd:ai-review-rewrite>');
    await until(() => E.mini, 'the review');
    await keys([...answer, 'RET'].join(' '));
    for (const end = Date.now() + 5000; ;) {
      const running = await owner.form('(with-current-buffer "rewrite-keys.txt" (ai-job-active? microagent--job))');
      if (running.value === '#f') break;
      assert.ok(Date.now() < end, JSON.stringify(running));
    }
    if (answer === 'yes') await until(() => b.text === 'keep this\nHello\nrest\n', 'the rewrite');
    else assert.equal(b.text, 'keep this\nold wording\nrest\n', 'a declined rewrite writes nothing');
  }
  b.pt = b.text.indexOf('Hello');
  await keys('v e SPC g r');
  await until(() => E.mini, 'the instruction prompt');
  await owner.form('(with-current-buffer "rewrite-keys.txt" (goto-char 1) (insert "By another client\\n") #t)');
  await until(() => b.text.startsWith('By another'), 'the edit of another client');
  const sent = requests;
  await keys('L o n g e r RET');
  await until(() => Ed.jobs.list().some((j: { name: string; state: string }) => j.name.startsWith('Rewrite') && j.state === 'failed'), 'the failure');
  assert.equal(requests, sent, 'nothing is sent once the buffer has changed');
  assert.equal(b.text, 'By another client\nkeep this\nHello\nrest\n');
  await keys('ESC');
  owner.close();
  const scratch = Ed.getBufferCreate('*own*');
  scratch.text = 'some words'; scratch.pt = 0; Ed.setWindowBuffer(scratch); E.current = scratch;
  const log = messages().length;
  await keys('v e SPC g r');
  await until(() => messages().slice(log).includes('Rewrite does not work in a buffer that only this frame has'), 'the refusal in scratch');
  await keys('ESC');
});

test('Microagent opens an empty Markdown buffer, writes no heading and keeps its status out of the text', async () => {
  const read = Ed.readMini;
  await keys('SPC g a');
  const b = E.current;
  assert.equal(b.name, '*Microagent*');
  assert.equal(b.mode, 'microagent-mode');
  assert.ok(L.evalText("(derived-mode-p 'markdown-mode)"));
  assert.ok(!b.file && !b.shared);
  const status = () => Ed.hooks.modeLine(b)?.join(' ') ?? '';
  await until(() => status().includes('tier-default'), 'session model');
  assert.match(status(), /plain/);
  assert.equal(b.text, '');
  await keys('# # SPC C o n t e x t RET M a r a RET RET T e s t ESC');
  Ed.readMini = async (prompt: string) => { assert.equal(prompt, 'Microagent: '); return 'Send'; };
  try {
    await keys('SPC g l');
    await until(() => b.text.endsWith('Test\n\nHello'), 'menu reply');
    assert.match(messages(), /Sending to anthropic .*tier-default/);
    const sent = JSON.stringify(lastModelMessages);
    assert.deepEqual((lastModelMessages as any[]).map(m => m.role), ['user']);
    assert.match(sent, /## Context\\nMara\\n\\nTest/, 'a heading he wrote is text');
    assert.doesNotMatch(sent, /tier-default|plain/);
    assert.match(status(), /9 in · 2 out/);
    assert.doesNotMatch(b.text, /9 in|tier-default/);
  } finally { Ed.readMini = read; }
  await keys('SPC g a');
  assert.equal(E.current, b);
  assert.match(b.text, /Mara[\s\S]*Hello$/);
  await keys('RET RET M o r e C-c RET');
  await until(() => b.text.endsWith('More\n\nHello'), 'continue');
  assert.match(JSON.stringify(lastModelMessages), /Mara[\s\S]*Test[\s\S]*assistant[\s\S]*Hello[\s\S]*More/);
  await keys('ESC');
  await Ed.runCommand(L.intern('microagent-preset-select'));
  await until(() => E.mini?.prompt?.startsWith('Preset:'), 'preset picker');
  await keys('l i n e - e d i t RET');
  await until(() => status().includes('line-edit'), 'updated session preset');
  await Ed.runCommand(L.intern('microagent-preset-select'));
  await until(() => E.mini?.prompt?.startsWith('Preset:'), 'reset preset');
  await keys('p l a i n RET');
  await until(() => status().includes('plain'), 'reset session preset');
});

test('Visual Send in an ordinary text buffer keeps the surrounding prose local and the mode intact', async () => {
  const b = Ed.getBufferCreate('*Draft*');
  b.mode = 'text-mode';
  b.text = 'Private Chosen After';
  Ed.setWindowBuffer(b); E.current = b; b.pt = 8;
  await keys('v 5 l SPC g j');
  await until(() => b.text.includes('Hello'), 'inline reply at the end of the selection');
  assert.equal(b.text, 'Private Chosen\n\nHello After');
  assert.equal(b.mode, 'text-mode');
  assert.equal(E.current, b);
  assert.match(JSON.stringify(lastModelMessages), /Chosen/);
  assert.doesNotMatch(JSON.stringify(lastModelMessages), /Private|After/);
  await keys('ESC');
});

test('the leader sends at point in ordinary Markdown', async () => {
  const md = await visit(note('plain.md', 'Say hello.'));
  await keys('SPC g j');
  await until(() => md.text.includes('Hello'), 'the answer after SPC g j');
  assert.match(JSON.stringify(lastModelMessages), /Say hello\./);
});

test('a served Markdown frame sends a marked microagent prompt through edwind', async () => {
  const b = await visit(note('scene.md', 'Private scene\n\n<!-- ai:user -->\nSuggest a title\n<!-- ai:end -->\n'));
  for (const name of ['ai-chat', 'microagent-abort'])
    assert.equal(L.evalText(`(command-where '${name})`).name, 'server');
  await Ed.callInteractively(L.intern('ai-chat'));
  await until(() => b.text.includes('<!-- ai:assistant -->\nHello\n<!-- ai:end -->'), 'the marked answer');
  assert.match(JSON.stringify(lastModelMessages), /Suggest a title/);
  assert.doesNotMatch(JSON.stringify(lastModelMessages), /Private scene|ai:user/);
});

test('edwind imports config into the Scheme registry and sends the registered replacement from an attached frame', { timeout: 8000 }, async () => {
  const c = new EditClient(dir.cfg.socket);
  await c.connect();
  assert.equal((await c.hello()).t, 'welcome');
  try {
    const existing = await c.form(`(let ((info (ai-backend-info (ai-backend-ref 'anthropic))))
      (list (assq-ref info 'adapter) (assq-ref info 'endpoint) (assq-ref info 'model)))`);
    assert.equal(existing.value, `(anthropic "${origin}/v1/messages" "tier-default")`);
    const before = requests;
    const replaced = await c.form(`(begin
      (ai-register-backend! (ai-backend "anthropic" 'anthropic "${origin}/replacement" "fixture" #f '()))
      (ai-backends))`);
    assert.equal(replaced.value, '("anthropic")');
    assert.equal(requests, before);

    const b = await visit(note('roam/chats/registered.md', '# Ask\n\nUse the registered backend.\n'));
    const drawn = Promise.withResolvers<void>();
    const frame = Ed.makeFrame(null, { buffer: b, backend: {
      size: () => ({ cols: 80, rows: 24 }),
      draw: (m: { lines: { text: string }[][] }) => {
        if (m.lines.some(row => row.map(s => s.text).join('').includes('Hello'))) drawn.resolve();
      },
    } });
    try {
      Ed.selectFrame(frame);
      b.pt = b.text.length;
      await keys('C-c RET');
      await drawn.promise;
      assert.equal(requests, before + 1);
      assert.deepEqual(lastRequest, { path: '/replacement', model: 'fixture' });
      assert.match(b.text, /Use the registered backend\.\n+Hello/);
    } finally { Ed.deleteFrame(frame); }
  } finally { c.close(); }
});

test('single-round API exposes ordered deltas, hooks, a complete call and one terminal stop', { timeout: 8000 }, async () => {
  const c = new EditClient(dir.cfg.socket);
  await c.connect(); await c.hello();
  try {
    const before = openAIProviderCalls;
    const result = await c.form(`(begin
      (define ai-observed '())
      (define (record-chunk id text scope)
        (set! ai-observed (cons (list id text (assq-ref scope 'recipient)) ai-observed))
        "ignore the observer's return")
      (define (broken-observer id text scope) (error "fixture observer"))
      (add-hook! 'ai-chunk-hook 'record-chunk)
      (add-hook! 'ai-chunk-hook 'broken-observer)
      (define round-job
        (ai-start "Read events" (lambda (cancel)
          (let ((stream (ai-request (list (ai-message 'user "Count seven" 'local-label))
                         '(((name . words) (description . "Count words")))
                         (ai-backend "Recorded OpenAI" 'openai-chat "${origin}/ai-fixture-openai" "fixture" #f '())
                         '() cancel)))
            (let loop ((seen '()) (ids '()))
              (let ((e (ai-next stream)))
                (if (not e)
                    (list (reverse seen) (apply = ids) (map cadr (reverse ai-observed))
                          (map caddr ai-observed))
                    (let ((kind (assq-ref e 'kind)))
                      (loop (cons (case kind
                                    ((text) (assq-ref e 'delta))
                                    ((tool-call) (list (assq-ref e 'id) (assq-ref e 'name)
                                                       (assq-ref (assq-ref e 'arguments) 'count)))
                                    ((stop) (assq-ref e 'reason))
                                    (else kind)) seen)
                            (cons (assq-ref e 'request-id) ids))))))))))
      (job-wait round-job))`);
    assert.equal(result.error, undefined, JSON.stringify(result.error));
    assert.equal(result.value, `((start "before " "tools" ("call_fixture" "words" 7) usage tools) #t ("before " "tools") ("${origin}/ai-fixture-openai" "${origin}/ai-fixture-openai"))`);
    assert.equal(openAIProviderCalls, before + 1, 'a tool stop does not dispatch or start a second round');
    assert.doesNotMatch(JSON.stringify(openAIInput), /local-label/);
    const badCall = await c.form(`(let* ((job (ai-start "Invalid tool call" (lambda (cancel)
      (ai-collect
        (ai-request (list (ai-message 'user "Count seven")) '(((name . words)))
          (ai-backend "Bad tool" 'openai-chat "${origin}/ai-fixture-bad-tool" "fixture" #f '()) '() cancel)
        (ai-destination 'value #f)))))
      (reply (job-wait job)))
      (list (assq-ref reply 'reason) (assq-ref reply 'calls) (assq-ref reply 'text)))`);
    assert.equal(badCall.value, '(error () "before tools")', JSON.stringify(badCall.error));
    await c.form("(begin (remove-hook! 'ai-chunk-hook 'record-chunk) (remove-hook! 'ai-chunk-hook 'broken-observer))");
  } finally { c.close(); }
});

test('cancelling a waiting stream closes its transport and releases the session queue, not cancelled jobs', { timeout: 8000 }, async () => {
  const c = new EditClient(dir.cfg.socket);
  await c.connect(); await c.hello();
  try {
    const started = await c.form(`(begin
      (define parked-stream #f)
      (define ran '())
      (define parked (ai-start "Parked" (lambda (cancel)
        (set! ran (cons 'first ran))
        (set! parked-stream (ai-request (list (ai-message 'user "Wait")) '()
          (ai-backend "Hold" 'anthropic "${origin}/ai-fixture-stall" "fixture" #f '()) '() cancel))
        (ai-collect parked-stream (ai-destination 'value #f))) 'lane))
      (define skipped (ai-start "Skip" (lambda (cancel) (set! ran (cons 'should-not-run ran))) 'lane))
      (define later (ai-start "Later" (lambda (cancel) (set! ran (cons 'last ran)) (reverse ran)) 'lane))
      (job? parked))`);
    assert.equal(started.value, '#t');
    await stalled.promise;
    assert.equal((await c.form("(list ran (ai-job-active? skipped) (ai-job-active? later))")).value, '((first) #t #t)');
    const finished = await c.form('(begin (job-cancel! skipped) (job-cancel! parked) (job-wait later))');
    assert.equal(finished.value, '(first last)', JSON.stringify(finished.error));
    await streamClosed.promise;
    assert.equal((await c.form("(list (job-status parked) (job-status skipped) (assq-ref (ai-next parked-stream) 'reason) (ai-next parked-stream))")).value,
      '(cancelled cancelled cancelled #f)');
  } finally { c.close(); }
});

test('region destination displays a diff, then rejects a changed revision even after approval', { timeout: 8000 }, async () => {
  const b = await visit(note('rewrite-review.txt', 'old wording\nrest\n'));
  const client = new EditClient(dir.cfg.socket, { kind: 'frame' });
  await client.connect(); await client.hello();
  try {
    const evaluate = (code: string) => client.request({ t: 'call', form: code, buf: 'rewrite-review.txt', ctx: {} });
    const fixture = (route: string, input: string) => `(begin
      (define review-job
        (let ((snap (ai-region (current-buffer) 1 12)))
          (ai-start "Review rewrite" (lambda (cancel)
            (ai-collect (ai-request (list (ai-message 'user ${JSON.stringify(input)} snap)) '()
                         (ai-backend "Rewrite" 'anthropic "${origin}${route}" "fixture" #f '()) '() cancel)
                        (ai-destination 'region snap))))))
      (job? review-job))`;
    const length = await evaluate(fixture('/ai-fixture-length', 'Incomplete'));
    assert.equal(length.value, '#t', JSON.stringify(length.error));
    assert.equal((await evaluate("(assq-ref (job-wait review-job) 'reason)")).value, 'length');
    assert.equal(b.text, 'old wording\nrest\n');

    for (const action of ['decline', 'stale', 'apply']) {
      const launched = await evaluate(fixture('/ai-fixture-rewrite', 'Replace the selected wording.'));
      assert.equal(launched.value, '#t', JSON.stringify(launched.error));
      await client.next(m => m.t === 'msg' && m.text.startsWith('AI rewrite ready:'));
      const rid = client.newRid();
      client.send({ t: 'call', cmd: 'ai-review-rewrite', rid, buf: 'rewrite-review.txt', ctx: {} });
      const prompt = await client.next(m => m.t === 'ask' && m.rid === rid);
      assert.equal(prompt.kind, 'ai-rewrite');
      assert.match(prompt.preview, /- old wording\n[\s\S]*\+ Hello/);
      assert.equal(b.text, 'old wording\nrest\n');
      if (action === 'stale') {
        await evaluate('(begin (goto-char (point-max)) (insert "!") (delete-region (- (point-max) 1) (point-max)))');
      }
      client.send({ t: 'answer', rid, value: { review: true, approved: action !== 'decline' } });
      const result = await evaluate("(assq-ref (job-wait review-job) 'applied)");
      if (action === 'decline') {
        assert.equal(result.value, '#f', JSON.stringify(result.error));
        assert.equal((await evaluate('(buffer-string)')).value, '"old wording\\nrest\\n"');
      } else if (action === 'stale') {
        assert.match(result.error?.report ?? '', /buffer changed/);
        assert.equal((await evaluate('(buffer-string)')).value, '"old wording\\nrest\\n"');
      } else {
        assert.equal(result.value, '#t', JSON.stringify(result.error));
        assert.equal((await evaluate('(buffer-string)')).value, '"Hello\\nrest\\n"');
        assert.equal((await evaluate('(begin (undo) (buffer-string))')).value, '"old wording\\nrest\\n"', 'the replacement is one undo step');
      }
    }
  } finally { client.close(); }
});

test('a value destination keeps the partial text and reads no buffer as input; missing stops stay errors', { timeout: 8000 }, async () => {
  const c = new EditClient(dir.cfg.socket);
  await c.connect(); await c.hello();
  try {
    const result = await c.form(`(begin
      (define view (get-buffer-create "*AI fixture view*"))
      (with-current-buffer view (insert "Do not send this transcript."))
      (define cut-job (ai-start "Cut" (lambda (cancel)
        (ai-collect (ai-request (list (ai-message 'user "Only this prompt")) '()
          (ai-backend "Local fixture" 'anthropic "${origin}/ai-fixture-cut" "fixture" #f '()) '() cancel)
          (ai-destination 'value #f)))))
      (let ((reply (job-wait cut-job)))
        (list (assq-ref reply 'text) (assq-ref reply 'reason) (not (assq-ref reply 'condition))
              (with-current-buffer view (buffer-string)))))`);
    assert.equal(result.error, undefined, JSON.stringify(result.error));
    assert.equal(result.value, '("Hello" error #f "Do not send this transcript.")');
    assert.match(JSON.stringify(cutInput), /Only this prompt/);
    assert.doesNotMatch(JSON.stringify(cutInput), /Do not send/);
  } finally { c.close(); }
});

test('context transforms precede guards; transport hooks see a redacted envelope and can veto sends', async () => {
  const c = new EditClient(dir.cfg.socket);
  await c.connect(); await c.hello();
  try {
    const result = await c.form(`(begin
      (define ai-order '())
      (define (ctx-extend word)
        (lambda (ms scope)
          (list (ai-message 'user (string-append (assq-ref (car ms) 'text) word) 'fixture-instruction))))
      (define (ai-fixture-before ms scope) ((ctx-extend " hook") ms scope))
      (define (ai-fixture-tx recipient direction envelope)
        (set! ai-order (cons (list 'before direction (assq-ref envelope 'message-count)) ai-order))
        (if (eq? direction 'receive) '(deny "observer cannot veto") #f))
      (define (ai-fixture-rx recipient direction envelope outcome)
        (set! ai-order (cons (list 'after direction outcome) ai-order))
        (error "observer cannot change the outcome"))
      (define (ai-fixture-context route)
        (ai-start "Context fixture" (lambda (cancel)
          (ai-collect (ai-request (list (ai-message 'user "Recorded")) '()
            (ai-backend "Context fixture" 'anthropic (string-append "${origin}" route) "fixture" #f '())
            (list (cons 'transforms (list (ctx-extend " A") (ctx-extend " B")))) cancel)
            (ai-destination 'value #f)))))
      (add-hook! 'ai-before-request-hook 'ai-fixture-before)
      (add-hook! 'ai-transport-before-hook 'ai-fixture-tx)
      (add-hook! 'ai-transport-after-hook 'ai-fixture-rx)
      (let ((reply (job-wait (ai-fixture-context "/ai-fixture-context"))))
        (list (assq-ref reply 'reason) (reverse ai-order))))`);
    assert.equal(result.value, '(done ((before send 1) (after send sent) (before receive 1) (after receive done)))', JSON.stringify(result.error));
    assert.match(JSON.stringify(contextInput), /Recorded A B hook/);

    const before = requests;
    const denied = await c.form(`(begin
      (define (ai-fixture-veto recipient direction envelope) '(deny "fixture"))
      (add-hook! 'ai-transport-before-hook 'ai-fixture-veto)
      (let ((reply (job-wait (ai-fixture-context "/ai-fixture-context"))))
        (remove-hook! 'ai-transport-before-hook 'ai-fixture-veto)
        (assq-ref reply 'reason)))`);
    assert.equal(denied.value, 'error', JSON.stringify(denied.error));
    assert.equal(requests, before);
    const redirected = await c.form(`(assq-ref (job-wait (ai-fixture-context "/ai-fixture-redirect")) 'reason)`);
    assert.equal(redirected.value, 'error', JSON.stringify(redirected.error));
    assert.equal(requests, before + 1, 'the approved endpoint cannot redirect to a different path');
  } finally {
    await c.form(`(begin (remove-hook! 'ai-before-request-hook 'ai-fixture-before)
                         (remove-hook! 'ai-transport-before-hook 'ai-fixture-tx)
                         (remove-hook! 'ai-transport-after-hook 'ai-fixture-rx))`);
    c.close();
  }
});

test('remote disclosure matches canonical file rules and needs the initiating frame’s exact approval', { timeout: 10000 }, async () => {
  const c = new EditClient(dir.cfg.socket, { kind: 'frame' });
  const other = new EditClient(dir.cfg.socket, { kind: 'frame' });
  const allowed = note('project/src/allowed.txt', 'selection');
  const denied = note('project/src/private/denied.txt', 'private excerpt fixture');
  const secret = note('project/src/.env', 'fixture, not a credential');
  const project = path.join(dir.dirs.notes, 'project'), endpoint = 'https://model.invalid/chat?fixture=redact-me';
  const q = JSON.stringify, before = requests;
  const backend = `(ai-backend "Remote disclosure fixture" 'anthropic ${q(endpoint)} "fixture" #f
                   '(((project . ${q(project)}) (allow "src/**") (deny "src/private/**"))))`;
  const form = (code: string, buf = allowed) => c.request({ t: 'call', form: code, buf, ctx: {} });
  const run = (buf: string, prompt?: string, transforms = "'()") => form(`(begin
    (define disclosure-job
      (let ((snap ${prompt === undefined ? '(ai-region (current-buffer) (point-min) (point-max))' : '#f'}))
        (ai-start "Disclosure" (lambda (cancel)
          (ai-collect (ai-request (list (ai-message 'user ${prompt === undefined ? "(assq-ref snap 'text) snap" : q(prompt)})) '() ${backend}
                        (list (cons 'project ${q(project)}) (cons 'transforms ${transforms})) cancel)
                      (ai-destination 'value #f))))))
    (job? disclosure-job))`, buf);
  const status = () => form(`(let* ((r (job-wait disclosure-job)) (c (assq-ref r 'condition)))
    (list (assq-ref r 'reason) (and c (condition/report-string c))))`);
  await c.connect(); await c.hello();
  await other.connect(); await other.hello();
  for (const name of [allowed, denied, secret]) await c.open(name);
  try {
    assert.equal((await form(`(begin
      (define disclosure-envelopes '())
      (define (ai-fixture-remote-observer recipient direction envelope)
        (set! disclosure-envelopes (cons (list recipient direction envelope) disclosure-envelopes))
        '(deny "record only; no network"))
      (add-hook! 'ai-transport-before-hook 'ai-fixture-remote-observer))`)).error, undefined);
    const protectedSource = await form(`(guard (e (else (condition/report-string e)))
      (ai-region (current-buffer) (point-min) (point-max)))`, secret);
    assert.match(protectedSource.value, /secret|protected|refus/i);
    assert.equal((await run(denied)).value, '#t');
    assert.match((await status()).value, /deny|refus/i);
    assert.equal((await run(allowed, 'Typed',
      `(list (lambda (ms scope) (cons (ai-message 'user "Derived without source") ms)))`)).value, '#t');
    assert.match((await status()).value, /source|refus|typed/i);
    const fromHistory = await form(`(let ((s (ai-session "History fixture" #f #f)))
      (ai-append! s 'message (ai-message 'user "Old typed text is now private history"))
      (let ((job (ai-start "History disclosure" (lambda (cancel)
        (ai-collect (ai-request (ai-history s) '() ${backend} '() cancel)
                    (ai-destination 'value #f))) s)))
        (assq-ref (job-wait job) 'reason)))`);
    assert.equal(fromHistory.value, 'error', JSON.stringify(fromHistory.error));
    assert.equal((await form('disclosure-envelopes')).value, '()');

    for (const outcome of ['denied', 'stale', 'approved']) {
      assert.equal((await run(allowed)).value, '#t');
      const completion = status();
      const handoff = await Promise.race([
        completion.then(reply => ({ error: reply.error ?? reply.value })),
        c.next(m => m.t === 'msg' && m.text.startsWith('AI disclosure ready:')),
      ]);
      assert.equal(handoff.error, undefined, `The request finished before approval: ${JSON.stringify(handoff.error)}`);
      const wrongFrame = await other.form(`(guard (e (else (condition/report-string e))) (%ai-review-disclosure))`);
      assert.match(wrongFrame.value, /No pending/);
      assert.equal((await form('disclosure-envelopes')).value, '()');
      const rid = c.newRid();
      c.send({ t: 'call', cmd: 'ai-review-disclosure', rid, ctx: {} });
      const ask = await c.next(m => m.t === 'ask' && m.rid === rid);
      assert.equal(ask.kind, 'ai-disclosure');
      assert.ok(ask.preview.includes('https://model.invalid/chat'));
      assert.ok(ask.preview.includes('allowed.txt'));
      assert.doesNotMatch(ask.preview, /redact-me|selection/);
      if (outcome === 'stale') await form(`(begin (goto-char (point-max)) (insert "!"))`);
      c.send({ t: 'answer', rid, value: { review: true, approved: outcome !== 'denied' } });
      const completed = await completion;
      assert.match(completed.value, /^\(error /, JSON.stringify(completed.error));
      if (outcome !== 'approved') assert.equal((await form('disclosure-envelopes')).value, '()');
    }
    const audited = await form('disclosure-envelopes');
    assert.ok(audited.value.includes('"https://model.invalid/chat" send'));
    assert.ok(audited.value.includes('source-ids'));
    assert.doesNotMatch(audited.value, /redact-me|allowed\.txt|selection/);
    assert.equal(requests, before);
  } finally {
    await form(`(remove-hook! 'ai-transport-before-hook 'ai-fixture-remote-observer)`);
    c.close(); other.close();
  }
});

test('the session journal survives detached values, replay, compaction and a failed sink', async () => {
  const c = new EditClient(dir.cfg.socket);
  await c.connect(); await c.hello();
  try {
    const result = await c.form(`(begin
      (define journal '())
      (define accept-entry #t)
      (define (session-sink e) (and accept-entry (set! journal (cons e journal)) #t))
      (define (summary-hook s cut summary) (string-append summary "!"))
      (define (session-start s) (set! session-events (cons 'start session-events)))
      (define (session-end s why) (set! session-events (cons why session-events)))
      (define session-events '())
      (add-hook! 'ai-compact-hook 'summary-hook)
      (add-hook! 'ai-session-start-hook 'session-start)
      (add-hook! 'ai-session-end-hook 'session-end)
      (define log-session (ai-session "Journal" #f session-sink))
      (define first (ai-message 'user "original"))
      (define first-entry (ai-append! log-session 'message first))
      (set-cdr! (assq 'text first) "changed outside the log")
      (define failed (ai-append! log-session 'reply '((text . "partial reply") (reason . error))))
      (define final (ai-append! log-session 'reply '((text . "final reply") (reason . done))))
      (define child (ai-session "Branch" first-entry #f))
      (define child-empty (null? (ai-history child)))
      (define child-entry (ai-append! child 'message (ai-message 'user "alternate")))
      (ai-compact! log-session failed "Summary")
      (define replayed (ai-session-replay "Replay" (reverse journal)))
      (set! accept-entry #f)
      (list child-empty (equal? (assq-ref child-entry 'parent) (assq-ref first-entry 'id))
            (assq-ref (assq-ref (car (ai-session-entries log-session)) 'data) 'text)
            (length (ai-session-entries log-session))
            (map (lambda (m) (assq-ref m 'text)) (ai-history replayed))))`);
    assert.equal(result.value, '(#t #t "original" 4 ("Summary!" "final reply"))', JSON.stringify(result.error));
    const reject = await c.form(`(ai-append! log-session 'message (ai-message 'user "must not commit"))`);
    assert.match(reject.error?.report ?? '', /persistence failed/);
    const closed = await c.form(`(begin (ai-session-close! log-session 'finished)
      (list (length (ai-session-entries log-session)) (reverse session-events)))`);
    assert.equal(closed.value, '(4 (start start start finished))', JSON.stringify(closed.error));
  } finally {
    await c.form(`(begin (remove-hook! 'ai-compact-hook 'summary-hook)
      (remove-hook! 'ai-session-start-hook 'session-start) (remove-hook! 'ai-session-end-hook 'session-end))`);
    c.close();
  }
});

test('a turn sent from a frame that then closes still reaches its note, and no other frame receives it', { timeout: 10000 }, async () => {
  const a = new EditClient(dir.cfg.socket, { kind: 'frame' }), b = new EditClient(dir.cfg.socket, { kind: 'frame' });
  await a.connect(); await a.hello(); await b.connect(); await b.hello();
  try {
    assert.equal((await a.form(`(begin
      (ai-register-backend! (ai-backend "Gated chat fixture" 'anthropic "${origin}/ai-fixture-chat-gate" "fixture" #f '()))
      (set! ai-chat-backend "Gated chat fixture"))`)).error, undefined);
    const id = note('gated.md', 'gated prompt');
    await a.open(id);
    const sent = await a.request({ t: 'call', cmd: 'ai-chat', args: [], buf: id, ctx: { point: 13 } });
    assert.equal(sent.error, undefined, JSON.stringify(sent.error));
    await gateReached.promise;
    a.close();
    gateRelease.resolve();
    // The editor owner, not a frame, holds the note: the turn finished there with the frame gone.
    const owner = new EditClient(dir.cfg.socket);
    await owner.connect(); await owner.hello();
    let text = '';
    for (let t0 = Date.now(); !/Hello/.test(text) && Date.now() - t0 < 8000; await sleep(20))
      text = JSON.parse((await owner.request({ t: 'call', form: '(buffer-string)', buf: id, ctx: {} })).value ?? '""');
    owner.close();
    assert.equal(text, 'gated prompt\n\nHello');
    await sleep(50);
    assert.deepEqual(b.queue.filter(m => m.buf === id), [], 'the other frame received nothing of the note');
  } finally {
    a.close(); b.close();
    const c = new EditClient(dir.cfg.socket);
    await c.connect(); await c.hello(); await c.form('(set! ai-chat-backend "anthropic")'); c.close();
  }
});

test('closing a session cancels its active and queued turns without logging partial output', { timeout: 8000 }, async () => {
  const c = new EditClient(dir.cfg.socket);
  await c.connect(); await c.hello();
  try {
    const created = await c.form(`(begin
      (define closing-session (ai-session "Closing fixture" #f #f))
      (define closing-backend (ai-backend "Closing fixture" 'anthropic "${origin}/ai-fixture-chat-stall" "fixture" #f '()))
      (define (closing-turn text)
        (ai-start text (lambda (cancel)
          (ai-run-turn closing-session (ai-message 'user text) '() closing-backend '() #f (ai-destination 'value #f) cancel))
          closing-session))
      (define closing-active (closing-turn "active"))
      (define closing-queued (closing-turn "queued"))
      (job? closing-active))`);
    assert.equal(created.value, '#t', JSON.stringify(created.error));
    await chatStalled.promise;
    const closed = await c.form(`(begin
      (ai-session-close! closing-session)
      (list (job-status closing-active) (job-status closing-queued)
            (map (lambda (m) (assq-ref m 'text)) (ai-history closing-session))
            (length (ai-session-entries closing-session))))`);
    assert.equal(closed.value, '(cancelled cancelled ("active") 1)', JSON.stringify(closed.error));
    await chatStreamClosed.promise;
  } finally { c.close(); }
});
