// Buffer journals, snapshots and the index (spec §8.1–§8.2); the image log is in image.mts.
//
// A journal is one JSON object per line: a header, then a batch per sequenced edit. A batch is
// acknowledged only after its line is written and fdatasync has returned; batches that arrive within
// 2 ms share one sync (R8.3). Replay drops a torn last line and reports any other failure (R8.4).
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { writeAtomic, sha256 } from './files.mts';
import { textBlocks } from './save-blocks.mts';
import type { By, Op, Undo } from './proto.mts';
import type { HistoryStamp } from './buffer-history.mts';
import type { CompactPrefix, StagedPrefix } from './journal-compact-worker.mts';
import type { FileState, SaveRevision } from './files.mts';

export const FORMAT = 1;
export const GROUP_COMMIT_MS = 2;
export const COMPACT_BYTES = 4 * 1024 * 1024;
export const COMPACT_LINES = 20000;


/* ---------- the journal format (R8.1) ---------- */
export interface JournalHeader { t: 'hdr'; format?: number; jid: string; id: string; name: string; file: string | null; mode: string; fileState?: FileState; lastGuardedSaveVersion?: number; cut?: [cid: string, group: string | number][]; base: { ver: number; sha256: string } & Partial<HistoryStamp> }
/* One sequenced batch. Startup records a mixed-EOL migration and its new format in the same durable line. */
export interface BatchLine { t: 'b'; ver: number; cid: string | null; seq: number | null; by: By; ops: Op[]; undo?: Undo; at: number; mixedEol?: FileState; guarded?: true; explicitSave?: true }
/* A rename of the buffer (R6.1). */
export interface MvLine { t: 'mv'; id: string; file: string | null; name: string; at: number }
/* The shared anchors as of version ver (anchors.mts). */
export interface JournalAnchor { id: string; pos: number; label?: string; quote: string; prefix: string }
export interface AnchorsLine { t: 'a'; ver: number; anchors: JournalAnchor[] }
export interface FileStateLine { t: 'file-format'; state: FileState }
export type JournalLine = BatchLine | MvLine | AnchorsLine | FileStateLine;
/* count: the whole lines read, the header and every kind of line included (Journal.lines, for compaction). */
export interface JournalContents { header: JournalHeader; batches: BatchLine[]; mv: MvLine[]; anchors: AnchorsLine | null; fileState: FileState | undefined; torn: boolean; count: number; whole: number; unterminated: boolean; interrupted?: number; recovery?: JournalRecovery }

export class JournalError extends Error {
  declare line: number;
  constructor(msg: string, line: number) { super(msg); this.line = line; }
}

/* A complete JSON line need not be a committed line. Arm the last proved
   byte boundary durably BEFORE appending: after a device error it may no
   longer even be possible to create a quarantine marker. */
