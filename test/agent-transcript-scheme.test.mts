// Transcript folds, prompt moves, tool locations and diffs in Scheme (scm/agent-transcript.scm), in both
// evaluators, on synthetic transcripts installed straight into the frame: no hub, token or agent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshFrame } from './frame-runtime.mts';

type Span = Record<string, unknown> & { id: string; seq: number; kind: string; start: number; end: number; foldStart?: number; foldEnd?: number };
type Runtime = any; // any: Edwin's core (src) is outside this program's types

/* A transcript of KINDS in order: tools fold, start folded and carry LOCATIONS; MESSAGE is the text of messages. */
function transcript(kinds: string[], epoch = 1, extra: (s: Span, i: number) => void = () => {}, message = 'text\n') {
  let text = '';
  const spans = kinds.map((kind, i) => {
    const start = text.length, header = `### ${kind} ${i}\n`, body = kind === 'tool' ? 'output line\n' : kind === 'message' ? message : 'prompt\n';
    text += header + body + '\n';
    const s: Span = { id: `${epoch}:${kind}:${i + 1}`, seq: i + 1, kind, start, end: text.length };
    if (kind === 'tool') Object.assign(s, { foldStart: start + header.length - 1, foldEnd: start + header.length + body.length - 1, folded: true, locations: [{ path: `src/${i}.ts`, line: i + 1 }], diffs: [] });
    if (kind === 'prompt') s.hasBlocks = true;
    extra(s, i); return s;
  });
  return { text, meta: { sid: 'synthetic', epoch, head: kinds.length, spans } };
}
function setup(mode: 'direct' | 'gen') {
  const ctx = freshFrame(mode), { Ed, L } = ctx as Runtime, E = Ed.E;
  Ed.boot({ host: (ctx as Runtime).EdHost });
  Ed.makeFrame(null, { backend: { size: () => ({ cols: 100, rows: 30 }), draw() {} } });
  Ed.installAgentSessions(true);
  const rpcs: unknown[][] = [], shown: string[] = [], hub = { during: () => {} }, pageRpc = Ed.agentSessions.rpc;
  // The hub answers a location with a file id; DURING runs while that call is in flight.
  Ed.agentSessions.rpc = async (...args: unknown[]) => { rpcs.push(args); hub.during(); return 'visited'; };
  Ed.agentSessions.show = async (id: string) => { shown.push(id); return Ed.getBufferCreate('visited'); };
  function show(name: string, t: ReturnType<typeof transcript>) {
    const b = Ed.getBufferCreate(name); Ed.setWindowBuffer(b); E.current = b;
    b.text = t.text; L.call('agent-transcript-mode', []);
    Ed.agentTranscript.install(b, t.meta, b.ver); return b;
  }
  const publish = (b: unknown, t: ReturnType<typeof transcript>) => { (b as { text: string }).text = t.text; Ed.agentTranscript.install(b, t.meta, (b as { ver: number }).ver); };
  return { Ed, L, E, rpcs, shown, hub, pageRpc, show, publish };
}
const plain = (x: unknown) => JSON.parse(JSON.stringify(x));
const refused = async (f: () => unknown, re: RegExp) => assert.rejects(async () => { await f(); }, re);
const folded = (b: { folds: { s: number; e: number }[] }, s: Span) => b.folds.some(f => f.s === s.foldStart && f.e === s.foldEnd);

