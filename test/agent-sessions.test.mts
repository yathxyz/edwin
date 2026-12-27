// AS-C1/C2/C8: real edwind and served model frame, with an authenticated loopback API.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawnSync } from 'node:child_process';
import https from 'node:https';
import { isIP } from 'node:net';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { FakeAgentHub } from './fake-agent-hub.mts';
import { EDWIN, MAIN, edwindEnv, makeDir, nodeFlags, startEdwind, stopEdwind, EditClient, transport } from './edit-client.mts';
import type { Msg, TestDir } from './edit-client.mts';
import { AgentSessions, validateAgentHub } from '../server/agent-sessions.mts';
import { sessionsFixture } from './agent-render-fixture.mts';
import type { Server } from '../server/main.mts';
import { AgentAuthority } from '../server/agent-files.mts';
import { BIG } from '../server/files.mts';
import { Notes } from '../server/notes.mts';
const require = createRequire(import.meta.url);
const { createHost, loadEdwin } = require('../src/host-node.cts');
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(f: () => unknown) { for (let i = 0; i < 800; i++) { if (f()) return; await sleep(10); } throw new Error('Agent session state did not arrive'); }
async function untilText(c: EditClient, id: string, needle: string) {
  for (let i = 0; i < 800; i++) {
    const text = (await c.open(id)).text || '';
    if (text.includes(needle)) return text;
    await sleep(10);
  }
  throw new Error(`Buffer did not display ${needle}`);
}
// The daemon publishes the session list as bounded rows; each frame lays them out (scm/agent-sessions.scm).
const ROWS = 'name: *Agent Session Rows*';
const rowsOf = async (c: EditClient) => ((await c.open(ROWS)).meta?.locals?.agentRows ?? { status: '', rows: [] }) as { status: string; rows: Record<string, any>[] }; // any: wire rows
async function untilRows(c: EditClient, needle: string) {
  for (let i = 0; i < 800; i++) {
    const text = JSON.stringify(await rowsOf(c));
    if (text.includes(needle)) return text;
    await sleep(10);
  }
  throw new Error(`Session rows did not include ${needle}`);
}
type Shown = { line: number; id: string; observed: boolean; waiting: boolean; exited: boolean; text: string };
// The frame's list as Scheme reads it: its buffer, text lines, shown rows and group lines.
function frameList(Ed: ReturnType<typeof loadEdwin>) {
  const b = Ed.E.buffers.find((x: unknown) => Ed.agentSessions.isList(x)), L = (globalThis as any).L; // any: the loaded Scheme core
  if (!b) return null;
  const [list, count, groupLines, expanded] = L.call('agent-list', [b]), lines: string[] = b.text.split('\n');
  const rows: Shown[] = count ? L.call('agent-rows', [list, 0, 64]).map(([, line, id, observed, waiting, exited]: any[]) => ({ line, id, observed, waiting, exited, text: lines[line - 1] })) : []; // any: Scheme records
  return { b, lines, rows, groupLines: L.arr(groupLines).map((p: any) => p.car) as number[], expanded }; // any: Scheme pairs
}

test('transport boundary: plain HTTP requires a loopback host or a boolean private-network opt-in', () => {
  const config = { tokenFile: import.meta.filename };
  for (const host of ['127.0.0.1', '127.8.9.1', '[::1]', 'localhost'])
    assert.doesNotThrow(() => validateAgentHub({ ...config, url: `http://${host}:1234/proxy` }));
  for (const host of ['host-a.test', 'localhost.example', '127.0.0.1.example', '[::2]']) {
    const url = `http://${host}/proxy`;
    assert.throws(() => validateAgentHub({ ...config, url }), /HTTPS/i);
    assert.throws(() => validateAgentHub({ ...config, url, allowCleartext: false }), /HTTPS/i);
    assert.equal(validateAgentHub({ ...config, url, allowCleartext: true }).url, url);
  }
  const url = 'https://host-a.test/path';
  assert.equal(validateAgentHub({ ...config, url }).url, url);
  for (const value of [1, 'true', null]) assert.throws(() => validateAgentHub({ ...config, url, allowCleartext: value }), /boolean/);
});

test('transport boundary: pin localhost HTTP connections for API and stream without changing the origin', async t => {
  const attempts: { host: string; address: string; authority?: string | string[] | number }[] = [];
  // Intercept the agent's last step before any socket is opened. Our synthetic resolver would
  // send every nonliteral to TEST-NET, but never consults the system resolver or the network.
  const intercept: http.Agent['createConnection'] = options => {
    const host = options.host!;
    attempts.push({ host, address: isIP(host) ? host : '192.0.2.1', authority: (options.headers as http.OutgoingHttpHeaders).host });
    throw new Error('fixture stopped connection');
  };
  t.mock.method(http.Agent.prototype, 'createConnection', intercept);
  t.mock.method(https.Agent.prototype, 'createConnection', intercept);
  for (const [base, expectedHost] of [
    ['http://localhost', '127.0.0.1'], ['http://127.8.9.1', '127.8.9.1'], ['http://[::1]', '::1'],
    ['https://localhost', 'localhost'], ['http://mesh.test', 'mesh.test']
  ]) {
    const url = base + ':1234/prefix', config = validateAgentHub({ url, tokenFile: import.meta.filename, allowCleartext: base === 'http://mesh.test' });
    const hub = new AgentSessions({ cfg: { agentHub: config }, buffers: { on: () => () => {} } } as unknown as Server);
    hub.token = () => 'synthetic';
    try {
      attempts.length = 0;
      await assert.rejects(hub.request('GET', 'info'), /fixture stopped connection/);
      // Reach the independent SSE connection without a real /info response.
      hub.request = async () => ({});
      await hub.follow(hub.generation);
      assert.equal(config.url, url);
      assert.equal(attempts.length, 2);
      for (const attempt of attempts) {
        assert.equal(attempt.host, expectedHost, url);
        if (base === 'http://localhost') {
          assert.equal(attempt.address, '127.0.0.1');
          assert.equal(attempt.authority, 'localhost:1234');
        }
      }
    } finally { hub.stop(); }
  }
});

test('transport boundary: reject unsafe routes, IDs and cursors before looking up a bearer token', async () => {
  const hub = new AgentSessions({ cfg: { agentHub: { url: 'https://host-a.test/proxy', tokenFile: import.meta.filename } },
    buffers: { on: () => () => {} } } as unknown as Server);
  let tokenReads = 0;
  hub.token = () => { tokenReads++; throw new Error('unexpected credential lookup'); };
  for (const id of ['a/b', '..', '../outside', 'a?b', 'a#b', 'a%2fb', 'https://host-a.test/elsewhere']) {
    await assert.rejects(hub.readEvents(id, 0, () => true), /invalid/i);
    await assert.rejects(hub.open(id), /invalid/i);
  }
  for (const n of [-1, 2.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '0&other=1'])
    await assert.rejects(hub.readEvents('safe', n as number, () => true), /cursor/i);
  for (const route of ['../escape', '%2e%2e/escape', '//host-a.test/other', 'https://host-a.test/other', 'sessions/%2f/info', 'sessions/../info', 'sessions/x#fragment'])
    await assert.rejects(hub.request('GET', route), /route|prefix/i);
  assert.equal(tokenReads, 0); hub.stop();
});

test('transport boundary: list and stream ignore invalid journal identities before scheduling model discovery', async t => {
  const bad = ['a/b', '..', '?x', '#x', '%2fb', 'https://host-a.test/s'];
  const { c, hub } = await reviewFixture(t, stub => {
    for (const id of bad) stub.add(id);
    stub.add('good');
    // Force the first registry to be the HTTP list fallback; a new stream snapshot follows.
    const handle = stub.handle.bind(stub);
    stub.handle = (req, res) => req.url === '/v1/stream' ? Promise.resolve(void res.destroy()) : handle(req, res);
  });
  assert.equal((await c.call('agent-sessions')).value, ROWS);
  assert.deepEqual((await rowsOf(c)).rows.map(r => r.sid), ['good']);
  hub.handle = FakeAgentHub.prototype.handle.bind(hub);
  hub.add('new_good');
  await untilRows(c, 'new_good');
  const paths = hub.calls.filter(call => call.path.includes('/events')).map(call => call.path);
  assert.ok(paths.every(p => /^\/v1\/sessions\/(?:good|new_good)\/events\?since=0$/.test(p)));
  assert.deepEqual((await rowsOf(c)).rows.map(r => r.sid).sort(), ['good', 'new_good']);
});