export class JournalRecovery extends Error {
  readonly offset: number;
  constructor(offset: number, detail?: string) {
    super(`Recovery required: journal write outcome unknown after byte ${offset}${detail ? ` (${detail})` : ''}; reconcile the journal offline before writing`);
    this.offset = offset;
  }
}
const intentFile = (file: string): string => file + '.pending';
function readIntent(file: string): { offset: number; interrupted: boolean } | undefined {
  let marker: string;
  try { marker = fs.readFileSync(intentFile(file), 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return; throw e; }
  const m = /^(append:)?([1-9]\d*)$/.exec(marker);
  if (!m || !Number.isSafeInteger(Number(m[2]))) throw new JournalError('invalid pending journal boundary; recovery required', 0);
  return { offset: Number(m[2]), interrupted: !!m[1] };
}
function clearIntent(file: string): void {
  fs.unlinkSync(intentFile(file));
  const dir = fs.openSync(path.dirname(file), 'r');
  try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
}
// The append marker is durable before the first journal byte. A normal crash
// there can discard the unacknowledged tail. Record an actual disk failure
// separately so a healthy restart doesn't mistake it for an interrupted write.
function quarantine(file: string, start: number, detail: string): JournalRecovery {
  try { writeAtomic(intentFile(file), String(start), true); }
  catch (e) { detail += `; quarantine marker: ${e.code || e.message}`; }
  return new JournalRecovery(start, detail);
}
export function rollbackInterrupted(file: string, offset: number): void {
  try {
    const fd = fs.openSync(file, 'r+');
    try { fs.ftruncateSync(fd, offset); fs.fdatasyncSync(fd); }
    finally { fs.closeSync(fd); }
    clearIntent(file);
  } catch (e) { throw quarantine(file, offset, `crash rollback: ${e.code || e.message}`); }
}

/* One buffer's journal file, appended to with group commit. */
interface PendingLine { line: string; resolve: () => void; reject: (e: Error) => void }
export class Journal {
  declare file: string;
  declare fd: number | null;
  declare pending: PendingLine[];
  declare timer: NodeJS.Timeout | null;
  declare lines: number;
  declare bytes: number;
  declare closed: boolean;
  declare failed: Error | undefined;
  declare onRecovery?: (error: JournalRecovery) => void;
  private compactBytes = COMPACT_BYTES;
  private compactLines = COMPACT_LINES;
  constructor(file: string) { this.file = file; this.fd = null; this.pending = []; this.timer = null; this.lines = 0; this.bytes = 0; this.closed = false; }
  open(): this {
    if (this.fd === null) {
      this.fd = fs.openSync(this.file, 'a', 0o600);
      try { this.bytes = fs.fstatSync(this.fd).size; } catch (e) { this.bytes = 0; }
    }
    return this;
  }
  /* Start a new journal. Later compaction stages its replacement without touching this open writer. */
  static create(file: string, header: JournalHeader): Journal {
    writeAtomic(file, JSON.stringify(header) + '\n');
    const j = new Journal(file).open();
    j.lines = 1;
    j.setCompactionLimits();
    return j;
  }
  /* Install a fully synced replacement without yielding. Keep the pending group and its promises: its
     lines weren't in the old durable byte count and will flush to the new descriptor in order. */
  installCompaction(staged: string, bytes: number, lines: number): void {
    if (this.failed instanceof JournalRecovery) throw this.failed;
    const fd = fs.openSync(staged, fs.constants.O_WRONLY | fs.constants.O_APPEND);
    try { fs.renameSync(staged, this.file); }
    catch (e) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
      throw e;
    }
    if (this.fd !== null) try { fs.closeSync(this.fd); } catch { /* already closed */ }
    this.fd = fd;
    this.bytes = bytes;
    this.lines = lines;
    this.failed = undefined;
    this.setCompactionLimits();
  }
  private setCompactionLimits(): void {
    // The retained window alone can exceed either trigger. Leave room for growth after a rewrite.
    this.compactBytes = COMPACT_BYTES + (this.bytes >= COMPACT_BYTES ? this.bytes : 0);
    this.compactLines = COMPACT_LINES + (this.lines >= COMPACT_LINES ? this.lines : 0);
  }
  deferCompaction(): void {
    // A hot journal outran catch-up. Retry automatically on enough new growth, not on each edit.
    this.compactBytes = this.bytes + COMPACT_BYTES;
    this.compactLines = this.lines + COMPACT_LINES;
  }
  /* Append OBJ as a line; resolves once it is on disk. A JournalRecovery
     rejection means that neither commitment nor rollback was established. */
  append(obj: JournalLine): Promise<void> {
    if (this.failed) return Promise.reject(this.failed);
    this.open();
    const line = JSON.stringify(obj) + '\n';
    return new Promise<void>((resolve, reject) => {
      this.pending.push({ line, resolve, reject });
      if (!this.timer) this.timer = setTimeout(() => this.flush(), GROUP_COMMIT_MS);
    });
  }
  /* A guarded edit must know the sync outcome before touching the rope. Keep any earlier journal
     lines ordered before it in the same disk write. */
  appendSynced(obj: JournalLine): void {
    if (this.failed) throw this.failed;
    this.open();
    this.flush(JSON.stringify(obj) + '\n');
    if (this.failed) throw this.failed;
  }
  /* Write every pending line, one fdatasync for all of them. */
  private flush(finalLine = ''): void {
    clearTimeout(this.timer ?? undefined);
    this.timer = null;
    const batch = this.pending; this.pending = [];
    if (!batch.length && !finalLine) return;
    let failed: Error | undefined;
    try {
      const data = Buffer.from(batch.length ? batch.map(b => b.line).join('') + finalLine : finalLine, 'utf8');
      const start = fs.fstatSync(this.fd!).size;
      /* Test hooks (R16.7): EDWIND_FAULT=enospc-journal fails every append as a full disk does;
         enospc-journal-partial writes the lines and then fails, as a failing fdatasync does. */
      const fault = process.env.EDWIND_FAULT;
      if (fault === 'enospc-journal') throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      const file = this.file;
      writeAtomic(intentFile(file), `append:${start}`, true);
      try {
        let off = 0;
        while (off < data.length) off += fs.writeSync(this.fd!, data, off, data.length - off);
        if (fault === 'enospc-journal-partial') throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
        fs.fdatasyncSync(this.fd!);
      } catch (e) {
        try { fs.ftruncateSync(this.fd!, start); fs.fdatasyncSync(this.fd!); clearIntent(file); }
        catch (rollback) { throw quarantine(file, start, `${e.code || e.message}; rollback: ${rollback.code || rollback.message}`); }
        throw e;
      }
      try { clearIntent(file); }
      catch (e) { throw quarantine(file, start, `commit marker: ${e.code || e.message}`); }
      this.lines += batch.length + Number(!!finalLine); this.bytes += data.length;
    } catch (e) {
      this.failed = failed = e;
    }
    for (const b of batch) failed ? b.reject(failed) : b.resolve();
    if (failed instanceof JournalRecovery) this.onRecovery?.(failed);
  }
  /* Flush now (shutdown). */
  async drain(): Promise<void> { this.flush(); }
  close(): void { if (this.fd !== null) { try { fs.closeSync(this.fd); } catch (e) { /* closed */ } this.fd = null; } this.closed = true; }
  needsCompaction(): boolean { return this.bytes > this.compactBytes || this.lines > this.compactLines; }
}

