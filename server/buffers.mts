// Server buffers (spec §6.1–§6.2, §6.5, §8): the registry of shared buffers by id and jid, their load from
// files and journals, snapshots to clients, saves, reverts, renames, disk changes, kills, the index and the
// server side of undo. Every text change goes through the sequencer, so Edwin's markers and hooks
// follow it and every batch is journaled before anyone is told.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { ProtoError, CHUNK } from './proto.mts';
import { PathError, canonicalFilePath, checkPathName, expandHome, under } from './paths.mts';
import { readText, readExportTarget, legacyMixedText, saveAtomicAsync, checkedSaves, checkSaveRevision, checkSaveRevisionAsync, checkOrdinarySaveRevision, compatibleSaveAccess, missingSaveRevision, movingSaveRevision, writeAtomic, fsyncDir, sha256, diskState, sameDisk, newFileState, tangleEntryKey, sameFormat, FileError, FileReadLimit, SaveRevisionChanged, SaveCommittedError, SaveDirectoryHandles, BIG, diskObjectKey, listedStamp, pinListed, withRegularRead } from './files.mts';
import { textBlocks } from './save-blocks.mts';
import { checkProtected } from './agent-files.mts';
import { Journal, JournalRecovery, readJournal, healTail, rollbackInterrupted, header as journalHeader, Index, randomId, jidPath, SNAP_NEW, FORMAT, stageCompaction, appendCompactionTail } from './journal.mts';
import { claimJournalWriter } from './writer-identity.mts';
import { Sequencer } from './sequencer.mts';
import { BufferHistory } from './buffer-history.mts';
import { diffOps, merge3 } from '../src/disk-merge.mts';
import { Watcher } from './watch.mts';
import { restore as restoreAnchors, record as anchorsRecord, publicAnchors } from './anchors.mts';
import { ensureNoteDir } from './notes.mts';
import type { Ed as Edwin, EdBuffer, Lisp, Log, SchemeValue } from './main.mts';
import type { Authority, ParsedId } from './paths.mts';
import type { Client, EditorFrame } from './session.mts';
import type { Hold } from './threads.mts';
import type { By, Meta, Op, Undo } from './proto.mts';
import type { DiskFormat, DiskState, FileState, TextFile } from './files.mts';
import type { BatchLine, IndexEntry, MovedRecord } from './journal.mts';
import type { Anchor } from '../src/anchors-core.mts';

const require = createRequire(import.meta.url);
const OT = require('../src/ot.ts');

export const AUTOSAVE_MS = 2000;
/* The wait before a failed autosave, or a journal that could not be written, is tried again. */
export const RETRY_MS = 30_000;
export const MOVED_TTL_MS = 24 * 3600 * 1000;
export const UNLOAD_AFTER_MS = 7 * 24 * 3600 * 1000;
const DISK_BY: By = { kind: 'disk' };
const BINARY_READ_ONLY = 'Binary file (read-only)';
export const OUTSIDE_WRITE_ROOTS = 'outside the writable paths';
const PATH_ELSEWHERE = 'a symbolic link now leads its path to another file; kill this buffer and visit the file again';
const REVIEW_SAVE = 'Revert with revert-buffer, compare with diff-buffer-with-file, or invoke Save in the source to review and confirm an overwrite';
const MIXED_MIGRATION = 'legacy mixed line endings: ';
const MIXED_SAVED = '.saved.mixed';
const SAVE_CHECKPOINT = '.saved.next';
const quarantinedRopes = new WeakMap<EdBuffer, string>();
/* Test hook (R16.5): EDWIND_FAULT=kill-compact-snap or kill-compact-journal kills edwind between the steps of a compaction. */
const crashPoint = (name: string): void => { if (process.env.EDWIND_FAULT === name) process.kill(process.pid, 'SIGKILL'); };
/* The new snapshot of a compaction becomes the snapshot (an atomic rename). A failure is logged: SNAP_NEW still
   matches the journal, and the next reload tries it. */
function promoteSnap(next: string, snap: string, log: Log, buf: string): boolean {
  try { fs.renameSync(next, snap); fsyncDir(path.dirname(snap)); return true; }
  catch (e) { log.error('compact', { buf, snapshot: e.code || e.message }); return false; }
}

/* Restore the CRs that the old decoder removed, mapped through acknowledged edits rather than
   replacing them. Refuse when a dirty edit consumed an affected LF or may already supply its CR. */
function mixedEndingOps(saved: string | undefined, text: string, disk: string, normalized: string, batches: readonly BatchLine[], savedBatch: number): Op[] | null {
  if (saved === undefined) return null;
  if (saved === disk) return [];
  if (saved !== normalized) return text === saved ? diffOps(text, disk) : null;
  let changes: Op[] = [];
  if (saved !== text) {
    if (savedBatch < 0) return null;
    const first = batches[savedBatch];
    if (!first) return null;
    let composed = OT.fromOps(first.ops, saved.length);
    for (let i = savedBatch + 1; i < batches.length; i++)
      composed = OT.compose(composed, OT.fromOps(batches[i].ops, composed.targetLen));
    changes = OT.toOps(composed, saved);
  }
  const ops: Op[] = [];
  let removed = 0, shift = 0, i = 0;
  if (disk.startsWith('\ufeff')) { ops.push([0, '', '\ufeff']); removed++; }
  for (let at = disk.indexOf('\r\n'); at !== -1; at = disk.indexOf('\r\n', at + 2)) {
    const pos = at - removed++;
    while (i < changes.length && changes[i][0] <= pos + shift) {
      const [start, del, ins] = changes[i++];
      if (start + del.length > pos + shift) return null;
      shift += ins.length - del.length;
    }
    const mapped = pos + shift;
    if (text.charCodeAt(mapped) !== 10 || (text.charCodeAt(mapped - 1) === 13 && saved.charCodeAt(pos - 1) !== 13)) return null;
    ops.push([mapped + ops.length, '', '\r']);
  }
  return ops;
}

