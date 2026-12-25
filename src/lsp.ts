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
// Disk-only read incarnations are never didOpen documents (in particular, not workspace-edit targets).
const diskDocs = new WeakMap<EdBuffer, ReadDocument>();
const readDocument = (b: EdBuffer) => docs.get(b) ?? diskDocs.get(b);
// New location visitors are not workspace members. A root permits adoption on a
// selected in-project jump; null (external or diagnostic) requires an explicit visit.
const navigationOnly = new WeakMap<EdBuffer, string | null>();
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
interface ReadDocument {
  s: Session; gen: number; file: string; mode: string; uri: string; path: string; canonical: string | null;
}
/* A document's identity and exact last-sent version and text; CHECKED is the buffer version last considered by
   flush, which can advance without SENT when nothing went on the wire. */
interface Doc extends ReadDocument {
  opened: number; checked: number; matchesSent: boolean; sent: number; text: string; sync: Sync;
  timer: ReturnType<typeof setTimeout> | null;
  held?: HeldDoc;
}

/* A reader pins the existing excerpt projection, not its own editable copy.
   The pin, not the note or any particular window, occupies one session slot. */
interface BodyHandle {
  view: EdBuffer; owner: EdBuffer; file: string; ownerMode: string; path: string; s: Session;
  canonical: string;
  preparing: number; // Nonzero only while owned exclusively by unfinished prepares.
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
function plainWriteSurface(b: EdBuffer, p = b.pt) {
  if (b.excerpt || b.excerptList || Ed.listLanguageDisplay(b)) return false;
  return H.plainWriteSurface ? H.plainWriteSurface(b, p) : !globalThis.Markdown?.isMarkdown(b) || undefined;
}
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
interface BodyPreparation { acquired?: BodyHandle }
function bodyFor(b: EdBuffer, create: boolean, interactive = false, pt = b.pt, lease?: BodyPreparation): BodyHandle | null {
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
      if (had.preparing) {
        if (lease) { lease.acquired = had; had.preparing++; }
        else had.preparing = 0; // A caller explicitly retained the attachment.
      }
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
    h = { view, owner, file, ownerMode, canonical: f.truename(f.resolve(file)), path: allocateBodyPath(f, file, ext), s, preparing: lease ? 1 : 0 };
    if (lease) lease.acquired = h;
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
/* A buffer with eglot-quiet on hears nothing its server was not asked for: no counts in the mode line, nothing in
   the echo area (writing.scm). What concerns a whole session is said unless all of its buffers are such. */
L.defvar('eglot-quiet', false, 'Non-#f in a buffer: its language server shows nothing there by itself.');
L.defvar('eglot-diagnostics-function', false, 'Called with the buffer it is local to a moment after its diagnostics changed.');
const quiet = (b: EdBuffer) => L.truthy(Ed.localValue(b, 'eglot-quiet'));
function say(s: Session, text: string) { if (!s.buffers.size || [...s.buffers].some(b => !quiet(b))) Ed.message(text); }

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
function projectOf(f: EdHostFiles, file: string, known?: Map<string, string>) {
  const d = parentOf(file), cached = known?.get(d);
  if (cached) return cached;
  for (let p = d; ; p = parentOf(p)) {
    const root = f.exists(join(p, '.git')) || f.exists(join(p, '.jj')) ? p : p === '/' ? d : null;
    if (root) { known?.set(d, root); return root; }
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
    if (typeof message === 'string' && (type === 1 || type === 2)) say(s, `${s.name}: ${MESSAGE_TYPES[type as number]}: ${message.slice(0, 500)}`);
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
// Match the authority of this particular launch; an outside-project tool in
// the clean environment needs no trust grant, a project-privileged tool does.
interface WriteSession { files: EdHostFiles; root: string; requiresTrust: boolean }
const writeSessions = new WeakMap<Session, WriteSession>();
function spawnServer(s: Session, gen: number, argv: string[], env: Record<string, string | null>, clearEnv: boolean) {
  const files = Ed.host.files;
  if (files?.truename) writeSessions.set(s, { files, root: files.truename(s.root), requiresTrust: !clearEnv });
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
    say(s, `${label(s)}: ${refused ? BODY_SYNC_ERROR : 'ready'}`);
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
    say(s, `${label(s)}: ${why}; it ended ${s.restarts + 1} times in a row, so it is not started again (M-x eglot-reconnect starts it)`);
    settleWaiters(s, lspError(`${label(s)}: ${why}`));
    return;
  }
  const delay = timing.restartDelay * 2 ** s.restarts;
  s.restarts++;
  s.state = 'restarting';
  say(s, `${label(s)}: ${why}; starting it again in ${delay / 1000} s`);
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
  const source = byReader.get(b)?.owner ?? b;
  if (!pathsOfBuffers.has(source)) trackPreview(source);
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
  closeDoc(b); forgetEldoc(b); forgetCompletion(b); unplace(b); diagsChanged(s);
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
const live = (d: ReadDocument) => d.s.state === 'running' && d.s.gen === d.gen && !!d.s.conn && d.s.conn.closed() === null;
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
  if (!s.conn || !file) return;
  const f = Ed.host.files!, path = f.resolve(file);
  const identity = { s, gen: s.gen, file, mode: b.mode, uri: uri(path), path, canonical: h ? null : f.truename?.(path) ?? null };
  if (!sync.openClose) { diskDocs.set(b, identity); return; }
  const text = b.text, version = h ? 1 : b.ver;
  const d: Doc = { ...identity, opened: version, checked: b.ver, matchesSent: true, sent: version, text, sync, timer: null };
  docs.set(b, d);
  try { s.conn.notify('textDocument/didOpen', { textDocument: { uri: d.uri, languageId: languageId(b.mode), version: d.sent, text } }); }
  catch { docs.delete(b); return; }
  if (!h && docs.get(b) === d) registerWorkspaceDoc(b, d);
}
// Keep a decoder only while *all* its owning buffer revisions are live. Each
// buffer owns one link of a short chain of weak maps (ordinary files: one).
// An edit or close drops one table in O(1), without scanning pins or retaining
// a wire reply until its abandoned cursor is next read or garbage collected.
const replyLinks = new WeakMap<EdBuffer, WeakMap<object, object>>();
function readLease(owners: EdBuffer[], key: object) {
  return () => {
    let value: object | undefined = key;
    for (const owner of owners) {
      value = replyLinks.get(owner)?.get(value);
      if (!value) return undefined;
    }
    return value as EdLanguagePages;
  };
}
function retainPages(pages: EdLanguagePages, reader: EdBuffer, source: EdBuffer, display: EdBuffer) {
  const owners = [reader];
  if (source !== reader) owners.push(source);
  if (display !== source && display !== reader) owners.push(display);
  const key = {}; let token = key;
  for (let i = 0; i < owners.length; i++) {
    const b = owners[i]; let table = replyLinks.get(b);
    if (!table) replyLinks.set(b, table = new WeakMap());
    const next = i + 1 === owners.length ? pages : {};
    table.set(token, next); token = next;
  }
  return readLease(owners, key);
}
function forgetDoc(b: EdBuffer) {
  replyLinks.delete(b);
  diskDocs.delete(b);
  const d = docs.get(b);
  if (!d) return;
  if (d.timer) clearTimeout(d.timer);
  if (d.held) unregisterWorkspaceDoc(d.held);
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
  if (d.held) refreshWorkspaceDoc(b, true);
  d.matchesSent = text === d.text;
  if (d.matchesSent || !d.sync.change) return;
  const changes = d.sync.change === 2 ? [change(d.text, text)] : [{ text }];
  const version = h ? d.sent + 1 : ver;
  try { d.s.conn!.notify('textDocument/didChange', { textDocument: { uri: d.uri, version }, contentChanges: changes }); d.text = text; d.sent = version; d.matchesSent = true; }
  catch (e) { if (h) d.checked = -1; /* not a sent snapshot; retry before the next request */ }
}
function scheduleChange(b: EdBuffer, d: Doc) {
  if (!d.timer) d.timer = setTimeout(() => { d.timer = null; if (docs.get(b) === d) flush(b); }, timing.change);
}
// Index the lexical path on visit/write, including files with no server. A listing
// never walks the MRU list or opens a destination just to find a preview.
const pathsOfBuffers = new WeakMap<EdBuffer, string>(), previewBuffers = new Map<string, EdBuffer>();
// A workspace reply can span many turns. Remember recent pathname membership changes,
// not a copy of the entire open-file table per reply. If the journal laps a reader, it
// cannot acquire any *new* destination bindings; already displayed ones remain checked.
const pathChanges = new Map<string, number>();
let pathVersion = 0, pathFloor = 0;
function changedPath(path: string) {
  pathChanges.delete(path); pathChanges.set(path, ++pathVersion);
  if (pathChanges.size > 256) {
    const [old, ver] = pathChanges.entries().next().value!;
    pathChanges.delete(old); pathFloor = ver;
  }
}
function forgetPreview(b: EdBuffer) {
  const path = pathsOfBuffers.get(b);
  if (path === undefined) return;
  if (previewBuffers.get(path) === b) { previewBuffers.delete(path); changedPath(path); }
  pathsOfBuffers.delete(b);
}
function trackPreview(b: EdBuffer) {
  const path = b.file && !b.shared && !b.excerpt && !b.excerptList && !H.remoteFiles?.isPath(b.file) && Ed.host.files?.resolve(b.file);
  if (path && previewBuffers.get(path) === b) return;
  forgetPreview(b);
  if (!path) return;
  pathsOfBuffers.set(b, path); previewBuffers.set(path, b); changedPath(path);
  if (!b.fileFormat?.binary) b.rope.fix();
}
function indexedFile(path: string) {
  const b = previewBuffers.get(path);
  return b && Ed.bufferLive(b) && b.file && !b.shared && !H.remoteFiles?.isPath(b.file) &&
    Ed.host.files!.resolve(b.file) === path ? b : undefined;
}
function previewBuffer(path: string) { const b = indexedFile(path); return b?.fileFormat?.binary ? undefined : b; }
const prevVisit = H.visited, prevKill = H.bufferKilled;
H.visited = (b, name, fresh, displayed) => {
  if (fresh && (navigating || displayed === false)) navigationOnly.set(b, null);
  else if (!navigating && displayed && E.sel?.buffer === b && navigationOnly.delete(b)) ensure(b);
  trackPreview(b); prevVisit?.(b, name, fresh, displayed);
};
H.bufferKilled = b => { replyLinks.delete(b); forgetPreview(b); prevKill?.(b); };
const prevEdited = H.edited;
H.edited = (b, entry, batch) => {
  replyLinks.delete(b);
  prevEdited?.(b, entry, batch);
  if (pathsOfBuffers.has(b)) b.rope.fix();
  const d = docs.get(b);
  if (d) scheduleChange(b, d);
};
/* didSave once B was written; written to another file, it is attached afresh instead (the old file's document
   closed, the new one's opened, in its own project's session when that is another). */
const prevWrote = H.wrote;
H.wrote = (b, name) => {
  if (prevWrote) prevWrote(b, name);
  trackPreview(b);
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
  if (navigationOnly.has(b)) {
    if (!interactive || E.sel?.buffer !== b) return signal('user-error', 'Visit this location before starting its language server');
    navigationOnly.delete(b);
  }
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
  say(s, `eglot: ${why}`);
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
interface LanguageReadFamily {
  what: string; cap?: string; method?: string;
  args?(args: SchemeValue[]): boolean;
  params?(pin: LanguagePin, args: SchemeValue[]): Record<string, unknown>;
  pages(pin: LanguagePin, raw: unknown, args: SchemeValue[]): EdLanguagePages;
}
const readFamilies = new Map<string, LanguageReadFamily>();
interface LanguageWriteFamily {
  what: string; cap: string;
  args?(args: SchemeValue[]): boolean;
  request(pin: LanguagePin, args: SchemeValue[], wait: EdLanguageWait): Promise<EdLanguagePages | undefined>;
}
const writeFamilies = new Map<string, LanguageWriteFamily>();
function readCapable(s: Session, family: { cap?: string }) {
  if (!family.cap) return true;
  const value = s.capabilities?.[family.cap];
  return value === true || value !== null && typeof value === 'object' && !Array.isArray(value);
}
for (const [kind, spec] of Object.entries({
  definition: { method: 'textDocument/definition', cap: 'definitionProvider', what: 'definitions' },
  references: { method: 'textDocument/references', cap: 'referencesProvider', what: 'references' },
  implementation: { method: 'textDocument/implementation', cap: 'implementationProvider', what: 'implementations' },
  typeDefinition: { method: 'textDocument/typeDefinition', cap: 'typeDefinitionProvider', what: 'type definitions' },
  declaration: { method: 'textDocument/declaration', cap: 'declarationProvider', what: 'declarations' },
})) readFamilies.set(kind, { ...spec, pages: locationPages });
/* Vectors are public, mutable facts, never path or source authority. Row bindings don't retain
   the source pin: a rendered final page must not keep the retired document or its text alive. */
interface XrefIdentity { canonical: string | undefined; inside: boolean }
interface XrefRow { x: Xref; root: string; identity?: XrefIdentity; heading: string; preview: string }
const rowLocations = new WeakMap<SchemeValue[], XrefRow>();
const xrefPages = new WeakMap<SchemeValue[], { rows: Set<SchemeValue>; more: SchemePair | false }>();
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
// Physical ropes maintain universal line summaries per chunk. A fence reader projects
// those same lines to its prefix-stripped coordinates; neither lookup flattens text.
interface LocationIndex {
  at(line: number, character: number, strict?: boolean): number;
  position(offset: number): LspPos;
}
function locationIndex(b: EdBuffer): LocationIndex {
  const r = b.rope;
  let last: number | undefined;
  return {
    at(line, character, strict = false) {
      last ??= r.lineOf(Infinity, true) - 1;
      if (line > last) return strict ? -1 : r.length;
      const a = r.lineStart(line + 1, true);
      if (!character) return a;
      let end = line === last ? r.length : r.lineStart(line + 2, true) - 1;
      if (end > a && r.charCodeAt(end) === 10 && r.charCodeAt(end - 1) === 13) end--;
      if (strict && character > end - a) return -1;
      const p = Math.min(end, a + character);
      return p > a && isHigh(r.charCodeAt(p - 1)) && isLow(r.charCodeAt(p)) ? (strict ? -1 : p - 1) : p;
    },
    position(p) {
      const line = r.lineOf(p, true);
      return { line: line - 1, character: p - r.lineStart(line, true) };
    },
  };
}
// LSP uinteger is limited to 2^31-1, not JavaScript's largest safe integer.
function locationRange(wire: unknown) {
  const r = rangeOf(wire);
  return r && Math.max(r.start.line, r.start.character, r.end.line, r.end.character) <= 0x7fffffff &&
    byPlace(r.start, r.end) <= 0 ? r : null;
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

function locationPages(pin: LanguagePin, raw: unknown): EdLanguagePages {
  const rows = raw == null ? [] : Array.isArray(raw) ? raw : [raw];
  if (rows.length > 5000) return signal('user-error', 'Language server returned more than 5000 locations');
  const seen = new Set<string>();
  let start = 0;
  return { pull(budget) {
    const end = Math.min(rows.length, start + budget), page = decodeLocationPage(pin, rows, start, end, seen);
    start = end;
    return page;
  } };
}
/* Deduplicate by position, preserving response order. Real targets keep their usual navigation rules;
   both endpoints of every virtual range (including a link's enclosing range) must map exactly. */
function decodeLocationPage(pin: LanguagePin, raw: unknown[], start: number, end: number, seen: Set<string>): EdLanguageChunk | false {
  const { target, display, s } = pin, body = target.body && xrefBody(target.body, target.list?.item.source ?? display);
  if (target.body && !body) return false;
  const rows: SchemeValue[][] = [], f = Ed.host.files!;
  const files = new Map<string, { label: string; access: SchemeSym; identity?: XrefIdentity; b?: EdBuffer; index?: LocationIndex }>();
  const bodyIndex = body && locationIndex(body.h.view);
  let foreign = 0, rejected = 0;
  const exact = (r: LspRange): [number, number] | null => {
    const a = bodyIndex!.at(r.start.line, r.start.character, true), z = bodyIndex!.at(r.end.line, r.end.character, true);
    return a < 0 || z < 0 ? null : [a, z];
  };
  for (let i = start; i < end; i++) {
    const it = raw[i];
    if (!it || typeof it !== 'object') continue;
    const o = it as { uri?: unknown; range?: unknown; targetUri?: unknown; targetSelectionRange?: unknown; targetRange?: unknown };
    const link = o.targetUri !== undefined, u = link ? o.targetUri : o.uri;
    if (typeof u !== 'string') continue;
    const path = pathOf(u);
    if (!path) { foreign++; continue; }
    const outer = locationRange(link ? o.targetRange : o.range);
    const selection = link ? locationRange(o.targetSelectionRange) : outer;
    if (!outer || !selection || byPlace(selection.start, outer.start) < 0 || byPlace(selection.end, outer.end) > 0) {
      if (reservedBodyPath(path)) rejected++;
      continue;
    }
    const start = selection.start;
    const key = xrefKey(path, start.line, start.character);
    if (seen.has(key)) continue;
    const x: Xref = { path, ...start };
    if (reservedBodyPath(path)) {
      if (!body || bodyHandles.get(path) !== body.h) { rejected++; continue; }
      const bounds = exact(selection), enclosing = outer === selection ? undefined : exact(outer);
      if (!bounds || enclosing === null ||
          xrefBodyRange(body.h, body.b, bounds[0], bounds[1], enclosing) === null) { rejected++; continue; }
      x.virtual = bindXref(body.anchor, bounds[0], bounds[1], enclosing);
    }
    seen.add(key);
    let file = files.get(path);
    if (!file) {
      const canonical = x.virtual ? undefined : f.truename?.(path);
      const inside = canonical !== undefined && inProject(f, path, s.root, canonical);
      const b = x.virtual ? body!.h.view : inside ? previewBuffer(path) : undefined;
      file = { label: oneLine(x.virtual ? body!.b.name : inside ? under(path, s.root)! : abbr(path), 300),
        access: intern(x.virtual ? 'body' : inside ? 'project' : 'external'), b, identity: x.virtual ? undefined : { canonical, inside },
        index: x.virtual ? bodyIndex! : b && locationIndex(b) };
      files.set(path, file);
    }
    let preview = '';
    if (file.b && file.index) {
      const a = file.index.at(x.line, 0), z = file.index.at(x.line, ROW_MAX + 2);
      const text = file.b.rope.slice(a, z).trim();
      preview = ownText(cut(text, ROW_MAX));
    }
    const row = [path, x.line + 1, x.character + 1, file.label, file.access, preview];
    const heading = file.label + (x.virtual ? ' [code body]' : file.identity?.inside ? '' : ' [outside project]');
    rowLocations.set(row, { x, root: s.root, identity: file.identity, heading, preview });
    rows.push(row);
  }
  return { rows, more: end < raw.length, extra: [foreign, rejected] };
}

/* P, which C-g quits (cancelling it when it can be), as the command loop holds every key while a command waits. */
const quittable = <T>(p: Promise<T> & { cancel?: () => void }) => Ed.jobs.waitFor(p, p.cancel ? () => { p.cancel!(); } : undefined);
// With openClose but no changes, the server can still be holding didOpen.
// Undoing back to exactly those bytes makes its positions usable again.
function checkSentText(b: EdBuffer, d: Doc | undefined) {
  if (d && (d.checked !== b.ver || !d.matchesSent))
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
function readListTarget(origin: ListOrigin, create: boolean, lease?: BodyPreparation): ReadTarget {
  const { display: b, item: { source }, point } = origin, valid = Ed.captureListTarget(b), stable = Ed.captureListTarget(b, false);
  const mode = source.mode, file = source.file, fence = bodyBounds(source, point);
  const body = bodyFor(source, create, false, point, lease);
  if (fence && !body) return signal('user-error', 'This excerpt has no attached code body');
  const doc = body?.view ?? source, s = ofBuffer.get(doc), gen = s?.gen;
  const pt = body ? Ed.excerptPoint(doc, point) : point;
  if (pt === null) return signal('user-error', 'Point is outside the logical fence body');
  return { b, body, pt, list: origin, valid: (checkPoint = true) => !!(checkPoint ? valid : stable)?.() &&
    source.mode === mode && source.file === file &&
    !!s && s.gen === gen && ofBuffer.get(doc) === s &&
    (!body || bodyHandles.get(body.path) === body && Ed.excerptPoint(doc, point) === pt && !!Ed.excerptBounds(doc)) };
}
function readTarget(b: EdBuffer, create = true, lease?: BodyPreparation): ReadTarget {
  if (b.excerptList) {
    const origin = listOrigin(b);
    if (!origin) return signal('user-error', 'Point is not in an accessible excerpt');
    return readListTarget(origin, create, lease);
  }
  const body = bodyFor(b, create, false, b.pt, lease), surface = Ed.inlineSource(b) ?? b;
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
/* A document read never authorizes a file open or an edit. Capture only the active occurrence's
   projection and exact source incarnation. In particular a URI, current buffer name or sent text
   alone is not evidence that a buffer was not closed and reopened. */
interface LanguagePin extends EdLanguageDocument {
  target: ReadTarget; display: EdBuffer; window: EdWindow; doc: ReadDocument; s: Session;
  sourceVer: number; stamp: string | null; diskRevision?: EdWritableDiskRevision;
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
// The post-command signature and imenu probes cannot attach or parse. Most buffers
// have no session; avoid creating either a pin or an exception on that path.
function documentIfReady(b: EdBuffer) {
  if (!ofBuffer.has(b) && !b.excerpt && !b.excerptList && !ownerReaders.has(b)) return false;
  try { return documentAt(b, b.pt); }
  catch (e) {
    if (e instanceof L.SchemeError && (e.kind === 'user-error' || e.kind === 'args-out-of-range')) return false;
    throw e;
  }
}
// Acquiring a document only inspects the accepted revision. A disk-only request
// must additionally prove that revision still names the same regular file on disk.
function savedDiskRevision(b: EdBuffer, d: ReadDocument) {
  const f = Ed.host.files;
  return !!(b.disk?.stamp && f?.stamp && d.canonical && !b.modified && Ed.atSavedRevision(b) &&
    b.file === d.file && b.mode === d.mode && !b.shared && !b.fileFormat?.binary && !H.remoteFiles?.isPath(b.file) &&
    !(Ed.sync?.started && H.servedPath?.(b.file)));
}
function diskSynchronized(b: EdBuffer, d: ReadDocument) {
  if (!savedDiskRevision(b, d)) return false;
  const f = Ed.host.files!;
  try { return f.truename!(d.path) === d.canonical && f.stamp!(d.path) === b.disk!.stamp; }
  catch { return false; } // The host can no longer verify this path.
}
function documentAt(b: EdBuffer, offset: number): LanguagePin {
  const { source, body, reader, pt, list, physical } = languageSite(b, offset);
  const synced = docs.get(reader), doc = synced ?? diskDocs.get(reader), s = ofBuffer.get(reader), window = E.sel;
  if (!window || !doc || !s || !live(doc) || b.excerpt && !body)
    return signal('user-error', 'No open language server document for this buffer');
  const disk = !synced && reader.disk;
  if (!synced && !savedDiskRevision(reader, doc)) return signal('user-error', 'The buffer is not synchronized with its file on disk');
  const display = Ed.inlineSource(b) ?? b, frame = E.frame, generation = Ed.inputGeneration(), caret = display.pt;
  const token = Ed.excerptSourceToken(source), ver = reader.ver, displayVer = display.ver;
  const file = source.file, mode = source.mode, readerMode = reader.mode, map = display.excerptList;
  const restriction = (buffer: EdBuffer) => {
    const q = buffer.restriction, lo = q?.s, hi = q?.e;
    return () => buffer.restriction === q && q?.s === lo && q?.e === hi;
  };
  const sourceRange = restriction(source), surfaceRange = display === source ? undefined : restriction(display);
  const viewRange = b !== source && b !== display ? restriction(b) : undefined;
  const current = () => readDocument(reader) === doc && doc.s === s && ofBuffer.get(reader) === s && live(doc) &&
    (!!synced || reader.disk === disk && diskSynchronized(reader, doc)) &&
    reader.ver === ver && reader.mode === readerMode && Ed.excerptSourceToken(source) === token &&
    source.file === file && source.mode === mode && !source.shared && !source.fileFormat?.binary &&
    sourceRange() && (!surfaceRange || surfaceRange()) && (!viewRange || viewRange()) &&
    display.ver === displayVer && display.excerptList === map &&
    (!list || map?.occurrence(list.item.id)?.source === source) &&
    (!display.excerpt || !!Ed.excerptBounds(display)) &&
    (!body || bodyHandles.get(body.path) === body && Ed.excerptSourcePoint(reader, pt) === physical);
  const focused = (checkPoint = true) => E.sel === window && E.frame === frame && generation === Ed.inputGeneration() &&
    window.buffer === display && (!checkPoint || display.pt === caret);
  const valid = (checkPoint = true) => current() && focused(checkPoint);
  const target: ReadTarget = { b, body, pt, list: list ?? undefined, valid };
  if (body) body.preparing = 0; // A pin owns this otherwise provisional attachment.
  return { target, display, window, s, doc, sourceVer: source.ver, stamp: source.disk?.stamp ?? null,
    diskRevision: source.disk?.revision, current, atPoint: valid,
    retainPages(pages) { return retainPages(pages, reader, source, display); },
    bind(page, document) {
      pageOrigins.set(page, this);
      const rows = page[1];
      if (Array.isArray(rows) && Array.isArray(rows[0]) && rowLocations.has(rows[0]))
        xrefPages.set(page, { rows: new Set(rows), more: page[2] ? Object.freeze(L.cons(document, page[2])) : false });
      const diags = Array.isArray(rows) && diagnosticPages.get(rows);
      if (diags) { diagnosticPages.delete(rows); diagnosticPages.set(page, diags); }
    },
    supports(name, required = false) {
      if (!current()) return false;
      const family = readFamilies.get(name) ?? writeFamilies.get(name);
      if (family && readCapable(s, family)) return true;
      if (required) return signal('user-error', family ? `${s.name} gives no ${family.what}` : 'Unknown language request kind');
      return false;
    },
    async request(name, args, wait, taskLive) {
      const writer = writeFamilies.get(name), family = writer ?? readFamilies.get(name);
      if (!family) return signal('user-error', 'Unknown language request kind');
      if (!(family.args ? family.args(args) : !args.length))
        return signal('wrong-type-argument', `Invalid ${name} request arguments`);
      if (!current()) return undefined;
      if (!('request' in family) && !family.cap) return family.pages(this, null, args);
      if (!readCapable(s, family)) return signal('user-error', `${s.name} gives no ${family.what}`);
      if (!body && bodyBounds(source, physical)) return signal('user-error', 'This fence has no attached language document');
      if (synced) {
        flush(reader);
        if (!current()) return undefined;
        checkSentText(reader, synced);
        if (synced.checked !== ver || !textGap(synced.text, pt)) return signal('user-error', 'Not a synchronized document position');
      }
      const sent = synced?.sent;
      if ('request' in family) {
        // A disk-only attachment permits verified reads, not edits against an unsent revision.
        if (!synced) return signal('user-error', 'Writing requires an open, synchronized language document');
        // A receipt can outlive its RPC and its last page. The task must
        // still own its issuing pin at action selection and the final splice.
        const issuer = taskLive ? { ...this, current: () => taskLive() && current(), atPoint: () => taskLive() && valid() } : this;
        return family.request(issuer, args, wait);
      }
      const params = family.params ? family.params(this, args) : { textDocument: { uri: doc.uri }, position: locationIndex(reader).position(pt),
        context: name === 'references' ? { includeDeclaration: true } : undefined };
      const rpc = s.conn!.request(family.method ?? `textDocument/${name}`, params, { timeout: timing.request });
      try {
        const answer = await wait(rpc, () => rpc.cancel());
        return current() && synced?.sent === sent ? family.pages(this, answer, args) : undefined;
      } catch (e) { if (!current() && !L.isQuit(e)) return undefined; throw e; }
    },
  };
}
async function prepareDocument(turn: () => Promise<void>, accept: (valid: () => boolean) => boolean) {
  const b = cur(), offset = b.pt, generation = Ed.inputGeneration();
  const { source, reader, body } = languageSite(b, offset);
  const token = Ed.excerptSourceToken(source), id = attachmentIds.get(reader), old = readDocument(reader);
  const original = () => cur() === b && b.pt === offset && Ed.inputGeneration() === generation &&
    Ed.excerptSourceToken(source) === token;
  // An attached document (and an already indexed fence) needs no parse or
  // initialization. The request itself still yields before sync and send.
  if (old && live(old) && (body || !globalThis.Markdown?.isMarkdown(source))) {
    const kept = accept(() => original() && attachmentIds.get(reader) === id && readDocument(reader) === old &&
      (!body || bodyHandles.get(body.path) === body));
    if (kept && body) body.preparing = 0;
    return kept;
  }
  await turn();
  if (!original() || attachmentIds.get(reader) !== id || old && readDocument(reader) !== old ||
      body && bodyHandles.get(body.path) !== body) return false;
  // Only this interactive slow path may parse a cold fence, attach a virtual document or wait for initialize.
  const lease: BodyPreparation = {};
  try {
    const t = readTarget(b, true, lease), actual = documentBuffer(t), s = ofBuffer.get(actual), serial = attachmentIds.get(actual);
    if (!s) return signal('user-error', 'No language server for this buffer (M-x eglot starts one)');
    if (s.state !== 'running') await ready(s, quittable);
    const doc = readDocument(actual);
    const kept = !!doc && accept(() => original() && t.valid() && attachmentIds.get(actual) === serial && readDocument(actual) === doc);
    if (kept && lease.acquired) lease.acquired.preparing = 0;
    return kept;
  } finally {
    const h = lease.acquired;
    if (h?.preparing && --h.preparing === 0) releaseBody(h);
  }
}
/* Both paths must stay in the originating project (not a nested project). */
function inProject(f: EdHostFiles, path: string, root: string, canonical?: string): boolean {
  if (!f.truename || reservedBodyPath(path) || under(path, root) === null || (Ed.sync?.started && H.servedPath?.(path))) return false;
  const t = canonical ?? f.truename(path), rt = f.truename(root);
  return !reservedBodyPath(t) && under(t, rt) !== null && projectOf(f, path) === root && projectOf(f, t) === rt;
}

function exactDestination(resolve: NonNullable<Xref['virtual']>): XrefDestination {
  return resolve() ?? signal('user-error', 'The code body location is no longer available');
}
function resolveXref(x: Xref, root: string, chosen: boolean, publishedPath?: string, identity?: XrefIdentity): XrefDestination {
  if (x.virtual) return exactDestination(x.virtual);
  const f = Ed.host.files!, where = oneLine(abbr(x.path), 200);
  if (!f.truename || (!f.readRegularDisk && !f.readRegular) || (Ed.sync?.started && H.servedPath?.(x.path)))
    return signal('user-error', `${where}: no verified local file to visit`);
  const canonical = f.truename(x.path);
  if (publishedPath !== undefined && canonical !== publishedPath)
    return signal('user-error', `${where}: the diagnostic target changed`);
  if (reservedBodyPath(x.path) || reservedBodyPath(canonical))
    return signal('user-error', 'A virtual code body URI is not a file to visit');
  const inside = inProject(f, x.path, root, canonical);
  if (!inside && !chosen) return signal('user-error', `${where}: choose this external target from the list to visit it`);
  if (identity && (canonical !== identity.canonical || inside !== identity.inside))
    return signal('user-error', `${where}: the target changed; refresh the reference list`);
  if (!chosen && !f.exists(x.path)) return signal('user-error', `${where}: no such file`);
  const check = (path: string) => {
    if (f.truename!(path) !== canonical || reservedBodyPath(path) || reservedBodyPath(canonical) ||
        Ed.sync?.started && (H.servedPath?.(path) || H.servedPath?.(canonical)) || inProject(f, path, root, canonical) !== inside)
      return signal('user-error', `${where}: the target changed, choose it again`);
  };
  const saved = navigating;
  let b: EdBuffer | null;
  navigating = true;
  try {
    b = Ed.openLocalFile(x.path, false, file => {
      check(file);
      const text = f.readRegularDisk ? f.readRegularDisk(canonical, NAV_FILE_MAX) : f.readRegular!(canonical, NAV_FILE_MAX);
      check(file);
      return text;
    });
  } finally { navigating = saved; }
  if (!b) return signal('user-error', `${where}: no such file`);
  check(x.path);
  if (!b.file || f.truename(b.file) !== canonical) return signal('user-error', `${where}: the visited file changed`);
  const pt = locationIndex(b).at(x.line, x.character), q = b.restriction;
  if (q && (pt < q.s || pt > q.e)) return signal('args-out-of-range', 'The location is outside the accessible source');
  if (navigationOnly.has(b) && publishedPath === undefined && inside && inProject(f, b.file, root, canonical))
    navigationOnly.set(b, root); // Only navigating to the result may attach it.
  return { b, pt };
}
/* The buffer name, mode, local variables and even all the public row vectors can be changed
   by Scheme. Only the buffer we created, at the exact revision we wrote, has selectable rows. */
class OwnedLocationReport<Row> {
  private owner?: WeakRef<EdBuffer>;
  private published = new WeakMap<EdBuffer, { ver: number; mode: string; slots: (Row | false)[]; more: SchemePair | false }>();
  private owned(b: EdBuffer) {
    return this.owner?.deref() === b && Ed.bufferLive(b) && !b.file && !b.shared && !b.excerpt && !b.excerptList;
  }
  private untouched(b: EdBuffer) {
    const page = this.published.get(b);
    return this.owned(b) && !b.restriction && (page ? b.ver === page.ver && b.mode === page.mode && b.readOnly : b.ver === 0);
  }
  release(b: EdBuffer) {
    if (this.owner?.deref() === b) this.owner = undefined;
    this.published.delete(b);
  }
  buffer(name: string) {
    let b = this.owner?.deref();
    if (b && this.untouched(b)) return b;
    if (b) this.release(b);
    // Nothing provided by Scheme (including a suggested existing buffer or a name generator) is an identity.
    let fresh = name, n = 1;
    while (Ed.getBuffer(fresh)) fresh = `${name}<${++n}>`;
    b = Ed.getBufferCreate(fresh);
    this.owner = new WeakRef(b);
    if (!this.untouched(b)) { this.release(b); return signal('user-error', 'The report buffer was repurposed during creation'); }
    return b;
  }
  publish(b: EdBuffer, texts: string[], slots: (Row | false)[], more: SchemePair | false) {
    if (!this.untouched(b)) { this.release(b); return signal('user-error', 'The report buffer is no longer available'); }
    if (texts.length !== slots.length || texts.some(s => s.includes('\n')))
      return signal('user-error', 'Expected a single line per report slot');
    this.published.delete(b);
    const text = texts.join('\n') + '\n', saved = E.inhibitModHooks;
    E.inhibitModHooks = true;
    try { b.text = text; } finally { E.inhibitModHooks = saved; }
    if (!this.owned(b) || b.text !== text) { this.release(b); return signal('user-error', 'The report changed while being rendered'); }
    b.modified = false; Ed.clearUndo(b); b.readOnly = true;
    this.published.set(b, { ver: b.ver, mode: b.mode, slots, more });
    Ed.scheduleRender();
  }
  current(b: EdBuffer) {
    const page = this.published.get(b);
    if (!page) return undefined;
    if (!this.untouched(b)) { this.release(b); return undefined; }
    return page;
  }
  rowAtPoint() {
    const b = cur();
    return E.sel?.buffer === b && this.current(b)?.slots[Ed.lineNoB(b, b.pt) - 1];
  }
  clearMore(next: SchemeValue) {
    const b = this.owner?.deref(), page = b && this.published.get(b);
    if (page && page.more === next) page.more = false;
  }
}
const xrefReport = new OwnedLocationReport<XrefRow>();
D('%xref-more', '', 'Return the current report continuation, or #f.', () => xrefReport.current(cur())?.more || false);
D('%xref-clear-more!', 'NEXT', 'Drop NEXT if the report still owns it.', ([next]: SchemeValue[]) => { xrefReport.clearMore(next); return false; });
D('%xref-publish!', 'PAGE ORDER', 'Render a permutation of this genuine page in the owned report. Text and line identities are published together.', ([page, order]: SchemeValue[]) => {
  const original = Array.isArray(page) && xrefPages.get(page), pin = Array.isArray(page) && pageOrigins.get(page);
  if (!original || !pin || !Array.isArray(order) || !order.length || order.length !== original.rows.size)
    return signal('wrong-type-argument', 'Expected an xref page and its ordered rows');
  const used = new Set<SchemeValue>();
  const rows = order.map(row => {
    if (!Array.isArray(row) || !original.rows.has(row) || used.has(row)) return signal('user-error', 'Unexpected row in xref page');
    used.add(row); return rowLocations.get(row)!;
  });
  const texts: string[] = [], slots: (XrefRow | false)[] = [];
  for (let i = 0; i < rows.length;) {
    const first = rows[i];
    let end = i + 1, max = first.x.line;
    while (end < rows.length && rows[end].x.path === first.x.path) max = Math.max(max, rows[end++].x.line);
    const width = String(max + 1).length + 2;
    texts.push(first.heading); slots.push(false);
    for (; i < end; i++) {
      const row = rows[i];
      texts.push(String(row.x.line + 1).padStart(width) + ': ' + row.preview); slots.push(row);
    }
  }
  if (!pin.current()) return L.quit(true);
  const origin = cur(), caret = origin.pt, generation = Ed.inputGeneration();
  const b = xrefReport.buffer('*xref*');
  if (b.mode !== 'xref-mode') Ed.switchMajorMode(b, 'xref-mode');
  // Buffer creation and mode hooks can run Scheme.
  if (b.mode !== 'xref-mode' || !pin.current() || origin !== cur() || origin.pt !== caret || Ed.inputGeneration() !== generation)
    return L.quit(true);
  xrefReport.publish(b, texts, slots, original.more);
  return L.cons(b, texts[0].length + 2);
});
D('%xref-location', 'ROW CHOSEN?', 'Resolve a decoded location to (BUFFER . POSITION). For an explicit choice pass #f: only point in the unchanged selected report determines the row.', ([row, chosen]: SchemeValue[]) => {
  if (typeof chosen !== 'boolean' || (chosen ? row !== false : !Array.isArray(row)))
    return signal('wrong-type-argument', 'Expected a language location or a report choice');
  const entry = chosen ? xrefReport.rowAtPoint() : rowLocations.get(row as SchemeValue[]);
  if (!entry) return signal('user-error', 'No reference here');
  const { b, pt } = resolveXref(entry.x, entry.root, chosen, undefined, entry.identity);
  return L.cons(b, pt + 1);
});

/* Buffer and gap form one navigation result. Refuse invalid gaps (including a changed
   narrowing) before any rebind/split/select; ordinary LSP past-EOL clamping was already
   done by the resolver. popToBuffer and setWindowBuffer check liveness/dedication. */
D('%xref-navigate', 'PLACE HOW', 'Visit a checked (buffer . position) in the current window, or show or preview it in another.', ([place, how]: SchemeValue[]) => {
  if (!(place instanceof L.S.Pair) || !(place.car instanceof Ed.Buffer))
    return signal('wrong-type-argument', 'Expected a buffer and position');
  const b = place.car, p = place.cdr, q = b.restriction;
  if (typeof p !== 'number' || !Number.isSafeInteger(p) || p <= (q?.s ?? 0) ||
      p - 1 > (q?.e ?? b.rope.length) || !textGap(b.rope, p - 1))
    return signal('args-out-of-range', 'The location is not an accessible position');
  if (how !== intern('current') && how !== intern('show') && how !== intern('preview'))
    return signal('wrong-type-argument', 'Expected current, show or preview');
  const w = how === intern('current') ? (Ed.setWindowBuffer(b), E.sel!) : Ed.popToBuffer(b, how === intern('show'));
  w.pt = p - 1;
  // An unselected window saves its own point; remember that position for a later visit too.
  if (w === E.sel || E.sel?.buffer !== b) b.pt = w.pt;
  const root = navigationOnly.get(b), f = Ed.host.files;
  if (!navigating && root && f && b.file && how !== intern('preview') && w === E.sel && w.buffer === b && inProject(f, b.file, root)) {
    navigationOnly.delete(b);
    ensure(b, false);
  }
  return b;
});

/* Prepare an origin before changing the display. Scheme commits it only after successful
   resolution/presentation. A body history entry resolves against the live registry; unlike
   a general marker it must not outlive the fence incarnation or escape the projection. */
function historyResolver(resolve: () => XrefDestination | null): SchemeProcedure {
  return () => { const p = resolve(); return p ? L.cons(p.b, p.pt + 1) : false; };
}
const claimedOrigins = new WeakSet<SchemeValue[]>();
D('%xref-origin', 'PAGE', 'Prepare a jump from the checked source of PAGE, or #f if stale. Calling the result records the Evil jump and gives a marker or a live body-location reader for history.', ([page]: SchemeValue[]) => {
  const pin = Array.isArray(page) && pageOrigins.get(page);
  if (!pin) return signal('wrong-type-argument', 'Expected a decoded language page');
  if (claimedOrigins.has(page as SchemeValue[])) return false;
  if (!pin.current() || !pin.target.valid()) return false;
  const { target, display, window } = pin;
  const body = target.body && xrefBody(target.body, target.list?.item.source ?? display);
  const pt = target.list ? display.pt : body ? xrefBodyPoint(body.h, display, target.pt) : target.pt;
  if ((target.body && !body) || pt === null) return false;
  const push = EvilCore.prepareJump(window, display, pt, body?.h.view);
  const resolve = body && !target.list ? historyResolver(bindXref(body.anchor, target.pt)) : null;
  claimedOrigins.add(page as SchemeValue[]);
  let used = false;
  return () => {
    if (used) return false;
    used = true;
    if (!pin.current()) return false; // intentionally no focus check after switching windows
    push(); return resolve ?? display.marker(pt);
  };
});

/* xref-mode's own keys, outside Evil and in Emacs state (scm/emacs.scm binds RET and o there). */
L.set('xref-mode-map', new Ed.Keymap('xref-mode-map'));

/* ---- hover and signature help ---- */

const HOVER_MAX = 4096;
const cut = (t: string, n: number) => {
  if (t.length <= n) return t;
  const k = isHigh(t.charCodeAt(n - 1)) ? n - 1 : n;
  return t.slice(0, k) + '…';
};
/* A server's text made fit for the echo area: line ends as \n, every other control character (ESC above all: a
   terminal frame draws the echo area) a blank. */
const clean = (t: string) => t.replace(/\r\n?/g, '\n').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ' ');
/* Hover ranges in projections must fit the accessible occurrence, not merely the
   language document. Validate against the same sent index as the request. */
function hoverRange(pin: LanguagePin, wire: unknown) {
  const { target: { body, list }, display } = pin;
  if ((!body && !list && !display.restriction) || wire === undefined) return true;
  const r = rangeOf(wire);
  if (!r) return false;
  const { at } = locationIndex(documentBuffer(pin.target)), a = at(r.start.line, r.start.character, true), z = at(r.end.line, r.end.character, true);
  if (a < 0 || z < a) return false;
  if (list) {
    const lo = body ? Ed.excerptSourcePoint(body.view, a) : a, hi = body ? Ed.excerptSourcePoint(body.view, z) : z;
    return lo !== null && hi !== null && lo >= list.item.lo && hi <= list.item.hi;
  }
  if (body) return xrefBodyRange(body, display, a, z) !== null;
  return a >= display.restriction!.s && z <= display.restriction!.e;
}
readFamilies.set('hover', {
  cap: 'hoverProvider', what: 'hover documentation',
  pages(pin, raw) {
    const hover = raw as { contents?: unknown; range?: unknown } | null, c = hover?.contents;
    const parts = Array.isArray(c) ? c : [c];
    let i = 0;
    return { pull(budget) {
      if (!hoverRange(pin, hover?.range)) return false;
      const end = Math.min(i + budget, parts.length), rows: string[] = [];
      for (; i < end; i++) {
        const part = parts[i], text = typeof part === 'string' ? part : part?.value;
        if (typeof text === 'string' && text) rows.push(clean(cut(text, HOVER_MAX)));
      }
      return { rows, more: i < parts.length };
    } };
  },
});
/* Only the default and the explicitly indexed signature can be displayed. No
   traversal of overloads or parameters, regardless of the size of the reply.
   Strip controls one UTF-16 unit for one, so checked label offsets stay exact. */
function signatureFact(raw: unknown, globalParameter: unknown) {
  const s = raw as { label?: unknown; parameters?: unknown; activeParameter?: unknown } | null;
  if (typeof s?.label !== 'string') return false;
  const rawLabel = s.label, label = cut(rawLabel, HOVER_MAX);
  const rawLength = rawLabel.length > HOVER_MAX ? label.length - 1 : label.length;
  const sanitize = (t: string) => t.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
  const parameter = (k: unknown) => {
    const v = isCount(k) && Array.isArray(s.parameters) ? s.parameters[k]?.label : null;
    if (typeof v === 'string') return v && v.length <= rawLength ? sanitize(v) : false;
    if (!Array.isArray(v)) return false;
    const [a, z] = v;
    return isCount(a) && isCount(z) && z >= a && z <= rawLength && textGap(rawLabel, a) && textGap(rawLabel, z) ? [a, z] : false;
  };
  return [sanitize(label), s.activeParameter !== undefined, parameter(s.activeParameter), parameter(globalParameter)];
}
readFamilies.set('signatureHelp', {
  cap: 'signatureHelpProvider', what: 'signature help',
  pages(_pin, raw) {
    return { pull() {
      const h = raw as { signatures?: unknown; activeSignature?: unknown; activeParameter?: unknown } | null;
      if (!Array.isArray(h?.signatures) || !h.signatures.length) return { rows: [], more: false };
      const k = h.activeSignature, rows = [[0, signatureFact(h.signatures[0], h.activeParameter)]];
      if (isCount(k) && k > 0 && k < h.signatures.length) rows.push([k, signatureFact(h.signatures[k], h.activeParameter)]);
      return { rows, more: false, extra: [isCount(k) ? k : false] };
    } };
  },
});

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
/* Native echo ownership is shared with the diagnostics hook. Scheme decides
   when to claim, replay or release; a release can't clear anyone else's text. */
let shown: { b: EdBuffer; text: string } | null = null;

/* Whether B is being typed in: Insert, Replace or Emacs state (any, without Evil). */
const typing = (b: EdBuffer) => !E.evil || b.evilState === 'insert' || b.evilState === 'replace' || b.evilState === 'emacs';
/* The echo area shows nothing of anyone else's: no minibuffer, prompt or search, and no message but an Evil
   state's (-- INSERT --). */
const STATE_ECHO = /^-- [A-Za-z() ]+ --$/;
const echoFree = () => !E.mini && !E.isearch && (E.prompt === null || E.prompt === undefined) &&
  (E.echo === '' || STATE_ECHO.test(E.echo) || (!!shown && E.echo === shown.text) || (!!diagShown && E.echo === diagShown.text));
D('%eldoc-typing?', '', 'Whether the selected editor is accepting text, outside a prompt.', () =>
  !E.mini && !E.isearch && E.prompt == null && !cur().minibuf && typing(cur()));
D('%eldoc-same-file?', 'PAGE', 'Whether PAGE came from this still-open ordinary file, outside any projection.', ([page]: SchemeValue[]) => {
  const pin = Array.isArray(page) && pageOrigins.get(page), b = cur();
  return !!pin && !pin.target.body && !pin.target.list && pin.display === b && readDocument(b) === pin.doc && !inFenceBody(b);
});
D('%eldoc-echo!', 'ACTION [TEXT PAGE]', 'Publish hover, signature, or diagnostics for a current page, restore an owned signature in an empty echo, or release it.', ([action, text, page]: SchemeValue[]) => {
  if (action === intern('release')) {
    if (shown && E.echo === shown.text) { E.echo = ''; Ed.scheduleRender(); }
    shown = null;
  } else if (action === intern('restore')) {
    if (shown && E.echo === '' && echoFree()) E.echo = shown.text;
  } else {
    const pin = Array.isArray(page) && pageOrigins.get(page);
    if (!pin || !pin.atPoint()) return false;
    if (action === intern('diagnostic')) {
      const before = E.echo;
      if (shown && E.echo === shown.text) E.echo = '';
      shown = null;
      showDiagAt(cur());
      if (E.echo !== before) Ed.scheduleRender();
      return true;
    }
    if (typeof text !== 'string' || (action !== intern('hover') && action !== intern('signature')))
      return signal('wrong-type-argument', 'Expected an echo action and text');
    if (action === intern('signature') && !echoFree()) return false;
    E.echo = text;
    shown = action === intern('signature') ? { b: cur(), text } : null;
    Ed.scheduleRender();
  }
  return true;
});
let eldocTimer: number | undefined;
D('%eldoc-timer!', 'PROC-OR-FALSE', 'Replace the idle callback, or disarm it. Its Scheme read runs without owning foreground input.', ([proc]: SchemeValue[]) => {
  clearTimeout(eldocTimer);
  eldocTimer = proc === false ? undefined : setTimeout(() => {
    eldocTimer = undefined;
    void Ed.callWithEditorIO(proc, [], 'background').catch(Ed.reportError);
  }, timing.eldoc);
  return false;
});
function forgetEldoc(_b: EdBuffer) {
  const hook = L.get('eldoc--retired!');
  if (typeof hook === 'function') L.callProc(hook, []);
}
const prevPostEldoc = H.postCommand;
H.postCommand = (def, b0, failed) => {
  if (prevPostEldoc) prevPostEldoc(def, b0, failed);
  if (E.depth > 0 || !sessions.size) return;
  const hook = L.get('eldoc--after-command');
  if (typeof hook === 'function') L.callProc(hook, [failed || def === intern('keyboard-quit')]);
};

/* ---- diagnostics ---- */

/* Bound retained strings and JSON structure across publishes, not just each frame. */
const DIAG_FILE_MAX = 1000, DIAG_FILES_MAX = 2000, DIAG_MESSAGE_MAX = 2000, DIAG_SOURCE_MAX = 100, DIAG_ROW_MAX = 500;
const DIAG_SESSION_UNITS = 2 * 1024 * 1024, DIAG_DATA_UNITS = 2048;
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
interface DiagBatch { items: readonly Diag[]; units: number; body?: BodyDiags; canonical?: string }
const bodyDiagsByOwner = new WeakMap<EdBuffer, { sets: Set<BodyDiags>; counts: DiagCounts }>();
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
// Index file names on publication. Refreshing a later page can seek to its old first batch
// without scanning all earlier files (including files whose diagnostics were cleared).
const diagnosticPaths = new WeakMap<Session, string[]>();
function firstIndex(n: number, before: (i: number) => boolean) {
  let lo = 0, hi = n;
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (before(mid)) lo = mid + 1; else hi = mid; }
  return lo;
}
function keepDiags(s: Session, path: string, next: DiagBatch | null) {
  const prev = s.diags.get(path);
  if (!!prev !== !!next) {
    let paths = diagnosticPaths.get(s);
    if (!paths) diagnosticPaths.set(s, paths = []);
    const at = firstIndex(paths.length, i => paths![i] < path);
    if (next) paths.splice(at, 0, path); else paths.splice(at, 1);
  }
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
  keepDiags(s, next ? ownText(path) : path, next && { ...next, canonical: Ed.host.files?.truename?.(path) });
  if (b) place(s, b);
  diagsChanged(s, b ?? undefined);
}
/* The offsets in T of LSP positions, as offsetOf finds them, over an index of T's line starts made once. */
function offsetsIn(t: string) {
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
  return { at, lines: starts.length };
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
  diagDirtyOwners.add(b);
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
      view.rope.length === doc.text.length && view.text === doc.text) {
    body.revision = doc.checked = view.ver;
    doc.matchesSent = true;
  }
  if (!liveBodyDiags(body)) keepDiags(h.s, h.path, null);
  diagsChanged(h.s, h.owner);
}
/* S's server ended or was shut down: what it published is forgotten (a server started again publishes afresh). */
function dropDiags(s: Session) {
  for (const { body } of s.diags.values()) if (body) {
    indexBodyDiags(body, false);
    diagDirtyOwners.add(body.h.owner);
    diagRevision.set(body.h.owner, ++diagSerial);
  }
  s.diags.clear();
  diagnosticPaths.delete(s);
  s.diagUnits = 0;
  for (const b of s.buffers) if (placed.get(b)?.s === s) unplace(b);
  diagsChanged(s);
}

/* The mode line's counts of B's diagnostics: E errors, W warnings, N notes, those with none left out. */
function countText(b: EdBuffer) {
  if (quiet(b)) return '';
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
  const text = quiet(b) ? '' : diagText(b);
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

D('%eglot-diagnostics', '[BUFFER]', 'Vector of #(START END CODE MESSAGE TEXT LINE COLUMN), the diagnostics of the file BUFFER visits (default current) in their order there, narrowed or not; CODE is "" without one, TEXT stands from START to END, and LINE is the line where START is COLUMN characters in.', ([bb]: SchemeValue[]) => {
  const b = Ed.toBuffer(bb), t = b.rope; let from = 0, to = -1, line = '';
  return (placed.get(b)?.items ?? []).map(it => ({ s: it.start.pos, e: it.end.pos, d: it.d })).sort((x, y) => x.s - y.s || x.e - y.e).map(({ s, e, d }) => {
    if (s > to) { from = Ed.bol(t, s); to = Ed.eol(t, s); line = t.slice(from, to); }
    return [s + 1, e + 1, String(d.raw.code ?? ''), d.message, t.slice(s, e), line, s - from];
  });
});
D('%eglot-send-changes', '', "Tell the current buffer's language server of its edits now.", () => { flush(cur()); return false; });
/* Only what is one edit of this very document counts; an action's command is passed over (harper-ls's keeps statistics). */
Ed.blockingEditorPrimitive('%eglot-replacements', 'START END', "Vector of #(START END TEXT), the single edits the current buffer's language server has for its diagnostics in START to END.", async ([from, to]) => {
  const b = cur(), lo = L.S.int(from, '%eglot-replacements') - 1, hi = L.S.int(to, '%eglot-replacements') - 1;
  flush(b);
  const d = docs.get(b), ver = b.ver, index = locationIndex(b);
  if (!d || !live(d)) return [];
  const rpc = d.s.conn!.request('textDocument/codeAction', { textDocument: { uri: d.uri }, range: { start: index.position(lo), end: index.position(hi) },
    context: { diagnostics: diagnosticsIn(b, lo, hi), triggerKind: 1 } }, { timeout: timing.request });
  const reply = await Ed.jobs.waitFor(rpc, () => rpc.cancel());
  if (cur() !== b || b.ver !== ver || !Array.isArray(reply)) return [];
  return reply.slice(0, 50).flatMap((a: { edit?: { changes?: Record<string, ({ range?: unknown; newText?: unknown } | null)[]> } } | null) => {
    const changes = a?.edit?.changes, own = changes && Object.keys(changes).length === 1 ? changes[d.uri] : undefined;
    const x = Array.isArray(own) && own.length === 1 ? own[0] : null, r = rangeOf(x?.range);
    if (!r || typeof x!.newText !== 'string') return [];
    const s = index.at(r.start.line, r.start.character, true), e = index.at(r.end.line, r.end.character, true);
    return lo <= s && s <= e && e <= hi ? [[s + 1, e + 1, x!.newText]] : [];
  });
});
Ed.blockingEditorPrimitive('%eglot-execute-command', 'COMMAND ARGUMENTS', "Have the current buffer's language server run its COMMAND with a vector of string ARGUMENTS, where DOCUMENT (a symbol) stands for the buffer's address.", async ([command, args]) => {
  const d = docs.get(cur()), name = L.S.str(command, '%eglot-execute-command');
  if (!Array.isArray(args)) return signal('wrong-type-argument', 'expected a vector', args);
  if (!d || !live(d)) return signal('user-error', 'The language server does not run here');
  const rpc = d.s.conn!.request('workspace/executeCommand', { command: name, arguments: args.map((x: SchemeValue) => (x === intern('document') ? d.uri : L.S.str(x, '%eglot-execute-command'))) }, { timeout: timing.request });
  await Ed.jobs.waitFor(rpc, () => rpc.cancel());
  /* harper-ls then checks the file as it is on disk; so it is given the text as it stands. */
  if (live(d) && d.sync.change) d.s.conn!.notify('textDocument/didChange', { textDocument: { uri: d.uri, version: d.sent }, contentChanges: [{ text: d.text }] });
  return false;
});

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

/* A refresh can read a new publication/revision, but only from the same attachment and display
   occurrence. Keep weak bindings: a list in a long-lived frame must not retain a killed note. */
class DiagScope {
  readonly buffer: WeakRef<EdBuffer>;
  readonly reader: WeakRef<EdBuffer>;
  readonly doc: WeakRef<ReadDocument>;
  readonly display: WeakRef<EdBuffer>;
  readonly occurrence?: number;
  constructor(b: EdBuffer, reader: EdBuffer, d: ReadDocument, display: EdBuffer, occurrence?: number) {
    this.buffer = new WeakRef(b); this.reader = new WeakRef(reader); this.doc = new WeakRef(d);
    this.display = new WeakRef(display);
    this.occurrence = occurrence;
  }
  live() {
    const b = this.buffer.deref(), reader = this.reader.deref(), d = this.doc.deref(), display = this.display.deref();
    return !!(b && reader && d && display && E.buffers.includes(display) && E.buffers.includes(b) &&
      readDocument(reader) === d && live(d) && (docs.has(reader) || diskSynchronized(reader, d)) && (this.occurrence === undefined ||
        display.excerptList?.occurrence(this.occurrence)?.source === b));
  }
  pin() {
    if (!this.live()) return false;
    const reader = this.reader.deref()!, d = this.doc.deref();
    const pin = documentAt(reader, reader.restriction?.s ?? 0);
    return pin.doc === d && pin;
  }
  // Unlike keeping pin.current, these row leases do not keep a killed source, its undo or
  // its old sent text alive. A fresh publication may acquire a new lease on this same Doc.
  lease() {
    const reader = this.reader.deref()!, owner = reader.excerpt?.source ?? reader;
    const versions = [...new Set([reader, owner, this.buffer.deref()!, this.display.deref()!])].map(b => {
      const ref = new WeakRef(b), token = Ed.excerptSourceToken(b), q = b.restriction, lo = q?.s, hi = q?.e, mode = b.mode, file = b.file;
      return () => { const live = ref.deref(); return !!live && Ed.excerptSourceToken(live) === token && live.mode === mode &&
        live.file === file && !live.shared && live.restriction === q && q?.s === lo && q?.e === hi; };
    });
    return () => this.live() && versions.every(check => check());
  }
  __print() { return '#<diagnostic-scope>'; }
}
D('%flymake-source', 'PROJECT?', 'Capture an existing attachment for diagnostics; never create a reader, start or synchronize.', ([project]: SchemeValue[]) => {
  const display = E.sel?.buffer ?? cur(), list = display.excerptList ? listOrigin(display) : null;
  if (display.excerptList && !list) return signal('user-error', 'Point is not in an accessible excerpt');
  const b = list?.item.source ?? display, here = existingBody(b, list?.point ?? b.pt);
  let reader = here?.view ?? (ofBuffer.has(b) ? b : undefined);
  if (!reader && !b.excerpt) {
    const bodies = ownerReaders.get(b);
    if (bodies?.length) {
      if (project && bodies.some(h => h.s !== bodies[0].s))
        return signal('user-error', 'Move point into a fence to choose its language server');
      reader = bodies[0].view;
    }
  }
  const d = reader && readDocument(reader);
  if (!reader || !d || !live(d)) return signal('user-error', 'No language server for this buffer (M-x eglot starts one)');
  const scope = new DiagScope(b, reader, d, display, list?.item.id), pin = scope.pin();
  return pin && [scope, Ed.languageDocument(pin), b.name, abbr(d.s.root)];
});
D('%flymake-document', 'SCOPE', 'A fresh diagnostic read lease for this same source attachment, or #f.', ([scope]: SchemeValue[]) => {
  const pin = scope instanceof DiagScope && scope.pin();
  return pin && Ed.languageDocument(pin);
});
const diagRevision = new WeakMap<object, number>();
let diagSerial = 0;
const diagStamp = (s: Session, b: EdBuffer) => Math.max(diagRevision.get(s) ?? 0, diagRevision.get(b.excerpt?.source ?? b) ?? 0);
const diagLists = new Map<EdBuffer, { scope: DiagScope; session: WeakRef<Session>; stamp: number }>();
type DiagnosticFacts = [string, number, number, string, SchemeSym, number, string, string, number | false];
const bufferDiagReports = new WeakMap<object, OwnedLocationReport<SchemeValue[]>>();
const projectDiagReports = new WeakMap<object, OwnedLocationReport<SchemeValue[]>>();
const diagReportBuffers = new WeakMap<EdBuffer, OwnedLocationReport<SchemeValue[]>>();
function diagReport(scope: DiagScope, project: boolean, create: boolean) {
  const key = project ? scope.doc.deref()?.s : scope.display.deref();
  if (!key) return;
  const owners = project ? projectDiagReports : bufferDiagReports;
  let report = owners.get(key);
  if (!report && create) owners.set(key, report = new OwnedLocationReport<SchemeValue[]>());
  return report;
}
D('%flymake-report', 'SCOPE PROJECT?', 'Get the host-owned report for this source or project, without adopting a named buffer.', ([scope, project]: SchemeValue[]) => {
  if (!(scope instanceof DiagScope) || typeof project !== 'boolean') return signal('wrong-type-argument', 'Expected a diagnostic scope and project flag');
  if (!scope.live()) return L.quit(true);
  const report = diagReport(scope, project, true)!;
  const label = project ? 'project ' + abbr(scope.doc.deref()!.s.root) : scope.buffer.deref()!.name;
  const b = report.buffer(`*Flymake diagnostics for ${label}*`);
  diagReportBuffers.set(b, report);
  if (b.mode !== 'flymake-diagnostics-buffer-mode') Ed.switchMajorMode(b, 'flymake-diagnostics-buffer-mode');
  return b;
});
D('%flymake-report-row', 'BUFFER INDEX', 'The existing diagnostic on this line of the unchanged report, or #f.', ([b, i]: SchemeValue[]) =>
  b instanceof Ed.Buffer && typeof i === 'number' && diagReportBuffers.get(b)?.current(b)?.slots[i] || false);
D('%flymake-watch!', 'BUFFER SCOPE', 'Subscribe this live list to later diagnostic publications.', ([lb, scope]: SchemeValue[]) => {
  const d = scope instanceof DiagScope && scope.doc.deref(), b = scope instanceof DiagScope && scope.buffer.deref();
  if (!(lb instanceof Ed.Buffer) || !b || !d || !(scope instanceof DiagScope)) return signal('wrong-type-argument', 'Expected a buffer and diagnostic scope');
  if (!diagReportBuffers.get(lb)?.current(lb)) return false;
  diagLists.set(lb, { scope, session: new WeakRef(d.s), stamp: diagStamp(d.s, b) });
  return false;
});

// A checkpoint is a seek hint in a *fresh* read of the same scope, not a cursor or a location.
class DiagCheckpoint {
  readonly scope: DiagScope;
  readonly path: string;
  readonly offset: number;
  constructor(scope: DiagScope, path: string, offset: number) {
    this.scope = scope; this.path = path; this.offset = offset;
  }
  __print() { return '#<diagnostic-page-start>'; }
}
function* diagnosticBatches(s: Session, b: EdBuffer, project: boolean, start: string): Generator<[string, DiagBatch]> {
  if (project) {
    const paths = diagnosticPaths.get(s);
    if (paths) for (let i = Math.min(paths.length - 1, start ? firstIndex(paths.length, i => paths[i] < start) : 0); i >= 0 && i < paths.length; i++) {
      const path = paths[i]; yield [path, s.diags.get(path)!];
    }
    return;
  }
  if (b.excerpt) {
    const body = diagnosticsAtBody(b);
    if (body) yield [body.h.path, body.h.s.diags.get(body.h.path)!];
  } else {
    if (b.file) {
      const path = Ed.host.files!.resolve(b.file), batch = ofBuffer.get(b)?.diags.get(path);
      if (batch && !batch.body) yield [path, batch];
    }
    for (const body of bodyDiagsByOwner.get(b)?.sets ?? []) yield [body.h.path, body.h.s.diags.get(body.h.path)!];
  }
}
type DiagReader = (chosen: boolean, local?: boolean) => XrefDestination;
const diagLocations = new WeakMap<SchemeValue[], { facts: DiagnosticFacts; read: DiagReader }>();
const diagnosticPages = new WeakMap<object, { scope: DiagScope; project: boolean; stamp: number; rows: Set<SchemeValue> }>();
D('%flymake-publish!', 'BUFFER SCOPE PAGE ROWS EMPTY LINE', 'Publish the verified diagnostic labels and line map together. Return the selected line start.', ([b, scope, page, order, empty, line]: SchemeValue[]) => {
  const report = b instanceof Ed.Buffer && diagReportBuffers.get(b);
  if (!(b instanceof Ed.Buffer) || !report || !(scope instanceof DiagScope) || !Array.isArray(order) ||
      typeof line !== 'number' || !Number.isSafeInteger(line) || line < 0 || typeof empty !== 'string')
    return signal('wrong-type-argument', 'Expected a diagnostic report, scope, page, row order and line');
  if (page !== false) {
    const pin = Array.isArray(page) && pageOrigins.get(page), original = Array.isArray(page) && diagnosticPages.get(page);
    if (!pin || !original || original.scope !== scope || diagReport(scope, original.project, false) !== report ||
        original.rows.size !== order.length || new Set(order).size !== order.length || !order.every(r => original.rows.has(r)))
      return signal('user-error', 'Unexpected diagnostic publication');
    const source = scope.buffer.deref();
    if (!source || !pin.current() || diagStamp(pin.s, source) !== original.stamp) return L.quit(true);
  } else if (order.length || !report.current(b) || diagLists.get(b)?.scope !== scope) return L.quit(true);
  const texts: string[] = [], slots: (SchemeValue[] | false)[] = [];
  for (let i = 0; i < order.length;) {
    const facts = (i: number) => diagLocations.get(order[i] as SchemeValue[])!.facts;
    const [path, , , heading, access] = facts(i), coords: string[] = [];
    let width = 0;
    for (let j = i; j < order.length && facts(j)[0] === path; j++) {
      const [, line, col] = facts(j), coord = `${line}:${col}`;
      coords.push(coord); width = Math.max(width, coord.length);
    }
    texts.push(heading + (access === intern('external') ? ' [outside project]' : '')); slots.push(false);
    for (const coord of coords) {
      const [, , , , , severity, message, source] = facts(i);
      texts.push('  ' + coord.padEnd(width + 2) + (severity === 1 ? 'error' : severity === 2 ? 'warning' : 'note').padEnd(9) + message + (source ? `  (${source})` : ''));
      slots.push(order[i++] as SchemeValue[]);
    }
  }
  if (!texts.length) { texts.push(empty); slots.push(false); }
  report.publish(b, texts, slots, false);
  return Ed.lineStartB(b, Math.min(line + 1, slots.length)) + 1;
});
D('%flymake-location', 'ROW CHOSEN?', 'Resolve the bound diagnostic, not its public path or offsets. Selection never starts a server.', ([row, chosen]: SchemeValue[]) => {
  if (typeof chosen !== 'boolean' || (chosen ? row !== false : !Array.isArray(row)))
    return signal('wrong-type-argument', 'Expected a diagnostic row or a report choice');
  const key = chosen ? diagReportBuffers.get(cur())?.rowAtPoint() : row;
  const place = Array.isArray(key) && diagLocations.get(key);
  if (!place) return signal('user-error', 'No diagnostic here');
  const { b, pt } = place.read(chosen);
  return L.cons(b, pt + 1);
});
D('%flymake-source-point', 'ROW', 'Resolve a diagnostic to a gap in the current accessible source occurrence, without visiting a file.', ([row]: SchemeValue[]) => {
  const read = Array.isArray(row) && diagLocations.get(row)?.read;
  if (!read) return signal('wrong-type-argument', 'Expected a diagnostic row');
  const { b, pt } = read(false, true), display = E.sel?.buffer ?? cur();
  const list = display.excerptList && listOrigin(display), source = list ? list.item.source : display;
  const p = list ? list.item.base + pt - list.item.start : pt, q = display.restriction;
  if (b !== source || list && (pt < list.item.lo || pt > list.item.hi) || q && (p < q.s || p > q.e))
    return signal('user-error', 'The diagnostic is not in this occurrence');
  return p + 1;
});

/* Prepare one batch only when reached. Verify both the publication and the actual destination
   again on selection. A projected diagnostic never passes through a file-name visitor. */
function bindDiagnostic(s: Session, path: string, batch: DiagBatch, dest: EdBuffer | null | undefined, inside: boolean, current: () => boolean) {
  const f = Ed.host.files!, { canonical } = batch, root = s.root, bound = new WeakRef(batch), session = new WeakRef(s);
  const snapshot = batch.body && new WeakRef(batch.body), ownerToken = batch.body && Ed.excerptSourceToken(batch.body.h.owner);
  let target = dest && new WeakRef(dest), destVersion = dest?.ver, attachment = dest && attachmentIds.get(dest);
  return (logical: number | undefined, p: number | undefined, line: number, col: number): DiagReader => (chosen, local) => {
    const snap = snapshot?.deref(), active = session.deref()?.diags.get(path), boundTarget = target?.deref();
    if (!current() || !active || active !== bound.deref() || target && (!boundTarget ||
        !E.buffers.includes(boundTarget) || boundTarget.ver !== destVersion || attachmentIds.get(boundTarget) !== attachment))
      return signal('user-error', snapshot ? 'The code body location is no longer available' : 'The diagnostic is no longer available');
    if (snapshot) {
      if (!snap || !boundTarget || !liveBodyDiags(snap) || !bodyCurrent(snap.h, snap.doc) || Ed.excerptSourceToken(snap.h.owner) !== ownerToken)
        return signal('user-error', 'The code body location is no longer available');
      const { h } = snap, bounds = Ed.excerptBounds(h.view)!;
      const view = !boundTarget.excerpt && bounds.start === bounds.close ?
        E.buffers.find(v => v.excerpt?.source === h.owner && Ed.excerptBounds(v)?.open === bounds.open) : boundTarget;
      const pt = view?.excerpt ? logical! : Ed.excerptSourcePoint(h.view, logical!), q = view?.restriction;
      if (!view || pt === null || q && (pt < q.s || pt > q.e)) return signal('user-error', 'The code body location is no longer available');
      return { b: view, pt };
    }
    if (!canonical || f.truename?.(path) !== canonical || !f.exists(path) || inProject(f, path, root) !== inside ||
        (Ed.findLocalFile(path) ?? undefined) !== boundTarget)
      return signal('user-error', 'The diagnostic target changed; request the diagnostics again');
    if (!inside && !chosen) return signal('user-error', 'Choose this external diagnostic in the list');
    if (boundTarget) {
      if (!boundTarget.file || f.truename(boundTarget.file) !== canonical) return signal('user-error', 'The diagnostic target changed');
      const pt = p ?? locationIndex(boundTarget).at(line - 1, col - 1), q = boundTarget.restriction;
      if (q && (pt < q.s || pt > q.e)) return signal('user-error', 'The diagnostic is outside the accessible source');
      return { b: boundTarget, pt };
    }
    if (local) return signal('user-error', 'No open diagnostic source');
    const place = resolveXref({ path, line: line - 1, character: col - 1 }, root, chosen, canonical);
    target = new WeakRef(place.b); destVersion = place.b.ver; attachment = attachmentIds.get(place.b);
    return place;
  };
}
function diagnosticRows(s: Session, path: string, batch: DiagBatch, b: EdBuffer, project: boolean, current: () => boolean) {
  const f = Ed.host.files!, { body } = batch, root = s.root;
  const dest = body ? project ? body.h.owner : b : Ed.findLocalFile(path);
  const group = body ? f.resolve(body.h.owner.file!) : path;
  const inside = inProject(f, group, root), access = intern(body ? 'body' : inside ? 'project' : 'external');
  const heading = oneLine(body && dest?.excerpt ? dest.name : inside ? under(group, root)! : abbr(group), 300);
  const bind = bindDiagnostic(s, path, batch, dest, inside, current);
  const bounds = body && Ed.excerptBounds(body.h.view);
  const markers = !body && dest && placed.get(dest)?.s === s ? placed.get(dest)!.items : undefined;
  return (i: number) => {
    const d = batch.items[i], logical = body?.items[i].start;
    if (body && (!bounds || !dest || !liveBodyDiags(body))) return false;
    const p = logical === undefined ? markers?.[i].start.pos : dest!.excerpt ? logical : bounds!.start === bounds!.close
      ? bounds!.openToken : Ed.excerptSourcePoint(body!.h.view, logical);
    if (p === null) return false;
    const line = p === undefined ? d.line + 1 : Ed.lineNoB(dest!, p);
    const col = p === undefined ? d.character + 1 : p - Ed.lineStartB(dest!, line) + 1;
    const facts: DiagnosticFacts = [group, line, col, heading, access, d.severity, cut(d.message.replace(/\s*\n\s*/g, ' '), DIAG_ROW_MAX), d.source, p ?? false];
    const row = [...facts];
    diagLocations.set(row, { facts, read: bind(logical, p, line, col) });
    return row;
  };
}
for (const [kind, project] of [['diagnostics', false], ['projectDiagnostics', true]] as const) {
  readFamilies.set(kind, { what: 'diagnostics', args: a => !a.length || a[0] instanceof DiagScope &&
    (a.length === 1 || a.length === 2 && (a[1] instanceof DiagCheckpoint && a[1].scope === a[0] ||
      !project && (a[1] === intern('after') || a[1] === intern('before')))),
    pages(pin, _, args) {
      const origin = args[0] as DiagScope | undefined, b = origin ? origin.buffer.deref() : pin.target.list?.item.source ?? pin.display;
      if (!b || origin && (!origin.live() || origin.doc.deref() !== pin.doc)) return { pull: () => false };
      const scope = origin ?? new DiagScope(b, documentBuffer(pin.target), pin.doc, pin.display, pin.target.list?.item.id);
      const current = scope.lease();
      const seek = args[1], start = seek instanceof DiagCheckpoint ? seek.path : '';
      const direction = seek === intern('after') ? 1 : seek === intern('before') ? -1 : 0;
      const display = scope.display.deref(), list = display?.excerptList ? listOrigin(display) : null;
      const point = list?.point ?? b.pt, lo = list?.item.lo ?? b.restriction?.s ?? 0, hi = list?.item.hi ?? b.restriction?.e ?? b.rope.length;
      const stamp = diagStamp(pin.s, b);
      let batches = diagnosticBatches(pin.s, b, project, start), next = batches.next(), first = !start;
      if (start && !project) {
        // A buffer has at most one real batch and BODY_LIMIT attached occurrences.
        while (!next.done && next.value[0] !== start) next = batches.next();
        if (next.done) { batches = diagnosticBatches(pin.s, b, false, ''); next = batches.next(); first = true; }
      }
      let i = seek instanceof DiagCheckpoint && !next.done && next.value[0] === start ? Math.min(seek.offset, next.value[1].items.length - 1) : 0;
      let row: ((i: number) => SchemeValue[] | false) | undefined;
      return { pull(budget) {
        if (!current() || stamp !== diagStamp(pin.s, b)) return false;
        const extra = [first || next.done ? false : new DiagCheckpoint(scope, next.value[0], i)];
        first = false;
        const rows: SchemeValue[] = [];
        while (!next.done && budget-- > 0) {
          const [path, batch] = next.value, { body } = batch;
          if (direction) {
            // Each batch is already position-indexed at publish time. Seek to one neighbor per
            // batch; Scheme chooses among the candidates for the real file and its fences.
            const markers = !body && placed.get(b)?.items;
            const pos = (j: number) => body ? b.excerpt ? body.items[j].start : Ed.excerptSourcePoint(body.h.view, body.items[j].start) :
              markers ? markers[j].start.pos : null;
            const k = firstIndex(batch.items.length, j => direction > 0 ? (pos(j) ?? -1) <= point : (pos(j) ?? -1) < point);
            i = direction > 0 ? k : k - 1;
            const p = i >= 0 && i < batch.items.length ? pos(i) : null;
            if (p === null || p < lo || p > hi || body && !b.excerpt && Ed.excerptBounds(body.h.view)?.start === Ed.excerptBounds(body.h.view)?.close) {
              next = batches.next(); i = 0; continue;
            }
          }
          row ??= diagnosticRows(body?.h.s ?? (!project ? ofBuffer.get(b) : undefined) ?? pin.s, path, batch, b, project, current);
          const value = row(i++);
          if (value) rows.push(value);
          if (direction || i === batch.items.length) { i = 0; row = undefined; next = batches.next(); }
        }
        if (!direction) diagnosticPages.set(rows, { scope, project, stamp, rows: new Set(rows) });
        return { rows, more: !next.done, extra };
      } };
    } });
}
/* The sessions whose diagnostics changed since the lists were last drawn, and the timer that draws them. */
const diagDirty = new Set<Session>();
const diagDirtyOwners = new Set<EdBuffer>();
let diagTimer: ReturnType<typeof setTimeout> | null = null;
/* S's diagnostics changed: the mode line drawn again, the echo area's diagnostics at point, and S's lists after
   timing.diagnostics, each list's error list replaced when it is still the list's (the place kept). */
function diagsChanged(s: Session, owner?: EdBuffer) {
  diagRevision.set(s, ++diagSerial);
  if (owner) diagRevision.set(owner, diagSerial);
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
    for (const b of owners) {
      const told = Ed.localValue(b, 'eglot-diagnostics-function');
      if (L.truthy(told) && Ed.bufferLive(b)) void Ed.callWithEditorIO(told, [b], 'background').catch(e => { if (!L.isQuietQuit(e)) Ed.reportError(e); });
    }
    for (const [lb, { scope, session, stamp }] of diagLists) {
      const b = scope.buffer.deref(), s = session.deref();
      if (!diagReportBuffers.get(lb)?.current(lb) || !b || !s) { diagLists.delete(lb); continue; }
      if ((!dirty.has(s) && !owners.has(b.excerpt?.source ?? b)) || stamp === diagStamp(s, b)) continue;
      const stopped = s.state === 'stopped' || s.state === 'stopping';
      // The final refresh must still belong to this exact report subscription.
      void Ed.callWithEditorIO(intern('flymake--changed'), [lb, scope, stopped ? label(s) : false], 'background')
        .then(() => Ed.scheduleRender(), e => { if (!L.isQuietQuit(e)) Ed.reportError(e); })
        .finally(() => { if (stopped && diagLists.get(lb)?.scope === scope) diagLists.delete(lb); });
    }
  }, timing.diagnostics);
}
L.set('flymake-diagnostics-buffer-mode-map', new Ed.Keymap('flymake-diagnostics-buffer-mode-map'));

/* ---- workspace edits and rename ---- */

/* A workspace edit changes at most EDIT_FILES_MAX files and makes at most EDIT_EDITS_MAX text edits. */
const EDIT_FILES_MAX = 1000, EDIT_EDITS_MAX = 2048, EDIT_UNITS_MAX = 8 * 1024 * 1024, MAPPED_UNITS_MAX = 2 * 1024 * 1024;
const FORMAT_ROWS_MAX = 2048;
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
  if (typeof edit !== 'object' || Array.isArray(edit)) return refuse('it is not a workspace edit');
  const o = edit as { documentChanges?: unknown; changes?: unknown };
  if ('changeAnnotations' in o) return refuse('annotated workspace edits are not supported');
  if (o.documentChanges !== undefined && (!Array.isArray(o.documentChanges) || onlyPath && o.changes !== undefined) ||
      o.changes !== undefined && (!o.changes || typeof o.changes !== 'object' || Array.isArray(o.changes)))
    return refuse('malformed or ambiguous workspace edit');
  const parts: { uri: unknown; version: unknown; edits: unknown[] }[] = [];
  let count = 0;
  const add = (uri: unknown, version: unknown, edits: unknown) => {
    if (!Array.isArray(edits)) {
      const path = typeof uri === 'string' && pathOf(uri);
      return refuse(path ? `its edits of ${nm(path)} are not a list` : 'the document edits are not a list');
    }
    if ((count += edits.length) > EDIT_EDITS_MAX) return refuse(`it makes more than ${EDIT_EDITS_MAX} edits`);
    parts.push({ uri, version, edits });
  };
  if (Array.isArray(o.documentChanges)) {
    if (o.documentChanges.length > EDIT_FILES_MAX) return refuse(`it changes more than ${EDIT_FILES_MAX} files`);
    for (const dc of o.documentChanges) {
      if (!dc || typeof dc !== 'object') return refuse('a document change is malformed');
      const c = dc as { kind?: unknown; textDocument?: { uri?: unknown; version?: unknown }; edits?: unknown };
      if (c.kind !== undefined) return refuse(`it would ${typeof c.kind === 'string' ? clean(c.kind.slice(0, 20)).replace(/\n/g, ' ') : 'change'} a file, which is not done here`);
      if (!c.textDocument || typeof c.textDocument !== 'object') return refuse('a document change names no document');
      add(c.textDocument.uri, c.textDocument.version, c.edits);
    }
  } else if (o.changes && typeof o.changes === 'object') {
    const changes = o.changes as Record<string, unknown>;
    for (const uri in changes) if (Object.hasOwn(changes, uri)) {
      if (parts.length === EDIT_FILES_MAX) return refuse(`it changes more than ${EDIT_FILES_MAX} files`);
      add(uri, null, changes[uri]);
    }
  }
  const out: FileEdit[] = [], seen = new Set<string>();
  let units = 0;
  for (const p of parts) {
    const path = typeof p.uri === 'string' ? pathOf(p.uri) : null;
    if (!path) return refuse(`${typeof p.uri === 'string' ? clean(cut(p.uri, 200)) : 'a document'} is not a file`);
    if (onlyPath ? path !== onlyPath : reservedBodyPath(path))
      return refuse(onlyPath ? `it targets another document (${nm(path)}). Run a project-wide rename from an actual code file`
                             : 'a fence document cannot be edited from another document');
    if (seen.has(path)) return refuse(`it names ${nm(path)} twice`);
    seen.add(path);
    if (p.version === undefined) return refuse(`the version of ${nm(path)} is missing`);
    if (p.version !== null && !Number.isSafeInteger(p.version)) return refuse(`the version of ${nm(path)} is not a number`);
    const edits: FileEdit['edits'] = [];
    for (const e of p.edits) {
      if (hasUnsupportedEditMetadata(e))
        return refuse('annotated or interactive workspace text edits are not supported');
      const r = e && typeof e === 'object' ? (e as { range?: { start?: { line?: unknown; character?: unknown }; end?: { line?: unknown; character?: unknown } } }).range : undefined;
      const text = e && typeof e === 'object' ? (e as { newText?: unknown }).newText : undefined;
      const st = r && typeof r === 'object' ? r.start : undefined, en = r && typeof r === 'object' ? r.end : undefined;
      if (!st || !en || !isCount(st.line) || !isCount(st.character) || !isCount(en.line) || !isCount(en.character) || typeof text !== 'string') return refuse(`an edit of ${nm(path)} is malformed`);
      if ((units += text.length) > (onlyPath ? MAPPED_UNITS_MAX : EDIT_UNITS_MAX)) return refuse('the replacement text is too large');
      edits.push({ start: { line: st.line, character: st.character }, end: { line: en.line, character: en.character }, text });
    }
    out.push({ path, version: p.version as number | null, edits });
  }
  return out;
}

function addTrimmedOp(ops: EdAppliedOp[], at: number, old: string, text: string) {
  const n = Math.min(old.length, text.length);
  let pre = 0; while (pre < n && old.charCodeAt(pre) === text.charCodeAt(pre)) pre++;
  if (pre && (!textGap(old, pre) || !textGap(text, pre))) pre--;
  let suf = 0; while (suf < n - pre && old.charCodeAt(old.length - 1 - suf) === text.charCodeAt(text.length - 1 - suf)) suf++;
  if (suf && (!textGap(old, old.length - suf) || !textGap(text, text.length - suf))) suf--;
  if (pre + suf !== old.length || pre + suf !== text.length)
    ops.push([at + pre, old.slice(pre, old.length - suf), text.slice(pre, text.length - suf)]);
}

// Bound both row tables before constructing either one. Count encoded EOLs,
// too: a formatter can return LF for a fence that must retain CRLF.
function chargeFormatting(text: string, budget: { rows: number; units: number }, eol?: string) {
  const breaks = /\r\n|[\r\n]/g;
  let end = 0, units = text.length, lines = 0;
  while (breaks.test(text)) {
    if (++budget.rows > FORMAT_ROWS_MAX) return refuse('too many formatting rows');
    end = breaks.lastIndex;
    if (eol ? eol.endsWith('\n') : text.charCodeAt(end - 1) === 10) lines++;
    if (eol) units += eol.length - (text.charCodeAt(end - 1) === 10 && text.charCodeAt(end - 2) === 13 ? 2 : 1);
  }
  if (end < text.length && ++budget.rows > FORMAT_ROWS_MAX) return refuse('too many formatting rows');
  if ((budget.units += units) > MAPPED_UNITS_MAX) return refuse('the formatting edit is too large');
  return lines;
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
function addFormattingOps(ops: EdAppliedOp[], at: number, old: string, text: string, eol: string) {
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
    if ((end < old.length) !== ended) ops.push([at + end, old.slice(end), ended ? eol : '']);
  }
}

// Plans stay in original document coordinates, including unchanged text.
// Only the wire representation can arrive unordered. Do not construct a
// second line index (or flatten a physical rope) to decode a handful of gaps.
type DocumentRow = [number, number, string];
function wirePlan(b: EdBuffer, fe: FileEdit, name: string): DocumentRow[] {
  const rows: DocumentRow[] = [], index = locationIndex(b), lines = b.rope.lineOf(Infinity, true);
  let sorted = true;
  const compare = (a: DocumentRow, z: DocumentRow) => a[0] - z[0] || a[1] - z[1];
  for (const x of fe.edits) {
    if (x.start.line >= lines || x.end.line >= lines) return refuse(`an edit of ${name} is past its last line, ${lines}`);
    if (byPlace(x.end, x.start) < 0) return refuse(`an edit of ${name} ends before it starts`);
    const s = index.at(x.start.line, x.start.character, true), e = index.at(x.end.line, x.end.character, true);
    if (s < 0 || e < 0) return refuse(`an edit of ${name} has an invalid UTF-16 position`);
    const row: DocumentRow = [s + 1, e + 1, x.text];
    if (sorted && rows.length && compare(rows[rows.length - 1], row) > 0) sorted = false;
    rows.push(row);
  }
  if (!sorted) rows.sort(compare); // stable: equal-gap insertions stay in server order
  for (let i = 1; i < rows.length; i++) if (rows[i][0] < rows[i - 1][1]) return refuse(`two edits of ${name} overlap`);
  return rows;
}
function opsFor(t: string, rows: DocumentRow[], format?: BodyFormat) {
  const input: EdAppliedOp[] = [], ops: EdAppliedOp[] = [];
  const budget = { rows: 0, units: 0 };
  for (let i = rows.length - 1; i >= 0; i--) {
    const [beg, end, text] = rows[i], s = beg - 1, e = end - 1;
    if (format?.span && (s < format.span[0] || e > format.span[1])) return refuse('an edit is outside the accessible fence range');
    const old = t.slice(s, e);
    if (format) {
      const before = chargeFormatting(old, budget), after = chargeFormatting(text, budget, format.eol);
      // Replaced rows can keep their spelling. Newly introduced rows need
      // continuation prefixes even when the logical reply itself fits.
      if ((budget.units += Math.max(0, after - before) * format.prefixWidth) > MAPPED_UNITS_MAX)
        return refuse('the formatting edit is too large');
    }
    input.push([s, old, text]);
  }
  // Formatter hunks acquire their physical EOLs below. Judge their final
  // boundaries only after that conversion, not against the server spelling.
  if (!format) Ed.joinDocumentOps(t, input);
  for (let i = input.length - 1; i >= 0; i--) {
    const [s, old, text] = input[i];
    if (old === text) continue;
    if (format && (/[\r\n]/.test(old) || /[\r\n]/.test(text))) {
      const failure = addFormattingOps(ops, s, old, text, format.eol);
      if (failure) return refuse(failure);
    } else addTrimmedOp(ops, s, old, text);
  }
  ops.reverse();
  if (format) Ed.joinDocumentOps(t, ops);
  return ops;
}

/* The read target can follow an unchanged body after intervening prose edits.
   A write cannot: capture the source revision before waiting even for startup.
   Doc is mutable; keep the version and text that actually went on the wire. */
interface BodyEdit {
  target: ReadTarget; h: BodyHandle; view: EdBuffer; ownerVer: number;
  site: WriteSite;
  doc: Doc; version: number; text: string;
  access: EdBuffer['restriction']; stamp: string | null;
}
async function captureBodyEdit(target: ReadTarget, cap: string, what: string, ownerVer = target.body?.owner.ver, wait = quittable): Promise<BodyEdit> {
  const { body: h, b: view } = target;
  if (!h || ownerVer === undefined || view.excerpt?.source !== h.owner) return refuse('invoke this command inside the editable fence body');
  const access = view.restriction && { ...view.restriction };
  const site = captureWriteSite();
  await readyFor(h.view, cap, what, wait);
  if (!target.valid() || h.owner.ver !== ownerVer) return refuse('its fence, source, point or window changed');
  flush(h.view);
  const doc = docs.get(h.view);
  if (!doc || !bodyCurrent(h, doc)) return refuse('its fence document is no longer synchronized');
  if (!textGap(doc.text, target.pt)) return refuse('point is not on an LSP text boundary');
  const t = { target, site, h, view, ownerVer, access, doc, version: doc.sent, text: doc.text, stamp: h.owner.disk?.stamp ?? null };
  checkBodyEdit(t);
  return t;
}
function checkBodyEdit(t: BodyEdit, view = t.view) {
  if (view.restriction?.s !== t.access?.s || view.restriction?.e !== t.access?.e)
    refuse('the accessible fence range changed');
  if (view !== t.view || view.excerpt?.source !== t.h.owner || t.ownerVer !== t.h.owner.ver || (t.h.owner.disk?.stamp ?? null) !== t.stamp ||
      !t.target.valid() || !Ed.excerptBounds(view) || t.version !== t.doc.sent || !bodyCurrent(t.h, t.doc))
    refuse('its fence, source, point, window or document version changed');
}
async function requestBodyEdit(t: BodyEdit, method: string, params: Record<string, unknown>, wait = quittable): Promise<unknown> {
  checkBodyEdit(t);
  const res = await wait(t.h.s.conn!.request(method, { ...params, textDocument: { uri: t.doc.uri } }, { timeout: timing.request }));
  checkBodyEdit(t);
  return res;
}

interface BodyFormat { span?: readonly [number, number]; eol: string; prefixWidth: number }
// Completion keeps its original request lease through the popup/snippet
// prompt; its accepted item uses exactly the same checked writer as rename.
function applyBodyEdits(t: BodyEdit, edits: unknown, view: EdBuffer) {
  checkBodyEdit(t, view);
  const pin = documentAt(view, view.pt);
  if (pin.doc !== t.doc) return refuse('the fence document changed');
  return applyPreparedReply(prepareDocumentReply(t.site, pin, { changes: { [t.doc.uri]: edits } }, null, undefined, () => checkBodyEdit(t, view))).edits;
}

interface ListEdit {
  target: ReadTarget & { list: ListOrigin };
  site: WriteSite;
  doc: Doc; version: number; text: string; stamp: string | null;
}
async function captureListEdit(target: ReadTarget, cap: string, what: string, wait = quittable): Promise<ListEdit> {
  const list = target.list!, site = captureWriteSite();
  const b = documentBuffer(target), s = await readyFor(b, cap, what, wait);
  if (!target.valid()) return refuse('its excerpt, source, point or window changed');
  flush(b);
  const doc = docs.get(b);
  if (!doc || !textGap(doc.text, target.pt)) return refuse('the server document or its UTF-16 position is unavailable');
  const t = { target: { ...target, list }, site, doc, version: doc.sent, text: doc.text,
    stamp: list.item.source.disk?.stamp ?? null };
  checkListEdit(t);
  return t;
}
function checkListEdit(t: ListEdit) {
  const { target, doc, version, text, stamp } = t, b = documentBuffer(target);
  const { display, item } = target.list, { source } = item, now = listOrigin(display)?.item;
  if (!target.valid() || !now || now.id !== item.id || now.source !== source || now.base !== item.base ||
      now.start !== item.start || now.end !== item.end || now.lo !== item.lo || now.hi !== item.hi || (source.disk?.stamp ?? null) !== stamp ||
      docs.get(b) !== doc || !live(doc) || doc.sent !== version || doc.text !== text)
    return refuse('its excerpt, source, point, window or document version changed');
  if (target.body) {
    if (!bodyCurrent(target.body, doc)) return refuse('its code body is no longer synchronized');
  } else {
    if (source.file !== doc.file || source.mode !== doc.mode || rootOf(source) !== doc.s.root || doc.checked !== source.ver || !doc.matchesSent)
      return refuse('the real source document is no longer synchronized');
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
function applyListWorkspaceEdit(t: ListEdit, edit: unknown, caret: number) {
  checkListEdit(t);
  const { display } = t.target.list, pin = documentAt(display, display.pt);
  if (pin.doc !== t.doc) return refuse('the excerpt document changed');
  return applyPreparedReply(prepareDocumentReply(t.site, pin, edit, null, undefined, () => checkListEdit(t)), caret).edits;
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
// The inline language facade snapshots the owner's mark. Capture the displayed
// selection before an on-demand attachment or prompt, not whichever mark the
// facade happens to hold when the server is ready.
type SelectionCheck = () => true;
const selectionChecks = new WeakSet<SelectionCheck>();
const isLanguageSelectionCheck = (v: SchemeValue): v is SelectionCheck =>
  typeof v === 'function' && selectionChecks.has(v as SelectionCheck);
function languageSelectionCheck() {
  const b = cur(), display = Ed.inlineSource(b) ?? Ed.listLanguageDisplay(b) ?? b;
  const frame = E.frame, window = E.sel, generation = Ed.inputGeneration();
  const { pt, mark, markActive, visual } = display, state = EvilCore.stateOf(display);
  const visualSpan = state === 'visual' && visual !== 'block' && actionRange(display);
  const check: SelectionCheck = () => {
    if (cur() !== b || frame !== E.frame || window !== E.sel || window?.buffer !== display ||
        generation !== Ed.inputGeneration() || display.pt !== pt || display.mark !== mark ||
        display.markActive !== markActive || display.visual !== visual || EvilCore.stateOf(display) !== state)
      return refuse('the selection changed');
    if (visualSpan) {
      const [a, z] = actionRange(display);
      if (a !== visualSpan[0] || z !== visualSpan[1]) return refuse('the selection changed');
    }
    return true;
  };
  selectionChecks.add(check);
  return check;
}
D('%language-selection-check', '', 'Capture the displayed selection. Calling the result checks the same window, caret and selection, or signals a user error.', languageSelectionCheck);

for (const kind of ['formatting', 'rangeFormatting'] as const) {
  const region = kind === 'rangeFormatting';
  writeFamilies.set(kind, {
    cap: region ? 'documentRangeFormattingProvider' : 'documentFormattingProvider', what: region ? 'range formatting' : 'formatting',
    args: a => region ? a.length === 1 && isLanguageSelectionCheck(a[0]) : !a.length,
    async request(pin, args, wait) {
      const { target, display } = pin, { b, body, list } = target;
      if (cur() !== b || !pin.atPoint()) return refuse('its excerpt, source, point or window changed');
      if (list && !region) return refuse('format a range in the excerpt, or visit the source to format it');
      if (!list && (!body || b.excerpt?.source !== body.owner))
        return signal('user-error', 'LSP fence formatting requires an editable code body; use format-buffer for a file');
      Ed.checkRO(b);
      const reader = documentBuffer(target), doc = docs.get(reader);
      if (!doc || doc !== pin.doc) return refuse('the server document is no longer available');
      const { text, sent } = doc;
      const checkSelection = region ? args[0] as SelectionCheck : undefined;
      checkSelection?.();
      const span = !region ? undefined : list ? listActionRange(target) : bodyActionRange(b);
      if (span && (span[0] === span[1] || display.visual === 'block'))
        return refuse('select one continuous range of code to format');
      if (span && !span.every(p => textGap(text, p)))
        return refuse(list ? 'select one continuous range of code to format' : 'the formatting range is not on LSP text boundaries');
      const site = captureWriteSite(pin);
      const validate = () => {
        if (!pin.atPoint() || cur() !== b || doc.sent !== sent) return refuse('its excerpt, source, point, window or document version changed');
        checkSelection?.();
      };
      const mode = list ? reader : b, width = Number(Ed.localValue(mode, 'tab-width'));
      const bounds = body && Ed.excerptBounds(mode);
      const eol = bounds?.terminator || (list ? /\r\n|\r|\n/.exec(text)?.[0] ?? '\n' :
        body!.owner.rope.charCodeAt(bounds!.start - 2) === 13 ? '\r\n' : '\n');
      const index = span && locationIndex(reader);
      const rpc = pin.s.conn!.request(`textDocument/${kind}`, { textDocument: { uri: doc.uri },
        options: { tabSize: Number.isSafeInteger(width) && width > 0 ? width : 8, insertSpaces: !Ed.localValue(mode, 'indent-tabs-mode') },
        ...(index && span && { range: { start: index.position(span[0]), end: index.position(span[1]) } }),
      }, { timeout: timing.request });
      const edits = await wait(rpc, () => rpc.cancel());
      return { pull: () => {
        const format = { span, eol, prefixWidth: bounds?.prefix.length ?? 0 };
        const [documents, plans] = prepareDocumentReply(site, pin, { changes: { [doc.uri]: edits ?? [] } }, null, format, validate);
        return { rows: [[documents, plans, intern(list ? 'excerpt' : 'fence')]], more: false };
      } };
    },
  });
}

interface HeldDoc {
  b: EdBuffer; d: Doc; born: number; since: number; ver: number; token: number; stamp: string | null;
  disk: EdBuffer['disk'];
  range: EdBuffer['restriction']; lo?: number; hi?: number;
}
interface Held { s: Session; gen: number; epoch: number }
interface WriteRegistry {
  paths: Map<string, Set<HeldDoc>>;
  // Diagnostic only: a recent close gets a more specific refusal. Eviction cannot grant a write.
  closed: Map<string, number>;
}
const registries = new WeakMap<Session, WriteRegistry>();
let writeEpoch = 0;
function registerWorkspaceDoc(b: EdBuffer, d: Doc) {
  let r = registries.get(d.s);
  if (!r) registries.set(d.s, r = { paths: new Map(), closed: new Map() });
  let same = r.paths.get(d.path);
  if (!same) r.paths.set(d.path, same = new Set());
  const range = b.restriction, born = ++writeEpoch;
  same.add(d.held = { b, d, born, since: born, ver: b.ver, token: Ed.excerptSourceToken(b),
    disk: b.disk, stamp: b.disk?.stamp ?? null, range, lo: range?.s, hi: range?.e });
}
function unregisterWorkspaceDoc(h: HeldDoc) {
  const { d } = h, r = registries.get(d.s)!, same = r.paths.get(d.path)!;
  same.delete(h); delete d.held;
  const at = ++writeEpoch;
  if (!same.size) r.paths.delete(d.path);
  else if (same.size === 1) same.values().next().value!.since = at; // was ambiguous
  r.closed.delete(d.path); r.closed.set(d.path, at);
  if (r.closed.size > 256) r.closed.delete(r.closed.keys().next().value!);
}
// One live record per open ordinary document. An edit not yet flushed fails
// the separate checked-version test. Syncing or resetting a baseline advances
// its watermark; an old request cannot acquire the newer authority.
function refreshWorkspaceDoc(b: EdBuffer, synced = false) {
  const h = docs.get(b)?.held;
  if (!h) return;
  const range = b.restriction, stamp = b.disk?.stamp ?? null, token = Ed.excerptSourceToken(b);
  if (!synced && h.ver === b.ver && h.token === token && h.range === range &&
      h.lo === range?.s && h.hi === range?.e && h.disk === b.disk && h.stamp === stamp) return;
  h.since = ++writeEpoch; h.ver = b.ver; h.token = token; h.disk = b.disk; h.stamp = stamp;
  h.range = range; h.lo = range?.s; h.hi = range?.e;
}
H.documentBaselineChanged = refreshWorkspaceDoc;
function heldBy(s: Session): Held { return { s, gen: s.gen, epoch: writeEpoch }; }
function heldFile(held: Held, path: string, name: string) {
  const r = registries.get(held.s), same = r?.paths.get(path);
  if (same && same.size > 1) return refuse(`${name} has an ambiguous open document path`);
  const h = same?.values().next().value;
  if (!h || h.born > held.epoch) return refuse((r?.closed.get(path) ?? 0) > held.epoch
    ? `${name} was closed or reopened while the server worked` : `${name} was not synced to this server when it was asked`);
  if (h.since > held.epoch) return refuse(`${name} has changed since the server made the edit`);
  return h;
}

class IssuedDocumentPlan {
  readonly rows: DocumentRow[];
  constructor(rows: DocumentRow[]) { this.rows = rows; }
  __print() { return '#<document-edit-plan>'; }
}
interface DocumentReply {
  site: WriteSite;
  origin: LanguagePin; pins: LanguagePin[]; plans: IssuedDocumentPlan[]; format?: BodyFormat; validate?: () => void;
}
// Both sides of every issued pair carry provenance. Substituting a fresh
// document-ref, dropping a no-op target, or reordering an issued receipt
// must not turn its surviving members into stand-alone, unguarded edits.
const replyMembers = new WeakMap<object, DocumentReply>(), preparedPairs = new WeakMap<SchemeValue[], DocumentReply>();
function prepareDocumentReply(site: WriteSite, origin: LanguagePin, edit: unknown, held: Held | null, format?: BodyFormat, validate?: () => void): SchemeValue[] {
  const { s, target } = origin, mapped = !!(target.body || target.list);
  const nm = (p: string) => cut(clean(under(p, s.root) ?? abbr(p)).replace(/\n/g, ' '), 200);
  if (!origin.current() || !mapped && (!held || held.s !== s || held.gen !== s.gen))
    return refuse('the server or the project file identities are no longer available');
  validate?.();
  site.validate();
  site.admit(origin);
  const fes = fileEdits(edit, nm, mapped ? origin.doc.path : undefined);
  const reply: DocumentReply = { site, origin, pins: [], plans: [], validate, format };
  const docsOut: SchemeValue[] = [];
  const issue = (p: LanguagePin, rows: DocumentRow[]) => {
    // A pin obtained independently remains usable for a user-specified plan;
    // only this receipt's fresh wrappers may be used for this issued plan.
    const pin = { ...p };
    replyMembers.set(pin, reply);
    reply.pins.push(pin); reply.plans.push(new IssuedDocumentPlan(rows)); docsOut.push(Ed.languageDocument(pin));
  };
  for (const fe of fes) {
    const name = nm(fe.path);
    let p = origin;
    if (!mapped) {
      if (under(fe.path, s.root) === null) return refuse(`${name} is not in ${nm(s.root)}`);
      const h = heldFile(held!, fe.path, name);
      const { b, d, range } = h;
      if (docs.get(b) !== d || !live(d) || ofBuffer.get(b) !== s || !Ed.bufferLive(b))
        return refuse(`${name} was closed or reopened while the server worked`);
      if (h.ver !== b.ver || Ed.excerptSourceToken(b) !== h.token || d.checked !== b.ver ||
          !d.matchesSent || h.range !== b.restriction || h.lo !== range?.s || h.hi !== range?.e)
        return refuse(`${name} has changed since the server made the edit`);
      if (b.disk !== h.disk || (b.disk?.stamp ?? null) !== h.stamp)
        return refuse(`${name} has changed on disk or no longer names the same project file`);
      if (origin.doc !== d) p = documentAt(b, range?.s ?? 0);
      if (p.doc !== d || p.target.body || p.target.list) return refuse(`${name} is no longer the same local buffer`);
    }
    const b = documentBuffer(p.target), doc = docs.get(b);
    if (!doc || doc !== p.doc) return refuse(`${name} is not an open synchronized document`);
    if (fe.version !== null && fe.version !== doc.sent) return refuse(mapped
      ? `stale ${target.body && !target.list ? 'fence ' : ''}document version ${fe.version}; expected ${doc.sent}`
      : `${name} is not the version the edit is of (${fe.version}; the server was told of ${doc.sent})`);
    issue(p, wirePlan(b, fe, name));
  }
  if (!fes.length) issue(origin, []); // An empty server reply still belongs to this request.
  Object.freeze(docsOut); Object.freeze(reply.plans);
  const pair: SchemeValue[] = [docsOut, reply.plans];
  preparedPairs.set(pair, reply); Object.freeze(pair);
  return pair;
}

// Bound the whole command, including Scheme before it calls a writer. Do not parse
// a fence or walk the filesystem on each keystroke. A cold fence may acquire its
// first server, but only on the captured owner, caret and project file.
let commandSite: ((source: EdBuffer, s: Session, occurrence?: number) => boolean) | undefined;
const leaveWriteCommand = () => { commandSite = undefined; };
H.beginWorkspaceCommand = () => {
  if (commandSite) return; // Nested dispatch cannot widen its caller's authority.
  const frame = E.frame ?? E.implicit, window = frame.sel, display = window?.buffer, generation = Ed.inputGeneration();
  const item = display?.excerptList ? Ed.listOccurrence(display) : null;
  const source = item?.source ?? display?.excerpt?.source ?? display, file = source?.file, mode = source?.mode;
  const root = source && (ofBuffer.get(source) ?? ownerReaders.get(source)?.[0]?.s)?.root;
  const point = display?.pt, ver = source?.ver, id = item?.id;
  commandSite = (owner, s, occurrence) => (E.frame ?? E.implicit) === frame && frame.sel === window && generation === Ed.inputGeneration() &&
    window?.buffer === display && source === owner && owner.file === file && owner.mode === mode && occurrence === id &&
    (!root || s.root === root) && (!!display && (!display.excerptList && !globalThis.Markdown?.isMarkdown(owner) ||
      display.pt === point && owner.ver === ver));
  return leaveWriteCommand;
};

interface WriteSite {
  display: EdBuffer; source: EdBuffer; s: Session; mapped: boolean;
  validate(verifyProject?: boolean): void;
  admit(pin: LanguagePin): void;
}
// A document-ref is an address, not the issuer. Resolve the real window's
// caret, independently of both the Scheme current buffer and the requested gap.
// The request keeps this site through page decoding, menus, hooks and commit.
function captureWriteSite(origin?: LanguagePin): WriteSite {
  const frame = E.frame ?? E.implicit, window = frame.sel, display = window?.buffer, generation = Ed.inputGeneration();
  if (!window || !display) return refuse('there is no selected editing window');
  const caret = display.pt, { source, physical, reader, body, list } = languageSite(display, caret);
  const s = ofBuffer.get(reader);
  if (!s) return refuse('the selected editing surface has no language workspace');
  const gen = s.gen, token = Ed.excerptSourceToken(source), mode = source.mode, file = source.file;
  const site: WriteSite = { display, source, s, mapped: !!(body || list),
    validate(verifyProject = false) {
      const b = cur();
      if (frame !== (E.frame ?? E.implicit) || window !== frame.sel || window.buffer !== display || generation !== Ed.inputGeneration() ||
          b !== display && Ed.inlineSource(b) !== display && Ed.listLanguageDisplay(b) !== display ||
          display.pt !== caret || s.gen !== gen || ofBuffer.get(reader) !== s || source.file !== file || source.mode !== mode ||
          Ed.excerptSourceToken(source) !== token || list && Ed.listOccurrence(display)?.id !== list.item.id ||
          (body ? bodyHandles.get(body.path) !== body : plainWriteSurface(source, physical) !== true) ||
          commandSite && !commandSite(source, s, list?.item.id) || verifyProject && rootOf(source) !== s.root)
        return refuse('the initiating window, editing surface or workspace changed');
    },
    admit(pin) {
      const t = pin.target;
      if (pin.s !== s) return refuse('mixed sessions or foreign workspace');
      if (t.body !== body || t.list?.display !== list?.display || t.list?.item.id !== list?.item.id ||
          !t.body && plainWriteSurface(t.list?.item.source ?? t.b, t.pt) !== true)
        return refuse('the requested document is not on the active fence or excerpt projection');
    },
  };
  site.validate();
  if (origin) site.admit(origin);
  return site;
}

function checkWriteSession(s: Session, verifyDisk = true) {
  const auth = writeSessions.get(s), b = cur();
  if (E.editOrigin !== 'local' || Ed.proc.refusal() || b.shared ||
      b.file && (H.remoteFiles?.isPath(b.file) || Ed.sync?.started && H.servedPath?.(b.file)))
    return refuse('a workspace edit needs a local desktop editing context');
  if (!auth || auth.files !== Ed.host.files || verifyDisk && (auth.files.truename(s.root) !== auth.root ||
      auth.requiresTrust && !Ed.proc.projectTrusted(s.root)))
    return refuse('the project directory, trust or local file backend changed');
  return auth;
}
// Missing is a receipt for a particular parent and name, not a null polling stamp.
// Check the direct entry before asking for diskState so an already-created file
// is refused without reading its contents.
function writeEntryMatches(f: EdHostFiles, path: string, pin: LanguagePin) {
  const { diskRevision: revision, stamp } = pin;
  try {
    const entry = f.entryIdentity ? f.entryIdentity(path) : f.tree?.entry(path);
    if (stamp) {
      if (typeof entry === 'string') {
        if (revision?.kind === 'file' && entry !== revision.identity) return false;
      } else if (entry?.kind !== 'file') return false;
      return f.stamp?.(path) === stamp && f.truename(path) === path;
    }
    if (entry !== null || revision?.kind !== 'missing' || !f.diskState) return false;
    const parent = parentOf(path);
    if (f.truename(parent) !== parent) return false;
    const now = f.diskState(path);
    return now.kind === 'missing' && now.parent === revision.parent;
  } catch { return false; } // No-follow lookups reject links and non-regular entries.
}
function checkWritePin(pin: LanguagePin, auth: WriteSession, verifyDisk: boolean, directories?: Map<string, string>) {
  const { target, s } = pin, { b, body, list } = target, reader = documentBuffer(target);
  const owner = body?.owner ?? list?.item.source ?? b, doc = docs.get(reader);
  const name = cut(clean(under(pin.doc.path, s.root) ?? abbr(pin.doc.path)).replace(/\n/g, ' '), 200);
  if (!pin.current() || !doc || doc !== pin.doc || !Ed.bufferLive(owner) || owner.ver !== pin.sourceVer ||
      doc.checked !== reader.ver || !doc.matchesSent)
    return refuse(`${name} has changed since the server made the edit`);
  if (owner.readOnly || b.readOnly && !list) return refuse(`${name} is read-only`);
  if (!owner.file || owner.shared || owner.fileFormat?.binary || H.remoteFiles?.isPath(owner.file) || navigationOnly.has(owner))
    return refuse(`${name} is no longer the same local buffer`);
  if (body || list) {
    if (!pin.atPoint() || cur() !== b || !list && b.excerpt?.source !== owner ||
        body && (!bodyCurrent(body, doc) || !list && Ed.excerptBounds(b)?.open !== Ed.excerptBounds(reader)?.open))
      return refuse('its fence, source, point, window or document version changed');
    if (list) {
      const item = listOrigin(b)?.item, old = list.item;
      if (!item || item.id !== old.id || item.source !== owner || item.start !== old.start || item.end !== old.end ||
          item.base !== old.base || item.lo !== old.lo || item.hi !== old.hi)
        return refuse('its excerpt or accessible range changed');
    }
    Ed.checkRO(b);
  } else if (reader !== owner || byReader.has(reader) || reader.excerpt || reader.excerptList || owner.file !== doc.file || owner.mode !== doc.mode) {
    return refuse(`${name} is no longer the same local buffer`);
  }
  if (!verifyDisk) return;
  const f = auth.files, path = body ? f.resolve(owner.file) : doc.path, canonical = body?.canonical ?? doc.canonical;
  const revision = pin.diskRevision;
  if (!canonical || !(f.entryIdentity || f.tree) || !(pin.stamp && f.stamp || body && revision?.kind === 'missing' && f.diskState))
    return refuse(`${name} has no verified local file identity`);
  if (canonical !== path) return refuse(`${name} is a file alias, not a direct project entry`);
  if (s.root !== auth.root || under(path, s.root) === null || reservedBodyPath(path) ||
      !body && !owner.file.startsWith('/') && f.resolve(owner.file) !== path ||
      projectOf(f, path, directories) !== s.root || Ed.sync?.started && H.servedPath?.(path))
    return refuse(`${name} is not in ${oneLine(abbr(s.root), 200)}`);
  if (pin.stamp !== owner.disk?.stamp || revision !== owner.disk?.revision || !writeEntryMatches(f, path, pin))
    return refuse(`${name} has changed on disk or no longer names the same project file`);
}

function checkOriginalRange(pin: LanguagePin, s: number, e: number) {
  const { body, list, b } = pin.target;
  if (body && !list && b.restriction && (s < b.restriction.s || e > b.restriction.e))
    return refuse('an edit is outside the accessible fence range');
  if (list) {
    const { lo, hi, base, start } = list.item;
    const a = body ? Ed.excerptSourcePoint(body.view, s) : s, z = body ? Ed.excerptSourcePoint(body.view, e) : e;
    if (a === null || z === null || a < lo || z > hi) return refuse('an edit is outside the accessible excerpt range');
    if (body) Ed.checkDocumentRange(body.view, s, e);
    Ed.checkDocumentRange(b, base + a - start, base + z - start);
  } else Ed.checkDocumentRange(b, s, e);
}
function editRows(plan: SchemeValue) {
  const source = plan instanceof IssuedDocumentPlan ? plan.rows : plan;
  if (!Array.isArray(source)) return refuse('expected a vector of document edits');
  return source;
}
function publishDocumentPlans(pins: LanguagePin[], plans: SchemeValue[], issued?: DocumentReply, caret?: number, forCommand = false) {
  if (!pins.length || pins.length > EDIT_FILES_MAX || pins.length !== plans.length) return refuse('expected matching bounded document and plan vectors');
  if (issued && issued.pins.length !== pins.length) return refuse('an issued workspace edit must be applied in full');
  const site = issued?.site ?? captureWriteSite(), { s, mapped } = site;
  if (mapped && pins.length !== 1)
    return refuse('an excerpt can edit only its active occurrence');
  const batches: { pin: LanguagePin; b: EdBuffer; rows: DocumentRow[]; ops: EdEditOp[] }[] = [];
  const identities = new Set<string>();
  let count = 0, units = 0;
  // Count every original row, including empty edits, before copying any.
  for (const plan of plans) if ((count += editRows(plan).length) > EDIT_EDITS_MAX) return refuse('too many document edits');
  for (let i = 0; i < pins.length; i++) {
    const pin = pins[i], plan = plans[i], b = documentBuffer(pin.target);
    site.admit(pin);
    if (replyMembers.get(pin) !== issued || issued && (pin !== issued.pins[i] || plan !== issued.plans[i]) ||
        !issued && plan instanceof IssuedDocumentPlan) return refuse('invalid or substituted workspace edit receipt');
    const source = editRows(plan);
    if (!mapped) {
      for (const key of [pin.doc.canonical, pin.stamp]) if (key) {
        if (identities.has(key)) return refuse(`it names ${cut(clean(b.name), 200)} twice`);
        identities.add(key);
      }
    }
    const rows: DocumentRow[] = issued ? issued.plans[i].rows : [];
    let previous = 1;
    for (const row of source) {
      if (!Array.isArray(row) || row.length !== 3) return refuse('expected #(BEG END TEXT) edit rows');
      const [beg, end, text] = row;
      if (typeof beg !== 'number' || typeof end !== 'number' || !Number.isSafeInteger(beg) || !Number.isSafeInteger(end) ||
          beg < previous || end < beg || end > b.rope.length + 1 || typeof text !== 'string')
        return refuse('edit ranges must be sorted, disjoint, one-based document gaps');
      if ((units += text.length + end - beg) > (mapped ? MAPPED_UNITS_MAX : EDIT_UNITS_MAX)) return refuse('the document edit is too large');
      if (!text.isWellFormed() || !textGap(b.rope, beg - 1) || !textGap(b.rope, end - 1))
        return refuse('an edit contains an invalid UTF-16 sequence or splits a CRLF');
      if (!issued) rows.push([beg, end, text]); // Scheme may mutate its vectors in a before-change hook.
      previous = end;
    }
    batches.push({ pin, b, rows, ops: [] });
  }
  const otherOrigin = issued && !pins.some(pin => pin.doc === issued.origin.doc) && issued.origin;
  const offSite = !mapped && !batches.some(({ b }) => b === site.source);
  const validate = (verifyDisk = true) => {
    site.validate(verifyDisk && offSite);
    issued?.validate?.();
    const auth = checkWriteSession(s, verifyDisk), directories = verifyDisk && batches.length > 1 ? new Map<string, string>() : undefined;
    if (otherOrigin) checkWritePin(otherOrigin, auth, verifyDisk, directories);
    for (const { pin, rows } of batches) {
      site.admit(pin);
      checkWritePin(pin, auth, verifyDisk, directories);
      for (const [beg, end] of rows) checkOriginalRange(pin, beg - 1, end - 1);
    }
  };
  // The local backend runs the full validator before hooks, then after them.
  // Our additional pre-trim pass needs only the captured text and *original*
  // ranges. A wholly empty/no-op transaction has no backend pass.
  validate(!!mapped);
  let edits = 0;
  for (const batch of batches) {
    const doc = docs.get(batch.b)!;
    batch.ops = opsFor(doc.text, batch.rows, issued?.format);
    if (forCommand && (batch.ops.length ? !doc.sync.change : doc.sent !== batch.b.ver))
      return refuse(`${s.name} cannot sync ${cut(clean(batch.b.name), 200)} before running its command`);
    edits += batch.ops.length;
  }
  if (forCommand && otherOrigin && docs.get(otherOrigin.display)!.sent !== otherOrigin.display.ver)
    return refuse(`${s.name} cannot sync the current document before running its command`);
  const changed = batches.filter(x => x.ops.length);
  if (mapped) {
    const { target: { list, body, b } } = pins[0], planned = batches[0].ops;
    if (list) {
      const { display, item } = list, reader = body?.view, offset = item.base - item.start;
      const plan = reader && planned.length ? Ed.planListFenceOps(display, reader, planned) : null;
      const ops = plan?.ops ?? planned.map(([p, del, ins]): EdEditOp => [p + offset, del, ins]);
      const withinHit = caret === undefined ? undefined : plan ? plan.point(caret) - item.base :
        (reader ? Ed.excerptSourcePoint(reader, caret) ?? refuse('invalid completion tabstop') : caret) - item.start;
      if (ops.length) Ed.applyCheckedListOps(display, ops, validate);
      if (withinHit !== undefined) Ed.afterTextPublication(display, () => {
        const now = display.excerptList?.occurrence(item.id);
        if (now) { display.pt = now.base + withinHit; if (E.sel?.buffer === display) E.sel.pt = display.pt; }
      });
      edits = ops.length;
    } else if (planned.length) Ed.applyCheckedExcerptOps(b, planned, validate);
  } else if (changed.length) {
    Ed.applyWorkspaceOps(changed, site.display, validate, participants => {
      // The checked receipts (and the sync checks for an attached command)
      // authorize these destinations only. Hooks cannot enlist a third file.
      const allowed = changed.length > 1 ? new Set(changed.map(x => x.b)) : null;
      for (const b of participants) if (allowed ? !allowed.has(b) : b !== changed[0].b)
        return refuse(`a change hook edited an unapproved target: ${cut(clean(b.name), 200)}`);
    });
  } else validate();
  return { edits, files: changed.length,
    commandTargets: forCommand ? batches.map(({ b, pin }) => ({ b, doc: pin.doc, ver: b.ver })) : undefined };
}
function applyPreparedReply(pair: SchemeValue[], caret?: number, forCommand = false) {
  const issued = preparedPairs.get(pair);
  if (!issued) return refuse('expected an issued workspace edit');
  return publishDocumentPlans(issued.pins, issued.plans, issued, caret, forCommand);
}
function applyDocumentEdits(pins: EdLanguageDocument[], plans: SchemeValue[]): SchemeValue {
  const r = publishDocumentPlans(pins as LanguagePin[], plans, pins.length ? replyMembers.get(pins[0]) : undefined);
  return [r.edits, r.files];
}

/* The identifier at point in B, offered as the new name's start: letters, digits, _ and $. */
function identifierAt(b: EdBuffer) {
  const t = b.rope, re = /[\p{L}\p{N}_$]/u;
  let s = b.pt, e = b.pt;
  while (s > 0 && re.test(t.slice(s - 1, s))) s--;
  while (e < t.length && re.test(t.slice(e, e + 1))) e++;
  return t.slice(s, e);
}
// Check the surface synchronously, including calls from Scheme outside the
// command loop. A deferred caller must not bind to a different editing target.
D('%workspace-capture', 'KIND', 'Capture the current editable language surface before a command or prompt can wait.', ([kind]: SchemeValue[]) => {
  const b = cur(), mapped = !!(b.excerpt || b.excerptList), plain = mapped ? false : plainWriteSurface(b);
  if (!mapped && plain === false)
    return signal('user-error', 'Run this command in the code fence or its focused excerpt');
  const target = mapped ? Ed.captureBufferEditTarget() : null, point = b.pt, ver = b.ver;
  const frame = E.frame, window = E.sel, generation = Ed.inputGeneration(), s = ofBuffer.get(b), gen = s?.gen;
  const attachment = attachmentIds.get(b), file = b.file, mode = b.mode, range = b.restriction, lo = range?.s, hi = range?.e;
  const action = kind === intern('codeAction'), starting = action && plain === true && s?.state === 'starting';
  return [() => {
    target?.validate();
    if (cur() !== b || b.pt !== point || b.ver !== ver || E.frame !== frame || E.sel !== window ||
        Ed.inputGeneration() !== generation || ofBuffer.get(b) !== s || s?.gen !== gen || attachmentIds.get(b) !== attachment ||
        b.file !== file || b.mode !== mode || b.restriction !== range || lo !== range?.s || hi !== range?.e)
      return refuse('the source, point or window changed');
    // Scheme yields an input turn before checking an unindexed raw Markdown source.
    if (plain === undefined && inFenceBody(b)) return signal('user-error', 'Run this command in the code fence or its focused excerpt');
    return true;
  }, kind === intern('rename') ? identifierAt(b) : false, starting, action && !starting && languageSelectionCheck(), plain === undefined];
});

function workspaceScope(pin: LanguagePin) {
  return pin.target.list ? 'excerpt' : pin.target.body ? 'fence' : 'files';
}
function workspaceHeld(pin: LanguagePin) {
  return pin.target.list || pin.target.body ? null : heldBy(pin.s);
}
function workspaceSite(pin: LanguagePin) {
  if (!pin.atPoint() || cur() !== pin.target.b) return refuse('its source, point, window or document version changed');
  if (pin.target.body && !pin.target.list && !pin.target.b.excerpt)
    return refuse('run this command in the code fence or its focused excerpt');
}
function workspaceReplyLive(pin: LanguagePin, what: string) {
  if (!pin.target.body && !pin.target.list) {
    const b = pin.display;
    if (!Ed.bufferLive(b)) return false;
    if (ofBuffer.get(b) !== pin.s || cur() !== b) {
      Ed.message(`${what} dropped: ${cut(clean(b.name), 200)} ${cur() !== b ? 'is no longer the current buffer' : 'left its language server'}`);
      return false;
    }
  }
  workspaceSite(pin);
  return true;
}
writeFamilies.set('rename', { cap: 'renameProvider', what: 'renames',
  args: a => a.length === 1 && typeof a[0] === 'string' && a[0].length <= 4096 && !!a[0].trim(),
  async request(pin, [n], wait) {
    workspaceSite(pin);
    const site = captureWriteSite(pin);
    const name = (n as string).trim(), shown = cut(clean(name), 200), held = workspaceHeld(pin);
    const rpc = pin.s.conn!.request('textDocument/rename', { textDocument: { uri: pin.doc.uri },
      position: locationIndex(documentBuffer(pin.target)).position(pin.target.pt), newName: name }, { timeout: timing.request });
    const result = await wait(rpc, () => rpc.cancel());
    if (!workspaceReplyLive(pin, `Rename to ${shown}`)) return undefined;
    if (result == null) return signal('user-error', `${pin.s.name} renames nothing here`);
    return { pull() {
      workspaceSite(pin);
      const [documents, plans] = prepareDocumentReply(site, pin, result, held, undefined, () => workspaceSite(pin));
      return { rows: [[documents, plans, workspaceScope(pin), shown]], more: false };
    } };
  },
});

/* ---- code actions ---- */

/* The kinds advertised at initialize. Decoding also bounds the number of wire items
   inspected (including malformed entries), independently of the size of the chooser. */
const ACTION_KINDS = ['', 'quickfix', 'refactor', 'refactor.extract', 'refactor.inline', 'refactor.rewrite', 'source', 'source.organizeImports'];
const ACTION_WIRE_MAX = 5000;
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
  if (!o || typeof o.command !== 'string' || !o.command || o.command.length > 4096 ||
      (o.arguments !== undefined && !Array.isArray(o.arguments))) return null;
  return { name: o.command, args: o.arguments as unknown[] | undefined };
}
/* One item of a code action answer, or null when it is malformed, disabled, or does nothing (an action whose edit
   would come from codeAction/resolve, which initialize does not offer). */
function actionOf(it: unknown, fence: boolean): CodeAction | null {
  if (!it || typeof it !== 'object') return null;
  const o = it as { title?: unknown; kind?: unknown; isPreferred?: unknown; disabled?: unknown; edit?: unknown; command?: unknown };
  if (typeof o.title !== 'string') return null;
  const title = oneLine(o.title.slice(0, 4096), LABEL_MAX);
  if (!title) return null;
  const kind = typeof o.kind === 'string' ? oneLine(o.kind.slice(0, 4096), ANN_MAX) : '';
  if (fence && Object.hasOwn(o, 'command')) {
    if (o.disabled !== undefined && o.disabled !== null) return null;
    return { title, kind, preferred: o.isPreferred === true, edit: null, command: null, blockedCommand: true };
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
  return { title, kind, preferred: o.isPreferred === true, edit, command };
}

/* The range code actions are asked about in B: Evil's visual selection, else the active region, else point. */
function actionRange(b: EdBuffer): [number, number] {
  if (EvilCore.stateOf(b) === 'visual' && b.mark !== null) { const [s, e] = EvilCore.visualRange(b); return [s, e]; }
  if (b.markActive && b.mark !== null) return [Math.min(b.pt, b.mark), Math.max(b.pt, b.mark)];
  return [b.pt, b.pt];
}
/* The diagnostics B's server published that its text holds from LO to HI (a diagnostic touching either end among them), as the
   server published them but at their range now: the context of a code action request. */
function diagnosticsIn(b: EdBuffer, lo: number, hi: number): Record<string, unknown>[] {
  const p = placed.get(b);
  if (!p) return [];
  const index = locationIndex(b);
  return p.items.filter(it => it.start.pos <= hi && lo <= it.end.pos).map(it => ({ ...it.d.raw, range: {
    start: index.position(it.start.pos), end: index.position(it.end.pos),
  } }));
}

// Only this old startup case tracks edits before didOpen. The markers belong to one
// buffer/attachment incarnation; a switch away and back cannot transfer the request.
const startingActionRanges = new WeakMap<LanguagePin, readonly [number, number]>();
Ed.blockingEditorPrimitive('%workspace-starting-document', '', 'Wait for the starting ordinary file server while tracking the original action range.', async () => {
  const b = cur(), s = ofBuffer.get(b), frame = E.frame, window = E.sel, generation = Ed.inputGeneration();
  if (!s || plainWriteSurface(b) !== true) return refuse('the starting language document changed');
  const attachment = attachmentIds.get(b), gen = s.gen, file = b.file, mode = b.mode, access = b.restriction;
  const [a, z] = actionRange(b), lo = { pos: a }, hi = { pos: z };
  b.temps.add(lo); b.temps.add(hi);
  try {
    await ready(s, quittable);
    if (cur() !== b || E.frame !== frame || E.sel !== window || Ed.inputGeneration() !== generation ||
        attachmentIds.get(b) !== attachment || s !== ofBuffer.get(b) || s.gen !== gen || b.file !== file ||
        b.mode !== mode || b.restriction !== access || inFenceBody(b)) return refuse('the original file or window changed');
    const pin = documentAt(b, b.pt);
    startingActionRanges.set(pin, [lo.pos, hi.pos]);
    return Ed.languageDocument(pin);
  } finally { b.temps.delete(lo); b.temps.delete(hi); }
});

interface ActionReply {
  site: WriteSite;
  pin: LanguagePin; held: Held | null; checkSelection: () => void; used: boolean;
}
const actionRows = new WeakMap<SchemeValue[], { reply: ActionReply; action: CodeAction }>();
writeFamilies.set('codeAction', { cap: 'codeActionProvider', what: 'code actions',
  args: a => (a.length === 1 || a.length === 2 && (a[1] === 'quickfix' || a[1] === 'source.organizeImports')) &&
    isLanguageSelectionCheck(a[0]),
  async request(pin, [lease, only], wait) {
    const checkSelection = lease as SelectionCheck;
    checkSelection();
    workspaceSite(pin);
    const site = captureWriteSite(pin);
    const target = pin.target, { body, list } = target, reader = documentBuffer(target), index = locationIndex(reader);
    const [lo, hi] = startingActionRanges.get(pin) ?? (list ? listActionRange(target) : bodyActionRange(target.b));
    startingActionRanges.delete(pin);
    if (!textGap(reader.rope, lo) || !textGap(reader.rope, hi)) return refuse('the selection is not on LSP text boundaries');
    const diagnostics: Record<string, unknown>[] = [];
    if (body) {
      const batch = body.s.diags.get(body.path)?.body;
      if (batch?.doc === pin.doc && liveBodyDiags(batch)) for (const d of batch.items) {
        if (d.start > hi) break;
        if (d.end >= lo) diagnostics.push({ ...d.raw, range: { start: { line: d.line, character: d.character },
          end: { line: d.endLine, character: d.endCharacter } } });
      }
    }
    const held = workspaceHeld(pin), rpc = pin.s.conn!.request('textDocument/codeAction', {
      textDocument: { uri: pin.doc.uri }, range: { start: index.position(lo), end: index.position(hi) },
      context: { diagnostics: body ? diagnostics : diagnosticsIn(reader, lo, hi), ...(only ? { only: [only] } : {}), triggerKind: 1 },
    }, { timeout: timing.request });
    const result = await wait(rpc, () => rpc.cancel());
    if (!workspaceReplyLive(pin, 'Code actions')) return undefined;
    const reply = { site, pin, held, checkSelection, used: false };
    const raw = Array.isArray(result) ? result : [], end = Math.min(raw.length, ACTION_WIRE_MAX);
    let i = 0;
    return { pull(budget) {
      workspaceSite(pin); checkSelection();
      const rows: SchemeValue[][] = [];
      for (const until = Math.min(end, i + budget); i < until; i++) {
        const action = actionOf(raw[i], !!(body || list));
        if (!action) continue;
        const row = [action.title, action.kind, action.preferred];
        actionRows.set(row, { reply, action });
        rows.push(row);
      }
      return { rows, more: i < end };
    } };
  },
});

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

// Consume the entire menu once, even on denial. A displayed row carries identity,
// never authority derived from its (mutable) Scheme title, kind, or preferred flag.
Ed.blockingEditorPrimitive('%workspace-select-action', 'ROW', 'Redeem one checked server action. Any server command requires host consent before its edit.', async ([row]) => {
  const entry = Array.isArray(row) && actionRows.get(row);
  if (!entry || entry.reply.used) return refuse('invalid or already used code action');
  const { action: a, reply } = entry, { pin, held } = reply;
  reply.used = true;
  const { s, display: b } = pin, scope = workspaceScope(pin), cmd = a.command;
  const frame = E.frame, generation = Ed.inputGeneration();
  const identity = () => {
    if (scope === 'files' && (cur() !== b || E.sel !== pin.window || E.frame !== frame || Ed.inputGeneration() !== generation ||
        ofBuffer.get(b) !== s || docs.get(b) !== pin.doc || !held || s.gen !== held.gen ||
        s.state !== 'running' || !s.conn || s.conn.closed() !== null))
      signal('user-error', `${a.title}: dropped, as ${cut(clean(b.name), 200)} is no longer current or its server no longer runs`);
  };
  const validate = () => { identity(); workspaceSite(pin); reply.checkSelection(); reply.site.validate(); };
  validate();
  if (a.blockedCommand || cmd && scope !== 'files') {
    if (pin.target.list) return refuse('server commands are not run from an excerpt list');
    return signal('user-error', `${a.title}: code actions with commands are not run in code fences; no edit applied`);
  }
  const inputTurn = () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    Ed.host.idle(resolve);
    return Ed.jobs.waitFor(promise);
  };
  if (!cmd) {
    // Choosing an action must not decode its attached WorkspaceEdit on the RET key path.
    await inputTurn();
    return [a.title, scope, prepareDocumentReply(reply.site, pin, a.edit, held, undefined, validate), false, false];
  }
  const shown = cut(clean(cmd.name), 200), conn = s.conn!;
  const admitCommand = () => {
    identity();
    checkWriteSession(s);
    const ec = s.capabilities?.executeCommandProvider as { commands?: unknown } | undefined;
    if (s.conn !== conn || !Array.isArray(ec?.commands) || !ec.commands.includes(cmd.name))
      signal('user-error', `${a.title}: ${shown} is not a command ${s.name} runs, and Edwin runs none of a server's commands itself`);
  };
  admitCommand();
  const approved = () => { validate(); admitCommand(); };
  if (!await Ed.yesOrNo(`${a.title}: let ${s.name} run its command ${shown}?`, approved, true))
    return [a.title, scope, false, false, false];
  await inputTurn();
  approved();
  const result = a.edit && applyPreparedReply(prepareDocumentReply(reply.site, pin, a.edit, held, undefined, approved), undefined, true);
  // Keep the *approved* document identities, but the revisions resulting from publication.
  // A later flush can reenter the host, so verify all targets together after the last one.
  const targets = result?.commandTargets ?? [];
  if (!targets.some(t => t.doc === pin.doc)) targets.push({ b, doc: pin.doc, ver: b.ver });
  let sent = false;
  try {
    admitCommand();
    for (const t of targets) flush(t.b);
    admitCommand();
    for (const { b: target, doc, ver } of targets) {
      const d = docs.get(target);
      if (!d || d !== doc || !Ed.bufferLive(target) || !live(d) || ofBuffer.get(target) !== s ||
          target.file !== d.file || target.mode !== d.mode || target.ver !== ver ||
          d.sent !== ver || d.checked !== ver || !d.matchesSent)
        signal('user-error', `${cut(clean(target.name), 200)} is not synchronized at revision ${ver}`);
    }
    const rpc = conn.request('workspace/executeCommand', { command: cmd.name, ...(cmd.args ? { arguments: cmd.args } : {}) },
      { timeout: timing.request });
    sent = true;
    await Ed.jobs.waitFor(rpc, () => rpc.cancel());
  } catch (e) {
    if (!result?.files) throw e;
    return signal('user-error', `${a.title}: edit applied, not saved; ${shown} ${sent ? 'sent; execution not confirmed' : 'not sent'} (${oneLine(Ed.errorText(e), 200)})`);
  }
  return [a.title, scope, false, result ? [result.edits, result.files] : false, shown];
});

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
type SymbolItem = { name?: unknown; kind?: unknown; containerName?: unknown; location?: unknown; range?: unknown; selectionRange?: unknown; children?: unknown };
interface SymbolFileStamp { canonical?: string; b?: WeakRef<EdBuffer>; ver?: number; attachment?: number; doc?: WeakRef<Doc> }
type SymbolPlace = { origin: WeakRef<LanguagePin> } & ({ point: number } | { x: Xref; stamp: SymbolFileStamp });
const symbolPlaces = new WeakMap<SchemeValue[], SymbolPlace>(), chosenSymbols = new WeakSet<SchemeValue[]>();

/* Convert both ranges, not just the first gap, before allowing a symbol into a projection.
   The ordinary-file picker retains its UTF-16 clamping behavior. */
function symbolPoint(pin: LanguagePin, selection: unknown, enclosing: unknown): number | null {
  const { target: { list, body }, display } = pin, item = list?.item;
  const sourceRange = (body?.owner ?? item?.source ?? display.excerpt?.source)?.restriction;
  const strict = !!(list || body || display.restriction || display.excerpt), index = locationIndex(documentBuffer(pin.target));
  const project = (p: number) => {
    if (p < 0) return null;
    const physical = body ? Ed.excerptSourcePoint(body.view, p) : p;
    if (physical === null || item && (physical < item.lo || physical > item.hi) ||
        sourceRange && (physical < sourceRange.s || physical > sourceRange.e)) return null;
    const pt = item ? physical - item.start + item.base : display.excerpt ? Ed.excerptPoint(display, physical) : physical;
    const q = display.restriction;
    return pt === null || q && (pt < q.s || pt > q.e) ? null : pt;
  };
  const start = startOf(selection);
  if (!start) return null;
  const a = index.at(start.line, start.character, strict), pt = project(a);
  if (!strict || pt === null) return pt;
  const end = (r: unknown) => {
    const p = r && typeof r === 'object' && 'end' in r ? startOf({ start: r.end }) : null;
    return p ? index.at(p.line, p.character, true) : -1;
  };
  const z = end(selection);
  if (z < a || project(z) === null) return null;
  if (enclosing !== undefined && enclosing !== selection) {
    const outer = startOf(enclosing), lo = outer ? index.at(outer.line, outer.character, true) : -1, hi = end(enclosing);
    if (lo > a || hi < z || project(lo) === null || project(hi) === null) return null;
  }
  return pt;
}

function symbolPages(pin: LanguagePin, raw: unknown, workspace: boolean): EdLanguagePages {
  const { doc, s } = pin, stack = [{ items: Array.isArray(raw) ? raw : [], i: 0, parent: '' }];
  const files = Ed.host.files!, destinations = new Map<string, SymbolFileStamp>(), origin = new WeakRef(pin);
  const arrived = pathVersion;
  function stamp(path: string) {
    let value = destinations.get(path);
    if (!value) {
      if (arrived < pathFloor || (pathChanges.get(path) ?? 0) > arrived) return;
      const b = indexedFile(path), d = b && docs.get(b);
      value = { canonical: files.truename?.(path), b: b && new WeakRef(b), ver: b?.ver,
        attachment: b && attachmentIds.get(b), doc: d && new WeakRef(d) };
      destinations.set(path, value);
    }
    return value;
  }
  let visited = 0;
  return { pull(budget) {
    const rows: SchemeValue[][] = [];
    while (stack.length) {
      const frame = stack[stack.length - 1];
      if (frame.i >= frame.items.length) { stack.pop(); continue; }
      if (budget <= 0 || visited >= SYMBOL_MAX) break;
      budget--; visited++;
      const o = frame.items[frame.i++] as SymbolItem | null;
      if (typeof o?.name !== 'string') continue;
      const name = oneLine(o.name.slice(0, COMPLETION_TEXT_MAX), LABEL_MAX);
      if (!name) continue;
      const kind = symbolKind(o.kind), info = o.location !== undefined;
      const loc = info && o.location && typeof o.location === 'object' ? o.location as { uri?: unknown; range?: unknown } : null;
      const path = info ? (typeof loc?.uri === 'string' ? pathOf(loc.uri) : null) : workspace ? null : doc.path;
      const selection = info ? loc?.range : o.selectionRange ?? o.range, at = startOf(selection);
      if (!path || !at || path !== doc.path && (!workspace || reservedBodyPath(path))) continue;
      const container = typeof o.containerName === 'string' ? oneLine(o.containerName.slice(0, COMPLETION_TEXT_MAX), ANN_MAX) : '';
      const parent = info ? container : frame.parent, full = parent ? cutStart(`${parent}.${name}`) : name;
      const point = path === doc.path ? symbolPoint(pin, selection, info ? undefined : o.range ?? null) : null;
      if (!info && Array.isArray(o.children) && o.children.length && stack.length <= SYMBOL_DEPTH)
        stack.push({ items: o.children, i: 0, parent: full });
      if (path === doc.path && point === null) continue;
      const row = workspace ? [name, kind, container, oneLine(under(path, s.root) ?? abbr(path), 300), at.line + 1, at.character + 1]
        : [full, kind, point! + 1];
      if (point !== null) symbolPlaces.set(row, { origin, point });
      else {
        const destination = stamp(path);
        if (!destination) continue;
        symbolPlaces.set(row, { origin, x: { path, ...at }, stamp: destination });
      }
      rows.push(row);
    }
    return { rows, more: !!stack.length && visited < SYMBOL_MAX };
  } };
}
readFamilies.set('documentSymbol', { what: 'document symbols', cap: 'documentSymbolProvider',
  params: pin => ({ textDocument: { uri: pin.doc.uri } }), pages: (pin, raw) => symbolPages(pin, raw, false) });
readFamilies.set('workspaceSymbol', { what: 'workspace symbols', cap: 'workspaceSymbolProvider', method: 'workspace/symbol',
  args: a => a.length === 1 && typeof a[0] === 'string' && a[0].length <= 4096 && /\S/.test(a[0]),
  params: (_pin, [query]) => ({ query }),
  pages: (pin, raw) => symbolPages(pin, raw, true) });

D('%symbol-position', 'ROW', 'Checked position in the original window for an imenu preview, or #f after that view changed.', ([row]: SchemeValue[]) => {
  const p = Array.isArray(row) && symbolPlaces.get(row);
  return p && 'point' in p && p.origin.deref()?.target.valid(false) ? p.point + 1 : false;
});
D('%symbol-location', 'ROW', 'Resolve the explicitly chosen workspace row against its original document and destination.', ([row]: SchemeValue[]) => {
  const p = Array.isArray(row) && chosenSymbols.delete(row) && symbolPlaces.get(row);
  const pin = p && p.origin.deref();
  if (!p || !pin || !pin.target.valid()) return false;
  if ('point' in p) return L.cons(pin.display, p.point + 1);
  const { x, stamp } = p, files = Ed.host.files!;
  const b = indexedFile(x.path);
  if (files.truename?.(x.path) !== stamp.canonical || !!b !== !!stamp.b || b !== stamp.b?.deref() ||
      b && (b.ver !== stamp.ver || attachmentIds.get(b) !== stamp.attachment ||
            docs.has(b) !== !!stamp.doc || docs.get(b) !== stamp.doc?.deref())) return false;
  const dest = resolveXref(x, pin.s.root, true);
  return L.cons(dest.b, dest.pt + 1);
});
D('%symbol-debounce', 'CALLBACK', 'Schedule a background editor-I/O callback after the symbol input delay; return its timer cancellation thunk.', ([callback]: SchemeValue[]) => {
  const timer = setTimeout(() => { void Ed.callWithEditorIO(callback, [], 'background').catch(e => Ed.message(Ed.errorText(e))); }, timing.symbols);
  return () => { clearTimeout(timer); return false; };
});

/* The recursive reader lends publish/flash only to its own input callbacks. Scheme owns
   query, naming, annotation, timer and task. Snapshot the binding when shown, not via a lookup after RET. */
Ed.blockingEditorPrimitive('%symbol-completing-read', 'PROMPT HISTORY QUERY ANNOTATE CHANGE EXIT', 'Read a live symbol choice, returning the selected row. CHANGE receives the input and page publication and status procedures.', async ([prompt, history, query, annotate, change, exit]) => {
  const owner = E.frame, shown = new Map<string, SchemeValue[]>();
  let labels: string[] = [];
  const mini = () => E.frame === owner && E.mini?.opts === opts && !E.mini.done ? E.mini : null;
  const publish = ([batch, rows, replace]: SchemeValue[]) => {
    const m = mini();
    if (!m) return false;
    if (!Array.isArray(batch) || !Array.isArray(rows) || rows.length !== batch.length || rows.length > 16)
      return signal('wrong-type-argument', 'Expected one page of symbol labels and rows');
    if (replace) { labels = []; shown.clear(); m.index = m.scroll = 0; }
    for (let i = 0; i < batch.length; i++) {
      const key = batch[i], row = rows[i];
      if (typeof key !== 'string' || !Array.isArray(row) || !symbolPlaces.has(row))
        return signal('wrong-type-argument', 'Expected a label and decoded symbol');
      labels.push(key); shown.set(key, row);
    }
    m.cache = null; m.rankKeys = null;
    Ed.scheduleRender(); return false;
  };
  const flash = ([text]: SchemeValue[]) => {
    if (mini()) { E.miniFlash = ` [${String(text)}]`; Ed.scheduleRender(); }
    return false;
  };
  const opts: EdMiniOpts = { require: true, kind: String(history), keepOrder: true, incrementalRank: true,
    query: text => String(L.apply(query, [text])), annotate: key => String(L.apply(annotate, [shown.get(key)!])),
    onChange: text => { L.apply(change, [text, publish, flash]); }, onExit: () => { L.apply(exit, []); } };
  const label = await Ed.readMini(String(prompt), '', () => labels, opts), row = shown.get(label);
  if (row) chosenSymbols.add(row);
  return row ?? false;
});

/* ---- completion ---- */

/* Inspect the first COMPLETION_MAX entries and show at most COMPLETION_SHOWN. Bound label, filter, sort,
   detail and edit text to COMPLETION_TEXT_MAX UTF-16 units before processing: drop an oversized item,
   or just omit its detail. The display label is cut at LABEL_MAX and its annotation at ANN_MAX.
   A word is looked for at most WORD_MAX characters back from point. */
const COMPLETION_MAX = 5000, COMPLETION_SHOWN = 200, COMPLETION_TEXT_MAX = 10_000, COMPLETION_EDITS_MAX = 100, LABEL_MAX = 200, ANN_MAX = 80, WORD_MAX = 256;
/* LSP's CompletionItemKind, the annotation of an item with no detail. */
const KINDS = ['', 'text', 'method', 'function', 'constructor', 'field', 'variable', 'class', 'interface', 'module', 'property', 'unit', 'value', 'enum', 'keyword', 'snippet', 'color', 'file', 'reference', 'folder', 'enum member', 'constant', 'struct', 'event', 'operator', 'type parameter'];
/* The kinds whose snippet may be a call. */
const CALLED = ['method', 'function', 'constructor', 'class', 'enum member', 'struct'];
type LspPos = { line: number; character: number };
type LspRange = { start: LspPos; end: LspPos };
/* An item as kept: its label (made fit for the popup), what it is matched by (its filterText, else label, in lower
   case) and sorted by (its sortText, else label), the text it inserts, the range that text replaces (null: the
   word before point), its other edits (e.g. an import) and its annotation. */
interface CompletionItem {
  label: string; key: string; sort: string; text: string; range: LspRange | null; replace?: LspRange;
  extra: { range: LspRange; newText: string }[]; ann: string; snippet?: boolean; called?: boolean; readOnly?: boolean;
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

/* A call goes in with its parentheses empty: the server's parameters are for reading (the popup and signature
   help show them), not text to delete. Point stands between them when it takes something, else after them; only
   the name goes in when NEXT, the text after it, opens a call already. Null: IT is not a call. */
const CALL = /^([^\s()$<\\]+)(<\$[^()]*>)?\(([^]*)\)([;,]?)(?:\$0|\$\{0\})?$/;
function callText(it: CompletionItem, next: string) {
  const m = it.called ? CALL.exec(it.text) : null;
  if (!m) return null;
  const [, name, types, args, end] = m;
  if (next === '(') return { text: name, caret: name.length };
  const text = name + (types ? '<>()' : '()') + end;
  return { text, caret: types || args ? name.length + 1 : text.length };
}
function completionText(it: CompletionItem, next: string) {
  const call = callText(it, next);
  if (call) return call;
  const snippet = completionSnippet(it);
  return snippet ? renderSnippet(snippet.parts, snippet.fields) : { text: it.text, caret: it.text.length };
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
  return { label, key, sort, text, range, replace, extra, ann, snippet: o.insertTextFormat === 2, called: CALLED.includes(kind) };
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
  const { text, caret } = completionText(it, b.rope.charAt(me + typed));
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
  /* At one place an insertion comes first (another edit's before the item's), then server order.
     The item's text never overlaps another edit, so two that overlap are other edits. */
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
  const { position: place, at } = locationIndex(documentBuffer(t.target));
  const here = place(t.target.pt), range = it.range ?? { start: place(prefix), end: here };
  if (range.start.line !== here.line || range.end.line !== here.line ||
      byPlace(range.start, here) > 0 || byPlace(range.end, here) < 0)
    refuseItem('its edit is not on the line of point, around where it was asked');
  const start = at(range.start.line, range.start.character, true);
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
  return { range, point, next: documentBuffer(t.target).rope.charAt(end) };
}
async function insertBodyItem(t: BodyEdit, prefix: number, it: CompletionItem, view: EdBuffer) {
  checkBodyEdit(t, view);
  Ed.checkRO(view);
  if (globalThis.EdCursors?.replaying()) refuseItem('it cannot run during multiple-cursor replay');
  const { range, point, next } = completionRanges(t, prefix, it);
  const call = callText(it, next), snippet = call ? null : completionSnippet(it);
  const { text, caret } = call ?? (snippet ? await readCompletionSnippet(t, view, snippet) : { text: it.text, caret: it.text.length });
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
      const { range, point, next } = completionRanges(t, start, it), { text, caret } = completionText(it, next);
      if (!textGap(text, caret)) return refuseItem('its final tabstop splits a Unicode character or CRLF');
      applyListWorkspaceEdit(t, { changes: { [t.doc.uri]: [...it.extra, { range, newText: text }] } }, point + caret);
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
D('lsp--kill-buffer', '', 'kill-buffer-hook: the current buffer no longer uses its language server (didClose).', () => {
  const b = cur();
  xrefReport.release(b); diagReportBuffers.get(b)?.release(b);
  diagLists.delete(b); detach(b); return false;
});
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
  documentAt, documentIfReady, prepareDocument, applyDocumentEdits,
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