/* Snapshot writes yield between bounded chunks, without flattening the rope or splitting a UTF-16 pair. */
export async function stageCompaction(job: CompactPrefix, chunks: readonly string[]): Promise<StagedPrefix> {
  await fs.promises.writeFile(job.snapshot, textBlocks(chunks), { mode: 0o600, flush: true });
  return new Promise<StagedPrefix>((resolve, reject) => {
    const worker = new Worker(new URL('./journal-compact-worker.mts', import.meta.url), { workerData: job });
    let result: StagedPrefix | undefined, failure: Error | undefined;
    worker.once('message', (value: StagedPrefix) => { result = value; });
    worker.once('error', e => { failure = e; });
    worker.once('exit', code => {
      if (code === 0 && result) resolve(result);
      else reject(failure ?? new Error(`journal compaction worker exited without a result (${code})`));
    });
  });
}

/* Copy and sync one exact range of durable appends. No JSON parsing, encoding or synchronous disk I/O. */
export async function appendCompactionTail(source: string, staged: string, from: number, through: number): Promise<void> {
  const input = await fs.promises.open(source, 'r');
  try {
    const output = await fs.promises.open(staged, fs.constants.O_WRONLY | fs.constants.O_APPEND);
    try {
      const data = Buffer.allocUnsafe(Math.min(64 * 1024, through - from));
      while (from < through) {
        const { bytesRead } = await input.read(data, 0, Math.min(data.length, through - from), from);
        if (!bytesRead) throw new Error('incomplete journal compaction tail');
        for (let at = 0; at < bytesRead;) {
          const { bytesWritten } = await output.write(data, at, bytesRead - at);
          if (!bytesWritten) throw new Error('short write to compacted journal');
          at += bytesWritten;
        }
        from += bytesRead;
      }
      await output.sync();
    } finally { await output.close(); }
  } finally { await input.close(); }
}

/* Read a journal: {header, batches, mv, anchors, torn, count, whole, unterminated}. `anchors` is the last anchors line ({t: 'a', ver, anchors},
   anchors.mts) or null. A torn last line (no newline, or not JSON) is dropped and reported; any other bad line is
   a JournalError (the buffer then opens read-only, R8.4). `whole` is the byte length of the whole lines and
   `unterminated` says the kept last line has no newline: healTail uses them before the journal is appended to. */
