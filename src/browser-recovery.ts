/* The browser journal is independent of EdHost.storage, including when a served
   frame swaps that store. A Web Lock protects each document's records until it dies. */
interface EdBrowserRecoveryApi {
  offer(quiet?: boolean): Promise<number>;
  flush(): Promise<void>;
  discard(buffer: EdBuffer): Promise<void> | undefined;
  queue(buffer: EdBuffer): void;
}
declare var EdBrowserRecovery: EdBrowserRecoveryApi | undefined;

(function () {
'use strict';
const { Ed, L } = globalThis;
const storagePrefix = Ed.host.browserStoragePrefix ?? '';
const DB = storagePrefix + 'edwin-recovery', STORE = 'drafts', LOCK = DB + ':';
const INTERVAL = 200;
const MAX_TEXT = 128 * 1024 * 1024 / 6;
type Key = [owner: string, buffer: string];
type Base = { file: string | null; revision?: string | null; name: string };
type Journal = Base & {
  v: 1; owner: string; buffer: string; mode: string; text: string;
  format?: EdFileFormat; codingOnly?: boolean;
};
type Backend = { db: IDBDatabase; owner: string; locks: LockManager };
const pending = new Set<EdBuffer>();
const detached = new WeakMap<EdBuffer, Base>();
const journaled = new WeakMap<EdBuffer, { deleting?: Promise<void> }>();
let timer: number | undefined, backend: Backend | undefined, opening: Promise<Backend> | undefined;
let committing: Promise<void> | undefined;
let offering = false, lastError = '';

function enabled() { return !Ed.host.private && !!Ed.host.asyncFiles && L.truthy(L.get('local-recovery-enabled')); }
function available() {
  try { return typeof indexedDB !== 'undefined' && !!navigator.locks && typeof crypto.randomUUID === 'function'; }
  catch { return false; }
}
function report(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (message === lastError) return;
  lastError = message;
  Ed.message(`Edit recovery: ${message}`);
  Ed.scheduleRender();
}
async function openJournal() {
  const { promise, resolve, reject } = Promise.withResolvers<IDBDatabase>();
  const request = indexedDB.open(DB, 1);
  let blocked = false;
  request.onblocked = () => { blocked = true; reject(new Error('Recovery storage is blocked; close other Edwin tabs and try again')); };
  request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: ['owner', 'buffer'] });
  request.onsuccess = () => {
    const db = request.result;
    if (blocked) { db.close(); return; }
    db.onversionchange = () => db.close();
    resolve(db);
  };
  request.onerror = () => reject(request.error);
  return promise;
}
function connect() {
  if (opening) return opening;
  return opening = (async () => {
    const db = await openJournal(), owner = crypto.randomUUID(), locks = navigator.locks;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    try {
      void locks.request(LOCK + owner, () => {
        resolve();
        // The browser releases this lock on document termination, including crashes.
        return Promise.withResolvers<void>().promise;
      }).catch(reject);
      await promise;
    } catch (e) { db.close(); throw e; }
    return backend = { db, owner, locks };
  })().catch(error => { opening = undefined; throw error; });
}
async function read<T>(db: IDBDatabase, fn: (store: IDBObjectStore) => IDBRequest<T>) {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const request = fn(db.transaction(STORE).objectStore(STORE));
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
  return promise;
}
async function mutate(db: IDBDatabase, fn: (store: IDBObjectStore) => void) {
  const tx = db.transaction(STORE, 'readwrite', { durability: 'strict' });
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  tx.oncomplete = () => resolve();
  tx.onabort = () => reject(tx.error ?? new Error('Journal transaction aborted'));
  try { fn(tx.objectStore(STORE)); }
  catch (e) { tx.abort(); reject(e); }
  committing = promise;
  try { await promise; }
  finally { if (committing === promise) committing = undefined; }
}
function eligible(b: EdBuffer) {
  return !b.excerpt && !b.shared && !b.minibuf && !b.directory && !b.readOnly && !b.fileFormat?.binary && !b.name.startsWith(' ') &&
    !b.compile && !b.brainBody && !b.brainNote && !Notes.journalSource(b) && !b.vcMessage && !b.gitTodo &&
    !(b.file && Ed.hooks.remoteFiles?.isPath(b.file));
}
function snapshot(b: EdBuffer, owner: string): Journal {
  const base = b.file ? { file: Ed.host.asyncFiles!.resolve(b.file), revision: b.browserRevision, name: b.name }
    : detached.get(b) ?? { file: null, name: b.name };
  if (b.rope.length > MAX_TEXT) throw new Error(`${b.name} is too large for recovery`);
  return {
    ...base, v: 1, owner, buffer: String(b.id), mode: b.mode, text: b.text,
    format: b.fileFormat, codingOnly: b.fileCodingVersion === b.ver,
  };
}
function discard(b: EdBuffer) {
  detached.delete(b);
  pending.delete(b);
  const state = journaled.get(b);
  if (!state) return;
  if (state.deleting) return state.deleting;
  const { db, owner } = backend!;
  return state.deleting = mutate(db, store => { store.delete([owner, String(b.id)]); }).then(() => {
    if (journaled.get(b) === state) journaled.delete(b);
  }, error => { state.deleting = undefined; report(error); });
}
async function checkpoint() {
  clearTimeout(timer);
  timer = undefined;
  if (!pending.size || !enabled() || !available()) {
    if (committing) try { await committing; } catch (e) { report(e); }
    return;
  }
  try {
    // Once connected, start the transaction in the event turn of a suspend notification.
    const { db, owner } = backend ?? await connect();
    if (!enabled()) return;
    const records: Journal[] = [], cleanups: Promise<void>[] = [];
    for (const b of pending) {
      pending.delete(b);
      if (!Ed.E.buffers.includes(b) || !b.modified || !eligible(b)) {
        const cleanup = discard(b);
        if (cleanup) cleanups.push(cleanup);
        continue;
      }
      try {
        records.push(snapshot(b, owner));
        journaled.set(b, {});
      } catch (e) { report(e); }
    }
    if (records.length) cleanups.push(mutate(db, store => { for (const record of records) store.put(record); }));
    else if (committing) cleanups.push(committing);
    await Promise.all(cleanups);
  } catch (e) { report(e); }
}
function queue(b: EdBuffer) {
  if (!enabled() || (!eligible(b) && !journaled.has(b))) return;
  if (!available()) { report('Browser recovery storage is unavailable'); return; }
  const origin = Ed.E.editOrigin;
  if ((origin === 'disk' || origin === 'remote' || origin === 'server') && !journaled.has(b)) return;
  pending.add(b);
  // Coalesce bursts without postponing a checkpoint indefinitely while typing.
  if (timer === undefined) timer = setTimeout(() => { void checkpoint(); }, INTERVAL);
}

