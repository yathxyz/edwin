// AS1 steering and prompt engineering against edwind + a loopback API. No agent or external provider runs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { FakeAgentHub } from './fake-agent-hub.mts';
import { makeDir, startEdwind as launchEdwind, stopEdwind, EditClient, transport } from './edit-client.mts';
import type { TestDir, EdwindChild, Msg } from './edit-client.mts';
import { freshFrame } from './frame-runtime.mts';
import { schemeRunner } from './agent-prompt-fixture.mts';

type Core = any; // any: classic-script frame runtime and extensible ACP JSON
const require = createRequire(import.meta.url);
const { createHost, loadEdwin, memoryStorage } = require('../src/host-node.cts');
let hub: FakeAgentHub, dir: TestDir, child: EdwindChild, client: EditClient, Ed: Core, E: Core, L: Core;
let tokenFile: string;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(f: () => unknown, message: string) {
  const start = Date.now();
  while (!f()) { if (Date.now() - start > 8000) throw new Error(message); await sleep(10); }
}

// These crashes exercise prompt durability, not boot-loop recovery. Wait for the real settle
// marker so a faster restart cannot put the next daemon in a different image epoch.
async function startPromptDaemon() {
  const daemon = await launchEdwind(dir, { env: { EDWIND_BOOT_SETTLE_MS: '1' } });
  const marker = path.join(dir.dirs.state, 'boot.json');
  try {
    await until(() => {
      try { return JSON.parse(fs.readFileSync(marker, 'utf8')).unsettled === 0; }
      catch { return false; }
    }, `daemon did not settle:\n${daemon.logs}`);
    return daemon;
  } catch (e) {
    await stopEdwind(daemon);
    throw e;
  }
}
async function connect() {
  const c = new EditClient(dir.cfg.socket, { kind: 'frame' }); await c.connect(); assert.equal((await c.hello()).t, 'welcome'); return c;
}
async function value(command: string, args: unknown[] = []): Promise<any> { // any: wire result
  const r = await client.call(command, args); assert.equal(r.error, undefined, JSON.stringify(r.error)); return r.value;
}
const target = (sid: string) => ({ sid, epoch: hub.sessions.get(sid)!.createdAt as number });
// A send carries what the user confirmed; here, the draft's destinations and text as its preview shows them.
async function confirmed(id: string): Promise<unknown[]> {
  const p = (await client.call('agent-prompt-preview', [id])).value;
  return [id, p?.targets ?? [], (p?.blocks ?? []).filter((b: Msg) => b.type === 'text').map((b: Msg) => b.text).join('\n\n')];
}
async function pending(sid: string, req: number, total = 1) {
  const start = Date.now();
  for (;;) {
    const rows = await value('agent-session-pending') as Msg[];
    if (rows.length === total && rows.some(row => row.sid === sid && row.req === req)) return;
    if (Date.now() - start > 8000) throw new Error('pending request did not reach the registry');
    await sleep(10);
  }
}
let run: (expr: string) => Promise<any>; // any: a Scheme value
async function frame() {
  if (Ed) { await until(() => Ed.sync.state === 'online', 'frame reconnect'); return; }
  Ed = loadEdwin(createHost({ storage: memoryStorage(), workers: false })); E = Ed.E; L = (globalThis as Core).L;
  await Ed.bootServed({ transport: transport(dir.cfg.socket), device: 'agent-prompt-test' }); await Ed.whenIdle();
  run = schemeRunner(Ed, L); L.evalText(draftLookup);
}
// (test--draft ID) is this frame's handle for the draft ID names.
const draftLookup = `(define (test--draft id)
  (let loop ((from 0))
    (let ((rs (vector-ref (agent-drafts from 64) 1)))
      (cond ((null? rs) (error "no such draft" id))
            ((assoc (substring id 20 (- (string-length id) 1)) (map (lambda (r) (cons (vector-ref r 1) (vector-ref r 0))) rs)) => cdr)
            (else (loop (+ from 64)))))))`;
async function command(name: string) {
  Ed.feedKey(`<cmd:${name}>`, true);
  await until(() => !Ed.E.mini && E.current.meta?.locals?.agentPrompt, `${name} to show a draft`);
}
async function keys(text: string) { for (const k of Ed.kbd(text).split(' ')) Ed.feedKey(k); await Ed.whenIdle(); }
// A device key, as the host feeds a physical key press, typed once PROMPT is shown.
async function press(prompt: RegExp, key: string) {
  await until(() => prompt.test((E.frame ?? E.implicit).prompt ?? ''), `expected prompt ${prompt}`);
  Ed.feedKey(key, true); await Ed.whenIdle();
}
// A steering call from Scheme is not a device key: it asks, and a device y answers. Settles without a question too.
async function steered(expr: string) {
  let settled = false; const result = run(expr); result.then(() => { settled = true; }, () => { settled = true; });
  await until(() => settled || /y or n/.test((E.frame ?? E.implicit).prompt ?? ''), `a question for ${expr}`);
  if (!settled) { Ed.feedKey('y', true); await Ed.whenIdle(); }
  return result;
}
const VIEW = '(vector-ref (agent-view) 0)';
const withoutId = ({ submissionId, ...body }: Msg) => (assert.match(submissionId, /^[A-Za-z0-9_-]{1,64}$/), body);
async function mini(text: string) {
  await until(() => E.mini, 'expected a minibuffer');
  E.minibuf.text = text; E.minibuf.pt = text.length; Ed.feedKey('RET'); await Ed.whenIdle();
}
function show(b: Core) { Ed.setWindowBuffer(b); E.current = b; }
function rejectingPicker(command: string, args: unknown[] = []) {
  const completion = Promise.withResolvers<unknown>(), rejected = assert.rejects(completion.promise, /session.*replaced/i);
  L.CMD('agent-review-picker', '', '', 'Run a parameterized picker through the actual editor command loop.', async () => {
    try { const result = await L.call(command, args); completion.resolve(result); return result; }
    catch (e) { completion.reject(e); throw e; }
  });
  Ed.feedKey('<cmd:agent-review-picker>');
  return rejected;
}

before(async () => {
  hub = await new FakeAgentHub().start(); hub.promptDelivery = true; hub.add('alpha'); hub.add('beta');
  dir = makeDir({ writablePaths: [] }); tokenFile = path.join(dir.root, 'agent-token');
  fs.writeFileSync(tokenFile, hub.token + '\n', { mode: 0o600 });
  dir.cfg.agentHub = { url: hub.url, tokenFile, steer: true }; fs.writeFileSync(dir.file, JSON.stringify(dir.cfg));
  child = await startPromptDaemon(); client = await connect();
});
after(async () => {
  if (Ed) Ed.sync.shutdown(); if (client) client.close(); if (child) await stopEdwind(child); if (hub) await hub.stop();
  if (dir) fs.rmSync(dir.root, { recursive: true, force: true });
});

test('basic Markdown draft retains edited text after abandon, buffer kill and daemon restart', async () => {
  const id = await value('agent-prompt-create', [target('alpha')]), opened = await client.open(id);
  const body = 'A durable basic prompt\\n';
  assert.equal((await client.edit(id, opened.ver!, [[0, '', body]])).t, 'ack');
  const preview = await value('agent-prompt-preview', [id]);
  assert.deepEqual(preview.blocks, [{ type: 'text', text: body }]);
  await value('agent-prompt-abandon', [id]); await value('kill-buffer', [id]);
  assert.equal(await value('agent-prompt-open', [id]), id);
  assert.deepEqual(await value('agent-prompt-preview', [id]), preview);
  client.close(); await stopEdwind(child); child = await startPromptDaemon(); client = await connect();
  assert.deepEqual(await value('agent-prompt-preview', [id]), preview);
});


test('prompt minor keys outrank Markdown/Evil, drain local edits and send exactly previewed JSON; abandon retains', async () => {
  await frame(); const alpha = await Ed.agentSessions.open('alpha');
  await command('agent-prompt-compose'); const draft = E.current;
  assert.equal(draft.mode, 'markdown-mode'); assert.equal(Ed.localValue(draft, 'agent-prompt-enabled'), true);
  Ed.insertText(draft, 'local edits before preview\n');
  await keys('C-c C-p');
  const preview = JSON.parse(Ed.getBuffer('*Agent Prompt Preview*').text); assert.equal(preview.blocks[0].text, 'local edits before preview\n');
  show(draft); await keys('C-c C-c'); await press(/y or n/, 'y');
  const call = hub.calls.filter(c => c.path === '/v1/sessions/alpha/prompt').at(-1)!;
  assert.deepEqual(withoutId(call.body!), { epoch: preview.targets[0].epoch, blocks: preview.blocks });
  show(alpha); await command('agent-prompt-compose'); const abandoned = E.current; Ed.insertText(abandoned, 'retained unsent');
  const mark = hub.calls.length; await keys('C-c C-k');
  assert.equal(hub.calls.slice(mark).filter(c => c.path.endsWith('/prompt')).length, 0);
  assert.equal((await value('agent-prompt-preview', [abandoned.id])).blocks[0].text, 'retained unsent');
});

