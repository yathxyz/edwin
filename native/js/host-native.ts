/// <reference path="../../src/lifecycle-files.d.ts" />
/// <reference path="../../src/lifecycle-revert.d.ts" />
/// <reference path="../../src/worktree-apply.d.ts" />
/// <reference path="../../src/vc-write.d.ts" />
/// <reference path="../../src/lifecycle-rename.d.ts" />
/* The native host (DT1): the same names as host-browser.ts and host-node.cts (R4.1), for Edwin's core inside
   the desktop shell (native, a Rust program with V8 in it). The shell gives it __n, its natives:
   files, the terminal, sockets, child processes (host.proc), the environment, exit. Unlike the page and edwind, this host has a file
   system the user edits directly: host.files, which the core's Store reads and writes (a file name is a
   path, relative to the directory edwin started in).

   Storage (recentf, savehist, save-place, the core's persistent tables) is one JSON file in the state
   directory, written atomically when a table changes (after a pause), when the program suspends and when it
   ends. Shipped Scheme comes from the binary on demand; the user's own from ~/.config/edwin/. */
(function () {
'use strict';
const N = globalThis.__n;

const env = (k: string) => { const v = N.env(k); return v === undefined || v === null || v === '' ? null : v; };
/* The directories are the process's: read by init(), when the program starts (not when the startup snapshot
   was made). */
let HOME = '/', CWD = '/', CONFIG_DIR = '/', STATE_DIR = '/', TEMP: string[] = [];
const join = (a: string, b: string) => (b.startsWith('/') ? b : (a.endsWith('/') ? a : a + '/') + b);
const dirname = (p: string) => { const i = p.lastIndexOf('/'); return i <= 0 ? '/' : p.slice(0, i); };
/* An absolute path without empty, . and .. segments (as the shell's cd does, not following links). */
function normalize(p: string) {
  const out: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop(); else out.push(seg);
  }
  return '/' + out.join('/');
}
/* A file name as the user gave it to an absolute path: ~ is the home directory, others are under CWD. So
   foo, ./foo and bar/../foo are one file. */
function resolve(name: string) {
  const n = String(name);
  if (n === '~') return HOME;
  if (n.startsWith('~/')) return normalize(join(HOME, n.slice(2)));
  return normalize(join(CWD, n));
}
/* The file's true name, every symbolic link resolved: two names for one file have the same true name. */
function truename(name: string) {
  const p = resolve(name);
  return N.realpath(p) || p;
}
function readDirs() {
  HOME = env('HOME') || '/';
  CWD = N.cwd();
  CONFIG_DIR = join(env('XDG_CONFIG_HOME') || join(HOME, '.config'), 'edwin');
  STATE_DIR = join(env('XDG_STATE_HOME') || join(HOME, '.local/state'), 'edwin');
  /* The system's temporary directory, by its true name. Do not track changes to files under it. */
  TEMP = [truename(env('TMPDIR') || '/tmp')];
}
readDirs();
let agentCredential: string | undefined;
function isAgentCredential(path: string, directId?: string | null) {
  if (!agentCredential) return false;
  const file = resolve(path);
  if (file === agentCredential) return true;
  if (directId === undefined) return N.sameFile(file, agentCredential);
  // Resolve only the protected credential, never a visited or selected leaf.
  const secret = directId !== null && N.realpath(agentCredential);
  return !!secret && N.entryIdentity(secret) === directId;
}
function directIdentity(path: string) {
  const identity = N.entryIdentity(path);
  if (isAgentCredential(path, identity)) throw new Error('Private file: access refused');
  return identity;
}
function checkedPath(path: string, noFollow = false) {
  if (agentCredential && noFollow) directIdentity(path);
  else if (isAgentCredential(path)) throw new Error('Private file: access refused');
  return path;
}

/* Buffer-local file format is set by the editor; other callers read and write plain text. */
function readDisk(name: string, coding?: EdFileCoding, known?: EdReadCoding) {
  const path = checkedPath(resolve(name));
  if (!coding && !known) {
    const bytes = N.readFileBytes(path);
    return bytes === null ? null : EdFileCodec.decode(bytes);
  }
  const snapshot = N.readFileBytes(path, true);
  if (snapshot === null) return null;
  const [bytes, revision] = snapshot;
  return { ...EdFileCodec.decode(bytes, coding ?? (known?.revision === revision ? known.coding : undefined)), revision };
}
function readWithRevision(name: string, coding?: EdFileCoding, known?: EdReadCoding, forExport = false): EdLocalDiskRead | EdLocalMissingFileSnapshot {
  const snapshot = N.readCheckedDisk(checkedPath(resolve(name), forExport), undefined, undefined, forExport);
  if (snapshot.length === 1) return { diskRevision: snapshot[0] };
  const [diskRevision, bytes, revision] = snapshot;
  return { ...EdFileCodec.decode(bytes, coding ?? (known?.revision === revision ? known.coding : undefined)), revision, diskRevision };
}
function readForBoundedVisit(name: string, maxBytes: number, followLinks: boolean) {
  const snapshot = N.readCheckedDisk(checkedPath(resolve(name)), maxBytes, followLinks);
  if (snapshot.length === 1) return null;
  const [diskRevision, bytes, revision] = snapshot;
  return { ...EdFileCodec.decode(bytes), bytes: bytes.byteLength, revision, diskRevision };
}
const readRegularBytes = (name: string, maxBytes: number) => N.readRegularFileBytes(checkedPath(resolve(name)), maxBytes);
function readRegularDisk(name: string, maxBytes: number) {
  const bytes = readRegularBytes(name, maxBytes);
  return bytes === null ? null : { ...EdFileCodec.decode(bytes), bytes: bytes.length };
}
const read = (name: string) => readDisk(name)?.text ?? null;
function fileIo<T>(queue: (resolve: (value: T) => void, reject: (error: Error) => void) => number, register?: EdRegisterCancel) {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const id = queue(resolve, reject);
  register?.(() => { N.cancelFileIo(id); reject(new Error('File I/O cancelled')); });
  return promise;
}
function metadataText(bytes: Uint8Array): string | null {
  const file = globalThis.EdFileCodec.decode(bytes);
  return file.binary || file.encoding === 'utf-16be' || file.encoding === 'utf-16le' ? null : file.text;
}
let metadataWorkerInstalled = false;
async function readRegularTextAsync(name: string, limit: number): Promise<string | null> {
  const path = resolve(name);
  if (isAgentCredential(path, null)) throw new Error('Private file: access refused');
  const bytes = await fileIo<Uint8Array | null>((done, fail) => N.readRegularFileAsync(path, limit,
    (bytes, error) => error === null ? done(bytes) : fail(new Error(error)), agentCredential));
  if (bytes === null) return null;
  if (bytes.length < 256 * 1024 || !EdPool.ok) return metadataText(bytes);
  if (!metadataWorkerInstalled) {
    const installFileCodec = EdFileCodec.install;
    EdPool.define('decode-native-metadata', function (bytes: Uint8Array) {
      if (!globalThis.EdFileCodec) installFileCodec();
      return metadataText(bytes);
    }, [installFileCodec, metadataText]);
    metadataWorkerInstalled = true;
  }
  return EdPool.run<string | null>('decode-native-metadata', bytes, {
    priority: 'ui', transfer: [bytes.buffer], timeout: EdPool.JOB_LIMIT,
  });
}
async function readRegularLines(name: string, limit: number, from: number): Promise<EdFileLines | null> {
  const path = resolve(name);
  if (isAgentCredential(path, null)) throw new Error('Private file: access refused');
  const part = await fileIo<{ bytes: Uint8Array; size: number; identity: string } | null>((done, fail) => N.readRegularFileAsync(path, limit,
    (bytes, error, size, identity) => error === null ? done(bytes && { bytes, size, identity }) : fail(new Error(error)), agentCredential, from));
  if (!part) return null;
  const { bytes, size, identity } = part, first = from ? bytes.indexOf(10) + 1 : 0, last = bytes.lastIndexOf(10) + 1;
  // Without a line break after FROM no line begins here.
  const start = from && !first ? last : first;
  return { bytes: bytes.subarray(start, last), start: from + start, end: from + last, size, identity };
}
function decodeFile(bytes: Uint8Array, coding?: EdFileCoding, register?: EdRegisterCancel) {
  return globalThis.Ed.decodeDiskBytes(bytes, coding, register);
}
async function readForVisit(name: string, register: EdRegisterCancel, coding?: EdFileCoding, known?: EdReadCoding, expected?: EdLocalReadGuard, limit?: number): Promise<EdLocalFileSnapshot | EdLocalMissingFileSnapshot> {
  const path = resolve(name);
  if (isAgentCredential(path, null)) throw new Error('Private file: access refused');
  const snapshot = await fileIo<EdLocalMissingFileSnapshot | { bytes: Uint8Array; revision: string; diskRevision: EdDiskFileRevision }>((done, fail) =>
    N.visitFile(path, (...[bytes, revision, error, diskRevision]) => {
      if (error !== null) return fail(new Error(error));
      done(bytes === null ? { diskRevision } : { bytes, revision, diskRevision });
    }, expected?.revision, expected?.root, expected?.rootIdentity, expected?.listed?.parent, expected?.listed?.entry, limit, agentCredential), register);
  if (!('bytes' in snapshot)) return snapshot;
  const { bytes, revision, diskRevision } = snapshot;
  const diskStamp = diskRevision.stamp;
  const selected = coding ?? (known?.revision === revision ? known?.coding : undefined);
  if (bytes.length < 256 * 1024) {
    const { text, ...format } = EdFileCodec.decode(bytes, selected);
    return { rope: new globalThis.Rope(text), format, revision, diskStamp, diskRevision };
  }
  return { ...await decodeFile(bytes, selected, register), revision, diskStamp, diskRevision };
}
function write(name: string, text: string, format?: EdFileFormat) {
  N.writeFile(checkedPath(resolve(name)), format ? EdFileCodec.encode(text, format) : text);
  listCache = null;
}
const utf8File: EdFileFormat = { encoding: 'utf-8', bom: false, eol: 'lf', binary: false };
function writeChecked(name: string, text: string, format: EdFileFormat | undefined, expected: EdWritableDiskRevision, allowReadOnly = false, forExport = false) {
  const path = checkedPath(resolve(name), forExport), bytes = EdFileCodec.encode(text, format ?? utf8File);
  let receipt: EdDiskFileRevision;
  try {
    receipt = expected.kind === 'missing'
      ? N.writeCheckedDisk(path, bytes, expected.parent, forExport)
      : N.writeCheckedDisk(path, bytes, expected.parent, forExport, expected.location, expected.identity, expected.content, expected.permissions, expected.links, allowReadOnly);
  } catch (e) {
    if (e && typeof e === 'object' && 'published' in e && e.published === true) listCache = null;
    throw e;
  }
  listCache = null;
  return receipt;
}

// Bound each structured clone into the worker pool. Only short immutable rope chunks cross;
// joining, Unicode validation, EOL conversion and encoding happen there. Returned buffers move.
const SAVE_UNITS = 1 << 20, SAVE_CHUNKS = 512;
function* saveBatches(chunks: string[]) {
  let start = 0, skip = 0;
  do {
    let end = start, units = -skip;
    while (end < chunks.length && units < SAVE_UNITS && end - start < SAVE_CHUNKS) units += chunks[end++].length;
    const batch = start === 0 && end === chunks.length ? chunks : chunks.slice(start, end);
    if (skip) batch[0] = batch[0].slice(skip);
    skip = 0;
    if (end < chunks.length) {
      // append/splice may put a perfectly valid pair in adjacent chunks.
      const last = batch[batch.length - 1], hi = last.charCodeAt(last.length - 1), lo = chunks[end].charCodeAt(0);
      if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) {
        batch.push(chunks[end][0]); skip = 1;
      }
    }
    yield batch;
    start = end;
  } while (start < chunks.length);
}
let encodeWorkerInstalled = false;
async function encodeFile(immutable: Rope, selected: EdFileFormat | undefined, check: () => void) {
  if (!encodeWorkerInstalled) {
    const installFileCodec = EdFileCodec.install;
    EdPool.define('encode-native-file', function ({ chunks, format }: { chunks: string[]; format: EdFileFormat }) {
      if (!globalThis.EdFileCodec) installFileCodec();
      return globalThis.EdFileCodec.encode(chunks.join(''), format);
    }, [installFileCodec]);
    encodeWorkerInstalled = true;
  }
  const batches = saveBatches(immutable.ch), parts: Uint8Array[] = [];
  const format = selected ? { ...selected } : utf8File;
  const body = format.bom ? { ...format, bom: false } : format;
  let next = 0;
  async function encode() {
    for (const chunks of batches) {
      check();
      const index = next++;
      parts[index] = await EdPool.run<Uint8Array>('encode-native-file', { chunks, format: index ? body : format },
        { priority: 'ui', timeout: EdPool.JOB_LIMIT });
    }
  }
  // Bounded in-flight input, even if a save is superseded or the pool is busy.
  const lanes = Math.max(1, Math.min(3, EdPool.size, Math.ceil(immutable.length / SAVE_UNITS)));
  if (lanes === 1) await encode();
  else await Promise.all(Array.from({ length: lanes }, encode));
  return parts;
}
async function diskStateAsync(name: string, baseline?: EdDiskFileRevision, register?: EdRegisterCancel, strict = false) {
  const path = resolve(name);
  if (isAgentCredential(path, null)) throw new Error('Private file: access refused');
  return fileIo<EdDiskRevision>((done, fail) => N.diskStateAsync(path, (...[value, error]) =>
    error === null ? done(value) : fail(error), agentCredential, baseline, strict), register);
}
async function writeCheckedAsync(name: string, immutable: Rope, format: EdFileFormat | undefined,
  expected: EdWritableDiskRevision, allowReadOnly: boolean, check: () => void, beforeInPlace?: () => void) {
  const path = resolve(name);
  if (isAgentCredential(path, null)) throw new Error('Private file: access refused');
  const write = async (inPlace: boolean, current: () => void) => {
    const bytes = await encodeFile(immutable, format, current);
    if (isAgentCredential(path, null)) throw new Error('Private file: access refused');
    current();
    // No cancellation handler past this point: publication (including partial failure) is authoritative.
    return fileIo<EdDiskFileRevision>((done, fail) => N.writeCheckedDiskAsync(path, bytes.length === 1 ? bytes[0] : bytes,
      expected, allowReadOnly, (...[value, error]) => {
        if (error === null || error.published) listCache = null;
        if (error === null) done(value); else fail(error);
      }, agentCredential, inPlace));
  };
  try { return await write(false, check); }
  catch (e) { if (!(e as { inPlace?: boolean }).inPlace) throw e; }
  beforeInPlace?.();
  return write(true, () => {});
}
const relativeLabel = (path: string) => path === '~' || path.startsWith('~/') ? './' + path : path;
/* The files completion offers: those under CWD, breadth first, without hidden and build directories, at
   most LIST_MAX of them; listed again when asked after LIST_TTL. */
