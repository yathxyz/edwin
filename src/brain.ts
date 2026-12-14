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
  const { condition, report, currentBody } = r.error;
  return { error: { condition, report: condition === 'offline'
    ? 'The legacy Brain session is offline. Reconnect to its owner or use the local Brain CLI in desktop `edwin`.'
    : report || condition, ...(typeof currentBody === 'string' ? { currentBody } : {}) } };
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

/* ---------- reading a node in the minibuffer ---------- */
/* A title on one line: a line break or a control character would break a candidate or a heading, and one that
   turns the direction of text would draw a line as another. */
const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim();
const tagsOf = (x: unknown): string[] => (Array.isArray(x) ? x : []).filter((t): t is string => typeof t === 'string').map(oneLine).filter(t => t);
const tagText = (x: unknown) => { const ts = tagsOf(x); return ts.length ? `:${ts.join(':')}:` : ''; };
/* Keep labels on one line, with brackets replaced so they cannot terminate a Markdown link. */
const linkText = (s: string) => oneLine(s).replace(/\[/g, '(').replace(/\]/g, ')');
const brainLink = (s: string, ref: string) => `[${linkText(s) || ref}](brain:${ref})`;
/* The candidates for ROWS, in brain's order. A row goes by the alias that matched, else by its title, so the
   minibuffer's own filter keeps what brain matched. Each label names one row: where two rows share one they
   take their kind, and where that is shared too, the end of their id. */
function labelRows(rows: BrainRow[]) {
  const count = (ls: string[]) => { const n = new Map<string, number>(); for (const l of ls) n.set(l, (n.get(l) || 0) + 1); return n; };
  const base = rows.map(r => oneLine(r.alias || r.title)), shared = count(base);
  const kinded = base.map((l, i) => (shared.get(l)! > 1 ? `${l} (${rows[i].kind})` : l)), still = count(kinded);
  const labels: string[] = [], by = new Map<string, BrainRow>();
  kinded.forEach((l, i) => {
    const label = still.get(l)! > 1 ? `${base[i]} (${rows[i].kind} ${rows[i].id.replace(/[^0-9a-f]/gi, '').slice(-8)})` : l;
    if (!by.has(label)) { by.set(label, rows[i]); labels.push(label); }
  });
  return { labels, by };
}
/* The kind, then where a note is (and its title, when the candidate is an alias) or the tags of anything else. */
const annotation = (r: BrainRow | undefined) => (!r ? '' : r.kind.padEnd(10) + ' ' + (r.kind === 'note' ? (r.path || '') + (r.alias ? `  → ${oneLine(r.title)}` : '') : tagText(r.tags)));
/* Typing pauses this long before brain is asked again. */
const DEBOUNCE_MS = 120;
/* Fuzzy-rank recent names and any extra names Brain finds. When RET beats the reply, an
   exact remote title takes precedence over the automatically highlighted fuzzy choice. */
async function readNode(prompt: string, initial: string): Promise<[ref: string | false, title: string]> {
  const seed = await titles(initial);
  let shown = labelRows(seed), answered = initial, typed = initial, timer = 0;
  let generation = 0, cancel: (() => void) | undefined;
  const supersede = () => { generation++; cancel?.(); cancel = undefined; clearTimeout(timer); };
  /* Whether the candidates are for the input: brain's answer for it, or the input is one of them, completed. */
  const current = () => typed === answered || shown.by.has(typed);
  const onChange = (text: string) => {
    const m = E.mini;
    typed = text; supersede();
    if (!m || current()) return;
    const mine = generation;
    timer = setTimeout(() => {
      titles(text, undefined, stop => { if (generation === mine) cancel = stop; else stop(); }).then(rows => {
        if (generation !== mine || E.mini !== m || E.minibuf.text !== text) return;
        cancel = undefined;
        /* A candidate the highlight was moved to stays highlighted where the new answer has it. */
        const c = m.cache, held = c && m.index > 0 && m.index < c.length ? c[m.index] : null;
        const ids = new Set(rows.map(r => r.id));
        shown = labelRows([...rows, ...seed.filter(r => !ids.has(r.id))]); answered = text;
        /* The minibuffer caches the candidates by input: these are new ones for the same input. */
        m.cache = null; m.scroll = 0;
        if (m.index > 0 && held !== null) m.index = Math.max(0, Ed.miniCandidates().indexOf(held));
        Ed.scheduleRender();
      }, e => {
        if (generation !== mine || E.mini !== m) return;
        cancel = undefined; E.miniFlash = ` [${Ed.errorText(e)}]`; Ed.scheduleRender();
      });
    }, DEBOUNCE_MS);
  };
  let text: string, moved = false;
  try {
    text = await Ed.readMini(prompt, initial, () => shown.labels, {
      kind: 'brain-node', keepOrder: true, query: t => t.toLowerCase(), annotate: l => annotation(shown.by.get(l)),
      onChange, onSelect: c => { moved = c !== null && (E.mini?.index ?? 0) > 0; },
    });
  }
  finally { supersede(); }
  const selected = shown.by.get(text);
  if (selected && moved) return [selected.id, selected.title];
  const input = typed.trim();
  if (/^task:(?:\d{8}-\d{6}|\d+)$/.test(input)) return [input, input];
  const timely = current(), name = timely ? text.trim() : input;
  let row: BrainRow | null;
  if (timely) row = selected || (name ? await titled(name) : null);
  else {
    let rows: BrainRow[] = [];
    try { if (name) rows = await titles(name); }
    catch (e) { if (!selected) throw e; }
    row = named(rows, name) || selected || rows[0] || null;
  }
  return row ? [row.id, row.title] : [false, name];
}

