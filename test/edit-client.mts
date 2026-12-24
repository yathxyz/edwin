// A test client for the edit protocol and a launcher for edwind in a temp directory, shared by the
// conformance, crash and disk suites.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { windowsPipe } from '../server/platform.mts';
import type { ChildProcess, ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import type { EditOp, UndoTag } from './ot-sim.mts';
import type { PrimitiveEntry } from '../server/debug.mts';

/* A message of the edit protocol (spec §7.1); server/proto.mts has no message types to import. */
export type Msg = Record<string, any>; // any: wire JSON

/* edit.json as makeDir writes it, with the fields the suite added. */
export interface EdwindConfig {
  socket: string; stateDir: string; notesDir: string; configDir: string;
  writablePaths: string[]; refusePaths: string[]; host: string; logLevel: string;
  [field: string]: unknown;
}
/* What makeDir gives back: the temp ROOT, its directories, the config and the path of edit.json. */
export interface TestDir {
  root: string;
  dirs: { sock: string; notes: string; state: string; config: string; home: string };
  cfg: EdwindConfig;
  file: string;
}
/* An edwind child: its output so far in logs, ready once the socket accepted. */
export type EdwindChild = ChildProcessByStdio<null, Readable, Readable> & { logs: string; ready?: boolean };
interface LaunchOptions { nodeArgs?: string[]; main?: string }
export interface StartOptions extends LaunchOptions { env?: Record<string, string | undefined> }
export interface ClientOptions { kind?: string; cid?: string; device?: string; resumeFrom?: EditClient }
/* A pending next(): resolved by the first message PRED accepts. */
export interface Waiter { pred: (m: Msg) => boolean; resolve: (m: Msg) => void; reject: (e: Error) => void }
/* What open collects. */
export interface OpenResult {
  buf?: string; // canonical shared ID from opened, not necessarily the requested filename
  text: string | null; ver: number | null; meta: Msg | null;
  edits: Msg[]; acks: Msg[]; error: Msg | null; moved: string | null;
}

export const EDWIN: string = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MAIN: string = path.join(EDWIN, 'server/main.mts');
export const LAUNCH: string = path.join(EDWIN, 'server/launch.mts');
const windows = process.platform === 'win32';

/* A temp directory with notes, state, config and edit.json, plus a 0700 socket dir on Unix. */
export function makeDir(extra: Record<string, unknown> = {}): TestDir {
  // Protocol metadata uses native realpaths; TEMP can contain an 8.3 alias on Windows.
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'edwind-')));
  if (!windows) fs.chmodSync(root, 0o700);
  const dirs = { sock: path.join(root, 'run'), notes: path.join(root, 'notes'), state: path.join(root, 'state'), config: path.join(root, 'config'), home: path.join(root, 'home') };
  for (const d of Object.values(dirs)) if (!windows || d !== dirs.sock) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const socket = windows ? windowsPipe(`edwind-test-${process.pid}-${randomBytes(8).toString('hex')}`) : path.join(dirs.sock, 'edit.sock');
  const cfg: EdwindConfig = { socket, stateDir: dirs.state, notesDir: dirs.notes, configDir: dirs.config, writablePaths: [root], refusePaths: [path.join(dirs.home, '.ssh'), path.join(dirs.home, '.config/systemd'), path.join(dirs.home, '.local/share/systemd')], host: 'test', logLevel: 'info', ...extra };
  const file = path.join(root, 'edit.json');
  fs.writeFileSync(file, JSON.stringify(cfg));
  return { root, dirs, cfg, file };
}

export function edwindEnv(dir: TestDir, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, [windows ? 'USERPROFILE' : 'HOME']: dir.dirs.home, ...extra };
}

