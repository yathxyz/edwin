// A new agent from one line in the list of agents (scm/agent-sessions.scm, src/agent-sessions.ts, server/agent-session-owner.mts)
// over the in-process owner, as native Edwin runs it, then over a real edwind whose connection breaks; with the mock hub on
// loopback, in both evaluators. Synthetic sessions only.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeDir, startEdwind, stopEdwind, transport } from './edit-client.mts';
import { FakeAgentHub } from './fake-agent-hub.mts';
import { freshFrame } from './frame-runtime.mts';
import { promptFrame, schemeRunner } from './agent-prompt-fixture.mts';

type Core = any; // any: classic-script frame runtime
const ends: (() => unknown)[] = [];
after(async () => { for (const end of ends) await end(); });

async function setup(mode: 'direct' | 'gen') {
  const fake = await new FakeAgentHub().start();
  const one = fake.add('one'), two = fake.add('two');
  Object.assign(one, { cwd: '/work/alpha', updatedAt: 1000 }); one.acp.title = 'First work';
  Object.assign(two, { cwd: '/work/beta', updatedAt: 2000 }); two.acp.title = 'Second work';
  const f = await promptFrame(mode, fake), { Ed, E, L, owner } = f, run = schemeRunner(Ed, L);
  L.evalText('(set! agent-sea? #f)');
  Object.assign(owner.startTimes, { step: 5, all: 60000 });
  owner.info = { host: 'test', agents: [{ name: 'claude' }, { name: 'codex' }, { name: 'omp' }], hosts: [{ name: 'remote', agents: [{ name: 'codex' }] }] };
  ends.push(async () => { await f.stop(); for (const timer of E.timers.values()) clearTimeout(timer); await fake.stop(); });
  const until = async (p: () => unknown, what: string) => {
    for (let i = 0; i < 1000; i++) { if (p()) return; await f.settle(); await new Promise(r => setTimeout(r, 2)); }
    throw new Error(`expected ${what}; echo ${E.echo}; prompt ${E.mini?.prompt}; ${E.current.name}:\n${E.current.text}`);
  };
  const keys = async (s: string) => { for (const k of Ed.kbd(s).split(' ')) Ed.feedKey(k, true, undefined, true); await f.settle(); };
  Ed.feedKey('<cmd:agent-sessions>', true); await until(() => Ed.agentSessions.isList(E.current), 'the list');
  const list = E.current, lines = () => list.text.split('\n') as string[];
  const line = () => lines()[Ed.lineNo(list.rope, list.pt) - 1];
  const point = (needle: string) => { const n = lines().findIndex(l => l.includes(needle)); assert.ok(n >= 0, `${needle} in:\n${list.text}`); list.pt = Ed.lineStartB(list, n + 1); };
  // Type TEXT in the line that is open.
  const type = async (text: string) => { await until(() => E.mini, 'the line'); for (const c of text) Ed.feedKey(c === ' ' ? 'SPC' : c, true, undefined, true); await f.settle(); };
  const starts = () => fake.calls.filter(c => c.method === 'POST' && c.path === '/v1/sessions').map(c => c.body!);
  const begun = () => [...fake.begun.values()].map(b => b.sid);
  // The hub's stream tells of the sessions it has.
  const tell = async () => { for (const s of fake.sessions.values()) owner.event('session', structuredClone(s)); await f.settle(); };
  const begin = async (text: string) => { await keys('a'); await type(text); await keys('RET'); };
  return { ...f, fake, run, until, keys, list, lines, line, point, type, starts, begun, tell, begin, prompt: () => String(E.mini?.prompt), has: (s: string) => list.text.includes(s) };
}

