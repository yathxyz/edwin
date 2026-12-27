// An editor frame on an in-process session owner that reads the repository's mock hub over loopback, as native Edwin
// joins them. Synthetic sessions only.
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { freshFrame } from './frame-runtime.mts';
import { FakeAgentHub } from './fake-agent-hub.mts';
import { AgentSessionOwner, installAgentSessionCommands } from '../server/agent-session-owner.mts';

type Runtime = any; // any: Edwin's core (src) is outside this program's types
export const LIST = 'name:*Agent Sessions*', ROWS = 'name: *Agent Session Rows*';
export const refused = async (f: () => unknown, re: RegExp) => assert.rejects(async () => { await f(); }, re);
let probes = 0;

/** t.after, but the test, which the runner holds until the file ends, lets go of FN and the whole editor it knows. */
export function after(t: TestContext, fn: () => unknown) {
  let once: (() => unknown) | undefined = fn;
  t.after(async () => { const run = once!; once = undefined; await run(); });
}
export async function setup(t: TestContext, mode: 'direct' | 'gen', fill: (hub: FakeAgentHub) => void, cols = 200, sea = false) {
  const fake = await new FakeAgentHub().start(); fill(fake);
  const ctx = freshFrame(mode), { Ed, L, EdSchemeDev: dev } = ctx as Runtime, E = Ed.E;
  Ed.boot({ host: (ctx as Runtime).EdHost });
  let model: Runtime;
  const size = { cols, rows: 40 };
  Ed.makeFrame(null, { backend: { size: () => size, draw(m: Runtime) { model = m; } } });
  Ed.installAgentSessions(true);
  if (!sea) L.evalText('(set! agent-sea? #f)');   // the lines of these tests begin with the rows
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
  owner.token = () => fake.token; owner.hubStatus = 'up'; owner.status = 'connected';
  owner.request = async (method, route, body, _beforeDispatch, dispatched) => {
    dispatched?.();
    const r = await fetch(`${fake.url}/v1/${route}`, { method, headers: { authorization: `Bearer ${fake.token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const value = await r.json() as Record<string, any>; // any: hub wire JSON
    if (!r.ok) throw Object.assign(new Error(value.error || 'hub error'), { status: r.status, code: value.code });
    return value;
  };
  const commands = new Map<string, (args: unknown[]) => unknown>(), calls: unknown[][] = [];
  let waiting = 0;
  installAgentSessionCommands(owner, (name, fn) => { commands.set(name, fn); }, () => { throw new Error('no files'); });
  Ed.hooks.localAgentSessions = {
    // As native Edwin's adapter does, the hub's refusals reach the frame as its own errors.
    async call(cmd: string, args: unknown[]) {
      calls.push([cmd, ...args]);
      waiting++;
      try { return await commands.get(cmd)!(args); } catch (e) { throw new FrameError((e as Error).message); } finally { waiting--; }
    },
    open: (id: string) => buffers.get(id) ?? E.buffers.find((b: Runtime) => String(b.id) === id),
    origin: () => null,
  };
  const killed = Ed.hooks.bufferKilled;
  Ed.hooks.bufferKilled = (b: Runtime) => { if (buffers.get(String(b.id)) === b) { buffers.delete(String(b.id)); for (const fn of kills) fn(String(b.id)); } killed?.(b); };
  after(t, async () => {
    const b = list(); if (b) L.call('kill-buffer', [b]);
    owner.stop(); await fake.stop();
    // One that beats on, or watches a message for ten minutes, would keep the process.
    for (const timer of E.timers.values()) clearTimeout(timer);
  });
  const settle = async () => { for (let i = 0; i < 3; i++) { do { await Ed.whenIdle(); await owner.listJob; await new Promise(r => setTimeout(r, 0)); } while (waiting); } };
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
  // The rows on the screen, with what moves in them.
  const screen = () => { Ed.render(); return (model.lines as { text: string }[][]).map(l => l.map(s => s.text).join('').trimEnd()); };
  return { screen, size, date: vm.runInContext('Date', ctx) as DateConstructor, fake, owner, Ed, L, E, dev, buffers, calls, settle, list, lines, at, point, opens, open, run };
}