test('AS-C1/C2: daemon-owned list is live in a served frame; waiting first, both registries, remote start and reconnect', async t => {
  const hub = await new FakeAgentHub().start(), dir = makeDir();
  const tokenFile = path.join(dir.root, 'api-token'); fs.writeFileSync(tokenFile, hub.token, { mode: 0o600 });
  dir.cfg.agentHub = { url: hub.url, tokenFile, steer: true }; fs.writeFileSync(dir.file, JSON.stringify(dir.cfg));
  const idle = hub.add('idle'), waiting = hub.add('waiting'); waiting.acp.pending = [{ req: 7, kind: 'permission', title: 'Run command' }];
  hub.append('idle', { e: 'session', configOptions: [{ id: 'chosen-model', category: 'model', currentValue: 'hub-model-A' }] });
  hub.observed.set('o_report', { id: 'o_report', host: 'remote', harness: 'codex', project: 'demo', state: 'running', model: 'model-A', title: 'Reported work', lastAt: 1, pending: null });
  const child = await startEdwind(dir), c = new EditClient(dir.cfg.socket); await c.connect(); await c.hello();
  const host = createHost({ scmDir: path.join(import.meta.dirname, '../scm'), configDir: dir.dirs.config });
  const Ed = loadEdwin(host);
  await Ed.bootServed({ host, transport: transport(dir.cfg.socket), device: 'agent-sessions-test' });
  t.after(async () => { Ed.sync.shutdown(); c.close(); await stopEdwind(child); await hub.stop(); fs.rmSync(dir.root, { recursive: true, force: true }); });
  const opened = await c.call('agent-sessions'); assert.equal(opened.value, ROWS);
  const listId = await Ed.agentSessions.rpc('agent-sessions'); assert.equal(listId, 'name:*Agent Sessions*', 'the page route keeps its buffer id');
  const b = await Ed.agentSessions.show(listId);
  await until(() => frameList(Ed)?.rows.length === 3);
  assert.equal(frameList(Ed)!.rows[0].id, 'waiting');
  assert.match(b.text, /model-A/); assert.match(b.text, /remote/); assert.match(b.text, /Reported work/);
  await until(() => b.text.includes('hub-model-A'));
  hub.append('idle', { e: 'update', update: { sessionUpdate: 'config_option_update', configOptions: [{ id: 'chosen-model', category: 'model', currentValue: 'hub-model-B' }] } });
  await until(() => b.text.includes('hub-model-B'));
  const draws: unknown[] = [];
  const frame = Ed.makeFrame(null, { buffer: b, backend: { size: () => ({ cols: 120, rows: 20 }), draw: (m: unknown) => draws.push(m) } });
  Ed.display.redraw(frame); Ed.render(); assert.ok(JSON.stringify(draws).includes('Agents — '));
  // Exercise actual command/key dispatch, rather than calling the UI helper only.
  b.pt = Ed.lineStartB(b, 3); Ed.feedKey('RET'); await Ed.whenIdle();
  await until(() => Ed.E.current.id === 'name:*Agent: waiting*');
  assert.equal(hub.calls.filter(c => c.method === 'POST').length, 0, 'viewing never starts an agent');
  assert.match((await c.call('agent-session-open', ['o_report'])).error.report, /only reported to the hub; open its history from/, 'the hub has no transcript of a session it does not run');
  const start = await c.call('agent-session-start', [{ agent: 'stub', host: 'remote', cwd: '/work/demo' }]);
  assert.match(start.value, /^name:\*Agent: api_/);
  assert.deepEqual(hub.calls.find(c => c.path === '/v1/sessions' && c.method === 'POST')!.body, { agent: 'stub', host: 'remote', cwd: '/work/demo' });
  idle.acp.title = 'New activity'; hub.emit('session', idle);
  await until(() => b.text.includes('New activity'));
  hub.sessions.delete('idle'); for (const stream of hub.streams) stream.destroy();
  await until(() => !frameList(Ed)!.rows.some(r => r.id === 'idle'));
  t.diagnostic('Model frame displayed the live daemon list; RET opened the waiting session without a spawn.');
  await t.test('shared list fixture has bounded aligned cells, explicit exited expansion and incarnation-safe row actions',
    () => checkListRendering(hub, c, Ed));
});
async function checkListRendering(hub: FakeAgentHub, c: EditClient, Ed: ReturnType<typeof loadEdwin>) {
  // The incarnation the row at point stands for, as a steering action would take it.
  const atPoint = () => {
    const L = (globalThis as any).L, b = Ed.E.current; // any: the loaded Scheme core
    return Ed.agentSessions.target(L.call('agent-sessions--row-at', [L.call('agent-list', [b]), Ed.lineNoB(b, b.pt)])[0]);
  };
  const fixture = sessionsFixture();
  hub.sessions.clear(); hub.journals.clear(); hub.observed.clear();
  for (const session of fixture.sessions) Object.assign(hub.add(session.sid), session);
  for (const observed of fixture.observed) hub.observed.set(observed.id, observed);
  for (const stream of hub.streams) stream.destroy();
  (globalThis as any).L.evalText('(set! agent-sea? #f)');   // any: the loaded Scheme core; line 1 is the columns
  const id = await Ed.agentSessions.rpc('agent-sessions') as string, b = await Ed.agentSessions.show(id);
  const exitedLine = () => frameList(Ed)!.lines[frameList(Ed)!.groupLines[0] - 1] ?? '';
  await until(() => frameList(Ed)?.rows.length === 9 && /5 of 8/.test(exitedLine()));
  const initial = frameList(Ed)!, { lines } = initial;
  assert.deepEqual(initial.rows.map(r => r.id),
    ['needs-answer', 'o_reported', 'ready', 'api_14e7_live', 'finished-1', 'finished-2', 'finished-3', 'finished-4', 'finished-5']);
  assert.deepEqual(initial.groupLines, [7]); assert.equal(initial.expanded, false);
  assert.equal(initial.rows.find(r => r.id === 'o_reported')!.exited, false, 'a reported completed turn is not an ended session');
  assert.match(lines[6], /Ended — 5 of 8 shown \[e \/ TAB: show all\]/);
  const header = lines[1], at = (label: string) => header.indexOf(label);
  assert.match(header, /^AGENT +STATE +PROJECT +ACTIVITY +HOST +HARNESS +MODEL$/);
  for (const r of initial.rows) {
    for (const label of ['STATE', 'ACTIVITY', 'PROJECT', 'HOST', 'HARNESS', 'MODEL']) assert.equal(r.text.slice(at(label) - 2, at(label)), '  ', 'cells pad to one width per column');
    assert.equal(/^waiting for/.test(r.text.slice(at('STATE'))), r.waiting);
    assert.ok(!/[\r\t]/.test(r.text));
    assert.equal(r.text.slice(at('MODEL')).trim(), '', 'absent and reported literal unknown model names are blank');
  }
  const name = initial.rows.find(r => r.id === 'api_14e7_live')!.text.slice(0, at('STATE') - 2).trimEnd();
  assert.equal(name.length, 56); assert.ok(name.startsWith('A long activity summary') && name.endsWith('…'));
  assert.ok(!b.text.includes('unknown') && !b.text.includes('More detail.'));
  assert.equal(lines.length, initial.rows.length + 4, 'multiline activity cannot create physical session rows');
  b.pt = Ed.lineStartB(b, 7);
  assert.throws(() => Ed.agentSessions.selected(), /No agent session/);
  const detailReads = () => hub.calls.filter(call => /^\/v1\/sessions\/[^/?]+$/.test(call.path)).length;
  const before = detailReads(); Ed.feedKey('RET'); await Ed.whenIdle();
  assert.equal(Ed.E.current.id, id); assert.equal(detailReads(), before, 'RET on group never opens another session');
  Ed.feedKey('TAB'); await Ed.whenIdle();
  await until(() => frameList(Ed)!.expanded && frameList(Ed)!.rows.length === 12);
  assert.match(exitedLine(), /8 of 8/);
  const hidden = frameList(Ed)!.rows.find(r => r.id === 'finished-8')!;
  b.pt = Ed.lineStartB(b, hidden.line);
  assert.deepEqual({ ...atPoint() }, { sid: 'finished-8', epoch: 100 });
  Ed.feedKey('RET'); await Ed.whenIdle();
  await until(() => Ed.E.current.id === 'name:*Agent: finished-8*');
  assert.equal(Ed.E.current.meta.locals.agentSession.sid, 'finished-8');
  assert.equal(Ed.E.current.meta.locals.agentSession.epoch, 100);
  assert.equal(await Ed.agentSessions.show(id), b);
  assert.equal(await Ed.agentSessions.rpc('agent-sessions-toggle-exited'), id, 'phone hosts need no key dispatch to toggle');
  await until(() => /5 of 8/.test(exitedLine()));
  assert.ok(!frameList(Ed)!.rows.some(r => r.line === hidden.line));
  b.pt = b.text.length;
  assert.throws(() => Ed.agentSessions.selected(), /No agent session/, 'a formerly visible hidden-row line cannot target a different session');
  const longSid = 'alive_done_' + 'x'.repeat(50), live = hub.add(longSid);
  live.state = 'done'; live.alive = true; live.updatedAt = 1000;
  live.cwd = '/work/项目😀/' + 'x'.repeat(40); live.acp.title = '运行校验 e\u0301 😀 '.repeat(30);
  hub.emit('session', live);
  await until(() => frameList(Ed)!.rows.some(r => r.id === longSid) && b.text.includes('/work/项目😀/'));
  const redrawn = frameList(Ed)!, liveRow = redrawn.rows.find(r => r.id === longSid)!;
  assert.equal(liveRow.exited, false, 'a finished turn is not an exited process');
  assert.ok(liveRow.line < redrawn.groupLines[0]); assert.ok(liveRow.text.startsWith('运行校验'));
  const widthTo = (text: string, column: string) => Ed.display.strWidth(text.slice(0, text.indexOf(column)));
  for (const row of redrawn.rows.filter(r => r.text.includes('host-a')))
    assert.equal(widthTo(row.text, 'host-a'), widthTo(redrawn.lines[1], 'HOST'), 'wide and combining glyphs retain the same rendered column boundaries');
  b.pt = Ed.lineStartB(b, liveRow.line);
  assert.deepEqual({ ...atPoint() }, { sid: longSid, epoch: live.createdAt }, 'display truncation preserves the full action identity');
  b.pt = Ed.lineStartB(b, redrawn.groupLines[0]);
  assert.throws(() => Ed.agentSessions.selected(), /No agent session/, 'redraw group lines remain non-actionable');
  Ed.feedKey('e'); await Ed.whenIdle(); await until(() => frameList(Ed)!.expanded);
  assert.equal(frameList(Ed)!.rows.filter(r => r.exited).length, 8);
  const observed = fixture.observed[0];
  hub.observed.set(observed.id, { ...observed, endedAt: 1000, endReason: 'completed' });
  hub.emit('observed', hub.observed.get(observed.id)!);
  await until(() => /9 of 9/.test(exitedLine()));
  assert.ok(frameList(Ed)!.rows.find(r => r.id === observed.id)!.line > frameList(Ed)!.groupLines[0]);
}

test('configured shipped-source view refuses the protected file, not ordinary sources', async t => {
  const dir = makeDir();
  dir.cfg.agentHub = { url: 'http://127.0.0.1:1', tokenFile: path.join(EDWIN, 'server/image.mts') };
  fs.writeFileSync(dir.file, JSON.stringify(dir.cfg));
  const child = await startEdwind(dir), c = new EditClient(dir.cfg.socket);
  t.after(async () => { c.close(); await stopEdwind(child); fs.rmSync(dir.root, { recursive: true, force: true }); });
  await c.connect(); await c.hello();
  assert.ok((await c.form('(%edwin-source "src/editor-core.ts" 1 1)')).value?.startsWith('"1: '));
  const denied = await c.form('(%edwin-source "server/image.mts" 1 1)');
  assert.ok(denied.error?.report.includes('Private file: access refused') && denied.value === undefined);
});

test('configured notes parse and grep do not read protected names or existing aliases', async t => {
  const dir = makeDir(), tokenFile = path.join(dir.dirs.notes, 'private.md');
  const ordinary = { id: 'ordinary.md', file: path.join(dir.dirs.notes, 'ordinary.md') };
  const symlink = { id: 'link.md', file: path.join(dir.dirs.notes, 'link.md') };
  const hard = { id: 'hard.md', file: path.join(dir.dirs.notes, 'hard.md') };
  fs.writeFileSync(tokenFile, '# Fixture text\n');
  fs.writeFileSync(ordinary.file, '# Ordinary\n');
  fs.symlinkSync(tokenFile, symlink.file); fs.linkSync(tokenFile, hard.file);
  const auth = new AgentAuthority(dir.cfg, tokenFile, dir.file);
  const notes = new Notes({ cfg: dir.cfg, auth, L: {}, buffers: { byFile: () => null }, clients: [], log: console } as unknown as Server);
  notes.grammar = JSON.parse(fs.readFileSync(new URL('./fixtures/notes/golden/grammar.json', import.meta.url), 'utf8'));
  t.after(async () => { await notes.shutdown(); fs.rmSync(dir.root, { recursive: true, force: true }); });
  const files = [ordinary, { id: 'private.md', file: tokenFile }, symlink, hard];
  const [, ...refusals] = await notes.job({ t: 'parse', items: files });
  assert.deepEqual(refusals.map(r => r.skipped), ['error', 'error', 'error']);
  assert.deepEqual([...notes.files.keys()], [ordinary.id]);
  const grep = { t: 'grep' as const, files, source: 'Ordinary|Fixture', flags: '', excludeLinks: false, max: 10 };
  assert.deepEqual(notes.syncJob(grep).hits.map(hit => hit[0]), [ordinary.id]);
  assert.deepEqual((await notes.job(grep)).hits.map(hit => hit[0]), [ordinary.id]);
  // A search that nobody waits for any more must not answer the next one.
  notes.syncPort.postMessage({ ...grep, source: 'Nowhere', jobId: 0 });
  assert.deepEqual(notes.syncJob(grep).hits.map(hit => hit[0]), [ordinary.id]);
});

test('configured startup refuses storage aliases before any store write', async t => {
  for (const excluded of ['credential', 'config']) for (const kind of ['same path', 'symlink', 'hard link']) await t.test(`${excluded}: ${kind}`, async t => {
    const dir = makeDir(), storage = path.join(dir.dirs.state, 'storage.json');
    t.after(() => fs.rmSync(dir.root, { recursive: true, force: true }));
    const tokenFile = kind === 'same path' && excluded === 'credential' ? storage : path.join(dir.root, 'credential');
    if (kind === 'same path' && excluded === 'config') dir.file = storage;
    const canary = 'storage-collision-fixture';
    fs.writeFileSync(tokenFile, canary);
    dir.cfg.agentHub = { url: 'http://127.0.0.1:1', tokenFile };
    fs.writeFileSync(dir.file, JSON.stringify({ ...dir.cfg, host: canary }));
    const target = excluded === 'credential' ? tokenFile : dir.file, before = fs.readFileSync(target);
    if (kind === 'symlink') fs.symlinkSync(target, storage);
    if (kind === 'hard link') fs.linkSync(target, storage);
    let failure = '';
    try {
      const child = await startEdwind(dir, { env: { EDWIND_LOG: undefined } });
      await stopEdwind(child);
    } catch (e) { failure = String(e); }
    assert.ok(fs.readFileSync(target).equals(before), 'startup modified the excluded file');
    assert.ok(!failure.includes(canary), 'startup disclosed the excluded file contents');
    assert.match(failure, /edwind: storage\.json conflicts with a protected file/);
  });
});

test('configured startup names the missing token or config setting in one line', async t => {
  const dir = makeDir();
  t.after(() => fs.rmSync(dir.root, { recursive: true, force: true }));
  const missing = path.join(dir.root, 'missing');
  assert.throws(() => new AgentAuthority(dir.cfg, dir.file, missing), /^[^\n]*--config[^\n]*$/);
  dir.cfg.agentHub = { url: 'http://127.0.0.1:1', tokenFile: missing };
  fs.writeFileSync(dir.file, JSON.stringify(dir.cfg));
  await assert.rejects(async () => stopEdwind(await startEdwind(dir)), e =>
    /^edwind exited with 1: edwind: [^\r\n]*agentHub\.tokenFile[^\r\n]*\n?$/.test((e as Error).message));
});

function privateFiles(t: TestContext) {
  const dir = makeDir(), tokenFile = path.join(dir.root, 'token'), canary = 'private content fixture';
  t.after(() => fs.rmSync(dir.root, { recursive: true, force: true }));
  fs.writeFileSync(tokenFile, canary); // deliberately not a bearer token: no HTTP request
  dir.cfg.agentHub = { url: 'http://127.0.0.1:1', tokenFile };
  fs.writeFileSync(dir.file, JSON.stringify({ ...dir.cfg, host: canary }));
  const files = [tokenFile, dir.file].flatMap(file => {
    const leaf = path.join(dir.dirs.notes, path.basename(file));
    fs.symlinkSync(file, leaf); fs.linkSync(file, leaf + '-hard');
    return [file, leaf, leaf + '-hard'];
  });
  const before = files.map(file => fs.readFileSync(file));
  const unchanged = () => files.forEach((file, i) => assert.ok(fs.readFileSync(file).equals(before[i]), 'protected bytes changed'));
  return { dir, files, canary, unchanged };
}

test('configured virtual file keys work even when a notes path aliases the token', async t => {
  const { dir, files, canary, unchanged } = privateFiles(t);
  fs.symlinkSync(files[0], path.join(dir.dirs.notes, 'region'));
  const child = await startEdwind(dir), c = new EditClient(dir.cfg.socket);
  try {
    await c.connect(); await c.hello();
    const roundTrip = await c.form(`(begin (erase-buffer) (insert "virtual text") (write-region #f #f "region")
      (erase-buffer) (insert-file-contents "region") (write-file "copy") (erase-buffer) (insert-file-contents "copy") (buffer-string))`);
    assert.equal(roundTrip.value, '"virtual text"');
  } finally { c.close(); await stopEdwind(child); }
  assert.ok(!child.logs.includes(canary), 'daemon logged protected content');
  unchanged();
});

