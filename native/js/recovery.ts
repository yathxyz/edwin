/* Each buffer with unsaved edits to a local file has one record: a line with the whole text, replaced
   atomically, and for a big text a line for each later checkpoint with the edits since the one
   before. A session's lock prevents another Edwin from offering a live buffer as a crash recovery. */
interface NativeRecovery {
  offer(): Promise<number>;
  start(files?: readonly string[]): Promise<void>;
  flush(): void;
  close(): void;
}
declare var EdNativeRecovery: NativeRecovery | undefined;

(function () {
'use strict';
const { Ed, L, EdNativeHost: H, __n: N } = globalThis;
const root = H.join(H.STATE_DIR, 'recovery');
const INTERVAL = 200;
const MAX_RECORD_BYTES = 128 * 1024 * 1024;
// From this length on a checkpoint appends the edits: copying the text would hold up the keys.
const APPEND_FROM = 64 * 1024;
const SESSION = '[a-f0-9-]{36}';
const lockName = new RegExp(`^(${SESSION})\\.lock$`);
const journalName = new RegExp(`^(${SESSION})-[a-f0-9]{64}\\.json$`);
type FileBase = { file: string; stamp: string | null };
type Journal = FileBase & { v: 1; text: string; format?: EdFileFormat };
type Edits = { edits: [pos: number, del: number, ins: string][]; length: number };
type Draft = FileBase & { path: string; ver: number; appended: number; format: EdFileFormat | undefined };
const bases = new WeakMap<EdBuffer, FileBase>();
const drafts = new Map<EdBuffer, Draft>();
// A pending burst gets at most one extra interval, and only for the exact revision being saved.
const pending = new Map<EdBuffer, boolean>();
const writing = new WeakMap<EdBuffer, Set<() => boolean>>();
let owner: { id: string; lock: number } | null = null;
let timer: number | undefined, offering = false, lastError = '';
/* NAME by its true name, that of its directory when the file itself is gone. */
function trueFile(name: string) {
  const file = H.truename(name), dir = H.dirname(file);
  return H.join(H.truename(dir), file.slice(dir.length).replace(/^\//, ''));
}
/* The file of each record that another session left; such a record does not change. */
const leftFor = new Map<string, string>();
/* Records asked about at the start or at a visit: that is done once, while recover-unsaved-edits always asks. */
const asked = new Set<string>();
let started = false, toldOthers = false;
/* Buffers visited while no window showed them: they are asked about when one does. */
const unseen = new WeakSet<EdBuffer>();

function report(error: unknown) {
  const message = Ed.errorText(error);
  if (message === lastError) return;
  lastError = message;
  Ed.message(`Edit recovery: ${message}`);
  Ed.scheduleRender();
}

function enabled() { return !Ed.host.private && L.truthy(L.get('local-recovery-enabled')); }
function fileOf(b: EdBuffer) {
  return b.file && !b.shared && !b.directory && !b.fileFormat?.binary && !Ed.hooks.remoteFiles?.isPath(b.file) ? b.file : null;
}

function dropPending(b: EdBuffer) {
  pending.delete(b);
  if (!pending.size && timer !== undefined) { clearTimeout(timer); timer = undefined; }
}

function forget(b: EdBuffer) {
  dropPending(b);
  const draft = drafts.get(b);
  if (draft) {
    N.remove(draft.path);
    drafts.delete(b);
  }
}

function initOwner() {
  if (owner) return owner;
  N.mkdirs(root, 0o700);
  if (N.lstat(root)?.kind !== 'dir') throw new Error('recovery directory is not a local directory');
  const id = crypto.randomUUID(), lock = N.tryStateLock(H.join(root, `${id}.lock`), true);
  if (lock === null) throw new Error('could not lock the recovery session');
  return owner = { id, lock };
}

/* Append the edits since checkpoint PREV to its record. False when only a new copy of the text will do. */
function append(b: EdBuffer, prev: Draft) {
  const log = b.log, from = log.length - (b.ver - prev.ver);
  if (b.rope.length < APPEND_FROM || log[from]?.v !== prev.ver + 1 || log.at(-1)!.v !== b.ver) return false;
  const data: Edits = { edits: log.slice(from).map(e => [e.pos, e.del.length, e.ins]), length: b.rope.length };
  const line = JSON.stringify(data) + '\n', appended = prev.appended + line.length;
  if (appended > b.rope.length / 2) return false;
  try { N.appendPrivateState(prev.path, line); } catch { return false; }
  prev.appended = appended; prev.ver = b.ver;
  return true;
}

function snapshot(b: EdBuffer, base: FileBase) {
  const prev = drafts.get(b);
  const same = prev?.file === base.file && prev.stamp === base.stamp && prev.format === b.fileFormat;
  if (same && prev.ver === b.ver) return;
  if (b.rope.length > MAX_RECORD_BYTES / 6 - 1024) throw new Error(`${H.label(base.file)} is too large for recovery`);
  if (same && append(b, prev)) return;
  // A failed append can leave half a line, and a failed copy the new text: nothing may follow either.
  if (prev) prev.appended = Infinity;
  const session = initOwner();
  // Two buffers can have one file, by a link's name and its own.
  const key = `${base.file}\0${b.id}`;
  const path = prev?.file === base.file ? prev.path : H.join(root, `${session.id}-${N.aiSha256(JSON.stringify(key))}.json`);
  const data: Journal = { ...base, v: 1, text: b.text, format: b.fileFormat };
  N.writePrivateState(path, JSON.stringify(data) + '\n');
  drafts.set(b, { ...base, path, ver: b.ver, appended: 0, format: b.fileFormat });
  if (prev && prev.path !== path) N.remove(prev.path);
}

function persist(b: EdBuffer) {
  dropPending(b);
  try {
    let base = bases.get(b);
    // Undo can reach the old clean revision while a different one is being written.
    if (!Ed.lifecycleDirty(b) && !writing.has(b)) forget(b);
    else if (base && enabled()) {
      // A successful merge advanced the disk stamp; a conflict leaves it at the draft's original base.
      if (b.disk && b.disk.stamp !== base.stamp) {
        base = { file: base.file, stamp: b.disk.stamp };
        bases.set(b, base);
      }
      snapshot(b, base);
    }
  } catch (e) { report(e); }
}

function arm() {
  if (timer === undefined && pending.size) timer = setTimeout(() => checkpoint(true), INTERVAL);
}
function savingCurrent(b: EdBuffer) {
  const active = writing.get(b);
  if (active) for (const exact of active) if (exact()) return true;
  return false;
}
function checkpoint(allowSaveGrace = false) {
  clearTimeout(timer);
  timer = undefined;
  for (const [b, deferred] of pending) {
    if (allowSaveGrace && !deferred && savingCurrent(b)) pending.set(b, true);
    else persist(b);
  }
  arm();
}

function queue(b: EdBuffer) {
  if (!enabled() || (Ed.E.editOrigin === 'disk' && !b.modified && !drafts.has(b))) return;
  const base = bases.get(b);
  if (!base || (!drafts.has(b) && b.disk && b.disk.stamp !== base.stamp)) {
    const f = fileOf(b);
    if (!f) return;
    const file = H.truename(f);
    bases.set(b, { file, stamp: b.disk ? b.disk.stamp : N.fileStamp(file) });
  }
  if (!pending.has(b)) pending.set(b, false);
  arm();
}

function decode(path: string): Journal {
  // The text, half as many characters of edits, and the name.
  const bytes = Ed.host.files!.readRegularBytes!(path, MAX_RECORD_BYTES * 1.25 + (1 << 20));
  // A crash can cut the last line short; the lines before it were on disk already.
  const end = bytes ? bytes.lastIndexOf(10) : -1, content = bytes && EdFileCodec.decode(end < 0 ? bytes : bytes.subarray(0, end));
  if (!content || content.binary) throw new Error('unreadable edit recovery record');
  const [first, ...rest] = content.text.split('\n'), value = JSON.parse(first);
  if (!value || value.v !== 1 || typeof value.file !== 'string' || !value.file || value.file.includes('\0') ||
      H.resolve(value.file) !== value.file || Ed.hooks.remoteFiles?.isPath(value.file) ||
      (value.stamp !== null && typeof value.stamp !== 'string') || typeof value.text !== 'string' ||
      value.format !== undefined && (!['utf-8', 'utf-16le', 'utf-16be', 'latin-1'].includes(value.format?.encoding) ||
        typeof value.format.bom !== 'boolean' || !['lf', 'crlf'].includes(value.format.eol) || value.format.binary !== false))
    throw new Error('invalid edit recovery record');
  if (rest.length) {
    const rope = new Rope(value.text);
    for (const line of rest) {
      const { edits, length }: Edits = JSON.parse(line);
      for (const [pos, del, ins] of edits) rope.splice(pos, del, ins);
      if (rope.length !== length) throw new Error('invalid edit recovery record');
    }
    value.text = rope.toString();
  }
  return value;
}

async function recover(journal: Journal) {
  const { file, stamp, text, format } = journal;
  let b = Ed.findLocalFile(file);
  const current = () => N.fileStamp(file) === stamp && (!b || !b.modified && !b.readOnly);
  if (current() && !b) {
    try { b = await Ed.openLocalFile(file, false); }
    catch (e) { if (L.isQuit(e)) throw e; }
  }
  // Text that is still what the file holds needs no recovery; the file can have changed under the buffer.
  const now = b?.fileFormat, sameFormat = !format || !!now && now.encoding === format.encoding && now.bom === format.bom && now.eol === format.eol;
  if (b && sameFormat && !b.modified && b.disk?.stamp === N.fileStamp(file) && b.rope.length === text.length && b.text === text) return;
  const separate = !b || !current() || !!b.fileFormat?.binary;
  if (separate) {
    const name = `*Recovered ${H.label(file)}*`;
    b = Ed.getBufferCreate(Ed.getBuffer(name) ? String(L.call('generate-new-buffer-name', [name])) : name);
    b.mode = Ed.modeFor(file);
  }
  if (!b) throw new Error(`could not recover ${H.label(file)}`);
  const base = { file, stamp };
  bases.set(b, base);
  if (!Ed.windowList().some(w => w.buffer === b)) Ed.setWindowBuffer(b);
  Ed.replaceText(b, 0, b.rope.length, text);
  if (format) b.fileFormat = format;
  b.pt = 0; b.modified = true;
  snapshot(b, base);
  dropPending(b);
  Ed.message(separate ? `Recovered ${H.label(file)} in a separate buffer; the visited file was not changed` : `Recovered unsaved edits for ${H.label(file)}`);
  Ed.scheduleRender();
}

/* Offer the records other sessions left. With FILES (true names) ask only about these, and once. */
async function offer(files?: readonly string[], quiet = files !== undefined) {
  if (offering || !enabled() || N.lstat(root)?.kind !== 'dir') return 0;
  offering = true;
  let recovered = 0, offered = false, others = false;
  try {
    const sessions = new Map<string, string[]>();
    for (const [name] of N.readDir(root)) {
      const match = lockName.exec(name) ?? journalName.exec(name);
      if (!match || match[1] === owner?.id) continue;
      let records = sessions.get(match[1]);
      if (!records) { records = []; sessions.set(match[1], records); }
      if (name.endsWith('.json')) records.push(name);
    }
    for (const [id, records] of sessions) {
      const lockPath = H.join(root, `${id}.lock`);
      const lock = N.tryStateLock(lockPath, false);
      if (lock === null) continue;
      let kept = records.length;
      try {
        for (const name of records.sort()) {
          const path = H.join(root, name);
          if (!N.lstat(path)) { kept--; continue; }
          if (quiet && asked.has(path)) continue;
          let file = '';
          const keep = () => { Ed.message(`Unsaved edits for ${H.label(file)} are kept; M-x recover-unsaved-edits asks again`); Ed.scheduleRender(); };
          try {
            if (files) {
              if (!leftFor.has(path)) {
                leftFor.set(path, ''); // an unreadable record is reported once
                leftFor.set(path, trueFile(decode(path).file));
              }
              if (!files.includes(leftFor.get(path)!)) { others = true; continue; }
            }
            const journal = decode(path);
            file = journal.file;
            offered = true;
            asked.add(path);
            if (!await Ed.yesOrNo(`Recover unsaved edits for ${H.label(file)}?`)) { keep(); continue; }
            await recover(journal);
            N.remove(path);
            kept--; recovered++;
          } catch (e) {
            if (L.isQuit(e)) { keep(); return recovered; }
            report(e);
          }
        }
      } finally {
        N.releaseStateLock(lock);
        if (kept === 0) N.remove(lockPath);
      }
    }
    if (!offered && !quiet) Ed.message('No unsaved edits to recover');
    if (others && !toldOthers) {
      toldOthers = true;
      Ed.message('An interrupted session left unsaved edits to other files: M-x recover-unsaved-edits');
      Ed.scheduleRender();
    }
  } catch (e) { report(e); }
  finally { offering = false; }
  return recovered;
}

L.defvar('local-recovery-enabled', true, 'Keep a durable snapshot of unsaved local file edits for crash recovery.');
L.CMD('recover-unsaved-edits', '', '', 'Offer to recover unsaved local file edits from an interrupted session.', () => offer());
const hooks = Ed.hooks;
const { edited, visited, wrote, bufferKilled: killed, logFloor, postCommand } = hooks;
hooks.localSavePending = (b, exact, result) => {
  let active = writing.get(b);
  if (!active) writing.set(b, active = new Set());
  active.add(exact);
  const settled = () => {
    active.delete(exact);
    if (!active.size) writing.delete(b);
    if (pending.get(b)) persist(b); // Failed write, or edits since submission: the timer already came due.
  };
  void result.then(settled, settled);
};
hooks.localWriteInPlace = (b, name, stamp) => {
  if (!enabled() || b.shared || b.directory || !Ed.bufferLive(b)) return;
  dropPending(b);
  const base = { file: H.truename(name), stamp };
  bases.set(b, base);
  try { snapshot(b, base); } catch (e) { report(e); }
};
hooks.edited = (b, entry, batch) => { edited?.(b, entry, batch); queue(b); };
hooks.visited = (b, name, fresh) => {
  visited?.(b, name, fresh);
  if (!enabled() || !fileOf(b)) return;
  if (fresh) {
    const file = H.truename(name);
    bases.set(b, { file, stamp: b.disk ? b.disk.stamp : N.fileStamp(file) });
  }
  if (started) Ed.deferCommand(async () => {
    if (Ed.windowList().some(w => w.buffer === b)) await offer([trueFile(name)]); else unseen.add(b);
  });
};
hooks.postCommand = (def, b, failed) => {
  postCommand?.(def, b, failed);
  for (const { buffer } of Ed.windowList()) if (unseen.delete(buffer) && fileOf(buffer))
    Ed.deferCommand(() => offer([trueFile(fileOf(buffer)!)]).then(() => {}));
};
hooks.wrote = (b, name) => {
  wrote?.(b, name);
  if (!Ed.bufferLive(b) || b.file !== name) return;
  const clean = !Ed.lifecycleDirty(b);
  if (clean) try { forget(b); } catch (e) { report(e); }
  const f = fileOf(b);
  if (f) {
    const file = H.truename(f);
    bases.set(b, { file, stamp: b.disk ? b.disk.stamp : N.fileStamp(file) });
    if (!clean) queue(b); // Keep the journal until a snapshot with the new disk baseline is published.
  } else bases.delete(b);
};
hooks.localFileRenamed = (b, file, stamp) => {
  const active = enabled();
  if (!fileOf(b) || (!active && !bases.has(b))) return;
  // Use the checked destination and stamp, not a second resolution of the name after the move.
  const base = { file, stamp };
  bases.set(b, base);
  if (!active) return;
  try {
    if (Ed.lifecycleDirty(b)) snapshot(b, base);
    else forget(b);
    dropPending(b);
  } catch (e) {
    queue(b);
    throw e;
  }
};
hooks.bufferKilled = b => {
  killed?.(b);
  try { forget(b); } catch (e) { report(e); }
};
// The edits since a checkpoint must stay in the log until the next one has appended them.
hooks.logFloor = b => Math.min(logFloor?.(b) ?? Infinity, drafts.get(b)?.ver ?? Infinity);
// Suspend and catchable termination need not wait for the debounce timer.
Ed.host.onSuspend?.(checkpoint);
globalThis.EdNativeRecovery = {
  offer: () => offer(), flush: checkpoint,
  /* At the start ask about FILES, those given to open, or about all when none was. The others are asked about when
     they are visited. */
  async start(files) {
    started = true;
    await offer(files?.map(trueFile), true);
  },
  close() {
    clearTimeout(timer);
    timer = undefined;
    // Explicit exit discards ordinary drafts, but cannot certify a write that is still in flight.
    for (const b of pending.keys()) if (writing.has(b)) persist(b);
    pending.clear();
    if (!owner) return;
    try {
      for (const b of drafts.keys()) if (!writing.has(b)) forget(b);
      if (!drafts.size) N.remove(H.join(root, `${owner.id}.lock`));
    } catch (e) { report(e); }
    finally { N.releaseStateLock(owner.lock); owner = null; }
  },
};
})();
