// Drafts and send from scm/agent-prompts.scm over the in-process owners, as native Edwin runs them, and the mock hub
// on loopback, in both evaluators. Synthetic sessions only: no real hub, token, session or prompt.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { FakeAgentHub } from './fake-agent-hub.mts';
import { promptFrame, schemeRunner } from './agent-prompt-fixture.mts';

type Core = any; // any: classic-script frame runtime
const fake = await new FakeAgentHub().start(); fake.promptDelivery = true;
after(() => fake.stop());
const posts = () => fake.calls.filter(c => c.method === 'POST' && c.path.endsWith('/prompt'));
const fresh = /fresh input/i;

async function setup(mode: 'direct' | 'gen', store?: Map<string, string>, journal: Core[] = []) {
  const sid = `s${Math.random().toString(36).slice(2, 10)}`, session = fake.add(sid, journal);
  const f = await promptFrame(mode, fake, store), { Ed, E, L } = f, run = schemeRunner(Ed, L);
  L.evalText(`(define (test--draft key)
    (let loop ((rs (vector-ref (agent-drafts 0 64) 1)))
      (cond ((null? rs) (error "no such draft" key)) ((equal? (vector-ref (car rs) 1) key) (vector-ref (car rs) 0)) (else (loop (cdr rs))))))`);
  const transcript = await Ed.agentSessions.open(sid); await f.settle();
  const frame = () => E.frame ?? E.implicit;
  const keys = async (s: string, keyboard = false) => {
    for (const k of Ed.kbd(s).split(' ')) Ed.feedKey(k, true, undefined, keyboard);
    await f.settle();
  };
  const until = async (p: () => unknown, what: string) => {
    for (let i = 0; i < 400; i++) { if (p()) return; await f.settle(); await new Promise(r => setTimeout(r, 5)); }
    throw new Error(`expected ${what}; prompt ${frame().prompt}; echo ${E.echo}`);
  };
  const show = (b: Core) => { Ed.setWindowBuffer(b); E.current = b; };
  // Every question a send asks, by its prompt.
  const asked: string[] = [], yesOrNo = Ed.yesOrNo;
  Ed.yesOrNo = (prompt: string, ...rest: unknown[]) => { asked.push(prompt); return yesOrNo(prompt, ...rest); };
  const compose = async () => {
    show(transcript); Ed.feedKey('<cmd:agent-prompt-compose>', true);
    await until(() => E.current.meta?.locals?.agentPrompt, 'a draft'); return E.current;
  };
  const key = (b: Core) => String(b.id).slice(20, -1);
  // C-c C-c not from the device, then KEY at the fresh y-or-n prompt.
  const send = async (answer = 'y') => {
    await keys('C-c C-c'); await until(() => /y or n/.test(frame().prompt ?? ''), 'the send confirmation');
    const question = frame().prompt; await keys(answer, true); return question;
  };
  const target = { sid, epoch: session.createdAt };
  return { ...f, sid, session, target, run, transcript, keys, until, show, compose, key, send, asked, frame, echo: () => String(E.echo ?? '') };
}