export function readJournal(file: string, inspect = false): JournalContents {
  let bytes: Buffer, intent: ReturnType<typeof readIntent>;
  for (;;) {
    const before = inspect && fs.statSync(file, { bigint: true });
    intent = readIntent(file);
    bytes = fs.readFileSync(file);
    if (!before) break;
    // A commit can remove the boundary while we read; a failed write can also grow
    // the journal and roll back between two absent markers. Retry the changed view.
    const now = readIntent(file), after = fs.statSync(file, { bigint: true });
    if (now?.offset === intent?.offset && now?.interrupted === intent?.interrupted
      && before.dev === after.dev && before.ino === after.ino && before.ctimeNs === after.ctimeNs
      && before.size === after.size && after.size === BigInt(bytes.length)) break;
  }
  if (intent && (intent.offset > bytes.length || bytes[intent.offset - 1] !== 10))
    throw new JournalError('pending journal boundary is not a complete prefix; recovery required', 0);
  const text = bytes.toString('utf8', 0, intent?.offset);
  const lines = text.split('\n');
  /* The last line ends with a newline when the file is whole; without one it is the tail of a write that
     did not finish and is dropped (R8.4). A complete JSON object without its newline is kept. */
  let torn = false, unterminated = false;
  const last = lines.pop()!;
  if (last !== '') { try { JSON.parse(last); lines.push(last); unterminated = true; } catch (e) { torn = true; } }
  const whole = Buffer.byteLength(text) - (torn ? Buffer.byteLength(last) : 0);
  const parse = (l: string, i: number): any => { try { return JSON.parse(l); } catch (e) { throw new JournalError(`line ${i + 1} is not JSON`, i + 1); } }; // any: a journal line as parsed, checked below
  if (!lines.length) throw new JournalError('empty journal', 0);
  const header = parse(lines[0], 0);
  if (header.t !== 'hdr' || !header.jid || !header.base || !Number.isInteger(header.base.ver)) throw new JournalError('bad header', 1);
  if (header.format !== undefined && header.format > FORMAT) throw new JournalError(`journal format ${header.format} is newer than this edwind (${FORMAT})`, 1);
  const batches: BatchLine[] = [], mv: MvLine[] = [];
  let anchors: AnchorsLine | null = null, count = 1;
  let fileState: FileState | undefined;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '') continue;
    const o = parse(lines[i], i);
    count++;
    if (o.t === 'b') {
      if (!Number.isInteger(o.ver) || !Array.isArray(o.ops)) throw new JournalError(`line ${i + 1}: bad batch`, i + 1);
      batches.push(o);
      if (o.mixedEol) fileState = o.mixedEol;
    } else if (o.t === 'mv') mv.push(o);
    else if (o.t === 'a') anchors = o;
    else if (o.t === 'file-format') fileState = o.state;
    /* Unknown line kinds are skipped: a newer edwind may add some (R15.15 covers the format version). */
  }
  return { header, batches, mv, anchors, fileState, torn, count, whole, unterminated,
    interrupted: intent?.interrupted ? intent.offset : undefined,
    recovery: intent && !intent.interrupted ? new JournalRecovery(intent.offset) : undefined };
}
/* Before a read journal is appended to again: cut off a torn last line, and end a whole one that lost only its
   newline. Appended after them, the next line would be glued to that tail and be lost with it at the next read. */
export function healTail(file: string, { torn, whole, unterminated }: Pick<JournalContents, 'torn' | 'whole' | 'unterminated'>): void {
  if (torn) fs.truncateSync(file, whole);
  else if (unterminated) fs.appendFileSync(file, '\n');
}

/* The header line of R8.1. */
export interface HeaderFields { jid: string; id: string; name: string; file: string | null; mode: string; fileState?: FileState; baseVer: number; baseText: string; stamp: HistoryStamp }
export const header = ({ jid, id, name, file, mode, fileState, baseVer, baseText, stamp }: HeaderFields): JournalHeader =>
  ({ t: 'hdr', format: FORMAT, jid, id, name, file, mode, fileState, base: { ver: baseVer, sha256: sha256(baseText), at: stamp.at, by: stamp.by } });