for (const mode of ['direct', 'gen'] as const) test(`draft reply ownership (${mode})`, async t => {
  const { Ed: ed, L: l } = freshFrame(mode);
  await ed.bootServed({ device: `draft-${mode}`, transport: transport(dir.cfg.socket) });
  t.after(() => ed.sync.shutdown());
  const transcript = await ed.agentSessions.open('alpha'), run = schemeRunner(ed, l); l.evalText(draftLookup);
  const call = (action: string, id?: string) => run(`(agent-prompt-${action}${id ? ` (test--draft "${id}")` : ''})`);
  // Answer the send's fresh y in the frame that asks.
  const confirm = async () => {
    for (let i = 0; i < 400 && !/y or n/.test((ed.E.frame ?? ed.E.implicit).prompt ?? ''); i++) await sleep(5);
    ed.feedKey('y', true); await ed.whenIdle();
  };
  function frame(name: string, buffer = ed.getBufferCreate(name)) {
    const f = ed.makeFrame(null, { buffer, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
    ed.selectFrame(f); t.after(() => f.destroy()); return f;
  }
  // Deliver the real hub/buffer reply after moving keyboard focus.
  const late = (obj: Core, method: string, move: (cmd: string) => void) => {
    const original = obj[method];
    return t.mock.method(obj, method, async (...args: string[]) => {
      const result = await original(...args); move(args[0]); return result;
    });
  };
  for (const action of ['compose', 'open']) await t.test(`late ${action} never replaces the new selection`, async () => {
    const id = await value('agent-prompt-create', [target('alpha')]);
    const other = frame('other draft frame'), a = frame('draft opener', action === 'compose' ? transcript : undefined);
    const left = a.sel, right = ed.splitWindow(left, 'right'), shown = left.buffer;
    const hook = action === 'compose'
      ? late(ed.agentSessions, 'rpc', cmd => { if (cmd === 'agent-prompt-create') ed.selectFrame(other); })
      : late(ed.sync, 'open', () => ed.selectWindow(right));
    try { await call(action, action === 'open' ? id : undefined).catch(e => assert.match(e.message, /frame changed/)); } finally { hook.mock.restore(); }
    assert.equal(ed.E.sel, action === 'compose' ? other.sel : right);
    assert.equal(left.buffer, shown);
    assert.equal(ed.E.current.name, action === 'compose' ? 'other draft frame' : shown.name);
  });
  for (const action of ['abandon', 'send']) await t.test(`late ${action} leaves both return entries intact`, async () => {
    const id = await value('agent-prompt-create', [{ ...target('alpha'), text: 'frame-owned reply' }]);
    const a = frame(`from A ${action}`); await call('open', id);
    const b = frame(`from B ${action}`); await call('open', id); ed.selectFrame(a);
    const hook = late(ed.agentSessions, 'rpc', cmd => { if (cmd === 'agent-prompt-' + action) ed.selectFrame(b); });
    try {
      const done = call(action).catch(e => assert.match(e.message, /frame changed/));
      if (action === 'send') await confirm();
      await done;
    } finally { hook.mock.restore(); }
    assert.equal(ed.E.frame, b); assert.equal(ed.E.current.id, id);
    await call('abandon'); assert.equal(ed.E.current.name, `from B ${action}`);
    ed.selectFrame(a); await call(action); assert.equal(ed.E.current.name, `from A ${action}`);
  });
  await t.test('retry after a refused return only retries the return', async () => {
    const id = await value('agent-prompt-create', [{ ...target('alpha'), text: 'send only once' }]);
    const a = frame('draft cleanup'); await call('open', id); a.sel.dedicated = true;
    const hook = t.mock.method(ed.agentSessions, 'rpc');
    try {
      const refused = assert.rejects(call('send'), /dedicated/i); await confirm(); await refused;
      assert.deepEqual((await value('agent-prompt-preview', [id])).targets, []);
      a.sel.dedicated = false; await call('send');
      assert.equal(hook.mock.calls.filter((c: Core) => c.arguments[0] === 'agent-prompt-send').length, 1);
      assert.equal(ed.E.current.name, 'draft cleanup');
    } finally { hook.mock.restore(); }
  });
});

for (const mode of ['direct', 'gen'] as const) test(`two frames of one owner edit one draft; the send keeps what it confirmed (${mode})`, async t => {
  const frames = await Promise.all([1, 2].map(async n => {
    const { Ed: ed, L: l } = freshFrame(mode);
    await ed.bootServed({ device: `shared-draft-${mode}-${n}`, transport: transport(dir.cfg.socket) });
    t.after(() => ed.sync.shutdown());
    await ed.agentSessions.open('alpha'); l.evalText(draftLookup);
    return { ed, l, run: schemeRunner(ed, l) };
  }));
  const [a, b] = frames, prompt = (ed: Core) => (ed.E.frame ?? ed.E.implicit).prompt ?? '';
  const asking = async (ed: Core) => { for (let i = 0; i < 400 && !/y or n/.test(prompt(ed)); i++) await sleep(5); assert.match(prompt(ed), /y or n/); };
  const id = await value('agent-prompt-create', [{ ...target('alpha'), text: 'shared ' }]);
  for (const f of frames) await f.run(`(agent-prompt-open (test--draft "${id}"))`);
  const [da, db] = frames.map(f => f.ed.E.current);
  assert.equal(da.id, id); assert.equal(db.id, id);
  await t.test('a retarget from the other frame while one asks refuses the send', async () => {
    const posts = hub.calls.filter(c => c.path.endsWith('/prompt')).length;
    const sending = a.run('(agent-prompt-send)').catch(e => e); await asking(a.ed);
    await value('agent-prompt-targets', [id, [target('beta')]]);
    a.ed.feedKey('y', true); assert.match((await sending).message, /destinations changed since you confirmed; nothing was sent/);
    assert.equal(hub.calls.filter(c => c.path.endsWith('/prompt')).length, posts);
    await value('agent-prompt-targets', [id, [target('alpha')]]);
  });
  await t.test('an edit the other frame makes during the send stays in the draft, unsent', async () => {
    da.pt = da.rope.length; a.ed.insertText(da, 'from A'); await until(() => db.text.endsWith('from A'), 'B sees A');
    const posts = hub.calls.filter(c => c.path === '/v1/sessions/alpha/prompt').length;
    const sending = a.run('(agent-prompt-send)'); await asking(a.ed);
    a.ed.feedKey('y', true);
    // B types once the hub has the prompt, before A's send returns.
    await until(() => hub.calls.filter(c => c.path === '/v1/sessions/alpha/prompt').length > posts, 'the POST');
    db.pt = db.rope.length; b.ed.insertText(db, ' and B'); await sending;
    assert.equal(hub.calls.filter(c => c.path === '/v1/sessions/alpha/prompt').at(-1)!.body!.blocks[0].text, 'shared from A');
    await until(() => !db.inflight && !db.queue?.length, 'B acknowledged');
    const after = await value('agent-prompt-preview', [id]);
    assert.equal(after.blocks[0].text, 'shared from A and B', 'the late edit is kept');
    assert.deepEqual(after.targets, [], 'its only destination was sent to');
    // Sending the edited draft again needs a new destination and a new fresh y.
    await assert.rejects(b.run('(agent-draft-send (test--draft "' + id + '"))'), /no remaining destinations/);
  });
  await t.test('an edit from the other frame between the device key and the send refuses it; the next key sends both', async () => {
    const beta = () => hub.calls.filter(c => c.path === '/v1/sessions/beta/prompt');
    await value('agent-prompt-targets', [id, [target('beta')]]);
    await until(() => da.meta?.locals?.agentPrompt?.targets?.[0]?.sid === 'beta', 'A shows beta');
    a.ed.setWindowBuffer(da); a.ed.E.current = da;
    const press = async () => { for (const k of a.ed.kbd('C-c C-c').split(' ')) a.ed.feedKey(k, true, undefined, true); await a.ed.whenIdle(); };
    const pressed = da.text, rpc = a.ed.agentSessions.rpc, posts = beta().length;
    // B's edit reaches the draft after A's key was accepted, before the owner takes the text.
    const hook = t.mock.method(a.ed.agentSessions, 'rpc', async (cmd: string, args: unknown[]) => {
      if (cmd === 'agent-prompt-send') {
        db.pt = db.rope.length; b.ed.insertText(db, ' then B');
        await until(() => da.text.endsWith(' then B'), 'A sees B');
      }
      return rpc.call(a.ed.agentSessions, cmd, args);
    });
    try {
      await press();
      await until(() => /prompt text changed since you confirmed; nothing was sent/.test(String(a.ed.E.echo)), 'the refusal');
    } finally { hook.mock.restore(); }
    assert.equal(beta().length, posts, 'nothing was sent');
    assert.equal((await value('agent-prompt-preview', [id])).blocks[0].text, pressed + ' then B', 'both edits stay in the draft');
    assert.equal(a.ed.E.current, da, 'the draft stays shown');
    await press(); await until(() => beta().length > posts, 'the second send');
    assert.equal(beta().at(-1)!.body!.blocks[0].text, pressed + ' then B');
    assert.doesNotMatch(prompt(a.ed), /y or n/);
  });
  await t.test('a retarget from the other frame between the device key and the send refuses it; nothing reaches either', async () => {
    const old = `keyed-${mode}`, moved = `moved-${mode}`, to = (sid: string) => hub.calls.filter(c => c.path === `/v1/sessions/${sid}/prompt`).length;
    hub.add(old); hub.add(moved); await value('agent-prompt-targets', [id, [target(old)]]);
    await until(() => da.meta?.locals?.agentPrompt?.targets?.[0]?.sid === old, `A shows ${old}`);
    a.ed.setWindowBuffer(da); a.ed.E.current = da;
    const rpc = a.ed.agentSessions.rpc;
    // B retargets after A's key was accepted, and A's metadata shows it before A's send reaches the owner.
    const hook = t.mock.method(a.ed.agentSessions, 'rpc', async (cmd: string, args: unknown[]) => {
      if (cmd === 'agent-prompt-send') {
        await value('agent-prompt-targets', [id, [target(moved)]]);
        await until(() => da.meta?.locals?.agentPrompt?.targets?.[0]?.sid === moved, `A shows ${moved}`);
      }
      return rpc.call(a.ed.agentSessions, cmd, args);
    });
    try {
      for (const k of a.ed.kbd('C-c C-c').split(' ')) a.ed.feedKey(k, true, undefined, true); await a.ed.whenIdle();
      await until(() => /destinations changed since you confirmed; nothing was sent/.test(String(a.ed.E.echo)), 'the refusal');
    } finally { hook.mock.restore(); }
    assert.equal(to(old) + to(moved), 0, 'nothing was sent');
    assert.deepEqual((await value('agent-prompt-preview', [id])).targets, [target(moved)], 'the retarget stands');
  });
  await t.test('an edit from the other frame while the question is shown refuses the y; nothing is sent', async () => {
    const sid = `drawn-${mode}`, to = () => hub.calls.filter(c => c.path === `/v1/sessions/${sid}/prompt`);
    hub.add(sid); await value('agent-prompt-targets', [id, [target(sid)]]);
    await until(() => da.meta?.locals?.agentPrompt?.targets?.[0]?.sid === sid, `A shows ${sid}`);
    // The primitive itself: this frame's send command remembers its earlier send of this draft.
    const sending = a.run(`(agent-draft-send (test--draft "${id}"))`).catch(e => e); await asking(a.ed);
    db.pt = db.rope.length; b.ed.insertText(db, ' while asked'); await until(() => da.text.endsWith(' while asked'), 'A sees B');
    a.ed.feedKey('y', true, undefined, true);
    assert.match((await sending).message, /prompt text changed since you confirmed; nothing was sent/);
    assert.equal(to().length, 0);
    assert.ok((await value('agent-prompt-preview', [id])).blocks[0].text.endsWith(' while asked'), 'the edit stays in the draft');
  });
  await t.test('a device key typed just before C-c C-c sends without a question, while metadata still arrives', async () => {
    for (let i = 0; i < 10; i++) {
      const sid = `typed-${mode}-${i}`, to = () => hub.calls.filter(c => c.path === `/v1/sessions/${sid}/prompt`);
      hub.add(sid); await value('agent-prompt-targets', [id, [target(sid)]]);
      await until(() => da.meta?.locals?.agentPrompt?.targets?.[0]?.sid === sid, `A shows ${sid}`);
      a.ed.setWindowBuffer(da); a.ed.E.current = da;
      if (a.ed.E.evil) a.ed.feedKey('i', true, undefined, true);
      for (const k of ['z', 'C-c', 'C-c']) a.ed.feedKey(k, true, undefined, true);
      await until(() => to().length || /y or n/.test(prompt(a.ed)), `the send to ${sid}`);
      assert.doesNotMatch(prompt(a.ed), /y or n/); assert.equal(to().length, 1);
      assert.ok(to()[0].body!.blocks[0].text.endsWith('z'), 'the typed key is in what was sent');
      await a.ed.whenIdle();
    }
  });
});

test('permission can be answered globally from another buffer and stale/competing outcomes remain errors', async () => {
  await frame();
  const summary = hub.sessions.get('alpha')!;
  const toolCall = { toolCallId: 'read-source', title: 'Read source', kind: 'read', rawInput: { path: '/project/source.ts', limit: 200 } };
  const request = hub.append('alpha', { e: 'permission', toolCall, options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'no', name: 'Reject once', kind: 'reject_once' }] });
  await pending('alpha', request.seq);
  show(Ed.getBufferCreate('*Other work*')); const other = E.current;
  await until(() => Ed.getBuffer('*Messages*').text.includes('Read source'), 'permission announcement');
  await keys('C-c a !');
  await until(() => /^Permission \(1 Allow once, 2 Reject once, 0 Cancel request\)/.test((E.frame ?? E.implicit).prompt ?? ''), 'permission choice prompt');
  const details = Ed.getBuffer('*Agent Permission Request*'), shown = JSON.parse(details.text);
  assert.equal(details.readOnly, true); assert.equal(shown.sid, 'alpha'); assert.equal(shown.createdAt, summary.createdAt); assert.equal(shown.req, request.seq);
  assert.deepEqual(shown.request.toolCall, toolCall); assert.deepEqual(shown.request.options, request.options);
  await press(/^Permission/, '1');
  const answer = hub.calls.filter(c => c.path.endsWith('/permission')).at(-1)!;
  assert.deepEqual(answer.body, { req: request.seq, epoch: summary.createdAt, outcome: { outcome: 'selected', optionId: 'once' } });
  assert.equal(E.current, other);
  const captured = { ...answer.body, requestKey: shown.request.requestKey };
  const again = await client.call('agent-session-permission', ['alpha', captured]); assert.match(again.error.report, /already|resolved|answered/i);
  const stale = await client.call('agent-session-permission', ['alpha', { ...captured, epoch: summary.createdAt - 1 }]); assert.match(stale.error.report, /stale/i);
  const cancel = hub.append('alpha', { e: 'permission', toolCall: { title: 'Another read' }, options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }] });
  await pending('alpha', cancel.seq);
  await keys('C-c a !'); await press(/^Permission/, '0');
  assert.deepEqual(hub.calls.filter(c => c.path.endsWith('/permission')).at(-1)!.body!.outcome, { outcome: 'cancelled' });
});

