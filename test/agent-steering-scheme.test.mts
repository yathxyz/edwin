// Steering from scm/agent-sessions.scm (cancel, remove, mode, config, quick prompt; revive refused) over the in-process
// owners, as native Edwin runs them, and the mock hub on loopback, in both evaluators. Synthetic sessions only.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { FakeAgentHub } from './fake-agent-hub.mts';
import { promptFrame, schemeRunner } from './agent-prompt-fixture.mts';

type Core = any; // any: classic-script frame runtime
const fake = await new FakeAgentHub().start(); fake.promptDelivery = true;
after(() => fake.stop());
const controls = (n = 2, long = '') => ({ seq: 1, e: 'session',
  modes: { availableModes: Array.from({ length: n }, (_, i) => ({ id: `m${i}`, name: `Mode ${i}${long}` })) },
  configOptions: Array.from({ length: n }, (_, i) => ({ id: `o${i}`, name: `Option ${i}`, currentValue: 'v0',
    options: Array.from({ length: n }, (_, k) => ({ value: `v${k}${long}` })) })) });
let serial = 0;

async function setup(mode: 'direct' | 'gen', journal: Core[] = [controls()]) {
  const sid = `s${mode[0]}${++serial}`, session = fake.add(sid, journal);
  const f = await promptFrame(mode, fake), { Ed, E, L } = f, run = schemeRunner(Ed, L);
  const transcript = await Ed.agentSessions.open(sid); await f.settle();
  const frame = () => E.frame ?? E.implicit;
  const keys = async (s: string, keyboard = false) => { for (const k of Ed.kbd(s).split(' ')) Ed.feedKey(k, true, undefined, keyboard); await f.settle(); };
  const until = async (p: () => unknown, what: string) => {
    for (let i = 0; i < 400; i++) { if (p()) return; await f.settle(); await new Promise(r => setTimeout(r, 5)); }
    throw new Error(`expected ${what}; prompt ${frame().prompt}; echo ${E.echo}`);
  };
  const show = (b: Core) => { Ed.setWindowBuffer(b); E.current = b; };
  const asking = () => /y or n/.test(frame().prompt ?? '');
  const sent = (action: string, s = sid) => fake.forwarded.filter(a => a.sid === s && a.action === action);
  const mini = async (text: string, keyboard = true) => {
    await until(() => E.mini, 'a minibuffer');
    E.minibuf.text = text; E.minibuf.pt = text.length; Ed.feedKey('RET', true, undefined, keyboard); await f.settle();
  };
  // The session list, point on SID's row.
  const onRow = async (s = sid) => {
    Ed.feedKey('<cmd:agent-sessions>', true); await until(() => Ed.agentSessions.isList(E.current), 'the session list');
    const list = E.current, line = list.text.split('\n').findIndex((l: string) => l.startsWith(s + ' '));
    assert.ok(line >= 0, `${s} is listed`); list.pt = Ed.lineStartB(list, line + 1); return list;
  };
  return { ...f, sid, session, run, transcript, frame, keys, until, show, asking, sent, mini, onRow, echo: () => String(E.echo ?? '') };
}
// The session replaced under the same sid, and the transcript showing the new incarnation once it is opened again.
async function replace(s: Awaited<ReturnType<typeof setup>>) {
  const next = fake.add(s.sid, [controls()]); next.createdAt = s.session.createdAt + 1;
  return next;
}