test('configured file guard follows token rotation rather than the old inode', async t => {
  const { dir, files: [tokenFile, , oldLink], canary } = privateFiles(t);
  const replacement = path.join(dir.root, 'replacement'), newLink = path.join(dir.root, 'new-link');
  const rotated = 'rotated private fixture';
  fs.writeFileSync(replacement, rotated);
  const child = await startEdwind(dir), c = new EditClient(dir.cfg.socket);
  try {
    await c.connect(); await c.hello();
    // Keep a link to the old inode so the test does not depend on inode reuse.
    fs.renameSync(replacement, tokenFile);
    fs.linkSync(tokenFile, newLink);
    const old = await c.open(oldLink), direct = await c.open(tokenFile), linked = await c.open(newLink);
    const refused = (reply: typeof direct) =>
      reply.error?.code === 'refused_path' && reply.error?.msg === 'Private file: access refused' && reply.text === null;
    assert.deepEqual({
      oldInodeReadable: old.text === canary,
      configuredPathRefused: refused(direct),
      newInodeAliasRefused: refused(linked),
    }, { oldInodeReadable: true, configuredPathRefused: true, newInodeAliasRefused: true });
  } finally { c.close(); await stopEdwind(child); }
  assert.ok(!child.logs.includes(rotated), 'daemon logged protected content');
});

test('configured opens and visits refuse both files and their existing links', async t => {
  const { dir, files, canary, unchanged } = privateFiles(t), ordinary = path.join(dir.root, 'ordinary');
  fs.writeFileSync(ordinary, 'disk text');
  const child = await startEdwind(dir), c = new EditClient(dir.cfg.socket);
  try {
    await c.connect(); await c.hello();
    assert.equal((await c.open(ordinary)).text, 'disk text');
    assert.equal((await c.call('visit-id', [ordinary])).value?.buf, ordinary);
    for (const file of files) {
      const replies = { open: await c.open(file), visit: await c.call('visit-id', [file]) };
      for (const [op, reply] of Object.entries(replies)) {
        const json = JSON.stringify(reply);
        assert.ok(!json.includes(canary), `${op} disclosed file content`);
        assert.ok(json.includes('Private file: access refused'), `${op} did not refuse ${file}`);
      }
    }
    // An unopened name has no buffer to save. Exercise the actual writer below.
    assert.equal((await c.request({ t: 'save', buf: files[0] })).code, 'no_buffer');
  } finally { c.close(); await stopEdwind(child); }
  assert.ok(!child.logs.includes(canary), 'daemon logged protected content');
  unchanged();
});

