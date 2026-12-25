/* Isolate pool: Scheme jobs use the same codec and worker loop on the desktop, edwind and the
   browser. Each worker also runs named JS jobs and caches read-only buffer mirrors by revision.
   Node loads the worker from server/worker.mts; native and browser run the core worker script. */
(function () {
'use strict';
/* ---------- types (erased) ---------- */
type PoolId = number | string;
type PoolVersions = Map<PoolId, number>;
interface PoolLimits { SCHEME_TIMEOUT: number; MIRROR_BUDGET: number }
/* the codec's trees: plain data, typed arrays, or a node tagged by $ */
type PoolEnc = boolean | number | string | bigint | ArrayBuffer | ArrayBufferView | PoolNode;
interface PoolBufHandle { $: 'b'; id: PoolId; name: string; pt: number; ver: number }
interface PoolList { $: 'l'; a: PoolEnc[]; t?: PoolEnc }
interface PoolSnapshot extends SchemeForeign { readonly revision: number }
type PoolNode =
  | { $: 'nil' } | { $: 'u' } | { $: 'eof' } | { $: 'y'; n: string } | { $: 'c'; c: number } | PoolList
  | { $: 'v'; a: PoolEnc[] } | { $: 'h' | 'equal-h'; e: [PoolEnc, PoolEnc][] } | { $: 'r'; t: string; f: PoolEnc[] }
  | { $: 'vals'; a: PoolEnc[] } | { $: 'rx'; s: string; f: string } | { $: 'e'; k: string; m: string; i: PoolEnc[] }
  | PoolBufHandle | { $: 'p'; v: PoolEnc } | { $: 'proc'; f: PoolEnc } | { $: 'ch'; id: number }
  | { $: 'snapshot'; revision: number; data: string };
/* what encode reports: the buffers met, procedures to ship, record types met */
interface PoolCodecMeta {
  buffers?: Set<EdBuffer>;
  ship?: (p: SchemeProcedure) => PoolEnc;
  record?: (rt: SchemeRecordType) => void;
  channels?: Map<number, Channel>;
  channelPayload?: boolean;
}
interface PoolCodec {
  encode(x: SchemeValue, meta?: PoolCodecMeta): PoolEnc;
  /* a Scheme value, or a JS job's plain data as it came */
  decode(x: unknown): SchemeValue;
  snapshot(text: string, revision: number): PoolSnapshot;
  hooks: {
    buffer: ((h: PoolBufHandle) => SchemeValue) | null;
    exportChannel?: (v: SchemeValue, channels: Map<number, Channel>) => number | undefined;
    importChannel?: (id: number) => SchemeValue;
  };
}
interface PoolCodecRealm { Scheme?: SchemeApi | null; EdCodec?: PoolCodec | null }
/* a thread's global object: a page worker's self, or server/worker.mts's stand-in */
interface PoolRealm extends PoolCodecRealm {
  L?: LispApi | null;
  EdPrims?: PoolPrims;
  JOBS: Record<string, EdPoolJobFn>;
  Rope: RopeConstructor;
  postMessage(m: PoolFromWorker, transfer?: ArrayBufferLike[]): void;
  importScripts(url: string | null): void;
  onmessage: ((ev: { data: PoolToWorker }) => void) | null;
}
interface PoolPrims { install(w: PoolWorkerState): void; setId(k: number): void }
/* a thread's copy of a buffer (rope null once dropped) */
interface PoolMirror {
  id: PoolId; name: string; ver: number; pt: number; rope: Rope | null; lastUse: number; dead?: boolean;
  __type: 'buffer';
  __print(): string;
}
interface PoolWorkerState {
  mirrors: Map<PoolId, PoolMirror>;
  state: Map<string, unknown>;
  k: number;
  cur: PoolMirror | null;
  req: number;
  t0: number;
  chars: number;
  touch: (r: PoolMirror) => void;
  report: (x: SchemeValue) => void;
  base?: Map<string, SchemeValue>;
}
/* an error as it crosses from a thread */
interface PoolWireError { kind: string; message: string; irritants?: PoolEnc[]; obj?: PoolEnc; stack?: string }
type PoolJobMsg =
  | { t: 'run'; req: number; name: string; args: unknown; timeout: number }
  | { t: 'map'; req: number; name: string; items: unknown[]; args: unknown; timeout: number }
  | { t: 'eval'; req: number; prelude: PoolEnc[]; form: PoolEnc; cur: PoolId | null; timeout: number; args?: undefined };
type PoolToWorker =
  | { t: 'init'; k: number; size: number; broadcast: PoolEnc[] }
  | { t: 'reset'; id: PoolId; name: string; ver: number; pt: number; text: string }
  | { t: 'edits'; id: PoolId; name?: string; ver: number; pt: number; ops: [pos: number, del: number, ins: string][] }
  | { t: 'drop'; id: PoolId }
  | { t: 'define'; name: string; url: string | null }
  | { t: 'broadcast'; form: PoolEnc; req?: number }
  | PoolJobMsg;
type PoolFromWorker =
  | { t: 'ready'; k: number; scheme: boolean; names: string[]; macros: string[] }
  | { t: 'done'; req: number; val: unknown; versions: PoolVersions; ms: number; evicted: PoolId[] }
  | { t: 'fail'; req: number; error: PoolWireError; versions: PoolVersions }
  | { t: 'progress'; req: number; x: unknown }
  | { t: 'send'; req: number; id: number; value: PoolEnc }
  | { t: 'out' | 'msg'; s: string; req?: number }
  | { t: 'bdone'; req: number; ok: boolean }
  | { t: 'defined'; name: string; url: string | null }
  | { t: 'define-failed'; name: string; url: string | null; error: string };
/* the Node host, when it makes the threads */
type PoolNodeHost = EdHost & { makeWorker(data: EdPoolWorkerData): EdPoolThread };
/* a condition or a JS error a job failed with */
interface PoolErr extends Error { kind?: string; irritants?: SchemeValue[] }
type PoolStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
interface PoolPromise extends EdPoolPromise { versions?: PoolVersions }
interface PoolJobDef { name: string; fn: EdPoolJobFn; src: string | null; depsSrc: string | null; localOnly: boolean }
interface PoolDef { value: unknown; enc: PoolEnc | null; data?: boolean }
interface PoolSlot {
  k: number; w: EdPoolThread | null; url: string | null; ready: boolean; scheme: boolean; busy: PoolJob | null; gen: number;
  /* the version of each buffer mirrored there, and the point and name last sent */
  mirrors: Map<PoolId, number>; meta: Map<PoolId, { pt: number; name: string }>;
  /* the definitions it holds ('g:' globals, 'm:' macros, 'r:' record types) by the value shipped */
  have: Map<string, unknown>;
  names: Set<string> | null; macros: Set<string> | null;
  ranScheme: boolean;
  lastUse: number; crashes: number[]; dead: boolean; retired: boolean; bootFails: number; withScheme: boolean;
  retrying?: boolean;
}
interface PoolJob {
  req: number; kind: 'run' | 'map' | 'eval'; priority: number; worker: number | undefined; affinity: unknown;
  timeout: number | undefined; tag: string | undefined; transfer: ArrayBufferLike[] | undefined; onProgress: ((v: unknown) => void) | undefined;
  onOutput?: (s: string) => void;
  buffers: Set<EdBuffer>; status: 'queued' | 'running' | 'done' | 'failed'; slot: PoolSlot | null; gen: number; timer: number;
  channels?: Map<number, Channel>;
  versions: PoolVersions | null; future: Future | null; parent: Future | null;
  cbs: { onDone?: (v: unknown, versions: PoolVersions) => void; onFail?: (e: PoolErr) => void } | null;
  added: string[] | null; name: string | null; args: unknown; items: unknown[] | null; form: PoolEnc | null;
  defs: Map<string, PoolDef> | null; cur: PoolId | null; convert: ((names: Set<string> | null) => void) | null; localFn: (() => SchemeValue) | null;
  promise: PoolPromise; res: (v: unknown) => void; rej: (e: unknown) => void; parts?: PoolJob[];
}
interface PoolHandler { onValue?: SchemeValue; onError?: SchemeValue; onFinally?: SchemeValue }
/* compile-time references, as Scheme.scanClosure collects them */
type PoolLookup = { macro: SchemeMacro; at: SchemeScope; index?: undefined } | { macro?: undefined; depth: number; index: number; at: SchemeScope };
interface PoolScan { scopes: Set<SchemeScope>; refs: [SchemeSym | SchemeAlias, PoolLookup | null][]; macros: [SchemeValue, PoolLookup | null][] }
interface PoolConverter {
  defs: Map<string, PoolDef>;
  encode: (v: SchemeValue) => PoolEnc;
  global: (name: string) => void;
  proc: (p: SchemeProcedure) => PoolEnc;
  walk: (datum: SchemeValue) => void;
  addDef: (key: string, value: unknown, enc: PoolEnc, data?: boolean) => void;
}
/* the word index of a text */
interface PoolWordIndex { n: number; words: string; lower: string; off: Int32Array; loff: Int32Array }
interface PoolGrepHit { target: EdBuffer | string | { id: PoolId; from: number; to: number }; hits: Int32Array; truncated: boolean }
/* A thread of edwind (server/worker.mts) runs this file in a realm with no editor to take the codec, the
   thread primitives and the message loop below from the file, since it may not build them from source
   text as the browser's blob does: the file stops here for it. */
if (!globalThis.Ed) { globalThis.EdPoolWorker = { codecModule, workerPrims, workerMain }; return; }
const Ed = globalThis.Ed, E = Ed.E, H = Ed.hooks, L: LispApi = globalThis.L, S = L.S;
const { intern, NIL, UNSPEC, listOf, arr, truthy, SchemeError, Sym, Pair } = L;
const { D, CMD } = L;

const nodeHost = Ed.host && typeof Ed.host.makeWorker === 'function' ? Ed.host as PoolNodeHost : null;
const nativeHost = Ed.host && typeof Ed.host.makeWorkerSource === 'function' ? Ed.host : null;
/* The native snapshot has no runtime CPU count. Its host sets the limit on restore/boot. */
const SIZE = nativeHost ? 1 : nodeHost?.workerCount ?? Math.min(6, Math.max(1, ((globalThis.navigator && navigator.hardwareConcurrency) || 2) - 1));
const DELTA_CAP = 4096;          // a mirror more than this many versions behind is reset, not patched (trimLog's own cutoff)
const MIRROR_BUDGET = 64 << 20;  // per worker: total mirror characters before LRU eviction
const SCHEME_TIMEOUT = 30000;    // watchdog limit for Scheme jobs in a worker (the main thread uses 8000)
const CRASH_LIMIT = 3, CRASH_WINDOW = 60000;
const WORKER_IDLE_MS = 30000;   // Node pool: retire workers after this long with no pool work
const NODE_WARM_WORKERS = 1;    // keep one ready for interactive jobs
const CAP = 50000;               // word index cap
const UI = 0, BATCH = 1;         // priorities
const JOB_LIMIT = 30000;         // a shard of :s or grep that runs longer (a regexp that backtracks) is stopped

/* ---------- codec: structured-clone-safe tagged trees; the same source runs in both realms ---------- */
function codecModule(g: PoolCodecRealm) {
  const S = g.Scheme!;
  if (!S) { g.EdCodec = null; return; }
  const hooks: PoolCodec['hooks'] = { buffer: null };    // set per realm: a buffer handle { id, name, pt, ver } -> the buffer or mirror
  const shipErr = (msg: string) => new S.SchemeError('ship-error', msg, []);
  const snapshotData = new WeakMap<PoolSnapshot, string>();
  function snapshot(data: string, revision: number): PoolSnapshot {
    const handle = Object.freeze({ revision, __print: () => '#<buffer-snapshot ' + revision + '>' });
    snapshotData.set(handle, data);
    return handle;
  }
  function snapshotArg(x: SchemeValue, who: string) {
    const data = snapshotData.get(x as PoolSnapshot);
    if (data === undefined) throw S.typeErr('buffer snapshot', x, who);
    return data;
  }
  S.D('snapshot-length', 'SNAPSHOT', 'Length of SNAPSHOT in UTF-16 code units.', ([x]) => snapshotArg(x, 'snapshot-length').length);
  S.D('snapshot-char-code', 'SNAPSHOT POS', 'UTF-16 code unit at one-based POS, or #f outside SNAPSHOT.', ([x, at]) => {
    const data = snapshotArg(x, 'snapshot-char-code'), p = S.int(at, 'snapshot-char-code') - 1;
    return p < 0 || p >= data.length ? false : data.charCodeAt(p);
  });
  S.D('snapshot-string', 'SNAPSHOT', 'The immutable text of SNAPSHOT.', ([x]) => snapshotArg(x, 'snapshot-string'));
  /* META.buffers collects every buffer met; META.ship turns a procedure into an (encoded) form;
     META.record is told the type of every record met (the converter ships it ahead of the data). */
  function encode(x: SchemeValue, meta?: PoolCodecMeta): PoolEnc {
    const active = new Set<SchemeValue>();
    const enc = (x: SchemeValue): PoolEnc => {
      if (x === true || x === false || typeof x === 'number' || typeof x === 'string' || typeof x === 'bigint') return x as boolean | number | string | bigint;
      if (x === S.NIL) return { $: 'nil' };
      if (x === S.UNSPEC || x === undefined || x === null) return { $: 'u' };
      if (x === S.EOF) return { $: 'eof' };
      if (x instanceof S.Sym) return { $: 'y', n: x.name };
      if (x instanceof S.Alias) return { $: 'y', n: (S.baseName(x) as SchemeSym).name };
      if (x instanceof S.Char) return { $: 'c', c: x.code };
      if (x instanceof S.Pair) {
        const a: PoolEnc[] = [], cells: SchemePair[] = []; let c: SchemeValue = x, n = 0;
        while (c instanceof S.Pair) {
          if (active.has(c)) throw shipErr('cannot send a cyclic structure to a thread');
          active.add(c); cells.push(c);
          a.push(enc(c.car)); c = c.cdr;
          if (++n > 10000000) throw shipErr('cannot send a list of more than 10 million cells to a thread');
        }
        const out: PoolList = { $: 'l', a };
        if (c !== S.NIL) out.t = enc(c);
        for (const p of cells) active.delete(p);
        return out;
      }
      if (typeof x === 'function') { if (meta && meta.ship) return { $: 'proc', f: meta.ship(x as SchemeProcedure) }; throw shipErr('cannot send ' + S.write(x) + ' to a thread'); }
      if (typeof x !== 'object') throw shipErr('cannot send ' + S.write(x) + ' to a thread');
      const data = snapshotData.get(x as PoolSnapshot);
      if (data !== undefined) {
        if (meta?.channelPayload) throw shipErr('a channel message cannot carry a buffer snapshot');
        return { $: 'snapshot', revision: (x as PoolSnapshot).revision, data };
      }
      if (ArrayBuffer.isView(x) || x instanceof ArrayBuffer) {
        if (meta?.channelPayload) throw shipErr('a channel message cannot carry a binary host object');
        return x;
      }
      if (meta?.channels) {
        const id = hooks.exportChannel?.(x, meta.channels);
        if (id !== undefined) return { $: 'ch', id };
      }
      if (active.has(x)) throw shipErr('cannot send a cyclic structure to a thread');
      active.add(x);
      try {
        if (Array.isArray(x)) return { $: 'v', a: x.map(enc) };
        if (x instanceof Map) { const e: [PoolEnc, PoolEnc][] = []; for (const [k, v] of x) e.push([enc(k), enc(v)]); return { $: x instanceof S.EqualTable ? 'equal-h' : 'h', e }; }
        if (x instanceof S.Record) { if (meta && meta.record) meta.record(x.type); return { $: 'r', t: x.type.name, f: x.fields.map(enc) }; }
        if (x instanceof S.Values) return { $: 'vals', a: x.vals.map(enc) };
        if (x instanceof RegExp) return { $: 'rx', s: x.source, f: x.flags };
        if (x instanceof S.SchemeError) return { $: 'e', k: x.kind, m: x.message, i: x.irritants.map(enc) };
        if ((x as SchemeForeign).__type === 'buffer' && !meta?.channelPayload) { if (meta && meta.buffers) meta.buffers.add(x as EdBuffer); return { $: 'b', id: (x as EdBuffer).id, name: (x as EdBuffer).name, pt: (x as EdBuffer).pt, ver: (x as EdBuffer).ver }; }
        if (x instanceof S.Param) return { $: 'p', v: enc(x.value) };
        throw shipErr('cannot send ' + S.write(x) + ' to a thread');
      } finally { active.delete(x); }
    };
    return enc(x);
  }
  const rtCache = new Map<string, SchemeRecordType>();
  function recordType(name: string) {
    const b = S.globals.get(name);
    if (b && b.value instanceof S.RecordType) return b.value;
    let rt = rtCache.get(name);
    if (!rt) { rt = new S.RecordType(name, []); rtCache.set(name, rt); }
    return rt;
  }
  function decode(x: unknown): SchemeValue {
    const dec = (x: PoolEnc | null): SchemeValue => {
      if (x === null) return S.UNSPEC;
      if (typeof x !== 'object') return x;
      if (ArrayBuffer.isView(x) || x instanceof ArrayBuffer) return x as unknown as SchemeValue;
      switch (x.$) {
        case 'nil': return S.NIL;
        case 'u': return S.UNSPEC;
        case 'eof': return S.EOF;
        case 'y': return S.intern(x.n);
        case 'c': return S.mkchar(x.c);
        case 'l': { const a = x.a.map(dec); return S.listOf(a, x.t === undefined ? S.NIL : dec(x.t)); }
        case 'v': return x.a.map(dec);
        case 'h': case 'equal-h': { const m = x.$ === 'equal-h' ? new S.EqualTable() : new Map<SchemeValue, SchemeValue>(); for (const [k, v] of x.e) m.set(dec(k), dec(v)); return m; }
        case 'r': return new S.Record(recordType(x.t), x.f.map(dec));
        case 'vals': return new S.Values(x.a.map(dec));
        case 'rx': return new RegExp(x.s, x.f);
        case 'e': return new S.SchemeError(x.k, x.m, x.i.map(dec));
        case 'b': return hooks.buffer ? hooks.buffer(x) : false;
        case 'p': return new S.Param(dec(x.v), null);
        case 'proc': return S.evalForm(dec(x.f));
        case 'ch': if (hooks.importChannel) return hooks.importChannel(x.id); throw shipErr('channel endpoints cannot be returned from a worker');
        case 'snapshot': {
          if (typeof x.data !== 'string') throw shipErr('invalid buffer snapshot data');
          return snapshot(x.data, x.revision);
        }
      }
      return x;   /* a plain object from a JS job stays as it is */
    };
    return dec(x as PoolEnc | null);
  }
  g.EdCodec = { encode, decode, hooks, snapshot };
}

/* ---------- worker side: the read-only buffer primitives of a thread (1-based, as editor-prims.ts) ---------- */
function workerPrims(self: PoolRealm) {
  const S = self.Scheme, L = self.L;
  if (!S || !L) return;
  const { D, listOf, signal } = L;
  let W: PoolWorkerState | null = null;    // the worker state: mirrors, cur, k, t0, touch, report
  const isBuf = (x: SchemeValue): x is PoolMirror => !!x && typeof x === 'object' && (x as SchemeForeign).__type === 'buffer';
  function live(m: SchemeValue) {
    if (!isBuf(m)) signal('wrong-type-argument', S!.intern('bufferp'), m);
    if ((m as PoolMirror).dead || !(m as PoolMirror).rope) throw new S!.SchemeError('buffer-killed', 'Buffer ' + (m as PoolMirror).name + ' was killed', [m]);
    W!.touch(m as PoolMirror);
    return m as PoolMirror & { rope: Rope };
  }
  const cur = () => { if (!W!.cur) throw new S.SchemeError('error', 'No current buffer in this thread: pass the buffer as an argument or with :buffers', []); return live(W!.cur); };
  const buf = (b: SchemeValue) => b === undefined || b === false ? cur() : live(b);
  const int = (x: SchemeValue) => { if (!Number.isInteger(x)) signal('wrong-type-argument', 'expected an integer, got', x); return x as number; };
  const given = (x: SchemeValue) => x !== undefined && x !== false;
  const pos = (m: PoolMirror & { rope: Rope }, x: SchemeValue) => { const p = int(x) - 1; if (p < 0 || p > m.rope.length) signal('args-out-of-range', x); return p; };
  const bol = (t: Rope, p: number) => p <= 0 ? 0 : t.lastIndexOf('\n', p - 1) + 1;
  const eol = (t: Rope, p: number) => { const k = t.indexOf('\n', p); return k < 0 ? t.length : k; };
  const lineCount = (r: Rope) => { const nl = r.newlines(); return r.length && r.charCodeAt(r.length - 1) === 10 ? nl : nl + 1; };
  const gre = (r: SchemeValue) => { if (!(r instanceof RegExp)) signal('wrong-type-argument', 'expected a regexp, got', r); return new RegExp((r as RegExp).source, (r as RegExp).flags.includes('g') ? (r as RegExp).flags : (r as RegExp).flags + 'g'); };
  D('current-buffer', '', 'The buffer this job was given (the first buffer argument or :buffers).', () => cur());
  D('buffer-list', '', 'The buffers mirrored on this thread.', () => listOf([...W!.mirrors.values()]));
  D('get-buffer', 'NAME', 'The mirrored buffer named NAME, or #f.', ([n]: SchemeValue[]) => { if (isBuf(n)) return n; for (const m of W!.mirrors.values()) if (m.name === n) return m; return false; });
  D('buffer-name', '&optional BUFFER', 'Name of BUFFER.', ([b]: SchemeValue[]) => buf(b).name);
  D('buffer-size', '&optional BUFFER', 'Number of characters in BUFFER.', ([b]: SchemeValue[]) => buf(b).rope.length);
  D('buffer-version', '&optional BUFFER', 'Version of the mirror of BUFFER (buffer-changed-since? on the main thread tells whether it is stale).', ([b]: SchemeValue[]) => buf(b).ver);
  D('bufferp', 'OBJECT', 'Non-#f if OBJECT is a buffer.', ([x]: SchemeValue[]) => isBuf(x));
  D('buffer?', 'OBJECT', 'Non-#f if OBJECT is a buffer.', ([x]: SchemeValue[]) => isBuf(x));
  D('point', '', 'Point of the current buffer when the job was posted.', () => cur().pt + 1);
  D('point-min', '', 'Always 1.', () => 1);
  D('point-max', '', 'One past the last character.', () => cur().rope.length + 1);
  D('buffer-string', '&optional BUFFER', 'The whole text.', ([b]: SchemeValue[]) => buf(b).rope.toString());
  D('buffer-substring', 'START END &optional BUFFER', 'Text between START and END.', ([s, e, b]: SchemeValue[]) => { const m = buf(b); let a = pos(m, s), z = pos(m, e); if (a > z) [a, z] = [z, a]; return m.rope.slice(a, z); });
  D('char-after', '&optional POS BUFFER', 'Character at POS (default point), or #f at the end.', ([p, b]: SchemeValue[]) => { const m = buf(b), k = given(p) ? pos(m, p) : m.pt; return k < m.rope.length ? S.mkchar(m.rope.codePointAt(k)!) : false; });
  D('line-number-at-pos', '&optional POS BUFFER', 'Line number of POS (default point).', ([p, b]: SchemeValue[]) => { const m = buf(b); return m.rope.lineOf(given(p) ? pos(m, p) : m.pt); });
  D('line-beginning-position', '&optional N BUFFER', 'Start of the line N-1 lines from the one holding point.', ([n, b]: SchemeValue[]) => {
    const m = buf(b), t = m.rope, k = (given(n) ? int(n) : 1) - 1;
    let p = bol(t, m.pt);
    if (k > 0) for (let i = 0; i < k; i++) { const e = t.indexOf('\n', p); if (e < 0) { p = bol(t, t.length); break; } p = e + 1; }
    else for (let i = 0; i < -k && p > 0; i++) p = bol(t, p - 1);
    return p + 1;
  });
  D('buffer-line-count', '&optional BUFFER', 'Number of lines.', ([b]: SchemeValue[]) => lineCount(buf(b).rope));
  D('buffer-lines', '&optional BUFFER FROM TO', 'The lines FROM..TO (1-based, inclusive; default all) as a list of strings.', ([b, f, t]: SchemeValue[]) => {
    const m = buf(b), r = m.rope, n = lineCount(r), a = given(f) ? Math.max(1, int(f)) : 1, z = given(t) ? Math.min(n, int(t)) : n, out: string[] = [];
    for (let i = a; i <= z; i++) { const s = r.lineStart(i); out.push(r.slice(s, eol(r, s))); }
    return listOf(out);
  });
  D('buffer-search-forward', 'STRING START &optional BUFFER', 'Position after the first STRING at or after START, or #f.', ([s, st, b]: SchemeValue[]) => {
    const m = buf(b); if (typeof s !== 'string') signal('wrong-type-argument', 'expected a string, got', s);
    const k = m.rope.indexOf(s as string, pos(m, st)); return k < 0 ? false : k + (s as string).length + 1;
  });
  D('buffer-re-search-forward', 'REGEXP START &optional BUFFER BOUND', 'The first match of REGEXP at or after START as (START . END), or #f.', ([re, st, b, bound]: SchemeValue[]) => {
    const m = buf(b), t = m.rope.toString(), r = gre(re);
    r.lastIndex = pos(m, st);
    const x = r.exec(t); if (!x) return false;
    const end = x.index + x[0].length;
    if (given(bound) && end > int(bound) - 1) return false;
    return new S.Pair(x.index + 1, end + 1);
  });
  D('buffer-matches', 'REGEXP &optional BUFFER', 'Every match of REGEXP as a list of (START . TEXT).', ([re, b]: SchemeValue[]) => {
    const m = buf(b), t = m.rope.toString(), r = gre(re), out: SchemePair[] = []; let x: RegExpExecArray | null;
    while ((x = r.exec(t))) { out.push(new S.Pair(x.index + 1, x[0])); if (x[0] === '') r.lastIndex++; }
    return listOf(out);
  });
  D('%with-current-buffer', 'BUFFER THUNK', 'Call THUNK with BUFFER current.', ([b, f]: SchemeValue[]) => { const saved = W!.cur; W!.cur = live(b); try { return L.apply(f, []); } finally { W!.cur = saved; } });
  L.evalText('(define-syntax with-current-buffer (syntax-rules () ((_ buffer body ...) (%with-current-buffer buffer (lambda () body ...)))))');
  D('in-thread?', '', '#t in a thread, #f on the main thread.', () => true);
  D('%thread-restore!', 'NAME', 'Give the global NAME back the value this thread booted with (a shipped redefinition is undone).', ([n]: SchemeValue[]) => { const v = W!.base && W!.base.get((n as SchemeSym).name); if (v !== undefined) S.gdef((n as SchemeSym).name, v); return S.UNSPEC; });
  D('thread-id', '', 'Index of this thread.', () => W!.k);
  D('thread-report', 'X', 'Send X to the future-progress handlers of this job.', ([x]: SchemeValue[]) => { W!.report(x); return S.UNSPEC; });
  const endpoints = new WeakMap<object, { id: number; req: number }>();
  const codec = self.EdCodec!;
  codec.hooks.importChannel = id => {
    const endpoint = { __print: () => '#<channel-sender>' };
    endpoints.set(endpoint, { id, req: W!.req });
    return endpoint;
  };
  D('channel-send!', 'CHANNEL VALUE', 'Send a copied message to CHANNEL on the owner.', ([c, x]: SchemeValue[]) => {
    const end = endpoints.get(c as object);
    if (!end || !W!.req || end.req !== W!.req) throw S.typeErr('channel sender for this job', c, 'channel-send!');
    self.postMessage({ t: 'send', req: end.req, id: end.id, value: codec.encode(x, { channelPayload: true }) });
    return S.UNSPEC;
  });
  D('thread-elapsed', '', 'Milliseconds since this job started.', () => performance.now() - W!.t0);
  D('message', 'FORMAT . ARGS', 'Show a message in the echo area of the editor and log it in *Messages*.', ([f, ...a]: SchemeValue[]) => {
    if (f === false) { self.postMessage({ t: 'msg', s: '', req: W!.req }); return false; }
    const s = S.fmt(S.str(f, 'message'), a); self.postMessage({ t: 'msg', s, req: W!.req }); return s;
  });
  self.EdPrims = { install(w) { W = w; }, setId(k) { S.gdef('%thread-id', k); } };
}

/* ---------- worker side: the message loop ---------- */
function workerMain(self: PoolRealm, limits: PoolLimits) {
  const S = self.Scheme || null, L = self.L || null, codec = self.EdCodec || null;
  const W: PoolWorkerState = { mirrors: new Map(), state: new Map(), k: -1, cur: null, req: 0, t0: 0, chars: 0, touch: () => {}, report: () => {} };
  const mirrors = W.mirrors;
  let useN = 0;
  const mkMirror = (id: PoolId, name: string, ver: number, pt: number, rope: Rope | null): PoolMirror => ({ id, name, ver, pt, rope, lastUse: 0, __type: 'buffer', __print() { return '#<buffer ' + this.name + '>'; } });
  if (S) {
    S.watchdog.limitMs = limits.SCHEME_TIMEOUT;
    S.hooks.output = s => self.postMessage({ t: 'out', s, req: W.req });
    codec!.hooks.buffer = h => mirrors.get(h.id) || Object.assign(mkMirror(h.id, h.name, h.ver, h.pt, null), { dead: true });
    self.EdPrims!.install(W);
  }
  function setMirror(id: PoolId, name: string, ver: number, pt: number, rope: Rope) { const old = mirrors.get(id); if (old) { W.chars -= old.rope!.length; old.rope = null; old.dead = true; } mirrors.set(id, mkMirror(id, name, ver, pt, rope)); W.chars += rope.length; }
  function dropMirror(id: PoolId) { const old = mirrors.get(id); if (old) { W.chars -= old.rope!.length; old.rope = null; old.dead = true; mirrors.delete(id); } }
  /* After a job: drop the least recently used mirrors the job did not read until the budget holds. */
  function evict(used: Set<PoolId>) {
    const out: PoolId[] = [];
    while (W.chars > limits.MIRROR_BUDGET) {
      let lru: PoolMirror | null = null;
      for (const m of mirrors.values()) if (!used.has(m.id) && (!lru || m.lastUse < lru.lastUse)) lru = m;
      if (!lru) break;
      out.push(lru.id); dropMirror(lru.id);
    }
    return out;
  }
  const errMsg = (e: any) => S ? S.errorMessage(e) : (e && e.message) || String(e); // any: whatever was thrown
  function encodeSafe(x: SchemeValue) { try { return codec!.encode(x); } catch (e) { return S!.write(x); } }
  function encodeError(e: any): PoolWireError { // any: whatever the job threw
    if (S && e instanceof S.SchemeError) return { kind: e.kind === 'scheme-interrupt' ? 'thread-timeout' : e.kind, message: e.message, irritants: e.irritants.map(encodeSafe) };
    if (S && e instanceof S.Raise) return { kind: 'raise', message: S.errorMessage(e), obj: encodeSafe(e.obj) };
    if (e instanceof RangeError) return { kind: 'error', message: 'Stack overflow' };
    if (S && e instanceof S.Escape) return { kind: 'error', message: 'Escape procedure called outside its extent' };
    return { kind: 'job-error', message: e && e.message !== undefined ? e.message : String(e), stack: e && e.stack };
  }
  /* Typed arrays and ArrayBuffers up to two levels deep in VAL are transferred, not copied. */
  function collectTransfer(val: unknown, extra: ArrayBufferLike[]) {
    const set = new Set(extra);
    const add = (x: unknown, depth: number) => {
      if (!x || typeof x !== 'object') return;
      if (ArrayBuffer.isView(x)) { if (x.buffer instanceof ArrayBuffer) set.add(x.buffer); return; }
      if (x instanceof ArrayBuffer) { set.add(x); return; }
      if (depth >= 2) return;
      if (Array.isArray(x)) for (const y of x) add(y, depth + 1);
      else if (Object.getPrototypeOf(x) === Object.prototype) for (const k in x) add((x as Record<string, unknown>)[k], depth + 1);
    };
    add(val, 0);
    return [...set];
  }
  const evalEncoded = (f: PoolEnc) => S!.evalForm(codec!.decode(f));
  function makeCtx(m: PoolJobMsg, versions: PoolVersions, used: Set<PoolId>, extra: ArrayBufferLike[]): EdPoolCtx {
    const get = (id: PoolId) => { const r = mirrors.get(id); if (!r) throw new Error('buffer ' + id + ' is not mirrored on this worker'); versions.set(id, r.ver); r.lastUse = ++useN; used.add(id); return r; };
    return { buffer: id => get(id).rope!.toString(), rope: id => get(id).rope, version: id => get(id).ver, args: m.args, state: W.state, worker: W.k,
      progress: x => self.postMessage({ t: 'progress', req: m.req, x }), scheme: S ? { S, L } as { S: SchemeApi; L: LispApi } : null, transfer: ab => extra.push(ab) };
  }
  function runJob(m: PoolJobMsg) {
    W.req = m.req; W.t0 = performance.now();
    /* a Map, not an object: it keeps a shared buffer's string id apart from a local buffer's number */
    const versions: PoolVersions = new Map(), used = new Set<PoolId>(), extra: ArrayBufferLike[] = [];
    W.touch = r => { versions.set(r.id, r.ver); r.lastUse = ++useN; used.add(r.id); };
    W.report = x => self.postMessage({ t: 'progress', req: m.req, x: codec!.encode(x) });
    const ctx = makeCtx(m, versions, used, extra);
    if (L) L.resetOps();
    if (S) S.watchdog.limitMs = m.timeout || limits.SCHEME_TIMEOUT;
    try {
      let val: unknown;
      if (m.t === 'run' || m.t === 'map') {
        const job = self.JOBS[m.name];
        if (!job) throw new Error('no such job: ' + m.name);
        val = m.t === 'run' ? job(m.args, ctx) : m.items.map(it => job(it, ctx));
      } else {
        if (!S) throw new Error('this worker does not run Scheme');
        W.cur = m.cur !== null && m.cur !== undefined ? mirrors.get(m.cur) || null : null;
        for (const f of m.prelude) evalEncoded(f);
        val = codec!.encode(S.evalForm(codec!.decode(m.form)));
      }
      const transfer = collectTransfer(val, extra);
      self.postMessage({ t: 'done', req: m.req, val, versions, ms: performance.now() - W.t0, evicted: evict(used) }, transfer);
    } catch (e) {
      self.postMessage({ t: 'fail', req: m.req, error: encodeError(e), versions });
    } finally { W.req = 0; W.cur = null; W.touch = () => {}; W.report = () => {}; }
  }
  self.onmessage = ev => {
    const m = ev.data;
    switch (m.t) {
      case 'init':
        W.k = m.k;
        if (S) { self.EdPrims!.setId(m.k); for (const f of m.broadcast) { try { evalEncoded(f); } catch (e) { self.postMessage({ t: 'out', s: 'broadcast failed: ' + errMsg(e) + '\n' }); } } }
        W.base = new Map();
        if (S) for (const [n, b] of S.globals) { const v = b.value; if (v !== undefined) W.base.set(n, v); }
        self.postMessage({ t: 'ready', k: m.k, scheme: !!S, names: [...W.base.keys()], macros: S ? [...S.macros.keys()] : [] });
        break;
      case 'reset': setMirror(m.id, m.name, m.ver, m.pt, new self.Rope(m.text)); break;
      case 'edits': { const r = mirrors.get(m.id); if (!r) break; W.chars -= r.rope!.length; for (const o of m.ops) r.rope!.splice(o[0], o[1], o[2]); W.chars += r.rope!.length; r.ver = m.ver; r.pt = m.pt; if (m.name !== undefined) r.name = m.name; break; }
      case 'drop': dropMirror(m.id); break;
      case 'define': try { self.importScripts(m.url); self.postMessage({ t: 'defined', name: m.name, url: m.url }); } catch (e) { self.postMessage({ t: 'define-failed', name: m.name, url: m.url, error: String(e) }); } break;
      case 'broadcast': { let ok = true; try { evalEncoded(m.form); } catch (e) { ok = false; self.postMessage({ t: 'out', s: 'broadcast failed: ' + errMsg(e) + '\n' }); } if (m.req) self.postMessage({ t: 'bdone', req: m.req, ok }); break; }
      case 'run': case 'map': case 'eval': runJob(m); break;
    }
  };
}

/* ---------- main side: the codec and the blob ---------- */
const mainG: PoolCodecRealm = { Scheme: S };
codecModule(mainG);
const codec = mainG.EdCodec!;
const bufferById = (id: PoolId) => E.buffers.find(b => b.id === id) || Ed.allMinibufs().find(m => m.id === id) || null;
codec.hooks.buffer = h => bufferById(h.id) || false;

const hasScheme = !!(globalThis.schemeSource && globalThis.runtimeSource);
const canWorkers = Ed.host.workers !== false && !!Ed.LEX_SOURCE && (nodeHost ? !!nodeHost.jobs
  : !!globalThis.ropeSource && (!!nativeHost || (typeof Worker === 'function' && typeof Blob === 'function')));
const registry = new Map<string, PoolJobDef>();         // job name -> { name, fn, src, depsSrc, localOnly }
/* Every job of server/jobs.mts is known from the start: a server module runs its own without a define call. */
if (nodeHost && nodeHost.jobs) for (const [name, fn] of nodeHost.jobs.fns) registry.set(name, { name, fn, src: null, depsSrc: null, localOnly: false });
/* Node loads from files. The other hosts consume the same classic worker script. */
let nativeSource: string | null = null;
function makeWorker(s: PoolSlot): EdPoolThread | null {
  if (nodeHost) return nodeHost.makeWorker({ k: s.k, withScheme: s.withScheme, lexSource: Ed.LEX_SOURCE, limits: { SCHEME_TIMEOUT, MIRROR_BUDGET } });
  if (nativeHost) return nativeHost.makeWorkerSource!(nativeSource ??= workerSource(s.withScheme));
  s.url = buildUrl(s.withScheme);
  return new Worker(s.url) as unknown as EdPoolThread;
}
/* edwind's threads hold the process only while work is outstanding (a job, a broadcast, a boot), so a
   process whose main thread is done ends without terminating them; a Web Worker has no ref or unref. */
type PoolTimer = number & { unref?: () => void };
let retireTimer: PoolTimer | undefined;
function hasWork() { return pending.size > 0 || bWaiters.size > 0 || spawning > 0 || ui.length > 0 || batch.length > 0; }
function updateRefs() {
  if (!nodeHost) return;
  const live = hasWork();
  for (const s of slots) if (s && s.w) { if (live) s.w.ref!(); else s.w.unref!(); }
  if (live) {
    if (retireTimer !== undefined) { clearTimeout(retireTimer); retireTimer = undefined; }
  } else if (retireTimer === undefined && aliveCount() > NODE_WARM_WORKERS) {
    retireTimer = setTimeout(() => {
      retireTimer = undefined;
      if (hasWork()) return;
      // A retained Scheme slot can serve as the warm worker. Otherwise prefer Scheme over JS-only.
      let warm: PoolSlot | undefined;
      for (const s of slots) {
        if (!s?.w) continue;
        if (s.ranScheme) { warm = s; break; }
        if (!warm || (s.scheme && !warm.scheme)) warm = s;
      }
      for (const s of slots) {
        if (!s?.w || s === warm) continue;
        // `define-thread-local` initializes every Scheme worker; arbitrary Scheme jobs can also
        // leave globals or mutate objects that a subsequent job will see. Neither is a cache.
        if (!s.ranScheme && !(s.scheme && threadLocal.size)) retire(s);
      }
      for (const [key, k] of lastSlotFor) if (!slots[k]?.w) lastSlotFor.delete(key);
    }, WORKER_IDLE_MS);
    retireTimer.unref?.();
  }
}
const urls: Record<'true' | 'false', string | null> = { true: null, false: null };
const jobSource = (j: PoolJobDef) => 'JOBS[' + JSON.stringify(j.name) + '] = (function () { ' + j.depsSrc + '\nreturn (' + j.src + '); })();';
function workerSource(withScheme: boolean) {
  return [
    'self.window = self;',
    globalThis.ropeSource,
    withScheme ? globalThis.schemeSource : '',
    withScheme ? globalThis.runtimeSource : '',
    Ed.LEX_SOURCE,
    '(' + codecModule.toString() + ')(self);',
    'self.JOBS = Object.create(null);',
    ...[...registry.values()].map(jobSource),
    withScheme ? '(' + workerPrims.toString() + ')(self);' : '',
    '(' + workerMain.toString() + ')(self, ' + JSON.stringify({ SCHEME_TIMEOUT, MIRROR_BUDGET }) + ');',
  ].join('\n');
}
function buildUrl(withScheme: boolean) {
  const key = withScheme ? 'true' : 'false';
  return urls[key] ??= URL.createObjectURL(new Blob([workerSource(withScheme)], { type: 'text/javascript' }));
}
function invalidateUrls() { for (const k of ['true', 'false'] as const) if (urls[k]) { try { URL.revokeObjectURL(urls[k]!); } catch (e) { /* gone */ } urls[k] = null; } }

/* ---------- slots ---------- */
const slots: (PoolSlot | undefined)[] = [];
let size = SIZE, spawning = 0, gaveUp = false;
let schemeState: 'unknown' | 'yes' | 'no' = 'unknown';        // 'yes' or 'no' once a worker booted
let baseNames: Set<string> | null = null, baseMacros: Set<string> | null = null;   // the globals and macros of a booted Scheme worker (what a ship can leave out)
let readyWaiter: PromiseWithResolvers<boolean> | undefined;
let useTick = 0, reqN = 0;
const pending = new Map<number, PoolJob>();          // req -> running job
const ui: PoolJob[] = [], batch: PoolJob[] = [];          // queues
const broadcastLog: { form: SchemeValue; enc: PoolEnc }[] = [];            // { form, enc }: replayed in every init
const broadcastNames = new Map<string, SchemeValue>();   // global name -> the main-thread value a broadcast defined
const bWaiters = new Map<number, { slots: Set<PoolSlot>; resolve: () => void }>();
const lastSlotFor = new Map<unknown, number>();      // affinity key -> k
const threadLocal = new Set<string>();      // names never copied by shipping (define-thread-local)
const mkErr = (kind: string, msg?: string) => new SchemeError(kind, msg || kind, []);
const jobsOf = (b: EdBuffer) => b._jobs || (b._jobs = new Map());
const idle = (f: () => void) => Ed.host.idle(f);

function mkSlot(k: number): PoolSlot {
  return { k, w: null, url: null, ready: false, scheme: false, busy: null, gen: 0, mirrors: new Map(), meta: new Map(), have: new Map(), names: null, macros: null,
    ranScheme: false, lastUse: 0, crashes: [], dead: false, retired: false, bootFails: 0, withScheme: hasScheme };
}
const aliveCount = () => slots.reduce((n, s) => n + (s && s.ready ? 1 : 0), 0);
const isOk = () => canWorkers && !gaveUp;
function spawn(k: number) {
  let s = slots[k];
  if (!s) s = slots[k] = mkSlot(k);
  if (s.w || s.dead || s.retrying || gaveUp) return s;
  s.retired = false;
  let w: EdPoolThread | null;
  try { w = makeWorker(s); }
  catch (e) { s.dead = true; checkDead(); return s; }
  if (!w) {
    // Native cancellation releases the slot only after the OS thread has exited.
    s.retrying = true;
    setTimeout(() => {
      s.retrying = false;
      if (s.k < size && (readyWaiter || ui.length || batch.length)) schedule();
    }, 4);
    return s;
  }
  spawning++;
  s.w = w; s.ready = false; s.scheme = false; s.mirrors = new Map(); s.have = new Map(); s.busy = null;
  s.ranScheme = false;
  w.onmessage = ev => { if (s.w === w) onMessage(s, ev.data); };
  w.onerror = ev => { if (ev && ev.preventDefault) ev.preventDefault(); if (s.w === w) onError(s, ev); };
  try { w.postMessage({ t: 'init', k, size, broadcast: broadcastLog.map(x => x.enc) }); } catch (e) { /* reported by onerror */ }
  updateRefs();
  return s;
}
function waitForReady() {
  if (aliveCount()) return Promise.resolve(true);
  if (!isOk()) return Promise.resolve(false);
  const { promise } = readyWaiter ??= Promise.withResolvers<boolean>();
  if (!spawning) spawnNext();
  return promise;
}
function finishReady(ok: boolean) {
  readyWaiter?.resolve(ok);
  readyWaiter = undefined;
}
function finishBroadcast(req: number, s: PoolSlot) {
  const bw = bWaiters.get(req);
  if (bw && bw.slots.delete(s) && !bw.slots.size) { bWaiters.delete(req); bw.resolve(); }
}
/* Fail a slot after two failed boots. No work has executed yet. */
function onError(s: PoolSlot, ev: { message: string } | null | undefined) {
  const msg = ev && ev.message ? ev.message : 'worker error';
  if (!s.ready) {
    s.bootFails++;
    const w = s.w; s.w = null;
    try { w!.terminate(); } catch (e) { /* gone */ }
    spawning = Math.max(0, spawning - 1);
    for (const req of bWaiters.keys()) finishBroadcast(req, s);
    if (s.bootFails >= 2) {
      s.dead = true; checkDead(); schedule();
      return;
    }
    setTimeout(() => { if (s.k < size && !s.retired) spawn(s.k); }, 0);
    return;
  }
  terminateSlot(s, 'thread-died', 'the thread crashed: ' + msg, true);
}
/* Stop the worker of S and fail its job. A later request may start a replacement. */
function terminateSlot(s: PoolSlot, kind: string, msg: string, isCrash: boolean) {
  const w = s.w; s.w = null;
  if (w) try { w.terminate(); } catch (e) { /* gone */ }
  if (!s.ready) spawning = Math.max(0, spawning - 1);
  s.ready = false; s.scheme = false; s.gen++; s.mirrors = new Map(); s.have = new Map();
  const job = s.busy; s.busy = null;
  if (job) { pending.delete(job.req); rejectJob(job, mkErr(kind, msg)); }
  for (const req of bWaiters.keys()) finishBroadcast(req, s);
  if (isCrash) {
    const now = performance.now();
    s.crashes = s.crashes.filter(t => now - t < CRASH_WINDOW); s.crashes.push(now);
    if (s.crashes.length >= CRASH_LIMIT) { s.dead = true; checkDead(); schedule(); return; }
  }
  schedule();
}
function retire(s: PoolSlot) {
  if (s.busy) { s.retired = true; return; }
  const w = s.w; s.w = null; s.retired = true;
  if (w) {
    if (!s.ready) spawning = Math.max(0, spawning - 1);
    try { w.terminate(); } catch (e) { /* gone */ }
    for (const req of bWaiters.keys()) finishBroadcast(req, s);
  }
  s.ready = false; s.scheme = false; s.gen++; s.lastUse = 0;
  s.mirrors.clear(); s.meta.clear(); s.have.clear(); s.names = null; s.macros = null;
}
function checkDead() {
  for (let k = 0; k < size; k++) if (!slots[k] || !slots[k]!.dead) return;
  giveUp();
}
function giveUp() {
  gaveUp = true;
  for (const q of [ui, batch]) for (const job of q.splice(0)) rejectJob(job, mkErr('thread-died', 'no thread is alive'));
  for (const b of E.buffers) if (b._jobs) b._jobs.clear();
  finishReady(false);
  updateRefs();
}
function onMessage(s: PoolSlot, m: PoolFromWorker) {
  switch (m.t) {
    case 'ready': {
      s.ready = true; spawning = Math.max(0, spawning - 1); s.scheme = m.scheme; s.names = new Set(m.names); s.macros = new Set(m.macros);
      s.bootFails = 0;
      for (const [n, v] of broadcastNames) s.have.set('g:' + n, v);
      if (!baseNames && m.scheme) { baseNames = s.names; baseMacros = s.macros; }
      if (m.scheme) schemeState = 'yes';
      else if (schemeState === 'unknown') schemeState = 'no';
      if (s.retired || s.k >= size) { retire(s); break; }
      finishReady(true);
      schedule(); break;
    }
    case 'done': { const job = pending.get(m.req); if (!job || job.slot !== s) break; for (const id of m.evicted || []) s.mirrors.delete(id); settleDone(s, job, m); break; }
    case 'fail': { const job = pending.get(m.req); if (!job || job.slot !== s) break; settleFail(s, job, m); break; }
    case 'progress': { const job = pending.get(m.req); if (job?.slot === s) progress(job, m.x); break; }
    case 'send': {
      const job = pending.get(m.req);
      if (job?.slot !== s) break;
      const channel = job.channels?.get(m.id);
      if (!channel) break;
      try { channel.send(m.value); }
      catch (e) { const c = asCondition(e); terminateSlot(s, c.kind!, c.message, false); }
      break;
    }
    case 'out': case 'msg': {
      const job = m.req && pending.get(m.req);
      if (job && job.slot === s && job.onOutput) job.onOutput(m.t === 'msg' ? m.s + '\n' : m.s);
      else if (m.t === 'out') appendMessages(s.k, m.s);
      else deliver(() => Ed.message(m.s), true);
      break;
    }
    case 'bdone': finishBroadcast(m.req, s); break;
    case 'defined': lateUrlDone(m.url); break;
    /* The thread could not load a job defined after it booted: it is replaced by one whose blob has the job. */
    case 'define-failed': lateUrlDone(m.url); retire(s); schedule(); break;
  }
  updateRefs();
}
/* Output of display/write in a thread: appended to *Messages*, each line prefixed with the thread. */
function appendMessages(k: number, s: string) {
  const mb = Ed.appendMessages(s, '[thread ' + k + '] ');
  if (Ed.windowFor(mb) && !E.mini) Ed.render();
}

/* ---------- jobs: queue, choice of worker, dispatch, settling ---------- */
function newJob(kind: PoolJob['kind'], opts?: EdPoolOpts) {
  opts = opts || {};
  const job = { req: ++reqN, kind, priority: opts.priority === 'ui' || opts.priority === UI ? UI : BATCH, worker: opts.worker, affinity: opts.affinity,
    timeout: opts.timeout, tag: opts.tag, transfer: opts.transfer, onProgress: opts.onProgress, buffers: new Set(), status: 'queued', slot: null, gen: 0,
    timer: 0, versions: null, future: null, parent: null, cbs: null, added: null, name: null, args: undefined, items: null, form: null, defs: null, cur: null, convert: null, localFn: null } as PoolJob;
  job.promise = new Promise((res, rej) => { job.res = res; job.rej = rej; });
  job.promise.req = job.req;
  job.promise.cancel = o => cancelJob(job, o && o.hard !== undefined ? !!o.hard : kind !== 'map');
  return job;
}
function enqueue(job: PoolJob) { (job.priority === UI ? ui : batch).push(job); schedule(); }
function removeFromQueue(job: PoolJob) { for (const q of [ui, batch]) { const i = q.indexOf(job); if (i >= 0) { q.splice(i, 1); return true; } } return false; }
function finishJob(job: PoolJob) {
  if (job.timer) { clearTimeout(job.timer); job.timer = 0; }
  pending.delete(job.req);
  if (job.slot && job.slot.busy === job) job.slot.busy = null;
  for (const b of job.buffers) if (b._jobs) b._jobs.delete(job.req);
  job.channels?.clear();
  updateRefs();
}
function resolveJob(job: PoolJob, val: unknown, versions?: PoolVersions) {
  if (job.status === 'done' || job.status === 'failed') return;
  finishJob(job); job.status = 'done';
  job.versions = versions || new Map(); job.promise.versions = job.versions;
  job.res(val);
  if (job.cbs && job.cbs.onDone) job.cbs.onDone(val, job.versions);
  if (job.future) settleFuture(job.future, 'done', val as SchemeValue, null, job.versions);
}
function rejectJob(job: PoolJob, e: unknown, versions?: PoolVersions) {
  if (job.status === 'done' || job.status === 'failed') return;
  const err = asCondition(e);
  finishJob(job); job.status = 'failed';
  job.versions = versions || new Map(); job.promise.versions = job.versions;
  job.rej(err);
  if (job.cbs && job.cbs.onFail) job.cbs.onFail(err);
  if (job.future) settleFuture(job.future, err.kind === 'thread-cancelled' ? 'cancelled' : 'failed', undefined, err, job.versions);
}
function cancelJob(job: PoolJob, hard: boolean) {
  if (job.status === 'queued') { removeFromQueue(job); rejectJob(job, mkErr('thread-cancelled', 'cancelled')); return true; }
  if (job.status === 'running') { if (hard && job.slot) terminateSlot(job.slot, 'thread-cancelled', 'cancelled', false); return true; }
  return false;
}
function cancelAll(tag?: string) { for (const q of [ui, batch]) for (const job of q.slice()) if (job.tag === tag) cancelJob(job, false); }
/* Run a job on the main thread when idle (no worker, or a job that could not be compiled there). */
function runLocally(job: PoolJob, fn: () => unknown) {
  job.status = 'running';
  idle(() => { try { resolveJob(job, fn(), new Map()); } catch (e) { rejectJob(job, e); } });
}
let scheduled = false;
function schedule() { if (scheduled) return; scheduled = true; queueMicrotask(() => { scheduled = false; runSchedule(); }); }
function sweepKilled() {
  const live = new Set(E.buffers.map(b => b.id)); for (const m of Ed.allMinibufs()) live.add(m.id);
  for (const s of slots) { if (!s || !s.w) continue; for (const id of [...s.mirrors.keys()]) if (!live.has(id)) { s.mirrors.delete(id); try { s.w.postMessage({ t: 'drop', id }); } catch (e) { /* dying */ } } }
  return live;
}
function runSchedule() {
  if (!canWorkers || gaveUp) { for (const q of [ui, batch]) for (const job of q.splice(0)) rejectJob(job, mkErr(gaveUp ? 'thread-died' : 'no-worker', gaveUp ? 'no thread is alive' : 'no worker')); return; }
  if (readyWaiter && !spawning && !aliveCount()) spawnNext();
  if (!ui.length && !batch.length) { updateRefs(); return; }
  const live = sweepKilled();
  let unpinned = 0, pinned = 0;
  for (const q of [ui, batch]) {
    for (let i = 0; i < q.length; ) {
      const job = q[i];
      let killed = null;
      for (const b of job.buffers) if (!live.has(b.id)) { killed = b; break; }
      if (killed) { q.splice(i, 1); rejectJob(job, mkErr('buffer-killed', 'Buffer ' + killed.name + ' was killed')); continue; }
      const s = pick(job);
      if (s) { q.splice(i, 1); dispatch(s, job); continue; }
      if (job.kind === 'eval' && job.worker === undefined && !canRunScheme()) { q.splice(i, 1); rejectJob(job, mkErr('no-worker', 'no Scheme worker')); continue; }
      if (job.worker !== undefined) {
        const t = slots[job.worker];
        if (job.worker >= size || (t && t.dead)) { q.splice(i, 1); rejectJob(job, mkErr('thread-died', 'thread ' + job.worker + ' is not available')); continue; }
        if (job.kind === 'eval' && (!hasScheme || (t?.ready && !t.retired && !t.scheme))) { q.splice(i, 1); rejectJob(job, mkErr('no-worker', 'no Scheme worker')); continue; }
        if (!t || !t.w) spawn(job.worker);
        pinned |= 1 << job.worker;
      } else unpinned++;
      i++;
    }
  }
  /* Each boot in progress can take one job, unless that slot has pinned work of its own. */
  for (const s of slots) if (s && s.k < size && !s.ready && !s.dead && (s.w || s.retrying) && !(pinned & (1 << s.k))) unpinned--;
  while (unpinned-- > 0 && spawnNext()) { /* grow to demand, up to size */ }
  updateRefs();
}
function spawnNext() {
  for (let k = 0; k < size && !gaveUp; k++) {
    const s = slots[k];
    if (!s || (!s.w && !s.dead && !s.retrying)) {
      const t = spawn(k);
      if (t.w || t.retrying) return true;
    }
  }
  return false;
}
function canRunScheme() {
  if (!hasScheme) return false;
  for (let k = 0; k < size; k++) {
    const s = slots[k];
    if (!s || (!s.dead && (!s.ready || s.retired || s.scheme))) return true;
  }
  return false;
}
/* The cost of bringing B up to date on S: 0 (current), the delta bytes (patchable) or the text (a reset). */
function syncCost(s: PoolSlot, b: EdBuffer) {
  const have = s.mirrors.get(b.id);
  if (have === b.ver) return 0;
  const log = b.log;
  if (have === undefined || !log.length || log[0].v > have + 1 || b.ver - have > DELTA_CAP) return b.rope.length;
  let k = log.length - 1, bytes = 0;
  while (k >= 0 && log[k].v > have) { bytes += log[k].ins.length + 16; k--; }
  return bytes > b.rope.length / 2 ? b.rope.length : bytes;
}
function pick(job: PoolJob) {
  let best: PoolSlot | null = null, bestCost = 0, bestAff = 0;
  for (const s of slots) {
    if (!s || !s.ready || s.busy || s.dead || s.retired || s.k >= size) continue;
    if (job.worker !== undefined && s.k !== job.worker) continue;
    if (job.kind === 'eval' && !s.scheme) continue;
    let cost = 0;
    for (const b of job.buffers) cost += syncCost(s, b);
    const aff = job.affinity !== undefined && lastSlotFor.get(job.affinity) === s.k ? 0 : 1;
    if (!best || cost < bestCost || (cost === bestCost && (aff < bestAff || (aff === bestAff && s.lastUse < best.lastUse)))) { best = s; bestCost = cost; bestAff = aff; }
  }
  return best;
}
/* Bring the mirror of B on S to b.ver: the edits since the mirror's version, or a fresh copy when
   the log no longer reaches back or the deltas outweigh half the text. Posted right before the job
   in the same synchronous call, so per-worker FIFO ordering makes the job see exactly b.ver. */
function syncTo(s: PoolSlot, b: EdBuffer) {
  const have = s.mirrors.get(b.id);
  if (have === b.ver) {
    /* Same text: only point or the name may have moved since the last sync. */
    const seen = s.meta.get(b.id);
    if (seen && seen.pt === b.pt && seen.name === b.name) return;
    s.w!.postMessage({ t: 'edits', id: b.id, name: b.name, ver: b.ver, pt: b.pt, ops: [] });
    s.meta.set(b.id, { pt: b.pt, name: b.name });
    return;
  }
  const log = b.log;
  let ops: [number, number, string][] | null = null;
  if (!(have === undefined || !log.length || log[0].v > have + 1 || b.ver - have > DELTA_CAP)) {
    let k = log.length - 1, bytes = 0;
    while (k >= 0 && log[k].v > have) { bytes += log[k].ins.length + 16; k--; }
    if (bytes <= b.rope.length / 2) { ops = []; for (let i = k + 1; i < log.length; i++) ops.push([log[i].pos, log[i].del.length, log[i].ins]); }
  }
  if (ops) s.w!.postMessage({ t: 'edits', id: b.id, name: b.name, ver: b.ver, pt: b.pt, ops });
  else s.w!.postMessage({ t: 'reset', id: b.id, name: b.name, ver: b.ver, pt: b.pt, text: b.text });
  s.mirrors.set(b.id, b.ver); s.meta.set(b.id, { pt: b.pt, name: b.name });
}
function buildMessage(job: PoolJob, s: PoolSlot): PoolJobMsg {
  if (job.kind === 'run') return { t: 'run', req: job.req, name: job.name!, args: job.args, timeout: job.timeout || 0 };
  if (job.kind === 'map') return { t: 'map', req: job.req, name: job.name!, items: job.items!, args: job.args, timeout: job.timeout || 0 };
  if (!job.form) job.convert!(s.names);
  const prelude: PoolEnc[] = []; job.added = [];
  /* A definition that copies data (a global's value, a captured variable) goes with every job: the
     value may have been changed in place since, or set! by an earlier job on this thread. Procedures,
     macros and record types are rebound, not changed in place, so a thread keeps them by identity. */
  for (const [key, d] of job.defs!) {
    if (d.data) prelude.push(d.enc!);
    else if (s.have.get(key) !== d.value) { prelude.push(d.enc!); s.have.set(key, d.value); job.added.push(key); }
  }
  return { t: 'eval', req: job.req, prelude, form: job.form!, cur: job.cur, timeout: job.timeout || 0 };
}
function dispatch(s: PoolSlot, job: PoolJob) {
  let msg: PoolJobMsg;
  try {
    msg = buildMessage(job, s);
    // A worker mirror is a single revision of an owned buffer, never a concatenation of live slices.
    for (const b of job.buffers) if (b.excerptList) throw mkErr('ship-error', 'Pass the excerpt sources, not the excerpt list, to a worker');
  } catch (e) { rejectJob(job, e instanceof Error ? e : mkErr('ship-error', String(e))); return; }
  for (const b of job.buffers) { syncTo(s, b); jobsOf(b).set(job.req, b.ver); }
  s.busy = job; s.lastUse = ++useTick; job.slot = s; job.gen = s.gen; job.status = 'running';
  if (job.affinity !== undefined) lastSlotFor.set(job.affinity, s.k);
  pending.set(job.req, job);
  if (job.future) job.future.status = 'running';
  try { s.w!.postMessage(msg, job.transfer || []); }
  catch (e) { rejectJob(job, mkErr('job-error', 'cannot send the job to a thread: ' + e.message)); return; }
  if (job.kind === 'eval') s.ranScheme = true;
  updateRefs();
  const ms = job.timeout ? (job.kind === 'eval' ? job.timeout + 1000 : job.timeout) : 0;
  if (ms) job.timer = setTimeout(() => { if (pending.get(job.req) === job) terminateSlot(s, 'thread-timeout', 'the job ran for more than ' + Math.round(ms / 1000) + ' s', false); }, ms);
}
function settleDone(s: PoolSlot, job: PoolJob, m: Extract<PoolFromWorker, { t: 'done' }>) {
  const versions = m.versions;
  let val = m.val;
  if (job.kind === 'eval') { try { val = codec.decode(val); } catch (e) { rejectJob(job, e, versions); schedule(); return; } }
  resolveJob(job, val, versions);
  if (s.retired || s.k >= size) retire(s);
  schedule();
}
function settleFail(s: PoolSlot, job: PoolJob, m: Extract<PoolFromWorker, { t: 'fail' }>) {
  if ((job.kind === 'run' || job.kind === 'map') && registry.has(job.name!) && m.error && m.error.kind === 'job-error' && m.error.message === 'no such job: ' + job.name) {
    /* The thread lacks a job defined after it booted (define-failed): run it on a fresh thread. */
    if (job.timer) { clearTimeout(job.timer); job.timer = 0; }
    pending.delete(job.req); s.busy = null; job.slot = null; job.status = 'queued';
    retire(s); enqueue(job);
    return;
  }
  if (job.kind === 'eval' && job.added) for (const k of job.added) s.have.delete(k);
  rejectJob(job, decodeError(m.error), m.versions);
  if (s.retired || s.k >= size) retire(s);
  schedule();
}
function boundOnMain(name: string) { try { const b = S.globals.get(name); return (!!b && b.value !== undefined) || S.macros.has(name); } catch (e) { return false; } }
function safeDecode(x: unknown) { try { return codec.decode(x); } catch (e) { return typeof x === 'string' ? x : L.write(x as SchemeValue); } }
/* An error that crossed from a thread, as a SchemeError: error-kind, error-message and guard work on it. */
function decodeError(e: PoolWireError | null | undefined) {
  if (!e || typeof e !== 'object') return mkErr('job-error', String(e));
  let msg = e.message || '';
  const kind = e.kind || 'job-error';
  if (kind === 'unbound-variable') { const m = /^Unbound variable: (.+)$/.exec(msg); if (m && boundOnMain(m[1])) msg = m[1] + ' is not available in a thread'; }
  const irr: SchemeValue[] = [];
  if (e.obj !== undefined) irr.push(safeDecode(e.obj));
  for (const i of e.irritants || []) irr.push(safeDecode(i));
  const err = new SchemeError(kind, msg, irr);
  if (e.stack) err.stack = e.stack;
  return err;
}
/* What a job threw on the main thread, as the condition a thread sends back for it (encodeError). */
function asCondition(e: unknown): PoolErr {
  if (e instanceof SchemeError) return e;
  if (e instanceof S.Raise) return new SchemeError('raise', S.errorMessage(e), [e.obj]);
  if (e instanceof RangeError) return mkErr('error', 'Stack overflow');
  if (e instanceof S.Escape) return mkErr('error', 'Escape procedure called outside its extent');
  const err = mkErr('job-error', e && (e as Error).message !== undefined ? (e as Error).message : String(e));
  if (e instanceof Error && e.stack) err.stack = e.stack;
  return err;
}
function progress(job: PoolJob, x: unknown) {
  if (job.onProgress) { try { job.onProgress(x); } catch (e) { console.error(e); } }
  const f = job.future;
  if (f && f.progressH.length) { const v = safeDecode(x); deliverFor(f, () => { for (const h of f.progressH) { L.resetOps(); L.apply(h, [v]); } }); }
}

/* ---------- JS API ---------- */
/* edwind (R15.3): a thread is the file server/worker.mts, which imports server/jobs.mts, so a job runs on a
   thread only under a name exported there; FN is then the main-thread version (what runs when the pool
   is off). A name jobs.mts lists in LOCAL_ONLY (jobs the core's browser files define by source) runs on
   the main thread. Any other name would need FN's source shipped to a thread: refused. */
function defineNode(name: string, fn: EdPoolJobFn) {
  if (typeof fn !== 'function') throw new Error('EdPool.define(' + name + '): expected a function');
  const jobs = nodeHost!.jobs;
  if (!jobs || jobs.localOnly.has(name)) { registry.set(name, { name, fn, src: null, depsSrc: null, localOnly: true }); return; }
  if (jobs.fns.has(name)) { registry.set(name, { name, fn, src: null, depsSrc: null, localOnly: false }); return; }
  throw new Error('EdPool.define(' + name + '): a function is not shipped to a thread in edwind; export the job as ' + JSON.stringify(name) + ' from server/jobs.mts');
}
function define(name: string, fn: EdPoolJobFn, deps?: Function[]) {
  if (nodeHost) return defineNode(name, fn);
  if (typeof fn !== 'function') throw new Error('EdPool.define(' + name + '): expected a function');
  const src = fn.toString();
  if (/\[native code\]/.test(src) || /^async\b/.test(src) || /^function\s*\*/.test(src) || (/^\s*[\w$]+\s*\(/.test(src) && !/^function\b/.test(src))) throw new Error('EdPool.define(' + name + '): the job must be a plain function or arrow');
  const depsSrc = (deps || []).map(d => {
    const s = d.toString();
    if (/^(function|class)\b/.test(s)) return s;
    if (!d.name) throw new Error('EdPool.define(' + name + '): a dep must be a named function');
    return 'const ' + d.name + ' = ' + s + ';';
  }).join('\n');
  const bad = /\b(window|document|localStorage|Ed|E)\./.exec(src + '\n' + depsSrc);
  if (bad) throw new Error('EdPool.define(' + name + '): job code must not use page state (' + bad[0].slice(0, -1) + ')');
  const def = { name, fn, src, depsSrc, localOnly: false };
  registry.set(name, def);
  invalidateUrls();
  nativeSource = null;
  /* Threads already running load the job from its own blob: URL; importScripts needs no eval. */
  const live = slots.filter(s => s && s.w);
  if (!live.length) return;
  if (nativeHost) {
    const source = jobSource(def);
    for (const s of live) { try { s!.w!.postMessage({ t: 'define', name, url: source }); } catch (e) { /* dying */ } }
    return;
  }
  let url: string | null = null;
  try { url = URL.createObjectURL(new Blob([jobSource(def)], { type: 'text/javascript' })); lateUrls.set(url, live.length); } catch (e) { /* the threads report define-failed */ }
  for (const s of live) { try { s!.w!.postMessage({ t: 'define', name, url }); } catch (e) { /* dying */ } }
}
const lateUrls = new Map<string | null, number>();         // blob: URL of a late job -> threads yet to load it
function lateUrlDone(url: string | null) {
  const n = lateUrls.get(url);
  if (n === undefined) return;
  if (n > 1) { lateUrls.set(url, n - 1); return; }
  lateUrls.delete(url);
  try { URL.revokeObjectURL(url!); } catch (e) { /* gone */ }
}
/* Buffers one level deep in ARGS become handles; BUFS collects them. */
function encodeArgs(args: unknown, bufs: Set<EdBuffer>) {
  const handle = (b: EdBuffer): PoolBufHandle => { bufs.add(b); return { $: 'b', id: b.id, name: b.name, pt: b.pt, ver: b.ver }; };
  if (args instanceof Ed.Buffer) return handle(args);
  if (Array.isArray(args)) return args.map(a => a instanceof Ed.Buffer ? handle(a) : a);
  if (args && typeof args === 'object' && Object.getPrototypeOf(args) === Object.prototype) { let out: Record<string, unknown> | null = null; for (const k in args) if ((args as Record<string, unknown>)[k] instanceof Ed.Buffer) { if (!out) out = { ...args }; out[k] = handle((args as Record<string, EdBuffer>)[k]); } return out || args; }
  return args;
}
function startRun(name: string, args: unknown, opts?: EdPoolOpts) {
  opts = opts || {};
  const job = newJob('run', opts);
  job.name = name;
  const def = registry.get(name), bufs = new Set(opts.buffers || []);
  job.args = encodeArgs(args, bufs); job.buffers = bufs;
  if (!def) rejectJob(job, mkErr('job-error', 'no such job: ' + name));
  else if (def.localOnly || !isOk()) {
    if (def.localOnly || opts.fallback === 'local') runLocally(job, () => local(name, args, [...bufs]));
    else rejectJob(job, mkErr('no-worker', 'no worker'));
  } else enqueue(job);
  return job;
}
function run(name: string, args?: unknown, opts?: EdPoolOpts) { return startRun(name, args, opts).promise; }
function map(name: string, items: unknown[], opts?: EdPoolOpts) {
  opts = opts || {};
  const outer = newJob('map', opts);
  const def = registry.get(name);
  if (!def) { rejectJob(outer, mkErr('job-error', 'no such job: ' + name)); return outer.promise; }
  const bufsFor = (it: unknown) => new Set(opts!.buffersFor ? opts!.buffersFor(it) : (opts!.buffers || []));
  if (def.localOnly || !isOk()) {
    if (def.localOnly || opts.fallback === 'local') runLocally(outer, () => items.map(it => local(name, it, [...bufsFor(it)], opts!.args)));
    else rejectJob(outer, mkErr('no-worker', 'no worker'));
    return outer.promise;
  }
  const n = Math.max(1, opts.chunk || Math.ceil(items.length / (2 * size)));
  const chunks: unknown[][] = [];
  for (let i = 0; i < items.length; i += n) chunks.push(items.slice(i, i + n));
  const results = new Array(chunks.length), parts: PoolJob[] = [];
  let left = chunks.length;
  outer.parts = parts;
  outer.promise.cancel = o => { for (const j of parts) cancelJob(j, !!(o && o.hard)); };
  if (!chunks.length) { resolveJob(outer, []); return outer.promise; }
  chunks.forEach((its, ci) => {
    const job = newJob('map', opts);
    job.promise.catch(() => {});
    const bufs = new Set<EdBuffer>();
    for (const it of its) for (const b of bufsFor(it)) bufs.add(b);
    job.name = name; job.items = its.map(it => encodeArgs(it, bufs)); job.args = opts.args; job.buffers = bufs;
    job.cbs = {
      onDone: (v, versions) => {
        results[ci] = v;
        if (--left === 0) { const all: PoolVersions = new Map(); for (const j of parts) for (const [id, ver] of j.versions!) if (!all.has(id) || ver < all.get(id)!) all.set(id, ver); resolveJob(outer, ([] as unknown[]).concat(...results), all); }
      },
      onFail: e => { if (outer.status !== 'queued') return; for (const j of parts) if (j !== job) cancelJob(j, false); rejectJob(outer, e); },
    };
    parts.push(job);
  });
  for (const j of parts) enqueue(j);
  return outer.promise;
}
const localState = new Map<string, unknown>();
/* The job NAME on the main thread, with a ctx over the buffers in BUFS (by id). */
function local(name: string, args?: unknown, bufs?: EdBuffer[], mapArgs?: unknown) {
  const def = registry.get(name);
  if (!def) throw mkErr('job-error', 'no such job: ' + name);
  const byId = new Map((bufs || []).map(b => [b.id, b]));
  const get = (id: PoolId) => { const b = byId.get(id); if (!b) throw new Error('buffer ' + id + ' is not mirrored on this worker'); return b; };
  const ctx: EdPoolCtx = { buffer: id => get(id).text, rope: id => get(id).rope, version: id => get(id).ver, args: mapArgs, state: localState, worker: 0, progress: () => {}, scheme: { S, L }, transfer: () => {} };
  return def.fn(args, ctx);
}
/* Line-aligned ranges covering [FROM, TO) of B, about N of them. */
function shards(b: EdBuffer, from: number, to: number, n: number) {
  const r = b.rope, out: { id: PoolId; from: number; to: number }[] = [];
  from = Math.max(0, from); to = Math.min(r.length, to);
  if (to <= from) return out;
  const l1 = r.lineOf(from), l2 = r.lineOf(Math.max(from, to - 1)), per = Math.max(1, Math.ceil((l2 - l1 + 1) / Math.max(1, n)));
  const cuts = [from];
  for (let l = l1 + per; l <= l2; l += per) cuts.push(Math.max(from, Math.min(to, r.lineStart(l))));
  cuts.push(to);
  for (let i = 1; i < cuts.length; i++) if (cuts[i] > cuts[i - 1]) out.push({ id: b.id, from: cuts[i - 1], to: cuts[i] });
  return out;
}
function sync(b: EdBuffer) { for (const s of slots) if (s && s.w && s.ready && s.mirrors.has(b.id)) syncTo(s, b); }
function release(b: EdBuffer) { for (const s of slots) if (s && s.w && s.mirrors.has(b.id)) { s.mirrors.delete(b.id); try { s.w!.postMessage({ t: 'drop', id: b.id }); } catch (e) { /* dying */ } } }
function setSize(n: number) {
  n = Math.max(1, Math.min(nativeHost?.workerCount ?? 16, Math.floor(Number(n) || 1)));
  size = n;
  for (const s of slots) if (s && s.k >= n && s.w) retire(s);
  if (ui.length || batch.length) schedule();
  return size;
}
function stats() {
  return { alive: aliveCount(), size, busy: slots.filter(s => s && s.busy).map(s => s!.k), mirrors: slots.filter(s => s).map(s => [s!.k, [...s!.mirrors]]),
    queued: ui.length + batch.length, defs: [...registry.keys()], crashes: slots.reduce((n, s) => n + (s ? s.crashes.length : 0), 0), scheme: schemeState };
}
/* Every worker dies and none comes back: the fallback paths take over (tests). */
function _fail() {
  gaveUp = true;
  for (let k = 0; k < Math.max(size, slots.length); k++) {
    const s = slots[k] || (slots[k] = mkSlot(k));
    const w = s.w; s.w = null; s.dead = true;
    if (w) try { w.terminate(); } catch (e) { /* gone */ }
    const job = s.busy; s.busy = null; s.ready = false; s.scheme = false; s.mirrors = new Map(); s.have = new Map();
    if (job) { pending.delete(job.req); rejectJob(job, mkErr('thread-died', 'the thread pool was shut down')); }
  }
  spawning = 0;
  giveUp();
}
function shutdown() {
  _fail();
  clearTimeout(retireTimer); retireTimer = undefined;
  for (const w of bWaiters.values()) w.resolve();
  bWaiters.clear();
  invalidateUrls();
  for (const url of lateUrls.keys()) if (url) URL.revokeObjectURL(url);
  lateUrls.clear();
}

/* ---------- shipping Scheme code: closure conversion ---------- */
const QUOTE = intern('quote'), LAMBDA = intern('lambda'), DEFINE = intern('define');
const sy = (n: string): PoolNode => ({ $: 'y', n }), el = (...a: PoolEnc[]): PoolList => ({ $: 'l', a }), qt = (enc: PoolEnc) => el(sy('quote'), enc);
/* Every symbol of FORM outside (quote ...); an over-approximation of its free variables. */
function freeSymbols(x: SchemeValue, out: Set<SchemeSym>): Set<SchemeSym> {
  if (x instanceof Sym) { if (!S.isKeyword(x)) out.add(x); return out; }
  if (x instanceof Pair) {
    if (x.car === QUOTE) return out;
    let c: SchemeValue = x;
    while (c instanceof Pair) { freeSymbols(c.car, out); c = c.cdr; }
    if (c !== NIL) freeSymbols(c, out);
    return out;
  }
  if (Array.isArray(x)) for (const y of x) freeSymbols(y, out);
  return out;
}
/* A converter collects, in DEFS (key -> { value, enc }, in dependency order), the definitions a
   worker that has the globals NAMES may lack: user procedures by their source with free lexical
   variables bound by value in a let, macros and record types by their source, data by a quoted
   copy. META.buffers collects the buffers met. Procedures without source (editor primitives) are
   left out: a use raises unbound-variable in the thread. */
function converter(names: Set<string> | null, meta: PoolCodecMeta): PoolConverter {
  const defs = new Map<string, PoolDef>(), converting = new Set<SchemeProcedure>();
  let count = 0, procData = false;   /* procData: the form proc last returned copies a captured value */
  const err = (msg: string) => new SchemeError('ship-error', msg, []);
  /* The thread has NAME and the main thread has not redefined it: the thread's own one serves. */
  const has = (name: string) => names!.has(name) && isBaseGlobal(name);
  const encode = (v: SchemeValue) => codec.encode(v, meta);
  meta.ship = p => proc(p);
  meta.record = rt => { if (!has(rt.name)) recordType(rt); };
  function addDef(key: string, value: unknown, enc: PoolEnc, data?: boolean) {
    if (defs.has(key)) defs.delete(key);
    if (++count > 500) throw err('cannot send more than 500 definitions to a thread in one call');
    defs.set(key, { value, enc, data: !!data });
  }
  function global(name: string) {
    if (threadLocal.has(name) || defs.has('g:' + name) || defs.has('m:' + name)) return;
    if (has(name)) {
      /* A redefinition shipped earlier is undone, so the thread runs its own one again. */
      if (shippedOver.has(name)) addDef('g:' + name, RESTORED, el(sy('%thread-restore!'), qt(sy(name))));
      return;
    }
    const m = S.macros.get(name);
    if (m) { if (!(baseMacros && baseMacros.has(name) && isBaseMacro(name, m))) macro(name, m); return; }
    const box = S.globals.get(name);
    let v: SchemeValue;
    try { v = box ? box.value : undefined; } catch (e) { return; }
    if (v === undefined) return;
    if (broadcastNames.has(name) && broadcastNames.get(name) === v) return;   /* every thread defined it (define-threaded) */
    const over = names!.has(name);   /* the main thread redefined a global the thread has its own of */
    if (over) shippedOver.add(name);
    if (typeof v === 'function') {
      if ((v as SchemeProcedure).src) {
        defs.set('g:' + name, { value: v, enc: null });   /* reserved: a recursive procedure refers to itself */
        let enc: PoolEnc;
        try { enc = proc(v as SchemeProcedure); } catch (e) { defs.delete('g:' + name); throw e; }
        addDef('g:' + name, v, el(sy('define'), sy(name), enc), procData);
      } else if ((v as SchemeProcedure).recordType) recordType((v as SchemeProcedure).recordType!);
      else if (over) addDef('g:' + name, v, el(sy('define'), sy(name), proc(v as SchemeProcedure)));   /* another primitive, or a ship-error */
      return;
    }
    if (v instanceof S.RecordType) { recordType(v); return; }
    let enc: PoolEnc;
    try { enc = encode(v); } catch (e) { if (e instanceof SchemeError && e.kind === 'ship-error' && !over) return; throw e; }
    addDef('g:' + name, v, el(sy('define'), sy(name), qt(enc)), true);
  }
  function macro(name: string, m: SchemeMacro) {
    if (!m.src) throw err('macro ' + name + ' cannot be shipped: define it at top level');
    defs.set('m:' + name, { value: m, enc: null });
    for (const s of freeSymbols(m.src, new Set())) if (s.name !== name) global(s.name);
    addDef('m:' + name, m, encode(m.src!));
  }
  function recordType(rt: SchemeRecordType) {
    const key = 'r:' + rt.name;
    if (defs.has(key)) return;
    if (!rt.src) throw err('record type ' + rt.name + ' cannot be shipped: define it at top level');
    addDef(key, rt, encode(rt.src!));
  }
  /* The source of P with its free variables bound by value in a let. The free variables are what the
     compiler resolves outside P (scanOf), so names P binds itself, quoted or quasiquoted data and
     vector literals are not captured. Identifiers a macro introduced (aliases) that P binds or
     captures get fresh names, so they cannot capture the user's variables of the same name. */
  function proc(p: SchemeProcedure): PoolEnc {
    if (!p.src) {
      const g = p.procName ? S.globals.get(p.procName) : null, isGlobal = !!g && g.value === p;
      procData = false;
      if (isGlobal && has(p.procName!)) return sy(p.procName!);
      if (p.recordType && p.procName) { recordType(p.recordType); return sy(p.procName); }
      throw err('cannot send ' + L.write(p) + ' to a thread: ' + (isGlobal ? 'it is an editor primitive' : 'it has no source'));
    }
    /* A global procedure passed by value ((thread-run fib 10), (parallel-map fib xs)) goes by its name, as
       (thread-run 'fib 10) does: global reserves the name first, so a recursive one does not convert itself again.
       Not while global is converting that very definition (its key is reserved then). A definition that copies
       data goes with every job, so a closure that captures it by this name is marked to go again too, else the
       thread keeps it bound to the copy an earlier job sent. */
    if (p.procName && !converting.has(p) && !defs.has('g:' + p.procName)) {
      const g = S.globals.get(p.procName);
      if (g && !isMagic(g) && g.value === p) {
        global(p.procName);
        const d = defs.get('g:' + p.procName);
        procData = !!(d && d.data);
        return sy(p.procName);
      }
    }
    if (converting.has(p)) throw err('cannot ship a procedure that refers to itself through its environment');
    converting.add(p);
    try {
      const sc = scanOf(p), lets: PoolEnc[] = [], seen = new Set<SchemeSym | SchemeAlias>(), ren = new Map<SchemeAlias, SchemeSym>();
      const local = () => err('cannot send ' + L.write(p) + ' to a thread: it uses a local macro');
      const rename = (a: SchemeAlias) => { let y = ren.get(a); if (!y) { y = intern((S.baseName(a) as SchemeSym).name + '%' + a.id); ren.set(a, y); } return y; };
      for (const scope of sc.scopes) for (const id of scope.names.keys()) if (id instanceof S.Alias) rename(id);
      for (const [kw, r] of sc.macros) {
        if (r === null) global((S.baseName(kw) as SchemeSym).name);
        else if (r.macro && !sc.scopes.has(r.at)) throw local();
      }
      let data = false;
      for (const [id, r] of sc.refs) {
        if (r === null) { global((S.baseName(id) as SchemeSym).name); continue; }
        if (r.macro) throw local();
        if (sc.scopes.has(r.at) || seen.has(id)) continue;
        seen.add(id);
        let depth = 1, at = p.scope!.parent;
        while (at && at !== r.at) { at = at.parent; depth++; }
        if (!at) throw local();
        let e = p.env;
        for (let d = 1; d < depth && e; d++) e = e[0] as SchemeValue[] | null;
        const v = e ? e[r.index] : undefined;
        const nm = id instanceof S.Alias ? rename(id).name : (S.baseName(id) as SchemeSym).name;
        if (typeof v === 'function') { const f = proc(v as SchemeProcedure); data = data || procData; lets.push(el(sy(nm), f)); }
        else { data = true; lets.push(el(sy(nm), qt(encode(v)))); }
      }
      const body = encode(shipForm(p.src!, ren));
      procData = data;
      return lets.length ? el(sy('let'), { $: 'l', a: lets }, body) : body;
    } finally { converting.delete(p); }
  }
  const walk = (datum: SchemeValue) => { for (const s of freeSymbols(datum, new Set())) global(s.name); };
  return { defs, encode, global, proc, walk, addDef };
}
/* What P's source uses, found by compiling it again where it was compiled (cached per source). */
const scans = new WeakMap<object, PoolScan>();
function scanOf(p: SchemeProcedure) {
  let sc = scans.get(p.src as object);
  if (!sc) { sc = S.scanClosure(p.src!, p.scope ? p.scope.parent : null) as unknown as PoolScan; scans.set(p.src as object, sc); }
  return sc;
}
/* X without aliases: those in REN get their fresh names, the rest their plain names. Quoted data,
   the data parts of a quasiquote and vector literals keep plain names. */
const QQ = intern('quasiquote'), UNQ = intern('unquote'), UNQS = intern('unquote-splicing');
const isKw = (x: SchemeValue, k: SchemeSym) => (x instanceof Sym || x instanceof S.Alias) && S.baseName(x) === k;
function shipForm(x: SchemeValue, ren: Map<SchemeAlias, SchemeSym>): SchemeValue {
  if (!ren.size) return S.strip(x);
  const walk = (x: SchemeValue): SchemeValue => {
    if (x instanceof S.Alias) return ren.get(x) || S.strip(x);
    if (x instanceof Pair) {
      if (isKw(x.car, QUOTE)) return S.strip(x);
      if (isKw(x.car, QQ) && x.cdr instanceof Pair) return L.list(QQ, qq(x.cdr.car, 1));
      return mapList(x, walk);
    }
    if (Array.isArray(x)) return S.strip(x);
    return x;
  };
  const qq = (x: SchemeValue, depth: number): SchemeValue => {
    if (x instanceof Pair) {
      if ((isKw(x.car, UNQ) || isKw(x.car, UNQS)) && x.cdr instanceof Pair) return L.list(S.baseName(x.car), depth === 1 ? walk(x.cdr.car) : qq(x.cdr.car, depth - 1));
      if (isKw(x.car, QQ) && x.cdr instanceof Pair) return L.list(QQ, qq(x.cdr.car, depth + 1));
      return mapList(x, y => qq(y, depth));
    }
    if (Array.isArray(x)) return x.map(y => qq(y, depth));
    return S.strip(x);
  };
  return walk(x);
}
function mapList(x: SchemePair, f: (y: SchemeValue) => SchemeValue) { const out: SchemeValue[] = []; let c: SchemeValue = x; while (c instanceof Pair) { out.push(f(c.car)); c = c.cdr; } return listOf(out, c === NIL ? NIL : f(c)); }
/* Which globals a fresh thread has its own version of that the main thread still uses: the values
   at load (after this file's own definitions) and whatever the shipped config (emacs.scm, evil.scm,
   markdown.scm, ai.scm) defined over them, which is the editor's version of a name (newline, with-current-buffer).
   A later redefinition (init.scm, the user) is shipped. */
const RESTORED = {};                 // s.have value of a global given back its thread version
const shippedOver = new Set<string>();       // globals a thread has that a job shipped a redefinition of
let loadVals: Map<string, SchemeValue> | null = null, loadMacros: Map<string, SchemeMacro> | null = null, sysRedef: Set<string> | null = null, sysRedefM: Set<string> | null = null;
const isMagic = (b: SchemeBox) => { const d = Object.getOwnPropertyDescriptor(b, 'value'); return !!(d && d.get); };
function snapshotLoad() {
  loadVals = new Map(); for (const [n, b] of S.globals) if (!isMagic(b)) loadVals.set(n, b.value);
  loadMacros = new Map(S.macros);
}
function markSystem() {
  if (sysRedef) return;
  if (!loadVals) snapshotLoad();
  sysRedef = new Set(); sysRedefM = new Set();
  for (const [n, b] of S.globals) if (!isMagic(b) && b.value !== loadVals!.get(n)) sysRedef.add(n);
  for (const [n, m] of S.macros) if (loadMacros!.get(n) !== m) sysRedefM.add(n);
}
function isBaseGlobal(name: string) {
  const b = S.globals.get(name);
  if (!b || isMagic(b)) return true;
  markSystem();
  return sysRedef!.has(name) || b.value === loadVals!.get(name);
}
function isBaseMacro(name: string, m: SchemeMacro) { markSystem(); return sysRedefM!.has(name) || loadMacros!.get(name) === m; }
/* boot() opens the init.scm buffer right before it evaluates init.scm: the shipped config is in. */
{
  const prev = Ed.getBufferCreate;
  Ed.getBufferCreate = function (this: EdApi, name: string) { if (name === 'init.scm' && !sysRedef && loadVals) markSystem(); return prev.apply(this, arguments as unknown as [name: string]); };
}
/* The call of WHAT (a procedure, a symbol or a datum) on ARGS as { form, defs } for a worker with NAMES. */
function convertCall(what: SchemeValue, args: SchemeValue[], names: Set<string> | null, meta: PoolCodecMeta, evalOnly?: boolean) {
  const cv = converter(names, meta);
  const qargs = args.map(a => qt(cv.encode(a)));
  let form: PoolEnc;
  if (typeof what === 'function') form = el(cv.proc(what as SchemeProcedure), ...qargs);
  else if (what instanceof Sym) { cv.global(what.name); form = el(sy(what.name), ...qargs); }
  else if (!evalOnly && what instanceof Pair && what.car === LAMBDA) { cv.walk(what); form = el(cv.encode(what), ...qargs); }
  else {
    if (args.length) throw new SchemeError('ship-error', 'thread-run: a datum that is not a lambda form takes no arguments', []);
    cv.walk(what); form = cv.encode(what);
  }
  return { form, defs: cv.defs };
}
/* The same call on the main thread (no worker). */
function localThunk(what: SchemeValue, args: SchemeValue[], evalOnly?: boolean): () => SchemeValue {
  if (typeof what === 'function' || what instanceof S.Param) return () => L.apply(what, args);
  if (what instanceof Sym) return () => L.apply(L.toFn(what), args);
  if (!evalOnly && what instanceof Pair && what.car === LAMBDA) return () => L.apply(S.evalForm(what), args);
  if (args.length) throw new SchemeError('ship-error', 'thread-run: a datum that is not a lambda form takes no arguments', []);
  return () => S.evalForm(what);
}

/* ---------- futures and delivery ---------- */
let futureN = 0;
interface Future {
  id: number; status: PoolStatus; value: SchemeValue; error: PoolErr | null; versions: PoolVersions;
  handlers: PoolHandler[]; progressH: SchemeValue[]; waiters: ((f: Future) => void)[];
  js: [res: (v: SchemeValue) => void, rej: (e: unknown) => void][];
  awaited: boolean; now: boolean; delivered: boolean; job: PoolJob | null; parts: PoolJob[] | null;
  localFn: (() => SchemeValue) | null; localQueued: boolean; localized: boolean; name: string | null;
}
interface Future { cancelWait?: () => void }
class Future {
  constructor() {
    this.id = ++futureN; this.status = 'queued'; this.value = undefined; this.error = null; this.versions = new Map();
    this.handlers = []; this.progressH = []; this.waiters = []; this.js = []; this.awaited = false; this.now = false; this.delivered = false;
    this.job = null; this.parts = null; this.localFn = null; this.localQueued = false; this.localized = false; this.name = null;
  }
  __print() { return '#<future ' + this.id + (this.name ? ' ' + this.name : '') + ' ' + this.status + '>'; }
  get __type() { return 'future'; }
  get settled() { return this.status === 'done' || this.status === 'failed' || this.status === 'cancelled'; }
  /* A thenable: a command whose value is a future is awaited by the command loop. */
  then(res: (v: SchemeValue) => void, rej: (e: unknown) => void) {
    this.awaited = true;
    if (!this.settled && this.localQueued) runLocalNow(this);
    if (this.settled) { if (this.status === 'done') res(this.value); else rej(copyError(this.error!)); }
    else this.js.push([res, rej]);
  }
}
const threadError = (e: PoolErr) => { const t = new SchemeError(e.kind!, 'Thread error: ' + e.message, e.irritants); if (e.stack) t.stack = e.stack; return t; };
function copyError(e: PoolErr) {
  const c = new SchemeError(e.kind!, e.message, e.irritants?.slice());
  if (e.stack) c.stack = e.stack;
  return c;
}
function settleFuture(f: Future, status: PoolStatus, value: SchemeValue, error: PoolErr | null, versions?: PoolVersions | null) {
  if (f.settled) return;
  f.status = status; f.value = value; f.error = error || null; f.versions = versions || new Map();
  if (f.handlers.length || status === 'failed') deliverFor(f, () => runHandlers(f)); else f.delivered = true;
  for (const [res, rej] of f.js.splice(0)) {
    try { if (status === 'done') res(value); else rej(copyError(error!)); }
    catch (e) { Ed.reportError(e); }
  }
  for (const w of f.waiters.splice(0)) { try { w(f); } catch (e) { Ed.reportError(e); } }
}
function settleFromPromise(f: Future, pending: Promise<SchemeValue>) {
  pending.then(v => { f.cancelWait = undefined; settleFuture(f, 'done', v, null); },
    e => { f.cancelWait = undefined; settleFuture(f, 'failed', undefined, asCondition(e)); });
  return f;
}
function futureFromPromise(pending: Promise<SchemeValue>, cancel: () => void) {
  const f = new Future();
  f.status = 'running';
  f.cancelWait = cancel;
  return settleFromPromise(f, pending);
}
/* Where the handlers of F run: at once inside the command awaiting it, at once for :now, else at the next safe point. */
function deliverFor(f: Future, fn: () => void) {
  if (f.awaited) { try { fn(); } catch (e) { Ed.reportError(e); } }
  else if (f.now) Ed.runCallback(fn);
  else deliver(fn);
}
function runHandlers(f: Future) {
  f.delivered = true;
  const hs = f.handlers.splice(0);
  let handled = f.status === 'done' || f.awaited;
  for (const h of hs) {
    try {
      L.resetOps();
      if (f.status === 'done') { if (h.onValue) L.apply(h.onValue, [f.value]); }
      else if (h.onError) { handled = true; L.apply(h.onError, [f.error]); }
      if (h.onFinally) L.apply(h.onFinally, []);
    } catch (e) { Ed.reportError(e); }
  }
  if (!handled && f.status === 'failed') Ed.reportError(threadError(f.error!));
}
function addHandler(f: Future, h: PoolHandler) {
  if (f.settled && f.delivered) {
    if (f.status === 'done') { if (h.onValue) L.apply(h.onValue, [f.value]); }
    else if (h.onError) L.apply(h.onError, [f.error]);
    if (h.onFinally) L.apply(h.onFinally, []);
  } else f.handlers.push(h);
  return f;
}
const onSettle = (f: Future, cb: (f: Future) => void) => { if (f.settled) cb(f); else f.waiters.push(cb); };
const CHANNEL_WAITERS = 64;
function doneFuture(v: SchemeValue) { const f = new Future(); f.status = 'done'; f.value = v; f.delivered = true; return f; }

/* Owner-side FIFO. A worker endpoint is valid only during the job it was sent to. */
let channelN = 0;
class Channel {
  readonly id = ++channelN;
  readonly pending = new Set<Future>();
  readonly values: PoolEnc[] = [];
  readonly capacity: number;
  closed = false;
  constructor(capacity: number) { this.capacity = capacity; }
  __print() { return '#<channel ' + this.id + (this.closed ? ' closed>' : '>'); }
  send(value: PoolEnc) {
    if (this.closed) throw mkErr('channel-closed', 'Cannot send to a closed channel');
    const receiver = this.pending.values().next().value;
    if (receiver) {
      const decoded = codec.decode(value);
      this.pending.delete(receiver);
      receiver.cancelWait = undefined;
      settleFuture(receiver, 'done', decoded, null);
    } else {
      if (this.values.length >= this.capacity) throw mkErr('channel-full', 'Channel capacity exceeded');
      this.values.push(value);
    }
  }
  receive() {
    if (this.values.length) return doneFuture(codec.decode(this.values.shift()!));
    if (this.closed) return doneFuture(S.EOF);
    if (this.pending.size >= CHANNEL_WAITERS) throw mkErr('channel-full', `Too many pending channel receives (limit ${CHANNEL_WAITERS})`);
    const f = new Future();
    this.pending.add(f);
    f.cancelWait = () => { this.pending.delete(f); };
    return f;
  }
  close() {
    this.closed = true;
    for (const f of this.pending) {
      this.pending.delete(f);
      f.cancelWait = undefined;
      settleFuture(f, 'done', S.EOF, null);
    }
  }
}
codec.hooks.exportChannel = (v, channels) => {
  if (!(v instanceof Channel)) return undefined;
  channels.set(v.id, v);
  return v.id;
};

class WorkerThread {
  thunk: SchemeValue;
  readonly name: SchemeValue;
  future: Future | null = null;
  constructor(thunk: SchemeValue, name: SchemeValue) { this.thunk = thunk; this.name = name; }
  __print() { return '#<worker-thread ' + (this.future?.status ?? 'new') + '>'; }
}
/* Scheme work on the main thread (no worker): queued for a safe point, or run at once when a command awaits it. */
function localFuture(f: Future, fn: () => SchemeValue) {
  f.localFn = fn; f.localQueued = true; f.job = null;
  if (f.awaited) { runLocalNow(f); return f; }
  deliver(() => runLocalNow(f));
  return f;
}
function runLocalNow(f: Future) {
  if (!f.localQueued) return;
  f.localQueued = false; f.status = 'running';
  try { L.resetOps(); const v = f.localFn!(); settleFuture(f, 'done', v, null, new Map()); }
  catch (e) { settleFuture(f, 'failed', undefined, asCondition(e), new Map()); }
}
/* The gate: callbacks run only while the command loop is parked at top level and nothing is queued. */
let running = 0;
const deliverQ: (() => void)[] = [];
const prevPre = H.preCommand, prevPost = H.postCommand;
H.preCommand = (def, b) => { if (prevPre) prevPre(def, b); running++; };
H.postCommand = (def, b, failed) => { if (prevPost) prevPost(def, b, failed); running = Math.max(0, running - 1); if (deliverQ.length) Ed.whenIdle().then(drain); };
const safe = () => running === 0 && !!E.idle && Ed.queueLength === 0 && !E.mini && E.depth === 0 && !E.isearch && !E.pendingKeys;
let draining = false;
function drain() {
  if (draining) return;
  draining = true;
  try { while (deliverQ.length && safe()) Ed.runCallback(deliverQ.shift()!); }
  finally { draining = false; }
}
function scheduleDrain() { if (safe()) drain(); else Ed.whenIdle().then(drain); }
function deliver(fn: () => void, now?: boolean) { if (now) Ed.runCallback(fn); else { deliverQ.push(fn); scheduleDrain(); } }

/* ---------- Scheme jobs ---------- */
const OPT_KEYS = new Set([':timeout', ':name', ':priority', ':buffers', ':now', ':worker', ':affinity', ':tag']);
function popOpts(args: SchemeValue[]) {
  const o: Record<string, SchemeValue> = {};
  while (args.length >= 2 && args[args.length - 2] instanceof Sym && OPT_KEYS.has((args[args.length - 2] as SchemeSym).name)) { const v = args.pop(); o[(args.pop() as SchemeSym).name.slice(1)] = v; }
  return o;
}
const jobOpts = (o: Record<string, SchemeValue>): EdPoolOpts => ({ priority: o.priority instanceof Sym ? o.priority.name as 'ui' | 'batch' : 'batch', timeout: typeof o.timeout === 'number' ? o.timeout * 1000 : undefined,
  worker: typeof o.worker === 'number' ? o.worker : undefined, affinity: o.affinity === undefined || o.affinity === false ? undefined : L.write(o.affinity), tag: o.tag === undefined || o.tag === false ? undefined : L.write(o.tag) });
function checkBuffers(o: Record<string, SchemeValue>) {
  const bufs = o.buffers === undefined || o.buffers === false ? [] : arr(o.buffers);
  for (const b of bufs) if (!(b instanceof Ed.Buffer)) L.signal('wrong-type-argument', intern('bufferp'), b);
  return bufs as EdBuffer[];
}
const schemeOff = () => !canWorkers || !hasScheme;
/* A future of WHAT applied to ARGS in a worker (or on the main thread without one). */
function startFuture(what: SchemeValue, args: SchemeValue[], o: Record<string, SchemeValue>, evalOnly?: boolean, tracking?: Pick<PoolJob, 'onProgress' | 'onOutput'>) {
  const f = new Future();
  f.name = typeof o.name === 'string' ? o.name : null; f.now = o.now !== undefined && truthy(o.now);
  const bufs = checkBuffers(o);
  const localFn = localThunk(what, args, evalOnly);
  if (schemeOff()) return localFuture(f, localFn);
  const meta = { buffers: new Set(bufs), channels: new Map<number, Channel>() };
  const job = newJob('eval', { ...jobOpts(o), onProgress: tracking?.onProgress });
  job.onOutput = tracking?.onOutput;
  job.promise.catch(() => {});
  job.future = f; f.job = job; f.localFn = localFn; job.buffers = meta.buffers;
  job.channels = meta.channels;
  job.convert = names => {
    const r = convertCall(what, args, names, meta, evalOnly);
    job.form = r.form; job.defs = r.defs;
    const first = (args.find(a => a instanceof Ed.Buffer) || bufs[0] || [...meta.buffers][0]) as EdBuffer | undefined;
    job.cur = first ? first.id : null;
  };
  if (baseNames) job.convert(baseNames);   /* an unshippable value signals here, at call time */
  enqueue(job);
  return f;
}
function runSchemeJob(thunk: SchemeProcedure | SchemeParam, ctx: EdJobContext) {
  if (!isOk() || schemeOff()) throw mkErr('no-worker', 'Scheme workers are unavailable');
  const f = startFuture(thunk, [], {}, false, { onOutput: ctx.write, onProgress(x) {
    const v = safeDecode(x);
    if (typeof v === 'number') ctx.progress({ fraction: v });
    else if (typeof v === 'string') ctx.progress({ message: v });
    else if (Array.isArray(v)) ctx.progress({
      count: typeof v[0] === 'number' ? v[0] : undefined,
      total: typeof v[1] === 'number' ? v[1] : undefined,
      message: typeof v[2] === 'string' ? v[2] : undefined,
    });
  } });
  ctx.onCancel(() => { cancelFuture(f); });
  const { promise, resolve, reject } = Promise.withResolvers<SchemeValue>();
  f.then(resolve, reject);
  return promise;
}
/* A future over the chunks of ITEMS: each chunk is one eval job of MKFORM(cv, chunk) with the
   definitions DEFSSEED(cv) adds (F, shipped once per worker); COMBINE joins the chunk results in order. */
function parallel(items: SchemeValue[], chunkSize: number, defsSeed: (cv: PoolConverter) => void, mkForm: (cv: PoolConverter, its: SchemeValue[]) => PoolEnc, combine: (rs: SchemeValue[]) => SchemeValue, localFn: () => SchemeValue, unbind?: () => void) {
  const f = new Future();
  f.localFn = localFn;
  if (schemeOff()) return localFuture(f, localFn);
  if (!items.length) { settleFuture(f, 'done', combine([]), null, new Map()); return f; }
  const n = Math.max(1, chunkSize || Math.ceil(items.length / (2 * size)));
  const chunks: SchemeValue[][] = [];
  for (let i = 0; i < items.length; i += n) chunks.push(items.slice(i, i + n));
  const results = new Array(chunks.length), jobs: PoolJob[] = [];
  let left = chunks.length;
  f.parts = jobs;
  const finish = () => { if (unbind) unbind(); };
  chunks.forEach((its, ci) => {
    const meta = { buffers: new Set<EdBuffer>(), channels: new Map<number, Channel>() };
    const job = newJob('eval', {});
    job.promise.catch(() => {});
    job.parent = f; job.buffers = meta.buffers;
    job.channels = meta.channels;
    job.convert = names => { const cv = converter(names, meta); defsSeed(cv); job.form = mkForm(cv, its); job.defs = cv.defs; job.cur = null; };
    job.cbs = {
      onDone: v => {
        if (f.settled || f.localized) return;
        results[ci] = v;
        if (--left === 0) {
          const all: PoolVersions = new Map();
          for (const j of jobs) for (const [id, ver] of j.versions!) if (!all.has(id) || ver < all.get(id)!) all.set(id, ver);
          finish();
          try { settleFuture(f, 'done', combine(results), null, all); } catch (e) { settleFuture(f, 'failed', undefined, e, all); }
        }
      },
      onFail: e => {
        if (f.settled) return;
        finish();
        settleFuture(f, e.kind === 'thread-cancelled' ? 'cancelled' : 'failed', undefined, e, new Map());
        for (const j of jobs) if (j !== job) cancelJob(j, false);
      },
    };
    if (baseNames) job.convert(baseNames);
    jobs.push(job);
  });
  for (const j of jobs) enqueue(j);
  return f;
}
let pmN = 0;
/* (OP F LIST) over the workers: F is shipped once per worker as %pm-N and unbound there afterwards. */
function parallelOp(op: string, F: SchemeValue, list: SchemeValue, chunk: SchemeValue, combine: (rs: SchemeValue[]) => SchemeValue, extra?: { value: SchemeValue }) {
  const items = arr(list), name = '%pm-' + (++pmN), key = 'g:' + name;
  if (typeof F !== 'function' && !(F instanceof Sym)) L.signal('wrong-type-argument', 'expected a procedure, got', F);
  const defsSeed = (cv: PoolConverter) => { const fe = typeof F === 'function' ? cv.proc(F as SchemeProcedure) : (cv.global((F as SchemeSym).name), sy((F as SchemeSym).name)); cv.addDef(key, F, el(sy('define'), sy(name), fe)); };
  const mkForm = (cv: PoolConverter, its: SchemeValue[]) => el(sy(op), sy(name), ...(extra ? [qt(cv.encode(extra.value))] : []), qt(cv.encode(listOf(its))));
  const localFn = () => L.call(op, extra ? [F, extra.value, list] : [F, list]);
  const unbind = () => { const form = codec.encode(L.list(intern('global-unbind!'), L.list(QUOTE, intern(name)))); for (const s of slots) if (s && s.w && s.have.has(key)) { s.have.delete(key); try { s.w!.postMessage({ t: 'broadcast', form }); } catch (e) { /* dying */ } } };
  return parallel(items, chunk === undefined || chunk === false ? 0 : Number(chunk), defsSeed, mkForm, combine, localFn, unbind);
}
/* FORM evaluated in every live worker now and in every worker spawned later. */
function broadcastForm(form: SchemeValue) {
  const enc = codec.encode(form, { buffers: new Set() });
  broadcastLog.push({ form, enc });
  if (form instanceof Pair && form.car === DEFINE && form.cdr instanceof Pair) {
    const t = form.cdr.car, nm = t instanceof Pair ? t.car : t;
    if (nm instanceof Sym) { let v: SchemeValue; try { v = L.get(nm.name); } catch (e) { v = undefined; } if (v !== undefined) { broadcastNames.set(nm.name, v); for (const s of slots) if (s && s.ready) s.have.set('g:' + nm.name, v); } }
  }
  const f = new Future();
  const live = new Set(slots.filter((s): s is PoolSlot => !!s && !!s.w && (s.scheme || !s.ready)));
  if (!live.size || !hasScheme) { settleFuture(f, 'done', true, null, new Map()); return f; }
  const req = ++reqN;
  bWaiters.set(req, { slots: live, resolve: () => settleFuture(f, 'done', true, null, new Map()) });
  for (const s of live) { try { s.w!.postMessage({ t: 'broadcast', form: enc, req }); } catch (e) { /* dying: terminateSlot settles the waiter */ } }
  updateRefs();
  return f;
}
function evalForm(form: SchemeValue, opts?: Record<string, SchemeValue>) { const f = startFuture(form, [], opts || {}, true); return new Promise((res, rej) => f.then(res, rej)); }
function callProc(proc: SchemeValue, args?: SchemeValue[], opts?: Record<string, SchemeValue>) { const f = startFuture(proc, args || [], opts || {}); return new Promise((res, rej) => f.then(res, rej)); }
function broadcast(form: SchemeValue) { const f = broadcastForm(form); return new Promise<void>((res, rej) => f.then(() => res(), rej)); }

/* ---------- the jobs defined here ---------- */
/* Word index of text T: the distinct words (SRC repeated 3 or more times, as scanWords does, in text
   order up to CAP words), sorted by their lowercase form. Kept as two joined strings with offsets
   so it crosses threads as three flat objects instead of 50,000 strings. */
function wordIndex(t: string, src: string, cap: number): PoolWordIndex {
  const rx = new RegExp(src + '{3,}', 'gu'), set = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = rx.exec(t)) && set.size < cap) set.add(m[0]);
  const arr: [string, string][] = [];
  for (const w of set) arr.push([w.toLowerCase(), w]);
  arr.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const n = arr.length, off = new Int32Array(n + 1), loff = new Int32Array(n + 1);
  let words = '', lower = '';
  for (let i = 0; i < n; i++) { lower += arr[i][0]; words += arr[i][1]; loff[i + 1] = lower.length; off[i + 1] = words.length; }
  return { n, words, lower, off, loff };
}
define('words', (a, ctx) => wordIndex(ctx.buffer(a.id), a.src, a.cap), [wordIndex]);
define('list', EdFuzzy.listJob);
define('unlist', EdFuzzy.unlistJob);
define('rank-candidates', EdFuzzy.rankJob, EdFuzzy.deps);
/* The lexer on the main thread, for EdPool.local('lex') (the worker has it from Ed.LEX_SOURCE). */
const C = Ed.C, lex = Ed.lex, markDocstrings = Ed.markDocstrings;
function parenDepths(t: string, cls: Uint8Array | number[], from: number, to: number, depth: number, d?: Uint8Array) {
  const ret = arguments.length > 5;
  d = d || new Uint8Array(t.length);
  for (let k = from; k < to; k++) if (cls[k] === C.PAR) { const c = t.charCodeAt(k); if (c === 40 || c === 91 || c === 123) { d[k] = ((depth % 6) + 6) % 6; depth++; } else { depth--; d[k] = ((depth % 6) + 6) % 6; } }
  return ret ? depth : d;
}
define('lex', (a, ctx) => { const t = ctx.buffer(a.id), cls = markDocstrings(t, lex(t, undefined, a.dialect), 0, undefined, 0, a.dialect); return { cls, d: parenDepths(t, cls, 0, t.length, 0) }; });
/* Matches of a regexp in a buffer, a shard of one, or a text: five numbers per hit (index, line, column, line start, line end). */
define('grep', (it, ctx) => {
  const t = it.text !== undefined ? it.text : ctx.buffer(it.id), re = new RegExp(ctx.args.source, ctx.args.flags.includes('g') ? ctx.args.flags : ctx.args.flags + 'g');
  const hits = []; let m, n = 0, line = 1, nlPos = 0;
  re.lastIndex = it.from || 0; const end = it.to === undefined ? t.length : it.to;
  while ((m = re.exec(t)) && m.index < end && n < ctx.args.max) {
    for (let k = t.indexOf('\n', nlPos); k >= 0 && k < m.index; k = t.indexOf('\n', nlPos)) { line++; nlPos = k + 1; }
    const ls = t.lastIndexOf('\n', m.index - 1) + 1, le = t.indexOf('\n', m.index);
    hits.push(m.index, line, m.index - ls, ls, le < 0 ? t.length : le); n++;
    if (m[0] === '') re.lastIndex++;
  }
  return { hits: Int32Array.from(hits), truncated: n >= ctx.args.max };
});
/* [{ target, hits, truncated }] for TARGETS: buffers, file names (read from the store) or { id, from, to } shards. */
function grepItem(t: EdBuffer | string | { id: PoolId; from: number; to: number }): { id?: PoolId; name?: string; text?: string; from?: number; to?: number } { return t instanceof Ed.Buffer ? { id: t.id } : typeof t === 'string' ? { name: t, text: Ed.Store.get(t) || '' } : t; }
function grep(source: string, flags: string, targets: PoolGrepHit['target'][], max?: number) {
  const items = targets.map(grepItem);
  const p = map('grep', items, { buffersFor: it => it.id ? [bufferById(it.id)].filter(Boolean) as EdBuffer[] : [], args: { source, flags, max: max || 1000 }, chunk: 1, priority: 'ui', timeout: JOB_LIMIT });
  const q: EdPoolPromise<PoolGrepHit[]> = p.then(res => res.map((r: { hits: Int32Array; truncated: boolean }, i: number) => ({ target: targets[i], hits: r.hits, truncated: r.truncated })));
  q.cancel = p.cancel;
  return q;
}
function grepLocal(source: string, flags: string, targets: PoolGrepHit['target'][], max?: number): PoolGrepHit[] {
  return targets.map(t => { const it = grepItem(t), b = it.id ? bufferById(it.id) : null; const r = local('grep', it, b ? [b] : [], { source, flags, max: max || 1000 }) as { hits: Int32Array; truncated: boolean }; return { target: t, hits: r.hits, truncated: r.truncated }; });
}
const grepText = (target: PoolGrepHit['target'], ls: number, le: number) => target instanceof Ed.Buffer ? target.rope.slice(ls, le) : (Ed.Store.get(target as string) || '').slice(ls, le);

/* ---------- word index: wordsIn(buf, src) returns the latest index (maybe from an older version)
   and starts a refresh when the buffer changed. The first index of a small buffer is built at once;
   a big one is built in the background and is empty until then. Every refresh reads the whole text,
   so while a big buffer is being typed in they are kept apart: 5 seconds for a million characters,
   10 at most. Completion reads the words near point itself. ---------- */
const EMPTY: PoolWordIndex = { n: 0, words: '', lower: '', off: new Int32Array(1), loff: new Int32Array(1) };
function wordsIn(buf: EdBuffer, src: string, sync?: boolean) {
  const st = buf._wix;
  if (st && st.src === src && (st.ver === buf.ver || st.busy)) return st.ix;
  if (!st || st.src !== src) {
    if (sync || !isOk() || buf.rope.length < (1 << 20)) {
      buf._wix = { src, ver: buf.ver, ix: wordIndex(buf.text, src, CAP), busy: false, next: 0 };
      return buf._wix.ix;
    }
    buf._wix = { src, ver: -1, ix: EMPTY, busy: false, next: 0 };
  }
  refreshWords(buf, src);
  return buf._wix!.ix;
}
function refreshWords(buf: EdBuffer, src: string) {
  const st = buf._wix!;
  if (st.busy) return;
  st.busy = true;
  const ver = buf.ver;
  const done = (ix: PoolWordIndex) => { if (buf._wix === st) { st.ix = ix; st.ver = ver; st.busy = false; } };
  /* Debounce a little: typing changes the version on every key. */
  setTimeout(() => {
    if (buf._wix !== st) return;
    if (buf.ver !== ver) { st.busy = false; refreshWords(buf, src); return; }
    st.next = performance.now() + Math.min(10_000, buf.rope.length / 200);
    if (isOk()) run('words', { id: buf.id, src, cap: CAP }, { buffers: [buf], affinity: buf.id }).then(done, () => { st.busy = false; });
    else idle(() => { if (buf._wix === st) done(wordIndex(buf.text, src, CAP)); });
  }, Math.max(isOk() ? 150 : 700, st.next - performance.now()));
}
/* The words of index IX whose lowercase form starts with LOWER, in index order. */
function wordsWithPrefix(ix: PoolWordIndex, lower: string, fn: (w: string) => void) {
  let lo = 0, hi = ix.n;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (ix.lower.slice(ix.loff[mid], ix.loff[mid + 1]) < lower) lo = mid + 1; else hi = mid; }
  for (let i = lo; i < ix.n; i++) {
    if (!ix.lower.startsWith(lower, ix.loff[i]) || ix.loff[i] + lower.length > ix.loff[i + 1]) break;
    fn(ix.words.slice(ix.off[i], ix.off[i + 1]));
  }
}

