// What agents do as the frame knows it (agent-work, src/agent-sessions.ts) and its signs (scm/agent-signs.scm), from
// made-up events on a clock the test sets, in both evaluators.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { after, refused, setup } from './agent-list-frame.mts';

const BEAT = 1000 / 12, T0 = 1_800_000_000_000;
const tail = (...events: [number, string][]) => events.map(([s, kind]) => ({ at: T0 + s * 1000, kind, text: 'private words' }));
const working = (...events: [number, string][]) => ({ status: { state: 'working', since: T0 - 60_000 }, tail: tail(...events) });
const beat = (seconds: number) => Math.floor((T0 + seconds * 1000) / BEAT);
type Frame = Awaited<ReturnType<typeof setup>>;
const clock = (s: Frame, seconds: number) => { s.date.now = () => Math.round(T0 + seconds * 1000); };
const begin = (s: Frame) => { clock(s, 0); s.L.evalText('(set! display-line-numbers #f)'); };
const ev = (s: Frame, code: string) => { s.L.resetOps(); return s.L.evalText(code); };
/* The frame hears what the hub now says. */
const told = async (s: Frame) => { await s.owner.list(); await s.settle(); };
/* (at NAME) is the work of an agent of the list, (rec NAME) its record. A field's picture as text, its faces and when it wants to be asked again. */
const define = (s: Frame) => ev(s, `(define (rec name) (find (lambda (r) (string=? name (ag-name r))) (vector->list (agent-list-records (agent-list)))))
  (define (at name) (agent-work (rec name)))
  (define state (lambda (name) (symbol->string (work-state (at name)))))`);
function look(s: Frame, field: string, seconds: number, on = true) {
  const v = ev(s, `(${field} ${beat(seconds)} ${on ? '#t' : '#f'})`), pieces = Array.from<any>(s.L.arr(v.cdr)); // any: Scheme pairs
  const text = pieces.map(p => p.car ?? p).join(''), faces = pieces.flatMap(p => Array.from<string>(p.car ?? p).map(() => (p.car === undefined ? '' : p.cdr.name)));
  return { next: v.car as number | false, text, faces };
}

