// Standalone files have an ordered journal in addition to the editor's session-local undo tree.
import { diffOps } from '../../src/disk-merge.mts';
import { RetainedHistory } from '../../src/retained-history.mts';
import type { HistoryBatch, HistoryStamp } from '../../src/retained-history.mts';

const MAX_TEXT = 1024 * 1024; // UTF-16 units, for both the base snapshot and the live text.
const MAX_DELTAS = 2 * 1024 * 1024;
const MAX_BATCHES = 1024, MAX_FILES = 64;
const MAX_RECORD = 13 * 1024 * 1024, MAX_STORE = 64 * 1024 * 1024;
const FLUSH_MS = 250;
const JOURNAL_NAME = /^[a-f0-9]{64}\.json$/;
const validWriter = (value: unknown): value is string => typeof value === 'string' &&
  (/^[a-z][a-z0-9-]{0,63}$/.test(value) || /^agent:[^\p{C}\u2028\u2029]{1,128}$/u.test(value));
const writerLabel = (by: unknown): string => typeof by !== 'string' ? 'unknown writer' : by.startsWith('agent:') ? by.slice(6) : by;
const int = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);
const timestamp = (value: unknown): value is number => int(value) && Math.abs(value) <= 8.64e15;
const obj = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const units = (del: string, ins: string) => 32 + 2 * (del.length + ins.length);
const writerOf = (origin: unknown) => validWriter(origin) && origin !== 'history-undo' ? origin : 'local';
const turn = () => new Promise<void>(resolve => setTimeout(resolve, 0));
const lost = () => new Error('That version is no longer in the retained buffer history');
const stale = () => new Error('The buffer changed since the history preview; inspect it again before restoring');

type Of = [writer: string, version: number];
type Batch = HistoryBatch<string> & { cid: string; undo: { g: number; of?: number; ofCid?: string } };
type Base = HistoryStamp<string> & { ver: number; text: string };
type Pending = { by: string; at: number; ops: EdAppliedOp[]; bytes: number; of?: Of };
interface Tracked {
  file: string;
  path: string;
  name: string;
  incarnation: string;
  stamp: string | null;
  durable: boolean;
  ver: number;
  editorVer: number;
  history: RetainedHistory<string, Batch>;
  writers: Map<string, number[]>;
  head: Rope;
  pending?: Pending;
  undoing?: Of;
}

function startHistory(base: Base) {
  const history = new RetainedHistory<string, Batch>(lost, turn);
  history.start(base.ver, base.text, { at: base.at, by: base.by });
  return history;
}

function append(s: Tracked, p: Pending) {
  const g = ++s.ver, { at, by, bytes, ops, of } = p;
  const undo = of ? { g, ofCid: of[0], of: of[1] } : { g };
  const history = s.history;
  history.push({ ver: g, at, by, bytes, ops, cid: by, undo }, s.head);
  let versions = s.writers.get(by);
  if (!versions) s.writers.set(by, versions = []);
  versions.push(g);
  while (history.entries.size > MAX_BATCHES || history.bytes > MAX_DELTAS) {
    const old = history.oldest;
    if (old.by !== null) {
      const retained = s.writers.get(old.by)!;
      retained.shift();
      if (!retained.length) s.writers.delete(old.by);
    }
    history.drop(history.entries.get(old.ver + 1)!);
  }
}