/* ---------- ranking big candidate lists: keep the snapshot on one worker across queries ---------- */
const listKeys = new WeakMap<FuzzyList, { key: number; k: number; gen: number }>();
let listN = 0;
function pickListSlot() {
  let best: PoolSlot | { k: number; lastUse: number } | null = null;
  for (let k = 0; k < size; k++) { const s = slots[k]; if (s && (s.dead || (s.retired && s.w))) continue; if (!s) { if (!best) best = { k, lastUse: -1 }; continue; } if (!best || s.lastUse < best.lastUse) best = s; }
  return best ? best.k : 0;
}
function rankAsync(list: FuzzyList, opts: FuzzyQuery) {
  if (!isOk()) return null;
  let ent = listKeys.get(list);
  const s = ent && slots[ent.k];
  if (!ent || !s || s.dead || s.retired || s.gen !== ent.gen) {
    const k = pickListSlot();
    ent = { key: ++listN, k, gen: slots[k] ? slots[k]!.gen : 0 };
    listKeys.set(list, ent);
    run('list', { key: ent.key, list }, { worker: k, priority: 'ui' }).catch(() => {});
  }
  return run('rank-candidates', { ...opts, key: ent.key }, { worker: ent.k, priority: 'ui' }) as Promise<FuzzyRanks>;
}
function unlist(list: FuzzyList) {
  const ent = listKeys.get(list);
  if (!ent) return;
  listKeys.delete(list);
  const s = slots[ent.k];
  if (isOk() && s && s.w && s.gen === ent.gen) run('unlist', { key: ent.key }, { worker: ent.k, priority: 'ui' }).catch(() => {});
}