function decode(value: unknown, key: Key): Journal {
  const j = value as Partial<Journal> | null;
  const format = j?.format;
  if (!j || j.v !== 1 || j.owner !== key[0] || j.buffer !== key[1] || typeof j.name !== 'string' ||
      typeof j.mode !== 'string' || typeof j.text !== 'string' || j.text.length > MAX_TEXT ||
      (j.codingOnly !== undefined && typeof j.codingOnly !== 'boolean') ||
      (format !== undefined && (!format || !['utf-8', 'utf-16le', 'utf-16be', 'latin-1'].includes(format.encoding) ||
        typeof format.bom !== 'boolean' || (format.eol !== 'lf' && format.eol !== 'crlf') || format.binary !== false)) ||
      (j.revision !== undefined && j.revision !== null && typeof j.revision !== 'string') ||
      (j.file !== null && (typeof j.file !== 'string' || !/^\/(browser|device)\//.test(j.file) ||
        Ed.host.asyncFiles!.resolve(j.file) !== j.file))) throw new Error('Invalid edit recovery record');
  return j as Journal;
}
function usableTarget(b: EdBuffer, j: Journal) {
  return b.file === j.file && b.browserRevision === j.revision && eligible(b) &&
    !b.modified && !b.saving && !b.restriction && Ed.E.buffers.includes(b);
}
async function matchingBuffer(j: Journal) {
  const { file, revision } = j;
  if (file === null || revision === undefined) return null;
  const files = Ed.host.asyncFiles!;
  try {
    const existing = Ed.findLocalFile(file);
    if (existing && !usableTarget(existing, j)) return null;
    const entry = await files.entry(file);
    if (entry && entry.kind !== 'file') return null;
    const current = entry === null ? null : entry.revision ?? (await files.read(file))?.revision;
    if (revision !== current) return null;
    return Ed.findLocalFile(file) ?? await Ed.openLocalFile(file, false);
  } catch (e) {
    if (L.isQuit(e)) throw e;
    // A disconnected device, denied grant or unreadable file must not lose the draft.
    return null;
  }
}
function label(j: Base) {
  if (!j.file) return j.name;
  try { return Ed.host.asyncFiles!.label(j.file); }
  catch { return j.file; }
}
async function recover(j: Journal, key: Key, { db, owner }: Backend) {
  let b = await matchingBuffer(j);
  if (b && !usableTarget(b, j)) b = null;
  const format = b?.fileFormat, draftFormat = j.format;
  const changedFormat = draftFormat && (!format || format.encoding !== draftFormat.encoding ||
    format.bom !== draftFormat.bom || format.eol !== draftFormat.eol);
  if (b && !changedFormat && b.rope.length === j.text.length && b.text === j.text) {
    await mutate(db, store => { store.delete(key); });
    return;
  }
  const separate = !b, name = label(j);
  if (!b) {
    const n = `*Recovered ${name}*`;
    b = Ed.getBufferCreate(String(L.call('generate-new-buffer-name', [n])));
    b.mode = j.mode;
    detached.set(b, { file: j.file, revision: j.revision, name: j.name });
  }
  Ed.setWindowBuffer(b);
  b.text = j.text;
  if (draftFormat) b.fileFormat = draftFormat;
  b.fileCodingVersion = j.codingOnly ? b.ver : undefined;
  b.pt = 0;
  b.modified = true;
  const record = snapshot(b, owner);
  pending.delete(b);
  journaled.set(b, {});
  // Transfer ownership only when the replacement is safely in the journal.
  await mutate(db, store => { store.delete(key); store.put(record); });
  Ed.message(separate && j.file ? `Recovered ${name} in a separate buffer; the visited file was not changed` : `Recovered unsaved edits for ${name}`);
  Ed.scheduleRender();
}
async function offer(quiet = false) {
  if (offering || !enabled()) return 0;
  if (!available()) { if (!quiet) report('Browser recovery storage is unavailable'); return 0; }
  offering = true;
  let count = 0, offered = false;
  try {
    const connection = await connect(), { db, owner, locks } = connection;
    const sessions = new Map<string, Key[]>();
    for (const key of await read(db, store => store.getAllKeys())) {
      if (!Array.isArray(key) || key.length !== 2 || typeof key[0] !== 'string' || typeof key[1] !== 'string' || key[0] === owner) continue;
      const pair: Key = [key[0], key[1]];
      const records = sessions.get(pair[0]);
      if (records) records.push(pair);
      else sessions.set(pair[0], [pair]);
    }
    for (const [id, keys] of sessions) {
      await locks.request(LOCK + id, { ifAvailable: true }, async lock => {
        if (!lock) return;
        for (const key of keys) {
          try {
            const value: unknown = await read(db, store => store.get(key));
            if (value === undefined) continue;
            const j = decode(value, key);
            offered = true;
            if (!await Ed.yesOrNo(`Recover unsaved edits for ${label(j)}?`)) continue;
            await recover(j, key, connection);
            count++;
          } catch (e) {
            if (L.isQuit(e)) throw e;
            report(e);
          }
        }
      });
    }
    if (!offered && !quiet) Ed.message('No unsaved edits to recover');
  } catch (e) { if (!L.isQuit(e)) report(e); }
  finally { offering = false; }
  return count;
}

L.defvar('local-recovery-enabled', true, 'Keep a durable snapshot of unsaved local edits for crash recovery.');
L.CMD('recover-unsaved-edits', '', '', 'Offer to recover unsaved local edits from an interrupted session.', () => offer());
const hooks = Ed.hooks, edited = hooks.edited, wrote = hooks.wrote, killed = hooks.bufferKilled;
hooks.edited = (b, entry, batch) => { queue(b); edited?.(b, entry, batch); };
hooks.wrote = (b, name) => {
  detached.delete(b);
  if (!b.modified) void discard(b);
  else { queue(b); void checkpoint(); }
  wrote?.(b, name);
};
hooks.bufferKilled = b => { void discard(b); killed?.(b); };
Ed.host.onSuspend?.(() => { void checkpoint(); });
globalThis.EdBrowserRecovery = {
  offer(quiet) {
    // Startup is not an interactive command: let the command loop own the prompt.
    const { promise, resolve } = Promise.withResolvers<number>();
    Ed.deferCommand(async () => { resolve(await offer(quiet)); });
    return promise;
  },
  flush: checkpoint, discard, queue,
};
})();
