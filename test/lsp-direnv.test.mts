// LSP launches use the shared project trust and executable/environment resolution. These stand-ins only log
// their argv/environment and speak LSP; the real direnv is never run and nothing runs direnv allow.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHost, loadEdwin } from './headless.mts';
import type { Edwin, NodeHost } from './headless.mts';
import { fakeProc } from './fake-proc.mts';
import type { FakeProc } from './fake-proc.mts';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-lsp-direnv-')));
/* The stand-in direnv: `export json` only (anything else exits 2). The nearest .envrc from its directory up
   decides: none prints nothing; else its directory's bin first on PATH and the .envrc's text as
   LSP_FROM_DIRENV. A .hold file beside the .envrc keeps the reply back until the test removes it. */
const FAKE_DIRENV = `#!${process.execPath}
const fs = require('fs'), path = require('path');
if (process.argv.slice(2).join(' ') !== 'export json') { process.stderr.write('fake direnv: only export json\\n'); process.exit(2); }
let d = process.cwd(), rc = null;
for (;;) { if (fs.existsSync(path.join(d, '.envrc'))) { rc = path.join(d, '.envrc'); break; } const up = path.dirname(d); if (up === d) break; d = up; }
if (!rc) process.exit(0);
const finish = () => { fs.writeSync(1, JSON.stringify({ PATH: path.join(d, 'bin') + ':' + process.env.PATH, LSP_FROM_DIRENV: fs.readFileSync(rc, 'utf8').trim() })); process.exit(0); };
const hold = rc + '.hold';
if (!fs.existsSync(hold)) finish();
const wake = fs.watch(d, () => { if (!fs.existsSync(hold)) { wake.close(); finish(); } });
if (!fs.existsSync(hold)) { wake.close(); finish(); }
`;
const fakeBin = path.join(tmp, 'fake-bin');
fs.mkdirSync(fakeBin);
fs.writeFileSync(path.join(fakeBin, 'direnv'), FAKE_DIRENV, { mode: 0o755 });
process.env.PATH = `${fakeBin}:${process.env.PATH}`;

/* The stand-in server: logs "PID env LSP_FROM_DIRENV" when it starts, then each message's method, to
   server.log in its directory (the root); answers initialize and shutdown, exits on exit. */
const SERVER = `
const fs = require('fs'), path = require('path');
const log = path.join(process.cwd(), 'server.log');
const note = s => fs.appendFileSync(log, process.pid + ' ' + s + '\\n');
note('env ' + (process.env.LSP_FROM_DIRENV || '-'));
const send = m => { const b = Buffer.from(JSON.stringify(m)); process.stdout.write('Content-Length: ' + b.length + '\\r\\n\\r\\n'); process.stdout.write(b); };
let buf = Buffer.alloc(0);
process.stdin.on('data', d => {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    const end = buf.indexOf('\\r\\n\\r\\n');
    if (end < 0) return;
    const n = Number(/Content-Length: (\\d+)/i.exec(buf.subarray(0, end).toString('latin1'))[1]);
    if (buf.length < end + 4 + n) return;
    const m = JSON.parse(buf.subarray(end + 4, end + 4 + n).toString('utf8'));
    buf = buf.subarray(end + 4 + n);
    note(m.method || 'answer');
    if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { capabilities: {} } });
    else if (m.method === 'shutdown') send({ jsonrpc: '2.0', id: m.id, result: null });
    else if (m.method === 'exit') process.exit(0);
  }
});
process.stdin.on('end', () => process.exit(1));
`;
const serverScript = path.join(tmp, 'server.cjs');
fs.writeFileSync(serverScript, SERVER);
const SERVER_NAME = 'edwin-direnv-ls';