/* ---------- first lex of a big Lisp buffer ---------- */
const LEX_KEY = Symbol('lex');
const failedLex = new WeakMap<EdBuffer, number>();
function lexAsync(b: EdBuffer) {
  if (!isOk() || b._lexBusy) return false;
  // Leave plain text if the worker fails; a new revision can retry.
  if (failedLex.get(b) === b.ver) return true;
  b._lexBusy = true;
  const ver = b.ver, id = b.id, dialect = Ed.lispDialect(b) || 'scheme';
  jobsOf(b).set(LEX_KEY, ver); // Keep the edit log until the worker settles.
  const job = Ed.jobs.start({ name: `Highlight ${b.name}`, owner: b }, async ctx => {
    const task = run('lex', { id, dialect }, { buffers: [b], affinity: id, priority: 'ui' });
    ctx.onCancel(() => task.cancel?.({ hard: true }));
    const m = await task;
    ctx.throwIfCancelled();
    if (b.id === id && task.versions?.get(id) === b.ver && (Ed.lispDialect(b) || 'scheme') === dialect)
      Ed.installLex(b, b.ver, m.cls, m.d, dialect);
  });
  const clear = () => { b._lexBusy = false; jobsOf(b).delete(LEX_KEY); Ed.scheduleRender(); };
  void job.promise.then(clear, () => { failedLex.set(b, ver); clear(); });
  return true;
}

