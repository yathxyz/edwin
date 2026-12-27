// The session list in Scheme (scm/agent-sessions.scm), in both evaluators: an in-process owner publishes into the
// frame as native Edwin's does and reads the repository's mock hub over loopback. Synthetic sessions only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LIST, ROWS, refused, setup } from './agent-list-frame.mts';

/** A session named after its id, last changed at UPDATEDAT. */
const at = (s: Record<string, any>, updatedAt: number) => { s.acp.title = s.sid; return Object.assign(s, { updatedAt }); }; // any: wire fixtures

for (const mode of ['direct', 'gen'] as const) {
  test(`${mode}: waiting rows first, then live by recency, then the latest five exited; e, TAB and the page route toggle`, async t => {
    const s = await setup(t, mode, hub => {
      at(hub.add('quiet'), 5); at(hub.add('busy'), 9);
      const w = at(hub.add('asking'), 1); w.acp.pending = [{ req: 1, kind: 'permission', title: 'Run' }];
      for (let i = 1; i <= 7; i++) Object.assign(at(hub.add(`gone-${i}`), 10 + i), { alive: false, state: 'exited' });
      hub.observed.set('o_seen', { id: 'o_seen', host: 'remote', harness: 'codex', project: 'demo', state: 'running', title: 'Reported work', lastAt: 7 });
    });
    await s.open();
    const ids = () => s.lines().slice(2, -1).map(l => l.split(' ')[0]);
    assert.deepEqual(ids(), ['asking', 'busy', 'Reported', 'quiet', 'Ended', 'gone-7', 'gone-6', 'gone-5', 'gone-4', 'gone-3']);
    assert.equal(s.L.evalText('truncate-lines'), true, 'an agent is one line however narrow the window');
    assert.match(s.lines()[0], /^Agents — /);
    assert.match(s.lines()[s.at('Ended —') - 1], /Ended — 5 of 7 shown \[e \/ TAB: show all/);
    assert.match(s.lines()[2], /^asking +waiting for permission /);
    await refused(() => s.L.call('agent-sessions-toggle-exited-row', []), /This line counts no ended agents/);
    s.Ed.feedKey('e'); await s.settle();
    assert.match(s.lines()[s.at('Ended —') - 1], /7 of 7 shown \[e \/ TAB: show the latest 5/);
    s.point(s.at('Ended —')); s.Ed.feedKey('TAB'); await s.settle();
    assert.match(s.lines()[s.at('Ended —') - 1], /5 of 7/);
    assert.equal(s.E.current, s.list(), 'TAB on the group line opens nothing');
    // The page route: no keys, the same buffer id, the list not shown by the call.
    const other = s.Ed.getBufferCreate('elsewhere'); s.Ed.setWindowBuffer(other); s.E.current = other;
    await refused(() => s.L.call('agent-sessions-toggle-exited', []), /No agent session list here/);
    assert.equal(await s.Ed.agentSessions.rpc('agent-sessions'), LIST); assert.equal(s.E.current, other);
    assert.equal(await s.Ed.agentSessions.rpc('agent-sessions-toggle-exited'), LIST);
    assert.match(s.lines()[s.at('Ended —') - 1], /7 of 7/);
    assert.equal(await s.Ed.agentSessions.show(LIST), s.list()); assert.equal(s.E.current, s.list());
    assert.equal(s.L.call('agent-sessions-toggle-exited', [s.list()]), false, 'commands keep their #f result');
    assert.equal(s.calls.filter(c => c[0] === 'agent-sessions-toggle-exited').length, 0, 'the toggle is the frame’s, never the hub’s');
    // TAB toggles only on the exited group's heading, whatever other groups Scheme heads.
    s.L.evalText(`(define (agent-sessions-group-line group shown total expanded?) (format #f "~a: ~a of ~a" group shown total))`);
    s.L.call('agent-sessions-toggle-exited', [s.list()]);
    assert.match(s.lines()[s.at('exited:') - 1], /exited: 7 of 7/);
    for (const other of ['waiting:', 'active:']) {
      s.point(s.at(other));
      await refused(() => s.L.call('agent-sessions-toggle-exited-row', []), /This line counts no ended agents/);
    }
    assert.match(s.lines()[s.at('exited:') - 1], /exited: 7 of 7/);
    s.point(s.at('exited:')); assert.equal(s.L.call('agent-sessions-toggle-exited-row', []), false);
    assert.match(s.lines()[s.at('exited:') - 1], /exited: 5 of 7/);
  });

  test(`${mode}: RET opens the displayed incarnation; a replaced one only after r`, async t => {
    const s = await setup(t, mode, hub => {
      at(hub.add('alpha'), 2);
      hub.report('o_seen', { title: 'Reported work' });
    });
    await s.open();
    s.point(s.at('Reported work'));
    assert.throws(() => s.Ed.agentSessions.selected(), /The hub does not run this session/);
    await refused(() => s.run('(agent-row-open (vector-ref (agent-sessions--row-at (agent-list) (line-number-at-pos)) 0))'), /The hub does not run this session; agent-tree-open/);
    s.Ed.feedKey('c'); await s.settle();
    assert.equal(s.fake.calls.filter(c => c.method !== 'GET').length, 0, 'no hub action on a session it does not run');
    const old = s.fake.sessions.get('alpha')!, epoch = old.createdAt;
    s.point(s.at('alpha')); s.Ed.feedKey('RET'); await s.settle();
    assert.deepEqual(s.opens().at(-1), ['agent-session-open', 'alpha', epoch]);
    assert.equal(s.E.current.meta.locals.agentSession.epoch, epoch);
    // The hub replaces alpha; this list shows the old incarnation until it is refreshed.
    await s.Ed.agentSessions.show(LIST);
    const next = Object.assign(s.fake.add('alpha'), { createdAt: epoch + 1 }); next.acp.title = 'Second life';
    s.point(s.at('alpha'));
    await refused(() => s.run('(agent-session-open-row)'), /replaced/);
    assert.equal(s.E.current, s.list()); assert.ok(!s.list().text.includes('Second life'));
    s.Ed.feedKey('r'); await s.settle();
    assert.ok(s.list().text.includes('Second life'));
    s.point(s.at('Second life')); s.Ed.feedKey('RET'); await s.settle();
    assert.deepEqual(s.opens().at(-1), ['agent-session-open', 'alpha', epoch + 1]);
    assert.equal(s.E.current.meta.locals.agentSession.epoch, epoch + 1);
  });

  test(`${mode}: a row handle opens only the session it was given for; a stale one or a sid string opens nothing`, async t => {
    const s = await setup(t, mode, hub => { at(hub.add('first'), 2); at(hub.add('second'), 1); });
    await s.open();
    s.L.evalText(`(define (row-handle k) (let ((v (agent-list))) (vector-ref (vector-ref (agent-rows (vector-ref v 0) k 1) 0) 0)))
      (define kept (row-handle 0))`);
    s.point(s.at('second'));
    const before = s.opens().length;
    await refused(() => s.run('(agent-row-open "second")'), /Expected an agent session row/);
    await refused(() => s.run('(agent-row-open (vector-ref (agent-list) 0))'), /Expected an agent session row/);
    // A handle names the incarnation it showed: after a replacement and a refresh it is stale even on its row.
    const first = s.fake.sessions.get('first')!; Object.assign(s.fake.add('first'), { createdAt: first.createdAt + 1, updatedAt: 2 });
    s.Ed.feedKey('r'); await s.settle(); s.point(s.at('first'));
    await refused(() => s.run('(agent-row-open kept)'), /was replaced; refresh the list/);
    s.L.call('kill-buffer', [s.list()]);
    await refused(() => s.run('(agent-row-open kept)'), /session list was killed/);
    assert.equal(s.opens().length, before, 'the hub was never asked');
    await s.open(); s.point(s.at('second')); await s.run('(agent-row-open (row-handle 0))');
    assert.equal(s.E.current.meta.locals.agentSession.sid, 'first');
  });

  test(`${mode}: Scheme lays out only changed rows, and a redefinition shows on the next redraw`, async t => {
    const s = await setup(t, mode, hub => { for (let i = 0; i < 30; i++) at(hub.add(`s${i}`), i); });
    await s.open();
    s.L.evalText(`(define laid 0)
      (define plain-layout agent-sessions-row-layout)
      (define (agent-sessions-row-layout row) (set! laid (+ laid 1)) (plain-layout row))`);
    s.Ed.feedKey('e'); await s.settle();
    assert.equal(s.L.get('laid'), 30, 'a new procedure lays out every row once');
    const changed = s.fake.sessions.get('s3')!; changed.acp.title = 'Changed title'; changed.updatedAt = 100;
    s.point(s.at('s3 ')); s.owner.event('session', changed); await s.settle();
    assert.equal(s.Ed.lineNoB(s.list(), s.list().pt), 3, 'point stays on its session when a live update moves it');
    assert.equal(s.L.get('laid'), 31, 'one changed session, one call');
    assert.match(s.lines()[2], /^Changed title/);
    s.Ed.feedKey('r'); await s.settle();
    assert.equal(s.L.get('laid'), 31, 'a refresh with nothing changed calls Scheme for no row');
    s.L.evalText(`(define (agent-sessions-row-layout row)
      (vector 'active (vector-ref row 10) (list (string-append "#" (vector-ref row 0)) "" "" "" "" "" "")))`);
    s.Ed.feedKey('e'); await s.settle();
    assert.match(s.lines()[2], /^#s0 /, 'the redefinition took effect on the next redraw, oldest first');
    s.L.evalText(`(set! agent-sessions-columns '(("WHO" . 6)))
      (define (agent-sessions-row-layout row) (vector 'active 0 (list (vector-ref row 0))))`);
    s.Ed.feedKey('e'); await s.settle();
    assert.equal(s.lines()[1], 'WHO'); assert.equal(s.lines()[2], 's0');
    // Which line point lands on after a refresh is Scheme's, bounded to the buffer.
    s.point(s.at('s9')); s.L.evalText(`(define (agent-sessions-point-line new-line old-line) (if new-line 5 old-line))`);
    s.Ed.feedKey('r'); await s.settle();
    assert.equal(s.Ed.lineNoB(s.list(), s.list().pt), 5);
    s.L.evalText(`(define (agent-sessions-point-line new-line old-line) 1000)`); s.Ed.feedKey('r'); await s.settle();
    assert.equal(s.Ed.lineNoB(s.list(), s.list().pt), s.lines().length - 1);
    // A failing hook is reported and the host places point itself: the list is never left half updated.
    s.L.evalText(`(define (agent-sessions-row-layout row) (vector 'active (- (vector-ref row 10)) (list (vector-ref row 0))))
      (define (agent-sessions-point-line new-line old-line) "s3")`);
    assert.equal(s.L.call('agent-sessions-toggle-exited', []), false);
    assert.match(s.E.echo, /must return a line number/);
    s.point(s.at('s7')); s.E.echo = '';
    const moved = s.fake.sessions.get('s7')!; moved.updatedAt = 500; s.owner.event('session', moved); await s.settle();
    assert.equal(s.lines()[2], 's7');
    assert.equal(s.Ed.lineNoB(s.list(), s.list().pt), 3, 'point stays on its session when the hook fails');
    assert.match(s.E.echo, /must return a line number/);
    s.L.evalText(`(define (agent-sessions-point-line new-line old-line) (error "point hook broke"))`);
    s.point(s.lines().length - 1);
    assert.equal(s.L.call('agent-sessions-toggle-exited', []), false);
    assert.equal(s.Ed.lineNoB(s.list(), s.list().pt), s.lines().length - 1); assert.match(s.E.echo, /point hook broke/);
  });

  test(`${mode}: an update keeps the column, so a narrow window can show the right-hand columns while agents run`, async t => {
    const s = await setup(t, mode, hub => { at(hub.add('first'), 2); at(hub.add('second'), 1); });
    await s.open();
    const b = s.list(), column = () => b.pt - s.Ed.lineStartB(b, s.Ed.lineNoB(b, b.pt)), end = (line: number) => s.lines()[line - 1].length;
    s.point(s.at('second')); b.pt += 40;
    const moved = s.fake.sessions.get('second')!; moved.updatedAt = 100; s.owner.event('session', moved); await s.settle();
    assert.match(s.lines()[s.Ed.lineNoB(b, b.pt) - 1], /^second/); assert.equal(column(), 40);
    // Nor does it leave the line when that gets shorter.
    s.L.evalText(`(define (agent-sessions-row-layout row) (vector 'active 0 (list (vector-ref row 0) "" "" "" "" "" "")))`); s.Ed.feedKey('e'); await s.settle();
    assert.match(s.lines()[s.Ed.lineNoB(b, b.pt) - 1], /^second/); assert.ok(column() <= end(s.Ed.lineNoB(b, b.pt)));
  });

  test(`${mode}: what Scheme is given and what it returns are bounded`, async t => {
    const s = await setup(t, mode, hub => {
      for (let i = 0; i < 100; i++) at(hub.add(`r${i}`), i);
      const loud = at(hub.add('loud'), 1000); loud.acp.title = 'line one\nline two\u0007 ' + 'z'.repeat(236) + '😀'.repeat(900);
    });
    await s.open();
    assert.equal(s.L.evalText('(vector-length (agent-rows (vector-ref (agent-list) 0) 0 1000))'), 64, 'a page holds at most 64 rows');
    assert.equal(s.L.evalText('(vector-length (agent-rows (vector-ref (agent-list) 0) 100 64))'), 1);
    await refused(() => s.L.evalText('(agent-rows (vector-ref (agent-list) 0) -1 1)'), /non-negative integer/);
    s.L.evalText(`(define seen '())
      (define plain-layout agent-sessions-row-layout)
      (define (agent-sessions-row-layout row) (set! seen (cons row seen)) (plain-layout row))`);
    s.Ed.feedKey('e'); await s.settle();
    const given = s.L.arr(s.L.get('seen')) as unknown[][];
    assert.equal(given.length, 101);
    const loud = given.find(r => r[0] === 'loud')!;
    assert.equal(loud[11], 'line one line two  ' + 'z'.repeat(236), 'labels reach Scheme cut to 256 units, at a whole character');
    assert.ok(given.every(r => r.every(x => typeof x !== 'string' || !/[\u0000-\u001f]/.test(x))), 'and with controls blanked');
    const set = (code: string) => { s.L.evalText(code); return s.L.call('agent-sessions-toggle-exited', []); };
    s.L.evalText(`(define (agent-sessions-row-layout row) (vector 'active 0 (list (make-string 900 #\\a) (string #\\b #\\newline #\\c) "" "" "" "" "")))`);
    set('#t');
    const row = s.lines()[2];
    assert.equal(row.split('  ')[0], 'a'.repeat(55) + '…', 'a cell is cut to its column');
    assert.ok(row.includes('b c'), 'a cell is one line'); assert.equal(s.lines().length, 104);
    await refused(() => set(`(define (agent-sessions-row-layout row) (list 'active 0 '()))`), /must return #\(GROUP ORDER CELLS\)/);
    await refused(() => set(`(define (agent-sessions-row-layout row) (vector 'elsewhere 0 '("" "" "" "" "" "" "")))`), /group that agent-sessions-groups does not list/);
    await refused(() => set(`(define (agent-sessions-row-layout row) (vector 'active "soon" '("" "" "" "" "" "" "")))`), /ORDER must be a finite real/);
    await refused(() => set(`(define (agent-sessions-row-layout row) (vector 'active 0 '("only")))`), /must give 7 cells/);
    await refused(() => set(`(define (agent-sessions-row-layout row) (vector 'active 0 '(1 "" "" "" "" "" "")))`), /string/);
    await refused(() => set(`(set! agent-sessions-columns (make-list 17 '("X" . 1)))`), /1 to 16 columns/);
    await refused(() => set(`(set! agent-sessions-columns '(("X" . 257)))`), /WIDTH from 1 to 256/);
    s.L.evalText(`(set! agent-sessions-columns '(("X" . 4)))`);
    set(`(define (agent-sessions-row-layout row) (vector 'exited 0 (list (vector-ref row 0))))
      (define (agent-sessions-heading status) (string-append "top" (string #\\newline) (make-string 900 #\\h)))
      (define (agent-sessions-group-line group shown total expanded?) (string-append "group" (string #\\return) (make-string 900 #\\g)))`);
    assert.equal(s.lines()[0], ('top ' + 'h'.repeat(900)).slice(0, 256), 'the heading is one line of at most 256 units');
    assert.equal(s.lines()[2], ('group ' + 'g'.repeat(900)).slice(0, 256), 'and so is a group line');
  });

  test(`${mode}: helpers stand beneath the agent that started them at any depth, with their state in words; / finds any of them`, async t => {
    const s = await setup(t, mode, hub => {
      hub.report('o_top', { title: 'Page work', lastAt: 1 }); hub.report('o_mid', { title: 'Look at fonts', parent: 'o_top', state: 'background', lastAt: 9 });
      hub.report('o_low', { title: 'Count glyphs', parent: 'o_mid', state: 'waiting_permission', pending: { title: 'Bash: rm -r build' }, lastAt: 2 });
      hub.report('o_old', { title: 'Old helper', parent: 'o_top', state: 'exited', lastAt: 3 }); hub.report('o_calm', { title: 'Other work', lastAt: 20 });
    });
    await s.open();
    const rows = () => s.lines().slice(2, -1).map(l => l.trimEnd());
    assert.match(rows()[0], /^Page work +running/, 'first, since a helper below waits'); assert.match(rows()[1], /^  Look at fonts +waiting on a process/);
    assert.match(rows()[2], /^    Count glyphs +waiting for permission/); assert.match(rows()[3], /^  1 ended helper \[e \/ TAB: show\]/); assert.match(rows()[4], /^Other work/);
    s.point(6); s.Ed.feedKey('TAB'); await s.settle(); assert.match(rows()[3], /^  Old helper +ended/);
    for (const k of ['/', ...'glyph', 'RET']) s.Ed.feedKey(k, true, undefined, true);
    await s.settle(); await s.settle();
    assert.equal(s.E.current.name, '*Combined: Count glyphs*'); s.L.evalText('(cancel-timer session--timer)');
  });

  test(`${mode}: killing the list ends its subscription; the next open starts a new one`, async t => {
    const s = await setup(t, mode, hub => { hub.add('one'); });
    await s.open();
    const data = s.buffers.get(ROWS);
    assert.ok(data && data.name.startsWith(' '), 'the rows arrive in a hidden buffer');
    assert.equal(s.owner.listOpened, true);
    s.L.call('kill-buffer', [s.list()]); await s.settle();
    assert.ok(!s.E.buffers.includes(data), 'the host retires what it subscribed to');
    assert.equal(s.owner.listOpened, false);
    await s.open();
    assert.ok(s.list().text.includes('Work')); assert.equal(s.owner.listOpened, true);
  });
}