test('permission picker cannot rebind the same SID and request number to a replacement session', async () => {
  await frame();
  const sid = 'permission-picker-race', alternate = 'permission-picker-other', old = hub.add(sid), other = hub.add(alternate);
  const options = [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }];
  const request = hub.append(sid, { e: 'permission', toolCall: { title: 'Original input', rawInput: { path: '/old' } }, options });
  hub.append(alternate, { e: 'permission', toolCall: { title: 'Unrelated request' }, options });
  await pending(sid, request.seq, 2);
  show(Ed.getBufferCreate('*Permission picker elsewhere*'));
  const rejected = rejectingPicker('agent-session-answer');
  await until(() => E.mini?.prompt === 'Pending request: ', 'pending request picker');
  const mark = hub.calls.length, replacement = hub.add(sid);
  replacement.createdAt = Math.max(replacement.createdAt, old.createdAt + 1); hub.emit('session', replacement);
  hub.append(sid, { e: 'permission', seq: request.seq, toolCall: { title: 'Different input', rawInput: { path: '/new' } }, options });
  await mini(`${sid} #${request.seq} permission: Original input`); await rejected;
  assert.equal(hub.calls.slice(mark).filter(c => c.method === 'POST' && c.path.endsWith('/permission')).length, 0);
  assert.equal(hub.sessions.get(sid)!.acp.pending[0].req, request.seq, 'replacement request remains unanswered');
  for (const [id, epoch] of [[sid, replacement.createdAt], [alternate, other.createdAt]] as const) {
    hub.sessions.delete(id); hub.emit('gone', { sid: id, epoch });
  }
});

test('form elicitation preserves primitive types and arrays; decline/cancel and URL origin are explicit, never auto-opened', async () => {
  await frame();
  const schema = { type: 'object', required: ['name', 'count', 'allowed', 'tags'], properties: { name: { type: 'string' }, count: { type: 'number' }, allowed: { type: 'boolean' }, tags: { type: 'array', items: { type: 'string' } } } };
  const request = hub.append('beta', { e: 'elicitation', request: { message: 'Supply form', requestedSchema: schema } });
  await pending('beta', request.seq);
  await keys('C-c a !'); await press(/^Supply form \(a Accept/, 'a');
  for (const input of ['Alice', '2.5', 'true', '["one","two"]']) await mini(input);
  assert.deepEqual(JSON.parse(Ed.getBuffer('*Agent Elicitation Answer*').text), { name: 'Alice', count: 2.5, allowed: true, tags: ['one', 'two'] });
  await press(/^Send these values\?/, 'y');
  assert.deepEqual(hub.calls.filter(c => c.path.endsWith('/elicitation')).at(-1)!.body, { epoch: target('beta').epoch, req: request.seq, response: { action: 'accept', content: { name: 'Alice', count: 2.5, allowed: true, tags: ['one', 'two'] } } });
  for (const action of ['decline', 'cancel']) {
    const next = hub.append('beta', { e: 'elicitation', request: { message: 'Supply form', requestedSchema: schema } }); await pending('beta', next.seq);
    await keys('C-c a !'); await press(/^Supply form/, action[0]);
    assert.deepEqual(hub.calls.filter(c => c.path.endsWith('/elicitation')).at(-1)!.body!.response, { action });
  }
  const url = 'https://approval.example.invalid:8443/full/path?request=visible';
  const linked = hub.append('beta', { e: 'elicitation', request: { message: 'External approval', mode: 'url', url } }); await pending('beta', linked.seq);
  await keys('C-c a !'); await until(() => /^External approval/.test((E.frame ?? E.implicit).prompt ?? ''), 'URL elicitation prompt');
  const shown = Ed.getBuffer('*Agent Elicitation Request*').text;
  assert.match(shown, /https:\/\/approval\.example\.invalid:8443/); assert.ok(shown.includes(url));
  await press(/^External approval/, 'c');
  assert.deepEqual(hub.calls.filter(c => c.path.endsWith('/elicitation')).at(-1)!.body!.response, { action: 'cancel' });
  assert.ok(!child.logs.includes(hub.token));
});

test('a wrong value in a form asks that field again with the reason, and keeps the fields before it', async () => {
  await frame();
  const properties = { name: { type: 'string' }, count: { type: 'integer' }, tags: { type: 'array', items: { type: 'string' } }, size: { type: 'number' } };
  const request = hub.append('beta', { e: 'elicitation', request: { message: 'Supply form', requestedSchema: { type: 'object', required: ['name', 'count', 'tags'], properties } } });
  await pending('beta', request.seq);
  await keys('C-c a !'); await press(/^Supply form/, 'a');
  await mini('Alice');
  for (const wrong of ['two', '2.5', '']) {
    await mini(wrong);
    assert.equal(E.mini?.prompt, 'count needs an integer: count [integer]: '); assert.equal(E.minibuf.text, wrong, 'the value is there to correct');
  }
  await mini('2');
  for (const wrong of ['one', '[1]']) { await mini(wrong); assert.equal(E.mini?.prompt, 'tags needs a JSON string array: tags [array]: '); }
  await mini('["one"]');
  await mini('big'); assert.match(E.mini?.prompt ?? '', /^size needs a number: size \(optional, blank skips\)/); await mini('');
  await press(/^Send these values\?/, 'y');
  assert.deepEqual(hub.calls.filter(c => c.path.endsWith('/elicitation')).at(-1)!.body!.response, { action: 'accept', content: { name: 'Alice', count: 2, tags: ['one'] } });
  // A field that cannot be answered here is told before anything is asked.
  const other = hub.append('beta', { e: 'elicitation', request: { message: 'Odd form', requestedSchema: { type: 'object', properties: { name: { type: 'string' }, where: { type: 'object' } } } } });
  await pending('beta', other.seq);
  await keys('C-c a !'); await press(/^Odd form/, 'a');
  assert.ok(!E.mini); assert.match(E.echo, /Unsupported elicitation field type: object/);
  await keys('C-c a !'); await press(/^Odd form/, 'c');
});

test('n at "Send these values?" asks the fields again, each answer proposed, a skipped one skipped', async () => {
  await frame();
  const properties = { name: { type: 'string' }, note: { type: 'string', default: 'none' }, count: { type: 'integer' }, tags: { type: 'array', items: { type: 'string' } }, ok: { type: 'boolean' }, also: { type: 'boolean' },
    color: { type: 'string', enum: ['red', 'blue'] }, size: { type: 'string', enum: ['s', 'm'] }, shape: { type: 'string', enum: ['round', 'flat'] }, constructor: { type: 'boolean' } };
  const request = hub.append('beta', { e: 'elicitation', request: { message: 'Supply form', requestedSchema: { type: 'object', required: ['name', 'count', 'tags', 'ok', 'shape'], properties } } });
  await pending('beta', request.seq);
  await keys('C-c a !'); await press(/^Supply form/, 'a');
  for (const input of ['Alise', '', '2', '["one"]', 'false', 'skip', 'Use: blue', 'Skip field', 'flat', 'skip']) await mini(input);
  const calls = hub.calls.length;
  await press(/^Send these values\?/, 'n');
  const proposed: string[] = [];
  for (let i = 0; i < 10; i++) { await until(() => E.mini, 'the field again'); proposed.push(E.minibuf.text); if (i) await keys('RET'); else await mini('Alice'); }
  assert.deepEqual(proposed, ['Alise', '', '2', '["one"]', 'false', 'skip', 'Use: blue', 'Skip field', 'flat', 'skip']);
  assert.equal(hub.calls.slice(calls).filter(c => c.method === 'POST').length, 0);
  await press(/^Send these values\?/, 'y');
  assert.deepEqual(hub.calls.filter(c => c.path.endsWith('/elicitation')).at(-1)!.body!.response, { action: 'accept', content: { name: 'Alice', count: 2, tags: ['one'], ok: false, color: 'blue', shape: 'flat' } });
});

test('answering a form puts the windows back as they were, and a request whose title has several lines can be chosen', async () => {
  await frame();
  const ask = () => hub.append('beta', { e: 'elicitation', request: { message: 'Name it', requestedSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } } });
  const first = ask(); await pending('beta', first.seq);
  show(Ed.getBufferCreate('*Other work*')); const other = E.current;
  await keys('C-c a !'); await press(/^Name it/, 'a'); await mini('Alice'); await press(/^Send these values\?/, 'y');
  assert.equal(E.current, other); assert.equal(Ed.windowList().length, 1);
  // A buffer that was killed meanwhile cannot come back; the answer is told all the same.
  const next = ask(); await pending('beta', next.seq);
  await keys('C-c a !'); await press(/^Name it/, 'a'); L.call('kill-buffer', [other]); await mini('Bob'); await press(/^Send these values\?/, 'y');
  assert.equal(E.echo, 'Agent request answered');
  const options = [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }];
  const plain = hub.append('alpha', { e: 'permission', toolCall: { title: 'Read' }, options }), long = hub.append('beta', { e: 'permission', toolCall: { title: 'cd /project\nmake  page \n' }, options });
  await pending('beta', long.seq, 2);
  await keys('C-c a !'); await until(() => E.mini?.prompt === 'Pending request: ', 'pending request picker');
  await mini(`beta #${long.seq}`); await press(/^Permission/, '1');
  assert.equal(hub.calls.filter(c => c.path.endsWith('/permission')).at(-1)!.body!.req, long.seq); await pending('alpha', plain.seq);
  await keys('C-c a !'); await press(/^Permission/, '0');
});