/* The log must reach back to every mirror that can still be patched and to every job in flight. */
H.logFloor = ((prev: EdHooks['logFloor']) => (b: EdBuffer) => {
  let f = prev ? prev(b) : Infinity;
  for (const s of slots) { if (!s) continue; const v = s.mirrors.get(b.id); if (v !== undefined && b.ver - v < DELTA_CAP && v < f) f = v; }
  if (b._jobs) for (const v of b._jobs.values() as Iterable<number>) if (v < f) f = v;
  return f;
})(H.logFloor);

/* ---------- Scheme API ---------- */
const sym = (s: SchemeValue) => s instanceof Sym ? s : intern(String(s));
const fut = (x: SchemeValue) => { if (!(x instanceof Future)) L.signal('wrong-type-argument', 'expected a future, got', x); return x; };
D('thread-run', 'WHAT . ARGS', 'Run WHAT on a thread and return a future. WHAT is a procedure (a copy of its source and of its free variables goes to the thread), a symbol naming a global procedure, or a datum: a (lambda ...) form is compiled there and applied to ARGS; any other datum is evaluated and ARGS must be empty. Keyword options at the end of ARGS: :timeout SECS :name "label" :priority \'ui|\'batch :buffers (list b ...) :now #t. Free variables are copied by value: a set! in the thread changes the copy. Editor primitives that change state (insert, goto-char, keymaps) do not exist there.', ([what, ...args]: SchemeValue[]) => startFuture(what, args, popOpts(args)));
D('thread-eval', 'FORM', 'Evaluate FORM (a datum) at top level of one thread; a future of the value. Global procedures and data FORM names are copied over first.', ([form, ...rest]: SchemeValue[]) => startFuture(form, [], popOpts(rest), true));
D('thread-broadcast', 'FORM', 'Evaluate FORM in every thread now and in every thread started later; a future of #t.', ([form]: SchemeValue[]) => broadcastForm(form));
D('%thread-define', 'NAME FORM', 'Broadcast the definition FORM of NAME (define-threaded).', ([name, form]: SchemeValue[]) => { broadcastForm(form); return sym(name); });
D('%thread-define-local', 'NAME FORM', 'Broadcast the definition FORM of NAME and never copy NAME to a thread (define-thread-local).', ([name, form]: SchemeValue[]) => { threadLocal.add(sym(name).name); broadcastForm(form); return sym(name); });
D('thread-call', 'JOB ARGS', 'A future of the JS job JOB (EdPool.define) run on a thread with ARGS; values cross through the codec.', ([job, args, ...rest]: SchemeValue[]) => {
  const o = popOpts(rest), f = new Future();
  const bufs = new Set(checkBuffers(o));
  const enc = codec.encode(args, { buffers: bufs });
  if (schemeOff()) return localFuture(f, () => codec.decode(local(sym(job).name, enc, [...bufs])));
  const j = startRun(sym(job).name, enc, { ...jobOpts(o), buffers: [...bufs] }), p = j.promise;
  f.job = j;
  p.then(v => { if (!f.settled) settleFuture(f, 'done', safeDecode(v), null, p.versions); }, e => { if (!f.settled) settleFuture(f, e.kind === 'thread-cancelled' ? 'cancelled' : 'failed', undefined, e, p.versions); });
  return f;
});
D('parallel-map', 'F LIST [CHUNK]', 'Map F over LIST on the threads, CHUNK items per job; a future of the list, in order. F is shipped once per thread.', ([f, l, c]: SchemeValue[]) => parallelOp('map', f, l, c, rs => listOf(([] as SchemeValue[]).concat(...rs.map(arr)))));
D('parallel-for-each', 'F LIST [CHUNK]', 'Call F on each element of LIST on the threads; a future of #t.', ([f, l, c]: SchemeValue[]) => parallelOp('for-each', f, l, c, () => true));
D('parallel-filter', 'PRED LIST [CHUNK]', 'The elements of LIST satisfying PRED, found on the threads; a future of the list.', ([f, l, c]: SchemeValue[]) => parallelOp('filter', f, l, c, rs => listOf(([] as SchemeValue[]).concat(...rs.map(arr)))));
D('parallel-reduce', 'F LIST IDENTITY [CHUNK]', 'Reduce LIST with the associative F: each thread folds a chunk from IDENTITY, the main thread folds the chunk results; a future.', ([f, l, id, c]: SchemeValue[]) => parallelOp('reduce', f, l, c, rs => L.call('reduce', [f, id, listOf(rs)]), { value: id }));
D('parallel-any', 'PRED LIST [CHUNK]', 'The first non-#f value of PRED over LIST, in order, found on the threads; a future.', ([f, l, c]: SchemeValue[]) => parallelOp('any', f, l, c, rs => { for (const r of rs) if (r !== false) return r; return false; }));
D('parallel-every', 'PRED LIST [CHUNK]', '#f if PRED fails for an element of LIST, else the last value; a future.', ([f, l, c]: SchemeValue[]) => parallelOp('every', f, l, c, rs => { let v: SchemeValue = true; for (const r of rs) { if (r === false) return false; v = r; } return v; }));
D('thread-grep', 'REGEXP . BUFFERS', 'Every match of REGEXP in BUFFERS (default: all) found on the threads; a future of a list of #(buffer line column text).', ([re, ...bufs]: SchemeValue[]) => {
  if (!(re instanceof RegExp)) L.signal('wrong-type-argument', 'expected a regexp, got', re);
  const targets = bufs.length ? bufs.map(b => Ed.toBuffer(b)) : E.buffers.filter(b => !b.name.startsWith(' '));
  const toList = (res: PoolGrepHit[]) => { const out = []; for (const r of res) { const h = r.hits; for (let i = 0; i < h.length; i += 5) out.push([r.target, h[i + 1], h[i + 2], grepText(r.target, h[i + 3], h[i + 4])]); } return listOf(out); };
  const f = new Future();
  if (schemeOff()) return localFuture(f, () => toList(grepLocal(re.source, re.flags, targets, 100000)));
  const p = grep(re.source, re.flags, targets, 100000);
  p.then(res => settleFuture(f, 'done', toList(res), null, new Map()), e => settleFuture(f, e.kind === 'thread-cancelled' ? 'cancelled' : 'failed', undefined, e, new Map()));
  return f;
});
D('process-run-async', 'ARGV [:timeout SECONDS] [:on-output PROC] [:input TEXT] [:output-file PATH]',
  'Start literal ARGV. :input is UTF-8 text (at most 4 MiB), or #f for closed stdin. Return a future of #(exit-code stdout stderr); the code is #f on signal. :output-file saves raw stdout to a new file only on success and returns empty stdout. PROC receives incremental UTF-8 stdout (unless saved to a file) and stderr. A runtime timeout (default 120 seconds) stops the process and fails the future. Use future-cancel to stop it explicitly.',
  ([args, ...opts]: SchemeValue[]) => {
    const who = 'process-run-async';
    if (Ed.proc.replaying() || globalThis.EdCursors?.replaying())
      throw mkErr('process-error', `${who}: cannot start a process during replay`);
    const hub = H.hubProgram;
    if (!hub && Ed.sync?.started)
      throw mkErr('process-error', `${who}: evaluate on edwind with M-: or a server command, not in this attached frame`);
    if (!hub && (!Ed.host.runProgram || Ed.host.kind !== 'native'))
      throw mkErr('process-error', `${who}: evaluate on edwind with a process hub or in standalone desktop Edwin; a web frame cannot start a process`);
    const argv = arr(args).map(x => S.str(x, who));
    if (!argv[0] || argv.some(s => s.includes('\0'))) throw mkErr('process-error', `${who}: expected a nonempty program and NUL-free arguments`);
    let ms = 120_000, callback: SchemeValue = false;
    let input: string | null = null, file: string | undefined;
    for (let i = 0; i < opts.length; i += 2) {
      const key = opts[i], v = opts[i + 1];
      if (v === undefined) throw mkErr('wrong-number-of-arguments', `${who}: missing option value`);
      if (key === intern(':on-output')) callback = v === false ? false : S.proc(v, who);
      else if (key === intern(':input')) input = v === false ? null : S.str(v, who);
      else if (key === intern(':output-file')) file = v === false ? undefined : S.str(v, who);
      else if (key === intern(':timeout')) {
        const seconds = S.num(v, who);
        if (!(seconds >= 0 && seconds <= 0x7fffffff / 1000)) throw mkErr('range-error', `${who}: invalid timeout`);
        ms = Math.ceil(seconds * 1000);
      } else throw mkErr('error', `${who}: unknown option ${L.write(key)}`);
    }
    if (file !== undefined && (!file || file.includes('\0')))
      throw mkErr('process-error', `${who}: expected a nonempty, NUL-free output file name`);
    const limit = 4 << 20;
    if (input && (input.length > limit || (input.length > limit / 3 && new TextEncoder().encode(input).length > limit)))
      throw mkErr('process-error', `${who}: input exceeds 4 MiB`);
    const f = new Future();
    f.status = 'running';
    const output = !callback ? undefined : (stream: 'stdout' | 'stderr', text: string) => {
      deliverFor(f, () => {
        if (f.status !== 'cancelled') { L.resetOps(); L.apply(callback, [intern(stream), text]); }
      });
    };
    let result: Promise<SchemeValue>;
    if (hub) {
      const run = hub(argv, ms, output, input, file);
      result = run.result;
      f.cancelWait = run.cancel;
    } else {
      result = Ed.host.runProgram!(argv[0], argv.slice(1), input, ms, output && ((out, err) => {
        if (out) output('stdout', out);
        if (err) output('stderr', err);
      }), cancel => { f.cancelWait = cancel; }, file).then(r => {
        if (r.status === 'timeout') throw mkErr('timeout', `${who}: process timed out`);
        if (r.status !== 'exited') throw mkErr('process-error', `${who}: ${r.error || r.status}`);
        if (r.stdoutTruncated || r.stderrTruncated) throw mkErr('process-error', `${who}: output exceeds capture limit`);
        return [r.code ?? false, r.stdout, r.stderr];
      });
    }
    return settleFromPromise(f, result);
  });
