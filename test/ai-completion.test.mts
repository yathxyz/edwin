import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { ServerResponse } from 'node:http';
import { EditClient, makeDir, startEdwind, stopEdwind, transport } from './edit-client.mts';
import type { EdwindChild, Msg, TestDir } from './edit-client.mts';
import { createHost, loadEdwin } from './headless.mts';
import type { Edwin } from './headless.mts';

type Segment = { text: string; x: number; w: number; f: number };
type Screen = { lines: Segment[][]; faces: { fg: string }[]; cursor: { x: number; y: number } | null };
type Exchange = { request: Msg; response: ServerResponse; closed: Promise<void> };
const received: Exchange[] = [];
let arrival = Promise.withResolvers<Exchange>();
const sse = (content: string, stop = false) => `data: ${JSON.stringify({ content, stop, ...(stop ? { stop_type: 'eos' } : {}) })}\n\n`;
const provider = http.createServer(async (req, response) => {
  let body = '';
  req.setEncoding('utf8');
  for await (const chunk of req) body += chunk;
  const request: Msg = JSON.parse(body);
  if (req.url === '/redirect') { response.writeHead(307, { location: '/infill' }).end(); return; }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const closed = Promise.withResolvers<void>();
  response.once('close', () => closed.resolve());
  const exchange = { request, response, closed: closed.promise };
  received.push(exchange); arrival.resolve(exchange); arrival = Promise.withResolvers<Exchange>();
});
let origin: string, dir: TestDir, child: EdwindChild, cli: EditClient, Ed: Edwin, L: Edwin, sync: Edwin;
let screen: Screen | undefined;
const listeners = new Set<(model: Screen) => void>();
const rows = (model: Screen) => model.lines.map(line => line.map(s => s.text).join('').trimEnd());
const redraw = (match: (model: Screen) => boolean, signal: AbortSignal) => {
  if (screen && match(screen)) return Promise.resolve(screen);
  const drawn = Promise.withResolvers<Screen>();
  const listener = (model: Screen) => { if (match(model)) drawn.resolve(model); };
  const abort = () => drawn.reject(signal.reason);
  listeners.add(listener);
  signal.addEventListener('abort', abort, { once: true });
  return drawn.promise.finally(() => { listeners.delete(listener); signal.removeEventListener('abort', abort); });
};
const line = (text: string, signal: AbortSignal) => redraw(m => rows(m).includes(text), signal);
const command = (name: string) => Ed.runCommand(L.intern(name));
const evalFrame = (src: string) => { L.resetOps(); return L.evalText(src); };
const form = async (src: string) => {
  const reply = await cli.form(src); assert.equal(reply.error, undefined, JSON.stringify(reply.error)); return reply.value;
};
const backend = (route = '/infill', rules = "'()") => `(ai-register-backend! (ai-backend "Fixture fill" 'llama-infill "${origin}${route}" "recorded" #f ${rules}))`;
const configure = (b = backend(), transforms = "'()") => form(`(set! ai-inline-controller (ai-inline ${b} ${transforms} '()))`);
async function visit(name: string, text: string, point: number) {
  fs.writeFileSync(path.join(dir.dirs.notes, name), text);
  const b = await sync.open(name);
  Ed.setWindowBuffer(b); b.pt = point;
  evalFrame('(evil-insert-state)'); await Ed.whenIdle(); Ed.render();
  return b;
}

