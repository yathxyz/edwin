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
  name: string; authority: string; token: Version; backedUp: boolean;
  readCoding?: EdFileCoding;
  timer?: number; auto?: string; autoToken?: Version; autoJob?: EdJob<void>; saving?: boolean; mark?: string;
}
interface RemoteStat { token: Version; dir: boolean; identity?: string | null }
interface RemoteWrite { token?: Version; conflict?: Version }
interface ReadHeader { token: Version; size: number }
interface PreviewHeader { size: number; capped: boolean; found: boolean }
function tick() {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, 0);
  return promise;
}
const validToken = (v: unknown): v is Version => v === null || typeof v === 'string';
const states = new WeakMap<EdBuffer, State>();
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
const helper = 'exec python3 -X utf8 -c ' + quote(edwinRemoteHelper) + ' ';
const connection = (a: Address) => {
  let c = connections.get(a.authority);
  if (!c) connections.set(a.authority, c = { generation: ++generation, tail: Promise.resolve() });
  return c;
};
function offline(a: Address) {
  for (const b of E.buffers) {
    const s = states.get(b);
    if (s?.authority === a.authority) s.mark = 'SSH disconnected';
  }
  Ed.scheduleRender();
}

/* Serial per destination: otherwise two simultaneous first uses can both try to become master.
   Keep the queue behind the native child's reap, not behind the possibly abandoned editor wait. */