D('future?', 'X', '#t if X is a future.', ([x]: SchemeValue[]) => x instanceof Future);
D('future-done?', 'F', '#t when F has a value.', ([f]: SchemeValue[]) => fut(f).status === 'done');
D('future-failed?', 'F', '#t when F failed (or was cancelled).', ([f]: SchemeValue[]) => fut(f).status === 'failed' || (f as Future).status === 'cancelled');
D('future-cancelled?', 'F', '#t when F was cancelled.', ([f]: SchemeValue[]) => fut(f).status === 'cancelled');
D('future-running?', 'F', '#t while F runs on a thread.', ([f]: SchemeValue[]) => fut(f).status === 'running');
D('future-status', 'F', 'queued, running, done, failed or cancelled.', ([f]: SchemeValue[]) => intern(fut(f).status));
D('future-then', 'F ON-VALUE [ON-ERROR]', 'Call ON-VALUE with the value of F, or ON-ERROR with its condition, on the main thread when the command loop is at rest (at once inside a command that awaits F). Returns F.', ([f, ok, bad]: SchemeValue[]) => addHandler(fut(f), { onValue: ok, onError: bad === undefined || bad === false ? null : bad }));
D('future-catch', 'F ON-ERROR', 'Call ON-ERROR with the condition when F fails. Returns F.', ([f, bad]: SchemeValue[]) => addHandler(fut(f), { onError: bad }));
D('future-finally', 'F THUNK', 'Call THUNK when F settles either way. Returns F.', ([f, t]: SchemeValue[]) => addHandler(fut(f), { onFinally: t }));
D('future-progress', 'F ON-PROGRESS', 'Call ON-PROGRESS with each value the job reports with thread-report, before the value. Returns F.', ([f, h]: SchemeValue[]) => { fut(f).progressH.push(h); return f; });
D('future-value', 'F [DEFAULT]', 'The value of F when it is done, DEFAULT (#f) while it runs; a failure is signalled again. Never waits.', ([f, d]: SchemeValue[]) => { fut(f); if ((f as Future).status === 'done') return (f as Future).value; if ((f as Future).status === 'failed' || (f as Future).status === 'cancelled') throw copyError((f as Future).error!); return d === undefined ? false : d; });
L.D<SchemeProcedure>('future-wait', 'F [TIMEOUT]', 'Wait cooperatively for F and return its value or re-signal its failure. TIMEOUT seconds give the timeout condition without cancelling F. Synchronous contexts can only read a ready result.', ([f]: SchemeValue[]) => {
  fut(f);
  if ((f as Future).localQueued) runLocalNow(f as Future);
  if ((f as Future).status === 'done') return (f as Future).value;
  if ((f as Future).settled) throw copyError((f as Future).error!);
  throw new SchemeError('cannot-block', 'future-wait: cannot wait here for ' + (f as Future).__print() + ': return the future from the command, or use future-then', [f]);
}).gen = function* ([value, timeout]: SchemeValue[]) {
  const f = fut(value) as Future;
  const seconds = L.absent(timeout) ? undefined : S.num(timeout, 'future-wait');
  if (seconds !== undefined && (!Number.isFinite(seconds) || seconds < 0))
    throw new SchemeError('range-error', 'future-wait: timeout must be finite and non-negative', [timeout]);
  if (f.localQueued) runLocalNow(f);
  if (f.status === 'done') return f.value;
  if (f.settled) throw copyError(f.error!);
  f.awaited = true;
  const wait = Promise.withResolvers<SchemeValue>();
  const wake = () => { if (f.status === 'done') wait.resolve(f.value); else wait.reject(copyError(f.error!)); };
  f.waiters.push(wake);
  const timer = seconds === undefined ? undefined : setTimeout(() => wait.reject(
    new SchemeError('timeout', `future-wait: ${f.__print()} did not settle in time`, [f])), Math.min(seconds * 1000, 2 ** 31 - 1));
  try { return (yield new S.Block(wait.promise, f.__print())) as SchemeValue; }
  finally {
    clearTimeout(timer);
    const i = f.waiters.indexOf(wake);
    if (i !== -1) f.waiters.splice(i, 1);
  }
};
D('future-error', 'F', 'The condition F failed with, or #f.', ([f]: SchemeValue[]) => fut(f).error || false);
D('future-versions', 'F', 'An alist ((BUFFER . VERSION) ...) of the buffer mirrors the job of F read.', ([f]: SchemeValue[]) => listOf([...fut(f).versions].map(([id, v]) => new Pair(bufferById(id) || id, v))));
function cancelFuture(f: Future) {
  if (f.settled) return false;
  if (f.localQueued || f.cancelWait) {
    f.localQueued = false;
    f.cancelWait?.();
    f.cancelWait = undefined;
    settleFuture(f, 'cancelled', undefined, mkErr('thread-cancelled', 'cancelled'));
    return true;
  }
  if (f.parts) { for (const j of f.parts) cancelJob(j, true); return true; }
  return f.job ? cancelJob(f.job, true) : false;
}
D('future-cancel', 'F', 'Cancel a queued or running F. A running worker is stopped; F fails with thread-cancelled.', ([f]: SchemeValue[]) => cancelFuture(fut(f)));
const workerThread = (t: SchemeValue, who: string) => { if (!(t instanceof WorkerThread)) throw S.typeErr('worker thread', t, who); return t; };
D('make-worker-thread', 'THUNK [NAME]', 'Make an unstarted worker thread from THUNK.', ([f, name]: SchemeValue[]) => new WorkerThread(S.proc(f, 'make-worker-thread'), name));
D('worker-thread-start!', 'THREAD', 'Start THREAD once and return its handle.', ([x]: SchemeValue[]) => {
  const t = workerThread(x, 'worker-thread-start!');
  if (t.future) throw mkErr('control-error', 'worker-thread-start!: thread was already started or cancelled');
  t.future = startFuture(t.thunk, [], { name: t.name });
  t.thunk = undefined;
  return t;
});
D('worker-thread-future', 'THREAD', 'The future of a started or cancelled THREAD.', ([x]: SchemeValue[]) => {
  const t = workerThread(x, 'worker-thread-future');
  if (!t.future) throw mkErr('control-error', 'worker thread has not started');
  return t.future;
});
D('worker-thread-cancel!', 'THREAD', 'Cancel THREAD, even if it has not been started.', ([x]: SchemeValue[]) => {
  const t = workerThread(x, 'worker-thread-cancel!');
  if (t.future) return cancelFuture(t.future);
  t.future = new Future();
  t.thunk = undefined;
  settleFuture(t.future, 'cancelled', undefined, mkErr('thread-cancelled', 'cancelled'));
  return true;
});
const channelArg = (c: SchemeValue, who: string) => { if (!(c instanceof Channel)) throw S.typeErr('channel', c, who); return c; };
D('make-channel', '[CAPACITY]', 'Make a FIFO of up to CAPACITY messages (default 64).', ([cap]: SchemeValue[]) => {
  const n = cap === undefined ? 64 : S.int(cap, 'make-channel');
  if (n < 1 || n > 65536) throw mkErr('range-error', 'make-channel: capacity must be between 1 and 65536');
  return new Channel(n);
});
D('channel-send!', 'CHANNEL VALUE', 'Send a copied message; a full or closed channel rejects the send.', ([c, x]: SchemeValue[]) => {
  channelArg(c, 'channel-send!').send(codec.encode(x, { channelPayload: true }));
  return UNSPEC;
});
D('channel-receive', 'CHANNEL', 'A future of the next message or EOF; at most 64 receives can wait.', ([c]: SchemeValue[]) => channelArg(c, 'channel-receive').receive());
D('channel-close!', 'CHANNEL', 'Close CHANNEL; queued messages can still be read.', ([c]: SchemeValue[]) => { channelArg(c, 'channel-close!').close(); return UNSPEC; });
D('futures-all', 'LIST', 'A future of the list of the values of the futures in LIST; it fails with the first failure.', ([l]: SchemeValue[]) => {
  const fs = arr(l).map(fut), out = new Future(), vals = new Array(fs.length);
  let left = fs.length;
  if (!left) { settleFuture(out, 'done', NIL, null, new Map()); return out; }
  fs.forEach((f, i) => onSettle(f, g => { if (out.settled) return; if (g.status === 'done') { vals[i] = g.value; if (--left === 0) settleFuture(out, 'done', listOf(vals), null, new Map()); } else settleFuture(out, g.status, undefined, g.error, new Map()); }));
  return out;
});
D('futures-any', 'LIST', 'A future of the value of the first future in LIST to be done; it fails when all fail.', ([l]: SchemeValue[]) => {
  const fs = arr(l).map(fut), out = new Future();
  let left = fs.length;
  if (!left) { settleFuture(out, 'failed', undefined, mkErr('error', 'futures-any: no futures'), new Map()); return out; }
  for (const f of fs) onSettle(f, g => { if (out.settled) return; if (g.status === 'done') settleFuture(out, 'done', g.value, null, new Map()); else if (--left === 0) settleFuture(out, g.status, undefined, g.error, new Map()); });
  return out;
});
D('future-now', 'V', 'A future already done with V.', ([v]: SchemeValue[]) => doneFuture(v));
D('thread-count', '', 'Number of threads alive.', () => aliveCount());
D('thread-pool-ok?', '', '#t when threads run Scheme.', () => schemeState === 'yes' && slots.some(s => s && s.ready && s.scheme));
D('in-thread?', '', '#t in a thread, #f on the main thread.', () => false);
D('thread-id', '', 'Index of this thread, #f on the main thread.', () => false);
D('buffer-version', '&optional BUFFER', 'The version number of the text of BUFFER (it grows with every change).', ([b]: SchemeValue[]) => Ed.toBuffer(b).ver);
D('buffer-changed-since?', 'BUFFER VERSION', '#t when the text of BUFFER differs from what it was at VERSION.', ([b, v]: SchemeValue[]) => Ed.changedSince(Ed.toBuffer(b), Number(v)));
const snapshotOwners = new WeakMap<PoolSnapshot, { buffer: EdBuffer; id: PoolId }>();
D('buffer-snapshot', '[BUFFER]', 'Capture a read-only text snapshot. It can be used by workers after BUFFER changes.', ([arg]: SchemeValue[]) => {
  const buffer = Ed.toBuffer(arg);
  const snap = codec.snapshot(buffer.text, buffer.ver);
  snapshotOwners.set(snap, { buffer, id: buffer.id });
  return snap;
});
D('apply-buffer-edit-proposal!', 'SNAPSHOT START END TEXT', 'Replace the one-based range [START, END) from SNAPSHOT only if its buffer is live and the revision is still exact; return #f if stale.', ([arg, start, end, value]: SchemeValue[]) => {
  const snapshot = arg as PoolSnapshot, owner = snapshotOwners.get(snapshot);
  if (!owner) throw S.typeErr('owner buffer snapshot', arg, 'apply-buffer-edit-proposal!');
  const b = owner.buffer;
  if (b.id !== owner.id || b.ver !== snapshot.revision || !E.buffers.includes(b)) return false;
  const a = S.int(start, 'apply-buffer-edit-proposal!') - 1, z = S.int(end, 'apply-buffer-edit-proposal!') - 1;
  if (a < 0 || z < a || z > b.rope.length) throw mkErr('args-out-of-range', 'Edit proposal lies outside the snapshot');
  const text = S.str(value, 'apply-buffer-edit-proposal!');
  if (a !== z || text) Ed.applyBackgroundEdit(b, a, z, text);
  return true;
});
L.magic('thread-pool-size', () => size, v => { setSize(v as number); }, 'Maximum number of pool threads; lowering it retires excess workers.');
L.evalText(`
(define-syntax future
  (syntax-rules () ((_ body ...) (thread-run (lambda () body ...)))))
(define (touch f . timeout) (apply future-wait f timeout))
(define (worker-thread-join! t . timeout) (apply future-wait (worker-thread-future t) timeout))
(define pmap parallel-map)
(define-syntax define-threaded
  (syntax-rules ()
    ((_ (name . args) body ...) (begin (define (name . args) body ...) (%thread-define 'name '(define (name . args) body ...))))
    ((_ name value) (begin (define name value) (%thread-define 'name '(define name value))))))
(define-syntax define-thread-local
  (syntax-rules ()
    ((_ name init) (begin (define name init) (%thread-define-local 'name '(define name init))))))
`);
S.gdoc.set('future', 'Macro: (future EXPR ...) runs the expressions on a thread and returns a future.');
S.gdoc.set('define-threaded', 'Macro: define NAME on the main thread and in every thread, now and later. Helpers it calls must be threaded too.');
S.gdoc.set('define-thread-local', 'Macro: define NAME everywhere, each thread evaluating INIT itself; the value is never copied to a thread.');