test('offered mode/config values reach the API and an old hub reports config unsupported', async () => {
  await frame();
  show(await Ed.agentSessions.open('alpha'));
  hub.append('alpha', { e: 'session', via: 'new', sessionId: 'agent-alpha', modes: { currentModeId: 'ask', availableModes: [{ id: 'ask', name: 'Ask' }, { id: 'auto', name: 'Automatic' }] }, configOptions: [{ id: 'model', name: 'Model', type: 'select', currentValue: 'small', options: [{ value: 'small', name: 'Small' }, { value: 'large', name: 'Large' }] }] });
  await steered(`(let ((v ${VIEW})) (agent-offers v 'mode) (agent-act v 'mode 1))`);
  assert.deepEqual(hub.calls.filter(c => c.path.endsWith('/mode')).at(-1)!.body, { epoch: target('alpha').epoch, modeId: 'auto' });
  await steered(`(let ((v ${VIEW})) (agent-offers v 'config) (agent-act v 'config 0 1))`);
  assert.deepEqual(hub.calls.filter(c => c.path.endsWith('/config')).at(-1)!.body, { epoch: target('alpha').epoch, id: 'model', value: 'large' });
  hub.configSupported = false;
  try { await assert.rejects(steered(`(let ((v ${VIEW})) (agent-offers v 'config) (agent-act v 'config 0 0))`), /unsupported|does not support/i); }
  finally { hub.configSupported = true; }
});

test('mode and config choices carry the incarnation whose offered options were displayed', async () => {
  await frame();
  const modes = { availableModes: [{ id: 'ask', name: 'Ask' }, { id: 'auto', name: 'Automatic' }] }, configOptions = [{ id: 'model', name: 'Model', currentValue: 'small', options: [{ value: 'small' }, { value: 'large' }] }];
  for (const action of ['mode', 'config']) {
    const sid = `options-${action}-race`, old = hub.add(sid, [{ seq: 1, e: 'session', modes, configOptions }]);
    show(await Ed.agentSessions.open(sid));
    const rejected = assert.rejects(run(`(agent-session-${action})`), /session.*replaced/i);
    if (action === 'config') { await until(() => E.mini?.prompt === 'Option: ', 'offered options'); await mini('model: Model'); }
    await until(() => E.mini?.prompt === (action === 'mode' ? 'Mode: ' : 'model: Model: '), 'offered steering value picker');
    const mark = hub.calls.length, replacement = hub.add(sid, [{ seq: 1, e: 'session', modes, configOptions }]);
    replacement.createdAt = Math.max(replacement.createdAt, old.createdAt + 1); hub.emit('session', replacement);
    // Started from Scheme, it asks; the hub refuses the incarnation that was shown.
    await mini(action === 'mode' ? 'auto: Automatic' : 'large'); await press(/y or n/, 'y'); await rejected;
    assert.equal(hub.calls.slice(mark).filter(c => c.method === 'POST' && c.path.endsWith(`/${action}`)).length, 0);
  }
});

test('quick, compose, named reuse and retarget keep the incarnation shown before a frame picker resumes', async () => {
  await frame();
  const named = await value('agent-prompt-create', [{ text: 'named picker content' }]);
  await value('agent-prompt-save', [named, 'picker identity fixture']);
  for (const action of ['quick', 'compose', 'named', 'targets']) {
    const sid = `frame-${action}-race`, old = hub.add(sid), draft = action === 'targets' ? await value('agent-prompt-create', [{ text: 'retarget content' }]) : null;
    // A destination is an incarnation this frame shows.
    await Ed.agentSessions.open(sid);
    // The quick prompt goes to the session its window shows; the others pick from what the frame shows.
    if (action !== 'quick') show(Ed.getBufferCreate('*Prompt picker elsewhere*'));
    const rejected = action === 'quick' ? assert.rejects(run('(agent-session-quick-prompt)'), /session.*replaced/i)
      : assert.rejects(run(action === 'compose' ? '(agent-prompt-compose)' : action === 'named' ? '(agent-prompt-load)' : `(agent-prompt-targets (test--draft "${draft}"))`), /session.*replaced/i);
    if (action === 'named') { await until(() => E.mini?.prompt === 'Reuse prompt: ', 'named prompt picker'); await mini('picker identity fixture'); }
    const prompt = action === 'quick' ? `Prompt ${sid}: ` : action === 'targets' ? 'Add destination (0 chosen): ' : 'Agent session: ';
    await until(() => E.mini?.prompt === prompt, 'incarnation-bearing prompt picker');
    const choice = action === 'quick' ? 'retained quick text' : sid;
    if (action !== 'quick') assert.ok(E.mini.completer('').includes(choice), 'completion offers the shown session');
    const mark = hub.calls.length, replacement = hub.add(sid);
    replacement.createdAt = Math.max(replacement.createdAt, old.createdAt + 1); hub.emit('session', replacement);
    await mini(choice);
    if (action === 'targets') { await until(() => E.mini?.prompt === 'Add destination (1 chosen): ', 'the next destination'); await mini('(done choosing)'); }
    await rejected;
    assert.equal(hub.calls.slice(mark).filter(c => c.method === 'POST' && c.path.endsWith('/prompt')).length, 0);
    if (draft) assert.deepEqual((await value('agent-prompt-preview', [draft])).targets, []);
  }
});

test('a quick prompt from displayed transcript metadata cannot silently bind to a fresh session with the same SID', async () => {
  await frame();
  const sid = 'displayed-prompt-race', old = hub.add(sid), b = await Ed.agentSessions.open(sid), epoch = b.meta.locals.agentSession.epoch;
  assert.equal(epoch, old.createdAt); show(b);
  const replacement = { ...old, createdAt: old.createdAt + 1, acp: { ...old.acp, pending: [] } };
  hub.sessions.set(sid, replacement);
  try {
    const mark = hub.calls.length;
    await assert.rejects(steered('(agent-session-quick-prompt "keep displayed identity")'), /session.*replaced/i);
    assert.equal(hub.calls.slice(mark).filter(c => c.method === 'POST' && c.path.endsWith('/prompt')).length, 0);
  } finally { hub.emit('session', replacement); show(Ed.getBufferCreate('*Prompt picker elsewhere*')); }
});

test('exact blocks, private per-edit persistence, attachments, named reuse, kill/reopen and daemon restart', async () => {
  const destinations = [target('alpha'), target('beta')], retained = await value('agent-prompt-create', [{ targets: destinations }]);
  const opened = await client.open(retained); assert.equal(opened.error, null); assert.equal(opened.meta!.readOnly, false); assert.equal(opened.meta!.mode, 'markdown-mode');
  const body = '# A real prompt\n\n```md\n## not a transcript boundary\n```\n';
  assert.equal((await client.edit(retained, opened.ver!, [[0, '', body]])).t, 'ack');
  const key = /: ([A-Za-z0-9_-]+)\*$/.exec(retained)![1], root = path.join(dir.dirs.state, 'agent-prompts');
  await value('agent-prompt-preview', [retained]);
  assert.equal(fs.readFileSync(path.join(root, key + '.md'), 'utf8'), body, 'edits are durable without notes autosave');
  assert.equal(fs.statSync(path.join(root, key + '.md')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(root, key + '.json')).mode & 0o777, 0o600);
  await value('agent-prompt-attach-file', [retained, '/only-on-the-agent-host/source.ts', { mimeType: 'text/typescript' }]);
  const file = path.join(dir.dirs.notes, 'attach.md'); fs.writeFileSync(file, 'embedded file bytes\n');
  await value('agent-prompt-attach-file', [retained, file, { embed: true, mimeType: 'text/markdown' }]);
  await value('agent-prompt-attach-buffer', [retained, { uri: 'edwin-buffer:source', text: 'whole buffer', mimeType: 'text/plain' }]);
  await value('agent-prompt-attach-region', [retained, { uri: 'edwin-buffer:source?start=2&end=5', text: 'ole', mimeType: 'text/plain' }]);
  const exact = await value('agent-prompt-preview', [retained]);
  assert.deepEqual(exact.targets, destinations);
  assert.deepEqual(exact.blocks, [
    { type: 'text', text: body },
    { type: 'resource_link', uri: 'file:///only-on-the-agent-host/source.ts', name: 'source.ts', mimeType: 'text/typescript' },
    { type: 'resource', resource: { uri: new URL('file://' + file).href, text: 'embedded file bytes\n', mimeType: 'text/markdown' } },
    { type: 'resource', resource: { uri: 'edwin-buffer:source', text: 'whole buffer', mimeType: 'text/plain' } },
    { type: 'resource', resource: { uri: 'edwin-buffer:source?start=2&end=5', text: 'ole', mimeType: 'text/plain' } },
  ]);
  assert.equal(await value('agent-prompt-save', [retained, 'review carefully']), 'review carefully');
  assert.ok((await value('agent-prompt-list')).includes('review carefully'));
  const reused = await value('agent-prompt-load', ['review carefully', [target('alpha')]]);
  assert.deepEqual((await value('agent-prompt-preview', [reused])).blocks, exact.blocks);
  assert.equal((await client.request({ t: 'save', buf: retained })).value?.saved, true, 'scoped draft save bypasses no general writable root');
  await value('agent-prompt-abandon', [retained]); await value('kill-buffer', [retained]);
  await value('agent-prompt-open', [retained]); assert.deepEqual(await value('agent-prompt-preview', [retained]), exact);
  client.close(); await stopEdwind(child); child = await startPromptDaemon(); client = await connect();
  assert.deepEqual(await value('agent-prompt-preview', [retained]), exact, 'restart retains resources and text');
  assert.deepEqual((await value('agent-prompt-preview', [await value('agent-prompt-load', ['review carefully'])])).blocks, exact.blocks);
  const link = path.join(dir.dirs.notes, 'secret-link'); fs.symlinkSync(tokenFile, link);
  const refused = await client.call('agent-prompt-attach-file', [retained, link, { embed: true }]); assert.ok(refused.error); assert.ok(!JSON.stringify(refused).includes(hub.token));
});

