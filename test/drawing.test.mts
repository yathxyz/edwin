import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { EditClient, makeDir, startEdwind, stopEdwind } from './edit-client.mts';
import { parse, resultText } from '../server/babel.mts';
import { FakeHub } from './fake-hub.mts';

const { coreSource } = createRequire(import.meta.url)('../src/host-node.cts') as {
  coreSource(name: string): { filename: string; text: string };
};
const fence = '```';
const source = `${fence}scheme name=picture\n(drawing 32 16)\n${fence}\n\n`;

function editor(mode: 'direct' | 'gen') {
  let time = 0, timer = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const frame = {}, otherFrame = {};
  const E = { frame, frames: [frame, otherFrame], current: null as unknown };
  const ctx = vm.createContext({
    console, SCHEME_MODE: mode, performance: { now: () => time },
    Ed: { E, modeParents: new Map(), onFrameEvent() {}, scheduleRender() {}, reportError(e: unknown) { throw e; },
      withFrame(_f: unknown, draw: () => unknown) { return draw(); } },
    setTimeout(fn: () => void, delay: number) { timers.set(++timer, { fn, at: time + delay }); return timer; },
    clearTimeout(id: number) { timers.delete(id); },
  });
  for (const name of ['scheme', 'runtime', 'text', 'babel-core', 'drawing']) {
    const { text, filename } = coreSource(name);
    vm.runInContext(text, ctx, { filename });
  }
  function buffer(text: string) {
    const b = { text, ver: 0, mode: 'markdown-mode', rope: new ctx.Rope(text), marker: (pos: number) => ({ pos, release() {} }) };
    E.current = b;
    return b;
  }
  function advance(to: number) {
    for (;;) {
      let first: [number, { at: number; fn: () => void }] | undefined;
      for (const row of timers) if (!first || row[1].at < first[1].at) first = row;
      if (!first || first[1].at > to) break;
      const [id, task] = first;
      timers.delete(id);
      time = task.at;
      task.fn();
    }
    time = to;
  }
  return { draw: ctx.EdDrawing, S: ctx.Scheme, Ed: ctx.Ed, frame, otherFrame, buffer, advance };
}