/* ---------- consult-grep: every open buffer and every saved file, with preview ---------- */
const grepHistory: string[] = [];
function grepRegex(pat: string) {
  const ci = pat === pat.toLowerCase() ? 'i' : '';
  try { return new RegExp(pat, 'g' + ci); } catch (e) { return new RegExp(pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g' + ci); }
}
CMD('consult-grep', async () => [await Ed.readMini('Grep: ', '', null, { history: grepHistory })], 'PATTERN', 'Search every open buffer and every saved file for PATTERN on the threads; pick a hit with preview and jump to it.', async ([pat]: SchemeValue[]) => {
  if (!pat) L.signal('user-error', 'No pattern given');
  const re = grepRegex(pat as string);
  const targets = [...E.buffers.filter(b => !b.name.startsWith(' ')), ...Ed.Store.list().filter(f => !E.buffers.some(b => b.file === f))];
  let res: PoolGrepHit[];
  try {
    res = isOk() ? await Ed.jobs.wait(Ed.jobs.start({ name: 'Search saved files', foreground: true, quiet: true }, ctx => {
      const task = grep(re.source, re.flags, targets, 2000);
      ctx.onCancel(() => task.cancel?.({ hard: true }));
      return task;
    })) : grepLocal(re.source, re.flags, targets, 2000);
  }
  catch (e) { if (e.kind === 'no-worker' || e.kind === 'thread-died') res = grepLocal(re.source, re.flags, targets, 2000); else throw e; }
  const items: string[] = [], locs: { target: PoolGrepHit['target']; pos: number }[] = [];
  for (const r of res) {
    const name = r.target instanceof Ed.Buffer ? r.target.name : r.target, h = r.hits;
    for (let i = 0; i < h.length; i += 5) { items.push(name + ':' + h[i + 1] + ': ' + grepText(r.target, h[i + 3], h[i + 4]).trim().slice(0, 200)); locs.push({ target: r.target, pos: h[i] }); }
  }
  if (!items.length) L.signal('user-error', 'No matches for ' + pat);
  const w = E.sel!, start = w.buffer, startPt = start.pt, startScroll = w.start;
  const pushJump = EvilCore.prepareJump(w, start, startPt);
  const at = new Map<string, number>(); items.forEach((it, i) => { if (!at.has(it)) at.set(it, i); });
  let picked: string | null = null;
  try {
    picked = await Ed.readMini('Grep ' + pat + ': ', '', () => items, { kind: 'consult-grep', require: true, keepOrder: true,
      onSelect: c => { const k = c === null ? -1 : at.get(c); if (k === undefined || k < 0) return; const loc = locs[k]; if (!(loc.target instanceof Ed.Buffer)) return; if (w.buffer !== loc.target) Ed.setWindowBuffer(loc.target, w); loc.target.pt = loc.pos; E.recenter = 'center'; } });
  } finally {
    if (picked === null) { if (w.buffer !== start && E.buffers.includes(start)) Ed.setWindowBuffer(start, w); start.pt = startPt; w.start = startScroll; }
  }
  const loc = locs[at.get(picked!)!];
  if (loc.target instanceof Ed.Buffer) { if (E.buffers.includes(loc.target)) { pushJump(); Ed.setWindowBuffer(loc.target, w); loc.target.pt = loc.pos; } }
  else if (typeof loc.target === 'string') {
    const b = await Ed.visit(loc.target);
    if (b) { pushJump(); b.pt = Math.min(b.rope.length, loc.pos); }
  }
  E.recenter = 'center';
  return false;
});

globalThis.EdPool = {
  get ok() { return isOk(); },
  get scheme() { return schemeState === 'yes' && slots.some(s => s && s.ready && s.scheme); },
  get size() { return size; }, set size(n: number) { setSize(n); },
  get alive() { return aliveCount(); },
  get ready() { return waitForReady(); },
  setSize, stats, define, run, map, local, shards, cancel: p => p.cancel!(), cancelAll, sync, release, evalForm, callProc, broadcast, deliver, grep, JOB_LIMIT, runSchemeJob, shutdown,
  futureFromPromise,
  wordIndex, wordsIn, wordsWithPrefix, rankAsync, unlist, lexAsync, _fail, _slots: slots, _codec: codec, Future,
};
snapshotLoad();
})();