const proc = fakeProc();
const host = createHost({ workers: false }) as NodeHost & { proc?: FakeProc; files?: unknown };
host.proc = proc;
const Ed: Edwin = loadEdwin(host);
Ed.boot({ host });
await Ed.whenIdle();
const L: Edwin = (globalThis as unknown as { L: Edwin }).L, E: Edwin = Ed.E;
L.evalText('(set! corfu-auto #f)');
const resolve = (p: string) => path.resolve(tmp, p);
host.files = {
  cwd: tmp, resolve, exists: (p: string) => fs.existsSync(resolve(p)),
  stamp: (p: string) => { try { const s = fs.statSync(resolve(p), { bigint: true }); return s.isFile() ? `${s.ino}:${s.mtimeNs}:${s.size}` : null; } catch { return null; } },
  read: (p: string) => { try { return fs.readFileSync(resolve(p), 'utf8'); } catch { return null; } },
  write: (p: string, v: string) => { fs.mkdirSync(path.dirname(resolve(p)), { recursive: true }); fs.writeFileSync(resolve(p), v); },
  remove: (p: string) => { fs.rmSync(resolve(p), { force: true }); },
  list: () => [] as string[], truename: (p: string) => resolve(p), temp: [] as string[],
};
L.evalText(`(define-language-server 'direnv-ls :modes '(fake-mode) :command '(${JSON.stringify(SERVER_NAME)}))`);
after(async () => {
  await Ed.lsp.shutdownAll();
  for (const id of proc.running()) proc.kill(id, 'KILL');
  fs.rmSync(tmp, { recursive: true, force: true });
});
const DEFAULTS = { ...Ed.lsp.timing };
beforeEach(async () => {
  await Ed.lsp.shutdownAll();
  Object.assign(Ed.lsp.timing, DEFAULTS);
  await until(() => proc.running().length === 0, 'no child left by the test before', 5000);
});

async function withTrustAnswer<T>(answer: boolean, action: () => Promise<T>): Promise<T> {
  const ask = Ed.yesOrNo;
  Ed.yesOrNo = async (prompt: string) => { assert.match(prompt, /^Trust this project to run its own tools\?/); return answer; };
  try { return await action(); } finally { Ed.yesOrNo = ask; }
}
async function approve(root: string) {
  assert.equal(await withTrustAnswer(true, () => Ed.proc.requestProjectTrust(root)), true);
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async (cond: () => unknown, what: string, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = cond(); if (v) return v; if (Date.now() > end) throw new Error('timeout waiting for ' + what); await sleep(10); } };
const isErr = (kind: string) => (e: unknown) => L.S.conditionIs(e, kind);
const direnvCalls = () => proc.calls.filter(c => c.argv[0] === 'direnv');
const serverCalls = () => proc.calls.filter(c => c.argv[0] === SERVER_NAME);
const holdReply = (envrc: string) => fs.writeFileSync(envrc + '.hold', '');
const releaseReply = (envrc: string) => fs.rmSync(envrc + '.hold', { force: true });
const on = (b: unknown) => L.truthy(Ed.localValue(b, 'eglot-enabled'));

/* A project NAME (a .git) holding sub/a.fake, with an .envrc of ENVRC (none when null) and the server in its bin/;
   a buffer visiting the file in fake-mode, not shown. */
