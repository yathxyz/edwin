// What agents do as the frame knows it (agent-work, src/agent-sessions.ts) and its signs (scm/agent-signs.scm), from
// made-up events on a clock the test sets, in both evaluators.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refused, setup } from './agent-list-frame.mts';

const BEAT = 1000 / 12, T0 = 1_800_000_000_000;
const tail = (...events: [number, string][]) => events.map(([s, kind]) => ({ at: T0 + s * 1000, kind, text: 'private words' }));
const working = (...events: [number, string][]) => ({ status: { state: 'working', since: T0 - 60_000 }, tail: tail(...events) });
const beat = (seconds: number) => Math.floor((T0 + seconds * 1000) / BEAT);
type Frame = Awaited<ReturnType<typeof setup>>;
const clock = (s: Frame, seconds: number) => { s.date.now = () => T0 + seconds * 1000; };
const begin = (s: Frame) => { clock(s, 0); s.L.evalText('(set! display-line-numbers #f)'); };
const ev = (s: Frame, code: string) => { s.L.resetOps(); return s.L.evalText(code); };
/* The frame hears what the hub now says. */
const told = async (s: Frame) => { await s.owner.list(); await s.settle(); };
/* (at NAME) is the work of an agent of the list. A field's picture as text, its faces and when it wants to be asked again. */
const define = (s: Frame) => ev(s, `(define (at name) (agent-work (vector-ref (find (lambda (a) (string=? name (vector-ref (vector-ref a 2) 11))) (vector->list (agent-list-all (vector-ref (agent-list) 0)))) 0)))
  (define state (lambda (name) (symbol->string (work-state (at name)))))`);
function look(s: Frame, field: string, seconds: number, on = true) {
  const v = ev(s, `(${field} ${beat(seconds)} ${on ? '#t' : '#f'})`), pieces = Array.from<any>(s.L.arr(v.cdr)); // any: Scheme pairs
  const text = pieces.map(p => p.car ?? p).join(''), faces = pieces.flatMap(p => Array.from<string>(p.car ?? p).map(() => (p.car === undefined ? '' : p.cdr.name)));
  return { next: v.car as number | false, text, faces };
}

