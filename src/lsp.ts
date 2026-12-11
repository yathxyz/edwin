/* Language server sessions (docs/steps.md, "Language server sessions"): one server process per project root and
   server, run through Ed.proc and spoken to through LspRpc (src/lsp-rpc.ts). A session initializes its server,
   starts it again with a growing delay when it ends on its own (up to a bound), stops it once no buffer has used
   it for a while, and shuts it down (shutdown, exit, then KILL past a short bound) when asked and when the
   program ends.

   The servers are declared by name, the major modes they serve, their argv and their settings
   (define-language-server, in scm/lsp.scm, which also holds the table of the owner's servers; docs/steps.md, "The
   server table"). The settings, JSON or worked out from the root when a session is made, answer the server's
   workspace/configuration by section and are sent once it is initialized (workspace/didChangeConfiguration).
   A declaration made while the image replays is skipped, with a message: an argv the image set would
   otherwise run when the user next starts a server (R16.15). It is no error, so the forms after it in the same
   file (edwind's init.scm, which a served frame evaluates as the image) still run. A session copies its server's argv when it is made, so a later
   declaration never changes what a running session starts again.

   Only the desktop program starts servers. Shared, SSH and remote notes buffers get no local server. An
   untrusted project starts only an outside-project tool in the clean environment; approved projects may
   use their direnv environment. Visits never prompt or wait; a requested start may ask for project trust.

   Documents (docs/steps.md, "Document sync and eglot-mode"): a buffer attached to a session is a document its
   server is told of, as the server's textDocumentSync asks: didOpen once it is initialized (again after each
   start again), didChange as one change (a range, or the whole text) after an idle moment or before a request,
   didSave and didClose. eglot-mode is that attachment; visiting a file whose mode has a declared server turns it
   on. Positions are UTF-16 units, as LSP's default, the only encoding offered.

   Cross references (docs/steps.md, "Definition, references and implementation"): xref-find-definitions (g d,
   M-.), xref-find-references (g r, M-?), eglot-find-implementation, eglot-find-typeDefinition and
   eglot-find-declaration ask the buffer's server about point. A single place of a definition's kind is visited
   at once; references, and several places of any kind, are listed in *xref* (xref-mode: RET visits a row, o
   shows it, M-g n steps through them). Each visit first records where point was, which xref-go-back (M-, and
   C-t) returns to, across buffers.

   Hover and signature help (docs/steps.md, "Hover and signature help"): eldoc (K where eglot-mode is on) shows the
   server's hover at point in the echo area; while typing, the active signature of the call at point is asked for
   once no command came for timing.eldoc and shown there, one request at a time, cancelled when point moves.

   Diagnostics (docs/steps.md, "Diagnostics"): a real file's positions follow edits until the next publish.
   A fence's diagnostics belong to one sent body snapshot, shown in its note and in any view of that occurrence.
   The mode line counts them, the echo area shows the ones at point, and flymake-show-buffer-diagnostics and
   flymake-show-project-diagnostics list them (RET visits one), the list becoming the error list (M-g n).

   Workspace edits and rename (docs/steps.md, "Workspace edits and rename"): every target must already be
   synced to this server, writable and unchanged since the request, with the same local file identity.
   All ranges are checked before changing any buffer. Each buffer's part is one batch and undo step;
   no file is visited or saved by the edit. From a fence only that occurrence can be edited.

   Completion (docs/steps.md, "Completion"): the server's items in complete.ts's popup, before the words and file
   names. While typing, once a word has corfu-auto-prefix characters, the server is asked after timing.completion
   with no further key, one request at a time, cancelled by the next key; the keys never wait for it. Its answer
   is filtered again as the word grows, asked again only when the server says it is incomplete. TAB and C-SPC ask
   and wait (C-g quits). In ordinary files an item goes in with its textEdit and additionalTextEdits, all or none,
   one undo step; snippets use their defaults and mirrors, with point at the final tabstop. In a fence,
   a selected completion applies to the logical body after reading reachable numbered fields; server commands
   remain read-only.

   Code actions (docs/steps.md, "Code actions"): eglot-code-actions asks the buffer's server for the actions at point
   or of the region, with the diagnostics there, and carries out the one chosen; eglot-code-action-quickfix asks for
   quick fixes alone and carries out a single one at once. An action's workspace edit is applied as a rename's is.
   In an ordinary file, its command is run by the server (workspace/executeCommand) only when the server lists
   it and the user says yes; a fence action with a command is refused. Independent workspace/applyEdit requests
   are always refused.

   Symbols (docs/steps.md, "Symbols"): consult-imenu in a buffer whose server gives document symbols lists the
   server's (textDocument/documentSymbol), else the buffer's own definitions as before; consult-eglot-symbols (SPC p
   s) asks the buffer's server for the workspace's symbols matching what is typed (workspace/symbol), asked again
   timing.symbols after each change, and visits the one chosen as a definition is visited.

   Watched files (docs/steps.md, "Watched files"): a server's workspace/didChangeWatchedFiles registrations are
   kept, and each running server is told of the changes its globs match that Edwin makes (Ed.Store's writes and
   removals) or sees (auto-revert's looks at the visited files, a followed dired listing read again). */
(function () {
'use strict';
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E, H = Ed.hooks;
const { intern, signal, CMD, D } = L;
const cur = () => E.current;

/* The bounds, in ms: initialize's answer; shutdown's answer, then the child's exit after exit, then after KILL
   (together under the 2 s a frame may block on quitting); the first delay before a start again, doubled each
   time, and how many starts again in a row before the session gives up; how long a server must have run for its
   end to count as a first one again; how long a session with no buffer lives; how long after an edit its change
   is sent (eglot's eglot-send-changes-idle-time); how long a cross-reference or hover command waits for its server to be
   ready, then for its answer; how long after the last command a signature is asked for while typing; how long a
   diagnostics list waits after a publish before it is drawn again (a run of publishes, one redraw); how long after
   the last key typed completions are asked for (corfu's corfu-auto-delay); how long after the last change of
   consult-eglot-symbols's input the workspace's symbols are asked for. Mutable for the suites. */
const timing = { connect: 30_000, shutdown: 1000, exitWait: 400, killWait: 200, restartDelay: 1000, restartMax: 5, healthy: 60_000, idle: 300_000, change: 500, request: 10_000, eldoc: 300, diagnostics: 100, completion: 200, symbols: 200 };
/* The tail of a server's error output a session keeps (eglot-stderr-buffer). */
const STDERR_MAX = 64 * 1024;

const servers = new Map<string, LspServer>();
/* By server name and root. */
const sessions = new Map<string, Session>();
const stopping = new Set<Promise<void>>();
const ofBuffer = new WeakMap<EdBuffer, Session>();
let attachmentSerial = 0;
const attachmentIds = new WeakMap<EdBuffer, number>();
/* The documents the servers were told of, by buffer. */
const docs = new WeakMap<EdBuffer, Doc>();
const navigationOnly = new WeakSet<EdBuffer>();
let navigating = false;
/* eglot-mode's variable: on while the buffer is attached to a session. */
const MODE_VAR = 'eglot-enabled';
/* Counts the shutdowns of every server, so a reconnect waiting across one starts nothing. */
let allDown = 0;

type State = 'starting' | 'running' | 'restarting' | 'stopping' | 'stopped' | 'failed';
interface Session extends LspSession {
  key: string;
  state: State;
  argv: string[];
  /* the server's settings for this root (null: none), worked out when the session was made */
  settings: unknown;
  proc: EdProc | null;
  conn: LspRpcConnection | null;
  capabilities: Record<string, unknown> | null;
  buffers: Set<EdBuffer>;
  restarts: number;
  started: number;
  why: string | null;
  /* tells a child's events from those of the one it replaced */
  gen: number;
  timer: ReturnType<typeof setTimeout> | null;
  idle: ReturnType<typeof setTimeout> | null;
  waiters: Set<{ resolve: () => void; reject: (e: unknown) => void }>;
  err: string;
  done: Promise<void> | null;
  /* what the server last published, by absolute path */
  diags: Map<string, DiagBatch>;
  diagUnits: number;
  /* the files its server watches (workspace/didChangeWatchedFiles), by registration id */
  watched: Map<string, Watcher[]>;
  watchCount: number;
  /* the last start (launch): settles once its child runs, or rejects with why none did */
  launching: Promise<void> | null;
}

/* How a server wants documents synced (its textDocumentSync): whether opening and closing are told, changes as
   none (0), the whole text (1) or a range (2), and whether a save is told and with the text. */
interface Sync { openClose: boolean; change: number; save: { includeText: boolean } | null }
/* A document's identity and exact last-sent version and text; CHECKED is the buffer version last considered by
   flush, which can advance without SENT when nothing went on the wire. */
interface Doc {
  s: Session; gen: number; file: string; mode: string; uri: string; path: string; canonical: string | null;
  opened: number; checked: number; sent: number; text: string; sync: Sync;
  timer: ReturnType<typeof setTimeout> | null;
}

/* A reader pins the existing excerpt projection, not its own editable copy.
   The pin, not the note or any particular window, occupies one session slot. */
interface BodyHandle {
  view: EdBuffer; owner: EdBuffer; file: string; ownerMode: string; path: string; s: Session;
  snippetPrompt?: { ownerVer: number; cancel: () => void };
}
const BODY_LIMIT = 16;
const BODY_SYNC_ERROR = 'The server cannot sync this unsaved fence document';
const bodyHandles = new Map<string, BodyHandle>(), byReader = new WeakMap<EdBuffer, BodyHandle>();
// Disjoint live fence readers cannot change order without losing a delimiter (and retiring).
// Read the current bounds from the projection, not offsets copied before the last owner edit.
const ownerReaders = new WeakMap<EdBuffer, BodyHandle[]>();
function readerAt(owner: EdBuffer, physical: number, opener?: number) {
  const rows = ownerReaders.get(owner);
  if (!rows) return null;
  const key = opener ?? physical;
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1, bounds = Ed.excerptBounds(rows[m].view);
    if (!bounds) return signal('user-error', 'Fence projections are changing');
    if (bounds.open <= key) lo = m + 1; else hi = m;
  }
  const h = rows[lo - 1], f = h && Ed.excerptBounds(h.view);
  return f && (opener !== undefined ? f.open === opener : f.start <= physical && physical <= f.end && physical < f.close) ? h : null;
}
/* Reservations are visible to nested starts, but not usable as attached documents. */
const pendingBodies = new Set<{ owner: EdBuffer; open: number; view: EdBuffer | null }>();
/* Keep allocated names after close: a late URI must never become an ordinary file target. */
const allocatedBodyPaths = new Set<string>();
let bodyNamespace = '', bodySequence = 0;
const reservedBodyPath = (p: string) => allocatedBodyPaths.has(p);
let bodyWatch: ReturnType<typeof setInterval> | null = null;
// lstat when available: a dangling symlink also occupies the sibling name.
const occupied = (f: EdHostFiles, p: string) => f.tree ? !!f.tree.entry(p) : f.exists(p);
function allocateBodyPath(f: EdHostFiles, file: string, ext: string) {
  bodyNamespace ||= 'edwin-fence-' + crypto.randomUUID() + '-';
  const dir = parentOf(f.resolve(file));
  let path: string;
  do { path = join(dir, bodyNamespace + (++bodySequence) + '.' + ext); }
  while (occupied(f, path) || E.buffers.some(b => b.file && f.resolve(b.file) === path));
  return path;
}
function trackBody(h: BodyHandle) {
  allocatedBodyPaths.add(h.path);
  bodyHandles.set(h.path, h); byReader.set(h.view, h);
  let rows = ownerReaders.get(h.owner);
  if (!rows) ownerReaders.set(h.owner, rows = []);
  const open = Ed.excerptBounds(h.view)!.open;
  const i = rows.findIndex(r => Ed.excerptBounds(r.view)!.open > open);
  rows.splice(i < 0 ? rows.length : i, 0, h);
  if (bodyWatch !== null) return;
  // The host can stat exact names even when nothing visits the directory or watches it for the server.
  bodyWatch = setInterval(() => {
    const f = Ed.host.files!;
    for (const body of bodyHandles.values()) if (occupied(f, body.path)) releaseBody(body);
  }, 250);
  rewatch();
}
function ownsBody(owner: EdBuffer, file: string, mode: string) {
  return owner.file === file && owner.mode === mode && !owner.shared && !owner.fileFormat?.binary;
}
function eligibleBody(h: BodyHandle) {
  return ownsBody(h.owner, h.file, h.ownerMode) && !!Ed.excerptBounds(h.view) &&
    h.s.root === rootOf(h.owner) && !occupied(Ed.host.files!, h.path);
}
function bodyBounds(b: EdBuffer, pt = b.pt) {
  if (b.excerptList) return null;
  if (b.excerpt) return Ed.excerptBounds(b);
  const f = pt && H.fenceBody?.(b, pt);
  return f && pt >= f.start && pt <= f.end && pt < f.close ? f : null;
}
const inFenceBody = (b: EdBuffer) => !!b.excerpt || !!bodyBounds(b);
function existingBody(b: EdBuffer, pt = b.pt) {
  if (!bodyHandles.size) return null;
  const owner = b.excerpt ? b.excerpt.source : b, bounds = b.excerpt ? Ed.excerptBounds(b) : null;
  for (const h of bodyHandles.values()) if (h.owner === owner) {
    const f = Ed.excerptBounds(h.view);
    if (f && (b.excerpt ? bounds?.open === f.open : pt < f.close && Ed.excerptPoint(h.view, pt) !== null)) return h;
  }
  return null;
}
function releaseBody(h: BodyHandle) {
  if (bodyHandles.get(h.path) !== h) return;
  bodyHandles.delete(h.path);
  const rows = ownerReaders.get(h.owner)!;
  rows.splice(rows.indexOf(h), 1);
  if (!rows.length) ownerReaders.delete(h.owner);
  if (!bodyHandles.size) {
    clearInterval(bodyWatch!);
    bodyWatch = null;
    rewatch();
  }
  try { detach(h.view); }
  finally {
    byReader.delete(h.view);
    Ed.releaseExcerpt(h.view);
  }
}
function readerChanged(b: EdBuffer, available: boolean) {
  const h = byReader.get(b);
  if (!h) return;
  if (!available || !ownsBody(h.owner, h.file, h.ownerMode)) { releaseBody(h); return; }
  if (h.snippetPrompt && h.snippetPrompt.ownerVer !== h.owner.ver) h.snippetPrompt.cancel();
  const d = docs.get(b);
  if (d && d.checked !== b.ver) scheduleChange(b, d);
  bodyDiagnosticsChanged(h);
}
function bodyFor(b: EdBuffer, create: boolean, interactive = false, pt = b.pt): BodyHandle | null {
  const had = existingBody(b, pt);
  if (!create) return had;
  const saved = had && !b.excerpt ? Ed.excerptBounds(had.view) : bodyBounds(b, pt);
  if (!b.excerpt) {
    if (!saved) return null;
    if (!had && !Ed.fenceBodyContainsPoint(b, saved, pt))
      return signal('user-error', 'Point is outside the logical fence body');
  }
  if (navigating) return signal('user-error', 'Language servers are not started by a location visit hook');
  const why = Ed.proc.refusal();
  if (why) return signal('process-error', why);
  const owner = b.excerpt ? b.excerpt.source : b;
  const root = owner && rootOf(owner), f = Ed.host.files;
  if (!owner || !root || !f || !owner.file || navigationOnly.has(owner)) {
    if (had) releaseBody(had);
    return signal('user-error', 'A fence needs a local, non-shared source file to use a language server');
  }
  const bounds = saved && (b.excerpt ? H.fenceBody?.(owner, saved.open) : saved);
  if (!bounds) return signal('user-error', 'This fence is unavailable');
  for (const p of pendingBodies) if (p.owner === owner && (p.view ? Ed.excerptBounds(p.view)?.open : p.open) === bounds.open)
    return signal('user-error', 'This fence attachment is already in progress');
  const file = owner.file, ownerMode = owner.mode, version = owner.ver;
  let mode: SchemeValue = false;
  if (had) {
    mode = L.call('fence-language-mode', [bounds.lang]);
    const server = mode instanceof L.S.Sym && serverForMode(mode.name);
    if (server && had.s.name === server.name && eligibleBody(had)) {
      if (had.s.state === 'failed') sessionAt(server, root, interactive);
      return had;
    }
    releaseBody(had);
  }
  if (bodyHandles.size + pendingBodies.size >= BODY_LIMIT)
    return signal('user-error', `The ${BODY_LIMIT} fence documents are in use; turn off eglot-mode in one to release it`);
  const pending = { owner, open: bounds.open, view: null as EdBuffer | null };
  pendingBodies.add(pending);
  let s: Session | undefined, h: BodyHandle;
  try {
    if (!had) mode = L.call('fence-language-mode', [bounds.lang]);
    const server = mode instanceof L.S.Sym && serverForMode(mode.name);
    if (!(mode instanceof L.S.Sym) || !server)
      return signal('user-error', `No language server is declared for fence language ${bounds.lang}`);
    const ext = L.call('fence-document-extension', [mode, bounds.lang]);
    if (typeof ext !== 'string' || !/^[a-z0-9]+$/i.test(ext)) return signal('user-error', 'No safe file extension for this fence mode');
    if (owner.ver !== version) return signal('user-error', 'This fence is unavailable');
    const view = pending.view = Ed.observeFence(owner, bounds, readerChanged);
    s = sessionAt(server, root, interactive);
    if (!ownsBody(owner, file, ownerMode) || !Ed.excerptBounds(view) || s.root !== rootOf(owner))
      return signal('user-error', 'This fence is unavailable');
    h = { view, owner, file, ownerMode, path: allocateBodyPath(f, file, ext), s };
  } catch (e) {
    if (pending.view) Ed.releaseExcerpt(pending.view);
    if (s) idleWhenUnused(s);
    throw e;
  } finally { pendingBodies.delete(pending); }
  let refused: boolean;
  try {
    trackBody(h);
    refused = attach(h.s, h.view) === false;
  } catch (e) {
    releaseBody(h);
    idleWhenUnused(h.s);
    throw e;
  }
  if (refused) return signal('user-error', BODY_SYNC_ERROR);
  if (bodyHandles.get(h.path) !== h) return signal('user-error', 'This fence document is no longer available');
  return h;
}
function bodyCurrent(h: BodyHandle, d: Doc) {
  if (docs.get(h.view) !== d || bodyHandles.get(h.path) !== h || ofBuffer.get(h.view) !== h.s ||
      !live(d) || d.checked !== h.view.ver) return false;
  if (eligibleBody(h)) return true;
  releaseBody(h);
  return false;
}

const lspError = (msg: string) => new L.S.SchemeError('lsp-error', msg, []);
const parentOf = (p: string) => { const k = p.replace(/\/+$/, '').lastIndexOf('/'); return k <= 0 ? '/' : p.slice(0, k); };
const join = (d: string, n: string) => (d.endsWith('/') ? d + n : d + '/' + n);
function abbr(dir: string) {
  const home = Ed.host.dirs ? Ed.host.dirs.home.replace(/\/$/, '') : '';
  return home && (dir === home || dir.startsWith(home + '/')) ? '~' + dir.slice(home.length) : dir;
}
const label = (s: Session) => `${s.name} in ${abbr(s.root)}`;

/* file: URI segments use percent-encoded UTF-8 and, on the Unix host, the original escaped path bytes. */
function uri(p: string) {
  return 'file://' + p.split('/').map(s => s.isWellFormed() ? encodeURIComponent(s) : Array.from(s, ch => {
    const byte = ch.charCodeAt(0) - 0xdc00;
    return ch.length === 1 && byte >= 0x80 && byte <= 0xff
      ? '%' + byte.toString(16).toUpperCase() : encodeURIComponent(ch);
  }).join('')).join('/');
}

/* ---- the servers ---- */

function define(name: string, modes: string[], argv: string[], settings: LspServer['settings'] = null): LspServer | null {
  if (Ed.proc.replaying()) {
    Ed.message(`define-language-server: ${typeof name === 'string' ? name : 'a server'} is not declared while the image replays`);
    return null;
  }
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9+._-]*$/i.test(name)) signal('lsp-error', 'define-language-server: the name is not a plain symbol:', name);
  if (!Array.isArray(modes) || !modes.length || modes.some(m => typeof m !== 'string' || !m)) signal('lsp-error', `define-language-server: :modes needs a non-empty list of modes for ${name}`);
  if (!Array.isArray(argv) || !argv.length || argv.some(a => typeof a !== 'string') || !argv[0]) signal('lsp-error', `define-language-server: :command needs a non-empty list of strings, the program first, for ${name}`);
  const s = { name, modes: modes.slice(), argv: argv.slice(), settings };
  servers.delete(name);
  servers.set(name, s);
  return s;
}
/* The server for buffer B's major mode: the one declared last among those that serve it. */
function serverFor(b: EdBuffer): LspServer | null {
  return serverForMode(b.mode);
}
function serverForMode(mode: string): LspServer | null {
  let found: LspServer | null = null;
  for (const s of servers.values()) if (s.modes.includes(mode)) found = s;
  return found;
}
/* Where B's server runs: the nearest directory up from its file's with a .git or a .jj, else the file's own.
   Null for a buffer with no file, a file visited through SSH or edwind, and a host with no file system. */
function rootOf(b: EdBuffer): string | null {
  const f = Ed.host.files;
  if (!f || !b.file || b.shared || b.fileFormat?.binary || H.remoteFiles?.isPath(b.file)) return null;
  if (Ed.sync && Ed.sync.started && H.servedPath && H.servedPath(b.file)) return null;
  const path = f.resolve(b.file);
  return reservedBodyPath(path) ? null : projectOf(f, path);
}
function projectOf(f: EdHostFiles, file: string) {
  const d = parentOf(file);
  for (let p = d; ; p = parentOf(p)) {
    if (f.exists(join(p, '.git')) || f.exists(join(p, '.jj'))) return p;
    if (p === '/') return d;
  }
}

/* ---- a session's server ---- */

function settleWaiters(s: Session, err?: unknown) {
  for (const w of s.waiters) { if (err === undefined) w.resolve(); else w.reject(err); }
  s.waiters.clear();
}
function clearTimers(s: Session) {
  if (s.timer) { clearTimeout(s.timer); s.timer = null; }
  if (s.idle) { clearTimeout(s.idle); s.idle = null; }
}

/* The settings of SERVER in ROOT: its procedure's answer, or its settings as declared. */
function settingsIn(server: LspServer, root: string): unknown {
  return typeof server.settings === 'function' ? (server.settings as (root: string) => unknown)(root) : server.settings;
}
/* The part of SETTINGS a workspace/configuration item asks for: its section, a dotted path (`python.analysis`),
   or all of them with none; null where there is nothing. */
function section(settings: unknown, item: unknown): unknown {
  const sec = item && typeof item === 'object' ? (item as { section?: unknown }).section : undefined;
  if (typeof sec !== 'string' || !sec) return settings;
  let v = settings;
  for (const k of sec.split('.')) {
    if (!v || typeof v !== 'object' || Array.isArray(v) || !Object.prototype.hasOwnProperty.call(v, k)) return null;
    v = (v as Record<string, unknown>)[k];
  }
  return v;
}
/* What the server asks of the client. */
function serverRequests(s: Session, gen: number): Record<string, (params: unknown) => unknown> {
  return {
    'workspace/configuration': (p: unknown) => {
      const items = p && typeof p === 'object' && Array.isArray((p as { items?: unknown }).items) ? (p as { items: unknown[] }).items : [];
      return items.map(item => section(s.settings, item));
    },
    'workspace/workspaceFolders': () => [{ uri: uri(s.root), name: s.root.split('/').pop() || s.root }],
    'workspace/applyEdit': () => ({ applied: false, failureReason: 'Edwin only applies edits attached to a requested action or rename' }),
    'client/registerCapability': (p: unknown) => { if (s.gen === gen && (s.state === 'starting' || s.state === 'running')) register(s, p); return null; },
    'client/unregisterCapability': (p: unknown) => { if (s.gen === gen && (s.state === 'starting' || s.state === 'running')) unregister(s, p); return null; },
    'window/workDoneProgress/create': () => null,
    'window/showMessageRequest': () => null,
  };
}
const MESSAGE_TYPES = ['', 'error', 'warning', 'info', 'log'];
function notified(s: Session, method: string, params: unknown) {
  if (method === 'textDocument/publishDiagnostics') { published(s, params); return; }
  if (method === 'window/showMessage' && params && typeof params === 'object') {
    const { type, message } = params as { type?: unknown; message?: unknown };
    if (typeof message === 'string' && (type === 1 || type === 2)) Ed.message(`${s.name}: ${MESSAGE_TYPES[type as number]}: ${message.slice(0, 500)}`);
  }
}
function stderr(s: Session, text: string) {
  s.err += text;
  if (s.err.length > STDERR_MAX * 2) s.err = s.err.slice(-STDERR_MAX);
}

function initializeParams(s: Session) {
  const name = s.root.split('/').pop() || s.root, symbolKind = { valueSet: SYMBOL_KINDS.map((_, k) => k).slice(1) };
  return {
    processId: null,
    clientInfo: { name: 'Edwin' },
    rootPath: s.root,
    rootUri: uri(s.root),
    workspaceFolders: [{ uri: uri(s.root), name }],
    capabilities: {
      general: { positionEncodings: ['utf-16'] },
      workspace: {
        configuration: true, workspaceFolders: true, workspaceEdit: { documentChanges: true }, applyEdit: false, executeCommand: {}, symbol: { symbolKind },
        didChangeWatchedFiles: { dynamicRegistration: true, relativePatternSupport: true },
      },
      textDocument: {
        synchronization: { didSave: true },
        definition: { linkSupport: true }, declaration: { linkSupport: true }, typeDefinition: { linkSupport: true },
        implementation: { linkSupport: true }, references: {}, rename: {},
        hover: { contentFormat: ['plaintext', 'markdown'] },
        signatureHelp: { signatureInformation: { documentationFormat: ['plaintext', 'markdown'], parameterInformation: { labelOffsets: true }, activeParameterSupport: true } },
        publishDiagnostics: { versionSupport: true },
        completion: { completionItem: { snippetSupport: true, insertReplaceSupport: true }, contextSupport: true },
        codeAction: { codeActionLiteralSupport: { codeActionKind: { valueSet: ACTION_KINDS } }, isPreferredSupport: true },
        documentSymbol: { hierarchicalDocumentSymbolSupport: true, symbolKind },
      },
      window: { workDoneProgress: false, showMessage: {} },
    },
  };
}

/* Resolve the executable and environment afresh on each start. Only an explicit start can ask for project
   trust; automatic starts and retries never prompt. Do not keep the environment on S (it can hold secrets). */
function launch(s: Session, failed: (why: string) => void, interactive = false): Promise<void> {
  const gen = s.gen + 1;
  s.gen = gen; s.state = 'starting'; s.capabilities = null;
  const current = () => s.state === 'starting' && s.gen === gen;
  const started = Ed.proc.toolFor(s.argv, s.root, { interactive, quit: false }).then(({ argv, env, clearEnv }) => {
    if (current()) spawnServer(s, gen, argv, env, clearEnv);
  });
  started.catch(e => { if (current()) failed(Ed.errorText(e)); });
  s.launching = started;
  return started;
}
function spawnServer(s: Session, gen: number, argv: string[], env: Record<string, string | null>, clearEnv: boolean) {
  let p: EdProc | null = null;
  const conn = LspRpc.connect({
    write: t => (p ? p.write(t) : false),
    requests: serverRequests(s, gen),
    onNotification: (m, params) => { if (s.gen === gen && s.state === 'running') notified(s, m, params); },
    /* not before the child runs: a spawn that throws closes it, and the start's own failure takes that */
    onClose: why => { if (s.gen === gen && p) lost(s, gen, why); },
  });
  try {
    p = Ed.proc.spawn(argv, { cwd: s.root, env, clearEnv, onOut: c => conn.receive(c), onErr: t => { if (s.gen === gen) stderr(s, t); } });
  } catch (e) { conn.close('not started'); throw e; }
  s.proc = p; s.conn = conn; s.started = Date.now();
  p.exit.then(x => {
    if (s.gen !== gen) return;
    lost(s, gen, x.error ? x.error : x.signal ? `killed by ${x.signal}` : `exited with code ${x.code}`);
  });
  conn.request('initialize', initializeParams(s), { timeout: timing.connect }).then(res => {
    const starting = () => s.gen === gen && s.conn === conn && s.state === 'starting' && conn.closed() === null;
    if (!starting()) return;
    const caps = res && typeof res === 'object' ? (res as { capabilities?: unknown }).capabilities : null;
    s.capabilities = caps && typeof caps === 'object' ? caps as Record<string, unknown> : {};
    const encoding = s.capabilities.positionEncoding;
    if (encoding !== undefined && encoding !== 'utf-16') { lost(s, gen, 'the server selected an unsupported position encoding (expected utf-16)'); return; }
    try {
      conn.notify('initialized', {});
      if (s.settings !== null) conn.notify('workspace/didChangeConfiguration', { settings: s.settings });
    } catch (e) { lost(s, gen, Ed.errorText(e)); return; }
    if (!starting()) return;
    s.state = 'running'; s.why = null;
    let refused = false;
    for (const b of s.buffers) if (openDoc(s, b) === false) refused = true;
    if (s.gen !== gen || s.conn !== conn || conn.closed() !== null) return;
    Ed.message(`${label(s)}: ${refused ? BODY_SYNC_ERROR : 'ready'}`);
    settleWaiters(s);
  }, e => { if (s.gen === gen) lost(s, gen, Ed.errorText(e)); });
}

/* S's server ended, its stream broke or its initialize failed, without being asked to: the child is killed if it
   still runs, and started again after a delay that doubles each time, unless it has been started again
   timing.restartMax times in a row (a server that ran timing.healthy starts the count again). */
