// Agent sessions belong to the principal edwind authenticated the connection as (docs/design/agents-in-scheme.md, PR 1).
// Every connection today is the edwind user, so over the wire all frames share everything; a second principal
// is injected at the server boundary (the caller a command runs for) to prove it would be refused.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { FakeAgentHub } from './fake-agent-hub.mts';
import { makeDir, startEdwind, stopEdwind, EditClient } from './edit-client.mts';
import { AgentSessions } from '../server/agent-sessions.mts';
import { installAgentSessionCommands, type AgentCaller } from '../server/agent-session-owner.mts';
import { Debugger } from '../server/debug.mts';
import type { Server } from '../server/main.mts';
import type { Client } from '../server/session.mts';

async function until(f: () => unknown) { for (let i = 0; i < 800; i++) { if (f()) return; await sleep(10); } throw new Error('condition did not arrive'); }

test('every frame, reload and restart of the one local identity shares sessions and drafts; the command line reads but cannot steer', async t => {
  const dir = makeDir(), hub = await new FakeAgentHub().start();
  const tokenFile = path.join(dir.root, 'token'); fs.writeFileSync(tokenFile, hub.token, { mode: 0o600 });
  dir.cfg.agentHub = { url: hub.url, tokenFile, steer: true }; fs.writeFileSync(dir.file, JSON.stringify(dir.cfg));
  let child = await startEdwind(dir);
  const clients: EditClient[] = [];
  const connect = async (kind: string) => { const c = new EditClient(dir.cfg.socket, { kind }); await c.connect(); await c.hello(); clients.push(c); return c; };
  t.after(async () => { for (const c of clients) c.close(); await stopEdwind(child); await hub.stop(); fs.rmSync(dir.root, { recursive: true, force: true }); });

  const A = await connect('frame');
  const transcript: string = (await A.call('agent-session-start', [{ agent: 'stub', host: 'remote', cwd: '/w' }])).value;
  const sid = /^name:\*Agent: (api_\d+)\*$/.exec(transcript)![1], epoch = hub.sessions.get(sid)!.createdAt as number;
  const draft = (await A.call('agent-prompt-create', [{ sid, epoch, text: 'from A' }])).value;
  assert.equal((await A.call('agent-sessions')).value, 'name:*Agent Sessions*');

  // A second frame (or the same page reloaded: a fresh writer) sees and steers everything.
  const B = await connect('frame');
  assert.equal((await B.call('agent-sessions')).value, 'name:*Agent Sessions*');
  assert.ok((await B.open('name:*Agent Sessions*')).text!.includes(sid));
  assert.ok((await B.call('agent-session-list')).value.some((s: { sid: string }) => s.sid === sid));
  assert.notEqual((await B.open(transcript)).text, null);
  assert.equal((await B.call('agent-prompt-preview', [draft])).value.blocks[0].text, 'from A');
  assert.equal((await B.call('agent-session-cancel', [sid, { epoch }])).error, undefined);

  // The command line reads but does not steer.
  const cli = await connect('cli'), mark = hub.calls.length;
  assert.equal((await cli.call('agent-session-state', [sid])).error, undefined);
  for (const [cmd, args] of [['agent-session-start', [{ agent: 'stub', host: 'remote', cwd: '/w' }]], ['agent-session-cancel', [sid, { epoch }]], ['agent-prompt-send', [draft]]] as [string, unknown[]][]) {
    assert.equal((await cli.call(cmd, args)).error?.condition, 'refused', cmd);
  }
  assert.deepEqual(hub.calls.slice(mark).filter(c => c.method !== 'GET'), []);

  // A restart forgets session owners and keeps draft owners: nothing is locked away from the one user.
  for (const c of clients.splice(0)) c.close();
  await stopEdwind(child); child = await startEdwind(dir);
  const after = await connect('frame');
  assert.equal((await after.call('agent-session-state', [sid])).error, undefined);
  assert.equal((await after.call('agent-prompt-preview', [draft])).value.blocks[0].text, 'from A');
  assert.ok((await after.call('agent-prompt-drafts')).value.some((d: { id: string }) => d.id === draft));
});