for (const mode of ['direct', 'gen'] as const) {
  test(`${mode}: device keys steer the view or row they were pressed on at once; remove always asks a fresh y`, async () => {
    const s = await setup(mode), { E } = s;
    s.show(s.transcript); await s.keys('c', true);
    await s.until(() => s.sent('cancel').length === 1, 'the cancel');
    assert.match(s.echo(), /cancel its turn/);
    await s.keys('m', true); await s.mini('m1: Mode 1');
    await s.until(() => s.sent('mode').length === 1, 'the mode');
    assert.deepEqual(fake.calls.filter(c => c.path.endsWith('/mode')).at(-1)!.body, { modeId: 'm1', epoch: s.session.createdAt });
    await s.keys('o', true); await s.mini('o1: Option 1'); await s.mini('v1');
    await s.until(() => s.sent('config').length === 1, 'the option');
    assert.deepEqual(fake.calls.filter(c => c.path.endsWith('/config')).at(-1)!.body, { id: 'o1', value: 'v1', epoch: s.session.createdAt });
    assert.ok(!s.asking());
    await s.onRow(); await s.keys('c', true);
    await s.until(() => s.sent('cancel').length === 2, 'the cancel from the row');
    await s.keys('D', true); await s.until(s.asking, 'the remove question');
    assert.match(s.frame().prompt, new RegExp(`Remove ${s.sid} \\(createdAt ${s.session.createdAt}\\)`));
    await s.keys('n', true); assert.equal(s.sent('remove').length, 0); assert.match(s.echo(), /Not removed/);
    await s.keys('D', true); await s.until(s.asking, 'the remove question');
    // An injected y cannot answer: the question ends unanswered.
    s.Ed.feedKey('y'); await s.settle(); assert.equal(s.sent('remove').length, 0);
    if (!s.asking()) { await s.keys('D', true); await s.until(s.asking, 'the remove question'); }
    await s.keys('y', true); await s.until(() => s.sent('remove').length === 1, 'the remove');
    assert.equal(E.mini, null);
    await s.stop();
  });

  test(`${mode}: reached any other way, each action asks a fresh y naming its session and choice`, async () => {
    const s = await setup(mode), { L } = s;
    s.show(s.transcript);
    const ways: [string, string, () => Promise<unknown>][] = [
      ['cancel', 'Cancel the turn of', () => s.run('(agent-session-cancel)')],
      ['cancel', 'Cancel the turn of', async () => { await s.keys('c'); }],
      ['mode', 'to mode m1: Mode 1', async () => { const r = s.run('(agent-session-mode)'); await s.mini('m1: Mode 1'); return r; }],
      ['config', 'Set o0: Option 0 of', async () => { const r = s.run('(agent-session-config)'); await s.mini('o0: Option 0'); await s.mini('v1'); return r; }],
    ];
    for (const [action, question, act] of ways) {
      const before = s.sent(action).length, running = act();
      await s.until(s.asking, `${action}: the question`);
      assert.ok(s.frame().prompt.includes(question) && s.frame().prompt.includes(`${s.sid} (createdAt ${s.session.createdAt})`), s.frame().prompt);
      s.Ed.feedKey('n', true, undefined, true); await running; await s.settle();
      assert.equal(s.sent(action).length, before, `${action} declined`);
      const again = act(); await s.until(s.asking, `${action}: the question`);
      s.Ed.feedKey('y', true, undefined, true); await again; await s.settle();
      await s.until(() => s.sent(action).length === before + 1, `${action} confirmed`);
    }
    // Nor is a timer. (A keyboard macro's replay is the same takeFreshKey and question, test/agent-prompts-scheme.)
    const cancels = s.sent('cancel').length;
    L.evalText(`(run-with-timer 0 #f (lambda () (call-interactively 'agent-session-cancel)))`);
    await s.until(s.asking, 'the timer question'); await s.keys('n', true);
    assert.equal(s.sent('cancel').length, cancels);
    await s.stop();
  });

  test(`${mode}: a redefined c that steers another view, a sid string or another option is asked or refused`, async () => {
    const s = await setup(mode), { L, Ed } = s, other = fake.add(`x${mode}${++serial}`, [controls()]);
    const otherView = await Ed.agentSessions.open(other.sid); await s.settle();
    L.evalText(`(define-command (test-other) (interactive) (agent-act (vector-ref (agent-view (get-buffer "${otherView.name}")) 0) 'cancel))
      (set-command-cooperative! 'test-other) (define-key agent-transcript-mode-map "c" 'test-other)`);
    s.show(s.transcript); await s.keys('c', true);
    await s.until(s.asking, 'a question for the other session');
    assert.match(s.frame().prompt, new RegExp(other.sid)); await s.keys('n', true);
    const mine = () => fake.forwarded.filter(a => a.sid === s.sid || a.sid === other.sid);
    assert.deepEqual(mine(), []);
    for (const [expr, refusal] of [[`(agent-act "${s.sid}" 'cancel)`, /Expected/], [`(agent-act (vector-ref (agent-view) 0) 'mode 0)`, /offers again/],
      [`(let ((v (vector-ref (agent-view) 0))) (agent-offers v 'mode) (agent-act v 'mode 2))`, /not offered/],
      [`(let ((v (vector-ref (agent-view) 0))) (agent-offers v 'config) (agent-act v 'config 0 -1))`, /not offered/],
      [`(let ((v (vector-ref (agent-view) 0))) (agent-offers v 'mode) (agent-act v 'config 0 0))`, /offers again/],
      [`(agent-act (vector-ref (agent-view) 0) 'revive)`, /Revive is refused: the agent hub has no incarnation-guarded revive route/],
      [`(agent-act (vector-ref (agent-view) 0) 'reset)`, /ACTION is/]] as const) {
      s.show(s.transcript);
      await assert.rejects(s.run(expr), refusal, expr);
    }
    // Offers shown for one view are not offers for another.
    s.show(s.transcript);
    await assert.rejects(s.run(`(begin (agent-offers (vector-ref (agent-view (get-buffer "${otherView.name}")) 0) 'mode) (agent-act (vector-ref (agent-view) 0) 'mode 0))`), /offers again/);
    assert.deepEqual(mine(), []);
    await s.stop();
  });

  test(`${mode}: what is confirmed is captured at the question; a replacement before the answer sends nothing`, async () => {
    const s = await setup(mode), { Ed } = s;
    for (const [action, act] of [['cancel', () => s.run('(agent-session-cancel)')],
      ['mode', async () => { const r = s.run('(agent-session-mode)'); await s.mini('m0: Mode 0'); return r; }]] as const) {
      s.show(await Ed.agentSessions.open(s.sid)); await s.settle();
      const running = act(); await s.until(s.asking, `${action}: the question`);
      const next = await replace(s);
      await Ed.agentSessions.open(s.sid); await s.settle();
      s.Ed.feedKey('y', true, undefined, true);
      await assert.rejects(running as Promise<unknown>, /replaced or closed since you confirmed; nothing was sent/);
      assert.deepEqual(fake.forwarded.filter(a => a.sid === s.sid), [], `${action} sent nothing`);
      s.session.createdAt = next.createdAt;
    }
    // A row: the list redrawn with the new incarnation between the question and the answer.
    const list = await s.onRow(); const running = s.run('(agent-session-cancel)');
    await s.until(s.asking, 'the row question');
    const next = await replace(s); s.session.createdAt = next.createdAt;
    await Ed.agentSessions.rpc('agent-sessions'); await s.settle();
    s.Ed.feedKey('y', true, undefined, true); await assert.rejects(running, /replaced or closed since you confirmed; nothing was sent/);
    assert.equal(s.E.current, list);
    assert.deepEqual(fake.forwarded.filter(a => a.sid === s.sid), []);
    await s.stop();
  });

  test(`${mode}: a quick prompt read by the host sends on a device RET; Scheme text is asked and bounded`, async () => {
    const s = await setup(mode), posts = () => fake.calls.filter(c => c.method === 'POST' && c.path === `/v1/sessions/${s.sid}/prompt`);
    s.show(s.transcript); await s.keys('P', true); await s.until(() => s.E.mini?.prompt === `Prompt ${s.sid}: `, 'the prompt');
    await s.mini('typed on the device'); await s.until(() => posts().length === 1, 'the send');
    assert.equal(posts()[0].body!.blocks[0].text, 'typed on the device'); assert.match(s.echo(), new RegExp(`Prompt sent to ${s.sid}`));
    await assert.rejects(s.run(`(agent-session-quick-prompt (make-string 65537 #\\a))`), /1 to 65536/);
    // Text from Scheme is asked; replaced before the answer, nothing is sent.
    const sending = s.run('(agent-session-quick-prompt "from scheme")');
    await s.until(s.asking, 'the question');
    await replace(s); await s.Ed.agentSessions.open(s.sid); await s.settle();
    s.Ed.feedKey('y', true, undefined, true);
    await assert.rejects(sending, /replaced or closed since you confirmed; nothing was sent/); assert.equal(posts().length, 1);
    await s.stop();
  });

  test(`${mode}: offers are bounded: 64 modes, options and values, labels of 256 units`, async () => {
    const s = await setup(mode, [controls(100, 'x'.repeat(400))]);
    s.show(s.transcript);
    const modes = await s.run(`(agent-offers (vector-ref (agent-view) 0) 'mode)`), options = await s.run(`(agent-offers (vector-ref (agent-view) 0) 'config)`);
    const list = (x: Core) => s.L.arr(x);
    assert.equal(list(modes).length, 64); assert.ok(list(modes).every((m: string) => m.length <= 256));
    assert.equal(list(options).length, 64);
    for (const o of list(options)) { assert.ok(o[0].length <= 256); assert.equal(list(o[2]).length, 64); assert.ok(list(o[2]).every((v: string) => v.length <= 256)); }
    // A value whose label was cut is still the hub's own value.
    await assert.rejects(s.run(`(let ((v (vector-ref (agent-view) 0))) (agent-offers v 'config) (agent-act v 'config 0 64))`), /not offered/);
    await s.stop();
  });

  test(`${mode}: with agent-session-cancel redefined and c looping, cancel from list-jobs still reaches the hub`, async () => {
    const s = await setup(mode, [controls(), { seq: 2, e: 'prompt', prompt: [{ type: 'text', text: 'work' }] }]), { L, Ed, E } = s;
    L.evalText(`(define-command (agent-session-cancel) (interactive) (let loop ((i 0)) (when (< i 20000) (loop (+ i 1)))))
      (define-command (test-loop) (interactive) (let loop ((i 0)) (when (< i 20000) (loop (+ i 1)))))
      (define-key agent-transcript-mode-map "c" 'test-loop)`);
    s.show(s.transcript); await s.keys('c', true); await s.run('(agent-session-cancel)');
    assert.deepEqual(s.sent('cancel'), [], 'user Scheme sent nothing');
    Ed.feedKey('<cmd:list-jobs>', true); await s.until(() => E.current.name.includes('Jobs') || /Jobs/.test(E.current.text.split('\n')[0] ?? ''), 'the jobs list');
    const jobs = E.current, line = jobs.text.split('\n').findIndex((l: string) => l.includes(`Agent turn ${s.sid}`));
    assert.ok(line >= 0, jobs.text); jobs.pt = Ed.lineStartB(jobs, line + 1);
    await s.keys('c', true);
    await s.until(() => s.sent('cancel').length === 1, 'the cancel from list-jobs');
    assert.equal(s.sent('cancel')[0].epoch, s.session.createdAt);
    await s.settle(); assert.equal(s.sent('cancel').length, 1, 'once');
    await s.stop();
  });

  test(`${mode}: a turn's job ends with the turn, the view or the owner, and shutting jobs down cancels nothing`, async () => {
    const s = await setup(mode, [{ seq: 1, e: 'prompt', prompt: [{ type: 'text', text: 'work' }] }]), { Ed } = s;
    const job = () => Ed.jobs.list().find((j: Core) => j.name === `Agent turn ${s.sid}`);
    assert.equal(job()?.state, 'running');
    fake.append(s.sid, { e: 'turn_end', stopReason: 'end_turn' }); await s.owner.replay(s.sid); await s.settle();
    assert.equal(job()?.state, 'done');
    fake.append(s.sid, { e: 'prompt', prompt: [{ type: 'text', text: 'more' }] }); await s.owner.replay(s.sid); await s.settle();
    const second = Ed.jobs.list().filter((j: Core) => j.name === `Agent turn ${s.sid}` && j.state === 'running');
    assert.equal(second.length, 1);
    // A late journal event after the view closed publishes nothing and starts no job.
    await s.run(`(kill-buffer "${s.transcript.name}")`); await s.settle();
    assert.equal(second[0].state, 'done');
    fake.append(s.sid, { e: 'turn_end', stopReason: 'cancelled' }); s.owner.event('session', { ...fake.sessions.get(s.sid) }); await s.settle();
    assert.ok(!s.E.buffers.some((b: Core) => b.name === `*Agent: ${s.sid}*`), 'no view was published');
    s.show(await Ed.agentSessions.open(s.sid)); fake.append(s.sid, { e: 'prompt', prompt: [{ type: 'text', text: 'last' }] });
    await s.owner.replay(s.sid); await s.settle();
    await Ed.jobs.shutdown(0); await s.settle();
    assert.deepEqual(s.sent('cancel'), [], 'shutting down cancels no turn');
    await s.stop();
  });
}