function lost(s: Session, gen: number, why: string) {
  if (s.gen !== gen || s.state === 'stopping' || s.state === 'stopped') return;
  s.gen++;
  const { proc, conn } = s;
  s.proc = null; s.conn = null; s.capabilities = null; unwatch(s);
  for (const b of s.buffers) { forgetDoc(b); forgetEldoc(b); forgetCompletion(b); }
  if (conn) conn.close(why);
  if (proc) proc.kill('KILL');
  dropDiags(s);
  s.why = why;
  if (Date.now() - s.started >= timing.healthy) s.restarts = 0;
  if (s.restarts >= timing.restartMax) {
    s.state = 'failed';
    Ed.message(`${label(s)}: ${why}; it ended ${s.restarts + 1} times in a row, so it is not started again (M-x eglot-reconnect starts it)`);
    settleWaiters(s, lspError(`${label(s)}: ${why}`));
    return;
  }
  const delay = timing.restartDelay * 2 ** s.restarts;
  s.restarts++;
  s.state = 'restarting';
  Ed.message(`${label(s)}: ${why}; starting it again in ${delay / 1000} s`);
  s.timer = setTimeout(() => {
    s.timer = null;
    if (s.state !== 'restarting') return;
    s.started = Date.now();   // a start refused here is no healthy run
    void launch(s, why => lost(s, s.gen, why));
  }, delay);
}

/* Shut S's server down: shutdown, exit and its input closed, then KILL when it has not ended within the bounds.
   The session is forgotten at once, so a start after this makes a new one. */
function shutdown(s: Session, reconnecting = false): Promise<void> {
  if (s.done) return s.done;
  clearTimers(s);
  if (sessions.get(s.key) === s) sessions.delete(s.key);
  for (const b of s.buffers) {
    const h = byReader.get(b);
    if (h && !reconnecting) releaseBody(h);
    else if (h) closeDoc(b);
  }
  clearTimers(s); // releasing the last reader can schedule the idle timer
  for (const b of s.buffers) if (ofBuffer.get(b) === s) { ofBuffer.delete(b); forgetDoc(b); forgetEldoc(b); forgetCompletion(b); unplace(b); setFlag(b, false); }
  dropDiags(s); unwatch(s);
  s.buffers.clear();
  const wasRunning = s.state === 'running';
  s.state = 'stopping';
  settleWaiters(s, lspError(`${label(s)}: shut down`));
  const { proc, conn } = s;
  s.done = (async () => {
    if (proc && conn && conn.closed() === null) {
      if (wasRunning) { try { await conn.request('shutdown', null, { timeout: timing.shutdown }); } catch (e) { /* past its bound: exit, then KILL */ } }
      try { conn.notify('exit'); } catch (e) { /* its input is closed */ }
    }
    if (proc) {
      try { proc.closeStdin(); } catch (e) { /* ended */ }
      const within = (ms: number) => Promise.race([proc.exit.then(() => true), new Promise<boolean>(r => setTimeout(() => r(false), ms))]);
      if (!await within(timing.exitWait)) { proc.kill('KILL'); await within(timing.killWait); }
    }
    if (conn) conn.close('shut down');
    s.proc = null; s.conn = null; s.capabilities = null;
    s.state = 'stopped';
  })();
  const done = s.done;
  stopping.add(done);
  void done.then(() => stopping.delete(done), () => stopping.delete(done));
  return s.done;
}
function shutdownAll(): Promise<void> {
  allDown++;
  for (const s of sessions.values()) void shutdown(s);
  return Promise.all(stopping).then(() => {});
}

/* ---- buffers ---- */

/* B uses S: eglot-mode is on in it, and its document is opened now when S runs, else once S is initialized. */
function attach(s: Session, b: EdBuffer) {
  if (H.remoteFiles?.isPath(b.file)) return;
  const was = ofBuffer.get(b);
  if (was && was !== s) detach(b);
  setFlag(b, true);
  if (was === s) return;
  s.buffers.add(b); ofBuffer.set(b, s);
  attachmentIds.set(b, ++attachmentSerial);
  if (s.idle) { clearTimeout(s.idle); s.idle = null; }
  if (s.state === 'running' && openDoc(s, b) === false) {
    Ed.message(`${label(s)}: ${BODY_SYNC_ERROR}`);
    return false;
  }
}
/* B no longer uses its session: its document closed, eglot-mode off. A session no buffer uses is shut down after
   timing.idle. */
function detach(b: EdBuffer) {
  const s = ofBuffer.get(b);
  if (!s) return;
  closeDoc(b); forgetEldoc(b); forgetCompletion(b); unplace(b);
  ofBuffer.delete(b); s.buffers.delete(b);
  attachmentIds.delete(b);
  setFlag(b, false);
  idleWhenUnused(s);
}
function setFlag(b: EdBuffer, on: boolean) {
  if (!on && !(b.locals && b.locals.has(MODE_VAR))) return;
  Ed.makeLocal(b, MODE_VAR); b.locals!.set(MODE_VAR, on);
}

/* ---- documents ---- */

/* SYNC as the server's capabilities give it. A number is the change kind, with opening, closing and saving told
   (as VS Code's client takes it); an object says each; none says nothing is told. */
function syncOf(caps: Record<string, unknown> | null): Sync {
  const t = caps ? caps.textDocumentSync : undefined;
  const kind = (k: unknown) => (k === 1 || k === 2 ? k : 0);
  if (typeof t === 'number') return { openClose: true, change: kind(t), save: { includeText: false } };
  if (!t || typeof t !== 'object') return { openClose: false, change: 0, save: null };
  const o = t as { openClose?: unknown; change?: unknown; save?: unknown };
  const save = o.save === true ? { includeText: false } : o.save && typeof o.save === 'object' ? { includeText: (o.save as { includeText?: unknown }).includeText === true } : null;
  return { openClose: o.openClose === true, change: kind(o.change), save };
}
/* The languageId of MODE: its name less -mode, but for the ids LSP names otherwise. */
const LANGUAGE_IDS: Record<string, string> = {
  'c++-mode': 'cpp', 'js-mode': 'javascript', 'tsx-mode': 'typescriptreact', 'sh-mode': 'shellscript',
};
const languageId = (mode: string) => (Object.prototype.hasOwnProperty.call(LANGUAGE_IDS, mode) ? LANGUAGE_IDS[mode] : mode.replace(/-mode$/, ''));

/* The LSP position (line, UTF-16 units into it) of offset P in T, lines ending at \n, \r\n or a lone \r. P never
   falls between a \r and its \n, nor inside a surrogate pair (change keeps both whole). */
function position(t: string, p: number) {
  let line = 0, start = 0;
  for (let i = 0; i < p; i++) {
    const c = t.charCodeAt(i);
    if (c === 10 || (c === 13 && t.charCodeAt(i + 1) !== 10)) { line++; start = i + 1; }
  }
  return { line, character: p - start };
}
const isHigh = (c: number) => (c & 0xfc00) === 0xd800, isLow = (c: number) => (c & 0xfc00) === 0xdc00;
const textGap = (t: Pick<Rope, 'length' | 'charCodeAt'>, p: number) => Number.isSafeInteger(p) && p >= 0 && p <= t.length &&
  !(isHigh(t.charCodeAt(p - 1)) && isLow(t.charCodeAt(p))) && !(t.charCodeAt(p - 1) === 13 && t.charCodeAt(p) === 10);
/* The one change that makes OLD into NEW: the range of OLD between their common prefix and suffix, and NEW's text
   there. Neither end splits a surrogate pair or a \r\n. */
function change(old: string, now: string) {
  const n = Math.min(old.length, now.length);
  let pre = 0; while (pre < n && old.charCodeAt(pre) === now.charCodeAt(pre)) pre++;
  let suf = 0; while (suf < n - pre && old.charCodeAt(old.length - 1 - suf) === now.charCodeAt(now.length - 1 - suf)) suf++;
  /* a point between the halves of a pair, or between a \r and its \n, is moved out: the start back, the end on */
  const split = (p: number) => { const a = old.charCodeAt(p - 1), b = old.charCodeAt(p); return (isHigh(a) && isLow(b)) || (a === 13 && b === 10); };
  if (pre > 0 && split(pre)) pre--;
  if (suf > 0 && split(old.length - suf)) suf--;
  return { range: { start: position(old, pre), end: position(old, old.length - suf) }, text: now.slice(pre, now.length - suf) };
}

const fileUri = (b: EdBuffer) => uri(Ed.host.files!.resolve(b.file!));
const live = (d: Doc) => d.s.state === 'running' && d.s.gen === d.gen && !!d.s.conn && d.s.conn.closed() === null;
/* Tell S's server of B as it is now (didOpen), when the server wants it. Never throws: a connection that broke
   has made the session lost, which opens it again on the next start. */
function openDoc(s: Session, b: EdBuffer) {
  const h = byReader.get(b);
  if (h && !eligibleBody(h)) { releaseBody(h); return; }
  if (b.fileFormat?.binary || H.remoteFiles?.isPath(b.file)) { detach(b); return; }
  const sync = syncOf(s.capabilities);
  if (h && (!sync.openClose || !sync.change)) { releaseBody(h); return false; }
  forgetDoc(b);
  place(s, b);
  const file = h?.path ?? b.file;
  if (!sync.openClose || !s.conn || !file) return;
  const text = b.text, f = Ed.host.files!, path = f.resolve(file);
  const version = h ? 1 : b.ver;
  const d: Doc = { s, gen: s.gen, file, mode: b.mode, uri: uri(path), path, canonical: h ? null : f.truename?.(path) ?? null,
    opened: version, checked: b.ver, sent: version, text, sync, timer: null };
  docs.set(b, d);
  try { s.conn.notify('textDocument/didOpen', { textDocument: { uri: d.uri, languageId: languageId(b.mode), version: d.sent, text } }); }
  catch (e) { docs.delete(b); }
}
function forgetDoc(b: EdBuffer) {
  const d = docs.get(b);
  if (!d) return;
  if (d.timer) clearTimeout(d.timer);
  docs.delete(b);
  const h = byReader.get(b);
  if (h) {
    h.snippetPrompt?.cancel();
    bodyDiagnosticsChanged(h);
  }
}
/* didClose for B's document, when its server holds it. */
function closeDoc(b: EdBuffer) {
  const d = docs.get(b);
  forgetDoc(b);
  if (d && live(d)) try { d.s.conn!.notify('textDocument/didClose', { textDocument: { uri: d.uri } }); } catch (e) { /* lost */ }
}
/* Send B's edits since its server last heard (didChange: the one range that changed, or the whole text when the
   server syncs so). A buffer whose file or mode changed since its document was opened is attached afresh instead
   (ensure), its old document closed, but no server is started from here: this also runs from a timer, after
   edits that may have been the image's. The suites and the requests of later packages call this before they ask. */
function flush(b: EdBuffer) {
  if (b.fileFormat?.binary) { detach(b); return; }
  const d = docs.get(b);
  if (!d) return;
  if (d.timer) { clearTimeout(d.timer); d.timer = null; }
  if (!live(d)) return;
  const h = byReader.get(b);
  if (h) {
    if (!eligibleBody(h)) { releaseBody(h); return; }
  } else if (d.file !== b.file || d.mode !== b.mode) { ensure(b, false); return; }
  if (d.checked === b.ver) return;
  const text = b.text, ver = b.ver;
  d.checked = ver;
  if (text === d.text || !d.sync.change) return;
  const changes = d.sync.change === 2 ? [change(d.text, text)] : [{ text }];
  const version = h ? d.sent + 1 : ver;
  try { d.s.conn!.notify('textDocument/didChange', { textDocument: { uri: d.uri, version }, contentChanges: changes }); d.text = text; d.sent = version; }
  catch (e) { if (h) d.checked = -1; /* not a sent snapshot; retry before the next request */ }
}
function scheduleChange(b: EdBuffer, d: Doc) {
  if (!d.timer) d.timer = setTimeout(() => { d.timer = null; if (docs.get(b) === d) flush(b); }, timing.change);
}
const prevEdited = H.edited;
H.edited = (b, entry, batch) => {
  prevEdited?.(b, entry, batch);
  const d = docs.get(b);
  if (d) scheduleChange(b, d);
};
/* didSave once B was written; written to another file, it is attached afresh instead (the old file's document
   closed, the new one's opened, in its own project's session when that is another). */
const prevWrote = H.wrote;
H.wrote = (b, name) => {
  if (prevWrote) prevWrote(b, name);
  if (bodyNamespace && b.file) {
    const collision = bodyHandles.get(Ed.host.files!.resolve(b.file));
    if (collision) releaseBody(collision);
  }
  for (const h of bodyHandles.values()) if (h.owner === b && h.file !== b.file) releaseBody(h);
  if (b.fileFormat?.binary || H.remoteFiles?.isPath(b.file)) { detach(b); return; }
  const d = docs.get(b);
  if (!d) return;
  if (d.file !== b.file || d.mode !== b.mode) { ensure(b); return; }
  flush(b);
  if (!d.sync.save || docs.get(b) !== d || !live(d)) return;
  const params: Record<string, unknown> = { textDocument: { uri: d.uri } };
  if (d.sync.save.includeText) params.text = b.text;
  try { d.s.conn!.notify('textDocument/didSave', params); } catch (e) { /* lost */ }
};

/* ---- watched files ----
   A server registers the files it wants to hear of (client/registerCapability for
   workspace/didChangeWatchedFiles: glob patterns, each a string or relative to a base, with the kinds of change
   it wants) and is told of each change Edwin makes or sees there: a file written or deleted through Ed.Store
   (editor-core.ts), a visited file that global-auto-revert-mode's look finds changed, gone or back
   (editor-prims.ts), and a name that comes or goes in a directory listing read again (dired.ts). There is no
   inotify: a file no buffer visits and no listing shows changes unseen. Nothing is told of a path auto-revert does not look at
   (Ed.looksAt: a --private session, the temporary directory). The registrations are the child's: a start again
   or a shutdown drops them, and a new child registers its own. The patterns are the server's text, so they are
   bounded (PATTERN_MAX characters, ALTERNATIVES_MAX alternatives of its braces, WATCHED_MAX alternatives in all
   per session) and matched without backtracking. */
const PATTERN_MAX = 1024, ALTERNATIVES_MAX = 64, WATCHED_MAX = 256, WATCH_ID_MAX = 200;
type GlobPart = { t: 'char'; c: string } | { t: '?' } | { t: '*' } | { t: '**' } | { t: '**/' } | { t: 'set'; not: boolean; ranges: [string, string][] };
/* One alternative of a pattern: its parts, and whether it names absolute paths. */
interface GlobAlt { abs: boolean; parts: GlobPart[] }
/* A watcher: its alternatives, matched against a path relative to BASE (null: the absolute path for an absolute
   alternative, else relative to the session's root), and the kinds it wants as LSP's WatchKind bits (create 1,
   change 2, delete 4). */
interface Watcher { base: string | null; alts: GlobAlt[]; kind: number }

/* P with its braces expanded ({a,b} nested to any depth), at most ALTERNATIVES_MAX of them; null for a brace not
   closed or more alternatives than that. */
function braces(p: string): string[] | null {
  const i = p.indexOf('{');
  if (i < 0) return [p];
  const cuts = [i];
  let depth = 0, j = i;
  for (; j < p.length; j++) {
    if (p[j] === '{') depth++;
    else if (p[j] === '}' && --depth === 0) break;
    else if (p[j] === ',' && depth === 1) cuts.push(j);
  }
  if (j === p.length) return null;
  cuts.push(j);
  const rest = braces(p.slice(j + 1));
  if (!rest) return null;
  const out: string[] = [];
  for (let k = 0; k + 1 < cuts.length; k++) {
    const inner = braces(p.slice(cuts[k] + 1, cuts[k + 1]));
    if (!inner) return null;
    for (const a of inner) for (const r of rest) { if (out.length === ALTERNATIVES_MAX) return null; out.push(p.slice(0, i) + a + r); }
  }
  return out;
}
/* The parts of one alternative: * within a segment, ** across them (**\/ any leading segments, none too), ? one
   character of a segment, [...] and [!...] one character of a set or not of it (a ] first is a member, a [ never
   closed is itself), anything else itself. */
function globParts(p: string): GlobPart[] {
  const out: GlobPart[] = [];
  for (let i = 0; i < p.length;) {
    const c = p[i];
    if (c === '*' && p[i + 1] === '*') {
      if (p[i + 2] === '/') { out.push({ t: '**/' }); i += 3; } else { out.push({ t: '**' }); i += 2; }
    } else if (c === '*') { out.push({ t: '*' }); i++; }
    else if (c === '?') { out.push({ t: '?' }); i++; }
    else if (c === '[') {
      let j = i + 1;
      const not = p[j] === '!' || p[j] === '^';
      if (not) j++;
      const end = p.indexOf(']', j + 1);
      if (end < 0) { out.push({ t: 'char', c }); i++; continue; }
      const ranges: [string, string][] = [];
      for (let k = j; k < end; k++) {
        if (p[k + 1] === '-' && k + 2 < end) { ranges.push([p[k], p[k + 2]]); k += 2; } else ranges.push([p[k], p[k]]);
      }
      out.push({ t: 'set', not, ranges });
      i = end + 1;
    } else { out.push({ t: 'char', c }); i++; }
  }
  return out;
}
/* Whether PARTS match all of S: the places in S each part can end at, worked out part by part, so the time is the
   parts times S's length whatever the pattern. */
function globMatch(parts: GlobPart[], s: string): boolean {
  const n = s.length;
  let at = new Uint8Array(n + 1);
  at[0] = 1;
  for (const g of parts) {
    const nx = new Uint8Array(n + 1);
    let any = false;
    if (g.t === '*' || g.t === '**' || g.t === '**/') {
      let on = false;
      for (let q = 0; q <= n; q++) {
        const slash = q > 0 && s.charCodeAt(q - 1) === 47;
        if (g.t === '*') { if (slash) on = false; if (at[q]) on = true; if (on) nx[q] = 1; }
        else if (g.t === '**') { if (at[q]) on = true; if (on) nx[q] = 1; }
        else { if (slash && on) nx[q] = 1; if (at[q]) { nx[q] = 1; on = true; } }
        if (nx[q]) any = true;
      }
    } else {
      for (let q = 0; q < n; q++) {
        if (!at[q]) continue;
        const c = s[q];
        const ok = g.t === 'char' ? c === g.c : c !== '/' && (g.t === '?' || g.ranges.some(([a, z]) => c >= a && c <= z) !== g.not);
        if (ok) { nx[q + 1] = 1; any = true; }
      }
    }
    if (!any) return false;
    at = nx;
  }
  return at[n] === 1;
}
/* P (a path) relative to the directory D, or null when it is not under D. */
function under(p: string, d: string): string | null {
  const dd = d.replace(/\/+$/, '');
  return p.startsWith(dd + '/') && p.length > dd.length + 1 ? p.slice(dd.length + 1) : null;
}
/* A FileSystemWatcher as the server gave it, or null when it is malformed or past the bounds. A relative pattern's
   base is a file: URI or a workspace folder; its kind, absent, is every kind. */
function watcherOf(w: unknown): Watcher | null {
  if (!w || typeof w !== 'object') return null;
  const { globPattern: g, kind } = w as { globPattern?: unknown; kind?: unknown };
  let base: string | null = null, pattern: unknown = g;
  if (g && typeof g === 'object') {
    const { baseUri: bu, pattern: pt } = g as { baseUri?: unknown; pattern?: unknown };
    const u = typeof bu === 'string' ? bu : bu && typeof bu === 'object' ? (bu as { uri?: unknown }).uri : undefined;
    base = typeof u === 'string' ? pathOf(u) : null;
    if (!base) return null;
    pattern = pt;
  }
  if (typeof pattern !== 'string' || !pattern || pattern.length > PATTERN_MAX) return null;
  if (kind !== undefined && !(Number.isSafeInteger(kind) && (kind as number) >= 0 && (kind as number) <= 7)) return null;
  const alts = braces(pattern);
  if (!alts) return null;
  return { base, alts: alts.map(a => ({ abs: base === null && a.startsWith('/'), parts: globParts(a) })), kind: kind === undefined ? 7 : kind as number };
}
const WATCH_METHOD = 'workspace/didChangeWatchedFiles';
/* Validate the capability batch before replacing even an existing watcher.
   Individual glob patterns retain the usual per-session resource limits. */
function register(s: Session, params: unknown) {
  const regs = params && typeof params === 'object' ? (params as { registrations?: unknown }).registrations : undefined;
  if (!Array.isArray(regs) || !regs.every(r => r?.method === WATCH_METHOD &&
      typeof r.id === 'string' && r.id.length <= WATCH_ID_MAX && Array.isArray(r.registerOptions?.watchers)))
    throw new L.S.SchemeError('lsp-error', 'Only watched-file registrations with a string id and watchers are supported', [-32602]);
  for (const { id, registerOptions: { watchers } } of regs) {
    removeWatch(s, id);
    if (s.watchCount === WATCHED_MAX || s.watched.size === WATCHED_MAX) continue;
    const kept: Watcher[] = [];
    for (const x of watchers) {
      if (s.watchCount === WATCHED_MAX) break;
      const w = watcherOf(x);
      if (!w || s.watchCount + w.alts.length > WATCHED_MAX) continue;
      s.watchCount += w.alts.length;
      kept.push(w);
    }
    if (kept.length) s.watched.set(ownText(id), kept);
  }
  rewatch();
}
/* client/unregisterCapability (its list is `unregisterations`, as LSP spells it). */
function unregister(s: Session, params: unknown) {
  const us = params && typeof params === 'object' ? (params as { unregisterations?: unknown }).unregisterations : undefined;
  if (!Array.isArray(us)) return;
  for (const u of us) if (u && typeof u === 'object') {
    const { method, id } = u as { method?: unknown; id?: unknown };
    if (method === WATCH_METHOD && typeof id === 'string' && id.length <= WATCH_ID_MAX) removeWatch(s, id);
  }
  rewatch();
}
function removeWatch(s: Session, id: string) {
  const ws = s.watched.get(id);
  if (!ws) return;
  for (const w of ws) s.watchCount -= w.alts.length;
  s.watched.delete(id);
}
function unwatch(s: Session) { if (s.watched.size) { s.watched.clear(); s.watchCount = 0; rewatch(); } }
/* Whether S's watchers want a change of TYPE (1 created, 2 changed, 3 deleted) to the absolute path P. Only a path
   under S's root is ever told, whatever the pattern: a server registering an absolute pattern or a base elsewhere
   (`/**`) does not hear of the other files Edwin writes on this machine. */
function watches(s: Session, p: string, type: number) {
  if (under(p, s.root) === null) return false;
  const bit = type === 1 ? 1 : type === 2 ? 2 : 4;
  for (const ws of s.watched.values()) for (const w of ws) {
    if (!(w.kind & bit)) continue;
    const rel = w.base !== null ? under(p, w.base) : under(p, s.root);
    for (const a of w.alts) {
      const t = a.abs ? p : rel;
      if (t !== null && globMatch(a.parts, t)) return true;
    }
  }
  return false;
}
/* Retire any colliding body before telling the running servers that watch the changed paths. */
function filesChanged(changes: { path: string; type: 1 | 2 | 3 }[]) {
  try {
    if (bodyHandles.size) for (const { path, type } of changes) if (type !== 3) {
      const body = bodyHandles.get(path);
      if (body) releaseBody(body);
    }
    let looked: typeof changes | undefined;
    for (const s of sessions.values()) {
      if (s.state !== 'running' || !s.conn || !s.watched.size) continue;
      looked ??= changes.filter(c => !H.remoteFiles?.isPath(c.path) && Ed.looksAt(c.path));
      const out = looked.filter(c => watches(s, c.path, c.type)).map(c => ({ uri: uri(c.path), type: c.type }));
      if (out.length) try { s.conn.notify(WATCH_METHOD, { changes: out }); } catch (e) { /* lost */ }
    }
  } catch (e) { Ed.message(`eglot: ${Ed.errorText(e)}`); }
}
/* Observe editor file events only while a server watches them or a body name might collide. */
function rewatch() {
  if (!bodyHandles.size) {
    for (const s of sessions.values()) if (s.watched.size) { H.filesChanged = filesChanged; return; }
    H.filesChanged = null;
  } else H.filesChanged = filesChanged;
}

/* B on the session its server and root give now: it stays where it is when that is its session (its document
   opened again when its file or mode changed), else it is detached and attached afresh; with no server for its
   mode (or no root), detached. Nothing changes where no process may start (the image's replay, a web frame,
   edwind). A start that fails (the program missing, on the root's direnv PATH too) detaches it once known, said;
   with MAYSTART false only a session already kept there is used, none started. Visiting a file and changing a
   major mode call this: eglot-mode turns on per language, once a server is declared for its mode. */
function ensure(b: EdBuffer, mayStart = true) {
  if (b.file && allocatedBodyPaths.size && Ed.host.files) {
    const path = Ed.host.files.resolve(b.file);
    if (reservedBodyPath(path)) { const h = bodyHandles.get(path); if (h) releaseBody(h); detach(b); return; }
  }
  if (navigating || navigationOnly.has(b) || Ed.proc.refusal()) return;
  for (const h of bodyHandles.values()) if (h.owner === b && !eligibleBody(h)) releaseBody(h);
  const s = ofBuffer.get(b), server = serverFor(b), root = server ? rootOf(b) : null;
  if (s && server && root && s.name === server.name && s.root === root) {
    const d = docs.get(b);
    if (d && (d.file !== b.file || d.mode !== b.mode)) { closeDoc(b); if (s.state === 'running') openDoc(s, b); }
    setFlag(b, true);
    return;
  }
  if (s) detach(b);
  if (!server || !root) return;
  if (!mayStart) { const there = sessions.get(`${server.name}\0${root}`); if (there && there.state !== 'failed') attach(there, b); return; }
  try { attach(sessionAt(server, root), b); } catch (e) { Ed.message(`eglot: ${Ed.errorText(e)}`); }
}
function idleWhenUnused(s: Session) {
  if (!s.buffers.size && !s.idle && s.state !== 'stopping' && s.state !== 'stopped')
    s.idle = setTimeout(() => { s.idle = null; if (!s.buffers.size) void shutdown(s); }, timing.idle);
}

/* The session of B's server and root, started (or started again, when it had given up) and B attached to it.
   Throws lsp-error when B has no server or no root here, and process-error when no child can start. */
function start(b: EdBuffer, interactive = false): Session {
  if (navigating) signal('user-error', 'Language servers are not started by a location visit hook');
  const why = Ed.proc.refusal();
  if (why) signal('process-error', why);
  const server = serverFor(b);
  if (!server) signal('lsp-error', `No language server is declared for ${b.mode}`);
  const root = rootOf(b);
  if (!root) signal('lsp-error', b.file ? `${b.name} is not a file on this machine: no language server for it` : `${b.name} visits no file: no language server for it`);
  navigationOnly.delete(b);
  const s = sessionAt(server!, root!, interactive);
  attach(s, b);
  return s;
}
/* The session of SERVER in ROOT: the one kept there (started again when it had given up), else a new one. Every
   session is made here, so one root and server never has two processes. */
function sessionAt(server: LspServer, root: string, interactive = false): Session {
  const s = sessions.get(`${server.name}\0${root}`);
  if (!s) return open(server, root, interactive);
  if (s.state === 'failed') { s.restarts = 0; void launch(s, abandon(s), interactive); Ed.message(`${label(s)}: starting`); }
  return s;
}
/* A start of S the user asked for (eglot, a visit) failed with WHY: said, and S shut down, so no session is kept
   and its buffers are detached (eglot-mode off). A start again after a crash is lost's instead (it counts). */
const abandon = (s: Session) => (why: string) => {
  Ed.message(`eglot: ${why}`);
  void shutdown(s);
};
/* A new session of SERVER in ROOT, kept at once (a second start in ROOT while direnv runs uses it), its child
   started once its environment is given (settings that fail throw before the session is kept). */
function open(server: LspServer, root: string, interactive: boolean): Session {
  const settings = settingsIn(server, root);
  const s: Session = {
    key: `${server.name}\0${root}`, name: server.name, root, argv: server.argv.slice(), settings, state: 'starting', proc: null,
    conn: null, capabilities: null, buffers: new Set(), restarts: 0, started: 0, why: null, gen: 0, timer: null,
    idle: null, waiters: new Set(), err: '', done: null, diags: new Map(), diagUnits: 0, watched: new Map(), watchCount: 0, launching: null,
  };
  sessions.set(s.key, s);
  void launch(s, abandon(s), interactive);
  Ed.message(`${label(s)}: starting`);
  return s;
}
/* Wait for initialization, shutdown or failure. A command or background read supplies WAIT for a bounded,
   cancellable subscription; timing out or quitting it must not cancel initialization or anyone else's wait. */
async function ready(s: Session, wait?: typeof quittable): Promise<void> {
  if (s.state === 'running') return;
  if (s.state === 'failed' || s.state === 'stopping' || s.state === 'stopped') throw lspError(`${label(s)}: ${s.state}`);
  const w = Promise.withResolvers<void>();
  s.waiters.add(w);
  if (!wait) return w.promise;
  const ms = timing.request;
  const timer = setTimeout(() => w.reject(lspError(`${label(s)}: not ready after ${ms / 1000} s`)), ms);
  try { await wait(Object.assign(w.promise, { cancel: () => w.reject(lspError(`${label(s)}: cancelled`)) })); }
  finally { clearTimeout(timer); s.waiters.delete(w); }
}
/* S shut down and started afresh (with its server's argv as declared now), its buffers attached to the new
   session. A session of the root and server made while S shut down (eglot in another buffer, a second reconnect)
   is the one used: no second process. A buffer killed while S shut down (detached by then, so its kill-buffer-hook
   found no session) is not attached; with none left the new session gets its idle stop like any other. Null, with
   a message, when every server was shut down while S shut down (eglot-shutdown-all, quitting): nothing starts. */
