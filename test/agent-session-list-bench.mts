import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import type { HeadlessEdwin } from './headless.mts';
import type { AgentSessionOwner as Owner } from '../server/agent-session-owner.mts';

// The session list of ROWS synthetic sessions (half hub-run, half reported past 1024), with an in-process owner
// publishing into this frame as native Edwin's does, and a hub that answers from memory. Each sample is key or
// event to idle, including a render: j between rows, one session's change, r, the beat that renews the ages, and a letter
// typed into the filter. No hub, token or agent.
// Usage: node test/agent-session-list-bench.mts direct|gen [ROWS]
const mode = process.argv[2], count = Number(process.argv[3] || 200);
assert.ok(mode === 'direct' || mode === 'gen');
const root = process.env.EDWIN_ROOT, at = (file: string) => (root ? pathToFileURL(`${root}/${file}`).href : `../${file}`);
const { startEdwin }: { startEdwin(opts: { mode: typeof mode; workers: boolean }): Promise<HeadlessEdwin> } = await import(at('test/headless.mts'));
const { AgentSessionOwner, installAgentSessionCommands }: typeof import('../server/agent-session-owner.mts') = await import(at('server/agent-session-owner.mts'));
const { Ed, E } = await startEdwin({ mode, workers: false });
Ed.makeFrame(null, { backend: { size: () => ({ cols: 160, rows: 40 }), draw() {} } });
Ed.installAgentSessions(true);
type Json = Record<string, any>; // any: hub wire records
const buffers = new Map<string, any>(), sessions = new Map<string, Json>(), observed = new Map<string, Json>(); // any: Edwin's buffers
const hub: Owner = new AgentSessionOwner({
  config: { url: 'http://127.0.0.1:1', tokenFile: '/unused', allowCleartext: false, steer: true },
  http: { open() { throw new Error('no network in the bench'); } },
  readCredential: () => '', hash: (s: string) => s,
  onKill: () => () => {}, locals: id => buffers.get(id)?.meta?.locals,
  updateLocals(id, locals) { const b = buffers.get(id); if (b) { b.meta = { ...b.meta, locals }; Ed.hooks.bufferMeta?.(b, locals, b.ver); } },
  notify() {}, yieldTurn: () => new Promise(resolve => setTimeout(resolve, 0)),
  publish(view) {
    const id = 'name:' + view.name;
    let b = buffers.get(id);
    if (!b) { b = Ed.getBufferCreate(view.name); b.id = id; buffers.set(id, b); }
    if (b.mode !== view.mode) Ed.switchMajorMode(b, view.mode);
    Ed.applyLineDiff(b, view.text, 'server'); b.modified = false; b.readOnly = true;
    b.meta = { ...b.meta, locals: view.locals }; Ed.hooks.bufferMeta?.(b, view.locals, b.ver);
  },
});
hub.token = () => 'bench';
hub.request = async (_method, route) => {
  if (route === 'sessions') return { sessions: [...sessions.values()] };
  if (route === 'observed') return { sessions: [...observed.values()] };
  throw new Error(`no route ${route} in the bench`);
};
const commands = new Map<string, (args: unknown[]) => unknown>();
installAgentSessionCommands(hub, (name, fn) => { commands.set(name, fn); }, () => { throw new Error('no files'); });
Ed.hooks.localAgentSessions = {
  call: async (cmd: string, args: unknown[]) => commands.get(cmd)!(args),
  open: (id: string) => buffers.get(id) ?? E.buffers.find((b: { id: unknown }) => String(b.id) === id),
  origin: () => null,
};
for (let i = 0; i < count; i++) {
  if (i < 1024) sessions.set(`s${i}`, { sid: `s${i}`, kind: 'pty', createdAt: 1, alive: true, state: 'running', host: 'host-a', cwd: `/work/project-${i % 12}`, updatedAt: i, acp: { title: `task ${i}` } });
  else observed.set(`o${i}`, { id: `o${i}`, host: 'host-b', harness: 'codex', project: `/work/reported-${i}`, state: 'running', lastAt: i, title: `reported ${i}` });
}
const samples = (xs: number[]) => { xs.sort((x, y) => x - y); return `${xs[xs.length >> 1].toFixed(2)} / ${xs[Math.floor(xs.length * 0.95)].toFixed(2)}`; };
const opened = performance.now();
Ed.feedKey('<cmd:agent-sessions>', true); await Ed.whenIdle(); await hub.listJob; await Ed.whenIdle(); Ed.render();
console.log(`${mode}\t${count}\tfirst open\t${(performance.now() - opened).toFixed(2)}`);
const list = E.current, shown = () => list.text.split('\n').findIndex((l: string) => l.includes(' task 100 ')) + 1;
assert.equal(list.text.split('\n').filter((l: string) => /^\S .*(?:task|reported) \d/.test(l)).length, count, 'one line per session');
async function time(name: string, setup: () => void, act: () => Promise<void>, check: () => void) {
  const out: number[] = [];
  for (let i = -5; i < 40; i++) {
    setup(); Ed.render(); await Ed.whenIdle();
    const t0 = performance.now();
    await act();
    await Ed.whenIdle(); Ed.render();
    const dt = performance.now() - t0;
    check();
    if (i >= 0) out.push(dt);
  }
  console.log(`${mode}\t${count}\t${name}\t${samples(out)}`);
}
const line = shown(), middle = Ed.lineStartB(list, line);
await time('j', () => { list.pt = middle; }, async () => { Ed.feedKey('j', true); }, () => assert.equal(Ed.lineNoB(list, list.pt), line + 1));
let n = 0;
const changed = sessions.get('s0')!;
await time('one changes', () => {}, async () => {
  changed.acp = { title: `changed ${++n}` }; hub.event('session', changed);
  await hub.listJob;
}, () => assert.ok(list.text.includes(`changed ${n}`)));
await time('r', () => { list.pt = middle; changed.acp = { title: `refreshed ${++n}` }; }, async () => {
  Ed.feedKey('r', true); await Ed.whenIdle(); await hub.listJob;
}, () => assert.ok(list.text.includes(`refreshed ${n}`)));
await time('beat', () => {}, async () => { (globalThis as any).L.evalText('(agent-sessions--beat)'); }, () => {}); // any: the loaded Scheme core
await time('filter', () => { (globalThis as any).L.evalText('(agent-sessions--filter! "")'); }, async () => { (globalThis as any).L.evalText('(agent-sessions--filter! "task 1")'); }, () => assert.ok(!list.text.includes('task 2 ')));
hub.stop();
process.exit(0);
