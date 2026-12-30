import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { EditClient, makeDir, startEdwind, stopEdwind, transport } from './edit-client.mts';
import type { EdwindChild, Msg, TestDir } from './edit-client.mts';
import { createHost, loadEdwin } from './headless.mts';
import type { Edwin } from './headless.mts';
import type { ProcHandler, SpawnOptions } from './fake-proc.mts';

interface Screen { lines: { text: string }[][] }
class Recorded {
  readonly opts: SpawnOptions;
  readonly argv: string[];
  readonly closed = Promise.withResolvers<void>();
  #on: ProcHandler;
  #queue: Msg[] = [];
  #waiter = Promise.withResolvers<void>();
  stdin = '';
  constructor(argv: string[], opts: SpawnOptions, on: ProcHandler) {
    this.argv = argv; this.opts = opts; this.#on = on;
  }
  write(text: string) {
    if (this.argv.includes('program')) { this.stdin += text; return; }
    for (const line of text.trimEnd().split('\n')) this.#queue.push(JSON.parse(line));
    this.#waiter.resolve(); this.#waiter = Promise.withResolvers<void>();
  }
  async next(): Promise<Msg> {
    while (!this.#queue.length) await this.#waiter.promise;
    return this.#queue.shift()!;
  }
  emit(msg: Msg) {
    const line = JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n';
    this.#on('out', line.slice(0, 8)); this.#on('out', line.slice(8));
  }
  reply(id: number, result: Msg) { this.emit({ id, result }); }
  update(sessionId: string, sessionUpdate: string, text: string) {
    this.emit({ method: 'session/update', params: { sessionId, update: { sessionUpdate, content: { type: 'text', text } } } });
  }
  finish(code: number | null, signal: string | null) {
    this.#on('exit', { code, signal, timedOut: false, truncated: false, stdoutComplete: true });
    this.closed.resolve();
  }
  pipeEof() {
    this.#on('err', 'private stderr is not an AI result');
    this.#on('out', `Recorded program read: ${this.stdin}`);
    this.finish(this.argv.includes('fail') ? 7 : 0, null);
  }
}
const kids = new Map<number, Recorded>();
let serial = 0, nextSpawn = Promise.withResolvers<Recorded>();
const recordProc = {
  executable: (f: string) => fs.existsSync(f) ? fs.realpathSync(f) : null,
  spawn(argv: string[], opts: SpawnOptions, on: ProcHandler) {
    const p = new Recorded(argv, opts, on), id = ++serial;
    kids.set(id, p);
    void p.closed.promise.then(() => kids.delete(id));
    nextSpawn.resolve(p); nextSpawn = Promise.withResolvers<Recorded>();
    return id;
  },
  write(id: number, text: string) { const p = kids.get(id); if (!p) return false; p.write(text); return true; },
  closeStdin(id: number) { kids.get(id)?.pipeEof(); },
  kill(id: number, sig: string) { const p = kids.get(id); if (!p) return false; p.finish(null, sig); return true; },
};
let localInput = Promise.withResolvers<Msg>();
const localModel = http.createServer(async (req, res) => {
  let raw = ''; for await (const part of req) raw += part;
  const body = JSON.parse(raw); localInput.resolve(body); localInput = Promise.withResolvers<Msg>();
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const emit = (type: string, more: Msg) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`);
  emit('message_start', { message: { id: 'recorded', type: 'message', role: 'assistant', model: body.model,
    content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } });
  emit('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Recorded local answer.' } });
  emit('content_block_stop', { index: 0 });
  emit('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } });
  emit('message_stop', {}); res.end();
});
let dir: TestDir, daemon: EdwindChild, cli: EditClient, sync: Edwin, Ed: Edwin, L: Edwin;
let binary: string, cwd: string, screen = '';
const screens = new Set<(text: string) => void>();
const toolNotices = new Set<() => void>();
const toolReady = 'AI tool ready: M-x ai-review-tool';
function redraw(match: string | ((text: string) => boolean), signal: AbortSignal) {
  const test = typeof match === 'string' ? (s: string) => s.includes(match) : match;
  if (test(screen)) return Promise.resolve(screen);
  const drawn = Promise.withResolvers<string>(), listener = (s: string) => { if (test(s)) drawn.resolve(s); };
  const abort = () => drawn.reject(signal.reason);
  screens.add(listener); signal.addEventListener('abort', abort, { once: true });
  return drawn.promise.finally(() => { screens.delete(listener); signal.removeEventListener('abort', abort); });
}
const ok = (r: Msg) => { assert.equal(r.error, undefined, JSON.stringify(r.error)); return r.value; };
const form = (source: string, buf?: Edwin) => sync.call({ form: source, buf }).then(ok);
const current = () => Ed.E.current;
function call(cmd: string, args?: unknown[]): Promise<Msg> { return sync.call({ cmd, args }); }
async function chat(label: string) {
  const r = await call('ai-chat-new-view', [label]);
  const b = await sync.open(ok(r)); Ed.setWindowBuffer(b); Ed.render(); return b;
}
async function accept(yes: boolean) {
  for (const char of yes ? 'yes' : 'no') Ed.feedKey(char);
  Ed.feedKey('RET'); await Ed.whenIdle();
}
async function typedChat(text: string, signal: AbortSignal) {
  const reply = call('ai-chat-send');
  await redraw('AI message:', signal);
  for (const char of text) Ed.feedKey(char === ' ' ? 'SPC' : char);
  Ed.feedKey('RET'); await Ed.whenIdle();
  ok(await reply);
}
function nextToolNotice(signal: AbortSignal) {
  // A closed minibuffer can leave the previous ready echo visible.
  const notice = Promise.withResolvers<void>();
  const abort = () => notice.reject(signal.reason);
  toolNotices.add(notice.resolve); signal.addEventListener('abort', abort, { once: true });
  return notice.promise.finally(() => {
    toolNotices.delete(notice.resolve); signal.removeEventListener('abort', abort);
  });
}
async function review(kind: 'tool' | 'disclosure', prompt: string, yes: boolean, signal: AbortSignal, inspect?: (s: string) => void | Promise<void>) {
  const result = call(`ai-review-${kind}`);
  const displayed = await Promise.race([redraw(prompt, signal), result.then(r => {
    ok(r); throw new Error(`Review ended before displaying ${prompt}`);
  })]);
  await inspect?.(displayed);
  await accept(yes); return ok(await result);
}
const fixturePrompt = (p: Recorded, text: string, sessionId = 'recorded-session') => p.next().then(r => {
  assert.equal(r.method, 'session/prompt');
  assert.deepEqual(r.params, { sessionId, prompt: [{ type: 'text', text }] });
  return r;
});
async function launch(signal: AbortSignal, load = false) {
  await redraw('AI tool ready: M-x ai-review-tool', signal);
  const started = nextSpawn.promise, before = serial;
  const result = call('ai-review-tool');
  const shown = await redraw('Type yes to start this local process once:', signal);
  assert.match(shown, /local-only/); assert.equal(serial, before);
  await accept(true); assert.equal(ok(await result), '#t');
  const p = await started;
  assert.equal(p.opts.clearEnv, true); assert.deepEqual(p.opts.env, { BRAIN_AGENT: '1' });
  assert.deepEqual(p.argv, [binary, 'acp', 'literal $WORD']); assert.equal(p.opts.cwd, cwd);
  const init = await p.next();
  assert.equal(init.method, 'initialize');
  assert.deepEqual(init.params, { protocolVersion: 1, clientCapabilities: {} });
  p.reply(init.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
  const session = await p.next();
  assert.equal(session.method, load ? 'session/load' : 'session/new');
  assert.deepEqual(session.params, load ? { sessionId: 'recorded-session', cwd, mcpServers: [] } : { cwd, mcpServers: [] });
  if (load) p.update('recorded-session', 'agent_message_chunk', 'Repeated history must not be rendered.');
  p.reply(session.id, load ? {} : { sessionId: 'recorded-session' });
  return p;
}
const permission = (p: Recorded, id: number, value = 'literal preview') => p.emit({ id, method: 'session/request_permission', params: {
  sessionId: 'recorded-session', toolCall: { toolCallId: `call-${id}`, title: 'Recorded operation', kind: 'edit', rawInput: { value } },
  options: [{ optionId: 'persistent', name: 'Always', kind: 'allow_always' }, { optionId: 'once', name: 'This time', kind: 'allow_once' }],
} });
function reply(p: Recorded, prompt: Msg, text: string) {
  p.update('recorded-session', 'agent_message_chunk', text);
  p.reply(prompt.id, { stopReason: 'end_turn' });
}

before(async () => {
  const origin = await new Promise<string>(resolve => localModel.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(localModel.address() as AddressInfo).port}`)));
  dir = makeDir({ models: { anthropic: { baseUrl: origin } } });
  cwd = fs.realpathSync(dir.dirs.notes);
  binary = path.join(dir.root, 'recorded-acp'); fs.writeFileSync(binary, 'fake process host only\n', { mode: 0o700 });
  daemon = await startEdwind(dir, { env: { CREDENTIALS_DIRECTORY: undefined } });
  cli = new EditClient(dir.cfg.socket); await cli.connect(); await cli.hello();
  // Allocate handles before attaching. Starting work must not publish image
  // definitions while the desktop is trying to show its launch review.
  ok(await cli.form('(define recorded-test-jobs (vector #f #f #f #f))'));
  ok(await cli.form(`(on-server (set! ai-chat-external-driver (ai-agent-client (list ${JSON.stringify(binary)} "acp" "literal $WORD")
    '((directory . ${JSON.stringify(cwd)}) (recipient . "local-only")) (lambda (tool args scope) '(allow)))))`));
  const host = createHost({ workers: false });
  Ed = loadEdwin(host); L = (globalThis as unknown as { L: Edwin }).L;
  const stat = (file: string) => { try { return fs.statSync(file, { bigint: true }); } catch { return null; } };
  Object.assign(host, { kind: 'native', proc: recordProc, files: {
    cwd, list: () => [], label: (x: string) => x,
    resolve: (x: string) => path.resolve(cwd, x), truename: (x: string) => fs.realpathSync(x), exists: fs.existsSync,
    stamp(file: string) { const s = stat(file); return s && `${s.dev}:${s.ino}:${s.mtimeNs}:${s.size}`; },
    tree: { entry(file: string) { const s = stat(file); return s && { kind: s.isDirectory() ? 'dir' : 'file', mode: Number(s.mode) }; } },
  } });
  const connect = transport(dir.cfg.socket);
  sync = await Ed.bootServed({ device: 'recorded-desktop', transport: () => {
    const socket = connect();
    return new Proxy(socket, { set(target, key, value) {
      if (key !== 'onmessage' || !value) return Reflect.set(target, key, value);
      target.onmessage = ev => {
        value(ev);
        const msg = JSON.parse(ev.data);
        if (msg.t === 'msg' && msg.text === toolReady) toolNotices.forEach(notify => notify());
      };
      return true;
    } });
  } });
  const f = Ed.makeFrame(null, { backend: { size: () => ({ cols: 110, rows: 35 }), draw(model: Screen) {
    screen = model.lines.map(l => l.map(s => s.text).join('')).join('\n'); screens.forEach(fn => fn(screen));
  } } });
  f.focused = true; L.evalText('(set! display-line-numbers #f)');
});
after(async () => {
  sync?.shutdown(); cli?.close();
  if (daemon) await stopEdwind(daemon);
  localModel.closeAllConnections(); await new Promise<void>(resolve => localModel.close(() => resolve()));
  if (dir) fs.rmSync(dir.root, { recursive: true, force: true });
});

