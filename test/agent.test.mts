// Legacy pi against edwind, a loopback provider and a recorded remote transport:
// exact reviews, persistence, file disclosure and request boundaries.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AddressInfo } from 'node:net';
import { EDWIN, makeDir, startEdwind, stopEdwind, EditClient } from './edit-client.mts';
import type { Msg, TestDir, EdwindChild } from './edit-client.mts';

const body = (req: http.IncomingMessage) => new Promise<string>(r => { let s = ''; req.setEncoding('utf8'); req.on('data', d => { s += d; }); req.on('end', () => r(s)); });
const textOf = (c: unknown): string => typeof c === 'string' ? c : Array.isArray(c) ? c.map((p: Msg) => p.text ?? (typeof p.content === 'string' ? p.content : textOf(p.content)) ?? '').join('') : '';

/* The provider: the Messages API (tool_use when asked to rename, then text naming the tool result) and chat
   completions (always "Local", recording what it was sent). */
const seen: { path: string; body: Msg }[] = [];
let target = '';
const imageForm = '(define (agent-fixed) 42)';
const imageCode = '; ' + 'review prefix '.repeat(90) + '\n' + imageForm;
const oversizedCode = '; ' + 'x'.repeat(20_000) + '\n(define agent-oversized #t)';
let hold: { seen: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | null = null;
const server = http.createServer(async (req, res) => {
  const b = JSON.parse(await body(req) || '{}'); seen.push({ path: req.url!, body: b });
  if (req.url!.startsWith('/v1/chat/completions')) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const ev = (o: unknown) => res.write('data: ' + JSON.stringify(o) + '\n\n');
    ev({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Local' } }] });
    ev({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 1 } });
    res.write('data: [DONE]\n\n'); return res.end();
  }
  const last = b.messages[b.messages.length - 1];
  const result = Array.isArray(last.content) ? last.content.find((p: Msg) => p.type === 'tool_result') : null;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const ev = (type: string, o: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`);
  ev('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: b.model, content: [], stop_reason: null, usage: { input_tokens: 9, output_tokens: 0 } } });
  /* A prompt that names a scripted tool call gets it (once: the next request carries its result). */
  const ask = textOf(last.content);
  if (hold && /snapshot fixture/.test(ask)) {
    hold.seen.resolve();
    await hold.release.promise;
  }
  const call = result ? null
    : /rename/.test(ask) ? { name: 'edit_buffer', input: { name: target, old: 'Now', new: 'Later' } }
    : /read a target/.test(ask) ? { name: 'read_buffer', input: { name: target } }
    : /snapshot fixture/.test(ask) ? { name: 'snapshot_fixture', input: { text: 'exact argument' } }
    : /oversized image/.test(ask) ? { name: 'image_define', input: { code: oversizedCode } }
    : /truncated image/.test(ask) ? { name: 'image_define', input: { code: '(define agent-truncated #t)' } }
    : /rewritten code/.test(ask) ? { name: 'eval_scheme', input: { code: '(define agent-original #t)' } }
    : /patch the image/.test(ask) ? { name: 'image_define', input: { code: imageCode } }
    : /checkpoint the image/.test(ask) ? { name: 'image_checkpoint', input: { label: 'pi-checkpoint-fixture' } }
    : /describe it/.test(ask) ? { name: 'describe', input: { name: 'image-log' } }
    : null;
  if (call && b.tools && b.tools.some((t: Msg) => t.name === call.name)) {
    ev('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_' + seen.length, name: call.name, input: {} } });
    ev('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input) } });
    ev('content_block_stop', { index: 0 });
    ev('message_delta', { delta: { stop_reason: /truncated image/.test(ask) ? 'max_tokens' : 'tool_use' }, usage: { output_tokens: 5 } });
  } else {
    const say = result ? `Done: ${textOf(result.content)}` : 'Hello';
    ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    for (const part of [say.slice(0, 3), say.slice(3)]) ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: part } });
    ev('content_block_stop', { index: 0 });
    ev('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } });
  }
  ev('message_stop', {}); res.end();
});

let dir: TestDir, child: EdwindChild, origin: string, trace: string;
before(async () => {
  origin = await new Promise<string>(r => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
  dir = makeDir();
  trace = path.join(dir.root, 'recorded-pi.jsonl');
  fs.writeFileSync(trace, '');
  const fixture = pathToFileURL(path.join(dir.root, 'recorded-pi.mjs'));
  const q = JSON.stringify;
  fs.writeFileSync(fixture, `
    import fs from 'node:fs';
    import { Models } from ${q(pathToFileURL(path.join(EDWIN, 'server/models.mts')).href)};
    const remote = b => b && new URL(b.endpoint).hostname === 'model.invalid';
    const usable = Models.prototype.usable;
    Models.prototype.usable = function (b) { return remote(b) || usable.call(this, b); };
    const stream = Models.prototype.agentStream;
    Models.prototype.agentStream = function (b, caller, recheck) {
      if (!remote(b)) return stream.call(this, b, caller, recheck);
      return async (model, context) => {
        recheck();
        fs.appendFileSync(${q(trace)}, JSON.stringify(context) + '\\n');
        const delta = 'Recorded remote reply';
        const partial = {
          role: 'assistant', content: [{ type: 'text', text: delta }], model: model.id, api: model.api,
          provider: model.provider, usage: { input: 0, output: 0 }, stopReason: 'stop', timestamp: Date.now(),
        };
        return { async *[Symbol.asyncIterator]() {
          yield { type: 'start', partial };
          yield { type: 'text_delta', partial, delta };
          yield { type: 'done', reason: 'stop', message: partial };
        }, result: async () => partial };
      };
    };
    const fetchLocal = globalThis.fetch;
    globalThis.fetch = (url, ...rest) => {
      if (new URL(url).origin !== ${q(origin)}) throw new Error('Test only permits its loopback provider');
      return fetchLocal(url, ...rest);
    };
  `);
  fs.mkdirSync(path.join(dir.dirs.notes, 'pi'), { recursive: true });
  /* init.scm runs before the agent module: its tools wait for it, and one of them replaces a built-in. */
  fs.writeFileSync(path.join(dir.dirs.config, 'init.scm'), `(define-pi-tool 'today "The date." '() (lambda (args) "2026-11-09"))
(define-pi-tool 'list_buffers "Mine." '() (lambda (args) "mine"))
`);
  child = await startEdwind(dir, { env: { CREDENTIALS_DIRECTORY: undefined, NODE_OPTIONS: `--import=${fixture.href}` } });
  const w = await client();
  await evalIn(w, `(begin
    (gptel-make-anthropic "pi-fixture" :host ${q(origin)} :models '("tier-default"))
    (set! gptel-backend "pi-fixture"))`);
  w.close();
});
after(async () => {
  await stopEdwind(child);
  await new Promise<void>(r => server.close(() => r()));
  fs.rmSync(dir.root, { recursive: true, force: true });
});
const client = async (kind = 'cli') => { const c = new EditClient(dir.cfg.socket, { kind }); await c.connect(); assert.equal((await c.hello()).t, 'welcome'); return c; };
const evalIn = async (c: EditClient, form: string, buf?: string) => { const m: Msg = { t: 'call', form, ctx: {} }; if (buf) m.buf = buf; const r = await c.request(m); assert.equal(r.error, undefined, JSON.stringify(r.error)); return r.value; };
const textIn = async (c: EditClient, buf: string) => JSON.parse(await evalIn(c, '(buffer-string)', buf));
async function until(c: EditClient, buf: string, pred: (t: string) => boolean, what: string) {
  const opened = await c.open(buf);
  assert.equal(opened.error, null);
  let text = opened.text ?? '';
  while (!pred(text)) {
    try { await c.next(m => m.t === 'edits' && m.buf === buf); }
    catch { assert.fail(`No redraw for ${what}; the buffer is:\n${text}`); }
    text = await textIn(c, buf);
  }
  return text;
}
const append = (c: EditClient, chat: string, text: string) => evalIn(c, `(begin (goto-char (point-max)) (insert ${JSON.stringify(text)}))`, chat);
const ready = (c: EditClient, kind: 'tool' | 'disclosure' = 'tool') =>
  c.next(m => m.t === 'msg' && m.text.startsWith(`AI ${kind} ready:`));
async function beginReview(c: EditClient, chat: string, kind: 'tool' | 'disclosure' = 'tool') {
  const rid = c.newRid();
  c.send({ t: 'call', cmd: kind === 'tool' ? 'pi-send' : 'ai-review-disclosure', rid, ctx: {}, buf: chat });
  const ask = await c.next(m => m.t === 'ask' && m.rid === rid);
  assert.equal(ask.kind, `ai-${kind}`);
  return ask;
}
async function answer(c: EditClient, ask: Msg, approved: boolean) {
  c.send({ t: 'answer', rid: ask.rid, value: { review: true, approved } });
  const r = await c.next(m => m.rid === ask.rid && (m.t === 'result' || m.t === 'error'));
  assert.equal(r.error, undefined, JSON.stringify(r.error));
}
const completed = (c: EditClient, chat: string, pattern: RegExp) =>
  until(c, chat, t => pattern.test(t) && t.endsWith('## You\n\n'), `pi completion matching ${pattern}`);
const records = (): Msg[] => fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
const backend = (name: string, endpoint: string, allow = '', deny = '') => `(ai-register-backend!
  (ai-backend ${JSON.stringify(name)} 'anthropic ${JSON.stringify(endpoint)} "tier-default" #f
    '(((project . ${JSON.stringify(dir.dirs.notes)}) (allow ${allow}) (deny ${deny})))))`;
async function send(c: EditClient, chat: string) {
  const r = await c.call('pi-send', [], {}, chat);
  assert.equal(r.error, undefined, JSON.stringify(r.error));
}
async function switchTo(c: EditClient, chat: string, name: string) {
  const r = await c.call('pi-model', [name, ''], {}, chat);
  assert.equal(r.error, undefined, JSON.stringify(r.error));
}

test('pi tool reviews belong to the initiating frame, and loopback can carry the tool conversation across providers', async t => {
  fs.writeFileSync(path.join(dir.dirs.notes, 'todo.md'), 'Now: write tests\n');
  fs.writeFileSync(path.join(dir.dirs.notes, 'pi', 't.md'), '## You\n\nrename it\n');
  const f = await client('frame'), w = await client();
  t.after(() => { f.close(); w.close(); });
  const chat = 'pi/t.md';
  await f.open(chat); await f.open('todo.md');
  target = JSON.parse(await evalIn(w, '(buffer-name)', 'todo.md'));
  assert.ok((await evalIn(w, '(%pi-tools)')).includes('edit_buffer'));

  /* C-c RET opens the exact shared review, but another frame on the same connection cannot. */
  let r = await f.request({ t: 'call', cmd: 'pi-send', args: [], ctx: {}, buf: chat });
  assert.equal(r.error, undefined, JSON.stringify(r.error)); assert.match(r.msg || '', /asking pi-fixture/);
  await ready(f);
  const wrong = await f.request({ t: 'call', frame: 2, buf: chat,
    form: `(guard (e (else (condition/report-string e))) (pi-send))` });
  assert.match(wrong.value, /running/);
  const ask = await beginReview(f, chat);
  assert.match(ask.preview, /"old": "Now"/); assert.match(ask.preview, /"new": "Later"/);
  assert.equal(await textIn(w, 'todo.md'), 'Now: write tests\n', 'nothing is edited before the yes');
  await answer(f, ask, true);
  let text = await completed(w, chat, /Done: Replaced/);
  assert.equal(await textIn(w, 'todo.md'), 'Later: write tests\n');
  assert.match(text, /> tool `edit_buffer`/); assert.match(text, /Done: Replaced 3 characters with 5\./);
  const session = JSON.parse(await evalIn(w, '(pi--session-name (current-buffer))', chat));
  const writers = (await w.call('list-writers', [], {}, 'todo.md')).value;
  assert.ok(writers.some((b: Msg) => b.kind === 'agent' && b.agent === `pi:${session}`), JSON.stringify(writers));
  /* The tool came with its exact JSON Schema; Scheme execution tools are not advertised by default. */
  const toolReq = seen.find(s => s.path.startsWith('/v1/messages') && s.body.tools)!;
  const edit = toolReq.body.tools.find((t: Msg) => t.name === 'edit_buffer');
  assert.deepEqual(edit.input_schema.required, ['name', 'old', 'new']);
  assert.ok(!toolReq.body.tools.some((t: Msg) => ['eval_scheme', 'image_define'].includes(t.name)));

  /* A no: the model hears the refusal, the note stays as it was. */
  await evalIn(w, '(begin (goto-char (point-max)) (insert "rename it again\\n"))', chat);
  await f.request({ t: 'call', cmd: 'pi-send', args: [], ctx: {}, buf: chat });
  await ready(f);
  r = await f.request({ t: 'call', cmd: 'pi-abort', args: [], ctx: {}, buf: chat });
  assert.equal(r.error, undefined, JSON.stringify(r.error));
  text = await until(w, chat, t => (t.match(/## You\n/g) || []).length === 3, 'the answer to the no');
  assert.match(text, /Done: .*declined/);
  assert.equal(await textIn(w, 'todo.md'), 'Later: write tests\n');

  /* Saved: the conversation is in stateDir/pi, mode 0600. */
  const saved = path.join(dir.dirs.state, 'pi', session + '.json');
  const st = fs.statSync(saved); assert.equal(st.mode & 0o777, 0o600);
  const conv = JSON.parse(fs.readFileSync(saved, 'utf8'));
  assert.equal(conv.backend, 'pi-fixture'); assert.ok(conv.messages.length >= 8, String(conv.messages.length));

  /* Another backend mid-session: chat completions gets the whole conversation, tool calls included. */
  await evalIn(w, `(gptel-make-openai "local" :host "${origin}" :models (quote ("m1")) :tiers (quote ((default . "m1"))))`);
  r = await f.request({ t: 'call', cmd: 'pi-model', args: ['local', ''], ctx: {}, buf: chat });
  assert.equal(r.error, undefined, JSON.stringify(r.error));
  await evalIn(w, '(begin (goto-char (point-max)) (insert "and now?\\n"))', chat);
  await f.request({ t: 'call', cmd: 'pi-send', args: [], ctx: {}, buf: chat });
  text = await completed(w, chat, /Local/);
  const oai = seen.filter(s => s.path.startsWith('/v1/chat/completions')).pop()!;
  assert.equal(oai.body.model, 'm1');
  const roles = oai.body.messages.map((m: Msg) => m.role);
  assert.ok(roles.includes('tool') && roles.includes('assistant') && roles[0] === 'system', JSON.stringify(roles));

  await evalIn(w, backend('blocked-replay', `${origin}/v1/messages`, '', '"todo.md"'));
  await switchTo(f, chat, 'blocked-replay');
  await append(w, chat, 'Do not replay a newly denied tool result\n');
  const beforeBlockedReplay = seen.length;
  await send(f, chat);
  await completed(w, chat, /> error:[^\n]*denied by backend rules/);
  assert.equal(seen.length, beforeBlockedReplay);

  await evalIn(w, backend('remote-switch', 'https://model.invalid/v1/messages', '"pi/t.md"'));
  await switchTo(f, chat, 'remote-switch');
  await append(w, chat, 'Only this turn after switching\n');
  const priorRecords = records().length;
  await send(f, chat);
  await ready(f, 'disclosure');
  await answer(f, await beginReview(f, chat, 'disclosure'), true);
  await completed(w, chat, /Recorded remote reply/);
  assert.deepEqual(records().slice(priorRecords).map(r => r.messages.map(({ role, content }: Msg) => ({ role, content }))),
    [[{ role: 'user', content: '\nOnly this turn after switching\n' }]]);
});

test('pi-send needs text; steering and aborting need a run; a session name is checked', async () => {
  const w = await client();
  fs.writeFileSync(path.join(dir.dirs.notes, 'empty.md'), '## You\n\n');
  await w.open('empty.md');
  let r = await w.request({ t: 'call', cmd: 'pi-send', args: [], ctx: {}, buf: 'empty.md' });
  assert.equal(r.error.condition, 'user-error'); assert.match(r.error.report, /nothing to send/);
  r = await w.request({ t: 'call', cmd: 'pi-steer', args: ['x'], ctx: {}, buf: 'empty.md' });
  assert.equal(r.error.condition, 'user-error');
  r = await w.request({ t: 'call', cmd: 'pi-abort', args: [], ctx: {}, buf: 'empty.md' });
  assert.equal(r.msg, 'pi: nothing is running here');
  r = await w.request({ t: 'call', form: '(%pi-session "../x")', ctx: {} });
  assert.equal(r.error.condition, 'user-error');
  assert.match(await evalIn(w, '(%pi-tools)'), /"today"/);
  assert.doesNotMatch(await evalIn(w, '(%pi-tools)'), /eval_scheme|image_define/);
  r = await w.request({ t: 'call', form: '(begin (define-pi-tool (quote bad) "x" (quote ((a list "y"))) (lambda (a) "")) #t)', ctx: {} });
  assert.equal(r.error.condition, 'user-error');
  w.close();
});

test('pi code tools require an exact opt-in and complete reviewed code; checkpoint is gated too', async t => {
  fs.writeFileSync(path.join(dir.dirs.notes, 'pi', 'img.md'), '## You\n\ndescribe it\n');
  const f = await client('frame'), w = await client();
  t.after(async () => {
    try { await evalIn(w, '(set! ai-allow-model-scheme #f)'); }
    finally { f.close(); w.close(); }
  });
  const chat = 'pi/img.md';
  await f.open(chat);
  await send(f, chat);
  const text = await completed(w, chat, /Done:/);
  assert.match(text, /image-log is a procedure/); assert.match(text, /Defined at edwin\/scm\/emacs\.scm:\d+/); assert.match(text, /Source:\n\d+: \(define-command \(image-log\)/);

  await evalIn(w, "(set! ai-allow-model-scheme 'not-true)");
  assert.doesNotMatch(await evalIn(w, '(%pi-tools)'), /eval_scheme|image_define/);
  await append(w, chat, 'patch the image\n');
  await send(f, chat);
  await completed(w, chat, /Hello/);
  assert.equal(await evalIn(w, "(bound? 'agent-fixed)"), '#f');

  await evalIn(w, '(set! ai-allow-model-scheme #t)');
  assert.match(await evalIn(w, '(%pi-tools)'), /eval_scheme[\s\S]*image_define/);
  await append(w, chat, 'patch the image\n');
  await send(f, chat);
  await ready(f);
  const ask = await beginReview(f, chat);
  assert.match(ask.preview, /image_define/);
  assert.ok(ask.preview.includes(JSON.stringify(imageCode)), 'the entire code including its final form is in the review');
  assert.equal(await evalIn(w, "(bound? 'agent-fixed)"), '#f', 'nothing is defined before the yes');
  await answer(f, ask, true);
  await completed(w, chat, /Logged as image generation/);
  assert.equal(await evalIn(w, '(agent-fixed)'), '42');
  const session = JSON.parse(await evalIn(w, '(pi--session-name (current-buffer))', chat));
  const last = (await w.call('image-entries')).value.pop();
  assert.equal(last.form, imageForm);
  assert.deepEqual(last.by, { kind: 'agent', agent: `pi:${session}` }); assert.equal(last.origin, `pi:${session}`);
  await f.next(m => m.t === 'image' && m.forms.includes(imageForm));
  await f.next(m => m.t === 'msg' && new RegExp(`Image changed by pi:${session}: agent-fixed`).test(m.text));

  await append(w, chat, 'oversized image\n');
  await send(f, chat);
  await completed(w, chat, /(?:review|preview|size|large|unavailable)/i);
  assert.equal(await evalIn(w, "(bound? 'agent-oversized)"), '#f');
  assert.ok(!f.queue.some(m => m.t === 'msg' && m.text.startsWith('AI tool ready:')));

  await append(w, chat, 'truncated image\n');
  await send(f, chat);
  await completed(w, chat, /Done: .*truncated/);
  assert.equal(await evalIn(w, "(bound? 'agent-truncated)"), '#f');
  assert.ok(!f.queue.some(m => m.t === 'msg' && m.text.startsWith('AI tool ready:')));

  await evalIn(w, `(begin
    (define (pi-rewrite-code tool args scope)
      (if (equal? (ai-tool-name tool) "eval_scheme") '((code . "(define agent-rewritten #t)")) #f))
    (add-hook! 'ai-before-tool-hook 'pi-rewrite-code))`);
  try {
    await append(w, chat, 'rewritten code\n');
    await send(f, chat);
    await completed(w, chat, /Tool effect could not be prepared/);
    assert.equal(await evalIn(w, "(or (bound? 'agent-original) (bound? 'agent-rewritten))"), '#f');
    assert.ok(!f.queue.some(m => m.t === 'msg' && m.text.startsWith('AI tool ready:')));
  } finally {
    await evalIn(w, "(remove-hook! 'ai-before-tool-hook 'pi-rewrite-code)");
  }

  for (const approved of [false, true]) {
    await append(w, chat, 'checkpoint the image\n');
    await send(f, chat);
    await ready(f);
    const checkpoint = await beginReview(f, chat);
    assert.match(checkpoint.preview, /image_checkpoint[\s\S]*pi-checkpoint-fixture/);
    const made = async () => (await w.call('image-generations')).value.some((g: Msg) => g.label === 'pi-checkpoint-fixture');
    assert.equal(await made(), false);
    await answer(f, checkpoint, approved);
    await completed(w, chat, approved ? /Done: Generation / : /Done: .*declined/);
    assert.equal(await made(), approved);
  }
});

test('registry changes during a pi run do not switch the approval policy or the snapshotted procedure', { timeout: 15_000 }, async t => {
  const f = await client('frame'), w = await client(), chat = 'pi/tool-snapshot.md';
  const gate = hold = { seen: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
  t.after(() => { gate.release.resolve(); hold = null; f.close(); w.close(); });
  fs.writeFileSync(path.join(dir.dirs.notes, chat), '## You\n\nsnapshot fixture\n');
  await f.open(chat);
  await evalIn(w, `(begin (define snapshot-effect #f)
    (define-pi-tool 'snapshot_fixture "Original registration" '((text string "Exact text"))
      (lambda (args) (set! snapshot-effect (assq-ref args 'text)) "Old procedure") ':confirm #t))`);
  await send(f, chat);
  await gate.seen.promise;
  await evalIn(w, `(define-pi-tool 'snapshot_fixture "Replacement registration" '((text string "Exact text"))
    (lambda (args) (set! snapshot-effect "replacement") "New procedure"))`);
  gate.release.resolve();
  await ready(f);
  const ask = await beginReview(f, chat);
  assert.match(ask.preview, /Original registration[\s\S]*"text": "exact argument"/);
  assert.doesNotMatch(ask.preview, /Replacement registration/);
  assert.equal(await evalIn(w, 'snapshot-effect'), '#f');
  await answer(f, ask, true);
  await completed(w, chat, /Done: Old procedure/);
  assert.equal(await evalIn(w, 'snapshot-effect'), '"exact argument"');
});

test('a denied loopback file stays private and its error goes through another guarded model round', async t => {
  const f = await client('frame'), w = await client(), chat = 'pi/local-deny.md';
  t.after(async () => {
    try { await evalIn(w, "(remove-hook! 'ai-transport-before-hook 'pi-count-send)"); }
    finally { f.close(); w.close(); }
  });
  fs.writeFileSync(path.join(dir.dirs.notes, chat), '## You\n\nread a target\n');
  fs.writeFileSync(path.join(dir.dirs.notes, 'denied.md'), 'Never read this synthetic note');
  await f.open(chat); await f.open('denied.md');
  target = JSON.parse(await evalIn(w, '(buffer-name)', 'denied.md'));
  await evalIn(w, backend('local-deny', `${origin}/v1/messages`, '', '"denied.md"'));
  await switchTo(f, chat, 'local-deny');
  await evalIn(w, `(begin
    (define pi-send-count 0)
    (define (pi-count-send recipient direction envelope)
      (when (eq? direction 'send) (set! pi-send-count (+ pi-send-count 1))) #f)
    (add-hook! 'ai-transport-before-hook 'pi-count-send))`);
  const start = seen.length;
  await send(f, chat);
  await completed(w, chat, /Done: .*denied by backend rules/);
  assert.equal(await evalIn(w, 'pi-send-count'), '2');
  assert.equal(seen.length - start, 2);
  assert.doesNotMatch(JSON.stringify(seen.slice(start)), /Never read this synthetic note/);
});

test('pi discloses only a live note snapshot and never replays saved, system, assistant or tool messages remotely', async t => {
  const f = await client('frame'), w = await client();
  t.after(() => { f.close(); w.close(); });
  await evalIn(w, backend('remote-allowed', 'https://model.invalid/v1/messages', '"pi/disclosure-*.md"'));
  await evalIn(w, backend('remote-denied', 'https://model.invalid/v1/messages', '"pi/**"', '"pi/disclosure-*.md"'));
  const before = records().length;
  for (const outcome of ['rule', 'declined', 'stale', 'approved']) {
    const chat = `pi/disclosure-${outcome}.md`, prompt = `Current prompt for ${outcome}\n`;
    const original = '## You\n\n' + prompt;
    fs.writeFileSync(path.join(dir.dirs.notes, chat), original);
    await f.open(chat);
    const session = JSON.parse(await evalIn(w, '(pi--session-name (current-buffer))', chat));
    fs.mkdirSync(path.join(dir.dirs.state, 'pi'), { recursive: true });
    fs.writeFileSync(path.join(dir.dirs.state, 'pi', `${session}.json`), JSON.stringify({
      system: 'Old private system prompt', messages: [
        { role: 'system', content: 'Old system transcript' },
        { role: 'user', content: 'Old saved prompt' },
        { role: 'assistant', content: 'Old generated content' },
        { role: 'toolResult', content: 'Old tool result' },
      ],
    }));
    await switchTo(f, chat, outcome === 'rule' ? 'remote-denied' : 'remote-allowed');
    await send(f, chat);
    if (outcome !== 'rule') {
      await ready(f, 'disclosure');
      assert.equal(await textIn(w, chat), original, 'pi must not alter the snapshotted buffer before the review');
      assert.equal(records().length, before);
      const preview = await beginReview(f, chat, 'disclosure');
      assert.match(preview.preview, /model\.invalid[\s\S]*disclosure-/);
      assert.doesNotMatch(preview.preview, /Current prompt|Old .*prompt|Old generated|Old tool/);
      if (outcome === 'stale') await append(w, chat, ' changed during review\n');
      await answer(f, preview, outcome !== 'declined');
    }
    await completed(w, chat, outcome === 'approved' ? /Recorded remote reply/ : /> error:/);
    if (outcome !== 'approved') assert.equal(records().length, before);
  }
  const [call] = records().slice(before);
  assert.equal(records().length, before + 1);
  assert.deepEqual(call.messages.map(({ role, content }: Msg) => ({ role, content })),
    [{ role: 'user', content: '\nCurrent prompt for approved\n' }]);
  assert.doesNotMatch(JSON.stringify(call), /Old |tool/i);
});