test('configured Buffers.save refuses both backing files and their existing links', t => {
  const { dir, files, canary, unchanged } = privateFiles(t), ordinary = path.join(dir.root, 'ordinary');
  // Edwin boots only once per process; do not share its runtime with the served-frame tests.
  const result = spawnSync(process.execPath, [...nodeFlags(), '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { loadConfig, makeLog, Server } from ${JSON.stringify(MAIN)};
    const [config, ordinary, ...files] = process.argv.slice(1), server = new Server(loadConfig(config), makeLog('info'));
    await server.start('metadata');
    try {
      const ordinaryBuffer = server.buffers.resolve(ordinary, true);
      await server.buffers.replaceText(ordinaryBuffer, 'saved\\n', { kind: 'server' });
      assert.equal((await server.buffers.save(ordinaryBuffer)).saved, true);
      for (const [i, file] of files.entries()) {
        const sb = server.buffers.create({ file, id: file, name: String(i), jid: 'writer-' + i, text: 'saved\\n' });
        await assert.rejects(server.buffers.save(sb), { code: 'refused_path', message: 'Private file: access refused' });
      }
    } finally { await server.stop(); }
  `, dir.file, ordinary, ...files], { encoding: 'utf8', env: edwindEnv(dir) });
  assert.ok(!(result.stdout + result.stderr).includes(canary), 'writer disclosed protected content');
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(ordinary, 'utf8'), 'saved\n');
  unchanged();
});

test('configured ordinary file I/O follows main', async t => {
  const dir = makeDir({ writablePaths: [] }), { config } = dir.dirs;
  const tokenFile = path.join(dir.root, 'bearer');
  fs.writeFileSync(tokenFile, 'not a valid bearer token'); // no remote I/O
  dir.cfg.agentHub = { url: 'http://127.0.0.1:1', tokenFile };
  fs.writeFileSync(dir.file, JSON.stringify(dir.cfg));
  const child = await startEdwind(dir, { env: { CREDENTIALS_DIRECTORY: undefined } }), c = new EditClient(dir.cfg.socket);
  t.after(async () => { c.close(); await stopEdwind(child, 'SIGKILL'); fs.rmSync(dir.root, { recursive: true, force: true }); });
  await c.connect(); await c.hello();

  const permissions = { skip: process.getuid?.() === 0 && 'root bypasses read permission' };
  await t.test('device opens are refused', async () => {
    const opened = await c.open('/dev/null');
    assert.equal(opened.text, null);
    assert.equal(opened.error?.code, 'refused_path');
    assert.match(opened.error?.msg, /not a regular file/);
  });
  await t.test('directory open reports the ordinary path and errno', async () => {
    const { error } = await c.open(config);
    assert.equal(error?.code, 'refused_path'); assert.equal(error?.msg, `${config}: EISDIR`);
  });
  await t.test('visit-id needs only metadata outside writable roots', permissions, async () => {
    const file = path.join(dir.root, 'unreadable'); fs.writeFileSync(file, Buffer.from([255]), { mode: 0 });
    assert.deepEqual((await c.call('visit-id', [file])).value, { buf: file, readOnly: 'outside the writable paths' });
  });
  await t.test('an empty write-only file saves without opening it for read', permissions, async () => {
    const file = path.join(config, 'empty');
    fs.writeFileSync(file, ''); assert.equal((await c.open(file)).text, '');
    fs.chmodSync(file, 0o200); assert.throws(() => fs.readFileSync(file), { code: 'EACCES' });
    assert.equal((await c.edit(file, 0, [[0, '', 'saved']])).t, 'ack');
    assert.equal((await c.request({ t: 'save', buf: file })).value?.saved, true);
    assert.equal(fs.statSync(file).mode & 0o777, 0o200);
    fs.chmodSync(file, 0o600); assert.equal(fs.readFileSync(file, 'utf8'), 'saved\n');
  });
  await t.test('FIFO open is refused without waiting for a writer', async () => {
    const fifo = path.join(config, 'pipe'); execFileSync('mkfifo', [fifo]);
    const opened = await c.open(fifo);
    assert.equal(opened.text, null);
    assert.equal(opened.error?.code, 'refused_path');
    assert.match(opened.error?.msg, /not a regular file/);
    assert.equal((await c.call('status')).t, 'result');
  });
  await t.test('ordinary open refuses a file over the read cap', async () => {
    const file = path.join(config, 'oversized');
    fs.writeFileSync(file, ''); fs.truncateSync(file, BIG + 1);
    const opened = await c.open(file);
    assert.equal(opened.text, null);
    assert.equal(opened.error?.code, 'refused_path');
    assert.match(opened.error?.msg, /32 MiB read limit/);
  });
});

test('credential path redaction leaves ordinary replica data and request identifiers intact', async t => {
  const dir = makeDir(), tokenFile = path.join(dir.root, 'bearer'), file = tokenFile + '-ordinary.txt';
  const text = `Reference to ${tokenFile}`, inserted = `\n${tokenFile}\n`;
  fs.writeFileSync(file, text);
  fs.writeFileSync(tokenFile, 'not a valid bearer token');
  dir.cfg.agentHub = { url: 'http://127.0.0.1:1', tokenFile };
  fs.writeFileSync(dir.file, JSON.stringify(dir.cfg));
  const child = await startEdwind(dir), c = new EditClient(dir.cfg.socket), frame = new EditClient(dir.cfg.socket, { kind: 'frame' });
  t.after(async () => { c.close(); frame.close(); await stopEdwind(child); fs.rmSync(dir.root, { recursive: true, force: true }); });
  await c.connect(); await c.hello();
  await frame.connect(); await frame.hello();
  assert.equal((await c.open(file)).text, text);
  frame.send({ t: 'open', buf: file, rid: 'frame-open' });
  const snap = await frame.next(m => m.t === 'snap');
  assert.equal(snap.text, text);
  assert.equal(snap.buf, file);
  assert.equal(snap.meta.file, file);
  assert.equal((await frame.next(m => m.t === 'opened')).buf, file);
  const ops: [number, string, string][] = [[text.length, '', inserted]];
  const ack = await c.edit(file, 0, ops);
  assert.equal(ack.buf, file);
  const edits = await frame.next(m => m.t === 'edits');
  assert.equal(edits.buf, file);
  assert.deepEqual(edits.ops, ops);
  const draft = (await c.call('agent-prompt-create', [{ text }])).value;
  assert.equal((await c.call('agent-prompt-preview', [draft])).value.blocks[0].text, text);

  c.send({ t: 'call', cmd: tokenFile, rid: tokenFile });
  const invalid = await c.next(m => m.t === 'error');
  assert.equal(invalid.rid, tokenFile);
  assert.match(invalid.msg, /unknown server command/);
  assert.ok(!invalid.msg.includes(tokenFile), 'protocol diagnostic must mask the credential path');
  const condition = await c.form(`(error ${JSON.stringify(text)})`);
  assert.ok(condition.error.report.includes('Reference to'), 'preserve diagnostic context');
  assert.ok(!JSON.stringify(condition.error).includes(tokenFile), 'Scheme diagnostic must mask the credential path');
});

test('AS-C8: API-echoed token is redacted from buffers, results and logs', async t => {
  const hub = await new FakeAgentHub().start(), dir = makeDir();
  const tokenFile = path.join(dir.root, 'private-token'); fs.writeFileSync(tokenFile, hub.token, { mode: 0o600 });
  dir.cfg.agentHub = { url: hub.url, tokenFile, steer: true }; fs.writeFileSync(dir.file, JSON.stringify(dir.cfg));
  hub.add('safe').acp.title = hub.token;
  const child = await startEdwind(dir), c = new EditClient(dir.cfg.socket); await c.connect(); await c.hello();
  t.after(async () => { c.close(); await stopEdwind(child); await hub.stop(); fs.rmSync(dir.root, { recursive: true, force: true }); });
  await c.call('agent-sessions');
  assert.ok(!JSON.stringify(await rowsOf(c)).includes(hub.token));
  hub.refusal = { status: 403, body: { error: 'echo ' + hub.token } };
  const r = await c.call('agent-session-cancel', ['safe', { epoch: hub.sessions.get('safe')!.createdAt }]); assert.ok(!JSON.stringify(r).includes(hub.token)); assert.match(r.error.report, /redacted/);
  assert.ok(!child.logs.includes(hub.token));
});

test('ordinary recovery preserves agent-looking buffer names without agentHub', async t => {
  const dir = makeDir(), id = 'name:*Agent Prompt: ordinary*';
  let child = await startEdwind(dir), c = new EditClient(dir.cfg.socket);
  t.after(async () => { c.close(); await stopEdwind(child); fs.rmSync(dir.root, { recursive: true, force: true }); });
  await c.connect(); await c.hello(); await c.open(id, { create: true }); await c.edit(id, 0, [[0, '', 'kept']]);
  c.close(); await stopEdwind(child);
  child = await startEdwind(dir); c = new EditClient(dir.cfg.socket);
  await c.connect(); await c.hello();
  assert.equal((await c.open(id)).text, 'kept');
});

for (const enabled of [false, true]) test(`feature activation: malformed retained store, hub ${enabled ? 'on' : 'off'}`, async t => {
  const dir = makeDir(), store = path.join(dir.dirs.state, 'agent-prompts'), trace = path.join(dir.root, 'access');
  fs.mkdirSync(store, { mode: 0o750 });
  for (const file of ['draft.json', 'named.json']) fs.writeFileSync(path.join(store, file), '{');
  const preload = path.join(dir.root, 'trace.cjs');
  fs.writeFileSync(preload, `
    const fs = require('node:fs'), store = ${JSON.stringify(store)}, trace = ${JSON.stringify(trace)};
    for (const name of ['openSync','readFileSync','readdirSync','mkdirSync','chmodSync','statSync','lstatSync','existsSync','renameSync','writeFileSync']) {
      const original = fs[name];
      fs[name] = function(p, ...rest) {
        if (p === store || typeof p === 'string' && p.startsWith(store + '/')) fs.appendFileSync(trace, name + '\\n');
        return original.call(this, p, ...rest);
      };
    }
  `);
  if (enabled) {
    const hub = await new FakeAgentHub().start(); t.after(() => hub.stop());
    const tokenFile = path.join(dir.root, 'token'); fs.writeFileSync(tokenFile, hub.token);
    dir.cfg.agentHub = { url: hub.url, tokenFile }; fs.writeFileSync(dir.file, JSON.stringify(dir.cfg));
  } else {
    fs.writeFileSync(path.join(dir.dirs.state, 'index.json'), JSON.stringify({ buffers: [{ id: 'name:*Agent Prompt: draft*', jid: 'decaf', file: path.join(store, 'draft.md') }] }));
  }
  const child = await startEdwind(dir, { nodeArgs: ['--require', preload] }), c = new EditClient(dir.cfg.socket);
  t.after(async () => { c.close(); await stopEdwind(child); fs.rmSync(dir.root, { recursive: true, force: true }); });
  await c.connect(); await c.hello();
  if (enabled) {
    assert.deepEqual((await c.call('agent-prompt-drafts')).value, []);
    assert.deepEqual((await c.call('agent-prompt-list')).value, []);
  } else {
    assert.equal(fs.existsSync(trace), false, 'the disabled feature must not touch its store');
    assert.equal((await c.call('agent-sessions')).t, 'error');
    const file = path.join(dir.dirs.notes, 'ordinary.md'); fs.writeFileSync(file, 'ordinary');
    const opened = await c.open(file);
    assert.equal((await c.open(file, { since: opened.ver! })).meta, null, 'ordinary history replay sends no metadata message');
  }
});

test('AS-C1: a non-object API error is reported and does not hang the daemon', async t => {
  const hub = await new FakeAgentHub().start(), dir = makeDir(), tokenFile = path.join(dir.root, 'token');
  fs.writeFileSync(tokenFile, hub.token); hub.add('safe');
  dir.cfg.agentHub = { url: hub.url, tokenFile }; fs.writeFileSync(dir.file, JSON.stringify(dir.cfg));
  const child = await startEdwind(dir), c = new EditClient(dir.cfg.socket); await c.connect(); await c.hello();
  t.after(async () => { c.close(); await stopEdwind(child); await hub.stop(); fs.rmSync(dir.root, { recursive: true, force: true }); });
  hub.refusal = { status: 503, body: null };
  assert.match((await c.call('agent-session-info')).error.report, /503/);
  hub.refusal = null; assert.equal((await c.call('agent-session-info')).value.host, 'test');
});

test('AS-C2: a stale HTTP fallback cannot overwrite a partially received SSE snapshot', async t => {
  const hub = await new FakeAgentHub().start(), dir = makeDir(), tokenFile = path.join(dir.root, 'token');
  fs.writeFileSync(tokenFile, hub.token); hub.add('obsolete');
  dir.cfg.agentHub = { url: hub.url, tokenFile }; fs.writeFileSync(dir.file, JSON.stringify(dir.cfg));
  const streamStarted = Promise.withResolvers<void>(), listStarted = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const handle = hub.handle.bind(hub);
  hub.handle = async (req, res) => {
    if (req.url === '/v1/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' }); hub.streams.add(res);
      res.on('close', () => hub.streams.delete(res));
      res.write('event: hub\ndata: {"status":"up"}\n\n'); streamStarted.resolve(); return;
    }
    if (req.url === '/v1/sessions' && req.method === 'GET') {
      const stale = JSON.stringify({ sessions: [...hub.sessions.values()] });
      listStarted.resolve(); await release.promise;
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(stale); return;
    }
    await handle(req, res);
  };
  const child = await startEdwind(dir), c = new EditClient(dir.cfg.socket); await c.connect(); await c.hello();
  t.after(async () => { release.resolve(); c.close(); await stopEdwind(child); await hub.stop(); fs.rmSync(dir.root, { recursive: true, force: true }); });
  await streamStarted.promise;
  const listing = c.call('agent-sessions'); await listStarted.promise;
  hub.sessions.delete('obsolete'); hub.add('current');
  await untilRows(c, 'current'); release.resolve();
  assert.equal((await listing).value, ROWS);
  const text = JSON.stringify(await rowsOf(c));
  assert.ok(text.includes('current')); assert.ok(!text.includes('obsolete'));
});

test('a stream that comes back keeps the list and an open transcript as they were until its snapshot is whole', async t => {
  const { hub, c } = await reviewFixture(t, stub => { stub.add('stays'); stub.add('ends'); });
  await c.call('agent-sessions'); await untilRows(c, 'connected');
  const id = (await c.call('agent-session-open', ['stays'])).value as string, seen = async () => [(await rowsOf(c)).rows.map(r => r.sid).sort().join(), (await c.open(id)).meta!.locals.agentState.state];
  const streams: http.ServerResponse[] = [], handle = hub.handle.bind(hub), ends = JSON.stringify(hub.sessions.get('ends')), late = Promise.withResolvers<void>();
  let asked = false;
  hub.handle = async (req, res) => {
    if (req.url === '/v1/sessions/ends') { asked = true; await late.promise; res.writeHead(200, { 'content-type': 'application/json' }); res.end(ends); return; }
    if (req.url !== '/v1/stream') return handle(req, res);
    res.writeHead(200, { 'content-type': 'text/event-stream' }); hub.streams.add(res); res.on('close', () => hub.streams.delete(res));
    res.write('event: hub\ndata: {"status":"up"}\n\n'); streams.push(res);
  };
  const cut = () => { for (const res of hub.streams) res.destroy(); };
  hub.sessions.delete('ends'); cut(); await until(() => streams.length === 1); await sleep(200);
  assert.deepEqual(await seen(), ['ends,stays', 'idle']);
  await c.call('agent-sessions'); assert.deepEqual(await seen(), ['ends,stays', 'idle'], 'also when it is asked for meanwhile');
  // Nor does one that is cut off before its end leave less than was known.
  cut(); await until(() => streams.length === 2); assert.deepEqual(await seen(), ['ends,stays', 'idle']);
  const opening = c.call('agent-session-open', ['ends']); await until(() => asked);
  streams[1].write(`event: session\ndata: ${JSON.stringify(hub.sessions.get('stays'))}\n\nevent: ready\ndata: {}\n\n`);
  await untilRows(c, 'connected'); assert.deepEqual(await seen(), ['stays', 'idle']);
  // Nor does its record, read before that end, bring back an agent that is gone.
  late.resolve(); assert.match(JSON.stringify(await opening), /was removed/); assert.deepEqual(await seen(), ['stays', 'idle']);
});

test('a hub that restarts leaves the sessions known in the list, marked as offline, until it says which it still has', async t => {
  const { hub, c } = await reviewFixture(t, stub => { stub.add('stays').state = 'running'; stub.add('ends'); stub.report('told', { title: 'Reported' }); });
  await c.call('agent-sessions'); await untilRows(c, 'connected');
  const id = (await c.call('agent-session-open', ['stays'])).value as string;
  const seen = async () => (await rowsOf(c)).rows.map(r => `${r.sid ?? r.observedId} ${r.state}`).sort().join();
  const state = async () => (await c.open(id)).meta!.locals.agentState;
  const shows = async (rows: string) => { for (let i = 0; i < 300 && await seen() !== rows; i++) await sleep(10); assert.equal(await seen(), rows); };
  const before = await seen(), { epoch } = await state(), told = before.split(',').find(r => r.startsWith('told'))!;
  assert.equal(before, ['ends idle', 'stays running', told].sort().join());
  hub.emit('hub', { status: 'down' });
  await shows(['ends offline', 'stays offline', told].sort().join());
  assert.equal((await rowsOf(c)).status, 'hub down');
  assert.deepEqual([(await state()).state, (await state()).epoch, (await state()).steerable], ['offline', epoch, false]);
  // It is back without one of them, and names the other only later.
  const stays = hub.sessions.get('stays')!; hub.sessions.delete('ends');
  hub.emit('hub', { status: 'up' });
  await shows(['stays offline', told].sort().join());
  hub.emit('session', stays);
  await shows(['stays running', told].sort().join());
  assert.equal((await state()).state, 'running');
  // The hub says ready only at the start of a stream; the agent can be steered again all the same.
  await untilRows(c, 'connected'); assert.equal((await state()).steerable, true);
  // An answer from before it went down once more says nothing about what it has now.
  const handle = hub.handle.bind(hub), first = Promise.withResolvers<void>(), old = JSON.stringify({ sessions: [stays] });
  let asked = 0;
  hub.add('later'); hub.emit('session', hub.sessions.get('later')!);
  await shows(['later idle', 'stays running', told].sort().join());
  hub.handle = async (req, res) => {
    if (req.url !== '/v1/sessions' || asked++) return handle(req, res);
    await first.promise; res.writeHead(200, { 'content-type': 'application/json' }); res.end(old);
  };
  hub.emit('hub', { status: 'down' }); hub.emit('hub', { status: 'up' });
  for (let i = 0; i < 300 && !asked; i++) await sleep(10);
  hub.emit('hub', { status: 'down' }); await untilRows(c, 'hub down');
  const second = Promise.withResolvers<void>();
  const next = hub.handle; hub.handle = async (req, res) => { if (req.url === '/v1/sessions') await second.promise; return next(req, res); };
  hub.emit('hub', { status: 'up' }); await untilRows(c, 'hub up');
  first.resolve(); await sleep(200);
  assert.equal((await rowsOf(c)).status, 'hub up'); await shows(['later offline', 'stays offline', told].sort().join());
  hub.sessions.delete('later'); hub.emit('session', stays); second.resolve();
  await untilRows(c, 'connected'); await shows(['stays running', told].sort().join());
  hub.handle = handle;
  // Nor does a new stream forget them while the hub behind it is down.
  hub.handle = async (req, res) => {
    if (req.url !== '/v1/stream') return handle(req, res);
    res.writeHead(200, { 'content-type': 'text/event-stream' }); hub.streams.add(res); res.on('close', () => hub.streams.delete(res));
    res.write('event: hub\ndata: {"status":"down"}\n\nevent: ready\ndata: {}\n\n');
  };
  for (const res of hub.streams) res.destroy();
  await untilRows(c, 'hub down');
  await shows('stays offline');
  hub.handle = handle;
  for (const res of hub.streams) res.destroy();
  await shows(['stays running', told].sort().join());
});

test('a hub that restarts does not announce again what an agent waited for before', async t => {
  const { hub, c } = await reviewFixture(t), handle = hub.handle.bind(hub);
  const announced = () => c.next(m => m.t === 'msg' && !!m.text?.includes('awaits permission')), again = async () => { hub.emit('session', asks); hub.append('marker', { e: 'permission', toolCall: { title: 'Next' } }); return (await announced()).text; };
  await c.call('agent-sessions'); await untilRows(c, 'connected');
  const asks = hub.add('asks'); hub.add('marker'); hub.append('asks', { e: 'permission', toolCall: { title: 'First' } });
  assert.match((await announced()).text, /Agent asks awaits/);
  // The hub tells which sessions it has before it names them in the stream.
  hub.emit('hub', { status: 'down' }); await untilRows(c, 'hub down');
  hub.emit('hub', { status: 'up' }); await untilRows(c, 'connected');
  assert.match(await again(), /Agent marker awaits/);
  // And a stream can begin, and be ready, while the hub is down.
  hub.handle = async (req, res) => {
    if (req.url !== '/v1/stream') return handle(req, res);
    res.writeHead(200, { 'content-type': 'text/event-stream' }); hub.streams.add(res); res.on('close', () => hub.streams.delete(res));
    res.write('event: hub\ndata: {"status":"down"}\n\nevent: ready\ndata: {}\n\n');
  };
  for (const res of hub.streams) res.destroy();
  await untilRows(c, 'hub down');
  assert.match(await again(), /Agent marker awaits/);
  // Closing the agent's transcript does not answer it.
  hub.handle = handle; for (const res of hub.streams) res.destroy();
  await untilRows(c, 'connected');
  await c.call('agent-session-open', ['asks']); await c.call('kill-buffer', ['name:*Agent: asks*']);
  assert.match(await again(), /Agent marker awaits/);
});

test('AS-C2/C3: lower-head replacement incarnation wins over in-flight old transcript and model reads', async t => {
  const hub = await new FakeAgentHub().start(), dir = makeDir(), tokenFile = path.join(dir.root, 'token');
  fs.writeFileSync(tokenFile, hub.token);
  const old = hub.add('epoch', [
    { seq: 1, e: 'session', configOptions: [{ id: 'model', currentValue: 'old-model' }] },
    { seq: 2, e: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'obsolete transcript' } } }
  ]);
  dir.cfg.agentHub = { url: hub.url, tokenFile }; fs.writeFileSync(dir.file, JSON.stringify(dir.cfg));
  const release = Promise.withResolvers<void>(); let held = 0;
  const handle = hub.handle.bind(hub);
  hub.handle = async (req, res) => {
    if (req.url?.startsWith('/v1/sessions/epoch/events?') && hub.sessions.get('epoch') === old) {
      const body = JSON.stringify({ sid: 'epoch', epoch: old.createdAt, head: 2, from: 1, reset: false, truncated: false, events: hub.journals.get('epoch') });
      held++; await release.promise;
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(body); return;
    }
    await handle(req, res);
  };
  const child = await startEdwind(dir), c = new EditClient(dir.cfg.socket); await c.connect(); await c.hello();
  t.after(async () => { release.resolve(); c.close(); await stopEdwind(child); await hub.stop(); fs.rmSync(dir.root, { recursive: true, force: true }); });
  await c.call('agent-sessions');
  const opening = c.call('agent-session-open', ['epoch']); await until(() => held >= 2);
  const current = hub.add('epoch', [
    { seq: 1, e: 'session', configOptions: [{ id: 'model', currentValue: 'current-model' }] },
    { seq: 2, e: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'current incarnation' } } }
  ]);
  current.createdAt = old.createdAt + 1; current.acp.title = 'Replacement'; hub.emit('session', current);
  await untilRows(c, 'Replacement'); release.resolve();
  const transcript = (await c.open((await opening).value)).text!;
  assert.ok(transcript.includes('current incarnation')); assert.ok(!transcript.includes('obsolete transcript'));
  const list = await untilRows(c, 'current-model');
  assert.ok(!list.includes('old-model'));
});

test('AS-C3: an old detail reply cannot replace a newer stream incarnation while opening', async t => {
  const hub = await new FakeAgentHub().start(), dir = makeDir(), tokenFile = path.join(dir.root, 'token');
  fs.writeFileSync(tokenFile, hub.token); const old = hub.add('detail');
  dir.cfg.agentHub = { url: hub.url, tokenFile }; fs.writeFileSync(dir.file, JSON.stringify(dir.cfg));
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), handle = hub.handle.bind(hub);
  hub.handle = async (req, res) => {
    if (req.url === '/v1/sessions/detail') {
      const body = JSON.stringify(old); entered.resolve(); await release.promise;
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(body); return;
    }
    await handle(req, res);
  };
  const child = await startEdwind(dir), c = new EditClient(dir.cfg.socket); await c.connect(); await c.hello();
  t.after(async () => { release.resolve(); c.close(); await stopEdwind(child); await hub.stop(); fs.rmSync(dir.root, { recursive: true, force: true }); });
  await c.call('agent-sessions');
  const opening = c.call('agent-session-open', ['detail']); await entered.promise;
  const current = hub.add('detail', [{ seq: 1, e: 'prompt', prompt: [{ type: 'text', text: 'new detail incarnation' }] }]);
  current.createdAt = old.createdAt + 1; current.acp.title = 'Detail replacement'; hub.emit('session', current);
  await untilRows(c, 'Detail replacement'); release.resolve();
  const opened = await Promise.race([opening, sleep(2000).then(() => { throw new Error('Opening stuck on stale detail epoch'); })]);
  assert.ok((await c.open(opened.value)).text!.includes('new detail incarnation'));
});

test('host state exposes redacted journal controls and full requests; summary-only changes publish metadata without edits', async t => {
  const hub = await new FakeAgentHub().start(), dir = makeDir(), tokenFile = path.join(dir.root, 'token');
  fs.writeFileSync(tokenFile, hub.token, { mode: 0o600 });
  dir.cfg.agentHub = { url: hub.url, tokenFile, steer: true }; fs.writeFileSync(dir.file, JSON.stringify(dir.cfg));
  const session = hub.add('host_state');
  const modes = { currentModeId: 'ask', availableModes: [{ id: 'ask', name: 'Ask' }, { id: 'auto', name: 'Automatic' }] };
  const configOptions = [{ id: 'model', type: 'select', currentValue: 'small', options: [{ value: 'small', name: 'Small' }, { value: 'large', name: 'Large' }], description: hub.token }];
  const schema = { type: 'object', required: ['count'], properties: { count: { type: 'number' }, labels: { type: 'array', items: { type: 'string' } } } };
  const url = 'https://approval.example.invalid/full/path?request=visible';
  hub.append('host_state', { e: 'session', modes, configOptions });
  const usage = { size: 4096, used: 512, note: hub.token }, sessionInfo = { title: 'Host control metadata ' + hub.token };
  hub.append('host_state', { e: 'update', update: { sessionUpdate: 'usage_update', ...usage } });
  hub.append('host_state', { e: 'update', update: { sessionUpdate: 'session_info_update', ...sessionInfo } });
  const permission = hub.append('host_state', { e: 'permission', toolCall: { title: 'Read source', locations: [{ path: 'source.ts', line: 12 }] }, options: [{ optionId: 'once', name: 'Allow ' + hub.token, kind: 'allow_once' }] });
  const form = hub.append('host_state', { e: 'elicitation', request: { message: 'Supply form', requestedSchema: schema } });
  const linked = hub.append('host_state', { e: 'elicitation', request: { message: 'External approval ' + hub.token, mode: 'url', url, elicitationId: 'approval-1' } });
  const child = await startEdwind(dir), c = new EditClient(dir.cfg.socket); await c.connect(); await c.hello();
  t.after(async () => { c.close(); await stopEdwind(child); await hub.stop(); fs.rmSync(dir.root, { recursive: true, force: true }); });
  const result = await c.call('agent-session-state', ['host_state']); assert.equal(result.error, undefined);
  const state = result.value, id = state.bufferId, opened = await c.open(id);
  assert.equal(id, 'name:*Agent: host_state*'); assert.equal(state.sid, 'host_state'); assert.equal(state.epoch, session.createdAt);
  assert.equal(state.state, 'idle'); assert.equal(state.modeId, 'ask'); assert.deepEqual(state.modes, modes);
  assert.deepEqual(state.configOptions, [{ ...configOptions[0], description: '[redacted]' }]);
  assert.deepEqual(state.usage, { ...usage, note: '[redacted]' });
  assert.deepEqual(state.sessionInfo, { title: 'Host control metadata [redacted]' });
  assert.deepEqual(opened.meta!.locals.agentSession.usage, state.usage);
  assert.deepEqual(opened.meta!.locals.agentSession.sessionInfo, state.sessionInfo);
  assert.ok(!opened.text!.includes('Host control metadata') && !opened.text!.includes('"used"'), 'control updates do not become conversation text');
  assert.equal(state.pending.length, 3);
  const shownPermission = state.pending.find((p: { req: number }) => p.req === permission.seq);
  assert.equal(shownPermission.kind, 'permission'); assert.equal(shownPermission.epoch, session.createdAt);
  assert.deepEqual(shownPermission.toolCall, permission.toolCall);
  assert.deepEqual(shownPermission.options, [{ optionId: 'once', name: 'Allow [redacted]', kind: 'allow_once' }]);
  assert.deepEqual(state.pending.find((p: { req: number }) => p.req === form.seq).request, form.request);
  assert.deepEqual(state.pending.find((p: { req: number }) => p.req === linked.seq).request, { ...linked.request, message: 'External approval [redacted]' });
  assert.deepEqual(opened.meta!.locals.agentState, state);
  assert.ok(!JSON.stringify({ result, opened }).includes(hub.token), 'state results, text and metadata share the token-redaction path');
  session.state = 'running'; hub.emit('session', session);
  const running = await c.next(m => m.t === 'meta' && m.buf === id && m.locals?.agentState?.state === 'running');
  assert.equal(running.ver, opened.ver); assert.equal(running.locals.agentState.steerable, true);
  assert.deepEqual(running.locals.agentState.pending, state.pending);
  for (const stream of hub.streams) stream.destroy();
  const offline = await c.next(m => m.t === 'meta' && m.buf === id && m.locals?.agentState?.connection.startsWith('offline'));
  assert.equal(offline.ver, opened.ver); assert.equal(offline.locals.agentState.steerable, false);
  const online = await c.next(m => m.t === 'meta' && m.buf === id && m.locals?.agentState?.connection === 'connected');
  assert.equal(online.ver, opened.ver); assert.equal(online.locals.agentState.steerable, true);
  hub.sessions.delete('host_state'); hub.emit('gone', { sid: 'host_state', epoch: session.createdAt });
  const removed = await c.next(m => m.t === 'meta' && m.buf === id && m.locals?.agentState?.state === 'removed' && m.locals.agentState.connection === 'connected');
  assert.equal(removed.ver, opened.ver);
  assert.deepEqual(removed.locals.agentState, { ...state, epoch: null, state: 'removed', steerable: false, connection: 'connected', modeId: null, modes: null, configOptions: null, usage: null, sessionInfo: null, pending: [] });
  assert.deepEqual(removed.locals.agentSession.pending, []); assert.equal(removed.locals.agentSession.configOptions, null);
  assert.equal(removed.locals.agentSession.usage, null); assert.equal(removed.locals.agentSession.sessionInfo, null);
  assert.deepEqual((await c.call('agent-session-state', ['host_state'])).value, removed.locals.agentState);
  assert.ok(!c.queue.some(m => m.t === 'edits' && m.buf === id), 'state, connection and removal do not enter the transcript sequencer');
});

test('host answers require the exact request kind and epoch, accept only offered permission options, and preserve hub errors without retries', async t => {
  const hub = await new FakeAgentHub().start(), dir = makeDir(), tokenFile = path.join(dir.root, 'token');
  fs.writeFileSync(tokenFile, hub.token, { mode: 0o600 });
  dir.cfg.agentHub = { url: hub.url, tokenFile, steer: true }; fs.writeFileSync(dir.file, JSON.stringify(dir.cfg));
  const session = hub.add('host_answers');
  const permission = hub.append('host_answers', { e: 'permission', toolCall: { title: 'Read source' }, options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }] });
  const elicitation = hub.append('host_answers', { e: 'elicitation', request: { message: 'Supply form', requestedSchema: { type: 'object', properties: { count: { type: 'number' } } } } });
  const child = await startEdwind(dir), c = new EditClient(dir.cfg.socket); await c.connect(); await c.hello();
  t.after(async () => { c.close(); await stopEdwind(child); await hub.stop(); fs.rmSync(dir.root, { recursive: true, force: true }); });
  const state = (await c.call('agent-session-state', ['host_answers'])).value;
  const shown = state.pending.find((p: { req: number }) => p.req === permission.seq);
  const answer = { req: shown.req, epoch: shown.epoch, requestKey: shown.requestKey, outcome: { outcome: 'selected', optionId: 'once' } };
  assert.equal(shown.epoch, session.createdAt);
  for (const body of [{ ...answer, req: undefined }, { ...answer, req: '1' }]) {
    assert.match((await c.call('agent-session-permission', ['host_answers', body])).error.report, /exact.*request id/i);
  }
  for (const epoch of [undefined, String(session.createdAt), session.createdAt - 1]) {
    assert.match((await c.call('agent-session-permission', ['host_answers', { ...answer, epoch }])).error.report, /stale/i);
  }
  for (const req of [permission.seq + 100, elicitation.seq]) {
    assert.match((await c.call('agent-session-permission', ['host_answers', { ...answer, req }])).error.report, /already|resolved/i);
  }
  for (const outcome of [{ outcome: 'selected', optionId: 'not-offered' }, { outcome: 'allow' }]) {
    assert.match((await c.call('agent-session-permission', ['host_answers', { ...answer, outcome }])).error.report, /offered/i);
  }
  assert.equal(hub.calls.filter(call => call.method === 'POST').length, 0, 'invalid captures never reach a mutation route');
  assert.equal((await c.call('agent-session-permission', ['host_answers', answer])).error, undefined);
  const sent = hub.calls.filter(call => call.path.endsWith('/permission'));
  assert.equal(sent.length, 1); assert.deepEqual(sent[0].body, { req: answer.req, epoch: answer.epoch, outcome: answer.outcome });
  assert.match((await c.call('agent-session-permission', ['host_answers', answer])).error.report, /already|resolved/i);
  const form = state.pending.find((p: { req: number }) => p.req === elicitation.seq);
  const response = { req: form.req, epoch: form.epoch, requestKey: form.requestKey, response: { action: 'accept', content: { count: 2.5 } } };
  assert.match((await c.call('agent-session-elicitation', ['host_answers', { ...response, req: permission.seq }])).error.report, /already|resolved/i);
  assert.equal((await c.call('agent-session-elicitation', ['host_answers', response])).error, undefined);
  assert.match((await c.call('agent-session-elicitation', ['host_answers', response])).error.report, /already|resolved/i);
  const next = hub.append('host_answers', { e: 'permission', options: [{ optionId: 'no', name: 'Reject once', kind: 'reject_once' }] });
  assert.match((await c.call('agent-session-permission', ['host_answers', answer])).error.report, /already|resolved/i);
  const handle = hub.handle.bind(hub); let attempts = 0;
  hub.handle = async (req, res) => {
    if (req.method === 'POST' && req.url === '/v1/sessions/host_answers/permission') {
      attempts++; req.resume();
      res.writeHead(409, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'competing answer ' + hub.token, code: 'already_resolved' })); return;
    }
    await handle(req, res);
  };
  const detail = (await c.call('agent-session-request', ['host_answers', next.seq, session.createdAt])).value;
  const refused = await c.call('agent-session-permission', ['host_answers', { req: next.seq, epoch: session.createdAt, requestKey: detail.requestKey, outcome: { outcome: 'cancelled' } }]);
  assert.match(refused.error.report, /409.*already_resolved.*competing answer \[redacted\]/);
  assert.equal(attempts, 1); assert.ok(!JSON.stringify(refused).includes(hub.token));
});

for (const kind of ['permission', 'elicitation'] as const) {
  test(`same-epoch request reuse: a ${kind} answer is bound to the displayed content`, async t => {
    const { hub, c } = await reviewFixture(t), sid = 'request_reset', session = hub.add(sid);
    const question = (path: string) => kind === 'permission'
      ? { toolCall: { title: 'Read file', rawInput: { path } }, options: [{ optionId: 'once', name: 'Allow once' }] }
      : { request: { mode: 'url', message: 'Confirm request', url: `https://service.example.invalid${path}` } };
    const first = hub.append(sid, { e: kind, ...question('/old') });
    hub.append(sid, { e: 'turn_end', stopReason: 'end_turn' });
    const details = [sid, first.seq, session.createdAt], shown = (await c.call('agent-session-request', details)).value;
    const body = { req: shown.req, epoch: shown.epoch, ...(kind === 'permission' ? { outcome: { outcome: 'selected', optionId: 'once' } } : { response: { action: 'accept' } }) };
    // Rewind the journal under the same session, reusing even the title, timestamp and offered choice.
    hub.journals.set(sid, [{ ...first, ...question('/new') }]);
    session.acp.headSeq = first.seq; session.updatedAt++; hub.emit('session', session);
    const stale = await c.call('agent-session-' + kind, [sid, { ...body, requestKey: shown.requestKey }]);
    assert.match(stale.error?.report || '', /request.*changed/i);
    const missing = await c.call('agent-session-' + kind, [sid, body]);
    assert.ok(missing.error, 'a request reference without its content identity must not act');
    assert.equal(hub.calls.filter(call => call.method === 'POST').length, 0);
    const fresh = (await c.call('agent-session-request', details)).value;
    assert.notEqual(fresh.requestKey, shown.requestKey);
    // The summary and the daemon's cached replay may still look current after an unobserved reset.
    hub.journals.set(sid, [{ ...first, ...question('/different-but-same-head') }]);
    const cached = await c.call('agent-session-' + kind, [sid, { ...body, requestKey: fresh.requestKey }]);
    assert.match(cached.error?.report || '', /request.*changed/i);
    assert.equal(hub.calls.filter(call => call.method === 'POST').length, 0);
    hub.journals.set(sid, [{ ...first, ...question('/new') }]);
    assert.equal((await c.call('agent-session-' + kind, [sid, { ...body, requestKey: fresh.requestKey }])).error, undefined);
    assert.deepEqual(hub.calls.find(call => call.method === 'POST')!.body, body, 'the Edwin content identity stays local');
  });
}

test('a summary-only incarnation reset immediately clears stale controls while its new journal replay is in flight', async t => {
  const hub = await new FakeAgentHub().start(), dir = makeDir(), tokenFile = path.join(dir.root, 'token');
  fs.writeFileSync(tokenFile, hub.token, { mode: 0o600 });
  dir.cfg.agentHub = { url: hub.url, tokenFile, steer: true }; fs.writeFileSync(dir.file, JSON.stringify(dir.cfg));
  const old = hub.add('host_epoch');
  hub.append('host_epoch', { e: 'session', modes: { currentModeId: 'auto', availableModes: [{ id: 'auto', name: 'Automatic' }] }, configOptions: [{ id: 'model', currentValue: 'old' }] });
  hub.append('host_epoch', { e: 'update', update: { sessionUpdate: 'usage_update', size: 100, used: 20 } });
  hub.append('host_epoch', { e: 'update', update: { sessionUpdate: 'session_info_update', title: 'Old title' } });
  const request = hub.append('host_epoch', { e: 'permission', options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }] });
  const child = await startEdwind(dir), c = new EditClient(dir.cfg.socket); await c.connect(); await c.hello();
  const release = Promise.withResolvers<void>();
  t.after(async () => { release.resolve(); c.close(); await stopEdwind(child); await hub.stop(); fs.rmSync(dir.root, { recursive: true, force: true }); });
  const state = (await c.call('agent-session-state', ['host_epoch'])).value, opened = await c.open(state.bufferId);
  assert.equal(state.pending[0].req, request.seq); assert.equal(state.modeId, 'auto');
  assert.deepEqual(state.usage, { size: 100, used: 20 }); assert.deepEqual(state.sessionInfo, { title: 'Old title' });
  const replacement = { ...old, createdAt: old.createdAt + 1, acp: { ...old.acp, pending: [], headSeq: 1 } };
  const entered = Promise.withResolvers<void>(), handle = hub.handle.bind(hub);
  hub.handle = async (req, res) => {
    if (req.url?.startsWith('/v1/sessions/host_epoch/events?') && hub.sessions.get('host_epoch') === replacement) {
      entered.resolve(); await release.promise;
    }
    await handle(req, res);
  };
  hub.sessions.set('host_epoch', replacement);
  hub.journals.set('host_epoch', [{ seq: 1, e: 'prompt', prompt: [{ type: 'text', text: 'fresh incarnation without old controls' }] }]);
  hub.emit('session', replacement); await entered.promise;
  const reset = await c.next(m => m.t === 'meta' && m.buf === state.bufferId && m.locals?.agentState?.epoch === replacement.createdAt);
  assert.equal(reset.ver, opened.ver);
  assert.deepEqual(reset.locals.agentState.pending, []); assert.equal(reset.locals.agentState.modeId, null);
  assert.equal(reset.locals.agentState.modes, null); assert.equal(reset.locals.agentState.configOptions, null);
  assert.deepEqual(reset.locals.agentSession.pending, []); assert.equal(reset.locals.agentSession.configOptions, null);
  assert.equal(reset.locals.agentState.usage, null); assert.equal(reset.locals.agentState.sessionInfo, null);
  assert.equal(reset.locals.agentSession.usage, null); assert.equal(reset.locals.agentSession.sessionInfo, null);
  assert.ok(!c.queue.some(m => m.t === 'edits' && m.buf === state.bufferId), 'incarnation invalidation is metadata-only before journal replay');
  const stale = await c.call('agent-session-permission', ['host_epoch', { req: request.seq, epoch: old.createdAt, outcome: { outcome: 'selected', optionId: 'once' } }]);
  assert.match(stale.error.report, /stale/i); assert.equal(hub.calls.filter(call => call.method === 'POST').length, 0);
  release.resolve();
  const fresh = (await c.call('agent-session-state', ['host_epoch'])).value;
  assert.equal(fresh.epoch, replacement.createdAt); assert.deepEqual(fresh.pending, []);
  assert.equal(fresh.modes, null); assert.equal(fresh.configOptions, null);
  assert.equal(fresh.usage, null); assert.equal(fresh.sessionInfo, null);
  assert.match((await c.open(state.bufferId)).text!, /fresh incarnation without old controls/);
});