before(async () => {
  origin = await new Promise(resolve => provider.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(provider.address() as AddressInfo).port}`)));
  dir = makeDir();
  child = await startEdwind(dir, { env: { CREDENTIALS_DIRECTORY: undefined } });
  cli = new EditClient(dir.cfg.socket); await cli.connect(); await cli.hello();
  Ed = loadEdwin(createHost({ workers: false })); L = (globalThis as unknown as { L: Edwin }).L;
  sync = await Ed.bootServed({ transport: transport(dir.cfg.socket), device: 'inline-frame' });
  const f = Ed.makeFrame(null, { backend: { size: () => ({ cols: 88, rows: 18 }), draw(model: Screen) {
    screen = model; for (const listener of listeners) listener(model);
  } } });
  f.focused = true;
  evalFrame('(set! display-line-numbers #f) (set! corfu-auto #f)');
});
after(async () => {
  sync?.shutdown(); cli?.close();
  if (child) await stopEdwind(child);
  provider.closeAllConnections(); await new Promise<void>(resolve => provider.close(() => resolve()));
  if (dir) fs.rmSync(dir.root, { recursive: true, force: true });
});

const drain = `(define (completion-events stream)
  (let loop ((events '()))
    (let ((event (ai-next stream)))
      (if event (loop (cons event events)) (reverse events)))))`;
test('pull stream retains one item ID, bounds the FIM shape, and refuses a redirect', { timeout: 10000 }, async () => {
  const request = arrival.promise;
  const job = form(`(begin ${drain}
    (job-wait (ai-start "Recorded fill" (lambda (cancel)
      (let* ((stream (ai-complete "left" "right" (list (ai-message 'user "project detail")) ${backend()} '((max-tokens . 16)) cancel))
             (events (completion-events stream))
             (items (filter (lambda (e) (eq? (assq-ref e 'kind) 'item)) events)))
        (list (map (lambda (e) (assq-ref e 'kind)) events)
              (map (lambda (e) (assq-ref e 'text)) items)
              (map (lambda (e) (assq-ref e 'final)) items)
              (every (lambda (e) (equal? (assq-ref e 'id) (assq-ref (car items) 'id))) items)
              (assq-ref (car (reverse events)) 'reason)))))))`);
  const { request: sent, response } = await request;
  assert.equal(sent.input_prefix, 'left'); assert.equal(sent.input_suffix, 'right');
  assert.deepEqual(sent.input_extra, [{ filename: 'context-1', text: 'project detail' }]);
  assert.equal(sent.n_predict, 16); assert.equal(sent.stream, true);
  response.end(sse('green') + sse(' tea') + sse('', true));
  assert.equal(await job, '((start item item item stop) ("green" "green tea" "green tea") (#f #f #t) #t done)');
  const count = received.length;
  assert.equal(await form(`(job-wait (ai-start "Redirected fill" (lambda (cancel)
    (assq-ref (car (reverse (completion-events (ai-complete "x" "" '() ${backend('/redirect')} '() cancel)))) 'reason))))`), 'error');
  assert.equal(received.length, count, 'redirect was not followed');
  assert.equal(await form(`(list (assq-ref (ai-backend-info (ai-backend-ref "Fixture fill")) 'adapter)
                                  (member "Fixture fill" (gptel-backends)))`), '(llama-infill #f)');
});

test('multiline ghost precedes the untouched suffix; accept word, type a match, accept line and accept the rest', { timeout: 10000 }, async ({ signal }) => {
  await configure();
  const before = 'say: END\noriginal';
  const b = await visit('main.txt', before, 4), revision = b.ver;
  const request = arrival.promise;
  await command('ai-inline-complete');
  const { request: sent, response } = await request;
  assert.equal(sent.input_prefix, 'say:'); assert.equal(sent.input_suffix, ' END\noriginal');
  response.write(sse(' first'));
  const first = await line('say: first END', signal);
  const painted = first.lines[first.cursor!.y];
  const dim = painted.find(s => s.text === ' first')!, suffix = painted.find(s => s.text.includes('END'))!;
  assert.notEqual(first.faces[dim.f].fg, first.faces[suffix.f].fg);
  assert.equal(first.cursor!.x, dim.x);
  assert.equal(b.text, before); assert.equal(b.pt, 4); assert.equal(b.ver, revision);
  response.end(sse(' word\ntail') + sse('', true));
  await line('tail END', signal);
  // Redraw predicates distinguish an actual buffer edit from an unchanged ghost-backed row.
  await command('ai-inline-accept-word');
  await redraw(() => b.text === 'say: first END\noriginal', signal);
  Ed.feedKey('SPC'); await Ed.whenIdle();
  assert.equal(b.text, 'say: first  END\noriginal');
  await command('ai-inline-accept-line');
  await redraw(() => b.text === 'say: first word\n END\noriginal', signal);
  await command('ai-inline-accept');
  await redraw(() => b.text === 'say: first word\ntail END\noriginal', signal);
  assert.equal(fs.readFileSync(path.join(dir.dirs.notes, 'main.txt'), 'utf8'), before);
  const undone = await sync.call({ cmd: 'undo', buf: b });
  assert.equal(undone.error, undefined);
  await redraw(() => b.text === 'say: first word\n END\noriginal', signal);
});

test('moving point cancels the live stream; Corfu owns TAB while the preview is hidden', { timeout: 10000 }, async ({ signal }) => {
  await configure();
  const before = 'nur\nnursery nurture\n';
  const b = await visit('popup.txt', before, 3);
  let incoming = arrival.promise;
  await command('ai-inline-complete');
  assert.equal(b.pt, 3);
  const first = await incoming;
  first.response.write(sse('sing'));
  await line('nursing', signal);
  assert.equal(b.text, before);
  Ed.feedKey('<left>'); await Ed.whenIdle();
  assert.equal(b.pt, 2);
  await first.closed;
  await line('nur', signal);
  assert.equal(b.text, before);
  Ed.feedKey('<right>'); await Ed.whenIdle();
  assert.equal(b.pt, 3);
  incoming = arrival.promise;
  await command('ai-inline-complete');
  const second = await incoming;
  second.response.end(sse('sing', true));
  await line('nursing', signal);
  await command('completion-at-point');
  assert.ok(Ed.E.corfu, Ed.E.echo);
  Ed.render();
  await redraw(m => rows(m).some(s => s.includes('nursery')) && !rows(m).includes('nursing') && Ed.E.corfu, signal);
  await command('ai-inline-accept');
  assert.equal(b.text, before);
  Ed.feedKey('TAB'); await Ed.whenIdle();
  assert.equal(b.text, 'nursery\nnursery nurture\n');
});

test('suppression, deny rules, and the acceptance veto do not disclose or edit; automatic typing opts in', { timeout: 10000 }, async ({ signal }) => {
  await configure();
  const b = await visit('guarded.txt', 'one', 3);
  await form(`(begin (define inline-reasons '())
    (define (inline-suppress snap reason)
      (set! inline-reasons (cons reason inline-reasons)) (eq? reason 'manual))
    (add-hook! 'ai-completion-suppress-hook 'inline-suppress)
    (add-hook! 'ai-completion-accept-hook (lambda (_snap _item slice part)
      (if (and (eq? part 'word) (string=? slice " two")) '(deny "fixture veto") #f))))`);
  const another = new EditClient(dir.cfg.socket, { kind: 'frame' });
  await another.connect(); await another.hello();
  try {
    const opened = await another.open('guarded.txt');
    const start = await another.call('ai-inline-start', ['f1', opened.ver, 3, 'manual'], {}, 'guarded.txt');
    assert.equal(start.value, false);
  } finally { another.close(); }
  const incoming = arrival.promise;
  evalFrame('(set! ai-inline-automatic #t)');
  try {
    Ed.feedKey('SPC'); Ed.feedKey('x'); await Ed.whenIdle();
    assert.equal(b.text, 'one x');
    const { request, response } = await incoming;
    assert.equal(request.input_prefix, 'one x');
    response.end(sse(' two', true));
    await line('one x two', signal);
    await command('ai-inline-accept-word');
    await redraw(m => rows(m).some(s => s.includes('fixture veto')), signal);
    assert.equal(b.text, 'one x');
    assert.equal(await form('inline-reasons'), '(automatic manual)');
    await command('ai-inline-dismiss');
    await line('one x', signal);
  } finally {
    evalFrame('(set! ai-inline-automatic #f)');
    await form(`(begin (set! ai-completion-accept-hook '()) (remove-hook! 'ai-completion-suppress-hook 'inline-suppress))`);
  }
  const rules = `'(((project . ${JSON.stringify(dir.dirs.notes)}) (deny . ("guarded.txt"))))`;
  await configure(backend('/infill', rules));
  const count = received.length;
  const result = await sync.call({ form: `(guard (e (else (condition/report-string e)))
    (job-wait (ai-inline-trigger! ai-inline-controller)))`, buf: b });
  assert.match(String(result.value), /denied by backend rules/);
  assert.equal(received.length, count);
});

test('a cut stream clears the ghost; a Scheme ghost destination displays without editing', { timeout: 10000 }, async ({ signal }) => {
  await configure();
  const b = await visit('driver.txt', 'left RIGHT', 4);
  let incoming = arrival.promise;
  await command('ai-inline-complete');
  const cut = await incoming;
  cut.response.write(sse(' transient'));
  await line('left transient RIGHT', signal);
  cut.response.end();
  await line('left RIGHT', signal);
  assert.equal(b.text, 'left RIGHT');

  incoming = arrival.promise;
  const custom = sync.call({ buf: b, form: `(let ((dest (ai-destination 'ghost (ai-inline-point))))
    (job-wait (ai-start "Custom ghost" (lambda (cancel)
      (ai-collect (ai-complete "left" " RIGHT" '() ${backend()} '() cancel) dest)))))` });
  const finished = await incoming;
  finished.response.end(sse(' scheme', true));
  const reply = await custom;
  assert.equal(reply.error, undefined, JSON.stringify(reply.error));
  await line('left scheme RIGHT', signal);
  assert.equal(b.text, 'left RIGHT');
  await command('ai-inline-dismiss');
});
