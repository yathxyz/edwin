// The text property `motion` (src/motion.ts) in a model frame, with a clock the test moves: what is painted, when the
// clock runs and what never changes. EDWIN_TEST_MODE=gen runs it on the other evaluator.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startEdwin } from './headless.mts';

const { Ed, E, L, host, eval: ev, keys } = await startEdwin({ mode: process.env.EDWIN_TEST_MODE as 'gen' | undefined, workers: false, configDir: null });
const { encoder } = createRequire(import.meta.url)('../native/js/term.ts') as { encoder(o: object): { draw(m: object): string } };
interface Face { fg: string; bg: string; plain?: string }
interface Model { faces: Face[]; lines: { x: number; w: number; text: string; f: number }[][]; cursor: { x: number; y: number } | null }
let model: Model, draws = 0;
const frame = Ed.makeFrame(null, { backend: { size: () => ({ cols: 40, rows: 10 }), draw(m: Model) { model = m; draws++; } } });
frame.focused = true;
const row = (y: number) => model.lines[y].map(s => s.text).join('').trimEnd();
const face = (x: number, y: number) => model.faces[model.lines[y].find(s => x >= s.x && x < s.x + s.w)!.f];
const BEAT = 1000 / 12;

/* A buffer with TEXT on the screen, and the time in the hand of the test. BEATS moves it on. */
async function show(t: TestContext, text: string) {
  await new Promise<void>(resolve => { host.nextFrame(resolve); });
  let beat = 12000;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: BEAT * beat });
  t.after(() => { ev('(set! motion-moves? #t)'); Ed.jobActivity.setNativeReduced(false); frame.backend.gui = frame.backend.hidden = undefined; kill(); Ed.render(); t.mock.timers.tick(1); t.mock.timers.tick(0); });
  ev('(set! display-line-numbers #f)');
  const b = Ed.getBufferCreate('*motion*');
  Ed.setWindowBuffer(b); E.current = b; b.text = text; b.pt = text.length;
  const kill = () => { if (!E.buffers.includes(b)) return; b.text = ''; b.modified = false; ev('(kill-buffer "*motion*")'); };
  const beats = (n: number) => { for (let i = 0; i < n; i++) { t.mock.timers.tick(Math.ceil(++beat * BEAT) - Date.now()); t.mock.timers.tick(0); } };
  return { b, beats, kill, soon: () => { t.mock.timers.tick(1); t.mock.timers.tick(0); } };
}
/* Fields count how often they are asked. */
ev(`(define asked 0)
    (define (turning next) (lambda (beat on?) (set! asked (+ asked 1))
      (cons next (if on? (list "<" (cons (number->string (modulo (quotient beat 2) 10)) 'motion-run-5) ">") (list "[-]")))))`);
const asked = () => { const n = ev('asked'); ev('(set! asked 0)'); return n; };

test('a field paints its text at the beats it asks for, and the buffer stays what it is', async t => {
  const { b, beats } = await show(t, 'ab ___ cd\nmore\n');
  const kept = { text: b.text, ver: b.ver, modified: b.modified, undo: b.pendingUndo };
  ev(`(motion-put! 4 7 (turning 2))`); asked();
  Ed.render();
  assert.equal(row(0), 'ab <0> cd');
  assert.equal(face(4, 0).fg, Ed.display.PALETTE[(model as unknown as { theme: string }).theme].kw);
  assert.equal(asked(), 1);
  draws = 0; beats(1);
  assert.equal(draws, 0); assert.equal(asked(), 0);
  beats(1);
  assert.equal(row(0), 'ab <1> cd'); assert.equal(draws, 1); assert.equal(asked(), 1);
  beats(8);
  assert.equal(row(0), 'ab <5> cd'); assert.equal(draws, 5, 'one picture for each turn');
  Ed.render(); Ed.render();
  assert.equal(asked(), 4, 'other redisplays do not ask a field that is not due');
  assert.deepEqual({ text: b.text, ver: b.ver, modified: b.modified, undo: b.pendingUndo }, kept);
  assert.equal(ev('(buffer-substring 1 10)'), 'ab ___ cd');
  assert.equal(ev('(save-excursion (goto-char 1) (search-forward "___") (point))'), 7);
  await keys('g g x');
  Ed.render();
  assert.equal(row(0), 'b <5> cd', 'the sign goes with its text');
  await keys('u');
  assert.equal(b.text, kept.text);
});

test('a picture that is the same is not drawn, and only its line is written to the terminal', async t => {
  const { beats } = await show(t, 'ab ___ cd\nmore\n'), term = encoder({ color: 'truecolor' });
  ev(`(motion-put! 4 7 (lambda (beat on?) (list 1 (if (< (modulo beat 12) 6) "abc" "abd"))))`);
  Ed.render(); term.draw(model); draws = 0;
  beats(5); assert.equal(draws, 0);
  beats(1); assert.equal(draws, 1);
  const out = term.draw(model);
  assert.match(out, /abd/); assert.doesNotMatch(out, /more/);
  assert.equal(term.draw(model), '');
});