async function reviewFixture(t: TestContext, setup?: (hub: FakeAgentHub, dir: TestDir) => void, preload?: string) {
  const hub = await new FakeAgentHub().start(), dir = makeDir(), tokenFile = path.join(dir.root, 'token');
  fs.writeFileSync(tokenFile, hub.token, { mode: 0o600 });
  dir.cfg.agentHub = { url: hub.url, tokenFile, steer: true }; fs.writeFileSync(dir.file, JSON.stringify(dir.cfg));
  setup?.(hub, dir);
  const nodeArgs = nodeFlags();
  if (preload) {
    const script = path.join(dir.root, 'agent-stages.mjs');
    fs.writeFileSync(script, `import { AgentSessions } from ${JSON.stringify(new URL('../server/agent-sessions.mts', import.meta.url).href)};\n${preload}`);
    nodeArgs.push('--import', pathToFileURL(script).href);
  }
  const child = await startEdwind(dir, { nodeArgs }), c = new EditClient(dir.cfg.socket, { kind: 'frame' }); await c.connect(); await c.hello();
  t.after(async () => { c.close(); await stopEdwind(child); await hub.stop(); fs.rmSync(dir.root, { recursive: true, force: true }); });
  return { hub, dir, child, c };
}

test('mode and config reject invalid fields locally, not as a hub version error', async t => {
  const { hub, c } = await reviewFixture(t), sid = 'validate-fields', epoch = hub.add(sid).createdAt;
  for (const [action, fields, message] of [
    ['mode', {}, /modeId/i], ['mode', { modeId: '' }, /modeId/i], ['mode', { modeId: true }, /modeId/i],
    ['config', { value: false }, /id/i], ['config', { id: '', value: false }, /id/i], ['config', { id: 1, value: false }, /id/i],
    ['config', { id: 'flag' }, /value/i], ['config', { id: 'flag', value: 1 }, /value/i],
  ] as const) {
    const result = await c.call(`agent-session-${action}`, [sid, { epoch, ...fields }]);
    assert.match(result.error?.report || '', message);
    assert.doesNotMatch(result.error.report, /hub/i);
  }
  assert.deepEqual(hub.calls.filter(call => call.method !== 'GET'), []);
  for (const value of [false, '']) {
    const result = await c.call('agent-session-config', [sid, { epoch, id: 'flag', value }]);
    assert.equal(result.error, undefined);
    assert.deepEqual(hub.calls.filter(call => call.method === 'POST').at(-1)?.body, { epoch, id: 'flag', value });
  }
});