const LIST_MAX = 5000, LIST_TTL = 3000, SKIP = new Set(['node_modules', 'target', 'result', '__pycache__', 'dist', 'build']);
let listCache: string[] | null = null, listAt = 0;
function list() {
  const now = N.now();
  if (listCache && now - listAt < LIST_TTL) return listCache;
  const out: string[] = [], queue = [''];
  while (queue.length && out.length < LIST_MAX) {
    const rel = queue.shift();
    let ents: [name: string, dir: boolean][];
    try { ents = N.readDir(join(CWD, rel || '.')); } catch (e) { continue; }
    ents.sort((a, b) => (a[0] < b[0] ? -1 : 1));
    for (const [name, dir] of ents) {
      if (name.startsWith('.')) continue;
      const r = rel ? rel + '/' + name : name;
      if (dir) { if (!SKIP.has(name)) queue.push(r); } else if (out.length < LIST_MAX) out.push(relativeLabel(r));
    }
  }
  listCache = out; listAt = now;
  return out;
}
/* How a path is shown and offered: relative under CWD, ~/... under the home directory, else absolute. */
function label(p: string) {
  const a = String(p);
  if (a.startsWith(CWD === '/' ? '/' : CWD + '/')) return relativeLabel(a.slice(CWD === '/' ? 1 : CWD.length + 1));
  if (HOME !== '/' && a.startsWith(HOME + '/')) return '~/' + a.slice(HOME.length + 1);
  return a;
}
function rename(src: string, dst: string, listed?: EdListedFile) {
  N.rename(src, dst, listed?.parentIdentity, listed?.entryRevision);
  listCache = null;
}
function renameChecked(src: string, dst: string, disk: EdDiskFileRevision, destination: string) {
  const receipt = N.renameVisitedDisk(resolve(dst), agentCredential ?? null, resolve(src), destination,
    disk.parent, disk.identity, disk.stamp, disk.content, disk.permissions, disk.links);
  listCache = null;
  return receipt;
}
// The worker sorts raw UTF-16 names for the version. Append one bounded delivery
// at a time; don't sort, stat, or join an entire directory on the editor thread.
async function scanDirectory(dir: string, listed?: EdListedFile, spelling?: string, register?: EdRegisterCancel): Promise<EdTreeScan> {
  const index: EdFileTreeIndexEntry[] = [], keys = new Map<string, EdFileTreeIndexEntry>();
  const proof = [listed && (spelling ?? dir), listed?.parentIdentity, listed?.entryRevision, listed?.referent] as const;
  let version = '';
  const status = await fileIo<EdTreeScanStatus>((done, fail) => N.treeScan(dir, false, (batch, status, error, truncated) => {
    if (error) return fail(new Error(error));
    if (!batch) return done(status!);
    for (const e of batch) { index.push(e); keys.set(e.name, e); }
    if (!truncated) version += (version ? '\0' : '') + batch.map(e => e.name).join('\0');
  }, ...proof), register);
  return { ...status, index,
    version: status.truncated ? undefined : version,
    async materialize(names, register) {
      if (names.some(name => !keys.has(name))) throw new Error('Name was not in the directory index');
      let rows: EdRemoteEntry[] = [];
      await fileIo<null>((done, fail) => N.treeRows(dir, status.identity, names, (batch, _, error) => {
        if (error) return fail(new Error(error));
        if (!batch) return done(null);
        rows = batch;
      }, ...proof), register);
      if (rows.length !== names.length || rows.some((row, i) => {
        const key = keys.get(names[i])!;
        return row.name !== key.name || row.kind !== key.kind || !!row.dir !== !!key.dir;
      })) throw new Error('Listed directory changed; refresh Dired');
      return rows;
    } };
}
const files: EdHostFiles = {
  renameDestination: name => N.renameVisitedDisk(resolve(name), agentCredential ?? null), renameChecked,
  /* An opaque stamp, changed by an edit in place or an atomic replacement. */
  stamp: (name, directory) => N.fileStamp(resolve(name), directory),
  stateWriting(root) {
    if (!N.stateWriting()) return false;
    const state = N.realpath(STATE_DIR), dir = N.realpath(root);
    return state === null || dir === null || state === dir || state.startsWith(dir === '/' ? dir : dir + '/');
  },
  diskState: (name, forExport, reviewed) => N.diskState(checkedPath(resolve(name), forExport), forExport, reviewed?.parent, reviewed?.identity),
  diskStateAsync, writeCheckedAsync,
  entryIdentity: name => directIdentity(resolve(name)),
  get temp() { return TEMP; },
  read, readDisk, readWithRevision, readRegularBytes, readRegularDisk, readRegular: (name, limit) => readRegularDisk(name, limit)?.text ?? null,
  readRegularTextAsync,
  // An attached frame asks for the files beside it, which are not those of an edwind on another machine.
  readRegularLines,
  write, writeChecked, remove: name => { N.remove(resolve(name)); listCache = null; }, list, resolve, label, truename, exists: name => N.stat(resolve(name)) !== null, get cwd() { return CWD; },
  ...(N.pathFromBytes ? { pathFromBytes: (bytes: Uint8Array) => N.pathFromBytes!(bytes) } : {}),
  sameFile: (a, b) => N.sameFile(resolve(a), resolve(b)),
  readForBoundedVisit,
  readForVisit,
  async diagnosticIdentity(path, register) {
    if (path.length > 4096 || isAgentCredential(path, null)) return null;
    return fileIo<EdDiagnosticIdentity | null>(done => N.diagnosticIdentity(resolve(path), done, agentCredential), register);
  },
  async preview(name, register) {
    const path = checkedPath(resolve(name));
    const bytes = await fileIo<Uint8Array | null>(done => N.previewFile(path, done), register);
    if (!bytes) return null;
    const capped = bytes.length > 65536;
    return EdFileCodec.preview(capped ? bytes.subarray(0, 65536) : bytes, capped);
  },
  projectFiles(root, publish, register, discover = false, checked = false, excluded) {
    const start = root === null ? CWD : resolve(root);
    // Implicit CWD must not turn a switch-project inventory into a home/volume scan either.
    if (root === null && !discover && (start === normalize(HOME) || dirname(start) === start)) return Promise.resolve();
    return fileIo<EdProjectInventory>((done, fail) => {
      const id = N.inventoryFiles(start, HOME, discover, (names, count, status, error, revisions) => {
        if (error) return fail(new Error(error));
        if (names === null) {
          return done(status!);
        }
        try {
          if (!checked) for (let i = 0; i < names.length; i++) names[i] = label(names[i]);
          publish(names, count!, revisions);
        } catch (e) { N.cancelFileIo(id); fail(e); }
      }, checked, excluded);
      return id;
    }, register);
  },
  tree: {
    entry: p => N.lstat(p), scan: scanDirectory,
    names: (dir, limit) => N.readDir(dir, limit).map(e => e[0]),
    version(dir, register) {
      let version = '';
      return fileIo<string | undefined>((done, fail) => N.treeScan(dir, true, (batch, status, error) => {
        if (error) return fail(new Error(error));
        if (batch) version += (version ? '\0' : '') + batch.join('\0');
        else done(status!.truncated ? undefined : version);
      }), register);
    },
    probe: (dir, name, register) => fileIo<EdTreeProbe>((done, fail) => N.treeProbe(dir, name,
      (_batch, status, error) => error ? fail(new Error(error)) : done(status!)), register),
    mtime: (dir, register) => fileIo<number | null>((done, fail) => N.treeMtime(dir,
      (_batch, mtime, error) => error ? fail(new Error(error)) : done(mtime ?? null)), register),
    preflight: (op, src, dst, listed) => N.treePreflight(op, src, dst, listed.parentIdentity, listed.entryRevision),
    rename,
    checkedListedReads: true,
    readListed: (path, expected, register, limit, root) => readForVisit(path, register, undefined, undefined,
      { revision: expected.referent!, root: root?.path, rootIdentity: root?.revision,
        listed: { parent: expected.parentIdentity, entry: expected.entryRevision } }, limit),
    copy: (src, dst, listed) => { N.copyTree(src, dst, listed?.parentIdentity, listed?.entryRevision); listCache = null; },
    removeAt: (dir, identity, name, recursive, listed) => {
      const result = N.treeRemove(dir, identity, name, recursive, listed?.entryRevision);
      if (result.deleted) listCache = null;
      return result;
    },
    mkdir: p => N.mkdirs(p, 0o777),
  },
};

