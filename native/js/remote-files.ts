/* Native-only remote file backend. The editor owns buffer state; the SSH worker owns I/O. */
(function () {
'use strict';
const Ed = globalThis.Ed, L = globalThis.L, E = Ed.E, H = Ed.hooks;
const { D, CMD, signal } = L;
const prefix = '/ssh:';
const isPath = (s: string | null): s is `/ssh:${string}` => s !== null && s.startsWith(prefix);
const printable = (s: string) => s.replace(/[\u0000-\u001f\u007f]/g, c => JSON.stringify(c).slice(1, -1));
type Version = string | null;
interface Connection { generation: number; tail: Promise<unknown> }
interface Address { authority: string; dest: string; port: string; path: string }
interface State {
  name: string; authority: string; token: Version; bom: boolean; crlf: boolean; backedUp: boolean;
  timer?: number; auto?: string; saving?: boolean; mark?: string;
}
interface RemoteStat { token: Version; dir: boolean }
interface RemoteWrite { token?: Version; conflict?: Version }
const states = new WeakMap<EdBuffer, State>();
const connections = new Map<string, Connection>();
let generation = 0;

function address(name: string): Address {
  if (/^\/ssh:(?:[^/:#@]+@)?-/.test(name)) return signal('file-error', 'SSH host must not start with -');
  const m = /^\/ssh:(?:([a-zA-Z0-9_.][a-zA-Z0-9_.-]*)@)?([a-zA-Z0-9_.][a-zA-Z0-9_.-]*)(?:#([0-9]+))?:(\/[\s\S]*)$/.exec(name);
  if (!m || m[4].includes('\0') || (m[3] && !(+m[3] > 0 && +m[3] <= 65535)))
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
   The queue advances only after the cancelled child is reaped, even though C-g returns at once. */
function request<T>(name: string, op: string, args: unknown[] = [], input: string | null = null,
    label?: string, retry = false, register?: (cancel: () => void) => void): Promise<{ meta: T; text: string }> {
  const a = address(name), c = connection(a), cmd = helper + quote(JSON.stringify([op, a.path, ...args]));
  let cancelled = false, stop: (() => void) | undefined, lastEcho = '', lastProgress = 0, chars = 0;
  const progress = (text = '') => {
    if (!label || cancelled) return;
    chars += text.length;
    const now = Date.now();
    if (lastEcho && now - lastProgress < 120) return;
    lastProgress = now;
    E.echo = lastEcho = `${chars ? `${Math.ceil(chars / 1024)} Ki chars · ` : ''}C-g to cancel · ${label}`;
    Ed.scheduleRender();
  };
  const run = async () => {
    if (cancelled) return L.quit();
    for (let attempt = 0;; attempt++) {
      const r = await globalThis.EdNativeHost.runSsh(a.dest, a.port, cmd, input, c.generation, progress, cancel => { stop = cancel; });
      stop = undefined;
      if (cancelled || r.status === 'cancelled') return L.quit();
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
      const cut = r.stdout.indexOf('\n');
      if (cut < 0) return signal('file-error', 'Missing remote reply (the remote host needs python3)');
      let meta: T;
      try { meta = JSON.parse(r.stdout.slice(0, cut)) as T; }
      catch (e) { return signal('file-error', 'Invalid remote reply (unexpected shell startup output?)'); }
      return { meta, text: r.stdout.slice(cut + 1) };
    }
  };
  const job = c.tail.then(run).finally(() => {
    if (lastEcho && E.echo === lastEcho) { E.echo = ''; Ed.scheduleRender(); }
  });
  c.tail = job.catch(() => {});
  const cancel = () => { cancelled = true; stop?.(); };
  register?.(cancel);
  if (!label) return job;
  progress();
  return globalThis.EdPool.interruptible(Object.assign(job, { cancel }));
}
const describe = <T>(name: string, op: string, args: unknown[] = [], background = false, register?: (cancel: () => void) => void) =>
  request<T>(name, op, args, null, background ? undefined : `SSH ${op} ${printable(name)}`, false, register).then(r => r.meta);
const stat = (name: string) => describe<RemoteStat>(name, 'stat');

async function read(name: string) {
  const { meta, text } = await request<{ token: Version }>(name, 'read', [], null, `Reading ${printable(name)}`);
  if (text.includes('\0')) return signal('file-error', `${printable(name)} is not a text file`);
  const bom = text.charCodeAt(0) === 0xfeff, crlf = text.includes('\r\n') && !/(^|[^\r])\n/.test(text);
  const content = bom ? text.slice(1) : text;
  return { text: crlf ? content.replace(/\r\n/g, '\n') : content, token: meta.token, bom, crlf };
}
const encode = (text: string, s?: State) => (s?.bom ? '\ufeff' : '') + (s?.crlf ? text.replace(/\n/g, '\r\n') : text);
function use(b: EdBuffer, name: string, v: { token: Version; bom: boolean; crlf: boolean }) {
  const s: State = { name, authority: address(name).authority, token: v.token, bom: v.bom, crlf: v.crlf, backedUp: false };
  states.set(b, s);
  return s;
}
async function visit(name: string): Promise<EdBuffer> {
  const w = E.sel;
  const existing = E.buffers.find(b => b.file === name && states.has(b));
  if (existing) { Ed.setWindowBuffer(existing); H.visited?.(existing, name, false); return existing; }
  const r = await read(name), label = printable(address(name).path.split('/').pop() || name);
  const b = Ed.getBufferCreate(Ed.getBuffer(label) ? L.call('generate-new-buffer-name', [label]) as string : label);
  b.text = r.text; b.pt = 0; b.file = name; b.mode = Ed.modeFor(name); b.modified = false; b.undo = [];
  use(b, name, r);
  H.visited?.(b, name, true);
  if (!w || Ed.windowList().includes(w)) Ed.setWindowBuffer(b, w);
  if (r.token === null) Ed.message('(New remote file)');
  const prev = E.current; E.current = b;
  try { L.resetOps(); L.runHook('find-file-hook'); } catch (e) { Ed.reportError(e); } finally { E.current = prev; }
  return b;
}

L.defvar('make-backup-files', true, 'Make a ~ backup on the first save of an existing SSH file in a visit.');
L.defvar('auto-save-default', true, 'Write a private recovery sibling for changed SSH buffers after idle edits.');
L.defvar('remote-auto-save-delay', 5, 'Seconds after the last edit before auto-saving an SSH buffer.');
let session: string | undefined;
function armAutoSave(b: EdBuffer, s: State) {
  clearTimeout(s.timer);
  s.timer = undefined;
  if (!L.truthy(L.get('auto-save-default'))) return;
  const delay = Number(L.get('remote-auto-save-delay'));
  if (!Number.isFinite(delay) || delay <= 0) return;
  s.timer = setTimeout(async () => {
    s.timer = undefined;
    if (states.get(b) !== s || b.file !== s.name || !E.buffers.includes(b) || !b.modified) return;
    if (s.saving) { armAutoSave(b, s); return; }
    if (!s.auto) {
      const a = address(s.name);
      session ??= crypto.randomUUID().slice(0, 18);
      s.auto = `${parent(s.name).replace(/\/$/, '')}/${'#' + a.path.split('/').pop() + '.' + session + '#'}`;
    }
    try { await request(s.auto, 'auto-save', [], encode(b.text, s)); }
    catch (e) { if (s.mark !== 'SSH disconnected') s.mark = 'SSH auto-save failed'; Ed.message(Ed.errorText(e)); Ed.scheduleRender(); }
  }, delay * 1000);
}
const prevEdited = H.edited;
H.edited = b => { prevEdited?.(b); const s = states.get(b); if (s && s.name === b.file) armAutoSave(b, s); };
const prevLook = H.look;
H.look = (b, w) => {
  const look = prevLook?.(b, w) || {}, s = states.get(b), mark = s?.name === b.file ? s?.mark : undefined;
  if (mark) look.extra = look.extra ? `${look.extra} [${mark}]` : `[${mark}]`;
  return look;
};
async function removeRecovery(s?: State) {
  if (!s?.auto) return;
  const path = s.auto;
  try { await describe(path, 'remove', [null], true); s.auto = undefined; }
  catch (e) { Ed.message(`Recovery file kept: ${printable(path)} (${Ed.errorText(e)})`); }
}
async function write(name: string, text: string, expected: Version, backup: boolean, s?: State) {
  for (;;) {
    const { meta } = await request<RemoteWrite>(name, 'write', [expected, backup], text, `Saving ${printable(name)}`, true);
    if (!('conflict' in meta)) {
      if (typeof meta.token !== 'string') return signal('file-error', 'Missing remote save confirmation; buffer not marked saved');
      return meta.token;
    }
    if (s) s.mark = 'SSH file changed';
    for (;;) {
      const ch = L.chr(await Ed.readChar(`Changed on disk. Overwrite? (y or n) ${printable(name)}`))?.toLowerCase();
      if (ch === 'n') return signal('user-error', 'Remote file not saved; buffer unchanged');
      if (ch === 'y') break;
      Ed.ding();
    }
    expected = meta.conflict ?? null;
  }
}
async function save(b: EdBuffer, name: string) {
  const old = states.get(b), same = old?.name === name ? old : undefined;
  if (old?.saving) return signal('file-error', 'This remote buffer is already saving');
  if (old) old.saving = true;
  const ver = b.ver, text = encode(b.text, old);
  const backup = L.truthy(L.get('make-backup-files')) && !same?.backedUp;
  try {
    const token = await write(name, text, same?.token ?? null, backup, same);
    if (!E.buffers.includes(b)) return false;
    const s = same || use(b, name, { token, bom: old?.bom ?? false, crlf: old?.crlf ?? false });
    s.token = token; s.backedUp ||= backup; s.mark = undefined; b.file = name;
    if (b.ver === ver) Ed.markSaved(b);
    else armAutoSave(b, s);
    H.wrote?.(b, name);
    if (b.ver === ver || s !== old) await removeRecovery(old);
    Ed.message(`Wrote ${printable(name)}`);
    return false;
  } finally { if (old) old.saving = false; }
}
async function revert(b: EdBuffer) {
  const name = b.file!, ver = b.ver, r = await read(name);
  if (r.token === null) return signal('file-error', `Remote file no longer exists: ${printable(name)}`);
  if (b.ver !== ver || b.file !== name || !E.buffers.includes(b)) return signal('user-error', 'Buffer changed while reverting');
  const old = states.get(b);
  b.text = r.text; b.pt = Math.min(b.pt, b.rope.length); Ed.markSaved(b); b.marks = {}; b.jumps = []; b.undo = []; b.redo = [];
  use(b, name, r);
  await removeRecovery(old);
  Ed.message(`Reloaded ${printable(name)}`);
  return false;
}
function sameHost(src: string, dst: string) {
  const a = address(src), b = address(dst);
  if (a.authority !== b.authority) return signal('file-error', 'Dired cannot transfer between SSH destinations');
  return b.path;
}
function transfer(op: string, src: string, dst: string) { return describe(src, op, [sameHost(src, dst)]); }
const fs: EdRemoteFiles = {
  isPath, parent, visit, save, revert,
  async list(dir, background, register) {
    if (dir === null) return signal('file-error', 'No SSH directory given');
    const a = address(dir), path = a.path.replace(/\/+$/, '') || '/';
    return { dir: a.authority + path, home: '', ...await describe<{ entries: EdRemoteEntry[]; truncated: boolean }>(dir, 'list', [], background, register) };
  },
  async resolve(name) { return { dir: (await stat(name)).dir, name }; },
  remove: (name, recursive) => describe(name, 'remove', [recursive]),
  rename: (src, dst) => transfer('rename', src, dst),
  copy: (src, dst) => transfer('copy', src, dst),
  mkdir: name => describe(name, 'mkdir'),
  async exists(name) { return (await stat(name)).token !== null; },
  async verify(b) {
    const s = states.get(b), r = await stat(b.file!);
    const ok = !!s && s.token === r.token;
    if (s) s.mark = ok ? undefined : 'SSH file changed';
    return ok;
  },
  async writeRegion(name, text) { await write(name, text, null, false); Ed.message(`Wrote ${printable(name)}`); return false; },
  async insertFile(b, name) {
    const r = await read(name);
    if (r.token === null) return signal('file-error', `No such remote file: ${printable(name)}`);
    const p = b.pt; Ed.insertText(b, r.text); b.pt = p; return r.text.length;
  },
  async grep(dir, pattern) {
    const a = address(dir);
    const rows = await describe<EdRemoteHit[]>(dir, 'grep', [pattern]);
    for (const row of rows) row.name = a.authority + row.name;
    return rows;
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