test('multi-send snapshots exact blocks and removes successful targets before partial failure', async () => {
  const alpha = target('alpha'), beta = target('beta'), retained = await value('agent-prompt-create', [{ targets: [alpha, beta], blocks: [{ type: 'text', text: 'review a resource' }, { type: 'resource_link', uri: 'file:///remote/source', name: 'source' }] }]);
  const exact = await value('agent-prompt-preview', [retained]);
  const original = hub.handle.bind(hub); let refuseBeta = true;
  hub.handle = async (req, res) => {
    if (req.method === 'POST' && req.url === '/v1/sessions/beta/prompt' && refuseBeta) {
      let text = ''; for await (const chunk of req) text += chunk;
      hub.calls.push({ method: req.method, path: req.url, body: JSON.parse(text) });
      res.writeHead(409, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'busy', code: 'busy' })); return;
    }
    await original(req, res);
  };
  try {
    const before = hub.calls.length, failed = await client.call('agent-prompt-send', await confirmed(retained));
    assert.match(failed.error.report, /busy/);
    assert.deepEqual((await value('agent-prompt-preview', [retained])).targets, [beta]);
    const sends = hub.calls.slice(before).filter(c => c.path.endsWith('/prompt'));
    assert.equal(sends.length, 2); for (const send of sends) assert.deepEqual(send.body!.blocks, exact.blocks);
    assert.equal(sends.filter(c => c.path.includes('/alpha/')).length, 1);
    client.close(); await stopEdwind(child); child = await startPromptDaemon(); client = await connect();
    assert.deepEqual((await value('agent-prompt-preview', [retained])).targets, [beta], 'partial success is durable across restart');
    const repeated = await client.call('agent-prompt-targets', [retained, [alpha, beta]]);
    assert.match(repeated.error?.report || '', /already acknowledged/i, 'positive receipt survives restart and explicit retarget');
    refuseBeta = false;
    const sent = await value('agent-prompt-send', await confirmed(retained)); assert.deepEqual(sent.sent, ['beta']);
    assert.deepEqual((await value('agent-prompt-preview', [retained])).targets, []);
    assert.equal(hub.calls.slice(before).filter(c => c.path === '/v1/sessions/alpha/prompt').length, 1, 'successful alpha was not resent');
  } finally { hub.handle = original; }
});

test('an oversized serialized prompt retains its destination and can be shortened and sent', async () => {
  // The source fits in 1 MiB, but its JSON escapes do not.
  const body = ('"'.repeat(63) + '\n').repeat(8192), alpha = target('alpha');
  const id = await value('agent-prompt-create', [{ ...alpha, text: body }]), mark = hub.calls.length;
  const refused = await client.call('agent-prompt-send', await confirmed(id));
  assert.match(refused.error?.report || '', /1 MiB/);
  const preview = await value('agent-prompt-preview', [id]);
  assert.deepEqual(preview.targets, [alpha]); assert.deepEqual(preview.possiblySent, []);
  assert.equal(hub.calls.slice(mark).filter(c => c.method === 'POST').length, 0);
  const opened = await client.open(id);
  assert.equal((await client.edit(id, opened.ver!, [[0, body, 'shorter prompt']])).t, 'ack');
  assert.deepEqual((await value('agent-prompt-send', await confirmed(id))).sent, ['alpha']);
  assert.deepEqual(hub.calls.slice(mark).filter(c => c.method === 'POST').map(c => withoutId(c.body!)),
    [{ epoch: alpha.epoch, blocks: [{ type: 'text', text: 'shorter prompt' }] }]);
});

test('an oversized file cannot be embedded into a draft', async () => {
  const file = path.join(dir.dirs.notes, 'large-attachment.txt'), id = await value('agent-prompt-create', [{ text: 'small' }]);
  fs.writeFileSync(file, ''); fs.truncateSync(file, 1024 * 1024 + 1);
  const refused = await client.call('agent-prompt-attach-file', [id, file, { embed: true, mimeType: 'application/octet-stream' }]);
  assert.match(refused.error?.report || '', /limit|too large/i);
  assert.deepEqual((await value('agent-prompt-preview', [id])).blocks, [{ type: 'text', text: 'small' }]);
});

test('direct prompt retries resolve by hub receipt and never repeat an acknowledged submission after a crash', async () => {
  const sid = 'direct-receipts', epoch = hub.add(sid).createdAt, text = 'deliberately repeatable text';
  const send = (submissionId: string, body = text) => client.call('agent-session-prompt', [sid, { epoch, text: body, submissionId }]);
  const route = `/v1/sessions/${sid}/prompt`, posts = () => hub.calls.filter(c => c.method === 'POST' && c.path === route);
  const original = hub.handle.bind(hub); let outcome: 'normal' | 'lost' | 'busy' = 'normal';
  hub.handle = async (req, res) => {
    if (req.method !== 'POST' || req.url !== route || outcome === 'normal') return original(req, res);
    let raw = ''; for await (const chunk of req) raw += chunk;
    hub.calls.push({ method: req.method, path: req.url, body: JSON.parse(raw) });
    if (outcome === 'lost') { res.destroy(); return; }
    res.writeHead(409, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'busy' }));
  };
  try {
    assert.equal((await send('first-click')).error, undefined);
    outcome = 'lost'; assert.ok((await send('second-click')).error);
    assert.equal(posts().length, 2);
    client.close(); await stopEdwind(child, 'SIGKILL'); child = await startPromptDaemon(); client = await connect();
    outcome = 'normal';
    const ack = await send('first-click');
    assert.match(ack.error?.report || '', /already acknowledged/i);
    assert.equal(posts().length, 2, 'an acknowledged submission is not replayed after restart');
    assert.equal((await send('second-click')).error, undefined);
    assert.equal(posts().length, 3, 'a lost reply is resent once, after the hub reports no receipt');
    assert.match((await send('second-click')).error?.report || '', /already acknowledged/i);
    outcome = 'busy'; assert.match((await send('third-click')).error?.report || '', /busy/);
    assert.ok((await send('third-click', 'changed text')).error);
    assert.equal(posts().length, 4, 'a retry id cannot be rebound to other content');
    outcome = 'normal'; assert.equal((await send('third-click')).error, undefined);
    assert.equal(posts().length, 5, 'a definite refusal is retryable with its original identity');
    for (const post of posts()) assert.deepEqual(withoutId(post.body!), { text, epoch }, 'only hub-defined fields leave edwind');
  } finally { hub.handle = original; }
});

test('direct prompt submission requires a caller-retained id and a writable intent store before POST', async () => {
  const sid = 'direct-intent', epoch = hub.add(sid).createdAt, text = 'retain this logical send', mark = hub.calls.length;
  const missing = await client.call('agent-session-prompt', [sid, { epoch, text }]);
  assert.match(missing.error?.report || '', /submissionId/);
  const receipt = path.join(dir.dirs.state, 'agent-prompts', 'direct-cannot-record.json');
  fs.mkdirSync(receipt);
  try {
    const failed = await client.call('agent-session-prompt', [sid, { epoch, text, submissionId: 'cannot-record' }]);
    assert.ok(failed.error);
    assert.equal(hub.calls.slice(mark).filter(c => c.method === 'POST').length, 0);
  } finally { fs.rmdirSync(receipt); }
});

test('a durable send intent is required before any prompt POST', async () => {
  const alpha = target('alpha'), id = await value('agent-prompt-create', [{ ...alpha, text: 'no intent, no send' }]);
  const key = /: ([A-Za-z0-9_-]+)\*$/.exec(id)![1], file = path.join(dir.dirs.state, 'agent-prompts', key + '.json');
  fs.renameSync(file, file + '.saved'); fs.mkdirSync(file);
  const mark = hub.calls.length;
  try {
    const failed = await client.call('agent-prompt-send', await confirmed(id));
    assert.ok(failed.error);
    assert.equal(hub.calls.slice(mark).filter(c => c.method === 'POST').length, 0, 'no mutation if its prior state cannot be recorded');
    assert.deepEqual((await value('agent-prompt-preview', [id])).targets, [alpha]);
  } finally { fs.rmdirSync(file); fs.renameSync(file + '.saved', file); }
});

