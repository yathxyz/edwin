// The session list in Scheme (scm/agent-sessions.scm), in both evaluators: an in-process owner publishes into the
// frame as native Edwin's does and reads the repository's mock hub over loopback. Synthetic sessions only.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { freshFrame } from './frame-runtime.mts';
import { FakeAgentHub } from './fake-agent-hub.mts';
import { AgentSessionOwner, installAgentSessionCommands } from '../server/agent-session-owner.mts';

type Runtime = any; // any: Edwin's core (src) is outside this program's types
const LIST = 'name:*Agent Sessions*', ROWS = 'name: *Agent Session Rows*';
const refused = async (f: () => unknown, re: RegExp) => assert.rejects(async () => { await f(); }, re);
let probes = 0;

async function setup(t: TestContext, mode: 'direct' | 'gen', fill: (hub: FakeAgentHub) => void) {
  const fake = await new FakeAgentHub().start(); fill(fake);
  const ctx = freshFrame(mode), { Ed, L } = ctx as Runtime, E = Ed.E;
  Ed.boot({ host: (ctx as Runtime).EdHost });
  Ed.makeFrame(null, { backend: { size: () => ({ cols: 200, rows: 40 }), draw() {} } });
  Ed.installAgentSessions(true);
  const FrameError = vm.runInContext('Error', ctx), buffers = new Map<string, Runtime>(), kills = new Set<(id: string) => void>();
  const updateLocals = (id: string, locals: Record<string, unknown>) => {
    const b = buffers.get(id); if (!b) return;
    b.meta = { ...b.meta, locals }; Ed.hooks.bufferMeta?.(b, locals, b.ver);
  };
  const owner = new AgentSessionOwner({
    config: { url: fake.url, tokenFile: '/unused', allowCleartext: false, steer: true },
    http: { open() { throw new Error('requests go through the fixture'); } },
    readCredential: () => fake.token, hash: (s: string) => s,
    onKill(fn) { kills.add(fn); return () => { kills.delete(fn); }; },
    locals: id => buffers.get(id)?.meta?.locals, updateLocals, notify() {},
    yieldTurn: () => new Promise(resolve => setTimeout(resolve, 0)),
    publish(view) {
      if (!view.valid()) throw new Error('Agent view was closed; reopen it');
      const id = 'name:' + view.name;
      let b = buffers.get(id);
      if (!b) { b = Ed.getBufferCreate(String(L.call('generate-new-buffer-name', [view.name]))); b.id = id; buffers.set(id, b); }
      if (b.mode !== view.mode) Ed.switchMajorMode(b, view.mode);
      Ed.applyLineDiff(b, view.text, 'server'); b.modified = false; b.readOnly = true;
      updateLocals(id, view.locals);
    },
  });
  owner.token = () => fake.token;
  owner.request = async (method, route, body) => {
    const r = await fetch(`${fake.url}/v1/${route}`, { method, headers: { authorization: `Bearer ${fake.token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const value = await r.json() as Record<string, any>; // any: hub wire JSON
    if (!r.ok) throw Object.assign(new Error(value.error || 'hub error'), { status: r.status });
    return value;
  };
  const commands = new Map<string, (args: unknown[]) => unknown>(), calls: unknown[][] = [];
  installAgentSessionCommands(owner, (name, fn) => { commands.set(name, fn); }, () => { throw new Error('no files'); });
  Ed.hooks.localAgentSessions = {
    // As native Edwin's adapter does, the hub's refusals reach the frame as its own errors.
    async call(cmd: string, args: unknown[]) {
      calls.push([cmd, ...args]);
      try { return await commands.get(cmd)!(args); } catch (e) { throw new FrameError((e as Error).message); }
    },
    open: (id: string) => buffers.get(id) ?? E.buffers.find((b: Runtime) => String(b.id) === id),
    origin: () => null,
  };
  const killed = Ed.hooks.bufferKilled;
  Ed.hooks.bufferKilled = (b: Runtime) => { if (buffers.get(String(b.id)) === b) { buffers.delete(String(b.id)); for (const fn of kills) fn(String(b.id)); } killed?.(b); };
  t.after(async () => { owner.stop(); await fake.stop(); });
  const settle = async () => { for (let i = 0; i < 3; i++) { await Ed.whenIdle(); await owner.listJob; await new Promise(r => setTimeout(r, 0)); } };
  const list = () => E.buffers.find((b: Runtime) => Ed.agentSessions.isList(b));
  const lines = () => list().text.split('\n') as string[];
  const at = (needle: string) => lines().findIndex(l => l.includes(needle)) + 1;
  const point = (line: number) => { const b = list(); b.pt = Ed.lineStartB(b, line); };
  const opens = () => calls.filter(c => c[0] === 'agent-session-open');
  // Run CODE as a cooperative command, as a key would; host refusals reject.
  const run = (code: string) => {
    const name = `probe-${++probes}`;
    L.evalText(`(define-command (${name}) (interactive) ${code}) (set-command-cooperative! '${name})`);
    return Ed.callInteractively(L.intern(name));
  };
  const open = async () => { Ed.feedKey('<cmd:agent-sessions>', true); await settle(); assert.equal(E.current, list()); };
  return { fake, owner, Ed, L, E, buffers, calls, settle, list, lines, at, point, opens, open, run };
}
const at = (s: Record<string, any>, updatedAt: number) => Object.assign(s, { updatedAt }); // any: wire fixtures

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
    assert.deepEqual(ids(), ['asking', 'busy', 'o_seen', 'quiet', 'Exited', 'gone-7', 'gone-6', 'gone-5', 'gone-4', 'gone-3']);
    assert.match(s.lines()[0], /^Agent Sessions — /);
    assert.match(s.lines()[s.at('Exited') - 1], /Exited sessions — 5 of 7 shown \[e \/ TAB: show all/);
    assert.match(s.lines()[2], /^asking +WAIT /);
    await refused(() => s.L.call('agent-sessions-toggle-exited-row', []), /No exited-session group on this line/);
    s.Ed.feedKey('e'); await s.settle();
    assert.match(s.lines()[s.at('Exited') - 1], /7 of 7 shown \[e \/ TAB: show latest 5/);
    s.point(s.at('Exited')); s.Ed.feedKey('TAB'); await s.settle();
    assert.match(s.lines()[s.at('Exited') - 1], /5 of 7/);
    assert.equal(s.E.current, s.list(), 'TAB on the group line opens nothing');
    // The page route: no keys, the same buffer id, the list not shown by the call.
    const other = s.Ed.getBufferCreate('elsewhere'); s.Ed.setWindowBuffer(other); s.E.current = other;
    await refused(() => s.L.call('agent-sessions-toggle-exited', []), /No agent session list here/);
    assert.equal(await s.Ed.agentSessions.rpc('agent-sessions'), LIST); assert.equal(s.E.current, other);
    assert.equal(await s.Ed.agentSessions.rpc('agent-sessions-toggle-exited'), LIST);
    assert.match(s.lines()[s.at('Exited') - 1], /7 of 7/);
    assert.equal(await s.Ed.agentSessions.show(LIST), s.list()); assert.equal(s.E.current, s.list());
    assert.equal(s.L.call('agent-sessions-toggle-exited', [s.list()]), false, 'commands keep their #f result');
    assert.equal(s.calls.filter(c => c[0] === 'agent-sessions-toggle-exited').length, 0, 'the toggle is the frame’s, never the hub’s');
    // TAB toggles only on the exited group's heading, whatever other groups Scheme heads.
    s.L.evalText(`(define (agent-sessions-group-line group shown total expanded?) (format #f "~a: ~a of ~a" group shown total))`);
    s.L.call('agent-sessions-toggle-exited', [s.list()]);
    assert.match(s.lines()[s.at('exited:') - 1], /exited: 7 of 7/);
    for (const other of ['waiting:', 'active:']) {
      s.point(s.at(other));
      await refused(() => s.L.call('agent-sessions-toggle-exited-row', []), /No exited-session group on this line/);
    }
    assert.match(s.lines()[s.at('exited:') - 1], /exited: 7 of 7/);
    s.point(s.at('exited:')); assert.equal(s.L.call('agent-sessions-toggle-exited-row', []), false);
    assert.match(s.lines()[s.at('exited:') - 1], /exited: 5 of 7/);
  });

  test(`${mode}: RET opens the displayed incarnation; an observed row opens read-only; a replaced one only after r`, async t => {
    const s = await setup(t, mode, hub => {
      at(hub.add('alpha'), 2);
      hub.observed.set('o_seen', { id: 'o_seen', host: 'remote', harness: 'codex', project: 'demo', state: 'running', title: 'Reported work', lastAt: 1 });
    });
    await s.open();
    s.point(s.at('o_seen')); s.Ed.feedKey('RET'); await s.settle();
    assert.deepEqual(s.opens().at(-1), ['agent-session-open', 'o_seen']);
    assert.equal(s.E.current.id, 'name:*Agent Observed: o_seen*');
    assert.match(s.E.current.text, /read-only/); assert.equal(s.E.current.readOnly, true);
    assert.throws(() => s.Ed.agentSessions.selected(), /read-only and cannot be steered/);
    s.Ed.feedKey('c'); await s.settle();
    assert.equal(s.fake.calls.filter(c => c.method !== 'GET').length, 0, 'nothing acts on a reported session');
    await s.Ed.agentSessions.show(LIST);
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
    assert.deepEqual({ ...s.Ed.agentSessions.identity('alpha') }, { sid: 'alpha', epoch: epoch + 1 });
    s.point(s.at('alpha')); s.Ed.feedKey('RET'); await s.settle();
    assert.deepEqual(s.opens().at(-1), ['agent-session-open', 'alpha', epoch + 1]);
    assert.equal(s.E.current.meta.locals.agentSession.epoch, epoch + 1);
  });

  test(`${mode}: a redefined RET cannot open another row, a stale handle or a sid string`, async t => {
    const s = await setup(t, mode, hub => { at(hub.add('first'), 2); at(hub.add('second'), 1); });
    await s.open();
    s.L.evalText(`(define (row-handle k) (let ((v (agent-list))) (vector-ref (vector-ref (agent-rows (vector-ref v 0) k 1) 0) 0)))
      (define kept (row-handle 0))`);
    s.point(s.at('second'));
    const before = s.opens().length;
    await refused(() => s.run('(agent-row-open (row-handle 0))'), /Point is no longer on that row/);
    await refused(() => s.run('(agent-row-open "second")'), /Expected an agent session row/);
    await refused(() => s.run('(agent-row-open (vector-ref (agent-list) 0))'), /Expected an agent session row/);
    s.L.evalText(`(define-command (agent-session-open-row) (interactive) (agent-row-open (row-handle 0)))
      (set-command-cooperative! 'agent-session-open-row)`);
    s.Ed.feedKey('RET'); await s.settle();
    assert.equal(s.E.current, s.list()); assert.equal(s.opens().length, before, 'the hub was never asked');
    // A handle names the incarnation it showed: after a replacement and a refresh it is stale even on its row.
    const first = s.fake.sessions.get('first')!; Object.assign(s.fake.add('first'), { createdAt: first.createdAt + 1, updatedAt: 2 });
    s.Ed.feedKey('r'); await s.settle(); s.point(s.at('first'));
    await refused(() => s.run('(agent-row-open kept)'), /Point is no longer on that row/);
    // From another buffer, and from a killed list.
    const other = s.Ed.getBufferCreate('elsewhere'); s.Ed.setWindowBuffer(other); s.E.current = other;
    await refused(() => s.run('(agent-row-open kept)'), /not in the selected session list/);
    s.L.call('kill-buffer', [s.list()]);
    await refused(() => s.run('(agent-row-open kept)'), /session list was killed/);
    assert.equal(s.opens().length, before);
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
    assert.match(s.lines()[2], /^s3 .*Changed title/);
    s.Ed.feedKey('r'); await s.settle();
    assert.equal(s.L.get('laid'), 31, 'a refresh with nothing changed calls Scheme for no row');
    s.L.evalText(`(define (agent-sessions-row-layout row)
      (vector 'active (vector-ref row 10) (list (string-append "#" (vector-ref row 0)) "" "" "" "" "" "" "")))`);
    s.Ed.feedKey('e'); await s.settle();
    assert.match(s.lines()[2], /^#s0 /, 'the redefinition took effect on the next redraw, oldest first');
    s.L.evalText(`(set! agent-sessions-columns '(("WHO" . 6)))
      (define (agent-sessions-row-layout row) (vector 'active 0 (list (vector-ref row 0))))`);
    s.Ed.feedKey('e'); await s.settle();
    assert.equal(s.lines()[1], 'WHO'); assert.equal(s.lines()[2], 's0 ');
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
    s.point(s.at('s7 ')); s.E.echo = '';
    const moved = s.fake.sessions.get('s7')!; moved.updatedAt = 500; s.owner.event('session', moved); await s.settle();
    assert.equal(s.lines()[2], 's7 ');
    assert.equal(s.Ed.lineNoB(s.list(), s.list().pt), 3, 'point stays on its session when the hook fails');
    assert.match(s.E.echo, /must return a line number/);
    s.L.evalText(`(define (agent-sessions-point-line new-line old-line) (error "point hook broke"))`);
    s.point(s.lines().length - 1);
    assert.equal(s.L.call('agent-sessions-toggle-exited', []), false);
    assert.equal(s.Ed.lineNoB(s.list(), s.list().pt), s.lines().length - 1); assert.match(s.E.echo, /point hook broke/);
  });

  test(`${mode}: what Scheme is given and what it returns are bounded`, async t => {
    const s = await setup(t, mode, hub => {
      for (let i = 0; i < 100; i++) at(hub.add(`r${i}`), i);
      const loud = at(hub.add('loud'), 1000); loud.acp.title = 'line one\nline two\u0007 ' + 'z'.repeat(2000);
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
    assert.equal((loud[7] as string).length, 256, 'labels reach Scheme cut to 256 units');
    assert.ok(given.every(r => r.every(x => typeof x !== 'string' || !/[\u0000-\u001f]/.test(x))), 'and with controls blanked');
    const set = (code: string) => { s.L.evalText(code); return s.L.call('agent-sessions-toggle-exited', []); };
    s.L.evalText(`(define (agent-sessions-row-layout row) (vector 'active 0 (list (make-string 900 #\\a) (string #\\b #\\newline #\\c) "" "" "" "" "" "")))`);
    set('#t');
    const row = s.lines()[2];
    assert.equal(row.split('  ')[0], 'a'.repeat(17) + '…', 'a cell is cut to its column');
    assert.ok(row.includes('b c'), 'a cell is one line'); assert.equal(s.lines().length, 104);
    await refused(() => set(`(define (agent-sessions-row-layout row) (list 'active 0 '()))`), /must return #\(GROUP ORDER CELLS\)/);
    await refused(() => set(`(define (agent-sessions-row-layout row) (vector 'elsewhere 0 '("" "" "" "" "" "" "" "")))`), /group that agent-sessions-groups does not list/);
    await refused(() => set(`(define (agent-sessions-row-layout row) (vector 'active "soon" '("" "" "" "" "" "" "" "")))`), /ORDER must be a finite real/);
    await refused(() => set(`(define (agent-sessions-row-layout row) (vector 'active 0 '("only")))`), /must give 8 cells/);
    await refused(() => set(`(define (agent-sessions-row-layout row) (vector 'active 0 '(1 "" "" "" "" "" "" "")))`), /string/);
    await refused(() => set(`(set! agent-sessions-columns (make-list 17 '("X" . 1)))`), /1 to 16 columns/);
    await refused(() => set(`(set! agent-sessions-columns '(("X" . 257)))`), /WIDTH from 1 to 256/);
    s.L.evalText(`(set! agent-sessions-columns '(("X" . 4)))`);
    set(`(define (agent-sessions-row-layout row) (vector 'exited 0 (list (vector-ref row 0))))
      (define (agent-sessions-heading status) (string-append "top" (string #\\newline) (make-string 900 #\\h)))
      (define (agent-sessions-group-line group shown total expanded?) (string-append "group" (string #\\return) (make-string 900 #\\g)))`);
    assert.equal(s.lines()[0], ('top ' + 'h'.repeat(900)).slice(0, 256), 'the heading is one line of at most 256 units');
    assert.equal(s.lines()[2], ('group ' + 'g'.repeat(900)).slice(0, 256), 'and so is a group line');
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
    assert.ok(s.list().text.includes('one')); assert.equal(s.owner.listOpened, true);
  });
}