/* ---------- storage ---------- */
type NativeJsonStorage = EdHostStorage & { getFresh(key: string): string | null; update: NonNullable<EdHostStorage['update']>; flush(): void };
type Update = { key: string; apply: (value: string | null) => string; done: () => void; fail: (e: unknown) => void };
/* The disk may take seconds, so another thread writes, one write at a time. What is set meanwhile goes with the next. */
function jsonStorage(file: string): NativeJsonStorage {
  const broken = (why: string) => new Error(`repair or remove ${file}, which cannot be read: ${why}`);
  const parse = (text: string | null): Map<string, string> => {
    if (!text) return new Map();
    let raw: unknown;
    try { raw = JSON.parse(text); } catch (e) { throw broken((e as Error).message); }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw broken('not a table of settings');
    return new Map(Object.entries(raw).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  };
  const load = () => {
    const bytes = N.readFileBytes(file), text = bytes && N.decodeUtf8(bytes);
    if (bytes && text === null) throw broken('not UTF-8 text');
    return parse(text);
  };
  const reason = (e: unknown) => e instanceof Error ? e.message : String(e);
  const failed = (e: unknown) => console.error('storage: ' + reason(e));
  /* The file as last seen, its stamp taken before its text: a write in between is then noticed by the next commit.
     An unreadable file has a stamp no file has, so it is read again then, and never replaced. */
  let disk = new Map<string, string>(), stamp: string | null = '', told = '';
  try { const seen = N.fileStamp(file); disk = load(); stamp = seen; } catch (e) { failed(e); }
  /* What this editor sees: the file and its own changes. */
  let map = new Map(disk), timer: number | null = null, writing: number | null = null, again = false;
  let dirty = new Map<string, string | null>(), updates: Update[] = [];
  const merge = (into: Map<string, string>, changes: Map<string, string | null>, due: Update[]) => {
    for (const [k, v] of changes) { if (v === null) into.delete(k); else into.set(k, v); }
    for (const u of due) { try { into.set(u.key, u.apply(into.get(u.key) ?? null)); } catch (e) { failed(e); } }
    return into;
  };
  const commit = () => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    if (writing !== null) { again = true; return; }
    if (!dirty.size && !updates.length) return;
    const changes = dirty, due = updates;
    dirty = new Map(); updates = [];
    const finish = (settle: (u: Update) => void) => {
      writing = null;
      map = merge(new Map(disk), dirty, updates);
      due.forEach(settle);
      if (again) { again = false; commit(); }
    };
    const fail = (e: unknown) => {
      const why = reason(e);
      if (why !== told) failed(e);
      if (!told) {
        globalThis.Ed.message(`Settings are not saved: ${why}`);
        globalThis.Ed.scheduleRender();
      }
      told = why;
      dirty = new Map([...changes, ...dirty]); // An update that failed is over: its caller is told.
      finish(u => u.fail(e));
      if (writing === null && dirty.size) later(10_000); // The file may be repaired by then.
    };
    const write = () => {
      const latest = merge(new Map(disk), changes, due);
      writing = N.writeSettingsFile(file, stamp, JSON.stringify(Object.fromEntries(latest)), (error, now, newer) => {
        try {
          if (error !== null) throw new Error(error);
          /* Another editor has written since. Apply only this editor's changes to its text. */
          if (newer !== undefined) { disk = parse(newer); stamp = now; write(); return; }
        } catch (e) { fail(e); return; }
        disk = latest; stamp = now; told = '';
        finish(u => u.done());
      });
    };
    try { write(); } catch (e) { fail(e); }
  };
  const later = (ms = 2000) => { timer ??= setTimeout(commit, ms); };
  return {
    get: k => map.get(k) ?? null,
    getFresh(k) {
      try { return load().get(k) ?? null; } catch { return null; }
    },
    set(k, v) { const text = String(v); map.set(k, text); dirty.set(k, text); later(); return true; },
    remove(k) { if (map.delete(k)) { dirty.set(k, null); later(); } },
    keys: () => [...map.keys()],
    /* Resolves when the change is in the file, and rejects when the write failed. Until then APPLY may run again, on
       what another editor wrote. APPLY must not flush, and a key that is updated must never be set: updates are
       applied after what was set. */
    update(key, apply) {
      map.set(key, apply(map.get(key) ?? null));
      return new Promise<void>((done, fail) => { updates.push({ key, apply, done, fail }); commit(); });
    },
    flush() {
      commit();
      while (writing !== null) N.waitStateWrite(writing);
    },
  };
}