async function reconnect(s: Session, interactive = false): Promise<Session | null> {
  const why = Ed.proc.refusal();
  if (why) signal('process-error', why);
  const bs = [...s.buffers], down = allDown;
  let fresh: Session | null = null;
  try {
    await shutdown(s, true);
    if (allDown !== down) {
      Ed.message(`${label(s)}: not started again: every language server was shut down`); return null;
    }
    fresh = sessionAt(servers.get(s.name)!, s.root, interactive);   // a declared name is only ever replaced, never removed
  } finally {
    if (!fresh) for (const b of bs) {
      const h = byReader.get(b);
      if (h?.s === s) releaseBody(h);
    }
  }
  for (const b of bs) {
    const h = byReader.get(b);
    if (h?.s === s) { h.s = fresh; attach(fresh, b); }
    else if (!h && E.buffers.includes(b)) attach(fresh, b);
  }
  idleWhenUnused(fresh);
  return fresh;
}

/* ---- cross references ---- */

/* Listings preview only already open in-project buffers; selected local files are opened with a read bound. */
const NAV_FILE_MAX = 16 * 1024 * 1024, ROW_MAX = 200;
/* A real file position, or a virtual place that can only resolve to a live buffer and exact point. */
interface XrefDestination { b: EdBuffer; pt: number }
interface Xref { path: string; line: number; character: number; virtual?: () => XrefDestination | null }
/* The transport accepts only these operations and their advertised capabilities. */
interface XrefKind { method: string; cap: string; what: string }
const XREF_KINDS: Record<string, XrefKind> = {
  definition: { method: 'textDocument/definition', cap: 'definitionProvider', what: 'definitions' },
  references: { method: 'textDocument/references', cap: 'referencesProvider', what: 'references' },
  implementation: { method: 'textDocument/implementation', cap: 'implementationProvider', what: 'implementations' },
  typeDefinition: { method: 'textDocument/typeDefinition', cap: 'typeDefinitionProvider', what: 'type definitions' },
  declaration: { method: 'textDocument/declaration', cap: 'declarationProvider', what: 'declarations' },
};
/* Vectors are public, mutable facts, never path or source authority. Row bindings don't retain
   the source pin: a rendered final page must not keep the retired document or its text alive. */
const rowLocations = new WeakMap<SchemeValue[], { x: Xref; root: string }>();
const pageOrigins = new WeakMap<SchemeValue[], LanguagePin>();

/* The local absolute path a file: URI names (with no host, or localhost); null for another scheme, an SSH
   path or a malformed URI. */
function pathOf(u: string): string | null {
  if (u.length > 4096 * 12 + 'file://localhost'.length) return null;
  const text = /^file:(?:\/\/(?:localhost)?)?(\/[^?#]*)$/i.exec(u)?.[1];
  // Only literal slashes separate path segments, even when the path is decoded as raw bytes.
  if (!text || text.length > 4096 * 12 || /\/\/|%2f/i.test(text)) return null;
  let p: string | null;
  try { p = decodeURIComponent(text); }
  catch {
    const fromBytes = Ed.host.files?.pathFromBytes;
    if (!fromBytes || /%(?![0-9a-f]{2})/i.test(text) || !text.isWellFormed()) return null;
    const bytes = new Uint8Array(text.length * 3), encoder = new TextEncoder();
    let end = 0;
    for (const part of text.match(/%[0-9a-f]{2}|[^%]+/gi) ?? []) {
      if (part[0] === '%') bytes[end++] = parseInt(part.slice(1), 16);
      else { const raw = encoder.encode(part); bytes.set(raw, end); end += raw.length; }
    }
    p = fromBytes(bytes.subarray(0, end));
  }
  if (p === null) return null;
  return p.length > 4096 || p.includes('\0') || /\/\.\.?(?:\/|$)/.test(p) || H.remoteFiles?.isPath(p) ? null : p;
}
/* The offset in T of the LSP position POS, lines ending at \n, \r\n or a lone \r as position counts them: a line
   past the last is T's end, a character past its line's end that end, one between the halves of a surrogate pair
   the pair's start. */
function offsetOf(t: string, pos: { line: number; character: number }) {
  let i = 0;
  for (let l = 0; l < pos.line; l++) {
    while (i < t.length && t.charCodeAt(i) !== 10 && t.charCodeAt(i) !== 13) i++;
    if (i >= t.length) return t.length;
    i += t.charCodeAt(i) === 13 && t.charCodeAt(i + 1) === 10 ? 2 : 1;
  }
  let end = i;
  while (end < t.length && t.charCodeAt(end) !== 10 && t.charCodeAt(end) !== 13) end++;
  let p = Math.min(end, i + pos.character);
  if (p > i && isHigh(t.charCodeAt(p - 1)) && isLow(t.charCodeAt(p))) p--;
  return p;
}
/* An unserved regular file still has its rope's LF index. Supplement it with just the
   lone-CR breaks once per revision, without flattening the rope. */
type LocationIndex = { at: (line: number, character: number) => number };
const localLines = new WeakMap<EdBuffer, { ver: number; index: LocationIndex }>();
function locationIndex(b: EdBuffer): LocationIndex {
  const d = docs.get(b);
  if (d && d.checked === b.ver && d.sent === d.checked) return sentIndex(d);
  const cached = localLines.get(b);
  if (cached?.ver === b.ver) return cached.index;
  const r = b.rope, extra: { line: number; at: number }[] = [];
  let base = 0;
  for (const chunk of r.ch) {
    for (let k = chunk.indexOf('\r'); k >= 0; k = chunk.indexOf('\r', k + 1)) {
      const p = base + k + 1;
      if (r.charCodeAt(p) !== 10) extra.push({ line: r.lineOf(p) + extra.length, at: p });
    }
    base += chunk.length;
  }
  const last = r.newlines() + extra.length;
  const start = (line: number) => {
    let lo = 0, hi = extra.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (extra[mid].line < line) lo = mid + 1; else hi = mid; }
    return extra[lo]?.line === line ? extra[lo].at : r.lineStart(line - lo + 1);
  };
  const index = { at: (line: number, character: number) => {
    if (line > last) return r.length;
    const a = start(line);
    if (!character) return a;
    let z = line === last ? r.length : start(line + 1) - 1;
    if (z > a && r.charCodeAt(z) === 10 && r.charCodeAt(z - 1) === 13) z--;
    const p = Math.min(z, a + character);
    return p > a && isHigh(r.charCodeAt(p - 1)) && isLow(r.charCodeAt(p)) ? p - 1 : p;
  } };
  localLines.set(b, { ver: b.ver, index });
  return index;
}
const isCount = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
const xrefKey = (path: string, line: number, character: number) => `${path}\0${line}\0${character}`;

interface XrefAnchor {
  path: string;
  doc: WeakRef<Doc>;
  bufferId: EdBuffer['id'];
  sent: number;
  version: number;
}
interface XrefBody { h: BodyHandle; b: EdBuffer; anchor: XrefAnchor }

function xrefBody(h: BodyHandle, b: EdBuffer): XrefBody | null {
  const d = docs.get(h.view);
  if (!d || !bodyCurrent(h, d)) return null;
  return { h, b, anchor: { path: h.path, doc: new WeakRef(d), bufferId: b.id, sent: d.sent, version: h.view.ver } };
}
function xrefBodyPoint(h: BodyHandle, b: EdBuffer, p: number) {
  const source = Ed.excerptSourcePoint(h.view, p);
  if (source === null) return null;
  const pt = b === h.owner ? source : Ed.excerptPoint(b, source), q = b.restriction;
  return pt !== null && (!q || q.s <= pt && pt <= q.e) ? pt : null;
}
function xrefBodyRange(h: BodyHandle, b: EdBuffer, start: number, end = start, enclosing?: [number, number]) {
  const pt = xrefBodyPoint(h, b, start);
  if (pt === null || (end !== start && xrefBodyPoint(h, b, end) === null) ||
      (enclosing && (xrefBodyPoint(h, b, enclosing[0]) === null || xrefBodyPoint(h, b, enclosing[1]) === null))) return null;
  return pt;
}
/* Resolve against the live registry at selection. A row or history entry must not keep the
   retired document, its source text/undo history, or its original display buffer alive. */
function bindXref(a: XrefAnchor, start: number, end = start, enclosing?: [number, number]) {
  return (): XrefDestination | null => {
    const h = bodyHandles.get(a.path), d = a.doc.deref();
    if (!h || !d || h.view.ver !== a.version || d.sent !== a.sent || !bodyCurrent(h, d)) return null;
    const b = E.buffers.find(b => b.id === a.bufferId);
    if (!b) return null;
    const pt = xrefBodyRange(h, b, start, end, enclosing);
    return pt === null ? null : { b, pt };
  };
}

/* Deduplicate by position, preserving response order. Real targets keep their usual navigation rules;
   both endpoints of every virtual range (including a link's enclosing range) must map exactly. */
function decodeLocationPage(pin: LanguagePin, kind: string, raw: unknown[], start: number, end: number, seen: Set<string>, cursor: SchemeValue): SchemeValue {
  const { target, display, doc, s } = pin, body = target.body && xrefBody(target.body, target.list?.item.source ?? display);
  if (target.body && !body) return false;
  const rows: SchemeValue[][] = [], f = Ed.host.files!;
  const files = new Map<string, { label: string; access: SchemeSym; b?: EdBuffer; index?: LocationIndex }>();
  const opened = new Map<string, EdBuffer>();
  for (const b of E.buffers) if (b.file && !b.shared && !b.excerpt && !b.excerptList && !H.remoteFiles?.isPath(b.file)) opened.set(f.resolve(b.file), b);
  let foreign = 0, rejected = 0;
  const range = (r: unknown): [number, number] | null => {
    const start = startOf(r), end = r && typeof r === 'object' && 'end' in r ? r.end : undefined;
    if (!start || !end || typeof end !== 'object' || !('line' in end) || !('character' in end) ||
        !isCount(end.line) || !isCount(end.character)) return null;
    const offset = sentIndex(doc).at;
    const a = offset(start.line, start.character, true), z = offset(end.line, end.character, true);
    return a < 0 || z < a ? null : [a, z];
  };
  for (let i = start; i < end; i++) {
    const it = raw[i];
    if (!it || typeof it !== 'object') continue;
    const o = it as { uri?: unknown; range?: unknown; targetUri?: unknown; targetSelectionRange?: unknown; targetRange?: unknown };
    const link = o.targetUri !== undefined, u = link ? o.targetUri : o.uri;
    const r = link ? o.targetSelectionRange || o.targetRange : o.range, start = startOf(r);
    if (typeof u !== 'string' || !start) continue;
    const path = pathOf(u);
    if (!path) { foreign++; continue; }
    const key = xrefKey(path, start.line, start.character);
    if (seen.has(key)) continue;
    const x: Xref = { path, ...start };
    if (reservedBodyPath(path)) {
      if (!body || bodyHandles.get(path) !== body.h ||
          (link && o.targetSelectionRange !== undefined && r !== o.targetSelectionRange)) { rejected++; continue; }
      const bounds = range(r), enclosing = link && r !== o.targetRange && o.targetRange !== undefined ? range(o.targetRange) : undefined;
      if (!bounds || enclosing === null || (enclosing && (bounds[0] < enclosing[0] || bounds[1] > enclosing[1])) ||
          xrefBodyRange(body.h, body.b, bounds[0], bounds[1], enclosing) === null) { rejected++; continue; }
      x.virtual = bindXref(body.anchor, bounds[0], bounds[1], enclosing);
    }
    seen.add(key);
    let file = files.get(path);
    if (!file) {
      const inside = !x.virtual && inProject(f, path, s.root);
      const b = x.virtual ? body!.h.view : inside ? opened.get(path) : undefined;
      file = { label: oneLine(x.virtual ? body!.b.name : inside ? under(path, s.root)! : abbr(path), 300),
        access: intern(x.virtual ? 'body' : inside ? 'project' : 'external'), b,
        index: x.virtual ? sentIndex(doc) : b && locationIndex(b) };
      files.set(path, file);
    }
    let preview = '';
    if (file.b && file.index) {
      const a = file.index.at(x.line, 0), z = file.index.at(x.line, ROW_MAX + 2);
      const text = file.b.rope.slice(a, z).trim();
      preview = ownText(cut(text, ROW_MAX));
    }
    const row = [path, x.line + 1, x.character + 1, file.label, file.access, preview];
    rowLocations.set(row, { x, root: s.root });
    rows.push(row);
  }
  const page = [intern(kind), rows, cursor, foreign, rejected];
  pageOrigins.set(page, pin);
  return page;
}

/* P, which C-g quits (cancelling it when it can be), as the command loop holds every key while a command waits. */
const quittable = <T>(p: Promise<T> & { cancel?: () => void }) => Ed.jobs.waitFor(p, p.cancel ? () => { p.cancel!(); } : undefined);
// With openClose but no changes, the server can still be holding didOpen.
// Undoing back to exactly those bytes makes its positions usable again.
function checkSentText(b: EdBuffer, d: Doc | undefined) {
  if (d && !d.sync.change && d.sent !== b.ver && d.text !== b.text)
    signal('user-error', 'The buffer is not synchronized with its language server');
}
/* B's document and point as its server holds them (once flush has sent the pending change). */
function docParams(b: EdBuffer) {
  const d = docs.get(b);
  checkSentText(b, d);
  return { textDocument: { uri: d ? d.uri : fileUri(b) }, position: position(b.text, b.pt) };
}
interface ListOrigin { display: EdBuffer; item: EdListOccurrence; point: number }
function listOrigin(display: EdBuffer): ListOrigin | null {
  let item = Ed.listOccurrence(display);
  if (!item) return null;
  const q = display.restriction, offset = item.start - item.base;
  if (q) item = { ...item, lo: Math.max(item.lo, q.s + offset), hi: Math.min(item.hi, q.e + offset) };
  return { display, item, point: offset + display.pt };
}
function listSession(origin: ListOrigin) {
  const { item: { source }, point } = origin;
  return existingBody(source, point)?.s ?? (!bodyBounds(source, point) ? ofBuffer.get(source) : undefined);
}
function startHere(b: EdBuffer, interactive = false) {
  if (!b.excerptList) return bodyFor(b, true, interactive)?.s ?? start(b, interactive);
  const origin = listOrigin(b);
  if (!origin) return signal('user-error', 'Point is not in an accessible excerpt');
  return bodyFor(origin.item.source, true, interactive, origin.point)?.s ?? start(origin.item.source, interactive);
}
/* B's session once its server is ready (waiting at most timing.request; C-g quits the wait), when its
   capabilities give CAP; else a user-error that it gives no WHAT. */
async function readyFor(b: EdBuffer, cap: string, what: string, wait = quittable): Promise<Session> {
  const s = ofBuffer.get(b);
  if (!s) return signal('user-error', 'No language server for this buffer (M-x eglot starts one)');
  if (s.state !== 'running') await ready(s, wait);
  if (!(s.capabilities || {})[cap]) return signal('user-error', `${s.name} gives no ${what}`);
  return s;
}
interface ReadTarget { b: EdBuffer; body: BodyHandle | null; pt: number; valid: (checkPoint?: boolean) => boolean; list?: ListOrigin }
const documentBuffer = (t: ReadTarget) => t.body?.view ?? t.list?.item.source ?? t.b;
function readListTarget(origin: ListOrigin, create: boolean): ReadTarget {
  const { display: b, item: { source }, point } = origin, valid = Ed.captureListTarget(b), stable = Ed.captureListTarget(b, false);
  const mode = source.mode, file = source.file, fence = bodyBounds(source, point);
  const body = bodyFor(source, create, false, point);
  if (fence && !body) return signal('user-error', 'This excerpt has no attached code body');
  const doc = body?.view ?? source, s = ofBuffer.get(doc), gen = s?.gen;
  const pt = body ? Ed.excerptPoint(doc, point) : point;
  if (pt === null) return signal('user-error', 'Point is outside the logical fence body');
  return { b, body, pt, list: origin, valid: (checkPoint = true) => !!(checkPoint ? valid : stable)?.() &&
    source.mode === mode && source.file === file &&
    !!s && s.gen === gen && ofBuffer.get(doc) === s &&
    (!body || bodyHandles.get(body.path) === body && Ed.excerptPoint(doc, point) === pt && !!Ed.excerptBounds(doc)) };
}
function readTarget(b: EdBuffer, create = true): ReadTarget {
  if (b.excerptList) {
    const origin = listOrigin(b);
    if (!origin) return signal('user-error', 'Point is not in an accessible excerpt');
    return readListTarget(origin, create);
  }
  const body = bodyFor(b, create), surface = Ed.inlineSource(b) ?? b;
  const point = () => body && !surface.excerpt ? Ed.excerptPoint(body.view, surface.pt) : surface.pt;
  const pt = body && b.excerpt ? b.pt : point();
  if (pt === null || create && b.excerpt && !body) return signal('user-error', 'Point is outside the logical fence body');
  const ver = (body?.view ?? b).ver, frame = E.frame, window = E.sel, generation = Ed.inputGeneration();
  const s = body?.s ?? ofBuffer.get(b), gen = s?.gen;
  return { b, body, pt, valid: (checkPoint = true) => window === E.sel && frame === E.frame && window?.buffer === surface &&
    generation === Ed.inputGeneration() && (cur() === surface || Ed.inlineSource(cur()) === surface) &&
    (body?.view ?? b).ver === ver && s?.gen === gen && !!s && ofBuffer.get(body?.view ?? b) === s && (!checkPoint || point() === pt) &&
    (!body || !!Ed.excerptBounds(body.view) && (!surface.excerpt || !!Ed.excerptBounds(surface)) && bodyHandles.get(body.path) === body) };
}
async function askRead(t: ReadTarget, method: string, cap: string, what: string, params: Record<string, unknown> = {}, wait = quittable) {
  const b = documentBuffer(t);
  let s: Session;
  try { s = await readyFor(b, cap, what, wait); }
  catch (e) { if ((t.body || t.list) && !t.valid() && ofBuffer.has(b)) return undefined; throw e; }
  if (!t.valid()) return undefined;
  flush(b);
  const d = docs.get(b);
  if (t.body && (!d || !bodyCurrent(t.body, d))) return signal('user-error', 'The server cannot sync this unsaved fence document');
  if (!t.body) checkSentText(b, d);
  const text = d ? d.text : b.text, p = t.pt;
  if ((t.body || t.list) && !textGap(text, p)) return signal('user-error', 'Point is not an LSP text boundary');
  const sent = d?.sent;
  try {
    const res = await wait(s.conn!.request(method, { textDocument: { uri: d?.uri ?? fileUri(b) }, position: position(text, p), ...params }, { timeout: timing.request }));
    return t.valid() && docs.get(b) === d && d?.sent === sent && (!t.body || bodyCurrent(t.body, d!)) ? res : undefined;
  } catch (e) { if (!t.valid()) return undefined; throw e; }
}

/* A document read never authorizes a file open or an edit. Capture only the active occurrence's
   projection and exact source incarnation. In particular a URI, current buffer name or sent text
   alone is not evidence that a buffer was not closed and reopened. */
interface LanguagePin extends EdLanguageDocument {
  target: ReadTarget; display: EdBuffer; window: EdWindow; doc: Doc; s: Session;
}
function languageSite(b: EdBuffer, p: number) {
  const q = b.restriction;
  if (!Number.isSafeInteger(p) || p < (q?.s ?? 0) || p > (q?.e ?? b.rope.length) ||
      !textGap(b.rope, p)) return signal('args-out-of-range', 'Point is not an accessible UTF-16 gap');
  const list = b.excerptList ? listOrigin(b) : null;
  if (b.excerptList && !list) return signal('user-error', 'Point is not in an accessible excerpt');
  const source = list?.item.source ?? b.excerpt?.source ?? b;
  const physical = list ? list.item.start + p - list.item.base : b.excerpt ? Ed.excerptSourcePoint(b, p) : p;
  if (physical === null || list && (physical < list.item.lo || physical > list.item.hi))
    return signal('args-out-of-range', 'Point is outside the accessible occurrence');
  const f = b.excerpt ? Ed.excerptBounds(b) : null;
  if (b.excerpt && !f) return signal('user-error', 'This fence is unavailable');
  const body = readerAt(source, physical, f?.open), reader = body?.view ?? source;
  const pt = body ? Ed.excerptPoint(reader, physical) : physical;
  if (pt === null) return signal('user-error', 'Point is outside the logical fence body');
  return { source, physical, body, reader, pt, list };
}
function documentAt(b: EdBuffer, offset: number): LanguagePin {
  const { source, body, reader, pt, list, physical } = languageSite(b, offset);
  const doc = docs.get(reader), s = ofBuffer.get(reader), window = E.sel;
  if (!window || !doc || !s || !live(doc) || b.excerpt && !body)
    return signal('user-error', 'No open language server document for this buffer');
  const display = Ed.inlineSource(b) ?? b, frame = E.frame, generation = Ed.inputGeneration(), caret = display.pt;
  const token = Ed.excerptSourceToken(source), ver = reader.ver, displayVer = display.ver;
  const file = source.file, mode = source.mode, readerMode = reader.mode, map = display.excerptList;
  const restriction = (buffer: EdBuffer) => {
    const q = buffer.restriction, lo = q?.s, hi = q?.e;
    return () => buffer.restriction === q && q?.s === lo && q?.e === hi;
  };
  const sourceRange = restriction(source), surfaceRange = restriction(display);
  const current = () => docs.get(reader) === doc && doc.s === s && ofBuffer.get(reader) === s && live(doc) &&
    reader.ver === ver && reader.mode === readerMode && Ed.excerptSourceToken(source) === token &&
    source.file === file && source.mode === mode && !source.shared && !source.fileFormat?.binary &&
    sourceRange() && surfaceRange() && display.ver === displayVer && display.excerptList === map &&
    (!list || map?.occurrence(list.item.id)?.source === source) &&
    (!display.excerpt || !!Ed.excerptBounds(display)) &&
    (!body || bodyHandles.get(body.path) === body && Ed.excerptSourcePoint(reader, pt) === physical);
  const focused = () => E.sel === window && E.frame === frame && generation === Ed.inputGeneration() &&
    window.buffer === display && display.pt === caret;
  const valid = () => current() && focused();
  const target: ReadTarget = { b, body, pt, list: list ?? undefined, valid };
  const atOrigin = window.buffer === display;
  return { target, display, window, s, doc, current,
    async request(name) {
      if (!Object.hasOwn(XREF_KINDS, name)) return signal('user-error', 'Unknown location request kind');
      const { method, cap, what } = XREF_KINDS[name];
      if (!current() || atOrigin && !focused()) return undefined;
      if (!s.capabilities?.[cap]) return signal('user-error', `${s.name} gives no ${what}`);
      if (!body && bodyBounds(source, physical)) return signal('user-error', 'This fence has no attached language document');
      flush(reader);
      if (!current()) return undefined;
      checkSentText(reader, doc);
      const sent = doc.sent;
      if (doc.checked !== ver || !textGap(doc.text, pt)) return signal('user-error', 'Not a synchronized document position');
      const params = { textDocument: { uri: doc.uri }, position: sentIndex(doc).position(pt),
        context: name === 'references' ? { includeDeclaration: true } : undefined };
      const fresh = () => current() && (!atOrigin || focused()) && doc.sent === sent;
      try {
        const answer = await quittable(s.conn!.request(method, params, { timeout: timing.request }));
        return fresh() ? answer : undefined;
      } catch (e) { if (!fresh() && !L.isQuit(e)) return undefined; throw e; }
    },
    decode(kind, rows, start, end, seen, cursor) {
      return decodeLocationPage(this, kind, rows, start, end, seen, cursor);
    },
  };
}
async function prepareDocument(turn: () => Promise<void>) {
  const b = cur(), offset = b.pt, generation = Ed.inputGeneration();
  const { source, reader, body } = languageSite(b, offset);
  const token = Ed.excerptSourceToken(source), id = attachmentIds.get(reader), old = docs.get(reader);
  const original = () => cur() === b && b.pt === offset && Ed.inputGeneration() === generation &&
    Ed.excerptSourceToken(source) === token;
  await turn();
  if (!original() || attachmentIds.get(reader) !== id || old && docs.get(reader) !== old ||
      body && bodyHandles.get(body.path) !== body) return false;
  // Only this interactive slow path may parse a cold fence, attach a virtual document or wait for initialize.
  const t = readTarget(b), actual = documentBuffer(t), s = ofBuffer.get(actual), serial = attachmentIds.get(actual);
  if (!s) return signal('user-error', 'No language server for this buffer (M-x eglot starts one)');
  if (s.state !== 'running') await ready(s, quittable);
  const doc = docs.get(actual);
  return () => original() && t.valid() && attachmentIds.get(actual) === serial && docs.get(actual) === doc;
}
/* Ask B's server METHOD about point, PARAMS beside the document and position, when its capabilities give CAP
   (else a user-error that it gives no WHAT): its answer. Waits for the server to be ready (readyFor) and then for
   its answer, at most timing.request; C-g quits either wait, cancelling the request. The pending change is sent
   first, and SENDING (when given) is called with the session just before the request is. */
async function askAt(b: EdBuffer, method: string, cap: string, what: string, params: Record<string, unknown> = {}, sending?: (s: Session) => void): Promise<unknown> {
  const s = await readyFor(b, cap, what);
  flush(b);
  const conn = s.conn;
  if (ofBuffer.get(b) !== s || !conn || conn.closed() !== null || s.state !== 'running') return signal('lsp-error', `${label(s)}: not running`);
  if (sending) sending(s);
  return quittable(conn.request(method, { ...docParams(b), ...params }, { timeout: timing.request }));
}
/* Both paths must stay in the originating project (not a nested project). */
function inProject(f: EdHostFiles, path: string, root: string): boolean {
  if (!f.truename || reservedBodyPath(path) || under(path, root) === null || (Ed.sync?.started && H.servedPath?.(path))) return false;
  const t = f.truename(path), rt = f.truename(root);
  return !reservedBodyPath(t) && under(t, rt) !== null && projectOf(f, path) === root && projectOf(f, t) === rt;
}

function exactDestination(resolve: NonNullable<Xref['virtual']>): XrefDestination {
  return resolve() ?? signal('user-error', 'The code body location is no longer available');
}
function visitDestination({ b, pt }: XrefDestination) {
  Ed.setWindowBuffer(b);
  b.pt = pt;
  return b;
}

function resolveXref(x: Xref, root: string, chosen: boolean): XrefDestination {
  if (x.virtual) return exactDestination(x.virtual);
  const f = Ed.host.files!, where = oneLine(abbr(x.path), 200);
  if (!f.truename || (!f.readRegularDisk && !f.readRegular) || (Ed.sync?.started && H.servedPath?.(x.path)))
    return signal('user-error', `${where}: no verified local file to visit`);
  const canonical = f.truename(x.path);
  if (reservedBodyPath(x.path) || reservedBodyPath(canonical))
    return signal('user-error', 'A virtual code body URI is not a file to visit');
  const inside = inProject(f, x.path, root);
  if (!inside && !chosen) return signal('user-error', `${where}: choose this external target from the list to visit it`);
  if (!chosen && !f.exists(x.path)) return signal('user-error', `${where}: no such file`);
  const saved = navigating;
  let b: EdBuffer | null;
  navigating = true;
  try {
    b = Ed.openLocalFile(x.path, false, file => {
      const check = () => {
        if (f.truename!(file) !== canonical || reservedBodyPath(file) || reservedBodyPath(canonical) ||
            (!chosen && !inProject(f, file, root)))
          return signal('user-error', `${where}: the target changed, choose it again`);
      };
      check();
      const text = f.readRegularDisk ? f.readRegularDisk(canonical, NAV_FILE_MAX) : f.readRegular!(canonical, NAV_FILE_MAX);
      check();
      return text;
    });
  } finally { navigating = saved; }
  if (!b) return signal('user-error', `${where}: no such file`);
  if (inside && b.file && f.truename(b.file) === canonical && inProject(f, x.path, root) && inProject(f, b.file, root))
    ensure(b, false);
  else if (!ofBuffer.has(b))
    navigationOnly.add(b);
  return { b, pt: locationIndex(b).at(x.line, x.character) };
}
function visitXref(x: Xref, root: string, chosen: boolean) {
  return visitDestination(resolveXref(x, root, chosen));
}
/* M-g n must never silently open a retargeted or external path. */
function nextVisitor(root: string, resolve?: (path: string, line: number, character: number) => Xref | undefined): SchemeProcedure {
  return ([file, line, column]) => {
    const path = file as string, l = Number(line) - 1, c = Number(column) - 1;
    return visitXref(resolve?.(path, l, c) ?? { path, line: l, character: c }, root, false);
  };
}
function errorList(items: SchemeValue[]) {
  let r: SchemeValue = L.S.NIL;
  for (let i = items.length - 1; i >= 0; i--) r = L.cons(items[i], r);
  return r;
}

/* Reading a row may open a bounded regular file, but does not touch the window or history.
   The mutable vector cannot redirect the visit. Only the explicit row selection in the
   listing may cross a project boundary. */
D('%xref-location', 'ROW CHOSEN?', 'Resolve a decoded location to (BUFFER . POSITION). Recheck the project or exact live projection before opening any file.', ([row, chosen]: SchemeValue[]) => {
  const entry = Array.isArray(row) && rowLocations.get(row);
  if (!entry || typeof chosen !== 'boolean') return signal('wrong-type-argument', 'Expected a language location and selection flag');
  if (chosen) {
    const b = cur(), slots = Ed.localValue(b, 'xref--slots');
    if (b.mode !== 'xref-mode' || !Array.isArray(slots) || slots[Ed.lineNoB(b, b.pt) - 1] !== row)
      return signal('user-error', 'Choose the location in the reference list');
  }
  const { b, pt } = resolveXref(entry.x, entry.root, chosen);
  return L.cons(b, pt + 1);
});

/* Prepare an origin before changing the display. Scheme commits it only after successful
   resolution/presentation. A body history entry resolves against the live registry; unlike
   a general marker it must not outlive the fence incarnation or escape the projection. */
function historyResolver(resolve: () => XrefDestination | null): SchemeProcedure {
  return () => { const p = resolve(); return p ? L.cons(p.b, p.pt + 1) : false; };
}
D('%xref-origin', 'PAGE', 'Prepare a jump from the checked source of PAGE, or #f if stale. Calling the result records the Evil jump and gives a marker or a live body-location reader for history.', ([page]: SchemeValue[]) => {
  const pin = Array.isArray(page) && pageOrigins.get(page);
  if (!pin) return signal('wrong-type-argument', 'Expected a decoded language page');
  if (!pin.current() || !pin.target.valid()) return false;
  const { target, display, window } = pin;
  const body = target.body && xrefBody(target.body, target.list?.item.source ?? display);
  const pt = target.list ? display.pt : body ? xrefBodyPoint(body.h, display, target.pt) : target.pt;
  if ((target.body && !body) || pt === null) return false;
  const push = EvilCore.prepareJump(window, display, pt, body?.h.view);
  const resolve = body && !target.list ? historyResolver(bindXref(body.anchor, target.pt)) : null;
  return () => { push(); return resolve ?? display.marker(pt); };
});

/* Row at point in the (still native) diagnostics list. */
function rowHere() {
  const b = cur(), x = diagRows.get(b)?.get(Ed.lineNoB(b, b.pt)), root = diagLists.get(b)?.s.root;
  if (!x || !root) return signal('user-error', 'No diagnostic here');
  return { x, root, here: E.sel! };
}
/* Visit the place of the row at point in another window, selecting it; with STAY the list's window stays selected. */
function visitRow(stay: boolean) {
  const { x, root, here } = rowHere();
  const place = x.virtual ? exactDestination(x.virtual) : null;
  const others = Ed.windowList().filter(w => w !== here && w.buffer !== here.buffer);
  const there = others.find(w => !w.popup) || others[0] || Ed.splitWindow(here, 'above');
  Ed.selectWindow(there);
  try { if (place) visitDestination(place); else visitXref(x, root, true); }
  finally { if (stay && Ed.windowList().includes(here)) Ed.selectWindow(here); }
  return false;
}
/* xref-mode's own keys, outside Evil and in Emacs state (scm/emacs.scm binds RET and o there). */
L.set('xref-mode-map', new Ed.Keymap('xref-mode-map'));

/* ---- hover and signature help ---- */

/* A hover's text is cut at HOVER_MAX characters and a signature's at SIGNATURE_MAX, '…' marking the cut. */
const HOVER_MAX = 4096, SIGNATURE_MAX = 500;
const cut = (t: string, n: number) => {
  if (t.length <= n) return t;
  const k = isHigh(t.charCodeAt(n - 1)) ? n - 1 : n;
  return t.slice(0, k) + '…';
};
/* A server's text made fit for the echo area: line ends as \n, every other control character (ESC above all: a
   terminal frame draws the echo area) a blank. */
const clean = (t: string) => t.replace(/\r\n?/g, '\n').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ' ');
/* The text of a hover's contents: a MarkupContent or a MarkedString ({language, value} or a string), or a list
   of MarkedStrings. */
