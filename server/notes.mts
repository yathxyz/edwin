// The notes index (spec §11): every *.md under notesDir parsed under the grammar of
// scm/notes-syntax.scm into file, heading, block, link, task and card records (R11.1–R11.3), kept fresh
// from buffer edits (300 ms after the last one, from the live text), from file system events and a 10 s sweep
// (R11.4), parsed in a worker thread (R11.5), snapshotted to <stateDir>/notes-index/index.json (R11.6), and
// announced to every client as notes{gen} on each change (R11.7). The notes-* server commands (§11.3) and
// the Lisp procedures of §11.4 read it; the writes among them are edits to buffers (R11.9).
import fs from 'node:fs';
import path from 'node:path';
import { Worker, MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { ProtoError } from './proto.mts';
import { writeAtomic } from './files.mts';
import { PathError, decodePathName, pathToId, realPath, relativeFileId, under, windowsPathId } from './paths.mts';
import { parseFile, compileGrammar, NOTE_EXT, ignoreMatcher } from '../src/notes-parse.mts';
import type { RawGrammar, Grammar, GrepFile, GrepHit, GrepJob } from '../src/notes-parse.mts';
import { NotesIndex, installNotesPrimitives, loadNotesGrammar, publicTask } from '../src/notes-index.mts';
import type { PublicTask } from '../src/notes-index.mts';
import type { MessagePort } from 'node:worker_threads';
import type { Authority, ParsedId } from './paths.mts';
import type { By, CallResult } from './proto.mts';
import type { Server, Log, Lisp, SchemeValue } from './main.mts';
import type { Client } from './session.mts';
import type { SBuf, Moved } from './buffers.mts';
import type {
  ParsedFile, ParseOutcome, ParseItem, ParseJob, ScanJob, WorkerReply, ScannedReply, GreppedReply, SyncReply,
} from './notes-parse.mts';

const windows = process.platform === 'win32';
export const name = 'notes';
export const EDIT_DEBOUNCE_MS = 300;
export const FS_DEBOUNCE_MS = 200;
export const SWEEP_MS = 10000;
export const SNAPSHOT_MS = 60000;
export const PARSE_CHUNK = 64;
const SYNC_TIMEOUT_MS = 30000;
const SNAPSHOT_VERSION = 2;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCM_FILE = path.join(HERE, '..', 'scm', 'notes-syntax.scm');
const PARSER = new URL('./notes-parse.mts', import.meta.url);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const KEY_RE = /^[A-Za-z][\w-]*$/;
/* A card id without a block anchor: path#LINE, then #fwd, #rev or #cN for the cards of one block. */
const UNANCHORED_CARD = /^(.+)#(\d+)((?:#(?:fwd|rev|c\d+))?)$/;
/* A new block anchor label: five base-36 characters. */
const mintAnchor = () => { let s = ''; for (const b of randomBytes(5)) s += (b % 36).toString(36); return s; };
/* A label from MINT that TAKEN (the file's anchors) does not hold, retried on a collision. */
export function freeAnchor(taken: Set<string>, mint: () => string = mintAnchor, tries = 100): string {
  for (let i = 0; i < tries; i++) { const label = mint(); if (!taken.has(label)) return label; }
  throw new Error('no free anchor label');
}

type Params = Record<string, any>; // any: a server command's object argument (wire JSON), read field by field
const param = (args: unknown): Params => (Array.isArray(args) && args[0] && typeof args[0] === 'object' && !Array.isArray(args[0]) ? args[0] : {});
const bad = (msg: string) => new ProtoError('bad_request', msg);

/* The directory of a new note ID (notesDir-relative, its segments already checked): a new note may sit in a
   directory that does not exist yet, so walk the existing components as the kernel sees them (a symlink on
   the way must still land inside notesDir, and a dangling one is refused), then make the missing ones under
   that real parent, so nothing is created outside the notes tree. Returns the real path the note will have.
   Shared by notes-append (noteBuffer) and by open{create} in buffers.mts. Throws ProtoError bad_request or
   refused_path. */
export function ensureNoteDir(id: string, realRoot: string, auth: Authority): string {
  const segs = id.split('/'), dirs = segs.slice(0, -1);
  let base = realRoot, i = 0;
  for (; i < dirs.length; i++) {
    let r;
    try { r = realPath(path.join(base, dirs[i])); } catch (e) { throw bad(`${id}: ${e.message}`); }
    if (r.symlink && !r.exists) throw bad(`${id}: ${dirs[i]} is a dangling symlink`);
    if (!r.exists) break;
    if (!under(r.real, realRoot)) throw bad(`${id} is outside the notes directory`);
    base = r.real;
  }
  const cand = path.join(base, ...dirs.slice(i), segs[segs.length - 1]);
  if (!under(cand, realRoot) || cand === realRoot) throw bad(`${id} is outside the notes directory`);
  try { auth.checkWrite(cand); } catch (e) { throw new ProtoError('refused_path', e.message); }
  if (i < dirs.length) { try { fs.mkdirSync(path.dirname(cand), { recursive: true, mode: 0o700 }); } catch (e) { throw bad(`${id}: ${e.code || e.message}`); } }
  return cand;
}
export interface RefreshResult { files: number; parsed: number; reused?: number; ms: number }
export interface Startup { total: number; parsed: number; reused?: number; buffers?: number; ms: number }
interface PendingJob { resolve(value: unknown): void; reject(e: Error): void }
type JobResult = { parse: ParseOutcome[]; scan: ScannedReply; grep: GreppedReply };
type CommandFn = (client: Client, p: Params, args: unknown[], ctx: unknown, buf: string | undefined) => CallResult | Promise<CallResult>;

export class Notes extends NotesIndex {
  declare server: Server;
  declare log: Log;
  declare L: Lisp;
  declare root: string;
  declare realRoot: string;
  declare stateFile: string;
  declare dirty: boolean;
  declare jobs: Map<number, PendingJob>;
  declare jobSeq: number;
  declare worker: Worker | null;
  declare workerStarts: number;
  declare bufferTimers: Map<SBuf, NodeJS.Timeout>;
  declare fsTimers: Map<string, NodeJS.Timeout>;
  declare sweeping: Promise<RefreshResult> | null;
  declare sweepTimer: NodeJS.Timeout | null;
  declare broadcastTimer: NodeJS.Timeout | null;
  declare startup: Startup;
  declare watcher: fs.FSWatcher | null;
  declare recursiveWatch: boolean;
  declare grammar: RawGrammar;
  declare G: Grammar;
  declare signal: Int32Array;
  declare syncPort: MessagePort;
  declare stopped: boolean | undefined;
  declare snapshotTimer: NodeJS.Timeout | undefined;
  declare sweepSoon: NodeJS.Timeout | null | undefined;
  declare ready: Promise<void>;
  /* Called after every change of the index (changed()). */
  declare onChange: (() => void)[];
  private skippedNames = 0;
  constructor(server: Server) {
    const root = server.cfg.notesDir, realRoot = server.auth.realNotesDir();
    super(
      target => {
        const native = windows ? path.normalize(target) : target;
        return path.isAbsolute(native) ? relativeFileId(native, realRoot) ?? relativeFileId(native, root) : null;
      },
      (source, target) => {
        const rel = pathToId(target);
        return [path.posix.normalize(path.posix.join(path.posix.dirname(source), rel)), path.posix.normalize(rel)];
      },
    );
    this.server = server; this.log = server.log; this.L = server.L;
    this.root = root; this.realRoot = realRoot;
    this.stateFile = path.join(server.cfg.stateDir, 'notes-index', 'index.json');
    this.dirty = false;
    this.jobs = new Map(); this.jobSeq = 0; this.worker = null; this.workerStarts = 0;
    this.bufferTimers = new Map(); this.fsTimers = new Map();
    this.sweeping = null; this.sweepTimer = null; this.broadcastTimer = null;
    this.startup = { total: 0, parsed: 0, reused: 0, buffers: 0, ms: 0 };
    this.watcher = null; this.recursiveWatch = false;
    this.onChange = [];
  }

  /* ---------- grammar and Scheme ---------- */
  loadGrammar() {
    this.L.evalText(fs.readFileSync(SCM_FILE, 'utf8'));
    this.grammar = loadNotesGrammar(this.L);
    this.G = compileGrammar(this.grammar);
  }
  ignorePatterns(): string[] {
    try { const v = this.L.get('notes-index-ignore'); return v === undefined || v === false ? [] : this.L.arr(v).filter((x: SchemeValue) => typeof x === 'string'); } catch (e) { return []; }
  }

  /* ---------- the worker (R11.5) ---------- */
  startWorker() {
    if (this.worker) return;
    const sab = new SharedArrayBuffer(4);
    this.signal = new Int32Array(sab);
    const { port1, port2 } = new MessageChannel();
    this.syncPort = port1;
    const w = new Worker(PARSER, { workerData: { notesWorker: true, grammar: this.grammar, syncPort: port2, signal: this.signal, exclusions: this.server.auth.agent?.exclusions }, transferList: [port2] });
    this.worker = w; this.workerStarts++;
    w.unref();
    w.on('message', msg => this.onWorkerMessage(msg));
    w.on('error', e => { this.log.error('notes', { worker: 'error', error: e.message }); });
    w.on('exit', code => {
      if (this.worker !== w) return;
      this.worker = null;
      for (const j of this.jobs.values()) j.reject(new Error(`notes worker exited with ${code}`));
      this.jobs.clear();
      if (!this.stopped && this.workerStarts < 5) { this.log.warn('notes', { worker: 'restart', code }); this.startWorker(); }
      else if (!this.stopped) this.log.error('notes', { worker: 'gave up', code });
    });
  }
  onWorkerMessage(msg: WorkerReply) {
    const j = this.jobs.get(msg.jobId);
    if (msg.t === 'parsed') { this.apply(msg.results); if (j) { this.jobs.delete(msg.jobId); j.resolve(msg.results); } return; }
    if (!j) return;
    this.jobs.delete(msg.jobId);
    if (msg.t === 'error') j.reject(new Error(msg.error)); else j.resolve(msg);
  }
  job<T extends ParseJob | ScanJob | GrepJob>(msg: T): Promise<JobResult[T['t']]> {
    if (!this.worker) this.startWorker();
    const jobId = ++this.jobSeq;
    return new Promise((resolve, reject) => { this.jobs.set(jobId, { resolve, reject }); this.worker!.postMessage({ ...msg, jobId }); });
  }
  /* A job answered on the synchronous channel: the main thread waits on the shared signal and reads the one
     reply. Used by the Lisp procedures (notes-grep, unlinked-mentions) until Scheme can block (S.block). */
  syncJob(msg: GrepJob): Extract<SyncReply, { hits: GrepHit[] }> {
    if (!this.worker) this.startWorker();
    const jobId = ++this.jobSeq;
    Atomics.store(this.signal, 0, 0);
    this.syncPort.postMessage({ ...msg, jobId });
    const r = Atomics.wait(this.signal, 0, 0, SYNC_TIMEOUT_MS);
    if (r === 'timed-out') throw new Error('the notes worker did not answer in time');
    const m = receiveMessageOnPort(this.syncPort);
    if (!m || !m.message) throw new Error('the notes worker sent no reply');
    if (m.message.error) throw new Error(m.message.error);
    return m.message;
  }

  /* ---------- the index ---------- */
  /* Apply parse results from the worker or an in-process parse; bumps the generation when anything changed. */
  apply(results: ParseOutcome[]) {
    let changed = false;
    for (const r of results) {
      const old = this.files.get(r.id);
      const live = this.bufferFor(r.id);
      if (live?.ed.fileFormat?.binary) {
        if (old) { this.files.delete(r.id); changed = true; }
        continue;
      }
      if (r.skipped || r.error) {
        if (r.error) this.log.warn('notes', { file: r.id, error: r.error });
        if (old) { this.files.delete(r.id); changed = true; }
        continue;
      }
      /* The live buffer's text wins over a disk parse (R11.4). */
      if (!(r as ParsedFile).fromBuffer && live && old && old.fromBuffer) continue;
      this.files.set(r.id, { id: r.id, mtimeMs: (r as ParsedFile).mtimeMs, size: (r as ParsedFile).size, rec: (r as ParsedFile).rec, fromBuffer: !!(r as ParsedFile).fromBuffer });
      changed = true;
    }
    if (changed) this.changed();
  }
  changed() {
    super.changed(); this.dirty = true;
    try { this.L.set('notes-generation', this.gen); } catch (e) { /* the variable is defined by notes-syntax.scm */ }
    for (const f of this.onChange) f();
    if (!this.broadcastTimer) this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = null;
      const msg = { t: 'notes', gen: this.gen };
      for (const c of this.server.clients) if (c.hello && !c.closed) c.send(msg);
    }, 20);
  }

  /* ---------- buffers (R11.4) ---------- */
  /* The notesDir-relative id of a buffer that the index covers, else null. */
  noteIdOf(sb: SBuf | null | undefined): string | null {
    if (!sb || !sb.file || sb.special) return null;
    const id = relativeFileId(sb.file, this.realRoot);
    if (id === null || !NOTE_EXT.test(id) || id.split('/').some(s => s.startsWith('.') && s.length > 1 && s !== '..')) return null;
    if (ignoreMatcher(this.ignorePatterns())(id, false)) return null;
    return id;
  }
  bufferFor(id: string): SBuf | null { return this.server.buffers.byFile(path.join(this.realRoot, id)) || this.server.buffers.byFile(path.join(this.root, id)); }
  scheduleBuffer(sb: SBuf) {
    const id = this.noteIdOf(sb);
    if (!id) return;
    if (sb.ed.fileFormat?.binary) { if (this.files.delete(id)) this.changed(); return; }
    const t = this.bufferTimers.get(sb);
    if (t) clearTimeout(t);
    this.bufferTimers.set(sb, setTimeout(() => { this.bufferTimers.delete(sb); this.indexBuffer(sb).catch(e => this.log.warn('notes', { buf: sb.id, error: e.message })); }, EDIT_DEBOUNCE_MS));
  }
  /* Re-parse SB's live text in the worker (the text is copied once). */
  indexBuffer(sb: SBuf): Promise<unknown> {
    const id = this.noteIdOf(sb);
    if (!id || !this.server.buffers.byJid.has(sb.jid)) return Promise.resolve();
    if (sb.ed.fileFormat?.binary) { if (this.files.delete(id)) this.changed(); return Promise.resolve(); }
    return this.job({ t: 'parse', items: [{ id, text: sb.text, mtimeMs: -1 }] });
  }
  /* Re-parse SB now, in this thread: after an edit the server itself made, so the next read sees it. */
  indexBufferNow(sb: SBuf) {
    const id = this.noteIdOf(sb);
    if (!id) return;
    if (sb.ed.fileFormat?.binary) { if (this.files.delete(id)) this.changed(); return; }
    const t = this.bufferTimers.get(sb); if (t) { clearTimeout(t); this.bufferTimers.delete(sb); }
    const rec = parseFile(id, sb.text, this.G);
    rec.file.mtime = null;
    this.apply([{ id, mtimeMs: -1, size: sb.text.length, rec, fromBuffer: true }]);
  }
  /* A buffer's file was saved or seen on disk unchanged from the buffer: key its entry by the disk state so
     a restart need not parse it again. */
  refreshStat(id: string, sb: SBuf | null) {
    const e = this.files.get(id);
    if (!e || !sb || sb.modified) return;
    try { const st = fs.statSync(sb.file!); e.mtimeMs = st.mtimeMs; e.size = st.size; e.fromBuffer = false; this.dirty = true; } catch (err) { /* gone; the sweep will see */ }
  }

  /* ---------- disk (R11.4, R11.1) ---------- */
  startWatch() {
    try {
      this.watcher = fs.watch(this.root, { recursive: true, persistent: false, encoding: 'buffer' }, (ev, fname) => this.onFsEvent(fname));
      this.watcher.on('error', e => { this.log.warn('notes', { watch: 'error', error: e.message }); this.recursiveWatch = false; try { this.watcher!.close(); } catch (x) { /* closed */ } this.watcher = null; });
      this.recursiveWatch = true;
    } catch (e) { this.log.warn('notes', { watch: 'unavailable', error: e.message }); this.recursiveWatch = false; }
    this.sweepTimer = setInterval(() => this.sweep().catch(e => this.log.warn('notes', { sweep: e.message })), SWEEP_MS);
    this.sweepTimer.unref();
    this.snapshotTimer = setInterval(() => this.snapshot(), SNAPSHOT_MS);
    this.snapshotTimer.unref();
  }
  /* Whether the notesDir-relative REL is a file the index covers (R11.1). */
  indexable(rel: string): boolean { return NOTE_EXT.test(rel) && !rel.split('/').some(s => s.startsWith('.')) && !ignoreMatcher(this.ignorePatterns())(rel, false); }
  onFsEvent(fname: string | Buffer | null) {
    if (this.stopped) return;
    if (!fname) { this.scheduleSweep(500); return; }
    const name = decodePathName(fname);
    if (name === null) { this.scheduleSweep(500); return; }
    const rel = pathToId(name);
    if (this.indexable(rel)) {
      const t = this.fsTimers.get(rel); if (t) clearTimeout(t);
      this.fsTimers.set(rel, setTimeout(() => { this.fsTimers.delete(rel); this.checkFile(rel); }, FS_DEBOUNCE_MS));
      return;
    }
    /* A directory came or went: the sweep finds what is inside. */
    try { if (fs.statSync(path.join(this.root, rel)).isDirectory()) this.scheduleSweep(500); } catch (e) { /* a file we do not index */ }
  }
  checkFile(rel: string) {
    const abs = path.join(this.root, rel), sb = this.bufferFor(rel);
    if (sb) { this.refreshStat(rel, sb); return; }
    let st;
    try { st = fs.statSync(abs); } catch (e) { if (this.files.delete(rel)) this.changed(); return; }
    if (!st.isFile()) return;
    const e = this.files.get(rel);
    if (e && !e.fromBuffer && e.mtimeMs === st.mtimeMs && e.size === st.size) return;
    this.job({ t: 'parse', items: [{ id: rel, file: abs }] }).catch(err => this.log.warn('notes', { file: rel, error: err.message }));
  }
  /* edwind renamed FROM to TO (real paths, buffers.rename): the old ids leave the index at once, the moved buffers
     are parsed from their text, and what else arrived under notesDir is read by checkFile or, for a directory, by
     the sweep. */
  renamed(from: string, to: string) {
    const a = relativeFileId(from, this.realRoot);
    let dropped = false;
    if (a !== null) for (const id of [...this.files.keys()]) if (id === a || id.startsWith(a + '/')) { this.files.delete(id); dropped = true; }
    if (dropped) this.changed();
    for (const sb of this.server.buffers.all()) if (sb.file && under(sb.file, to) && this.noteIdOf(sb)) this.indexBufferNow(sb);
    const b = relativeFileId(to, this.realRoot);
    if (b === null) return;
    let st;
    try { st = fs.statSync(to); } catch (e) { return; }
    if (st.isDirectory()) this.scheduleSweep(0);
    else if (!this.bufferFor(b) && this.indexable(b)) this.checkFile(b);
  }
  scheduleSweep(ms: number) { if (this.sweepSoon) return; this.sweepSoon = setTimeout(() => { this.sweepSoon = null; this.sweep().catch(e => this.log.warn('notes', { sweep: e.message })); }, ms); this.sweepSoon.unref(); }
  /* Scan the tree in the worker and parse what differs from the index (FULL: everything). */
  async refresh(full: boolean): Promise<RefreshResult> {
    const t0 = Date.now();
    const { files: scanned, skippedNames } = await this.job({ t: 'scan', root: this.root, ignore: this.ignorePatterns() });
    if (this.stopped) return { files: 0, parsed: 0, ms: 0 };
    if (skippedNames && skippedNames !== this.skippedNames) this.log.warn('notes', { skippedNames, reason: 'non-UTF-8 paths edwind cannot address' });
    this.skippedNames = skippedNames;
    const seen = new Set<string>(), items: ParseItem[] = [];
    let reused = 0;
    for (const f of scanned) {
      seen.add(f.id);
      const e = this.files.get(f.id);
      const sb = this.bufferFor(f.id);
      if (sb?.ed.fileFormat?.binary) continue;
      /* An open buffer is the truth for its file: parse its text when the entry is missing or the buffer holds
         unsaved changes (a journal replayed at start). */
      if (sb) { if (!e || sb.modified) items.push({ id: f.id, text: sb.text, mtimeMs: -1 }); else reused++; continue; }
      if (full || !e || e.fromBuffer || e.mtimeMs !== f.mtimeMs || e.size !== f.size) items.push({ id: f.id, file: path.join(this.root, f.id) });
      else reused++;
    }
    let dropped = false;
    for (const id of [...this.files.keys()]) {
      const sb = this.bufferFor(id);
      if (sb?.ed.fileFormat?.binary || (!seen.has(id) && !sb)) { this.files.delete(id); dropped = true; }
    }
    if (dropped) this.changed();
    const chunks: ParseItem[][] = [];
    for (let i = 0; i < items.length; i += PARSE_CHUNK) chunks.push(items.slice(i, i + PARSE_CHUNK));
    await Promise.all(chunks.map(c => this.job({ t: 'parse', items: c })));
    return { files: scanned.length, parsed: items.length, reused, ms: Date.now() - t0 };
  }
  sweep(): Promise<RefreshResult> {
    if (this.sweeping) return this.sweeping;
    this.sweeping = this.refresh(false).finally(() => { this.sweeping = null; });
    return this.sweeping;
  }
  async rebuild(): Promise<{ files: number; ms: number }> {
    const r = await this.refresh(true);
    this.log.info('notes', { rebuild: r.files, ms: r.ms });
    return { files: r.files, ms: r.ms };
  }

  /* ---------- snapshot (R11.6) ---------- */
  loadSnapshot() {
    let snap: any; // any: the snapshot file, checked below
    try { snap = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') this.log.warn('notes', { snapshot: 'unreadable', error: e.message }); return; }
    if (!snap || snap.v !== SNAPSHOT_VERSION || !Array.isArray(snap.files)) { this.log.warn('notes', { snapshot: 'ignored', reason: 'unknown format' }); return; }
    for (const e of snap.files) if (e && typeof e.id === 'string' && NOTE_EXT.test(e.id) && e.rec && e.rec.file) this.files.set(e.id, { id: e.id, mtimeMs: e.mtimeMs, size: e.size, rec: e.rec, fromBuffer: !!e.fromBuffer });
    this.gen = Number.isInteger(snap.gen) ? snap.gen : 0;
  }
  snapshot(): boolean {
    if (!this.dirty) return false;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true, mode: 0o700 });
      writeAtomic(this.stateFile, JSON.stringify({ v: SNAPSHOT_VERSION, gen: this.gen, at: Date.now(), files: [...this.files.values()] }));
      this.dirty = false;
      return true;
    } catch (e) { this.log.warn('notes', { snapshot: 'failed', error: e.message }); return false; }
  }

  /* ---------- install ---------- */
  async install() {
    const { server } = this;
    this.loadGrammar();
    this.startWorker();
    this.loadSnapshot();
    const t0 = Date.now();
    this.ready = this.refresh(false).then(r => {
      this.startup = { total: r.files, parsed: r.parsed, reused: r.reused, ms: Date.now() - t0 };
      this.log.info('notes', { start: r.files, parsed: r.parsed, reused: r.reused, ms: this.startup.ms, gen: this.gen, watch: this.recursiveWatch ? 'recursive' : 'sweep' });
    }).catch(e => this.log.error('notes', { start: 'failed', error: e.message }));
    server.buffers.on('afterBatch', sb => this.scheduleBuffer(sb));
    server.buffers.on('saved', sb => { const id = this.noteIdOf(sb); if (id) this.refreshStat(id, sb); });
    server.buffers.on('renamed', (from, to) => this.renamed(from, to));
    server.buffers.on('killed', sb => { const id = this.noteIdOf(sb); if (!id) return; const t = this.bufferTimers.get(sb); if (t) { clearTimeout(t); this.bufferTimers.delete(sb); } this.checkFile(id); });
    this.startWatch();
    server.statusProviders.push(() => ({ notesExists: this.exists(), notesGen: this.gen }));
    this.defineCommands();
    this.definePrimitives();
  }
  async shutdown() {
    this.stopped = true;
    if (this.watcher) { try { this.watcher.close(); } catch (e) { /* closed */ } }
    clearInterval(this.sweepTimer!); clearInterval(this.snapshotTimer); clearTimeout(this.sweepSoon!); clearTimeout(this.broadcastTimer!);
    for (const t of this.bufferTimers.values()) clearTimeout(t);
    for (const t of this.fsTimers.values()) clearTimeout(t);
    /* Buffers edited in the last 300 ms are indexed now so the snapshot has them. */
    for (const sb of [...this.bufferTimers.keys()]) { try { this.indexBufferNow(sb); } catch (e) { /* skip */ } }
    this.bufferTimers.clear();
    this.snapshot();
    if (this.worker) { const w = this.worker; this.worker = null; await w.terminate().catch(() => {}); }
    for (const j of this.jobs.values()) j.reject(new Error('edwind is stopping'));
    this.jobs.clear();
  }
  exists(): boolean { try { return fs.statSync(this.root).isDirectory(); } catch (e) { return false; } }

  /* ---------- the writes (R11.9): edits to buffers, never direct file writes ---------- */
  /* Attribution of a write made for a web client: its by when it names one, else the client's own. */
  byOf(by: unknown, client: Client): By {
    if (by && typeof by === 'object' && typeof (by as By).kind === 'string' && ['agent', 'frame', 'web', 'cli'].includes((by as By).kind)) {
      const out: Record<string, string> = {}; for (const [k, v] of Object.entries(by)) if (typeof v === 'string' && k.length <= 32 && v.length <= 256) out[k] = v; return out as unknown as By;
    }
    if (typeof by === 'string' && by) return { kind: 'agent', agent: by.slice(0, 256) };
    return client.by();
  }
  /* The buffer of the notesDir-relative ID (opened or created); a path outside notesDir is bad_request. */
  noteBuffer(raw: unknown, create: boolean): SBuf {
    if (typeof raw !== 'string' || !raw) throw bad('path is required');
    let id = raw;
    if (windows) {
      let fileId: ReturnType<typeof windowsPathId>;
      try { fileId = windowsPathId(id); } catch (e) { throw bad(e.message); }
      if (fileId.kind !== 'relative') throw bad(`path must be relative to the notes directory: ${JSON.stringify(id)}`);
      id = fileId.id;
    }
    if (id.startsWith('/') || id.startsWith('~') || id.startsWith('name:') || id.includes('\0')) throw bad(`path must be relative to the notes directory: ${JSON.stringify(id)}`);
    const segs = id.split('/');
    if (segs.some(s => s === '' || s === '.' || s === '..')) throw bad(`bad relative path ${JSON.stringify(id)}`);
    if (!NOTE_EXT.test(id)) throw bad('a note path must end in .md');
    if (create) ensureNoteDir(id, this.realRoot, this.server.auth);
    let p: Extract<ParsedId, { kind: 'file' }>;
    try { p = this.server.auth.parseId(id) as Extract<ParsedId, { kind: 'file' }>; } catch (e) { if (e instanceof PathError) throw bad(`${id}: ${e.message}`); throw e; }
    if (!under(p.real, this.realRoot) || p.real === this.realRoot) throw bad(`${id} is outside the notes directory`);
    if (create && !p.exists) { try { this.server.auth.checkWrite(p.real); } catch (e) { throw new ProtoError('refused_path', e.message); } }
    let sb = this.server.buffers.resolve(id, create) as SBuf & Partial<Moved>;
    if (sb.moved) sb = this.server.buffers.resolve(sb.moved, create) as SBuf & Partial<Moved>;
    if (sb.readOnly) throw new ProtoError('read_only', String(sb.readOnly));
    return sb;
  }
  async editBuffer(sb: SBuf, ops: [number, string, string][], by: By) {
    const seq = this.server.buffers.seq;
    const entry = seq.applyBatch(sb, ops, by);
    await seq.commit(sb, entry, null);
    this.indexBufferNow(sb);
    return entry;
  }
  findTask(id: unknown): PublicTask | null {
    if (typeof id !== 'string' || !id) return null;
    const { tasks } = this.derived();
    const an = id.replace(/^\^/, '');
    return tasks.find(t => t.id === id) || tasks.find(t => t.node === id) || tasks.find(t => t.node.endsWith('#^' + an)) || null;
  }
  /* notes-task-set: the keyword and the `key::` fields of a task, as one edit batch. */
  async taskSet(client: Client, p: Params): Promise<CallResult> {
    const t0 = this.findTask(p.id);
    if (!t0) throw bad(`no task ${p.id}`);
    const kw = p.kw === undefined || p.kw === null ? null : p.kw;
    if (kw !== null && !this.G.kws.includes(kw)) throw bad(`unknown task keyword ${JSON.stringify(kw)}`);
    const set: Record<string, string> = p.set && typeof p.set === 'object' && !Array.isArray(p.set) ? p.set : {};
    for (const [k, v] of Object.entries(set)) if (!KEY_RE.test(k) || typeof v !== 'string' || /[\n\r]/.test(v)) throw bad(`bad field ${JSON.stringify(k)}`);
    const sb = this.noteBuffer(t0.path, false);
    const text = sb.text, lines = text.split('\n');
    const live = parseFile(t0.path, text, this.G).tasks;
    const t = live.find(x => x.line === t0.line && x.title === t0.title) || live.find(x => x.node === t0.node && x.title === t0.title) || live.find(x => x.line === t0.line) || live.find(x => x.title === t0.title && x.kw === t0.kw);
    if (!t) throw bad(`task ${p.id} is not in the current text of ${t0.path}`);
    const offsets = [0]; for (const l of lines) offsets.push(offsets[offsets.length - 1] + l.length + 1);
    const head = lines[t.line - 1], hm = this.G.task.exec(head);
    if (!hm) throw bad(`task ${p.id} is not in the current text of ${t0.path}`);
    const edits: [number, string, string][] = [];
    if (kw !== null && kw !== hm[3]) edits.push([offsets[t.line - 1] + hm[1].length + hm[2].length, hm[3], kw]);
    const indent = hm[2].startsWith('#') ? '' : ' '.repeat(hm[1].length + 2);
    const inserts: string[] = [];
    for (const [k, v] of Object.entries(set)) {
      let done = false;
      for (let j = t.line; j < t.endLine && j < lines.length; j++) {
        const fm = this.G.field.exec(lines[j]);
        if (!fm || fm[1].toLowerCase() !== k.toLowerCase()) continue;
        const start = lines[j].indexOf('::') + 2, vs = lines[j].indexOf(fm[2], start);
        edits.push([offsets[j] + vs, fm[2], v]); done = true; break;
      }
      if (!done) inserts.push(`\n${indent}${k}:: ${v}`);
    }
    if (inserts.length) edits.push([offsets[t.line - 1] + head.length, '', inserts.join('')]);
    if (!edits.length) return { value: publicTask(t), msg: 'nothing to change' };
    edits.sort((a, b) => a[0] - b[0]);
    const ops: [number, string, string][] = []; let delta = 0;
    for (const [pos, del, ins] of edits) { ops.push([pos + delta, del, ins]); delta += ins.length - del.length; }
    await this.editBuffer(sb, ops, this.byOf(p.by, client));
    this.log.info('notes', { task: t.id, kw, fields: Object.keys(set) });
    const now = this.derived().tasks.find(x => x.path === t.path && x.line === t.line) || null;
    return { value: now };
  }
  /* POST /api/journal {day}: journal/<day>.md from journal-template when absent. */
  async journal(client: Client, p: Params): Promise<CallResult> {
    const day = p.day;
    if (typeof day !== 'string' || !DAY_RE.test(day)) throw bad('day must be YYYY-MM-DD');
    const id = `journal/${day}.md`;
    const existing = this.server.buffers.byId.get(id) || this.bufferFor(id);
    if (existing || fs.existsSync(path.join(this.root, id))) return { value: { path: id, created: false } };
    const sb = this.noteBuffer(id, true);
    let text: SchemeValue;
    const tpl = this.L.get('journal-template');
    if (typeof tpl === 'function') text = this.L.S.callProc(tpl, [day]);
    else if (typeof tpl === 'string') text = tpl.replace(/<day>/g, day);
    else text = `# ${day}\n\n`;
    if (typeof text !== 'string') throw bad('journal-template did not give a string');
    const by = this.byOf(p.by, client);
    if (text) await this.editBuffer(sb, [[0, sb.text, text]], by);
    await this.server.buffers.save(sb);
    this.log.info('notes', { journal: id, created: true });
    return { value: { path: id, created: true } };
  }
  /* POST /api/notes/append {path, text, by}: TEXT appended to the note as an edit, on its own lines. */
  async append(client: Client, p: Params): Promise<CallResult> {
    if (typeof p.text !== 'string') throw bad('text must be a string');
    const sb = this.noteBuffer(p.path, true);
    const cur = sb.text;
    let ins = p.text;
    if (cur.length && !cur.endsWith('\n')) ins = '\n' + ins;
    if (ins.length && !ins.endsWith('\n')) ins += '\n';
    if (ins) await this.editBuffer(sb, [[cur.length, '', ins]], this.byOf(p.by, client));
    this.log.info('notes', { append: sb.id, chars: ins.length });
    return { value: { path: sb.id } };
  }
  /* notes-fill {path, text}: the note (created if missing) gets TEXT exactly when it is empty, as one edit, and is
     saved. The check and the edit are one step here, so two tabs migrating the same page fill it once. A path
     renamed away is left alone. Answers {path, same}: whether the note's text is now TEXT. */
  async fill(client: Client, p: Params): Promise<CallResult> {
    if (typeof p.text !== 'string') throw bad('text must be a string');
    const sb = this.noteBuffer(p.path, true);
    if (sb.id !== p.path) return { value: { path: sb.id, same: false } };
    if (sb.text === '' && p.text) { await this.editBuffer(sb, [[0, '', p.text]], this.byOf(p.by, client)); await this.server.buffers.save(sb); }
    return { value: { path: sb.id, same: sb.text === p.text } };
  }
  /* The review log of cards: <notesDir>/.reviews/*.jsonl, one JSON object per line. */
  reviewsDir(): string { return path.join(this.root, '.reviews'); }
  readReviews() {
    const dir = this.reviewsDir(), out: unknown[] = [];
    let names: string[] = [];
    try { names = fs.readdirSync(dir).filter(n => n.endsWith('.jsonl')).sort(); } catch (e) { return { dir, reviews: out }; }
    for (const n of names) {
      let text;
      /* A symlinked log is read through the authority like any file (never a refused path). */
      try { text = fs.readFileSync(this.server.auth.checkRead(realPath(path.join(dir, n)).real), 'utf8'); } catch (e) { continue; }
      for (const line of text.split('\n')) { if (!line.trim()) continue; try { out.push(JSON.parse(line)); } catch (e) { /* a torn line */ } }
    }
    return { dir, reviews: out };
  }
  async appendReviews(client: Client, p: Params) {
    const reviews = p.reviews;
    if (!Array.isArray(reviews) || !reviews.every(r => r && typeof r === 'object')) throw bad('reviews must be a list of objects');
    const dir = this.reviewsDir();
    /* The write goes to the real paths: .reviews and the log resolved through the kernel, so a symlink planted in
       notesDir cannot carry the append outside the write roots or into a refused path (R6.1, R14.8). */
    let file: string;
    try {
      const d = realPath(dir);
      if (d.symlink && !d.exists) throw new PathError('refused_path', `${dir}: a dangling symlink`);
      this.server.auth.checkWrite(d.real);
      if (!d.exists) fs.mkdirSync(d.real, { recursive: true, mode: 0o700 });
      const f = realPath(path.join(d.real, `${this.server.cfg.host}.jsonl`));
      if (f.symlink && !f.exists) throw new PathError('refused_path', `${f.real}: a dangling symlink`);
      file = this.server.auth.checkWrite(f.real);
    } catch (e) { throw new ProtoError('refused_path', e.message); }
    const { lines, anchored } = await this.anchorReviews(reviews, this.byOf(p.by, client));
    if (lines.length) fs.appendFileSync(file, lines.map(r => JSON.stringify(r) + '\n').join(''), { mode: 0o600 });
    return Object.keys(anchored).length ? { dir, appended: lines.length, anchored } : { dir, appended: lines.length };
  }
  /* Stable card ids. A card without a block anchor is `path#N` (its head line), so its reviews orphan as soon as
     a line above it is added or removed. The first review of such a card mints a block anchor on its head line
     (` ^xxxxx`, an edit like every write here) and is logged under `path#^xxxxx`; the card's earlier reviews,
     under the old id, are copied into this host's log under the new one (`from` names the old id; a copy already
     made is not repeated), so its history follows it. The old lines stay and match no card. A review whose card
     is not found in the current text is logged as given. */
  async anchorReviews(reviews: Record<string, unknown>[], by: By): Promise<{ lines: Record<string, unknown>[]; anchored: Record<string, string> }> {
    const out = reviews.map(r => ({ ...r })), copies: Record<string, unknown>[] = [], anchored: Record<string, string> = {};
    const bases = new Map<string, string | null>();
    for (const r of out) {
      const m = typeof r.card === 'string' ? UNANCHORED_CARD.exec(r.card) : null;
      if (!m) continue;
      const old = `${m[1]}#${m[2]}`;
      if (!bases.has(old)) {
        let base: string | null = null;
        try { base = await this.anchorCard(m[1], Number(m[2]), by); } catch (e) { this.log.warn('notes', { anchor: old, error: e.code || e.message }); }
        bases.set(old, base);
        if (base) { anchored[old] = base; copies.push(...this.copiedReviews(old, base)); }
      }
      const base = bases.get(old);
      if (base) r.card = base + m[3];
    }
    return { lines: [...copies, ...out], anchored };
  }
  /* The anchored id (`path#^label`) of the card whose head is line LINE of the note PATH, minting the anchor when
     it has none; null when no card starts there. */
  async anchorCard(id: string, line: number, by: By): Promise<string | null> {
    const sb = this.noteBuffer(id, false), text = sb.text;
    const card = parseFile(id, text, this.G).cards.find(c => c.line === line);
    if (!card) return null;
    const lines = text.split('\n'), head = lines[line - 1];
    const have = this.G.anchor.exec(head);
    if (have) return `${id}#^${have[1]}`;
    const taken = new Set<string>();
    for (const l of lines) { const am = this.G.anchor.exec(l); if (am) taken.add(am[1]); }
    const label = freeAnchor(taken);
    const keep = head.trimEnd(), added = ` ^${label}`;
    const am = this.G.anchor.exec(keep + added);
    if (!am || am[1] !== label) return null;   // a grammar whose anchors this line cannot carry: leave the card as is
    let pos = 0; for (let i = 0; i < line - 1; i++) pos += lines[i].length + 1;
    await this.editBuffer(sb, [[pos + keep.length, head.slice(keep.length), added]], by);
    this.log.info('notes', { anchor: `${id}#^${label}`, was: `${id}#${line}` });
    return `${id}#^${label}`;
  }
  /* The logged reviews of the card OLD (and its #fwd/#rev/#cN siblings) not yet copied to BASE, as copies. */
  copiedReviews(old: string, base: string): Record<string, unknown>[] {
    const all = this.readReviews().reviews as Record<string, unknown>[];
    const key = (r: Record<string, unknown>, card: unknown) => JSON.stringify([card, r.t, r.g]);
    const done = new Set(all.filter(r => typeof r.from === 'string' && typeof r.card === 'string' && (r.card === base || r.card.startsWith(base + '#'))).map(r => key(r, r.from)));
    const out: Record<string, unknown>[] = [];
    for (const r of all) {
      if (typeof r.card !== 'string' || typeof r.from === 'string') continue;
      const m = UNANCHORED_CARD.exec(r.card);
      if (!m || `${m[1]}#${m[2]}` !== old || done.has(key(r, r.card))) continue;
      out.push({ ...r, card: base + m[3], from: r.card });
    }
    return out;
  }

  /* ---------- the server commands (§11.3) ---------- */
  defineCommands() {
    const { server } = this;
    const ready = () => this.ready.catch(() => {});
    const def = (cmd: string, fn: CommandFn) => server.defineCommand(cmd, async (client, args, ctx, buf) => { await ready(); return fn(client, param(args), args, ctx, buf); });
    def('notes-nodes', (c, p) => {
      const lim = Number.isInteger(p.limit) ? p.limit : typeof p.limit === 'string' && /^\d+$/.test(p.limit) ? Number(p.limit) : Infinity;
      return { value: { root: this.root, nodes: this.derived().nodes.slice(0, lim) } };
    });
    def('notes-file-by-id', (_c, _p, [id]) => ({ value: typeof id === 'string' ? this.derived().byNoteId.get(id) ?? null : null }));
    def('notes-links', () => { const d = this.derived(); return { value: { files: d.files, links: d.links, backlinks: d.backlinks, outlinks: d.outlinks } }; });
    def('notes-cards', () => ({ value: { root: this.root, exists: this.exists(), cards: this.derived().cards } }));
    def('notes-reviews', () => ({ value: this.readReviews() }));
    def('notes-reviews-append', async (c, p) => ({ value: await this.appendReviews(c, p) }));
    def('notes-tasks', () => ({ value: { host: server.cfg.host, tasks: this.derived().tasks } })); // local Markdown board, not Brain
    def('notes-task', (c, p, args) => {
      const id = typeof args[0] === 'string' ? args[0] : p.id;
      const t = this.findTask(id);
      if (!t) throw bad(`no task ${id}`);
      return { value: t };
    });
    def('notes-task-set', (c, p) => this.taskSet(c, p));
    def('notes-journal', (c, p) => this.journal(c, p));
    def('notes-append', (c, p) => this.append(c, p));
    def('notes-fill', (c, p) => this.fill(c, p));
    def('notes-info', () => ({ value: { root: this.root, exists: this.exists(), gen: this.gen, files: this.files.size, ready: true, startup: this.startup, watch: this.recursiveWatch ? 'recursive' : 'sweep', worker: !!this.worker } }));
    def('notes-rebuild', async () => ({ value: await this.rebuild() }));
    def('notes-ambiguous-links', () => ({ value: this.derived().ambiguous }));
    def('notes-grammar', () => ({ value: this.grammar }));
  }

  /* The files to grep: every indexed file from disk, open buffers from their live text. */
  grepFiles(): GrepFile[] {
    const out: GrepFile[] = [];
    for (const id of this.derived().ids) {
      const sb = this.bufferFor(id);
      if (!sb?.ed.fileFormat?.binary) out.push(sb ? { id, text: sb.text } : { id, file: path.join(this.root, id) });
    }
    return out;
  }
  /* Synchronous (outside a thread: the sync channel) and blocking (on a thread: the worker answers while the
     thread waits, R4.42) forms of the grep. */
  grep(source: string, flags: string | null): GrepHit[] { return this.syncJob(this.grepJob(source, flags)).hits; }
  grepAsync(source: string, flags: string | null): Promise<GrepHit[]> { return this.job(this.grepJob(source, flags)).then(r => r.hits); }
  unlinkedMentions(x: unknown): GrepHit[] { const j = this.mentionsJob(x); return j ? this.syncJob(j).hits : []; }
  unlinkedMentionsAsync(x: unknown): Promise<GrepHit[]> { const j = this.mentionsJob(x); return j ? this.job(j).then(r => r.hits) : Promise.resolve([]); }
  definePrimitives() {
    installNotesPrimitives(this.L, this, {
      rebuild: () => { this.rebuild().catch(e => this.log.warn('notes', { rebuild: e.message })); },
      grep: (re, flags) => this.grep(re, flags),
      grepAsync: (re, flags) => this.grepAsync(re, flags),
      unlinkedMentions: file => this.unlinkedMentions(file),
      unlinkedMentionsAsync: file => this.unlinkedMentionsAsync(file),
    });
  }
}

let notes: Notes | null = null;
export async function install(server: Server) { notes = new Notes(server); server.notes = notes; await notes.install(); }
export async function shutdown(server: Server) { if (notes) await notes.shutdown(); notes = null; server.notes = null; }