for (const mode of ['direct', 'gen'] as const) {
  test(`${mode}: the key that showed a session's offers serves only that choice, never a cancel or remove`, async () => {
    const s = await setup(mode), { L } = s;
    L.evalText(`(define-command (test-offers-then-cancel) (interactive)
        (let ((h (vector-ref (agent-view) 0))) (agent-offers h 'mode) (agent-act h 'cancel)))
      (define-command (test-offers-then-mode) (interactive)
        (let ((h (vector-ref (agent-view) 0))) (agent-offers h 'mode) (agent-act h 'mode 1) (agent-act h 'mode 0)))
      (define test-h #f)
      (define-command (test-offers-abandoned) (interactive)
        (set! test-h (vector-ref (agent-view) 0)) (agent-offers test-h 'mode) (completing-read "Abandon: " '("x")))
      (set-command-cooperative! 'test-offers-then-cancel) (set-command-cooperative! 'test-offers-then-mode)
      (set-command-cooperative! 'test-offers-abandoned) (define-key agent-transcript-mode-map "M" 'test-offers-abandoned)
      (define-key agent-transcript-mode-map "m" 'test-offers-then-cancel) (define-key agent-transcript-mode-map "o" 'test-offers-then-mode)`);
    s.show(s.transcript); await s.keys('m', true);
    await s.until(s.asking, 'a question for the cancel');
    assert.match(s.frame().prompt, /Cancel the turn of/); await s.keys('n', true);
    assert.deepEqual(s.sent('cancel'), []);
    // The first mode choice uses the key; the second asks.
    await s.keys('o', true); await s.until(() => s.sent('mode').length === 1, 'the first mode change');
    await s.until(s.asking, 'a question for the second'); assert.match(s.frame().prompt, /to mode m0/);
    await s.keys('n', true); assert.equal(s.sent('mode').length, 1);
    // Offers shown to a command that was abandoned give no later command their key.
    s.show(s.transcript); await s.keys('M', true); await s.until(() => s.E.mini, 'the abandoned prompt'); await s.keys('C-g', true);
    const running = s.run(`(agent-act test-h 'mode 1)`);
    await s.until(s.asking, 'a question from another command'); await s.keys('n', true); await running;
    assert.equal(s.sent('mode').length, 1);
    await s.stop();
  });

  test(`${mode}: once the hub has the action, a frame change during the round trip still reports it done`, async () => {
    const s = await setup(mode), { Ed } = s, gate = Promise.withResolvers<void>(), handle = fake.handle.bind(fake);
    let held = false;
    fake.handle = async (req, res) => { if (req.method === 'DELETE' && req.url?.includes(s.sid)) { held = true; await gate.promise; } return handle(req, res); };
    try {
      s.show(s.transcript);
      const running = s.run(`(agent-act (vector-ref (agent-view) 0) 'remove)`);
      await s.until(s.asking, 'the remove question'); s.Ed.feedKey('y', true, undefined, true);
      // Not s.until: settling waits for the command, which waits for the hub.
      for (let i = 0; i < 1000 && !held; i++) await new Promise(r => setTimeout(r, 5));
      assert.ok(held, 'the remove on its way');
      const other = Ed.makeFrame(null, { buffer: s.transcript, backend: { size: () => ({ cols: 80, rows: 20 }), draw: () => {} } });
      Ed.selectFrame(other); gate.resolve();
      assert.equal(await running, true);
      assert.equal(s.sent('remove').length, 1);
    } finally { gate.resolve(); fake.handle = handle; }
    await s.stop();
  });

  test(`${mode}: a session opened as reported, read-only, has no turn job to cancel`, async () => {
    const s = await setup(mode), { Ed } = s, id = `o_${mode}${++serial}`;
    fake.observed.set(id, { id, host: 'remote', harness: 'codex', project: 'demo', state: 'running', model: 'm', title: 'Reported work', lastAt: 1, pending: null });
    await Ed.agentSessions.open(id); await s.settle();
    assert.ok(!Ed.jobs.list().some((j: Core) => j.name === `Agent turn ${id}`));
    await s.stop();
  });
}