/* Start edwind on DIR; resolves to the child once the socket accepts. */
/* The Node flags bin/edwind runs with (R14.11, R16.16): the same list nix/package.nix composes in the wrapper,
   so the gate suites test edwind as the unit runs it. Node's permission model (`--permission`, R14.12) is not
   among them: Node 22 and 24 disable fsync and fdatasync under it, which R8.3 and R8.7 need; edwind guards
   child_process in-process instead (main.mts guardProcesses). No --stack-size: the server runs on a worker
   thread whose stack main.mts sizes for the Scheme cap of 10,000 frames (R4.34). No --frozen-intrinsics: it made
   the Scheme evaluator 2.3 times slower; every thread of edwind runs lockdown.mts instead. */
export function nodeFlags(): string[] {
  return ['--disallow-code-generation-from-strings', '--no-warnings=ExperimentalWarning'];
}

/* A regular stdout file matches the packaged registry generator: the CLI exits explicitly and
   a POSIX pipe's asynchronous final write need not have drained by then. */
export function readPrimitiveRegistry(dir: TestDir, { nodeArgs = nodeFlags(), main = LAUNCH }: LaunchOptions = {}): PrimitiveEntry[] {
  const out = path.join(dir.root, 'primitives.json.out'), fd = fs.openSync(out, 'wx', 0o600);
  try {
    execFileSync(process.execPath, [...nodeArgs, main, '--config', dir.file, '--primitives'], {
      stdio: ['ignore', fd, 'pipe'], env: edwindEnv(dir, { CREDENTIALS_DIRECTORY: undefined }),
    });
    return JSON.parse(fs.readFileSync(out, 'utf8'));
  } finally { fs.closeSync(fd); fs.unlinkSync(out); }
}

/* Every edwind this process started dies with it, whatever the test did. Under `node --test` they die after the file's
   last test: one that a test out of time left behind would keep the process, and so the suite, from ending. */
const children = new Set<EdwindChild>();
const killChildren = () => { for (const c of children) { try { c.kill('SIGKILL'); } catch (e) { /* gone */ } } };
process.once('exit', killChildren);
if (process.env.NODE_TEST_CONTEXT) after(killChildren);

export function startEdwind(dir: TestDir, { nodeArgs = nodeFlags(), main = LAUNCH, env = {} }: StartOptions = {}): Promise<EdwindChild> {
  const child = spawn(process.execPath, [...nodeArgs, main, '--config', dir.file], {
    stdio: windows ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
    env: edwindEnv(dir, env),
  }) as EdwindChild;
  child.logs = '';
  children.add(child); child.once('exit', () => children.delete(child));
  child.stderr.on('data', d => { child.logs += d; if (process.env.EDWIND_LOG) process.stderr.write(d); });
  child.stdout.on('data', d => { child.logs += d; });
  return new Promise((resolve, reject) => {
    // An edwind that gets a tenth of a core needs up to 25 s; one that is blocked fails here all the same.
    const deadline = Date.now() + 60000;
    child.once('exit', code => { if (!child.ready) reject(new Error(`edwind exited with ${code}: ${child.logs}`)); });
    const poll = () => {
      if (child.ready || child.exitCode !== null || child.signalCode) return;
      const s = net.connect(dir.cfg.socket);
      s.once('connect', () => { s.destroy(); child.ready = true; resolve(child); });
      s.once('error', () => { if (Date.now() > deadline) reject(new Error(`edwind did not listen: ${child.logs}`)); else setTimeout(poll, 50); });
    };
    setTimeout(poll, 50);
  });
}
export function stopEdwind(child: ChildProcess, sig: NodeJS.Signals = 'SIGTERM'): Promise<void> {
  return new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode) return resolve();
    child.once('exit', () => resolve());
    if (windows && sig === 'SIGTERM') {
      if (child.connected) child.disconnect();
    } else child.kill(sig);
  });
}