for (const refusal of ['stale', 'unsupported'] as const) {
  test(`guarded session actions: ${refusal} is a definite refusal, never a retry or fallback`, async t => {
    const { hub, c } = await reviewFixture(t), handle = hub.handle.bind(hub), stale = refusal === 'stale';
    hub.promptDelivery = true; hub.sessionActionEpoch = stale; // A capable hub checks the incarnation; an older connection refuses the guard.
    for (const [action, fields] of Object.entries({
      prompt: { text: 'guard this send', submissionId: 'guard-click' }, draft: {},
      mode: { modeId: 'auto' }, config: { id: 'model', value: 'large' }, cancel: {}, remove: {},
    })) {
      const sid = `guard-${action}`, session = hub.add(sid), epoch = session.createdAt;
      const expected = { ...structuredClone(session), createdAt: stale ? epoch + 1 : epoch };
      const draft = action === 'draft' ? (await c.call('agent-prompt-create', [{ sid, epoch, text: 'guard these blocks' }])).value : null;
      const statuses: number[] = [], mark = hub.calls.length;
      hub.handle = async (req, res) => {
        if (req.method === 'GET') return handle(req, res);
        // The client has finished all its preflights; swap the SID just as the hub receives the mutation.
        if (stale && !statuses.length) hub.sessions.set(sid, { ...session, createdAt: epoch + 1 });
        await handle(req, res); statuses.push(res.statusCode);
      };
      const result = action === 'draft' ? await c.call('agent-prompt-send', [draft, [{ sid, epoch }], 'guard these blocks'])
        : await c.call(`agent-session-${action}`, [sid, { ...fields, epoch }]);
      assert.ok(hub.calls.slice(mark).some(call => call.method === 'GET' && call.path === `/v1/sessions/${sid}`), `${action} preflight`);
      assert.deepEqual(statuses, [stale ? 409 : 400], `${action} must make exactly one mutation attempt`);
      const report = result.error?.report || '';
      assert.match(report, stale ? /session was replaced/i : /updat.*hub|hub.*updat/i);
      assert.doesNotMatch(report, /possibly sent/i);
      assert.deepEqual(hub.forwarded.filter(a => a.sid === sid), [], `${action} must not reach the session`);
      assert.deepEqual(hub.sessions.get(sid), expected); assert.deepEqual(hub.journals.get(sid), []);
      if (action === 'draft') {
        const preview = (await c.call('agent-prompt-preview', [draft])).value;
        assert.deepEqual(preview.targets, [{ sid, epoch }]); assert.deepEqual(preview.possiblySent, []);
        if (stale) {
          const resend = await c.call('agent-prompt-send', [draft, [{ sid, epoch }], 'guard these blocks']);
          assert.match(resend.error?.report || '', /session was replaced/i);
          assert.deepEqual(statuses, [409], 'an unchanged draft must not POST again');
          const replacement = { sid, epoch: (await c.call('agent-session-state', [sid])).value.epoch };
          assert.equal(replacement.epoch, epoch + 1);
          assert.deepEqual((await c.call('agent-prompt-targets', [draft, [replacement]])).value, [replacement]);
          assert.deepEqual((await c.call('agent-prompt-send', [draft, [replacement], 'guard these blocks'])).value.sent, [sid]);
          assert.deepEqual(statuses, [409, 200]);
          assert.deepEqual(hub.forwarded.filter(a => a.sid === sid), [{ ...replacement, action: 'prompt' }]);
          assert.deepEqual(hub.journals.get(sid)!.map(e => e.prompt), [preview.blocks]);
        }
      }
    }
  });
}

test('bodyless session actions reject invalid path epochs and locally stale revive without mutating', async t => {
  const sid = 'invalid-path-epoch', { hub, c } = await reviewFixture(t, hub => { hub.add(sid).createdAt = -1; });
  for (const action of ['cancel', 'remove']) {
    // In particular, -1 matches both the detail and the registry; identity comparison alone is not validation.
    for (const epoch of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '-1', null, undefined])
      assert.ok((await c.call(`agent-session-${action}`, [sid, { epoch }])).error, `${action} accepted epoch ${epoch}`);
  }
  const current = hub.add('stale-revive');
  const revive = await c.call('agent-session-revive', [current.sid, { epoch: current.createdAt - 1 }]);
  assert.match(revive.error?.report || '', /session was replaced/i);
  assert.deepEqual(hub.forwarded, []);
  assert.deepEqual(hub.calls.filter(call => call.method !== 'GET'), []);
});

test('a router without epoch paths returns a plain 404; cancel and remove never try the bare SID', async t => {
  const { hub, c } = await reviewFixture(t), sid = 'old-router', epoch = hub.add(sid).createdAt;
  const handle = hub.handle.bind(hub), attempts: string[] = [];
  hub.handle = async (req, res) => {
    if (req.method !== 'GET') {
      attempts.push(req.url!);
      if (req.url?.includes('/epochs/')) {
        req.resume(); res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"route not found"}'); return;
      }
    }
    await handle(req, res);
  };
  for (const action of ['cancel', 'remove']) {
    const report = (await c.call(`agent-session-${action}`, [sid, { epoch }])).error?.report || '';
    assert.match(report, /404/); assert.doesNotMatch(report, /updat.*hub|hub.*updat/i);
  }
  const path = `/v1/sessions/${sid}/epochs/${epoch}`;
  assert.deepEqual(attempts, [path + '/cancel', path + '?forget=true']);
});

