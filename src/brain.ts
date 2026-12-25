/* Browse the Brain graph and manage Brain tasks. On desktop requests run the Brain CLI; a
   daemon-attached frame can use edwind. Projected notes open as files, held notes as editable
   Markdown, and other nodes and backlinks as read-only Markdown. The agenda is a read-only task
   view, and new and edited tasks use a Markdown draft with their fields in front matter. */
interface BrainPickerRow { id: string; kind: string; title: string; annotation: string }
interface BrainStartTask { id: string; title: string }
declare var EdBrainPicker: {
  search(query?: string): Promise<readonly BrainPickerRow[]>;
  preview(id: string): Promise<string>;
  open(id: string): Promise<EdBuffer | false>;
  prepareOpen(id: string, active: () => boolean): Promise<(() => EdBuffer) | false>;
  startAgenda(): Promise<{ today: BrainStartTask[]; next: BrainStartTask[] } | null>;
};

/* A row of brain-titles: ALIAS is the alias that matched when the title did not; PATH names a projected note. */
interface BrainRow { id: string; kind: string; title: string; alias: string | null; tags: string[]; path: string | null }
/* A link of a node, as brain-node lists it: REL is the edge type, or its inverse name on a link that arrives. */
interface BrainLink { rel: string; id: string; kind: string; title: string }
interface BrainNode {
  id: string; kind: string; title: string; body: string | null; props: Record<string, unknown> | null; tags: string[]; trust: string; revision: number;
  identifiers: { scheme: string; value: string }[]; links: BrainLink[];
}
interface BrainReply { value?: unknown; error?: { condition: string; report: string; currentBody?: string; unknownOutcome?: boolean }; legacy?: boolean }
/* A task as brain answers it: its node with NUMBER (a UTC creation timestamp or a legacy integer) and
   who made it. On a row of the agenda WHY says which date put it there, and on an overdue one DAY is that date's day. */
interface BrainTask {
  id: string; title: string; tags: string[]; trust: string; revision: number; number: string | number | null; props: Record<string, unknown>;
  body?: unknown; created_by_title?: unknown; why?: string; day?: string;
}

type JournalOp = 'brain-journal-list' | 'brain-journal-node' | 'brain-journal-whoami' | 'brain-journal-add' | 'brain-titles' | 'brain-node';
interface BrainJournalDraft {
  readonly date: string; readonly tz: string; readonly route: string; readonly tag: string | false;
  readonly requiredTags: string[]; multiple?: boolean;
}

class BrainWriteError extends Error {
  constructor(report: string, unknownOutcome: boolean, currentBody?: string) {
    super(report); this.unknownOutcome = unknownOutcome; this.currentBody = currentBody;
  }
  readonly unknownOutcome: boolean;
  readonly currentBody?: string;
}

interface BrainStatusApi {
  enabled(): boolean;
  request(cmd: string, fields: Record<string, unknown>, ref?: string, onCancel?: (cancel: () => void) => void): Promise<unknown>;
  draft(id: string): EdBuffer | undefined;
  /* A buffer of its own for the text of task N; C-x C-s saves it. */
  taskText(n: BrainNode): EdBuffer;
  prepareNoteDraft(n: BrainNode): Promise<() => EdBuffer>;
  identity(onCancel?: (cancel: () => void) => void): Promise<unknown>;
  /* A task change's fields from Scheme, bounded as the agenda's are; TEXT is the longest title. */
  /* Change TASK with FIELDS against its revision, as the agenda does; throws a BrainWriteError. */
  change(task: BrainTask, fields: Record<string, unknown>): Promise<unknown>;
  fields(x: SchemeValue): Record<string, unknown>;
  TEXT: number;
  node(ref: string): Promise<BrainNode>;
  showLinks(name: string, title: string, links: BrainLink[]): EdBuffer;
  linkOnLine(b: EdBuffer): { target: string } | null;
  tasksOf(value: unknown): BrainTask[];
  refOfTask(task: BrainTask): string;
  oneLine(value: string): string;
  namedTags(): string[];
  replacedText(value: unknown): string;
}