test('share the chat view without replay; mediate exact one-shot permissions and separate reviewed export', { timeout: 15000 }, async ({ signal }) => {
  const b = await chat('Recorded switching');
  await form(`(let ((s (ai-chat-session))
                   (continuation (lambda (session reply) (ai-message 'user "Scheme generated"))))
    (add-hook! 'ai-turn-end-hook continuation)
    (dynamic-wind (lambda () #f)
      (lambda () (ai-append! s 'message (ai-turn-next s '((reason . done)))))
      (lambda () (remove-hook! 'ai-turn-end-hook continuation)))
    (ai-append! s 'message (ai-message 'user "Imported private" 'ai-imported-source)))`, b);
  const firstBase = serial;
  ok(await call('ai-chat-use-external')); assert.equal(serial, firstBase);
  const web = new EditClient(dir.cfg.socket, { kind: 'frame' });
  await web.connect(); await web.hello();
  try {
    await web.open(b.id);
    const refused = await web.request({ t: 'call', buf: b.id,
      form: `(guard (e (else (condition/report-string e))) (%ai-chat-send "Must not launch"))`, ctx: {} });
    assert.match(String(refused.value), /requires a live attached desktop frame/);
  } finally { web.close(); }
  await typedChat('First external prompt', signal);
  const p = await launch(signal);
  const request = await fixturePrompt(p, 'First external prompt');
  p.update('recorded-session', 'agent_thought_chunk', 'Never in the chat');
  p.emit({ method: 'fs/read_text_file', id: 71, params: { path: path.join(cwd, 'secret') } });
  assert.equal((await p.next()).error.code, -32601);
  p.update('recorded-session', 'agent_message_chunk', '\u001b]0;Not display text');
  p.update('recorded-session', 'agent_message_chunk', '\u0007');
  p.update('recorded-session', 'agent_message_chunk', 'Recorded prefix.');
  await redraw('Recorded prefix.', signal);
  assert.match(b.text, /pending\):/);
  permission(p, 72, `literal preview \u200b ${'x'.repeat(4500)}REVIEW-END`);
  await redraw('AI tool ready: M-x ai-review-tool', signal);
  assert.match(ok(await cli.form(`(guard (e (else (condition/report-string e))) (%ai-review-tool))`)), /No pending/);
  await review('tool', 'Approve this exact AI operation?', false, signal, async shown => {
    assert.match(shown, /literal preview \\u\{200b\}/);
    assert.doesNotMatch(shown, /REVIEW-END/);
    for (let page = 0; page < 8 && !screen.includes('REVIEW-END'); page++) {
      Ed.feedKey('C-v'); await Ed.whenIdle(); Ed.render();
    }
    assert.match(screen, /REVIEW-END/);
  });
  assert.deepEqual(await p.next(), { jsonrpc: '2.0', id: 72, result: { outcome: { outcome: 'cancelled' } } });
  const secondPermission = nextToolNotice(signal);
  permission(p, 73);
  await secondPermission;
  await review('tool', 'Approve this exact AI operation?', true, signal);
  assert.deepEqual(await p.next(), { jsonrpc: '2.0', id: 73, result: { outcome: { outcome: 'selected', optionId: 'once' } } });
  reply(p, request, ' Finished.');
  await redraw(s => s.includes('Recorded prefix. Finished.') && !s.includes('pending):'), signal);
  assert.equal(current(), b); assert.match(b.text, /Scheme generated/);
  assert.doesNotMatch(b.text, /Never in the chat|literal preview|Not display text|\u001b/);
  const kinds = await form(`(map (lambda (e) (assq-ref e 'kind)) (ai-session-entries (ai-chat-session)))`, b);
  assert.equal(kinds, '(message message message external-permission external-permission reply)');

  ok(await call('ai-chat-export-to-agent'));
  await redraw('AI disclosure ready: M-x ai-review-disclosure', signal);
  await review('disclosure', 'Send these sources to the recipient?', true, signal, text => assert.match(text, /First external prompt/));
  const exported = await p.next(); assert.equal(exported.method, 'session/prompt');
  assert.equal(exported.params.prompt[0].text,
    '# Earlier messages typed by the user (explicit export)\n\n## Message 1\n\n~~~text\nFirst external prompt\n~~~');
  assert.doesNotMatch(exported.params.prompt[0].text, /Scheme generated|Imported private|Recorded prefix/);
  reply(p, exported, 'Export received.');
  await redraw(s => s.includes('Export received.') && !s.includes('pending):'), signal);
  ok(await call('ai-chat-use-local')); await p.closed.promise;
  const captured = localInput.promise;
  ok(await call('ai-chat-send', ['Fresh local prompt']));
  const wire = await captured;
  assert.deepEqual(wire.messages.map((m: Msg) => ({ role: m.role, text: typeof m.content === 'string' ? [m.content] : m.content.map((p: Msg) => p.text) })),
    [{ role: 'user', text: ['Fresh local prompt'] }]);
  await redraw(s => s.includes('Recorded local answer.') && !s.includes('pending):'), signal);
  assert.match(b.text, /Scheme generated[\s\S]*Recorded prefix[\s\S]*Fresh local prompt/);
});