for (const mode of ['direct', 'gen'] as const) {
  test(`${mode}: a row brings its last events and its state; its cells are not laid out again for them`, async t => {
    const s = await setup(t, mode, hub => {
      hub.report('o_a', { title: 'a', ...working([-9, 'prompt'], [-5, 'tool_start']) });
      hub.report('o_b', { title: 'b', tail: [{ at: 'soon', kind: 'prompt' }, { at: T0, kind: 'secret' }, null, { at: -1, kind: 'prompt' }] });
      hub.report('o_c', { title: 'c', state: 'exited', ...working([-5, 'tool_start']) });
      for (const [state, title] of [['needs_you', 'd'], ['queued', 'e'], ['stalled', 'f'], ['turn_ended', 'g'], ['idle', 'h'], ['new-word', 'i']]) hub.report('o_' + title, { title, status: { state, since: T0 - 10_000 } });
      hub.report('o_w', { title: 'w', state: 'waiting_permission', pending: { message: 'May I?' } });
      hub.add('own'); hub.report('o_own', { wbSession: 'own', ...working([-4, 'tool_start'], [-2, 'tool_fail']) });
    });
    begin(s); await s.open(); define(s);
    assert.doesNotMatch(JSON.stringify(s.buffers.get('name: *Agent Session Rows*').meta.locals), /private words|secret/);
    assert.deepEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'w', 'Work'].map(n => ev(s, `(state "${n}")`)), ['run', 'think', 'idle', 'ask', 'wait', 'fail', 'done', 'idle', 'idle', 'ask', 'think']);
    assert.equal(ev(s, '(work-since (at "a"))'), beat(-5)); assert.equal(ev(s, '(work-since (at "d"))'), beat(-10));
    assert.equal(String(ev(s, '(format #f "~a" (map cdr (work-log (at "a"))))')), '(tool_start prompt)');
    const output = (n: number) => ev(s, `(work-output (at "a") ${beat(-5) + n})`) as number;
    assert.equal(output(-1), 0); assert.ok(output(0) > output(12) && output(12) > 0); assert.equal(output(24), 0);
    ev(s, '(define laid 0) (define the-layout agent-sessions-row-layout) (define (agent-sessions-row-layout r) (set! laid (+ laid 1)) (the-layout r)) (define w (at "a")) (agent-sessions-toggle-exited) (set! laid 0)');
    s.fake.report('o_a', { title: 'a', ...working([-5, 'tool_start'], [-4, 'tool_end']) }); await told(s);
    assert.equal(ev(s, 'laid'), 0); assert.equal(ev(s, '(symbol->string (work-state w))'), 'think', 'the same work goes on');
    // By the vector a layout takes, and by the agent whose session a view shows.
    ev(s, '(define by-record #f) (define (agent-sessions-row-layout r) (when (string=? (vector-ref r 11) "a") (set! by-record (agent-work r))) (the-layout r)) (agent-sessions-toggle-exited)');
    assert.equal(ev(s, '(symbol->string (work-state by-record))'), 'think');
    s.L.set('an-agent', s.Ed.workbenchAgent('o_own', 'x')); assert.equal(ev(s, '(symbol->string (work-state (agent-work an-agent)))'), 'think');
    s.L.set('an-agent', s.Ed.workbenchAgent('o_none', 'x')); assert.equal(ev(s, '(agent-work an-agent)'), false);
    s.fake.observed.delete('o_a'); await told(s);
    assert.equal(ev(s, '(symbol->string (work-state w))'), 'idle'); assert.equal(ev(s, `(work-output w ${beat(-4)})`), 0);
    await refused(() => ev(s, '(agent-work 5)'), /Expected an agent/); await refused(() => ev(s, '(work-state 5)'), /Expected the work/);
  });

  test(`${mode}: a hub whose clock is ahead, or whose word comes late: its newest event is now, and grows old here`, async t => {
    const s = await setup(t, mode, hub => { hub.report('o_a', { title: 'a', ...working([600, 'tool_start']) }); hub.report('o_b', { title: 'b', ...working([-2, 'tool_start']) }); hub.report('o_c', { title: 'c', ...working([-9, 'tool_start']) }); });
    begin(s); await s.open(); define(s);
    assert.deepEqual(['a', 'b', 'c'].map(n => ev(s, `(work-since (at "${n}"))`)), [beat(0), beat(0), beat(-9)]);
    clock(s, 5); s.fake.report('o_z', { title: 'z' }); await told(s);
    assert.equal(ev(s, '(work-since (at "a"))'), beat(0), 'not new again with every word of the hub');
  });

  test(`${mode}: a row takes a field as a cell, which is asked again when the hub says something new`, async t => {
    const s = await setup(t, mode, hub => { hub.report('o_a', { title: 'a', ...working([-20, 'prompt']) }); });
    begin(s);
    ev(s, `(define agent-sessions-columns '(("SIGN" . 4) ("NAME" . 20)))
      (define (agent-sessions-row-layout r) (vector 'active 0 (list (cons "  . " (motion-state (agent-work r))) (vector-ref r 11))))`);
    await s.open();
    assert.match(s.lines()[2], /^  \.   +a$/, 'the text of the row stays, and its spaces');
    s.fake.report('o_a', { title: 'a', status: { state: 'needs_you', since: T0 } }); await told(s);
    s.screen(); clock(s, 1);
    assert.match(s.screen()[2], /^◆ \.   +a$/, 'one that moves shows it with its next picture');
    assert.throws(() => { ev(s, `(define (agent-sessions-row-layout r) (vector 'active 0 (list (cons "x" 5) "y"))) (agent-sessions-toggle-exited)`); }, /must give \(TEXT \. FACE\)/);
  });

  test(`${mode}: the signs of a row: what works moves slowly, only events are bright, the rest stands still`, async t => {
    const s = await setup(t, mode, hub => {
      hub.report('o_t', { title: 'thinks', ...working([-60, 'prompt']) });
      hub.report('o_r', { title: 'runs', ...working([-6, 'prompt'], [-5, 'tool_start'], [-4.4, 'tool_fail'], [-4, 'tool_start']) });
      hub.report('o_o', { title: 'one', ...working([-4, 'tool_start']) });
      hub.report('o_d', { title: 'done', status: { state: 'turn_ended', since: T0 - 4000 }, tail: tail([-7, 'prompt'], [-4, 'turn_end']) });
      for (const [title, state] of [['asks', 'needs_you'], ['waits', 'queued'], ['fails', 'stalled'], ['rests', 'idle']]) hub.report('o_' + title, { title, status: { state, since: T0 - 90_000 } });
    });
    begin(s); await s.open(); define(s);
    const state = (name: string, at = 0, on = true) => look(s, `(motion-state (at "${name}"))`, at, on);
    assert.deepEqual(['asks', 'waits', 'fails', 'done', 'rests'].map(n => state(n).text).join(''), '◆◌✗✓·');
    for (const n of ['asks', 'waits', 'fails', 'done', 'rests']) assert.equal(state(n).next, false, n);
    for (const n of ['thinks', 'runs']) {
      const over = [0, 1, 2, 3].map(i => state(n, i * 4 / 12));
      assert.ok(over.every(p => p.next === 4)); assert.ok(new Set(over.map(p => p.text + p.faces)).size > 2, n);
      assert.deepEqual([state(n, 0, false), state(n, 1, false)].map(p => [p.next, p.text]), Array(2).fill([false, n === 'runs' ? '◩' : '●']));
    }
    const trace = (name: string, at = 0, on = true) => look(s, `(motion-trace (at "${name}"))`, at, on);
    assert.deepEqual([trace('thinks').text, trace('thinks').next], ['▁'.repeat(16), false], 'a long thought is a low line, not dots');
    assert.deepEqual([trace('rests').text, trace('rests').next], ['·'.repeat(16), false]);
    const runs = trace('runs');
    assert.equal(runs.text.length, 16); assert.match(runs.text, /[▃-█]/); assert.match(runs.text, /✗/); assert.equal(runs.next, 6 - beat(0) % 6);
    assert.match(trace('runs', 6).text, /^[^▁]*▁+$/, 'what came moves to the left'); assert.equal(trace('runs', 12).next, false);
    assert.match(trace('done').text, /✓·+$/); assert.equal(trace('runs', 0, false).text, '▁'.repeat(16));
    const sap = (at: number, on = true) => look(s, '(motion-sap (at "one") \'() #t)', at, on), newest = beat(-4);
    const lit = [0, 1, 2, 3, 6].map(n => sap((newest + n + .5) * BEAT / 1000 - T0 / 1000).faces.map(f => f.startsWith('motion-run')));
    assert.deepEqual(lit, [[false, false, false], [false, false, true], [false, true, true], [true, true, true], [false, false, false]]);
    assert.deepEqual([sap(0).text, sap(0).next], ['╰──', false]);
    const upper = look(s, '(motion-sap (at "asks") (list (cons 4 (at "one"))) #f)', (newest + 7.5) * BEAT / 1000 - T0 / 1000);
    assert.equal(upper.text, '┣──', 'the light of a helper further down comes through');
    const glint = (name: string, at = 0, on = true) => look(s, `(motion-glint (at "${name}") "Fix the parser")`, at, on);
    for (let i = 0; i < 60; i++) assert.equal(glint('runs', i / 6).text, 'Fix the parser');
    assert.ok(new Set([0, 1, 2, 3].map(i => String(glint('thinks', i / 2).faces))).size > 1);
    assert.equal(glint('asks').next, false); assert.equal(glint('thinks', 0, false).next, false);
  });

  test(`${mode}: the sea has a boat for each agent no other started, is rough where events come, swells in a long thought and is flat when nobody works`, async t => {
    const s = await setup(t, mode, hub => {
      hub.report('o_a', { title: 'a', ...working([-60, 'prompt']) });
      hub.report('o_b', { title: 'b', status: { state: 'needs_you', since: T0 } }); hub.report('o_b1', { title: 'b1', parent: 'o_b' , status: { state: 'idle', since: T0 } });
      hub.report('o_c', { title: 'c', state: 'exited' });
    }, 81, true);
    begin(s); await s.open(); define(s);
    assert.equal(s.at('AGENT'), 5, 'three lines between the heading and the columns');
    assert.equal(s.lines()[1].length, 80);
    const rows = (at: number) => [0, 1, 2].map(k => look(s, `(list-ref sea--rows ${k})`, at)), boats = (r: ReturnType<typeof rows>) => r.map(x => x.text).join('').replace(/[ ▁-█]/g, '');
    const calm = rows(0);
    assert.equal([...boats(calm)].sort().join(''), '◆●'); assert.equal(calm[0].next, 4);
    assert.notEqual(rows(0)[1].text, rows(2)[1].text, 'a swell without any event');
    const height = (r: ReturnType<typeof rows>) => Math.max(...Array.from({ length: 80 }, (_, x) => r.reduce((n, row) => n + Math.max(0, ' ▁▂▃▄▅▆▇█'.indexOf(row.text[x])), 0)));
    const calmest = Math.max(...[0, 1, 2, 3, 4].map(n => height(rows(n))));
    s.fake.report('o_a', { title: 'a', ...working([-60, 'prompt'], [0, 'tool_start'], [0, 'tool_end']) }); await told(s);
    const rough = [1, 1.2, 1.4, 1.6].map(rows);
    assert.ok(Math.max(...rough.map(height)) > calmest + 2, 'rough where something came'); assert.equal(rough[0][0].next, 2); assert.equal(rows(5)[0].next, 4);
    // A click and RET find the row under the sea, and point stays on its agent when the sea goes.
    s.point(s.at('b1')); const b = s.list(), column = b.pt - s.Ed.lineStartB(b, s.at('b1'));
    assert.equal(ev(s, '(vector-ref (agent-sessions--row-at (agent-list) (line-number-at-pos)) 2)'), 'o_b1');
    s.Ed.feedKey('S'); await s.settle();
    assert.equal(s.at('AGENT'), 2); assert.equal(b.pt, s.Ed.lineStartB(b, s.at('b1')) + column); assert.equal(ev(s, '(kept-value "agent-sea" #t)'), false);
    s.Ed.feedKey('S'); await s.settle(); assert.equal(s.at('AGENT'), 5); assert.equal(ev(s, '(kept-value "agent-sea" #t)'), true);
    s.Ed.feedKey('M'); await s.settle(); assert.equal(ev(s, 'motion-moves?'), false); assert.match(s.screen()[2], /^▁+●▁+◆▁+$/, 'at rest it is flat');
    s.Ed.feedKey('M'); await s.settle(); assert.equal(ev(s, 'motion-moves?'), true);
    s.fake.report('o_a', { title: 'a', status: { state: 'turn_ended', since: T0 }, tail: tail([-60, 'prompt']) }); await told(s);
    assert.equal(rows(3)[0].next, false); assert.match(rows(3)[1].text, /^▁+✓▁+◆▁+$/); assert.match(rows(3)[2].text, /^█+$/);
    s.screen(); clock(s, 1); s.screen(); assert.equal(s.Ed.motion.timerPending, false, 'nothing ticks');
    // Too low, or too narrow, and as init.scm wants it.
    s.size.rows = 12; s.Ed.display.input(s.E.frame, { type: 'resize' }); await s.settle(); assert.equal(s.at('AGENT'), 2);
    s.size.rows = 40; s.size.cols = 200; s.Ed.display.input(s.E.frame, { type: 'resize' }); await s.settle();
    assert.equal(s.at('AGENT'), 5); assert.equal(s.lines()[1].length, 120);
    ev(s, '(set! agent-sea? #f)'); s.Ed.feedKey('r'); await s.settle(); assert.equal(s.at('AGENT'), 2);
  });

  test(`${mode}: many agents: every one has a boat while there are two columns for each, and those at rest go first`, async t => {
    const s = await setup(t, mode, hub => {
      for (let i = 0; i < 30; i++) hub.report('o_' + String(i).padStart(2, '0'), { title: 'agent ' + i, status: { state: i % 3 ? 'needs_you' : 'idle', since: T0 } });
    }, 81, true);
    begin(s); await s.open();
    const boats = () => look(s, '(list-ref sea--rows 1)', 0).text.replace(/[▁ ]/g, '');
    assert.equal(boats().length, 30);
    s.size.cols = 43; s.Ed.display.input(s.E.frame, { type: 'resize' }); await s.settle();
    assert.equal(boats().length, 21); assert.equal(boats().replace(/·/g, '').length, 20);
  });
}