(function () {
'use strict';
const { L, Ed, EvilCore: EC, Notes, Markdown } = globalThis, E = Ed.E, H = Ed.hooks;
const { intern, signal, CMD } = L;
const cur = () => E.current;
const { bol, eol, lineNoB, lineStartB } = Ed;

/* ---------- asking ---------- */
const attached = () => !!(Ed.sync && Ed.sync.started);
const useCli = () => !!Ed.host.runProgram && (!attached() || L.get('brain-program') !== false);
const hasBrain = () => useCli() || attached();
function noBrain() {
  return 'This frame cannot run the Brain CLI. Use desktop `edwin` to run it locally.';
}
function requireBrain() { if (!hasBrain()) signal('user-error', noBrain()); }

/* The native process primitive: strings and argv go in, a Scheme vector of status and text comes out. */
if (Ed.host.kind === 'native') L.D('%brain-spawn', 'PROGRAM ARGS INPUT TIMEOUT OUTPUT CANCEL',
  'Run PROGRAM directly, capturing stdout and stderr (internal).',
  async ([program, args, input, ms, output, cancel]: SchemeValue[]) => {
    if (Ed.proc.replaying()) return signal('process-error', 'Cannot start a process while replaying the daemon image.');
    const run = Ed.host.runProgram;
    if (!run) return signal('user-error', 'Run brain on the desktop; this Edwin cannot start a local program.');
    const result = await run(L.S.str(program), L.arr(args).map(x => L.S.str(x)), input === false ? null : L.S.str(input),
      Math.max(1, Math.round(L.S.num(ms))),
      output === false ? undefined : (out, err) => { L.apply(output, [out, err]); },
      cancel === false ? undefined : stop => { L.apply(cancel, [() => { stop(); return false; }]); });
    return [intern(result.status), result.code ?? false, result.stdout, result.stderr, result.error ?? '',
      result.stdoutTruncated === true];
  });

function diagnostic(result: SchemeValue[], auth: string | false): BrainReply['error'] {
  const error = L.call('%brain-diagnostic', [...result.slice(0, 5), auth]);
  if (error === false) return undefined;
  const [kind, report] = L.arr(error);
  return { condition: (kind as SchemeSym).name, report: report as string };
}

function draft(id: string) {
  return E.buffers.find(b => b.brainNote?.id === id || b.brainBody?.id === id);
}

function jsonReply(result: SchemeValue, auth: string | false = false): BrainReply {
  const parts = L.S.vec(result), error = diagnostic(parts, auth);
  if (error) {
    const status = (parts[0] as SchemeSym).name;
    return { error: { ...error, unknownOutcome: status !== 'missing' && (status !== 'exited' || parts[1] === false || /\bHTTP 5\d\d\b/.test(error.report)) } };
  }
  const unusable = (report: string): BrainReply => ({ error: { condition: 'brain-unavailable', report, unknownOutcome: true } });
  if (parts[5]) return unusable('Brain stdout was truncated (4 MiB limit).');
  try { return { value: JSON.parse(parts[2] as string) }; }
  catch { return unusable('Brain returned invalid JSON.'); }
}

/* Auth is always local, even when its data commands use the legacy daemon. */
if (Ed.host.kind === 'native') L.D('%brain-auth', 'COMMAND', 'Run a Brain authentication command (internal).', async ([command]: SchemeValue[]) => {
  if (!Ed.host.runProgram) signal('user-error', 'Run brain ' + String(command) + ' in a terminal or use desktop Edwin.');
  const name = L.S.str(command), login = name === 'login', who = name === 'whoami';
  const b = Ed.getBufferCreate(`*brain ${name}*`);
  const append = (text: string) => {
    if (!text) return;
    b.text += text;
    Ed.scheduleRender();
  };
  let output: SchemeValue = false;
  if (login) {
    if (b.saving) signal('user-error', 'Brain login is already running.');
    show(b, 'Starting Brain login. Follow the browser, or copy the URL shown here.\n\n', null);
    b.pt = 0; Ed.setWindowBuffer(b);
    output = ([out, err]: SchemeValue[]) => { append(String(out) + String(err)); return false; };
  }
  if (login) b.saving = true;
  try {
    const result = who ? await whoami() : await L.call('%brain-run', [L.listOf([name]), false, output, false]);
    const r: BrainReply = who ? jsonReply(result, name) : { error: diagnostic(L.S.vec(result), name) };
    if (r.error) {
      if (login) append('\n' + r.error.report + '\n');
      signal('user-error', r.error.report);
    }
    if (!login) {
      const [, , out, err] = L.S.vec(result);
      show(b, who ? JSON.stringify(r.value, null, 2) + '\n' : [out, err].filter(Boolean).join('') || 'Signed out of Brain.\n', null);
      b.pt = 0; Ed.setWindowBuffer(b);
    }
  } finally { if (login) b.saving = false; }
  return false;
});

/* The CANCEL argument of %brain-request and %brain-run: it gives ONCANCEL the thunk that stops the read. */
const canceller = (onCancel?: (cancel: () => void) => void) => onCancel ? ([fn]: SchemeValue[]) => { onCancel(() => { L.apply(fn); }); return false; } : false;
const whoami = (onCancel?: (cancel: () => void) => void) => L.call('%brain-run', [L.listOf(['--json', 'whoami']), false, false, canceller(onCancel)]);

async function cliReply(cmd: string, ref: unknown, fields: unknown, onCancel?: (cancel: () => void) => void, maxMs?: number): Promise<BrainReply> {
  try {
    const entries = Object.entries(isObj(fields) ? fields : {}).map(([key, v]) =>
      L.S.cons(key.replace(/_/g, '-'), Array.isArray(v) ? L.listOf(v) : v === null ? false : v as SchemeValue));
    const result = await L.call('%brain-request', [intern(cmd), typeof ref === 'string' ? ref : false, L.listOf(entries), canceller(onCancel), maxMs ?? false]);
    return jsonReply(result);
  } catch (e) {
    // Unlike Ed.errorText, this does not also print a host exception to the console.
    return { error: { condition: 'brain-unavailable', report: L.S.liveErrorMessage(e), ...(cmd === 'brain-journal-add' ? { unknownOutcome: true } : {}) } };
  }
}

/* One question to the legacy daemon; file operations are unrelated to Brain transport. */
async function legacyReply(cmd: string, ...args: unknown[]): Promise<BrainReply> {
  if (!attached()) return { error: { condition: 'brain-unavailable', report: noBrain() } };
  const r = await Ed.sync.call({ cmd, args });
  if (!r.error) return { value: r.value, legacy: true };
  const { report, currentBody, unknownOutcome } = r.error;
  const condition = r.error.unsent ? 'offline' : r.error.condition;
  return { error: { condition, report: condition === 'offline'
    ? 'The legacy Brain session is offline. Reconnect to its owner or use the local Brain CLI in desktop `edwin`.'
    : report || condition, ...(typeof currentBody === 'string' ? { currentBody } : {}), ...(unknownOutcome === true ? { unknownOutcome } : {}) } };
}

const heldNote = (n: unknown): n is Record<string, unknown> => isObj(n) && n.kind === 'note' && !(isObj(n.props) && Object.hasOwn(n.props, 'sources'));
const validRevision = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x > 0;
const noteReceipt = (v: unknown, id: string | null, base: number): v is { id: string; revision: number } =>
  isObj(v) && typeof v.id === 'string' && v.id.length > 0 && v.id.length <= 300 && !/[\s\x00-\x1f\x7f]/.test(v.id) &&
  (id === null || id === v.id) && validRevision(v.revision) && v.revision > base;
const noteConflict = (report: string, n: unknown): BrainReply =>
  ({ error: { condition: 'brain-note-conflict', report, ...(heldNote(n) ? { currentBody: typeof n.body === 'string' ? n.body : '' } : {}) } });

/* Never edit a projected note. A stale revision opens the current body without replacing the draft. */
async function setHeldNote(id: unknown, fields: unknown): Promise<BrainReply> {
  const current = await cliReply('brain-node', id, null);
  if (current.error) return { error: { ...current.error, unknownOutcome: false } };
  if (!heldNote(current.value) || current.value.id !== id || typeof id !== 'string')
    return { error: { condition: 'brain-refused', report: 'Only the requested held note can be saved here.' } };
  if (isObj(current.value.props) && Object.hasOwn(current.value.props, 'journal'))
    return { error: { condition: 'brain-refused', report: 'Save this record through the Brain journal.' } };
  if (!isObj(fields) || !validRevision(fields.expect_revision) || current.value.revision !== fields.expect_revision)
    return noteConflict('Brain note changed since it was opened.', current.value);
  const saved = await cliReply('brain-note-set', id, fields);
  if (saved.error?.condition === 'brain-note-conflict' || saved.error?.condition === 'brain-refused' && /\bHTTP 409\b/.test(saved.error.report)) {
    const now = (await cliReply('brain-node', id, null)).value;
    if (!heldNote(now) || now.id !== id || isObj(now.props) && Object.hasOwn(now.props, 'journal'))
      return noteConflict('The requested held note changed; reopen it in Brain.', null);
    return noteConflict(saved.error.report, now);
  }
  if (!saved.error && !noteReceipt(saved.value, id, fields.expect_revision))
    return { error: { condition: 'brain-unavailable', report: 'Brain did not confirm the requested note update.', unknownOutcome: true } };
  return saved;
}

async function request(cmd: string, args: unknown[], onCancel?: (cancel: () => void) => void, active?: () => boolean): Promise<BrainReply> {
  if (!useCli()) return legacyReply(cmd, ...args);
  const hasRef = cmd === 'brain-node' || cmd === 'brain-task-set' || cmd === 'brain-note-set';
  const r = cmd === 'brain-note-set' ? await setHeldNote(args[0], args[1])
    : await cliReply(cmd, hasRef ? args[0] : null, args[hasRef ? 1 : 0], onCancel);
  /* Only the default executable failing to start can select legacy credentials automatically. Never fall
     back on an auth error, a refusal, a timeout or any other result from a running client. */
  if (r.error?.condition === 'brain-program-missing' && L.get('brain-program') === 'brain' && attached() && (!active || active())) {
    const legacy = await legacyReply(cmd, ...args);
    if (!legacy.error || legacy.error.condition === 'brain-note-conflict' || legacy.error.condition === 'brain-refused') return legacy;
    return { error: { ...legacy.error, report: `${r.error.report} Legacy edwind: ${legacy.error.report}` } };
  }
  return r;
}
const reply = (cmd: string, ...args: unknown[]) => request(cmd, args);
function replyValue(r: BrainReply): unknown {
  if (r.error) signal('user-error', r.error.report);
  return r.value;
}
async function ask(cmd: string, ...args: unknown[]) { return replyValue(await reply(cmd, ...args)); }
const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
/* As many names as the minibuffer can show at once and narrow from. */
const LIMIT = 50;
function titleRows(v: unknown): BrainRow[] {
  if (!isObj(v) || !Array.isArray(v.results)) return signal('user-error', 'Brain did not return search results.');
  const rows: unknown[] = v.results;
  return rows.filter((r): r is BrainRow => isObj(r) && typeof r.id === 'string' && typeof r.kind === 'string' && typeof r.title === 'string');
}
async function titles(q: string, kind?: string, onCancel?: (cancel: () => void) => void, limit = LIMIT): Promise<BrainRow[]> {
  return titleRows(replyValue(await request('brain-titles', [kind ? { q, kind, limit } : { q, limit }], onCancel)));
}
/* The row of ROWS whose title, or the alias that matched, is TEXT whatever the case; null with none. */
function named(rows: BrainRow[], text: string) {
  const t = text.toLowerCase();
  return rows.find(r => r.title.toLowerCase() === t || (r.alias || '').toLowerCase() === t) || null;
}
const titled = async (text: string, kind?: string) => named(await titles(text, kind), text);
/* The node REF: its Brain ID, or an external identifier (such as markdown-id:NOTE). */
async function node(ref: string, fetch = ask): Promise<BrainNode> {
  const v = await fetch('brain-node', ref);
  if (!isObj(v) || typeof v.id !== 'string' || typeof v.title !== 'string') signal('user-error', 'brain answered with something that is not a node');
  const n = v as unknown as BrainNode;
  return { ...n, identifiers: Array.isArray(n.identifiers) ? n.identifiers.filter(isObj) : [], links: linksOf(n) };
}
// Keep the route that supplied the record when a missing default CLI fell back to edwind.
async function nodeForOpen(ref: string) {
  let legacy = false;
  const n = await node(ref, async (cmd, id) => {
    const r = await reply(cmd, id);
    legacy = !!r.legacy;
    return replyValue(r);
  });
  return { n, legacy };
}
const linksOf = (n: { links?: unknown }): BrainLink[] =>
  (Array.isArray(n.links) ? n.links : []).filter((l): l is BrainLink => isObj(l) && typeof l.rel === 'string' && typeof l.id === 'string' && typeof l.title === 'string');
const NOTE_SCHEME = 'markdown-id';
const noteId = (n: BrainNode) => n.identifiers.find(i => i.scheme === NOTE_SCHEME && typeof i.value === 'string')?.value ?? null;
const localNoteRef = (id: string) => `${NOTE_SCHEME}:${id}`;
function noteRefAt(b: EdBuffer) {
  if (b.brainNote?.id) return b.brainNote.id;
  const id = Notes.idAtPoint(b);
  return id ? localNoteRef(id) : null;
}
/* Only Brain knows the notes by title. With no desktop runner or daemon there is nothing to ask. */
async function noteTitled(title: string) { return hasBrain() ? (await titled(title, 'note'))?.id ?? null : null; }

/* ---------- Brain sessions for Scheme ---------- */
/* A title on one line: a line break or a control character would break a candidate or a heading, and one that
   turns the direction of text would draw a line as another. */
const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim();
const tagsOf = (x: unknown): string[] => (Array.isArray(x) ? x : []).filter((t): t is string => typeof t === 'string').map(oneLine).filter(t => t);
const tagText = (x: unknown) => { const ts = tagsOf(x); return ts.length ? `:${ts.join(':')}:` : ''; };
/* Keep labels on one line, with brackets replaced so they cannot terminate a Markdown link. */
const linkText = (s: string) => oneLine(s).replace(/\[/g, '(').replace(/\]/g, ')');
const brainLink = (s: string, ref: string) => `[${linkText(s) || ref}](brain:${ref})`;
/* An opaque session for Scheme: its frame, the route generation when it was attached, the serial of its
   last query and the stops of its pending reads. Nothing Scheme passes selects a route or a credential. */
interface BrainSession { frame: object; generation: number; serial: number; stops: Set<() => void>; detached: boolean; __print(): string }
const sessions = new WeakSet<object>(), attachedSessions = new Set<BrainSession>();
let routeKey = '', routeGeneration = 0;
function generation() {
  const key = `${useCli()} ${attached()} ${JSON.stringify(L.get('brain-program'))}`;
  if (key !== routeKey) { routeKey = key; routeGeneration++; }
  return routeGeneration;
}
const sessionOf = (x: SchemeValue) => (sessions.has(x as object) ? x as unknown as BrainSession : signal('wrong-type-argument', 'Expected a Brain session', x));
const frameLive = (f: object) => f === E.implicit || E.frames.includes(f as EdFrame);
const sessionLive = (s: BrainSession) => !s.detached && frameLive(s.frame) && s.generation === generation();
function detach(s: BrainSession) { s.detached = true; attachedSessions.delete(s); for (const stop of [...s.stops]) stop(); }
// The host ends a session when its frame goes: its reads are rejected and their Brain processes stopped.
Ed.onFrameEvent(() => { for (const s of attachedSessions) if (!frameLive(s.frame)) detach(s); });
const ended = () => new L.SchemeError('thread-cancelled', 'The Brain session has ended', []);
const answer = (r: BrainReply) => {
  if (r.error) throw new L.SchemeError(r.error.condition === 'brain-refused' ? 'brain-refused' : 'user-error', r.error.report, []);
  return r.value;
};
const validRef = (x: unknown): x is string => typeof x === 'string' && x.length > 0 && x.length <= 300 && !/[\x00-\x1f\x7f]/.test(x);
const rowData = (r: BrainRow): SchemeValue => [r.id, r.kind, r.title, r.alias || false, r.path || false, L.listOf(tagsOf(r.tags))];
const nodeData = (n: BrainNode): SchemeValue => [n.id, n.kind, n.title, n.links.slice(0, 1000).map(l => [l.rel, l.id, String(l.kind), l.title])];
L.D('brain-attach', '[FRAME]', 'A Brain session for FRAME, the current frame by default, or the symbol unavailable.', ([f]: SchemeValue[]) => {
  const frame = L.absent(f) ? E.frame ?? E.implicit : f as object;
  if (!frame || !frameLive(frame)) return signal('wrong-type-argument', 'Expected a live frame', f);
  if (!hasBrain()) return intern('unavailable');
  const s: BrainSession = { frame, generation: generation(), serial: 0, stops: new Set(), detached: false, __print: () => '#<brain-session>' };
  sessions.add(s); attachedSessions.add(s);
  return s as unknown as SchemeValue;
});
L.D('brain-detach', 'SESSION', 'End SESSION and cancel its pending reads. Detaching twice does nothing.', ([s]: SchemeValue[]) => { detach(sessionOf(s)); return false; });
L.D('brain-session-state', 'SESSION', 'The route generation and last request serial of SESSION as #(GENERATION SERIAL), or #f once it has ended.',
  ([x]: SchemeValue[]) => { const s = sessionOf(x); return sessionLive(s) ? [s.generation, s.serial] : false; });
L.D('brain-query', 'SESSION QUERY', 'A future of #(GENERATION SERIAL RECORDS) for QUERY: #(titles TEXT KIND-or-#f LIMIT) gives rows #(ID KIND TITLE ALIAS PATH TAGS), #(node REF) one #(ID KIND TITLE LINKS) with links #(REL ID KIND TITLE).',
  ([x, q]: SchemeValue[]) => {
    const s = sessionOf(x);
    if (!sessionLive(s)) throw ended();
    const parts = Array.isArray(q) ? q : [], [what, a, kind, limit] = parts;
    let run: (onCancel: (cancel: () => void) => void) => Promise<SchemeValue>;
    if (what === intern('titles') && parts.length === 4 && typeof a === 'string' && a.length <= 4096 &&
        (kind === false || typeof kind === 'string' && /^[a-z][a-z-]{0,39}$/.test(kind)) && Number.isInteger(limit) && limit >= 1 && limit <= 200)
      run = async onCancel => titleRows(answer(await request('brain-titles', [kind ? { q: a, kind, limit } : { q: a, limit }], onCancel))).map(rowData);
    else if (what === intern('node') && parts.length === 2 && validRef(a))
      run = async onCancel => [nodeData(await node(a, async (cmd, ref) => answer(await request(cmd, [ref], onCancel))))];
    else return signal('wrong-type-argument', 'Expected #(titles TEXT KIND LIMIT) or #(node REF)', q);
    const serial = ++s.serial, gen = s.generation;
    let done = false, stopCli: (() => void) | undefined, fail!: (e: unknown) => void;
    const finish = () => { done = true; s.stops.delete(stop); };
    const stop = () => { if (done) return; finish(); stopCli?.(); fail(ended()); };
    const pending = new Promise<SchemeValue>((resolve, reject) => {
      fail = reject;
      run(cancel => { if (done) cancel(); else stopCli = cancel; }).then(
        records => { if (done) return; finish(); if (sessionLive(s)) resolve([gen, serial, records]); else reject(ended()); },
        e => { if (!done) { finish(); reject(e); } });
    });
    s.stops.add(stop);
    return EdPool.futureFromPromise(pending, stop);
  });
/* Call CALLBACK with editor I/O after MS milliseconds of rest; return the thunk that cancels it. */
L.D('%brain-debounce', 'MS CALLBACK', 'Schedule CALLBACK with background editor I/O after MS milliseconds; return its cancelling thunk (internal).', ([ms, callback]: SchemeValue[]) => {
  const timer = setTimeout(() => { void Ed.callWithEditorIO(callback, [], 'background').catch(e => Ed.message(Ed.errorText(e))); }, L.S.num(ms));
  return () => { clearTimeout(timer); return false; };
});
/* The node picker's minibuffer. Scheme owns the rows, labels, questions and which reply is current; PUBLISH
   installs labels only while this reader is live in its frame, and a moved highlight stays on its node's ID.
   Returns #(TEXT ROW MOVED?), with ROW #f for text that names no shown row. */
Ed.blockingEditorPrimitive('%brain-read-node', 'PROMPT INITIAL LABELS ROWS CHANGE ANNOTATE EXIT', 'Read a Brain node in the minibuffer, starting with LABELS for ROWS (internal).', async ([prompt, initial, ls, rows, change, annotate, exit]) => {
  const owner = E.frame, shown = new Map<string, SchemeValue>();
  let labels: string[] = [], moved = false;
  const mini = () => (E.frame === owner && E.mini?.opts === opts && !E.mini.done ? E.mini : null);
  const idOf = (label: string | null) => label !== null && (shown.get(label) as SchemeValue[] | undefined)?.[0];
  const install = (ls: SchemeValue, rows: SchemeValue) => {
    if (!Array.isArray(ls) || !Array.isArray(rows) || ls.length !== rows.length || !ls.every(l => typeof l === 'string'))
      return signal('wrong-type-argument', 'Expected labels and their rows');
    labels = ls as string[]; shown.clear(); labels.forEach((l, i) => shown.set(l, rows[i]));
  };
  const publish = ([ls, rows]: SchemeValue[]) => {
    const m = mini();
    if (!m) return false;
    const c = m.cache, held = c && m.index > 0 && m.index < c.length ? idOf(c[m.index]) : false;
    install(ls, rows);
    m.cache = null; m.scroll = 0;
    if (held) m.index = Math.max(0, Ed.miniCandidates().findIndex(l => idOf(l) === held));
    Ed.scheduleRender();
    return false;
  };
  install(ls, rows);
  const flash = ([text]: SchemeValue[]) => { if (mini()) { E.miniFlash = ` [${L.S.str(text)}]`; Ed.scheduleRender(); } return false; };
  const opts: EdMiniOpts = { kind: 'brain-node', keepOrder: true, query: t => t.toLowerCase(),
    annotate: l => L.S.str(L.apply(annotate, [shown.get(l) ?? false])),
    onChange: text => { L.apply(change, [text, publish, flash]); },
    onSelect: c => { moved = c !== null && (E.mini?.index ?? 0) > 0; },
    onExit: () => { L.apply(exit, []); } };
  const text = await Ed.readMini(L.S.str(prompt), L.S.str(initial), () => labels, opts);
  return [text, shown.get(text) ?? false, moved];
});

/* ---------- a node as a buffer ---------- */
/* TEXT in the read-only brain buffer B, which shows WHAT. */
function show(b: EdBuffer, text: string, what: unknown) {
  if (b.mode !== 'brain-mode') Ed.switchMajorMode(b, 'brain-mode');
  b.readOnly = true; b.evilState = 'motion';
  if (b.text !== text) { b.text = text; b.pt = Math.min(b.pt, b.rope.length); b.modified = false; Ed.clearUndo(b); }
  b.brain = what;
}
/* A section per relation in Brain's order, with one Markdown list item per linked node. */
function linkLines(links: BrainLink[]) {
  const by = new Map<string, BrainLink[]>();
  for (const l of links) { if (!by.has(l.rel)) by.set(l.rel, []); by.get(l.rel)!.push(l); }
  const out: string[] = [];
  for (const [rel, ls] of by) {
    if (out.length) out.push('');
    out.push(`## ${oneLine(rel).replace(/_/g, ' ')} (${ls.length})`);
    for (const l of ls) out.push(`- ${brainLink(l.title, l.id)} · ${oneLine(String(l.kind))}`);
  }
  return out;
}
/* A node that is not a file: its title, kind · :tags: · trust, the props that are plain values, its body, its links. */
function recordText(n: BrainNode) {
  const lines = [`# ${oneLine(n.title)}`, '', [n.kind, tagText(n.tags), n.trust].filter(x => typeof x === 'string' && x).join(' · '), ''];
  const props = Object.entries(n.props || {}).filter(([, v]) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean');
  for (const [k, v] of props) lines.push(`${oneLine(k)}: ${oneLine(String(v))}`);
  if (props.length) lines.push('');
  if (typeof n.body === 'string' && n.body.trim()) lines.push(n.body.trimEnd(), '');
  return [...lines, ...linkLines(n.links)].join('\n').replace(/\n+$/, '') + '\n';
}
/* One route per visit or save. Never switch credential after reading clearance,
   or keep a native HTTP closure (and its bearer) in a parked draft. */
type JournalArgs = Record<string, unknown> | string;
interface JournalClient {
  readonly key: string;
  call(op: JournalOp, args?: JournalArgs): Promise<unknown>;
  copy(kind: 'task' | 'note', fields: Record<string, unknown>, required: string[]): Promise<BrainReply>;
  set(id: string, fields: { body: string; expect_revision: number }, j: BrainJournalDraft): Promise<BrainReply>;
}
const journalUuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const journalUnconfirmed = 'Journal entry may be open. Check the entry in Brain before saving again.';
const journalProtectionChanged = 'This journal entry is open or its hiding tags have changed; no changes were sent';
const journalTargetMissing = 'Brain did not return the held journal entry requested';
function journalRecord(n: unknown, id: string, date: string): n is BrainNode & { props: { journal: { date: string; tz: string } }; body: string } {
  return heldNote(n) && journalUuid.test(id) && n.id === id && isObj(n.props) && isObj(n.props.journal) && n.props.journal.date === date &&
    typeof n.props.journal.tz === 'string' && !!n.props.journal.tz && typeof n.title === 'string' && typeof n.body === 'string' &&
    validRevision(n.revision) && Array.isArray(n.tags) && n.tags.every(t => typeof t === 'string');
}
function journalClient(previous?: string): JournalClient {
  requireBrain();
  if (Ed.proc.replaying()) signal('user-error', 'Cannot access the Brain journal while replaying the daemon image');
  const program = L.get('brain-program'), cli = useCli();
  const prefix = () => program === false ? ['brain'] : typeof program === 'string' ? [program] : L.arr(program);
  const config = cli ? JSON.stringify(prefix()) : '';
  const check = () => {
    if (cli !== useCli() || cli && (program !== L.get('brain-program') || config !== JSON.stringify(prefix())))
      signal('user-error', 'The Brain journal connection changed; reopen the entry');
  };
  const direct = cli ? H.brainJournal?.(prefix()) : undefined;
  const legacy = !cli || previous === 'daemon' && attached() && program === 'brain' && !direct;
  let key = legacy ? 'daemon' : (direct ? 'http:' : 'cli:') + config;
  if (previous !== undefined && key !== previous) signal('user-error', 'The Brain journal connection changed; reopen the entry');
  async function call(op: JournalOp, args: JournalArgs = {}): Promise<unknown> {
    check();
    let r: BrainReply;
    const create = op === 'brain-journal-add';
    try {
      if (key === 'daemon') r = op === 'brain-journal-whoami' ? await legacyReply(op) : await legacyReply(op, args);
      else if (direct) r = await direct(op, args);
      else {
        r = await cliReply(op, typeof args === 'string' ? args : null, args);
        if (!previous && op === 'brain-journal-list' && program === 'brain' && attached() && r.error?.condition === 'brain-program-missing') {
          check(); key = 'daemon';
          r = await legacyReply(op, args);
        }
      }
      check(); // A switched adapter cannot confirm which service accepted the POST.
    } catch { return signal('user-error', create ? journalUnconfirmed : 'Could not complete the Brain journal request'); }
    if (!r.error) return r.value;
    // An adapter can echo stdin in any error (even whoami and timeout). Only
    // classify its reply; never hand the diagnostic itself to the editor.
    const { condition, report, unknownOutcome } = r.error;
    if (condition === 'brain-journal-unconfirmed' || create && unknownOutcome) return signal('user-error', journalUnconfirmed);
    if ((create || op === 'brain-journal-list') && (report === 'This Brain has no journal yet' || /\bHTTP\s+404\b/i.test(report)))
      return signal('user-error', 'This Brain has no journal yet');
    if (condition === 'brain-journal-clearance' || /not cleared for .*hiding tag/i.test(report))
      return signal('user-error', 'The journal writer is not cleared for the hiding tag. No entry was created.');
    if (create && (report === 'A journal entry now exists for this day; reopen it and merge your draft' ||
        report === 'Another frame is saving this journal day')) return signal('user-error', report);
    if (create && /--body-file/.test(report))
      return signal('user-error', 'The Brain CLI must support journal bodies on stdin; upgrade it or use edwind');
    const http = /\bHTTP ([45]\d\d)\b/.exec(report);
    if (create && key.startsWith('cli:') && !http) return signal('user-error', journalUnconfirmed);
    return signal('user-error', http ? `Brain refused the journal request (HTTP ${http[1]}).` : 'Could not complete the Brain journal request');
  }
  return { call, get key() { return key; }, async copy(kind, fields, required) {
    check();
    try {
      if (key === 'daemon') return await legacyReply('brain-journal-copy', kind, fields, required);
      const tags = [...new Set([...tagsOf(fields.tags), ...required])];
      if (direct) {
        return await direct('brain-journal-copy', { kind, fields: { ...fields, tags }, required_tags: required });
      }
      return await cliReply(`brain-${kind}-add`, null, { ...fields, tags });
    } catch { return { error: { condition: 'brain-unavailable', report: 'Could not confirm the journal copy' } }; }
  }, async set(id, fields, j) {
    const { date, requiredTags } = j;
    check();
    if (key === 'daemon') {
      // One daemon command pins the notes credential across the list, node,
      // clearance and revision-guarded PATCH. No bearer returns to the editor.
      const r = await legacyReply('brain-journal-set', { id, date, required_tags: requiredTags, ...fields });
      if (!r.error) return r;
      if (r.error.condition === 'brain-note-conflict') return { error: { ...r.error, report: 'Brain journal changed (stale revision)' } };
      return signal('user-error', r.error.condition === 'brain-journal-open' ? journalProtectionChanged :
        r.error.condition === 'brain-journal-target' ? journalTargetMissing :
        r.error.report === 'This Brain has no journal yet' ? 'This Brain has no journal yet' : 'Brain journal update was not confirmed');
    }
    if (!await journalRow(this, date, intern('day'), () => true, id)) return signal('user-error', journalTargetMissing);
    const current = await call('brain-journal-node', id);
    if (!journalRecord(current, id, date)) return signal('user-error', journalTargetMissing);
    if (requiredTags.length) {
      const hiding = await journalHiding(this);
      if (!requiredTags.every(t => current.tags.includes(t) && Object.hasOwn(hiding, t))) return signal('user-error', journalProtectionChanged);
    }
    if (current.revision !== fields.expect_revision) return noteConflict('Brain journal changed (stale revision)', current);
    check();
    const r = direct ? await direct('brain-note-set', { id, ...fields }) : await cliReply('brain-note-set', id, fields);
    if (!r.error) return r;
    if (r.error.condition === 'brain-note-conflict' || r.error.condition === 'brain-refused' && /\bHTTP 409\b/.test(r.error.report)) {
      const now = await call('brain-journal-node', id);
      return noteConflict('Brain journal changed (stale revision)', journalRecord(now, id, date) ? now : null);
    }
    return signal('user-error', 'Brain journal update was not confirmed');
  } };
}
function journalDay(s: unknown): s is string {
  if (typeof s !== 'string' || !/^(?!0000)\d{4}-\d\d-\d\d$/.test(s)) return false;
  const t = Date.parse(s);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
}
const journalTag = (choice: SchemeValue) => L.call('%brain-journal-hiding-tag', [choice]) as string | false;
function reportedHiding(who: unknown): Record<string, string> | null {
  const hiding = isObj(who) && who.hiding;
  return isObj(hiding) && Object.values(hiding).every(v => typeof v === 'string') ? hiding as Record<string, string> : null;
}
async function journalHiding(client: JournalClient) {
  return reportedHiding(await client.call('brain-journal-whoami')) ?? signal('user-error', 'Brain did not report the journal token’s hiding tags');
}
const alist = (pairs: [string, SchemeValue][]) => L.listOf(pairs.map(([k, v]) => L.cons(k, v)));

// Keep only the best authored date between pages. Brain orders by instant,
// which need not order the authored dates of entries in different zones.
async function journalRow(client: JournalClient, day: string, dir: SchemeSym, active: () => boolean, memberId?: string) {
  const [from, to] = L.arr(L.call('%brain-journal-range', [day, dir]));
  if (!journalDay(from) || !(to === false || journalDay(to))) return signal('user-error', 'Invalid journal date range');
  const exact = dir.name === 'day', seen = new Set<string>();
  const limit = exact && memberId === undefined ? 2 : 200;
  let best: SchemeValue = false, multiple = false, after: string | undefined;
  do {
    const page = await client.call('brain-journal-list', { date: from, ...(to ? { to } : {}), limit, ...(after ? { after } : {}) });
    if (!active()) return null;
    if (!isObj(page) || !Array.isArray(page.entries) || page.entries.length > limit)
      return signal('user-error', 'Brain returned an invalid journal page');
    const rows: SchemeValue[] = [];
    let found = false;
    for (const row of page.entries) {
      if (!isObj(row) || !journalDay(row.date) || row.date < from || row.date > (to || from) ||
          typeof row.id !== 'string' || !row.id || row.id.length > 300)
        return signal('user-error', 'Brain returned an invalid journal entry');
      if (memberId === undefined) rows.push(alist([['id', row.id], ['date', row.date]]));
      else if (row.id === memberId) found = true;
    }
    const next = page.next_cursor;
    if (next !== null && (typeof next !== 'string' || !next || next.length > 4096 || seen.has(next) || seen.size >= 4096))
      return signal('user-error', 'Invalid or excessive Brain journal pagination');
    if (memberId !== undefined) {
      if (found) return { id: memberId, date: day, multiple: false };
    } else {
      best = L.call('%brain-journal-select', [day, dir, best, L.listOf(rows)]);
      multiple = best !== false && L.call('assoc-ref', [best, 'multiple']) === true;
      if (exact && multiple) break;
    }
    if (next === null) break;
    seen.add(after = next);
  } while (true);
  return best === false ? null : { id: L.call('assoc-ref', [best, 'id']) as string, date: L.call('assoc-ref', [best, 'date']) as string, multiple };
}

async function visitJournal(args: SchemeValue[]) {
  const [date, direction] = args;
  if (args.length !== 2 || !['day', 'next', 'previous'].some(s => direction === intern(s)) ||
      !(direction === intern('day') ? typeof date === 'string' : date === false))
    return signal('wrong-type-argument', 'Expected a calendar date and day, or #f and previous/next');
  const inside = cur().brainNote?.journal, exact = direction === intern('day');
  // For navigation the starting day belongs to the entry, not today's local zone.
  const day = exact ? date : inside?.date;
  if (!journalDay(day)) return signal('user-error', exact ? 'Not a journal date in the local time zone' : 'Visit a Brain journal entry first');
  const zoneAtVisit = exact ? (Ed.host.localTimeZone ? Ed.host.localTimeZone() ?? '' : Intl.DateTimeFormat().resolvedOptions().timeZone) : inside!.tz;
  const { active } = brainTarget(), client = journalClient(exact ? undefined : inside?.route), choice = L.get('journal-hiding-tag');
  const row = await journalRow(client, day, direction as SchemeSym, active);
  if (!active()) return false;
  if (!row && !exact) return signal('user-error', `No ${direction === intern('next') ? 'next' : 'previous'} Brain journal entry`);
  if (row) {
    const record = await client.call('brain-journal-node', row.id);
    if (!active()) return false;
    const display = await prepareJournal(record, row.id, row.date, client, choice, row.multiple);
    if (active()) display();
  } else {
    let b = E.buffers.find(b => b.brainNote?.id === null && b.brainNote.journal?.date === day && b.brainNote.journal.route === client.key);
    if (!b) {
      if (!zoneAtVisit) return signal('user-error', 'Cannot determine the local time zone for this journal entry');
      const tag = journalTag(choice);
      b = noteBuffer(day, '', null, 0); b.modified = false;
      b.brainNote!.journal = { date: day, tz: zoneAtVisit, route: client.key, tag, requiredTags: tag === false ? [] : [tag] };
    }
    displayJournal(b, !!b.brainNote!.journal!.requiredTags.length, false);
  }
  return false;
}

// Verify the record, not its title, labels or the command used to reach it. Defer
// all buffer changes until the originating picker/window is ready to display it.
async function prepareJournal(record: unknown, id: string, date: string, client: JournalClient, choice: SchemeValue, multiple?: boolean) {
  if (!journalRecord(record, id, date)) return signal('user-error', journalTargetMissing);
  const hiding = await journalHiding(client);
  const effective = record.tags.filter(t => Object.hasOwn(hiding, t));
  return () => {
    const existing = draft(id), original = existing?.brainNote?.journal;
    if (original && (original.route !== client.key || original.date !== date))
      return signal('user-error', 'This journal note is open from another date or Brain connection');
    const j: BrainJournalDraft = original ?? { date, tz: record.props.journal.tz, route: client.key,
      tag: journalTag(choice), requiredTags: effective };
    const b = heldDraft(existing, id, date, record.body, record.revision);
    b.brainNote!.journal = j;
    if (multiple !== undefined) j.multiple = multiple;
    const locked = j.requiredTags.length ? !j.requiredTags.every(t => effective.includes(t)) : j.tag !== false;
    return displayJournal(b, !!effective.length, locked);
  };
}

function displayJournal(b: EdBuffer, hidden: boolean, readOnly: boolean) {
  const j = b.brainNote!.journal!;
  b.readOnly = readOnly;
  Ed.isolateYanks(b);
  const name = `*Journal ${j.date} (${hidden ? 'private' : 'open'}${j.multiple ? '; multiple entries' : ''})*`;
  if (b.name !== name) b.name = L.call('generate-new-buffer-name', [name]) as string;
  Ed.setWindowBuffer(b);
  L.call('brain-journal-mode', [1]);
  b.pt = b.rope.length;
  if (b.readOnly) {
    if (E.evil) EC.setState(b, 'motion');
    Ed.message(j.requiredTags.length
      ? `Journal ${j.date}: read-only; the original hiding tags are no longer effective`
      : `Journal ${j.date} is open: read-only. To edit, kill this buffer, set journal-hiding-tag to #f and reopen it.`);
  } else if (E.evil && EC.stateOf(b) !== 'insert' && EC.stateOf(b) !== 'emacs') EC.enterInsert(b, 1, false);
  return b;
}
const visitJournalProc = L.D<SchemeProcedure>('%brain-journal-visit', 'DATE DIRECTION',
  'Visit a held journal entry using the configured Brain (internal).', visitJournal);
visitJournalProc.gen = function* (args) {
  if (!L.S.canSuspendHere()) return visitJournal(args) as unknown as SchemeValue; // tail result awaited by the command loop
  return (yield new L.S.Block(visitJournal(args), 'the Brain journal')) as SchemeValue;
};

async function saveJournal(b: EdBuffer, j: BrainJournalDraft, body: string): Promise<BrainReply> {
  const note = b.brainNote!, client = journalClient(j.route), tag = j.tag;
  if (!j.requiredTags.length && tag !== false) return signal('user-error', journalProtectionChanged);
  if (note.id) return client.set(note.id, { body, expect_revision: note.revision }, j);
  if (!body.trim()) return signal('user-error', 'Write some text before saving a journal entry');
  // POST creates unconditionally. Re-read before creating, including after a
  // lost reply; never overwrite another writer or retry a POST automatically.
  if (client.key !== 'daemon' && await journalRow(client, j.date, intern('day'), () => true))
    return signal('user-error', 'A journal entry now exists for this day; reopen it and merge your draft');
  if (tag !== false && client.key !== 'daemon') {
    const hiding = await journalHiding(client);
    L.call('%brain-journal-check-clearance', [tag, alist(Object.entries(hiding))]);
  }
  const receipt = await client.call('brain-journal-add', { date: j.date, tz: j.tz, body, hiding_tag: tag });
  if (!noteReceipt(receipt, null, 0) || !journalUuid.test(receipt.id)) return signal('user-error', journalUnconfirmed);
  if (client.key !== 'daemon') {
    // The POST already ran. A bad receipt, failed GET or change in clearance
    // is not a failed write: keep the draft and warn instead of retrying.
    let confirmed = false;
    try {
      const n = await client.call('brain-journal-node', receipt.id);
      confirmed = journalRecord(n, receipt.id, j.date) && n.revision === receipt.revision && n.props.journal.tz === j.tz &&
        n.body === body && n.tags.includes('journal') && (tag === false || n.tags.includes(tag) && Object.hasOwn(await journalHiding(client), tag));
    } catch { /* No readback means no assurance about the entry that may now exist. */ }
    if (!confirmed) return signal('user-error', journalUnconfirmed);
  }
  return { value: receipt };
}

/* Use a private, fileless Markdown buffer, identified by node id, not title. Reopening one must not
   replace its text or advance its revision behind the user's edits. */
function noteBuffer(title: string, text: string, id: string | null, revision: number) {
  const b = Ed.freshBuffer(`*brain note: ${oneLine(title) || id}*`);
  Ed.registerBuffer(b);
  Ed.switchMajorMode(b, 'markdown-mode');
  b.text = text; b.pt = 0; Ed.clearUndo(b); Ed.markSaved(b); b.modified = id === null;
  b.brainNote = { id, title, revision, body: text };
  if (E.booted) Ed.runHookSafely('buffer-list-update-hook', []);
  return b;
}

// A name is not ownership. Reuse an unchanged comparison already shown here
// only for the same draft and bytes; never inject a later revision into
// another frame that deliberately opened the previous comparison.
const comparisonDrafts = new WeakMap<EdBuffer, EdBufferHandle>();
function showNoteConflict(b: EdBuffer, text: string) {
  const prior = Ed.windowList().find(w => comparisonDrafts.get(w.buffer)?.source === b &&
    w.buffer.readOnly && !w.buffer.modified && w.buffer.text === text);
  if (prior) return;
  const j = b.brainNote?.journal, label = j ? `*Journal current: ${j.date}*` : `*brain current: ${b.name}*`;
  const current = Ed.getBufferCreate(L.call('generate-new-buffer-name', [label]) as string);
  if (j) { current.brainJournalComparison = j; Ed.isolateYanks(current); }
  Ed.switchMajorMode(current, 'markdown-mode');
  current.text = text; current.pt = 0; current.readOnly = true; current.modified = false;
  Ed.clearUndo(current); comparisonDrafts.set(current, Ed.bufferHandle(b));
  Ed.popToBuffer(current, false);
}

/* The host's half of saving a draft to Brain, a held note or a task: the route, the revision the draft was opened
   at, and a write whose answer was lost, which is kept on the draft and never sent again. The next save only reads
   the record: Brain either has the lost write, which confirms it, or has not, or has another writer's change. When
   Brain has it and the draft has changed since, Brain's revision becomes the draft's base and the draft is kept, so
   the next save sends the rest. A create whose answer was lost is sent again only with AGAIN, a fresh yes to the
   question Scheme words. The result is #(KIND TEXT EXTRA) for Scheme to show: saved, unchanged or confirmed, as
   the kind says them; conflict with Brain's report and what Brain has now or #f; unknown with the report and
   whether it was a create; rebased, not-saved, refused or unavailable with a report. */
interface Held<T> { id: string | null; revision: number; unconfirmed?: T }
/* A kind of draft: its noun, whether record N Brain has is one, holds the lost write LOST, and what it shows of N on a
   conflict; the write itself, whether Brain's answer V confirms it, and recording what Brain took as KIND. */
interface HeldKind<T> {
  noun: string; mine(n: Record<string, unknown>): boolean; has(n: Record<string, unknown>, lost: T): boolean;
  now(n: Record<string, unknown>): SchemeValue; send(sent: T): Promise<BrainReply>; receipt(v: unknown): boolean;
  saved(sent: T, v: Record<string, unknown>, kind: 'saved' | 'confirmed'): SchemeValue[];
}
/* A write as text that is the same for the same fields in any order. */
const canon = (x: unknown) => JSON.stringify(x, isObj(x) ? Object.keys(x).sort() : undefined);
async function saveHeld<T>(d: Held<T>, k: HeldKind<T>, sent: T, again: boolean): Promise<SchemeValue[]> {
  let took: Record<string, unknown> | undefined;
  const outcome = await sendHeld(d, { ...k, saved: (x, v, kind) => { took = v; return k.saved(x, v, kind); } }, sent, again);
  // A view of Brain, the dashboard, shows what Brain took and reads it again once Brain may have the write.
  if (['saved', 'confirmed', 'rebased', 'unknown'].includes((outcome[0] as SchemeSym).name)) H.brainChanged?.(took);
  return outcome;
}
async function sendHeld<T>(d: Held<T>, k: HeldKind<T>, sent: T, again: boolean): Promise<SchemeValue[]> {
  const lost = d.unconfirmed;
  if (lost !== undefined && d.id === null) {
    if (!again) return [intern('unknown'), `Brain did not confirm creating this ${k.noun}`, true];
    delete d.unconfirmed;
  } else if (lost !== undefined) {
    const r = await reply('brain-node', d.id), n = r.value;
    if (r.error) return failed(r.error);
    if (!isObj(n) || !k.mine(n) || n.id !== d.id || !validRevision(n.revision) || n.revision < d.revision)
      return [intern('refused'), `Brain no longer has this ${k.noun} at its revision`, false];
    delete d.unconfirmed;
    if (n.revision === d.revision) return [intern('not-saved'), 'Brain did not save the earlier write', false];
    if (!k.has(n, lost)) return [intern('conflict'), `Brain ${k.noun} changed since it was opened.`, k.now(n)];
    const took = k.saved(lost, n, 'confirmed');
    if (canon(sent) === canon(lost)) return took;
    d.revision = n.revision;
    return [intern('rebased'), `Brain has the earlier save of this ${k.noun}, and the draft has changed since; the next save sends the rest`, false];
  }
  const create = d.id === null, r = await k.send(sent);
  if (!r.error && !k.receipt(r.value))
    r.error = { condition: 'brain-unavailable', report: `Brain did not return the requested ${k.noun} and its new revision`, unknownOutcome: true };
  if (r.error) {
    const outcome = failure(r.error, create);
    if ((outcome[0] as SchemeSym).name === 'unknown') d.unconfirmed = sent;
    return outcome;
  }
  return k.saved(sent, r.value as Record<string, unknown>, 'saved');
}
const savedAs = (b: EdBuffer, body: string, revision: number) => {
  const note = b.brainNote!;
  note.revision = revision; note.body = body;
  if (b.text === body) Ed.markSaved(b); else { Ed.invalidateSaved(b); b.modified = true; }
};
const failed = (e: NonNullable<BrainReply['error']>): SchemeValue[] =>
  [intern(e.condition === 'brain-refused' || e.condition === 'wrong-type-argument' ? 'refused' : 'unavailable'), e.report, false];
const failure = (e: NonNullable<BrainReply['error']>, create: boolean): SchemeValue[] =>
  e.condition === 'brain-note-conflict' ? [intern('conflict'), e.report, e.currentBody ?? false]
    // A call cut off by a closed connection to edwind may have been sent; one made while offline was not.
    : e.unknownOutcome || e.condition === 'disconnected' ? [intern('unknown'), e.report, create] : failed(e);
/* A new note whose create Brain did not confirm is created again only after the user says yes, with fresh
   input, to the question Scheme words. Null when no question is due. */
function createAgainQuestion(b: EdBuffer): Promise<string> | null {
  const note = b.brainNote;
  if (!note || note.journal || note.id !== null || note.unconfirmed === undefined) return null;
  return Promise.resolve(L.call('brain-note-create-again-question', [b])).then(q =>
    typeof q === 'string' && q.trim() ? q : signal('user-error', 'brain-note-create-again-question gave no question; the note is not created again'));
}
/* AGAIN: the user answered yes to createAgainQuestion for this save. */
function saveNoteDraft(b: EdBuffer, again: boolean): Promise<SchemeValue[]> {
  const note = b.brainNote!;
  if (note.unconfirmed === undefined && note.id && !Ed.lifecycleDirty(b)) return Promise.resolve([intern('unchanged'), note.title, false]);
  return saveHeld(note, {
    noun: 'note', mine: heldNote, has: (n, lost) => n.body === lost, now: n => (typeof n.body === 'string' ? n.body : ''),
    send: body => (note.id ? reply('brain-note-set', note.id, { body, expect_revision: note.revision }) : reply('brain-note-add', { title: note.title, body })),
    receipt: v => noteReceipt(v, note.id, note.revision),
    saved: (body, v, kind) => { if (note.id === null) note.id = v.id as string; savedAs(b, body, v.revision as number); return [intern(kind), note.title, false]; },
  }, b.text, again);
}

/* Save draft B with SAVE, then have PRESENTER, a Scheme procedure, show its outcome in the frame it was asked in. */
async function saveDraft(b: EdBuffer, noun: string, presenter: string, save: () => Promise<SchemeValue[]>): Promise<false> {
  const frame = Ed.frameContext();
  if (b.saving) return signal('user-error', `The brain ${noun} is already being saved`);
  let outcome: SchemeValue[];
  b.saving = true;
  try { outcome = await save(); } finally { b.saving = false; }
  if (frame === E.implicit || E.frames.some(f => f === frame)) Ed.withFrame(frame, () => { L.call(presenter, [b, outcome]); });
  // Whatever the presenter did, only a save Brain took succeeds.
  if (!['saved', 'unchanged', 'confirmed'].includes((outcome[0] as SchemeSym).name)) signal('user-error', outcome[1] as string);
  return false;
}
async function saveNote(b: EdBuffer, again = false): Promise<false> {
  const note = b.brainNote!, j = note.journal, frame = Ed.frameContext();
  const present = (fn: () => void) => {
    if (frame === E.implicit || E.frames.some(f => f === frame)) Ed.withFrame(frame, fn);
  };
  if (!j) return saveDraft(b, 'note', 'brain-note-save-outcome', () => saveNoteDraft(b, again));
  if (!Ed.lifecycleDirty(b) && note.id) { Ed.message('(No changes need to be saved)'); return false; }
  if (b.saving) return Ed.userErrorInFrame(frame, `Journal ${j.date}: save already in progress`);
  const body = b.text;
  b.saving = true;
  try {
    const r = await saveJournal(b, j, body);
    if (r.error) {
      if (r.error.condition === 'brain-note-conflict' && typeof r.error.currentBody === 'string') {
        const text = r.error.currentBody;
        present(() => showNoteConflict(b, text));
        signal('user-error', `${r.error.report} — current text shown in another window`);
      }
      signal('user-error', r.error.report);
    }
    const v = r.value;
    if (!noteReceipt(v, note.id, note.revision)) return signal('user-error', 'Brain did not confirm the journal update');
    if (note.id === null) note.id = v.id;
    savedAs(b, body, v.revision);
    present(() => Ed.message(`Saved Brain journal: ${j.date}`));
    return false;
  } catch (e) {
    if (L.isQuit(e)) throw e;
    // Only journal-policy errors may carry guidance; unexpected exceptions
    // are not diagnostics (and Ed.errorText would also log them).
    return Ed.userErrorInFrame(frame, `Journal ${j.date}: ${e instanceof L.SchemeError && e.kind === 'user-error' ? e.message : 'Could not save this journal entry'}`);
  } finally { b.saving = false; }
}

function heldDraft(b: EdBuffer | undefined, id: string, title: string, body: string, revision: number) {
  if (!Number.isSafeInteger(revision)) return signal('user-error', 'Brain did not return the note revision');
  if (!b) return noteBuffer(title, body, id, revision);
  if (!Ed.lifecycleDirty(b) && !b.saving) {
    if (b.text !== body) { b.text = body; b.pt = Math.min(b.pt, b.rope.length); Ed.clearUndo(b); Ed.markSaved(b); }
    const note = b.brainNote!;
    note.title = title; note.body = body; note.revision = revision;
    delete note.unconfirmed; // This read is the one a lost write waited for.
  }
  return b;
}

async function prepareNoteDraft(n: BrainNode, legacy = false): Promise<() => EdBuffer> {
  if (n.props && Object.hasOwn(n.props, 'journal')) {
    const j = n.props.journal;
    if (!isObj(j) || !journalDay(j.date)) return signal('user-error', 'Brain returned an invalid journal date');
    return prepareJournal(n, n.id, j.date, journalClient(legacy ? 'daemon' : undefined), L.get('journal-hiding-tag'));
  }
  return () => {
    const existing = draft(n.id);
    if (existing?.brainNote?.journal) return signal('user-error', 'Brain no longer identifies this note as a journal entry');
    const b = heldDraft(existing, n.id, n.title, n.body ?? '', n.revision);
    Ed.setWindowBuffer(b); return b;
  };
}

async function openNoteLocation(hit: NotesLocation, id: string, served: boolean, active?: () => boolean): Promise<EdBuffer | false> {
  const b = 'buffer' in hit ? hit.buffer : served ? await Ed.sync.visit(hit.path, false, false, { existingOnly: true }) :
    await Ed.openLocalFile(hit.path, false, undefined, false, undefined, false, { existingOnly: true });
  if (active && !active()) return false;
  const pos = b && Ed.bufferLive(b) && !!(b.excerpt?.source ?? b).shared === served ? Notes.idPosition(b, id) : -1;
  if (!b || pos < 0) return signal('user-error', `Note index no longer identifies "${id}" in ${b && b.file || 'its source'}`);
  Ed.setWindowBuffer(b); b.pt = pos;
  if (b.file) H.visited?.(b, b.file, false, true);
  if (pos) { Markdown.reveal(b, pos); E.recenter = 'center'; }
  return b;
}

function projectedSource(n: BrainNode): string | null {
  const src = n.kind === 'note' && Array.isArray(n.props?.sources) ? n.props.sources[0] : null;
  return typeof src === 'string' && src ? src : null;
}

/* Never create a missing projection, even one removed after Brain named it: visit only an existing file,
   and leave showing it to a command that is still current. */
async function visitProjection(n: BrainNode, src: string, active?: () => boolean): Promise<EdBuffer | false> {
  const visit = attached() ? Ed.sync.visit(Ed.servedName(src), false, false, { existingOnly: true })
    : Ed.openLocalFile(src, false, undefined, false, undefined, false, { existingOnly: true });
  let failure: unknown = null;
  const b = await Promise.resolve(visit).catch(e => { if (L.isQuit(e)) throw e; failure = e; return null; });
  if (active && !active()) return false;
  // Only a missing file is "not there"; any other failure is reported as it is.
  if (failure && (failure as { code?: string }).code !== 'no_buffer' && !/: no file at indexed location$/.test(Ed.errorText(failure))) throw failure;
  return b instanceof Ed.Buffer ? b : signal('user-error', `brain has the note "${oneLine(n.title)}" in ${src}, and that file is not there`);
}
function showProjection(b: EdBuffer, n: BrainNode) {
  Ed.setWindowBuffer(b);
  const notice = Ed.fileNotice(b); if (notice) Ed.message(notice);
  Notes.gotoId(b, noteId(n));
  return b;
}

async function prepareNode(n: BrainNode, legacy: boolean): Promise<() => EdBuffer> {
  if (heldNote(n)) return prepareNoteDraft(n, legacy);
  return () => {
    const b = Ed.getBufferCreate(`*brain: ${oneLine(n.title) || n.id}*`);
    show(b, recordText(n), { ref: n.id }); b.pt = 0;
    Ed.setWindowBuffer(b); return b;
  };
}

/* Local Markdown IDs prefer the files of this session, then the graph, then a local copy in an attached frame. */
async function open(ref: string, active?: () => boolean): Promise<EdBuffer | false> {
  const id = ref.startsWith(`${NOTE_SCHEME}:`) ? ref.slice(NOTE_SCHEME.length + 1) : null;
  if (id !== null) {
    active ??= brainTarget().active;
    const served = Notes.serverFiles();
    const hit = await Notes.findId(id);
    if (active && !active()) return false;
    if (hit) return openNoteLocation(hit, id, served, active);
    if (!hasBrain()) return signal('user-error', `Cannot find Markdown note ID "${id}"`);
  }
  const result = await nodeForOpen(ref).catch(async error => {
    if (id === null || !attached()) throw error;
    const local = await Notes.findId(id, true);
    if (!local) throw error;
    if (active && !active()) return null;
    const b = await openNoteLocation(local, id, false, active);
    if (b) Ed.message(`${Ed.errorText(error)}: following the ID in ${Ed.fileLabel(b.file ?? b.name)}`);
    return b || null;
  });
  if (!result || result instanceof Ed.Buffer) return result || false;
  const { n, legacy } = result;
  if (active && !active()) return false;
  const src = projectedSource(n);
  if (!src) {
    const display = await prepareNode(n, legacy);
    return active && !active() ? false : display();
  }
  const b = await visitProjection(n, src, active);
  return b && showProjection(b, n);
}

/* ---------- the commands ---------- */
const refOf = (x: SchemeValue) => (typeof x === 'string' && x.trim() ? x.trim() : null);
const titleOf = (x: SchemeValue) => { const t = typeof x === 'string' ? x.trim() : ''; if (!t) signal('user-error', 'No title'); return t; };
/* An unhidden, read-only entry opened with a private preference cannot authorize an open copy. */
const copyTags = (j: BrainJournalDraft) => j.requiredTags.length || j.tag === false ? j.requiredTags : [j.tag];
function inheritedPrivacy(j: BrainJournalDraft) {
  const tags = copyTags(j);
  return tags.length ? `inherits hiding tags ${tags.join(', ')}` : 'inherits no hiding tags (open journal)';
}

/* The errors of copies refused before anything was sent: nothing was created, so the copy may be sent again. */
const copyRefusals = new WeakSet<object>();
/* The writer, not the editor's current preference, must recognize every original hiding tag.
   Never retry journal text on a fallback transport; errors can quote the submitted fields. */
async function copyFromJournal(j: BrainJournalDraft, kind: 'task' | 'note', fields: Record<string, unknown>): Promise<string> {
  const required = copyTags(j), client = journalClient(j.route);
  const noClearance = () => { const e = new L.SchemeError('user-error', `Journal ${j.date}: could not verify destination hiding tags; nothing was created.`, []); copyRefusals.add(e); throw e; };
  if (client.key !== 'daemon' && required.length) {
    const hiding = await journalHiding(client).catch(() => null);
    if (!hiding || !required.every(t => Object.hasOwn(hiding, t))) return noClearance();
  }
  const r = await client.copy(kind, fields, required);
  if (r.error?.condition === 'brain-copy-clearance') return noClearance();
  const unconfirmed = `Journal ${j.date}: the new ${kind} or its hiding tags could not be confirmed; it may be open. Check Brain before retrying.`;
  if (r.error?.condition === 'brain-copy-unconfirmed') return signal('user-error', unconfirmed);
  if (r.error) return signal('user-error', `Journal ${j.date}: could not confirm ${kind} creation; check Brain before retrying.`);
  const receipt = r.value;
  if (!noteReceipt(receipt, null, 0) || !journalUuid.test(receipt.id)) return signal('user-error', unconfirmed);
  let record: unknown = receipt;
  if (!Object.hasOwn(receipt, 'tags') && client.key !== 'daemon') {
    record = await client.call('brain-node', receipt.id).catch(() => null);
    if (!isObj(record) || record.id !== receipt.id || record.revision !== receipt.revision || record.kind !== kind ||
      record.title !== fields.title || (fields.body !== undefined && record.body !== fields.body))
      return signal('user-error', unconfirmed);
  }
  const tags = isObj(record) && record.tags;
  if (!Array.isArray(tags) || !tags.every(t => typeof t === 'string') || !required.every(t => tags.includes(t)))
    return signal('user-error', unconfirmed);
  return receipt.id;
}

async function readJournalLink(j: BrainJournalDraft): Promise<[string | false, string]> {
  const { active } = brainTarget(), client = journalClient(j.route);
  const title = titleOf(await Ed.readMini(`Node title (RET searches; a new note copies the selection and ${inheritedPrivacy(j)}): `,
    '', null, { history: [] }));
  if (!active()) return signal('quit', 'The journal selection changed');
  if (/^task:(?:\d{8}-\d{6}|\d+)$/.test(title)) return [title, title];
  const result = await client.call('brain-titles', { q: title, limit: LIMIT });
  const row = named(titleRows(result), title);
  return row ? [row.id, row.title] : [false, title];
}
L.D('%brain-note-draft', 'TITLE', 'A new, empty held-note draft titled TITLE that Brain creates on its first save (internal).', ([title]: SchemeValue[]) => {
  requireBrain();
  return noteBuffer(titleOf(title), '', null, 0);
});
L.D('%brain-show-current', 'DRAFT TEXT', 'Show TEXT, what Brain has now for the held note or task text DRAFT, read-only in another window (internal).', ([d, text]: SchemeValue[]) => {
  const b = Ed.toBuffer(d);
  if (!b.brainBody && (!b.brainNote || b.brainNote.journal)) return signal('wrong-type-argument', 'Expected a held-note or task-text draft', d);
  showNoteConflict(b, L.S.str(text));
  return false;
});
/* What Scheme's node commands ask of the host: opening, the note at point, and the journal's own route. */
async function openOrCapture([ref, title]: SchemeValue[]): Promise<SchemeValue> {
  const r = refOf(ref);
  if (r) { await open(r, brainTarget().active); return false; }
  const frame = E.frame ?? E.implicit, nd = await Notes.createNote(titleOf(title));
  return Ed.withCommandFrame(frame, () => {
    Ed.setWindowBuffer(nd.buffer); nd.buffer.pt = Math.min(nd.cursor, nd.buffer.rope.length);
    if (nd.buffer.file) H.visited?.(nd.buffer, nd.buffer.file, false, true);
    Ed.message(`New note ${nd.file}`); return false;
  });
}
const openProc = L.D<SchemeProcedure>('%brain-open', 'REF TITLE', 'Open the node REF: a projected note as its file, a held note as editable Markdown, anything else as a record. With REF #f, capture and visit a Markdown note titled TITLE (internal).', openOrCapture);
openProc.gen = function* (args) {
  if (!L.S.canSuspendHere()) return openOrCapture(args) as unknown as SchemeValue; // tail result awaited by the command loop
  return (yield new L.S.Block(openOrCapture(args), 'the Brain node')) as SchemeValue;
};
Ed.blockingEditorPrimitive('%brain-journal-read-link', '', 'In a journal draft, read a title for a link through the journal route as #(REF TITLE); elsewhere #f (internal).', async () => {
  const j = Notes.journalSource(cur());
  return j ? readJournalLink(j) : false;
});
Ed.blockingEditorPrimitive('%brain-journal-link-target', 'REF TITLE DESCRIPTION', 'In a journal draft, the #(ID TITLE) a link names, a new held note for TITLE when REF is #f; elsewhere #f (internal).',
  async ([ref, title, desc]) => {
    const j = Notes.journalSource(cur()), r = refOf(ref);
    if (!j) return false;
    if (r) { const n = await node(r, () => journalClient(j.route).call('brain-node', r)); return [n.id, n.title]; }
    const name = titleOf(title);
    return [await copyFromJournal(j, 'note', { title: name, body: typeof desc === 'string' ? desc : '' }), name];
  });
L.D('%brain-note-ref', '', 'The Brain reference of the note at point, or #f (internal).', () => noteRefAt(cur()) ?? false);
L.D('%brain-show', 'BUFFER TEXT', 'Show TEXT in BUFFER, read-only in brain-mode (internal).', ([b, text]: SchemeValue[]) => { show(Ed.toBuffer(b), L.S.str(text), null); return false; });
L.D('%brain-side-window', 'BUFFER', 'Show BUFFER in a new window on the right that q closes, keeping the selection (internal).', ([b]: SchemeValue[]) => {
  const sel = E.sel!, w = Ed.splitWindow(sel, 'right'); w.popup = true;
  Ed.setWindowBuffer(Ed.toBuffer(b), w); Ed.selectWindow(sel); return false;
});
function linkOnLine(b: EdBuffer) {
  const at = Markdown.linkAt(b, b.pt);
  if (at) return at;
  const r = b.rope, ls = bol(r, b.pt), line = r.slice(ls, eol(r, b.pt));
  for (const m of line.matchAll(/\[|https?:\/\//g)) {
    const link = Markdown.linkAt(b, ls + m.index);
    if (link) return link;
  }
  return null;
}
L.D('%brain-line-link', '', 'The target of the link at point, or of the first link on the line, or #f (internal).', () => linkOnLine(cur())?.target ?? false);
L.D('%brain-select-beside', 'BUFFER', 'Select a window not showing BUFFER, preferring one that is not a popup (internal).', ([b]: SchemeValue[]) => {
  const ws = Ed.windowList().filter(w => w.buffer !== b), w = ws.find(x => !x.popup) || ws[0];
  if (w) Ed.selectWindow(w);
  return false;
});
L.D('%brain-command-level?', '', '#t outside a minibuffer and a recursive edit (internal).', () => !(E.depth > 0 || E.mini));

/* ---------- tasks ---------- */
/* A task as Brain answered it, and where: SECTION is overdue, dated or next on the week (WHY is due or
   scheduled, DAY its day), list on the open tasks. A change goes only to a task a line shows, against its revision. */
interface AgendaRow { task: BrainTask; section: string; why: string | null; day: string | null }
/* A line of the agenda: its text, the spans of it that have a face (start, end, face) and the row it shows. */
interface AgendaLine { text: string; spans: [number, number, number][]; row?: AgendaRow }
type AgendaView = 'week' | 'list';
/* STALE: brain changed but the view could not be read again, or a change's answer was lost. ASKED identifies the
   query in `fills`. FROM and MORE: the day the week starts and whether the list has more than it shows. */
interface Agenda { view: AgendaView; lines: AgendaLine[]; rows: AgendaRow[]; from: string; more: boolean; stale: boolean; asked: number; legacy?: boolean }
interface AgendaRows { rows: AgendaRow[]; more: boolean; from: SchemeValue; legacy?: boolean }
// #f means the agenda created this popup. A rebind (even away and back) ends the return entry.
const agendaReturns = new WeakMap<object, SchemeValue>();
function brainTarget() {
  const frame = E.frame ?? E.implicit, tab = frame.tab, w = frame.sel!, b = w.buffer, generation = Ed.inputGeneration();
  return { w, active: () => generation === Ed.inputGeneration() && frame === (E.frame ?? E.implicit) &&
    tab === frame.tab && frame.sel === w && E.sel === w && w.buffer === b };
}
let fills = 0, explicitFills = 0;
interface AgendaLex { ver: number; from: number; to: number; cls: Uint8Array; names: string[] }
const AGENDA = '*Agenda*';
const agendaData = () => Ed.getBuffer(AGENDA)?.agenda as Agenda | undefined;
const DAYS = 7;
/* brain's largest page, and the most rows Scheme is given; each of their texts is cut at TEXT. */
const PAGE = 200, MOST = 2000, TEXT = 1024;

/* A task brain holds with no title is a task still: it is shown, with none. */
function tasksOf(x: unknown): BrainTask[] {
  return (Array.isArray(x) ? x : []).filter((t): t is BrainTask => isObj(t) && typeof t.id === 'string' && typeof t.revision === 'number')
    .map(t => ({ ...t, title: typeof t.title === 'string' ? t.title : '', tags: tagsOf(t.tags), props: isObj(t.props) ? t.props : {} }));
}
const taskOf = (x: unknown): BrainTask => { const t = tasksOf([x])[0]; if (!t) signal('user-error', 'brain answered with something that is not a task'); return t; };
const prop = (t: BrainTask, k: string) => { const v = t.props[k]; return typeof v === 'string' ? oneLine(v) : ''; };
const refOfTask = (t: BrainTask) => {
  const n = typeof t.number === 'string' ? oneLine(t.number) : t.number;
  return typeof n === 'number' || (typeof n === 'string' && n) ? `task:${n}` : 'task';
};
/* A task as Scheme sees it: #(REF TITLE STATE PRIORITY TAGS TRUST BY DUE SCHEDULED), texts on one line or #f. */
const cut = (x: unknown) => (typeof x === 'string' ? oneLine(x.slice(0, TEXT)) : false);
const taskData = (t: BrainTask): SchemeValue => [refOfTask(t), cut(t.title), cut(t.props.state), cut(t.props.priority),
  L.listOf(t.tags.slice(0, 64).map(cut)), cut(t.trust), cut(t.created_by_title), cut(t.props.due), cut(t.props.scheduled)];

/* The week from today: what is overdue, each day's tasks, then the next actions with no date. */
async function weekView(): Promise<AgendaRows> {
  const todayFields = L.call('decode-wall-time', [L.call('current-time'), intern('local')]);
  const from = L.S.str(L.call('notes--day-string', [todayFields]));
  const r = await reply('brain-agenda', { from, days: DAYS }), a = replyValue(r);
  if (!isObj(a) || !Array.isArray(a.overdue) || !Array.isArray(a.dated) || !Array.isArray(a.next))
    return signal('user-error', 'Brain did not return an agenda.');
  const text = (x: unknown) => (typeof x === 'string' ? x : null);
  const rows: AgendaRow[] = tasksOf(a.overdue).map(t => ({ task: t, section: 'overdue', why: text(t.why), day: text(t.day) }));
  for (const d of a.dated) if (isObj(d) && typeof d.date === 'string') for (const t of tasksOf(d.tasks)) rows.push({ task: t, section: 'dated', why: text(t.why), day: d.date });
  for (const t of tasksOf(a.next)) rows.push({ task: t, section: 'next', why: null, day: null });
  return { rows: rows.slice(0, MOST), more: rows.length > MOST, from: todayFields, legacy: r.legacy };
}
/* Use one reader for the entire paginated view. In particular a CLI failure on a later
   page must not fall back to an attached owner's credentials. */
async function listView(): Promise<AgendaRows> {
  const program = L.get('brain-program');
  const direct = useCli() && H.brainTaskPages
    ? H.brainTaskPages(typeof program === 'string' ? [program] : program === false ? ['brain'] : L.arr(program))
    : undefined;
  const read = async (limit: number, offset: number): Promise<BrainReply> => {
    const fields = { state: 'open', limit, offset };
    if (direct) return { value: await direct(limit, offset) };
    if (!offset) return reply('brain-tasks', fields);
    if (first.legacy) return legacyReply('brain-tasks', fields);
    if (!useCli() || L.get('brain-program') !== program)
      return signal('user-error', 'The Brain program changed while reading open tasks');
    const result = await cliReply('brain-tasks', null, fields);
    if (L.get('brain-program') !== program)
      return signal('user-error', 'The Brain program changed while reading open tasks');
    return result;
  };
  const first = await read(PAGE, 0);
  if (!direct && !first.legacy && L.get('brain-program') !== program)
    return signal('user-error', 'The Brain program changed while reading open tasks');
  const rows = (r: BrainReply) => {
    const v = replyValue(r);
    if (!isObj(v) || !Array.isArray(v.tasks)) return signal('user-error', 'Brain did not return a task list.');
    return v.tasks as unknown[];
  };
  const page = rows(first), all = tasksOf(page);
  let more = page.length >= PAGE;
  const seen = more ? new Set(all.map(t => t.id)) : null;
  for (let offset = PAGE; more && offset < MOST; offset += PAGE) {
    const next = rows(await read(PAGE, offset));
    const tasks = tasksOf(next);
    // If tasks were inserted ahead of the offset while reading, show each task only once.
    for (const t of tasks) if (!seen!.has(t.id)) { all.push(t); seen!.add(t.id); }
    more = next.length >= PAGE;
  }
  if (more) more = rows(await read(1, MOST)).length > 0;
  return { rows: all.slice(0, MOST).map(t => ({ task: t, section: 'list', why: null, day: null })), more: more || all.length > MOST, from: false, legacy: first.legacy };
}

/* The faces of an agenda buffer, which Scheme names without their ba- prefix. */
const AF = ['', 'ba-title', 'ba-head', 'ba-today', 'ba-ref', 'ba-label', 'ba-over', 'ba-time', 'ba-state', 'ba-pri', 'ba-tags', 'ba-dim'];
const faceOf = new Map(AF.map((n, i) => [intern(n.slice(3)) as SchemeValue, i]));
/* A line Scheme laid out, #(TEXT SPANS) with SPANS a list of START END FACE; anything else is refused. */
function checked(l: SchemeValue, who: string): AgendaLine {
  const bad = (): never => signal('wrong-type-argument', `${who} gave lines that are not an agenda`);
  const [text, spans] = Array.isArray(l) && l.length === 2 ? l : [];
  if (typeof text !== 'string' || text.length > 4 * TEXT || text.includes('\n') || !L.isList(spans)) return bad();
  const flat = L.arr(spans), out: [number, number, number][] = [];
  if (flat.length > 3 * 32) return bad();
  for (let k = 0; k < flat.length; k += 3) {
    const from = flat[k], to = flat[k + 1], f = faceOf.get(flat[k + 2]);
    if (!(Number.isInteger(from) && Number.isInteger(to) && 0 <= (from as number) && from! <= to! && (to as number) <= text.length && f)) return bad();
    out.push([from as number, to as number, f]);
  }
  return { text, spans: out };
}
/* The lines brain-agenda-task-line laid out, by what each shows, while it is the same procedure: an agenda read
   again lays out only the rows that changed. */
let kept = { by: undefined as SchemeValue, lines: new Map<string, AgendaLine>() };
/* Scheme's lines for READ: #(LINES TODAY), each line a heading or the index of the row it shows, and TODAY the
   line to start on or #f. Anything else is refused. */
function layout(view: AgendaView, read: AgendaRows, from: string) {
  const bad = (): never => signal('wrong-type-argument', 'brain-agenda-layout gave lines that are not an agenda');
  const rows = read.rows.map(r => [r.section === 'list' ? false : intern(r.section), r.why ?? false, r.day ?? false, taskData(r.task)]);
  const out = L.call('brain-agenda-layout', [intern(view), read.from, DAYS, rows, read.more]);
  const [ls, today] = Array.isArray(out) ? out : [];
  if (!Array.isArray(ls) || ls.length > 2 * read.rows.length + 64 || !(today === false || Number.isInteger(today) && (today as number) < ls.length)) return bad();
  const by = L.get('brain-agenda-task-line'), was = kept.by === by ? kept.lines : new Map<string, AgendaLine>(), now = new Map<string, AgendaLine>();
  const lines = ls.map((l): AgendaLine => {
    if (!Number.isInteger(l)) return checked(l, 'brain-agenda-layout');
    const r = read.rows[l as number] ?? bad(), t = r.task;
    const key = JSON.stringify([from, r.section, r.why, r.day, refOfTask(t), t.title, t.props.state, t.props.priority, t.tags, t.trust, t.created_by_title, t.props.due, t.props.scheduled]);
    const line = now.get(key) ?? was.get(key) ?? checked(L.call('brain-agenda-task-line', [read.from, ...rows[l as number]]), 'brain-agenda-task-line');
    now.set(key, line);
    return { ...line, row: r };
  });
  kept = { by, lines: now };
  return { lines, today: today === false ? -1 : today as number };
}
const placed = (r: AgendaRow) => `${r.task.id} ${r.section} ${r.why} ${r.day}`;
/* The line of LINES nearest WAS that shows ROW where it was, else the same task elsewhere, else WAS itself. */
function anchored(lines: AgendaLine[], was: number, row: AgendaRow | undefined) {
  const nearest = (test: (r: AgendaRow) => boolean) =>
    lines.reduce((best, l, i) => (l.row && test(l.row) && (best < 0 || Math.abs(i - was) < Math.abs(best - was)) ? i : best), -1);
  const at = row ? [nearest(r => placed(r) === placed(row)), nearest(r => r.task.id === row.task.id)].find(i => i >= 0) : undefined;
  return at ?? Math.min(was, lines.length - 1);
}
/* Ask brain and write VIEW into the agenda buffer. brain is asked first, so a brain that cannot answer leaves
   the buffer as it was. With KEEP point stays on its task where the new view has it, else on its line; without,
   it goes to today's line, or the first task. */
async function fillAgenda(view: AgendaView, keep: boolean, polling?: { buffer: EdBuffer; agenda: Agenda }, active?: () => boolean) {
  const mine = polling ? fills : ++fills;
  if (!polling) explicitFills++;
  let read: AgendaRows;
  try { read = view === 'list' ? await listView() : await weekView(); }
  catch (e) { if (agendaData()?.view === view) agendaData()!.stale = true; if (active && !active()) return null; throw e; }
  finally { if (!polling) explicitFills--; }
  if (active && !active()) return null;
  const from = read.from === false ? '' : L.S.str(L.call('notes--day-string', [read.from]));
  if (polling) {
    const { buffer, agenda } = polling;
    if (agendaShown() !== buffer || buffer.agenda !== agenda || mine !== fills) return buffer;
    if (!agenda.stale && read.legacy === agenda.legacy && agenda.from === from && agenda.more === read.more &&
        agenda.rows.length === read.rows.length && read.rows.every((r, i) => placed(r) === placed(agenda.rows[i]) && r.task.revision === agenda.rows[i].task.revision)) return buffer;
  }
  const b = Ed.getBufferCreate(AGENDA), old = b.mode === 'brain-agenda-mode' ? b.agenda as Agenda | undefined : undefined;
  /* The agenda can be asked for again while brain answers (it follows brain, below): an answer to an earlier
     question than the one the buffer shows is not written over it. */
  if (old && mine < old.asked) return b;
  let laid: ReturnType<typeof layout>;
  /* Lines Scheme would not lay out leave the old ones, of revisions brain may have moved on from. */
  try { laid = layout(view, read, from); } catch (e) { if (old) old.stale = true; throw e; }
  const { lines, today } = laid;
  const ws = Ed.windowList().filter(w => w.buffer === b && w !== E.sel);
  const was = (pt: number) => { const n = lineNoB(b, pt) - 1; return [n, old!.lines[n]?.row] as const; };
  const marks = keep && old ? [was(b.pt), ...ws.map(w => was(w.pt))] : null;
  if (b.mode !== 'brain-agenda-mode') Ed.switchMajorMode(b, 'brain-agenda-mode');
  b.readOnly = true; b.evilState = 'motion';
  b.text = lines.map(l => l.text).join('\n') + '\n';
  b.agenda = { view, lines, rows: read.rows, from, more: read.more, stale: false, asked: mine, legacy: read.legacy };
  b.modified = false; Ed.clearUndo(b);
  const first = today >= 0 ? today : Math.max(0, lines.findIndex(l => l.row));
  const at = (i: number) => (marks ? lineStartB(b, anchored(lines, ...marks[i]) + 1) : lineStartB(b, first + 1));
  /* Each window keeps a point of its own, on its own row: a task can be on two days. */
  b.pt = at(0);
  ws.forEach((w, i) => { w.pt = at(i + 1); });
  if (E.sel?.buffer === b) E.sel.pt = b.pt;
  /* The same text can have other faces: what a title said can now be a field. */
  b._balx = undefined;
  return b;
}
async function showAgenda(view: AgendaView | undefined) {
  const { w: sel, active } = brainTarget();
  if (!view) view = await Ed.callWithEditorIO(intern('brain-agenda-read-view'), []) === intern('list') ? 'list' : 'week';
  if (!active()) return;
  /* For an explicitly legacy frame, place the feed before the first query. Auto-fallback places it in
     postCommand and refreshes once to catch any intervening change. */
  if (!useCli()) await watch(true);
  if (!active()) return;
  const b = await fillAgenda(view, false, undefined, active);
  if (!b || !active()) return;
  const shown = sel.buffer === b ? sel : Ed.windowFor(b);
  if (shown) { Ed.selectWindow(shown); schedulePoll(); return; }
  const reuse = !!sel.parent && sel.popup && !sel.dedicated;
  const displacing = reuse || (!!sel.parent && Ed.windowList().some(w => w !== sel && !w.dedicated));
  const saved = (reuse ? agendaReturns.get(sel.displayBinding) : undefined) ??
    (displacing ? L.call('%window-configuration-save') : false);
  if (reuse) Ed.setWindowBuffer(b, sel);
  const w = reuse ? sel : Ed.popToBuffer(b, true);
  agendaReturns.set(w.displayBinding, saved);
  schedulePoll();
}
/* The agenda that is shown, asked for again: #f, or why it still shows what it did. Its lines are then of
   revisions brain has moved on from, and a change made from one would be made twice (a task that repeats,
   closed again, moves on again), so the agenda takes no change until it is asked for again. */
async function refreshAgenda(): Promise<string | false> {
  const b = agendaShown();
  if (!b) { if (agendaData()) agendaData()!.stale = true; return false; }
  try { await fillAgenda((b.agenda as Agenda).view, true); Ed.scheduleRender(); return false; }
  catch (e) { return Ed.errorText(e); }
}
/* The agenda read again after an add or a change: #f, or why not; only #t for a copy from a journal, whose
   errors may quote it. */
async function refreshed(privateCopy: boolean): Promise<SchemeValue> {
  const failed = await refreshAgenda();
  return privateCopy && failed !== false ? true : failed;
}
/* Attached legacy readers use task notifications. Local readers poll the same visible
   agenda, serially, and leave the window and minibuffer alone. */
const LIVE_MS = 300;
const POLL_MS = 5000;
/* WATCHING: what edwind was last told. DEAF: it could not follow, and is not asked again on this connection. */
let watching = false, deaf = false, listening = false, liveTimer: ReturnType<typeof setTimeout> | undefined;
let asking = false, again = false, liveFailed = false;
let pollTimer: ReturnType<typeof setTimeout> | undefined;
let polling = false;
const agendaShown = () => { const b = Ed.getBuffer(AGENDA); return b && b.mode === 'brain-agenda-mode' && b.agenda && Ed.windowFor(b) ? b : null; };
function schedulePoll() {
  const b = agendaShown();
  if (!b || (b.agenda as Agenda).legacy) { clearTimeout(pollTimer); pollTimer = undefined; return; }
  if (!polling && pollTimer === undefined) pollTimer = setTimeout(() => {
    pollTimer = undefined;
    void poll();
  }, POLL_MS);
}
async function poll() {
  const buffer = agendaShown(), agenda = buffer?.agenda as Agenda | undefined;
  if (!buffer || !agenda || agenda.legacy) return;
  if (explicitFills) { schedulePoll(); return; }
  polling = true;
  try {
    await fillAgenda(agenda.view, true, { buffer, agenda });
    if (buffer.agenda !== agenda) Ed.scheduleRender();
  } catch (e) {
    if (agendaShown() !== buffer || buffer.agenda !== agenda) return;
    if (!agenda.stale) Ed.message(`The agenda could not refresh (r asks again): ${Ed.errorText(e)}`);
    agenda.stale = true;
  } finally { polling = false; schedulePoll(); }
}
async function live() {
  if (asking) { again = true; return; }
  asking = true;
  try {
    do {
      again = false;
      const b = agendaShown();
      if (!b || !(b.agenda as Agenda).legacy) break;
      try { await fillAgenda((b.agenda as Agenda).view, true); liveFailed = false; }
      catch (e) {
        if (b.agenda) (b.agenda as Agenda).stale = true;
        if (!liveFailed) { liveFailed = true; Ed.message(`The agenda could not follow a change in brain (r asks again): ${Ed.errorText(e)}`); }
      }
      Ed.scheduleRender();
    } while (again);
  } finally { asking = false; }
}
function soon() { clearTimeout(liveTimer); liveTimer = setTimeout(() => { void live(); }, LIVE_MS); }
/* Tell edwind whether this frame watches the tasks. True when it now follows them for it. */
async function watch(on: boolean): Promise<boolean> {
  if (on === watching || !attached() || (on && deaf)) return false;
  if (!listening) {
    listening = true;
    Ed.sync.on('tasks', soon);
    /* A connection is a new client to edwind, which does not follow for it yet: it is asked again, and so is
       the agenda, for what changed while there was none. */
    Ed.sync.on('state', state => {
      watching = false;
      if (state !== 'online') return;
      deaf = false;
      if ((agendaShown()?.agenda as Agenda | undefined)?.legacy) void watch(true).then(soon);
    });
  }
  watching = on;
  const r = await Ed.sync.call({ cmd: 'brain-tasks-follow', args: [on] });
  if (on && r.error) { deaf = true; watching = false; }
  return on && !r.error;
}
{
  const prev = H.postCommand;
  H.postCommand = (def, b, failed) => {
    if (prev) prev(def, b, failed);
    schedulePoll();
    const shown = !!(agendaShown()?.agenda as Agenda | undefined)?.legacy;
    if (shown === watching) return;
    /* Shown some other way than asked for: what changed before edwind followed is not in it. */
    if (shown) void watch(true).then(follows => { if (follows) soon(); }); else void watch(false);
  };
}
const prevLexSeg = H.lexSeg;
H.lexSeg = (b, from, to, seg, budget) => {
  if (b.mode !== 'brain-agenda-mode' || !b.agenda) return prevLexSeg ? prevLexSeg(b, from, to, seg, budget) : null;
  const c = b._balx as AgendaLex | undefined;
  if (c && c.ver === b.ver && c.from === from && c.to === to) return c;
  const lines = (b.agenda as Agenda).lines, text = seg as string, cls = new Uint8Array(text.length);
  /* The segment starts at FROM, which need not start a line: OFF is where its first line starts, from FROM. */
  let n = lineNoB(b, from) - 1, off = lineStartB(b, n + 1) - from;
  for (; off < text.length && n < lines.length; n++) {
    for (const [s, e, face] of lines[n].spans) cls.fill(face, Math.max(0, off + s), Math.max(0, Math.min(text.length, off + e)));
    off += lines[n].text.length + 1;
  }
  return b._balx = { ver: b.ver, from, to, cls, names: AF };
};
Ed.host.page.addStyle('brain-css', `
.text .ba-title { font-weight: 700; color: var(--fn); }
.text .ba-head { font-weight: 700; color: var(--fg); }
.text .ba-today { font-weight: 700; color: var(--kw); }
.text .ba-ref { color: var(--dim); }
.text .ba-dim { color: var(--dim); }
.text .ba-label { color: var(--co); }
.text .ba-time { color: var(--co); }
.text .ba-over { color: var(--rb1); font-weight: 600; }
.text .ba-state { color: var(--rb1); font-weight: 700; }
.text .ba-pri { color: var(--kw); font-weight: 600; }
.text .ba-tags { color: var(--dim); background: rgb(127 127 127 / 0.12); border-radius: 3px; }
`);

const agendaOf = (b: EdBuffer) => { if (b.mode !== 'brain-agenda-mode' || !b.agenda) signal('user-error', 'Not in the agenda'); return b.agenda as Agenda; };
/* A row the agenda showed, for Scheme to hand back: the task as that line showed it, at its revision. */
class TaskRow implements SchemeForeign {
  readonly row: AgendaRow;
  constructor(row: AgendaRow) { this.row = row; }
  __print() { return '#<brain-task-row>'; }
}
/* The row X names: a TaskRow, the line of the agenda that shows the task whose id is X, or the line at point. */
/* The row the agenda shows for the task ID, if it shows one. */
function agendaRowOf(id: string) {
  const b = Ed.getBuffer(AGENDA);
  return b?.mode === 'brain-agenda-mode' ? (b.agenda as Agenda | undefined)?.lines.find(l => l.row?.task.id === id)?.row : undefined;
}
function rowFor(x: SchemeValue): TaskRow {
  if (x instanceof TaskRow) return x;
  if (typeof x === 'string' && x) {
    const row = agendaRowOf(x);
    return row ? new TaskRow(row) : signal('user-error', 'The agenda does not show that task any more');
  }
  const b = cur(), l = agendaOf(b).lines[lineNoB(b, b.pt) - 1];
  return l?.row ? new TaskRow(l.row) : signal('user-error', 'No task on this line');
}
/* The task X names, while the agenda shows it as brain has it. */
function shownRow(x: SchemeValue) {
  const t = rowFor(x);
  if (agendaData()?.stale !== false) signal('user-error', 'The agenda does not show the last change: r asks brain again');
  return t.row;
}
L.D('%brain-agenda-row', '&optional TASK', 'The row of the agenda that shows TASK, a task id, or the one at point (internal).', ([x]: SchemeValue[]) =>
  rowFor(L.absent(x) ? false : x) as unknown as SchemeValue);
L.D('%brain-task-row-data', 'ROW', 'The task ROW showed, as the agenda layout has it (internal).', ([x]: SchemeValue[]) =>
  (x instanceof TaskRow ? taskData(x.row.task) : signal('wrong-type-argument', 'Expected a Brain task row', x)));
const brief = (x: unknown) => { const t = oneLine(typeof x === 'string' ? x : x === null || x === undefined ? 'nothing' : JSON.stringify(x)); return t.length > 60 ? t.slice(0, 60) + '…' : t; };
/* What brain's answer V to a change says it replaced: '' when nothing had changed since. */
function replacedText(v: unknown) {
  const clashes = (isObj(v) && Array.isArray(v.clashes) ? v.clashes : []).filter(isObj);
  return clashes.length ? `; replaced what had changed since: ${clashes.map(c => `${brief(c.field)} was ${brief(c.was)}`).join(', ')}` : '';
}
/* The fields of a change as Scheme gives them, an alist: a text for each field, #f to clear one that can be
   cleared, a list of tags for add_tags and remove_tags. With ADD, those of a new task: texts, its title not
   empty, and a list of tags for tags. */
const CLEARED = ['priority', 'due', 'scheduled', 'recur', 'waiting_on'];
function changeFields(x: SchemeValue, add = false) {
  const out: Record<string, unknown> = {}, bad = (): never => signal('wrong-type-argument', `Expected the fields of a ${add ? 'new task' : 'task change'}`, x);
  const word = (t: SchemeValue) => (typeof t === 'string' && t.length && t.length <= 64 && !/[\s,]/.test(t) ? t : bad());
  const text = (k: string, v: SchemeValue, most: number) => (typeof v === 'string' && v.length <= most ? v : v === false && !add && (k === 'body' || CLEARED.includes(k)) ? null : bad());
  for (const p of L.arr(x)) {
    if (!(p instanceof L.Pair) || typeof p.car !== 'string' || Object.hasOwn(out, p.car)) return bad();
    const k = p.car, v = p.cdr;
    if (add ? k === 'tags' : k === 'add_tags' || k === 'remove_tags') { const tags = L.isList(v) ? L.arr(v) : bad(); out[k] = tags.length <= 64 ? tags.map(word) : bad(); }
    else if (k === 'body') out[k] = text(k, v, DRAFT / 2);
    else if (k === 'title' || k === 'state' || CLEARED.includes(k)) out[k] = text(k, v, TEXT);
    else return bad();
  }
  return Object.keys(out).length && (!add || out.title) ? out : bad();
}
/* Tasks with a change unanswered, or answered and the agenda not yet read again. */
const changing = new Set<string>();
/* Send FIELDS for TASK against the revision it showed: the agenda's and the dashboard's changes alike. Another
   change to the task unanswered refuses it; an answer that was lost, or that is not the task, makes the agenda
   stale, and the change is never sent again. The task stays being changed until THEN, given the answer, is done. */
async function changeTask<T>(task: BrainTask, fields: Record<string, unknown>, then: (r: BrainReply) => T | Promise<T>): Promise<T> {
  if (changing.has(task.id)) return signal('user-error', `${refOfTask(task)} is being changed`);
  changing.add(task.id);
  try {
    const r = await reply('brain-task-set', task.id, { ...fields, base_revision: task.revision });
    if (!r.error && !tasksOf([r.value]).length) r.error = { condition: 'brain-unavailable', report: 'Brain did not return the changed task', unknownOutcome: true };
    if (r.error && (failure(r.error, false)[0] as SchemeSym).name === 'unknown') unread();
    return await then(r);
  } finally { changing.delete(task.id); }
}
/* The text of task N in a buffer of its own (b on the dashboard), saved with C-x C-s as saveHeld saves a held
   note, against the revision it was read at. Brain merges a change sent against an older revision, so a text
   Brain has changed since is first looked for, and not overwritten. */
function taskText(n: BrainNode): EdBuffer {
  const b = Ed.freshBuffer(`*Brain body: ${oneLine(n.title)}*`), title = oneLine(n.title);
  Ed.registerBuffer(b);
  Ed.switchMajorMode(b, 'markdown-mode');
  b.text = typeof n.body === 'string' ? n.body : ''; b.pt = 0;
  Ed.clearUndo(b); Ed.markSaved(b);
  const d: Held<string> & { id: string; text: string } = { id: n.id, revision: n.revision, text: b.text };
  const sameText = (x: unknown, y: string) => (typeof x === 'string' ? x.trim() : '') === y.trim();
  b.brainBody = { id: n.id, save: () => saveDraft(b, 'task text', 'brain-task-text-save-outcome', async () => {
    if (d.unconfirmed === undefined && !Ed.lifecycleDirty(b)) return [intern('unchanged'), title, false];
    if (changing.has(d.id)) return signal('user-error', `${title} is being changed`);
    changing.add(d.id);
    try {
      let replaced: string | false = false;
      const outcome = await saveHeld(d, {
        noun: 'task', mine: x => x.kind === 'task', has: (x, lost) => sameText(x.body, lost), now: x => (typeof x.body === 'string' ? x.body : ''),
        async send(body) {
          const r = await reply('brain-node', d.id), x = r.value;
          // Nothing was sent: a read that failed is not a write whose outcome is unknown.
          if (r.error) return { error: { ...r.error, unknownOutcome: false } };
          if (!isObj(x) || x.kind !== 'task' || x.id !== d.id || !validRevision(x.revision) || x.revision < d.revision)
            return { error: { condition: 'brain-refused', report: 'Brain no longer has this task at its revision', unknownOutcome: false } };
          if (x.revision !== d.revision && !sameText(x.body, d.text))
            return { error: { condition: 'brain-note-conflict', report: 'Brain task text changed since it was opened; no write sent', currentBody: typeof x.body === 'string' ? x.body : '' } };
          if (!Ed.bufferLive(b)) return { error: { condition: 'brain-refused', report: 'The task text buffer was closed; nothing sent', unknownOutcome: false } };
          return reply('brain-task-set', d.id, { body, base_revision: d.revision });
        },
        receipt: v => tasksOf([v]).length > 0 && (v as { id?: unknown }).id === d.id,
        saved(body, v, kind) {
          d.revision = v.revision as number; d.text = body;
          const clash = (Array.isArray(v.clashes) ? v.clashes : []).find(c => isObj(c) && c.field === 'body');
          if (clash) replaced = typeof clash.was === 'string' ? clash.was : '';
          // Brain has the buffer's text even when it replaced a change made meanwhile: that text is shown, not kept dirty.
          if (b.text === body) Ed.markSaved(b); else { Ed.invalidateSaved(b); b.modified = true; }
          return [intern(kind), title, replaced];
        },
      }, b.text, false);
      const kind = (outcome[0] as SchemeSym).name;
      if (kind !== 'conflict' && kind !== 'refused' && kind !== 'unavailable' && kind !== 'not-saved') unread();
      return outcome;
    } finally { changing.delete(d.id); }
  }) };
  if (E.booted) Ed.runHookSafely('buffer-list-update-hook', []);
  return b;
}
/* Send FIELDS against the revision ROW showed, unless the agenda is stale, another change to the task is
   unanswered, or a task that repeats changed since. A lost answer makes the agenda stale; nothing is resent.
   Answers #(saved TASK REPLACED REFRESH-ERROR); otherwise brain-task-change-outcome sees #(KIND REPORT) and the
   change fails whatever it does. */
Ed.blockingEditorPrimitive('%brain-task-change', 'ROW FIELDS', 'Change the task ROW showed with FIELDS, an alist (internal).', async ([x, f]) => {
  if (!(x instanceof TaskRow)) return signal('wrong-type-argument', 'Expected a Brain task row', x);
  const fields = changeFields(f), { task } = x.row, ref = refOfTask(task);
  shownRow(task.id);
  const now = rowFor(task.id).row.task;
  if ('state' in fields && now.revision !== task.revision && (prop(task, 'recur') || prop(now, 'recur')))
    return signal('user-error', `${ref} repeats and has changed since it was shown; look at it again`);
  return changeTask(task, fields, async r => {
    if (r.error) {
      const [kind, report] = failure(r.error, false);
      L.call('brain-task-change-outcome', [x, [kind, report]]);
      return signal('user-error', report as string);
    }
    return [intern('saved'), taskData(taskOf(r.value)), replacedText(r.value), await refreshAgenda()] as SchemeValue;
  });
});
Ed.blockingEditorPrimitive('%brain-agenda-show', 'VIEW', 'Show the agenda of the week (week) or every open task (list), or with #f the one brain-agenda-read-view reads (internal).',
  async ([v]) => { await showAgenda(v === false ? undefined : v === intern('list') ? 'list' : 'week'); return false; });
Ed.blockingEditorPrimitive('%brain-agenda-redo', '', 'Ask brain again for what the agenda shows (internal).',
  async () => { await fillAgenda(agendaOf(cur()).view, true); return false; });
L.D('%brain-agenda-return', '', 'Restore the view the agenda displaced in this window and answer #t; #f when it displaced none (internal).', () => {
  agendaOf(cur());
  const key = E.sel!.displayBinding, saved = agendaReturns.get(key);
  if (!saved) return false;
  L.call('%window-configuration-restore!', [saved]);
  agendaReturns.delete(key);
  return true;
});
Ed.blockingEditorPrimitive('%brain-agenda-open', 'ROW', 'Open the record of the task ROW showed; q in the agenda window still returns where it did (internal).', async ([x]) => {
  if (!(x instanceof TaskRow)) return signal('wrong-type-argument', 'Expected a Brain task row', x);
  const { w, active } = brainTarget(), saved = agendaReturns.get(w.displayBinding);
  const record = await open(x.row.task.id, active);
  if (record && w.buffer === record && saved !== undefined) agendaReturns.set(w.displayBinding, saved);
  return false;
});
/* The tags a new task starts with: those of brain-task-tags. */
function namedTags(): string[] {
  const named = L.get('brain-task-tags');
  if (typeof named !== 'string') signal('user-error', 'brain-task-tags is not a string of tags');
  return (named as string).split(/\s+/).filter(x => x);
}
/* What a new task is about, from where it is asked for: the Visual selection of B, then a link to the note at
   point when it has an ID. Use the reference for the label too: the task may be more visible than the note. */
function about(b: EdBuffer) {
  const ref = noteRefAt(b);
  const sel = EC.stateOf(b) === 'visual' && b.mark !== null ? (([s, e]) => b.rope.slice(s, e).trim())(EC.visualRange(b, true)) : '';
  return [sel, ref ? brainLink(ref, ref) : ''].filter(x => x).join('\n\n');
}
L.D('%brain-task-about', '', 'What a task asked for here is about: the Visual selection, then a link to the identified note at point. Refuses without Brain (internal).', () => {
  requireBrain();
  return about(cur());
});
L.D('%brain-task-journal', '', 'In a journal draft, #(DATE PRIVACY TAGS): the hiding tags a task copied from it inherits, said and listed; elsewhere #f (internal).', () => {
  const j = Notes.journalSource(cur());
  return j ? [j.date, inheritedPrivacy(j), L.listOf(copyTags(j))] : false;
});
/* Add a task, and say so as brain-task-added has it said. A command that cannot wait, as one of a user's own may
   be, gets the add as its result for the command loop to wait for. */
async function addTask([f]: SchemeValue[]): Promise<SchemeValue> {
  const fields = changeFields(f, true), j = Notes.journalSource(cur()), { active } = brainTarget();
  const added = j ? (await copyFromJournal(j, 'task', fields), j.date) : taskData(taskOf(replyValue(await request('brain-task-add', [fields], undefined, active))));
  const said = L.call('brain-task-added', [added, await refreshed(!!j)]);
  Ed.message(typeof said === 'string' && said.length <= TEXT * 4 ? said : 'Task added');
  return false;
}
const addProc = L.D<SchemeProcedure>('%brain-task-add', 'FIELDS', 'Add a task with FIELDS, an alist; from a journal draft, through its route (internal).', addTask);
addProc.gen = function* (args) {
  if (!L.S.canSuspendHere()) return addTask(args) as unknown as SchemeValue; // tail result awaited by the command loop
  return (yield new L.S.Block(addTask(args), 'the Brain task')) as SchemeValue;
};

/* ---------- the task draft ---------- */
/* A task is written, or one brain has changed, in *Task*, in markdown-mode with brain-capture-mode on; Scheme
   lays it out and reads it. The host keeps the tab that owns it, the windows to return to (WIN), the revision a
   change goes against, and saves it as saveHeld does a held note: an answer that was lost leaves UNCONFIRMED,
   and nothing is sent again without a check. DATA is Scheme's own; SENDING: brain is being asked to add or
   change it; DONE: it is saved, and the return to the windows is still to come. */
const CAPTURE = '*Task*';
interface Capture extends Held<Record<string, unknown>> {
  win: SchemeValue; owner: WeakRef<EdTab>; initial: number; sending: boolean; discarding?: boolean; data: SchemeValue; recur: boolean;
  done?: { outcome: SchemeValue[]; current(): boolean }; ref?: string; journal?: BrainJournalDraft;
}
const captureOwners = new WeakMap<EdBuffer, Capture>();
let captureBuffer: WeakRef<EdBuffer> | undefined;
Ed.defineMinorMode({ name: 'brain-capture-mode', lighter: ' Capture', pretty: 'Task capture', doc: 'The keys of a buffer a task is written in (brain-task-capture, brain-task-edit): C-c C-c adds the task to brain, or saves what was changed of one it has, and C-c C-k drops it; C-c C-t sets its state, C-c , its priority, C-c C-s and C-c C-d when it is scheduled and due, C-c C-q its tags. The state is brain-capture-enabled.' });
function capturing(required: true): EdBuffer;
function capturing(required: false): EdBuffer | undefined;
function capturing(required = true): EdBuffer | undefined {
  const b = captureBuffer?.deref(), owner = b && captureOwners.get(b);
  if (b && owner && owner === b.capture && Ed.bufferLive(b)) return b;
  if (required) signal('user-error', 'No task is being written (SPC o writes one)');
}
/* A draft whose tab was closed, with its frame or alone, passes to the tab that asks for it, with its windows. */
function requireOwner(c: Capture) {
  const tab = (E.frame ?? E.implicit).tab, owner = c.owner.deref();
  if (!owner || ![E.implicit, ...E.frames].some(f => f.tabs.includes(owner))) { c.owner = new WeakRef(tab); c.win = L.call('%window-configuration-save'); }
  if (tab !== c.owner.deref()) signal('user-error', 'The task belongs to another frame or tab');
  if (c.sending) signal('user-error', c.ref ? 'The task is being saved' : 'The task is being added');
  if (c.discarding) signal('user-error', 'Waiting for an answer about dropping the task draft');
}
function captureRevision(b: EdBuffer, c: Capture) {
  const { ver, dirtyGeneration, readOnly, name, mode, restriction } = b;
  return () => Ed.bufferLive(b) && captureOwners.get(b) === c && b.capture === c &&
    (E.frame ?? E.implicit).tab === c.owner.deref() && b.file === null && !b.shared && !b.saveLocalBuffer &&
    !b.brainBody && !b.brainNote && b.name === name && b.mode === mode && b.restriction === restriction &&
    b.ver === ver && b.dirtyGeneration === dirtyGeneration && b.readOnly === readOnly;
}
/* Restore only after this revision is safe to retire. Restoring windows and
   the kill hooks can run Scheme, so neither step can adopt the draft and lose its edits. */
function leaveCapture(b: EdBuffer, c: Capture, current: () => boolean) {
  const changed = () => signal('user-error', 'The task draft changed; it was kept');
  if (!current()) return changed();
  L.call('%window-configuration-restore!', [c.win]);
  Ed.retireOwnedBuffer(b, current);
  if (Ed.bufferLive(b)) return changed();
  captureOwners.delete(b);
  b.capture = undefined;
}
/* The draft, owned here and selected, with what it was opened as. */
function ownDraft() {
  const b = capturing(true), c = captureOwners.get(b)!;
  requireOwner(c);
  const { w, active } = brainTarget();
  if (!active() || w.buffer !== b || cur() !== b) signal('user-error', 'Select the task draft to finish it');
  return { b, c, w, active, current: captureRevision(b, c) };
}
const DRAFT = TEXT * 256, HEAD = '---\ntitle: ';
L.D('%brain-task-fields', 'ROW', 'The task ROW showed, as the agenda shows it now: #(FIELDS BODY), FIELDS an alist of its fields\' texts (internal).', ([x]: SchemeValue[]) => {
  const t = shownRow(x).task, body = typeof t.body === 'string' ? t.body.trimEnd().replace(/^(?:[ \t]*\n)+/, '') : ''; // as brain-task--body reads it
  const fields: [string, string][] = [['title', oneLine(t.title)], ['tags', t.tags.join(' ')],
    ...['state', 'priority', 'scheduled', 'due', 'recur', 'waiting_on'].map((k): [string, string] => [k, prop(t, k)])];
  if (body.length > DRAFT / 2 || fields.some(([, v]) => v.length > TEXT)) signal('user-error', `${refOfTask(t)} is too long to change here`);
  return [L.listOf(fields.map(([k, v]) => new L.Pair(k, v))), body];
});
L.D('%brain-task-draft', 'TEXT POINT ROW DATA', 'Show *Task* in a window below with TEXT, front matter between lines of ---, and point at POINT: a new task, in Insert state, or with ROW a change to the task it showed, against its revision. DATA is kept for %brain-task-draft-state (internal).', ([text, at, x, data]: SchemeValue[]) => {
  const t = x === false ? undefined : shownRow(x).task, from = E.frame ?? E.implicit;
  if (capturing(false)) signal('user-error', 'A task is being written already');
  const s = typeof text === 'string' && text.length <= DRAFT && /^---\n[^]*\n---(\n|$)/.test(text) ? text : `${HEAD}\nstate: todo\n---\n\n`;
  const b = Ed.newFileBuffer(CAPTURE), journal = t ? undefined : Notes.journalSource(cur());
  const c: Capture = { win: L.call('%window-configuration-save'), owner: new WeakRef(from.tab), initial: b.ver, sending: false, data,
    id: t ? t.id : null, revision: t ? t.revision : 0, ref: t && refOfTask(t), journal, recur: !!t && !!prop(t, 'recur') };
  b.rope.reset(s);
  b.capture = c; captureOwners.set(b, c); captureBuffer = new WeakRef(b);
  if (journal) Ed.isolateYanks(b);
  Ed.registerBuffer(b);
  Ed.switchMajorMode(b, 'markdown-mode');
  Ed.makeLocal(b, 'brain-capture-enabled'); b.locals!.set('brain-capture-enabled', true);
  Ed.popToBuffer(b, true);
  b.pt = typeof at === 'number' && Number.isInteger(at) && at >= 1 && at <= s.length + 1 ? at - 1 : Math.min(HEAD.length, s.length);
  if (E.evil && !t && EC.stateOf(b) !== 'insert') EC.enterInsert(b, 1, false);
  if (E.booted) Ed.runHookSafely('buffer-list-update-hook', []);
  return false;
});
L.D('%brain-task-draft-state', '', 'The task draft, or #f: #(BUFFER REF PRIVACY DATA DONE CURRENT LOST). REF names the task being changed, #f for a new one; PRIVACY what a copy from a journal inherits, or #f; DONE the outcome of its save when the return to the windows is still to come, CURRENT whether the draft is as it was saved; LOST whether Brain may have a save whose answer was lost (internal).', () => {
  const b = capturing(false), c = b && captureOwners.get(b);
  return b && c ? [b, c.ref ?? false, c.journal ? inheritedPrivacy(c.journal) : false, c.data, c.done?.outcome ?? false, !!c.done?.current(), c.unconfirmed !== undefined] : false;
});
L.D('%brain-task-draft-resume', '', 'Select the task draft owned here and answer #t; #f when there is none (internal).', () => {
  const b = capturing(false);
  if (!b) return false;
  requireOwner(captureOwners.get(b)!);
  const w = Ed.windowFor(b);
  if (w) Ed.selectWindow(w); else Ed.popToBuffer(b, true);
  return true;
});
L.D('%brain-task-draft-leave', '', 'Leave the selected task draft for the windows it was written from, when it is as it was opened; #t when it was left (internal).', () => {
  const { b, c, current } = ownDraft();
  if (b.ver !== c.initial || b.modified) return false;
  leaveCapture(b, c, current);
  return true;
});
/* Whether the task N holds the change LOST: each field as it was sent, tags added there and removed gone. Texts
   are compared trimmed, as the draft shows them, and a field cleared (#f) is held as nothing or as ''. A task
   that repeats and was closed moves on to its next date, which reads as a conflict. */
function taskHas(n: Record<string, unknown>, lost: Record<string, unknown>) {
  const t = tasksOf([n])[0], is = (x: unknown, v: unknown) => (typeof x === 'string' ? x.trim() : '') === (typeof v === 'string' ? v.trim() : '');
  return !!t && Object.entries(lost).every(([k, v]) => k === 'add_tags' ? (v as string[]).every(x => t.tags.includes(x))
    : k === 'remove_tags' ? !(v as string[]).some(x => t.tags.includes(x))
      : k === 'title' ? is(t.title, v) : k === 'body' ? is(t.body, v) : k === 'tags' ? false : is(t.props[k], v));
}
/* A copy from a journal as a reply: refused when copyFromJournal says so, and otherwise of unknown outcome. */
const journalCopy = (j: BrainJournalDraft, f: Record<string, unknown>): Promise<BrainReply> => copyFromJournal(j, 'task', f).then(value => ({ value }), e => {
  const refused = isObj(e) && copyRefusals.has(e);
  return { error: { condition: refused ? 'brain-refused' : 'brain-unavailable', report: Ed.errorText(e), unknownOutcome: !refused } };
});
/* A change the agenda is not read again after, its answer lost or its refresh skipped: a read asked before it does
   not show it either, so none is installed over the stale agenda. */
const unread = () => { if (agendaData()) Object.assign(agendaData()!, { stale: true, asked: ++fills }); };
Ed.blockingEditorPrimitive('%brain-task-draft-save', 'FIELDS', 'Save the selected task draft with FIELDS, an alist: add it, or send the change against the revision it was opened at, then return to the windows it was written from and read the agenda again. A save whose answer was lost is checked, never sent again; a new task is added again only after a fresh yes to brain-task-create-again-question. Once saved, FIELDS is ignored and only the return is tried again. #(KIND TASK REPORT STAY REFRESH), as brain-task-draft-outcome takes it (internal).', async ([f]) => {
  const { b, c, active, current } = ownDraft(), j = c.journal;
  if (!c.done) {
    if (!current()) signal('user-error', 'The task draft no longer belongs to Brain');
    const fields = changeFields(f, c.id === null);
    // As the agenda keys do: a state sent to a task that repeats, against a revision the agenda has moved on from.
    const now = c.id !== null && 'state' in fields && agendaData()?.stale === false ? agendaRowOf(c.id)?.task : undefined;
    if (now && now.revision !== c.revision && (c.recur || prop(now, 'recur')))
      signal('user-error', `${c.ref} repeats and has changed since it was opened; C-c C-k and open it again`);
    if (c.id !== null && changing.has(c.id)) signal('user-error', `${c.ref} is being changed`);
    if (c.id !== null) changing.add(c.id);
    try {
      let outcome: SchemeValue[];
      c.sending = b.saving = true;
      try {
        let again = false;
        if (c.id === null && c.unconfirmed !== undefined) {
          const q = L.call('brain-task-create-again-question', []);
          again = await Ed.yesOrNo(typeof q === 'string' && q.trim() && q.length <= TEXT ? q : 'Brain did not confirm adding this task; adding it again may make a duplicate. Add it?',
            () => { if (!active() || !current()) signal('user-error', 'The task draft or its window changed; draft kept'); }, true);
        }
        outcome = await saveHeld(c, {
          noun: 'task', mine: n => n.kind === 'task', has: taskHas, now: n => taskData(taskOf(n)),
          send: x => (j ? journalCopy(j, x) : c.id === null ? reply('brain-task-add', x) : reply('brain-task-set', c.id, { ...x, base_revision: c.revision })),
          receipt: v => (j ? typeof v === 'string' : tasksOf([v]).length > 0),
          saved: (_, v, kind) => [intern(kind), j ? j.date : taskData(taskOf(v)), j ? '' : replacedText(v)],
        }, fields, again);
      } finally { c.sending = b.saving = false; }
      const kind = (outcome[0] as SchemeSym).name;
      if (kind === 'unknown' && c.id !== null) unread();
      if (kind !== 'saved' && kind !== 'confirmed') return [...outcome, false, false];
      c.done = { outcome, current };
      if (active() && cur() === b) return await leave(b, c, current);
      unread();
      return [...outcome, '', false];
    } finally { if (c.id !== null) changing.delete(c.id); }
  }
  if (!c.done.current()) return [...c.done.outcome, true, false];
  return leave(b, c, c.done.current);
});
/* Return from the saved draft to its windows, and read the agenda again. */
async function leave(b: EdBuffer, c: Capture, current: () => boolean): Promise<SchemeValue[]> {
  try { leaveCapture(b, c, current); }
  catch (e) { unread(); return [...c.done!.outcome, c.journal ? '' : Ed.errorText(e), false]; }
  return [...c.done!.outcome, false, await refreshed(!!c.journal)];
}
Ed.blockingEditorPrimitive('%brain-task-draft-discard', 'QUESTION', 'Ask QUESTION with fresh input, and on yes drop the task draft and return to the windows it was written from; #t when it was dropped (internal).', async ([q]) => {
  const b = capturing(true), c = captureOwners.get(b)!;
  requireOwner(c);
  const { w, active } = brainTarget(), current = captureRevision(b, c);
  const check = () => { if (!active() || w.buffer !== b || !current()) signal('user-error', 'The task draft or its window changed; draft kept'); };
  check();
  c.discarding = true;
  try {
    if (!await Ed.yesOrNo(typeof q === 'string' && q.trim() && q.length <= TEXT ? q : 'Discard this task draft?', check, true)) return false;
    check();
    leaveCapture(b, c, current);
  } finally { c.discarding = false; }
  return true;
});

globalThis.EdBrainPicker = {
  async search(query = '') {
    if (!hasBrain()) return [];
    const kinds = ['note', 'task'];
    const rows = (await Promise.all(kinds.map(kind => titles(query, kind, undefined, 200).catch(() => [])))).flat();
    return rows.filter(r => kinds.includes(r.kind)).map(r => ({
      id: r.id, kind: r.kind, title: oneLine(r.alias || r.title) || r.id,
      annotation: r.kind === 'note' ? [r.path, r.alias ? oneLine(r.title) : ''].filter(Boolean).join(' · ') : tagText(r.tags),
    }));
  },
  async preview(id) {
    const held = E.buffers.find(b => b.brainNote?.id === id);
    if (held) return held.text;
    const n = await node(id);
    if (n.kind !== 'note') return recordText(n);
    const src = Array.isArray(n.props?.sources) ? n.props.sources[0] : null;
    if (typeof src === 'string') {
      const open = E.buffers.find(b => b.file === src || b.id === src);
      if (open) return open.text;
      if (attached()) {
        const result = (await legacyReply('fs-preview', { path: src })).value;
        if (isObj(result) && typeof result.text === 'string') return result.text;
      } else {
        const files = Ed.host.files;
        const text = files ? await files.preview(src) : Ed.Store.get(src);
        if (text !== null) return text;
      }
    }
    return n.body ?? oneLine(n.title);
  },
  open,
  async prepareOpen(id, active) {
    const { n, legacy } = await nodeForOpen(id);
    if (!active()) return false;
    const src = projectedSource(n);
    if (!src) return prepareNode(n, legacy);
    // The projected file can finish loading after the command has quit. Only the resumed command displays it.
    const b = await visitProjection(n, src, active);
    return b && (() => showProjection(b, n));
  },
  async startAgenda() {
    if (!useCli()) return null;
    const from = L.S.str(L.call('journal-day-string'));
    // Startup only probes the local CLI; never falls back to a daemon or displays its diagnostics.
    const { value } = await cliReply('brain-agenda', null, { from, days: 1 }, undefined, 1000);
    if (!isObj(value) || !Array.isArray(value.dated) || !Array.isArray(value.next)) return null;
    const today: BrainStartTask[] = [], next: BrainStartTask[] = [], seen = new Set<string>();
    const add = (rows: BrainStartTask[], tasks: unknown) => {
      for (const t of tasksOf(tasks)) {
        if (seen.has(t.id)) continue;
        seen.add(t.id);
        rows.push({ id: t.id, title: oneLine(t.title) || refOfTask(t) });
      }
    };
    for (const d of value.dated) if (isObj(d) && d.date === from) add(today, d.tasks);
    add(next, value.next);
    return { today, next };
  },
};
/* What the dashboard (brain-status.ts, on the desktop) asks of brain.ts; it shows only with the Brain CLI. */
L.D('%brain-status-show', '', 'Show the Brain dashboard (internal).', () => signal('user-error', 'Brain status requires the local Brain CLI'));
globalThis.Brain = {
  open, noteTitled, saveNote, createAgainQuestion,
  status: {

      enabled: useCli,
      // Reads only: the dashboard writes through changeTask, a held note's draft and the task draft.
      async request(cmd, fields, ref, onCancel) {
        if (!['brain-agenda', 'brain-tasks', 'brain-titles'].includes(cmd)) return signal('user-error', `The dashboard only reads Brain; not ${cmd}`);
        return replyValue(await cliReply(cmd, ref, fields, onCancel));
      },
      draft, prepareNoteDraft, taskText,
      async identity(onCancel) { return replyValue(jsonReply(await whoami(onCancel), 'whoami')); },
      node: ref => node(ref, async (cmd, id) => replyValue(await cliReply(cmd, id, null))),
      showLinks(name, title, links) {
        const b = Ed.getBufferCreate(name);
        show(b, [`# ${oneLine(title)}`, '', ...linkLines(links)].join('\n') + '\n', null);
        b.pt = 0;
        return b;
      },
      tasksOf, refOfTask, oneLine, namedTags, replacedText, linkOnLine,
    change: (task, fields) => changeTask(task, fields, r => {
      if (r.error) throw new BrainWriteError(r.error.report, failure(r.error, false)[0] === intern('unknown'), r.error.currentBody);
      return r.value;
    }),
    fields: x => changeFields(x), TEXT,
  },
};
})();