/* The storage the core holds: in memory until init() opens the state file behind it. */
function deferredStorage(): EdHostStorage & { flush(): void; open(file: string): void } {
  let inner: NativeJsonStorage | null = null;
  const mem = new Map<string, string>();
  const use = () => inner;
  return {
    get: k => (use() ? inner!.get(k) : (mem.has(k) ? mem.get(k)! : null)),
    getFresh: k => inner?.getFresh(k) ?? null,
    set: (k, v) => { if (use()) return inner!.set(k, v); mem.set(k, String(v)); return true; },
    remove: k => { if (use()) inner!.remove(k); else mem.delete(k); },
    keys: () => (use() ? inner!.keys() : [...mem.keys()]),
    update(k, update) { if (inner) return inner.update(k, update); mem.set(k, update(mem.get(k) ?? null)); },
    flush: () => { if (inner) inner.flush(); },
    open(file) { inner = jsonStorage(file); },
  };
}

/* ---------- child processes: the natives of native/src/proc.rs, for Ed.proc (src/proc.ts) ----------
   Each child's events go to the function its spawn was given, the exit last. */
const children = new Map<number, EdHostProcHandler>();
const deliver: EdNativeProcHandler = (id, kind, data) => {
  const on = children.get(id);
  if (!on) return;
  if (kind === 'exit') children.delete(id);
  on(kind, data);
};
const proc: EdHostProc = {
  pinnedLaunches: N.procPinsAvailable?.() === true,
  supportsStartGate: N.procStartGateAvailable?.() === true,
  vcProgram: N.vcProgram,
  ...(N.gitViewOpen && N.gitViewClose ? { gitView(common: string, object: string, refs: string, data: string) {
    const path = N.gitViewOpen!(common, object, refs, data);
    return { path, close: () => N.gitViewClose!(path) };
  } } : {}),
  ...(N.jjTomlCopy && N.gitViewClose ? { jjTomlCopy(text: string) {
    const path = N.jjTomlCopy!(text);
    return { path, close: () => N.gitViewClose!(path) };
  } } : {}),
  ...(N.jjViewOpen && N.jjViewClose ? { jjView(repoId: string | null, repoDir: string, workspaceId: string | null, workspaceDir: string) {
    const path = N.jjViewOpen!(repoId, repoDir, workspaceId, workspaceDir);
    return { path, close: () => N.jjViewClose!(path) };
  } } : {}),
  ...(N.gitIndex ? { gitIndex: (action: EdIndexAction, path: string, revision: string, guard?: EdIndexGuard) =>
    fileIo<string | null>((done, fail) => N.gitIndex!(action, path, revision, guard ? JSON.stringify(guard) : '', (value, error) =>
      error ? fail(new Error(error)) : done(value))) } : {}),
  ...(N.procOpenCwd && N.procCwdValid && N.procCloseCwd ? { openCwd(name: string | null): EdCheckedCwd {
    const path = resolve(name ?? CWD), real = N.realpath(path);
    if (!real) throw new Error('Cannot resolve compile directory');
    const id = N.procOpenCwd!(path, real);
    return { path: real, id, valid: () => N.procCwdValid!(id), revision: () => N.procCwdRevision?.(id) ?? null, close: () => N.procCloseCwd!(id) };
  } } : {}),
  // An explicitly empty variable (e.g. JJ_CONFIG) is distinct from an absent one.
  environment: N.env,
  executable(path) {
    if (!path.startsWith('/')) return null;
    try {
      const real = N.realpath(path);
      const entry = real && N.lstat(real);
      return real && entry && entry.kind === 'file' && (entry.mode & 0o111) ? real : null;
    } catch { return null; }
  },
  spawn(argv, opts, on) {
    globalThis.__native.handlers.proc = deliver;
    // Forward review stamps unchanged: the native must check the opened descriptors, not these pathnames.
    const id = N.procSpawn!(argv, opts);
    children.set(id, on);
    return id;
  },
  write: (id, text) => N.procWrite!(id, text),
  closeStdin: id => N.procCloseStdin!(id),
  kill: (id, signal) => N.procKill!(id, signal),
};