for (const mode of ['direct', 'gen'] as const) {
  test(`compose, type, preview; C-c C-c from the device sends once with no question and leaves back to the transcript (${mode})`, async () => {
    const s = await setup(mode), { Ed, E } = s;
    const draft = await s.compose();
    assert.match(s.echo(), /C-c C-c sends; C-c C-k leaves this durable draft/);
    await s.keys('h i ESC');
    await s.keys('C-c C-p');
    assert.equal(JSON.parse(Ed.getBuffer('*Agent Prompt Preview*').text).blocks[0].text, 'hi');
    s.show(draft); const before = posts().length;
    // Not from the device: asked, and n sends nothing.
    assert.match(await s.send('n'), new RegExp(`Send this prompt to ${s.sid}@${s.session.createdAt}\\?`));
    assert.equal(posts().length, before, 'n sends nothing'); assert.match(s.echo(), /Prompt not sent/);
    const questions = s.asked.length;
    await s.keys('C-c C-c', true);
    await s.until(() => E.current === s.transcript, 'the send to leave the draft');
    assert.equal(s.asked.length, questions, 'no question'); assert.doesNotMatch(s.frame().prompt ?? '', /y or n/);
    assert.equal(posts().length, before + 1); assert.equal(posts().at(-1)!.body!.blocks[0].text, 'hi');
    assert.match(s.echo(), /Prompt sent to s.*; draft retained/);
    await s.stop();
  });

  test(`q closes the preview of a prompt and the list of named prompts (${mode})`, async () => {
    const s = await setup(mode), { Ed, E } = s, draft = await s.compose();
    for (const [open, name] of [['(agent-prompt-preview)', '*Agent Prompt Preview*'], ['(agent-prompt-list)', '*Agent Named Prompts*']]) {
      await s.run(open); Ed.popToBuffer(Ed.getBuffer(name), true);
      assert.equal(E.current.name, name);
      await s.keys('q'); assert.equal(E.current, draft, `${name} is closed`);
    }
    await s.stop();
  });

  test(`only a device key sends unasked: a macro, a timer, a command started otherwise and injected keys are asked (${mode})`, async () => {
    const s = await setup(mode), { E, L } = s, draft = await s.compose();
    await s.keys('h i ESC', true);
    const ways: [string, () => Promise<unknown>][] = [
      ['injected keys', () => s.keys('C-c C-c')],
      ['a command not started by a device key', () => s.run('(agent-prompt-send)').catch(e => e)],
      ['a timer', async () => { L.evalText(`(run-with-timer 0 #f (lambda () (call-interactively 'agent-prompt-send)))`); await s.settle(); }],
      ['a keyboard macro', () => s.keys('@ a', true)],
    ];
    // Recording the macro sends once, from the device.
    const before = posts().length;
    await s.keys('q a C-c C-c', true); await s.until(() => E.current === s.transcript, 'the recorded send');
    s.show(draft); await s.keys('q', true); // In the transcript q quits its window.
    assert.equal(posts().length, before + 1);
    for (const [way, act] of ways) {
      // A destination already sent to is never sent to again; each way gets a new one.
      const next = fake.add(`w${mode}${Date.now()}${way.length}`);
      await s.call('agent-prompt-targets', [draft.id, [{ sid: next.sid, epoch: next.createdAt }]]);
      s.show(draft); await s.keys('ESC', true);
      await s.until(() => E.current.meta?.locals?.agentPrompt?.targets?.length, 'the destination back');
      // Each is asked for a fresh y; a macro's own replay cannot even answer it, and the question ends unanswered.
      const questions = s.asked.length, sending = act();
      await s.until(() => s.asked.length > questions, `${way}: the question`);
      if (way !== 'a keyboard macro') { await s.until(() => /y or n/.test(s.frame().prompt ?? ''), `${way}: the prompt`); await s.keys('n', true); }
      await sending; await s.settle();
      assert.equal(s.asked.length, questions + 1, way); assert.equal(posts().length, before + 1, `${way} sent nothing`);
    }
    await s.stop();
  });

  test(`a redefined send on another device key sends to the confirmed destinations; one that retargets first is asked (${mode})`, async () => {
    const s = await setup(mode), { E, L } = s, other = fake.add(`x${mode}${Date.now()}`), draft = await s.compose(), k = s.key(draft);
    const otherView = await s.Ed.agentSessions.open(other.sid); await s.settle();
    L.evalText(`(define-command (test-send) (interactive) (agent-draft-send (test--draft "${k}")))
      (define-command (test-retarget-send) (interactive)
        (let ((d (test--draft "${k}")))
          (agent-draft-targets d (list (vector-ref (agent-view (get-buffer "${otherView.name}")) 0)))
          (agent-draft-send d)))
      (set-command-cooperative! 'test-send) (set-command-cooperative! 'test-retarget-send)
      (define-key agent-prompt-mode-map "C-c s" 'test-send) (define-key agent-prompt-mode-map "C-c r" 'test-retarget-send)`);
    s.show(draft); await s.keys('o k ESC', true);
    const before = posts().length, questions = s.asked.length;
    await s.keys('C-c s', true); await s.until(() => posts().length > before, 'the send');
    assert.equal(s.asked.length, questions, 'no question');
    assert.equal(posts().at(-1)!.path, `/v1/sessions/${s.sid}/prompt`); assert.equal(posts().at(-1)!.body!.blocks[0].text, 'ok');
    const third = fake.add(`z${mode}${Date.now()}`);
    await s.call('agent-prompt-targets', [draft.id, [{ sid: third.sid, epoch: third.createdAt }]]);
    s.show(draft); await s.until(() => E.current.meta?.locals?.agentPrompt?.targets?.length, 'a destination back');
    await s.keys('C-c r', true);
    await s.until(() => /y or n/.test(s.frame().prompt ?? ''), 'the question for the new destination');
    assert.match(s.frame().prompt, new RegExp(other.sid)); await s.keys('n', true); await s.settle();
    assert.equal(posts().length, before + 1, 'nothing more was sent');
    await s.stop();
  });

  test(`a device RET sends a quick prompt unasked; text given by Scheme is asked (${mode})`, async () => {
    const s = await setup(mode), { E } = s;
    s.show(s.transcript);
    const before = posts().length, questions = s.asked.length;
    s.Ed.feedKey('<cmd:agent-session-quick-prompt>', true); await s.until(() => E.mini, 'the prompt');
    await s.keys('q u i c k RET', true); await s.until(() => posts().length > before, 'the send');
    assert.equal(s.asked.length, questions); assert.equal(posts().at(-1)!.body!.blocks[0].text, 'quick');
    s.Ed.feedKey('<cmd:agent-session-quick-prompt>', true); await s.until(() => E.mini, 'the prompt');
    await s.keys('i n j e c t e d RET'); await s.until(() => /y or n/.test(s.frame().prompt ?? ''), 'the question');
    await s.keys('n', true); await s.settle();
    const sending = s.run('(agent-session-quick-prompt "from scheme")');
    await s.until(() => /y or n/.test(s.frame().prompt ?? ''), 'the question');
    // Not s.keys: whenIdle does not settle after this nested command, already at 49586fa8.
    s.Ed.feedKey('n', true, undefined, true); await sending;
    assert.equal(posts().length, before + 1); assert.equal(s.asked.length, questions + 2);
    await s.stop();
  });

  test(`Scheme cannot send without a fresh key, whatever it queues or redefines (${mode})`, async () => {
    const s = await setup(mode), { L } = s, draft = await s.compose(), k = s.key(draft), before = posts().length;
    await assert.rejects(s.run(`(begin (unread-editor-key! "y" #t) (agent-draft-send (test--draft "${k}")))`), fresh);
    // A redefined send command and key reach the same host confirmation.
    L.evalText(`(define-command (agent-prompt-send) (interactive) (unread-editor-key! "y" #t) (agent-draft-send (test--draft "${k}")))
      (set-command-cooperative! 'agent-prompt-send)`);
    s.show(draft); await s.keys('C-c C-c');
    await s.until(() => !/y or n/.test(s.E.frame?.prompt ?? s.E.implicit.prompt ?? ''), 'the refused confirmation to end');
    assert.equal(posts().length, before, 'nothing was delivered');
    assert.deepEqual(await s.call('agent-prompt-targets', [draft.id]), [{ sid: s.sid, epoch: s.session.createdAt }]);
    await s.stop();
  });

  test(`a destination the user did not confirm is never sent to (${mode})`, async () => {
    const s = await setup(mode), other = fake.add(`o${mode}${Date.now()}`), draft = await s.compose(), before = posts().length;
    await s.keys('C-c C-c'); await s.until(() => /y or n/.test((s.E.frame ?? s.E.implicit).prompt ?? ''), 'the confirmation');
    // Another frame or the page retargets while this frame asks.
    await s.call('agent-prompt-targets', [draft.id, [{ sid: other.sid, epoch: other.createdAt }]]);
    await s.keys('y');
    assert.match(s.echo(), /destinations changed since you confirmed; nothing was sent/);
    assert.equal(posts().length, before);
    await assert.rejects(s.call('agent-prompt-send', [draft.id, [{ sid: s.sid, epoch: s.session.createdAt }], '']), /destinations changed/);
    assert.equal(posts().length, before);
    await s.stop();
  });

  test(`a lost reply leaves the target possibly sent; a restart resolves it by receipt with no resend (${mode})`, async () => {
    const store = new Map<string, string>(), s = await setup(mode, store), draft = await s.compose(), k = s.key(draft);
    await s.keys('l o s t ESC'); s.show(draft);
    fake.dropPromptReply.set('lost', 'accepted');
    const before = posts().length;
    await s.send();
    assert.equal(posts().length, before + 1);
    assert.match(s.echo(), /retained for retry/);
    const label = `${s.sid}@${s.session.createdAt}`;
    const record = await s.run(`(agent-draft-at (get-buffer "${draft.name}"))`);
    assert.deepEqual([...s.L.arr(record[5])], [label], 'the destination awaits its receipt');
    // The draft can still be left with its key.
    s.show(draft); await s.keys('C-c C-k'); assert.equal(s.E.current, s.transcript);
    await s.stop();
    const r = await setup(mode, store);
    await r.run(`(agent-prompt-open (test--draft "${k}"))`);
    assert.match(r.echo(), new RegExp(`Unconfirmed: ${label}; send checks the hub receipt first`));
    const asked = await r.send();
    assert.match(asked, new RegExp(`${label} first checked by receipt`));
    assert.equal(posts().length, before + 1, 'the receipt settled it; no second POST');
    assert.ok(fake.calls.some(c => c.method === 'GET' && c.path.includes('/prompt_receipts/')));
    assert.match(r.echo(), new RegExp(`Prompt sent to ${s.sid}`));
    await r.stop();
  });

  test(`recall takes only the transcript in the selected window; a redefined R cannot recall into another (${mode})`, async () => {
    const journal = [{ seq: 1, e: 'prompt', prompt: [{ type: 'text', text: 'earlier prompt' }] }];
    const s = await setup(mode, undefined, journal), { Ed, E, L } = s, other = await Ed.agentSessions.open(fake.add(`r${mode}${Date.now()}`, journal).sid);
    await s.settle(); s.show(s.transcript);
    const drafts = (await s.call('agent-prompt-drafts') as unknown[]).length;
    await assert.rejects(s.run(`(agent-draft-recall (vector-ref (agent-view (get-buffer "${other.name}")) 0))`), /not the selected transcript/);
    L.evalText(`(define-command (test-recall) (interactive) (agent-draft-recall (vector-ref (agent-view (get-buffer "${other.name}")) 0)))
      (set-command-cooperative! 'test-recall)
      (define-key agent-transcript-mode-map "R" 'test-recall)`);
    await s.keys('R');
    assert.equal((await s.call('agent-prompt-drafts') as unknown[]).length, drafts, 'no draft was made');
    L.evalText(`(define-key agent-transcript-mode-map "R" 'agent-session-recall)`);
    s.transcript.pt = s.transcript.rope.length; await s.keys('R');
    await s.until(() => E.current.meta?.locals?.agentPrompt, 'the recalled draft');
    assert.equal(E.current.text, 'earlier prompt');
    await s.stop();
  });

  test(`a session id, a vector or another frame's handle is refused as a destination (${mode})`, async () => {
    const s = await setup(mode), { Ed, E } = s, draft = await s.compose(), k = s.key(draft);
    const targets = await s.call('agent-prompt-targets', [draft.id]), drafts = (await s.call('agent-prompt-drafts') as unknown[]).length;
    for (const expr of [`(agent-draft "${s.sid}")`, `(agent-draft-targets (test--draft "${k}") '("${s.sid}"))`,
      `(agent-draft-targets (test--draft "${k}") (list (vector "${s.sid}" ${s.session.createdAt})))`])
      await assert.rejects(s.run(expr), /Expected an agent/, expr);
    // A view issued in another frame, then used here.
    const home = E.frame, there = Ed.makeFrame(null, { buffer: s.transcript, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
    Ed.selectFrame(there); s.show(s.transcript);
    s.L.evalText('(define test--there (vector-ref (agent-view) 0))');
    Ed.selectFrame(home);
    await assert.rejects(s.run(`(agent-draft-targets (test--draft "${k}") (list test--there))`), /another frame/);
    await assert.rejects(s.run('(agent-draft test--there)'), /another frame/);
    there.destroy();
    assert.deepEqual(await s.call('agent-prompt-targets', [draft.id]), targets);
    assert.equal((await s.call('agent-prompt-drafts') as unknown[]).length, drafts);
    await s.stop();
  });

  test(`a draft is left by C-c C-k, kill-buffer, :q! and ZQ, also once possibly sent, and stays sendable (${mode})`, async () => {
    const s = await setup(mode), { E } = s;
    for (const way of ['C-c C-k', 'kill-buffer', ': q ! RET', 'Z Q', 'possibly sent']) {
      const draft = await s.compose(), k = s.key(draft), typed = way.replace(/\W/g, '').toLowerCase();
      await s.keys(`${[...typed].join(' ')} ESC`);
      if (way === 'possibly sent') {
        fake.dropPromptReply.set('possiblysent', 'accepted'); await s.send(); s.show(draft);
        await s.keys('C-c C-k');
      } else if (way === 'kill-buffer') {
        s.Ed.feedKey('<cmd:kill-buffer>', true); await s.until(() => E.mini, 'the buffer prompt'); await s.keys('RET');
        await s.until(() => /discard its unsaved changes/.test((E.frame ?? E.implicit).prompt ?? ''), 'the kill confirmation');
        await s.keys('y');
      } else await s.keys(way, way !== 'C-c C-k');
      assert.notEqual(E.current, draft, `${way} left the draft`);
      // Reopened, it holds the text and can be sent or left again.
      await s.run(`(agent-prompt-open (test--draft "${k}"))`);
      assert.equal(E.current.meta.locals.agentPrompt.id, draft.id, way);
      assert.equal(E.current.text, typed, way);
      if (way === 'possibly sent') assert.match(s.echo(), /Unconfirmed: /);
      else {
        const before = posts().length; await s.send();
        assert.equal(posts().length, before + 1, `${way}: the reopened draft sends`);
      }
      if (E.current.meta?.locals?.agentPrompt) await s.keys('C-c C-k');
    }
    await s.stop();
  });

  test(`what Scheme is given and may pass is bounded (${mode})`, async () => {
    const s = await setup(mode), draft = await s.compose(), k = s.key(draft);
    for (let i = 0; i < 66; i++) await s.call('agent-prompt-create', [{ text: `bulk ${i}` }]);
    const page = await s.run('(agent-drafts 0 1000)');
    assert.ok(page[0] >= 67); assert.equal(s.L.arr(page[1]).length, 64);
    await assert.rejects(s.run('(agent-drafts -1 5)'), /non-negative integer/);
    await s.call('agent-prompt-save', [draft.id, `long\nname ${'x'.repeat(245)}${'😀'.repeat(90)}`]);
    const names = s.L.arr((await s.run('(agent-named-prompts 0 64)'))[1]).map((r: Core) => r[1]);
    assert.ok(names.every((n: string) => n.length <= 256 && !/[\n\r]/.test(n)), JSON.stringify(names));
    assert.ok(names.includes(`long name ${'x'.repeat(245)}`), 'cut at a whole character');
    await assert.rejects(s.run(`(agent-draft-targets (test--draft "${k}") (make-list 65 (vector-ref (agent-view (get-buffer "${s.transcript.name}")) 0)))`), /at most 64/);
    await assert.rejects(s.run(`(agent-draft-save (test--draft "${k}") (make-string 257 #\\a))`), /1 to 256/);
    await assert.rejects(s.run(`(agent-draft-attach (test--draft "${k}") (vector (make-string 4097 #\\a) #f "text/plain"))`), /1 to 4096/);
    await assert.rejects(s.run(`(agent-draft-attach (test--draft "${k}") (vector "/remote/file" #f (make-string 257 #\\a)))`), /1 to 256/);
    await s.stop();
  });
}
