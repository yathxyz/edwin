/* Each dirty local file has one atomic snapshot per running editor. A session's lock
   prevents another Edwin from offering a live buffer as a crash recovery. */
interface NativeRecovery {
  offer(quiet?: boolean): Promise<number>;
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
const SESSION = '[a-f0-9-]{36}';
const lockName = new RegExp(`^(${SESSION})\\.lock$`);
const journalName = new RegExp(`^(${SESSION})-[a-f0-9]{64}\\.json$`);
type FileBase = { file: string; stamp: string | null };
type Journal = FileBase & { v: 1; text: string };
type Draft = FileBase & { path: string; ver: number };
const bases = new WeakMap<EdBuffer, FileBase>();
const drafts = new Map<EdBuffer, Draft>();
const pending = new Set<EdBuffer>();
let owner: { id: string; lock: number } | null = null;
let timer: number | undefined, offering = false, lastError = '';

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

function forget(b: EdBuffer) {
  pending.delete(b);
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

function snapshot(b: EdBuffer, base: FileBase) {
  const prev = drafts.get(b);
  if (prev && prev.ver === b.ver && prev.file === base.file && prev.stamp === base.stamp) return;
  if (b.rope.length > MAX_RECORD_BYTES / 6 - 1024) throw new Error(`${H.label(base.file)} is too large for recovery`);
  const session = initOwner();
  const key = b.file ? base.file : `${base.file}\0${b.id}`;
  const path = prev?.file === base.file ? prev.path : H.join(root, `${session.id}-${N.aiSha256(key)}.json`);
  const data: Journal = { ...base, v: 1, text: b.text };
  N.writeFile(path, JSON.stringify(data));
  drafts.set(b, { ...base, path, ver: b.ver });
  if (prev && prev.path !== path) N.remove(prev.path);
}

function checkpoint() {
  clearTimeout(timer);
  timer = undefined;
  for (const b of pending) {
    try {
      let base = bases.get(b);
      if (!b.modified) forget(b);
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
  pending.clear();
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
  pending.add(b);
  // Coalesce one burst without indefinitely postponing writes while someone keeps typing.
  if (timer === undefined) timer = setTimeout(checkpoint, INTERVAL);
}

function decode(path: string): Journal {
  const content = Ed.host.files!.readRegularDisk!(path, MAX_RECORD_BYTES);
  if (!content || content.binary) throw new Error('unreadable edit recovery record');
  const value = JSON.parse(content.text);
  if (!value || value.v !== 1 || typeof value.file !== 'string' || !value.file || value.file.includes('\0') ||
      H.resolve(value.file) !== value.file || Ed.hooks.remoteFiles?.isPath(value.file) ||
      (value.stamp !== null && typeof value.stamp !== 'string') || typeof value.text !== 'string')
    throw new Error('invalid edit recovery record');
  return value;
}

async function recover(journal: Journal) {
  const { file, stamp, text } = journal;
  let b = Ed.findLocalFile(file);
  const current = () => N.fileStamp(file) === stamp && (!b || !b.modified && !b.readOnly);
  if (current() && !b) {
    try { b = await Ed.openLocalFile(file, false); }
    catch (e) { if (L.isQuit(e)) throw e; }
  }
  if (b && !b.modified && b.rope.length === text.length && b.text === text) return;
  const separate = !b || !current() || !!b.fileFormat?.binary;
  if (separate) {
    const name = `*Recovered ${H.label(file)}*`;
    b = Ed.getBufferCreate(Ed.getBuffer(name) ? String(L.call('generate-new-buffer-name', [name])) : name);
    b.mode = Ed.modeFor(file);
  }
  if (!b) throw new Error(`could not recover ${H.label(file)}`);
  const base = { file, stamp };
  bases.set(b, base);
  Ed.setWindowBuffer(b);
  Ed.replaceText(b, 0, b.rope.length, text);
  b.pt = 0; b.modified = true;
  snapshot(b, base);
  pending.delete(b);
  Ed.message(separate ? `Recovered ${H.label(file)} in a separate buffer; the visited file was not changed` : `Recovered unsaved edits for ${H.label(file)}`);
  Ed.scheduleRender();
}

async function offer(quiet = false) {
  if (offering || !enabled() || N.lstat(root)?.kind !== 'dir') return 0;
  offering = true;
  let recovered = 0, offered = false;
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
          try {
            const journal = decode(path);
            offered = true;
            if (!await Ed.yesOrNo(`Recover unsaved edits for ${H.label(journal.file)}?`)) continue;
            await recover(journal);
            N.remove(path);
            kept--; recovered++;
          } catch (e) {
            if (L.isQuit(e)) return recovered;
            report(e);
          }
        }
      } finally {
        N.releaseStateLock(lock);
        if (kept === 0) N.remove(lockPath);
      }
    }
    if (!offered && !quiet) Ed.message('No unsaved edits to recover');
  } catch (e) { report(e); }
  finally { offering = false; }
  return recovered;
}

L.defvar('local-recovery-enabled', true, 'Keep a durable snapshot of unsaved local file edits for crash recovery.');
L.CMD('recover-unsaved-edits', '', '', 'Offer to recover unsaved local file edits from an interrupted session.', () => offer());
const hooks = Ed.hooks;
const edited = hooks.edited, visited = hooks.visited, wrote = hooks.wrote, killed = hooks.bufferKilled;
hooks.edited = (b, entry, batch) => { edited?.(b, entry, batch); queue(b); };
hooks.visited = (b, name, fresh) => {
  visited?.(b, name, fresh);
  if (!fresh || !enabled() || !fileOf(b)) return;
  const file = H.truename(name);
  bases.set(b, { file, stamp: b.disk ? b.disk.stamp : N.fileStamp(file) });
};
hooks.wrote = (b, name) => {
  wrote?.(b, name);
  try { forget(b); } catch (e) { report(e); }
  const f = fileOf(b);
  if (f) {
    const file = H.truename(f);
    bases.set(b, { file, stamp: b.disk ? b.disk.stamp : N.fileStamp(file) });
  } else bases.delete(b);
};
hooks.bufferKilled = b => {
  killed?.(b);
  try { forget(b); } catch (e) { report(e); }
};
// Suspend and catchable termination need not wait for the debounce timer.
Ed.host.onSuspend?.(checkpoint);
globalThis.EdNativeRecovery = {
  offer, flush: checkpoint,
  close() {
    clearTimeout(timer);
    timer = undefined;
    pending.clear();
    if (!owner) return;
    try {
      for (const b of drafts.keys()) forget(b);
      N.remove(H.join(root, `${owner.id}.lock`));
    } catch (e) { report(e); }
    finally { N.releaseStateLock(owner.lock); owner = null; }
  },
};
})();