/* ---------- tree-sitter: the natives of native/src/syntax.rs, for Ed.syntax (src/syntax.ts) ---------- */
const syntax: EdHostSyntax = {
  parse: (grammar, text) => N.synParse!(grammar, text),
  edit: (tree, pos, del, ins) => N.synEdit!(tree, pos, del, ins),
  query: (tree, kind, start, end, matches) => N.synQuery!(tree, kind, start, end, matches),
  nodes: (tree, start, end) => N.synNodes!(tree, start, end),
  free: tree => N.synFree!(tree),
};
globalThis.__native.handlers.syntax = trees => globalThis.Ed.syntax!.changed(trees);

function makeWorkerSource(source: string): EdPoolThread | null {
  const thread: EdPoolThread = {
    closed: false,
    onmessage: null,
    onerror: null,
    postMessage(data, transfer) { if (!thread.closed) N.workerPost(id!, data, transfer); },
    terminate() {
      if (thread.closed) return;
      thread.closed = true;
      N.workerTerminate(id!);
    },
  };
  const id = N.workerCreate(source, (data, error) => {
    if (thread.closed) return;
    try {
      if (error === undefined) thread.onmessage?.({ data });
      else {
        thread.closed = true;
        thread.onerror?.({ message: error, preventDefault() {} });
      }
    } catch (e) { console.error(e); }
  });
  return id === null ? null : thread;
}