/* ---------- a node as a buffer ---------- */
/* TEXT in the read-only brain buffer B, which shows WHAT. */
function show(b: EdBuffer, text: string, what: unknown) {
  if (b.mode !== 'brain-mode') Ed.switchMajorMode(b, 'brain-mode');
  b.readOnly = true; b.evilState = 'motion';
  if (b.text !== text) { b.text = text; b.pt = Math.min(b.pt, b.rope.length); b.modified = false; Ed.clearUndo(b); }
  b.brain = what;
}
/* A section per relation in Brain's order, with one Markdown list item per linked node. */
function linkLines(links: BrainLink[], first?: { rel: string; as: string }) {
  const by = new Map<string, BrainLink[]>();
  if (first) by.set(first.rel, []);
  for (const l of links) { if (!by.has(l.rel)) by.set(l.rel, []); by.get(l.rel)!.push(l); }
  const out: string[] = [];
  for (const [rel, ls] of by) {
    if (out.length) out.push('');
    out.push(`## ${first && rel === first.rel ? first.as : oneLine(rel).replace(/_/g, ' ')} (${ls.length})`);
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

async function saveNote(b: EdBuffer): Promise<false> {
  const note = b.brainNote!, j = note.journal, frame = Ed.frameContext();
  const present = (fn: () => void) => {
    if (frame === E.implicit || E.frames.some(f => f === frame)) Ed.withFrame(frame, fn);
  };
  if (note.id && !Ed.lifecycleDirty(b)) { Ed.message('(No changes need to be saved)'); return false; }
  if (b.saving) return Ed.userErrorInFrame(frame, j ? `Journal ${j.date}: save already in progress` : 'The brain note is already being saved');
  const body = b.text;
  b.saving = true;
  try {
    const r = j ? await saveJournal(b, j, body) : note.id
      ? await reply('brain-note-set', note.id, { body, expect_revision: note.revision })
      : await reply('brain-note-add', { title: note.title, body });
    if (r.error) {
      if (r.error.condition === 'brain-note-conflict' && typeof r.error.currentBody === 'string') {
        const text = r.error.currentBody;
        present(() => showNoteConflict(b, text));
        signal('user-error', `${r.error.report} — current text shown in another window`);
      }
      signal('user-error', r.error.report);
    }
    const v = r.value;
    if (!noteReceipt(v, note.id, note.revision))
      return signal('user-error', j ? 'Brain did not confirm the journal update' : 'Brain did not return the requested note and its new revision');
    if (note.id === null) note.id = v.id;
    note.revision = v.revision; note.body = body;
    if (b.text === body) Ed.markSaved(b); else { Ed.invalidateSaved(b); b.modified = true; }
    present(() => Ed.message(j ? `Saved Brain journal: ${j.date}` : `Saved brain note: ${oneLine(note.title)}`));
    return false;
  } catch (e) {
    if (!j || L.isQuit(e)) throw e;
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

async function visitProjection(n: BrainNode, src: string, display: boolean, active?: () => boolean): Promise<EdBuffer | false> {
  /* A visit would recreate a missing projection. Check on the same host that will visit the file. */
  const at = attached() ? await legacyReply('fs-stat', { path: src }) : null;
  if (active && !active()) return false;
  const exists = at ? isObj(at.value) && !!at.value.entry : Ed.host.files ? Ed.host.files.exists(src) : Ed.Store.get(src) !== null;
  if (!exists) signal('user-error', `brain has the note "${oneLine(n.title)}" in ${src}, and that file is not there${at?.error ? ` (${at.error.report})` : ''}`);
  const b = await Notes.visitNote(src, display);
  return b instanceof Ed.Buffer ? b : false;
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
  const b = await visitProjection(n, src, true, active);
  if (b) Notes.gotoId(b, noteId(n));
  return b;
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
CMD('brain-new-note', async () => {
  requireBrain();
  return [await Ed.readMini('Note title: ', '')];
}, 'TITLE', 'Open an empty Markdown buffer titled TITLE, creating a note in brain on its first save.', ([title]: SchemeValue[]) => {
  requireBrain();
  Ed.setWindowBuffer(noteBuffer(titleOf(title), '', null, 0));
  return false;
});
L.D('%brain-note-save-and-quit', '', 'Save the held note before closing it (internal).', async () => {
  const b = cur();
  await L.call('save-buffer', []);
  if (b === cur()) return L.call('evil-quit', [false]);
  return false;
});
CMD('brain-node-find', () => readNode('Node: ', ''),
  'REF &optional TITLE', 'Open the node REF in Brain: a projected note as its file, a held note as editable Markdown, anything else as a record. With REF #f, capture and visit a Markdown note titled TITLE.',
  async ([ref, title]: SchemeValue[]) => {
    const r = refOf(ref);
    if (r) { await open(r); return false; }
    const frame = E.frame ?? E.implicit, nd = await Notes.createNote(titleOf(title));
    return Ed.withCommandFrame(frame, () => {
      Ed.setWindowBuffer(nd.buffer); nd.buffer.pt = Math.min(nd.cursor, nd.buffer.rope.length);
      if (nd.buffer.file) H.visited?.(nd.buffer, nd.buffer.file, false, true);
      Ed.message(`New note ${nd.file}`); return false;
    });
  });
CMD('brain-node-insert', async () => {
  const b = cur(); let sel = null;
  if (b.readOnly) signal('buffer-read-only', b);
  if (EC.stateOf(b) === 'visual' && b.mark !== null) { const [s, e] = EC.visualRange(b, true); sel = { s, e, text: b.rope.slice(s, e) }; }
  const j = Notes.journalSource(b);
  const [ref, title] = j ? await readJournalLink(j) : await readNode('Node: ', sel ? sel.text : '');
  return [ref, title, sel ? sel.s + 1 : false, sel ? sel.e + 1 : false, sel ? sel.text : false];
}, 'REF &optional TITLE BEG END DESCRIPTION', 'Insert a Markdown link to REF. With REF #f, create a Markdown note titled TITLE, or a held Brain note inheriting the journal’s hiding tags when linking from a journal. With BEG and END, replace that range and use DESCRIPTION as the label.',
  async ([ref, title, s, e, desc]: SchemeValue[]) => {
    const b = cur(), r = refOf(ref), j = Notes.journalSource(b);
    /* Before a note is made for a link that cannot be written. */
    if (b.readOnly) signal('buffer-read-only', b);
    let target: string, name: string;
    if (r) {
      const n = j ? await node(r, () => journalClient(j.route).call('brain-node', r)) : await node(r);
      target = n.id; name = n.title;
    } else {
      name = titleOf(title);
      target = j ? await copyFromJournal(j, 'note', { title: name, body: typeof desc === 'string' ? desc : '' }) :
        localNoteRef((await Notes.createNote(name)).id);
    }
    const text = brainLink(typeof desc === 'string' && desc ? desc : name, target);
    if (typeof s === 'number') { Ed.replaceText(b, s - 1, (e as number) - 1, text); b.pt = s - 1 + text.length; } else Ed.insertText(b, text);
    return false;
  });

/* The backlinks: what brain says of the note at point, in a side window on the right. */
const BACKLINKS = '*brain-backlinks*';
/* The note reference the window was last asked to show, a pending timer and a request generation. */
let wanted: string | null = null, pending = 0, asked = 0;
/* A note brain does not know, and a brain that cannot be asked, are said in the buffer: point moving through
   such a note must not raise an error at every step. */
const backlinksText = (ref: string, r: BrainReply) =>
  (r.error ? [`# ${oneLine(ref)}`, '', r.error.report] : [`# ${oneLine(String((r.value as BrainNode).title))}`, '', ...linkLines(linksOf(r.value as BrainNode), { rel: 'linked from', as: 'Backlinks' })]).join('\n') + '\n';
const noteReply = async (ref: string): Promise<BrainReply> => {
  const r = await reply('brain-node', ref);
  return r.error || isObj(r.value) ? r : { error: { condition: 'brain-unavailable', report: 'Brain did not return a node' } };
};
CMD('brain-backlinks', '', '', 'Show what links to the note at point, as brain has it, in a side window that follows point, or hide that window: RET there opens a link, q closes it (SPC n r b, C-c n l).', async () => {
  const rb0 = Ed.getBuffer(BACKLINKS), w0 = rb0 && Ed.windowFor(rb0);
  if (w0) {
    clearTimeout(pending); ++asked;
    if (Ed.windowList().length > 1) Ed.deleteWindow(w0); else L.call('quit-window', []);
    return false;
  }
  const id = noteRefAt(cur());
  if (!id) signal('user-error', 'No identified Markdown note at point');
  clearTimeout(pending); const mine = ++asked;
  const r = await noteReply(id!);
  if (r.error && r.error.condition !== 'brain-refused') signal('user-error', r.error.report);
  if (mine !== asked) return false;
  const rb = Ed.getBufferCreate(BACKLINKS);
  show(rb, backlinksText(id!, r), { id }); rb.pt = 0; wanted = id;
  const sel = E.sel, nw = Ed.splitWindow(sel, 'right'); nw.popup = true;
  Ed.setWindowBuffer(rb, nw); Ed.selectWindow(sel!);
  return false;
});
/* The window follows point into another note: asked once point rests, and an answer overtaken is dropped. */
const FOLLOW_MS = 200;
const prevPost = H.postCommand;
H.postCommand = (def, b, failed) => {
  if (prevPost) prevPost(def, b, failed);
  if (E.depth > 0 || E.mini) return;
  const rb = Ed.getBuffer(BACKLINKS), at = E.win;
  if (!rb || !at || at === rb || !Ed.windowFor(rb)) return;
  const id = noteRefAt(at);
  if (!id || id === wanted) return;
  wanted = id;
  clearTimeout(pending);
  const mine = ++asked;
  pending = setTimeout(() => {
    if (!Ed.windowFor(rb)) return;
    noteReply(id).then(r => {
      if (mine !== asked || !Ed.windowFor(rb)) return;
      show(rb, backlinksText(id, r), { id }); Ed.scheduleRender();
    });
  }, FOLLOW_MS);
};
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
CMD('brain-follow', '', '', 'Open the link at point, or the first link of the line (RET in a brain buffer). From the backlinks window it opens in the window beside it.', async () => {
  const b = cur(), lk = linkOnLine(b);
  if (!lk) signal('user-error', 'No link on this line');
  if (b.name === BACKLINKS) { const ws = Ed.windowList().filter(w => w.buffer !== b), w = ws.find(x => !x.popup) || ws[0]; if (w) Ed.selectWindow(w); }
  await Markdown.openLink(lk!.target); return false;
});

/* ---------- tasks ---------- */
/* A line of the agenda: its text, the spans of it that have a face (start, end, face) and the task it shows. */
interface AgendaLine { text: string; spans: [number, number, number][]; task?: BrainTask }
type AgendaView = 'week' | 'list';
/* STALE: brain changed but the view could not be refreshed. ASKED identifies the query in `fills`. */
interface Agenda { view: AgendaView; lines: AgendaLine[]; stale: boolean; asked: number; legacy?: boolean }
// #f means the agenda created this popup. A rebind (even away and back) ends the return entry.
const agendaReturns = new WeakMap<object, SchemeValue>();
function brainTarget() {
  const frame = E.frame ?? E.implicit, tab = frame.tab, w = frame.sel!, b = w.buffer, generation = Ed.inputGeneration();
  return { w, active: () => generation === Ed.inputGeneration() && frame === (E.frame ?? E.implicit) &&
    tab === frame.tab && frame.sel === w && E.sel === w && w.buffer === b };
}
interface AgendaRows { lines: AgendaLine[]; today: number; legacy?: boolean }
let fills = 0, explicitFills = 0;
interface AgendaLex { ver: number; from: number; to: number; cls: Uint8Array; names: string[] }
const AGENDA = '*Agenda*';
/* The open states in the order the task list shows them, and the key of each state. */
const OPEN: [string, string][] = [['next', 'Next'], ['todo', 'To do'], ['waiting', 'Waiting'], ['hold', 'Hold'], ['someday', 'Someday']];
const STATE_KEYS: Record<string, string> = { t: 'todo', n: 'next', w: 'waiting', h: 'hold', s: 'someday', d: 'done', c: 'cancelled' };
const DAYS = 7;
/* brain's largest page, and the most tasks the list shows. */
const PAGE = 200, MOST = 2000;

/* A task brain holds with no title is a task still: it is shown, with none. */
function tasksOf(x: unknown): BrainTask[] {
  return (Array.isArray(x) ? x : []).filter((t): t is BrainTask => isObj(t) && typeof t.id === 'string' && typeof t.revision === 'number')
    .map(t => ({ ...t, title: typeof t.title === 'string' ? t.title : '', tags: tagsOf(t.tags), props: isObj(t.props) ? t.props : {} }));
}
const taskOf = (x: unknown): BrainTask => { const t = tasksOf([x])[0]; if (!t) signal('user-error', 'brain answered with something that is not a task'); return t; };
const prop = (t: BrainTask, k: string) => { const v = t.props[k]; return typeof v === 'string' ? oneLine(v) : ''; };
const taskState = (t: BrainTask) => prop(t, 'state') || 'todo';
const refOfTask = (t: BrainTask) => {
  const n = typeof t.number === 'string' ? oneLine(t.number) : t.number;
  return typeof n === 'number' || (typeof n === 'string' && n) ? `task:${n}` : 'task';
};
/* The time of day of a due or scheduled value, as it is written (with its offset when it has one); '' for a day. */
const timeOf = (v: string) => { const m = /^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2})(?::\d{2})?(Z|[+-]\d{2}:\d{2})?$/.exec(v); return m ? m[1] + (m[2] || '') : ''; };
const dayNumber = (ymd: string) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ymd); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000 : NaN; };

/* The faces of an agenda buffer. */
const AF = ['', 'ba-title', 'ba-head', 'ba-today', 'ba-ref', 'ba-label', 'ba-over', 'ba-time', 'ba-state', 'ba-pri', 'ba-tags', 'ba-dim'];
const F = { TITLE: 1, HEAD: 2, TODAY: 3, REF: 4, LABEL: 5, OVER: 6, TIME: 7, STATE: 8, PRI: 9, TAGS: 10, DIM: 11 };
function agendaLine(parts: [string, number][], task?: BrainTask): AgendaLine {
  const l: AgendaLine = { text: '', spans: [], task };
  for (const [text, face] of parts) { if (face && text) l.spans.push([l.text.length, l.text.length + text.length, face]); l.text += text; }
  return l;
}
/* A task's line: its reference, LABEL (why it is on this day, when it is there for one; OVER marks one that is late),
   the time, the state, [#P], the title, :tags:, who made it when its trust is not the owner's (an
   agent's task) and, with DATES, its dates. */
function taskLine(t: BrainTask, label: string | null, over: boolean, time: string, dates: boolean) {
  const tags = tagText(t.tags);
  const pr = prop(t, 'priority'), parts: [string, number][] = [['  ', 0], [refOfTask(t).padEnd(9), F.REF], [' ', 0]];
  if (label !== null) parts.push([label.padEnd(11), over ? F.OVER : F.LABEL], [' ', 0]);
  if (time) parts.push([time, F.TIME], [' ', 0]);
  parts.push([taskState(t).toUpperCase(), F.STATE], [' ', 0]);
  if (pr) parts.push([`[#${pr}]`, F.PRI], [' ', 0]);
  parts.push([oneLine(t.title) || '(no title)', 0]);
  if (tags) parts.push(['  ', 0], [tags, F.TAGS]);
  if (t.trust !== 'owner' && typeof t.created_by_title === 'string' && t.created_by_title) parts.push(['  ', 0], [`by ${oneLine(t.created_by_title)}`, F.DIM]);
  if (dates) for (const k of ['due', 'scheduled']) if (prop(t, k)) parts.push(['  ', 0], [`${k} ${prop(t, k).replace('T', ' ')}`, F.TIME]);
  return agendaLine(parts, t);
}
const dayHeader = (day: SchemeValue) => {
  const format = (fmt: string) => L.S.str(L.call('notes--format-day', [fmt, day]));
  return `${format('%A').padEnd(10)} ${format('%e %B %Y')}`;
};
/* The week from today: what is overdue, then each day with what is due or scheduled on it, then the next
   actions with no date. TODAY is the line of today's header. */
async function weekView(): Promise<AgendaRows> {
  const todayFields = L.call('decode-wall-time', [L.call('current-time'), intern('local')]);
  const from = L.S.str(L.call('notes--day-string', [todayFields]));
  const r = await reply('brain-agenda', { from, days: DAYS }), a = replyValue(r);
  if (!isObj(a) || !Array.isArray(a.overdue) || !Array.isArray(a.dated) || !Array.isArray(a.next))
    return signal('user-error', 'Brain did not return an agenda.');
  const lines = [agendaLine([[`Agenda for ${DAYS} days from ${from}`, F.TITLE]])];
  const overdue = tasksOf(a.overdue);
  if (overdue.length) lines.push(agendaLine([['Overdue', F.HEAD]]));
  for (const t of overdue) {
    const n = dayNumber(from) - dayNumber(t.day || ''), late = isNaN(n) ? '' : String(n);
    lines.push(taskLine(t, t.why === 'scheduled' ? `Sched. ${late}x:` : `${late} d. ago:`, true, '', false));
  }
  const byDay = new Map<string, BrainTask[]>();
  for (const d of Array.isArray(a.dated) ? a.dated : []) if (isObj(d) && typeof d.date === 'string') byDay.set(d.date, tasksOf(d.tasks));
  const today = lines.length;
  for (let k = 0; k < DAYS; k++) {
    const day = L.call('notes--add-days', [todayFields, k]);
    lines.push(agendaLine([[dayHeader(day), k ? F.HEAD : F.TODAY]]));
    for (const t of byDay.get(L.S.str(L.call('notes--day-string', [day]))) || []) lines.push(taskLine(t, t.why === 'scheduled' ? 'Scheduled:' : 'Due:', false, timeOf(prop(t, t.why === 'scheduled' ? 'scheduled' : 'due')), false));
  }
  const next = tasksOf(a.next);
  if (next.length) lines.push(agendaLine([['Next', F.HEAD]]));
  for (const t of next) lines.push(taskLine(t, null, false, '', false));
  return { lines, today, legacy: r.legacy };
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
  const groups = new Map<string, BrainTask[]>(OPEN.map(([st]) => [st, []]));
  for (const t of all) { const st = taskState(t); if (!groups.has(st)) groups.set(st, []); groups.get(st)!.push(t); }
  const capped = more ? ', and more that are not shown' : '';
  const lines = [agendaLine([[`Open tasks (${all.length}${capped})`, F.TITLE]])];
  const names = new Map(OPEN);
  for (const [st, ts] of groups) {
    if (!ts.length) continue;
    lines.push(agendaLine([[`${names.get(st) || st} (${ts.length})`, F.HEAD]]));
    for (const t of ts) lines.push(taskLine(t, null, false, '', true));
  }
  return { lines, today: -1, legacy: first.legacy };
}
/* Ask brain and write VIEW into the agenda buffer. brain is asked first, so a brain that cannot answer leaves
   the buffer as it was. With KEEP point stays on its task where the new view has it, else on its line; without,
   it goes to today's line, or the first task. */
async function fillAgenda(view: AgendaView, keep: boolean, polling?: { buffer: EdBuffer; agenda: Agenda }, active?: () => boolean) {
  const mine = polling ? fills : ++fills;
  if (!polling) explicitFills++;
  let built: AgendaRows;
  try { built = view === 'list' ? await listView() : await weekView(); }
  catch (e) { if (active && !active()) return null; throw e; }
  finally { if (!polling) explicitFills--; }
  if (active && !active()) return null;
  if (polling) {
    const { buffer, agenda } = polling;
    if (agendaShown() !== buffer || buffer.agenda !== agenda || mine !== fills) return buffer;
    if (!agenda.stale && built.legacy === agenda.legacy && agenda.lines.length === built.lines.length &&
        built.lines.every((l, i) => {
          const previous = agenda.lines[i];
          return l.text === previous.text && l.task?.id === previous.task?.id && l.task?.revision === previous.task?.revision;
        })) return buffer;
  }
  const b = Ed.getBufferCreate(AGENDA), old = b.mode === 'brain-agenda-mode' ? b.agenda as Agenda | undefined : undefined;
  /* The agenda can be asked for again while brain answers (it follows brain, below): an answer to an earlier
     question than the one the buffer shows is not written over it. */
  if (old && mine < old.asked) return b;
  const was = keep && old ? lineNoB(b, b.pt) - 1 : -1, held = was >= 0 && old!.lines[was] ? old!.lines[was].task : undefined;
  if (b.mode !== 'brain-agenda-mode') Ed.switchMajorMode(b, 'brain-agenda-mode');
  b.readOnly = true; b.evilState = 'motion';
  b.text = built.lines.map(l => l.text).join('\n') + '\n';
  b.agenda = { view, lines: built.lines, stale: false, asked: mine, legacy: built.legacy };
  b.modified = false; Ed.clearUndo(b);
  let line = built.today >= 0 ? built.today : Math.max(0, built.lines.findIndex(l => l.task));
  if (was >= 0) {
    /* The task's line nearest to where it was: a task can be on two days. */
    const same = held ? built.lines.map((l, i) => (l.task && l.task.id === held.id ? i : -1)).filter(i => i >= 0) : [];
    line = same.length ? same.reduce((x, y) => (Math.abs(y - was) < Math.abs(x - was) ? y : x)) : Math.min(was, built.lines.length - 1);
  }
  b.pt = lineStartB(b, line + 1);
  /* A window that is not the selected one keeps a point of its own, which would be a place in the old text. */
  for (const w of Ed.windowList()) if (w.buffer === b) w.pt = b.pt;
  /* The same text can have other faces: what a title said can now be a field. */
  b._balx = undefined;
  return b;
}
async function showAgenda(key: SchemeValue) {
  const { w: sel, active } = brainTarget();
  if (key === undefined) key = await Notes.keyOf('Agenda: [a] agenda  [t] all open tasks ', ['a', 't']);
  if (!active()) return;
  /* For an explicitly legacy frame, place the feed before the first query. Auto-fallback places it in
     postCommand and refreshes once to catch any intervening change. */
  if (!useCli()) await watch(true);
  if (!active()) return;
  const b = await fillAgenda(String(key)[0] === 't' ? 'list' : 'week', false, undefined, active);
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
/* The agenda that is shown, asked for again. What was done is said either way: SAID alone, or with why the
   agenda still shows what it did. Its lines are then of revisions brain has moved on from, and a change made
   from one would be made twice (a task that repeats, closed again, moves on again), so the agenda takes no
   change until it is asked for again. */
async function refreshed(said: string, privateCopy = false) {
  const b = Ed.getBuffer(AGENDA);
  if (!b || b.mode !== 'brain-agenda-mode' || !b.agenda || !Ed.windowFor(b)) return said;
  try { await fillAgenda((b.agenda as Agenda).view, true); Ed.scheduleRender(); return said; }
  catch (e) { (b.agenda as Agenda).stale = true; return `${said}; the agenda is not refreshed (r asks again)${privateCopy ? '' : ': ' + Ed.errorText(e)}`; }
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
function taskAt(): BrainTask {
  const b = cur(), l = agendaOf(b).lines[lineNoB(b, b.pt) - 1];
  if (!l || !l.task) signal('user-error', 'No task on this line');
  return l.task!;
}
/* The task a command changes: the agenda's task whose id is ID, else the one at point. A command that reads
   in the minibuffer names the task that was at point before it read, since point can move meanwhile. */
function taskFor(id: SchemeValue): BrainTask {
  if (typeof id !== 'string' || !id) return taskAt();
  const b = Ed.getBuffer(AGENDA), l = b && b.mode === 'brain-agenda-mode' && b.agenda ? (b.agenda as Agenda).lines.find(x => x.task && x.task.id === id) : null;
  if (!l) signal('user-error', 'The agenda does not show that task any more');
  return l!.task!;
}
const given = (x: SchemeValue, what: string) => { const t = typeof x === 'string' ? x.trim() : ''; if (!t) signal('user-error', `No ${what}`); return t; };
const brief = (x: unknown) => { const t = oneLine(typeof x === 'string' ? x : x === null || x === undefined ? 'nothing' : JSON.stringify(x)); return t.length > 60 ? t.slice(0, 60) + '…' : t; };
/* Change the task ID names, or the one at point: FIELDS go to brain as a change to the revision its line
   shows, so what changed in brain since is kept, and where it changed one of FIELDS too, brain takes this one
   and says so (`clashes`). The echo area says what SAY makes of the task brain answers, and what was replaced. */
async function change(fields: Record<string, unknown>, say: (t: BrainTask) => string, id?: SchemeValue) {
  const t = shownTask(id);
  const v = await ask('brain-task-set', t.id, { ...fields, base_revision: t.revision }), now = taskOf(v);
  Ed.message(await refreshed(`${refOfTask(now)}: ${say(now)}${replacedText(v)}`));
  return false;
}
/* The task ID names, or the one at point, when the agenda shows it as brain has it. */
function shownTask(id?: SchemeValue): BrainTask {
  const t = taskFor(id), b = Ed.getBuffer(AGENDA);
  if (b && b.agenda && (b.agenda as Agenda).stale) signal('user-error', 'The agenda does not show the last change: r asks brain again');
  return t;
}
/* What brain's answer V to a change says it replaced: '' when nothing had changed since. */
function replacedText(v: unknown) {
  const clashes = (isObj(v) && Array.isArray(v.clashes) ? v.clashes : []).filter(isObj);
  return clashes.length ? `; replaced what had changed since: ${clashes.map(c => `${brief(c.field)} was ${brief(c.was)}`).join(', ')}` : '';
}
/* C-u before the key, not a count. */
const prefixed = () => Array.isArray(E.prefixArg);
/* A date read in the minibuffer as brain takes it: a day, or a day and a time when one was typed. */
const readWhen = (prompt: string) => Ed.callWithEditorIO(intern('notes--read-when'), [prompt]);
/* A field's value as brain takes it: the text, or null (the field is cleared) for #f. */
const orNull = (x: SchemeValue, what: string) => { if (x === false) return null; return given(x, what); };

CMD('brain-agenda', '',
  'KEY', 'Show brain\'s tasks: with KEY "a" the agenda of the week from today (what is overdue, each day, the next actions), with "t" every open task by state (SPC m a).',
  async ([k]: SchemeValue[]) => { await showAgenda(k); return false; });
CMD('brain-agenda-redo', '', '', 'Ask brain again for what the agenda shows (r, g r).', async () => { await fillAgenda(agendaOf(cur()).view, true); return false; });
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
  const record = await open(taskAt().id, active);
  if (record && w.buffer === record && saved !== undefined) agendaReturns.set(w.displayBinding, saved);
  return false;
});
/* TASK in the commands below is the id of a task the agenda shows, for the task at point when it is not given. */
const readState = async () => STATE_KEYS[await Notes.keyOf('State: [t]odo [n]ext [w]aiting [h]old [s]omeday [d]one [c]ancelled ', Object.keys(STATE_KEYS))];
/* A priority read as one key: "A", "B" or "C", and false for none. */
const readPriority = async () => { const k = await Notes.keyOf('Priority: [a] [b] [c], space for none ', ['a', 'b', 'c', 'A', 'B', 'C', ' ']); return k === ' ' ? false : k.toUpperCase(); };
CMD('brain-task-state', async () => { const id = taskAt().id; return [await readState(), id]; },
  'STATE &optional TASK', 'Set the state of the task at point: todo, next, waiting, hold, someday, done or cancelled (t).',
  ([st, id]: SchemeValue[]) => change({ state: given(st, 'state') }, t => taskState(t), id));
CMD('brain-task-done', '', '', 'Close the task at point as done. A task that repeats moves to its next date instead (x).',
  () => change({ state: 'done' }, t => (taskState(t) === 'done' ? 'done' : `done; it repeats, ${['due', 'scheduled'].filter(k => prop(t, k)).map(k => `${k} ${prop(t, k).replace('T', ' ')}`).join(', ') || taskState(t)}`)));
for (const [name, field, key, prompt] of [['brain-task-schedule', 'scheduled', 's', 'Schedule on'], ['brain-task-due', 'due', 'd', 'Due on']]) {
  CMD(name, async () => { const id = taskAt().id; return [prefixed() ? false : await readWhen(`${prompt} (default today): `), id]; },
    'WHEN &optional TASK', `Set when the task at point is ${field}: WHEN is a day (2026-10-20) or a day and a time (2026-10-20T10:00), read in the minibuffer, today by default. With WHEN #f, or C-u, it has none (${key}).`,
    ([w, id]: SchemeValue[]) => change({ [field]: orNull(w, 'date') }, t => (prop(t, field) ? `${field} ${prop(t, field).replace('T', ' ')}` : `not ${field}`), id));
}
CMD('brain-task-priority', async () => { const id = taskAt().id; return [await readPriority(), id]; },
  'PRIORITY &optional TASK', 'Set the priority of the task at point: "A", "B" or "C", or #f for none (p).',
  ([pr, id]: SchemeValue[]) => change({ priority: orNull(pr, 'priority') }, t => (prop(t, 'priority') ? `priority ${prop(t, 'priority')}` : 'no priority'), id));
CMD('brain-task-title', async () => { const t = taskAt(); return [await Ed.readMini('Title: ', oneLine(t.title)), t.id]; },
  'TITLE &optional TASK', 'Give the task at point the title TITLE (e).',
  ([title, id]: SchemeValue[]) => change({ title: given(title, 'title') }, t => oneLine(t.title), id));
CMD('brain-task-tag', async () => { const id = taskAt().id; return [await Ed.readMini('Tags (+a -b): ', ''), id]; },
  'TAGS &optional TASK', 'Change the tags of the task at point: TAGS is words with spaces between, where +a or a adds the tag a and -b removes the tag b (:).',
  ([tags, id]: SchemeValue[]) => {
    const add: string[] = [], remove: string[] = [];
    for (const w of given(tags, 'tags').split(/\s+/)) {
      const tag = /^[+-]/.test(w) ? w.slice(1) : w;
      if (!tag) signal('user-error', `${w} names no tag`);
      (w[0] === '-' ? remove : add).push(tag);
    }
    return change({ ...(add.length ? { add_tags: add } : {}), ...(remove.length ? { remove_tags: remove } : {}) }, t => tagText(t.tags) || 'no tags', id);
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
const STATES = Object.values(STATE_KEYS);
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
  const t = shownTask(id);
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
for (const n of ['brain-new-note', 'brain-node-find', 'brain-node-insert', 'brain-backlinks', 'brain-follow', 'brain-agenda', 'brain-agenda-redo', 'brain-agenda-quit', 'brain-agenda-open',
  'brain-task-state', 'brain-task-done', 'brain-task-schedule', 'brain-task-due', 'brain-task-priority', 'brain-task-title', 'brain-task-tag', 'brain-task-add',
  'brain-task-capture', 'brain-task-edit', 'brain-capture-finalize', 'brain-capture-kill', 'brain-capture-state', 'brain-capture-priority', 'brain-capture-schedule', 'brain-capture-due', 'brain-capture-tags']) L.put(intern(n), 'evil-repeat', intern('abort'));
for (const n of ['brain-task-add', 'brain-node-insert']) L.put(intern(n), 'input-at-origin', intern('snapshot'));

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
    const b = await visitProjection(n, src, false, active);
    return b && (() => {
      Ed.setWindowBuffer(b);
      const notice = Ed.fileNotice(b); if (notice) Ed.message(notice);
      Notes.gotoId(b, noteId(n));
      return b;
    });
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
  open, noteTitled, saveNote,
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