test('cancel at a permission prompt, close the child, and resume only via advertised session/load', { timeout: 15000 }, async ({ signal }) => {
  const b = await chat('Recorded cancellation');
  await form(`(vector-set! recorded-test-jobs 0
    (let ((s (ai-chat-session)))
      (ai-start "Recorded ACP cancellation" (lambda (cancel)
        (ai-chat-external-driver s (ai-message 'user "Stop this turn")
          (ai-destination 'chat (cons s (current-buffer))) cancel)) s)))`, b);
  const first = await launch(signal);
  await fixturePrompt(first, 'Stop this turn');
  first.update('recorded-session', 'agent_message_chunk', 'Unfinished delta.');
  await redraw('Unfinished delta.', signal);
  permission(first, 79);
  await redraw('AI tool ready: M-x ai-review-tool', signal);
  const reviewing = call('ai-review-tool');
  await redraw('Approve this exact AI operation?', signal);
  ok(await cli.form('(job-cancel! (vector-ref recorded-test-jobs 0))'));
  const cancelled = await first.next();
  assert.deepEqual(cancelled, { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'recorded-session' } });
  const refused = await first.next(); assert.deepEqual(refused.result, { outcome: { outcome: 'cancelled' } });
  await first.closed.promise; await reviewing;
  await redraw(s => s.includes('Stop this turn') && !s.includes('Unfinished delta.') && !s.includes('pending):'), signal);
  assert.equal(ok(await cli.form('(job-status (vector-ref recorded-test-jobs 0))')), 'cancelled');
  await form(`(let ((s (ai-chat-session)))
      (ai-start "Recorded ACP resume" (lambda (cancel)
        (ai-chat-external-driver s (ai-message 'user "Resume exactly")
          (ai-destination 'chat (cons s (current-buffer))) cancel)) s))`, b);
  const resumed = await launch(signal, true);
  reply(resumed, await fixturePrompt(resumed, 'Resume exactly'), 'Resumed without replay.');
  await redraw(s => s.includes('Resumed without replay.') && !s.includes('pending):'), signal);
  assert.doesNotMatch(b.text, /Repeated history|Unfinished delta/);
  ok(await call('ai-chat-close-session')); await resumed.closed.promise;
});

