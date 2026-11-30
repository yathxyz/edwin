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
const stalled = Promise.withResolvers<void>(), streamClosed = Promise.withResolvers<void>();
let openAIProviderCalls = 0;
let openAIInput: unknown, cutInput: unknown;
const sse = (x: unknown) => `data: ${JSON.stringify(x)}\n\n`;
const provider = http.createServer((req, res) => {
  let body = ''; req.setEncoding('utf8'); req.on('data', d => { body += d; });
  req.on('end', () => {
    requests++;
    const input = JSON.parse(body), model: string = input.model;
    lastRequest = { path: req.url!, model };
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
    if (req.url === '/ai-fixture-stall') {
      res.on('close', () => streamClosed.resolve()); stalled.resolve();
      return;
    }
    if (req.url === '/ai-fixture-cut') { cutInput = input; res.end(); return; }
    ev('content_block_stop', { index: 0 });
    ev('message_delta', { delta: { stop_reason: req.url === '/ai-fixture-length' ? 'max_tokens' : 'end_turn' }, usage: { output_tokens: 2 } });
    ev('message_stop', {}); res.end();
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
  for (const n of names) sources[n + '.scm'] = fs.readFileSync(path.join(EDWIN, 'scm', n + '.scm'), 'utf8');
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
  for (const f of ['markdown', 'babel', 'pi', 'gptel']) assert.equal(L.truthy(L.evalText(`(featurep '${f})`)), true, `(provide '${f})`);
  for (const c of ['pi', 'pi-send', 'pi-abort', 'pi-model', 'gptel-send', 'gptel-abort', 'model-usage']) assert.ok(L.isCommand(L.intern(c)), `M-x ${c}`);
  for (const c of ['pi-send', 'pi-abort', 'gptel-send', 'gptel-abort', 'model-usage']) assert.equal(L.evalText(`(command-where '${c})`).name, 'server', c);
});

test('C-c RET in a markdown note sends the chat to a pi agent in edwind, and C-c C-u lists unlinked mentions', async () => {
  const b = await visit(note('pi/t.md', '## You\n\nhello\n'));
  assert.equal(bound('C-c RET', b), 'pi-send'); assert.equal(bound('C-c C-m', b), 'pi-send', 'C-c C-m is C-c RET');
  assert.equal(bound('C-c C-k', b), 'pi-abort'); assert.equal(bound('C-c C-u', b), 'markdown-unlinked-mentions');
  const before = requests;
  await keys('C-c RET');
  await until(() => /## pi\n\nHello[\s\S]*## You\n\n$/.test(b.text), 'the answer in the chat');
  assert.equal(requests, before + 1);
});

test('M-x pi visits the chat note of the default session', async () => {
  await Ed.runCommand(L.intern('pi')); await Ed.whenIdle();
  await until(() => sync.buffers.get('pi/chat.md'), 'pi/chat.md');
  const b = sync.buffers.get('pi/chat.md');
  /* Point is under the heading: normal state keeps it on the last line, not past the final newline. */
  await until(() => b.text === '## You\n\n' && b.pt >= 7, `the first heading, with point under it; the note is ${JSON.stringify(b.text)} and point ${b.pt}`);
});

test('SPC g j, C-c i and Org\'s C-c RET run gptel-send in edwind: the answer streams in after the text', async () => {
  const md = await visit(note('plain.md', 'Say hello.\n'));
  let before = requests;
  await keys('SPC g j');
  await until(() => md.text.includes('Hello'), 'the answer after SPC g j');
  assert.equal(requests, before + 1);

  const md2 = await visit(note('insert.md', 'Say hello again.'));
  before = requests;
  await keys('A C-c i');
  await until(() => md2.text.includes('Hello'), 'the answer after C-c i');
  assert.equal(requests, before + 1);
  await keys('ESC');

  const org = await visit(note('o.org', '* Ask\nSay hello.\n'));
  assert.equal(bound('C-c RET', org), 'gptel-send'); assert.equal(bound('C-c C-k', org), 'gptel-abort');
  before = requests;
  await keys('C-c RET');
  await until(() => org.text.includes('Hello'), 'the answer after C-c RET in Org');
  assert.equal(requests, before + 1);
  assert.doesNotMatch(messages(), /published artifact|server-only/);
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
      (gptel-backends))`);
    assert.equal(replaced.value, '("anthropic")');
    assert.equal(requests, before);

    const b = await visit(note('registered.org', '* Ask\nUse the registered backend.\n'));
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
    const legacy = await c.form(`(assq-ref (ai-backend-info
      (gptel-make-openai "legacy" :host "${origin}/proxy" :endpoint "/old" :models '("m")))
      'endpoint)`);
    assert.equal(legacy.value, `"${origin}/old"`, 'edwind still resolves legacy :endpoint as a URL reference');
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

    for (const stale of [true, false]) {
      const launched = await evaluate(fixture('/ai-fixture-rewrite', 'Replace the selected wording.'));
      assert.equal(launched.value, '#t', JSON.stringify(launched.error));
      await client.next(m => m.t === 'msg' && m.text.startsWith('AI rewrite ready:'));
      const rid = client.newRid();
      client.send({ t: 'call', cmd: 'ai-review-rewrite', rid, buf: 'rewrite-review.txt', ctx: {} });
      const prompt = await client.next(m => m.t === 'ask' && m.rid === rid);
      assert.equal(prompt.kind, 'ai-rewrite');
      assert.match(prompt.preview, /- old wording\n[\s\S]*\+ Hello/);
      assert.equal(b.text, 'old wording\nrest\n');
      if (stale) {
        await evaluate('(begin (goto-char (point-max)) (insert "!") (delete-region (- (point-max) 1) (point-max)))');
      }
      client.send({ t: 'answer', rid, value: { review: true, approved: true } });
      const result = await evaluate("(assq-ref (job-wait review-job) 'applied)");
      if (stale) {
        assert.match(result.error?.report ?? '', /buffer changed/);
        assert.equal((await evaluate('(buffer-string)')).value, '"old wording\\nrest\\n"');
      } else {
        assert.equal(result.value, '#t', JSON.stringify(result.error));
        assert.equal((await evaluate('(buffer-string)')).value, '"Hello\\nrest\\n"');
      }
    }
  } finally { client.close(); }
});

test('chat destinations append deltas without reading chat text as input; missing stops stay errors', { timeout: 8000 }, async () => {
  const c = new EditClient(dir.cfg.socket);
  await c.connect(); await c.hello();
  try {
    const result = await c.form(`(begin
      (define view (get-buffer-create "*AI fixture view*"))
      (with-current-buffer view (insert "Do not send this transcript."))
      (define chat (ai-start "Chat view" (lambda (cancel)
        (ai-collect (ai-request (list (ai-message 'user "Only this prompt")) '()
          (ai-backend "Local fixture" 'anthropic "${origin}/ai-fixture-cut" "fixture" #f '()) '() cancel)
          (ai-destination 'chat view)))))
      (let ((reply (job-wait chat)))
        (list (assq-ref reply 'text) (assq-ref reply 'reason) (not (assq-ref reply 'condition))
              (with-current-buffer view (buffer-string)))))`);
    assert.equal(result.error, undefined, JSON.stringify(result.error));
    assert.equal(result.value, '("Hello" error #f "Do not send this transcript.\\n\\nAssistant (Local fixture):\\nHello")');
    assert.match(JSON.stringify(cutInput), /Only this prompt/);
    assert.doesNotMatch(JSON.stringify(cutInput), /Do not send/);
  } finally { c.close(); }
});