/* ---------- the index (R8.1) ---------- */
/* The buffers by jid, and the moved records of renames (R6.1, §7: old id → {to, at, dir}). The moved records live
   here rather than in the journals so they outlive a kill of the buffer and a restart; the caller prunes them. */
/* An index entry (SBuf.indexEntry) and a moved record. */
export interface IndexEntry { jid: string; id: string; name: string; file: string | null; mode: string; ver: number; modified: boolean; lastOpen: number; pendingMove?: { from: SaveRevision; to: SaveRevision } }
export interface MovedRecord { to: string; at: number; dir: boolean }
export class Index {
  declare file: string;
  declare buffers: Map<string, IndexEntry>;
  declare moved: Map<string, MovedRecord>;
  declare timer: NodeJS.Timeout | null;
  /* Where a damaged index was put aside at this start: what it knew must come from the journals. Until all of them
     are read (rebuilt) the damaged one stays in place, so that a start after a crash here reads them all again. */
  damaged?: string;
  private rebuilding = false;
  private readonly persist: boolean;
  constructor(file: string, persist = true) { this.file = file; this.persist = persist; this.buffers = new Map(); this.moved = new Map(); this.timer = null; this.load(); }
  load(): void {
    let text: string, o: any; // any: the index as parsed, checked here
    try { text = fs.readFileSync(this.file, 'utf8'); }
    catch (e) { if (e.code !== 'ENOENT') throw e; return; }
    try { o = JSON.parse(text); } catch { /* damaged */ }
    if (o?.format > FORMAT) throw new Error(`index format ${o.format} is newer than this edwind (${FORMAT})`);
    if (!o || !Array.isArray(o.buffers) || !o.buffers.every((b: any) => typeof b?.jid === 'string') || !Array.isArray(o.moved ?? [])) {
      this.damaged = this.file; this.rebuilding = true;
      if (this.persist) fs.linkSync(this.file, this.damaged = `${this.file}.damaged-${Date.now()}`);
      return;
    }
    for (const b of o.buffers) this.buffers.set(b.jid, b);
    for (const m of o.moved ?? []) if (m && typeof m.from === 'string' && typeof m.to === 'string' && Number.isFinite(m.at)) this.moved.set(m.from, { to: m.to, at: m.at, dir: !!m.dir });
  }
  set(entry: IndexEntry): void { this.buffers.set(entry.jid, entry); this.schedule(); }
  delete(jid: string): void { this.buffers.delete(jid); this.schedule(); }
  rebuilt(): void { if (this.rebuilding) { this.rebuilding = false; this.schedule(); } }
  /* R16.5 can hold back the index timer without changing journal writes or explicit index flushes. */
  schedule(): void { if (this.persist && !this.timer && !this.rebuilding && process.env.EDWIND_FAULT !== 'skip-index-timer') this.timer = setTimeout(() => this.write(), 50); }
  write(): void {
    if (!this.persist) return;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const moved = [...this.moved].map(([from, m]) => ({ from, to: m.to, at: m.at, ...(m.dir ? { dir: true } : {}) }));
    writeAtomic(this.file, JSON.stringify({ format: FORMAT, buffers: [...this.buffers.values()], ...(moved.length ? { moved } : {}) }, null, 1) + '\n');
  }
}

/* The image log lives in image.mts (E2); the name stays importable from here. */
export { ImageLog } from './image.mts';

/* A random id: 96 bits (12 bytes) for a jid (R6.1). */
export const randomId = (bytes = 12): string => randomBytes(bytes).toString('hex');
export const jidPath = (dir: string, jid: string, ext: string): string => path.join(dir, 'buffers', jid + ext);
/* The snapshot a compaction writes beside <jid>.snap until its new journal is in place (buffers.mts compact):
   a journal's base is the text of <jid>.snap, of <jid>.snap.new, of <jid>.saved or of the file. */
export const SNAP_NEW = '.snap.new';