test('literal program stdin and exit are bounded by live native consent, including stale executable refusal', { timeout: 15000 }, async ({ signal }) => {
  const prog = (extra = '') => `(ai-program (list ${JSON.stringify(binary)} "program" ${JSON.stringify(extra)}) "literal stdin\n" cancel ${JSON.stringify(cwd)})`;
  const enqueue = (index: number, extra?: string) => Promise.all([
    nextToolNotice(signal),
    form(`(vector-set! recorded-test-jobs ${index} (ai-start "Recorded program" (lambda (cancel) ${prog(extra)})))`),
  ]);
  const before = serial;
  await enqueue(1);
  assert.equal(await review('tool', 'Type yes to start this local process once:', true, signal, () =>
    fs.appendFileSync(binary, 'replacement\n')), '#f');
  const failed = await cli.form('(job-wait (vector-ref recorded-test-jobs 1))');
  assert.match(failed.error?.report ?? '', /not approved|launch/); assert.equal(serial, before);

  await enqueue(2, 'not a shell; $(false)');
  const started = nextSpawn.promise;
  await review('tool', 'Type yes to start this local process once:', true, signal, shown => assert.match(shown, /literal stdin/));
  const p = await started; assert.deepEqual(p.argv, [binary, 'program', 'not a shell; $(false)']);
  assert.equal(ok(await cli.form('(job-wait (vector-ref recorded-test-jobs 2))')), '"Recorded program read: literal stdin\\n"');
  await enqueue(3, 'fail');
  await review('tool', 'Type yes to start this local process once:', true, signal);
  assert.match((await cli.form('(job-wait (vector-ref recorded-test-jobs 3))')).error?.report ?? '', /exit 7/);
});
