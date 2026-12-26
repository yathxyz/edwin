/* Native-only remote file backend. The editor owns buffer state; the SSH worker owns I/O. */
(function () {
'use strict';
const Ed = globalThis.Ed, L = globalThis.L, E = Ed.E, H = Ed.hooks;
const N = globalThis.__n;
const { D, CMD, signal } = L;
const prefix = '/ssh:';
const isPath = (s: string | null): s is `/ssh:${string}` => s !== null && s.startsWith(prefix);
const printable = (s: string) => s.replace(/[\u0000-\u001f\u007f]/g, c => JSON.stringify(c).slice(1, -1));
type Version = string | null;
interface Connection { generation: number; tail: Promise<unknown> }
interface Address { authority: string; dest: string; port: string; path: string }
interface State {
  name: string; authority: string; receipt: Receipt; backedUp: boolean;
  readCoding?: EdFileCoding;
  timer?: number; auto?: string; autoToken?: Version; autoSent?: Partial<CopySent>; autoJob?: EdJob<void>; saving?: boolean; mark?: string;
  /** Recovery copies that failed since the last good one. */
  autoFailed?: { times: number; error: string };
}
interface CopySent { rope: Rope; format: EdFileFormat | undefined }
interface RemoteStat { token: Version; dir: boolean }
interface Receipt {
  route: string; token: Version; identity: string | null; digest: string | null; links: number;
  readOnly: boolean; permissionProof: boolean;
  /** ROUTE is the way to the file with the directories there and their access, WAY the names and links alone. */
  way: string;
  /** A new file whose directory does not exist: how many steps of the way to it do, which are what ROUTE stands for. */
  missing?: number;
}
interface GrepProof { route: string; digest: string }
type GrepGuard = GrepProof & { root: string; key: string; token: string };
type RemoteWrite = { receipt: Receipt } | { conflict: Version };
interface ReadHeader { receipt: Receipt; size: number }
interface PreviewHeader { size: number; capped: boolean; found: boolean }
function tick() {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, 0);
  return promise;
}
const validToken = (v: unknown): v is Version => v === null || typeof v === 'string';
const hash = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
function validReceipt(v: unknown): v is Receipt {
  if (!v || typeof v !== 'object') return false;
  const r = v as Receipt;
  return hash(r.route) && hash(r.way) && typeof r.readOnly === 'boolean' && typeof r.permissionProof === 'boolean' && Number.isSafeInteger(r.links) &&
    (r.missing === undefined || r.token === null && Number.isSafeInteger(r.missing) && r.missing > 1) &&
    (r.token === null ? r.digest === null && r.identity === null && r.links === 0 && !r.readOnly
      : typeof r.token === 'string' && !!r.token && typeof r.identity === 'string' && !!r.identity && r.links > 0 && hash(r.digest));
}
function validGrepProof(v: unknown): v is GrepProof {
  return !!v && typeof v === 'object' && 'route' in v && hash(v.route) && 'digest' in v && hash(v.digest);
}
const sameReceipt = (a: Receipt, b: Receipt) => a.route === b.route && a.token === b.token && a.identity === b.identity &&
  a.digest === b.digest && a.links === b.links && a.readOnly === b.readOnly && a.permissionProof === b.permissionProof && a.missing === b.missing;
const states = new WeakMap<EdBuffer, State>();
const DISCONNECTED = 'SSH disconnected', AUTO_FAILED = 'SSH auto-save failed';
const connections = new Map<string, Connection>();
let generation = 0;

function address(name: string): Address {
  if (/^\/ssh:(?:[^/:#@]+@)?-/.test(name)) return signal('file-error', 'SSH host must not start with -');
  const m = /^\/ssh:(?:([a-zA-Z0-9_.][a-zA-Z0-9_.-]*)@)?([a-zA-Z0-9_.][a-zA-Z0-9_.-]*)(?:#([0-9]+))?:(\/[\s\S]*)$/.exec(name);
  if (!m || m[4].includes('\0') || /[\ud800-\udc7f\udd00-\udfff]/u.test(m[4]) || (m[3] && !(+m[3] > 0 && +m[3] <= 65535)))
    return signal('file-error', 'Invalid SSH file name: use /ssh:[user@]host[#port]:/path');
  const dest = m[1] ? `${m[1]}@${m[2]}` : m[2], port = m[3] ? String(+m[3]) : '';
  return { authority: `${prefix}${dest}${port ? '#' + port : ''}:`, dest, port, path: m[4] };
}
function parent(name: string) {
  const a = address(name), path = a.path.replace(/\/+$/, '');
  return a.authority + (path.slice(0, path.lastIndexOf('/')) || '/');
}
const quote = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";
let helper: string | undefined;
const connection = (a: Address) => {
  let c = connections.get(a.authority);
  if (!c) connections.set(a.authority, c = { generation: ++generation, tail: Promise.resolve() });
  return c;
};
function offline(a: Address) {
  for (const b of E.buffers) {
    const s = states.get(b);
    if (s?.authority === a.authority) s.mark = DISCONNECTED;
  }
  Ed.scheduleRender();
}

function replyMeta(text: string, id: string, op: string): unknown {
  if (!/^[\x20-\x7e]*$/.test(text)) return;
  try {
    const value = JSON.parse(text);
    if (Array.isArray(value) && value.length === 3 && value[0] === id && value[1] === op)
      return value[2];
  } catch (e) { /* invalid reply */ }
}
const writeReady = (meta: unknown): meta is { ready: true } => !!meta && typeof meta === 'object' && 'ready' in meta &&
  meta.ready === true && Object.keys(meta).length === 1;
const writeConflict = (meta: unknown): meta is { conflict: Version } => !!meta && typeof meta === 'object' &&
  'conflict' in meta && validToken(meta.conflict) && Object.keys(meta).length === 1;
const writeToken = (meta: unknown): meta is { token: string } => !!meta && typeof meta === 'object' &&
  'token' in meta && typeof meta.token === 'string' && Object.keys(meta).length === 1;

const SSH_HEADER_LIMIT = 64 << 10;
const SSH_INPUT_CHUNK = 64 << 10; // Per-append byte limit of the native SSH input handle.
const SEARCH_FRAME = 16 << 10, SEARCH_BATCH = 64, SEARCH_LIMIT = 5000;
const DIRECTORY_LIMIT = 10000;
const directoryOp = (op: string) => op === 'list-index' || op === 'list-rows';
const searchPath = (name: unknown): name is string =>
  typeof name === 'string' && name.startsWith('/') && !/[\0\ud800-\udc7f\udd00-\udfff]/u.test(name);

function searchReader(id: string, op: string, receive: (rows: unknown[], count: number) => void, ctx: EdJobContext) {
  const limit = op === 'list-index' ? DIRECTORY_LIMIT : op === 'list-rows' ? SEARCH_BATCH : SEARCH_LIMIT;
  let tail = '', count = 0, wire = 0, status: EdProjectInventory | undefined;
  return {
    push(text: string) {
      // The helper ASCII-escapes JSON, so units here are wire bytes, even for
      // non-ASCII names. Reserve one (separately bounded) final status frame.
      if (directoryOp(op) && ((wire += text.length) > (8 << 20) + SEARCH_FRAME || /[^\x00-\x7f]/.test(text))) return false;
      for (let at = 0; at < text.length && !ctx.cancelled;) {
        const cut = text.indexOf('\n', at), end = cut < 0 ? text.length : cut;
        if (status || tail.length + end - at >= SEARCH_FRAME) return false;
        tail += text.slice(at, end);
        if (cut < 0) break;
        const meta = replyMeta(tail, id, op);
        tail = '';
        at = cut + 1;
        if (Array.isArray(meta)) {
          if (!meta.length || meta.length > SEARCH_BATCH || count + meta.length > limit) return false;
          count += meta.length;
          receive(meta, count);
        } else if (meta && typeof meta === 'object' && 'truncated' in meta && typeof meta.truncated === 'boolean' &&
            'skippedNames' in meta && typeof meta.skippedNames === 'number' && Number.isSafeInteger(meta.skippedNames) && meta.skippedNames >= 0 &&
            'skippedDirs' in meta && typeof meta.skippedDirs === 'number' && Number.isSafeInteger(meta.skippedDirs) && meta.skippedDirs >= 0) {
          status = { truncated: meta.truncated, skippedNames: meta.skippedNames, skippedDirs: meta.skippedDirs };
          if (directoryOp(op)) {
            if (!('dir' in meta) || !('identity' in meta)) return false;
            Object.assign(status, { dir: meta.dir, identity: meta.identity });
          }
        } else return false;
      }
      return true;
    },
    get result() { return tail === '' ? status : undefined; },
  };
}

/* Serial per destination: otherwise two simultaneous first uses can both try to become master.
   Keep the queue behind the native child's reap, not behind the possibly abandoned editor wait. */
function request<T>(ctx: EdJobContext, name: string, op: string, args: unknown[] = [], input: number | null = null,
    receive?: (rows: unknown[], count: number) => void, check?: () => void): Promise<{ meta: T; data?: Uint8Array }> {
  const a = address(name), c = connection(a);
  const supervised = op === 'grep' || op === 'project-files' || directoryOp(op);
  const raw = op === 'read' || op === 'preview';
  const stagedWrite = op === 'write' || op === 'auto-save';
  const listedMutation = (op === 'copy' || op === 'rename') && args.length > 1 || op === 'remove-at' && args.length > 3;
  let stop: (() => void) | undefined, lastProgress = -Infinity, received = 0;
  const run = async () => {
    ctx.throwIfCancelled();
    check?.(); // The previous request on this authority may have disconnected while this one waited.
    ctx.progress({ message: input === null ? 'Connecting over SSH' : 'Sending over SSH' });
    if (helper === undefined) {
      N.load('native/remote-helper');
      helper = 'exec python3 -X utf8 -c ' + quote(edwinRemoteHelper) + ' ';
    }
    {
      const id = crypto.randomUUID(), cmd = helper + quote(JSON.stringify([id, op, a.path, ...args]));
      let authorize: (() => void) | undefined;
      let releaseCommit: (() => void) | undefined;
      let prelude = '', sawPrelude = false, invalidPrelude = false;
      const search = receive && searchReader(id, op, receive, ctx);
      let streamFailure: { error: unknown } | undefined;
      const r = await globalThis.EdNativeHost.runSsh(a.dest, a.port, cmd, input, c.generation, text => {
        if (!text || ctx.cancelled) return;
        if (search) {
          if (invalidPrelude || streamFailure) return;
          try { invalidPrelude = !search.push(text); }
          catch (error) { streamFailure = { error }; }
          if (invalidPrelude || streamFailure) { stop?.(); return; }
        }
        if (stagedWrite) {
          if (sawPrelude) return;
          const cut = text.indexOf('\n'), end = cut < 0 ? text.length : cut;
          if (prelude.length + end <= SSH_HEADER_LIMIT) {
            prelude += text.slice(0, end);
            if (cut < 0) return;
            sawPrelude = true;
            const meta = replyMeta(prelude, id, op);
            if (cut === text.length - 1 && writeConflict(meta) && op === 'write') return;
            if (cut === text.length - 1 && writeReady(meta) && authorize) {
              try { check?.(); releaseCommit = ctx.beginCommit(); }
              catch (error) { streamFailure = { error }; stop?.(); return; }
              authorize();
              ctx.progress({ message: 'Committing SSH upload' });
              return;
            }
          }
          sawPrelude = invalidPrelude = true;
          stop?.(); // Bad startup output must never authorize or strand a ready helper.
          return;
        }
        received += text.length;
        const now = performance.now();
        if (now - lastProgress >= 120) {
          lastProgress = now;
          ctx.progress({ count: received, message: `${Math.ceil(received / 1024)} ${raw ? 'KiB' : 'Ki chars'} received` });
        }
      }, (cancel, commit) => { stop = cancel; authorize = commit; }, supervised, raw, stagedWrite, !!search);
      stop = undefined;
      if (!r.sshCommitSent) releaseCommit?.();
      const disconnected = r.status === 'exited' && r.code === 255;
      if (disconnected || r.status === 'timeout') {
        offline(a);
        c.generation = ++generation;
      }
      const failed = r.status !== 'exited' || r.code !== 0;
      const failure = failed ? r.stderr.trim() || r.error || (disconnected ? 'SSH disconnected' : r.status) : '';
      const invalid = () => {
        if (listedMutation) return signal('file-outcome-unknown', `SSH ${op} was not acknowledged: ${failure || 'invalid or missing reply'}`);
        if (!r.sshCommitSent) return signal('file-error', 'Invalid SSH reply (unexpected shell startup output or incomplete transfer)');
        const msg = `SSH save outcome unknown for ${printable(name)}; verify the file before retrying (${failed ? failure : 'invalid or missing acknowledgement'})`;
        return signal('file-outcome-unknown', msg);
      };
      if (r.sshCommitSent && failed) return invalid();
      if (listedMutation && (disconnected || r.status === 'timeout' || r.status === 'cancelled')) return invalid();
      if (!r.sshCommitSent) {
        ctx.throwIfCancelled();
        if (streamFailure) throw streamFailure.error;
        if (invalidPrelude) return invalid();
        if (r.status === 'cancelled') return L.quit();
        if (disconnected) {
          return signal('file-error', `SSH ${a.dest} disconnected or could not connect (batch mode; check your SSH agent, keys and host configuration): ${r.stderr.trim() || 'exit 255'}`);
        }
        if (r.status === 'timeout') return signal('file-error', `SSH ${a.dest} timed out`);
        if (failed) return signal('file-error', `SSH ${op} ${printable(name)}: ${failure}`);
      }
      if (r.stdoutTruncated) return r.sshCommitSent || listedMutation ? invalid() : signal('file-error', 'Remote output exceeds 64 MiB');
      if (r.stdoutInvalidUtf8) return r.sshCommitSent || listedMutation ? invalid() : signal('file-error', `SSH ${op} returned non-UTF-8 text`);
      if (search) return search.result === undefined ? invalid() : { meta: search.result as T };
      const chunks = r.stdoutChunks ?? [];
      const limit = op === 'list' ? 64 << 20 : SSH_HEADER_LIMIT;
      let i = 0, bytes = r.stdoutBytes!;
      const nextEnvelope = () => {
        let header = '';
        while (i < chunks.length) {
          const chunk = chunks[i], cut = chunk.indexOf('\n');
          const end = cut < 0 ? chunk.length : cut;
          if (header.length + end > limit) return;
          header += chunk.slice(0, end);
          if (cut < 0) { i++; continue; }
          chunks[i] = chunk.slice(cut + 1);
          bytes -= header.length + 1; // Python JSON headers are ASCII
          return replyMeta(header, id, op);
        }
      };
      let meta = nextEnvelope();
      if (r.sshCommitSent) {
        if (!writeReady(meta)) return invalid();
        meta = nextEnvelope();
      }
      if (meta === undefined) return invalid();
      if (!raw) {
        if (bytes !== 0) return invalid();
        if (stagedWrite && !(writeConflict(meta) ? op === 'write' : r.sshCommitSent &&
            (op === 'auto-save' ? writeToken(meta) : !!meta && typeof meta === 'object' && 'receipt' in meta &&
            validReceipt(meta.receipt) && meta.receipt.token !== null && meta.receipt.permissionProof))) return invalid();
        return { meta: meta as T };
      }
      const h = meta as ReadHeader | PreviewHeader;
      if (!h || !Number.isSafeInteger(h.size) || h.size < 0 || bytes !== h.size) return invalid();
      if (op === 'read') {
        if (!('receipt' in h) || !validReceipt(h.receipt) || h.receipt.token === null && bytes !== 0) return invalid();
      } else if (bytes > 65536 || !('capped' in h) || typeof h.capped !== 'boolean' || !('found' in h) || typeof h.found !== 'boolean') return invalid();
      const data = new Uint8Array(bytes);
      let at = 0, yieldAt = 1 << 20;
      for (; i < chunks.length; i++) {
        const chunk = chunks[i], end = at + chunk.length;
        if (end > bytes) return invalid();
        for (let j = 0; at < end;) {
          const limit = Math.min(end, yieldAt);
          while (at < limit) data[at++] = chunk.charCodeAt(j++);
          if (at === yieldAt && at < bytes) { yieldAt += 1 << 20; await tick(); ctx.throwIfCancelled(); }
        }
        chunks[i] = '';
      }
      if (at !== bytes) return invalid();
      return { meta: meta as T, data };
    }
  };
  const pending = c.tail.then(run);
  const reaped = c.tail = pending.then(() => {}, () => {});
  ctx.onCancel(() => { stop?.(); return reaped; });
  return pending;
}
function remoteJob<T>(name: string, owner: EdJobOptions['owner'], foreground: boolean, work: (ctx: EdJobContext) => T | PromiseLike<T>) {
  return Ed.jobs.start({ name, owner, kind: 'network', foreground, quiet: !foreground }, work);
}
function describe<T>(name: string, op: string, args: unknown[] = [], background = false, register?: (cancel: () => void) => void, owner = parent(name)) {
  const job = remoteJob(`SSH ${op} ${printable(name)}`, owner, !background, async ctx => (await request<T>(ctx, name, op, args)).meta);
  register?.(() => job.cancel());
  return background ? job.promise : Ed.jobs.wait(job);
}
const stat = (name: string) => describe<RemoteStat>(name, 'stat');

async function read(ctx: EdJobContext, name: string, coding?: EdFileCoding, known?: State, args?: unknown[], check?: () => void) {
  const { meta, data } = await request<ReadHeader>(ctx, name, 'read', args, null, undefined, check);
  coding ??= known && sameReceipt(known.receipt, meta.receipt) ? known.readCoding : undefined;
  ctx.throwIfCancelled(); check?.();
  const decoded = await EdNativeHost.decodeFile(data!, coding, cancel => ctx.onCancel(cancel));
  return { file: { ...decoded, revision: meta.receipt.token ?? meta.receipt.route }, receipt: meta.receipt, coding };
}

async function prepareRope(ctx: EdJobContext, rope: Rope, format: EdFileFormat | undefined, check: () => void) {
  const id = N.sshInputCreate();
  const current = () => { ctx.throwIfCancelled(); check(); };
  try {
    let copied = 0;
    for (const chunk of await EdNativeHost.encodeFile(rope, format, current)) {
      current();
      for (let at = 0; at < chunk.length; at += SSH_INPUT_CHUNK) {
        const part = chunk.length <= SSH_INPUT_CHUNK ? chunk : chunk.subarray(at, at + SSH_INPUT_CHUNK);
        N.sshInputAppend(id, part);
        if ((copied += part.length) >= 1 << 20) { copied = 0; await tick(); current(); }
      }
    }
    return id;
  } catch (e) { N.sshInputDrop(id); throw e; }
}
/* Region exports are bounded per input turn. Full snapshots use the native file codec worker. */
async function prepare(ctx: EdJobContext, b: EdBuffer, from: number, to: number, format?: EdFileFormat) {
  const ver = b.ver, n = b.rope.length;
  if (from === 0 && to === n) return prepareRope(ctx, b.rope.fork(), format, () => {
    if (b.ver !== ver) signal('file-error', 'Buffer changed while encoding SSH upload');
  });
  const id = N.sshInputCreate();
  const bodyFormat = format?.bom ? { ...format, bom: false } : format;
  try {
    const offset = (p: number) => p < 0 ? Math.max(0, n + p) : Math.min(p, n);
    const start = offset(from), end = offset(to), total = Math.max(0, end - start);
    ctx.progress({ count: 0, total, message: 'Preparing SSH upload' });
    let lastProgress = performance.now();
    if (format?.bom) N.sshInputAppend(id, EdFileCodec.encode('', format));
    for (let pos = start; pos < end;) {
      ctx.throwIfCancelled();
      if (b.ver !== ver) return signal('file-error', 'Buffer changed while preparing SSH upload');
      let next = Math.min(end, pos + 8192);
      if (next < end) {
        const ch = b.rope.charCodeAt(next - 1);
        if (ch >= 0xd800 && ch <= 0xdbff) next++;
      }
      const text = b.rope.slice(pos, next);
      try { N.sshInputAppend(id, bodyFormat ? EdFileCodec.encode(text, bodyFormat) : text); }
      catch (e) { return signal('file-error', String(e)); }
      pos = next;
      const now = performance.now();
      if (pos === end || now - lastProgress >= 120) {
        lastProgress = now;
        ctx.progress({ count: pos - start, total, message: 'Preparing SSH upload' });
      }
      if (pos < end) await tick();
    }
    return id;
  } catch (e) { N.sshInputDrop(id); throw e; }
}
const visitIdentity = (authority: string, identity: string | null) => identity === null ? null : `ssh:${JSON.stringify([authority, identity])}`;
function use(b: EdBuffer, name: string, { receipt, coding }: { receipt: Receipt; coding?: EdFileCoding }) {
  const s: State = { name, authority: address(name).authority, receipt, readCoding: coding, backedUp: false };
  states.set(b, s);
  Ed.setFileVisitIdentity(b, visitIdentity(s.authority, receipt.identity));
  return s;
}
const bufferLabel = (name: string) => printable(address(name).path.split('/').pop() || name);
async function open(name: string, display: boolean, background: boolean,
    checked?: { register: EdRegisterCancel; check(): void } & ({ listed: EdListedFile } |
      { root: string; key: string; revision: string; commit(b: EdBuffer, notify: () => void): void } |
      { edit: GrepGuard; receipt: Receipt; created(b: EdBuffer): void })) {
  const match = checked && 'revision' in checked ? checked : undefined;
  const edit = checked && 'edit' in checked ? checked : undefined, route = pinnedRoute(name);
  const check = () => { route(); checked?.check(); };
  const destination = Ed.beginFileVisit(display, background);
  const existing = () => E.buffers.find(b => b.file === name && states.get(b)?.name === name);
  const useExisting = (b: EdBuffer) => {
    if (destination.current()) { Ed.setWindowBuffer(b); const notice = Ed.fileNotice(b); if (notice) Ed.message(notice); }
    const notify = () => { H.visited?.(b, name, false); };
    if (match) match.commit(b, notify); else notify();
    return b;
  };
  const before = existing();
  const beforeVer = before?.ver, beforeDirty = before?.dirtyGeneration;
  if (before && !checked) return useExisting(before);
  const args = match ? [match.root, match.key, match.revision] : edit ? [edit.edit]
    : checked && 'listed' in checked ? [checked.listed] : undefined;
  const job = remoteJob(`Reading ${printable(name)}`, parent(name), !background, async ctx => {
    const r = await read(ctx, name, undefined, undefined, args, check);
    if (checked && !sameReceipt(r.receipt, await fileReceipt(ctx, name, check, args)))
      return signal('user-error', 'SSH file changed before visit');
    return r;
  });
  checked?.register(() => job.cancel());
  const r = await (background ? job.promise : Ed.jobs.wait(job));
  const opened = existing();
  if (checked) {
    check();
    if (edit && (opened || !sameReceipt(edit.receipt, r.receipt)))
      return signal('user-error', 'SSH project match changed before visit; run project search again');
    if (opened !== before || match && r.receipt.token !== match.revision || opened && (Ed.lifecycleDirty(opened) ||
        opened.ver !== beforeVer || opened.dirtyGeneration !== beforeDirty || !sameReceipt(states.get(opened)!.receipt, r.receipt)))
      return signal('user-error', match ? 'Project match is stale; run project search again' : 'Directory entry changed before visit');
  }
  if (opened) return useExisting(opened);
  const label = bufferLabel(name);
  const mode = edit ? Ed.modeFor(name) : undefined;
  if (edit) check();
  const install = (protectHooks?: () => void) => {
    const b = Ed.newFileBuffer(label);
    Ed.registerBuffer(b);
    b.pt = 0; b.file = name; b.mode = mode ?? Ed.modeFor(name);
    Ed.installDiskFile(b, r.file, edit && (() => {
      use(b, name, r);
      edit.created(b);
      protectHooks!();
    }));
    if (!edit) use(b, name, r);
    if (E.booted) Ed.runHookSafely('buffer-list-update-hook', []);
    if (match) {
      match.commit(b, () => { H.visited?.(b, name, true); Ed.runFileVisitHooks(b); });
      return b;
    }
    H.visited?.(b, name, true);
    const show = destination.current();
    if (show) {
      Ed.setWindowBuffer(b);
      if (r.receipt.missing) Ed.message(`(New remote file; the directory ${Stack.displayPath(parent(name))} does not exist yet, so there is no recovery copy)`);
      else if (r.receipt.token === null) Ed.message('(New remote file)');
      if (background) Ed.runHookSafely('window-configuration-change-hook', []);
    }
    const notice = Ed.fileNotice(b);
    if (show && notice) Ed.message(notice);
    Ed.runFileVisitHooks(b);
    return b;
  };
  if (!edit) return install();
  try { return Ed.checkedVisitInstallation(install); }
  catch (e) { return signal('user-error', `${printable(name)}: checked SSH grep visit failed (${Ed.errorText(e)})`); }
}

L.defvar('make-backup-files', true, 'Make a ~ backup on the first save of an existing SSH file in a visit.');
L.defvar('auto-save-default', true, 'Write a private recovery sibling for changed SSH buffers after idle edits.');
L.defvar('remote-auto-save-delay', 5, 'Seconds after the last edit before auto-saving an SSH buffer.');
/** The version of our recovery copy. The host is asked for it after a failure, while autoSent says that a write (of that
    text, if any) or a removal may or may not have happened. A copy that holds anything else is somebody's who went on in it. */
async function recoveryToken(ctx: EdJobContext, s: State, path: string) {
  if (!s.autoSent) return s.autoToken;
  const { meta: { receipt: { token } }, data } = await request<ReadHeader>(ctx, path, 'read');
  if (token !== null && token !== s.autoToken) {
    const { rope, format } = s.autoSent, check = () => ctx.throwIfCancelled();
    let at = 0;
    const ours = rope && (await EdNativeHost.encodeFile(rope, format, check)).every(part => part.every(byte => byte === data![at++]));
    if (!ours || at !== data!.length) {
      s.auto = s.autoSent = undefined; // The next copy gets a name of its own.
      return signal('file-error', `${printable(path)}: SSH recovery file changed on disk`);
    }
  }
  s.autoSent = undefined;
  return s.autoToken = token;
}
function armAutoSave(b: EdBuffer, s: State, wait = 1) {
  clearTimeout(s.timer);
  s.timer = undefined;
  if (!L.truthy(L.get('auto-save-default'))) return;
  const delay = Number(L.get('remote-auto-save-delay')) * wait;
  if (!Number.isFinite(delay) || delay <= 0) return;
  s.timer = setTimeout(async () => {
    s.timer = undefined;
    if (states.get(b) !== s || b.file !== s.name || !E.buffers.includes(b) || !b.modified) return;
    if (s.saving || s.autoJob) { armAutoSave(b, s); return; }
    const job = s.autoJob = remoteJob(`Recovering ${printable(s.name)}`, b, false, async ctx => {
      if (s.receipt.missing) {
        // The copy belongs beside the file. After the next edit we look again whether it can.
        const { receipt } = s, now = await currentReceipt(ctx, s.name, pinnedRoute(s.name), receipt);
        if (now.missing || s.receipt !== receipt) return;
        if (now.token === null) s.receipt = now;
      }
      if (!s.auto) {
        const a = address(s.name), suffix = crypto.randomUUID();
        s.auto = `${parent(s.name).replace(/\/$/, '')}/#${a.path.split('/').pop()}.${suffix}#`;
        s.autoToken = null;
      }
      const path = s.auto;
      let input: number | undefined;
      const sent: CopySent = { rope: b.rope.fork(), format: b.fileFormat };
      try {
        input = await prepare(ctx, b, 0, b.rope.length, b.fileFormat);
        const { meta } = await request<{ token: string }>(ctx, path, 'auto-save', [await recoveryToken(ctx, s, path)], input);
        s.autoToken = meta.token;
      } catch (e) {
        if (e instanceof L.SchemeError && e.kind === 'file-outcome-unknown') s.autoSent = sent;
        else s.autoSent ??= {};
        throw e;
      } finally { if (input !== undefined) N.sshInputDrop(input); }
    });
    try {
      await job.promise;
      s.autoFailed = undefined;
      if (s.mark === AUTO_FAILED || s.mark === DISCONNECTED) { s.mark = undefined; Ed.scheduleRender(); }
    } catch (e) {
      if (job.state === 'cancelled') return;
      if (s.mark !== DISCONNECTED) s.mark = AUTO_FAILED;
      const error = Ed.errorText(e), times = (s.autoFailed?.times ?? 0) + 1;
      if (s.autoFailed?.error !== error) Ed.message(error);
      s.autoFailed = { times, error };
      Ed.scheduleRender();
      // Again without waiting for an edit, but ever more seldom.
      if (s.timer === undefined) armAutoSave(b, s, Math.min(2 ** times, 64));
    } finally { s.autoJob = undefined; }
  }, delay * 1000);
}
const prevEdited = H.edited;
H.edited = (b, entry, batch) => { prevEdited?.(b, entry, batch); const s = states.get(b); if (s && s.name === b.file) armAutoSave(b, s); };
const prevLook = H.look;
H.look = (b, w) => {
  const look = prevLook?.(b, w) || {}, s = states.get(b), mark = s?.name === b.file ? s?.mark : undefined;
  if (mark) look.extra = look.extra ? `${look.extra} [${mark}]` : `[${mark}]`;
  return look;
};
async function removeRecovery(ctx: EdJobContext, s?: State) {
  if (!s) return;
  try { await s.autoJob?.promise; } catch (e) { /* already reported */ }
  ctx.throwIfCancelled();
  const path = s.auto;
  if (!path || s.autoToken === null && !s.autoSent) return;
  try {
    const token = await recoveryToken(ctx, s, path);
    s.autoSent = {};
    await request(ctx, path, 'remove-recovery', [token]);
    s.auto = undefined; s.autoToken = undefined; s.autoSent = undefined;
  } catch (e) { if (!ctx.cancelled) Ed.message(`Recovery file kept: ${printable(path)} (${Ed.errorText(e)})`); }
}
function pinnedRoute(name: string) {
  const c = connection(address(name)), epoch = c.generation;
  return () => {
    if (H.remoteFiles !== fs || c.generation !== epoch) signal('file-error', `SSH route changed: ${printable(name)}`);
  };
}
function lifecycleJob<T>(label: string, b: EdBuffer, life: Pick<EdLifecycleContext, 'onCancel'>, run: (ctx: EdJobContext) => Promise<T>) {
  const job = remoteJob(label, b, true, run);
  life.onCancel(() => job.cancel());
  return Ed.jobs.wait(job);
}
async function fileReceipt(ctx: EdJobContext, name: string, check: () => void, args?: unknown[]) {
  const { meta } = await request<Receipt>(ctx, name, 'file-receipt', args, null, undefined, check);
  if (!validReceipt(meta)) return signal('file-error', 'Invalid SSH file receipt');
  check(); return meta;
}
/* The receipt now of a file that had receipt OLD. A new file whose directory was missing stays one when somebody
   has made the directory; the host checks that it is still on the way that was seen. */
async function currentReceipt(ctx: EdJobContext, name: string, check: () => void, old: Receipt | undefined, make = false) {
  if (!old?.missing) return fileReceipt(ctx, name, check);
  const { meta } = await request<Receipt>(ctx, name, 'new-file', [old.route, old.missing, make], null, undefined, check);
  if (!validReceipt(meta)) return signal('file-error', 'Invalid SSH file receipt');
  check(); return meta;
}
/* Is the file as it was at receipt A, where B is its currentReceipt? */
const unchangedSince = (a: Receipt, b: Receipt) => a.missing ? b.token === null : sameReceipt(a, b);
function requireWriteReceipt(name: string, receipt: Receipt) {
  if (!receipt.permissionProof)
    signal('file-error', `${printable(name)}: cannot verify SSH file ACLs or security attributes; Python xattr APIs unavailable on the SSH host`);
}
/* Publish an ordinary lifecycle save using the receipt and staged-write handshake. */
async function saveChecked(ctx: EdJobContext, name: string, rope: Rope, format: EdFileFormat | undefined,
    rev: Receipt, backup: boolean, check: () => void, same?: State) {
  check();
  const input = await prepareRope(ctx, rope, format, check);
  try {
    const { meta } = await request<RemoteWrite>(ctx, name, 'write', [rev.token, backup, rev], input, undefined, check);
    if ('conflict' in meta) {
      if (same) same.mark = 'SSH file changed';
      return signal('file-error', `${printable(name)}: SSH file changed before writing; disk contents kept`);
    }
    if (meta.receipt.route !== rev.route || meta.receipt.links !== 1)
      return signal('file-outcome-unknown', `SSH save outcome unknown: unexpected receipt for ${printable(name)}`);
    return meta.receipt;
  } finally { N.sshInputDrop(input); }
}

function grepEdit(name: string, a: Address, c: Connection, epoch: number, guard: GrepGuard): EdGrepEditProof {
  const stale = (reason: string): never => signal('user-error', `${printable(name)}: ${reason}; run project search again`);
  const args = [guard];
  interface Visit {
    b: EdBuffer; state: State | undefined; baseline: Receipt | undefined;
    name: string; ver: number; dirty: number; mode: string; readOnly: boolean;
    disk: EdBuffer['disk']; format: EdFileFormat | undefined; rope: Rope;
  }
  const capture = (b: EdBuffer): Visit => {
    const state = states.get(b);
    return { b, state, baseline: state?.receipt, name: b.name, ver: b.ver, dirty: b.dirtyGeneration, mode: b.mode,
      readOnly: b.readOnly, disk: b.disk, format: b.fileFormat, rope: b.rope };
  };
  return { async prepare(life) {
    const route = () => {
      life.check();
      if (H.remoteFiles !== fs || c.generation !== epoch) stale('SSH project route changed');
    };
    const work = <T>(label: string, f: (ctx: EdJobContext) => Promise<T>) => lifecycleJob(`${label} ${printable(name)}`, life.origin, life, f);
    let unchecked: number | undefined;
    function checkAliases(identity: string, b: EdBuffer | null) {
      route();
      if (Ed.fileVisitConflict(name, identity, b)) stale('SSH file has another buffer visit or alias');
      const current = Ed.uncheckedFileVisitGeneration();
      if (unchecked === current) return;
      // Other checked participants advance this counter too. Only unchecked
      // SSH visits on this authority could conceal an alias we cannot prove.
      for (const other of Ed.uncheckedFileVisits())
        if (isPath(other.file) && address(other.file).authority === a.authority)
          stale('An unverified SSH buffer visit could alias this file');
      unchecked = current;
    }
    function source(receipt: Receipt, identity: string, rope: Rope, format: EdFileFormat, visit: Visit | null): EdGrepEditSource {
      const b = visit?.b ?? null;
      if (visit && (visit.state?.name !== name || !visit.baseline || !sameReceipt(visit.baseline, receipt) || !visit.format ||
          visit.format.binary || visit.format.encoding !== format.encoding || visit.format.bom !== format.bom || visit.format.eol !== format.eol))
        stale('SSH buffer visit is stale');
      const check = (applied = 0) => {
        checkAliases(identity, b);
        if (visit && (!Ed.bufferLive(visit.b) || visit.b.file !== name || visit.b.name !== visit.name ||
            visit.b.rope !== visit.rope || visit.b.mode !== visit.mode || visit.b.ver !== visit.ver + applied ||
            states.get(visit.b) !== visit.state || visit.state!.receipt !== visit.baseline || visit.state!.saving ||
            visit.b.disk !== visit.disk || visit.b.fileFormat !== visit.format || visit.b.fileCodingVersion !== undefined || visit.b.saving ||
            visit.b.shared || visit.b.browserRevision !== undefined || visit.b.brainNote || visit.b.brainBody || visit.b.saveLocalBuffer ||
            visit.b.directory || visit.b.minibuf || visit.b.readOnly || visit.b.restriction || visit.b.excerpt || visit.b.excerptList ||
            Ed.listLanguageDisplay(visit.b)))
          stale('SSH buffer visit changed or is read-only');
        if (visit && !applied && (Ed.lifecycleDirty(visit.b) || visit.b.dirtyGeneration !== visit.dirty))
          stale('SSH visiting buffer has unsaved changes');
      };
      return { file: name, identity, visitor: b, rope, format, check, async recheck() {
        check();
        if (!sameReceipt(receipt, await work('Checking', ctx => fileReceipt(ctx, name, check, args)))) stale('SSH project match changed');
        check();
      } };
    }
    function visitUnopened(receipt: Receipt, identity: string): NonNullable<EdGrepEditSource['visit']> {
      return async created => {
        const check = () => checkAliases(identity, null);
        check();
        let opened!: EdGrepEditSource;
        await open(name, false, false, { edit: guard, receipt, check, register: life.onCancel, created(b) {
          const visit = capture(b);
          created(() => Ed.retireOwnedBuffer(b, () => b.file === name && b.name === visit.name && b.mode === visit.mode &&
            b.rope === visit.rope && b.ver === visit.ver && b.dirtyGeneration === visit.dirty &&
            b.disk === visit.disk && b.fileFormat === visit.format && b.readOnly === visit.readOnly && b.fileCodingVersion === undefined &&
            states.get(b) === visit.state && visit.state!.receipt === visit.baseline && !visit.state!.saving &&
            !b.modified && !b.saving && !b.shared && b.browserRevision === undefined && !b.brainNote && !b.brainBody &&
            !b.saveLocalBuffer && !b.directory && !b.minibuf && !b.excerpt && !b.excerptList && !b.restriction && !Ed.listLanguageDisplay(b) &&
            b !== E.current && !Ed.allWindows().some(w => w.buffer === b || w.prev.includes(b))));
          opened = source(receipt, identity, visit.rope, visit.format!, visit);
        } });
        opened.check();
        return opened;
      };
    }
    route();
    const b = Ed.bufferAtFile(name, false), visit = b && capture(b);
    const { file, receipt } = await work('Reading', ctx => read(ctx, name, undefined, undefined, args, route));
    route();
    const identity = visitIdentity(a.authority, receipt.identity);
    if (receipt.token !== guard.token || receipt.digest !== guard.digest || receipt.route !== guard.route || !identity)
      return stale('SSH project match changed');
    if (file.format.binary || receipt.readOnly) stale('SSH file is binary or read-only');
    requireWriteReceipt(name, receipt);
    if (receipt.links !== 1) stale('SSH file is multiply linked');
    const prepared = source(receipt, identity, visit?.rope ?? file.rope, file.format, visit);
    prepared.check();
    if (!visit) prepared.visit = visitUnopened(receipt, identity);
    return prepared;
  } };
}
function pinVisit(b: EdBuffer, name: string) {
  const original = b.file, state = states.get(b), baseline = state?.receipt;
  const old = state?.name === original ? state : undefined;
  if (isPath(original) && !old) return signal('file-error', 'Cannot verify this SSH visit; revisit its source');
  const destination = pinnedRoute(name), source = old && name !== original ? pinnedRoute(old.name) : undefined;
  return { old, current: () => E.buffers.includes(b) && b.file === original && states.get(b) === state && state?.receipt === baseline,
    check() {
      destination(); source?.();
      if (!this.current()) signal('file-error', `SSH buffer or visit changed: ${printable(name)}`);
    } };
}
function checkLocation(name: string, old: Receipt, now: Receipt) {
  // A missing directory: the question names it, and the save makes it where this receipt saw it missing.
  if (!old.missing && !now.missing && old.route && old.way !== now.way)
    signal('file-error', `${printable(name)}: SSH destination changed; revisit its source`);
}
async function prepareSave(b: EdBuffer, name: string, life: EdLifecycleContext): Promise<EdRemoteSaveAction> {
  if (b.fileFormat?.binary) return signal('buffer-read-only', b);
  if (b.shared) return signal('user-error', 'Cannot retarget a server-owned buffer to SSH; use write-region to export it');
  const visit = pinVisit(b, name), { old } = visit, same = old?.name === name ? old : undefined;
  const validate = () => { life.check(); visit.check(); };
  validate();
  const rev = await lifecycleJob(`Checking ${printable(name)}`, b, life, ctx => currentReceipt(ctx, name, validate, same?.receipt));
  requireWriteReceipt(name, rev);
  if (same) checkLocation(name, same.receipt, rev);
  if (rev.links > 1) return signal('file-error', `${printable(name)}: refusing to replace a multiply linked SSH file`);
  const changed = same ? !unchangedSince(same.receipt, rev) : rev.token !== null;
  const replaced = same?.receipt.route && !same.receipt.missing && same.receipt.route !== rev.route;
  const reason = [changed ? !same ? 'already exists' : replaced ? 'is in a directory that was replaced or whose permissions changed' : 'changed on disk' : '',
    replaced && same.receipt.digest !== rev.digest ? 'has other contents now' : '', rev.readOnly ? 'is read-only on disk' : ''].filter(Boolean).join(' and ');
  const question = rev.missing ? `The directory ${Stack.displayPath(parent(name))} does not exist; make it and save ${bufferLabel(name)}?`
    : reason ? `${Stack.displayPath(name)} ${reason}. Overwrite?` : undefined;
  const backup = L.truthy(L.get('make-backup-files')) && !same?.backedUp;
  return { question, commit(check) {
    const ver = b.ver, dirty = b.dirtyGeneration, format = b.fileFormat;
    const dispatch = () => {
      // The lifecycle checked the reviewed revision before adding a final newline.
      // Dispatch checks the exact resulting revision, including at the write handshake.
      check(); visit.check();
      if (b.ver !== ver || b.dirtyGeneration !== dirty || b.fileFormat !== format)
        signal('file-error', 'Buffer changed while preparing SSH upload');
    };
    dispatch();
    return lifecycleJob(`Saving ${printable(name)}`, b, life, async ctx => {
      dispatch();
      if (old?.saving) return signal('file-error', 'This remote buffer is already saving');
      if (old) old.saving = true;
      try {
        const to = rev.missing ? await currentReceipt(ctx, name, dispatch, rev, true) : rev;
        if (rev.missing && (to.missing || to.token !== null))
          return signal('file-error', `${printable(name)}: appeared on disk before it was saved; disk contents kept`);
        const receipt = await saveChecked(ctx, name, b.rope.fork(), format, to, backup, dispatch, same);
        if (visit.current()) {
          b.file = name;
          const s = same ?? use(b, name, { receipt });
          if (same) {
            same.receipt = receipt;
            Ed.setFileVisitIdentity(b, visitIdentity(s.authority, receipt.identity));
          }
          s.backedUp ||= backup; s.mark = undefined; s.readCoding = undefined;
          if (b.ver === ver && b.dirtyGeneration === dirty && b.fileFormat === format) { Ed.markSaved(b); b.fileCodingVersion = undefined; }
          else armAutoSave(b, s);
          H.wrote?.(b, name);
          if (!ctx.cancelled && (!b.modified || s !== old)) await removeRecovery(ctx, old);
        }
        Ed.message(`Wrote ${printable(name)}`);
        return false;
      } finally { if (old) old.saving = false; }
    });
  } };
}
async function prepareRevert(b: EdBuffer, coding: EdFileCoding | undefined, life: EdLifecycleContext): Promise<EdLifecycleAction> {
  const name = b.file!, visit = pinVisit(b, name), old = visit.old!;
  const check = () => { life.check(); visit.check(); };
  check();
  const r = await lifecycleJob(`Reading ${printable(name)}`, b, life, ctx => read(ctx, name, coding, old, undefined, check));
  check();
  if (r.receipt.token === null) return signal('file-error', `Remote file no longer exists: ${printable(name)}`);
  const moved = old.receipt.missing
    ? !sameReceipt(r.receipt, await lifecycleJob(`Checking ${printable(name)}`, b, life, ctx => currentReceipt(ctx, name, check, old.receipt)))
    : old.receipt.route && old.receipt.way !== r.receipt.way;
  check();
  if (moved) return signal('file-error', `${printable(name)}: SSH destination changed; revisit its source`);
  return { commit: () => lifecycleJob(`Reloading ${printable(name)}`, b, life, async ctx => {
    const now = await fileReceipt(ctx, name, check);
    check();
    if (!sameReceipt(r.receipt, now)) return signal('file-error', 'SSH file changed before reverting');
    const lost = Ed.revertDiskFile(b, r.file); b.fileCodingVersion = undefined; b.marks = {};
    use(b, name, r);
    await removeRecovery(ctx, old);
    Ed.message(Ed.fileNotice(b) ?? `Reloaded ${printable(name)}${lost ? '; the undo history is gone' : ''}`);
    return false;
  }) };
}
function sameHost(src: string, dst: string) {
  const a = address(src), b = address(dst);
  if (a.authority !== b.authority) return signal('file-error', 'Dired cannot transfer between SSH destinations');
  return b.path;
}
async function transfer(op: string, src: string, dst: string, listed?: EdListedFile, register?: EdRegisterCancel) {
  const to = sameHost(src, dst);
  const result = await describe<string | { uncertain: string }>(src, op, listed ? [to, listed, true] : [to], !!listed, register);
  if (op === 'rename' && result && typeof result === 'object' && typeof result.uncertain === 'string')
    return signal('file-outcome-unknown', `SSH rename outcome unknown for ${printable(dst)}; check both paths (${printable(result.uncertain)})`);
  if (listed && result !== to) return signal('file-outcome-unknown', `SSH did not confirm the destination ${printable(dst)}`);
  return result;
}
/* Buffers follow the file or directory that is renamed, as they do on this machine. */
async function rename(src: string, dst: string, listed?: EdListedFile, register?: EdRegisterCancel) {
  const from = src.replace(/\/+$/, ''), affected = (name: string) => name === from || name.startsWith(from + '/');
  const check = (b: EdBuffer, name: string, old?: Receipt, route = pinnedRoute(name)) =>
    Ed.jobs.wait(remoteJob(`Checking ${printable(name)}`, b, false, ctx => currentReceipt(ctx, name, route, old)));
  // The rename changes a file's version itself: what others changed before can only be seen now.
  const unchanged = new Set<Receipt>();
  for (const b of [...E.buffers]) {
    const s = states.get(b);
    if (!s || b.file !== s.name || !affected(s.name)) continue;
    const { name, receipt } = s;
    try { if (unchangedSince(receipt, await check(b, name, receipt))) unchanged.add(receipt); }
    catch (e) { if (L.isQuit(e)) throw e; }
  }
  const to = await transfer('rename', src, dst, listed, register) as string, { authority } = address(src), moved: [b: EdBuffer, s: State][] = [];
  const follow = (name: string) => affected(name) ? authority + to.replace(/\/+$/, '') + name.slice(from.length) : name;
  for (const b of E.buffers) {
    const s = states.get(b), name = s?.name;
    if (!name || b.file !== name || follow(name) === name) continue;
    b.file = s.name = follow(name);
    if (s.auto) s.auto = follow(s.auto);
    if (b.name === bufferLabel(name) && !Ed.getBuffer(bufferLabel(s.name))) b.name = bufferLabel(s.name);
    moved.push([b, s]);
  }
  for (const [b, s] of moved) {
    const { name, receipt: old } = s;
    try {
      const now = await check(b, name);
      // What this buffer has not seen is asked about at the save.
      if (s.receipt === old && s.name === name)
        s.receipt = unchanged.has(old) && now.identity === old.identity && now.digest === old.digest ? now
          : now.missing && old.token !== null ? { ...old, route: '' } : { ...old, route: now.route, way: now.way, missing: now.missing };
    } catch (e) {
      if (s.receipt === old && s.name === name) s.receipt = { ...old, route: '', missing: undefined }; // Not known, so the next save asks.
      Ed.message(`${printable(name)} moved, but could not be checked: ${Ed.errorText(e)}`);
    }
  }
  return to;
}
type DirectoryStatus = { dir: string; identity: string; truncated: boolean };
type Key = Pick<EdRemoteEntry, 'name' | 'kind' | 'dir'>;
const directoryText = (v: unknown, limit: number): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= limit && !/[\0\ud800-\udc7f\udd00-\udfff]/u.test(v);
const component = (v: unknown): v is string => directoryText(v, 4096) && v !== '.' && v !== '..' && !v.includes('/');
const entryKind = (k: unknown): k is EdRemoteEntry['kind'] => k === 'file' || k === 'dir' || k === 'link' || k === 'other';
const invalidDirectory = (): never => signal('file-error', 'Invalid SSH directory listing');
function validateDirectory(s: DirectoryStatus, path: string) {
  if (!s || s.dir !== path || !directoryText(s.identity, 256) || typeof s.truncated !== 'boolean') invalidDirectory();
}
function validEntry(e: EdRemoteEntry) {
  return e && typeof e === 'object' && !('handle' in e || 'snapshot' in e) && component(e.name) && entryKind(e.kind)
    && Number.isSafeInteger(e.size) && e.size >= 0 && Number.isFinite(e.mtime) && Number.isInteger(e.mode) && e.mode >= 0 && e.mode <= 0o7777
    && (e.referent === undefined || e.kind === 'link' && directoryText(e.referent, 256)) && directoryText(e.revision, 256)
    && (e.kind === 'link' ? directoryText(e.target, 32768) && typeof e.dir === 'boolean' : e.target === undefined && e.dir === undefined);
}
function directoryFrames(dir: string, op: string, args: unknown[], receive: (rows: unknown[]) => void, register?: EdRegisterCancel,
                         current = fs.pinDirectory(dir)) {
  const job = remoteJob(`SSH ${op} ${printable(dir)}`, dir, false, async ctx =>
    (await request<DirectoryStatus>(ctx, dir, op, args, null, receive, () => {
      if (!current()) signal('file-error', 'SSH directory route changed');
    })).meta);
  register?.(() => job.cancel());
  return job.promise;
}
async function directoryPage(dir: string, identity: string | null, names: string[], register?: EdRegisterCancel, current?: () => boolean) {
  if (!names.length || names.length > SEARCH_BATCH || !names.every(component)) return invalidDirectory();
  const entries: EdRemoteEntry[] = [], path = address(dir).path.replace(/\/+$/, '') || '/';
  const status = await directoryFrames(dir, 'list-rows', [identity, names], rows => {
    for (const raw of rows) {
      const e = raw as EdRemoteEntry;
      if (!validEntry(e) || e.name !== names[entries.length]) invalidDirectory();
      entries.push(e);
    }
  }, register, current);
  validateDirectory(status, path);
  if (identity !== null && identity !== status.identity || status.truncated || names.length !== entries.length) return invalidDirectory();
  return { entries, identity: status.identity };
}
const fs: EdRemoteFiles = {
  isPath, parent, prepareSave, prepareRevert,
  closeBacking(b, life) {
    const name = b.file!, visit = pinVisit(b, name);
    const check = () => { life.check(); visit.check(); };
    const receipt = (r: Receipt): EdCloseBackingReceipt => ({
      revision: r.token,
      binding: JSON.stringify([r.route, r.identity, r.digest, r.links, r.readOnly, r.permissionProof]),
    });
    const old = visit.old!.receipt;
    return {
      baseline: receipt(old),
      read: () => lifecycleJob(`Checking ${printable(name)}`, b, life, ctx => currentReceipt(ctx, name, check, old))
        .then(now => receipt(unchangedSince(old, now) ? old : now)),
    };
  },
  pinDirectory(name) {
    const c = connection(address(name)), epoch = c.generation;
    return () => c.generation === epoch;
  },
  visit(name, display = true, background = false) {
    const opened = open(name, display, background);
    if (!background) return opened;
    void opened.then(Ed.scheduleRender, e => {
      if (!(e instanceof L.SchemeError && e.kind === 'job-cancelled')) { Ed.reportError(e); Ed.scheduleRender(); }
    });
    return null;
  },
  visitListed(name, listed, register, check) { return open(name, true, false, { listed, register, check }); },
  visitMatch(name, revision, register, check, commit, root) {
    const [epoch, key, token] = JSON.parse(revision) as [number, string, string], a = address(root), c = connection(a);
    if (address(name).authority !== a.authority) return signal('file-error', 'SSH project route changed');
    return open(name, false, true, { root: a.path, key, revision: token, register, commit, check() {
      if (c.generation !== epoch) signal('file-error', 'SSH project route changed');
      check();
    } });
  },
  async list(dir, background, register, listed, query) {
    if (dir === null) return signal('file-error', 'No SSH directory given');
    const { authority, path } = address(dir);
    const owner = authority + (path.replace(/\/+$/, '') || '/');
    if (query) {
      const current = fs.pinDirectory(dir), index: Key[] = [], seen = new Set<string>();
      const status = await directoryFrames(dir, 'list-index', listed ? [listed] : [], rows => {
        for (const v of rows) {
          if (!Array.isArray(v) || v.length !== 3) return invalidDirectory();
          const [name, kind, dir] = v;
          if (!component(name) || seen.has(name) || !entryKind(kind) || typeof dir !== 'boolean' ||
              (kind !== 'link' && dir !== (kind === 'dir'))) return invalidDirectory();
          seen.add(name); index.push({ name, kind, dir });
        }
      }, register, current);
      seen.clear();
      validateDirectory(status, owner.slice(authority.length));
      return { dir: owner, home: '', entries: [], index, identity: status.identity, truncated: status.truncated,
        materialize: async (names: string[], register?: EdRegisterCancel) => (await directoryPage(owner, status.identity, names, register, current)).entries };
    }
    const listing = await describe<{ dir: string; identity: string; truncated: boolean; entries: (EdRemoteEntry & { revision: string; referent?: string })[] }>(
      dir, 'list', listed ? [listed] : [], background, register, owner);
    validateDirectory(listing, owner.slice(authority.length));
    if (!Array.isArray(listing.entries) || listing.entries.length > DIRECTORY_LIMIT) return invalidDirectory();
    const names = new Set<string>();
    for (const e of listing.entries) {
      if (!validEntry(e) || names.has(e.name)) return invalidDirectory();
      names.add(e.name);
    }
    return { dir: owner, entries: listing.entries, identity: listing.identity, truncated: listing.truncated, home: '' };
  },
  async probe(dir, name, _parent, register) {
    const { entries, identity } = await directoryPage(dir, null, [name], register);
    return { dir, entry: entries[0], identity };
  },
  async resolve(name, from) { if (from) sameHost(from, name); return { dir: (await stat(name)).dir, name }; },
  async preflight(op, src, dst, listed, register) {
    if (await describe(src, 'preflight', [op, dst === null ? null : sameHost(src, dst), listed], false, register) !== true)
      signal('file-error', 'Invalid SSH preflight acknowledgement');
  },
  remove: (name, recursive) => describe(name, 'remove', [recursive]),
  async removeAt(dir, identity, name, recursive, listed, register) {
    const r = await describe<EdFileDeletion>(dir, 'remove-at', listed ? [identity, name, recursive, listed] : [identity, name, recursive], !!listed, register);
    if (!r || typeof r.deleted !== 'boolean' || !directoryText(r.identity, 256))
      return signal('file-outcome-unknown', `SSH did not confirm removal of ${printable(name)}`);
    return r;
  },
  rename,
  copy: (src, dst, listed, register) => transfer('copy', src, dst, listed, register),
  mkdir: name => describe(name, 'mkdir'),
  async exists(name) { return (await stat(name)).token !== null; },
  async verify(b) {
    const s = states.get(b), name = b.file!, check = pinnedRoute(name);
    const r = await Ed.jobs.wait(remoteJob(`Checking ${printable(name)}`, b, true, ctx => currentReceipt(ctx, name, check, s?.receipt)));
    const ok = !!s && states.get(b) === s && b.file === s.name && unchangedSince(s.receipt, r);
    if (s) s.mark = ok ? undefined : 'SSH file changed';
    if (ok && s.receipt.missing && !r.missing) {
      s.receipt = r;
      if (b.modified) armAutoSave(b, s); // It has no recovery copy yet.
    }
    return ok;
  },
  async writeRegion(name, b, from, to) {
    const format = from === 0 && to === b.rope.length ? b.fileFormat : undefined, ver = b.ver, dirty = b.dirtyGeneration;
    const window = Ed.captureListWindow(b), visit = pinVisit(b, name), check = () => {
      visit.check();
      if (!window() || b.ver !== ver || b.dirtyGeneration !== dirty || b.fileFormat !== format && from === 0 && to === b.rope.length)
        signal('file-error', 'Buffer changed before SSH region write');
    };
    const rev = await Ed.jobs.wait(remoteJob(`Checking ${printable(name)}`, b, true, ctx => fileReceipt(ctx, name, check)));
    if (rev.missing) return signal('file-error', `No such directory: ${printable(parent(name))}`);
    requireWriteReceipt(name, rev);
    const source = visit.old?.authority === address(name).authority ? visit.old : undefined;
    if (source && rev.identity !== null && rev.identity === source.receipt.identity)
      return signal('file-error', 'Refusing to export to an alias of the visited SSH file; use save-buffer');
    if (rev.token !== null && !await Ed.yesOrNo(`${Stack.displayPath(name)} already exists${rev.readOnly ? ' and is read-only on disk' : ''}. Overwrite?`, check, true))
      return signal('user-error', 'Remote file not saved; buffer unchanged');
    check();
    return Ed.jobs.wait(remoteJob(`Writing ${printable(name)}`, b, true, async ctx => {
      const input = await prepare(ctx, b, from, to, format);
      try {
        const { meta } = await request<RemoteWrite>(ctx, name, 'write', [rev.token, false, rev, source ? address(source.name).path : null], input, undefined, check);
        if ('conflict' in meta) return signal('file-error', `${printable(name)} changed before writing`);
        if (meta.receipt.route !== rev.route || meta.receipt.links !== 1)
          return signal('file-outcome-unknown', `SSH write outcome unknown: unexpected receipt for ${printable(name)}`);
        Ed.message(`Wrote ${printable(name)}`);
        return false;
      } finally { N.sshInputDrop(input); }
    }));
  },
  async insertFile(b, name) {
    const job = remoteJob(`Reading ${printable(name)}`, b, true, ctx => read(ctx, name));
    const r = await Ed.jobs.wait(job);
    if (r.receipt.token === null) return signal('file-error', `No such remote file: ${printable(name)}`);
    const p = b.pt; Ed.insertText(b, r.file.rope.toString()); b.pt = p; return r.file.rope.length;
  },
  async grep(dir, pattern, publish, register, editable) {
    const prefix = dir.replace(/\/+$/, '') + '/', a = address(dir), c = connection(a);
    const edits = editable ? new Map<string, { guard: GrepGuard; proof: EdGrepEditProof }>() : undefined;
    let root: string | undefined;
    const job = remoteJob(`SSH grep ${printable(dir)}`, dir, false, async ctx => {
      const { meta } = await request<EdProjectInventory>(ctx, dir, 'grep', editable ? [pattern, true] : [pattern], null, rows => {
        for (const row of rows) {
          const hit = row as Omit<EdRemoteHit, 'edit'> & { root: string; edit?: unknown };
          if (!hit || typeof hit.name !== 'string' || prefix.length + hit.name.length > 4096 ||
              /(?:^|\/)\.{0,2}(?:\/|$)|[\0\ud800-\udc7f\udd00-\udfff]/u.test(hit.name) ||
              typeof hit.root !== 'string' || !/^\d{1,20}:\d{1,20}$/.test(hit.root) || root !== undefined && hit.root !== root ||
              !Number.isSafeInteger(hit.line) || hit.line < 1 ||
              !Number.isSafeInteger(hit.col) || hit.col < 0 || typeof hit.text !== 'string' ||
              typeof hit.revision !== 'string' || !hit.revision || hit.revision.length > 4096)
            signal('file-error', 'Invalid SSH grep reply');
          root = hit.root;
          const epoch = c.generation, token = hit.revision;
          hit.name = prefix + hit.name;
          hit.revision = JSON.stringify([epoch, root, token]);
          if (hit.edit !== undefined) {
            if (!editable || !validGrepProof(hit.edit) || hit.text.length > 400 || hit.text.includes('\n'))
              return signal('file-error', 'Invalid SSH grep edit receipt');
            const { route, digest } = hit.edit;
            let edit = edits!.get(hit.name);
            if (!edit) {
              const guard = { root: a.path, key: root, token, route, digest };
              edit = { guard, proof: grepEdit(hit.name, a, c, epoch, guard) };
              edits!.set(hit.name, edit);
            } else if (edit.guard.token !== token || edit.guard.route !== route || edit.guard.digest !== digest) {
              signal('file-error', 'Inconsistent SSH grep source receipt');
            }
            hit.edit = edit.proof;
          }
        }
        publish(rows as EdRemoteHit[]);
      });
      if (editable && meta.truncated) signal('user-error', 'SSH project search was truncated; narrow the pattern before editing');
    });
    register(() => job.cancel());
    await job.promise;
  },
  projectFiles(dir, publish, register) {
    const { authority } = address(dir);
    const job = remoteJob(`SSH project-files ${printable(dir)}`, dir, false, async ctx => {
      const { meta } = await request<EdProjectInventory>(ctx, dir, 'project-files', [], null, (rows, count) => {
        for (let i = 0; i < rows.length; i++) {
          const name = rows[i];
          if (!searchPath(name)) signal('file-error', 'Invalid SSH project file name');
          rows[i] = authority + name;
        }
        publish(rows as string[], count);
      });
      return meta;
    });
    register(() => job.cancel());
    return job.promise;
  },
  preview(name, register) {
    const job = remoteJob(`Previewing ${printable(name)}`, parent(name), false, async ctx => {
      const { meta, data } = await request<PreviewHeader>(ctx, name, 'preview');
      return meta.found ? EdFileCodec.preview(data!, meta.capped) : null;
    });
    register?.(() => job.cancel());
    return job.promise;
  },
};
H.remoteFiles = fs;
D('verify-visited-file-modtime', '&optional BUFFER', 'Check whether BUFFER still visits the same revision on SSH; #t for local buffers.', ([b]: SchemeValue[]) => {
  const buf = L.absent(b) ? E.current : Ed.toBuffer(b);
  return isPath(buf.file) ? fs.verify(buf) : true;
});
CMD('remote-check-file', '', '', 'Check whether the current SSH file changed on the remote host.', async () => {
  const b = E.current;
  if (!isPath(b.file)) return signal('user-error', 'Not visiting an SSH file');
  Ed.message(await fs.verify(b) ? 'Remote file unchanged' : 'Remote file changed on disk');
  return false;
});
})();