let warnedProgramEncoding = false;
/* The Rust worker owns the process and deadline. Poll from the existing desktop event loop so an
   awaited program does not block timers, redisplay, or input. */
function runProgram(program: string, args: string[], input: string | number | null, timeoutMs: number,
  onOutput?: (stdout: string, stderr: string) => void,
  register?: (cancel: () => void, authorizeCommit?: () => void) => void,
  outputFile?: string, sshGeneration?: number, rawStdout = false, stagedWrite = false, streamStdout = false): Promise<EdProgramResult> {
  const { promise, resolve } = Promise.withResolvers<EdProgramResult>();
  let id: number;
  try { id = N.programStart(program, args, input, timeoutMs, sshGeneration, outputFile); }
  catch (e) { resolve({ status: 'error', stdout: '', stderr: '', error: String(e) }); return promise; }
  let stdout = '', stderr = '', stdoutInvalidUtf8 = false;
  const stdoutChunks: string[] | undefined = sshGeneration === undefined || streamStdout ? undefined : [];
  let stdoutBytes = 0;
  const poll = () => {
    const update = N.programPoll(id, rawStdout);
    if (update) {
      if (stdoutChunks) {
        if (update.stdout) stdoutChunks.push(update.stdout);
        stdoutBytes += update.stdoutBytes;
      } else if (!streamStdout) stdout += update.stdout;
      stderr += update.stderr;
      stdoutInvalidUtf8 ||= update.stdoutInvalidUtf8 === true;
      if (!warnedProgramEncoding && ((sshGeneration === undefined && update.stdoutInvalidUtf8) || update.stderrInvalidUtf8)) {
        warnedProgramEncoding = true;
        globalThis.Ed.message('Subprocess output contained malformed UTF-8; replaced invalid bytes');
      }
      if (onOutput && (update.stdout || update.stderr)) {
        try { onOutput(update.stdout, update.stderr); } catch (e) { console.error(e); }
      }
      if (update.status) {
        resolve({ ...update, status: update.status, stdout, stderr, stdoutInvalidUtf8, stdoutChunks, stdoutBytes });
        return;
      }
    }
    setTimeout(poll, 15);
  };
  setTimeout(poll, 0);
  register?.(() => N.programCancel(id), stagedWrite ? () => N.sshCommitAuthorize(id) : undefined);
  return promise;
}