for (const mode of ['direct', 'gen'] as const) {
  test(`${mode}: TAB, ] ], [ [ and open/close all move to Scheme and keep their results`, async () => {
    const { Ed, L, show } = setup(mode), t = transcript(['prompt', 'tool', 'message', 'tool', 'prompt', 'tool']);
    const b = show('*Agent: keys*', t), [p1, t1, , t2, p2, t3] = t.meta.spans;
    assert.equal(b.folds.length, 3);
    b.pt = t1.start + 3; Ed.feedKey('TAB'); await Ed.whenIdle();
    assert.ok(!folded(b, t1) && folded(b, t2) && folded(b, t3));
    b.pt = t1.foldStart! + 4; Ed.feedKey('TAB'); await Ed.whenIdle();
    assert.ok(folded(b, t1)); assert.equal(b.pt, t1.start, 'closing over point leaves point on the summary');
    b.pt = p1.start; for (const k of Ed.kbd('] ]').split(' ')) Ed.feedKey(k); await Ed.whenIdle(); assert.equal(b.pt, p2.start);
    for (const k of Ed.kbd('[ [').split(' ')) Ed.feedKey(k); await Ed.whenIdle(); assert.equal(b.pt, p1.start);
    await refused(() => L.call('agent-session-previous-prompt', []), /No previous prompt/);
    b.pt = p2.start; await refused(() => L.call('agent-session-next-prompt', []), /No next prompt/);
    assert.equal(L.call('agent-session-open-folds', []), false); assert.equal(b.folds.length, 0);
    b.pt = t3.foldStart! + 2; assert.equal(L.call('agent-session-close-folds', []), false);
    assert.equal(b.folds.length, 3); assert.equal(b.pt, t3.start);
    assert.equal(L.call('agent-session-toggle-fold', [b, t2.start + 1]), false, 'a buffer and a one-based position');
    assert.ok(!folded(b, t2));
    await refused(() => L.call('agent-session-toggle-fold', [b, 0]), /one-based buffer position/);
    await refused(() => L.call('agent-session-next-prompt', [b, '3']), /one-based buffer position/);
    await refused(() => L.call('agent-session-open-folds', ['*Agent: keys*']), /Open the transcript buffer/);
    L.call('agent-transcript-mode', []); b.pt = t2.start; Ed.feedKey('TAB'); await Ed.whenIdle();
    assert.ok(folded(b, t2), 'TAB is still bound after the mode is entered again');
    const t4 = transcript(['tool']), other = show('*Agent: keys 2*', t4);
    other.pt = 0; Ed.feedKey('TAB'); await Ed.whenIdle();
    assert.ok(!folded(other, t4.meta.spans[0]), 'TAB is bound in a second transcript buffer');
    for (const c of ['agent-session-toggle-fold', 'agent-session-next-prompt', 'agent-session-diff', 'agent-session-visit-location'])
      assert.equal(L.prop(L.intern(c), 'evil-repeat'), L.intern('abort'));
  });

  test(`${mode}: a publication during a fold restarts the stale page and folds the span the user chose`, async () => {
    const { Ed, L, show, publish } = setup(mode), kinds = Array.from({ length: 200 }, (_, i) => (i % 2 ? 'tool' : 'message'));
    const before = transcript(kinds), b = show('*Agent: live*', before);
    // The same spans, with 500 events published ahead of them: every old span moves, keeping its id.
    const grown = transcript([...Array.from({ length: 500 }, () => 'message'), ...kinds]);
    grown.meta.spans.forEach((s, i) => { if (i >= 500) s.id = before.meta.spans[i - 500].id; });
    const chosen = before.meta.spans[101], moved = grown.meta.spans[601];
    assert.equal(moved.id, chosen.id);
    const original = L.get('agent-spans');
    let calls = 0, after = 0;
    L.D('agent-spans', 'VIEW FROM COUNT [KIND]', 'Test wrapper.', (args: unknown[]) => {
      if (++calls === 2) { publish(b, grown); b.pt = moved.start + 2; } else if (calls > 2) after++;
      return L.apply(original, args);
    });
    try {
      b.pt = chosen.start + 2; Ed.feedKey('TAB'); await Ed.whenIdle();
    } finally { L.set('agent-spans', original); }
    assert.ok(after > 0, 'the stale page started again');
    assert.ok(!folded(b, moved), 'the chosen span opened at its new place');
    for (const s of grown.meta.spans) if (s !== moved && s.foldStart !== undefined) assert.ok(folded(b, s), s.id);
    assert.equal(b.folds.length, 99);
    publish(b, grown); assert.ok(!folded(b, moved), 'the choice survives the next publication');
  });

  test(`${mode}: a new epoch drops the fold choices and retires the old view`, async () => {
    const { Ed, L, show, publish } = setup(mode), t = transcript(['message', 'tool', 'tool']), b = show('*Agent: epoch*', t);
    const view = L.evalText('(vector-ref (agent-view) 0)'), serial = L.evalText('(vector-ref (agent-view) 4)');
    b.pt = t.meta.spans[1].start; Ed.feedKey('TAB'); await Ed.whenIdle();
    assert.equal(b.folds.length, 1);
    publish(b, transcript(['message', 'tool', 'tool'], 1)); assert.equal(b.folds.length, 1, 'same epoch keeps the choice');
    assert.equal(L.apply(L.get('agent-fold'), [view, serial, null]), L.intern('stale'), 'a serial read before a publication is stale');
    const next = transcript(['message', 'tool', 'tool'], 2); publish(b, next);
    assert.equal(b.folds.length, 2, 'the new incarnation starts from its own folds');
    assert.throws(() => L.apply(L.get('agent-spans'), [view, 0, 1]), /session in this transcript view was replaced/);
    assert.throws(() => L.apply(L.get('agent-spans'), ['not a view', 0, 1]), /Expected an agent transcript view/);
  });

  test(`${mode}: a redefined RET passing another span's location or another view is refused before the hub`, async () => {
    const { Ed, L, E, rpcs, show } = setup(mode);
    const other = show('*Agent: other*', transcript(['tool']));
    const t = transcript(['tool', 'tool'], 1, (s, i) => { if (i === 1) s.locations = [{ path: 'a.ts', line: 1 }, { path: 'b.ts', line: 2 }]; });
    const b = show('*Agent: forged*', t);
    L.evalText(`(define forged-view #f)
      (define-command (forged-visit) (interactive)
        (let* ((own (vector-ref (agent-view) 0)) (tool (agent-tool own)))
          (agent-visit-location (or forged-view own) (vector-ref tool 0) 1)))
      (set-command-cooperative! 'forged-visit)
      (define-key agent-transcript-mode-map "RET" 'forged-visit)`);
    b.pt = t.meta.spans[0].start; Ed.feedKey('RET'); await Ed.whenIdle();
    assert.match(E.echo, /no such location/, 'index 1 belongs to the next tool');
    L.set('forged-view', L.evalText('(vector-ref (agent-view (get-buffer "*Agent: other*")) 0)'));
    assert.ok(other);
    b.pt = t.meta.spans[1].start; Ed.feedKey('RET'); await Ed.whenIdle();
    assert.match(E.echo, /not the selected transcript/);
    assert.deepEqual(rpcs, []);
    L.set('forged-view', false);
    b.pt = t.meta.spans[1].start; Ed.feedKey('RET'); await Ed.whenIdle();
    assert.equal(rpcs.length, 1, 'the real location still reaches the host');
    assert.deepEqual(plain((rpcs[0][1] as { location: unknown }[])[0].location), { path: 'b.ts', line: 2 });
  });

  test(`${mode}: RET's picker survives live publications and refuses once point leaves the tool`, async () => {
    const { Ed, E, rpcs, show, publish } = setup(mode);
    const two = (s: Span, i: number) => { if (i === 1) s.locations = [{ path: 'a.ts', line: 1 }, { path: 'b.ts', line: 2 }]; };
    const t = transcript(['message', 'tool', 'tool'], 1, two), b = show('*Agent: picker*', t);
    const until = async (f: () => unknown) => { for (let i = 0; i < 500 && !f(); i++) await new Promise(r => setTimeout(r, 2)); assert.ok(f()); };
    b.pt = t.meta.spans[1].start; Ed.feedKey('RET'); await until(() => E.mini);
    for (const n of [1, 2, 3]) publish(b, transcript(['message', 'tool', 'tool', ...Array(n).fill('message')], 1, two));
    Ed.feedKey('RET'); await Ed.whenIdle();
    assert.ok(!E.mini, 'no second prompt'); assert.equal(rpcs.length, 1);
    assert.deepEqual(plain((rpcs[0][1] as { location: unknown }[])[0].location), { path: 'a.ts', line: 1 });
    Ed.setWindowBuffer(b); E.current = b; b.pt = t.meta.spans[1].start; Ed.feedKey('RET'); await until(() => E.mini);
    b.pt = t.meta.spans[2].start; Ed.feedKey('RET'); await Ed.whenIdle();
    assert.match(E.echo, /no longer on that tool/); assert.equal(rpcs.length, 1);
  });

  test(`${mode}: RET visits the location it showed, even when a publication reorders the tool's locations`, async () => {
    const { Ed, E, rpcs, show, publish } = setup(mode);
    const order = (paths: string[]) => (s: Span, i: number) => { if (i === 1) s.locations = paths.map((path, k) => ({ path, line: k + 1 })); };
    const t = transcript(['message', 'tool'], 1, order(['a.ts', 'b.ts'])), b = show('*Agent: reorder*', t);
    const until = async (f: () => unknown) => { for (let i = 0; i < 500 && !f(); i++) await new Promise(r => setTimeout(r, 2)); assert.ok(f()); };
    b.pt = t.meta.spans[1].start; Ed.feedKey('RET'); await until(() => E.mini);
    publish(b, transcript(['message', 'tool'], 1, order(['b.ts'])));
    Ed.feedKey('RET'); await Ed.whenIdle();
    assert.equal(rpcs.length, 1);
    assert.deepEqual(plain((rpcs[0][1] as { location: unknown }[])[0].location), { path: 'a.ts', line: 1 }, 'the label chosen, 1: a.ts:1');
  });

  test(`${mode}: a visit is refused, not shown, when its view changed while the hub answered`, async () => {
    const { Ed, L, E, rpcs, shown, hub, show, publish } = setup(mode);
    const cases: [string, (b: any) => void, RegExp][] = [
      ['killed', b => L.call('kill-buffer', [b]), /buffer of this transcript view was killed/],
      ['new epoch', b => publish(b, transcript(['message', 'tool'], 2)), /session in this transcript view was replaced/],
      ['deselected', () => { const o = Ed.getBufferCreate('elsewhere'); Ed.setWindowBuffer(o); E.current = o; }, /not the selected transcript/],
      ['point moved', b => { b.pt = 0; }, /no longer on that tool/],
    ];
    for (const [name, change, re] of cases) {
      const t = transcript(['message', 'tool']), b = show(`*Agent: ${name}*`, t);
      b.pt = t.meta.spans[1].start; hub.during = () => change(b);
      E.echo = ''; Ed.feedKey('RET'); await Ed.whenIdle();
      assert.match(E.echo, re, name);
    }
    assert.equal(rpcs.length, cases.length); assert.deepEqual(shown, []);
  });

  test(`${mode}: folds name spans by index, not by their ids as display text`, async () => {
    const { Ed, show } = setup(mode), long = 'x'.repeat(256);
    const t = transcript(['tool', 'tool'], 1, (s, i) => { s.id = i ? long : long + 'A'; });
    const b = show('*Agent: ids*', t), [a, other] = t.meta.spans;
    b.pt = a.start; Ed.feedKey('TAB'); await Ed.whenIdle();
    assert.ok(!folded(b, a), 'the span with the long id opened'); assert.ok(folded(b, other), 'the span its label names did not');
  });

  test(`${mode}: the page RPC reaches every moved presentation command, and no other`, async () => {
    const { L, pageRpc, show } = setup(mode), t = transcript(['prompt', 'tool', 'prompt']), b = show('*Agent: page*', t);
    const [p1, tool, p2] = t.meta.spans;
    assert.deepEqual(plain(await pageRpc('agent-session-toggle-fold', [b.id, tool.start])), { bufferId: b.id, point: b.pt, folds: [] });
    assert.equal((await pageRpc('agent-session-close-folds', [b.id]) as { folds: unknown[] }).folds.length, 1);
    assert.equal((await pageRpc('agent-session-open-folds', [b.id]) as { folds: unknown[] }).folds.length, 0);
    assert.equal((await pageRpc('agent-session-next-prompt', [b.id, p1.start]) as { point: number }).point, p2.start);
    assert.equal((await pageRpc('agent-session-previous-prompt', [b.id, p2.start]) as { point: number }).point, p1.start);
    // RET and d are keys only, as before: a page asking for them reaches edwind, which has neither.
    for (const cmd of ['agent-session-visit-location', 'agent-session-diff'])
      await assert.rejects(pageRpc(cmd, [b.id]), (e: Error) => !/argument/i.test(e.message) && /agentHub/.test(e.message));
    assert.ok(L);
  });

  test(`${mode}: a heading, fence or path inside an agent message is no fold, prompt, location or diff`, async () => {
    const { Ed, L, E, rpcs, show } = setup(mode);
    const t = transcript(['prompt', 'message'], 1, () => {}, '# Heading\n```sh\nrm -rf /\n```\nsrc/x.ts:3 and https://example.invalid\n');
    const b = show('*Agent: text*', t), m = t.meta.spans[1];
    for (const needle of ['# Heading', '```sh', 'src/x.ts', 'https']) {
      b.pt = t.text.indexOf(needle, m.start);
      for (const [key, re] of [['TAB', /No foldable transcript block here/], ['RET', /No tool file location here/], ['d', /No tool diff here/]] as const) {
        E.echo = ''; Ed.feedKey(key); await Ed.whenIdle(); assert.match(E.echo, re, `${key} on ${needle}`);
      }
      await refused(() => L.call('agent-session-next-prompt', []), /No next prompt/);
    }
    assert.equal((b.folds || []).length, 0); assert.deepEqual(rpcs, []);
  });

  test(`${mode}: Scheme gets at most 64 records and locations and 256-unit labels`, () => {
    const { L, show } = setup(mode), long = '\u0007' + 'p'.repeat(254) + '😀'.repeat(9);
    const t = transcript(Array.from({ length: 100 }, () => 'tool'), 1, (s, i) => {
      if (i === 0) { s.locations = Array.from({ length: 65 }, (_, k) => ({ path: k ? `f${k}` : long, line: k })); s.diffs = Array.from({ length: 65 }, () => ({ path: long })); }
    });
    const b = show('*Agent: bounds*', t); b.pt = 0;
    const ev = (s: string) => L.evalText(`(let ((v (vector-ref (agent-view) 0))) ${s})`);
    assert.equal(ev('(vector-length (vector-ref (agent-spans v 0 1000) 2))'), 64);
    assert.equal(ev('(vector-ref (agent-spans v 0 1000) 3)'), 64, 'the next page starts after the 64th record');
    assert.equal(ev('(vector-length (vector-ref (agent-spans v 100 -1000) 2))'), 64);
    assert.equal(ev('(vector-length (vector-ref (agent-tool v) 1))'), 64);
    assert.equal(ev('(vector-length (vector-ref (agent-tool v) 2))'), 64);
    const path = ev('(vector-ref (vector-ref (vector-ref (agent-tool v) 1) 0) 0)') as string;
    assert.equal(path, ' ' + 'p'.repeat(254), 'cut at a whole character');
    assert.equal(ev(`(vector-length (vector-ref (agent-spans v 0 64 'prompt) 2))`), 0);
  });
}