test('review 2: oversized HTTP bodies fail visibly, including chunked bodies without Content-Length', async t => {
  let oversized = '';
  const { c, hub } = await reviewFixture(t, hub => {
    const handle = hub.handle.bind(hub);
    hub.handle = async (req, res) => {
      if (req.url === '/v1/info' && oversized) {
        res.writeHead(200, { 'content-type': 'application/json', ...(oversized === 'length' ? { 'content-length': 33 * 1024 * 1024 } : {}) });
        if (oversized === 'length') { res.flushHeaders(); return; }
        const part = Buffer.alloc(1024 * 1024, 120);
        for (let i = 0; i < 33; i++) res.write(part);
        res.end(); return;
      }
      if (req.url?.startsWith('/v1/sessions/oversize_facts/events?')) {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': 33 * 1024 * 1024 }); res.flushHeaders(); return;
      }
      await handle(req, res);
    };
  });
  for (const kind of ['length', 'chunked']) {
    oversized = kind;
    assert.match((await c.call('agent-session-info')).error.report, /response exceeds.*32 MiB/);
  }
  oversized = '';
  assert.equal((await c.call('agent-session-info')).value.host, 'test', 'the daemon remains usable after a bounded refusal');
  hub.add('oversize_facts', [{ seq: 1, e: 'session' }]);
  await c.call('agent-sessions');
  await untilRows(c, 'unavailable (');
  const failed = (await rowsOf(c)).rows.find(r => r.sid === 'oversize_facts')!;
  assert.match(failed.model, /unavailable \(.*response exceeds.*32 MiB/);
});

test('review 2: an unterminated oversized SSE event closes its connection and reports the limit', async t => {
  let closed = 0;
  const { c } = await reviewFixture(t, hub => {
    const handle = hub.handle.bind(hub);
    hub.handle = async (req, res) => {
      if (req.url === '/v1/stream') {
        res.on('close', () => closed++);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: session\ndata: ');
        for (let i = 0; i < 18; i++) res.write('x'.repeat(65536));
        return;
      }
      await handle(req, res);
    };
  });
  await until(() => closed > 0);
  await c.call('agent-sessions');
  assert.match((await rowsOf(c)).status, /SSE event exceeds the 1 MiB limit/);
  assert.equal((await c.call('agent-session-info')).value.host, 'test');
});

test('review 2: list model discovery and transcript opens share four concurrent journal read slots', async t => {
  const release = Promise.withResolvers<void>(); let active = 0, maximum = 0;
  t.after(() => release.resolve());
  const { hub, c } = await reviewFixture(t, hub => {
    for (let i = 0; i < 12; i++) hub.add(`bounded_${i}`, [{ seq: 1, e: 'session', configOptions: [{ id: 'model', currentValue: `model-${i}` }] }]);
    const handle = hub.handle.bind(hub);
    hub.handle = async (req, res) => {
      if (req.url?.includes('/events?')) {
        active++; maximum = Math.max(maximum, active);
        await release.promise;
        try { await handle(req, res); } finally { active--; }
      } else await handle(req, res);
    };
  });
  await c.call('agent-sessions');
  const opens = [...hub.sessions.keys()].map(sid => c.call('agent-session-open', [sid]));
  await until(() => active >= 4);
  assert.equal((await c.call('agent-session-info')).value.host, 'test', 'journal saturation does not block other API reads');
  release.resolve();
  for (const result of await Promise.all(opens)) assert.equal(result.error, undefined);
  await untilRows(c, 'model-11');
  assert.equal(maximum, 4, 'facts and open transcripts use one shared concurrency bound');
});

test('review 4: selected relative tool locations cannot be resolved using a replacement session cwd', async t => {
  const { hub, dir, c } = await reviewFixture(t);
  const a = path.join(dir.dirs.notes, 'A'), b = path.join(dir.dirs.notes, 'B');
  for (const p of [a, b]) { fs.mkdirSync(p); fs.writeFileSync(path.join(p, 'config.ts'), p + '\n'); }
  const location = { path: 'config.ts', line: 1 }, session = hub.add('location', [
    { seq: 1, e: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'read', title: 'Read config', locations: [location] } }
  ]);
  session.cwd = a; hub.emit('session', session);
  await c.call('agent-session-open', ['location']);
  const shown = { sid: 'location', epoch: session.createdAt, seq: 1, location };
  assert.equal((await c.call('agent-session-location', [shown])).value, 'A/config.ts');
  const replacement = hub.add('location', [{ seq: 1, e: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'read', locations: [location] } }]);
  replacement.createdAt = session.createdAt + 1; replacement.cwd = b; hub.emit('session', replacement);
  assert.match((await c.call('agent-session-location', [shown])).error.report, /session was replaced/i);
  assert.match((await c.call('agent-session-open', ['location', session.createdAt])).error.report, /session was replaced/i);
  assert.ok(!(await c.call('buffer-list')).value.some((v: { file: string }) => v.file === path.join(b, 'config.ts')));
  assert.equal(hub.calls.filter(v => v.method !== 'GET').length, 0);
});

test('review 5: split-token response chunks leave subsequent prompt and diff offsets aligned on every frame', async t => {
  const { hub, child, c } = await reviewFixture(t);
  const events = [
    { seq: 1, e: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: hub.token.slice(0, 32) } } },
    { seq: 2, e: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: hub.token.slice(32) } } },
    { seq: 3, e: 'prompt', prompt: [{ type: 'text', text: '# embedded heading\n```\nnot structure\n```' }] },
    { seq: 4, e: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'edit', title: 'Edit', content: [{ type: 'diff', path: 'a.ts', oldText: 'before\n', newText: 'after\n' }] } },
    { seq: 5, e: 'prompt', prompt: [{ type: 'text', text: hub.token.slice(0, 32) }, { type: 'text', text: hub.token.slice(32) }] }
  ];
  hub.add('redacted_spans', events);
  const id = (await c.call('agent-session-open', ['redacted_spans'])).value, view = await c.open(id);
  const meta = view.meta!.locals.agentSession, prompt = meta.spans.find((s: { kind: string }) => s.kind === 'prompt'), tool = meta.spans.find((s: { kind: string }) => s.kind === 'tool');
  assert.ok(!JSON.stringify(view).includes(hub.token)); assert.ok(!child.logs.includes(hub.token));
  assert.equal(prompt.seq, 3); assert.equal(prompt.kind, 'prompt');
  assert.ok(view.text!.slice(prompt.start, prompt.end).includes('# embedded heading\n```\nnot structure\n```'));
  const diff = tool.diffs[0];
  assert.equal(view.text!.slice(diff.oldStart, diff.oldEnd), 'before\n'); assert.equal(view.text!.slice(diff.newStart, diff.newEnd), 'after\n');
  for (const span of meta.spans) {
    if (span.foldStart < span.foldEnd) {
      assert.equal(view.text![span.foldStart], '\n'); assert.equal(view.text![span.foldEnd], '\n');
    }
    assert.ok(span.start < span.end && span.end <= view.text!.length);
  }
  const recalled = (await c.call('agent-session-recall', ['redacted_spans', 5, meta.epoch])).value;
  assert.ok(!(await c.open(recalled)).text!.includes(hub.token));
  hub.append('redacted_spans', { e: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'cross-publication boundary: ' + hub.token.slice(0, 32) } } });
  await untilText(c, id, 'cross-publication boundary: ' + hub.token.slice(0, 32));
  hub.append('redacted_spans', { e: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: hub.token.slice(32) + '\nafter split token\n' } } });
  assert.ok(!(await untilText(c, id, 'after split token')).includes(hub.token));
  hub.append('redacted_spans', { e: 'prompt', prompt: [{ type: 'text', text: 'prompt after streamed redaction' }] });
  await untilText(c, id, 'prompt after streamed redaction');
  const streamed = await c.open(id), last = streamed.meta!.locals.agentSession.spans.at(-1);
  assert.equal(last.seq, 8); assert.equal(last.kind, 'prompt');
  assert.ok(streamed.text!.slice(last.start, last.end).includes('prompt after streamed redaction'));
  assert.ok(!child.logs.includes(hub.token)); assert.ok(!JSON.stringify(c.queue).includes(hub.token));
});

test('review 7: concurrent attached-list replacements keep bounded rows and their incarnations', async t => {
  const { hub, c } = await reviewFixture(t, hub => {
    for (const sid of ['row_a', 'row_b', 'row_c']) hub.add(sid).acp.title = sid + 'A'.repeat(90000);
  });
  const id = (await c.call('agent-sessions')).value; await c.open(id);
  const listings = Array.from({ length: 12 }, () => c.call('agent-sessions'));
  for (let i = 0; i < 40; i++) {
    const s = hub.sessions.get('row_b')!;
    s.acp.title = `${i === 39 ? 'FINAL' : i}-` + 'B'.repeat(90000);
    s.updatedAt++; hub.emit('session', s);
  }
  for (const result of await Promise.all(listings)) assert.equal(result.error, undefined);
  await untilRows(c, 'FINAL-');
  const { rows } = await rowsOf(c);
  for (const r of rows) {
    assert.ok(r.activity.length <= 256, 'each label the daemon publishes is bounded');
    assert.equal(r.epoch, hub.sessions.get(r.sid)!.createdAt);
  }
  assert.deepEqual(rows.map(r => r.sid).sort(), ['row_a', 'row_b', 'row_c']);
});

test('review 8: a final failed journal GET catches up without another summary, and killing the view cancels retries', async t => {
  let refuse = false, failures = 0;
  const { hub, c } = await reviewFixture(t, hub => {
    hub.add('retry', [{ seq: 1, e: 'prompt', prompt: [{ type: 'text', text: 'initial' }] }]);
    const handle = hub.handle.bind(hub);
    hub.handle = async (req, res) => {
      if (req.url?.includes('/retry/events?') && refuse) {
        refuse = false; failures++; res.writeHead(503, { 'content-type': 'application/json' }); res.end('{"error":"transient"}'); return;
      }
      await handle(req, res);
    };
  }, `
    // Only the journal retry clock is virtual; HTTP, SSE and editor work run as usual.
    let now = 0;
    const timers = new Set();
    const clear = globalThis.clearTimeout;
    globalThis.clearTimeout = timer => { if (!timers.delete(timer)) clear(timer); };
    const defer = AgentSessions.prototype.deferRead;
    AgentSessions.prototype.deferRead = function (...args) {
      const timeout = globalThis.setTimeout;
      globalThis.setTimeout = (run, ms) => {
        const timer = { run, due: now + ms, unref() {} };
        timers.add(timer);
        return timer;
      };
      try { return defer.apply(this, args); }
      finally { globalThis.setTimeout = timeout; }
    };
    const start = AgentSessions.prototype.start;
    AgentSessions.prototype.start = function () {
      this.server.defineCommand('test-agent-retry-clock', (_client, [elapsed]) => {
        now += elapsed;
        for (const timer of [...timers]) if (timer.due <= now) { timers.delete(timer); timer.run(); }
        return { value: timers.size };
      });
      return start.call(this);
    };
  `);
  const id = (await c.call('agent-session-open', ['retry'])).value; await c.open(id);
  const retryFailed = () => c.next(m => m.t === 'msg' && m.text?.includes('Agent retry journal read failed:'));
  const tick = async (elapsed: number) => (await c.call('test-agent-retry-clock', [elapsed])).value;
  refuse = true; hub.append('retry', { e: 'prompt', prompt: [{ type: 'text', text: 'the final event' }] });
  await retryFailed();
  assert.equal(await tick(249), 1, 'the retry remains armed until backoff elapses');
  await tick(1);
  await untilText(c, id, 'the final event');
  assert.equal(failures, 1);
  refuse = true; hub.append('retry', { e: 'prompt', prompt: [{ type: 'text', text: 'closed before retry' }] });
  await retryFailed();
  assert.equal(failures, 2);
  assert.equal(await tick(0), 1, 'a retry is armed before closing the view');
  await c.call('kill-buffer', [id]);
  const reads = hub.calls.filter(v => v.path.includes('/retry/events?')).length;
  assert.equal(await tick(0), 0, 'killing the view disarms its retry');
  await tick(250);
  assert.equal(hub.calls.filter(v => v.path.includes('/retry/events?')).length, reads);
  assert.ok(!(await c.call('buffer-list')).value.some((v: { id: string }) => v.id === id));
});

test('list bound: both registries at their 1024-record limit reach every frame as 2048 rows; a 1025th is refused, not cut', async t => {
  const { hub, c } = await reviewFixture(t, hub => {
    for (let i = 0; i < 1024; i++) Object.assign(hub.add(`s${i}`), { kind: 'pty', updatedAt: i });
    for (let i = 0; i < 1024; i++) hub.observed.set(`o${i}`, { id: `o${i}`, host: 'remote', harness: 'codex', state: 'running', lastAt: i });
    const handle = hub.handle.bind(hub);
    hub.handle = (req, res) => req.url === '/v1/stream' ? Promise.resolve(void res.destroy()) : handle(req, res);
  });
  assert.equal((await c.call('agent-sessions')).value, ROWS);
  const { rows } = await rowsOf(c);
  assert.equal(rows.length, 2048, 'the frame bound of 2048 rows never cuts what the owner holds');
  hub.add('s1024');
  assert.equal((await c.call('agent-sessions')).value, ROWS);
  const after = await rowsOf(c);
  // Past its limit a registry is refused whole (as before this list moved): no session row, and the heading says so.
  assert.equal(after.status, 'partial — hub or observed registry unavailable');
  assert.equal(after.rows.filter(r => r.sid).length, 0);
  assert.equal(after.rows.length, 1024);
});