function request<T>(ctx: EdJobContext, name: string, op: string, args: unknown[] = [], input: number | null = null,
    retry = false): Promise<{ meta: T; data?: Uint8Array }> {
  const a = address(name), c = connection(a);
  const supervised = op === 'grep' || op === 'project-files';
  const raw = op === 'read' || op === 'preview';
  let stop: (() => void) | undefined, lastProgress = -Infinity, received = 0;
  const run = async () => {
    ctx.throwIfCancelled();
    ctx.progress({ message: input === null ? 'Connecting over SSH' : 'Sending over SSH' });
    for (let attempt = 0;; attempt++) {
      const id = crypto.randomUUID(), cmd = helper + quote(JSON.stringify([id, op, a.path, ...args]));
      const r = await globalThis.EdNativeHost.runSsh(a.dest, a.port, cmd, input, c.generation, text => {
        if (!text || ctx.cancelled) return;
        received += text.length;
        const now = performance.now();
        if (now - lastProgress >= 120) {
          lastProgress = now;
          ctx.progress({ count: received, message: `${Math.ceil(received / 1024)} ${raw ? 'KiB' : 'Ki chars'} received` });
        }
      }, cancel => { stop = cancel; }, supervised, raw);
      stop = undefined;
      ctx.throwIfCancelled();
      if (r.status === 'cancelled') return L.quit();
      if (r.status === 'exited' && r.code === 255) {
        offline(a);
        c.generation = ++generation;
        if (retry && attempt === 0 && !/Permission denied|Host key verification failed|Could not resolve/i.test(r.stderr)) continue;
        return signal('file-error', `SSH ${a.dest} disconnected or could not connect (batch mode; check your SSH agent, keys and host configuration): ${r.stderr.trim() || 'exit 255'}`);
      }
      if (r.status === 'timeout') {
        offline(a);
        c.generation = ++generation;
        return signal('file-error', `SSH ${a.dest} timed out`);
      }
      if (r.status !== 'exited' || r.code !== 0) return signal('file-error', `SSH ${op} ${printable(name)}: ${r.stderr.trim() || r.error || r.status}`);
      if (r.stdoutTruncated) return signal('file-error', 'Remote output exceeds 64 MiB');
      if (r.stdoutInvalidUtf8) return signal('file-error', `SSH ${op} returned non-UTF-8 text`);
      const chunks = r.stdoutChunks ?? [];
      const invalid = () => signal('file-error', 'Invalid SSH reply (unexpected shell startup output or incomplete transfer)');
      const limit = op === 'list' || supervised ? 64 << 20 : 64 << 10;
      let header = '', i = 0;
      while (i < chunks.length) {
        const chunk = chunks[i], cut = chunk.indexOf('\n');
        const end = cut < 0 ? chunk.length : cut;
        if (header.length + end > limit) return invalid();
        header += chunk.slice(0, end);
        if (cut < 0) { i++; continue; }
        chunks[i] = chunk.slice(cut + 1);
        break;
      }
      if (i === chunks.length) return invalid();
      let envelope: unknown;
      try { envelope = JSON.parse(header); } catch (e) { return invalid(); }
      if (!Array.isArray(envelope) || envelope.length !== 3 || envelope[0] !== id || envelope[1] !== op) return invalid();
      const meta = envelope[2] as T, bytes = r.stdoutBytes! - header.length - 1; // Python JSON header is ASCII
      if (!/^[\x20-\x7e]*$/.test(header)) return invalid();
      if (!raw) {
        if (bytes !== 0) return invalid();
        return { meta };
      }
      const h = envelope[2] as ReadHeader | PreviewHeader;
      if (!h || !Number.isSafeInteger(h.size) || h.size < 0 || bytes !== h.size) return invalid();
      if (op === 'read') {
        if (!('token' in h) || !validToken(h.token) || (h.token === null && bytes !== 0)) return invalid();
        if (typeof args[0] === 'number' && bytes > args[0]) return signal('file-error', 'Remote file exceeds the layout read limit');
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
      return { meta, data };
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

async function read(ctx: EdJobContext, name: string, maxBytes?: number, coding?: EdFileCoding, known?: State) {
  const { meta, data } = await request<ReadHeader>(ctx, name, 'read', maxBytes === undefined ? [] : [maxBytes]);
  coding ??= meta.token !== null && meta.token === known?.token ? known.readCoding : undefined;
  try { return { file: EdFileCodec.decode(data!, coding), token: meta.token, bytes: meta.size, coding }; }
  catch (e) { return signal('file-error', `${printable(name)}: ${Ed.errorText(e)}`) as never; }
}

/* Capture one revision without flattening its rope. Keep the encoded chunks through retries. */
async function prepare(ctx: EdJobContext, b: EdBuffer, from: number, to: number, format?: EdFileFormat) {
  const id = N.sshInputCreate(), ver = b.ver, n = b.rope.length;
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
function use(b: EdBuffer, name: string, { token, coding }: { token: Version; coding?: EdFileCoding }) {
  const s: State = { name, authority: address(name).authority, token, readCoding: coding, backedUp: false };
  states.set(b, s);
  return s;
}
async function open(name: string, display: boolean, maxBytes?: number) {
  const w = E.sel;
  const existing = E.buffers.find(b => b.file === name && states.has(b));
  if (existing) {
    if (display) { Ed.setWindowBuffer(existing); const notice = Ed.fileNotice(existing); if (notice) Ed.message(notice); }
    H.visited?.(existing, name, false);
    return { buffer: existing, bytes: 0 };
  }
  if (maxBytes === 0) return signal('file-error', 'layout file read budget exhausted');
  const job = remoteJob(`Reading ${printable(name)}`, parent(name), true, ctx => read(ctx, name, maxBytes));
  const r = await Ed.jobs.wait(job);
  if (maxBytes !== undefined && r.token === null) return { buffer: null, bytes: 0 };
  const label = printable(address(name).path.split('/').pop() || name);
  const b = Ed.getBufferCreate(Ed.getBuffer(label) ? L.call('generate-new-buffer-name', [label]) as string : label);
  b.pt = 0; b.file = name; b.mode = Ed.modeFor(name); Ed.installDiskFile(b, r.file);
  use(b, name, r);
  H.visited?.(b, name, true);
  if (display && (!w || Ed.windowList().includes(w))) Ed.setWindowBuffer(b, w);
  if (display && r.token === null) Ed.message('(New remote file)');
  const notice = Ed.fileNotice(b);
  if (notice) { if (display) Ed.message(notice); }
  else {
    const prev = E.current; E.current = b;
    try { L.resetOps(); L.runHook('find-file-hook'); } catch (e) { Ed.reportError(e); } finally { E.current = prev; }
  }
  return { buffer: b, bytes: r.bytes };
}

L.defvar('make-backup-files', true, 'Make a ~ backup on the first save of an existing SSH file in a visit.');
L.defvar('auto-save-default', true, 'Write a private recovery sibling for changed SSH buffers after idle edits.');
L.defvar('remote-auto-save-delay', 5, 'Seconds after the last edit before auto-saving an SSH buffer.');
function armAutoSave(b: EdBuffer, s: State) {
  clearTimeout(s.timer);
  s.timer = undefined;
  if (!L.truthy(L.get('auto-save-default'))) return;
  const delay = Number(L.get('remote-auto-save-delay'));
  if (!Number.isFinite(delay) || delay <= 0) return;
  s.timer = setTimeout(async () => {
    s.timer = undefined;
    if (states.get(b) !== s || b.file !== s.name || !E.buffers.includes(b) || !b.modified) return;
    if (s.saving || s.autoJob) { armAutoSave(b, s); return; }
    if (!s.auto) {
      const a = address(s.name), suffix = crypto.randomUUID();
      s.auto = `${parent(s.name).replace(/\/$/, '')}/#${a.path.split('/').pop()}.${suffix}#`;
    }
    const path = s.auto;
    const job = s.autoJob = remoteJob(`Recovering ${printable(s.name)}`, b, false, async ctx => {
      let input: number | undefined;
      try {
        input = await prepare(ctx, b, 0, b.rope.length, b.fileFormat);
        const { meta } = await request<RemoteWrite>(ctx, path, 'auto-save', [s.autoToken ?? null], input);
        if (typeof meta?.token !== 'string') return signal('file-error', 'Missing SSH recovery confirmation');
        s.autoToken = meta.token;
      } finally { if (input !== undefined) N.sshInputDrop(input); }
    });
    try { await job.promise; }
    catch (e) { if (job.state !== 'cancelled') { if (s.mark !== 'SSH disconnected') s.mark = 'SSH auto-save failed'; Ed.message(Ed.errorText(e)); Ed.scheduleRender(); } }
    finally { s.autoJob = undefined; }
  }, delay * 1000);
}
const prevEdited = H.edited;
H.edited = (b, entry) => { prevEdited?.(b, entry); const s = states.get(b); if (s && s.name === b.file) armAutoSave(b, s); };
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
  if (!path || !s.autoToken) return;
  try {
    await request(ctx, path, 'remove-recovery', [s.autoToken]);
    s.auto = undefined; s.autoToken = undefined;
  } catch (e) { if (!ctx.cancelled) Ed.message(`Recovery file kept: ${printable(path)} (${Ed.errorText(e)})`); }
}
/* Confirm a conflict in the command, never in a job whose C-g waiter may have gone away. Acknowledged
   writes still update the buffer after C-g. Keep the prepared bytes until the last real attempt settles. */
async function upload(name: string, b: EdBuffer, from: number, to: number, format: EdFileFormat | undefined, expected: Version, backup: boolean,
    old: State | undefined, same: State | undefined, saved: (ctx: EdJobContext, token: string) => void | Promise<void>) {
  const ver = b.ver;
  let input: number | undefined;
  const transfer: { pending?: Promise<unknown> } = {};
  try {
    for (;;) {
      const job = remoteJob<{ conflict: Version } | null>(`Saving ${printable(name)}`, b, true, ctx => {
        const attempt = (async () => {
          if (input === undefined) {
            if (b.ver !== ver) return signal('file-error', 'Buffer changed while preparing SSH upload');
            input = await prepare(ctx, b, from, to, format);
          }
          const { meta } = await request<RemoteWrite>(ctx, name, 'write', [expected, backup], input, true);
          if (!meta || typeof meta !== 'object') return signal('file-error', 'Invalid SSH save confirmation');
          if ('conflict' in meta) {
            if (!validToken(meta.conflict) || 'token' in meta) return signal('file-error', 'Invalid SSH save conflict reply');
            if (same) same.mark = 'SSH file changed';
            return { conflict: meta.conflict };
          }
          if (typeof meta.token !== 'string') return signal('file-error', 'Missing remote save confirmation; buffer not marked saved');
          await saved(ctx, meta.token);
          return null;
        })();
        transfer.pending = attempt;
        return attempt;
      });
      const result = await Ed.jobs.wait(job);
      if (!result) return false;
      for (;;) {
        const ch = L.chr(await Ed.readChar(`Changed on disk. Overwrite? (y or n) ${printable(name)}`))?.toLowerCase();
        if (ch === 'n') return signal('user-error', 'Remote file not saved; buffer unchanged');
        if (ch === 'y') break;
        Ed.ding();
      }
      expected = result.conflict;
    }
  } finally {
    const release = () => { if (input !== undefined) N.sshInputDrop(input); if (old) old.saving = false; };
    if (transfer.pending) void transfer.pending.then(release, release);
    else release();
  }
}
async function save(b: EdBuffer, name: string) {
  if (b.fileFormat?.binary) return signal('buffer-read-only', b);
  const old = states.get(b), same = old?.name === name ? old : undefined;
  if (old?.saving) return signal('file-error', 'This remote buffer is already saving');
  if (old) old.saving = true;
  const ver = b.ver, format = b.fileFormat, backup = L.truthy(L.get('make-backup-files')) && !same?.backedUp;
  return upload(name, b, 0, b.rope.length, format, same?.token ?? null, backup, old, same, async (ctx, token) => {
    if (!E.buffers.includes(b)) return;
    const s = same || use(b, name, { token });
    s.token = token; s.backedUp ||= backup; s.mark = undefined; b.file = name;
    s.readCoding = undefined;
    if (b.ver === ver && b.fileFormat === format) { Ed.markSaved(b); b.fileCodingVersion = undefined; }
    else armAutoSave(b, s);
    H.wrote?.(b, name);
    if (!b.modified || s !== old) await removeRecovery(ctx, old);
    Ed.message(`Wrote ${printable(name)}`);
  });
}
async function revert(b: EdBuffer, coding?: EdFileCoding) {
  const name = b.file!, ver = b.ver, old = states.get(b);
  const job = remoteJob(`Reloading ${printable(name)}`, b, true, async ctx => {
    const r = await read(ctx, name, undefined, coding, old);
    if (r.token === null) return signal('file-error', `Remote file no longer exists: ${printable(name)}`);
    if (b.ver !== ver || b.file !== name || !E.buffers.includes(b)) return signal('user-error', 'Buffer changed while reverting');
    Ed.installDiskFile(b, r.file); b.fileCodingVersion = undefined; b.marks = {}; b.jumps = [];
    use(b, name, r);
    await removeRecovery(ctx, old);
    Ed.message(Ed.fileNotice(b) ?? `Reloaded ${printable(name)}`);
    return false;
  });
  return Ed.jobs.wait(job);
}
function sameHost(src: string, dst: string) {
  const a = address(src), b = address(dst);
  if (a.authority !== b.authority) return signal('file-error', 'Dired cannot transfer between SSH destinations');
  return b.path;
}
function transfer(op: string, src: string, dst: string) { return describe(src, op, [sameHost(src, dst)]); }
const fs: EdRemoteFiles = {
  isPath, parent, save, revert,
  async visit(name, display = true) { return (await open(name, display)).buffer!; },
  openForLayout: (name, maxBytes) => open(name, false, maxBytes),
  async list(dir, background, register) {
    if (dir === null) return signal('file-error', 'No SSH directory given');
    const { authority, path } = address(dir);
    const owner = authority + (path.replace(/\/+$/, '') || '/');
    const listing = await describe<{ dir: string; entries: EdRemoteEntry[]; identity: string; truncated: boolean }>(dir, 'list', [], background, register, owner);
    return { ...listing, dir: authority + listing.dir, home: '' };
  },
  async resolve(name) { return { dir: (await stat(name)).dir, name }; },
  remove: (name, recursive) => describe(name, 'remove', [recursive]),
  removeAt: (dir, identity, name, recursive) => describe(dir, 'remove-at', [identity, name, recursive]),
  rename: (src, dst) => transfer('rename', src, dst),
  copy: (src, dst) => transfer('copy', src, dst),
  mkdir: name => describe(name, 'mkdir'),
  async exists(name) { return (await stat(name)).token !== null; },
  async sameFile(a, b) {
    const from = address(a), to = address(b);
    if (from.authority !== to.authority) return false;
    if (from.path === to.path) return true;
    const original = await stat(a), other = await stat(b);
    return original.identity != null && original.identity === other.identity;
  },
  async verify(b) {
    const s = states.get(b), r = await stat(b.file!);
    const ok = !!s && s.token === r.token;
    if (s) s.mark = ok ? undefined : 'SSH file changed';
    return ok;
  },
  writeRegion(name, b, from, to) {
    const format = from === 0 && to === b.rope.length ? b.fileFormat : undefined;
    return upload(name, b, from, to, format, null, false, undefined, undefined, () => { Ed.message(`Wrote ${printable(name)}`); });
  },
  async insertFile(b, name) {
    const job = remoteJob(`Reading ${printable(name)}`, b, true, ctx => read(ctx, name));
    const r = await Ed.jobs.wait(job);
    if (r.token === null) return signal('file-error', `No such remote file: ${printable(name)}`);
    const p = b.pt; Ed.insertText(b, r.file.text); b.pt = p; return r.file.text.length;
  },
  async grep(dir, pattern) {
    const a = address(dir);
    const rows = await describe<EdRemoteHit[]>(dir, 'grep', [pattern], false, undefined, dir);
    for (const row of rows) row.name = a.authority + row.name;
    return rows;
  },
  async projectFiles(dir, register) {
    const { authority } = address(dir);
    const names = await describe<string[]>(dir, 'project-files', [], true, register, dir);
    for (let i = 0; i < names.length; i++) names[i] = authority + names[i];
    return names;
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
