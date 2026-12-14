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
  request(cmd: string, fields: Record<string, unknown>, ref?: string): Promise<unknown>;
  write(cmd: string, fields: Record<string, unknown>, ref?: string): Promise<unknown>;
  draft(id: string): EdBuffer | undefined;
  prepareNoteDraft(n: BrainNode): Promise<() => EdBuffer>;
  identity(): Promise<unknown>;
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

const whoami = () => L.call('%brain-run', [L.listOf(['--json', 'whoami']), false, false, false]);

async function cliReply(cmd: string, ref: unknown, fields: unknown, onCancel?: (cancel: () => void) => void, maxMs?: number): Promise<BrainReply> {
  try {
    const entries = Object.entries(isObj(fields) ? fields : {}).map(([key, v]) =>
      L.S.cons(key.replace(/_/g, '-'), Array.isArray(v) ? L.listOf(v) : v === null ? false : v as SchemeValue));
    const cancel = onCancel ? ([fn]: SchemeValue[]) => { onCancel(() => { L.apply(fn); }); return false; } : false;
    const result = await L.call('%brain-request', [intern(cmd), typeof ref === 'string' ? ref : false, L.listOf(entries), cancel, maxMs ?? false]);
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
  delete b.brainBody; // The dashboard must never install a generic writer on a journal record.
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
  const j = b.brainNote!.journal, label = j ? `*Journal current: ${j.date}*` : `*brain current: ${b.name}*`;
  const current = Ed.getBufferCreate(L.call('generate-new-buffer-name', [label]) as string);
  if (j) { current.brainJournalComparison = j; Ed.isolateYanks(current); }
  Ed.switchMajorMode(current, 'markdown-mode');
  current.text = text; current.pt = 0; current.readOnly = true; current.modified = false;
  Ed.clearUndo(current); comparisonDrafts.set(current, Ed.bufferHandle(b));
  Ed.popToBuffer(current, false);
}

/* The host's half of saving a held note: the route, the revision the draft was opened at, and a write whose
   answer was lost, which is kept on the draft and never sent again. The next save only reads the note: Brain
   either has the lost write, which confirms it, or has not, or has another writer's text. The result is
   #(KIND TEXT EXTRA) for Scheme to show: saved, unchanged or confirmed with the title; conflict with Brain's
   report and the current text or #f; unknown with the report and whether it was a create; not-saved, refused
   or unavailable with a report. */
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
async function saveHeld(b: EdBuffer, again: boolean): Promise<SchemeValue[]> {
  const note = b.brainNote!, lost = note.unconfirmed;
  if (lost !== undefined && note.id === null) {
    if (!again) return [intern('unknown'), 'Brain did not confirm creating this note', true];
    delete note.unconfirmed;
  } else if (lost !== undefined) {
    const r = await reply('brain-node', note.id), n = r.value;
    if (r.error) return failed(r.error);
    if (!heldNote(n) || n.id !== note.id || !validRevision(n.revision) || n.revision < note.revision)
      return [intern('refused'), 'Brain no longer has this held note at its revision', false];
    delete note.unconfirmed;
    if (n.revision === note.revision) return [intern('not-saved'), 'Brain did not save the earlier write', false];
    if (n.body !== lost) return [intern('conflict'), 'Brain note changed since it was opened.', typeof n.body === 'string' ? n.body : ''];
    savedAs(b, lost, n.revision);
    return [intern('confirmed'), note.title, false];
  }
  if (note.id && !Ed.lifecycleDirty(b)) return [intern('unchanged'), note.title, false];
  const body = b.text, create = note.id === null;
  const r = note.id ? await reply('brain-note-set', note.id, { body, expect_revision: note.revision })
    : await reply('brain-note-add', { title: note.title, body });
  if (!r.error && !noteReceipt(r.value, note.id, note.revision))
    r.error = { condition: 'brain-unavailable', report: 'Brain did not return the requested note and its new revision', unknownOutcome: true };
  if (r.error) {
    const outcome = failure(r.error, create);
    if ((outcome[0] as SchemeSym).name === 'unknown') note.unconfirmed = body;
    return outcome;
  }
  const v = r.value as { id: string; revision: number };
  if (create) note.id = v.id;
  savedAs(b, body, v.revision);
  return [intern('saved'), note.title, false];
}

async function saveNote(b: EdBuffer, again = false): Promise<false> {
  const note = b.brainNote!, j = note.journal, frame = Ed.frameContext();
  const present = (fn: () => void) => {
    if (frame === E.implicit || E.frames.some(f => f === frame)) Ed.withFrame(frame, fn);
  };
  if (!j) {
    if (b.saving) return signal('user-error', 'The brain note is already being saved');
    let outcome: SchemeValue[];
    b.saving = true;
    try { outcome = await saveHeld(b, again); } finally { b.saving = false; }
    present(() => { L.call('brain-note-save-outcome', [b, outcome]); });
    // Whatever the presenter did, only a save Brain took succeeds.
    if (!['saved', 'unchanged', 'confirmed'].includes((outcome[0] as SchemeSym).name)) signal('user-error', outcome[1] as string);
    return false;
  }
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

/* The writer, not the editor's current preference, must recognize every original hiding tag.
   Never retry journal text on a fallback transport; errors can quote the submitted fields. */
async function copyFromJournal(j: BrainJournalDraft, kind: 'task' | 'note', fields: Record<string, unknown>): Promise<string> {
  const required = copyTags(j), client = journalClient(j.route);
  const noClearance = `Journal ${j.date}: could not verify destination hiding tags; nothing was created.`;
  if (client.key !== 'daemon' && required.length) {
    const hiding = await journalHiding(client).catch(() => null);
    if (!hiding || !required.every(t => Object.hasOwn(hiding, t))) return signal('user-error', noClearance);
  }
  const r = await client.copy(kind, fields, required);
  if (r.error?.condition === 'brain-copy-clearance') return signal('user-error', noClearance);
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
L.D('%brain-show-current', 'DRAFT TEXT', 'Show TEXT, what Brain has now for the held note DRAFT, read-only in another window (internal).', ([d, text]: SchemeValue[]) => {
  const b = Ed.toBuffer(d);
  if (!b.brainNote || b.brainNote.journal) return signal('wrong-type-argument', 'Expected a held-note draft', d);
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
async function refreshed(said: string, privateCopy = false) {
  const failed = await refreshAgenda();
  return failed === false ? said : `${said}; the agenda is not refreshed (r asks again)${privateCopy ? '' : ': ' + failed}`;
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
function rowFor(x: SchemeValue): TaskRow {
  if (x instanceof TaskRow) return x;
  if (typeof x === 'string' && x) {
    const b = Ed.getBuffer(AGENDA), l = b?.mode === 'brain-agenda-mode' ? (b.agenda as Agenda | undefined)?.lines.find(l => l.row?.task.id === x) : undefined;
    return l ? new TaskRow(l.row!) : signal('user-error', 'The agenda does not show that task any more');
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
const given = (x: SchemeValue, what: string) => { const t = typeof x === 'string' ? x.trim() : ''; if (!t) signal('user-error', `No ${what}`); return t; };
const brief = (x: unknown) => { const t = oneLine(typeof x === 'string' ? x : x === null || x === undefined ? 'nothing' : JSON.stringify(x)); return t.length > 60 ? t.slice(0, 60) + '…' : t; };
/* What brain's answer V to a change says it replaced: '' when nothing had changed since. */
function replacedText(v: unknown) {
  const clashes = (isObj(v) && Array.isArray(v.clashes) ? v.clashes : []).filter(isObj);
  return clashes.length ? `; replaced what had changed since: ${clashes.map(c => `${brief(c.field)} was ${brief(c.was)}`).join(', ')}` : '';
}
/* The fields of a change as Scheme gives them, an alist: a text for each field, #f to clear one that can be
   cleared, a list of tags for add_tags and remove_tags. */
function changeFields(x: SchemeValue) {
  const out: Record<string, unknown> = {}, bad = (): never => signal('wrong-type-argument', 'Expected the fields of a task change', x);
  const word = (t: SchemeValue) => (typeof t === 'string' && t.length && t.length <= 64 && !/[\s,]/.test(t) ? t : bad());
  for (const p of L.arr(x)) {
    if (!(p instanceof L.Pair) || typeof p.car !== 'string' || Object.hasOwn(out, p.car)) return bad();
    const k = p.car, v = p.cdr;
    if (k === 'add_tags' || k === 'remove_tags') { const tags = L.isList(v) ? L.arr(v) : bad(); out[k] = tags.length <= 64 ? tags.map(word) : bad(); }
    else if (['title', 'state', 'priority', 'due', 'scheduled'].includes(k) && (typeof v === 'string' && v.length <= TEXT || v === false && k !== 'title' && k !== 'state'))
      out[k] = v === false ? null : v;
    else return bad();
  }
  return Object.keys(out).length ? out : bad();
}
/* Tasks with a change unanswered, or answered and the agenda not yet read again. */
const changing = new Set<string>();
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
  if (changing.has(task.id)) return signal('user-error', `${ref} is being changed`);
  /* Until the agenda is read again after it, the row still shows the revision this change goes against. */
  changing.add(task.id);
  try {
    const r = await reply('brain-task-set', task.id, { ...fields, base_revision: task.revision });
    if (!r.error && !tasksOf([r.value]).length) r.error = { condition: 'brain-unavailable', report: 'Brain did not return the changed task', unknownOutcome: true };
    if (r.error) {
      const [kind, report] = failure(r.error, false);
      // A read asked before this change does not show it either: none is installed over the stale agenda.
      if ((kind as SchemeSym).name === 'unknown' && agendaData()) Object.assign(agendaData()!, { stale: true, asked: ++fills });
      L.call('brain-task-change-outcome', [x, [kind, report]]);
      return signal('user-error', report as string);
    }
    return [intern('saved'), taskData(taskOf(r.value)), replacedText(r.value), await refreshAgenda()];
  } finally { changing.delete(task.id); }
});
Ed.blockingEditorPrimitive('%brain-agenda-show', 'VIEW', 'Show the agenda of the week (week) or every open task (list), or with #f the one brain-agenda-read-view reads (internal).',
  async ([v]) => { await showAgenda(v === false ? undefined : v === intern('list') ? 'list' : 'week'); return false; });
Ed.blockingEditorPrimitive('%brain-agenda-redo', '', 'Ask brain again for what the agenda shows (internal).',
  async () => { await fillAgenda(agendaOf(cur()).view, true); return false; });
/* The capture buffer reads a state and a priority as the agenda does. */
const readState = () => Ed.callWithEditorIO(intern('brain-task-read-state'), []);
const readPriority = () => Ed.callWithEditorIO(intern('brain-task-read-priority'), []);
/* A date read in the minibuffer as brain takes it: a day, or a day and a time when one was typed. */
const readWhen = (prompt: string) => Ed.callWithEditorIO(intern('notes--read-when'), [prompt]);
CMD('brain-agenda-quit', '', '', 'Close the agenda popup, or restore the view it displaced (q).', () => {
  agendaOf(cur());
  const key = E.sel!.displayBinding, saved = agendaReturns.get(key);
  if (!saved) return L.call('quit-window');
  L.call('%window-configuration-restore!', [saved]);
  agendaReturns.delete(key);
  return false;
});
CMD('brain-agenda-open', '', '', 'Open the record of the task at point, with its links and who wrote it (o).', async () => {
  const { w, active } = brainTarget(), saved = agendaReturns.get(w.displayBinding);
  const record = await open(rowFor(false).row.task.id, active);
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
const addedText = (t: BrainTask) => `${refOfTask(t)} added${tagText(t.tags) ? ' ' + tagText(t.tags) : ''}${['scheduled', 'due'].map(k => (prop(t, k) ? `, ${k} ${prop(t, k).replace('T', ' ')}` : '')).join('')}`;
async function addTask(fields: Record<string, unknown>, j?: BrainJournalDraft, active?: () => boolean) {
  if (j) {
    await copyFromJournal(j, 'task', fields);
    return `Journal ${j.date}: task added`;
  }
  return addedText(taskOf(replyValue(await request('brain-task-add', [fields], undefined, active))));
}
CMD('brain-task-add', async () => {
  /* Before a title is typed for a task that cannot be added. */
  requireBrain();
  const b = cur(), body = about(b), j = Notes.journalSource(b);
  const prompt = j ? `Task title (copies any selection; ${inheritedPrivacy(j)}): ` : 'Task: ';
  return [await Ed.readMini(prompt, '', null, j ? { history: [] } : undefined), body || false];
}, 'TITLE &optional BODY', 'Add a Brain task with the tags of brain-task-tags, plus any hiding tags inherited from the journal. Interactively copy the Visual selection and a link to the identified note at point. Use brain-task-capture (SPC o) to edit the other fields.',
  async ([title, body]: SchemeValue[]) => {
    const tags = namedTags(), j = Notes.journalSource(cur());
    const fields = { title: given(title, 'title'), ...(tags.length ? { tags } : {}), ...(typeof body === 'string' && body.trim() ? { body } : {}) };
    Ed.message(await refreshed(await addTask(fields, j), !!j));
    return false;
  });

/* ---------- writing a task ---------- */
/* A task is written in a buffer of its own, *Task*, in markdown-mode: its fields in the front matter, a line
   each, and its text below. The buffer starts with a title and a state, and another field has a line when
   it has a value. brain-capture-mode is on there: its keys add the task (C-c C-c), drop it (C-c C-k),
   and set a field as the agenda keys do. A field can also be typed, with dates such as fri 17:00
   or +2d and tags separated by spaces. Empty fields are not sent.
   A task brain has is changed in the same buffer (brain-task-edit): it starts as the task is, and C-c C-c
   sends what was changed there, against the revision the agenda showed.
   CAPTURE.win: the windows as they were before the buffer was shown. SENDING: brain is being asked to add or
   change it. TASK: the task being changed, with the fields (WAS) and the text (BODY) the buffer started with. */
const CAPTURE = '*Task*';
interface Edited { id: string; revision: number; ref: string; was: Record<string, string>; body: string }
interface Capture {
  win: SchemeValue; owner: WeakRef<EdTab>; initial: number; sending: boolean; discarding?: boolean;
  done?: { message: string; current(): boolean }; task?: Edited; journal?: BrainJournalDraft;
}
const captureOwners = new WeakMap<EdBuffer, Capture>();
let captureBuffer: WeakRef<EdBuffer> | undefined;
interface Matter { lines: string[]; close: number; fields: Map<string, { value: string; line: number }> }
/* The fields a buffer always lists, and after them those that have a line when they have a value. */
const LISTED = ['title', 'state'], FIELDS = [...LISTED, 'priority', 'scheduled', 'due', 'tags', 'recur', 'waiting_on'];
const STATES = ['todo', 'next', 'waiting', 'hold', 'someday', 'done', 'cancelled'];
const captureKeys = (c: Capture) => c.done ? `${c.done.message}; ${c.done.current()
  ? 'C-c C-c retries the return to your windows' : 'later edits kept; C-c C-k can discard the draft'}` :
  (c.task ? `C-c C-c saves ${c.task.ref}, C-c C-k leaves it as it was` :
    `C-c C-c adds the task${c.journal ? ` (copies the selection; ${inheritedPrivacy(c.journal)})` : ''}, C-c C-k drops it`);
Ed.defineMinorMode({ name: 'brain-capture-mode', lighter: ' Capture', pretty: 'Task capture', doc: 'The keys of a buffer a task is written in (brain-task-capture, brain-task-edit): C-c C-c adds the task to brain, or saves what was changed of one it has, and C-c C-k drops it; C-c C-t sets its state, C-c , its priority, C-c C-s and C-c C-d when it is scheduled and due, C-c C-q its tags. The state is brain-capture-enabled.' });
function capturing(required: true): EdBuffer;
function capturing(required: false): EdBuffer | undefined;
function capturing(required = true): EdBuffer | undefined {
  const b = captureBuffer?.deref(), owner = b && captureOwners.get(b);
  if (b && owner && owner === b.capture && Ed.bufferLive(b)) return b;
  if (required) signal('user-error', 'No task is being written (SPC o writes one)');
}
/* The front matter of B, a line a field. A line that is no field of a task is an error that names it, so
   nothing typed is left out of the task without a word. */
function matter(b: EdBuffer): Matter {
  const lines = b.text.split('\n'), close = lines[0].trim() === '---' ? lines.findIndex((l, i) => i > 0 && l.trim() === '---') : -1;
  if (close < 0) signal('user-error', 'The fields of the task are between two lines of ---, the first at the top');
  const fields: Matter['fields'] = new Map();
  for (let i = 1; i < close; i++) {
    if (!lines[i].trim()) continue;
    const m = /^([a-z_]+):(.*)$/.exec(lines[i]);
    if (!m || !FIELDS.includes(m[1])) signal('user-error', `Line ${i + 1} is not a field of a task (${FIELDS.join(', ')})`);
    if (fields.has(m![1])) signal('user-error', `Line ${i + 1}: ${m![1]} is there twice`);
    fields.set(m![1], { value: m![2].trim(), line: i });
  }
  return { lines, close, fields };
}
/* Preserve a Brain date written in full; normalize calendar shorthand otherwise. */
const WHEN = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})?)?$/;
function whenOf(v: string) {
  if (WHEN.test(v)) return v;
  const date = L.call('notes--parse-iso', [v]);
  return typeof date === 'string' ? date : null;
}
/* The value VALUE of the field KEY as brain takes it and as the buffer shows it, or an error that starts with
   WHERE. Tags may be written as a list ([a, b]), as a note's front matter has them. */
function fieldValue(key: string, value: string, where = ''): string {
  const no = (what: string) => signal('user-error', `${where}${Notes.journalSource(capturing(true)) ? 'The field' : value} is not ${what}`);
  if (key === 'state') { const s = value.toLowerCase(); return STATES.includes(s) ? s : no(`a state (${STATES.join(', ')})`); }
  if (key === 'priority') { const p = value.toUpperCase(); return /^[ABC]$/.test(p) ? p : no('a priority (A, B or C)'); }
  if (key === 'scheduled' || key === 'due') return whenOf(value) ?? no('a date (2026-10-20, 2026-10-20T10:00, or as fri 10:00, +2d)');
  if (key === 'tags') return value.replace(/^\[|\]$/g, '').split(/[\s,]+/).filter(x => x).join(' ');
  return key === 'title' ? oneLine(value) : value;
}
/* What B says of its task, as brain-task-add takes it. */
function taskFields(b: EdBuffer): Record<string, unknown> {
  const { lines, close, fields } = matter(b), out: Record<string, unknown> = {};
  for (const [k, f] of fields) {
    const v = f.value && fieldValue(k, f.value, `Line ${f.line + 1}: `);
    if (v) out[k] = k === 'tags' ? v.split(' ') : v;
  }
  if (!out.title) signal('user-error', 'No title');
  const body = lines.slice(close + 1).join('\n').trim();
  return body ? { ...out, body } : out;
}
/* What B changed of the task it started as, as brain-task-set takes it: a field whose line is as it was is
   left out, and one that is empty now is cleared. Tags go as those added and those removed, so a tag brain was
   given meanwhile stays. */
function changedFields(b: EdBuffer, task: Edited): Record<string, unknown> {
  const { lines, close, fields } = matter(b), out: Record<string, unknown> = {};
  const words = (x: string) => x.toLowerCase().split(' ').filter(w => w);
  for (const k of FIELDS) {
    const f = fields.get(k), now = f ? f.value : '';
    if (now === (task.was[k] || '')) continue;
    const v = now && fieldValue(k, now, `Line ${f!.line + 1}: `);
    if (k === 'tags') {
      const has = words(task.was.tags || ''), wants = words(v), add = wants.filter(w => !has.includes(w)), remove = has.filter(w => !wants.includes(w));
      if (add.length) out.add_tags = add;
      if (remove.length) out.remove_tags = remove;
    } else if ((k === 'title' || k === 'state') && !v) signal('user-error', `No ${k}`);
    else out[k] = v || null;
  }
  const body = lines.slice(close + 1).join('\n').trim();
  return body === task.body ? out : { ...out, body: body || null };
}
/* Write VALUE as the field KEY of the task being written; '' is no value. */
function setField(key: string, value: string) {
  const b = capturing(true), { lines, close, fields } = matter(b), f = fields.get(key);
  const at = (n: number) => lines.slice(0, n).reduce((a, l) => a + l.length + 1, 0);
  /* A field that has no line gets one where the fields are in their order, and one that is emptied loses it. */
  const later = FIELDS.slice(FIELDS.indexOf(key) + 1).map(k => fields.get(k)).find(x => x), to = later ? later.line : close;
  if (f && !value && !LISTED.includes(key)) Ed.replaceText(b, at(f.line), at(f.line + 1), '');
  else if (f) Ed.replaceText(b, at(f.line), at(f.line) + lines[f.line].length, `${key}: ${value}`);
  else if (value) Ed.replaceText(b, at(to), at(to), `${key}: ${value}\n`);
  Ed.message(value ? (Notes.journalSource(b) ? `${key} set` : `${key}: ${value}`) : `No ${key}`);
  return false;
}
function requireOwner(c: Capture) {
  if ((E.frame ?? E.implicit).tab !== c.owner.deref()) signal('user-error', 'The task belongs to another frame or tab');
  if (c.sending) signal('user-error', c.task ? 'The task is being saved' : 'The task is being added');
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
/* Go back to the task being written, when there is one: one is written at a time. */
function resumed() {
  const old = capturing(false);
  if (!old) return false;
  const c = captureOwners.get(old)!;
  requireOwner(c);
  const w = Ed.windowFor(old);
  if (w) Ed.selectWindow(w); else Ed.popToBuffer(old, true);
  Ed.message(`A task is being written already: ${captureKeys(c)}`);
  return true;
}
/* Show *Task* in a window below, with VALUES as its fields and TEXT under them, and point on the title: a new
   task in Insert state. TASK is the one being changed, when it is one brain has. A field that is not LISTED
   has a line when it has a value. */
function writeTask(values: Record<string, string>, text: string, task?: Edited, journal?: BrainJournalDraft) {
  const b = Ed.newFileBuffer(CAPTURE), head = '---\ntitle: ';
  const c: Capture = { win: L.call('%window-configuration-save'), owner: new WeakRef((E.frame ?? E.implicit).tab),
    initial: b.ver, sending: false, task, journal };
  b.rope.reset(`${head}${values.title || ''}\n${FIELDS.slice(1).filter(k => LISTED.includes(k) || values[k]).map(k => `${k}: ${values[k] || ''}`).join('\n')}\n---\n\n${text ? text + '\n' : ''}`);
  b.capture = c; captureOwners.set(b, c); captureBuffer = new WeakRef(b);
  if (journal) Ed.isolateYanks(b);
  Ed.registerBuffer(b);
  Ed.switchMajorMode(b, 'markdown-mode');
  Ed.makeLocal(b, 'brain-capture-enabled'); b.locals!.set('brain-capture-enabled', true);
  Ed.popToBuffer(b, true);
  b.pt = head.length;
  if (E.evil && !task && EC.stateOf(b) !== 'insert') EC.enterInsert(b, 1, false);
  if (E.booted) Ed.runHookSafely('buffer-list-update-hook', []);
  Ed.message(captureKeys(c));
  return false;
}
CMD('brain-task-capture', '', '', 'Draft a Brain task from the Visual selection and a link to the identified note at point. It starts with brain-task-tags; copies from a journal always retain its hiding tags, even if the draft tags are edited. C-c C-c adds; C-c C-k drops.', () => {
  /* Before a task is written that cannot be added. */
  requireBrain();
  if (resumed()) return false;
  const from = cur(), j = Notes.journalSource(from), tags = namedTags(), text = about(from);
  if (EC.stateOf(from) === 'visual') EC.setState(from, 'normal');
  return writeTask({ state: 'todo', tags: (j ? [...new Set([...tags, ...copyTags(j)])] : tags).join(' ') }, text, undefined, j);
});
CMD('brain-task-edit', '', '&optional TASK', 'Change the task at point in a buffer of its own, as brain-task-capture writes a new one: its title, its state and the other fields it has in the front matter, and its text below. C-c C-c saves what was changed there, against the revision the agenda shows, and C-c C-k leaves the task as it was (RET).', ([id]: SchemeValue[]) => {
  const t = shownRow(L.absent(id) ? false : id).task;
  if (resumed()) return false;
  const was: Record<string, string> = { title: oneLine(t.title), tags: t.tags.join(' ') };
  for (const k of FIELDS) if (!(k in was)) was[k] = prop(t, k);
  const body = typeof t.body === 'string' ? t.body.trim() : '';
  return writeTask(was, body, { id: t.id, revision: t.revision, ref: refOfTask(t), was, body });
});
CMD('brain-capture-finalize', '', '', 'Add the task being written to brain, or save what was changed of the one being changed, and leave its buffer. A field brain cannot take is said with its line, and what brain refuses in its words: the buffer stays as it is (C-c C-c).', async () => {
  const b = capturing(true), c = captureOwners.get(b)!, task = c.task;
  requireOwner(c);
  const { w, active } = brainTarget();
  if (!active() || w.buffer !== b || cur() !== b) signal('user-error', 'Select the task draft to finish it');
  if (!c.done) {
    const current = captureRevision(b, c);
    if (!current()) signal('user-error', 'The task draft no longer belongs to Brain');
    const fields = task ? changedFields(b, task) : taskFields(b);
    if (task && !Object.keys(fields).length) {
      if (b.ver === c.initial && !b.modified) leaveCapture(b, c, current);
      Ed.message(`${task.ref}: nothing changed`);
      return false;
    }
    c.sending = b.saving = true;
    try {
      let message: string;
      if (task) {
        const v = replyValue(await request('brain-task-set', [task.id, { ...fields, base_revision: task.revision }], undefined, active));
        message = `${refOfTask(taskOf(v))}: saved${replacedText(v)}`;
      } else message = await addTask(fields, c.journal, active);
      c.done = { message, current };
      if (!active() || cur() !== b) return false;
    } catch (e) { if (active()) throw e; return false; }
    finally { c.sending = b.saving = false; }
  }
  const { message, current } = c.done;
  if (!current()) { Ed.message(captureKeys(c)); return false; }
  try { leaveCapture(b, c, current); }
  catch (e) {
    Ed.message(`${message}; could not return to your windows${c.journal ? '' : ': ' + Ed.errorText(e)}. C-c C-c retries only the return.`);
    return false;
  }
  Ed.message(await refreshed(message, !!c.journal));
  return false;
});
CMD('brain-capture-kill', '', '', 'Ask before dropping the task draft and returning to the original windows (C-c C-k).', async () => {
  const b = capturing(true), c = captureOwners.get(b)!, task = c.task;
  requireOwner(c);
  const { w, active } = brainTarget(), current = captureRevision(b, c);
  const check = () => {
    if (!active() || w.buffer !== b || !current()) signal('user-error', 'The task draft or its window changed; draft kept');
  };
  check();
  if (c.done?.current()) return L.call('brain-capture-finalize');
  c.discarding = true;
  try {
    if (!await Ed.yesOrNo('Discard this task draft?', check, true)) return false;
    check();
    leaveCapture(b, c, current);
  } finally { c.discarding = false; }
  Ed.message(c.done ? c.done.message : task ? `${task.ref} is as it was` : 'The task is dropped');
  return false;
});
CMD('brain-capture-state', async () => { capturing(true); return [await readState()]; },
  'STATE', 'Set the state of the task being written: todo, next, waiting, hold, someday, done or cancelled (C-c C-t).',
  ([st]: SchemeValue[]) => setField('state', fieldValue('state', given(st, 'state'))));
CMD('brain-capture-priority', async () => { capturing(true); return [await readPriority()]; },
  'PRIORITY', 'Set the priority of the task being written: "A", "B" or "C", or #f for none (C-c ,).',
  ([pr]: SchemeValue[]) => setField('priority', pr === false ? '' : fieldValue('priority', given(pr, 'priority'))));
for (const [name, field, key, prompt] of [['brain-capture-schedule', 'scheduled', 'C-c C-s', 'Schedule on'], ['brain-capture-due', 'due', 'C-c C-d', 'Due on']]) {
  CMD(name, async () => { capturing(true); return [await readWhen(`${prompt} (default today): `)]; },
    'WHEN', `Set when the task being written is ${field}: WHEN is a day (2026-10-20) or a day and a time (2026-10-20T10:00), read in the minibuffer, today by default. With WHEN #f it has none, as when its line is emptied by hand (${key}).`,
    ([w]: SchemeValue[]) => setField(field, w === false ? '' : fieldValue(field, given(w, 'date'))));
}
CMD('brain-capture-tags', async () => {
  const b = capturing(true), j = Notes.journalSource(b);
  return [await Ed.readMini(j ? `Tags (task ${inheritedPrivacy(j)}): ` : 'Tags: ', matter(b).fields.get('tags')?.value ?? '', null, j ? { history: [] } : undefined)];
},
  'TAGS', 'Set the tags of the task being written: TAGS is words with spaces between, "" for none (C-c C-q).',
  ([tags]: SchemeValue[]) => setField('tags', fieldValue('tags', typeof tags === 'string' ? tags : '')));
for (const n of ['brain-agenda-quit', 'brain-agenda-open', 'brain-task-add',
  'brain-task-capture', 'brain-task-edit', 'brain-capture-finalize', 'brain-capture-kill', 'brain-capture-state', 'brain-capture-priority', 'brain-capture-schedule', 'brain-capture-due', 'brain-capture-tags']) L.put(intern(n), 'evil-repeat', intern('abort'));
L.put(intern('brain-task-add'), 'input-at-origin', intern('snapshot'));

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
globalThis.Brain = {
  open, noteTitled, saveNote, createAgainQuestion,
  status: {
    enabled: useCli,
    async request(cmd, fields, ref) {
      return replyValue(await cliReply(cmd, ref, fields));
    },
    async write(cmd, fields, ref) {
      const r = cmd === 'brain-note-set' ? await setHeldNote(ref, fields) : await cliReply(cmd, ref, fields);
      if (r.error) throw new BrainWriteError(r.error.report, r.error.unknownOutcome === true, r.error.currentBody);
      return r.value;
    },
    draft, prepareNoteDraft,
    async identity() { return replyValue(jsonReply(await whoami(), 'whoami')); },
    node: ref => node(ref, async (cmd, id) => replyValue(await cliReply(cmd, id, null))),
    showLinks(name, title, links) {
      const b = Ed.getBufferCreate(name);
      show(b, [`# ${oneLine(title)}`, '', ...linkLines(links)].join('\n') + '\n', null);
      b.pt = 0;
      return b;
    },
    tasksOf, refOfTask, oneLine, namedTags, replacedText, linkOnLine,
  },
};
})();