/* Per evaluator, not shared with another V8 context or with edwind. The snapshot's map starts empty. */
function moduleLoader(suffix: string): EdHostModules {
  const states = new Map<string, 'loading' | 'loaded' | 'failed'>();
  return { suffix, installedDir: name => N.moduleInstalledDir(name), load(name) {
    if (name.startsWith('edwin:scm/')) return false;  // the virtual directory of shipped Scheme sources
    const S = globalThis.Scheme;
    const error = (message: string) => new S.SchemeError('module-error', message);
    if (name === '' || name.includes('\0') || /^[a-z][a-z\d+.-]*:\/\//i.test(name)) throw error(`Not a local module path: ${name}`);
    // Leave '..' for the OS to resolve after symlinks.
    const absolute = name.startsWith('~/')
      ? `${HOME.endsWith('/') ? HOME : HOME + '/'}${name.slice(2).replace(/^\/+/, '')}`
      : join(CWD, name);
    let resolved: string | null;
    try { resolved = N.modulePath(absolute); }
    catch (e) { throw error(String(e instanceof Error ? e.message : e)); }
    if (resolved === null) return false;
    const path = resolved;
    switch (states.get(path)) {
      case 'loaded': return true;
      case 'loading': throw error(`Recursive module initialization: ${path}`);
      case 'failed': throw error(`Previous module initialization failed: ${path} (restart Edwin to retry)`);
    }
    states.set(path, 'loading');
    const pending: [string, SchemeProcedure][] = [];
    const pointers = new WeakMap<object, unknown>();
    const bridge: EdModuleBridge = (...a) => {
      switch (a[0]) {
        case 'error': return error(a[1]);
        case 'intern': return S.intern(a[1]);
        case 'symbolName': return S.sym(a[1], 'module symbol_name').name;
        case 'nil': return S.NIL;
        case 'isNil': return a[1] === S.NIL;
        case 'cons': return S.cons(a[1], a[2]);
        case 'car': return S.car(a[1]);
        case 'cdr': return S.cdr(a[1]);
        case 'call': {
          const result = S.callProc(a[1] instanceof S.Sym ? S.gref(a[1].name) : a[1], a[2]);
          if (result instanceof Promise) throw error('Native modules cannot wait for an asynchronous Scheme call');
          return result;
        }
        case 'define': {
          const [, fnName, min, max, doc, call] = a;
          const fn: SchemeProcedure = args => {
            if (args.length < min || (max !== -1 && args.length > max)) {
              const expected = max === -1 ? `at least ${min}` : min === max ? min : `${min} to ${max}`;
              throw new S.SchemeError('wrong-number-of-arguments', `${fnName}: expected ${expected} arguments, got ${args.length}`);
            }
            return call(args);
          };
          fn.arity = min;
          fn.optional = max === -1 ? 0 : max - min;
          fn.rest = max === -1;
          fn.doc = doc;
          fn.nativeModule = path;
          fn.params = max === 0 ? '' : '…';
          pending.push([fnName, fn]);
          return;
        }
        case 'makeUser': {
          const object = { __print: () => '#<module-user-pointer>' };
          pointers.set(object, a[1]);
          return object;
        }
        case 'getUser': {
          const object = a[1];
          if (!object || typeof object !== 'object' || !pointers.has(object)) {
            throw S.typeErr('user pointer from this module', object, 'module get_user_ptr');
          }
          return pointers.get(object);
        }
      }
    };
    try {
      N.moduleLoad(path, bridge);
      for (const [fnName, fn] of pending) S.def(fnName, fn);
      states.set(path, 'loaded');
      return true;
    } catch (e) {
      states.set(path, 'failed');
      throw e;
    } finally {
      pending.length = 0;
    }
  } };
}

/* ---------- what both hosts below have ---------- */
function shippedConfig(): EdHost['config'] {
  const shipped = new Map<string, string>();
  return name => {
    const cached = shipped.get(name);
    if (cached !== undefined) return cached;
    const text = N.shippedConfig(name);
    if (text !== null) shipped.set(name, text);
    return text;
  };
}
function makePage(dark: boolean): EdHostPage {
  const attrs = new Map<string, unknown>(), vars = new Map<string, string>();
  return {
    getAttr: name => attrs.get(name),
    setAttr: (name, v) => { if (v === undefined || v === null) attrs.delete(name); else attrs.set(name, v); },
    getVar: name => vars.get(name) ?? '',
    setVar: (name, v) => { vars.set(name, String(v)); },
    prefersDark: () => dark,
    addStyle() {}, onResize() {}, onMedia() {}, onFontsLoaded() {},
  };
}
function runAll(fs: (() => void)[]) { for (const f of fs) { try { f(); } catch (e) { console.error(e); } } }

function createHost(opts: { storage?: EdHostStorage; dark?: boolean } = {}): EdHost {
  if (N.edwind()?.[0].startsWith('ssh://')) return remoteFrameHost();
  const suspend: (() => void)[] = [];
  const storage = opts.storage || deferredStorage();
  const tryRead = (p: string) => { try { return read(p); } catch (e) { return null; } };
  const host: EdHost = {
    kind: 'native', headless: true,
    localTimeZone: N.localTimeZone,
    storage, files,
    ...(N.procSpawn ? { proc } : {}),
    ...(N.synParse ? { syntax } : {}),
    config: shippedConfig(),
    userConfig: name => tryRead(join(CONFIG_DIR, name)),
    readFile: p => tryRead(p),
    page: makePage(opts.dark !== false),
    onSuspend(f) { suspend.push(f); },
    suspend() { runAll(suspend); if (storage.flush) storage.flush(); },
    whenLoaded(f) { f(); },
    /* The clipboard: kept here, and sent to the terminal (OSC 52) by whoever sets onClipboard. */
    clipboard: '', onClipboard: null,
    setClipboard(s) { this.clipboard = String(s); if (this.onClipboard) this.onClipboard(this.clipboard); },
    openUrl: (target, confirmed) => N.openExternal ? N.openExternal(target, confirmed) : 'Opening external files and URLs is not supported on this platform',
    onCspViolation() {},
    idle: f => setTimeout(f, 0),
    nextFrame: f => setTimeout(f, 0),
    workers: true, makeWorkerSource,
    get workerCount() { return N.workerCount(); },
    get dirs() { return { home: HOME, cwd: CWD, config: CONFIG_DIR, state: STATE_DIR }; },
    get loadPath() {
      const dirs = [join(CONFIG_DIR, 'lisp')], root = N.installedDataDir();
      if (root) dirs.push(join(root, 'modules/notmuch/1.0.0'));
      return dirs;
    },
    /* The program has started: its directories, its storage file. */
    init() {
      readDirs(); listCache = null;
      globalThis.EdPool.setSize(N.workerCount());
      this.runProgram = (program, args, input, timeout, output, register, file) =>
        runProgram(program, args, input, timeout, output, register, file === undefined ? undefined : resolve(file));
      if (storage.open) storage.open(join(STATE_DIR, 'storage.json'));
    },
  };
  const suffix = N.moduleSuffix();
  if (suffix !== null) host.modules = moduleLoader(suffix);
  return host;
}

/* ---------- the host of a frame attached over ssh ----------
   All Scheme in such a frame is the other machine's, whenever it runs and whatever the person does. This is all it
   has of this machine: written out member by member, never taken from the host above, and no Scheme variable, setting
   or moment changes it. Decided makes a new member of a host an error here until someone decides it. */
type Decided<T> = { [K in keyof Required<T>]: T[K] };

/* The files the person handed over, on the command line or by dropping them on the window: the name as given, and the
   true name it had then. Only the program adds to them. */
const handedOver = new Map<string, { shown: string; path: string }>();
const REFUSED = 'a file of this machine, which a frame attached over ssh does not open; open it in a plain edwin, or drop it on the window';
const refuse = (why = REFUSED): never => { throw new globalThis.Scheme.SchemeError('file-error', why); };
/* A lookup compares spellings only: a guess must not show which directories lead to a file. */
const spelling = (name: string) => name.replace(/\/(\.?\/)+/g, '/').replace(/^(\.\/)+/, '');
const realname = (path: string) => N.realpath(path);
/* Under Edwin's own state or configuration, which hold its logins and what it runs. */
function edwinsOwn(path: string) {
  const p = path.toLowerCase() + '/';
  return [CONFIG_DIR, STATE_DIR].some(d => [d, realname(d) ?? d].some(own => p.startsWith(own.toLowerCase() + '/')));
}
/* Hand over GIVEN, a path on this machine, and return the name the frame has for it: GIVEN itself, or for a DROPPED
   file its last name alone. One that may not be handed over is refused like any other file. */
function handOver(given: string, dropped = false) {
  const named = resolve(given), parent = realname(dirname(named));
  const path = realname(named) ?? (parent && join(parent, named.slice(named.lastIndexOf('/') + 1)));
  let shown = given;
  if (dropped) {
    const [, stem, end] = /([^/]+?)(\.[^./]*)?$/.exec(named) ?? ['', '', ''];
    shown = `./${stem}${end ?? ''}`;
    for (let n = 2; ; n++) {
      const taken = handedOver.get(spelling(shown));
      if (!taken || taken.path === path) break;
      shown = `./${stem} (${n})${end ?? ''}`;
    }
  }
  if (path && !N.stat(path)?.dir && !edwinsOwn(named) && !edwinsOwn(path)) handedOver.set(spelling(shown), { shown, path });
  return shown;
}
const handed = (name: string) => handedOver.get(spelling(name))?.path ?? null;
/* The handed-over file NAME, checked again at each use: no link has come to be on the way to it since. */
function reach(name: string) {
  const path = handed(name) ?? refuse();
  const same = N.lstat(path) ? realname(path) === path : realname(dirname(path)) === dirname(path);
  return same ? path : refuse('its name now leads to another file');
}
const shownName = (name: string) => handedOver.get(spelling(name))?.shown ?? name;

const handedTree: Decided<EdHostTree> = {
  entry: name => handed(name) ? N.lstat(reach(name)) : null,
  scan: async () => refuse(),
  names: () => refuse(), preflight: () => refuse(), rename: () => refuse(), copy: () => refuse(), removeAt: () => refuse(), mkdir: () => refuse(),
  list: undefined, probe: undefined, version: undefined, mtime: undefined, checkedListedReads: undefined, readListed: undefined,
};
const handedFiles: Decided<EdHostFiles> = {
  handedOnly: true,
  read: name => read(reach(name)),
  readDisk: (name, coding, known) => readDisk(reach(name), coding, known),
  readWithRevision: (name, coding, known, forExport) => readWithRevision(reach(name), coding, known, forExport),
  readForVisit: async (name, register, coding, known, expected, limit) => readForVisit(reach(name), register, coding, known, expected, limit),
  readForBoundedVisit: (name, limit, followLinks) => readForBoundedVisit(reach(name), limit, followLinks),
  readRegular: (name, limit) => readRegularDisk(reach(name), limit)?.text ?? null,
  readRegularDisk: (name, limit) => readRegularDisk(reach(name), limit),
  readRegularBytes: (name, limit) => readRegularBytes(reach(name), limit),
  readRegularTextAsync: async (name, limit) => readRegularTextAsync(reach(name), limit),
  preview: async (name, register) => files.preview(reach(name), register),
  write: (name, text, format) => write(reach(name), text, format),
  writeChecked: (name, text, format, expected, allowReadOnly, forExport) => writeChecked(reach(name), text, format, expected, allowReadOnly, forExport),
  writeCheckedAsync: async (name, rope, format, expected, allowReadOnly, check, beforeInPlace) =>
    writeCheckedAsync(reach(name), rope, format, expected, allowReadOnly, () => { reach(name); check(); }, beforeInPlace),
  diskState: (name, forExport, reviewed) => files.diskState!(reach(name), forExport, reviewed),
  diskStateAsync: async (name, baseline, register, strict) => diskStateAsync(reach(name), baseline, register, strict),
  stamp(name) { try { return N.fileStamp(reach(name)); } catch { return null; } },
  exists: name => handed(name) !== null && N.stat(reach(name)) !== null,
  sameFile: (a, b) => handed(a) !== null && handed(a) === handed(b),
  list: () => [...handedOver.values()].map(f => f.shown),
  resolve: shownName, truename: shownName, label: shownName,
  cwd: '/',
  tree: handedTree,
  remove: () => refuse(),
  projectFiles: async () => refuse(),
  readRegularLines: undefined, temp: undefined, entryIdentity: undefined, diagnosticIdentity: undefined, pathFromBytes: undefined,
  renameDestination: undefined, renameChecked: undefined, stateWriting: undefined,
};

function remoteFrameHost(): Decided<EdHost> {
  const suspend: (() => void)[] = [], kept = new Map<string, string>();
  return {
    kind: 'native', headless: true,
    /* As in the browser, for this session only. */
    storage: {
      get: k => kept.get(k) ?? null,
      set: (k, v) => { kept.set(k, String(v)); return true; },
      remove: k => { kept.delete(k); },
      keys: () => [...kept.keys()],
    },
    files: handedFiles,
    readFile(name) { try { return handed(name) && read(reach(name)); } catch { return null; } },
    config: shippedConfig(),
    userConfig: () => null,
    loadPath: ['edwin:scm'],
    page: makePage(true),
    onSuspend(f) { suspend.push(f); },
    suspend: () => runAll(suspend),
    whenLoaded(f) { f(); },
    /* main.ts sends a copy on only while it handles a key or a click, and then says so itself. */
    clipboard: '', onClipboard: null,
    setClipboard(s) { this.clipboard = String(s); this.onClipboard?.(this.clipboard); },
    openUrl(target) {
      this.clipboard = target;
      return this.onClipboard?.(target, ': the address, as links do not open from this frame')
        ? 'Links do not open from this frame; the address is on the clipboard' : 'Links do not open from this frame';
    },
    onCspViolation() {},
    idle: f => setTimeout(f, 0),
    nextFrame: f => setTimeout(f, 0),
    syntax: N.synParse ? syntax : undefined,
    workers: true, makeWorkerSource,
    get workerCount() { return N.workerCount(); },
    localTimeZone: N.localTimeZone,
    init() { globalThis.EdPool.setSize(N.workerCount()); },
    proc: undefined, runProgram: undefined, modules: undefined, dirs: undefined, asyncFiles: undefined,
    private: undefined, workersUnavailable: undefined, jobs: undefined, makeWorker: undefined,
    /* the browser's, and an embed's */
    pageStorage: undefined, browserStoragePrefix: undefined, browserConsoleOwner: undefined, allowPrivateBrowserWrites: undefined,
    bootIncludes: undefined, sources: undefined, loadLocalImage: undefined, releaseLocalImage: undefined, grantLocalImageAccess: undefined,
  };
}

globalThis.EdNativeHost = { createHost, handOver, handed, reach, resolve, truename, label, env, join, dirname, encodeFile, decodeFile,
  protectAgentCredential: path => { agentCredential = resolve(path); }, isAgentCredential: path => isAgentCredential(path),
  runSsh: (dest, port, command, input, generation, output, register, keepInput, rawStdout, stagedWrite, streamStdout) =>
    runProgram(dest, stagedWrite ? [port, command, 'ssh-write'] : keepInput ? [port, command, 'keep-stdin'] : [port, command],
      input, 120_000, output, register, undefined, generation, rawStdout, stagedWrite, streamStdout),
  get HOME() { return HOME; }, get CWD() { return CWD; },
  get CONFIG_DIR() { return CONFIG_DIR; }, get STATE_DIR() { return STATE_DIR; } };
})();