for (const mode of ['direct', 'gen'] as const) {
  test(`${mode}: a task starts one agent in the folder at point; its line gives way to the session, and point goes along`, async () => {
    const s = await setup(mode); s.fake.answers = ['held'];
    s.point('Second work');
    await s.keys('a'); await s.until(() => s.E.mini, 'the line');
    assert.equal(s.prompt(), 'New agent (claude: its own settings, /work/beta): ');
    assert.equal(s.starts().length, 0);
    await s.type('Mend the gate'); assert.equal(s.starts().length, 0, 'nothing goes out before RET');
    await s.keys('RET'); await s.until(() => s.starts().length === 1, 'the start');
    const { key, ...asked } = s.starts()[0];
    assert.deepEqual(asked, { agent: 'claude', host: 'test', cwd: '/work/beta', text: 'Mend the gate' });
    assert.match(key, /^[0-9a-f]{32}$/);
    assert.match(s.line(), /Starting · Mend the gate/);
    s.point('First work'); assert.match(s.line(), /First work/); s.point('Starting'); // The editor stays usable.
    s.fake.release(); await s.until(() => s.has('Started · Mend the gate'), 'the answer');
    await s.tell(); await s.until(() => !s.has('Started ·'), 'the session');
    assert.match(s.line(), /Mend the gate/); assert.doesNotMatch(s.line(), /Start/);
    assert.equal(s.E.current, s.list, 'the session is not opened');
    assert.equal(s.calls.filter(c => c[0] === 'agent-session-open').length, 0);
    // Ended and forgotten at the hub, it does not come back as a start.
    s.owner.event('gone', { sid: s.begun()[0], epoch: s.fake.sessions.get(s.begun()[0])!.createdAt }); await s.settle();
    assert.ok(!s.has('Mend the gate'));
  });

  test(`${mode}: point that was moved stays; a new key goes with each line; a blank line, C-g and ESC start nothing`, async () => {
    const s = await setup(mode); s.fake.answers = ['held'];
    await s.begin('Task A'); await s.until(() => s.starts().length === 1, 'the start');
    s.point('First work'); s.fake.release(); await s.until(() => s.has('Started'), 'the answer'); await s.tell(); await s.until(() => !s.has('Starting') && !s.has('Started'), 'the session');
    assert.match(s.line(), /First work/);
    await s.begin('Task A'); await s.until(() => s.starts().length === 2, 'the second start');
    assert.notEqual(s.starts()[0].key, s.starts()[1].key); assert.equal(s.begun().length, 2);
    await s.begin('   '); await s.keys('a'); await s.type('Quit it'); await s.keys('C-g'); await s.keys('a'); await s.type('Quit it'); await s.keys('ESC'); await s.settle();
    assert.equal(s.E.mini, null); assert.equal(s.starts().length, 2); assert.ok(!s.has('Quit it'));
  });

  test(`${mode}: keys change the agent, its mode and the folder; they are kept, and init.scm can set them`, async () => {
    const s = await setup(mode);
    s.point('First work'); await s.keys('a'); await s.type('Look');
    await s.keys('M-r'); assert.match(s.prompt(), /claude: asks before changes/);
    await s.keys('M-a'); assert.equal(s.prompt(), 'New agent (codex: its own settings, /work/alpha): ');
    for (let i = 0; i < 4; i++) await s.keys('M-r');
    assert.match(s.prompt(), /codex: NEVER ASKS/);
    assert.equal(s.E.minibuf.text, 'Look');
    await s.keys('M-i'); await s.until(() => /^Folder/.test(s.prompt()), 'the folder'); await s.type('/work/gamma'); await s.keys('RET');
    await s.until(() => /, \/work\/gamma/.test(s.prompt()), 'the line again'); assert.equal(s.E.minibuf.text, 'Look');
    await s.keys('M-i'); await s.until(() => /^Folder/.test(s.prompt()), 'the folder'); await s.keys('C-g');
    await s.until(() => /, \/work\/gamma/.test(s.prompt()), 'the line, C-g having left the folder as it was');
    await s.keys('RET'); await s.until(() => s.starts().length === 1, 'the start');
    { const { key: _, ...asked } = s.starts()[0]; assert.deepEqual(asked, { agent: 'codex', host: 'test', cwd: '/work/gamma', config: { mode: 'agent-full-access' }, text: 'Look' }); }
    // Kept: the agent, its mode, and where point is on no folder the folder too.
    s.list.pt = 0; await s.keys('a'); await s.until(() => s.E.mini, 'the line');
    assert.equal(s.prompt(), 'New agent (codex: NEVER ASKS, /work/gamma): ');
    await s.keys('M-r M-a'); assert.match(s.prompt(), /omp: APPROVES EVERYTHING/);
    await s.keys('M-r'); assert.match(s.prompt(), /omp: APPROVES EVERYTHING/);
    await s.keys('M-a'); assert.match(s.prompt(), /codex on remote: its own settings/);
    await s.keys('M-a'); assert.match(s.prompt(), /claude: asks before/); await s.keys('C-g');
    s.L.evalText('(set! agent-start-agent "codex") (set! agent-start-mode "read-only") (set! agent-start-folder "/work/set")');
    s.point('First work'); await s.keys('a'); await s.until(() => s.E.mini, 'the line');
    assert.equal(s.prompt(), 'New agent (codex: asks before changes, /work/set): '); await s.keys('C-g');
    // Without a mode chosen none is sent.
    s.L.evalText("(set! agent-start-agent \"omp\") (set! agent-start-mode 'kept) (set! agent-start-folder 'point)");
    s.point('/work/beta'); await s.begin('Go'); await s.until(() => s.starts().length === 2, 'the start');
    assert.deepEqual([s.starts()[1].agent, s.starts()[1].cwd, 'config' in s.starts()[1]], ['omp', '/work/beta', false]);
  });

  test(`${mode}: before RET the line says what a copy of the project leaves out; without Git nothing starts`, async () => {
    const s = await setup(mode), said = () => s.Ed.hooks.modeLine(s.list).join(' | ');
    let host = 'test', changed = '', repo: unknown = { vcs: 'git', root: '/work' }; const asked: string[][] = [];
    s.Ed.host.files = { ...s.Ed.host.files, tree: { entry: () => ({ kind: 'dir' }) } };
    s.Ed.proc.available = () => true; s.Ed.proc.run = async () => ({ code: 0, out: host + '\n' });
    s.Vc.repo = () => repo; s.Vc.run = async (_: unknown, args: string[]) => { asked.push(args); return { code: 0, out: changed }; };
    changed = ' M a\0?? b\0?? c\0'; s.point('First work'); await s.keys('a'); await s.type('Look');
    await s.until(() => said().startsWith('works in a copy of the last commit, without 3 changed files | M-a agent'), 'the number');
    changed = ''; await s.keys('M-a'); await s.until(() => asked.length === 2, 'Git'); await s.settle(); assert.match(said(), /^works in a copy of the last commit \|/);
    // An agent on another host works in the folder itself.
    await s.keys('M-a M-a'); assert.match(s.prompt(), /codex on remote/); assert.match(said(), /^New agent \|/);
    repo = null; await s.keys('M-a'); await s.until(() => said().startsWith('this folder has no Git, so no agent can start here'), 'no Git');
    await s.keys('RET'); await s.until(() => s.E.mini, 'the line'); assert.equal(s.E.minibuf.text, 'Look'); assert.equal(s.starts().length, 0);
    await s.keys('C-g'); assert.match(said(), /^Agents by/);
    // What cannot be known here is the hub's to refuse.
    host = 'elsewhere'; await s.keys('a'); await s.type('Look'); assert.match(said(), /^works in a copy of the last commit \|/); await s.keys('RET'); await s.until(() => s.starts().length === 1, 'the start');
    s.owner.info.clones = false; await s.owner.drawList(() => true); await s.settle(); await s.keys('a'); await s.until(() => s.E.mini, 'the line'); assert.match(said(), /^New agent \|/); await s.keys('C-g');
  });

  test(`${mode}: s: a: n: o: filter the list as / does and are never sent`, async () => {
    const s = await setup(mode);
    await s.keys('a'); await s.type('n:second'); assert.ok(!s.has('First work') && s.has('Second work'));
    await s.keys('RET'); await s.settle(); assert.ok(!s.has('First work') && s.has('only n:second'));
    await s.keys('ESC'); assert.ok(s.has('First work'));
    await s.keys('a'); await s.type('n:sec'); assert.ok(!s.has('First work')); await s.keys('C-g'); assert.ok(s.has('First work'));
    await s.keys('a'); await s.type('n:'); await s.keys('C-u'); await s.type('Now: do n:this'); assert.ok(s.has('First work'));
    assert.equal(s.starts().length, 0); await s.keys('RET'); await s.until(() => s.starts().length === 1, 'the start');
    assert.equal(s.starts()[0].text, 'Now: do n:this');
  });

  test(`${mode}: agent-start from another buffer opens the list first`, async () => {
    const s = await setup(mode);
    s.Ed.feedKey('<cmd:agent-sessions-quit>', true); await s.settle(); s.L.evalText('(switch-to-buffer "*scratch*")'); assert.notEqual(s.E.current, s.list);
    s.Ed.feedKey('<cmd:agent-start>', true); await s.type('From afar'); await s.keys('RET'); await s.until(() => s.starts().length === 1, 'the start');
    assert.equal(s.E.current, s.list); assert.match(s.line(), /From afar/);
  });

  test(`${mode}: busy, 503, 504 and no answer ask again with the same key, and one agent starts`, async () => {
    const s = await setup(mode);
    s.fake.answers = ['down', { status: 409, body: { code: 'busy', error: 'the checkout is still made; send it again' } }, { status: 503, body: { error: 'the hub is away' } }, { status: 504, body: { error: 'the hub took too long' } }, 'lost', 'held'];
    await s.begin('Persist'); await s.until(() => s.starts().length === 6, 'six calls');
    assert.equal(new Set(s.starts().map(b => JSON.stringify(b))).size, 1);
    assert.ok(s.has('Starting · Persist') && s.has('No answer yet, asked again'));
    await assert.rejects(s.run('(agent-start-forget)'), /still asked/);
    s.fake.release(); await s.until(() => s.has('Started'), 'the answer'); await s.tell();
    assert.deepEqual(s.begun(), ['api_begun1']); assert.match(s.line(), /Persist/);
  });

  test(`${mode}: without an answer to the end it is not known; RET asks again with the same key`, async () => {
    const s = await setup(mode); s.owner.startTimes.all = 0; s.fake.answers = ['lost'];
    await s.begin('Unsure'); await s.until(() => s.has('Not known whether it started · Unsure'), 'the end');
    assert.ok(s.has('RET asks the hub')); assert.equal(s.starts().length, 1);
    await s.keys('RET'); await s.until(() => s.starts().length === 2, 'the second call'); await s.tell();
    assert.equal(s.starts()[0].key, s.starts()[1].key); assert.equal(s.begun().length, 1);
    await s.until(() => !s.has('Not known') && !s.has('Started'), 'the session');
    // A credential refused after a call that may have acted says nothing about that call.
    s.fake.answers = ['lost', { status: 401, body: { error: 'unauthorized' } }]; s.owner.startTimes.all = 60000;
    await s.begin('Again'); await s.until(() => s.has('Started · Again'), 'the answer'); assert.equal(s.begun().length, 2);
  });

  test(`${mode}: 502 and other errors are final: the hub's words stand there, a brings the task back, the next try has a new key`, async () => {
    const s = await setup(mode);
    const words = 'the agent did not start: no such program; session api_4f2a has ended and keeps its worktree, take another key';
    s.fake.answers = [{ status: 502, body: { error: words } }, { status: 409, body: { code: 'conflict', error: 'the agent is in mode auto, not plan' } }];
    s.point('Second work'); await s.begin('Mend it'); await s.until(() => s.has('Not started · Mend it'), 'the failure');
    assert.ok(s.lines().map((l: string) => l.trim()).join(' ').includes(words), s.list.text);
    await new Promise(r => setTimeout(r, 40)); assert.equal(s.starts().length, 1, 'it is not asked for again');
    s.point('First work'); await s.keys('a'); await s.until(() => s.E.mini, 'the line');
    assert.equal(s.E.minibuf.text, 'Mend it'); assert.match(s.prompt(), /, \/work\/beta/);
    await s.keys('C-g'); assert.ok(s.has('Not started · Mend it'), 'C-g loses nothing');
    await s.keys('a'); await s.type(' now'); await s.keys('RET'); await s.until(() => s.has('in mode auto, not plan'), 'the second failure');
    assert.ok(!s.has('no such program')); assert.equal(s.starts()[1].text, 'Mend it now'); assert.notEqual(s.starts()[0].key, s.starts()[1].key);
    assert.equal(s.begun().length, 0); assert.ok(s.fake.calls.every(c => c.method !== 'DELETE'));
    s.point('Not started'); await s.keys('x'); await s.until(() => !s.has('Not started'), 'the line gone');
    await s.keys('a'); await s.until(() => s.E.mini, 'the line'); assert.equal(s.E.minibuf.text, ''); await s.keys('C-g');
  });

  test(`${mode}: a Workbench that knows no first prompt starts nothing, and the list says so`, async () => {
    const s = await setup(mode); s.fake.old = true;
    await s.begin('Too early'); await s.until(() => s.has('Not started · Too early'), 'the failure');
    assert.ok(s.has('This Workbench cannot start an agent with a task yet')); assert.equal(s.fake.sessions.size, 2); assert.equal(s.starts().length, 1);
  });

  test(`${mode}: two RETs start one agent, and the owner carries one key out once`, async () => {
    const s = await setup(mode); s.fake.answers = ['held'];
    await s.keys('a'); await s.type('Once'); await s.keys('RET RET'); await s.until(() => s.starts().length === 1, 'the start');
    const sent = s.calls.find(c => c[0] === 'agent-start')![1]; await s.call('agent-start', [sent]); await s.call('agent-start', [sent]);
    s.fake.release(); await s.until(() => s.has('Started'), 'the answer'); await s.call('agent-start', [sent]); await s.settle();
    assert.equal(s.starts().length, 1); assert.equal(s.begun().length, 1);
  });

  test(`${mode}: M-e takes the task to a window for several lines, which starts it; several lines that failed come back there`, async () => {
    const s = await setup(mode); s.fake.answers = [{ status: 502, body: { error: 'no \u001b[31mroom\u202e' } }];
    s.point('Second work'); await s.keys('a'); await s.type('Line one'); await s.keys('M-e'); await s.until(() => /Task for claude in \/work\/beta/.test(s.E.current.name), 'the window');
    assert.equal(s.E.mini, null); assert.equal(s.starts().length, 0); assert.equal(s.E.current.text, 'Line one');
    await s.keys('RET'); for (const c of 'two') s.Ed.feedKey(c, true, undefined, true); await s.keys('C-c C-c');
    await s.until(() => s.has('Not started · Line one two'), 'the failure'); assert.equal(s.E.current, s.list); assert.doesNotMatch(s.list.text + s.E.echo, /[\u001b\u202e]/);
    assert.deepEqual([s.starts()[0].text, s.starts()[0].cwd], ['Line one\ntwo', '/work/beta']);
    await s.keys('a'); await s.until(() => /Task for claude in \/work\/beta/.test(s.E.current.name), 'the window'); assert.equal(s.E.current.text, 'Line one\ntwo');
    // Left without sending and asked for again, it is there once.
    s.Ed.feedKey('<cmd:other-window>', true); await s.until(() => s.E.current === s.list, 'the list'); await s.keys('a');
    await s.until(() => /Task for claude in \/work\/beta/.test(s.E.current.name), 'the window'); assert.equal(s.E.current.text, 'Line one\ntwo');
    await s.keys('C-c C-c'); await s.until(() => s.has('Started'), 'the answer'); assert.ok(!s.has('Not started')); assert.equal(s.begun().length, 1);
    // What was written for another folder and not sent stays with that one.
    s.point('First work'); await s.keys('a'); await s.type('For alpha'); await s.keys('M-e'); await s.until(() => /Task for claude in \/work\/alpha/.test(s.E.current.name), 'the window');
    s.Ed.feedKey('<cmd:other-window>', true); await s.until(() => s.E.current === s.list, 'the list'); s.point('Second work'); await s.keys('a'); await s.type('For beta'); await s.keys('M-e');
    await s.until(() => /Task for claude in \/work\/beta/.test(s.E.current.name), 'the window'); assert.equal(s.E.current.text, 'For beta');
  });

  test(`${mode}: only a device RET sends at once; else a fresh y is asked for, and pages send nothing`, async () => {
    const s = await setup(mode);
    const asking = () => /with this task\?/.test((s.E.frame ?? s.E.implicit).prompt ?? '');
    s.run('(agent-start-send "claude" "test" "/work/alpha" #f "By a script" #f)').catch(() => {}); await s.until(asking, 'the question');
    await s.keys('n'); assert.equal(s.starts().length, 0);
    await assert.rejects(async () => { await s.Ed.agentSessions.rpc('agent-start', [{}]); }, /is sent only from/);
  });

  test(`${mode}: a connection to edwind that breaks before, while or after a task is sent loses none and starts none twice`, async t => {
    const dir = makeDir(), hub = await new FakeAgentHub().start(); hub.add('one').acp.title = 'First work';
    const tokenFile = path.join(dir.root, 'token'); fs.writeFileSync(tokenFile, hub.token);
    dir.cfg.agentHub = { url: hub.url, tokenFile, steer: true }; fs.writeFileSync(dir.file, JSON.stringify(dir.cfg));
    const child = await startEdwind(dir), { Ed, L } = freshFrame(mode) as Core, open = transport(dir.cfg.socket);
    // The connection: DOWN none can be made, DEAF the frame hears nothing more on the one it has.
    let down = false, deaf = false, socket: Core;
    const sync = await Ed.bootServed({ device: 'start-' + mode, transport: () => {
      if (down) throw new Error('down');
      const ws: Core = socket = open(); let hear: Core;
      Object.defineProperty(ws, 'onmessage', { get: () => (e: unknown) => { if (!deaf) hear?.(e); }, set: fn => { hear = fn; } });
      return ws;
    } });
    t.after(async () => { for (const timer of Ed.E.timers.values()) clearTimeout(timer); sync.shutdown(); await stopEdwind(child); await hub.stop(); fs.rmSync(dir.root, { recursive: true, force: true }); });
    const until = async (p: () => unknown, what: string) => { for (let i = 0; i < 2000; i++) { if (p()) return; await new Promise(r => setTimeout(r, 5)); } throw new Error(`expected ${what}; echo ${Ed.E.echo}; ${sync.state}:\n${Ed.E.current.text}`); };
    L.evalText('(set! agent-sea? #f)');
    Ed.feedKey('<cmd:agent-sessions>', true); await until(() => Ed.agentSessions.isList(Ed.E.current) && Ed.E.current.text.includes('First work'), 'the list');
    const list = Ed.E.current, has = (x: string) => list.text.includes(x);
    const begin = async (text: string) => { Ed.feedKey('a', true, undefined, true); await until(() => Ed.E.mini, 'the line'); for (const c of text) Ed.feedKey(c === ' ' ? 'SPC' : c, true, undefined, true); Ed.feedKey('RET', true, undefined, true); };
    const begun = () => [...hub.begun.values()].map(b => JSON.parse(b.asked).text), back = () => until(() => sync.state === 'online', 'the connection');
    // While the hub is at it: edwind goes on, and the frame sees it end.
    hub.answers = ['held']; await begin('Task one'); await until(() => has('Starting · Task one') && hub.calls.some(c => c.body?.text === 'Task one'), 'the start');
    socket.close(); await until(() => sync.state !== 'online', 'the break'); hub.release(); await back();
    await until(() => has('Task one') && !has('Start'), 'the session'); assert.deepEqual(begun(), ['Task one']);
    // Before it goes out: it is kept, and goes out when edwind is back.
    down = true; socket.close(); await until(() => sync.state !== 'online', 'the break');
    await begin('Task two'); await until(() => has('Edwin has lost edwind'), 'the line that says so'); assert.equal(begun().length, 1);
    down = false; await back(); await until(() => has('Task two') && !has('Start'), 'the session'); assert.deepEqual(begun(), ['Task one', 'Task two']);
    // Edwind has it, but the frame does not hear that and sends it again.
    deaf = true; await begin('Task three'); await until(() => begun().length === 3, 'the start');
    deaf = false; socket.close(); await until(() => sync.state !== 'online', 'the break'); await back();
    await until(() => has('Task three') && !has('Start'), 'the session'); await new Promise(r => setTimeout(r, 100));
    assert.deepEqual(begun(), ['Task one', 'Task two', 'Task three']);
    assert.equal(hub.calls.filter(c => c.method === 'POST').length, 3);
  });
}