for (const mode of ['direct', 'gen'] as const) {
  test(`${mode}: a row brings its last events and its state; events alone draw no line again`, async t => {
    const s = await setup(t, mode, hub => {
      hub.report('o_a', { title: 'a', ...working([-9, 'prompt'], [-5, 'tool_start']) });
      hub.report('o_b', { title: 'b', tail: [{ at: 'soon', kind: 'prompt' }, { at: T0, kind: 'secret' }, null, { at: -1, kind: 'prompt' }] });
      hub.report('o_c', { title: 'c', state: 'exited', ...working([-5, 'tool_start']), endedAt: T0 });
      for (const [state, title] of [['needs_you', 'd'], ['queued', 'e'], ['stalled', 'f'], ['turn_ended', 'g'], ['idle', 'h'], ['new-word', 'i']]) hub.report('o_' + title, { title, status: { state, since: T0 - 10_000 } });
      hub.report('o_w', { title: 'w', state: 'waiting_permission', pending: { message: 'May I?' } });
      hub.add('own'); hub.report('o_own', { wbSession: 'own', ...working([-4, 'tool_start'], [-2, 'tool_fail']) });
    });
    begin(s); await s.open(); define(s);
    assert.doesNotMatch(JSON.stringify(s.buffers.get('name: *Agent Session Rows*').meta.locals), /private words|secret/);
    assert.deepEqual(['a', 'b', 'd', 'e', 'f', 'g', 'h', 'i', 'w'].map(n => ev(s, `(state "${n}")`)), ['run', 'think', 'ask', 'wait', 'fail', 'done', 'idle', 'idle', 'ask']);
    assert.equal(ev(s, '(work-since (at "a"))'), beat(-5)); assert.equal(ev(s, '(work-since (at "d"))'), beat(-10));
    assert.equal(String(ev(s, '(format #f "~a" (map cdr (work-log (at "a"))))')), '(tool_start prompt)');
    const output = (n: number) => ev(s, `(work-output (at "a") ${beat(-5) + n})`) as number;
    assert.equal(output(-1), 0); assert.ok(output(0) > output(12) && output(12) > 0); assert.equal(output(24), 0);
    ev(s, '(define drawn 0) (define the-draw agent-sessions-draw!) (define (agent-sessions-draw! b) (set! drawn (+ drawn 1)) (the-draw b)) (define w (at "a"))');
    s.fake.report('o_a', { title: 'a', ...working([-5, 'tool_start'], [-4, 'tool_end']), lastAt: T0 }); await told(s);
    assert.equal(ev(s, 'drawn'), 0); assert.equal(ev(s, '(symbol->string (work-state w))'), 'think', 'the same work goes on');
    assert.equal(ev(s, '(ag-updated (rec "a"))'), T0, 'its record knows when it was last heard of');
    s.fake.report('o_a', { title: 'a', doing: 'Reads', ...working([-5, 'tool_start'], [-4, 'tool_end']) }); await told(s); assert.equal(ev(s, 'drawn'), 1);
    // By its key, a row, and the agent whose session a view shows.
    assert.equal(ev(s, '(symbol->string (work-state (agent-work "o:o_a")))'), 'think'); assert.equal(ev(s, '(symbol->string (work-state (agent-work (agent-list-row (agent-list) "o:o_a"))))'), 'think');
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

  test(`${mode}: the signs of the list: a working one moves, helpers hang on branches, and a wide window has the last half minute`, async t => {
    const s = await setup(t, mode, hub => {
      hub.report('o_a', { title: 'top', ...working([-20, 'prompt']) }); hub.report('o_q', { title: 'asks', status: { state: 'needs_you', since: T0 } });
      hub.report('o_b', { title: 'first', parent: 'o_a', ...working([-6, 'tool_start']) }); hub.report('o_b1', { title: 'deep', parent: 'o_b', ...working([-7, 'prompt']) });
      hub.report('o_c', { title: 'last', parent: 'o_a', ...working([-8, 'prompt']) });
    }, 120);
    begin(s); await s.open(); define(s);
    const open = async (name: string) => { s.point(s.at(name)); s.Ed.feedKey('TAB'); await s.settle(); }, line = (name: string) => s.screen()[s.at(name) - 1].slice(0, 14).trimEnd();
    await open('top'); await open('first');
    assert.deepEqual(['asks', 'first', 'deep', 'last'].map(line), ['● asks', '├─◩ first', '│ ╰─✢ deep', '╰─✢ last']);
    const pictures = new Set([0, .5, 1, 1.5, 2].map(at => { clock(s, at); s.Ed.motion.refresh(true); return line('top'); }));
    assert.ok(pictures.size > 1, [...pictures].join()); assert.equal(line('asks'), '● asks');
    assert.match(s.lines()[s.at('first') - 1], /^├─✻ first/, 'the text of the line stays');
    // The light of an event runs from the helper up its branch, past the ones above it.
    s.fake.report('o_c', { title: 'last', parent: 'o_a', ...working([10, 'tool_end']) }); clock(s, 10); await told(s);
    clock(s, 10 + 3.5 / 12); s.Ed.motion.refresh(true); assert.match(line('first'), /^┣─/);
    assert.doesNotMatch(s.screen()[s.at('first') - 1], /▁/);
    s.size.cols = 150; s.Ed.display.input(s.E.frame, { type: 'resize' }); await s.settle();
    assert.match(s.screen()[s.at('last') - 1], / ▁+▂?▁* {2}claude/); assert.doesNotMatch(s.screen()[s.at('asks') - 1], /▁/);
    assert.equal(new Set(['asks', 'first', 'last'].map(n => s.lines()[s.at(n) - 1].indexOf('claude'))).size, 1);
    s.Ed.feedKey('M'); await s.settle(); assert.match(s.screen()[s.at('first') - 1], /^├─◩ first/);
    await refused(() => ev(s, `(agent-tree-draw! '(("k" (("x" . no-such-face)))))`), /TEXT \. FIELD/);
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
    assert.deepEqual(['asks', 'waits', 'fails', 'done', 'rests'].map(n => state(n).text).join(''), '●◦✗✓·');
    for (const n of ['asks', 'waits', 'fails', 'done', 'rests']) assert.equal(state(n).next, false, n);
    for (const n of ['thinks', 'runs']) {
      const over = [0, 1, 2, 3].map(i => state(n, i * 4 / 12));
      assert.ok(over.every(p => p.next === 4)); assert.ok(new Set(over.map(p => p.text + p.faces)).size > 2, n);
      assert.deepEqual([state(n, 0, false), state(n, 1, false)].map(p => [p.next, p.text]), Array(2).fill([false, n === 'runs' ? '◩' : '✻']));
    }
    const trace = (name: string, at = 0, on = true) => look(s, `(motion-trace (at "${name}"))`, at, on);
    assert.deepEqual([trace('thinks').text, trace('thinks').next], ['▁'.repeat(16), false], 'a long thought is a low line');
    const runs = trace('runs');
    assert.equal(runs.text, '▁'.repeat(13) + '✗▂▁'); assert.equal(runs.next, 24); assert.equal(trace('runs', .5).next, 18);
    assert.equal(trace('runs', 6).text, '▁'.repeat(10) + '✗▂▁▁▁▁', 'what came moves to the left'); assert.equal(trace('runs', 40).next, false);
    assert.equal(trace('runs', 0, false).text, '▁'.repeat(16));
    const sap = (at: number, on = true) => look(s, '(motion-sap (at "one") \'() #t)', at, on), newest = beat(-4);
    const lit = [0, 1, 2, 3, 5].map(n => sap((newest + n + .5) * BEAT / 1000 - T0 / 1000).faces.map(f => f.startsWith('motion-run')));
    assert.deepEqual(lit, [[false, false], [false, true], [true, true], [true, true], [false, false]]);
    assert.deepEqual([sap(0).text, sap(0).next], ['╰─', false]);
    const upper = look(s, '(motion-sap (at "asks") (list (cons 4 (at "one"))) #f)', (newest + 6.5) * BEAT / 1000 - T0 / 1000);
    assert.equal(upper.text, '┣─', 'the light of a helper further down comes through');
  });

  test(`${mode}: the sea has a boat for each agent no other started, is rough where events come, swells in a long thought and is flat when nobody works`, async t => {
    const s = await setup(t, mode, hub => {
      hub.report('o_a', { title: 'a', ...working([-60, 'prompt']) });
      hub.report('o_b', { title: 'b', status: { state: 'needs_you', since: T0 } }); hub.report('o_b1', { title: 'b1', parent: 'o_b', status: { state: 'needs_you', since: T0 } });
      hub.report('o_c', { title: 'c', state: 'exited' });
    }, 81, true);
    begin(s); await s.open(); define(s);
    const top = () => s.at('need you');
    assert.equal(top(), 4, 'three lines above the heading'); assert.equal(s.lines()[1].length, 80);
    assert.equal(s.E.sel.start, 0, 'and in view');
    const rows = (at: number) => [0, 1, 2].map(k => look(s, `(list-ref sea--rows ${k})`, at)), boats = (r: ReturnType<typeof rows>) => r.map(x => x.text).join('').replace(/[ ▁-█]/g, '');
    const calm = rows(0);
    assert.equal([...boats(calm)].sort().join(''), '●✻'); assert.equal(calm[0].next, 4);
    assert.notEqual(rows(0)[1].text, rows(2)[1].text, 'a swell without any event');
    const height = (r: ReturnType<typeof rows>) => Math.max(...Array.from({ length: 80 }, (_, x) => r.reduce((n, row) => n + Math.max(0, ' ▁▂▃▄▅▆▇█'.indexOf(row.text[x])), 0)));
    const calmest = Math.max(...[0, 1, 2, 3, 4].map(n => height(rows(n))));
    ev(s, '(define drawn 0) (define the-draw agent-tree-draw!) (define (agent-tree-draw! x) (set! drawn (+ drawn 1)) (the-draw x))');
    rows(1);   // looked at in the beat in which it comes
    s.fake.report('o_a', { title: 'a', ...working([-60, 'prompt'], [0, 'tool_start'], [0, 'tool_end']) }); await told(s);
    const rough = [1, 1.2, 1.4, 1.6].map(rows);
    assert.ok(Math.max(...rough.map(height)) > calmest + 2, 'rough where something came'); assert.equal(rough[0][0].next, 2); assert.equal(rows(5)[0].next, 4);
    assert.equal(ev(s, 'drawn'), 0, 'the list is not drawn for it');
    // Wider within the same beat, it has water for every column.
    s.L.evalText('(define the-room sea--room) (define (sea--room) (+ 20 (the-room)))'); ev(s, '(agent-sea-lines sea--keys)');
    assert.equal(rows(5)[2].text.length, 100); s.L.evalText('(define sea--room the-room)'); ev(s, '(agent-sea-lines sea--keys)'); assert.equal(rows(5)[2].text.length, 80);
    // Point stays on its agent when the sea goes and comes, and the sea comes into view.
    s.point(s.at('b1')); const b = s.list(), column = b.pt - s.Ed.lineStartB(b, s.at('b1'));
    assert.equal(ev(s, '(ag-id (agent-sessions--at-point))'), 'o_b1');
    s.Ed.feedKey('S'); await s.settle();
    assert.equal(top(), 1); assert.equal(b.pt, s.Ed.lineStartB(b, s.at('b1')) + column); assert.equal(ev(s, '(kept-value "agent-sea" #t)'), false);
    s.Ed.feedKey('S'); await s.settle(); assert.equal(top(), 4); assert.equal(s.E.sel.start, 0); assert.equal(b.pt, s.Ed.lineStartB(b, s.at('b1')) + column); assert.equal(ev(s, '(kept-value "agent-sea" #t)'), true);
    s.Ed.feedKey('M'); await s.settle(); assert.equal(ev(s, 'motion-moves?'), false); assert.match(s.screen()[1], /^▁+✻▁+●▁+$/, 'at rest it is flat');
    s.Ed.feedKey('M'); await s.settle(); assert.equal(ev(s, 'motion-moves?'), true);
    s.fake.report('o_a', { title: 'a', status: { state: 'turn_ended', since: T0 }, tail: tail([-60, 'prompt']) }); await told(s);
    assert.equal(rows(3)[0].next, false); assert.match(rows(3)[1].text, /^▁+✓▁+●▁+$/); assert.match(rows(3)[2].text, /^█+$/);
    s.screen(); clock(s, 1); s.screen(); assert.equal(s.Ed.motion.timerPending, false, 'nothing ticks');
    assert.equal(rows(1)[0].next, false); s.fake.report('o_a', { title: 'a', ...working([-60, 'prompt']) }); await told(s);
    assert.equal(rows(1)[0].next, 4, 'one that begins to work at the beat of the last picture moves the water');
    // Too low, or too narrow, and as init.scm wants it.
    s.size.rows = 12; s.Ed.display.input(s.E.frame, { type: 'resize' }); await s.settle(); assert.equal(top(), 1);
    s.size.rows = 40; s.size.cols = 200; s.Ed.display.input(s.E.frame, { type: 'resize' }); await s.settle();
    assert.equal(top(), 4); assert.equal(s.lines()[1].length, 120);
    ev(s, '(set! agent-sea? #f)'); s.Ed.feedKey('r'); await s.settle(); ev(s, '(agent-sessions--redraw!)'); assert.equal(top(), 1);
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

  test(`${mode}: in a session a light runs over the row at work, and up the branch of a helper that works; what is over stands still`, async t => {
    const id = { host: 'test', harness: 'claude', sessionId: 'one' }, top = { ...id, key: 'test/claude/one', title: 'top' }, sub = { ...id, key: 'test/claude/one/a_1', title: 'sub', parent: 'o_a' };
    const s = await setup(t, mode, hub => {
      const tree = hub.report('o_a', { ...top, ...working([-30, 'prompt'], [-20, 'tool_start']) });
      tree.head = { ...tree.head, name: 'top', state: 'running', trail: [] };
      tree.you('Water the 🌱 garden'); tree.says('I look first.'); tree.tool('Bash', 'npm run water');
      hub.report('o_a/a_1'); hub.observed.delete('o_a/a_1'); hub.report('o_sub', { ...sub, ...working([-30, 'prompt']) });
    }, 160), tree = s.fake.trees.get('o_a')!;
    after(t, () => { s.L.evalText('(set! run-with-timer (lambda args #f))'); for (const b of [...s.E.buffers]) if (/^\*(?:Session|Entry)/.test(b.name)) s.Ed.retireOwnedBuffer(b, () => true); });
    begin(s); await s.open(); s.point(s.at('top')); s.Ed.feedKey('RET', true, undefined, true); for (let i = 0; i < 6; i++) await s.settle();
    ev(s, '(if session--timer (cancel-timer session--timer))');
    const spans = () => Array.from<any, string>(s.E.current.textProperties?.get('motion') ?? [], m => s.E.current.text.slice(m.s, m.e));   // any: the frame's spans
    const poll = async () => { ev(s, '(session--beat)'); for (let i = 0; i < 6; i++) await s.settle(); };
    const lit = (at: number) => { const v = ev(s, `(let ((f (get-text-property ${s.E.current.textProperties.get('motion')[0].s + 1} 'motion))) (set! f-now f) (f-now ${beat(at)} #t))`); return Array.from<any>(s.L.arr(v.cdr)).filter(p => p.cdr && /^motion/.test(p.cdr.name)).map(p => p.car + ':' + p.cdr.name.slice(7)).join(' '); }; // any: Scheme pairs
    ev(s, '(define f-now #f)');
    assert.deepEqual(spans(), ['npm run water'], 'the call that runs, not the prompt above it');
    assert.notEqual(lit(0), lit(.5)); assert.match(lit(.5) + lit(1), /think-5/); assert.doesNotMatch(lit(.5), /run/);
    s.fake.report('o_a', { ...top, ...working([-20, 'tool_start'], [3, 'tool_end']) }); clock(s, 3); s.fake.trees.set('o_a', tree); await told(s);
    assert.match(lit(3.5), /run-5/, 'an event is bright'); assert.equal(ev(s, `(car (f-now ${Math.ceil(beat(3) / 72) * 72 + 50} #t))`), 3, 'it rests between, but looks for the next event');
    // Nothing runs now, but the agent is at work: a long thought.
    tree.result(tree.rows.length, 'wet'); await poll();
    assert.match(s.E.current.text, /\n {2}At work\n$/); assert.deepEqual(spans(), ['At work']);
    const here = () => s.E.current.text.split('\n')[s.Ed.lineNoB(s.E.current, s.E.current.pt) - 1].trim();
    s.Ed.feedKey('G', true, undefined, true); await s.settle(); assert.equal(here(), 'Run   npm run water', 'it is no entry to stop at');
    tree.tool('Read', 'beds.txt', 'three'); tree.tool('Bash', 'npm run rake'); await poll();
    assert.equal(here(), 'Run   npm run rake ◩ running', 'who stands at the end stays there');
    tree.result(tree.rows.length, 'raked'); await poll(); assert.equal(here(), 'Run   npm run rake'); assert.deepEqual(spans(), ['At work']);
    // A helper at work moves on its branch, and nothing above it does.
    const call = tree.tool('Agent', 'Count the beds'); tree.helper(call, 'a_1', { says: 'Count the beds' }); await poll();
    assert.match(s.E.current.text, /├─ Helper Count the beds ◩ running\n$/); assert.deepEqual(spans(), ['├─', '◩'], 'its sign breathes, also while it says nothing');
    s.fake.report('o_sub', { ...sub, ...working([5, 'tool_start']) }); clock(s, 5); await told(s);
    assert.equal(lit(5 + 2.5 / 12), '┣:run-5 ━:run-4');
    ev(s, "(set! motion-moves? #f)"); assert.equal(String(ev(s, `(car (f-now ${beat(6)} #f))`)), 'false');
    // It is over.
    Object.assign(tree.head, { state: 'done' }); tree.result(call, 'Three'); Object.assign(tree.workers[0], { state: 'done', tick: ++tree.tick }); await poll();
    assert.deepEqual(spans(), []); assert.doesNotMatch(s.E.current.text, /At work|running/);
  });
}