test('nothing moves with motion off, reduced motion or a window that is not seen: signs rest and the clock stops', async t => {
  const { beats, soon } = await show(t, '___\n');
  ev(`(motion-put! 1 4 (turning 1))`); Ed.render();
  const moving = () => { soon(); const on = row(0) !== '[-]'; assert.equal(Ed.motion.timerPending, on); return on; };
  assert.ok(moving());
  ev('(motion-toggle)'); assert.ok(!moving());
  assert.equal(ev('motion-moves?'), false);
  draws = 0; asked(); beats(24); assert.equal(draws, 0); assert.equal(asked(), 0);
  ev('(set! motion-moves? #t)'); assert.ok(moving());
  ev('(set-animations! #f)'); assert.ok(!moving(), 'the switch of the job signs is the same one');
  ev('(set-animations! #t)');
  frame.backend.gui = true;
  Ed.jobActivity.setNativeReduced(true); assert.ok(!moving());
  Ed.jobActivity.setNativeReduced(false); assert.ok(moving());
  frame.backend.hidden = true; Ed.jobActivity.settings(); assert.ok(!moving());
  frame.backend.hidden = false; Ed.jobActivity.settings(); assert.ok(moving());
});

test('the clock sleeps when no sign is on the screen, when all rest and when their buffer is killed', async t => {
  const { b, beats, kill } = await show(t, '___\n' + 'line\n'.repeat(40));
  ev(`(motion-put! 1 4 (turning 1))`); Ed.render();
  assert.ok(!Ed.motion.timerPending, 'the sign is above the window');
  b.pt = 0; Ed.render(); assert.ok(Ed.motion.timerPending);
  ev(`(define state 'moves) (motion-put! 1 4 (lambda (beat on?) (set! asked (+ asked 1)) (if (eq? state 'moves) (list 1 "abc") (list #f "xyz"))))`);
  Ed.render(); assert.equal(row(0), 'abc');
  ev(`(set! state 'rests)`); beats(1); assert.equal(row(0), 'xyz'); assert.ok(!Ed.motion.timerPending);
  asked(); beats(12); assert.equal(asked(), 0);
  ev(`(set! state 'moves) (motion-refresh!)`); beats(1); assert.equal(row(0), 'abc', 'asked again when something happened');
  kill(); Ed.render();
  assert.ok(!Ed.motion.timerPending);
});

test('a sign at rest shows what came at the next beat, also beside one that moves much later', async t => {
  const { beats } = await show(t, '___ ===\n');
  ev(`(define came "abc") (motion-put! 1 4 (turning 40)) (motion-put! 5 8 (lambda (beat on?) (list #f came)))`); Ed.render();
  assert.equal(row(0), '<0> abc'); asked();
  ev('(set! came "xyz") (motion-refresh!) (motion-refresh!)'); draws = 0; beats(1);
  assert.equal(row(0), '<0> xyz'); assert.equal(draws, 1); assert.equal(asked(), 0, 'the other is not asked for it');
  beats(39); assert.equal(asked(), 1, 'and keeps its time');
});

test('a sign may ask to be left alone for longer than a timer can wait', async t => {
  const waits: number[] = [], { beats } = await show(t, '___\n'), real = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', ((fn: () => void, ms: number) => { waits.push(ms); return real(fn, ms); }) as typeof setTimeout);
  ev('(motion-put! 1 4 (turning 30000000))'); Ed.render(); beats(3);
  assert.ok(waits.includes(2 ** 31 - 1)); assert.ok(waits.every(ms => !(ms >= 2 ** 31)));
});

test('a field that throws is told of once and leaves its text alone; the others go on', async t => {
  const { beats } = await show(t, '___ ===\n');
  ev(`(motion-put! 1 4 (lambda (beat on?) (set! asked (+ asked 1)) (error "no such sea"))) (motion-put! 5 8 (turning 2))`); asked();
  Ed.render();
  assert.match(frame.echo, /no such sea/);
  Ed.message(''); beats(6);
  assert.equal(row(0), '___ <3>'); assert.equal(frame.echo, '');
  assert.throws(() => ev(`(motion-put! 1 4 5)`));
  for (const wrong of ['(lambda (b on?) "abc")', '(lambda (b on?) (list 0 "abc"))', "(lambda (b on?) (list 1 (cons \"abc\" 'no-face)))"]) {
    ev(`(motion-put! 1 4 ${wrong})`); Ed.render();
    assert.match(frame.echo, /motion field/i, wrong); assert.equal(row(0), '___ <3>');
  }
});

test('a sign keeps to the width of its text, and hue 1 to 5 go from the background to the colour', async t => {
  await show(t, '__日本 ____\n');
  ev(`(motion-put! 1 5 (lambda (beat on?) (list #f "abcd"))) (motion-put! 6 10 (lambda (beat on?) (list #f "x\\ny")))`);
  Ed.render();
  assert.equal(row(0), 'ab日本 x y_', 'a wide character keeps its two cells; what a field leaves out stays text');
  const far = (a: string, b: string) => [1, 3, 5].reduce((n, i) => n + Math.abs(parseInt(a.slice(i, i + 2), 16) - parseInt(b.slice(i, i + 2), 16)), 0);
  for (const theme of ['light', 'dark']) for (const hue of ['ink', 'think', 'run', 'ask', 'fail', 'done', 'sea']) {
    const steps = [1, 2, 3, 4, 5].map(n => { const f = Ed.display.resolveFace(`default motion-${hue}-${n}`, theme); return far(f.fg, f.bg); });
    assert.deepEqual(steps, [...steps].sort((a, b) => a - b)); assert.ok(steps[0] > 0 && steps[0] < steps[4] / 4);
  }
  const few = encoder({ color: '16' }), faces = ['default', 'default motion-sea-1', 'default motion-sea-5'].map(k => Ed.display.resolveFace(k, 'light'));
  const out = few.draw({ cols: 2, rows: 1, faces, lines: [[{ x: 0, w: 1, text: 'a', f: 1 }, { x: 1, w: 1, text: 'b', f: 2 }]], cursor: null });
  assert.match(out, /;90;107ma/, 'nearly the background is grey where there are sixteen colours'); assert.match(out, /;94;107mb/);
});