/* The daemon's agent commands over a real fake hub, called for two principals. Views are not published. */
async function principals(t: TestContext) {
  const stub = await new FakeAgentHub().start(), notices: { principal: string; text: string }[] = [];
  const clients = ['a', 'b'].map(principal => ({ hello: true, closed: false, kind: 'frame', principal,
    send: (m: { t: string; text: string }) => { if (m.t === 'msg') notices.push({ principal, text: m.text }); } }));
  const hub = new AgentSessions({ cfg: { agentHub: { url: stub.url, tokenFile: '/unused', steer: true } },
    buffers: { on: () => () => {}, byId: new Map() }, clients, log: { debug() {} } } as unknown as Server);
  hub.token = () => stub.token;
  hub.open = async (sid: unknown) => `name:*Agent: ${sid}*`;
  hub.drawList = async () => {};
  const commands = new Map<string, (args: unknown[], caller?: AgentCaller) => unknown>();
  installAgentSessionCommands(hub, (name, fn) => { commands.set(name, fn); }, () => { throw new Error('no visits'); });
  t.after(async () => { hub.stop(); await stub.stop(); });
  hub.start();
  const as = (principal: string) => async (name: string, ...args: unknown[]) => commands.get(name)!(args, { principal, cli: false });
  return { stub, hub, notices, A: as('a'), B: as('b') };
}

test('another principal cannot list, open, answer or cancel a session it did not start, and is not told about it', async t => {
  const { stub, hub, notices, A, B } = await principals(t);
  const transcript = await A('agent-session-start', { agent: 'stub', host: 'remote', cwd: '/w' }) as string;
  const sid = /^name:\*Agent: (api_\d+)\*$/.exec(transcript)![1], epoch = stub.sessions.get(sid)!.createdAt as number;
  const permission = stub.append(sid, { e: 'permission', toolCall: { title: 'Read source' }, options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }] });
  await until(() => notices.some(n => n.text.includes(sid)) && hub.sessions.get(sid)?.acp?.pending?.length);
  assert.deepEqual(notices.filter(n => n.text.includes(sid)).map(n => n.principal), ['a']);

  assert.ok(!(await B('agent-session-list') as { sid: string }[]).some(s => s.sid === sid));
  assert.ok(!(await B('agent-session-pending') as { sid: string }[]).some(p => p.sid === sid));
  assert.ok((await A('agent-session-pending') as { sid: string }[]).some(p => p.sid === sid));
  const mark = stub.calls.length, answer = { req: permission.seq, epoch, outcome: { outcome: 'selected', optionId: 'once' } };
  for (const [cmd, args] of [['agent-session-open', [sid]], ['agent-session-state', [sid]], ['agent-session-details', [sid]],
    ['agent-session-cancel', [sid, { epoch }]], ['agent-session-remove', [sid, { epoch }]], ['agent-session-permission', [sid, answer]]] as [string, unknown[]][]) {
    await assert.rejects(B(cmd, ...args), { condition: 'not-owner' }, cmd);
  }
  assert.equal(stub.calls.length, mark, 'refused before any hub request');
  assert.equal(await B('agent-sessions'), 'name:*Agent Sessions b*');
  await A('agent-session-cancel', sid, { epoch });
  assert.deepEqual(stub.forwarded.map(f => [f.sid, f.action]), [[sid, 'cancel']]);
});

test('a transcript, draft or chat view of one principal is neither listed nor opened by another', () => {
  const dbg = new Debugger({ L: { S: {} }, buffers: { on() {} } } as unknown as Server);
  const a = { principal: 'a' } as Client, b = { principal: 'b' } as Client, id = 'name:*Agent: x*';
  dbg.ownView(id, 'a');
  assert.ok(dbg.mayList(a, id) && dbg.canAccessView(a, id));
  assert.ok(!dbg.mayList(b, id) && !dbg.canAccessView(b, id) && !dbg.canAccessView(null, id));
  assert.ok(dbg.mayList(b, 'name:*scratch*') && dbg.canAccessView(b, 'name:*scratch*'));
});