function markupText(c: unknown): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map(markupText).filter(Boolean).join('\n\n');
  const v = c && typeof c === 'object' ? (c as { value?: unknown }).value : undefined;
  return typeof v === 'string' ? v : '';
}
/* What the echo area shows of a hover answer: its text cut, Markdown's code fences left out, a run of blank lines
   one; '' for none. */
function hoverText(res: unknown): string {
  const c = res && typeof res === 'object' ? (res as { contents?: unknown }).contents : undefined;
  const lines = clean(cut(markupText(c), HOVER_MAX)).split('\n').filter(l => !/^\s*(```|~~~)/.test(l)).map(l => l.trimEnd());
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
/* What the echo area shows of a signature help answer: the active signature's label on one line, its active
   parameter between ‹ and ›; '' for none. A parameter's label is its [start, end) in the signature's label (UTF-16
   units), or its text, found after the label's first '('. */
function signatureText(res: unknown): string {
  const h = res && typeof res === 'object' ? res as { signatures?: unknown; activeSignature?: unknown; activeParameter?: unknown } : null;
  if (!h || !Array.isArray(h.signatures) || !h.signatures.length) return '';
  const k = isCount(h.activeSignature) && h.activeSignature < h.signatures.length ? h.activeSignature : 0;
  const sig = h.signatures[k] as { label?: unknown; parameters?: unknown; activeParameter?: unknown } | null;
  if (!sig || typeof sig !== 'object' || typeof sig.label !== 'string') return '';
  const lab = sig.label, ps = Array.isArray(sig.parameters) ? sig.parameters : [];
  const ap = sig.activeParameter !== undefined ? sig.activeParameter : h.activeParameter;
  let span: [number, number] | null = null;
  const pl = isCount(ap) && ap < ps.length && ps[ap] && typeof ps[ap] === 'object' ? (ps[ap] as { label?: unknown }).label : undefined;
  if (Array.isArray(pl) && isCount(pl[0]) && isCount(pl[1]) && pl[0] <= pl[1] && pl[1] <= lab.length) span = [pl[0], pl[1]];
  else if (typeof pl === 'string' && pl) {
    const i = lab.indexOf(pl, Math.max(0, lab.indexOf('(')));
    if (i >= 0) span = [i, i + pl.length];
  }
  const text = span ? `${lab.slice(0, span[0])}‹${lab.slice(span[0], span[1])}›${lab.slice(span[1])}` : lab;
  return cut(clean(text).replace(/\s+/g, ' ').trim(), SIGNATURE_MAX);
}

interface InteractiveRead {
  timer: ReturnType<typeof setTimeout> | null;
  cancel?: () => void;
}
/* Background reads do not own C-g. Their command hooks cancel the RPC when
   the caret, document, or selected surface changes. */
const trackRead = (a: InteractiveRead): typeof quittable => p => {
  if (p.cancel) a.cancel = () => p.cancel!();
  return p;
};
/* Keep the last ordinary-file signature between keystrokes, but never replay
   a body's signature at a different occurrence, caret or logical revision. */
let shown: { b: EdBuffer; body: BodyHandle | null; valid: () => boolean; text: string } | null = null;
interface SigAsk extends InteractiveRead { target: ReadTarget }
let sig: SigAsk | null = null;
let asked: ReadTarget | null = null;

/* Whether B is being typed in: Insert, Replace or Emacs state (any, without Evil). */
const typing = (b: EdBuffer) => !E.evil || b.evilState === 'insert' || b.evilState === 'replace' || b.evilState === 'emacs';
/* The echo area shows nothing of anyone else's: no minibuffer, prompt or search, and no message but an Evil
   state's (-- INSERT --). */
const STATE_ECHO = /^-- [A-Za-z() ]+ --$/;
const echoFree = () => !E.mini && !E.isearch && (E.prompt === null || E.prompt === undefined) &&
  (E.echo === '' || STATE_ECHO.test(E.echo) || (!!shown && E.echo === shown.text) || (!!diagShown && E.echo === diagShown.text));
function cancelSig() {
  const a = sig;
  sig = null;
  if (!a) return;
  if (a.timer) clearTimeout(a.timer);
  a.cancel?.();
}
/* B no longer uses its server: nothing more asked or shown of it. */
function forgetEldoc(b: EdBuffer) {
  if (sig && (sig.target.b === b || sig.target.body?.view === b)) cancelSig();
  if (asked && (asked.b === b || asked.body?.view === b)) asked = null;
  if (shown && (shown.b === b || shown.body?.view === b)) {
    if (shown.body && E.echo === shown.text) { E.echo = ''; Ed.scheduleRender(); }
    shown = null;
  }
}
/* The debounce of A ran out: ask for the signature at point, when point is still where A was scheduled. */
function askSignature(a: SigAsk) {
  a.timer = null;
  const { target } = a;
  if (sig !== a) return;
  const valid = () => target.valid() && typing(cur()) && !E.mini;
  if (!valid()) { sig = null; return; }
  asked = target;
  const method = 'textDocument/signatureHelp';
  askRead({ ...target, valid: () => sig === a && valid() }, method, 'signatureHelpProvider', 'signature help', {}, trackRead(a)).then(res => {
    if (sig !== a) return;
    sig = null;
    if (res === undefined || !valid() || !echoFree()) return;
    const text = signatureText(res);
    if (text) { E.echo = text; shown = { b: target.b, body: target.body, valid: target.valid, text }; }
    else if (shown) { E.echo = ''; shown = null; }
    else return;
    Ed.scheduleRender();
  }, () => { if (sig === a) sig = null; });   // cancelled, timed out, an error answer, the session lost: nothing shown
}
/* After each command: a request that point moved away from (or out of the buffer, or out of typing) is cancelled;
   while typing in a buffer whose server gives signature help, point's place, once it changed, is asked about
   after timing.eldoc with no further command, one request at a time. */
const prevPostEldoc = H.postCommand;
H.postCommand = (def, b0, failed) => {
  if (prevPostEldoc) prevPostEldoc(def, b0, failed);
  if (E.depth > 0) return;
  const b = cur(), active = !E.mini && !b.minibuf && typing(b);
  const origin = active && b.excerptList ? listOrigin(b) : null;
  const h = active ? origin ? existingBody(origin.item.source, origin.point) : existingBody(b) : null;
  const real = active ? ofBuffer.get(b) : null;
  const s = origin ? listSession(origin) : h?.s ?? (real && !inFenceBody(b) ? real : null);
  const want = s?.state === 'running' && !!s.capabilities?.signatureHelpProvider;
  if (shown && (!want || (shown.body || b.excerptList ? shown.body !== h || !shown.valid() : shown.b !== b))) shown = null;
  else if (shown && E.echo === '') E.echo = shown.text;
  if (sig && (!want || !sig.target.valid())) cancelSig();
  if (!want) { asked = null; return; }
  if (sig || asked?.valid()) return;
  const a: SigAsk = { target: readTarget(b, false), timer: null };
  a.timer = setTimeout(() => askSignature(a), timing.eldoc);
  sig = a;
};
CMD('eldoc', '', '', "Show the documentation of the identifier at point in the echo area (K where eglot-mode is on), from this buffer's language server (its hover).", async () => {
  const target = readTarget(cur());
  const res = await askRead(target, 'textDocument/hover', 'hoverProvider', 'hover documentation');
  if (res === undefined || !target.valid()) return false;
  const h = target.body, r = res && typeof res === 'object' && 'range' in res ? res.range : undefined;
  if ((h || target.list) && r !== undefined) {
    const d = docs.get(documentBuffer(target)), range = rangeOf(r);
    if (!d || (h && !bodyCurrent(h, d)) || !range) return false;
    const { at } = offsetsIn(d.text);
    const a = at(range.start.line, range.start.character, true), z = at(range.end.line, range.end.character, true);
    if (a < 0 || z < a || (h && (Ed.excerptSourcePoint(h.view, a) === null || Ed.excerptSourcePoint(h.view, z) === null))) return false;
  }
  const text = hoverText(res);
  if (!text) return signal('user-error', 'No documentation here');
  E.echo = text;
  return false;
});

/* ---- diagnostics ---- */

/* Bound retained strings and JSON structure across publishes, not just each frame. */
const DIAG_FILE_MAX = 1000, DIAG_FILES_MAX = 2000, DIAG_MESSAGE_MAX = 2000, DIAG_SOURCE_MAX = 100, DIAG_ROW_MAX = 500;
const DIAG_SESSION_UNITS = 2 * 1024 * 1024, DIAG_DATA_UNITS = 2048, DIAG_ROWS_MAX = 1000;
/* LSP's severities 1 to 4 as flymake names them: an information and a hint are both notes. */
const SEVERITY = ['', 'error', 'warning', 'note', 'note'];
/* RAW is the bounded diagnostic sent back in a code action context. */
interface Diag { line: number; character: number; endLine: number; endCharacter: number; severity: number; message: string; source: string; raw: Record<string, unknown>; units: number }
/* A buffer's diagnostics placed in its text: positions in buffer.temps that follow its edits until the next
   publish, and the counts of errors, warnings and notes. */
interface Placed { s: Session; path: string; items: { d: Diag; start: EdTempMarker; end: EdTempMarker }[]; counts: [number, number, number] }
const placed = new WeakMap<EdBuffer, Placed>();
type DiagCounts = [number, number, number];
interface BodyDiag extends Diag { readonly start: number; readonly end: number }
/* Logical endpoints belong to the sent snapshot. Project them through the current map only
   when producing source coordinates, so moving a fence needs neither new markers nor a rescan. */
interface BodyDiags {
  h: BodyHandle; doc: Doc; sent: number; revision: number;
  items: readonly BodyDiag[]; counts: DiagCounts; maxEnds: number[];
}
interface DiagBatch { items: readonly Diag[]; units: number; body?: BodyDiags }
const bodyDiagsByOwner = new WeakMap<EdBuffer, { sets: Set<BodyDiags>; counts: DiagCounts }>();
/* B is the buffer listed, or null for a project. S supplies the project's scope and navigation policy. */
interface DiagList { s: Session; b: WeakRef<EdBuffer> | null; owner: string }
const diagLists = new Map<EdBuffer, DiagList>();
/* The places of a list's rows, by line (from 1). */
const diagRows = new WeakMap<EdBuffer, Map<number, Xref>>();
const diagNextRows = new WeakMap<EdBuffer, Map<string, Xref>>();
/* The diagnostics at point in the echo area (and the buffer they are of). */
let diagShown: { b: EdBuffer; text: string } | null = null;

/* Own the string rather than retaining a slice of the incoming frame. */
const ownText = (text: string) => text.length < 13 ? text : Array.from(text).join('');
function diagnosticData(value: unknown) {
  let used = 0;
  const copy = (v: unknown, depth: number): unknown => {
    if (depth > 16 || (used += 16) > DIAG_DATA_UNITS) { used = DIAG_DATA_UNITS + 1; return; }
    if (typeof v === 'string') { used += v.length; return used <= DIAG_DATA_UNITS ? ownText(v) : undefined; }
    if (v === null || typeof v === 'boolean' || typeof v === 'number') return v;
    if (Array.isArray(v)) {
      const out = [];
      for (const x of v) {
        out.push(copy(x, depth + 1));
        if (used > DIAG_DATA_UNITS) return;
      }
      return out;
    }
    if (v && typeof v === 'object') {
      const obj = v as Record<string, unknown>, out: Record<string, unknown> = Object.create(null);
      for (const k in obj) if (Object.hasOwn(obj, k)) {
        if ((used += k.length) > DIAG_DATA_UNITS) return;
        out[k] = copy(obj[k], depth + 1);
        if (used > DIAG_DATA_UNITS) return;
      }
      return out;
    }
  };
  const data = copy(value, 0);
  return used <= DIAG_DATA_UNITS ? { data, units: used } : null;
}
/* One published diagnostic, or null when it is not one (no range, no message). */
function diagOf(it: unknown, strict = false): Diag | null {
  if (!it || typeof it !== 'object') return null;
  const o = it as { range?: { start?: { line?: unknown; character?: unknown }; end?: { line?: unknown; character?: unknown } }; severity?: unknown; message?: unknown; source?: unknown; code?: unknown; data?: unknown; tags?: unknown };
  const r = o.range, st = r && typeof r === 'object' ? r.start : undefined, en = r && typeof r === 'object' ? r.end : undefined;
  if (!st || !en || !isCount(st.line) || !isCount(st.character) || !isCount(en.line) || !isCount(en.character) || typeof o.message !== 'string') return null;
  const backwards = en.line < st.line || (en.line === st.line && en.character < st.character);
  if (strict && backwards) return null;
  const severity = o.severity === 1 || o.severity === 2 || o.severity === 3 || o.severity === 4 ? o.severity : 1;
  const message = ownText(cut(o.message, DIAG_MESSAGE_MAX));
  const code = typeof o.code === 'string' ? ownText(cut(o.code, DIAG_SOURCE_MAX)) : typeof o.code === 'number' && Number.isFinite(o.code) ? o.code : undefined;
  const rawSource = typeof o.source === 'string' ? ownText(cut(o.source, DIAG_SOURCE_MAX)) : undefined;
  const source = oneLine([rawSource, code].filter(x => x !== undefined).join(' '), DIAG_SOURCE_MAX);
  const raw: Record<string, unknown> = { message };
  if (o.severity === severity) raw.severity = severity;
  if (code !== undefined) raw.code = code;
  if (rawSource !== undefined) raw.source = rawSource;
  if (Array.isArray(o.tags) && o.tags.length <= 2 && o.tags.every(k => k === 1 || k === 2)) raw.tags = o.tags.slice();
  const data = o.data === undefined ? null : diagnosticData(o.data);
  if (data) raw.data = data.data;
  return {
    line: st.line, character: st.character, endLine: backwards ? st.line : en.line, endCharacter: backwards ? st.character : en.character,
    severity, message: clean(message).trim(), source, raw,
    units: 192 + message.length * 2 + source.length + (rawSource?.length ?? 0) + (typeof code === 'string' ? code.length : 0) + (data?.units ?? 0),
  };
}
const byPlace = (a: { line: number; character: number }, c: { line: number; character: number }) => a.line - c.line || a.character - c.character;

/* The attached buffer of S that visits PATH. */
function bufferAt(s: Session, path: string): EdBuffer | null {
  const f = Ed.host.files;
  if (!f) return null;
  for (const b of s.buffers) if (b.file && !b.shared && !H.remoteFiles?.isPath(b.file) && f.resolve(b.file) === path) return b;
  return null;
}
/* Charge real and virtual publishes against the same retention budget. */
function collectDiags<T extends Diag>(path: string, base: number, incoming: unknown[], read: (it: unknown) => T | null) {
  const items: T[] = [];
  let units = path.length + 64;
  for (let i = 0; i < DIAG_FILE_MAX && i < incoming.length; i++) {
    const x = read(incoming[i]);
    if (!x) continue;
    if (base + units + x.units > DIAG_SESSION_UNITS) break;
    units += x.units;
    items.push(x);
  }
  if (!items.length) return null;
  items.sort((a, c) => byPlace(a, c) || a.severity - c.severity);
  return { items, units };
}
function indexBodyDiags(body: BodyDiags, add: boolean) {
  const owner = body.h.owner;
  let all = bodyDiagsByOwner.get(owner);
  if (add) {
    if (!all) bodyDiagsByOwner.set(owner, all = { sets: new Set(), counts: [0, 0, 0] });
    all.sets.add(body);
    for (let i = 0; i < 3; i++) all.counts[i] += body.counts[i];
  } else if (all) {
    all.sets.delete(body);
    if (!all.sets.size) bodyDiagsByOwner.delete(owner);
    else for (let i = 0; i < 3; i++) all.counts[i] -= body.counts[i];
  }
}
function keepDiags(s: Session, path: string, next: DiagBatch | null) {
  const prev = s.diags.get(path);
  if (prev?.body) indexBodyDiags(prev.body, false);
  if (next) {
    s.diags.set(path, next);
    if (next.body) indexBodyDiags(next.body, true);
  } else s.diags.delete(path);
  s.diagUnits += (next?.units ?? 0) - (prev?.units ?? 0);
}
/* Keep the maximum end of each subtree in the sorted array's implicit median tree.
   The echo query can skip all the rows before or after point, even with overlapping ranges. */
function bodyBatch(h: BodyHandle, doc: Doc, batch: { items: BodyDiag[]; units: number }): DiagBatch {
  const counts: DiagCounts = [0, 0, 0], { items } = batch, maxEnds = new Array<number>(items.length);
  const index = (lo: number, hi: number): number => {
    if (lo === hi) return -1;
    const mid = (lo + hi) >>> 1, item = items[mid];
    counts[Math.min(item.severity, 3) - 1]++;
    return maxEnds[mid] = Math.max(item.end, index(lo, mid), index(mid + 1, hi));
  };
  index(0, items.length);
  return { ...batch, body: { h, doc, items, sent: doc.sent, revision: h.view.ver, counts, maxEnds } };
}
/* Exact version for a body; an unversioned publish cannot identify a snapshot once didChange was sent.
   An unsent logical edit makes even a publish naming the last-sent version stale. Real files keep
   their existing marker-following behavior and can receive diagnostics while not visited. */
function published(s: Session, params: unknown) {
  if (!params || typeof params !== 'object') return;
  const { uri: u, diagnostics, version } = params as { uri?: unknown; diagnostics?: unknown; version?: unknown };
  const path = typeof u === 'string' ? pathOf(u) : null;
  if (!path || !Array.isArray(diagnostics)) return;
  const h = bodyHandles.get(path);
  if (!h && reservedBodyPath(path)) return;
  const previous = s.diags.get(path);
  if (!previous && s.diags.size >= DIAG_FILES_MAX) return;
  const base = s.diagUnits - (previous?.units ?? 0);
  if (h) {
    const d = docs.get(h.view);
    if (h.s !== s || !d || (version === undefined ? d.sent !== d.opened : version !== d.sent) || !bodyCurrent(h, d)) return;
    let at: ((line: number, character: number, strict: boolean) => number) | undefined;
    const batch = collectDiags(h.path, base, diagnostics, it => {
      const x = diagOf(it, true);
      if (!x) return null;
      at ??= offsetsIn(d.text).at;
      const start = at(x.line, x.character, true), end = at(x.endLine, x.endCharacter, true);
      if (start < 0 || end < start || Ed.excerptSourcePoint(h.view, start) === null || Ed.excerptSourcePoint(h.view, end) === null) return null;
      return Object.assign(x, { start, end });
    });
    keepDiags(s, h.path, batch && bodyBatch(h, d, batch));
    if (previous || batch) diagsChanged(s, h.owner);
    return;
  }
  const b = bufferAt(s, path), d = b ? docs.get(b) : undefined;
  if (d && isCount(version) && version < d.sent) return;
  const next = collectDiags(path, base, diagnostics, diagOf);
  keepDiags(s, next ? ownText(path) : path, next);
  if (b) place(s, b);
  diagsChanged(s);
}
/* The offsets in T of LSP positions, as offsetOf finds them, over an index of T's line starts made once. */
interface SentLineIndex {
  at(line: number, character: number, strict?: boolean): number;
  lines: number;
  position(offset: number): LspPos;
}
function offsetsIn(t: string): SentLineIndex {
  const starts = [0];
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if (c === 10 || (c === 13 && t.charCodeAt(i + 1) !== 10)) starts.push(i + 1);
  }
  const at = (line: number, character: number, strict = false) => {
    if (line >= starts.length) return strict ? -1 : t.length;
    const i = starts[line];
    let end = line + 1 < starts.length ? starts[line + 1] - 1 : t.length;
    if (end > i && t.charCodeAt(end) === 10 && t.charCodeAt(end - 1) === 13) end--;
    if (strict && character > end - i) return -1;
    const p = Math.min(end, i + character);
    return p > i && isHigh(t.charCodeAt(p - 1)) && isLow(t.charCodeAt(p)) ? (strict ? -1 : p - 1) : p;
  };
  const position = (offset: number) => {
    let lo = 0, hi = starts.length;
    while (lo + 1 < hi) {
      const m = (lo + hi) >>> 1;
      if (starts[m] <= offset) lo = m; else hi = m;
    }
    return { line: lo, character: offset - starts[lo] };
  };
  return { at, lines: starts.length, position };
}
const sentIndexes = new WeakMap<Doc, { sent: number; index: SentLineIndex }>();
function sentIndex(d: Doc) {
  const saved = sentIndexes.get(d);
  if (saved?.sent === d.sent) return saved.index;
  const index = offsetsIn(d.text);
  sentIndexes.set(d, { sent: d.sent, index });
  return index;
}
/* B's diagnostics from S placed in its text. They are of the text the server holds (its document's, else the
   buffer's own): an edit not yet sent (one change, from the common prefix and suffix) moves those after it. */
function place(s: Session, b: EdBuffer) {
  unplace(b);
  const f = Ed.host.files;
  if (!f || !b.file || H.remoteFiles?.isPath(b.file)) return;
  const path = f.resolve(b.file), batch = s.diags.get(path);
  if (!batch || batch.body || reservedBodyPath(path)) return;
  const { items: list } = batch;
  const d = docs.get(b), base = d && d.s === s && live(d) ? d.text : b.text, now = b.text;
  const { at } = offsetsIn(base);
  let pre = 0, suf = 0;
  if (now !== base) {
    const n = Math.min(base.length, now.length);
    while (pre < n && base.charCodeAt(pre) === now.charCodeAt(pre)) pre++;
    while (suf < n - pre && base.charCodeAt(base.length - 1 - suf) === now.charCodeAt(now.length - 1 - suf)) suf++;
  }
  /* P in BASE where it is in NOW: before the change kept, after it moved by its length, inside it its start (an end
     its end); at the place of an insertion a start goes after the text inserted and an end stays before it. */
  const cutEnd = base.length - suf, delta = now.length - base.length;
  const moved = (p: number, end: boolean) => {
    if (now === base || p < pre) return p;
    if (p > cutEnd || (p === cutEnd && (p > pre || !end))) return p + delta;
    if (p === pre) return p;
    return end ? now.length - suf : pre;
  };
  const counts: [number, number, number] = [0, 0, 0];
  const items = list.map(x => {
    const start = { pos: moved(at(x.line, x.character), false) }, end = { pos: Math.max(start.pos, moved(at(x.endLine, x.endCharacter), true)) };
    b.temps.add(start); b.temps.add(end);
    counts[Math.min(x.severity, 3) - 1]++;
    return { d: x, start, end };
  });
  placed.set(b, { s, path, items, counts });
}
function unplace(b: EdBuffer) {
  const p = placed.get(b);
  if (!p) return;
  for (const it of p.items) { b.temps.delete(it.start); b.temps.delete(it.end); }
  placed.delete(b);
}
function liveBodyDiags(body: BodyDiags) {
  const { h, doc } = body;
  return bodyHandles.get(h.path) === h && docs.get(h.view) === doc && doc.sent === body.sent &&
    h.view.ver === body.revision && live(doc) && !!Ed.excerptBounds(h.view);
}
function diagnosticsAtBody(b: EdBuffer) {
  const owner = b.excerpt ? b.excerpt.source : b;
  if (!owner || !bodyDiagsByOwner.has(owner)) return null;
  const h = bodyFor(b, false), body = h?.s.diags.get(h.path)?.body;
  return body && liveBodyDiags(body) ? body : null;
}
/* Called after the canonical projection updates, or after forgetting its Doc on close.
   Relocation keeps the logical data; lists redraw with the live coordinates. */
function bodyDiagnosticsChanged(h: BodyHandle) {
  const body = h.s.diags.get(h.path)?.body;
  if (!body || body.h !== h) return;
  const { doc } = body, { view } = h;
  // Physical prefix changes can advance the projection revision without changing what the server sees.
  if (docs.get(view) === doc && doc.sent === body.sent && body.revision !== view.ver &&
      view.rope.length === doc.text.length && view.text === doc.text)
    body.revision = doc.checked = view.ver;
  if (!liveBodyDiags(body)) keepDiags(h.s, h.path, null);
  diagsChanged(h.s, h.owner);
}
/* S's server ended or was shut down: what it published is forgotten (a server started again publishes afresh). */
function dropDiags(s: Session) {
  for (const { body } of s.diags.values()) if (body) {
    indexBodyDiags(body, false);
    diagDirtyOwners.add(body.h.owner);
  }
  s.diags.clear();
  s.diagUnits = 0;
  for (const b of s.buffers) if (placed.get(b)?.s === s) unplace(b);
  diagsChanged(s);
}

/* The mode line's counts of B's diagnostics: E errors, W warnings, N notes, those with none left out. */
function countText(b: EdBuffer) {
  const real = placed.get(b)?.counts;
  const body = b.excerpt ? diagnosticsAtBody(b)?.counts : bodyDiagsByOwner.get(b)?.counts;
  if (!real && !body) return '';
  let text = '';
  for (let i = 0; i < 3; i++) {
    const n = (real?.[i] ?? 0) + (body?.[i] ?? 0);
    if (n) text += `${text ? ' ' : ''}${'EWN'[i]}${n}`;
  }
  return text;
}
const prevLookDiag = H.look;
H.look = (b, w) => {
  const o: EdLook = prevLookDiag ? prevLookDiag(b, w) : {};
  const t = countText(b);
  if (t) o.extra = (o.extra ? o.extra + ' ' : '') + t;
  return o;
};

/* What the echo area shows of B's diagnostics at point: each whose range holds point (an empty range the
   characters beside it), errors first, `SEVERITY: MESSAGE (SOURCE)` on lines of their own; '' for none. */
const diagContains = (start: number, end: number, pt: number) => start === end ? start - 1 <= pt && pt <= start : start <= pt && pt < end;
function bodyDiagHits(body: BodyDiags, pt: number, add: (d: Diag) => void, lo = 0, hi = body.items.length) {
  if (lo === hi) return;
  const mid = (lo + hi) >>> 1, item = body.items[mid];
  if (body.maxEnds[mid] < pt) return;
  bodyDiagHits(body, pt, add, lo, mid);
  if (item.start > pt + 1) return;
  if (diagContains(item.start, item.end, pt)) add(item);
  bodyDiagHits(body, pt, add, mid + 1, hi);
}
function diagText(b: EdBuffer) {
  const origin = b.excerptList ? listOrigin(b) : null;
  const owner = origin?.item.source ?? b, pt = origin?.point ?? b.pt;
  const h = origin ? existingBody(owner, pt) : null;
  const candidate = h?.s.diags.get(h.path)?.body;
  const body = origin ? candidate && liveBodyDiags(candidate) ? candidate : null : diagnosticsAtBody(b);
  const p = placed.get(owner);
  if (!p && !body) return '';
  let hits: Diag[] | undefined;
  for (const it of p?.items ?? []) if (diagContains(it.start.pos, it.end.pos, pt)) (hits ??= []).push(it.d);
  if (body) {
    const point = b.excerpt ? b.pt : Ed.excerptPoint(body.h.view, pt);
    if (point !== null) bodyDiagHits(body, point, it => (hits ??= []).push(it));
  }
  if (!hits) return '';
  hits.sort((a, c) => a.severity - c.severity);
  return cut(hits.map(d => `${SEVERITY[d.severity]}: ${d.message}${d.source ? ` (${d.source})` : ''}`).join('\n'), HOVER_MAX);
}
/* Show B's diagnostics at point in the echo area when it holds nothing of anyone else's and no signature of B's
   is shown (a signature while typing comes first); a message of them shown before is cleared when point left
   them. Never in *Messages*. */
function showDiagAt(b: EdBuffer) {
  if (diagShown && diagShown.b !== b) {
    if (E.echo === diagShown.text) E.echo = '';
    diagShown = null;
  }
  if (shown && shown.b === b) return;
  const text = diagText(b);
  if (!text) {
    if (diagShown && E.echo === diagShown.text) E.echo = '';
    diagShown = null;
    return;
  }
  if (diagShown && E.echo === diagShown.text && diagShown.text === text) return;
  if (!echoFree()) return;
  E.echo = text; diagShown = { b, text };
}
const prevPostDiag = H.postCommand;
H.postCommand = (def, b0, failed) => {
  if (prevPostDiag) prevPostDiag(def, b0, failed);
  if (E.depth > 0 || E.mini) return;
  showDiagAt(cur());
};

/* The public diagnostics view uses coordinates of B, not the analysis document's URI. */
function diagnosticsOf(b: EdBuffer) {
  const out: { start: number; end: number; severity: number; message: string; source: string }[] = [];
  if (b.excerptList) {
    const q = b.restriction, cache = new Map<EdBuffer, typeof out>();
    b.excerptList.spans(q?.s ?? 0, q?.e ?? b.rope.length, (source, at, base, n) => {
      if (!source) return;
      let ds = cache.get(source);
      if (!ds) cache.set(source, ds = diagnosticsOf(source));
      for (const d of ds) {
        const s = Math.max(at, d.start), e = Math.min(at + n, d.end);
        if (s < e || d.start === d.end && s === e) out.push({ ...d, start: base + s - at, end: base + e - at });
      }
    });
    return out;
  }
  const add = ({ severity, message, source }: Diag, start: number, end: number) => out.push({ start, end, severity, message, source });
  for (const it of placed.get(b)?.items ?? []) add(it.d, it.start.pos, it.end.pos);
  if (b.excerpt) {
    for (const d of diagnosticsAtBody(b)?.items ?? []) add(d, d.start, d.end);
  } else {
    const bodies = bodyDiagsByOwner.get(b)?.sets;
    if (!bodies) return out;
    for (const body of bodies) {
      if (!liveBodyDiags(body)) continue;
      const { view } = body.h, bounds = Ed.excerptBounds(view)!;
      if (bounds.start === bounds.close) continue;
      for (const d of body.items) {
        const start = Ed.excerptSourcePoint(view, d.start), end = Ed.excerptSourcePoint(view, d.end);
        if (start !== null && end !== null) add(d, start, end);
      }
    }
    out.sort((a, c) => a.start - c.start || a.severity - c.severity);
  }
  return out;
}

interface DiagRow { x: Xref; d: Diag }
/* The rows of PATH's real-file diagnostics, following markers in an attached visitor. */
function realDiagRows(s: Session, path: string, batch: DiagBatch, out: DiagRow[]) {
  const b = bufferAt(s, path), p = b && placed.get(b);
  if (b && p && p.s === s && p.path === path) {
    for (const it of p.items) {
      const pos = Math.min(it.start.pos, b.rope.length), n = Ed.lineNoB(b, pos);
      out.push({ x: { path, line: n - 1, character: pos - Ed.lineStartB(b, n) }, d: it.d });
    }
  } else for (const d of batch.items) out.push({ x: { path, line: d.line, character: d.character }, d });
}
function bodyDiagRows(body: BodyDiags, b: EdBuffer, out: DiagRow[]) {
  const { h } = body;
  const bounds = Ed.excerptBounds(h.view);
  if (!bounds || !liveBodyDiags(body) || b.excerpt && bodyFor(b, false) !== h) return;
  const snapshot = new WeakRef(body), target = new WeakRef(b), { path } = h;
  for (const d of body.items) {
    // Identify an adjacent empty occurrence by its opener in the source list,
    // but never use that label (or its closer) as the destination.
    const { start } = d, pos = b.excerpt ? start : bounds.start === bounds.close
      ? bounds.openToken : Ed.excerptSourcePoint(h.view, start);
    if (pos === null) continue;
    const line = Ed.lineNoB(b, pos);
    const virtual = () => {
      const snap = snapshot.deref();
      let b = target.deref();
      if (!snap || !b) return null;
      const { h, doc } = snap;
      if (h.s.diags.get(path)?.body !== snap || !bodyCurrent(h, doc) || !E.buffers.includes(b) ||
          b.excerpt && bodyFor(b, false) !== h) return null;
      const f = Ed.excerptBounds(h.view)!;
      if (!b.excerpt && f.start === f.close) {
        b = E.buffers.find(view => view.excerpt?.source === h.owner && Ed.excerptBounds(view)?.open === f.open);
        if (!b) return null;
      }
      const pt = b.excerpt ? start : Ed.excerptSourcePoint(h.view, start), q = b.restriction;
      return pt !== null && (!q || pt >= q.s && pt <= q.e) ? { b, pt } : null;
    };
    out.push({ x: { path, line: line - 1, character: pos - Ed.lineStartB(b, line), virtual }, d });
  }
}
/* Group by displayed file, not analysis URI. Multiple occurrences in a note share the same heading. */
function diagGroups(dl: DiagList, b: EdBuffer | null) {
  const f = Ed.host.files!, { s } = dl;
  const groups = new Map<string, { real?: DiagBatch; bodies?: BodyDiags[] }>();
  const groupOf = (path: string) => {
    let g = groups.get(path);
    if (!g) groups.set(path, g = {});
    return g;
  };
  const addBody = (body: BodyDiags) => {
    if (!liveBodyDiags(body)) return;
    const g = groupOf(f.resolve(body.h.owner.file!));
    (g.bodies ??= []).push(body);
  };
  const addReal = (path: string, batch: DiagBatch) => {
    if (!reservedBodyPath(path)) groupOf(path).real = batch;
  };
  if (!dl.b) {
    for (const [path, batch] of s.diags) {
      if (batch.body) addBody(batch.body);
      else addReal(path, batch);
    }
  } else if (b?.excerpt) {
    const body = diagnosticsAtBody(b);
    if (body) addBody(body);
  } else if (b) {
    if (b.file && ofBuffer.get(b) === s) {
      const path = f.resolve(b.file), batch = s.diags.get(path);
      if (batch && !batch.body) addReal(path, batch);
    }
    for (const body of bodyDiagsByOwner.get(b)?.sets ?? []) addBody(body);
  }
  return groups;
}
/* Draw LB one line per diagnostic; also prepare its safe next-error visits. */
function drawDiags(lb: EdBuffer, dl: DiagList, b: EdBuffer | null) {
  const { s } = dl, f = Ed.host.files!, groups = diagGroups(dl, b);
  const out: string[] = [], rows = new Map<number, Xref>(), nextRows = new Map<string, Xref>(), errors: SchemeValue[] = [];
  all: for (const path of [...groups.keys()].sort()) {
    const g = groups.get(path)!, rs: DiagRow[] = [];
    if (g.real) realDiagRows(s, path, g.real, rs);
    for (const body of g.bodies ?? []) bodyDiagRows(body, b ?? body.h.owner, rs);
    if (!rs.length) continue;
    rs.sort((a, c) => byPlace(a.x, c.x) || a.d.severity - c.d.severity);
    const inside = inProject(f, path, s.root);
    out.push(oneLine(b?.excerpt ? b.name : inside ? under(path, s.root)! : abbr(path) + ' [outside project]', 300));
    const w = Math.max(...rs.map(r => `${r.x.line + 1}:${r.x.character + 1}`.length));
    for (const { x, d } of rs) {
      if (rows.size >= DIAG_ROWS_MAX) { out.push(`Additional diagnostics not shown (limit ${DIAG_ROWS_MAX})`); break all; }
      const msg = cut(d.message.replace(/\s*\n\s*/g, ' '), DIAG_ROW_MAX), sev = SEVERITY[d.severity];
      out.push(`  ${`${x.line + 1}:${x.character + 1}`.padEnd(w)}  ${sev.padEnd(7)}  ${msg}${d.source ? `  (${d.source})` : ''}`);
      rows.set(out.length, x);
      if (x.virtual) {
        /* These positions are stable under relocation; the visitor uses the live map, never the URI as a file. */
        nextRows.set(xrefKey(x.path, d.line, d.character), x);
        errors.push(L.list(x.path, d.line + 1, d.character + 1, `${sev}: ${msg}`, intern('utf-16')));
      } else if (inside) errors.push(L.list(x.path, x.line + 1, x.character + 1, `${sev}: ${msg}`, intern('utf-16')));
    }
  }
  if (!rows.size) out.push(s.state === 'stopping' || s.state === 'stopped' ? `No diagnostics: ${label(s)} was shut down` : 'No diagnostics');
  const line = Ed.lineNoB(lb, lb.pt);
  lb.readOnly = false; lb.text = out.join('\n') + '\n'; lb.readOnly = true; lb.modified = false;
  lb.mode = 'flymake-diagnostics-buffer-mode'; lb.evilState = 'motion'; Ed.clearUndo(lb); Ed.clearEditLog(lb);
  lb.pt = Ed.lineStartB(lb, Math.min(line, Ed.lineCountB(lb)));
  for (const w of Ed.windowList()) if (w.buffer === lb && w !== E.sel) w.pt = lb.pt;
  diagRows.set(lb, rows);
  diagNextRows.set(lb, nextRows);
  return { errors: errorList(errors), count: rows.size };
}
/* The sessions whose diagnostics changed since the lists were last drawn, and the timer that draws them. */
const diagDirty = new Set<Session>();
const diagDirtyOwners = new Set<EdBuffer>();
let diagTimer: ReturnType<typeof setTimeout> | null = null;
/* S's diagnostics changed: the mode line drawn again, the echo area's diagnostics at point, and S's lists after
   timing.diagnostics, each list's error list replaced when it is still the list's (the place kept). */
function diagsChanged(s: Session, owner?: EdBuffer) {
  Ed.scheduleRender();
  if (owner) diagDirtyOwners.add(owner);
  const b = cur();
  const origin = b.excerptList ? listOrigin(b) : null;
  if (E.depth === 0 && !E.mini && (ofBuffer.get(b) === s || origin && listSession(origin) === s || diagShown?.b === b ||
      diagDirtyOwners.has(origin?.item.source ?? b.excerpt?.source ?? b))) showDiagAt(b);
  diagDirty.add(s);
  if (diagTimer) return;
  diagTimer = setTimeout(() => {
    diagTimer = null;
    const dirty = new Set(diagDirty), owners = new Set(diagDirtyOwners);
    diagDirty.clear(); diagDirtyOwners.clear();
    for (const [lb, dl] of diagLists) {
      if (!E.buffers.includes(lb) || lb.mode !== 'flymake-diagnostics-buffer-mode') { diagLists.delete(lb); continue; }
      const b = dl.b?.deref();
      if (!dirty.has(dl.s) && (!b || !owners.has(b.excerpt?.source ?? b))) continue;
      const errors = drawDiags(lb, dl, b && E.buffers.includes(b) ? b : null);
      try { L.call('next-error-replace-list!', [dl.owner, errors.errors]); } catch (e) { Ed.reportError(e); }
    }
    Ed.scheduleRender();
  }, timing.diagnostics);
}
/* List the current buffer's diagnostics (of its file, or with PROJECT of every file its server published for)
   in a buffer of their own, shown and selected in another window, point on the first row; the rows become the
   error list. */
function showDiags(project: boolean) {
  const surface = E.sel?.buffer ?? cur(), origin = surface.excerptList ? listOrigin(surface) : null;
  const b = origin?.item.source ?? surface, real = ofBuffer.get(b), here = bodyFor(b, false)?.s;
  let s = origin ? listSession(origin) : project ? here ?? real : real ?? here;
  if (!s && !b.excerpt) for (const h of bodyHandles.values()) if (h.owner === b) {
    if (project && s && h.s !== s) return signal('user-error', 'Move point into a fence to choose its language server');
    s = h.s;
    if (!project) break;
  }
  if (!s) return signal('user-error', 'No language server for this buffer (M-x eglot starts one)');
  const name = project ? `*Flymake diagnostics for project ${abbr(s.root)}*` : `*Flymake diagnostics for ${b.name}*`;
  const lb = Ed.getBufferCreate(name), dl: DiagList = { s, b: project ? null : new WeakRef(b), owner: name };
  diagLists.set(lb, dl);
  lb.pt = 0;
  const { errors, count } = drawDiags(lb, dl, project ? null : b);
  L.call('next-error-set-list!', [errors, dl.owner, nextVisitor(s.root, (path, line, col) => diagNextRows.get(lb)?.get(xrefKey(path, line, col)))]);
  const w = Ed.popToBuffer(lb, true);
  lb.pt = count ? Ed.lineStartB(lb, 2) : 0; w.start = 0;
  Ed.message(`${count} diagnostic${count === 1 ? '' : 's'}`);
  return false;
}
CMD('flymake-show-buffer-diagnostics', '', '', "List this buffer's diagnostics from its language server in *Flymake diagnostics for NAME*, kept up to date as the server publishes: RET visits one, o shows it, M-g n and M-g p step through them.", () => showDiags(false));
CMD('flymake-show-project-diagnostics', '', '', "List the diagnostics of every file this buffer's language server published for, by file, kept up to date: RET visits one, o shows it, M-g n and M-g p step through them.", () => showDiags(true));
CMD('flymake-goto-diagnostic', '', '', 'Visit the place of the diagnostic on the row at point in another window and select it (RET).', () => visitRow(false));
CMD('flymake-show-diagnostic', '', '', 'Show the place of the diagnostic on the row at point in another window, staying in the list (o).', () => visitRow(true));
Ed.MODE_NAMES['flymake-diagnostics-buffer-mode'] = 'Flymake diagnostics';
Ed.modeParents.set('flymake-diagnostics-buffer-mode', 'special-mode');
L.set('flymake-diagnostics-buffer-mode-map', new Ed.Keymap('flymake-diagnostics-buffer-mode-map'));

/* ---- workspace edits and rename ---- */

/* A workspace edit changes at most EDIT_FILES_MAX files and makes at most EDIT_EDITS_MAX text edits. */
const EDIT_FILES_MAX = 1000, EDIT_EDITS_MAX = 100_000;
/* One file's part of a workspace edit: its absolute path, the version the server says the edits are of (null:
   none given), and the edits, each a range of the text it was made against (from 0, UTF-16 units) and its new
   text, in the server's order. */
interface FileEdit { path: string; version: number | null; edits: { start: { line: number; character: number }; end: { line: number; character: number }; text: string }[] }
/* Why an edit is not applied: a refusal says it and nothing has changed. */
const refuse = (why: string): never => signal('user-error', `The server's edit is not applied: ${why}`) as never;
const hasUnsupportedEditMetadata = (e: unknown) =>
  !!e && typeof e === 'object' && ('annotationId' in e || 'snippet' in e);

/* The files of a WorkspaceEdit, as documentChanges (preferred when both are given) or changes give them. A
   resource operation (creating, renaming or deleting a file: never offered), a document that is no file, one
   named twice, a malformed edit and an edit past the bounds refuse the whole edit. */
function fileEdits(edit: unknown, nm: (p: string) => string, onlyPath?: string): FileEdit[] {
  if (edit === null || edit === undefined) return [];
  if (typeof edit !== 'object') return refuse('it is not a workspace edit');
  const o = edit as { documentChanges?: unknown; changes?: unknown };
  if (onlyPath && (Array.isArray(edit) || o.documentChanges !== undefined &&
      (!Array.isArray(o.documentChanges) || o.changes !== undefined) ||
      o.changes !== undefined && (!o.changes || typeof o.changes !== 'object' || Array.isArray(o.changes))))
    return refuse('malformed or ambiguous workspace edit for this excerpt');
  const parts: { uri: unknown; version: unknown; edits: unknown }[] = [];
  if (Array.isArray(o.documentChanges)) {
    for (const dc of o.documentChanges) {
      if (!dc || typeof dc !== 'object') return refuse('a document change is malformed');
      const c = dc as { kind?: unknown; textDocument?: { uri?: unknown; version?: unknown }; edits?: unknown };
      if (c.kind !== undefined) return refuse(`it would ${typeof c.kind === 'string' ? clean(c.kind.slice(0, 20)).replace(/\n/g, ' ') : 'change'} a file, which is not done here`);
      if (!c.textDocument || typeof c.textDocument !== 'object') return refuse('a document change names no document');
      parts.push({ uri: c.textDocument.uri, version: c.textDocument.version, edits: c.edits });
    }
  } else if (o.changes && typeof o.changes === 'object') {
    for (const [u, es] of Object.entries(o.changes as Record<string, unknown>)) parts.push({ uri: u, version: null, edits: es });
  }
  if (parts.length > EDIT_FILES_MAX) return refuse(`it changes ${parts.length} files, more than ${EDIT_FILES_MAX}`);
  const out: FileEdit[] = [], seen = new Set<string>();
  let n = 0;
  for (const p of parts) {
    const path = typeof p.uri === 'string' ? pathOf(p.uri) : null;
    if (!path) return refuse(`${typeof p.uri === 'string' ? cut(clean(p.uri), 200) : 'a document'} is not a file`);
    if (onlyPath ? path !== onlyPath : reservedBodyPath(path))
      return refuse(onlyPath ? `it targets another document (${nm(path)}). Run a project-wide rename from an actual code file`
                             : 'a fence document cannot be edited from another document');
    if (seen.has(path)) return refuse(`it names ${nm(path)} twice`);
    seen.add(path);
    if (p.version === undefined) return refuse(`the version of ${nm(path)} is missing`);
    if (p.version !== null && !Number.isSafeInteger(p.version)) return refuse(`the version of ${nm(path)} is not a number`);
    if (!Array.isArray(p.edits)) return refuse(`its edits of ${nm(path)} are not a list`);
    if ((n += p.edits.length) > EDIT_EDITS_MAX) return refuse(`it makes more than ${EDIT_EDITS_MAX} edits`);
    if (onlyPath && n > 2048) return refuse('too many edits to this excerpt');
    const edits: FileEdit['edits'] = [];
    for (const e of p.edits) {
      if (onlyPath && hasUnsupportedEditMetadata(e))
        return refuse('annotated or interactive workspace text edits are not supported in this excerpt');
      const r = e && typeof e === 'object' ? (e as { range?: { start?: { line?: unknown; character?: unknown }; end?: { line?: unknown; character?: unknown } } }).range : undefined;
      const text = e && typeof e === 'object' ? (e as { newText?: unknown }).newText : undefined;
      const st = r && typeof r === 'object' ? r.start : undefined, en = r && typeof r === 'object' ? r.end : undefined;
      if (!st || !en || !isCount(st.line) || !isCount(st.character) || !isCount(en.line) || !isCount(en.character) || typeof text !== 'string') return refuse(`an edit of ${nm(path)} is malformed`);
      edits.push({ start: { line: st.line, character: st.character }, end: { line: en.line, character: en.character }, text });
    }
    out.push({ path, version: p.version as number | null, edits });
  }
  return out;
}

function addTrimmedOp(ops: EdEditOp[], at: number, old: string, text: string) {
  const n = Math.min(old.length, text.length);
  let pre = 0; while (pre < n && old.charCodeAt(pre) === text.charCodeAt(pre)) pre++;
  if (pre && (!textGap(old, pre) || !textGap(text, pre))) pre--;
  let suf = 0; while (suf < n - pre && old.charCodeAt(old.length - 1 - suf) === text.charCodeAt(text.length - 1 - suf)) suf++;
  if (suf && (!textGap(old, old.length - suf) || !textGap(text, text.length - suf))) suf--;
  if (pre + suf !== old.length || pre + suf !== text.length)
    ops.push([at + pre, old.length - pre - suf, text.slice(pre, text.length - suf)]);
}

function formattingRows(text: string) {
  const rows: string[] = [], starts: number[] = [];
  let p = 0;
  for (const m of text.matchAll(/\r\n|[\r\n]/g)) {
    starts.push(p); rows.push(text.slice(p, m.index));
    p = m.index + m[0].length;
  }
  if (p < text.length) { starts.push(p); rows.push(text.slice(p)); }
  starts.push(text.length);
  return { rows, starts, end: (i: number) => starts[i] + rows[i].length };
}

/* Find the untouched rows before assigning endings, so neither their actual
   endings nor their code and Markdown prefixes go through a splice. */
function addFormattingOps(ops: EdEditOp[], at: number, old: string, text: string, eol: string) {
  const a = formattingRows(old), b = formattingRows(text);
  const hunks = globalThis.Rope.lineHunks(a.rows, b.rows);
  if (!hunks) return 'too many differing rows to match the unchanged fence code';
  for (let [i, i1, j, j1] of hunks) {
    let start = a.starts[i], replacement = '';
    // A matched final row can gain or lose an ending. Include just that
    // ending with the adjacent hunk, not any of the row's matched content.
    if (i && j) {
      const ae = a.end(i - 1), be = b.end(j - 1);
      if (ae === start && be < b.starts[j]) replacement = eol;
      if (ae < start && be === b.starts[j]) start = ae;
    }
    // Pair changed complete rows here. Besides retaining their own EOLs,
    // this keeps each row's surviving physical prefix outside the splice.
    while (i < i1 && j < j1 && a.end(i) < a.starts[i + 1] && b.end(j) < b.starts[j + 1]) {
      addTrimmedOp(ops, at + start, a.rows[i], b.rows[j]);
      start = a.starts[++i];
      j++;
    }
    for (let k = j; k < j1; k++) {
      replacement += b.rows[k];
      if (b.end(k) < b.starts[k + 1]) replacement += eol;
    }
    addTrimmedOp(ops, at + start, old.slice(start, a.starts[i1]), replacement);
  }
  // When the matched row is last on both sides, there is no adjacent hunk
  // to carry the insertion or deletion of its ending.
  const last = hunks.at(-1), n = a.rows.length, m = b.rows.length;
  if (n > (last?.[1] ?? 0) && m > (last?.[3] ?? 0)) {
    const end = a.end(n - 1), ended = b.end(m - 1) < text.length;
    if ((end < old.length) !== ended) ops.push([at + end, old.length - end, ended ? eol : '']);
  }
}

/* Validate against real line ends, rejecting out-of-bounds and surrogate-interior positions rather than
   translating them to a different edit. Trim only unchanged, whole characters and keep insertion order. */
function opsOf(t: string, fe: FileEdit, nm: (p: string) => string, bounds?: readonly [number, number], formatEol?: string,
    checkRange?: (s: number, e: number) => void): EdEditOp[] | string {
  const { at, lines } = offsetsIn(t);
  const es: { s: number; e: number; text: string; i: number }[] = [];
  let newUnits = 0;
  for (const [i, x] of fe.edits.entries()) {
    if (x.start.line >= lines || x.end.line >= lines) return `an edit of ${nm(fe.path)} is past its last line, ${lines}`;
    if (byPlace(x.end, x.start) < 0) return `an edit of ${nm(fe.path)} ends before it starts`;
    const s = at(x.start.line, x.start.character, true), e = at(x.end.line, x.end.character, true);
    if (s < 0 || e < 0) return `an edit of ${nm(fe.path)} has an invalid UTF-16 position`;
    checkRange?.(s, e);
    if (bounds) {
      if (s < bounds[0] || e > bounds[1]) return 'an edit is outside the accessible fence range';
      if ((newUnits += x.text.length) > 2 * 1024 * 1024) return 'the fence edit is too large';
      if (!x.text.isWellFormed()) return 'the replacement contains an invalid UTF-16 sequence';
    }
    es.push({ s, e, text: x.text, i });
  }
  /* by place; at one place an insertion first, then the server's order */
  es.sort((a, c) => a.s - c.s || (a.e === a.s ? 0 : 1) - (c.e === c.s ? 0 : 1) || a.i - c.i);
  for (let k = 1; k < es.length; k++) if (es[k].s < es[k - 1].e) return `two edits of ${nm(fe.path)} overlap`;
  const ops: EdEditOp[] = [];
  for (const { s, e, text } of es) {
    const old = t.slice(s, e);
    if (old === text) continue;
    if (formatEol && (/[\r\n]/.test(old) || /[\r\n]/.test(text))) {
      const failure = addFormattingOps(ops, s, old, text, formatEol);
      if (failure) return failure;
    } else addTrimmedOp(ops, s, old, text);
  }
  return ops.reverse();
}

/* The read target can follow an unchanged body after intervening prose edits.
   A write cannot: capture the source revision before waiting even for startup.
   Doc is mutable; keep the version and text that actually went on the wire. */
interface BodyEdit {
  target: ReadTarget; h: BodyHandle; view: EdBuffer; ownerVer: number;
  doc: Doc; version: number; text: string;
  access: EdBuffer['restriction'];
}
async function captureBodyEdit(target: ReadTarget, cap: string, what: string, ownerVer = target.body?.owner.ver, wait = quittable): Promise<BodyEdit> {
  const { body: h, b: view } = target;
  if (!h || ownerVer === undefined || view.excerpt?.source !== h.owner) return refuse('invoke this command inside the editable fence body');
  const access = view.restriction && { ...view.restriction };
  await readyFor(h.view, cap, what, wait);
  if (!target.valid() || h.owner.ver !== ownerVer) return refuse('its fence, source, point or window changed');
  flush(h.view);
  const doc = docs.get(h.view);
  if (!doc || !bodyCurrent(h, doc)) return refuse('its fence document is no longer synchronized');
  if (!textGap(doc.text, target.pt)) return refuse('point is not on an LSP text boundary');
  const t = { target, h, view, ownerVer, access, doc, version: doc.sent, text: doc.text };
  checkBodyEdit(t);
  return t;
}
function checkBodyEdit(t: BodyEdit, view = t.view, checkPoint = true) {
  if (checkPoint && (view.restriction?.s !== t.access?.s || view.restriction?.e !== t.access?.e))
    refuse('the accessible fence range changed');
  if (view !== t.view || view.excerpt?.source !== t.h.owner || t.ownerVer !== t.h.owner.ver ||
      !t.target.valid(checkPoint) || !Ed.excerptBounds(view) || t.version !== t.doc.sent || !bodyCurrent(t.h, t.doc))
    refuse('its fence, source, point, window or document version changed');
}
async function requestBodyEdit(t: BodyEdit, method: string, params: Record<string, unknown>, wait = quittable): Promise<unknown> {
  checkBodyEdit(t);
  const res = await wait(t.h.s.conn!.request(method, { ...params, textDocument: { uri: t.doc.uri } }, { timeout: timing.request }));
  checkBodyEdit(t);
  return res;
}

/* The only server-to-fence writer. Check the original ranges (not just the
   trimmed diff) before staging anything. The usual projection transaction
   checks the physical encoding and final delimiter pairing and owns undo. */
interface BodyFormat { span?: readonly [number, number]; eol: string }
function applyBodyWorkspaceEdit(t: BodyEdit, edit: unknown, view = t.view, format?: BodyFormat): number {
  checkBodyEdit(t, view);
  if (cur() !== view || globalThis.EdCursors?.replaying()) return refuse('the fence is not the active editing target');
  Ed.checkRO(view);
  const nm = (p: string) => p === t.h.path ? 'this fence' : cut(clean(p), 200);
  const files = fileEdits(edit, nm, t.h.path);
  if (!files.length) return 0;
  const [file] = files; // only the exact allocated path was allowed, at most once
  if (file.version !== null && file.version !== t.version) return refuse(`stale fence document version ${file.version}; expected ${t.version}`);
  const q = view.restriction, within = format?.span;
  const limits: [number, number] = [Math.max(q?.s ?? 0, within?.[0] ?? 0), Math.min(q?.e ?? t.text.length, within?.[1] ?? t.text.length)];
  const ops = opsOf(t.text, file, nm, limits, format?.eol);
  if (typeof ops === 'string') return refuse(ops);
  if (ops.length) Ed.applyCheckedExcerptOps(view, ops, () => checkBodyEdit(t, view, false));
  return ops.length;
}
function applyBodyEdits(t: BodyEdit, edits: unknown, view = t.view, format?: BodyFormat) {
  return applyBodyWorkspaceEdit(t, { changes: { [t.doc.uri]: edits } }, view, format);
}

interface ListEdit {
  target: ReadTarget & { list: ListOrigin };
  doc: Doc; version: number; text: string; stamp: string | null; root: string | null;
}
async function captureListEdit(target: ReadTarget, cap: string, what: string, wait = quittable): Promise<ListEdit> {
  const list = target.list!;
  const b = documentBuffer(target), s = await readyFor(b, cap, what, wait);
  if (!target.valid()) return refuse('its excerpt, source, point or window changed');
  flush(b);
  const doc = docs.get(b);
  if (!doc || !textGap(doc.text, target.pt)) return refuse('the server document or its UTF-16 position is unavailable');
  const f = Ed.host.files!;
  const t = { target: { ...target, list }, doc, version: doc.sent, text: doc.text,
    stamp: list.item.source.disk?.stamp ?? null, root: f.truename?.(s.root) ?? null };
  checkListEdit(t);
  return t;
}
function checkListEdit(t: ListEdit, checkPoint = true, verifyDisk = false) {
  const { target, doc, version, text, stamp, root } = t, b = documentBuffer(target);
  const { display, item } = target.list, { source } = item, now = listOrigin(display)?.item;
  if (!target.valid(checkPoint) || !now || now.id !== item.id || now.source !== source || now.base !== item.base ||
      now.start !== item.start || now.end !== item.end || checkPoint && (now.lo !== item.lo || now.hi !== item.hi) ||
      docs.get(b) !== doc || !live(doc) || doc.sent !== version || doc.text !== text)
    return refuse('its excerpt, source, point, window or document version changed');
  if (target.body) {
    if (!bodyCurrent(target.body, doc)) return refuse('its code body is no longer synchronized');
  } else {
    const f = Ed.host.files!, canonical = doc.canonical;
    if (source.file !== doc.file || source.mode !== doc.mode || rootOf(source) !== doc.s.root || text !== source.text)
      return refuse('the real source document is no longer synchronized');
    if (verifyDisk && (!root || !canonical || !stamp || !f.truename || !f.stamp || f.truename(doc.s.root) !== root ||
        under(canonical, root) === null || source.disk?.stamp !== stamp || f.truename(doc.path) !== canonical ||
        f.stamp(doc.path) !== stamp || f.stamp(canonical) !== stamp || f.truename(doc.path) !== canonical))
      return refuse('the source changed on disk or no longer names the same project file');
  }
}
async function requestListEdit(t: ListEdit, method: string, params: Record<string, unknown>, wait = quittable): Promise<unknown> {
  checkListEdit(t);
  const res = await wait(t.doc.s.conn!.request(method, { ...params, textDocument: { uri: t.doc.uri } }, { timeout: timing.request }));
  checkListEdit(t);
  return res;
}
function checkListRange(t: ListEdit, s: number, e: number) {
  const reader = t.target.body?.view, { lo, hi } = t.target.list.item;
  const from = reader ? Ed.excerptSourcePoint(reader, s) : s, to = reader ? Ed.excerptSourcePoint(reader, e) : e;
  if (from === null || to === null || from < lo || to > hi) return refuse('an edit is outside the accessible excerpt range');
}
function applyListWorkspaceEdit(t: ListEdit, edit: unknown, format?: BodyFormat, caret?: number) {
  checkListEdit(t, true, true);
  const { display, item } = t.target.list, reader = t.target.body?.view;
  if (cur() !== display || globalThis.EdCursors?.replaying()) return refuse('the excerpt list is not the active editing target');
  Ed.checkRO(display);
  const nm = (p: string) => p === t.doc.path ? 'this excerpt' : cut(clean(p), 200);
  const [file] = fileEdits(edit, nm, t.doc.path);
  if (!file) return 0;
  if (file.version !== null && file.version !== t.version) return refuse(`stale document version ${file.version}; expected ${t.version}`);
  const planned = opsOf(t.text, file, nm, format?.span ?? [0, t.text.length], format?.eol, (s, e) => checkListRange(t, s, e));
  if (typeof planned === 'string') return refuse(planned);
  const offset = item.base - item.start;
  const plan = reader && planned.length ? Ed.planListFenceOps(display, reader, planned) : null;
  const ops = plan?.ops ?? planned.map(([p, del, ins]): EdEditOp => [p + offset, del, ins]);
  const withinHit = caret === undefined ? undefined : plan ? plan.point(caret) - item.base :
    (reader ? Ed.excerptSourcePoint(reader, caret) ?? refuse('invalid completion tabstop') : caret) - item.start;
  if (ops.length) Ed.applyCheckedListOps(display, ops, () => checkListEdit(t, false, true));
  if (withinHit !== undefined) Ed.afterTextPublication(display, () => {
    const current = display.excerptList?.occurrence(item.id);
    if (!current) return;
    display.pt = current.base + withinHit;
    if (E.sel?.buffer === display) E.sel.pt = display.pt;
  });
  return ops.length;
}

function listActionRange(t: ReadTarget) {
  const { display, item } = t.list!;
  const [a, z] = actionRange(display), sourceStart = item.start - item.base;
  const lo = a + sourceStart, hi = z + sourceStart;
  if (display.visual === 'block' || lo < item.lo || hi > item.hi) return refuse('the selection extends outside one continuous excerpt');
  const h = t.body, s = h ? Ed.excerptPoint(h.view, lo) : lo, e = h ? Ed.excerptPoint(h.view, hi) : hi;
  if (s === null || e === null) return refuse('the selection extends outside the logical code body');
  return [s, e] as const;
}
function checkListSelection(target: ReadTarget, span: readonly [number, number]) {
  const [lo, hi] = listActionRange(target);
  if (lo !== span[0] || hi !== span[1]) return refuse('the selection changed');
}
async function formatListRegion(b: EdBuffer) {
  const target = readTarget(b), span = listActionRange(target);
  const t = await captureListEdit(target, 'documentRangeFormattingProvider', 'range formatting');
  if (span[0] === span[1] || !span.every(p => textGap(t.text, p))) return refuse('select one continuous range of code to format');
  checkListSelection(target, span);
  const mode = target.body?.view ?? t.target.list.item.source;
  const width = Number(Ed.localValue(mode, 'tab-width'));
  const edits = await requestListEdit(t, 'textDocument/rangeFormatting', {
    options: { tabSize: Number.isSafeInteger(width) && width > 0 ? width : 8, insertSpaces: !Ed.localValue(mode, 'indent-tabs-mode') },
    range: { start: position(t.text, span[0]), end: position(t.text, span[1]) },
  });
  checkListSelection(target, span);
  const ending = target.body && Ed.excerptBounds(mode)?.terminator || /\r\n|\r|\n/.exec(t.text)?.[0] || '\n';
  const n = applyListWorkspaceEdit(t, { changes: { [t.doc.uri]: edits ?? [] } }, { span, eol: ending });
  Ed.message(n ? 'Formatted excerpt; source not saved' : 'No formatting changes');
  return false;
}
async function formatBody(region: boolean) {
  const b = cur();
  if (b.excerptList) return region ? formatListRegion(b) : refuse('format a range in the excerpt, or visit the source to format it');
  if (!b.excerpt) return signal('user-error', 'LSP fence formatting requires an editable code body; use format-buffer for a file');
  Ed.checkRO(b);
  const span = region ? bodyActionRange(b) : undefined;
  if (span && (span[0] === span[1] || b.visual === 'block')) return refuse('select one continuous range of code to format');
  const t = await captureFenceWrite(b, region ? 'documentRangeFormattingProvider' : 'documentFormattingProvider', 'formatting');
  if (span && !span.every(p => textGap(t.text, p))) return refuse('the formatting range is not on LSP text boundaries');
  const width = Number(Ed.localValue(b, 'tab-width'));
  const edits = await requestBodyEdit(t, region ? 'textDocument/rangeFormatting' : 'textDocument/formatting', {
    options: { tabSize: Number.isSafeInteger(width) && width > 0 ? width : 8, insertSpaces: !Ed.localValue(b, 'indent-tabs-mode') },
    ...(span && { range: { start: position(t.text, span[0]), end: position(t.text, span[1]) } }),
  });
  if (span) checkBodySelection(b, span);
  const f = Ed.excerptBounds(b)!;
  const eol = f.terminator || (t.h.owner.rope.charCodeAt(f.start - 2) === 13 ? '\r\n' : '\n');
  const n = applyBodyEdits(t, edits ?? [], b, { span, eol });
  Ed.message(n ? 'Formatted fence code; note not saved' : 'No formatting changes');
  return false;
}
CMD('eglot-format-region', '', '', "Ask the fence's language server to format just the selected code.", () => formatBody(true));
CMD('eglot-format-buffer', '', '', "Ask the fence's language server to format its logical body, not the Markdown file.", () => formatBody(false));

interface HeldDoc { b: EdBuffer; d: Doc; sent: number; text: string; stamp: string | null }
interface Held { s: Session; root: string | null; gen: number; paths: Map<string, HeldDoc> }

/* A reopened buffer is not a document the server held at request time, even with identical text. */
function heldBy(s: Session): Held {
  const f = Ed.host.files!, paths = new Map<string, HeldDoc>();
  for (const b of s.buffers) {
    const d = docs.get(b);
    if (!d || byReader.has(b) || d.s !== s || !live(d)) continue;
    paths.set(d.path, { b, d, sent: d.sent, text: d.text, stamp: b.disk?.stamp ?? null });
  }
  return { s, root: f.truename?.(s.root) ?? null, gen: s.gen, paths };
}

/* Preflight without visiting anything or firing hooks. Revalidate the paths and regular-file stamps just
   before core commits the batches. Only the held buffers are modified, not the filesystem. */
function applyEdit(s: Session, edit: unknown, own: EdBuffer, held: Held | null) {
  if (globalThis.EdCursors?.replaying()) return refuse('a workspace edit cannot run during multiple-cursor replay');
  const f = Ed.host.files, root = s.root;
  const nm = (p: string) => cut(clean(under(p, root) ?? abbr(p)).replace(/\n/g, ' '), 200);
  const fes = fileEdits(edit, nm);
  if (!f?.truename || !f.stamp || !held?.root || held.s !== s || held.gen !== s.gen)
    return refuse('the server or the project file identities are no longer available');
  const canonicalRoot = held.root;
  const batches: { b: EdBuffer; ops: EdEditOp[]; h: HeldDoc }[] = [];
  const targets = new Set<string>();
  let edits = 0;
  for (const fe of fes) {
    if (!fe.edits.length) continue;
    const name = nm(fe.path);
    if (under(fe.path, root) === null || under(f.truename(fe.path), canonicalRoot) === null)
      return refuse(`${name} is not in ${nm(root)}`);
    const h = held.paths.get(fe.path);
    if (!h) return refuse(`${name} was not synced to this server when it was asked`);
    const { b, d, sent, text } = h;
    if (docs.get(b) !== d || !live(d) || ofBuffer.get(b) !== s || !E.buffers.includes(b))
      return refuse(`${name} was closed or reopened while the server worked`);
    if (b.readOnly) return refuse(`${name} is read-only`);
    if (b.shared || b.file !== d.file || b.mode !== d.mode || (Ed.sync?.started && H.servedPath?.(d.path)))
      return refuse(`${name} is no longer the same local buffer`);
    if (sent !== d.sent || text !== d.text || text !== b.text)
      return refuse(`${name} has changed since the server made the edit`);
    if (fe.version !== null && fe.version !== sent)
      return refuse(`${name} is not the version the edit is of (${fe.version}; the server was told of ${sent})`);
    if (!d.canonical || !h.stamp) return refuse(`${name} has no verified local file identity`);
    if (targets.has(d.canonical) || targets.has(h.stamp)) return refuse(`it names ${name} twice`);
    targets.add(d.canonical); targets.add(h.stamp);
    const ops = opsOf(text, fe, nm);
    if (typeof ops === 'string') return refuse(ops);
    batches.push({ b, ops, h });
    edits += ops.length;
  }
  if (f.truename(root) !== canonicalRoot) return refuse('the project directory has changed');
  for (const { h: { b, d, stamp } } of batches) {
    const t = f.truename(d.path);
    if (t !== d.canonical || under(t, canonicalRoot) === null || b.disk?.stamp !== stamp || f.stamp(t) !== stamp ||
        f.stamp(d.path) !== stamp || f.truename(d.path) !== t)
      return refuse(`${nm(d.path)} has changed on disk or no longer names the same project file`);
  }
  const changed = batches.filter(x => x.ops.length);
  if (changed.length) Ed.applyWorkspaceOps(changed, own);
  return { edits, files: changed.length, changed: changed.map(x => x.b) };
}

/* The identifier at point in B, offered as the new name's start: letters, digits, _ and $. */
function identifierAt(b: EdBuffer) {
  const t = b.rope, re = /[\p{L}\p{N}_$]/u;
  let s = b.pt, e = b.pt;
  while (s > 0 && re.test(t.slice(s - 1, s))) s--;
  while (e < t.length && re.test(t.slice(e, e + 1))) e++;
  return t.slice(s, e);
}
/* Enter through the inline dispatcher or a focused excerpt, never edit the note
   as a whole when invoked programmatically on the source inside a fence. */
function captureFenceWrite(b: EdBuffer, cap: string, what: string) {
  if (!b.excerpt) return signal('user-error', 'Run this command in the code fence or its focused excerpt');
  const ownerVer = b.excerpt.source?.ver;
  return captureBodyEdit(readTarget(b), cap, what, ownerVer);
}
const bodyEditCount = (n: number) => `${n} edit${n === 1 ? '' : 's'} in this fence, not saved`;

/* The interactive rename's lease goes with its name, not in ambient editor state. */
class RenameOrigin implements SchemeForeign {
  readonly edit: BodyEdit | ListEdit;
  constructor(edit: BodyEdit | ListEdit) { this.edit = edit; }
  __print() { return '#<rename-origin>'; }
}
CMD('eglot-rename', async () => {
  const b = cur(), old = identifierAt(b);
  const t = b.excerptList ? new RenameOrigin(await captureListEdit(readTarget(b), 'renameProvider', 'renames'))
    : inFenceBody(b) ? new RenameOrigin(await captureFenceWrite(b, 'renameProvider', 'renames')) : null;
  const name = await Ed.readMini(old ? `Rename ${old} to: ` : 'Rename to: ', old);
  return t ? [name, t] : [name];
}, 'NEWNAME', "Rename the identifier at point to NEWNAME. All files in the server's edit must already be synced and unchanged, or none is edited. In a code fence only that fence can be edited; for a project-wide rename, run from an actual code file. Each buffer's part is one undo step; nothing is saved.", async ([n, origin]: SchemeValue[]) => {
  const b = cur(), name = (typeof n === 'string' ? n : '').trim();
  if (!name) return signal('user-error', 'No new name given');
  const heldEdit = origin instanceof RenameOrigin ? origin.edit : undefined;
  if (heldEdit ? 'stamp' in heldEdit : b.excerptList) {
    const t = (heldEdit as ListEdit | undefined) ?? await captureListEdit(readTarget(b), 'renameProvider', 'renames');
    const res = await requestListEdit(t, 'textDocument/rename', { position: position(t.text, t.target.pt), newName: name });
    if (res === null || res === undefined) return signal('user-error', `${t.doc.s.name} renames nothing here`);
    const edits = applyListWorkspaceEdit(t, res);
    Ed.message(edits ? `Renamed to ${cut(clean(name), 200)}: ${edits} edit${edits === 1 ? '' : 's'} in this excerpt, not saved`
      : "Nothing to rename: the server's edit changes nothing");
    return false;
  }
  if (origin instanceof RenameOrigin || inFenceBody(b)) {
    const t = heldEdit && 'h' in heldEdit ? heldEdit : await captureFenceWrite(b, 'renameProvider', 'renames');
    const res = await requestBodyEdit(t, 'textDocument/rename', { position: position(t.text, t.target.pt), newName: name });
    if (res === null || res === undefined) return signal('user-error', `${t.h.s.name} renames nothing here`);
    const edits = applyBodyWorkspaceEdit(t, res);
    Ed.message(edits ? `Renamed to ${cut(clean(name), 200)}: ${bodyEditCount(edits)}` : "Nothing to rename: the server's edit changes nothing");
    return false;
  }
  let held: Held | null = null;
  const res = await askAt(b, 'textDocument/rename', 'renameProvider', 'renames', { newName: name }, s => { held = heldBy(s); });
  const s = ofBuffer.get(b);
  if (!E.buffers.includes(b)) return false;
  if (!s || cur() !== b) { Ed.message(`Rename to ${cut(clean(name), 200)} dropped: ${cut(clean(b.name), 200)} ${s ? 'is no longer the current buffer' : 'left its language server'}`); return false; }
  if (res === null || res === undefined) return signal('user-error', `${s.name} renames nothing here`);
  const r = applyEdit(s, res, b, held);
  if (!r.files) { Ed.message(`Nothing to rename: the server's edit changes nothing`); return false; }
  Ed.message(`Renamed to ${cut(clean(name), 200)}: ${editCount(r)}, not saved`);
  return false;
});
const editCount = (r: { edits: number; files: number }) =>
  `${r.edits} edit${r.edits === 1 ? '' : 's'} in ${r.files} file${r.files === 1 ? '' : 's'}`;

/* ---- code actions ---- */

/* The kinds of code action initialize names (a server sends others too, shown as they are). An answer keeps at most
   ACTION_MAX actions; a title is cut at LABEL_MAX characters and a kind at ANN_MAX. */
const ACTION_KINDS = ['', 'quickfix', 'refactor', 'refactor.extract', 'refactor.inline', 'refactor.rewrite', 'source', 'source.organizeImports'];
const ACTION_MAX = 500;
/* A code action as kept: its title and kind made fit to show, whether the server prefers it, its workspace edit
   (null: none) and its command (null: none): the name the server knows it by and its arguments, given back as they
   came. A bare Command is an action with a command alone. */
interface CodeAction {
  title: string; kind: string; preferred: boolean; edit: object | null;
  command: { name: string; args: unknown[] | undefined } | null; blockedCommand?: true;
}

/* A Command ({title, command, arguments}) as code action requests give it, or null when it is malformed. */
function commandOf(c: unknown): CodeAction['command'] {
  const o = c && typeof c === 'object' ? c as { command?: unknown; arguments?: unknown } : null;
  if (!o || typeof o.command !== 'string' || !o.command || (o.arguments !== undefined && !Array.isArray(o.arguments))) return null;
  return { name: o.command, args: o.arguments as unknown[] | undefined };
}
/* One item of a code action answer, or null when it is malformed, disabled, or does nothing (an action whose edit
   would come from codeAction/resolve, which initialize does not offer). */
function actionOf(it: unknown, fence: boolean): CodeAction | null {
  if (!it || typeof it !== 'object') return null;
  const o = it as { title?: unknown; kind?: unknown; isPreferred?: unknown; disabled?: unknown; edit?: unknown; command?: unknown };
  if (typeof o.title !== 'string') return null;
  const title = oneLine(o.title, LABEL_MAX);
  if (!title) return null;
  if (fence && Object.hasOwn(o, 'command')) {
    if (o.disabled !== undefined && o.disabled !== null) return null;
    return { title, kind: typeof o.kind === 'string' ? oneLine(o.kind, ANN_MAX) : '', preferred: o.isPreferred === true,
      edit: null, command: null, blockedCommand: true };
  }
  if (typeof o.command === 'string') {
    const command = commandOf(o);
    return command && { title, kind: '', preferred: false, edit: null, command };
  }
  if (o.disabled !== undefined && o.disabled !== null) return null;
  const edit = o.edit === undefined || o.edit === null ? null : o.edit;
  if (edit !== null && typeof edit !== 'object') return null;
  let command: CodeAction['command'] = null;
  if (o.command !== undefined && o.command !== null) { command = commandOf(o.command); if (!command) return null; }
  if (!edit && !command) return null;
  return { title, kind: typeof o.kind === 'string' ? oneLine(o.kind, ANN_MAX) : '', preferred: o.isPreferred === true, edit: edit as object | null, command };
}

/* The range code actions are asked about in B: Evil's visual selection, else the active region, else point. */
function actionRange(b: EdBuffer): [number, number] {
  if (EvilCore.stateOf(b) === 'visual' && b.mark !== null) { const [s, e] = EvilCore.visualRange(b, true); return [s, e]; }
  if (b.markActive && b.mark !== null) return [Math.min(b.pt, b.mark), Math.max(b.pt, b.mark)];
  return [b.pt, b.pt];
}
/* The diagnostics B's server published that its text holds from LO to HI (a diagnostic touching either end among them), as the
   server published them but at their range now: the context of a code action request. */
function diagnosticsIn(b: EdBuffer, lo: number, hi: number): Record<string, unknown>[] {
  const p = placed.get(b), t = b.text;
  if (!p) return [];
  const at = (pos: number) => position(t, Math.min(pos, t.length));
  return p.items.filter(it => it.start.pos <= hi && lo <= it.end.pos).map(it => ({ ...it.d.raw, range: { start: at(it.start.pos), end: at(it.end.pos) } }));
}

function actionsOf(res: unknown, only: string[] | null, fence = false) {
  const actions: CodeAction[] = [];
  /* The kinds asked for alone, as LSP has the client filter them (a bare Command has no kind). */
  for (const it of Array.isArray(res) ? res : []) {
    if (actions.length >= ACTION_MAX) break;
    const a = actionOf(it, fence);
    if (a && (!only || only.some(k => a.kind === k || a.kind.startsWith(k + '.')))) actions.push(a);
  }
  return actions;
}

/* Ask B's server for the code actions of the range (ONLY: of those kinds alone), point or the region, with the
   diagnostics there. Gives the session, the actions (malformed and disabled ones left out, at most ACTION_MAX) and
   the text the server held of each document when it was asked (heldBy); null when the answer is dropped (the buffer
   killed, no longer current, or out of its server, said). */
async function askActions(b: EdBuffer, only: string[] | null) {
  const [lo0, hi0] = actionRange(b);
  /* kept as positions that follow edits while the server is waited for */
  const lo = { pos: lo0 }, hi = { pos: hi0 };
  b.temps.add(lo); b.temps.add(hi);
  let held: Held | null = null;
  const params: Record<string, unknown> = { position: undefined };
  let res: unknown;
  try {
    res = await askAt(b, 'textDocument/codeAction', 'codeActionProvider', 'code actions', params, s => {
      held = heldBy(s);
      params.range = { start: position(b.text, lo.pos), end: position(b.text, hi.pos) };
      params.context = { diagnostics: diagnosticsIn(b, lo.pos, hi.pos), ...(only ? { only } : {}), triggerKind: 1 };
    });
  } finally { b.temps.delete(lo); b.temps.delete(hi); }
  const s = ofBuffer.get(b);
  if (!E.buffers.includes(b)) return null;
  if (!s || cur() !== b) { Ed.message(`Code actions dropped: ${cut(clean(b.name), 200)} ${s ? 'is no longer the current buffer' : 'left its language server'}`); return null; }
  return { s, actions: actionsOf(res, only), held: held as Held | null };
}

/* Choose one of ACTIONS in the minibuffer, the server's preferred ones first (the first selected), each shown by its
   title (a title given twice numbered) and kind. */
async function pickAction(actions: CodeAction[]): Promise<CodeAction> {
  const order = actions.filter(a => a.preferred).concat(actions.filter(a => !a.preferred));
  const by = new Map<string, CodeAction>();
  for (const a of order) {
    let name = a.title;
    for (let n = 2; by.has(name); n++) name = `${a.title} (${n})`;
    by.set(name, a);
  }
  const name = await Ed.readMini('Code action: ', '', () => [...by.keys()], { require: true, keepOrder: true, kind: 'eglot-code-action', annotate: n => (by.get(n) || { kind: '' }).kind });
  return by.get(name)!;   // require: one of them
}

/* A named command runs only with approval and only if its attached edit passed preflight. */
async function runAction(s: Session, b: EdBuffer, a: CodeAction, held: Held | null) {
  const cmd = a.command, shown = cmd ? cut(clean(cmd.name), 200) : '';
  /* after each wait for the user: B still current and on S, which runs */
  const still = () => {
    if (!E.buffers.includes(b) || cur() !== b || ofBuffer.get(b) !== s || s.state !== 'running' || held?.s !== s || held.gen !== s.gen)
      signal('user-error', `${a.title}: dropped, as ${cut(clean(b.name), 200)} is no longer current or its server no longer runs`);
  };
  still();
  if (cmd) {
    const ec = (s.capabilities || {}).executeCommandProvider as { commands?: unknown } | undefined;
    if (!ec || typeof ec !== 'object' || !Array.isArray(ec.commands) || !ec.commands.includes(cmd.name))
      return signal('user-error', `${a.title}: ${shown} is not a command ${s.name} runs, and Edwin runs none of a server's commands itself`);
    if (!await Ed.yesOrNo(`${a.title}: let ${s.name} run its command ${shown}?`)) { Ed.message(`${a.title}: nothing done`); return false; }
    still();
  }
  const done: string[] = [];
  let changed = false, touched: EdBuffer[] = [];
  if (a.edit) {
    const r = applyEdit(s, a.edit, b, held);
    done.push(r.files ? editCount(r) : 'its edit changes nothing');
    changed = r.files > 0;
    touched = r.changed;
  }
  if (cmd) {
    /* the command runs on the text as it now is: this buffer and every buffer the edit changed sent first */
    for (const c of new Set([b, ...touched])) flush(c);
    const conn = s.conn;
    if (!conn) return signal('lsp-error', `${label(s)}: not running`);
    await quittable(conn.request('workspace/executeCommand', { command: cmd.name, ...(cmd.args ? { arguments: cmd.args } : {}) }, { timeout: timing.request }));
    done.push(`${shown} run`);
  }
  Ed.message(`${a.title}: ${done.join('; ')}${changed ? ', not saved' : ''}`);
  return false;
}

// An inline command's facade has a snapshot of the owner's mark. The selection
// displayed while a request or menu is pending belongs to the owner, not that copy.
function bodyActionRange(view: EdBuffer): [number, number] {
  const source = Ed.inlineSource(view);
  if (!source) return actionRange(view);
  const [a, z] = actionRange(source);
  const lo = Ed.excerptPoint(view, a), hi = Ed.excerptPoint(view, z);
  if (lo === null || hi === null) return refuse('the selection extends outside this fence');
  return [lo, hi];
}
function checkBodySelection(view: EdBuffer, span: [number, number]) {
  const [lo, hi] = bodyActionRange(view);
  if (lo !== span[0] || hi !== span[1]) refuse('the selection changed');
}

async function bodyActions(b: EdBuffer, only: string[] | null, sole: boolean) {
  const span = bodyActionRange(b), [lo, hi] = span;
  const t = await captureFenceWrite(b, 'codeActionProvider', 'code actions');
  checkBodySelection(b, span);
  const { h, text } = t;
  if (!textGap(text, lo) || !textGap(text, hi)) return signal('user-error', 'The selection must start and end at LSP text boundaries in this fence');
  const diagnostics: Record<string, unknown>[] = [];
  const batch = h.s.diags.get(h.path)?.body;
  if (batch?.doc === t.doc && liveBodyDiags(batch)) for (const d of batch.items) {
    if (d.start > hi) break;
    if (d.end >= lo) diagnostics.push({ ...d.raw, range: {
      start: { line: d.line, character: d.character }, end: { line: d.endLine, character: d.endCharacter },
    } });
  }
  const res = await requestBodyEdit(t, 'textDocument/codeAction', {
    range: { start: position(text, lo), end: position(text, hi) },
    context: { diagnostics, ...(only ? { only } : {}), triggerKind: 1 },
  });
  checkBodySelection(b, span);
  const a = await chooseAction(actionsOf(res, only, true), only, sole);
  checkBodyEdit(t);
  checkBodySelection(b, span);
  if (a.blockedCommand) {
    return signal('user-error', `${a.title}: code actions with commands are not run in code fences; no edit applied`);
  }
  const edits = applyBodyWorkspaceEdit(t, a.edit);
  Ed.message(`${a.title}: ${edits ? bodyEditCount(edits) : 'its edit changes nothing'}`);
  return false;
}

function chooseAction(actions: CodeAction[], only: string[] | null, sole: boolean) {
  if (!actions.length) return signal('user-error', only ? `No ${only.join(', ')} code actions here` : 'No code actions here');
  return sole && actions.length === 1 ? actions[0] : pickAction(actions);
}

async function listActions(b: EdBuffer, only: string[] | null, sole: boolean) {
  const target = readTarget(b), span = listActionRange(target), [lo, hi] = span;
  const t = await captureListEdit(target, 'codeActionProvider', 'code actions');
  checkListSelection(target, span);
  if (!span.every(p => textGap(t.text, p))) return refuse('the selection is not on LSP text boundaries');
  const body = target.body;
  let diagnostics: Record<string, unknown>[];
  if (body) {
    const batch = body.s.diags.get(body.path)?.body;
    diagnostics = batch?.doc === t.doc && liveBodyDiags(batch) ?
      batch.items.filter(d => d.start <= hi && d.end >= lo).map(d => d.raw) : [];
  } else diagnostics = diagnosticsIn(documentBuffer(target), lo, hi);
  const res = await requestListEdit(t, 'textDocument/codeAction', {
    range: { start: position(t.text, lo), end: position(t.text, hi) },
    context: { diagnostics, ...(only ? { only } : {}), triggerKind: 1 },
  });
  checkListSelection(target, span);
  const a = await chooseAction(actionsOf(res, only, true), only, sole);
  checkListEdit(t);
  checkListSelection(target, span);
  if (a.blockedCommand) return refuse('server commands are not run from an excerpt list');
  const edits = applyListWorkspaceEdit(t, a.edit);
  Ed.message(`${a.title}: ${edits ? `${edits} edit${edits === 1 ? '' : 's'} in this excerpt, not saved` : 'its edit changes nothing'}`);
  return false;
}

/* The code actions at point or of the region, ONLY those kinds when given: one chosen and carried out; with SOLE,
   a single action is carried out without being chosen. */
async function codeActions(only: string[] | null, sole: boolean) {
  const b = cur();
  if (b.excerptList) return listActions(b, only, sole);
  if (inFenceBody(b)) return bodyActions(b, only, sole);
  const got = await askActions(b, only);
  if (!got) return false;
  const { s, actions, held } = got;
  const a = await chooseAction(actions, only, sole);
  return runAction(s, b, a, held);
}
CMD('eglot-code-actions', '', '', "Choose one of the code actions this buffer's language server offers at point (or for the region) and carry it out. In a code fence, only edits to that fence are allowed, and no commands. In an ordinary file, the edit is applied to every file it names or none, and a server command is run only once you say yes. Each buffer's part is one undo step; nothing is saved.", () => codeActions(null, false));
CMD('eglot-code-action-quickfix', '', '', 'Carry out the quick fix this buffer\'s language server offers for the diagnostics at point (or in the region): a single one at once, else the one chosen; as eglot-code-actions does.', () => codeActions(['quickfix'], true));
CMD('eglot-code-action-organize-imports', '', '', "Request the language server's organize-imports action explicitly. The same document and command checks apply as for eglot-code-actions.", () => codeActions(['source.organizeImports'], true));

/* ---- symbols ---- */

/* An answer keeps at most SYMBOL_MAX symbols, and a document symbol's children are followed SYMBOL_DEPTH levels
   down; a name is cut at LABEL_MAX characters, a container at ANN_MAX, and a name under others (`outer.inner`)
   past LABEL_MAX keeps its end, '…' in place of the start. */
const SYMBOL_MAX = 5000, SYMBOL_DEPTH = 32;
/* LSP's SymbolKind (1 to 26; not CompletionItemKind), the annotation of a symbol. */
const SYMBOL_KINDS = ['', 'file', 'module', 'namespace', 'package', 'class', 'method', 'property', 'field', 'constructor', 'enum', 'interface', 'function', 'variable', 'constant', 'string', 'number', 'boolean', 'array', 'object', 'key', 'null', 'enum member', 'struct', 'event', 'operator', 'type parameter'];
const symbolKind = (k: unknown) => (Number.isSafeInteger(k) && (k as number) > 0 && (k as number) < SYMBOL_KINDS.length ? SYMBOL_KINDS[k as number] : '');
const cutStart = (t: string) => {
  if (t.length <= LABEL_MAX) return t;
  const k = t.length - LABEL_MAX;
  return '…' + t.slice(isLow(t.charCodeAt(k)) ? k + 1 : k);
};
/* The start of the LSP range R, or null when it has none. */
function startOf(r: unknown): LspPos | null {
  const st = r && typeof r === 'object' ? (r as { start?: unknown }).start : undefined;
  const o = st && typeof st === 'object' ? st as { line?: unknown; character?: unknown } : null;
  return o && isCount(o.line) && isCount(o.character) ? { line: o.line, character: o.character } : null;
}
/* A symbol as kept: its name (under its parents', `outer.inner`, or its container's), its kind and where it is. */
interface LspSymbol { name: string; kind: string; container: string; x: Xref }
type SymbolItem = { name?: unknown; kind?: unknown; containerName?: unknown; location?: unknown; range?: unknown; selectionRange?: unknown; children?: unknown };
/* The symbols of a textDocument/documentSymbol or workspace/symbol answer, in its order, at most SYMBOL_MAX:
   DocumentSymbols, each at its selectionRange's start (else its range's), followed into their children, named
   under their parent; SymbolInformation and WorkspaceSymbols at their location's range's start. Left out: an item
   that is no object or has no name or a blank one (its children with it), one with no place (a WorkspaceSymbol
   whose location has no range, to be resolved, which initialize does not offer), one in no file (another URI
   scheme). A DocumentSymbol's path is IN. */
function symbolsOf(res: unknown, inPath: string | null): LspSymbol[] {
  const out: LspSymbol[] = [];
  const walk = (items: unknown, parent: string, depth: number) => {
    if (!Array.isArray(items) || depth > SYMBOL_DEPTH) return;
    for (const it of items) {
      if (out.length >= SYMBOL_MAX) return;
      /* anything but an object has no name */
      const o = (it || {}) as SymbolItem;
      const name = typeof o.name === 'string' ? oneLine(o.name, LABEL_MAX) : '';
      if (!name) continue;
      const kind = symbolKind(o.kind);
      if (o.location !== undefined) {
        const loc = o.location && typeof o.location === 'object' ? o.location as { uri?: unknown; range?: unknown } : {};
        const path = typeof loc.uri === 'string' ? pathOf(loc.uri) : null, at = startOf(loc.range);
        const container = typeof o.containerName === 'string' ? oneLine(o.containerName, ANN_MAX) : '';
      if (path && at && (path === inPath || !reservedBodyPath(path))) out.push({ name, kind, container, x: { path, ...at } });
        continue;
      }
      const at = startOf(o.selectionRange) || startOf(o.range);
      if (!at || inPath === null) continue;
      const full = parent ? cutStart(`${parent}.${name}`) : name;
      out.push({ name: full, kind, container: '', x: { path: inPath, ...at } });
      walk(o.children, full, depth + 1);
    }
  };
  walk(res, '', 0);
  return out;
}

/* B's symbols from its server (name, kind, one-based position), in the order of the text; #f, for the
   buffer's own definitions, when the server is not asked (B has no session, or its server gives no
   documentSymbolProvider, as one still starting gives none) or its answer is not used (an error answer, none in
   timing.request, no symbol of B in it, or B changed while it was asked). The pending change is sent first; C-g
   quits the wait. The answer to a buffer killed or no longer current meanwhile is dropped with a user-error. */
Ed.blockingEditorPrimitive('%lsp-document-symbols', '',
  'Vector of #(NAME KIND POSITION) document symbols from the current buffer’s language server, or #f to use local definitions. C-g cancels the request.', async () => {
    const display = cur();
    if (display.excerptList) {
      const origin = listOrigin(display), s = origin && listSession(origin);
      if (!s?.capabilities?.documentSymbolProvider) return false;
      const target = readListTarget(origin!, false), b = documentBuffer(target);
      const res = await askRead(target, 'textDocument/documentSymbol', 'documentSymbolProvider', 'document symbols', { position: undefined });
      const d = docs.get(b);
      if (res === undefined || !d) return false;
      const { item: { start, base, lo, hi } } = origin!, { at } = offsetsIn(d.text), items: [string, string, number][] = [];
      for (const y of symbolsOf(res, d.path)) {
        if (y.x.path !== d.path) continue;
        const p = at(y.x.line, y.x.character, true);
        const physical = target.body ? Ed.excerptSourcePoint(b, p) : p;
        if (physical === null || physical < lo || physical > hi) continue;
        items.push([y.container ? cutStart(`${y.container}.${y.name}`) : y.name, y.kind, physical - start + base + 1]);
      }
      items.sort((a, c) => a[2] - c[2]);
      return items.length ? items : false;
    }
    const b = cur(), s = ofBuffer.get(b);
    /* a server has capabilities (and a connection) only while it runs */
    if (!s || !(s.capabilities || {}).documentSymbolProvider) return false;
    flush(b);
    const conn = s.conn!, d = docs.get(b), u = d ? d.uri : fileUri(b), ver = b.ver;
    /* an error answer, or none in time: no symbol */
    let res: unknown = null;
    try { res = await quittable(conn.request('textDocument/documentSymbol', { textDocument: { uri: u } }, { timeout: timing.request })); }
    catch (e) { if (L.isQuit(e)) throw e; }
    /* a killed buffer is in no window, so never the current one */
    if (cur() !== b) return signal('user-error', `Symbols dropped: ${cut(clean(b.name), 200)} is no longer the current buffer`);
    if (b.ver !== ver) return false;
    const path = pathOf(u), t = b.text, items: [string, string, number][] = [];
    for (const y of symbolsOf(res, path)) if (y.x.path === path)
      items.push([y.container ? cutStart(`${y.container}.${y.name}`) : y.name, y.kind, offsetOf(t, y.x) + 1]);
    /* in the order of the text, symbols at one place in the answer's */
    items.sort((a, c) => a[2] - c[2]);
    return items.length ? items : false;
  });

/* The labels of SYMS for the minibuffer: each its name, numbered when given before (`name (2)`), past a label
   taken. NEXT keeps each name's next number, so many symbols of one name are labelled in linear time. */
function labelSymbols(syms: LspSymbol[]) {
  const labels: string[] = [], by = new Map<string, LspSymbol>(), next = new Map<string, number>();
  for (const y of syms) {
    let l = y.name, n = next.get(y.name) || 2;
    while (by.has(l)) l = `${y.name} (${n++})`;
    next.set(y.name, n);
    by.set(l, y); labels.push(l);
  }
  return { labels, by };
}
/* consult-eglot-symbols: the workspace's symbols from the current buffer's server, asked for (workspace/symbol)
   timing.symbols after the input last changed, one request at a time (the one before cancelled), none for a blank
   input. The candidates are those of the last answer: while it is the answer for the input shown, in the server's
   order as it matched them, else filtered by the minibuffer. An answer for an input no longer shown is dropped; an
   error answer is flashed after the input. The one chosen is visited as a definition is (its place recorded for
   xref-go-back and C-o). Leaving the minibuffer cancels what is pending. */
async function workspaceSymbols() {
  const b = cur(), window = E.sel!, target = b.excerptList ? readTarget(b) : null;
  const s = await readyFor(target ? documentBuffer(target) : b, 'workspaceSymbolProvider', 'workspace symbols');
  if (target && !target.valid()) return false;
  const top = s.root.replace(/\/+$/, '') + '/';
  let shown = labelSymbols([]), answered = '', timer: ReturnType<typeof setTimeout> | null = null, req: LspRpcRequest | null = null;
  const stop = () => { if (timer) clearTimeout(timer); timer = null; if (req) req.cancel(); req = null; };
  const annotate = (l: string) => {
    const y = shown.by.get(l);
    if (!y) return '';
    const where = (y.x.path.startsWith(top) ? y.x.path.slice(top.length) : abbr(y.x.path)) + ':' + (y.x.line + 1);
    return [y.kind, y.container && `in ${y.container}`, where].filter(Boolean).join('  ');
  };
  const take = (m: EdMini, text: string, syms: LspSymbol[]) => {
    shown = labelSymbols(syms); answered = text;
    /* new candidates for the same input: the minibuffer's cache dropped, the first highlighted */
    m.cache = null; m.scroll = 0; m.index = 0;
    Ed.scheduleRender();
  };
  /* called by the minibuffer after each change of its input, so a request or an answer outlives no input */
  const onChange = (text: string) => {
    const m = E.mini!;
    stop();
    if (text === answered) return;
    if (!text.trim()) { take(m, text, []); return; }
    timer = setTimeout(() => {
      timer = null;
      if (s.state !== 'running') return;
      const r = req = s.conn!.request('workspace/symbol', { query: text }, { timeout: timing.request });
      /* a request is cancelled whenever the input changes: an answer is for the input shown */
      r.then(res => {
        if (req !== r || E.mini !== m) return;
        req = null;
        take(m, text, symbolsOf(res, null));
      }, e => {
        if (req !== r) return;   // cancelled
        req = null;
        E.miniFlash = ` [${Ed.errorText(e)}]`; Ed.scheduleRender();
      });
    }, timing.symbols);
  };
  let label: string;
  try { label = await Ed.readMini('Workspace symbol: ', '', () => shown.labels, { kind: 'eglot-symbol', require: true, keepOrder: true, query: text => text === answered ? '' : text, annotate, onChange }); }
  finally { stop(); }
  if (target && !target.valid()) return false;
  const y = shown.by.get(label)!;   // require: one of them
  const pt = b.pt, pushJump = EvilCore.prepareJump(window, b, pt);
  visitXref(y.x, s.root, true);
  L.call('xref--push!', [b.marker(pt)]);
  pushJump();
  return false;
}
CMD('consult-eglot-symbols', '', '', "Visit a symbol of the workspace, chosen from those this buffer's language server finds for what is typed (SPC p s), asked again as it changes; point's place is recorded first, for xref-go-back (M-,).", () => workspaceSymbols());

/* ---- completion ---- */

/* Inspect the first COMPLETION_MAX entries and show at most COMPLETION_SHOWN. Bound label, filter, sort,
   detail and edit text to COMPLETION_TEXT_MAX UTF-16 units before processing: drop an oversized item,
   or just omit its detail. The display label is cut at LABEL_MAX and its annotation at ANN_MAX.
   A word is looked for at most WORD_MAX characters back from point. */
const COMPLETION_MAX = 5000, COMPLETION_SHOWN = 200, COMPLETION_TEXT_MAX = 10_000, COMPLETION_EDITS_MAX = 100, LABEL_MAX = 200, ANN_MAX = 80, WORD_MAX = 256;
/* LSP's CompletionItemKind, the annotation of an item with no detail. */
const KINDS = ['', 'text', 'method', 'function', 'constructor', 'field', 'variable', 'class', 'interface', 'module', 'property', 'unit', 'value', 'enum', 'keyword', 'snippet', 'color', 'file', 'reference', 'folder', 'enum member', 'constant', 'struct', 'event', 'operator', 'type parameter'];
type LspPos = { line: number; character: number };
type LspRange = { start: LspPos; end: LspPos };
/* An item as kept: its label (made fit for the popup), what it is matched by (its filterText, else label, in lower
   case) and sorted by (its sortText, else label), the text it inserts, the range that text replaces (null: the
   word before point), its other edits (e.g. an import) and its annotation. */
interface CompletionItem {
  label: string; key: string; sort: string; text: string; range: LspRange | null; replace?: LspRange;
  extra: { range: LspRange; newText: string }[]; ann: string; snippet?: boolean; readOnly?: boolean;
}
/* A server's answer: the buffer, point when it was asked (REQ), the word's start there (START) and the word up to
   point then (HEAD); the text the server held (TEXT), its items in order and whether the server says typing more
   gives other items (INCOMPLETE). */
interface CompletionAnswer { b: EdBuffer; req: number; start: number; head: string; text: string; items: CompletionItem[]; incomplete: boolean }
interface FileCompletionAnswer extends CompletionAnswer { origin: () => boolean }
let answer: FileCompletionAnswer | null = null;
/* The one request while typing: where point was when it was scheduled, the shortest word that opens the popup,
   its debounce timer, then its request. */
interface BodyCompletion { target: ReadTarget; h: BodyHandle; start: number; ownerVer: number }
interface ListCompletion { target: ReadTarget; start: number; displayStart: number; context: Record<string, unknown> }
interface CompletionAsk extends InteractiveRead {
  b: EdBuffer; pt: number; ver: number; start: number; min: number; origin: () => boolean; body?: BodyCompletion; list?: ListCompletion;
}
let asking: CompletionAsk | null = null;

/* Snippets are data. Numeric tabstops carry a default (the first choice for a choice list); variables have
   only their literal fallback, never an editor/environment value. No transforms or evaluation. */
type SnippetParts = (string | { id: string | null; fallback?: SnippetParts })[];
type Snippet = { parts: SnippetParts; fields: Map<string, SnippetParts | undefined> };
/* Parse only the chosen candidate. The whole template must be supported before opening a field prompt. */
function parseSnippet(s: string): Snippet | null {
  const fields: Snippet['fields'] = new Map();
  const root: SnippetParts = [], stack = [root];
  let out = root, text = '', i = 0;
  const stop = /\$(\d+|[A-Za-z_][A-Za-z0-9_]*)/y, open = /\$\{(\d+|[A-Za-z_][A-Za-z0-9_]*)/y;
  const flush = () => { if (text) { out.push(text); text = ''; } };
  const add = (name: string, fallback?: SnippetParts) => {
    const id = /^\d/.test(name) ? name.replace(/^0+(?=\d)/, '') : null;
    flush();
    out.push({ id, fallback });
    if (id && id !== '0' && (!fields.has(id) || !fields.get(id) && fallback)) fields.set(id, fallback);
  };
  while (i < s.length) {
    const c = s[i];
    if (c === '\\' && i + 1 < s.length && '$}\\,|'.includes(s[i + 1])) { text += s[i + 1]; i += 2; continue; }
    if (c === '}' && stack.length > 1) { flush(); stack.pop(); out = stack[stack.length - 1]; i++; continue; }
    if (c === '$') {
      stop.lastIndex = open.lastIndex = i;
      const bare = stop.exec(s);
      if (bare) { add(bare[1]); i = stop.lastIndex; continue; }
      const braced = open.exec(s);
      if (braced) {
        const j = open.lastIndex;
        if (s[j] === '}') { add(braced[1]); i = j + 1; continue; }
        if (s[j] === ':') {
          const fallback: SnippetParts = [];
          add(braced[1], fallback); stack.push(fallback); out = fallback; i = j + 1; continue;
        }
        if (s[j] === '|' && /^\d/.test(braced[1])) {
          let k = j + 1, first = '', more = false;
          for (; k < s.length && !(s[k] === '|' && s[k + 1] === '}'); k++) {
            if (s[k] === '\\' && k + 1 < s.length) { if (!more) first += s[k + 1]; k++; }
            else if (s[k] === ',') more = true;
            else if (!more) first += s[k];
          }
          if (k === s.length) return null;
          add(braced[1], [first]); i = k + 2; continue;
        }
        return null; // Includes field and variable transforms.
      }
    }
    text += c; i++;
  }
  if (stack.length > 1) return null;
  flush();
  return { parts: root, fields };
}

/* Repeated tabstops share the first explicit default or the user's answer. Track $0 in that final text,
   not the wire template. Ordinary files use the same expansion without prompting. */
function renderSnippet(parts: SnippetParts, fields: Snippet['fields'], answers?: Map<string, string>, outer?: string) {
  let text = '', caret = -1, work = 0;
  const stack = [{ parts, at: 0, id: outer ?? null }], expanding = new Set(outer ? [outer] : []);
  while (stack.length) {
    const top = stack[stack.length - 1];
    if (top.at === top.parts.length) {
      if (top.id) expanding.delete(top.id);
      stack.pop(); continue;
    }
    const p = top.parts[top.at++];
    if (typeof p === 'string') text += p;
    else {
      const { id } = p;
      if (id === '0' && caret < 0) caret = text.length;
      const value = id ? answers?.get(id) : undefined;
      if (value !== undefined) text += value;
      else if (!id || !expanding.has(id)) {
        const fallback = id && id !== '0' ? fields.get(id) : p.fallback;
        if (fallback) {
          if (id) expanding.add(id);
          stack.push({ parts: fallback, at: 0, id });
        }
      }
    }
    if (text.length > COMPLETION_TEXT_MAX || ++work > 4 * COMPLETION_TEXT_MAX) refuseItem('its snippet expands past the size limit');
  }
  return { text, caret: caret < 0 ? text.length : caret };
}

function completionSnippet(it: CompletionItem) {
  return it.snippet ? parseSnippet(it.text) ?? refuseItem('read-only (unsupported snippet syntax)') : null;
}

/* A mirror can reach a default outside its original branch. Follow each shared default once, even
   for cyclic references; replacing a field with literal input removes only its outgoing references. */
function reachableSnippetFields({ parts, fields }: Snippet, answers: Map<string, string>) {
  const stack = [parts], reachable = new Set<string>();
  while (stack.length) for (const p of stack.pop()!) {
    if (typeof p === 'string') continue;
    const { id } = p;
    if (id && id !== '0') {
      if (reachable.has(id) || answers.has(id)) continue;
      reachable.add(id);
      const fallback = fields.get(id);
      if (fallback) stack.push(fallback);
    } else if (p.fallback) stack.push(p.fallback);
  }
  return reachable;
}

async function readCompletionSnippet(t: BodyEdit, view: EdBuffer, snippet: Snippet) {
  const { parts, fields } = snippet;
  if (!fields.size) return renderSnippet(parts, fields);
  const answers = new Map<string, string>();
  let reachable = reachableSnippetFields(snippet, answers);
  // Decimal strings keep even very large field numbers ordered without rounding.
  const ids = [...reachable].sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
  const cancel: EdPromptCancel = { cancelled: false, onCancel: null };
  const invalidate = () => { cancel.cancelled = true; cancel.onCancel?.(); };
  const surface = Ed.inlineSource(view) ?? view, anchor = surface.pt, frame = E.frame;
  const unlisten = Ed.onFrameEvent(({ type, frame: changedFrame, buffer }) => {
    const access = view.restriction;
    if (type === 'input-target-invalidated' ||
        type === 'point' && changedFrame === frame && buffer === surface && surface.pt !== anchor ||
        type === 'excerpt-retired' && buffer === view ||
        type === 'restriction' && buffer === view && (access?.s !== t.access?.s || access?.e !== t.access?.e))
      invalidate();
  });
  t.h.snippetPrompt = { ownerVer: t.ownerVer, cancel: invalidate };
  try {
    for (const id of ids) {
      if (!reachable.has(id)) continue;
      checkBodyEdit(t, view);
      const fallback = fields.get(id), initial = fallback ? renderSnippet(fallback, fields, answers, id).text : '';
      const display = oneLine(initial, ANN_MAX);
      let edited = false;
      const value = await Ed.readMini(`Snippet field ${cut(id, LABEL_MAX)}${display ? ` (${display})` : ''}: `, initial, null, {
        cancel, onChange: text => { if (text !== initial) edited = true; },
      });
      if (value.length > COMPLETION_TEXT_MAX) refuseItem('its snippet field is too long');
      // Leaving the prefilled value alone keeps its nested fields live. Clearing it is an override.
      if (edited || value !== initial) {
        answers.set(id, value);
        if (fallback?.some(p => typeof p !== 'string')) reachable = reachableSnippetFields(snippet, answers);
      }
    }
    checkBodyEdit(t, view);
    return renderSnippet(parts, fields, answers);
  } catch (e) {
    if (cancel.cancelled) refuseItem('its fence or editing target changed');
    throw e;
  } finally {
    delete t.h.snippetPrompt;
    unlisten();
  }
}
/* A Range of whole non-negative numbers, else null. */
function rangeOf(r: unknown): LspRange | null {
  const o = r && typeof r === 'object' ? r as { start?: { line?: unknown; character?: unknown }; end?: { line?: unknown; character?: unknown } } : null;
  const st = o ? o.start : undefined, en = o ? o.end : undefined;
  if (!st || !en || !isCount(st.line) || !isCount(st.character) || !isCount(en.line) || !isCount(en.character)) return null;
  return { start: { line: st.line, character: st.character }, end: { line: en.line, character: en.character } };
}
const oneLine = (t: string, n: number) => cut(clean(t).replace(/\s+/g, ' ').trim(), n);
/* One CompletionItem of an answer, or null when it is malformed or past the bounds. */
function itemOf(it: unknown, mode: 'file' | 'body' | 'body-read-only'): CompletionItem | null {
  if (!it || typeof it !== 'object') return null;
  const o = it as { label?: unknown; filterText?: unknown; sortText?: unknown; insertText?: unknown; insertTextFormat?: unknown; insertTextMode?: unknown;
    textEdit?: unknown; textEditText?: unknown; additionalTextEdits?: unknown; command?: unknown; detail?: unknown; kind?: unknown };
  const raw = o.label;
  if (typeof raw !== 'string' || raw.length > COMPLETION_TEXT_MAX) return null;
  const filter = typeof o.filterText === 'string' ? o.filterText : raw, sort = typeof o.sortText === 'string' ? o.sortText : raw;
  if (filter.length > COMPLETION_TEXT_MAX || sort.length > COMPLETION_TEXT_MAX) return null;
  const label = oneLine(raw, LABEL_MAX);
  if (!label) return null;
  const key = filter.toLowerCase();
  if (key.length > COMPLETION_TEXT_MAX) return null;
  const detail = typeof o.detail === 'string' && o.detail.length <= COMPLETION_TEXT_MAX ? oneLine(o.detail, ANN_MAX) : '';
  const kind = typeof o.kind === 'number' && Number.isInteger(o.kind) && o.kind > 0 && o.kind < KINDS.length ? KINDS[o.kind] : '';
  const ann = detail || kind;
  const readOnly = (reason = 'unsupported server edit'): CompletionItem | null => mode === 'file' ? null :
    { label, key, sort, text: '', range: null, extra: [], ann: `read-only (${reason})`, readOnly: true };
  if (mode !== 'file' && o.command != null) return readOnly('server commands are not run in code fences');
  if (mode === 'body-read-only' || mode === 'body' && (o.textEditText != null ||
      o.insertText != null && typeof o.insertText !== 'string' ||
      o.insertTextFormat != null && o.insertTextFormat !== 1 && o.insertTextFormat !== 2 ||
      o.insertTextMode != null && o.insertTextMode !== 1)) return readOnly();
  let text = typeof o.insertText === 'string' ? o.insertText : raw, range: LspRange | null = null, replace: LspRange | undefined;
  if (o.textEdit != null) {
    const te = o.textEdit as { newText?: unknown; range?: unknown; insert?: unknown; replace?: unknown };
    if (typeof te !== 'object' || typeof te.newText !== 'string') return readOnly();
    /* As in a file, prefer the InsertReplaceEdit's insert range: text after it stays. */
    range = rangeOf(te.range !== undefined ? te.range : te.insert);
    if (!range) return readOnly();
    if (mode === 'body') {
      if (hasUnsupportedEditMetadata(te)) return readOnly('annotated or interactive text edits are not supported in a fence');
      if (te.range === undefined) {
        replace = rangeOf(te.replace) ?? undefined;
        if (!replace) return readOnly();
      } else if (te.insert !== undefined || te.replace !== undefined) return readOnly();
    }
    text = te.newText;
  }
  if (text.length > COMPLETION_TEXT_MAX) return readOnly();
  const extra: CompletionItem['extra'] = [];
  if (o.additionalTextEdits != null) {
    if (!Array.isArray(o.additionalTextEdits) || o.additionalTextEdits.length > COMPLETION_EDITS_MAX) return readOnly();
    for (const e of o.additionalTextEdits) {
      if (mode === 'body' && hasUnsupportedEditMetadata(e))
        return readOnly('annotated or interactive text edits are not supported in a fence');
      const range = rangeOf(e?.range), newText: unknown = e?.newText;
      if (!range || typeof newText !== 'string' || newText.length > COMPLETION_TEXT_MAX) return readOnly();
      extra.push({ range, newText });
    }
  }
  return { label, key, sort, text, range, replace, extra, ann, snippet: o.insertTextFormat === 2 };
}
/* The answer RES (a list of items, or a CompletionList) to a request about B at REQ, the word from START, the
   server holding TEXT: its items by sortText, then label. */
function answerOf(b: EdBuffer, req: number, start: number, text: string, res: unknown, body = false): CompletionAnswer {
  const obj = !Array.isArray(res) && res && typeof res === 'object' ? res as { items?: unknown; isIncomplete?: unknown; itemDefaults?: unknown } : null;
  const list = Array.isArray(res) ? res : Array.isArray(obj?.items) ? obj.items : [];
  const defaults = obj?.itemDefaults;
  const defaultEdit = body && defaults != null && (typeof defaults !== 'object' || 'editRange' in defaults ||
    'insertTextFormat' in defaults && defaults.insertTextFormat !== 1 || 'insertTextMode' in defaults && defaults.insertTextMode !== 1);
  const mode = !body ? 'file' : defaultEdit ? 'body-read-only' : 'body';
  const items: CompletionItem[] = [];
  for (let i = 0, n = Math.min(list.length, COMPLETION_MAX); i < n; i++) {
    const x = itemOf(list[i], mode);
    if (x) items.push(x);
  }
  const by = (a: string, c: string) => (a < c ? -1 : a > c ? 1 : 0);
  items.sort((x, y) => by(x.sort, y.sort) || by(x.label, y.label));
  return { b, req, start, head: text.slice(start, req), text, items, incomplete: obj?.isIncomplete === true };
}

/* The start of the word before point, or null if a complete prefix cannot be read within the bound. */
const WORD_CHAR = /[\p{L}\p{N}_$]/u, LISP_CHAR = /[\p{L}\p{N}_\-!?*<>=+\/.:$]/u;
function wordStart(b: EdBuffer, pt = b.pt, floor = b.excerpt ? b.restriction?.s ?? 0 : 0) {
  const t = b.rope, re = Ed.isLisp(b) ? LISP_CHAR : WORD_CHAR;
  if (EdOT.splitsPair(t, pt)) return null;
  const limit = pt - WORD_MAX;
  let s = pt;
  while (s > floor) {
    const p = s - (s > floor + 1 && EdOT.splitsPair(t, s - 1) ? 2 : 1);
    if (!re.test(t.slice(p, s))) break;
    if (p < limit) return null;
    s = p;
  }
  return s;
}
const badCompletionPrefix = 'its prefix is too long or not on a character boundary';
/* Whether B's server completes in it now: it runs and gives completions. */
function completes(b: EdBuffer) {
  const s = ofBuffer.get(b);
  return !!s && s.state === 'running' && !!(s.capabilities || {}).completionProvider;
}
/* Bind to a selection and document incarnation, not a document revision: an answer
   can still be filtered as more of its word is typed in the originating window. */
function fileCompletionOrigin(b: EdBuffer, s = ofBuffer.get(b)!) {
  const window = E.sel, frame = E.frame, generation = Ed.inputGeneration();
  const d = docs.get(b), file = b.file, mode = b.mode, conn = s.conn;
  return () => cur() === b && E.sel === window && window?.buffer === b && E.frame === frame &&
    Ed.inputGeneration() === generation && b.file === file && b.mode === mode && docs.get(b) === d &&
    ofBuffer.get(b) === s && s.state === 'running' && s.conn === conn && conn?.closed() === null;
}
/* Whether A still answers about B's word: point at or after where it was asked, the word starting where it did and
   as it was up to there (word characters typed on since). Cheap, for each key: a list shown that no longer fits
   the text is refused when an item is inserted, which checks the whole text. */
function fits(a: FileCompletionAnswer, b: EdBuffer, start: number) {
  return a.b === b && a.origin() && b.pt >= a.req && start === a.start && b.rope.slice(a.start, a.req) === a.head;
}
/* The candidates of A for B's word as typed now: the items it matches the start of (ignoring case), then those
   holding it, each in A's order. */
function candidatesOf(a: CompletionAnswer, b: EdBuffer, apply: (it: CompletionItem, b: EdBuffer) => Promise<void> | void): EdCompletion[] {
  const typed = b.rope.slice(a.start, b.pt).toLowerCase(), first: CompletionItem[] = [], then: CompletionItem[] = [];
  for (const it of a.items) {
    const k = it.key.indexOf(typed);
    if (k === 0) first.push(it); else if (k > 0 && then.length < COMPLETION_SHOWN) then.push(it);
    if (first.length >= COMPLETION_SHOWN) break;
  }
  return first.concat(then).slice(0, COMPLETION_SHOWN).map(it => ({ text: it.label, score: 0, ann: it.ann, apply: buf => apply(it, buf) }));
}
/* The popup over A's candidates in B (AUTO: opened by typing), when it has any. */
function showAnswer(a: CompletionAnswer, b: EdBuffer, auto: boolean, apply: (it: CompletionItem, view: EdBuffer) => Promise<void> | void) {
  const cs = candidatesOf(a, b, apply);
  if (!cs.length) return false;
  Complete.show(a.start, b.rope.slice(a.start, b.pt), cs, auto, b);
  Ed.scheduleRender();
  return true;
}
function showFileAnswer(a: FileCompletionAnswer, auto: boolean) {
  return showAnswer(a, a.b, auto, (it, view) => insertItem(a, it, view));
}

/* Why an item is not inserted: nothing has changed. */
const refuseItem = (why: string): never => signal('user-error', `The completion is not inserted: ${why}`) as never;
/* Insert IT of A in B: its text over its range (the word before point when it has none), the range's end moved on
   by what was typed since the server answered, and its other edits; all or none, as one batch (the command's undo
   step), point at its final tabstop or the end. Refused when the text is no longer the server's with the word typed on, when its
   range is not on point's line around where it was asked (LSP's rule: a server may not replace text elsewhere
   through it), and when an other edit runs past the end, ends before it starts, overlaps another or the item's. */
function insertItem(a: FileCompletionAnswer, it: CompletionItem, b: EdBuffer) {
  if (a.b !== b || !a.origin()) refuseItem('its window or document changed');
  if (globalThis.EdCursors?.replaying()) refuseItem('its edit cannot run during multiple-cursor replay');
  Ed.checkRO(b);
  const typed = b.pt - a.req;
  if (b.pt < a.req || b.rope.slice(0, a.req) !== a.text.slice(0, a.req) || b.rope.slice(b.pt) !== a.text.slice(a.req))
    refuseItem('the buffer has changed since its server answered');
  if (wordStart(b) === null) refuseItem(badCompletionPrefix);
  const { at, lines } = offsetsIn(a.text), here = position(a.text, a.req);
  let ms = a.start, me = a.req;
  if (it.range) {
    const r = it.range;
    if (r.start.line !== here.line || r.end.line !== here.line || byPlace(r.start, here) > 0 || byPlace(r.end, here) < 0)
      refuseItem('its edit is not on the line of point, around where it was asked');
    ms = at(r.start.line, r.start.character, true); me = at(r.end.line, r.end.character, true);
    if (ms < 0 || me < 0) refuseItem('its edit has an invalid UTF-16 position');
  }
  const snippet = completionSnippet(it);
  const { text, caret } = snippet ? renderSnippet(snippet.parts, snippet.fields) : { text: it.text, caret: it.text.length };
  if (!textGap(text, caret)) refuseItem('its final tabstop splits a Unicode character or CRLF');
  /* in the text as it is now: before the item's range as the server had it, after it moved on by what was typed */
  /* RANK: 0 an other edit before the item's text, 1 the item's, 2 one after it; I the server's order */
  const main = { s: ms, e: me + typed, text, rank: 1, i: 0 };
  const all = [main];
  for (const [i, { range: x, newText }] of it.extra.entries()) {
    if (x.start.line >= lines || x.end.line >= lines) refuseItem(`one of its other edits is past the last line, ${lines}`);
    if (byPlace(x.end, x.start) < 0) refuseItem('one of its other edits ends before it starts');
    const s = at(x.start.line, x.start.character, true), e = at(x.end.line, x.end.character, true);
    if (s < 0 || e < 0) refuseItem('one of its other edits has an invalid UTF-16 position');
    if (e <= ms) all.push({ s, e, text: newText, rank: 0, i });
    else if (s >= me) all.push({ s: s + typed, e: e + typed, text: newText, rank: 2, i });
    else refuseItem('one of its other edits overlaps its text');
  }
  /* by place; at one place an insertion first (an other edit's before the item's), then the server's order, as
     opsOf: the item's text never overlaps an other edit, so two that overlap are other edits */
  const empty = (x: typeof main) => (x.e === x.s ? 0 : 1);
  all.sort((x, y) => x.s - y.s || empty(x) - empty(y) || x.rank - y.rank || x.i - y.i);
  for (let k = 1; k < all.length; k++) if (all[k].s < all[k - 1].e) refuseItem('two of its other edits overlap');
  /* from the last to the first, so each place is of the text as it was and each edit at one place goes in front
     of those after it */
  const ops = all.slice().reverse().map(x => [x.s, x.e - x.s, x.text] as EdEditOp);
  Ed.applyOps(b, ops);
  b.modified = true;
  b.pt = main.s + caret + all.reduce((n, x) => n + (x.rank === 0 ? x.text.length - (x.e - x.s) : 0), 0);
}

function completionRanges(t: BodyEdit | ListEdit, prefix: number, it: CompletionItem) {
  if (it.readOnly) refuseItem(it.ann);
  const here = position(t.text, t.target.pt), range = it.range ?? { start: position(t.text, prefix), end: here };
  if (range.start.line !== here.line || range.end.line !== here.line ||
      byPlace(range.start, here) > 0 || byPlace(range.end, here) < 0)
    refuseItem('its edit is not on the line of point, around where it was asked');
  const { at } = offsetsIn(t.text), start = at(range.start.line, range.start.character, true);
  const end = at(range.end.line, range.end.character, true);
  const r = it.replace;
  if (r && (byPlace(r.start, range.start) !== 0 || r.end.line !== here.line || byPlace(r.end, range.end) < 0))
    refuseItem('its insert range is not a prefix of its replace range');
  const replaceEnd = r ? at(r.end.line, r.end.character, true) : end;
  if (start < 0 || end < 0 || replaceEnd < 0) refuseItem('its edit has an invalid UTF-16 position');
  const check = (s: number, e: number) => {
    if ('h' in t) {
      if (t.access && (s < t.access.s || e > t.access.e)) refuseItem('its edit is outside the accessible fence range');
    } else checkListRange(t, s, e);
  };
  check(start, replaceEnd);
  // Account for earlier splices when placing point in the inserted text. The common writer checks the
  // entire batch before applying it. Completion also forbids two insertions at the same offset.
  let point = start;
  const inserts = it.extra.length ? new Set<number>(start === end ? [start] : []) : null;
  for (const { range: r, newText } of it.extra) {
    const s = at(r.start.line, r.start.character, true), e = at(r.end.line, r.end.character, true);
    if (s < 0 || e < s) refuseItem('one of its other edits has an invalid range');
    check(s, e);
    if (s === e) {
      if (inserts!.has(s)) refuseItem('two of its edits overlap');
      inserts!.add(s);
    }
    if (e <= start) point += newText.length + s - e;
  }
  return { range, point };
}
async function insertBodyItem(t: BodyEdit, prefix: number, it: CompletionItem, view: EdBuffer) {
  checkBodyEdit(t, view);
  Ed.checkRO(view);
  if (globalThis.EdCursors?.replaying()) refuseItem('it cannot run during multiple-cursor replay');
  const { range, point } = completionRanges(t, prefix, it);
  const snippet = completionSnippet(it);
  const { text, caret } = snippet ? await readCompletionSnippet(t, view, snippet) : { text: it.text, caret: it.text.length };
  if (!textGap(text, caret)) refuseItem('its final tabstop splits a Unicode character or CRLF');
  applyBodyEdits(t, [...it.extra, { range, newText: text }], view);
  Ed.afterTextPublication(view, () => { view.pt = point + caret; });
}

/* Display candidates even for a read-only fence. Application must still be bound to the exact source
   revision, document, caret and selection; an inline popup is accepted through its editing facade. */
async function askBodyCandidates(c: BodyCompletion, context: Record<string, unknown>, auto: boolean, pending?: CompletionAsk) {
  const { h, target, start, ownerVer } = c, { b, pt } = target;
  const valid = () => target.valid() && b.pt === pt && h.owner.ver === ownerVer &&
    (!pending || asking === pending && !E.mini && typing(cur()));
  const wait = pending ? trackRead(pending) : quittable;
  try {
    if (!valid()) return true;
    const t = await captureBodyEdit(target, 'completionProvider', 'completions', ownerVer, wait);
    if (!valid()) return true;
    const res = await requestBodyEdit(t, 'textDocument/completion', { position: position(t.text, pt), context }, wait);
    if (!valid()) return true;
    return showAnswer(answerOf(b, pt, start, t.text, res, true), b, auto, (it, view) => insertBodyItem(t, start, it, view));
  } catch (e) {
    if (!L.isQuit(e) && !valid()) return true;
    throw e;
  }
}

function completionContext(b: EdBuffer, start: number, s: Session) {
  if (start !== b.pt) return { triggerKind: 1 };
  const cp = s.capabilities?.completionProvider;
  const triggers = cp && typeof cp === 'object' && 'triggerCharacters' in cp ? cp.triggerCharacters : undefined;
  const prev = b.pt > (b.restriction?.s ?? 0) ? b.rope.slice(b.pt - 1, b.pt) : '';
  return prev && Array.isArray(triggers) && triggers.includes(prev) ? { triggerKind: 2, triggerCharacter: prev } : null;
}

function listCompletionAt(b: EdBuffer, create: boolean): ListCompletion | null {
  const origin = listOrigin(b);
  if (!origin) return null;
  const { item: { source, lo, base, start: sourceStart }, point } = origin;
  if (!listSession(origin) && (!create || !hasBodyServer(source, point) || point === lo || /\s/.test(source.rope.charAt(point - 1)))) return null;
  const target = readListTarget(origin, create), doc = documentBuffer(target), h = target.body, s = ofBuffer.get(doc)!;
  if (s.state === 'running' ? !s.capabilities?.completionProvider : !create) return null;
  let floor = lo;
  if (h) {
    let a = 0, z = target.pt;
    while (a < z) {
      const m = a + ((z - a) >> 1), at = Ed.excerptSourcePoint(doc, m);
      if (at !== null && at < lo) a = m + 1; else z = m;
    }
    floor = a;
  }
  const start = wordStart(doc, target.pt, floor);
  if (start === null) return refuseItem(badCompletionPrefix);
  const before = target.pt > floor ? doc.rope.charAt(target.pt - 1) : '';
  const cp = s.capabilities?.completionProvider;
  const triggers = cp && typeof cp === 'object' && 'triggerCharacters' in cp ? cp.triggerCharacters : undefined;
  const context = start !== target.pt || s.state !== 'running' ? { triggerKind: 1 } :
    before && Array.isArray(triggers) && triggers.includes(before) ? { triggerKind: 2, triggerCharacter: before } : null;
  if (!context) return null;
  const phys = h ? Ed.excerptSourcePoint(doc, start) : start;
  return phys === null ? null : { target, start, displayStart: phys - sourceStart + base, context };
}

async function askListCandidates(c: ListCompletion, pending?: CompletionAsk) {
  const { target, start, displayStart, context } = c, { b, pt } = target;
  const valid = () => target.valid() && (!pending || asking === pending && !E.mini && typing(b));
  const wait = pending ? trackRead(pending) : quittable;
  try {
    if (!valid()) return true;
    const t = await captureListEdit(target, 'completionProvider', 'completions', wait);
    if (!valid()) return true;
    const res = await requestListEdit(t, 'textDocument/completion', { position: position(t.text, pt), context }, wait);
    if (!valid()) return true;
    const a = answerOf(b, pt, start, t.text, res, true);
    return showAnswer({ ...a, start: displayStart }, b, !!pending, async (it, view) => {
      if (view !== b) return refuseItem('its excerpt or window changed');
      checkListEdit(t);
      const { range, point } = completionRanges(t, start, it), snippet = completionSnippet(it);
      const { text, caret } = snippet ? renderSnippet(snippet.parts, snippet.fields) : { text: it.text, caret: it.text.length };
      if (!textGap(text, caret)) return refuseItem('its final tabstop splits a Unicode character or CRLF');
      applyListWorkspaceEdit(t, { changes: { [t.doc.uri]: [...it.extra, { range, newText: text }] } }, undefined, point + caret);
    });
  } catch (e) {
    if (!L.isQuit(e) && !valid()) return true;
    throw e;
  }
}

function cancelCompletion() {
  const c = asking;
  asking = null;
  if (!c) return;
  if (c.timer) clearTimeout(c.timer);
  c.cancel?.();
}
/* B no longer uses its server: nothing more asked of it, its answer forgotten. */
function forgetCompletion(b: EdBuffer) {
  if (asking && (asking.b === b || asking.body?.h.view === b || asking.list && documentBuffer(asking.list.target) === b)) cancelCompletion();
  if (answer && answer.b === b) answer = null;
}
/* Ask about point in B after timing.completion, the request scheduled before cancelled. */
function scheduleCompletion(b: EdBuffer, min: number, start: number, body?: BodyCompletion, list?: ListCompletion) {
  cancelCompletion();
  const c: CompletionAsk = { b, pt: b.pt, ver: b.ver, start, min, timer: null, body, list,
    origin: (body ?? list)?.target.valid ?? fileCompletionOrigin(b) };
  c.timer = setTimeout(() => askCompletion(c), timing.completion);
  asking = c;
}
/* Whether the popup may open in B now: it is current and typed in, no minibuffer. */
const mayShow = (b: EdBuffer) => cur() === b && !E.mini && typing(b);
const currentCompletionAsk = (c: CompletionAsk) => c.origin() && !E.mini && typing(cur()) &&
  (!!c.body || c.b.pt === c.pt && c.b.ver === c.ver);
/* The debounce of C ran out: the pending change sent, then the request, when point is still where C was
   scheduled. Its answer opens the popup when point is still there; with no candidate, or an error, the words and file names
   are tried. */
function askCompletion(c: CompletionAsk) {
  c.timer = null;
  if (asking !== c) return;
  const b = c.b;
  if (c.list) {
    const finish = (shown: boolean) => {
      if (asking !== c) return;
      const active = currentCompletionAsk(c);
      asking = null;
      if (!shown && active) { Complete.open(b, true, c.min); Ed.scheduleRender(); }
    };
    void askListCandidates(c.list, c).then(finish, () => finish(false));
    return;
  }
  if (c.body) {
    const { h, target, ownerVer } = c.body;
    const finish = (shown: boolean) => {
      if (asking !== c) return;
      asking = null;
      if (!shown && target.valid() && !E.mini && typing(cur()) && h.owner.ver === ownerVer) {
        Complete.open(b, true, c.min);
        Ed.scheduleRender();
      }
    };
    void askBodyCandidates(c.body, { triggerKind: 1 }, true, c).then(finish, () => finish(false));
    return;
  }
  if (!currentCompletionAsk(c)) { asking = null; return; }
  flush(b);
  if (!currentCompletionAsk(c)) { asking = null; return; }
  const conn = ofBuffer.get(b)!.conn!;
  const { pt: req, start } = c, text = b.text, again = !!answer && answer.incomplete && fits(answer, b, start);
  let request: LspRpcRequest;
  try { request = conn.request('textDocument/completion', { ...docParams(b), context: { triggerKind: again ? 3 : 1 } }, { timeout: timing.request }); }
  catch (e) { asking = null; return; }
  c.cancel = () => request.cancel();
  request.then(res => {
    if (asking !== c) return;
    asking = null;
    if (!currentCompletionAsk(c)) return;
    answer = { ...answerOf(b, req, start, text, res), origin: c.origin };
    if (!showFileAnswer(answer, true)) { Complete.open(b, true, c.min); Ed.scheduleRender(); }
  }, () => {
    if (asking !== c) return;   // cancelled: nothing shown
    asking = null;
    /* A timeout or an error answer: try the words and file names, as for an empty answer. */
    if (currentCompletionAsk(c)) { Complete.open(b, true, c.min); Ed.scheduleRender(); }
  });
}
Complete.setSource({
  /* after a key typed: the answer kept, filtered again, while it fits (asked again when incomplete); else a
     request once the keys stop. A word shorter than MIN is the words' and file names' (a path). */
  typed(b, min) {
    if (b.excerptList) {
      const c = listCompletionAt(b, false);
      if (!c || b.pt - c.displayStart < min) return false;
      scheduleCompletion(b, min, c.displayStart, undefined, c);
      return true;
    }
    const fence = inFenceBody(b), h = fence && b.excerpt ? bodyFor(b, false) : null;
    if (fence ? !h || h.s.state !== 'running' || !h.s.capabilities?.completionProvider : !completes(b)) return false;
    const start = wordStart(b);
    if (start === null || b.pt - start < min) {
      cancelCompletion();
      return start === null; // A truncated prefix must not reach the local sources either.
    }
    if (h) {
      scheduleCompletion(b, min, start, { h, target: readTarget(b, false), start, ownerVer: h.owner.ver });
      return true;
    }
    const a = answer && fits(answer, b, start) ? answer : null;
    if (!a) { answer = null; scheduleCompletion(b, min, start); return true; }
    if (a.incomplete) scheduleCompletion(b, min, start);
    return showFileAnswer(a, true) || a.incomplete;
  },
  /* TAB and C-SPC: ask about the word before point, or after a character the server names as a trigger */
  ask(b) {
    const display = Ed.listLanguageDisplay(b) ?? (b.excerptList ? b : null);
    if (display) {
      const c = listCompletionAt(display, true);
      if (!c) return null;
      cancelCompletion();
      return askListCandidates(c);
    }
    const fence = inFenceBody(b);
    if (fence && !b.excerpt) return signal('user-error', 'Complete from inside the code fence');
    if (!fence && !completes(b)) return null;
    const start = wordStart(b);
    if (start === null) {
      cancelCompletion();
      return refuseItem(badCompletionPrefix);
    }
    if (fence) {
      const active = existingBody(b);
      // TAB also calls us at indentation. With neither a word nor a
      // known trigger, leave it synchronous and let the language cycle indent.
      if (!active && start === b.pt && (start === (b.restriction?.s ?? 0) || /\s/.test(b.rope.charAt(start - 1)))) return null;
      if (!active && !hasBodyServer(b)) return null;
      const h = bodyFor(b, true);
      if (!h || h.s.state === 'running' && !h.s.capabilities?.completionProvider) return null;
      const context = h.s.state === 'running' ? completionContext(b, start, h.s) : { triggerKind: 1 };
      if (!context) return null;
      cancelCompletion();
      return askBodyCandidates({ h, target: readTarget(b, false), start, ownerVer: h.owner.ver }, context, false);
    }
    const s = ofBuffer.get(b)!, context = completionContext(b, start, s);
    if (!context) return null;
    cancelCompletion();
    return (async () => {
      const pt = b.pt, ver = b.ver, origin = fileCompletionOrigin(b, s);
      const moved = () => !origin() || b.pt !== pt || b.ver !== ver;
      if (moved()) return true;
      flush(b);
      if (moved()) return true;
      const text = b.text;
      let res: unknown;
      /* An error after moving on is dropped as an answer is; else complete.ts tries the words. */
      try { res = await quittable(s.conn!.request('textDocument/completion', { ...docParams(b), context }, { timeout: timing.request })); }
      catch (e) { if (!L.isQuit(e) && moved()) return true; throw e; }
      if (moved()) return true;
      answer = { ...answerOf(b, pt, start, text, res), origin };
      if (!showFileAnswer(answer, false)) return false;
      if (E.corfu!.cands.length === 1) await Complete.accept();
      return true;
    })();
  },
});
/* After each command: the request waiting is cancelled once point moved, the text changed (but by the key that
   scheduled it), B is no longer current or typed in; the answer kept is forgotten once its buffer is not current
   or typed in (Normal state: the next insertion asks afresh). */
const prevPostCompletion = H.postCommand;
H.postCommand = (def, b0, failed) => {
  const prior = asking;
  if (prevPostCompletion) prevPostCompletion(def, b0, failed);
  if (E.depth > 0) return;
  if (answer && (!mayShow(answer.b) || !answer.origin())) answer = null;
  if (!asking || asking !== prior) return;
  if (!currentCompletionAsk(asking)) cancelCompletion();
};

/* ---- Scheme and commands ---- */

/* The elements of V when it is a proper list, else null: an improper list, a circular one (two pointers, the slow
   one a step for the fast one's two, so a cycle in the cdrs ends the walk) and a non-list alike. */
function listItems(v: SchemeValue): SchemeValue[] | null {
  const r = listWalk(v);
  return typeof r === 'string' ? null : r;
}
/* listItems's walk: the elements, or why V is no proper list. */
function listWalk(v: SchemeValue): SchemeValue[] | 'improper' | 'circular' {
  const out: SchemeValue[] = [];
  let slow = v;
  for (let x = v; ; ) {
    if (!(x instanceof L.S.Pair)) return x === L.S.NIL ? out : 'improper';
    out.push(x.car); x = x.cdr;
    if (!(x instanceof L.S.Pair)) return x === L.S.NIL ? out : 'improper';
    out.push(x.car); x = x.cdr;
    slow = (slow as SchemePair).cdr;
    if (x === slow) return 'circular';
  }
}
/* Whether the improper list V holds atoms only (no pair or vector in a car or at its end): one that is safe to
   write out. */
function flat(v: SchemePair): boolean {
  const atom = (x: SchemeValue) => !(x instanceof L.S.Pair) && !Array.isArray(x);
  let x: SchemeValue = v;
  for (; x instanceof L.S.Pair; x = x.cdr) if (!atom(x.car)) return false;
  return atom(x);
}
/* JSON of the Scheme value V, a server's settings: an alist with symbol keys an object (of a key given twice the
   first, as assq finds it), a vector or another proper list an array, a string, a finite number, #t or #f. Anything
   else (a symbol, a character, a procedure, '() as neither object nor array, an improper or circular list, an exact
   integer past 2^53, which is a BigInt, a nesting past 32) signals lsp-error. */
function settingsJson(name: string, v: SchemeValue, depth = 0): unknown {
  const bad = (why: string) => signal('lsp-error', `define-language-server: the settings of ${name} ${why}`);
  if (depth > 32) bad('nest past 32 levels');
  if (typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : bad(`hold ${L.S.write(v)}, which is no JSON number`);
  if (typeof v === 'bigint') bad(`hold ${v}, past a safe integer`);   // an exact integer within 2^53 is a number
  if (Array.isArray(v)) return v.map(x => settingsJson(name, x, depth + 1));
  const items = v instanceof L.S.Pair ? listWalk(v) : null;
  if (Array.isArray(items)) {
    if (items.every(x => x instanceof L.S.Pair && x.car instanceof L.S.Sym)) {
      const o: Record<string, unknown> = {};
      for (const x of items as SchemePair[]) {
        const key = (x.car as SchemeSym).name, value = settingsJson(name, x.cdr, depth + 1);
        /* of a key given twice the first, as assq finds it: a later one is shadowed (though refused like any other
           when it is no JSON); defined, not assigned: a key __proto__ is a key like any other */
        if (!Object.prototype.hasOwnProperty.call(o, key)) Object.defineProperty(o, key, { value, enumerable: true, writable: true, configurable: true });
      }
      return o;
    }
    return items.map(x => settingsJson(name, x, depth + 1));
  }
  /* a circular list is not written out: it has no end to write. An improper one is when it is flat (the writer
     follows cars with no guard against a cycle through them), with the likeliest cause named: an object's entry
     whose key is no symbol (a string, say) is a pair, not an alist */
  if (items === 'circular') bad('hold a circular list, which is no JSON');
  if (items === 'improper') bad(`hold ${flat(v as SchemePair) ? L.S.write(v).slice(0, 80) + ', ' : ''}an improper list, which is no JSON (an object's keys are symbols)`);
  return bad(`hold ${L.S.write(v).slice(0, 80)}, which is no JSON`);
}
function hasBodyServer(b: EdBuffer, pt = b.pt) {
  const owner = b.excerpt ? b.excerpt.source : b, bounds = owner && bodyBounds(b, pt);
  if (!owner || !bounds || Ed.proc.refusal() || !rootOf(owner)) return false;
  const mode = L.call('fence-language-mode', [bounds.lang]);
  return mode instanceof L.S.Sym && !!serverForMode(mode.name);
}
D('%lsp-body-server?', '', 'Is point in a local fence whose editing mode has a declared language server? Does not attach or start a process.', () => {
  const b = cur(), origin = b.excerptList ? listOrigin(b) : null;
  return origin ? hasBodyServer(origin.item.source, origin.point) : hasBodyServer(b);
});
D('%lsp-declare', 'NAME MODES COMMAND [SETTINGS]', 'Declare the language server NAME for the major modes MODES, run as the argv COMMAND, with SETTINGS (a value, or a procedure of the root) when given (define-language-server, scm/lsp.scm).',
  ([n, m, c, st]: SchemeValue[]) => {
    const name = n instanceof L.S.Sym ? n.name : n;
    /* a :modes or :command that is no proper list (a circular one too) is an empty one, which define refuses */
    const modes = (listItems(m) || []).map(x => (x instanceof L.S.Sym ? x.name : x));
    /* nothing of the settings is looked at while the image replays: the declaration is skipped */
    const settings = st === undefined || Ed.proc.replaying() ? null
      : typeof st === 'function' ? (root: string) => settingsJson(String(name), L.apply(st, [root]))
      : settingsJson(String(name), st);
    return define(name as string, modes as string[], (listItems(c) || []) as string[], settings) ? n : false;
  });
D('lsp--kill-buffer', '', 'kill-buffer-hook: the current buffer no longer uses its language server (didClose).', () => { detach(cur()); return false; });
L.addHook('kill-buffer-hook', intern('lsp--kill-buffer'));
D('lsp--ensure', '', "find-file-hook and after-change-major-mode-hook: turn eglot-mode on in the current buffer when a language server is declared for its mode, starting the server for its project when none runs there; off when none is.", () => { ensure(cur()); return false; });
L.addHook('find-file-hook', intern('lsp--ensure'));
L.addHook('after-change-major-mode-hook', intern('lsp--ensure'));

Ed.defineMinorMode({ name: 'eglot-mode', variable: MODE_VAR, pretty: 'Eglot',
  doc: "Toggle this buffer's use of the language server declared for its mode (define-language-server): on, the server for its project is started when none runs there and is told of the buffer's text and each change, save and close; off, it is told the buffer closed. In a code fence or its excerpt, toggle that occurrence instead of the note. Visiting a file turns it on when a server is declared for the file's mode. The buffer state is eglot-enabled.",
  redirect: (b: EdBuffer, decide: (was: boolean) => boolean) => {
    if (b.excerptList) {
      const origin = listOrigin(b);
      if (!origin) return signal('user-error', 'Point is not in an accessible excerpt');
      const { item: { source }, point } = origin, had = existingBody(source, point);
      if (had || bodyBounds(source, point)) {
        const on = decide(!!had);
        if (on) bodyFor(source, true, true, point); else if (had) releaseBody(had);
        return on;
      }
      const on = decide(ofBuffer.has(source));
      if (on) start(source, true); else detach(source);
      return on;
    }
    if (!inFenceBody(b)) return undefined;
    const had = existingBody(b), on = decide(!!had);
    try {
      if (on) bodyFor(b, true, true);
      else if (had) releaseBody(had);
    } finally { if (b.excerpt) setFlag(b, !!existingBody(b)); }
    return on;
  },
  body: (on: boolean, b: EdBuffer) => {
    if (!on) { detach(b); return; }
    try { start(b, true); } catch (e) { setFlag(b, false); throw e; }
  } });

const sessionHere = () => {
  const b = cur(), origin = b.excerptList ? listOrigin(b) : null;
  const s = origin ? listSession(origin) : inFenceBody(b) ? existingBody(b)?.s : ofBuffer.get(b);
  if (!s) signal('user-error', 'No language server for this buffer (M-x eglot starts one)');
  return s!;
};
CMD('eglot', '', '', "Start the language server for this buffer's mode in its project, or use the one already running there. A project tool may require trust; C-g quits the wait for startup.", () => {
  const had = new Map([...sessions.values()].map(s => [s, s.state]));
  /* what is refused at once (no server, the image's replay) throws here, before any wait */
  const s = startHere(cur(), true);
  const was = had.get(s);
  if (!was || was === 'failed') return quittable(s.launching!).then(() => false);
  Ed.message(`${label(s)}: ${s.state === 'running' ? 'already running' : s.state}`);
  return false;
});
CMD('eglot-shutdown', '', '', "Shut down this buffer's language server.", () => { void shutdown(sessionHere()); return false; });
CMD('eglot-shutdown-all', '', '', 'Shut down every language server.', () => { void shutdownAll(); return false; });
CMD('eglot-reconnect', '', '', "Shut down this buffer's language server and start it again, resolving the project tool and environment afresh.", async () => {
  const s = await reconnect(sessionHere(), true);
  if (s) await quittable(s.launching!);
  return false;
});
CMD('eglot-stderr-buffer', '', '', "Show the last of what this buffer's language server wrote to its error output.", () => {
  const s = sessionHere();
  const b = Ed.getBufferCreate(`*EGLOT ${s.name} stderr*`);
  b.readOnly = false; b.text = s.err.slice(-STDERR_MAX); b.readOnly = true; b.modified = false;
  Ed.clearUndo(b); Ed.clearEditLog(b);
  Ed.setWindowBuffer(b);
  return false;
});

Ed.lsp = {
  timing, uri, define, serverFor, rootOf, ready, shutdown, shutdownAll, reconnect, languageId,
  documentAt, prepareDocument,
  start: b => startHere(b),
  flush: b => {
    flush(b);
    if (b.excerptList) {
      const origin = listOrigin(b);
      if (origin) flush(existingBody(origin.item.source, origin.point)?.view ?? origin.item.source);
      return;
    }
    if (b.excerpt) { const h = existingBody(b); if (h) flush(h.view); }
    else for (const h of bodyHandles.values()) if (h.owner === b) flush(h.view);
  },
  servers: () => [...servers.values()],
  sessions: () => [...sessions.values()],
  /* the suites: whether PATTERN (a server's glob, braces expanded) matches the path P; null for a pattern refused */
  globMatches: (pattern, p) => { const w = watcherOf({ globPattern: pattern }); return w ? w.alts.some(a => globMatch(a.parts, p)) : null; },
  sessionOf: b => {
    const origin = b.excerptList ? listOrigin(b) : null;
    return (origin ? listSession(origin) : bodyFor(b, false)?.s ?? ofBuffer.get(b)) ?? null;
  },
  stderr: s => (s as Session).err.slice(-STDERR_MAX),
  diagnostics: diagnosticsOf,
};
})();
