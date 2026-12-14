// One writer's agent sessions, transcripts and drafts are not another writer's (docs/design/agents-in-scheme.md, PR 1).
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { FakeAgentHub } from './fake-agent-hub.mts';
import { makeDir, startEdwind, stopEdwind, EditClient } from './edit-client.mts';

async function until(f: () => unknown) { for (let i = 0; i < 800; i++) { if (f()) return; await sleep(10); } throw new Error('condition did not arrive'); }

/* A daemon with a steerable fake hub; connect opens a client that is closed when the test ends. */
async function daemon(t: TestContext) {
  const dir = makeDir(), hub = await new FakeAgentHub().start();
  const tokenFile = path.join(dir.root, 'token'); fs.writeFileSync(tokenFile, hub.token, { mode: 0o600 });
  dir.cfg.agentHub = { url: hub.url, tokenFile, steer: true }; fs.writeFileSync(dir.file, JSON.stringify(dir.cfg));
  const child = await startEdwind(dir), clients: EditClient[] = [];
  t.after(async () => { for (const c of clients) c.close(); await stopEdwind(child); await hub.stop(); fs.rmSync(dir.root, { recursive: true, force: true }); });
  const connect = async (options: ConstructorParameters<typeof EditClient>[1]) => {
    const c = new EditClient(dir.cfg.socket, options); await c.connect(); await c.hello(); clients.push(c); return c;
  };
  return { hub, connect };
}

test('a second writer cannot list, open, draft for, answer or cancel the first writer\'s session; a resume keeps it', async t => {
  const { hub, connect } = await daemon(t);
  const A = await connect({ kind: 'frame' }), B = await connect({ kind: 'frame' });

  const started = await A.call('agent-session-start', [{ agent: 'stub', host: 'remote', cwd: '/work/demo' }]);
  assert.equal(started.error, undefined, JSON.stringify(started.error));
  const transcript: string = started.value, sid = /^name:\*Agent: (api_\d+)\*$/.exec(transcript)![1];
  const epoch = hub.sessions.get(sid)!.createdAt as number;
  const permission = hub.append(sid, { e: 'permission', toolCall: { title: 'Read source' }, options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }] });
  const notice = await A.next(m => m.t === 'msg' && String(m.text).includes(sid));
  assert.match(notice.text, /awaits/);
  const state = (await A.call('agent-session-state', [sid])).value;
  await until(() => state.pending?.some((p: { req: number }) => p.req === permission.seq));
  const shown = state.pending.find((p: { req: number }) => p.req === permission.seq);
  const answer = { req: shown.req, epoch: shown.epoch, requestKey: shown.requestKey, outcome: { outcome: 'selected', optionId: 'once' } };
  const draft = (await A.call('agent-prompt-create', [{ sid, epoch, text: 'from A' }])).value;
  const listA = (await A.call('agent-sessions')).value;
  assert.ok((await A.open(listA)).text!.includes(sid));

  // B: lists do not show A's session, and A's buffers do not exist for B.
  const listB = (await B.call('agent-sessions')).value;
  assert.notEqual(listB, listA);
  assert.ok(!(await B.open(listB)).text!.includes(sid));
  for (const id of [listA, transcript, draft]) assert.equal((await B.open(id)).error?.code, 'no_buffer', id);
  assert.ok(!(await B.call('agent-session-list')).value.some((s: { sid: string }) => s.sid === sid));
  assert.ok(!(await B.call('agent-session-pending')).value.some((p: { sid: string }) => p.sid === sid));
  assert.ok(!(await B.call('agent-prompt-drafts')).value.some((d: { id: string }) => d.id === draft));
  const bufferList = JSON.stringify((await B.call('buffer-list')).value);
  for (const id of [listA, transcript, draft]) assert.ok(!bufferList.includes(id), id);

  // B: every read or steer of A's session or draft is refused before the hub is asked to act.
  const mark = hub.calls.length;
  for (const [cmd, args] of [
    ['agent-session-open', [sid]], ['agent-session-state', [sid]], ['agent-session-details', [sid]],
    ['agent-session-cancel', [sid, { epoch }]], ['agent-session-permission', [sid, answer]],
    ['agent-session-prompt', [sid, { epoch, text: 'from B', submissionId: 'b-1' }]],
    ['agent-prompt-create', [{ sid, epoch, text: 'from B' }]], ['agent-prompt-open', [draft]], ['agent-prompt-send', [draft]],
  ] as [string, unknown[]][]) {
    assert.equal((await B.call(cmd, args)).error?.condition, 'not-owner', cmd);
  }
  assert.deepEqual(hub.calls.slice(mark).filter(c => c.method !== 'GET'), []);
  assert.deepEqual(hub.forwarded, []);
  assert.ok(!B.queue.some(m => m.t === 'msg' && String(m.text).includes(sid)), 'B was told about A\'s session');

  // A resumed connection keeps its handles.
  const A2 = await connect({ resumeFrom: A });
  assert.equal((await A2.call('agent-session-state', [sid])).value.pending.length, 1);
  assert.equal((await A2.call('agent-prompt-preview', [draft])).value.blocks[0].text, 'from A');
  assert.ok((await A2.open(transcript)).text !== null);
  assert.equal((await A2.call('agent-session-permission', [sid, answer])).error, undefined);
  assert.ok(hub.calls.some(c => c.method === 'POST' && c.path === `/v1/sessions/${sid}/permission`));
});

test('command-line clients cannot steer', async t => {
  const { hub, connect } = await daemon(t), free = hub.add('free');

  const cli = await connect({ kind: 'cli' }), mark = hub.calls.length;
  for (const [cmd, args] of [['agent-session-start', [{ agent: 'stub', host: 'remote', cwd: '/w' }]], ['agent-session-cancel', ['free', { epoch: free.createdAt }]]] as [string, unknown[]][]) {
    assert.equal((await cli.call(cmd, args)).error?.condition, 'refused', cmd);
  }
  assert.deepEqual(hub.calls.slice(mark).filter(c => c.method !== 'GET'), []);
});

test('a replaced connection\'s in-flight steer is refused as stale', async t => {
  const { hub, connect } = await daemon(t), free = hub.add('free');
  // Hold the session read that precedes the cancel, resume the writer elsewhere, then let it finish.
  const A = await connect({ kind: 'frame' }), held = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>();
  const handle = hub.handle.bind(hub);
  hub.handle = async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/sessions/free') { reached.resolve(); await held.promise; }
    return handle(req, res);
  };
  A.send({ t: 'call', cmd: 'agent-session-cancel', rid: A.newRid(), args: ['free', { epoch: free.createdAt }], ctx: {} });
  await reached.promise;
  await connect({ resumeFrom: A });
  await until(() => A.closed);
  held.resolve(); await sleep(200);
  assert.deepEqual(hub.calls.filter(c => c.method === 'POST'), []);
  assert.deepEqual(hub.forwarded, []);
});