/* A protocol client: NDJSON over the socket, with awaitable requests and a message queue. */
export class EditClient {
  declare path: string; declare kind: string; declare cid: string; declare device: string;
  /* Messages no next() has taken yet, oldest first. */
  declare queue: Msg[];
  declare waiters: Waiter[]; declare buf: string; declare closed: boolean; declare rid: number;
  declare sock: net.Socket;
  /* The capabilities negotiated on this connection. */
  declare welcome?: Msg;
  resume?: string;
  private guardHigh = 0;
  constructor(sockPath: string, { resumeFrom, kind = resumeFrom?.kind ?? 'cli', cid = resumeFrom?.cid ?? randomBytes(16).toString('hex'), device = resumeFrom?.device }: ClientOptions = {}) {
    this.path = sockPath; this.kind = kind; this.cid = cid; this.device = device || `${kind}:${cid.slice(0, 6)}`; this.resume = resumeFrom?.resume;
    this.queue = []; this.waiters = []; this.buf = ''; this.closed = false; this.rid = 0;
    if (resumeFrom) { this.guardHigh = resumeFrom.guardHigh; this.seqs = new Map(resumeFrom.seqs); }
  }
  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.sock = net.connect(this.path);
      this.sock.setEncoding('utf8');
      this.sock.once('connect', resolve); this.sock.once('error', reject);
      this.sock.on('data', d => { this.buf += d; let i; while ((i = this.buf.indexOf('\n')) >= 0) { const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1); if (line) this.push(JSON.parse(line)); } });
      this.sock.on('close', () => { this.closed = true; for (const w of this.waiters.splice(0)) w.reject(new Error('closed')); });
    });
  }
  push(msg: Msg): void {
    if (msg.t === 'ping') { this.sendRaw({ t: 'pong', rid: msg.rid }); return; }
    const i = this.waiters.findIndex(w => w.pred(msg));
    if (i >= 0) { const [w] = this.waiters.splice(i, 1); w.resolve(msg); } else this.queue.push(msg);
  }
  sendRaw(obj: Msg): void { this.sock.write(JSON.stringify(obj) + '\n'); }
  send(obj: Msg): void {
    if (obj.t === 'guarded-edit' && Number.isSafeInteger(Number(obj.rid))) this.guardHigh = Math.max(this.guardHigh, Number(obj.rid));
    this.sendRaw((obj.t === 'call' || obj.t === 'answer') && this.kind === 'frame' && !Object.hasOwn(obj, 'frame') ? { ...obj, frame: 1 } : obj);
  }
  /* The next message matching PRED (queued or future). */
  next(pred: (m: Msg) => boolean = () => true, timeout = 10000): Promise<Msg> {
    const i = this.queue.findIndex(pred);
    if (i >= 0) return Promise.resolve(this.queue.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const w: Waiter = { pred, resolve, reject };
      this.waiters.push(w);
      const t = setTimeout(() => { const k = this.waiters.indexOf(w); if (k >= 0) { this.waiters.splice(k, 1); reject(new Error(`timeout waiting for ${pred.toString().slice(0, 80)}; queue: ${JSON.stringify(this.queue).slice(0, 400)}`)); } }, timeout).unref();
      w.resolve = m => { clearTimeout(t); resolve(m); };
    });
  }
  async hello(extra: Msg = {}): Promise<Msg> {
    this.send({ t: 'hello', proto: 1, cid: this.cid, kind: this.kind, device: this.device,
      ...(this.resume ? { writer: this.cid, resume: this.resume } : {}), ...extra, caps: { writerIdentity: true, ...extra.caps } });
    const w = await this.next(m => m.t === 'welcome' || m.t === 'error');
    if (w.t === 'welcome') { this.welcome = w; this.cid = w.writer; this.resume = w.resume; }
    return w;
  }
  newRid(): string { return 'r' + (++this.rid); }
  /* A request with a rid; resolves with the matching result or error. */
  async request(msg: Msg): Promise<Msg> {
    const rid = msg.t === 'guarded-edit' ? msg.rid ?? String(this.guardHigh + 1) : this.newRid();
    this.send({ ...msg, rid }); return this.next(m => m.rid === rid && (m.t === 'result' || m.t === 'error'));
  }
  /** Exercise both sides of explicit export. Never approve a destination supplied only by the daemon. */
  async reviewedTangle(msg: Msg, targets: string[]): Promise<Msg> {
    assert.equal(this.welcome?.caps?.tangleReview, true, 'do not dispatch an export to an old daemon');
    const rid = this.newRid();
    this.send({ t: 'call', ...msg, rid });
    const review = await this.next(m => m.rid === rid && ['ask', 'result', 'error'].includes(m.t));
    if (review.t !== 'ask') {
      assert.ok(review.error || review.t === 'error', 'export completed without a reviewed plan');
      return review;
    }
    assert.equal(review.kind, 'tangle-review');
    assert.deepEqual(review.table, targets);
    this.send({ t: 'answer', rid, value: { ticket: review.init.ticket, targets } });
    return this.next(m => m.rid === rid && (m.t === 'result' || m.t === 'error'));
  }
  /* open: collects snap/chunk/edits/acks until opened; returns {text, ver, meta, edits, acks, error}. */
  async open(buf: string, { since, create }: { since?: number; create?: boolean } = {}): Promise<OpenResult> {
    const rid = this.newRid();
    const msg: Msg = { t: 'open', rid, buf }; if (since !== undefined) msg.since = since; if (create) msg.create = true;
    this.send(msg);
    const out: OpenResult = { text: null, ver: null, meta: null, edits: [], acks: [], error: null, moved: null };
    for (;;) {
      const m = await this.next(x => (x.rid === rid) || (x.buf === buf && ['edits', 'ack', 'moved', 'meta'].includes(x.t)));
      if (m.t === 'error') { out.error = m; return out; }
      if (m.t === 'snap') { out.text = m.text; out.ver = m.ver; out.meta = m.meta; if (m.more) { let more = true; while (more) { const c = await this.next(x => x.t === 'chunk' && x.rid === rid); out.text += c.text; more = c.more; } } }
      else if (m.t === 'edits') out.edits.push(m);
      else if (m.t === 'ack') out.acks.push(m);
      else if (m.t === 'moved') { out.moved = m.to; return out; }
      else if (m.t === 'meta') out.meta = m;
      else if (m.t === 'opened') { out.buf = m.buf; out.ver = m.ver; return out; }
    }
  }
  seqs = new Map<string, number>();
  /* One edit; resolves with the ack or error for it. */
  async edit(buf: string, base: number, ops: EditOp[], undo?: UndoTag): Promise<Msg> {
    const seq = (this.seqs.get(buf) || 0) + 1; this.seqs.set(buf, seq);
    const msg: Msg = { t: 'edit', buf, base, seq, ops }; if (undo) msg.undo = undo;
    this.send(msg);
    return this.next(m => (m.t === 'ack' || m.t === 'error') && m.seq === seq); // the ack carries the canonical id
  }
  call(cmd: string, args: unknown[] = [], ctx: Msg = {}, buf?: string): Promise<Msg> { const m: Msg = { t: 'call', cmd, args, ctx }; if (buf) m.buf = buf; return this.request(m); }
  form(form: string): Promise<Msg> { return this.request({ t: 'call', form, ctx: {} }); }
  close(): void { this.closed = true; this.sock.end(); this.sock.destroy(); for (const w of this.waiters.splice(0)) w.reject(new Error('client closed')); }
}

/* A WebSocket-like object over the unix socket: onopen/onmessage/onclose/onerror, send(text), close(). */
export interface FakeSocket {
  readonly owner?: string;
  onopen: (() => void) | null;
  onmessage: ((e: { data: string }) => void) | null;
  onclose: (() => void) | null;
  onerror: ((e: Error) => void) | null;
  send(str: string): void;
  close(): void;
}
export function transport(sockPath: string) {
  return () => {
    const s = net.connect(sockPath); s.setEncoding('utf8');
    const ws: FakeSocket = { owner: sockPath, onopen: null, onmessage: null, onclose: null, onerror: null, send: str => { s.write(str + '\n'); }, close: () => s.destroy() };
    let buf = '';
    s.on('connect', () => ws.onopen && ws.onopen());
    s.on('data', d => { buf += d; let i: number; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line && ws.onmessage) ws.onmessage({ data: line }); } });
    s.on('close', () => ws.onclose && ws.onclose());
    s.on('error', e => ws.onerror && ws.onerror(e));
    return ws;
  };
}