for (const mode of ['direct', 'gen'] as const) test(`${mode}: stored drawings are inert, escaped, and animate only while shown`, () => {
  const { draw, S, frame, otherFrame, buffer, advance } = editor(mode);
  assert.throws(() => S.evalString('(drawing-color! (drawing 10 10) "url(https://invalid.example/image)")'), /expected a hex color/);
  const payload = S.evalString(`
    (define d (drawing 32 16))
    (define calls 0)
    (define elapsed -1)
    (drawing-color! d "red")
    (drawing-rect! d 0 0 32 16)
    (drawing-text! d 2 12 "<script>&\\\"'")
    (drawing-on-frame! d
      (lambda (surface t)
        (set! calls (+ calls 1))
        (set! elapsed t)
        (drawing-line! surface 0 0 calls 1))
      200)
    (%drawing-image-payload d)`);
  const text = source + resultText('picture', payload, false, true);
  const b = buffer(text), row = parse(text).results[0].bodyStart!;
  assert.equal(b.text.slice(row).split('\n')[0], payload);
  assert.equal(draw.at(b, source.length), undefined, 'the fence row is not the picture');
  const staticPicture = draw.at(b, row, frame);
  assert.equal(draw.active(b), true);
  const svg = draw.svg(staticPicture);
  assert.match(svg, /viewBox="0 0 32 16"/);
  assert.match(svg, /&lt;script&gt;&amp;&quot;&#39;/);
  assert.doesNotMatch(svg, /<script>/);
  assert.match(svg, /fill="#ff0000"/);
  assert.equal(S.evalString(`(drawing? (%drawing-image-value ${JSON.stringify(payload)}))`), true);
  const unsafe = resultText('picture', '[1,32,16,[["r",0,0,32,16,"url(x)"]]]', false, true);
  assert.equal(draw.active(buffer(source + unsafe)), false);
  const animated = buffer(text);
  S.evalString(`(%drawing-image-register d ${source.length + 1} ${JSON.stringify(payload)})`);
  advance(400);
  assert.equal(S.evalString('calls'), 0);
  draw.begin(frame); draw.visible(frame, animated, row); draw.end(frame);
  advance(400);
  assert.equal(S.evalString('calls'), 1);
  assert.equal(S.evalString('elapsed'), 0);
  advance(433);
  assert.equal(S.evalString('calls'), 1, 'a requested 200 fps is capped at 30');
  advance(434);
  assert.equal(S.evalString('calls'), 2);
  assert.ok(S.evalString('elapsed') >= 1 / 30);
  assert.equal(draw.at(animated, row, frame).commands[0][0], 'l');
  assert.equal(draw.at(animated, row, otherFrame).commands[0][0], 'r');
  assert.equal(animated.text, text);
  assert.equal(animated.ver, 0);
  draw.begin(frame); draw.end(frame);
  advance(1_000);
  assert.equal(S.evalString('calls'), 2, 'hiding the result stops callbacks');
});

test('a served frame pulls only visible results, without overlapping requests', async () => {
  const { draw, S, Ed, frame, buffer, advance } = editor('direct');
  const text = source + resultText('picture', '[1,32,16,[],"test.1"]', false, true);
  const b = Object.assign(buffer(text), { id: 'picture.md', shared: true });
  const row = parse(text).results[0].bodyStart!;
  let calls = 0;
  const response = Promise.withResolvers<{ value: string }>();
  Ed.sync = { state: 'online', on() {}, call: ({ frame: target, ...request }: { frame: object }) => {
    assert.equal(target, frame);
    assert.deepEqual(JSON.parse(JSON.stringify(request)), { cmd: '%drawing-frame', buf: b.id, args: [row, 'test.1'], ctx: {} });
    calls++;
    return response.promise;
  } };
  advance(99);
  assert.equal(calls, 0);
  draw.begin(frame); draw.visible(frame, b, row); draw.end(frame);
  advance(99);
  assert.equal(calls, 1);
  advance(800);
  assert.equal(calls, 1, 'one request is already in flight');
  draw.begin(frame); draw.end(frame);
  response.resolve({ value: S.write([1000 / 30, '[1,32,16,[["c",1,1,1,"#fff"]]]']) });
  await response.promise;
  advance(1_000);
  assert.equal(calls, 1, 'the last response does not start another request after hiding');
  assert.equal(b.text, text);
});

test('edwind stores a transferable image; only its originating editor frame can pull live frames', async t => {
  const dir = makeDir(), file = 'picture.md';
  const hubSocket = path.join(dir.dirs.sock, 'hub.sock'), hub = new FakeHub(hubSocket);
  fs.writeFileSync(dir.file, JSON.stringify({ ...dir.cfg, hubSocket }));
  let child: Awaited<ReturnType<typeof startEdwind>> | undefined;
  const c = new EditClient(dir.cfg.socket, { kind: 'frame' });
  t.after(async () => {
    if (c.sock) c.close();
    if (child) await stopEdwind(child);
    await hub.stop();
    fs.rmSync(dir.root, { recursive: true, force: true });
  });
  await hub.start();
  const code = [
    `${fence}scheme name=picture`, '(define calls 0)', '(define d (drawing 32 16))',
    '(drawing-color! d "#f00")', '(drawing-rect! d 0 0 32 16)',
    '(drawing-on-frame! d (lambda (surface elapsed) (set! calls (+ calls 1)) (drawing-circle! surface calls 5 2)) 1)',
    'd', fence, '',
  ].join('\n');
  fs.writeFileSync(path.join(dir.dirs.notes, file), code);
  child = await startEdwind(dir);
  await c.connect();
  assert.equal((await c.hello()).t, 'welcome');
  assert.equal((await c.open(file)).text, code);
  const run = await c.call('babel-execute-src-block', [], { point: 1 }, file);
  assert.equal(run.error, undefined, JSON.stringify(run.error));
  const readNote = async () => JSON.parse((await c.form(`(with-current-buffer (%babel-note-buffer "${file}") (buffer-string))`)).value) as string;
  const text = await readNote(), result = parse(text).blocks[0].result!;
  assert.equal(result.image, true);
  const saved = JSON.parse(result.text);
  assert.deepEqual(saved.slice(0, 4), [1, 32, 16, [['r', 0, 0, 32, 16, '#f00']]]);
  assert.equal(typeof saved[4], 'string');
  const poll = (frame: number, line = result.bodyStart!, id = saved[4]) =>
    c.request({ t: 'call', cmd: '%drawing-frame', frame, args: [line, id], buf: file, ctx: {} });
  assert.equal((await poll(2)).value, '#f', 'another editor frame gets only the stored picture');
  assert.equal((await poll(1, result.bodyStart! - 1)).value, '#f', 'the pull must name the result body row');
  const { S, draw, buffer } = editor('direct');
  const staticView = draw.at(buffer(text), result.bodyStart!);
  assert.match(draw.svg(staticView), /<rect/);
  const first = await poll(1);
  assert.equal(first.error, undefined, JSON.stringify(first.error));
  const [period, payload] = S.read(first.value);
  assert.equal(period, 1000);
  assert.deepEqual(JSON.parse(payload), [1, 32, 16, [['c', 1, 5, 2, '#f00']]], 'the first demand renders once onto an empty drawing');
  assert.equal(await readNote(), text, 'painting a frame does not change the persisted note');
  c.send({ t: 'editor-frame-close', frame: 1 });
  assert.equal((await poll(2)).value, '#f');
});