test('an acknowledged prompt is recovered by its hub receipt after receipt persistence fails and the daemon crashes', async () => {
  const alpha = target('alpha'), beta = target('beta'), blocks = [{ type: 'text', text: 'keep the text and resource' }, { type: 'resource_link', uri: 'file:///remote/kept', name: 'kept' }];
  const id = await value('agent-prompt-create', [{ targets: [alpha, beta], blocks }]);
  const key = /: ([A-Za-z0-9_-]+)\*$/.exec(id)![1], file = path.join(dir.dirs.state, 'agent-prompts', key + '.json');
  const original = hub.handle.bind(hub);
  hub.handle = async (req, res) => {
    if (req.method === 'POST' && req.url === '/v1/sessions/alpha/prompt') {
      // Preserve exactly the durable state at dispatch, then make only the post-reply receipt write fail.
      fs.renameSync(file, file + '.saved'); fs.mkdirSync(file);
    }
    await original(req, res);
  };
  const mark = hub.calls.length;
  try {
    const failed = await client.call('agent-prompt-send', await confirmed(id));
    assert.match(failed.error.report, /acknowledged by alpha.*durable send receipt failed.*recovered by its hub receipt/i);
    assert.match(failed.error.report, /Sent: alpha; retained for retry: beta/);
    assert.doesNotMatch(failed.error.report, /lost reply/i);
    assert.deepEqual((await value('agent-prompt-preview', [id])).targets, [beta]);
    assert.equal(hub.calls.slice(mark).filter(c => c.path.endsWith('/prompt')).length, 1);
    assert.match((await client.call('agent-prompt-targets', [id, [alpha]])).error?.report || '', /already acknowledged/i);
  } finally {
    hub.handle = original;
    if (fs.existsSync(file + '.saved')) { fs.rmdirSync(file); fs.renameSync(file + '.saved', file); }
  }
  client.close(); await stopEdwind(child, 'SIGKILL'); child = await startPromptDaemon(); client = await connect();
  const recovered = await value('agent-prompt-preview', [id]);
  assert.deepEqual(recovered.targets, [alpha, beta]); assert.deepEqual(recovered.pending, [alpha]); assert.deepEqual(recovered.possiblySent, []);
  assert.equal((await client.open(id)).error, null);
  assert.equal((await client.request({ t: 'save', buf: id })).value?.saved, true);
  await value('agent-prompt-save', [id, 'receipt failure keeps blocks']);
  await value('agent-prompt-abandon', [id]); await value('kill-buffer', [id]); await value('agent-prompt-open', [id]);
  const retarget = await client.call('agent-prompt-targets', [id, [beta]]);
  assert.match(retarget.error?.report || '', /unresolved prompt delivery/i);
  const preview = await value('agent-prompt-preview', [id]);
  assert.deepEqual(preview.targets, [alpha, beta]); assert.deepEqual(preview.blocks, blocks);
  const sent = await value('agent-prompt-send', await confirmed(id)); assert.deepEqual(sent.sent, ['alpha', 'beta']);
  const sends = hub.calls.slice(mark).filter(c => c.path.endsWith('/prompt'));
  assert.equal(sends.filter(c => c.path.includes('/alpha/')).length, 1);
  assert.equal(sends.filter(c => c.path.includes('/beta/')).length, 1);
  for (const send of sends) assert.deepEqual(send.body!.blocks, blocks);
  assert.match((await client.call('agent-prompt-targets', [id, [alpha]])).error?.report || '', /already acknowledged/i);
});

test('a durable acknowledgement survives sudden restart and bars only its exact draft and incarnation', async () => {
  const sid = 'receipt-identity', old = hub.add(sid), seen = target(sid), id = await value('agent-prompt-create', [{ ...seen, text: 'once at this epoch' }]);
  const mark = hub.calls.length;
  assert.deepEqual((await value('agent-prompt-send', await confirmed(id))).sent, [sid]);
  client.close(); await stopEdwind(child, 'SIGKILL'); child = await startPromptDaemon(); client = await connect();
  assert.deepEqual((await value('agent-prompt-preview', [id])).targets, []);
  assert.match((await client.call('agent-prompt-targets', [id, [seen]])).error?.report || '', /already acknowledged/i);
  assert.ok((await client.call('agent-prompt-send', await confirmed(id))).error);
  assert.equal(hub.calls.slice(mark).filter(c => c.path === `/v1/sessions/${sid}/prompt`).length, 1);
  const fresh = await value('agent-prompt-create', [{ ...seen, text: 'distinct draft' }]);
  assert.deepEqual((await value('agent-prompt-send', await confirmed(fresh))).sent, [sid]);
  const replacement = hub.add(sid); replacement.createdAt = Math.max(replacement.createdAt, old.createdAt + 1); hub.emit('session', replacement);
  assert.deepEqual(await value('agent-prompt-targets', [id, [target(sid)]]), [target(sid)]);
  assert.deepEqual((await value('agent-prompt-send', await confirmed(id))).sent, [sid]);
});

test('restart preserves captured destinations and migrates legacy SID-only drafts to unbound until explicit retarget', async () => {
  const sid = 'retained-prompt-epoch', old = hub.add(sid), captured = target(sid);
  const blocks = [{ type: 'text', text: 'retained incarnation-bound text' }, { type: 'resource_link', uri: 'file:///remote/incarnation', name: 'resource' }];
  const bound = await value('agent-prompt-create', [{ ...captured, blocks }]), legacy = await value('agent-prompt-create', [{ ...captured, blocks }]);
  client.close(); await stopEdwind(child);
  const key = /: ([A-Za-z0-9_-]+)\*$/.exec(legacy)![1], file = path.join(dir.dirs.state, 'agent-prompts', key + '.json'), record = JSON.parse(fs.readFileSync(file, 'utf8'));
  record.targets = [sid]; fs.writeFileSync(file, JSON.stringify(record) + '\n', { mode: 0o600 });
  const replacement = hub.add(sid); replacement.createdAt = Math.max(replacement.createdAt, old.createdAt + 1); hub.emit('session', replacement);
  const selected = target(sid);
  child = await startPromptDaemon(); client = await connect();
  const mark = hub.calls.length, stale = await client.call('agent-prompt-send', await confirmed(bound)), unbound = await client.call('agent-prompt-send', await confirmed(legacy));
  assert.match(stale.error.report, /session.*replaced/i); assert.match(unbound.error.report, /unbound.*explicitly retarget/i);
  assert.equal(hub.calls.slice(mark).filter(c => c.path.endsWith('/prompt')).length, 0);
  assert.deepEqual((await value('agent-prompt-preview', [bound])).targets, [captured]);
  assert.deepEqual((await value('agent-prompt-preview', [legacy])).targets, [{ sid, epoch: null }]);
  for (const id of [bound, legacy]) {
    assert.deepEqual((await value('agent-prompt-preview', [id])).blocks, blocks);
    await value('agent-prompt-targets', [id, [selected]]);
    assert.deepEqual((await value('agent-prompt-send', await confirmed(id))).sent, [sid]);
  }
  const sends = hub.calls.slice(mark).filter(c => c.path.endsWith('/prompt'));
  assert.equal(sends.length, 2); for (const send of sends) assert.deepEqual(send.body!.blocks, blocks);
});

test('prompt send rechecks the captured incarnation after capability validation and immediately before POST', async () => {
  const sid = 'prompt-prepost-race', old = hub.add(sid), captured = target(sid), id = await value('agent-prompt-create', [{ ...captured, text: 'never send to its replacement' }]);
  const original = hub.handle.bind(hub); let reads = 0;
  hub.handle = async (req, res) => {
    if (req.method === 'GET' && req.url === `/v1/sessions/${sid}` && ++reads === 1) {
      await original(req, res);
      // Exercise the second GET, not the independent SSE replacement detector.
      const replacement = hub.add(sid);
      replacement.createdAt = Math.max(replacement.createdAt, old.createdAt + 1);
      return;
    }
    await original(req, res);
  };
  try {
    const mark = hub.calls.length, failed = await client.call('agent-prompt-send', await confirmed(id));
    assert.match(failed.error.report, /session.*replaced/i); assert.ok(reads >= 2);
    assert.equal(hub.calls.slice(mark).filter(c => c.method === 'POST' && c.path.endsWith('/prompt')).length, 0);
    assert.deepEqual((await value('agent-prompt-preview', [id])).targets, [captured]);
  } finally { hub.handle = original; }
});

test('recall preserves every immutable content block and named resources without editing the journal', async () => {
  const blocks = [{ type: 'text', text: 'first' }, { type: 'resource_link', uri: 'file:///remote/source', name: 'source' }, { type: 'text', text: 'second' }, { type: 'image', data: 'AA==', mimeType: 'image/png' }];
  const prompt = hub.append('alpha', { e: 'prompt', prompt: blocks });
  const before = JSON.stringify(hub.journals.get('alpha'));
  const captured = target('alpha'), id = await value('agent-session-recall', [captured.sid, prompt.seq, captured.epoch]);
  assert.deepEqual((await value('agent-prompt-preview', [id])).blocks, blocks);
  await value('agent-prompt-save', [id, 'immutable recall']);
  const loaded = await value('agent-prompt-load', ['immutable recall', [target('beta')]]);
  assert.deepEqual((await value('agent-prompt-preview', [loaded])).blocks, blocks);
  assert.equal(JSON.stringify(hub.journals.get('alpha')), before, 'recall and reuse do not rewrite earlier prompts');
});
test('source buffer and Visual region attach to a draft elsewhere, without pasting text', async () => {
  await frame();
  const id = await value('agent-prompt-create', [{ ...target('alpha'), text: 'please review' }]);
  const b = Ed.getBufferCreate('*Attachment source*'); b.text = 'source region text'; b.pt = 12; b.mark = 7; b.visual = 'char'; b.evilState = 'visual'; show(b);
  await run(`(agent-draft-attach (test--draft "${id}") (get-buffer "${b.name}"))`);
  await run(`(agent-draft-attach (test--draft "${id}") 'region)`);
  const preview = await value('agent-prompt-preview', [id]);
  assert.equal(preview.blocks[0].text, 'please review');
  assert.equal(preview.blocks[1].resource.text, 'source region text'); assert.equal(preview.blocks[2].resource.text, 'region');
  assert.equal(E.current, b, 'attachment command does not steal its source');
});

test('advertised prompt capabilities refuse unsupported resources without making a prompt mutation', async () => {
  const summary = hub.sessions.get('alpha')!;
  summary.acp.promptCapabilities = { embeddedContext: false, image: false, audio: false };
  const captured = target('alpha'), id = await value('agent-prompt-create', [{ ...captured, blocks: [{ type: 'text', text: 'read' }, { type: 'resource', resource: { uri: 'edwin-buffer:fixture', text: 'content', mimeType: 'text/plain' } }] }]);
  const mark = hub.calls.length, reply = await client.call('agent-prompt-send', await confirmed(id));
  assert.match(reply.error.report, /embeddedContext/);
  assert.equal(hub.calls.slice(mark).filter(c => c.path.endsWith('/prompt')).length, 0);
  assert.deepEqual((await value('agent-prompt-preview', [id])).targets, [captured]);
  delete summary.acp.promptCapabilities;
});