function promoteSaved(staged: string, saved: string): void {
  fs.renameSync(staged, saved);
  fsyncDir(path.dirname(saved));
}
const SERVER_BY: By = { kind: 'server' };
/* The refusal of a destination in, on or above a refused path, in words a client can show as they are. */
export const REFUSED_DST = 'refused: the destination is in or above ~/.ssh or a systemd user-unit directory';
/* An fs error as the message of a refusal: its code and text, without the paths Node appends. */
export const osMessage = (e: NodeJS.ErrnoException): string => (e && e.code ? String(e.message).replace(/, \w+ '.*$/, '') : String(e && e.message || e));

/* A path a client names for a file operation (rename-file, the fs-* commands): absolute, ~/…, or notesDir-relative
   with no empty, . or .. segment. Lexical only; nothing is resolved. Throws ProtoError bad_request. */
export function lexicalPath(auth: Authority, p: unknown): string {
  if (typeof p !== 'string' || !p || p.includes('\0')) throw new ProtoError('bad_request', 'a path must be a non-empty string');
  try { checkPathName(p); } catch (e) { throw new ProtoError(e.code, e.message); }
  if (p === '~' || p.startsWith('~/') || p.startsWith('/')) return path.resolve(expandHome(p));
  if (p.startsWith('name:') || p.split('/').some(x => x === '' || x === '.' || x === '..')) throw new ProtoError('bad_request', `bad path ${JSON.stringify(p)}`);
  return path.join(auth.notesDir, p);
}
/* The parent resolved by the kernel and the last component left alone: what a rename or a delete acts on (a
   symlink itself, never its target). */
export function realEntry(p: string): string {
  try { return path.join(canonicalFilePath(path.dirname(p)), path.basename(p)); } catch (e) { throw new ProtoError(e instanceof PathError ? e.code : 'bad_request', osMessage(e)); }
}

/* An undo tag (R6.19): the group, and for an undo batch the group it undoes (of) and that group's writer (ofCid). */
export interface UndoTag extends Undo { ofCid?: string | null }
/* One sequenced batch in sb.history (sequencer.mts); anchorsBefore, recipients and pending live until it is committed. */
export interface HistEntry {
  ver: number; cid: string | null; seq: number | null; by: By; ops: Op[]; undo?: UndoTag; at: number; len: number; bytes: number;
  guarded?: true;
  anchorsBefore?: Anchor[]; recipients?: Client[]; pending?: Promise<void>;
}
/* What the file on disk did that edwind has not taken in (R8.13, R8.15). */
export type DiskChange = 'conflict' | 'deleted' | null;
/* A server-edit waiting on the buffer (§13.1): each waiter gets the exit code. */
export interface ServerEdit { waiters: ((exit: number) => void)[]; saved: boolean; line: number | null }
/* The result of resolve() for an id whose file was renamed. */
export interface Moved { moved: string }
export interface SBufInit { id: string; jid: string; name: string; file: string | null; ed: EdBuffer }
export type SourceGrant = { readonly client: Client; readonly generation: string };
type ProjectedSave = { client: Client; buf: string; incarnation: string; base: number; file: string };
type SaveAsTarget = Omit<ProjectedSave, 'client'> & { name: string; replace: boolean };
type SaveAsReview = { permit: string; file: string; replace: boolean; state: FileState; check(ops?: Op[]): void; checkPublishedName(): void };
type SaveReview = { permit: string; disk: DiskFormat; check(): void };
type SaveOptions = { automatic?: true; grant?: SourceGrant; projection?: ProjectedSave & { permit: string }; review?: SaveReview };
type CapturedText = string | readonly string[];
type SaveCheckpoint = { file: string; text: CapturedText; state: FileState; staged: boolean };
// An edit usually changes only one rope chunk. Compare immutable segments in
// place, even when equal text was split differently; don't join a 500 MB rope
// just to send its modified bit after saving or while another edit is waiting.
function sameText(a: CapturedText, b: CapturedText): boolean {
  if (typeof a === 'string' && typeof b === 'string') return a === b;
  const left = typeof a === 'string' ? [a] : a, right = typeof b === 'string' ? [b] : b;
  let i = 0, j = 0, p = 0, q = 0;
  while (i < left.length && j < right.length) {
    const x = left[i], y = right[j], n = Math.min(x.length - p, y.length - q);
    if (x.slice(p, p + n) !== y.slice(q, q + n)) return false;
    p += n; q += n;
    if (p === x.length) { i++; p = 0; }
    if (q === y.length) { j++; q = 0; }
  }
  return true; // caller has already checked total length
}

/* One shared buffer as edwind keeps it (§6.2). */
export class SBuf {
  declare owner: Buffers; declare id: string; declare jid: string; declare name: string; declare file: string | null; declare ed: EdBuffer;
  /* The journal's id, which a restart keeps and a recreated buffer does not, and one of this object. */
  readonly incarnation: string;
  declare ver: number; declare history: BufferHistory; declare seqIndex: Map<string, Map<number, number>>;
  private saved: CapturedText = '';
  private savedLength = 0;
  get savedText(): string { return typeof this.saved === 'string' ? this.saved : this.saved = this.saved.join(''); }
  set savedText(value: CapturedText) {
    this.saved = value;
    this.savedLength = typeof value === 'string' ? value.length : value.reduce((n, chunk) => n + chunk.length, 0);
  }
  declare savedHash: string | null; declare savedVer: number;
  declare fileState?: FileState;
  pendingMove?: IndexEntry['pendingMove'];
  saveCheckpoint?: SaveCheckpoint;
  lastGuardedSaveVersion = -1;
  /* By writer, the undo group of the last of its batches that is no longer retained: what is left of the group is a part. */
  readonly cut = new Map<string, string | number>();
  cutAt(cid: string, g: string | number): void {
    this.cut.delete(cid); this.cut.set(cid, g);
    if (this.cut.size > 1000) this.cut.delete(this.cut.keys().next().value!);
  }
  get requiresExplicitSave(): boolean { return this.lastGuardedSaveVersion > (this.fileState?.explicitSaveThrough ?? -1); }
  declare readOnly: string | false; declare diskChanged: DiskChange; declare disk: DiskState | null;
  conflictDisk?: DiskFormat; // the observed, reported file that an approved save may replace
  diskNotice = 0; // also distinguishes two reported deletions separated by a reappearance
  readonly saveReviews = new WeakMap<EditorFrame, SaveReview>();
  readonly saveAsReviews = new WeakMap<EditorFrame, SaveAsReview>();
  readonly revertReviews = new WeakMap<EditorFrame, SaveReview & { coding?: EdFileCoding }>();
  saveNeedsRevert = false;
  private fileOp = Promise.resolve<unknown>(undefined);
  declare clients: Set<Client>; declare autosave: NodeJS.Timeout | null; declare lastOpen: number;
  readonly grants = new WeakMap<Client, SourceGrant>();
  /* A locked prompt store owns these particular drafts; never grant access to its directory. */
  scopedWriter?: { file: string; write(text: string): void };
  private activeJournal: Journal | null = null;
  get journal(): Journal | null { return this.activeJournal; }
  set journal(j: Journal | null) {
    this.activeJournal = j;
    if (j) j.onRecovery = error => this.quarantine(error);
  }
  quarantine(error: JournalRecovery): void {
    if (quarantinedRopes.has(this.ed)) return;
    quarantinedRopes.set(this.ed, error.message);
    this.readOnly = error.message; this.ed.readOnly = true;
    // Block even reentrant writes now; send metadata once the rejected journal
    // group's tentative versions have rolled back to the proved prefix.
    queueMicrotask(() => {
      this.owner.sendMeta(this);
      for (const c of this.clients) c.send({ t: 'msg', level: 'error', text: `${this.id}: ${error.message}` });
    });
  }
  checkJournal(): void {
    this.owner.checkWriter();
    const error = this.journal?.failed;
    if (error instanceof JournalRecovery) throw new ProtoError('recovery_required', error.message, { buf: this.id });
  }
  declare special: boolean; declare writers: By[]; declare serverEdit: ServerEdit | null;
  declare anchors: Anchor[]; declare anchorsDirty: boolean;
  declare replayMeta?: boolean;
  declare hold?: Hold | null;
  constructor(owner: Buffers, { id, jid, name, file, ed }: SBufInit) {
    this.owner = owner; this.id = id; this.jid = jid; this.name = name; this.file = file; this.ed = ed;
    this.incarnation = `${jid}.${randomId()}`;
    this.ver = 0; this.history = new BufferHistory(); this.seqIndex = new Map();
    this.savedText = ''; this.savedHash = sha256(''); this.savedVer = 0;
    this.readOnly = false; this.diskChanged = null; this.disk = null;
    this.clients = new Set(); this.journal = null; this.autosave = null; this.lastOpen = Date.now();
    this.special = false; this.writers = []; this.serverEdit = null;
    /* Shared anchors (R9.12, anchors.mts): [{id, pos, label?, quote, prefix}], moved by the sequencer. */
    this.anchors = []; this.anchorsDirty = false;
  }
  get text(): string { return this.ed.rope.toString(); }
  get modified(): boolean {
    return !!this.saveCheckpoint || this.saveNeedsRevert
      || (this.fileState?.writeCoding !== undefined && !sameFormat(this.ed.fileFormat!, this.fileState.disk.format))
      || this.ed.rope.length !== this.savedLength || !sameText(this.ed.rope.flat ?? this.ed.rope.ch, this.saved);
  }
  setFileState(state: FileState): void {
    this.fileState = state;
    this.ed.fileFormat = state.writeCoding === undefined ? state.disk.format : globalThis.EdFileCodec.withCoding(state.disk.format, state.writeCoding);
  }
  runFileOp<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.fileOp.then(() => { this.checkJournal(); return fn(); });
    this.fileOp = result.catch(() => { /* A failed operation does not prevent another visit or save. */ });
    return result;
  }
  async drainFileOps(): Promise<void> { await this.fileOp; }
  /* The buffer-list's notion of who is attached. */
  attached(): By[] { return [...this.clients].map(c => c.by()); }
  setReadOnly(reason: string | false): void { this.readOnly = quarantinedRopes.get(this.ed) ?? reason; this.ed.readOnly = !!this.readOnly; this.owner.sendMeta(this); }
  setDiskChanged(v: DiskChange): void {
    if (v !== 'conflict') this.conflictDisk = undefined;
    if (this.diskChanged !== v) { this.diskChanged = v; this.diskNotice++; this.owner.sendMeta(this); }
  }
  /* After every batch: modified may have changed, autosave may be due. */
  touched(): void {
    this.owner.index.set(this.indexEntry());
    if (this.owner.autosaves(this)) this.autosaveIn(AUTOSAVE_MS);
  }
  private autosaveIn(ms: number): void {
    if (this.owner.stopping) return;
    if (this.autosave) clearTimeout(this.autosave);
    this.autosave = setTimeout(() => {
      this.autosave = null;
      if (this.modified && !this.readOnly && !this.diskChanged && !this.requiresExplicitSave && this.owner.autosaves(this))
        this.owner.save(this, undefined, { automatic: true }).catch(e => {
          if (e.code === 'stale_base') return;
          this.owner.log.warn('autosave', { buf: this.id, error: e.code || e.message });
          // A file already written waits for an explicit Save or revert; an edit made meanwhile has its own timer.
          if (!this.saveCheckpoint && !this.autosave) this.autosaveIn(RETRY_MS);
        });
    }, ms);
  }
  indexEntry(): IndexEntry { return { jid: this.jid, id: this.id, name: this.name, file: this.file, mode: this.ed.mode, ver: this.ver, modified: this.modified, lastOpen: this.lastOpen, pendingMove: this.pendingMove }; }
  /* meta (§7.3). */
  meta(): Meta {
    return {
      file: this.file, mode: this.ed.mode, modified: this.modified, readOnly: this.readOnly, saved: this.savedVer,
      diskChanged: this.diskChanged, eol: this.ed.fileFormat?.eol ?? 'lf', fileFormat: this.ed.fileFormat ?? null,
      fileIdentity: this.fileState?.disk.fileIdentity ?? null,
      anchors: publicAnchors(this), locals: {}, ver: this.ver,
      ...(this.ed.textFaceTick && !this.hold?.ops.length && !this.history.entries.get(this.ver)?.pending ? { textFaces: this.faceRanges() } : {}),
    };
  }
  faceRanges(): NonNullable<Meta['textFaces']> {
    const spans: { s: number; e: number; value: SchemeValue }[] | undefined = this.ed.textProperties?.get('face');
    return spans?.map<[number, number, string]>(({ s, e, value }) => [s, e, String(value)]) ?? [];
  }
}

/* The events of Buffers, by name, with their listeners' arguments. */
export interface BufferEvents {
  afterBatch: [sb: SBuf, entry: HistEntry];
  killed: [sb: SBuf];
  created: [sb: SBuf];
  saved: [sb: SBuf];
  renamed: [fromReal: string, toReal: string];
}
type Listener = (...args: any[]) => void; // any: one map holds the listeners of every event
export interface BufferHooks { beforeKill?: (sb: SBuf) => void; killed: ((sb: SBuf) => void) | null; afterBatch: ((sb: SBuf, entry: HistEntry) => void) | null }
export interface BuffersInit { Ed: Edwin; auth: Authority; stateDir: string; log: Log; inspect?: boolean }
export interface CreateInit { id: string; jid: string; name: string; file: string | null; text: string; fileState?: FileState; special?: boolean }
/* buffer-list (§13.1). */
export interface BufferListEntry { id: string; name: string; mode: string; modified: boolean; readOnly: string | false; ver: number; file: string | null; writers: By[] }
export interface OpenOptions { rid?: string; since?: number; incarnation?: string; h?: number; create?: boolean; boundedBytes?: number }
export interface VisitInfo { buf: string; readOnly: string | false }
export interface RenameResult { ok: true; src: string; dst: string; from: string; to: string; dir?: true }
export interface UndoResult { ver: number; partial: boolean; empty: boolean; of: string | number; by: By }
interface CompactionJob { recover: boolean; done: Promise<void> }

export class Buffers {
  declare Ed: Edwin; declare auth: Authority; declare stateDir: string; declare log: Log;
  declare byId: Map<string, SBuf>; declare byJid: Map<string, SBuf>;
  private readonly byEd = new WeakMap<EdBuffer, SBuf>();
  declare index: Index; declare seq: Sequencer; declare watcher: Watcher;
  declare moved: Map<string, MovedRecord>;
  private compacting = new Map<SBuf, CompactionJob>();
  private readonly syncHandles = new SaveDirectoryHandles();
  private compactionQueue = Promise.resolve();
  stopping = false;
  declare hooks: BufferHooks; declare listeners: Map<keyof BufferEvents, Listener[]>;
  private writer: ReturnType<typeof claimJournalWriter>;
  checkWriter(): void { if (!this.writer) throw new ProtoError('read_only', 'Buffer journals belong to another writer'); }
  constructor({ Ed, auth, stateDir, log, inspect = false }: BuffersInit) {
    this.Ed = Ed; this.auth = auth; this.stateDir = stateDir; this.log = log;
    this.byId = new Map(); this.byJid = new Map();
    fs.mkdirSync(path.join(stateDir, 'buffers'), { recursive: true, mode: 0o700 });
    this.writer = claimJournalWriter(stateDir);
    if (!this.writer && !inspect) throw new Error('Buffer journals already have a writer');
    try { this.index = new Index(path.join(stateDir, 'index.json'), !!this.writer); }
    catch (e) { this.writer?.close(); throw e; }
    this.seq = new Sequencer(Ed, log);
    this.watcher = new Watcher(this, log);
    /* Renames (R6.1, §7 moved): old id → {to, at, dir}, kept 24 h in index.json; a directory's record covers the
       ids under it. */
    this.moved = this.index.moved;
    this.pruneMoved();
    this.hooks = { killed: null, afterBatch: null };
    /* Listeners of the E2 modules: on('afterBatch', (sb, entry) => …), on('killed', sb => …),
       on('created', sb => …), on('saved', sb => …), on('renamed', (fromReal, toReal) => …). */
    this.listeners = new Map();
    const checkEdit = Ed.hooks.checkEdit;
    Ed.hooks.checkEdit = (b: EdBuffer, pos: number, del: number, ins: string) => {
      const reason = quarantinedRopes.get(b);
      if (reason) throw new ProtoError('read_only', reason);
      if (Ed.E.editOrigin === 'local' && this.byEd.has(b) && !OT.keepsPairs(b.rope, pos, del, ins))
        (globalThis as unknown as { L: Lisp }).L.signal('user-error', 'A shared buffer takes only whole characters');
      checkEdit?.(b, pos, del, ins);
    };
    // Publish display data only, once for a burst of Scheme puts. Never label an
    // unsequenced or uncommitted rope with a version a replica already displays.
    const dirtyFaces = new Set<SBuf>(), queuedFaces = new Set<SBuf>();
    const queueFaces = (sb: SBuf) => {
      if (!sb.clients.size || queuedFaces.has(sb)) return;
      queuedFaces.add(sb);
      setImmediate(() => {
        queuedFaces.delete(sb);
        if (!sb.clients.size || this.byJid.get(sb.jid) !== sb) { dirtyFaces.delete(sb); return; }
        if (sb.hold?.ops.length || sb.history.entries.get(sb.ver)?.pending) { dirtyFaces.add(sb); return; }
        dirtyFaces.delete(sb);
        const msg = { t: 'meta', buf: sb.id, ver: sb.ver, textFaces: sb.faceRanges() };
        for (const c of sb.clients) c.sendBulkish(msg);
      });
    };
    Ed.hooks.textFacesChanged = (ed: EdBuffer) => { const sb = this.ofEd(ed); if (sb) queueFaces(sb); };
    this.on('afterBatch', (sb, entry) => {
      // Held edits were normalized into a single wire batch: its intermediate
      // boundaries need not match the ones the Scheme property followed.
      if (dirtyFaces.has(sb) || (sb.ed.textFaceTick && entry.seq === null)) queueFaces(sb);
    });
    this.on('killed', sb => dirtyFaces.delete(sb));
    // Close plans, including direct Scheme calls, pass through this boundary after
    // their kill hooks. A user redefinition of kill-buffer cannot bypass journal checks.
    const before = Ed.hooks.beforeBufferKill, killed = Ed.hooks.bufferKilled;
    Ed.hooks.fileBufferDirty = (b: EdBuffer) => this.ofEd(b)?.modified;
    Ed.hooks.daemonCloseBacking = (b: EdBuffer) => {
      const sb = this.ofEd(b), file = sb?.file;
      if (!file || !sb) return;
      const { fileState, incarnation, ver, savedVer } = sb;
      const accepted = fileState?.disk.revision;
      const receipt = (r: NonNullable<DiskFormat['revision']>) => ({
        binding: r.parent, revision: r.entry === null ? null : `${r.entry}:${r.content}`,
      });
      return {
        baseline: accepted && receipt(accepted),
        read: () => {
          if (this.ofEd(b) !== sb || sb.file !== file || sb.incarnation !== incarnation || sb.fileState !== fileState ||
              sb.ver !== ver || sb.savedVer !== savedVer)
            throw new ProtoError('stale_base', `${file}: buffer or savepoint changed during close`);
          let current: DiskFormat['revision'];
          try { current = this.readVisited(file, undefined, fileState?.disk).disk.revision; }
          catch (e) {
            if (!(e instanceof FileError) || e.code !== 'no_buffer') throw e;
            current = missingSaveRevision(file);
            if (fs.lstatSync(file, { throwIfNoEntry: false }))
              throw new ProtoError('stale_base', `${file}: backing file changed during close inspection`);
          }
          if (!current) throw new ProtoError('refused_path', `${file}: cannot verify the backing file before close`);
          return receipt(current);
        },
      };
    };
    Ed.hooks.publishTemporaryBuffer = (b: EdBuffer) => {
      this.checkWriter(); Ed.toBuffer(b); // Includes the calling thread's visibility check.
      const id = 'name:' + b.name;
      this.auth.parseId(id);
      if (this.byId.has(id) || this.movedTo(id) || Ed.E.buffers.some((other: EdBuffer) => other.name === b.name))
        throw new ProtoError('bad_id', 'Temporary display name is already in use');
      // This snapshot is immutable and ephemeral: nothing is journalled, and
      // present-buffer / killed notifications use its own exact incarnation.
      this.create({ id, jid: randomId(), name: b.name, file: null, text: b.text, special: true }, b);
    };
    Ed.hooks.beforeBufferKill = (b: EdBuffer) => {
      before?.(b);
      const sb = this.ofEd(b);
      if (sb) { sb.checkJournal(); this.hooks.beforeKill?.(sb); }
    };
    Ed.hooks.bufferKilled = (b: EdBuffer) => {
      const sb = this.ofEd(b);
      if (sb) this.forget(sb);
      killed?.(b);
    };
  }
  all(): SBuf[] { return [...this.byJid.values()]; }
  /* The loaded buffer ID names, or the one it was renamed to (an edit, sel or close sent before the client
     learnt of the move) while nothing is at the old path again, as resolve() has it. */
  live(id: string): SBuf | null {
    const sb = this.byId.get(id); if (sb) return sb;
    const to = this.movedTo(id);
    return to && !this.fileExists(id) ? this.byId.get(to) || null : null;
  }
  byFile(real: string): SBuf | null { for (const sb of this.byJid.values()) if (sb.file === real) return sb; return null; }
  ofEd(ed: EdBuffer): SBuf | null {
    const sb = this.byEd.get(ed);
    return sb && this.byId.get(sb.id) === sb && this.byJid.get(sb.jid) === sb ? sb : null;
  }
  autosaves(sb: SBuf): boolean {
    if (!sb.file || sb.special) return false;
    const root = this.auth.realNotesDir();
    return sb.file.startsWith(root + '/');
  }

  /* ---------- start: reload journals; use the index for metadata (R8.4, R8.6) ---------- */
  async reload(skip?: (e: Pick<IndexEntry, 'id' | 'file'>) => boolean): Promise<void> {
    if (this.index.damaged) this.log.error('reload', { index: this.index.damaged, error: 'the index is damaged; the journals are read without it' });
    for (const e of [...this.index.buffers.values()]) {
      if (skip?.(e)) continue;
      try { await this.reloadOne(e.jid, e); }
      catch (err) { this.log.error('reload', { jid: e.jid, id: e.id, error: err.message }); }
    }
    /* A new journal can already contain acknowledged edits before the first index flush. Load those
       journals too, without letting an old orphan replace a buffer recovered from the index. Of two orphans for
       one buffer the one written last is loaded. */
    const orphans: { jid: string; at: number }[] = [];
    for (const f of fs.readdirSync(path.join(this.stateDir, 'buffers'), { withFileTypes: true })) {
      if (!f.isFile() || !/^[a-f0-9]{24}\.jsonl$/.test(f.name)) continue;
      const jid = f.name.slice(0, -6);
      if (!this.index.buffers.has(jid)) orphans.push({ jid, at: fs.statSync(jidPath(this.stateDir, jid, '.jsonl')).mtimeMs });
    }
    for (const { jid } of orphans.sort((a, b) => b.at - a.at)) {
      try {
        const sb = await this.reloadOne(jid, undefined, skip);
        if (sb) this.index.set(sb.indexEntry());
      } catch (err) { this.log.error('reload', { jid, error: err.message }); }
    }
    this.index.rebuilt();
  }
  private async reloadOne(jid: string, e?: IndexEntry, skip?: (e: Pick<IndexEntry, 'id' | 'file'>) => boolean): Promise<SBuf | undefined> {
    const jfile = jidPath(this.stateDir, jid, '.jsonl');
    if (e && !fs.existsSync(jfile)) { this.index.delete(jid); return; }
    /* Unload stale saved buffers: a header-only journal and no open for 7 days (R8.6). */
    const read = readJournal(jfile, !this.writer), { header, batches, mv, anchors, fileState, torn, count, interrupted } = read;
    let recovery = read.recovery;
    if (!e && (header.jid !== jid || (!this.index.damaged && !recovery && !interrupted && !batches.length && !mv.length && !anchors && !fileState && header.base.ver === 0))) return;
    /* The newest mv line names the current id, file and name (R8.1); compaction folds them into the header. */
    let last: { id: string; file?: string | null; name?: string } | null = mv.length ? mv[mv.length - 1] : null;
    /* A rename whose mv line never became durable (a crash right after it, or a full disk): the index, written
       at the rename, names the moved file. It wins only when the journal's file is gone and the index's is there. */
    const jfileOf = last && last.file !== undefined ? last.file : header.file;
    let mvLost = false;
    if (jfileOf && e?.file && e.file !== jfileOf && typeof e.id === 'string' && !fs.existsSync(jfileOf) && fs.existsSync(e.file)) {
      last = { id: e.id, file: e.file, name: e.name || path.basename(e.file) }; mvLost = true;
    }
    const id = last ? last.id : header.id;
    let base: string | null = null, baseWhy = '';
    const file = last && last.file !== undefined ? last.file : header.file;
    if (!e) {
      if (skip?.({ id, file })) return;
      const other = this.byId.get(id) ?? (file && this.byFile(file));
      if (other) { this.log.warn('reload', { jid, id, error: `not loaded: journal ${other.jid} holds this buffer` }); return; }
    }
    const saved = jidPath(this.stateDir, jid, '.saved'), snap = jidPath(this.stateDir, jid, '.snap'), next = jidPath(this.stateDir, jid, SNAP_NEW);
    const stagedSaved = jidPath(this.stateDir, jid, MIXED_SAVED);
    let baseSnapshot = false;
    /* A compaction killed after its journal was in place left the snapshot of that journal in SNAP_NEW: it
       becomes the snapshot now, before a later compaction writes SNAP_NEW again. */
    for (const f of [snap, next]) {
      if (!fs.existsSync(f)) continue;
      const t = fs.readFileSync(f, 'utf8');
      if (sha256(t) === header.base.sha256) {
        base = t; baseSnapshot = true;
        if (f === next && !recovery && this.writer) promoteSnap(next, snap, this.log, header.id);
        break;
      }
      if (f !== next) baseWhy = `${path.basename(f)} does not match the journal base`;
    }
    const lastSaved = fs.existsSync(saved) ? fs.readFileSync(saved, 'utf8') : undefined;
    if (base === null && lastSaved !== undefined) {
      if (sha256(lastSaved) === header.base.sha256) base = lastSaved;
      else baseWhy = `${path.basename(saved)} does not match the journal base`;
    }
    let state = fileState ?? header.fileState;
    const before = state?.disk.revision, moved = e?.pendingMove;
    const pending = before?.entry && before.content && moved?.to?.entry && moved.to.content === before.content &&
      e?.file === file && JSON.stringify(before) === JSON.stringify(moved.from) ? moved : undefined;
    // The index was synced with a verified post-rename receipt, not just the
    // new pathname. Never adopt the inode that happens to be there at startup.
    if (state && pending) state = { ...state, disk: { ...state.disk, revision: pending.to } };
    let disk: TextFile | undefined;
    let unread: 'missing' | 'oversized' | undefined;
    let normalized: string | undefined;
    if (file) {
      try {
        disk = this.readVisited(file, undefined, state?.disk);
        if (!state) normalized = legacyMixedText(disk);
        if (base === null && sha256(disk.text) === header.base.sha256) base = disk.text;
        if (base === null && normalized !== undefined && sha256(normalized) === header.base.sha256) base = normalized;
      } catch (err) {
        if (err.code === 'no_buffer') unread = 'missing';
        else {
          if (err instanceof FileReadLimit) unread = 'oversized';
          baseWhy = `${file}: ${err.message}`;
        }
      }
    }
    if (base === null && header.base.ver === 0 && !batches.length && header.base.sha256 === sha256('')) base = '';
    const loadedState = disk ? { ...state, disk: disk.disk, writeCoding: disk.disk.format.binary ? undefined : state?.writeCoding } : state;
    const sb = this.create({ id, jid, name: (last && last.name) || header.name, file, text: base ?? '', fileState: loadedState });
    sb.pendingMove = pending;
    sb.disk = disk?.disk.identity ?? null;
    const savedText = lastSaved ?? (normalized === undefined ? disk?.text : base === normalized ? base : undefined);
    const knownLegacyBaseline = normalized !== undefined && normalized === savedText;
    if (savedText !== undefined) { sb.savedText = savedText; sb.savedHash = sha256(savedText); }
    if (base === null) {
      sb.setReadOnly(`journal base is missing: ${baseWhy || 'no snapshot, saved copy or file matches'}`);
      sb.journal = new Journal(jfile);
      if (recovery) { sb.journal.failed = recovery; sb.quarantine(recovery); }
      this.log.warn('reload', { buf: id, readOnly: sb.readOnly });
      return sb;
    }
    sb.ver = header.base.ver;
    sb.lastGuardedSaveVersion = header.lastGuardedSaveVersion ?? -1;
    sb.history.start(sb.ver, base, { at: Number.isSafeInteger(header.base.at) ? header.base.at! : null, by: header.base.by ?? null });
    let bad: string | null = null, applied = 0;
    if (Array.isArray(header.cut)) for (const [cid, g] of header.cut) sb.cutAt(cid, g);
    // Compact journals may begin after the last save. If no remaining version matches it,
    // do not infer which of two otherwise identical LF lines an old edit deleted or moved.
    let savedBatch = knownLegacyBaseline && base === savedText ? 0 : -1;
    for (const b of batches) {
      if (b.ver !== sb.ver + 1) { bad = `version ${b.ver} after ${sb.ver}`; break; }
      try { this.seq.applyBatch(sb, b.ops, b.by || SERVER_BY, { cid: b.cid ?? null, seq: b.seq ?? null, undo: b.undo || null, guarded: b.guarded, replayAt: Number.isSafeInteger(b.at) ? b.at : Date.now() }); }
      catch (err) { bad = `batch ${b.ver}: ${err.message}`; break; }
      if (b.guarded || b.explicitSave) sb.lastGuardedSaveVersion = Math.max(sb.lastGuardedSaveVersion, b.ver);
      applied++;
      if (knownLegacyBaseline && savedBatch === -1 && sb.ed.rope.length === savedText?.length && sb.text === savedText) savedBatch = applied;
    }
    // A live metadata reader exports the committed prefix. Only the owner may truncate a
    // tail, promote a checkpoint, migrate a journal, or arm watchers that will write it.
    if (!this.writer) {
      restoreAnchors(sb, anchors, applied === batches.length ? batches : batches.slice(0, applied));
      sb.setReadOnly(bad || 'Live journal snapshot');
      return sb;
    }
    if (interrupted !== undefined) {
      if (bad) recovery = new JournalRecovery(interrupted, bad);
      else try { rollbackInterrupted(jfile, interrupted); }
      catch (err) { if (!(err instanceof JournalRecovery)) throw err; recovery = err; }
    }
    if (recovery) {
      // Only the proved prefix was read. Never heal, compact, save or replay
      // the uncertain suffix; it is evidence for offline reconciliation.
      sb.journal = new Journal(jfile);
      sb.journal.failed = recovery;
      restoreAnchors(sb, anchors, applied === batches.length ? batches : batches.slice(0, applied));
      sb.quarantine(recovery);
      this.log.error('reload', { buf: id, error: recovery.message });
      return sb;
    }
    if (torn) this.log.warn('reload', { buf: id, truncated: 'a torn last journal line was dropped' });
    healTail(jfile, read);
    sb.journal = new Journal(jfile).open();
    sb.journal.lines = count;   // every line on disk, anchors lines too, as appends count them
    if (mvLost || pending) try {
      if (mvLost) await sb.journal.append({ t: 'mv', id: sb.id, file: sb.file, name: sb.name, at: Date.now() });
      if (pending) await sb.journal.append({ t: 'file-format', state: state! });
      sb.pendingMove = undefined;
    } catch (err) { this.log.error('reload', { buf: id, journal: err.code || err.message }); }
    let migrationError: string | undefined;
    if (!bad) {
      try {
        if (batches.some(b => b.mixedEol) && fs.existsSync(stagedSaved)) {
          // A crash after journal sync but before publication left the new saved baseline here.
          const text = fs.readFileSync(stagedSaved, 'utf8');
          promoteSaved(stagedSaved, saved);
          sb.savedText = text; sb.savedHash = sha256(text);
        } else if (disk && normalized !== undefined) {
          const ops = mixedEndingOps(savedText, sb.text, disk.text, normalized, batches, savedBatch);
          if (!ops) {
            migrationError = 'disk and recovered edits cannot be safely reconciled';
            sb.setDiskChanged('conflict');
          } else {
            // Keep the old offsets and base. A single durable batch commits the new version
            // and its file format before the saved baseline is published.
            if (!baseSnapshot) writeAtomic(snap, base);
            writeAtomic(stagedSaved, disk.text);
            const batch = { t: 'b', ver: sb.ver + 1, cid: null, seq: null, by: DISK_BY, ops, at: Date.now(), mixedEol: { disk: disk.disk } } as const;
            await sb.journal.append(batch);
            this.seq.applyBatch(sb, ops, DISK_BY, { replayAt: batch.at });
            batches.push(batch); applied++;
            promoteSaved(stagedSaved, saved);
            sb.savedText = disk.text; sb.savedHash = sha256(disk.text);
            if (!sb.modified) sb.savedVer = sb.ver;
          }
        }
      } catch (err) { migrationError = err.code || err.message; }
    }
    restoreAnchors(sb, anchors, applied === batches.length ? batches : batches.slice(0, applied));
    sb.lastOpen = e?.lastOpen || Date.now();
    this.index.set(sb.indexEntry());
    if (bad) { sb.setReadOnly(`journal replay failed: ${bad}`); this.log.error('reload', { buf: id, error: bad }); return sb; }
    if (migrationError) {
      sb.setReadOnly(MIXED_MIGRATION + migrationError);
      this.log.warn('reload', { buf: id, readOnly: sb.readOnly });
      return sb;
    }
    if (file) { if (disk) this.setDiskReadOnly(sb, disk); this.markOutsideWriteRoots(sb); }
    const expected = state?.disk.revision;
    const staged = jidPath(this.stateDir, jid, SAVE_CHECKPOINT);
    if (file && fs.existsSync(staged)) {
      // Publication preceded this file. Only a durable journal receipt can identify
      // the published revision; matching today's bytes alone grants no authority.
      const text = fs.readFileSync(staged, 'utf8');
      if (state?.savedCopy && state.savedCopy.ver <= sb.ver && sha256(text) === state.savedCopy.hash)
        sb.saveCheckpoint = { file, text, state, staged: true };
      else { sb.saveNeedsRevert = true; sb.setDiskChanged('conflict'); }
    } else if (state?.savedCopy && state.savedCopy.hash === sb.savedHash && state.savedCopy.ver <= sb.ver)
      sb.savedVer = state.savedCopy.ver;
    if (file && state && sb.modified) {
      // Replaying local edits must not accept whatever inode happened to be
      // present at startup. The saved receipt, not the recovery read, owns them.
      sb.setFileState(state);
      if (expected && ((unread === 'missing' && expected.entry === null) || (unread === 'oversized' && expected.entry !== null))) {
        // Verify the accepted parent/absent entry or stream-check the previous output without decoding it.
        // Never reinterpret another read refusal as absence or as permission to inspect the file.
        try {
          (sb.requiresExplicitSave ? checkSaveRevision : checkOrdinarySaveRevision)(this.checkSavePath(sb), expected);
          sb.disk = state.disk.identity;
        } catch { sb.setDiskChanged('conflict'); }
      } else if (!expected || JSON.stringify(expected) !== JSON.stringify(disk?.disk.revision)) {
        sb.conflictDisk = disk?.disk;
        sb.setDiskChanged(unread === 'missing' && expected?.entry ? 'deleted' : 'conflict');
      }
    } else if (file && !state && normalized === undefined && sb.modified) {
      // Older dirty journals may have no receipt at all. Only the explicit
      // mixed-ending migration above establishes a new, journaled disk base.
      sb.setFileState({ ...sb.fileState!, disk: { ...sb.fileState!.disk, revision: undefined } });
      sb.setDiskChanged('conflict');
    }
    /* The file may have changed while edwind was down. */
    if (file) { this.watcher.add(sb); this.watcher.check(sb); }
    if (sb.modified) sb.touched(); // The save that was due when edwind ended.
    this.log.info('reload', { buf: id, ver: sb.ver, batches: batches.length });
    return sb;
  }

  /* ---------- creation ---------- */
  /* Make the Edwin buffer and the wrapper; the text is set directly (no batch). */
  create({ id, jid, name, file, text, fileState, special = false }: CreateInit, temporary?: EdBuffer): SBuf {
    const Ed = this.Ed;
    let ed = temporary ?? (special ? Ed.getBuffer(name) : null);
    const fresh = !!temporary || !ed;
    if (temporary) Ed.registerBuffer(temporary);
    if (!ed) {
      ed = Ed.newFileBuffer(name);
      Ed.registerBuffer(ed);
      ed.file = file; ed.mode = Ed.modeFor(file ? path.basename(file) : name);
      if (file) ed.fileFormat = (fileState ??= newFileState()).disk.format;
      Ed.withOrigin('disk', () => { ed.text = text; });
      ed.pt = 0; ed.modified = false; Ed.clearUndo(ed);
    }
    const sb = new SBuf(this, { id, jid, name: ed.name, file, ed });
    if (file) {
      sb.setFileState(fileState ?? newFileState());
      this.syncHandles.remember(file, sb.fileState?.disk.revision);
    }
    sb.special = special;
    if (temporary) sb.readOnly = 'temporary display';
    if (this.moved.delete(id)) this.index.schedule();
    sb.savedText = text; sb.savedHash = sha256(text);
    this.byId.set(id, sb); this.byJid.set(jid, sb);
    this.byEd.set(ed, sb);
    if (fresh && Ed.E.booted) Ed.runHookSafely('buffer-list-update-hook', []);
    this.emit('created', sb);
    return sb;
  }
  /* A fresh journal for SB, based on its current text at its current version. */
  startJournal(sb: SBuf): void {
    sb.checkJournal();
    const jfile = jidPath(this.stateDir, sb.jid, '.jsonl');
    const text = sb.text, stamp = { at: Date.now(), by: null };
    sb.journal = Journal.create(jfile, journalHeader({ jid: sb.jid, id: sb.id, name: sb.name, file: sb.file, fileState: sb.fileState, mode: sb.ed.mode, baseVer: sb.ver, baseText: text, stamp }));
    writeAtomic(jidPath(this.stateDir, sb.jid, '.snap'), text);
    sb.history.start(sb.ver, text, stamp);
    this.writeSaved(sb);
    this.index.set(sb.indexEntry());
  }
  writeSaved(sb: SBuf): void { writeAtomic(jidPath(this.stateDir, sb.jid, '.saved'), sb.savedText); }

  /* CREATE admits a missing file buffer; an export review never creates parent directories. */
  resolve(id: string, create?: boolean, boundedBytes?: number, forExport: boolean | 'review' = false): SBuf | Moved {
    if (forExport && !checkedSaves) throw new ProtoError('refused_path', 'Cannot verify export authority on this host');
    try { return this.resolveBuffer(id, create, boundedBytes, forExport); }
    catch (e) {
      if (forExport && !(e instanceof ProtoError) && e.code)
        throw new ProtoError(e instanceof FileError || e instanceof PathError ? e.code : 'refused_path', osMessage(e));
      throw e;
    }
  }
  listedBuffer(id: string, check: (fd: number) => void): SBuf {
    const sb = this.resolveBuffer(id, false, undefined, false, check);
    if ('moved' in sb) throw new ProtoError('refused_path', 'Listed file moved');
    return sb;
  }
  private resolveBuffer(id: string, create: boolean | undefined, boundedBytes: number | undefined, forExport: boolean | 'review', check?: (fd: number) => void): SBuf | Moved {
    if (typeof id === 'string' && !id.startsWith('name:')) try { checkPathName(id); } catch (e) { throw new ProtoError(e.code, e.message); }
    const existing = this.byId.get(id);
    if (existing && !forExport && !check) return existing;
    const operand = forExport ? lexicalPath(this.auth, id) : undefined;
    if (operand) this.auth.checkWrite(operand);
    /* A renamed file's old id names where it went, unless a file is at the old path again. */
    const to = this.movedTo(id);
    if (to && !this.fileExists(id)) {
      if (boundedBytes !== undefined) throw new ProtoError('no_buffer', `file moved to ${to}; visit it explicitly`);
      return { moved: to };
    }
    /* A new note under a directory that does not exist yet (R6.1 relative ids only): the directories are made
       inside notesDir with the walk notes-append uses; elsewhere a missing directory stays no_buffer. */
    if (create && forExport !== 'review' && typeof id === 'string' && id.includes('/') && !/^(\/|~|name:)/.test(id) && !id.includes('\0') && !id.split('/').some(s => s === '' || s === '.' || s === '..'))
      ensureNoteDir(id, this.auth.realNotesDir(), this.auth);
    let p: ParsedId;
    try {
      if (operand) {
        const real = this.auth.checkWrite(realEntry(operand));
        if (!path.isAbsolute(id) && !id.startsWith('~/') && !under(real, this.auth.realNotesDir()))
          throw new ProtoError('refused_path', `${id}: escapes the notes directory`);
        const st = fs.lstatSync(real, { throwIfNoEntry: false });
        if (st?.isSymbolicLink()) throw new ProtoError('refused_path', `${real}: export target is a symbolic link`);
        this.auth.agent?.checkNamed(real);
        p = { kind: 'file', real, exists: !!st };
      } else p = this.auth.parseId(id);
    } catch (e) { if (e instanceof PathError) throw new ProtoError(e.code, e.message); throw e; }
    if (p.kind === 'name') {
      const ed = this.Ed.getBuffer(p.name);
      if (ed) {
        const sb = this.ofEd(ed);
        if (sb) return sb;
        /* One of Edwin's own buffers (*scratch*, *Messages*, the boot files): shared from now on. */
        const nb = this.create({ id, jid: randomId(), name: p.name, file: null, text: ed.text, special: true });
        nb.savedText = nb.text; nb.savedHash = sha256(nb.savedText);
        if (ed.readOnly) nb.readOnly = 'server special buffer';
        this.startJournal(nb);
        return nb;
      }
      if (!create) throw new ProtoError('no_buffer', `no buffer ${JSON.stringify(id)}`);
      const nb = this.create({ id, jid: randomId(), name: p.name, file: null, text: '' });
      this.startJournal(nb);
      this.log.info('create', { buf: id });
      return nb;
    }
    const canon = this.auth.idOf(p.real);
    const byReal = this.byFile(p.real);
    if (byReal) {
      if (check) withRegularRead(this.auth.checkRead(p.real), fd => {
        check(fd);
        if (diskObjectKey(fs.fstatSync(fd, { bigint: true })) !== byReal.fileState?.disk.fileIdentity)
          throw new ProtoError('refused_path', 'Open buffer no longer visits the listed file');
      });
      if (forExport) checkSaveRevision(p.real, byReal.fileState?.disk.revision, true);
      return byReal;
    }
    try { this.auth.checkRead(p.real); } catch (e) { throw new ProtoError('refused_path', e.message); }
    if (!p.exists) {
      if (!create) throw new ProtoError('no_buffer', `no file ${p.real}`);
      try { this.auth.checkWrite(p.real); } catch (e) { throw new ProtoError('refused_path', e.message); }
      const state = newFileState(); state.disk.revision = missingSaveRevision(p.real);
      if (forExport) checkSaveRevision(p.real, state.disk.revision, true);
      state.disk.fileIdentity = tangleEntryKey(p.real, true);
      const nb = this.create({ id: canon, jid: randomId(), name: path.basename(p.real), file: p.real, text: '', fileState: state });
      nb.disk = null;
      this.startJournal(nb); this.watcher.add(nb);
      this.log.info('create', { buf: canon, file: true });
      return nb;
    }
    let r: TextFile;
    try {
      const agent = this.auth.agent;
      r = forExport ? readExportTarget(p.real, { limit: boundedBytes,
        check: agent ? fd => checkProtected(agent.exclusions, p.real, fd) : undefined })
        : readText(p.real, { limit: boundedBytes, check: fd => { check?.(fd); if (agent) checkProtected(agent.exclusions, p.real, fd); } });
    } catch (e) { if (e instanceof FileError || e instanceof PathError) throw new ProtoError(e.code, e.message); throw e; }
    const nb = this.create({ id: canon, jid: randomId(), name: path.basename(p.real), file: p.real, text: r.text, fileState: { disk: r.disk } });
    nb.disk = r.disk.identity;
    this.setDiskReadOnly(nb, r);
    if (!nb.readOnly) this.startJournal(nb);
    this.watcher.add(nb);
    this.markOutsideWriteRoots(nb);
    this.log.info('open', { buf: canon, bytes: r.bytes, eol: r.disk.format.eol, coding: r.disk.format.encoding });
    return nb;
  }

  private markOutsideWriteRoots(sb: SBuf): void {
    if (!sb.file || sb.readOnly) return;
    try { this.auth.checkWrite(sb.file); }
    catch { sb.setReadOnly(OUTSIDE_WRITE_ROOTS); }
  }
  /* Whether SB's path leads to another file, a symlink having taken its place or a directory's. Such a buffer takes
     neither edits nor saves, so it says so while that lasts. */
  pathElsewhere(sb: SBuf): boolean {
    let elsewhere: boolean;
    try { const p = this.auth.parseId(sb.file); elsewhere = p.kind === 'file' && p.real !== sb.file; }
    catch (e) {
      if (!(e instanceof PathError && e.code === 'no_buffer')) return false;
      elsewhere = false; // its directory is away
    }
    if (elsewhere && !sb.readOnly) sb.setReadOnly(PATH_ELSEWHERE);
    else if (!elsewhere && sb.readOnly === PATH_ELSEWHERE) { sb.setReadOnly(false); this.markOutsideWriteRoots(sb); }
    return elsewhere;
  }
  private setDiskReadOnly(sb: SBuf, r: TextFile): void {
    const reason = r.disk.format.binary ? BINARY_READ_ONLY : false;
    if (reason && (!sb.readOnly || sb.readOnly === OUTSIDE_WRITE_ROOTS || sb.readOnly === BINARY_READ_ONLY)) sb.setReadOnly(reason);
    else if (!reason && sb.readOnly === BINARY_READ_ONLY) {
      sb.setReadOnly(false);
      this.markOutsideWriteRoots(sb);
    }
  }
  readVisited(file: string, coding?: EdFileCoding, known?: DiskFormat): TextFile {
    const p = this.auth.parseId(file);
    if (p.kind !== 'file') throw new ProtoError('bad_request', `${file}: not a file`);
    const real = this.auth.checkRead(p.real);
    return this.auth.agent ? this.auth.agent.readText(real, { coding, known }) : readText(real, { coding, known });
  }

  /* The path a save of SB writes. A journaled EDIT writes no file: it may go on while the directory is away. */
  private checkSavePath(sb: SBuf, edit = false): string {
    if (!sb.file) throw new ProtoError('bad_request', `${sb.id} visits no file`);
    try {
      this.auth.checkWrite(sb.file);
      this.auth.agent?.checkNamed(sb.file);
      const p = this.auth.parseId(sb.file);
      if (p.kind !== 'file' || p.real !== sb.file) throw new Error('the file path changed; kill this buffer and visit the file again');
      return sb.file;
    } catch (e) {
      if (edit && e instanceof PathError && e.code === 'no_buffer') return sb.file;
      throw new ProtoError('refused_path', e.message);
    }
  }

  checkHistoryWrite(sb: SBuf): void { this.checkSourceWrite(sb, undefined, undefined, 'guarded'); }

  sourceGrant(client: Client, sb: SBuf): SourceGrant {
    const grant = sb.grants.get(client);
    if (!grant) throw new ProtoError('no_buffer', `no subscribed source ${JSON.stringify(sb.id)}`);
    this.checkGrant(sb, grant);
    return grant;
  }
  checkGrant(sb: SBuf, grant: SourceGrant): void {
    const { client } = grant;
    if (client.closed || sb.grants.get(client) !== grant || !client.buffers.has(sb) ||
        !sb.clients.has(client) || this.byId.get(sb.id) !== sb)
      throw new ProtoError('no_buffer', `no subscribed source ${JSON.stringify(sb.id)}`);
    client.server.debugger?.checkViewAccess(client, sb.id);
  }
  /* Daemon-owned operations already resolved a physical target; wire operations must also
     present the subscription that admitted them, including after any wait. Only an explicit
     ordinary save may recover a journal whose rollback succeeded. */
  checkSourceWrite(sb: SBuf, grant?: SourceGrant, ops?: Op[], mode: 'edit' | 'guarded' | 'save' | 'file' = 'edit'): void {
    if (this.byId.get(sb.id) !== sb) throw new ProtoError('no_buffer', `no live source ${JSON.stringify(sb.id)}`);
    if (grant) this.checkGrant(sb, grant);
    sb.checkJournal();
    if (sb.saveNeedsRevert && (mode === 'save' || mode === 'file'))
      throw new ProtoError('refused_path', `${sb.file}: previous write requires reconciliation; revert before saving`);
    if (sb.saveCheckpoint && mode === 'file')
      throw new ProtoError('refused_path', `${sb.file}: file written; reconciliation required; retry Save in the source buffer`, { written: true });
    const recovering = mode === 'save' && sb.journal?.failed && sb.readOnly && sb.readOnly.startsWith('journal write failed:');
    const owned = sb.scopedWriter && sb.scopedWriter.file === sb.file && (mode === 'edit' || mode === 'save');
    if (!owned && (mode === 'save' || mode === 'file')) this.checkSavePath(sb);
    if (!recovering && (sb.readOnly || sb.ed.readOnly)) throw new ProtoError('read_only', sb.readOnly || 'The source is read-only');
    if (!owned && sb.file && (mode === 'edit' || mode === 'guarded')) this.checkSavePath(sb, true);
    if (ops && this.Ed.planHitsReadOnlyText(sb.ed, ops)) throw new ProtoError('read_only', 'Text is read-only');
  }

  private mayReplay(sb: SBuf, since: number): boolean {
    if (since === sb.ver) return true; // no historical operations to send
    try { this.checkHistoryWrite(sb); return true; }
    catch (e) {
      if (e instanceof ProtoError) return false; // a reader can still receive the current snapshot
      throw e;
    }
  }

  /* ---------- open / close (§7.3) ---------- */
  async open(client: Client, msg: { buf: string; expectedOpen?: unknown }, { rid, since, incarnation, h, create, boundedBytes }: OpenOptions): Promise<void> {
    const r = msg.expectedOpen === undefined ? this.resolve(msg.buf, create, boundedBytes) : this.byId.get(msg.buf);
    if (!r || msg.expectedOpen !== undefined && (!('incarnation' in r) || r.incarnation !== msg.expectedOpen))
      throw new ProtoError('refused_path', 'Listed buffer changed before opening');
    if ((r as Moved).moved) { client.send({ t: 'moved', rid, buf: msg.buf, to: (r as Moved).moved }); return; }
    const sb = r as SBuf, { id } = sb;
    let grant = sb.grants.get(client);
    if (!grant) sb.grants.set(client, grant = { client, generation: randomId() });
    /* A dirty hold already changed the rope but has no version yet. Its eventual journal
       commit (or rollback) must settle before we subscribe or choose a snapshot/replay head. */
    const restarted = !!incarnation && incarnation !== sb.incarnation && incarnation.startsWith(`${sb.jid}.`);
    let continues = incarnation === undefined || incarnation === sb.incarnation, compared = !restarted;
    for (;;) {
      const pending = sb.history.entries.get(sb.ver)?.pending;
      if (sb.hold?.ops.length) await this.seq.waitHeld(sb, client);
      else if (pending) try { await pending; } catch { /* rolled back */ }
      else if (!continues && !compared && since !== undefined && h !== undefined && this.seq.inHistory(sb, since)) {
        // The same journal, and only what is in it is sent out: the same text at SINCE means the same history from there.
        const { oldest } = sb.history;
        try { continues = OT.hash(await sb.history.text(since, sb.ver, sb.ed.rope)) === h; compared = true; }
        catch { compared = sb.history.oldest === oldest; } // Trimming under the walk may still have left SINCE.
      } else break;
      if (client.closed) return;
      if (!this.byJid.has(sb.jid)) throw new ProtoError('no_buffer', `no buffer ${JSON.stringify(msg.buf)}`);
    }
    if (client.closed || sb.grants.get(client) !== grant || this.byId.get(sb.id) !== sb)
      throw new ProtoError('no_buffer', `open canceled for ${JSON.stringify(msg.buf)}`);
    if (sb.id !== id) { client.send({ t: 'moved', rid, buf: msg.buf, to: sb.id }); return; } // It was not subscribed when the others were told.
    client.server.debugger?.checkViewAccess(client, sb.id);
    if (boundedBytes !== undefined && Buffer.byteLength(sb.text) > boundedBytes) throw new ProtoError('refused_path', 'Buffer exceeds the layout read limit');
    sb.clients.add(client); client.buffers.add(sb);
    sb.lastOpen = Date.now();
    if (since !== undefined && continues && this.seq.inHistory(sb, since) &&
        this.mayReplay(sb, since) && client.sendReplay(this.seq.replayMessages(client, sb, since))) {
      if (restarted || sb.file || sb.replayMeta || sb.ed.textFaceTick) client.send({ t: 'meta', buf: sb.id, ...sb.meta() });
    } else {
      continues = false;
      this.snapshot(client, sb, rid);
    }
    client.send({ t: 'opened', rid, buf: sb.id, ver: sb.ver, incarnation: client.guardedEdits ? sb.incarnation : undefined, continues: continues ? incarnation : undefined });
    this.index.set(sb.indexEntry());
  }
  /* snap, in 1 MiB pieces (R14.14). */
  snapshot(client: Client, sb: SBuf, rid?: string): void {
    const text = sb.text, meta = sb.meta();
    if (client.guardedEdits) meta.incarnation = sb.incarnation;
    if (text.length <= CHUNK) { client.sendBulk({ t: 'snap', rid, buf: sb.id, ver: sb.ver, text, meta }); return; }
    const pieces: string[] = [];
    for (let i = 0; i < text.length;) { let j = Math.min(text.length, i + CHUNK); if (OT.splitsPair(text, j)) j--; pieces.push(text.slice(i, j)); i = j; }
    client.sendBulk({ t: 'snap', rid, buf: sb.id, ver: sb.ver, text: pieces[0], meta, more: true });
    for (let k = 1; k < pieces.length; k++) client.sendBulk({ t: 'chunk', rid, buf: sb.id, text: pieces[k], more: k < pieces.length - 1 });
  }
  close(client: Client, sb: SBuf): void {
    sb.clients.delete(client); client.buffers.delete(sb); sb.grants.delete(client);
    this.seq.cancelHeld(client, sb);
  }
  detachAll(client: Client): void { for (const sb of client.buffers) this.close(client, sb); }
  /* A loaded buffer by id, else no_buffer. */
  get(id: string): SBuf {
    const sb = this.live(id);
    if (!sb) {
      /* An id in another spelling of the same file. */
      try { const p = this.auth.parseId(id); if (p.kind === 'file') { const b = this.byFile(p.real); if (b) return b; } } catch (e) { throw new ProtoError(e.code || 'bad_id', e.message); }
      throw new ProtoError('no_buffer', `no buffer ${JSON.stringify(id)}`);
    }
    return sb;
  }

  sendMeta(sb: SBuf): void { const m = { t: 'meta', buf: sb.id, ...sb.meta() }; for (const c of sb.clients) c.send(m); }
  afterBatch(sb: SBuf, entry: HistEntry): void {
    try { this.hooks.afterBatch?.(sb, entry); } catch (e) { this.log.error('listener', { event: 'afterBatch', error: e.stack || e.message }); }
    this.emit('afterBatch', sb, entry);
  }
  on<K extends keyof BufferEvents>(event: K, fn: (...args: BufferEvents[K]) => void): () => void { let l = this.listeners.get(event); if (!l) { l = []; this.listeners.set(event, l); } l.push(fn); return () => { const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); }; }
  emit<K extends keyof BufferEvents>(event: K, ...args: BufferEvents[K]): void { const l = this.listeners.get(event); if (l) for (const fn of l) { try { fn(...args); } catch (e) { this.log.error('listener', { event, error: e.stack || e.message }); } } }
  compactSoon(sb: SBuf): void {
    if (this.compacting.has(sb)) return;
    this.compact(sb, false).catch(e => this.log.error('compact', { buf: sb.id, error: e.message }));
  }

  /* ---------- save / revert (§8.3) ---------- */
  /* The chosen name can be a symlink; the file authority checks its referent,
     and this receipt independently binds the name and its parent. A stage in
     that directory changes its ctime, not its identity or permissions. */
  private saveAsName(name: string, file: string) {
    const lexical = lexicalPath(this.auth, name), entry = realEntry(lexical), resolved = this.auth.parseId(lexical);
    const relative = !/^(?:\/|~(?:\/|$))/.test(name);
    const root = relative ? this.auth.realNotesDir() : null;
    if (this.auth.inRefused(entry) || resolved.kind !== 'file' || resolved.real !== file ||
        root !== null && (!under(entry, root) || !under(file, root)))
      throw new ProtoError('refused_path', `${name}: save-as name no longer resolves to the approved file`);
    const p = fs.statSync(path.dirname(entry), { bigint: true }), st = fs.lstatSync(entry, { bigint: true, throwIfNoEntry: false });
    return { entry, parent: `${p.dev}:${p.ino}:${p.mode}:${p.uid}:${p.gid}`, stamp: st && listedStamp(st), link: !!st?.isSymbolicLink() };
  }
  prepareSaveAs(sb: SBuf, frame: EditorFrame, grant: SourceGrant, target: SaveAsTarget) {
    return sb.runFileOp(async () => {
      const { name, file, base, incarnation, buf, replace } = target;
      const state = sb.fileState!, format = sb.ed.fileFormat, chosen = this.saveAsName(name, file);
      const checkName = (published: boolean) => {
        const current = this.saveAsName(name, file);
        if (current.entry !== chosen.entry || current.parent !== chosen.parent || current.link !== chosen.link ||
            (!published || chosen.link) && current.stamp !== chosen.stamp)
          throw new ProtoError('stale_base', `${name}: save-as name or disk entry changed; review it again`);
      };
      const check = (ops?: Op[]) => {
        if (grant.client.server.stopping) throw new ProtoError('shutting_down', 'edwind is stopping');
        this.checkSourceWrite(sb, grant, ops, 'file');
        if (frame.closed || frame.client !== grant.client || sb.id !== buf || sb.file !== file ||
            sb.incarnation !== incarnation || sb.ver !== base || sb.fileState !== state || sb.ed.fileFormat !== format ||
            sb.scopedWriter || sb.hold || sb.history.entries.get(base)?.pending || replace && sb.modified)
          throw new ProtoError('stale_base', `${name}: save-as target changed; review it again`);
        this.checkSaveConflict(sb);
        checkName(false);
      };
      check();
      if (!state?.disk.revision) throw new ProtoError('refused_path', `${name}: no verified disk baseline`);
      const permit = randomId();
      sb.saveAsReviews.set(frame, { permit, file, replace, state, check, checkPublishedName: () => checkName(true) });
      return { permit, path: chosen.entry, exists: chosen.stamp !== undefined };
    });
  }
  commitSaveAs(sb: SBuf, frame: EditorFrame, permit: string, replacement: string | undefined, newline: boolean) {
    const review = sb.saveAsReviews.get(frame);
    if (!review || review.permit !== permit)
      throw new ProtoError('stale_base', 'No current save-as approval from this frame for this file');
    sb.saveAsReviews.delete(frame);
    const { file, check, state } = review;
    if (review.replace !== (replacement !== undefined) || review.replace && newline)
      throw new ProtoError('bad_request', 'Save-as text does not match the reviewed operation');
    return sb.runFileOp(async () => {
      check();
      const ver = sb.ver, format = sb.ed.fileFormat!, by = frame.client.by(), rope = sb.ed.rope;
      let ops: Op[] | undefined;
      let text: CapturedText;
      if (replacement !== undefined) {
        const previous = sb.text;
        if (replacement !== previous) ops = [[0, previous, replacement]];
        text = replacement;
      } else if (newline && rope.length && rope.charCodeAt(rope.length - 1) !== 10) {
        ops = [[rope.length, '', '\n']];
        text = rope.flat === null ? [...rope.ch, '\n'] : [rope.flat, '\n'];
      } else text = rope.flat ?? rope.ch.slice();
      const checkAuthority = () => {
        if (ops) this.seq.checkEditPolicy(sb, ops, by);
        check(ops);
      };
      checkAuthority();
      const install = ops && this.seq.prepareSaveAsBatch(sb, ops, by);
      let r: Awaited<ReturnType<typeof saveAtomicAsync>>;
      try {
        r = await saveAtomicAsync(file, text, format, state.disk, checkAuthority,
          sb.requiresExplicitSave ? 'guarded-save-as' : 'save-as', this.syncHandles,
          stat => {
            // No other sequencer can run between the last check, namespace
            // publication, and installing this exact (journaled) version.
            review.checkPublishedName();
            sb.disk = diskState(stat);
            install?.();
          });
      } catch (e) {
        if (e instanceof ProtoError) throw e;
        if (e instanceof SaveCommittedError) {
          sb.saveNeedsRevert = true;
          sb.conflictDisk = undefined;
          sb.setDiskChanged('conflict');
          throw new ProtoError('refused_path', osMessage(e), { written: true });
        }
        throw new ProtoError('refused_path', `${file}: ${osMessage(e)}`);
      }
      const saved = install ? ver + 1 : ver;
      const coding = format.encoding === 'latin-1' || (!format.bom && format.encoding.startsWith('utf-16')) ? format.encoding : undefined;
      const next = {
        disk: { format, coding, trailing: r.trailing, identity: diskState(r.stat), revision: r.revision,
          fileIdentity: 'file:' + r.revision.entry.split(':', 2).join(':') },
        explicitSaveThrough: sb.requiresExplicitSave ? saved : state.explicitSaveThrough,
        savedCopy: { ver: saved, hash: r.hash },
      };
      sb.disk = next.disk.identity;
      return this.checkpointSave(sb, sb.saveCheckpoint = { file, text, state: next, staged: false });
    });
  }

  private projectionSavePermit(sb: SBuf, request: ProjectedSave, grant: SourceGrant | undefined): string {
    if (!grant || this.byId.get(request.buf) !== sb || sb.incarnation !== request.incarnation || sb.file !== request.file)
      throw new ProtoError('no_buffer', `${request.file}: save target moved, closed, or reopened; save again`);
    this.checkSourceWrite(sb, grant, undefined, 'file');
    if (sb.hold || sb.history.entries.get(sb.ver)?.pending)
      throw new ProtoError('stale_base', `${request.file}: source has pending edits; save again after they settle`);
    if (sb.ver !== request.base || !sb.modified)
      throw new ProtoError('stale_base', `${request.file}: source changed before saving; save again`);
    this.checkSaveConflict(sb);
    return sha256(JSON.stringify([sb.incarnation, sb.ver, sb.file, grant.generation, sb.fileState]));
  }
  prepareProjectionSave(sb: SBuf, request: ProjectedSave): Promise<{ permit: string }> {
    const grant = sb.grants.get(request.client);
    return sb.runFileOp(async () => {
      const permit = this.projectionSavePermit(sb, request, grant);
      try { await checkSaveRevisionAsync(request.file, sb.fileState?.disk.revision, 'guarded'); }
      catch (e) { throw new ProtoError('refused_path', osMessage(e)); }
      if (this.projectionSavePermit(sb, request, grant) !== permit)
        throw new ProtoError('stale_base', `${request.file}: the save target changed during preparation`);
      return { permit };
    });
  }
  private checkSaveConflict(sb: SBuf): void {
    if (sb.diskChanged) throw new ProtoError('refused_path', `${sb.file}: ${sb.diskChanged === 'deleted'
      ? 'deleted on disk' : 'disk changes conflict with source edits'}; disk contents kept. ${REVIEW_SAVE}`, { reviewConflict: true });
  }
  prepareSaveReview(sb: SBuf, frame: EditorFrame, grant: SourceGrant, base: number) {
    return sb.runFileOp(async () => {
      const file = sb.file, state = sb.fileState!, format = sb.ed.fileFormat!, notice = sb.diskNotice;
      const conflict = sb.conflictDisk, deleted = sb.diskChanged === 'deleted';
      const check = () => {
        this.checkSourceWrite(sb, grant, undefined, 'save');
        if (frame.closed || frame.client !== grant.client || sb.file !== file || sb.ver !== base || sb.hold?.ops.length ||
            sb.history.entries.get(base)?.pending || sb.fileState !== state || sb.ed.fileFormat !== format ||
            sb.diskNotice !== notice || sb.conflictDisk !== conflict)
          throw new ProtoError('stale_base', `${file}: the reviewed target changed; review again`);
      };
      check();
      let disk = conflict;
      if (deleted) try { disk = { ...state.disk, revision: missingSaveRevision(file!) }; }
      catch (e) { throw new ProtoError('refused_path', `${file}: ${osMessage(e)}`); }
      if (!disk?.revision || sb.requiresExplicitSave || sb.scopedWriter)
        throw new ProtoError('refused_path', `${file}: no safely replaceable disk conflict; compare with diff-buffer-with-file or revert`);
      const permit = randomId();
      sb.saveReviews.set(frame, { permit, disk, check });
      return { permit, deleted, revision: deleted ? 'absent' : `${disk.fileIdentity}, SHA-256 ${disk.revision.content}` };
    });
  }
  consumeSaveReview(sb: SBuf, frame: EditorFrame, permit: string): SaveReview {
    const review = sb.saveReviews.get(frame);
    if (!review || review.permit !== permit) throw new ProtoError('stale_base', 'No current approval from this frame for this file; review again');
    sb.saveReviews.delete(frame);
    review.check();
    return review;
  }
  private async recordFileState(sb: SBuf, state: FileState): Promise<void> {
    const old = sb.fileState;
    if (!sb.journal || (old && old.writeCoding === state.writeCoding && old.disk.coding === state.disk.coding
      && old.explicitSaveThrough === state.explicitSaveThrough
      && old.savedCopy?.ver === state.savedCopy?.ver && old.savedCopy?.hash === state.savedCopy?.hash
      && JSON.stringify(old.disk.revision) === JSON.stringify(state.disk.revision)
      && old.disk.trailing === state.disk.trailing && sameFormat(old.disk.format, state.disk.format)
      && (!state.disk.coding || sameDisk(old.disk.identity, state.disk.identity)))) return;
    try { await sb.journal.append({ t: 'file-format', state }); }
    catch (e) {
      // The journal takes nothing more until a save: say so now, not at the next letter.
      if (!(e instanceof JournalRecovery)) sb.setReadOnly(`journal write failed: ${e.code || e.message}`);
      throw new ProtoError('read_only', `file format journal write failed: ${e.code || e.message}`);
    }
  }
  private updateFileState(sb: SBuf, state: FileState): void {
    sb.setFileState(state);
    this.index.set(sb.indexEntry());
    this.sendMeta(sb);
  }
  setFileCoding(sb: SBuf, coding: EdFileCoding, grant?: SourceGrant): Promise<{ buf: string; fileFormat: EdFileFormat }> {
    return sb.runFileOp(async () => {
      this.checkSourceWrite(sb, grant, undefined, 'file');
      const disk = sb.fileState!.disk;
      const format = globalThis.EdFileCodec.withCoding(disk.format, coding);
      const state = { ...sb.fileState!, writeCoding: sameFormat(disk.format, format) ? undefined : coding };
      await this.recordFileState(sb, state);
      this.updateFileState(sb, state);
      return { buf: sb.id, fileFormat: sb.ed.fileFormat! };
    });
  }
  private async checkpointSave(sb: SBuf, cp: SaveCheckpoint, retry?: () => void): Promise<{ buf: string; ver: number; saved: true }> {
    const { file, text, state } = cp, { hash, ver } = state.savedCopy!;
    const saved = jidPath(this.stateDir, sb.jid, '.saved'), stage = jidPath(this.stateDir, sb.jid, SAVE_CHECKPOINT);
    const checkLive = () => {
      if (this.byJid.get(sb.jid) !== sb || file !== sb.file) throw new Error('source was closed or moved');
      sb.checkJournal();
    };
    try {
      retry?.();
      if (!cp.staged) {
        const out = await fs.promises.open(stage, 'wx', 0o600);
        try {
          await out.writeFile(textBlocks(typeof text === 'string' ? [text] : text)); await out.sync(); cp.staged = true;
        } finally {
          await out.close();
          if (!cp.staged) await fs.promises.rm(stage, { force: true });
        }
      }
      if (sb.journal?.failed) {
        checkLive();
        await this.compact(sb); // only recover a proved rollback
      }
      checkLive();
      await this.recordFileState(sb, state);
      checkLive();
      if (retry) {
        retry();
        await checkSaveRevisionAsync(file, state.disk.revision, 'ordinary');
        checkLive(); retry();
      }
      // Never replace the previous .saved before its successor's exact disk
      // receipt and text digest are journaled. Startup can finish either side.
      fs.renameSync(stage, saved); cp.staged = false;
      const dir = await fs.promises.open(path.dirname(saved), 'r');
      try { await dir.sync(); } finally { await dir.close(); }
      checkLive();
      retry?.();
    } catch (e) {
      if (this.byJid.get(sb.jid) !== sb) await fs.promises.rm(stage, { force: true });
      this.log.error('save', { buf: sb.id, receipt: 'written; reconciliation required', error: e.code || e.message });
      this.sendMeta(sb);
      if (sb.journal?.failed instanceof JournalRecovery)
        throw new ProtoError('recovery_required', `${file}: file written; ${sb.journal.failed.message}`, { written: true });
      throw new ProtoError('refused_path', `${file}: file written; reconciliation required (${e.message}); retry Save to record the checkpoint, or revert to take the disk version`, { written: true });
    }
    sb.savedText = text; sb.savedHash = hash; sb.savedVer = ver; sb.saveCheckpoint = undefined;
    if (sameDisk(sb.disk, state.disk.identity)) sb.setDiskChanged(null);
    this.updateFileState(sb, state);
    this.log.info('save', { buf: sb.id, bytes: state.disk.identity!.size, ver });
    this.watcher.add(sb);
    this.emit('saved', sb);
    if (sb.journal) await this.compact(sb).catch(e => this.log.error('compact', { buf: sb.id, error: e.code || e.message }));
    if (retry && (sb.ver !== ver || sb.hold?.ops.length))
      throw new ProtoError('stale_base', `${file}: checkpoint recorded; newer edits were not saved; save again`, { written: true });
    return { buf: sb.id, ver, saved: true };
  }
  /* A tangle admits only the version and encoding it prepared, not a later edit or coding change. */
  save(sb: SBuf, expected?: { file: string; ver: number; format: EdFileFormat; checkTarget?: () => void }, options: SaveOptions = {}): Promise<{ buf: string; ver: number; saved: true }> {
    const { automatic, projection, review } = options;
    const grant = projection ? sb.grants.get(projection.client) : options.grant;
    return sb.runFileOp(async () => {
      for (;;) {
        if (projection && this.projectionSavePermit(sb, projection, grant) !== projection.permit)
          throw new ProtoError('stale_base', `${projection.file}: the approved save target changed; save again`);
        if (sb.scopedWriter && sb.hold) this.seq.flushHold?.(sb);
        if (expected) {
          if (sb.file !== expected.file || this.byJid.get(sb.jid) !== sb) throw new ProtoError('no_buffer', `${sb.id}: tangle target moved or closed`);
          if (sb.hold) this.seq.flushHold?.(sb);
          if (sb.ver !== expected.ver || !sameFormat(sb.ed.fileFormat!, expected.format))
            throw new ProtoError('stale_base', `${sb.id}: tangle target changed before saving`);
        }
        if (sb.hold?.ops.length) throw new ProtoError('stale_base', `${sb.id}: unsequenced held edits; save again after they settle`);
        const pending = sb.history.entries.get(sb.ver)?.pending;
        if (!pending) break;
        try { await pending; } catch (e) {
          sb.checkJournal();
          throw new ProtoError('read_only', `Uncommitted source edit rolled back: ${e.message}; save again after journal recovery`);
        }
      }
      sb.checkJournal(); // an awaited tentative write may just have quarantined the source
      if (automatic && (sb.requiresExplicitSave || !sb.modified || this.byJid.get(sb.jid) !== sb))
        throw new ProtoError('stale_base', 'The source no longer allows autosave');
      if (!projection) this.checkSourceWrite(sb, grant, undefined, automatic || expected ? 'file' : 'save');
      const file = sb.file!;
      if (sb.saveCheckpoint) {
        if (review) throw new ProtoError('stale_base', `${file}: checkpoint pending; retry Save, not the previous overwrite approval`);
        return this.checkpointSave(sb, sb.saveCheckpoint, () => this.checkSourceWrite(sb, grant, undefined, 'save'));
      }
      if (review) review.check();
      else this.checkSaveConflict(sb);
      if (sb.scopedWriter?.file === file && !projection && !expected && !automatic) {
        sb.scopedWriter.write(sb.text); this.sendMeta(sb); this.emit('saved', sb);
        return { buf: sb.id, ver: sb.ver, saved: true };
      }
      const ver = sb.ver, format = sb.ed.fileFormat!, stateBefore = sb.fileState!;
      const before = review?.disk ?? stateBefore.disk;
      let r: Awaited<ReturnType<typeof saveAtomicAsync>>;
      const checkAuthority = () => {
        this.checkSourceWrite(sb, grant, undefined, automatic || expected || projection ? 'file' : 'save');
        if (sb.file !== file || sb.ver !== ver || sb.fileState !== stateBefore || sb.ed.fileFormat !== format ||
            sb.scopedWriter || sb.hold?.ops.length || sb.history.entries.get(ver)?.pending)
          throw new ProtoError('stale_base', `${file}: source changed during save; disk contents kept`);
        if (review) review.check(); else this.checkSaveConflict(sb);
        expected?.checkTarget?.();
      };
      // Capture immutable strings, not the mutable rope index. Use an existing
      // flat image when one is already cached, never flatten merely to save.
      const text: CapturedText = sb.ed.rope.flat ?? sb.ed.rope.ch.slice();
      try {
        if (expected && before.revision?.entry && !sb.modified) {
          await checkSaveRevisionAsync(file, before.revision, 'export');
          checkAuthority();
          return { buf: sb.id, ver, saved: true };
        }
        const kind = expected ? 'export' : projection || sb.requiresExplicitSave ? 'guarded' : automatic ? 'automatic' : 'ordinary';
        r = await saveAtomicAsync(file, text, format, before, checkAuthority, kind, this.syncHandles,
          stat => { sb.disk = diskState(stat); }); // the watcher need not decode our own write while its receipt is checked
      } catch (e) {
        if (e instanceof ProtoError) throw e;
        if (e instanceof SaveCommittedError) {
          sb.saveNeedsRevert = true;
          sb.conflictDisk = undefined;
          sb.setDiskChanged('conflict');
        }
        if (e instanceof SaveRevisionChanged && !expected && !projection && !automatic) {
          // A precise checked write can detect a change that the stat sweep missed.
          // Queue its observation, never wait on this file operation from inside it.
          this.watcher.check(sb, true);
          throw new ProtoError('refused_path', `${e.message}. ${REVIEW_SAVE}`);
        }
        this.log.error('save', { buf: sb.id, error: e.code || e.message });
        const reason = osMessage(e);
        throw new ProtoError('refused_path', `save failed: ${e.code && e.code !== 'refused_path' && !reason.includes(e.code) ? `${e.code}: ` : ''}${reason}`,
          e instanceof SaveCommittedError ? { written: true } : undefined);
      }
      const coding = format.encoding === 'latin-1' || (!format.bom && format.encoding.startsWith('utf-16')) ? format.encoding : undefined;
      const state = {
        disk: { format, coding, trailing: r.trailing, identity: diskState(r.stat), revision: r.revision,
          fileIdentity: 'file:' + r.revision.entry.split(':', 2).join(':') },
        explicitSaveThrough: sb.requiresExplicitSave ? ver : sb.fileState!.explicitSaveThrough,
        savedCopy: { ver, hash: r.hash },
      };
      sb.disk = state.disk.identity;
      return this.checkpointSave(sb, sb.saveCheckpoint = { file, text, state, staged: false });
    });
  }
  prepareRevert(sb: SBuf, frame: EditorFrame, grant: SourceGrant, target: Omit<ProjectedSave, 'client'>, coding?: EdFileCoding) {
    return sb.runFileOp(async () => {
      const { file, base, incarnation, buf } = target, state = sb.fileState, readOnly = sb.readOnly, saved = sb.savedVer;
      const check = () => {
        this.checkGrant(sb, grant);
        const path = this.auth.parseId(file);
        if (frame.closed || frame.client !== grant.client || sb.id !== buf || sb.file !== file || sb.incarnation !== incarnation ||
            sb.ver !== base || sb.savedVer !== saved || sb.fileState !== state || sb.readOnly !== readOnly ||
            sb.hold || sb.history.entries.get(base)?.pending || path.kind !== 'file' || path.real !== file)
          throw new ProtoError('stale_base', `${file}: revert target changed`);
      };
      check();
      const { disk } = this.readVisited(file, coding, state?.disk);
      if (!disk.revision?.entry || !disk.revision.content || !state?.disk.revision || state.disk.revision.parent !== disk.revision.parent)
        throw new ProtoError('refused_path', `${file}: cannot verify the visited file and parent directory`);
      const permit = randomId();
      sb.revertReviews.set(frame, { coding, disk, permit, check });
      return { permit, dirty: sb.modified };
    });
  }
  commitRevert(sb: SBuf, frame: EditorFrame, grant: SourceGrant, permit: string, coding?: EdFileCoding) {
    const review = sb.revertReviews.get(frame);
    if (!review || permit !== review.permit) throw new ProtoError('stale_base', 'No current revert receipt from this frame');
    sb.revertReviews.delete(frame);
    if (coding !== review.coding) throw new ProtoError('stale_base', 'Revert coding does not match the reviewed operation');
    review.check();
    return this.revert(sb, review.coding, grant, review);
  }
  /* Reload the file as one batch by disk (R6.23). A coding override decodes the bytes again, never
     transcodes the text in the buffer or writes the original. */
  revert(sb: SBuf, coding?: EdFileCoding, grant?: SourceGrant, review?: SaveReview): Promise<{ buf: string; ver: number; saved: true }> {
    return sb.runFileOp(async () => {
      // Reload publishes the disk's own bytes (also for read-only file visits), not caller-supplied text.
      if (grant) this.checkGrant(sb, grant);
      if (!sb.file) throw new ProtoError('bad_request', `${sb.id} visits no file`);
      if (typeof sb.readOnly === 'string' && sb.readOnly.startsWith(MIXED_MIGRATION)) throw new ProtoError('read_only', sb.readOnly);
      if (sb.saveCheckpoint && sb.journal?.failed) {
        await this.compact(sb);
        if (this.byJid.get(sb.jid) !== sb) throw new ProtoError('no_buffer', `${sb.id}: source was closed`);
        sb.checkJournal();
        if (grant) this.checkGrant(sb, grant);
      }
      review?.check();
      let r: TextFile;
      try { r = this.readVisited(sb.file, coding, sb.saveCheckpoint?.state.disk ?? sb.fileState!.disk); }
      catch (e) { throw new ProtoError(e.code || 'refused_path', e.message); }
      if (review && JSON.stringify(review.disk.revision) !== JSON.stringify(r.disk.revision)) {
        throw new ProtoError('stale_base', `${sb.file}: changed on disk since review; not reverted`);
      }
      await this.takeDisk(sb, r, r.text, sha256(r.text), undefined, { cid: grant?.client.cid });
      return { buf: sb.id, ver: sb.ver, saved: true };
    });
  }
  /* Make text NEW as one sequenced batch by BY (a line-then-character diff, R8.12). */
  async replaceText(sb: SBuf, newText: string, by: By, opts?: { plain?: boolean; sourceWrite?: true; undo?: UndoTag }): Promise<HistEntry | null> {
    const old = sb.text;
    if (old === newText) return null;
    const ops: Op[] = opts?.plain ? [[0, old, newText]] : diffOps(old, newText);
    const entry = opts?.sourceWrite ? this.seq.applySourceBatch(sb, ops, by) : this.seq.applyBatch(sb, ops, by, { undo: opts?.undo });
    await this.seq.commit(sb, entry, null, opts?.sourceWrite);
    return entry;
  }

  /* ---------- disk changes (R8.12–R8.14) ---------- */
  private async takeDisk(sb: SBuf, r: TextFile, text: string, hash: string, writeCoding: EdFileCoding | undefined, explicitRevert?: { cid?: string | null }): Promise<void> {
    const state = { disk: r.disk, writeCoding, explicitSaveThrough: sb.fileState?.explicitSaveThrough };
    const binary = r.disk.format.binary;
    // On a binary transition, clients and indexing hooks must see the format before the new text.
    const previous = sb.ed.fileFormat;
    if (binary && !previous?.binary) { sb.ed.fileFormat = r.disk.format; this.setDiskReadOnly(sb, r); }
    let loadedVer = sb.ver;
    /* Whoever asked for a revert may undo it, unless the text that comes back could not be written in the file's format,
       or waits for an explicit save and would be saved by itself. */
    const cid = !sb.requiresExplicitSave && globalThis.EdFileCodec.canTake(sb.text, previous ?? undefined, r.disk.format) ? explicitRevert?.cid : undefined;
    try {
      const replace = this.replaceText(sb, text, cid ? { ...DISK_BY, cid } : DISK_BY,
        { plain: binary || previous?.binary, undo: cid ? { g: 'revert-' + (sb.ver + 1) } : undefined });
      loadedVer = sb.ver;
      if (explicitRevert && sb.requiresExplicitSave) state.explicitSaveThrough = loadedVer;
      await Promise.all([replace, this.recordFileState(sb, state)]);
    } catch (e) {
      if (binary && !previous?.binary) { sb.ed.fileFormat = previous; if (sb.readOnly === BINARY_READ_ONLY) { sb.setReadOnly(false); this.markOutsideWriteRoots(sb); } }
      throw e;
    }
    sb.savedText = r.text; sb.savedHash = hash; sb.disk = r.disk.identity;
    if (text === r.text) sb.savedVer = loadedVer;
    this.setDiskReadOnly(sb, r);
    sb.setFileState(state);
    if (!sb.journal && !sb.readOnly) this.startJournal(sb);
    else if (sb.journal) this.writeSaved(sb);
    if (explicitRevert && (sb.saveCheckpoint || sb.saveNeedsRevert)) {
      fs.rmSync(jidPath(this.stateDir, sb.jid, SAVE_CHECKPOINT), { force: true });
      sb.saveCheckpoint = undefined; sb.saveNeedsRevert = false;
    }
    this.index.set(sb.indexEntry()); this.sendMeta(sb);
    sb.setDiskChanged(null);
    this.emit('saved', sb);
  }
  diskChanged(sb: SBuf, r: TextFile): void {
    sb.runFileOp(async () => {
      if (!this.byJid.has(sb.jid) || !sameDisk(sb.disk, r.disk.identity)) return;
      if (sb.saveNeedsRevert || sb.saveCheckpoint) return; // watchers cannot acknowledge a failed checkpoint
      if (sb.readOnly && sb.readOnly !== OUTSIDE_WRITE_ROOTS && sb.readOnly !== BINARY_READ_ONLY) return;
      const hash = sha256(r.text);
      const pendingCoding = sb.fileState!.writeCoding;
      const dirty = sb.modified;
      if (dirty) {
        const previous = sb.fileState!.disk;
        const differentFileOrCoding = previous.fileIdentity !== r.disk.fileIdentity || previous.revision?.content !== r.disk.revision?.content;
        if (!compatibleSaveAccess(previous.revision, r.disk.revision) || (hash === sb.savedHash && differentFileOrCoding)) {
          sb.conflictDisk = r.disk;
          sb.setDiskChanged('conflict');
          return;
        }
      }
      if (hash === sb.savedHash && r.disk.format.binary === sb.ed.fileFormat?.binary) {
        const state = { ...sb.fileState!, disk: r.disk };
        await this.recordFileState(sb, state);
        this.setDiskReadOnly(sb, r);
        this.updateFileState(sb, state);
        sb.setDiskChanged(null);
        return;
      }
      if (!dirty) {
        await this.takeDisk(sb, r, r.text, hash, undefined);
        this.log.info('disk', { buf: sb.id, change: 'reverted', ver: sb.ver });
        return;
      }
      const m = r.disk.format.binary ? { conflict: true as const } : merge3(sb.savedText, sb.text, r.text);
      if (m.conflict) {
        sb.conflictDisk = r.disk;
        this.setDiskReadOnly(sb, r); sb.setDiskChanged('conflict'); this.log.info('disk', { buf: sb.id, change: 'conflict' }); return;
      }
      await this.takeDisk(sb, r, m.text!, hash, pendingCoding);
      this.log.info('disk', { buf: sb.id, change: 'merged', ver: sb.ver });
    }).catch(e => this.log.error('disk', { buf: sb.id, error: e.message }));
  }

  /* Compare paths on edwind's machine without opening another editor buffer. */
  fileAlias(name: string, id: string): boolean {
    const file = this.live(id)?.file;
    if (!file) return false;
    try {
      const p = this.auth.parseId(name);
      if (p.kind === 'name') return false;
      this.auth.checkRead(p.real);
      this.auth.agent?.checkNamed(p.real);
      if (p.real === file) return true;
      const a = fs.statSync(p.real, { bigint: true }), b = fs.statSync(file, { bigint: true });
      return a.isFile() && a.dev === b.dev && a.ino === b.ino;
    } catch (e) {
      if (e instanceof PathError || e.code === 'ENOENT' || e.code === 'ENOTDIR') return false;
      throw e;
    }
  }

  /* ---------- the board's file opener ---------- */
  /* The id a frame would open the file ID (any id form of R6.1) under, and whether edwind would edit it, without
     loading it: {buf, readOnly}, readOnly false or the reason a frame would show. Throws ProtoError as open does
     (bad_id, refused_path, no_buffer, bad_request), so the board keeps the list of what edwind refuses here. */
  visitInfo(id: string): VisitInfo {
    const live = this.live(id);
    if (live) return { buf: live.id, readOnly: live.readOnly || false };
    let p: ParsedId;
    try { p = this.auth.parseId(id); } catch (e) { if (e instanceof PathError) throw new ProtoError(e.code, e.message); throw e; }
    if (p.kind === 'name') throw new ProtoError('bad_request', `${id} names no file`);
    const loaded = this.byFile(p.real);
    if (loaded) return { buf: loaded.id, readOnly: loaded.readOnly || false };
    try { this.auth.checkRead(p.real); this.auth.agent?.checkNamed(p.real); } catch (e) { throw new ProtoError('refused_path', e.message); }
    let st: fs.Stats;
    try { st = fs.statSync(p.real); } catch (e) { throw new ProtoError('no_buffer', `no file ${p.real}`); }
    if (!st.isFile()) throw new ProtoError('bad_request', `${p.real}: not a regular file`);
    if (st.size > BIG) throw new ProtoError('refused_path', `${p.real}: file exceeds the ${BIG >> 20} MiB read limit`);
    const buf = this.auth.idOf(p.real);
    try { this.auth.checkWrite(p.real); } catch (e) { return { buf, readOnly: 'outside the writable paths' }; }
    try {
      const r = this.readVisited(p.real);
      return { buf, readOnly: r.disk.format.binary ? BINARY_READ_ONLY : false };
    } catch (e) { if (e instanceof FileError || e instanceof PathError) throw new ProtoError(e.code, e.message); throw e; }
  }

  /* ---------- rename (R4.49, R6.1, R8.1, R8.8, §7 moved) ---------- */
  renameOperands(src: unknown, dst: unknown, exact: boolean) {
    const auth = this.auth;
    const real = realEntry;
    const srcAbs = lexicalPath(auth, src);
    let dstAbs = lexicalPath(auth, dst);
    if (srcAbs === path.parse(srcAbs).root) throw new ProtoError('bad_request', `cannot move ${srcAbs}`);
    if (!exact && fs.statSync(dstAbs, { throwIfNoEntry: false })?.isDirectory()) dstAbs = path.join(dstAbs, path.basename(srcAbs));
    if (auth.refused(dstAbs)) throw new ProtoError('refused_path', REFUSED_DST);
    const dstReal = real(dstAbs);
    if (auth.refused(dstReal)) throw new ProtoError('refused_path', REFUSED_DST);
    const srcReal = real(srcAbs);
    let st: fs.Stats;
    try { st = fs.lstatSync(srcReal); } catch (e) { throw new ProtoError('bad_request', osMessage(e)); }
    try { auth.checkWrite(srcReal); auth.checkWrite(dstReal); } catch (e) { throw new ProtoError('refused_path', e.message); }
    /* A root, or a source, may be a symlink (notesDir linked into a synced folder, configDir linked by home-manager):
       both spellings of each are compared, so neither the link nor its target moves. */
    for (const root of [auth.notesDir, auth.stateDir, auth.configDir]) {
      let r = root; try { r = canonicalFilePath(root); } catch (e) { /* not made yet */ }
      if ([root, r].some(x => under(x, srcReal) || under(x, srcAbs))) throw new ProtoError('refused_path', `${srcReal}: holds edwind's directory ${root}`);
    }
    /* edwind's journals, snapshots and image log are its own: nothing moves out of, into or inside stateDir. */
    if (auth.inState(srcReal) || auth.inState(dstReal)) throw new ProtoError('refused_path', `${auth.inState(srcReal) ? srcReal : dstReal}: inside edwind's state directory`);
    const dir = st.isDirectory();
    for (const sb of this.all()) if (sb.file && under(sb.file, srcReal)) {
      sb.checkJournal();
      if (sb.saveCheckpoint) throw new ProtoError('refused_path', `${sb.file}: reconcile the written file before renaming`);
    }
    if (dir && under(dstReal, srcReal)) throw new ProtoError('bad_request', 'cannot move a directory into itself');
    if (this.all().some(sb => sb.file && under(sb.file, dstReal))) throw new ProtoError('bad_request', 'destination exists');
    return { srcAbs, dstAbs, srcReal, dstReal, st, dir };
  }
  /* Rename the file or directory SRC to DST, or into DST when that is an existing directory, never replacing
     anything. Paths are absolute, ~/… or notesDir-relative. Both ends pass the file authority (R14.8; a source
     above a refused path moves it too, so it is refused), and edwind's own directories and everything above them
     stay where they are. Loaded buffers visiting the file, or files under the directory, keep their SBuf, jid and
     history and take the new id: an mv journal line each, a moved record kept 24 h, and moved{buf, to} to every
     attached client, who stays attached.
     Returns {ok, src, dst, from, to, dir?}: the expanded paths and the ids of both ends, so a caller holding ids of
     buffers that are not loaded can follow too. Throws ProtoError. */
  async rename(src: unknown, dst: unknown, listed?: unknown, exact = false): Promise<RenameResult> {
    const auth = this.auth, { srcAbs, dstAbs, srcReal, dstReal, st, dir } = this.renameOperands(src, dst, exact);
    const moveRevision = !dir ? movingSaveRevision(srcReal, this.byFile(srcReal)?.fileState?.disk.revision) : undefined;
    /* Node has no renameat2: the destination is claimed first (an exclusive create, or mkdir), so a name that
       appears meanwhile is never replaced, and the rename then replaces only the claim. */
    const pin = listed === undefined ? undefined : pinListed(srcReal, listed);
    try { if (dir) fs.mkdirSync(dstReal, 0o700); else fs.closeSync(fs.openSync(dstReal, 'wx', 0o600)); }
    catch (e) { pin?.close(); throw new ProtoError('bad_request', e.code === 'EEXIST' ? 'destination exists' : osMessage(e)); }
    try { pin?.recheck(); fs.renameSync(pin?.entry ?? srcReal, dstReal); }
    catch (e) { try { if (dir) fs.rmdirSync(dstReal); else fs.unlinkSync(dstReal); } catch (x) { /* gone */ } throw new ProtoError('bad_request', e.code === 'EXDEV' ? 'Cannot rename to another file system; copy it, then delete it' : osMessage(e)); }
    finally { pin?.close(); }
    fsyncDir(path.dirname(dstReal));
    if (path.dirname(srcReal) !== path.dirname(dstReal)) fsyncDir(path.dirname(srcReal));
    /* From here to the first await the buffers follow, so the watcher never sees their files missing (R8.15). */
    const from = auth.idOf(srcReal), to = auth.idOf(dstReal), at = Date.now();
    const moved: { sb: SBuf; was: { id: string; file: string } }[] = [];
    for (const sb of this.all()) {
      if (!sb.file || !under(sb.file, srcReal)) continue;
      const was = { id: sb.id, file: sb.file };
      const file = dstReal + sb.file.slice(srcReal.length), id = auth.idOf(file), name = path.basename(file);
      this.byId.delete(sb.id); sb.id = id; sb.file = file; sb.ed.file = file; this.byId.set(id, sb);
      if (sb.ed.name !== name) sb.ed.name = this.Ed.getBuffer(name) ? (globalThis as unknown as { L: Lisp }).L.call('generate-new-buffer-name', [name]) : name;
      sb.name = sb.ed.name;
      const previousMove = sb.pendingMove; sb.pendingMove = undefined;
      if (moveRevision && sb.fileState) {
        // The move is already visible. If unprovable, leave the old receipt in
        // place: the watcher or an explicit revert can reconcile, never a blind save.
        try {
          const revision = moveRevision(file);
          if (revision) {
            sb.pendingMove = { from: previousMove?.from ?? sb.fileState.disk.revision!, to: revision };
            sb.fileState = { ...sb.fileState, disk: { ...sb.fileState.disk, revision } };
          }
        } catch (e) { this.log.warn('rename', { buf: id, error: e.message }); }
      }
      /* sb.disk stays: a rename keeps the inode, mtime and size, so a write that landed just before it still
         differs from what edwind last saw, and the check moved() queues picks it up. */
      this.watcher.moved(sb, was.file);
      this.addMoved(was.id, id, at, false);
      this.index.set(sb.indexEntry());
      moved.push({ sb, was });
    }
    if (!st.isSymbolicLink()) this.addMoved(from, to, at, dir);
    /* The index names the new ids and files before the mv journal lines are durable (or when they fail), so a
       crash or a full disk here still reloads the buffers on the moved files (reloadOne). */
    try { this.index.write(); } catch (e) { this.log.error('rename', { index: e.code || e.message }); }
    for (const { sb, was } of moved) for (const c of sb.clients) c.send({ t: 'moved', buf: was.id, to: sb.id });
    this.emit('renamed', srcReal, dstReal);
    this.log.info('rename', { src: srcReal, dst: dstReal, buffers: moved.length });
    await Promise.all(moved.map(({ sb }) => {
      if (!sb.journal) return;
      const move = sb.journal.append({ t: 'mv', id: sb.id, file: sb.file, name: sb.name, at });
      const pending = sb.pendingMove;
      const state = pending && sb.journal.append({ t: 'file-format', state: sb.fileState! });
      return Promise.all([move, state]).then(() => {
        if (pending && sb.pendingMove === pending) { sb.pendingMove = undefined; this.index.set(sb.indexEntry()); }
      }, e => this.log.error('rename', { buf: sb.id, journal: e.code || e.message }));
    }));
    return { ok: true, src: srcAbs, dst: dstAbs, from, to, ...(dir ? { dir: true } : {}) };
  }
  addMoved(from: string, to: string, at: number, dir: boolean): void {
    if (from === to) return;
    this.moved.delete(to);   // a record from the new id would send its opens away from the file now there
    this.moved.set(from, { to, at, dir });
    this.pruneMoved();
    this.index.schedule();
  }
  pruneMoved(): void { const now = Date.now(); for (const [k, m] of this.moved) if (now - m.at >= MOVED_TTL_MS) this.moved.delete(k); }
  /* Where ID went, following moved records younger than 24 h; null when it did not move. A directory's record
     sends on only ids of files that went with it: nothing is at the old directory again, and the file is at the
     new place. A new note under the old name (the directory made again, or not) stays where it was asked for. */
  movedTo(id: unknown): string | null {
    if (typeof id !== 'string' || !this.moved.size) return null;
    const now = Date.now(), seen = new Set([id]);
    let cur = id, viaDir = false;
    for (;;) {
      let next: string | null = null;
      const m = this.moved.get(cur);
      if (m && now - m.at < MOVED_TTL_MS) next = m.to;
      else for (const [from, d] of this.moved) if (d.dir && now - d.at < MOVED_TTL_MS && cur.startsWith(from + '/') && !this.fileExists(from)) { next = d.to + cur.slice(from.length); viaDir = true; break; }
      if (next === null || seen.has(next)) break;
      seen.add(next); cur = next;
    }
    if (viaDir && !this.fileExists(cur)) return null;
    return cur === id ? null : cur;
  }
  fileExists(id: string): boolean { try { const p = this.auth.parseId(id); return p.kind === 'file' && p.exists; } catch (e) { return false; } }

  /* ---------- journal compaction (R8.5) ---------- */
  compact(sb: SBuf, recover = true): Promise<void> {
    if (this.stopping) return Promise.resolve();
    const current = this.compacting.get(sb);
    if (current) { current.recover ||= recover; return current.done; }
    // Deduplicate saves and automatic attempts on the same buffer, and stage only one buffer at once.
    const job: CompactionJob = {
      recover,
      done: this.compactionQueue.then(async () => {
        if (this.stopping) return;
        await nextTurn();
        await this.compactNow(sb, job);
      })
        .finally(() => { this.compacting.delete(sb); }),
    };
    this.compacting.set(sb, job);
    this.compactionQueue = job.done.catch(() => { /* the caller reports the error */ });
    return job.done;
  }

  /* A buffer without a file has no save that would recover its journal: write a new one as soon as the disk takes it.
     The refused edits were rolled back; none of them comes back here. */
  recoverJournal(sb: SBuf): void {
    if (sb.file) return;
    setTimeout(() => {
      if (sb.file || this.stopping || this.byJid.get(sb.jid) !== sb) return;
      this.compact(sb).catch(e => this.log.warn('journal', { buf: sb.id, error: e.code || e.message }))
        .then(() => { if (sb.journal?.failed && !(sb.journal.failed instanceof JournalRecovery)) this.recoverJournal(sb); });
    }, RETRY_MS).unref();
  }

  private async compactNow(sb: SBuf, job: CompactionJob): Promise<void> {
    const journal = sb.journal;
    if (!journal || !sb.history.available || (journal.failed && !job.recover)) return;
    if (typeof sb.readOnly === 'string' && (sb.readOnly.startsWith('journal replay failed:') || sb.readOnly.startsWith(MIXED_MIGRATION))) return;
    const live = () => !this.stopping && !journal.closed && !(journal.failed instanceof JournalRecovery) && sb.journal === journal && this.byJid.get(sb.jid) === sb;
    if (!live()) return;
    const cut = [...sb.cut];
    // No drain is needed: the retained base is durable and journal.bytes stops at a synced line
    // boundary. The pending group stays with its writer throughout compaction.
    const base = sb.history.oldest;
    const through = journal.bytes, prefixLines = journal.lines;
    const snap = jidPath(this.stateDir, sb.jid, '.snap'), next = jidPath(this.stateDir, sb.jid, SNAP_NEW);
    const dir = path.dirname(snap), snapshot = path.join(dir, '.snap.compact'), staged = path.join(dir, '.jsonl.compact');
    try {
      const prepared = await stageCompaction({
        source: journal.file, through, snapshot, stagedJournal: staged, nextSnapshot: next,
        header: { t: 'hdr', format: FORMAT, jid: sb.jid, id: sb.id, name: sb.name, file: sb.file, mode: sb.ed.mode, base,
          lastGuardedSaveVersion: sb.lastGuardedSaveVersion >= 0 ? sb.lastGuardedSaveVersion : undefined, cut: cut.length ? cut : undefined },
        // A head checkpoint can supersede the prefix's anchor record only if all of it is durable.
        anchors: !journal.pending.length && !sb.history.entries.get(sb.ver)?.pending ? anchorsRecord(sb) : undefined,
      }, sb.history.baseChunks()!);
      // Copy only durable appends that weren't in the prefix, including moves and anchor checkpoints.
      // If they keep outpacing asynchronous catch-up, leave the original journal intact.
      let copied = through;
      for (let attempts = 0; live() && copied < journal.bytes && attempts < 4; attempts++) {
        const end = journal.bytes;
        await appendCompactionTail(journal.file, staged, copied, end);
        copied = end;
      }
      if (!live() || (journal.failed && !job.recover)) return;
      if (copied !== journal.bytes) { journal.deferCompaction(); return; }

      // No awaits or tail writes past this point. Publish .snap.new first and keep the old .snap
      // until the journal rename is durable, so either journal always has its matching snapshot.
      if (prepared.promotePrevious && !promoteSnap(next, snap, this.log, sb.id)) return;
      fs.renameSync(snapshot, next);
      fsyncDir(dir);
      crashPoint('kill-compact-snap');
      journal.installCompaction(staged, prepared.bytes + copied - through, prepared.lines + journal.lines - prefixLines);
      fsyncDir(dir);
      crashPoint('kill-compact-journal');
      promoteSnap(next, snap, this.log, sb.id);
      if (job.recover && typeof sb.readOnly === 'string' && sb.readOnly.startsWith('journal write failed:')) sb.setReadOnly(false);
      this.index.set(sb.indexEntry());
    } catch (e) {
      if (live()) {
        if (!job.recover) journal.deferCompaction();
        throw e;
      }
    } finally {
      await Promise.allSettled([fs.promises.rm(snapshot, { force: true }), fs.promises.rm(staged, { force: true })]);
    }
  }

  /* ---------- kill (R6.3) ---------- */
  kill(sb: SBuf): void {
    sb.checkJournal();
    if (this.Ed.bufferLive(sb.ed)) this.Ed.closeServerBuffer(sb.ed);
    else { if (this.hooks.beforeKill) this.hooks.beforeKill(sb); this.forget(sb); }
  }
  /* The Edwin buffer is gone: tell the clients, drop the journal. */
  forget(sb: SBuf): void {
    for (const c of sb.clients) { c.send({ t: 'killed', buf: sb.id }); this.close(c, sb); }
    if (sb.autosave) clearTimeout(sb.autosave);
    if (sb.journal) { sb.journal.close(); for (const ext of ['.jsonl', '.snap', SNAP_NEW, '.saved', MIXED_SAVED, SAVE_CHECKPOINT]) { try { fs.unlinkSync(jidPath(this.stateDir, sb.jid, ext)); } catch (e) { /* gone */ } } }
    this.byId.delete(sb.id); this.byJid.delete(sb.jid); this.index.delete(sb.jid);
    if (this.byEd.get(sb.ed) === sb) this.byEd.delete(sb.ed);
    if (sb.serverEdit) { for (const w of sb.serverEdit.waiters) w(sb.serverEdit.saved ? 0 : 1); sb.serverEdit = null; }
    if (this.hooks.killed) this.hooks.killed(sb);
    this.emit('killed', sb);
    this.log.info('kill', { buf: sb.id });
  }

  /* ---------- buffer-list (§13.1) ---------- */
  list(): BufferListEntry[] {
    return this.all().map(sb => ({ id: sb.id, name: sb.name, mode: sb.ed.mode, modified: sb.modified, readOnly: sb.readOnly, ver: sb.ver, file: sb.file, writers: sb.attached() }));
  }

  /* ---------- undo (R6.19–R6.21) ---------- */
  /* Undo the newest group of SB matching PICK(batch); returns {ver, partial} or null. */
  async undoWhere(sb: SBuf, pick: (b: HistEntry) => unknown, by: By, cid: string | null, grant: SourceGrant): Promise<UndoResult | null> {
    if (sb.hold) this.seq.flushHold?.(sb);
    const entries = sb.history.entries;
    const undone = new Set<string>();
    for (const b of entries.values()) if (b.undo?.of !== undefined) {
      const cid = b.undo.ofCid === undefined ? b.cid : b.undo.ofCid;
      undone.add(`${cid}:${b.undo.of}`);
    }
    let g: HistEntry | undefined;
    for (let ver = sb.ver; ver > sb.history.oldest.ver; ver--) {
      const b = entries.get(ver)!;
      if (b.undo && b.undo.of === undefined && pick(b) && !undone.has(`${b.cid}:${b.undo.g}`)) { g = b; break; }
    }
    if (!g) return null;
    const r = this.seq.undoOps(sb, { cid: g.cid, g: g.undo!.g });
    if (!r) return null;
    /* The undo batch names the group and its writer (undo.ofCid), so the pair cancels in later undo
       computations whoever asked for it. */
    const entry = this.seq.applySourceBatch(sb, r.ops, by, { cid, undo: { g: 'undo-' + sb.ver + '-' + randomId(4), of: g.undo!.g, ofCid: g.cid } }, grant);
    await this.seq.commit(sb, entry, null);
    return { ver: entry.ver, partial: r.partial, empty: !r.ops.length, of: g.undo!.g, by: g.by };
  }

  async shutdown(): Promise<void> {
    this.watcher.close();
    this.stopping = true;
    for (const sb of this.all()) if (sb.autosave) { clearTimeout(sb.autosave); sb.autosave = null; }
    await Promise.all(this.all().map(sb => sb.drainFileOps()));
    this.syncHandles.close();
    await this.compactionQueue;
    for (const sb of this.all()) if (sb.journal) { await sb.journal.drain(); sb.journal.close(); }
    try { this.index.write(); } finally { this.writer?.close(); this.writer = undefined; }
  }
}