// A saved sidecar is independent of the file; replay validates the chain before any part is used.
function load(s: Tracked, text: string) {
  const rec: unknown = JSON.parse(text), invalid = () => new Error('invalid local history record');
  if (!obj(rec) || rec.format !== 1 || rec.file !== s.file || typeof rec.incarnation !== 'string' ||
      !/^[0-9a-f-]{36}$/.test(rec.incarnation) || !obj(rec.base) || !Array.isArray(rec.batches) || rec.batches.length > MAX_BATCHES) throw invalid();
  const { ver, at, by, text: base } = rec.base;
  if (!int(ver) || ver < 0 || ver > Number.MAX_SAFE_INTEGER - MAX_BATCHES || at !== null && !timestamp(at) ||
      by !== null && !validWriter(by) || typeof base !== 'string' || base.length > MAX_TEXT) throw invalid();
  s.incarnation = rec.incarnation; s.ver = ver;
  s.history = startHistory({ ver, at, by, text: base }); s.head = new globalThis.Rope(base);
  s.writers.clear(); if (by !== null) s.writers.set(by, [ver]);
  for (const raw of rec.batches as unknown[]) {
    if (!obj(raw) || !timestamp(raw.at) || !validWriter(raw.by) || !Array.isArray(raw.ops)) throw invalid();
    const of = raw.of;
    if (of !== undefined && (!Array.isArray(of) || of.length !== 2 || !validWriter(of[0]) || !int(of[1]) || of[1] < 1 || of[1] > s.ver)) throw invalid();
    let bytes = 64;
    for (const op of raw.ops as unknown[]) {
      if (!Array.isArray(op) || op.length !== 3) throw invalid();
      const [pos, del, ins] = op;
      if (!int(pos) || pos < 0 || typeof del !== 'string' || typeof ins !== 'string' ||
          pos + del.length > s.head.length || s.head.slice(pos, pos + del.length) !== del) throw invalid();
      bytes += units(del, ins);
      if (s.history.bytes + bytes > MAX_DELTAS || s.head.length - del.length + ins.length > MAX_TEXT + MAX_DELTAS / 2) throw invalid();
      s.head.splice(pos, del.length, ins);
    }
    if (s.history.bytes + bytes > MAX_DELTAS || s.head.length > MAX_TEXT) throw invalid();
    append(s, { at: raw.at, by: raw.by, ops: raw.ops as EdAppliedOp[], bytes, of: of as Of | undefined });
  }
}