let made = 0;
function project(name: string, envrc: string | null) {
  const root = path.join(tmp, name);
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
  const server = path.join(root, 'bin', SERVER_NAME);
  fs.writeFileSync(server, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(serverScript)}\n`, { mode: 0o755 });
  if (envrc !== null) fs.writeFileSync(path.join(root, '.envrc'), envrc + '\n');
  const file = path.join(root, 'sub', 'a.fake');
  fs.writeFileSync(file, '');
  const b = Ed.getBufferCreate(`${name}-${++made}/a.fake`);
  b.file = file; b.mode = 'fake-mode';
  const log = () => { try { return fs.readFileSync(path.join(root, 'server.log'), 'utf8').split('\n').filter(Boolean).map(l => l.slice(l.indexOf(' ') + 1)); } catch { return []; } };
  return { root, b, log, envrc: path.join(root, '.envrc') };
}
function run(command: string, b: unknown) {
  Ed.setWindowBuffer(b);
  return L.call(command, []);
}

test("B1: auto-start never invokes the project-only tool or direnv; explicit trust allows both", async () => {
  const p = project('found', 'PATH_add bin # found');
  const n = direnvCalls().length, m = serverCalls().length;
  Ed.setWindowBuffer(p.b);
  L.call('lsp--ensure', []);
  await until(() => !Ed.lsp.sessionOf(p.b), 'the automatic launch is refused');
  assert.equal(E.prompt, null, 'auto-start does not prompt');
  assert.equal(direnvCalls().length, n);
  assert.equal(serverCalls().length, m);
  assert.equal(p.log().length, 0);
  await withTrustAnswer(true, () => run('eglot', p.b));
  const s = Ed.lsp.sessionOf(p.b);
  assert.equal(serverCalls().length, m + 1, 'the command returns once the server runs');
  const direnv = direnvCalls().slice(n);
  assert.equal(direnv.length, 1);
  assert.deepEqual(direnv[0].argv, ['direnv', 'export', 'json'], 'only ever export json: never allow');
  assert.equal(direnv[0].opts.cwd, p.root, "direnv runs in the server's root, not the file's directory");
  const call = serverCalls()[m];
  assert.equal(call.opts.cwd, p.root);
  assert.equal(call.opts.env!.PATH!.split(':')[0], path.join(p.root, 'bin'), "the root's bin first on the PATH it is given");
  assert.equal(call.opts.env!.LSP_FROM_DIRENV, 'PATH_add bin # found');
  await Ed.lsp.ready(s);
  assert.equal(s.state, 'running');
  await until(() => p.log().length >= 3, 'the server to record the initialized notification');
  assert.deepEqual(p.log().slice(0, 3), ['env PATH_add bin # found', 'initialize', 'initialized'], 'the server has the environment');

  /* a project with no .envrc: the same server is on no PATH; the command says so, no session is kept */
  const q = project('plain', null);
  const k = direnvCalls().length;
  await assert.rejects(withTrustAnswer(false, () => run('eglot', q.b)), (e: unknown) => isErr('process-error')(e) && /no executable outside/.test(Ed.errorText(e)));
  assert.equal(direnvCalls().length, k, 'no .envrc above it: direnv is not asked');
  assert.equal(Ed.lsp.sessionOf(q.b), null);
  assert.equal(on(q.b), false);
  await until(() => Ed.lsp.sessions().length === 1, 'only the first session kept');
  assert.equal(q.log().length, 0);
  assert.ok(direnvCalls().every(c => c.argv.join(' ') === 'direnv export json'));
});

test('B1: a clean automatic launch uses an absolute outside executable and ignores project PATH and inherited tool variables', async () => {
  const p = project('outside-tool', 'project');
  const argv = [process.execPath, serverScript];
  Ed.lsp.define('direnv-ls', ['fake-mode'], argv);
  const inheritedPath = process.env.PATH, inheritedValue = process.env.LSP_FROM_DIRENV;
  process.env.PATH = `${p.root}/bin:${inheritedPath}`;
  process.env.LSP_FROM_DIRENV = 'inherited';
  const calls = proc.calls.length;
  try {
    Ed.setWindowBuffer(p.b);
    L.call('lsp--ensure', []);
    const s = Ed.lsp.sessionOf(p.b);
    await Ed.lsp.ready(s);
    await until(() => p.log().includes('env -'), 'the inherited tool variable is not used');
    assert.equal(proc.calls.length, calls + 1, 'no direnv ran');
    const call = proc.calls.at(-1)!;
    assert.deepEqual(call.argv, [fs.realpathSync(process.execPath), serverScript]);
    assert.equal(call.opts.clearEnv, true);
    assert.ok(!call.opts.env!.PATH!.split(':').includes(p.root + '/bin'));
  } finally {
    process.env.PATH = inheritedPath;
    if (inheritedValue === undefined) delete process.env.LSP_FROM_DIRENV;
    else process.env.LSP_FROM_DIRENV = inheritedValue;
    Ed.lsp.define('direnv-ls', ['fake-mode'], [SERVER_NAME]);
  }
});

test('each start asks again: a start again after a crash and eglot-reconnect after the .envrc changed get its new environment', async () => {
  Object.assign(Ed.lsp.timing, { restartDelay: 20 });
  const p = project('again', 'one');
  await approve(p.root);
  await run('eglot', p.b);
  const s = Ed.lsp.sessionOf(p.b);
  await Ed.lsp.ready(s);
  const n = direnvCalls().length;
  /* Even unchanged, an earlier direnv result is not trusted for the next launch. */
  s.proc.kill('KILL');
  await until(() => s.state === 'running' && s.restarts === 1, 'started again');
  assert.equal(direnvCalls().length, n + 1, 'direnv revalidated even with an unchanged envrc');
  assert.equal(serverCalls().at(-1)!.opts.env!.LSP_FROM_DIRENV, 'one');
  /* the .envrc changed: the next crash's start asks direnv again */
  fs.writeFileSync(p.envrc, 'two, longer\n');
  s.proc.kill('KILL');
  await until(() => s.state === 'running' && s.restarts === 2, 'started again');
  assert.equal(direnvCalls().length, n + 2);
  assert.equal(serverCalls().at(-1)!.opts.env!.LSP_FROM_DIRENV, 'two, longer');
  /* eglot-reconnect: a new session in the environment as it is now */
  fs.writeFileSync(p.envrc, 'three, longer still\n');
  await run('eglot-reconnect', p.b);
  const fresh = Ed.lsp.sessionOf(p.b);
  assert.notEqual(fresh, s);
  assert.equal(direnvCalls().length, n + 3);
  assert.equal(serverCalls().at(-1)!.opts.env!.LSP_FROM_DIRENV, 'three, longer still');
  await Ed.lsp.ready(fresh);
  assert.ok(p.log().includes('env three, longer still'));
});

test('a visit does not wait for a slow direnv: eglot-mode on at once, one session for the root, the server once direnv answers; C-g stops neither', { timeout: 30_000 }, async t => {
  const p = project('slow', 'slow');
  await approve(p.root);
  holdReply(p.envrc);
  t.after(() => releaseReply(p.envrc));
  const m = serverCalls().length, n = direnvCalls().length;
  Ed.setWindowBuffer(p.b);
  L.call('lsp--ensure', []);
  assert.equal(on(p.b), true, 'eglot-mode is on at once');
  const s = Ed.lsp.sessionOf(p.b);
  assert.equal(s.state, 'starting');
  assert.equal(s.proc, null, 'no server before direnv answers');
  /* a second buffer of the root meanwhile: the same session, no second direnv or server */
  const b2 = Ed.getBufferCreate('slow/b.fake');
  b2.file = path.join(p.root, 'b.fake'); b2.mode = 'fake-mode';
  fs.writeFileSync(b2.file, '');
  await run('eglot-mode', b2);
  assert.equal(Ed.lsp.sessionOf(b2), s);
  /* C-g while direnv runs, no command waiting on it: direnv goes on (the key is not taken for it) */
  await until(() => direnvCalls().length > n, 'the held direnv started');
  const direnv = direnvCalls().slice(n);
  assert.equal(direnv.length, 1, 'one direnv for both');
  assert.ok(proc.running().includes(direnv[0].id), 'direnv still runs');
  const kill = t.mock.method(proc, 'kill');
  Ed.feedKey('C-g');
  await Ed.whenIdle();
  assert.ok(!kill.mock.calls.some(({ arguments: [id] }) => id === direnv[0].id), 'C-g did not signal direnv');
  assert.ok(proc.running().includes(direnv[0].id), 'C-g did not stop direnv');
  releaseReply(p.envrc);
  await Ed.lsp.ready(s);
  assert.equal(serverCalls().length, m + 1, 'one server');
  assert.equal(serverCalls()[m].opts.env!.LSP_FROM_DIRENV, 'slow');
  assert.equal(on(p.b), true); assert.equal(on(b2), true);
});

test('M-x eglot waits for direnv, and C-g quits that wait while the start goes on', { timeout: 30_000 }, async t => {
  const p = project('quit', 'quit');
  await approve(p.root);
  holdReply(p.envrc);
  t.after(() => releaseReply(p.envrc));
  const m = serverCalls().length, n = direnvCalls().length;
  Ed.setWindowBuffer(p.b);
  const waited = L.call('eglot', []);
  waited.catch(() => {});
  await until(() => direnvCalls().length > n, 'the held direnv started');
  Ed.feedKey('C-g');
  await assert.rejects(waited, isErr('quit'), 'the command quits');
  const s = Ed.lsp.sessionOf(p.b);
  assert.equal(s?.state, 'starting', 'quitting the wait did not shut down the launch');
  releaseReply(p.envrc);
  await Ed.lsp.ready(s);
  assert.equal(serverCalls().length, m + 1, 'the server started once direnv answered');
});

test('shut down, or reconnected, while direnv runs: no server from that start', { timeout: 30_000 }, async test => {
  const p = project('down', 'down');
  await approve(p.root);
  holdReply(p.envrc);
  test.after(() => releaseReply(p.envrc));
  const m = serverCalls().length, n = direnvCalls().length;
  Ed.setWindowBuffer(p.b);
  L.call('lsp--ensure', []);
  const s = Ed.lsp.sessionOf(p.b);
  assert.equal(s.state, 'starting');
  await until(() => direnvCalls().length > n, 'the held direnv started');
  run('eglot-shutdown', p.b);
  assert.equal(on(p.b), false);
  releaseReply(p.envrc);
  await s.launching;
  assert.equal(serverCalls().length, m, 'no server started for a session shut down');
  assert.equal(s.state, 'stopped');
  assert.deepEqual(Ed.lsp.sessions(), []);
  /* a reconnect while the first start's direnv runs: one server, the reconnected session's */
  holdReply(p.envrc);
  fs.writeFileSync(p.envrc, 'down, again\n');
  L.call('lsp--ensure', []);
  const t = Ed.lsp.sessionOf(p.b);
  await until(() => direnvCalls().length > n + 1, 'the next held direnv started');
  const fresh = await Ed.lsp.reconnect(t);
  releaseReply(p.envrc);
  await t.launching;
  await Ed.lsp.ready(fresh);
  assert.equal(serverCalls().length, m + 1, 'only the reconnected session started a server');
  assert.equal(t.state, 'stopped');
  assert.equal(proc.running().filter(id => serverCalls().some(c => c.id === id)).length, 1);
});

test('tool resolution failure leaves eglot-mode off and no session kept', async () => {
  const p = project('noenv', 'noenv');
  const toolFor = Ed.proc.toolFor;
  Ed.proc.toolFor = () => Promise.reject(new L.S.SchemeError('process-error', 'direnv was stopped', []));
  try {
    await assert.rejects(run('eglot', p.b), (e: unknown) => isErr('process-error')(e) && /direnv was stopped/.test(Ed.errorText(e)));
    Ed.setWindowBuffer(p.b);
    L.call('lsp--ensure', []);
    assert.equal(on(p.b), true);
    await until(() => !on(p.b), 'eglot-mode off once the start failed');
    assert.match(E.echo, /^eglot: .*direnv was stopped/);
  } finally { Ed.proc.toolFor = toolFor; }
  assert.equal(Ed.lsp.sessionOf(p.b), null);
  await until(() => Ed.lsp.sessions().length === 0, 'no session kept');
});