test('a failed draft-file write cannot let kill discard acknowledged journal edits', async () => {
  const id = await value('agent-prompt-create', [{ ...target('alpha'), text: 'before' }]), opened = await client.open(id);
  const key = /: ([A-Za-z0-9_-]+)\*$/.exec(id)![1], file = path.join(dir.dirs.state, 'agent-prompts', key + '.md');
  fs.unlinkSync(file); fs.mkdirSync(file);
  assert.equal((await client.edit(id, opened.ver!, [[6, '', ' acknowledged']])).t, 'ack');
  const killed = await client.call('kill-buffer', [id]); assert.equal(killed.t, 'error');
  assert.ok((await client.open(id)).text!.includes('acknowledged'));
  fs.rmdirSync(file); fs.writeFileSync(file, '');
  client.close(); await stopEdwind(child, 'SIGKILL'); child = await startPromptDaemon(); client = await connect();
  assert.equal((await value('agent-prompt-preview', [id])).blocks[0].text, 'before acknowledged');
});

test('optional enumerated elicitation fields may be skipped rather than silently supplied', async () => {
  await frame();
  const request = hub.append('beta', { e: 'elicitation', request: { message: 'Optional choices', requestedSchema: { type: 'object', properties: { color: { type: 'string', enum: ['red', 'blue'] } } } } });
  await pending('beta', request.seq); await keys('C-c a !'); await press(/^Optional choices/, 'a'); await mini('Skip field');
  await press(/^Send these values\?/, 'y');
  assert.deepEqual(hub.calls.filter(c => c.path.endsWith('/elicitation')).at(-1)!.body!.response, { action: 'accept', content: {} });
});

test('AS-C10: host RPC addresses a transcript without selecting it: folds, structural prompts, recall, quick text and steering', async () => {
  await frame();
  const sid = 'phone-controls', text = '# Inside the prompt\n```\n## Prompt #999\n```\nKeep this immutable';
  hub.add(sid, [
    { seq: 1, e: 'prompt', prompt: [{ type: 'text', text }] },
    { seq: 2, e: 'update', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thought body\n' } } },
    { seq: 3, e: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'phone-tool', title: 'Read source', status: 'completed', rawOutput: 'retained output\n' } },
    { seq: 4, e: 'prompt', prompt: [{ type: 'text', text: 'second prompt' }] },
  ]);
  const rpc = Ed.agentSessions.rpc, id = await rpc('agent-session-open', [sid]), b = await Ed.sync.open(id);
  const epoch = b.meta.locals.agentSession.epoch, spans = b.meta.locals.agentSession.spans, first = spans[0], tool = spans[2], last = spans[3];
  show(Ed.getBufferCreate('*Phone host elsewhere*')); const other = E.current, point = other.pt;
  assert.equal(b.folds.length, 2);
  const toggled = await rpc('agent-session-toggle-fold', [id, tool.start]);
  assert.equal(toggled.bufferId, id); assert.equal(toggled.point, b.pt); assert.equal(toggled.folds.length, 1);
  assert.equal((await rpc('agent-session-open-folds', [id])).folds.length, 0);
  b.pt = first.foldStart + 1;
  const closed = await rpc('agent-session-close-folds', [id]);
  assert.equal(closed.folds.length, 4); assert.equal(closed.point, first.start);
  assert.equal((await rpc('agent-session-next-prompt', [id, first.start])).point, last.start);
  assert.equal((await rpc('agent-session-previous-prompt', [id, last.start])).point, first.start);
  await assert.rejects(rpc('agent-session-previous-prompt', [id, first.start]), /No previous prompt/);
  for (const pos of [-1, 1.5, b.rope.length + 1]) await assert.rejects(rpc('agent-session-toggle-fold', [id, pos]), /zero-based/);
  const recalled = await rpc('agent-session-recall', [sid, first.seq, epoch]);
  assert.deepEqual((await rpc('agent-prompt-preview', [recalled])).blocks, [{ type: 'text', text }]);
  const drafts = E.buffers.filter((x: Core) => x.meta?.locals?.agentPrompt).length;
  await rpc('agent-session-prompt', [sid, { text: 'Sent from an ordinary host text field', epoch, submissionId: 'phone-send-click' }]);
  await until(() => b.text.includes('Sent from an ordinary host text field'), 'host quick prompt replay');
  assert.equal(E.buffers.filter((x: Core) => x.meta?.locals?.agentPrompt).length, drafts, 'host text does not create a draft buffer');
  assert.deepEqual(hub.journals.get(sid)!.at(-1)!.prompt, [{ type: 'text', text: 'Sent from an ordinary host text field' }]);
  await rpc('agent-session-cancel', [sid, { epoch }]);
  await rpc('agent-session-mode', [sid, { modeId: 'auto', epoch, value: 'not a mode field' }]);
  await rpc('agent-session-config', [sid, { id: 'model', value: 'large', epoch, modeId: 'not a config field' }]);
  await assert.rejects(rpc('agent-session-revive', [sid, { epoch }]), /revive is refused/i);
  await rpc('agent-session-remove', [sid, { epoch }]);
  assert.deepEqual(hub.calls.filter(c => c.method !== 'GET' && c.path.startsWith(`/v1/sessions/${sid}`)).map(c => [c.method, c.path.slice(`/v1/sessions/${sid}`.length), c.body && c.body.submissionId ? withoutId(c.body) : c.body]), [
    ['POST', '/prompt', { text: 'Sent from an ordinary host text field', epoch }], ['POST', `/epochs/${epoch}/cancel`, undefined],
    ['POST', '/mode', { modeId: 'auto', epoch }], ['POST', '/config', { id: 'model', value: 'large', epoch }],
    ['DELETE', `/epochs/${epoch}?forget=true`, undefined],
  ]);
  assert.deepEqual(hub.forwarded.filter(a => a.sid === sid), ['prompt', 'cancel', 'mode', 'config', 'remove'].map(action => ({ sid, epoch, action })));
  assert.equal(E.current, other); assert.equal(other.pt, point);
});

test('AS-C11: host state subscriptions expose offered requests and steering, reject stale answers, and unsubscribe', async () => {
  await frame();
  const sid = 'phone-state', modes = { currentModeId: 'ask', availableModes: [{ id: 'ask', name: 'Ask' }, { id: 'auto', name: 'Automatic' }] };
  const configOptions = [{ id: 'model', name: 'Model', type: 'select', currentValue: 'small', options: [{ value: 'small', name: 'Small' }, { value: 'large', name: 'Large' }] }];
  const summary = hub.add(sid, [{ seq: 1, e: 'session', modes, configOptions }]);
  const api = Ed.agentSessions, id = await api.rpc('agent-session-open', [sid]), b = await Ed.sync.open(id);
  const states: Core[] = [], off = api.onChange(b, (s: Core) => states.push(s));
  try {
    assert.equal(states.length, 1); assert.equal(states[0].state, 'idle'); assert.equal(states[0].steerable, true);
    assert.equal(states[0].epoch, summary.createdAt); assert.equal(states[0].modeId, 'ask');
    assert.deepEqual(states[0].modes, modes); assert.deepEqual(states[0].configOptions, configOptions);
    assert.deepEqual(await api.rpc('agent-session-state', [sid]), api.state(b));
    const version = b.sver, text = b.text;
    summary.state = 'running'; summary.updatedAt++; hub.emit('session', summary);
    await until(() => states.at(-1).state === 'running', 'summary-only state notification');
    assert.equal(b.sver, version); assert.equal(b.text, text);
    const options = [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }];
    const req = hub.append(sid, { e: 'permission', toolCall: { title: 'Read on phone' }, options });
    await until(() => states.at(-1).pending[0]?.req === req.seq, 'phone permission');
    const shown = states.at(-1).pending[0];
    assert.deepEqual(shown.options, options); assert.equal(shown.epoch, summary.createdAt);
    const button = { req: shown.req, epoch: shown.epoch, requestKey: shown.requestKey };
    await api.rpc('agent-session-permission', [sid, { ...button, outcome: { outcome: 'selected', optionId: 'once' } }]);
    await until(() => !states.at(-1).pending.length, 'permission removed');
    await assert.rejects(api.rpc('agent-session-permission', [sid, { ...button, outcome: { outcome: 'cancelled' } }]), /already|resolved|pending/i);
    const request = { message: 'Phone form', requestedSchema: { type: 'object', required: ['answer'], properties: { answer: { type: 'string' } } } };
    const elicitation = hub.append(sid, { e: 'elicitation', request });
    await until(() => states.at(-1).pending[0]?.req === elicitation.seq, 'phone elicitation');
    const form = states.at(-1).pending[0], formButton = { req: form.req, epoch: form.epoch, requestKey: form.requestKey };
    assert.deepEqual(form.request, request);
    await assert.rejects(api.rpc('agent-session-elicitation', [sid, { ...formButton, epoch: form.epoch - 1, response: { action: 'accept', content: { answer: 'obsolete' } } }]), /stale/i);
    await api.rpc('agent-session-elicitation', [sid, { ...formButton, response: { action: 'accept', content: { answer: 'phone answer' } } }]);
    await until(() => !states.at(-1).pending.length, 'elicitation removed');
    assert.deepEqual(hub.journals.get(sid)!.at(-1)!.response, { action: 'accept', content: { answer: 'phone answer' } });
    hub.append(sid, { e: 'update', update: { sessionUpdate: 'current_mode_update', currentModeId: 'auto' } });
    await until(() => states.at(-1).modeId === 'auto', 'mode notification');
    hub.append(sid, { e: 'update', update: { sessionUpdate: 'config_option_update', configOptions: [{ ...configOptions[0], currentValue: 'large' }] } });
    await until(() => states.at(-1).configOptions[0].currentValue === 'large', 'config notification');
    off(); const heard = states.length;
    summary.state = 'idle'; summary.updatedAt++; hub.emit('session', summary);
    await until(() => api.state(b).state === 'idle', 'unsubscribed metadata still updates');
    assert.equal(states.length, heard);
  } finally { off(); }
});