export function installStandaloneHistory(protectedPath: (file: string) => boolean) {
  const { Ed, L, EdNativeHost: H, __n: N } = globalThis, { E, hooks } = Ed;
  const root = H.join(H.STATE_DIR, 'file-history'), lock = H.join(root, 'write.lock');
  const tracked = new WeakMap<EdBuffer, Tracked>(), changed = new Set<Tracked>(), staged = new Set<Tracked>();
  // Only the most recently flushed base is retained. start()/drop() replace oldest on
  // load or compaction; ordinary edits change the batches, never this header.
  let header: { file: string; incarnation: string; oldest: Tracked['history']['oldest']; bytes: Uint8Array } | undefined;
  let timer: number | undefined;
  const fail = (message: string): never => L.signal('user-error', message);
  const enabled = () => !Ed.host.private && L.truthy(L.get('local-history-enabled'));
  const eligible = (b: EdBuffer) => b.file && !b.shared && !b.directory && !b.fileFormat?.binary && !hooks.remoteFiles?.isPath(b.file);
  const fileKey = (file: string) => H.truename(file);
  const localRename = (s: Tracked, b: EdBuffer) => s.name !== b.file;
  const unavailable = () => new Error('This buffer has no retained local file history');

  function warn(s: Tracked, e: unknown) {
    if (header?.file === s.file) header = undefined;
    s.durable = false;
    console.warn('local-history', { error: Ed.errorText(e) });
  }

  function schedule() {
    timer ??= setTimeout(saveAll, FLUSH_MS);
  }

  function commit(s: Tracked, p: Pending) {
    append(s, p);
    if (s.durable) { changed.add(s); schedule(); }
  }

  function drain(s: Tracked) {
    const pending = s.pending;
    if (!pending) return;
    staged.delete(s); s.pending = undefined;
    commit(s, pending);
  }

  function splice(s: Tracked, p: Pending, op: EdAppliedOp) {
    const [pos, del, ins] = op;
    p.bytes += units(del, ins); p.ops.push(op);
    s.head.splice(pos, del.length, ins);
  }

  function replace(s: Tracked, b: EdBuffer, by: string) {
    drain(s);
    const text = b.text;
    s.editorVer = b.ver;
    const ops = diffOps(s.head.toString(), text);
    if (!ops.length) return;
    let bytes = 64;
    for (const [, del, ins] of ops) bytes += units(del, ins);
    s.head = new globalThis.Rope(text);
    commit(s, { at: Date.now(), by, bytes, ops });
  }

  function note(s: Tracked, entry: EdLogEntry) {
    const by = writerOf(entry.o), of = entry.o === 'history-undo' ? s.undoing : undefined;
    if (s.pending && (s.pending.by !== by || s.pending.of !== of)) drain(s);
    if (!s.pending) {
      s.pending = { at: Date.now(), by, ops: [], bytes: 64, of };
      staged.add(s); schedule(); // Tree checkout publishes edits without calling the applied hook.
    }
    splice(s, s.pending, [entry.pos, entry.del, entry.ins]);
    s.editorVer = entry.v;
  }

  function observed(b: EdBuffer, entry: EdLogEntry | null) {
    const s = tracked.get(b);
    if (!s || !enabled() || !eligible(b) || localRename(s, b) || s.editorVer === b.ver || b.rope.length > MAX_TEXT) return;
    if (entry?.v === s.editorVer + 1) { note(s, entry); return; }
    // Workspace edits notify once for the whole batch; a disk snapshot instead clears the log.
    const start = b.log.length - (b.ver - s.editorVer);
    if (start >= 0 && b.log[start]?.v === s.editorVer + 1) {
      let end = start;
      while (end < b.log.length && b.log[end].len <= MAX_TEXT) end++;
      if (end === b.log.length) {
        for (let i = start; i < end; i++) note(s, b.log[i]);
        return;
      }
    }
    replace(s, b, entry ? writerOf(entry.o) : 'disk');
  }

  function open(b: EdBuffer, name: string) {
    const previous = tracked.get(b);
    if (previous?.name === name) { observed(b, null); return; }
    if (previous) drain(previous);
    const file = fileKey(name);
    if (protectedPath(file)) { tracked.delete(b); return; }
    const path = H.join(root, `${N.aiSha256(JSON.stringify(file))}.json`), text = b.text;
    const base = { ver: 0, at: Date.now(), by: null, text };
    const fresh = (): Tracked => ({ file, path, name, stamp: null, durable: true, incarnation: crypto.randomUUID(),
      editorVer: b.ver, ver: 0, history: startHistory(base), writers: new Map(), head: new globalThis.Rope(text) });
    let s = fresh();
    try {
      const stamp = N.fileStamp(path);
      if (stamp === null && N.pathAbsent(path)) { changed.add(s); schedule(); }
      else {
        const bytes = N.readRegularFileBytes(path, MAX_RECORD), saved = bytes && N.decodeUtf8(bytes);
        if (stamp === null || saved === null) throw new Error('cannot read local history record');
        load(s, saved); s.stamp = stamp;
        // Never install journal text in a newly opened buffer. Its current disk text starts a new
        // version when it differs (e.g. another program saved it or a draft was discarded).
        replace(s, b, 'disk');
      }
    } catch (e) { s = fresh(); warn(s, e); }
    tracked.set(b, s);
  }

  function save(s: Tracked) {
    const stamp = N.fileStamp(s.path);
    if (stamp !== s.stamp && (stamp !== null || !N.pathAbsent(s.path))) throw new Error('local history was advanced by another editor');
    if (N.lstat(s.path)?.kind !== 'file' && !N.pathAbsent(s.path)) throw new Error('local history record must be a regular file');
    const batch = [...s.history.entries.values()].map(({ at, by, ops, undo }) => ({ at, by, ops,
      ...(undo.of === undefined ? {} : { of: [undo.ofCid, undo.of] }) }));
    const oldest = s.history.oldest;
    if (header?.oldest !== oldest || header.file !== s.file || header.incarnation !== s.incarnation) {
      const base = { ...oldest, text: s.history.baseChunks()!.join('') };
      const record = JSON.stringify({ format: 1, file: s.file, incarnation: s.incarnation, base });
      header = { file: s.file, incarnation: s.incarnation, oldest, bytes: N.encodeUtf8(record.slice(0, -1) + ',"batches":') };
    }
    // Both pieces are published under the lease. The native returns the header's backing store.
    header.bytes = N.writeHistoryRecord(s.path, header.bytes, JSON.stringify(batch) + '}');
    s.stamp = N.fileStamp(s.path);
  }

  function prune() {
    const files = [];
    let size = 0;
    for (const [name, dir] of N.readDir(root)) if (!dir && JOURNAL_NAME.test(name)) {
      const path = H.join(root, name), stat = N.lstat(path);
      if (stat?.kind === 'file') { files.push({ path, size: stat.size, mtime: stat.mtime }); size += stat.size; }
    }
    if (size <= MAX_STORE && files.length <= MAX_FILES) return;
    files.sort((a, b) => a.mtime - b.mtime || (a.path < b.path ? -1 : 1));
    for (let i = 0; size > MAX_STORE || files.length - i > MAX_FILES; i++) {
      N.remove(files[i].path); size -= files[i].size;
    }
  }

  function saveAll() {
    clearTimeout(timer); timer = undefined;
    for (const s of staged) drain(s);
    // Draining may have scheduled another checkpoint; this one already has the work.
    clearTimeout(timer); timer = undefined;
    if (!enabled()) { changed.clear(); header = undefined; return; }
    if (!changed.size) return;
    let lease: number | null = null;
    try {
      N.mkdirs(root, 0o700);
      if (N.lstat(root)?.kind !== 'dir') throw new Error('local history directory is not a local directory');
      lease = N.tryStateLock(lock, true);
      if (lease === null) { schedule(); return; }
      for (const s of changed) {
        try { save(s); } catch (e) { warn(s, e); }
        changed.delete(s);
      }
      prune();
    } catch (e) {
      for (const s of changed) warn(s, e);
      changed.clear();
      console.warn('local-history', { error: Ed.errorText(e) });
    } finally { if (lease !== null) N.releaseStateLock(lease); }
  }

  function current(b: EdBuffer, s: Tracked) {
    if (!E.buffers.includes(b) || tracked.get(b) !== s || !enabled() || !eligible(b) || localRename(s, b) || b.rope.length > MAX_TEXT) throw unavailable();
    observed(b, null); drain(s);
  }

  function edit(b: EdBuffer, apply: () => void) {
    Ed.checkRO(b);
    Ed.flushPendingUndo(b);
    const before = Ed.snap(b);
    try { apply(); }
    finally {
      if (b.ver !== before.ver) { b.modified = true; Ed.recordUndo(b, before, false); }
    }
  }

  function undo(s: Tracked, b: EdBuffer, writer: string) {
    current(b, s);
    Ed.checkRO(b);
    const undone = new Set<number>(), entries = s.history.entries;
    let group: Batch | undefined;
    for (let ver = s.ver; ver > s.history.oldest.ver; ver--) {
      const e = entries.get(ver)!;
      if (e.undo.of !== undefined) undone.add(e.undo.of);
      else if (e.by === writer && !undone.has(ver)) { group = e; break; }
    }
    if (!group) return null;
    const later = [];
    for (let v = group.ver; v <= s.ver; v++) later.push(entries.get(v)!);
    const OT = globalThis.EdOT, result = OT.undoOps({ cid: group.cid, g: group.undo.g }, later, b.rope);
    const ops = OT.toOps(result.op, b.rope), of: Of = [group.cid, group.ver];
    const before = s.ver;
    s.undoing = of;
    try { edit(b, () => { Ed.applyOps(b, ops, 'history-undo'); }); }
    finally { s.undoing = undefined; drain(s); }
    if (s.ver === before) commit(s, { by: 'local', at: Date.now(), ops: [], bytes: 64, of });
    return { version: s.ver, partial: result.partial };
  }

  function owner(b: EdBuffer): EdHistoryOwner | null {
    const s = tracked.get(b);
    if (!s || !enabled() || !eligible(b) || localRename(s, b) || b.rope.length > MAX_TEXT) return null;
    return {
      get title() { return s.durable ? 'Local History' : 'Local History (session only)'; },
      valid: () => tracked.get(b) === s && enabled() && !!eligible(b) && !localRename(s, b) && b.rope.length <= MAX_TEXT,
      writerLabel,
      writers() {
        current(b, s);
        return [...s.writers.keys()].sort();
      },
      async inspect({ version, offset = 0, time, writer }, cancel) {
        current(b, s);
        const latest = s.ver, { history, incarnation } = s, oldest = history.oldest.ver;
        let selected = time === undefined ? Math.max(oldest, Math.min(latest, (version ?? latest) + offset)) : history.atTime(time, latest);
        if (writer !== undefined) {
          const matches = s.writers.get(writer);
          if (!matches) throw new Error('That writer has no retained versions');
          const anchor = version ?? latest;
          let lo = 0, hi = matches.length;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (matches[mid] <= anchor) lo = mid + 1; else hi = mid;
          }
          selected = matches[Math.max(0, Math.min(matches.length - 1, Math.max(0, lo - 1) + offset))];
        }
        const check = () => { if (cancel?.cancelled) throw new Error('Journal inspection cancelled'); };
        check();
        const stamp = history.stamp(selected), text = await history.text(selected, latest, s.head, check);
        check(); current(b, s);
        if (s.ver !== latest || s.incarnation !== incarnation) throw stale();
        return { version: selected, latest, oldest, ...stamp, text, incarnation };
      },
      async restore(hit, cancel) {
        current(b, s);
        Ed.checkRO(b);
        if (s.ver !== hit.latest || s.incarnation !== hit.incarnation) throw stale();
        const check = () => { if (cancel?.cancelled) L.quit(true); };
        check();
        const editorVer = b.ver, text = await s.history.text(hit.version, hit.latest, s.head, check);
        current(b, s);
        check();
        if (s.ver !== hit.latest || b.ver !== editorVer || b.restriction || b.excerpt || b.excerptList) throw stale();
        edit(b, () => { Ed.applyLineDiff(b, text, 'local'); });
      },
      undoWriter(writer, preview) {
        current(b, s);
        if (preview && (preview.latest !== s.ver || preview.incarnation !== s.incarnation || preview.by !== writer ||
            b.restriction || b.excerpt || b.excerptList)) throw stale();
        return undo(s, b, writer);
      },
    };
  }

  L.defvar('local-history-enabled', true, 'Keep a bounded retained edit history of local files in standalone Edwin.');
  L.CMD('undo-writer', async () => {
    const writers = owner(E.current)?.writers?.() ?? [];
    if (!writers.length) return fail('No recorded writers in this buffer');
    return [await Ed.readMini('Undo writer: ', '', () => writers)];
  }, 'WRITER', 'Undo the newest retained edit group by WRITER, keeping later edits by other writers where possible.', ([writer]: SchemeValue[]) => {
    const journal = owner(E.current);
    if (!journal?.undoWriter) return fail('This buffer has no retained local file history');
    if (!validWriter(writer)) return fail('Choose a recorded writer');
    const result = journal.undoWriter(writer);
    Ed.message(result ? `Undo ${writerLabel(writer)}${result.partial ? ' (partial)' : ''}` : 'No further undo information for that writer');
    return false;
  });
  L.put(L.intern('undo-writer'), 'evil-repeat', L.intern('abort'));
  hooks.retainedHistory = owner;
  const { visited, wrote, edited, applied, bufferKilled } = hooks;
  hooks.visited = (b, name, fresh) => {
    visited?.(b, name, fresh);
    if (enabled() && eligible(b) && b.rope.length <= MAX_TEXT) open(b, b.file!);
  };
  hooks.wrote = (b, name) => {
    wrote?.(b, name);
    if (enabled() && eligible(b) && b.rope.length <= MAX_TEXT) open(b, b.file!);
    saveAll();
  };
  hooks.edited = (b, entry, batch) => { edited?.(b, entry, batch); observed(b, entry); };
  hooks.applied = (b, ops, origin) => {
    applied?.(b, ops, origin);
    const s = tracked.get(b);
    if (s && !s.undoing) drain(s);
  };
  hooks.bufferKilled = b => {
    const s = tracked.get(b);
    tracked.delete(b);
    if (s) { drain(s); if (changed.has(s)) saveAll(); }
    if (s && header?.file === s.file) header = undefined;
    bufferKilled?.(b);
  };
  Ed.host.onSuspend?.(saveAll);
}