test('review 9: a lower same-incarnation head replaces text, structure and discovered model together', async t => {
  const { hub, c } = await reviewFixture(t, hub => hub.add('reset_head', [
    { seq: 10, e: 'session', configOptions: [{ id: 'model', currentValue: 'obsolete-model' }] },
    { seq: 20, e: 'prompt', prompt: [{ type: 'text', text: 'obsolete prompt' }] }
  ]));
  await c.call('agent-sessions');
  const id = (await c.call('agent-session-open', ['reset_head'])).value; await c.open(id);
  await untilRows(c, 'obsolete-model');
  const session = hub.sessions.get('reset_head')!;
  hub.journals.set('reset_head', [
    { seq: 1, e: 'session', configOptions: [{ id: 'model', currentValue: 'replacement-model' }] },
    { seq: 2, e: 'prompt', prompt: [{ type: 'text', text: 'replacement prompt' }] }
  ]);
  session.acp.headSeq = 2; session.updatedAt++; hub.emit('session', session);
  await untilText(c, id, 'replacement prompt'); await untilRows(c, 'replacement-model');
  const view = await c.open(id);
  assert.ok(!view.text!.includes('obsolete')); assert.equal(view.meta!.locals.agentSession.head, 2);
  assert.deepEqual(view.meta!.locals.agentSession.spans.filter((s: { kind: string }) => s.kind === 'prompt').map((s: { seq: number }) => s.seq), [2]);
  assert.ok(!JSON.stringify(await rowsOf(c)).includes('obsolete-model'));
});

test('review 10: a truncated catchup retires requests whose resolution is no longer available', async t => {
  const { hub, c } = await reviewFixture(t, hub => {
    hub.add('lost_resolution');
    hub.append('lost_resolution', { e: 'permission', toolCall: { title: 'Read' }, options: [{ optionId: 'once', name: 'Allow once' }] });
  });
  const session = hub.sessions.get('lost_resolution')!, id = (await c.call('agent-session-open', ['lost_resolution'])).value;
  await c.open(id);
  hub.truncated = true;
  hub.journals.set('lost_resolution', [{ seq: 100, e: 'prompt', prompt: [{ type: 'text', text: 'recent retained tail' }] }]);
  session.acp.pending = []; session.acp.headSeq = 100; session.updatedAt++; hub.emit('session', session);
  await untilText(c, id, 'no longer pending; resolution unavailable');
  const view = await c.open(id), meta = view.meta!.locals.agentSession;
  assert.deepEqual(meta.pending, []); assert.deepEqual(view.meta!.locals.agentState.pending, []);
  assert.equal(meta.spans.find((s: { seq: number }) => s.seq === 1).status, 'unavailable');
  assert.equal(meta.resolved[0].seq, undefined); assert.equal(meta.resolved[0].by, undefined);
  assert.match((await c.call('agent-session-request', ['lost_resolution', 1, session.createdAt])).error.report, /no longer pending/);
});

test('review 10: an authoritative pending snapshot arriving after its journal head still retires a lost resolution', async t => {
  const { hub, c } = await reviewFixture(t);
  const session = hub.add('late_pending');
  hub.append('late_pending', { e: 'permission', toolCall: { title: 'Old question' }, options: [{ optionId: 'once', name: 'Allow once' }] });
  const id = (await c.call('agent-session-open', ['late_pending'])).value;
  const delayed = structuredClone(session);
  hub.truncated = true;
  hub.journals.set('late_pending', [{ seq: 100, e: 'prompt', prompt: [{ type: 'text', text: 'tail before summary' }] }]);
  session.acp.headSeq = 100; session.acp.pending = [];
  delayed.acp.headSeq = 2; hub.emit('session', delayed);
  await untilText(c, id, 'tail before summary');
  assert.equal((await c.open(id)).meta!.locals.agentSession.pending.length, 1, 'an older summary cannot claim a lost resolution');
  hub.emit('session', session);
  await untilText(c, id, 'no longer pending; resolution unavailable');
  assert.deepEqual((await c.open(id)).meta!.locals.agentState.pending, []);
});

test('review 11: killed transcript/list/reported views stay killed after in-flight reads and later summaries', async t => {
  const release = Promise.withResolvers<void>(); let hold = false, entered = 0;
  t.after(() => release.resolve());
  const { hub, c } = await reviewFixture(t, hub => {
    hub.add('closed', [{ seq: 1, e: 'prompt', prompt: [{ type: 'text', text: 'first' }] }]);
    const handle = hub.handle.bind(hub);
    hub.handle = async (req, res) => {
      if (hold && req.url?.includes('/closed/events?')) { entered++; await release.promise; }
      await handle(req, res);
    };
  }, `
    let replayDone;
    let reads = 0;
    const replay = AgentSessions.prototype.replay, request = AgentSessions.prototype.request;
    AgentSessions.prototype.replay = function (sid, ...args) {
      const work = replay.call(this, sid, ...args);
      if (sid === 'closed') replayDone = work.catch(() => {});
      return work;
    };
    AgentSessions.prototype.request = function (method, route, ...args) {
      if (route.startsWith('sessions/closed/events?')) reads++;
      return request.call(this, method, route, ...args);
    };
    const start = AgentSessions.prototype.start;
    AgentSessions.prototype.start = function () {
      this.server.defineCommand('test-agent-review-sync', async () => {
        await replayDone;
        await this.listJob;
        return { value: reads };
      });
      return start.call(this);
    };
  `);
  const list = (await c.call('agent-sessions')).value, id = (await c.call('agent-session-open', ['closed'])).value;
  for (const buffer of [list, id]) await c.open(buffer);
  hold = true; hub.append('closed', { e: 'prompt', prompt: [{ type: 'text', text: 'held event' }] });
  await until(() => entered > 0);
  for (const buffer of [list, id]) await c.call('kill-buffer', [buffer]);
  const sync = async () => {
    const result = await c.call('test-agent-review-sync');
    assert.equal(result.error, undefined); assert.equal(typeof result.value, 'number');
    return result.value;
  };
  release.resolve();
  const reads = await sync(); // the held journal read has run its continuation
  hub.append('closed', { e: 'prompt', prompt: [{ type: 'text', text: 'latest event' }] });
  // An announcement later on the same SSE stream acknowledges both prior summaries.
  hub.add('stream_marker');
  hub.append('stream_marker', { e: 'permission', toolCall: { title: 'End of batch' } });
  await c.next(m => m.t === 'msg' && m.text?.includes('Agent stream_marker awaits permission'));
  assert.equal(await sync(), reads, 'later summaries did not initiate reads for killed views');
  const buffers = (await c.call('buffer-list')).value;
  for (const buffer of [list, id]) assert.ok(!buffers.some((v: { id: string }) => v.id === buffer));
  assert.equal(hub.calls.filter(v => v.method !== 'GET').length, 0, 'view teardown never cancels the underlying agent');
  const reopened = await c.call('agent-session-open', ['closed']); assert.equal(reopened.error, undefined);
  assert.match((await c.open(reopened.value)).text!, /latest event/);
});

test('review 12: rejected streaming responses close immediately and stop destroys every outstanding attempt', async t => {
  const hub = await new FakeAgentHub().start(), dir = makeDir(), tokenFile = path.join(dir.root, 'token');
  fs.writeFileSync(tokenFile, hub.token); let active = 0, attempts = 0;
  const handle = hub.handle.bind(hub);
  hub.handle = async (req, res) => {
    if (req.url === '/v1/stream') {
      active++; attempts++;
      const heartbeat = setInterval(() => res.write('still refused\n'), 20);
      res.on('close', () => { active--; clearInterval(heartbeat); });
      res.writeHead(503, { 'content-type': 'text/plain' }); res.write('refused\n'); return;
    }
    await handle(req, res);
  };
  // Only construction dependencies are inert; HTTP requests, SSE bodies, sockets and shutdown are real.
  const auth = new AgentAuthority(dir.cfg, tokenFile, dir.file);
  const server = { cfg: { agentHub: { url: hub.url, tokenFile } }, buffers: { all: () => [], on: () => () => {} },
    auth, log: { debug: () => {} }, clients: [] } as unknown as Server;
  const backend = new AgentSessions(server);
  t.after(async () => { backend.stop(); await hub.stop(); fs.rmSync(dir.root, { recursive: true, force: true }); });
  backend.start();
  await until(() => attempts >= 2 && active === 0);
  assert.equal(active, 0, 'a refusal is not a draining live connection during reconnect');
  backend.stop(); await until(() => backend.requests.size === 0);
  assert.equal(active, 0); assert.equal(backend.stream, null);
});

test('a message that was never dispatched holds no place; one whose answer was lost keeps its key through such a failure', async t => {
  const stub = await new FakeAgentHub().start(); stub.report('o_x'); const inbox = stub.messages.get('o_x')!;
  let readable = true;
  const backend = new AgentSessions({ cfg: { agentHub: { url: stub.url, tokenFile: '/unused', steer: true } }, buffers: { on: () => () => {} }, log: { debug() {} }, clients: [],
    auth: { agent: { readCredential() { if (!readable) throw new Error('unreadable'); return stub.token; } } } } as unknown as Server);
  t.after(async () => { backend.stop(); await stub.stop(); });
  inbox.lose = true; await assert.rejects(backend.message('o_x', 'are you there?'), /may have arrived/);
  readable = false; await assert.rejects(backend.message('o_x', 'are you there?'), /may have arrived/, 'the first time');
  for (let i = 0; i < 1024; i++) await assert.rejects(backend.message('o_x', `unsent ${i}`), /not readable/);
  await assert.rejects(backend.message('o_x', 'unsent'), { message: 'Agent hub token file is not readable' });
  readable = true; await backend.message('o_x', 'hello');
  assert.equal((await backend.message('o_x', 'are you there?')).id, 'm1'); assert.deepEqual(inbox.messages.map(m => m.text), ['are you there?', 'hello']);
});

test('nor does a message that the hub has no way to take', async t => {
  const stub = await new FakeAgentHub().start(); stub.report('o_x'); const inbox = stub.messages.get('o_x')!;
  const backend = new AgentSessions({ cfg: { agentHub: { url: stub.url, tokenFile: '/unused', steer: true } }, buffers: { on: () => () => {} }, log: { debug() {} }, clients: [],
    auth: { agent: { readCredential: () => stub.token } } } as unknown as Server);
  t.after(async () => { backend.stop(); await stub.stop(); });
  stub.messages.delete('o_x');
  for (let i = 0; i < 1024; i++) await assert.rejects(backend.message('o_x', `refused ${i}`), { message: 'This Workbench is too old to take a message for an agent' });
  stub.messages.set('o_x', inbox); await backend.message('o_x', 'hello');
});

test('nor does one whose request could not be made', async t => {
  const stub = await new FakeAgentHub().start(); stub.report('o_x'); const inbox = stub.messages.get('o_x')!;
  const backend = new AgentSessions({ cfg: { agentHub: { url: stub.url, tokenFile: '/unused', steer: true } }, buffers: { on: () => () => {} }, log: { debug() {} }, clients: [],
    auth: { agent: { readCredential: () => stub.token } } } as unknown as Server);
  t.after(async () => { backend.stop(); await stub.stop(); });
  const made = t.mock.method(http, 'request', () => { throw new Error('no request today'); });
  for (let i = 0; i < 1024; i++) await assert.rejects(backend.message('o_x', `unmade ${i}`), { message: 'no request today' });
  made.mock.restore(); await backend.message('o_x', 'again'); assert.deepEqual(inbox.messages.map(m => m.text), ['again']);
});

test('a running turn is a daemon job: a second frame connection cancels it from its job list, once, at its incarnation', async t => {
  const hub = await new FakeAgentHub().start(), dir = makeDir();
  const tokenFile = path.join(dir.root, 'api-token'); fs.writeFileSync(tokenFile, hub.token, { mode: 0o600 });
  dir.cfg.agentHub = { url: hub.url, tokenFile, steer: true }; fs.writeFileSync(dir.file, JSON.stringify(dir.cfg));
  const session = hub.add('busy', [{ seq: 1, e: 'prompt', prompt: [{ type: 'text', text: 'work' }] }]);
  const child = await startEdwind(dir), first = new EditClient(dir.cfg.socket, { kind: 'frame' }), second = new EditClient(dir.cfg.socket, { kind: 'frame' });
  t.after(async () => { first.close(); second.close(); await stopEdwind(child); await hub.stop(); fs.rmSync(dir.root, { recursive: true, force: true }); });
  for (const c of [first, second]) { await c.connect(); await c.hello({ caps: { editorJobs: true } }); }
  await first.call('agent-session-open', ['busy']);
  second.send({ t: 'editor-jobs-subscribe' });
  let row: Msg | undefined;
  for (let i = 0; i < 400 && !row; i++) {
    const m = await second.next(m => m.t === 'editor-jobs');
    row = m.rows.find((r: Msg) => r.name === 'Agent turn busy' && r.state === 'running');
  }
  assert.ok(row, 'the turn is listed to the other connection');
  assert.equal((await second.call('editor-job-cancel', [row!.id])).value, true);
  await until(() => hub.forwarded.some(a => a.sid === 'busy' && a.action === 'cancel'));
  assert.deepEqual(hub.forwarded, [{ sid: 'busy', epoch: session.createdAt, action: 'cancel' }]);
});