// Answers need one fresh device key for exactly the displayed request; nothing else may supply it.
async function permissionFor(sid: string) {
  const request = hub.append(sid, { e: 'permission', toolCall: { title: `Edit ${sid}` }, options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }] });
  await pending(sid, request.seq);
  return request;
}
async function resolved(sid: string, req: number) {
  hub.append(sid, { e: 'permission_resolved', req, by: 'test' });
  for (const start = Date.now(); (await value('agent-session-pending') as Msg[]).length;) {
    if (Date.now() - start > 8000) throw new Error('pending request was not cleared'); await sleep(10);
  }
}
const answers = (sid: string) => hub.calls.filter(c => c.path === `/v1/sessions/${sid}/permission`);
// Forged answers: the completed option the old minibuffer accepted, and the digit key now offered.
const forgeries = [['o', 'TAB', 'RET'], ['1']];
// Leftover forged keys run as ordinary commands and may replace the echo, so count logged refusals.
const refusals = (ed: Core) => ed.getBuffer('*Messages*').text.match(/fresh input/gi)?.length ?? 0;

for (const mode of ['direct', 'gen'] as const) test(`a Scheme program cannot answer a permission request, even with a key it marks real (${mode})`, async t => {
  const { Ed: ed, L: l } = freshFrame(mode);
  await ed.bootServed({ device: `forge-${mode}`, transport: transport(dir.cfg.socket) });
  t.after(() => ed.sync.shutdown());
  const sid = `forge-${mode}`; hub.add(sid); const request = await permissionFor(sid);
  for (const keys of forgeries) {
    // unread-editor-key! puts each key first, so queue them in reverse.
    l.evalText(`(define-command (forge-agent-answer) (interactive)
                  (for-each (lambda (k) (unread-editor-key! k #t)) (reverse (list ${keys.map(k => JSON.stringify(k)).join(' ')})))
                  (call-interactively 'agent-session-answer))
                (set-command-cooperative! 'forge-agent-answer)`);
    const before = refusals(ed); ed.feedKey('<cmd:forge-agent-answer>'); await ed.whenIdle();
    await until(() => refusals(ed) > before || answers(sid).length, `expected a fresh-input refusal, saw: ${ed.E.echo}`);
    assert.deepEqual(answers(sid), [], `forged ${keys.join(' ')} answered`);
  }
  assert.ok((await value('agent-session-pending') as Msg[]).some(row => row.sid === sid && row.req === request.seq));
  await resolved(sid, request.seq);
});

test('a replayed keyboard macro cannot answer a permission request', async () => {
  await frame(); show(Ed.getBufferCreate('*Macro elsewhere*'));
  const sid = 'macro-answer'; hub.add(sid); const request = await permissionFor(sid);
  for (const keys of forgeries) {
    const before = refusals(Ed); Ed.replayMacro([...Ed.kbd('C-c a !').split(' '), ...keys], 1); await Ed.whenIdle();
    await until(() => refusals(Ed) > before || answers(sid).length, `expected a fresh-input refusal, saw: ${E.echo}`);
    assert.deepEqual(answers(sid), [], `replayed ${keys.join(' ')} answered`);
  }
  await resolved(sid, request.seq);
});

test('an answer for a request rewritten after display is refused', async () => {
  await frame(); show(Ed.getBufferCreate('*Changed request elsewhere*'));
  const sid = 'changed-request'; hub.add(sid); const request = await permissionFor(sid);
  await keys('C-c a !'); await until(() => /^Permission/.test((E.frame ?? E.implicit).prompt ?? ''), 'permission prompt');
  hub.journals.get(sid)!.find(e => e.seq === request.seq)!.toolCall = { title: 'Delete everything' };
  Ed.feedKey('1', true); await Ed.whenIdle();
  await until(() => /request changed/i.test(E.echo), `expected a changed-request refusal, saw: ${E.echo}`);
  assert.deepEqual(answers(sid), []);
  await resolved(sid, request.seq);
});

test('a replaced incarnation is stale for cancel, remove, mode, config, revive and send from the displayed view', async () => {
  await frame();
  const modes = { availableModes: [{ id: 'auto', name: 'Automatic' }] }, configOptions = [{ id: 'model', name: 'Model', options: [{ value: 'large' }] }];
  for (const action of ['cancel', 'remove', 'mode', 'config', 'revive', 'send']) {
    const sid = `replaced-${action}`, old = hub.add(sid, [{ seq: 1, e: 'session', modes, configOptions }]);
    show(await Ed.agentSessions.open(sid)); await Ed.whenIdle();
    // The hub now lists a new incarnation under the same SID; the view still shows the old one.
    hub.sessions.set(sid, { ...structuredClone(old), createdAt: old.createdAt + 1 });
    const mark = hub.calls.length;
    if (action === 'revive') await assert.rejects(Ed.agentSessions.rpc('agent-session-revive', [sid, { epoch: old.createdAt }]), /session.*replaced/i);
    else await assert.rejects(steered(action === 'send' ? '(agent-session-quick-prompt "to the old incarnation")'
      : action === 'mode' || action === 'config' ? `(let ((v ${VIEW})) (agent-offers v '${action}) (agent-act v '${action} 0 0))`
        : `(agent-act ${VIEW} '${action})`), /session.*replaced/i);
    assert.deepEqual(hub.calls.slice(mark).filter(c => c.method !== 'GET'), [], `${action} sent a mutation`);
    assert.deepEqual(hub.forwarded.filter(a => a.sid === sid), []);
  }
});

test('a SID given from Scheme must be displayed; Edwin never targets whatever the hub now lists under it', async () => {
  await frame(); show(Ed.getBufferCreate('*Undisplayed SID elsewhere*'));
  const sid = 'undisplayed-sid', old = hub.add(sid, [{ seq: 1, e: 'session', modes: { availableModes: [{ id: 'auto', name: 'Automatic' }] }, configOptions: [{ id: 'model', options: [{ value: 'large' }] }] }]);
  const replacement = { ...structuredClone(old), createdAt: old.createdAt + 1 }; hub.sessions.set(sid, replacement); hub.emit('session', replacement);
  await value('agent-prompt-save', [await value('agent-prompt-create', [{ text: 'named for an undisplayed SID' }]), 'undisplayed SID fixture']);
  const noSid = await value('agent-prompt-create', [{ text: 'no SID' }]);
  const mark = hub.calls.length, drafts = (await value('agent-prompt-drafts') as Msg[]).length;
  // Steering takes no SID: only a transcript view or a session list row this frame shows.
  for (const expr of [`(agent-act "${sid}" 'cancel)`, `(agent-offers "${sid}" 'mode)`, `(agent-quick-prompt "${sid}" "to whichever incarnation")`])
    await assert.rejects(run(expr), /Expected an agent/, expr);
  // Drafts take no SID at all: only a transcript view or a session list row this frame shows.
  for (const expr of [`(agent-draft "${sid}")`, `(agent-draft-targets (test--draft "${noSid}") '("${sid}"))`])
    await assert.rejects(run(expr), /Expected an agent/, expr);
  assert.deepEqual(hub.calls.slice(mark).filter(c => c.method !== 'GET'), []);
  assert.equal((await value('agent-prompt-drafts') as Msg[]).length, drafts, 'no draft was bound to the hub-listed incarnation');
});

test('revive is refused even for the current incarnation, because the hub cannot guard it', async () => {
  const sid = 'unguarded-revive', epoch = hub.add(sid).createdAt;
  assert.match((await client.call('agent-session-revive', [sid, { epoch }])).error?.report || '', /revive is refused/i);
  assert.deepEqual(hub.calls.filter(c => c.path.startsWith(`/v1/sessions/${sid}/`) && c.method !== 'GET'), []);
});

test('edwind refuses to deliver a prompt to a hub without idempotent delivery', async () => {
  const id = await value('agent-prompt-create', [{ ...target('alpha'), text: 'legacy hub' }]), mark = hub.calls.length;
  hub.promptDelivery = false;
  try {
    for (const [command, args] of [['agent-prompt-send', await confirmed(id)], ['agent-session-prompt', ['alpha', { epoch: target('alpha').epoch, text: 'direct', submissionId: 'legacy-click' }]]] as const)
      assert.match((await client.call(command, [...args])).error?.report || '', /must support idempotency-key-v1/);
  } finally { hub.promptDelivery = true; }
  assert.deepEqual(hub.calls.slice(mark).filter(c => c.method === 'POST'), []);
});

for (const mode of ['direct', 'gen'] as const) test(`after a fresh choice, keys Scheme queues during the wait answer nothing (${mode})`, async t => {
  const { Ed: ed, L: l } = freshFrame(mode);
  await ed.bootServed({ device: `queued-${mode}`, transport: transport(dir.cfg.socket) });
  t.after(() => ed.sync.shutdown());
  const sid = `queued-${mode}`; hub.add(sid);
  const request = hub.append(sid, { e: 'elicitation', request: { message: 'Name it', requestedSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } } });
  await pending(sid, request.seq);
  const prompt = (re: RegExp) => until(() => re.test((ed.E.frame ?? ed.E.implicit).prompt ?? ''), `expected prompt ${re}`);
  const before = refusals(ed), queue = (key: string) => l.evalText(`(unread-editor-key! ${JSON.stringify(key)} #t)`);
  // A wrong device key keeps the choice open; a key Scheme then queues is refused, not taken as the retry.
  ed.feedKey('<cmd:agent-session-answer>'); await prompt(/^Name it \(a Accept/);
  ed.feedKey('x', true); await ed.whenIdle(); await prompt(/^Name it/);
  queue('a'); await ed.whenIdle();
  await until(() => refusals(ed) > before, 'retry refused');
  // A fresh a, then Scheme queues y while the typed values wait for confirmation.
  ed.feedKey('<cmd:agent-session-answer>'); await prompt(/^Name it/);
  ed.feedKey('a', true); await ed.whenIdle();
  await until(() => ed.E.mini, 'field minibuffer');
  ed.E.minibuf.text = 'Alice'; ed.E.minibuf.pt = 5; ed.feedKey('RET'); await ed.whenIdle();
  await prompt(/^Send these values\?/);
  queue('y'); await ed.whenIdle();
  await until(() => refusals(ed) > before + 1, 'queued y refused');
  assert.deepEqual(hub.calls.filter(c => c.path === `/v1/sessions/${sid}/elicitation`), []);
  assert.ok((await value('agent-session-pending') as Msg[]).some(row => row.sid === sid && row.req === request.seq));
  hub.append(sid, { e: 'elicitation_resolved', req: request.seq, by: 'test' });
  for (const start = Date.now(); (await value('agent-session-pending') as Msg[]).length;) {
    if (Date.now() - start > 8000) throw new Error('pending request was not cleared'); await sleep(10);
  }
});
